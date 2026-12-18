import { configureLogging } from '@app/nest/logging';

import {
  attachSentryTransportMonitor,
  captureFatalException,
  evaluateSentryStartupContract,
  flushSentry,
  isValidSentryDsn,
  normalizeEnvValue,
  resolveSentryConfig,
  sendSentryProbe,
  SentryStartupContractError,
  wrapSentryBeforeSend,
} from './sentry-runtime';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as Sentry from '@sentry/bun';
import { afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { VirtualTimeScheduler } from 'rxjs';

import type { SentryTransportFailure } from './sentry-runtime';

interface CapturedEnvelopeEvent {
  readonly event_id?: string;
  readonly release?: string;
  readonly environment?: string;
  readonly server_name?: string;
  readonly user?: { readonly id?: string; readonly email?: string };
  readonly tags?: Readonly<Record<string, string>>;
  readonly exception?: {
    readonly values?: ReadonlyArray<{ readonly type?: string; readonly value?: string }>;
  };
  readonly rawBody: string;
}

function parseEnvelopeEvents(
  rawBuffer: Uint8Array<ArrayBuffer>,
  contentEncoding: string | null,
): CapturedEnvelopeEvent[] {
  const bytes = contentEncoding === 'gzip' ? Bun.gunzipSync(rawBuffer) : rawBuffer;
  const text = new TextDecoder().decode(bytes);
  const lines = text.split('\n').filter((line) => line.length > 0);
  const events: CapturedEnvelopeEvent[] = [];

  for (let i = 1; i + 1 < lines.length; i += 2) {
    const headerLine = lines[i];
    const payloadLine = lines[i + 1];
    if (!headerLine || !payloadLine) continue;
    try {
      const itemHeader = JSON.parse(headerLine) as { type?: string };
      if (itemHeader.type !== 'event') continue;
      const payload = JSON.parse(payloadLine) as Record<string, unknown>;
      events.push({
        ...(payload as Omit<CapturedEnvelopeEvent, 'rawBody'>),
        rawBody: payloadLine,
      });
    } catch {
      // Ignore non-JSON envelope items such as attachments.
    }
  }
  return events;
}

function startFakeSentryServer(
  handler: (events: CapturedEnvelopeEvent[], req: Request) => Response | Promise<Response>,
) {
  const receivedEvents: CapturedEnvelopeEvent[] = [];
  let totalEventRequests = 0;

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const raw = new Uint8Array(await req.arrayBuffer());
      const events = parseEnvelopeEvents(raw, req.headers.get('content-encoding'));
      if (events.length > 0) {
        totalEventRequests += 1;
        receivedEvents.push(...events);
      }
      return handler(events, req);
    },
  });

  const dsn = `http://SYNTHETIC_SECRET_TOKEN@127.0.0.1:${server.port}/1`;
  return {
    server,
    dsn,
    receivedEvents,
    getTotalEventRequests: () => totalEventRequests,
  };
}

function baseIntegrationsFilter(defaults: Array<{ name: string }>) {
  return defaults.filter(
    (integration) =>
      integration.name !== 'Dedupe' &&
      integration.name !== 'OnUncaughtException' &&
      integration.name !== 'OnUnhandledRejection',
  );
}

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');

