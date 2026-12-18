import path from 'node:path';

import { afterEach, describe, expect, it } from 'bun:test';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const PRELOAD_PATH = path.join(REPO_ROOT, 'instrument.ts');

interface ReceivedSentryEvent {
  readonly event_id?: string;
  readonly type?: string;
  readonly tags?: Readonly<Record<string, string>>;
}

function parseEnvelopeEvents(text: string): ReceivedSentryEvent[] {
  const lines = text.split('\n').filter(Boolean);
  const events: ReceivedSentryEvent[] = [];
  for (let i = 1; i + 1 < lines.length; i += 2) {
    const header = lines[i];
    const payload = lines[i + 1];
    if (!header || !payload) continue;
    try {
      const h = JSON.parse(header) as { type?: string };
      if (h.type !== 'event') continue;
      const body = JSON.parse(payload) as {
        event_id?: string;
        exception?: { values?: Array<{ type?: string }> };
        tags?: Record<string, string>;
      };
      events.push({
        event_id: body.event_id,
        type: body.exception?.values?.[0]?.type,
        tags: body.tags,
      });
    } catch {
      // ignore non-json envelope chunks
    }
  }
  return events;
}

describe('lifecycle.ts Sentry process error & exit flush integration (LIBS-SPEC-003 S2 · T10)', () => {
  const servers: Array<{ stop: (closeActiveConnections?: boolean) => Promise<void> | void }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) await server.stop(true);
    }
  });

  function startReceiver(options?: { readonly delayMs?: number; readonly hangForever?: boolean }) {
    const events: ReceivedSentryEvent[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const text = await req.text();
        events.push(...parseEnvelopeEvents(text));
        if (options?.hangForever) {
          await new Promise(() => undefined);
        }
        if (options?.delayMs) {
          await Bun.sleep(options.delayMs);
        }
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      },
    });
    servers.push(server);
    return {
      dsn: `http://testkey@127.0.0.1:${server.port}/1`,
      events,
    };
  }

  async function runPreloadedScript(script: string, dsn: string, extraEnv?: Record<string, string>) {
    const proc = Bun.spawn([process.execPath, '--preload', PRELOAD_PATH, '-e', script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        SENTRY_DSN: dsn,
        SENTRY_RELEASE: 't10-release@1.0.0',
        NODE_ENV: 'test',
        ...extraEnv,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  it('T10(a): suppresses SDK default leak, captures repeated exceptions under EXIT_ON_ERROR=false, and supports standalone scripts', async () => {
    const receiver = startReceiver();
    const script = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      import { flushSentry } from './nest/src/sentry/sentry-runtime';

      SysEnv.EXIT_ON_ERROR = false;
      const mockApp = {
        get: () => { throw new Error('no-conn-manager'); },
        getHttpServer: () => ({ close: (cb) => cb?.(), on: () => undefined }),
        close: async () => undefined,
      };
      runApp(mockApp);

      // Ignored graphql-upload-ts cleanup noise must NOT be sent to Sentry (proves SDK OnUncaughtException is off)
      setTimeout(() => { throw new TypeError('callback is not a function'); }, 20);
      // Consecutive uncaught #1, uncaught #2, unhandledRejection #3 must ALL be captured
      setTimeout(() => { throw new Error('first-uncaught'); }, 50);
      setTimeout(() => { throw new RangeError('second-uncaught'); }, 90);
      setTimeout(() => { Promise.reject(new Error('third-rejection')); }, 130);
      setTimeout(async () => {
        await flushSentry(1500);
        process.exit(0);
      }, 220);
    `;

    const res = await runPreloadedScript(script, receiver.dsn);
    expect(res.exitCode).toBe(0);
    expect(receiver.events).toHaveLength(3);
    expect(receiver.events.map((e) => e.type).filter((t) => t === 'RangeError')).toHaveLength(1);
    expect(receiver.events.map((e) => e.type).filter((t) => t === 'Error')).toHaveLength(2);
    expect(receiver.events.map((e) => e.tags?.mechanism).filter((m) => m === 'uncaughtException')).toHaveLength(2);
    expect(receiver.events.map((e) => e.tags?.mechanism).filter((m) => m === 'unhandledRejection')).toHaveLength(1);

    // Standalone script without runApp() still captures & exits non-zero
    const standaloneReceiver = startReceiver();
    const standaloneScript = `
      setTimeout(() => { throw new Error('standalone-boom'); }, 20);
      setTimeout(() => process.exit(0), 2500);
    `;
    const standaloneRes = await runPreloadedScript(standaloneScript, standaloneReceiver.dsn);
    expect(standaloneRes.exitCode).toBe(1);
    expect(standaloneReceiver.events).toHaveLength(1);
    expect(standaloneReceiver.events[0]?.tags?.mechanism).toBe('uncaughtException');
  }, 15_000);

  it('T10(b): EXIT_ON_ERROR=true flushes and exits with code 1 (uncaughtException) and code 2 (unhandledRejection)', async () => {
    const r1 = startReceiver({ delayMs: 80 });
    const s1 = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      SysEnv.EXIT_ON_ERROR = true;
      runApp({
        get: () => { throw new Error('skip'); },
        getHttpServer: () => ({ close: (cb) => cb?.(), on: () => undefined }),
        close: async () => undefined,
      });
      setTimeout(() => { throw new Error('fatal-uncaught'); }, 20);
      setTimeout(() => process.exit(0), 2500);
    `;
    const r2 = startReceiver({ delayMs: 80 });
    const s2 = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      SysEnv.EXIT_ON_ERROR = true;
      runApp({
        get: () => { throw new Error('skip'); },
        getHttpServer: () => ({ close: (cb) => cb?.(), on: () => undefined }),
        close: async () => undefined,
      });
      setTimeout(() => { Promise.reject(new Error('fatal-rejection')); }, 20);
      setTimeout(() => process.exit(0), 2500);
    `;
    const [res1, res2] = await Promise.all([runPreloadedScript(s1, r1.dsn), runPreloadedScript(s2, r2.dsn)]);
    expect(res1.exitCode).toBe(1);
    expect(r1.events).toHaveLength(1);
    expect(res2.exitCode).toBe(2);
    expect(r2.events).toHaveLength(1);
  }, 15_000);

  const makeShutdownScript = (mode: 'normal' | 'close_throws' | 'server_throws', signalToSend: string) => `
    import * as Sentry from '@sentry/bun';
    import { SysEnv } from './env/src';
    import { runApp } from './nest/src/boot/lifecycle';

    SysEnv.DRAIN_DELAY_MS = 0;
    SysEnv.IN_FLIGHT_TIMEOUT_MS = 100;

    runApp({
      get: () => { throw new Error('skip'); },
      getHttpServer: () => {
        if (${mode === 'server_throws'}) {
          throw new Error('getHttpServer failed');
        }
        return {
          close: (cb) => cb?.(),
          on: (ev, fn) => { if (ev === 'close') setTimeout(fn, 10); },
        };
      },
      close: async () => {
        if (${mode === 'close_throws'}) {
          throw new Error('app.close failed');
        }
      },
    });

    Sentry.captureException(new Error('pending-before-signal'));
    setTimeout(() => process.kill(process.pid, '${signalToSend}'), 20);
    // Safety net far in the future so natural event loop exit bugs show up as exit 0 or timeout
    setTimeout(() => undefined, 10000);
  `;

  it('T10(c): preserves SIGTERM(0)/SIGUSR1(42) and flushes on app.close()/getHttpServer() errors', async () => {
    const rTerm = startReceiver({ delayMs: 120 });
    const rUsr1 = startReceiver({ delayMs: 120 });
    const rCloseErr = startReceiver({ delayMs: 120 });
    const rServerErr = startReceiver({ delayMs: 120 });

    const [termRes, usr1Res, closeErrRes, serverErrRes] = await Promise.all([
      runPreloadedScript(makeShutdownScript('normal', 'SIGTERM'), rTerm.dsn),
      runPreloadedScript(makeShutdownScript('normal', 'SIGUSR1'), rUsr1.dsn),
      runPreloadedScript(makeShutdownScript('close_throws', 'SIGUSR1'), rCloseErr.dsn),
      runPreloadedScript(makeShutdownScript('server_throws', 'SIGTERM'), rServerErr.dsn),
    ]);

    expect(termRes.exitCode).toBe(0);
    expect(rTerm.events).toHaveLength(1);

    // SIGUSR1 normal -> MUST stay 42 (ref'd timer prevents early exit 0!)
    expect(usr1Res.exitCode).toBe(42);
    expect(rUsr1.events).toHaveLength(1);

    // app.close() throws inside try/catch -> Phase 5 flushes and preserves SIGUSR1 exit code 42
    expect(closeErrRes.exitCode).toBe(42);
    expect(rCloseErr.events).toHaveLength(1);

    // getHttpServer() throws -> outer .catch() flushes and exits with code 1
    expect(serverErrRes.exitCode).toBe(1);
    expect(rServerErr.events).toHaveLength(1);
  }, 15_000);

  it('T10(d): enforces wall-clock flush timeout while keeping SIGUSR1 exit code 42', async () => {
    const rHang = startReceiver({ hangForever: true });
    const startMs = Date.now();
    const hangRes = await runPreloadedScript(makeShutdownScript('normal', 'SIGUSR1'), rHang.dsn);
    const elapsedMs = Date.now() - startMs;
    expect(hangRes.exitCode).toBe(42);
    expect(elapsedMs).toBeLessThan(3500);
  }, 15_000);
});
