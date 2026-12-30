import { flushSentry } from '@app/nest/sentry/sentry-runtime';
import { startSentryTestReceiver } from '@app/nest/sentry/sentry-test-receiver.fixture';

import { isolatedPwd } from '../../../env/src/testing/isolated-pwd';

import path from 'node:path';

import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');
const PRELOAD_PATH = path.join(REPO_ROOT, 'instrument.ts');
const childPwd = isolatedPwd();

/** The event list a child script prints on exit; the whole output when it printed none, so a failure shows why. */
function orderOf(stdout: string): unknown {
  const line = stdout.split('\n').find((l) => l.startsWith('__ORDER__'));
  return line === undefined ? stdout : JSON.parse(line.slice('__ORDER__'.length));
}

/**
 * Phase 3 waits for tasks, HTTP and gRPC together. T11 finishes the task last; this finishes `last` last, in a mode
 * that keeps the Phase 2 drain delay.
 */
function serverDrainsLastScript(mode: 'api' | 'grpc', last: 'http' | 'grpc'): string {
  return `
    import { SysEnv } from './env/src';
    import { runApp } from './nest/src/boot/lifecycle';
    import { setGrpcMicroserviceRef } from './nest/src/boot/shutdown-state';
    import { TaskRegistryService } from './nest/src/task/task-registry.service';

    const events = [];
    Object.defineProperty(SysEnv, 'DRAIN_DELAY_MS', { get: () => { events.push('phase2:drain-delay'); return 12_345; } });
    SysEnv.IN_FLIGHT_TIMEOUT_MS = 5_000;

    // Hold the Phase 2 timer only, and check one turn later that Phase 3 has not started behind its back.
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms !== 12_345) return realSetTimeout(callback, ms, ...args);
      setImmediate(() => {
        events.push(events.includes('phase3:start') ? 'phase3:entered-early' : 'phase2:waiting');
        events.push('phase2:delay-complete');
        callback();
      });
      return 0;
    };

    const taskRegistry = new TaskRegistryService();
    taskRegistry.registerStopHandler('cron-timers', () => events.push('phase1:stop-timers'));
    const job = Promise.withResolvers();
    const inFlight = taskRegistry.runTracked('cron:classify', async () => {
      events.push('job:start');
      await job.promise;
      events.push('job:end');
    });

    let grpcDrained;
    if ('${last}' === 'grpc') {
      const grpcClient = { tryShutdown: (done) => { grpcDrained = done; }, forceShutdown: () => {} };
      setGrpcMicroserviceRef({ serverInstance: { grpcClient } }, 0);
    }

    let closeEntered = false;
    const keepAlive = setInterval(() => {}, 1_000);

    runApp(
      {
        get: (token) => {
          if (token === TaskRegistryService) return taskRegistry;
          throw new Error('not-registered');
        },
        getHttpServer: () => {
          events.push('phase3:start');
          return {
            close: (cb) => cb?.(),
            on: (ev, httpDrained) => {
              if (ev !== 'close') return;
              const drainLast = '${last}' === 'http' ? httpDrained : grpcDrained;
              if ('${last}' === 'grpc') httpDrained();
              setImmediate(job.resolve);
              void inFlight.then(() => setImmediate(() => {
                events.push(closeEntered ? 'app.close:entered-early' : 'app.close:waiting-for-${last}');
                events.push('${last}:drained');
                drainLast();
              }));
            },
          };
        },
        close: async () => {
          closeEntered = true;
          events.push('phase4:app.close(active=' + taskRegistry.activeTaskCount + ')');
        },
      },
      { mode: '${mode}' },
    );

    process.on('exit', () => {
      clearInterval(keepAlive);
      console.log('__ORDER__' + JSON.stringify(events));
    });
    process.kill(process.pid, 'SIGTERM');
  `;
}