describe('sentry-runtime (LIBS-SPEC-003 S1)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origEnv = { ...process.env };

  beforeAll(async () => {
    await configureLogging('debug');
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    try {
      await Sentry.close(200);
    } catch {
      // ignore cleanup error
    }
    Sentry.setCurrentClient(undefined as never);

    for (const key of [
      'SENTRY_DSN',
      'SENTRY_RELEASE',
      'GIT_COMMIT',
      'COMMIT_SHA',
      'RENDER_GIT_COMMIT',
      'GITHUB_SHA',
      'APP_NAME',
      'SENTRY_SERVER_NAME',
      'SERVICE_NAME',
      'OTEL_SERVICE_NAME',
      'SENTRY_ENVIRONMENT',
      'APP_ENV',
      'NODE_ENV',
      'SENTRY_REQUIRED',
    ]) {
      if (origEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = origEnv[key];
      }
    }
  });

  it('T1: resolveSentryConfig handles empty strings, priority chains, and missing package.json', () => {
    expect(normalizeEnvValue(undefined)).toBeUndefined();
    expect(normalizeEnvValue('   ')).toBeUndefined();
    expect(normalizeEnvValue(' v1.0.0 ')).toBe('v1.0.0');

    // (a) release fallback chain when SENTRY_RELEASE is whitespace
    expect(
      resolveSentryConfig(
        {
          SENTRY_RELEASE: '   ',
          GIT_COMMIT: 'git-1',
          COMMIT_SHA: 'commit-2',
          RENDER_GIT_COMMIT: 'render-3',
          GITHUB_SHA: 'gh-4',
        },
        { name: 'svc', version: '1.2.3' },
      ).release,
    ).toBe('git-1');
    expect(
      resolveSentryConfig(
        { SENTRY_RELEASE: '', COMMIT_SHA: 'commit-2', RENDER_GIT_COMMIT: 'render-3' },
        { name: 'svc', version: '1.2.3' },
      ).release,
    ).toBe('commit-2');
    expect(
      resolveSentryConfig({ RENDER_GIT_COMMIT: 'render-3', GITHUB_SHA: 'gh-4' }, { name: 'svc', version: '1.2.3' })
        .release,
    ).toBe('render-3');
    expect(resolveSentryConfig({ GITHUB_SHA: 'gh-4' }, { name: 'svc', version: '1.2.3' }).release).toBe('gh-4');
    expect(resolveSentryConfig({}, { name: 'svc', version: '1.2.3' }).release).toBe('svc@1.2.3');
    expect(resolveSentryConfig({}, { name: 'svc', version: '  ' }).release).toBeUndefined();

    // (b) serverName fallback chain
    expect(
      resolveSentryConfig(
        { APP_NAME: 'app-1', SENTRY_SERVER_NAME: 'sn-2', SERVICE_NAME: 'svc-3', OTEL_SERVICE_NAME: 'otel-4' },
        { name: 'pkg-5' },
      ).serverName,
    ).toBe('app-1');
    expect(
      resolveSentryConfig({ SENTRY_SERVER_NAME: 'sn-2', SERVICE_NAME: 'svc-3' }, { name: 'pkg-5' }).serverName,
    ).toBe('sn-2');
    expect(
      resolveSentryConfig({ SERVICE_NAME: 'svc-3', OTEL_SERVICE_NAME: 'otel-4' }, { name: 'pkg-5' }).serverName,
    ).toBe('svc-3');
    expect(resolveSentryConfig({ OTEL_SERVICE_NAME: 'otel-4' }, { name: 'pkg-5' }).serverName).toBe('otel-4');
    expect(resolveSentryConfig({}, { name: 'pkg-5' }).serverName).toBe('pkg-5');

    // (c) environment fallback chain
    expect(resolveSentryConfig({ SENTRY_ENVIRONMENT: 'stg', APP_ENV: 'prod', NODE_ENV: 'test' }).environment).toBe(
      'stg',
    );
    expect(resolveSentryConfig({ APP_ENV: 'staging', NODE_ENV: 'test' }).environment).toBe('staging');
    expect(resolveSentryConfig({ NODE_ENV: 'production' }).environment).toBe('production');
    expect(resolveSentryConfig({}).environment).toBe('development');

    // (d) missing package.json degrades cleanly without throwing
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-no-pkg-'));
    const prevCwd = process.cwd();
    try {
      process.chdir(emptyDir);
      const resolved = resolveSentryConfig({});
      expect(resolved.release).toBeUndefined();
      expect(resolved.serverName).toBeUndefined();
      expect(resolved.environment).toBe('development');
      expect(resolved.required).toBe(false);
    } finally {
      process.chdir(prevCwd);
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // evaluateSentryStartupContract: SENTRY_RELEASE_MISSING is NEVER fatal even when required=true
    const releaseDiag = evaluateSentryStartupContract({
      dsn: 'https://abc@sentry.example.com/1',
      environment: 'production',
      required: true,
    });
    expect(releaseDiag).toHaveLength(1);
    expect(releaseDiag[0]?.code).toBe('SENTRY_RELEASE_MISSING');
    expect(releaseDiag[0]?.fatal).toBe(false);
  });

  it('T2: isValidSentryDsn & Bun.spawn preload guard enforce startup contracts without leaking DSN', async () => {
    expect(isValidSentryDsn('ftp://k@h/1')).toBe(false);
    expect(isValidSentryDsn('https://k@h/abc')).toBe(false);
    expect(isValidSentryDsn('https://k @h/1')).toBe(false);
    expect(isValidSentryDsn('https://@h/1')).toBe(false);
    expect(isValidSentryDsn('https://k@h/')).toBe(false);
    expect(isValidSentryDsn('https://k@sentry.example.com/42')).toBe(true);
    expect(isValidSentryDsn('http://key123@127.0.0.1:9000/1')).toBe(true);

    const runPreloadSubprocess = async (envOverrides: Record<string, string>, cwd = REPO_ROOT) => {
      const proc = Bun.spawn(
        [
          process.execPath,
          '--preload',
          path.join(REPO_ROOT, 'instrument.ts'),
          '-e',
          'console.log("preload-ready"); process.exit(0);',
        ],
        {
          cwd,
          env: {
            ...process.env,
            ...envOverrides,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    // (b1) SENTRY_REQUIRED=true + invalid DSN -> non-zero exit and zero leaked DSN/secret in stderr
    const invalidDsn = 'ftp://TOP_SECRET_CRED_991@bad.sentry.invalid/abc';
    const resInvalid = await runPreloadSubprocess({
      SENTRY_DSN: invalidDsn,
      SENTRY_REQUIRED: 'true',
      NODE_ENV: 'production',
    });
    expect(resInvalid.exitCode).not.toBe(0);
    expect(resInvalid.stderr).toContain('SENTRY_DSN_INVALID');
    expect(resInvalid.stderr).not.toContain('TOP_SECRET_CRED_991');
    expect(resInvalid.stderr).not.toContain(invalidDsn);

    // (b2) SENTRY_REQUIRED=true + production + missing DSN -> non-zero exit
    const resMissingProd = await runPreloadSubprocess({
      SENTRY_DSN: '',
      SENTRY_REQUIRED: 'true',
      NODE_ENV: 'production',
    });
    expect(resMissingProd.exitCode).not.toBe(0);
    expect(resMissingProd.stderr).toContain('SENTRY_DSN_MISSING_IN_DEPLOYED_ENV');

    // (b3) LOG_LEVEL=debug + development + missing DSN -> exit 0 + skipped debug log
    const resSkipped = await runPreloadSubprocess({
      SENTRY_DSN: '',
      SENTRY_REQUIRED: 'false',
      NODE_ENV: 'development',
      LOG_LEVEL: 'debug',
    });
    expect(resSkipped.exitCode).toBe(0);
    expect(resSkipped.stdout).toContain('preload-ready');
    expect(resSkipped.stdout + resSkipped.stderr).toContain('skipped (SENTRY_DSN not set)');

    // (c) SENTRY_REQUIRED=true + valid DSN + missing release (empty cwd so no package.json) -> exit 0 + warning
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-preload-norelease-'));
    try {
      const resNoRelease = await runPreloadSubprocess(
        {
          SENTRY_DSN: 'http://SYNTHETIC_KEY@127.0.0.1:9/1',
          SENTRY_REQUIRED: 'true',
          SENTRY_RELEASE: '',
          GIT_COMMIT: '',
          COMMIT_SHA: '',
          RENDER_GIT_COMMIT: '',
          GITHUB_SHA: '',
          NODE_ENV: 'production',
        },
        emptyDir,
      );
      expect(resNoRelease.exitCode).toBe(0);
      expect(resNoRelease.stdout).toContain('preload-ready');
      expect(resNoRelease.stderr).toContain('SENTRY_RELEASE_MISSING');
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // Also verify typed SentryStartupContractError construction
    const contractErr = new SentryStartupContractError('SENTRY_DSN_INVALID', 'redacted');
    expect(contractErr.code).toBe('SENTRY_DSN_INVALID');
    expect(contractErr.name).toBe('SentryStartupContractError');
  });

  it('T3: afterSendEvent throttles rejected/429/closed-port alerts per bucket to stderr without leaking secrets', async () => {
    let statusToReturn = 403;
    const fakeServer = startFakeSentryServer((events) => {
      if (events.length === 0) {
        return new Response(null, { status: 200 });
      }
      if (statusToReturn === 429) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'Retry-After': '60' },
        });
      }
      return new Response('err', { status: statusToReturn });
    });
    cleanups.push(() => fakeServer.server.stop(true));

    const stderrLines: string[] = [];
    const origError = console.error;
    const origWarn = console.warn;
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.error = origError;
      console.warn = origWarn;
    });

    Sentry.init({
      dsn: fakeServer.dsn,
      integrations: baseIntegrationsFilter,
    });
    const client = Sentry.getClient()!;
    const scheduler = new VirtualTimeScheduler();
    const observed: SentryTransportFailure[] = [];
    const detach = attachSentryTransportMonitor(client, {
      cooldownMs: 60_000,
      scheduler,
      onFailure: (f) => observed.push(f),
    });
    cleanups.push(detach);

    // (a) HTTP 403 twice in the same 60s window -> 1 alert
    statusToReturn = 403;
    const piiSecret = 'RAW_USER_PII_DO_NOT_LEAK';
    Sentry.captureException(new Error(`err-1 ${piiSecret}`));
    await flushSentry(1500);
    Sentry.captureException(new Error(`err-2 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(1);

    // Different bucket (HTTP 500) fires immediately within same window
    statusToReturn = 500;
    Sentry.captureException(new Error(`err-500 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_500')).toHaveLength(1);

    // Advance VirtualTimeScheduler beyond 60s cooldown so throttleTime expiry action runs
    scheduler.flush();
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(1);
    statusToReturn = 403;
    Sentry.captureException(new Error(`err-3 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(2);

    // (b) HTTP 429 triggers http_429; 2nd call during SDK 60s rate limit sends NO HTTP request & triggers transport_or_ratelimited
    statusToReturn = 429;
    const requestsBefore429 = fakeServer.getTotalEventRequests();
    Sentry.captureException(new Error('rate-limit-1'));
    await flushSentry(1500);
    const requestsAfterFirst429 = fakeServer.getTotalEventRequests();
    expect(requestsAfterFirst429).toBe(requestsBefore429 + 1);
    expect(observed.filter((f) => f.bucket === 'http_429')).toHaveLength(1);

    Sentry.captureException(new Error('rate-limit-2-blocked-locally'));
    await flushSentry(1500);
    expect(fakeServer.getTotalEventRequests()).toBe(requestsAfterFirst429);
    expect(observed.filter((f) => f.bucket === 'transport_or_ratelimited')).toHaveLength(1);

    // (c) Closed port triggers transport_or_ratelimited cleanly (with fresh scheduler window)
    await Sentry.close(200);
    detach();
    const deadServer = startFakeSentryServer(() => new Response(null, { status: 200 }));
    const deadDsn = deadServer.dsn;
    await deadServer.server.stop(true);
    Sentry.init({ dsn: deadDsn, integrations: baseIntegrationsFilter });
    const deadObserved: SentryTransportFailure[] = [];
    const detachDead = attachSentryTransportMonitor(Sentry.getClient()!, {
      cooldownMs: 60_000,
      onFailure: (f) => deadObserved.push(f),
    });
    cleanups.push(detachDead);
    Sentry.captureException(new Error('closed-port'));
    await flushSentry(1500);
    expect(deadObserved).toHaveLength(1);
    expect(deadObserved[0]?.bucket).toBe('transport_or_ratelimited');

    // (d) No secrets or PII leaked into stderr logs
    const joinedStderr = Bun.stripANSI(stderrLines.join('\n'));
    expect(joinedStderr).toContain('[http_403]');
    expect(joinedStderr).toContain('[http_500]');
    expect(joinedStderr).toContain('[http_429]');
    expect(joinedStderr).toContain('[transport_or_ratelimited]');
    expect(joinedStderr).not.toContain('SYNTHETIC_SECRET_TOKEN');
    expect(joinedStderr).not.toContain(piiSecret);
  });

  it('T5: sendSentryProbe negative matrix distinguishes all 7 non-success failure modes accurately', async () => {
    // 6. dsn_not_set
    delete process.env.SENTRY_DSN;
    const noDsn = await sendSentryProbe();
    expect(noDsn).toMatchObject({
      success: false,
      reason: 'dsn_not_set',
      flushed: false,
    });
    expect(noDsn.message.length).toBeGreaterThan(0);

    // 7. client_not_initialized
    process.env.SENTRY_DSN = 'http://SYNTHETIC_KEY@127.0.0.1:9/1';
    Sentry.setCurrentClient(undefined as never);
    const noClient = await sendSentryProbe();
    expect(noClient).toMatchObject({
      success: false,
      reason: 'client_not_initialized',
      flushed: false,
    });

    // 1. HTTP 403 & 2. HTTP 429
    let serverStatus = 403;
    const fakeServer = startFakeSentryServer((events) => {
      if (events.length === 0) return new Response(null, { status: 200 });
      return new Response('nope', { status: serverStatus });
    });
    cleanups.push(() => fakeServer.server.stop(true));

    process.env.SENTRY_DSN = fakeServer.dsn;
    Sentry.init({ dsn: fakeServer.dsn, integrations: baseIntegrationsFilter });

    const res403 = await sendSentryProbe({ timeoutMs: 1500 });
    expect(res403).toMatchObject({
      success: false,
      reason: 'http_rejected',
      httpStatus: 403,
      flushed: true,
    });
    expect(res403.eventId).toBeTruthy();

    serverStatus = 429;
    const res429 = await sendSentryProbe({ timeoutMs: 1500 });
    expect(res429).toMatchObject({
      success: false,
      reason: 'http_rejected',
      httpStatus: 429,
      flushed: true,
    });

    // 4. beforeSend returns null -> filtered_by_before_send
    await Sentry.close(200);
    Sentry.init({
      dsn: fakeServer.dsn,
      integrations: baseIntegrationsFilter,
      beforeSend: wrapSentryBeforeSend<Sentry.ErrorEvent, Sentry.EventHint>(() => null),
    });
    const resFiltered = await sendSentryProbe({ timeoutMs: 1500 });
    expect(resFiltered).toMatchObject({
      success: false,
      reason: 'filtered_by_before_send',
      flushed: false,
    });

    // 5. flush_timeout when server hangs beyond timeoutMs
    await Sentry.close(200);
    const hangingServer = startFakeSentryServer(async () => {
      await Bun.sleep(600);
      return new Response(JSON.stringify({ id: 'slow' }), { status: 200 });
    });
    cleanups.push(() => hangingServer.server.stop(true));
    process.env.SENTRY_DSN = hangingServer.dsn;
    Sentry.init({ dsn: hangingServer.dsn, integrations: baseIntegrationsFilter });
    const resTimeout = await sendSentryProbe({ timeoutMs: 60 });
    expect(resTimeout).toMatchObject({
      success: false,
      reason: 'flush_timeout',
      flushed: false,
    });

    // 3. closed port -> delivery_unconfirmed
    await Sentry.close(200);
    const closedServer = startFakeSentryServer(() => new Response(null, { status: 200 }));
    const closedDsn = closedServer.dsn;
    await closedServer.server.stop(true);
    process.env.SENTRY_DSN = closedDsn;
    Sentry.init({ dsn: closedDsn, integrations: baseIntegrationsFilter });
    const resClosed = await sendSentryProbe({ timeoutMs: 1500 });
    expect(resClosed).toMatchObject({
      success: false,
      reason: 'delivery_unconfirmed',
      flushed: true,
    });
  });

  it('T6: end-to-end preload structural filtering strips raw PII & secrets while preserving metadata and integrations contract', async () => {
    const fakeServer = startFakeSentryServer(() => new Response(JSON.stringify({ id: 'evt1' }), { status: 200 }));
    cleanups.push(() => fakeServer.server.stop(true));

    const script = `
      import * as Sentry from '@sentry/bun';
      import { captureFatalException, flushSentry } from './nest/src/sentry/sentry-runtime';

      const client = Sentry.getClient();
      if (!client) throw new Error('Expected initialized Sentry client');
      const opts = client.getOptions();
      const integrationNames = (opts.integrations ?? []).map((i) => i.name);

      const rawError = new Error('Authorization: Bearer sk-live-secret-999 user said hello');
      if (!rawError.message.includes('sk-live-secret-999')) {
        throw new Error('Expected raw error to contain sensitive token pre-send');
      }

      Sentry.setUser({ id: 'usr_987', email: 'secret-user@example.com', ip_address: '10.0.0.9' });
      const eventId = captureFatalException(rawError, {
        userId: 'usr_987',
        tags: { safe_tag: 'billing_ok' },
      });
      await flushSentry(1500);

      console.log(JSON.stringify({
        eventId,
        hasTracesSampleRate: 'tracesSampleRate' in opts && opts.tracesSampleRate !== undefined,
        hasTracesSampler: 'tracesSampler' in opts && opts.tracesSampler !== undefined,
        hasDedupe: integrationNames.includes('Dedupe'),
        hasOnUncaught: integrationNames.includes('OnUncaughtException'),
        hasOnRejection: integrationNames.includes('OnUnhandledRejection'),
      }));
    `;

    const proc = Bun.spawn([process.execPath, '--preload', path.join(REPO_ROOT, 'instrument.ts'), '-e', script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        SENTRY_DSN: fakeServer.dsn,
        SENTRY_RELEASE: 'rel-t6-1.0.0',
        SENTRY_ENVIRONMENT: 'staging',
        APP_NAME: 't6-service',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(exitCode).toBe(0);
    expect(stderr).not.toContain('SYNTHETIC_SECRET_TOKEN');

    const jsonLine = stdout
      .trim()
      .split('\n')
      .find((l) => l.startsWith('{'));
    expect(jsonLine).toBeDefined();
    const meta = JSON.parse(jsonLine!) as {
      eventId: string;
      hasTracesSampleRate: boolean;
      hasTracesSampler: boolean;
      hasDedupe: boolean;
      hasOnUncaught: boolean;
      hasOnRejection: boolean;
    };

    expect(meta.eventId).toBeTruthy();
    expect(meta.hasTracesSampleRate).toBe(false);
    expect(meta.hasTracesSampler).toBe(false);
    expect(meta.hasDedupe).toBe(false);
    expect(meta.hasOnUncaught).toBe(false);
    expect(meta.hasOnRejection).toBe(false);

    const delivered = fakeServer.receivedEvents.find((e) => e.event_id === meta.eventId);
    expect(delivered).toBeDefined();
    expect(delivered!.rawBody).not.toContain('sk-live-secret-999');
    expect(delivered!.rawBody).not.toContain('secret-user@example.com');
    expect(delivered!.rawBody).not.toContain('10.0.0.9');
    expect(delivered!.exception?.values?.[0]?.type).toBe('Error');
    expect(delivered!.release).toBe('rel-t6-1.0.0');
    expect(delivered!.environment).toBe('staging');
    expect(delivered!.server_name).toBe('t6-service');
    expect(delivered!.user).toEqual({ id: 'usr_987' });
    expect(delivered!.tags?.safe_tag).toBe('billing_ok');
  });
});