describe('lifecycle.ts Sentry process error & exit flush integration (LIBS-SPEC-003 S2 · T10)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    try {
      await Sentry.close(200);
    } catch {
      // ignore
    }
    Sentry.setCurrentClient(undefined as never);
  });

  function startReceiver(options?: { readonly delayMs?: number; readonly hangForever?: boolean }) {
    const receiver = startSentryTestReceiver(options);
    cleanups.push(() => receiver.stop());
    return receiver;
  }

  async function runPreloadedScript(script: string, dsn: string, extraEnv?: Record<string, string>) {
    const proc = Bun.spawn([process.execPath, '--preload', PRELOAD_PATH, '-e', script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PWD: childPwd,
        SENTRY_ENVIRONMENT: '',
        APP_ENV: '',
        SENTRY_REQUIRED: '',
        SENTRY_TRACES_SAMPLE_RATE: '',
        SENTRY_DSN: dsn,
        SENTRY_RELEASE: 't10-release@1.0.0',
        NODE_ENV: 'test',
        ...extraEnv,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [exitResult, stdout, stderr] = await Promise.all([
      proc.exited.then((exitCode) => ({ exitCode, exitedAtMs: Date.now() })),
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { ...exitResult, stdout, stderr };
  }

  it('T10(a): suppresses SDK default leak & ignored noise, captures repeated exceptions, and supports standalone scripts', async () => {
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

      // Ignored cleanup, request closed, and AI_NoOutputGeneratedError noise must NOT be sent to Sentry
      setTimeout(() => { throw new TypeError('callback is not a function'); }, 15);
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- runtime checks err === 'request closed'
      setTimeout(() => { throw 'request closed'; }, 25);
      setTimeout(() => {
        const aiErr = new Error('No output generated');
        aiErr.name = 'AI_NoOutputGeneratedError';
        void Promise.reject(aiErr);
      }, 35);
      // Consecutive uncaught #1, uncaught #2, unhandledRejection #3 must ALL be captured
      setTimeout(() => { throw new Error('first-uncaught'); }, 55);
      setTimeout(() => { throw new RangeError('second-uncaught'); }, 90);
      setTimeout(() => { void Promise.reject(new Error('third-rejection')); }, 125);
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
    expect(standaloneReceiver.getLastCompletionTimeMs()!).toBeLessThanOrEqual(standaloneRes.exitedAtMs);
  }, 40_000);

  it('T10(b): EXIT_ON_ERROR=true awaits HTTP completion before exiting with code 1 (uncaught) or code 2 (rejection)', async () => {
    const r1 = startReceiver({ delayMs: 120 });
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
    const r2 = startReceiver({ delayMs: 120 });
    const s2 = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      SysEnv.EXIT_ON_ERROR = true;
      runApp({
        get: () => { throw new Error('skip'); },
        getHttpServer: () => ({ close: (cb) => cb?.(), on: () => undefined }),
        close: async () => undefined,
      });
      setTimeout(() => { void Promise.reject(new Error('fatal-rejection')); }, 20);
      setTimeout(() => process.exit(0), 2500);
    `;
    const [res1, res2] = await Promise.all([runPreloadedScript(s1, r1.dsn), runPreloadedScript(s2, r2.dsn)]);
    expect(res1.exitCode).toBe(1);
    expect(r1.events).toHaveLength(1);
    expect(r1.getLastCompletionTimeMs()!).toBeLessThanOrEqual(res1.exitedAtMs);

    expect(res2.exitCode).toBe(2);
    expect(r2.events).toHaveLength(1);
    expect(r2.getLastCompletionTimeMs()!).toBeLessThanOrEqual(res2.exitedAtMs);
  }, 40_000);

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
        console.log('__APP_CLOSE_CALLED__');
        if (${mode === 'close_throws'}) {
          throw new Error('app.close failed');
        }
      },
    });

    // Capture a pending error right before signal delivery and assert app.close() + HTTP completion before exit.
    // Note: while SDK HTTP request is active, Sentry HTTP transport keeps the event loop alive; dedicated
    // idle ref'd timer preservation when SDK transport has no active handles is tested explicitly in T10(d).
    setTimeout(() => {
      Sentry.captureException(new Error('pending-at-signal'));
      process.kill(process.pid, '${signalToSend}');
    }, 20);
  `;

  it('T10(c): awaits flush, runs app.close(), preserves SIGTERM(0)/SIGUSR1(42), and flushes outer errors', async () => {
    const rTerm = startReceiver({ delayMs: 140 });
    const rUsr1 = startReceiver({ delayMs: 140 });
    const rTermCloseErr = startReceiver({ delayMs: 140 });
    const rCloseErr = startReceiver({ delayMs: 140 });
    const rTermErr = startReceiver({ delayMs: 140 });
    const rIntErr = startReceiver({ delayMs: 140 });
    const rUsr1Err = startReceiver({ delayMs: 140 });

    const [termRes, usr1Res, termCloseErrRes, closeErrRes, termErrRes, intErrRes, usr1ErrRes] = await Promise.all([
      runPreloadedScript(makeShutdownScript('normal', 'SIGTERM'), rTerm.dsn),
      runPreloadedScript(makeShutdownScript('normal', 'SIGUSR1'), rUsr1.dsn),
      runPreloadedScript(makeShutdownScript('close_throws', 'SIGTERM'), rTermCloseErr.dsn),
      runPreloadedScript(makeShutdownScript('close_throws', 'SIGUSR1'), rCloseErr.dsn),
      runPreloadedScript(makeShutdownScript('server_throws', 'SIGTERM'), rTermErr.dsn),
      runPreloadedScript(makeShutdownScript('server_throws', 'SIGINT'), rIntErr.dsn),
      runPreloadedScript(makeShutdownScript('server_throws', 'SIGUSR1'), rUsr1Err.dsn),
    ]);

    expect(termRes.exitCode).toBe(0);
    expect(termRes.stdout).toContain('__APP_CLOSE_CALLED__');
    expect(rTerm.events).toHaveLength(1);
    expect(rTerm.getLastCompletionTimeMs()!).toBeLessThanOrEqual(termRes.exitedAtMs);

    expect(usr1Res.exitCode).toBe(42);
    expect(usr1Res.stdout).toContain('__APP_CLOSE_CALLED__');
    expect(rUsr1.events).toHaveLength(1);
    expect(rUsr1.getLastCompletionTimeMs()!).toBeLessThanOrEqual(usr1Res.exitedAtMs);

    // app.close() throws inside try/catch -> Phase 5 still flushes and preserves SIGTERM(0) / SIGUSR1(42)
    expect(termCloseErrRes.exitCode).toBe(0);
    expect(termCloseErrRes.stdout).toContain('__APP_CLOSE_CALLED__');
    expect(rTermCloseErr.events).toHaveLength(1);
    expect(rTermCloseErr.getLastCompletionTimeMs()!).toBeLessThanOrEqual(termCloseErrRes.exitedAtMs);

    expect(closeErrRes.exitCode).toBe(42);
    expect(closeErrRes.stdout).toContain('__APP_CLOSE_CALLED__');
    expect(rCloseErr.events).toHaveLength(1);
    expect(rCloseErr.getLastCompletionTimeMs()!).toBeLessThanOrEqual(closeErrRes.exitedAtMs);

    // Outer .catch() across SIGTERM, SIGINT, SIGUSR1 -> all flush and exit with code 1
    for (const [res, rec] of [
      [termErrRes, rTermErr],
      [intErrRes, rIntErr],
      [usr1ErrRes, rUsr1Err],
    ] as const) {
      expect(res.exitCode).toBe(1);
      expect(rec.events).toHaveLength(1);
      expect(rec.getLastCompletionTimeMs()!).toBeLessThanOrEqual(res.exitedAtMs);
    }
  }, 40_000);

  it('T10(d): enforces full wall-clock flush deadline (refd timer keeps idle exit 42) and handles hung/rejected flush', async () => {
    const rHang = startReceiver({ hangForever: true });
    const startMs = Date.now();
    const hangRes = await runPreloadedScript(makeShutdownScript('normal', 'SIGUSR1'), rHang.dsn);
    const elapsedMs = Date.now() - startMs;
    expect(hangRes.exitCode).toBe(42);
    expect(rHang.getArrivedRequestsCount()).toBeGreaterThanOrEqual(1);
    expect(rHang.events).toHaveLength(0);
    // Must wait out the ~2000ms wall-clock flush bound rather than exiting immediately. Upper bounds only tell a
    // deadline from a hang: they include process start-up, which takes seconds on a busy machine.
    expect(elapsedMs).toBeGreaterThanOrEqual(1500);
    expect(elapsedMs).toBeLessThan(15_000);

    // Idle no-other-keepalive subprocess calling fire-and-forget void exitWithSentryFlush (matching crash callers):
    // client.flush() never settles and spawns ZERO sockets/timers. ONLY flushSentry()'s ref'd setTimeout keeps Bun
    // alive until 180ms and preserves exit code 42 (mutating flushSentry's timer to .unref() collapses this to exit 0).
    const okServer = startReceiver();
    const idleStartMs = Date.now();
    const idleProc = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import * as Sentry from '@sentry/bun';
         import { exitWithSentryFlush } from './nest/src/sentry/sentry-runtime';
         Sentry.init({
           dsn: '${okServer.dsn}',
           integrations: (defaults) => defaults.filter((i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection'),
         });
         const client = Sentry.getClient();
         client.flush = () => new Promise(() => undefined);
         void exitWithSentryFlush(42, 180);`,
      ],
      { cwd: REPO_ROOT, env: { ...process.env, PWD: childPwd }, stdout: 'pipe', stderr: 'pipe' },
    );
    const idleExitCode = await idleProc.exited;
    const idleElapsedMs = Date.now() - idleStartMs;
    expect(idleExitCode).toBe(42);
    expect(idleElapsedMs).toBeGreaterThanOrEqual(140);
    expect(idleElapsedMs).toBeLessThan(15_000);

    // Direct SDK client flush edge cases: never-resolving Promise vs rejecting Promise
    Sentry.init({
      dsn: okServer.dsn,
      integrations: (defaults) =>
        defaults.filter(
          (i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection',
        ),
    });
    const client = Sentry.getClient()!;
    const origFlush = client.flush.bind(client);

    client.flush = () => new Promise<boolean>(() => undefined);
    const hungStart = Date.now();
    const hungResult = await flushSentry(120);
    expect(hungResult).toEqual({ flushed: false, timedOut: true });
    expect(Date.now() - hungStart).toBeGreaterThanOrEqual(90);
    expect(Date.now() - hungStart).toBeLessThan(15_000);

    client.flush = () => Promise.reject(new Error('sdk-flush-rejected'));
    const rejectedResult = await flushSentry(120);
    expect(rejectedResult).toEqual({ flushed: false, timedOut: false });

    client.flush = origFlush;
  }, 40_000);

  it('T11: runApp stops background triggers at Phase 1, skips DRAIN_DELAY_MS in scheduler mode, and drains TaskRegistryService in Phase 3 before app.close()', async () => {
    const receiver = startReceiver();
    // Every step is released by the previous one, so the order does not depend on timing.
    const script = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      import { TaskRegistryService } from './nest/src/task/task-registry.service';

      const events = [];
      // lifecycle reads DRAIN_DELAY_MS only when it is about to run Phase 2.
      Object.defineProperty(SysEnv, 'DRAIN_DELAY_MS', { get: () => { events.push('phase2:drain-delay'); return 0; } });
      SysEnv.IN_FLIGHT_TIMEOUT_MS = 5_000;

      const taskRegistry = new TaskRegistryService();
      taskRegistry.registerStopHandler('cron-timers', () => {
        events.push('phase1:stop-timers');
      });

      const job = Promise.withResolvers();
      const inFlight = taskRegistry.runTracked('cron:classify', async () => {
        events.push('job:start');
        await job.promise;
        events.push('job:end');
      });

      let closeEntered = false;
      const keepAlive = setInterval(() => {}, 1_000);

      runApp(
        {
          get: (token) => {
            if (token === TaskRegistryService) return taskRegistry;
            throw new Error('not-registered');
          },
          getHttpServer: () => {
            events.push('phase3:start');
            return {
              close: (cb) => cb?.(),
              on: (ev, drained) => {
                if (ev !== 'close') return;
                // Drain HTTP first, then look at app.close() while the job is still held.
                setImmediate(() => {
                  events.push('http:drained');
                  drained();
                  setImmediate(() => {
                    events.push(closeEntered ? 'app.close:entered-early' : 'app.close:waiting');
                    job.resolve();
                  });
                });
              },
            };
          },
          close: async () => {
            closeEntered = true;
            events.push('phase4:app.close(active=' + taskRegistry.activeTaskCount + ')');
            await taskRegistry.beforeApplicationShutdown('SIGTERM');
          },
        },
        { mode: 'scheduler' },
      );

      process.on('exit', () => {
        clearInterval(keepAlive);
        void inFlight;
        console.log('__ORDER__' + JSON.stringify(events));
      });
      process.kill(process.pid, 'SIGTERM');
    `;

    const res = await runPreloadedScript(script, receiver.dsn);
    expect(res.exitCode).toBe(0);
    expect(orderOf(res.stdout)).toEqual([
      'job:start',
      'phase1:stop-timers',
      'phase3:start',
      'http:drained',
      'app.close:waiting',
      'job:end',
      'phase4:app.close(active=0)',
    ]);
  }, 20_000);

  it('T12: bootstrap() tracks scheduled callbacks and tells runApp the scheduler mode', async () => {
    const receiver = startReceiver();
    const script = `
      import 'reflect-metadata';
      import { Injectable, Module } from '@nestjs/common';
      import { SysEnv } from './env/src';
      import { bootstrap } from './nest/src/boot/bootstrap';
      import { TaskRegistryService } from './nest/src/task/task-registry.service';

      const events = [];
      SysEnv.PORT = 0;
      Object.defineProperty(SysEnv, 'DRAIN_DELAY_MS', { get: () => { events.push('phase2:drain-delay'); return 0; } });

      const job = Promise.withResolvers();
      // Short drain deadline: a missing stop handler then ends in a failed assertion instead of a test timeout.
      SysEnv.IN_FLIGHT_TIMEOUT_MS = 80;

      // Mirrors the public methods of @nestjs/schedule's SchedulerOrchestrator; nothing here installs the decorator.
      class Orchestrator {
        jobs = new Map();
        addCron(methodRef, options) { this.jobs.set(options.name, methodRef); }
        addInterval() {}
        addTimeout() {}
        closeCronJobs() {
          events.push('phase1:stop-crons');
          setImmediate(job.resolve);
        }
        clearIntervals() {}
        clearTimeouts() {}
      }
      Injectable()(Orchestrator);
      class Resource {
        onApplicationShutdown() { events.push('resource:closed'); }
      }
      Injectable()(Resource);
      class AppModule {}
      Module({ providers: [Orchestrator, Resource] })(AppModule);

      const app = await bootstrap(AppModule, undefined, { mode: 'scheduler', validation: 'standard-schema' });
      const orchestrator = app.get(Orchestrator);
      orchestrator.addCron(async () => {
        await job.promise;
        events.push('job:end');
      }, { name: 'sync', cronTime: '0 * * * *' });
      void orchestrator.jobs.get('sync')();
      events.push('tracked=' + app.get(TaskRegistryService).activeTaskNames.join(','));

      process.on('exit', () => console.log('__ORDER__' + JSON.stringify(events)));
      process.kill(process.pid, 'SIGTERM');
    `;

    const res = await runPreloadedScript(script, receiver.dsn);
    expect(res.exitCode).toBe(0);
    expect(orderOf(res.stdout)).toEqual(['tracked=cron:sync', 'phase1:stop-crons', 'job:end', 'resource:closed']);
  }, 30_000);

  const lastDrainCases: Array<[string, 'api' | 'grpc', 'http' | 'grpc']> = [
    ['T13', 'api', 'http'],
    ['T15', 'grpc', 'grpc'],
  ];

  it.each(lastDrainCases)(
    '%s: %s mode keeps the drain delay and app.close() waits for the %s drain after the tasks are done',
    async (_id, mode, last) => {
      const receiver = startReceiver();
      const res = await runPreloadedScript(serverDrainsLastScript(mode, last), receiver.dsn);
      expect(res.exitCode).toBe(0);
      expect(orderOf(res.stdout)).toEqual([
        'job:start',
        'phase1:stop-timers',
        'phase2:drain-delay',
        'phase2:waiting',
        'phase2:delay-complete',
        'phase3:start',
        'job:end',
        `app.close:waiting-for-${last}`,
        `${last}:drained`,
        'phase4:app.close(active=0)',
      ]);
    },
    20_000,
  );

  it('T14: runApp passes IN_FLIGHT_TIMEOUT_MS to the drain, and Phase 4 does not wait for a stuck task again', async () => {
    const receiver = startReceiver();
    const script = `
      import { SysEnv } from './env/src';
      import { runApp } from './nest/src/boot/lifecycle';
      import { TaskRegistryService } from './nest/src/task/task-registry.service';

      const events = [];
      SysEnv.IN_FLIGHT_TIMEOUT_MS = 30;

      const taskRegistry = new TaskRegistryService();
      const stuck = Promise.withResolvers();
      void taskRegistry.runTracked('cron:stuck', () => stuck.promise);
      const keepAlive = setInterval(() => {}, 1_000);

      runApp(
        {
          get: (token) => {
            if (token === TaskRegistryService) return taskRegistry;
            throw new Error('not-registered');
          },
          getHttpServer: () => ({
            close: (cb) => cb?.(),
            on: (ev, drained) => { if (ev === 'close') drained(); },
          }),
          close: async () => {
            // The drain's own 30ms deadline always expires before this much later upper bound.
            const bound = Promise.withResolvers();
            const boundTimer = setTimeout(() => bound.resolve('hung'), 500);
            const outcome = await Promise.race([
              taskRegistry.beforeApplicationShutdown('SIGTERM').then(() => 'cached'),
              bound.promise,
            ]);
            clearTimeout(boundTimer);
            events.push('phase4:beforeShutdown-' + outcome + '(active=' + taskRegistry.activeTaskCount + ')');
            stuck.resolve();
          },
        },
        { mode: 'scheduler' },
      );

      process.on('exit', () => {
        clearInterval(keepAlive);
        console.log('__ORDER__' + JSON.stringify(events));
      });
      process.kill(process.pid, 'SIGTERM');
    `;

    const res = await runPreloadedScript(script, receiver.dsn);
    expect(res.exitCode).toBe(0);
    expect(orderOf(res.stdout)).toEqual(['phase4:beforeShutdown-cached(active=1)']);
  }, 20_000);
});
