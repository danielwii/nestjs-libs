import { devFormatter } from '@app/utils/log-formatter';

import {
  attachSentryTransportMonitor,
  captureFatalException,
  evaluateSentryStartupContract,
  flushSentry,
  isValidSentryDsn,
  normalizeEnvValue,
  recordBeforeSendDrop,
  resolveSentryConfig,
  sendSentryProbe,
  SentryStartupContractError,
  wrapSentryBeforeSend,
} from './sentry-runtime';
import { startSentryTestReceiver } from './sentry-test-receiver.fixture';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { configure, getConsoleSink, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';
import { VirtualTimeScheduler } from 'rxjs';

import type { SentryTransportFailure } from './sentry-runtime';
import type { CapturedEnvelopeEvent } from './sentry-test-receiver.fixture';

function baseIntegrationsFilter(defaults: Array<{ name: string }>) {
  return defaults.filter(
    (integration) =>
      integration.name !== 'Dedupe' &&
      integration.name !== 'OnUncaughtException' &&
      integration.name !== 'OnUnhandledRejection',
  );
}

const REPO_ROOT = path.resolve(import.meta.dir, '../../..');

const CLEAN_SENTRY_ENV: Record<string, string> = {
  SENTRY_DSN: '',
  SENTRY_REQUIRED: '',
  SENTRY_ENVIRONMENT: '',
  APP_ENV: '',
  NODE_ENV: '',
  SENTRY_RELEASE: '',
  GIT_COMMIT: '',
  COMMIT_SHA: '',
  RENDER_GIT_COMMIT: '',
  GITHUB_SHA: '',
  APP_NAME: '',
  SENTRY_SERVER_NAME: '',
  SERVICE_NAME: '',
  OTEL_SERVICE_NAME: '',
  LOG_LEVEL: 'info',
  SENTRY_TRACES_SAMPLE_RATE: '',
};

describe('sentry-runtime (LIBS-SPEC-003 S1)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origEnv = { ...process.env };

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

    // (a) release fallback chain: SENTRY_RELEASE wins over GIT_COMMIT / COMMIT_SHA, whitespace ignored
    expect(
      resolveSentryConfig(
        {
          SENTRY_RELEASE: 'explicit-rel-0',
          GIT_COMMIT: 'git-1',
          COMMIT_SHA: 'commit-2',
        },
        { name: 'svc', version: '1.2.3' },
      ).release,
    ).toBe('explicit-rel-0');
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

    // (d) reads real package.json when present and degrades cleanly when missing
    const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-real-pkg-'));
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-no-pkg-'));
    const prevCwd = process.cwd();
    try {
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'real-pkg-svc', version: '2.3.4' }));
      process.chdir(pkgDir);
      const fromPkg = resolveSentryConfig({});
      expect(fromPkg.release).toBe('real-pkg-svc@2.3.4');
      expect(fromPkg.serverName).toBe('real-pkg-svc');

      process.chdir(emptyDir);
      const resolved = resolveSentryConfig({});
      expect(resolved.release).toBeUndefined();
      expect(resolved.serverName).toBeUndefined();
      expect(resolved.environment).toBe('development');
      expect(resolved.required).toBe(false);
    } finally {
      process.chdir(prevCwd);
      fs.rmSync(pkgDir, { recursive: true, force: true });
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

    const runPreloadSubprocess = async (
      envOverrides: Record<string, string>,
      cwd = REPO_ROOT,
      inlineScript = 'console.log("preload-ready"); process.exit(0);',
    ) => {
      const proc = Bun.spawn(
        [process.execPath, '--preload', path.join(REPO_ROOT, 'instrument.ts'), '-e', inlineScript],
        {
          cwd,
          env: {
            ...process.env,
            ...CLEAN_SENTRY_ENV,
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

    // (b1) SENTRY_REQUIRED=true + invalid DSN -> non-zero exit (SentryStartupContractError) and zero leaked DSN/secret
    const invalidDsn = 'ftp://TOP_SECRET_CRED_991@bad.sentry.invalid/abc';
    const resInvalid = await runPreloadSubprocess({
      SENTRY_DSN: invalidDsn,
      SENTRY_REQUIRED: 'true',
      NODE_ENV: 'production',
    });
    expect(resInvalid.exitCode).not.toBe(0);
    expect(resInvalid.stderr).toContain('SentryStartupContractError');
    expect(resInvalid.stderr).toContain('SENTRY_DSN_INVALID');
    expect(resInvalid.stdout + resInvalid.stderr).not.toContain('TOP_SECRET_CRED_991');
    expect(resInvalid.stdout + resInvalid.stderr).not.toContain(invalidDsn);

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

    // (c) SENTRY_REQUIRED=true + valid DSN + whitespace SENTRY_RELEASE (empty cwd) -> exit 0 + warning + event omits release (never re-read by SDK)
    const noReleaseReceiver = startSentryTestReceiver();
    cleanups.push(() => noReleaseReceiver.stop());
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-preload-norelease-'));
    try {
      const resNoRelease = await runPreloadSubprocess(
        {
          SENTRY_DSN: noReleaseReceiver.dsn,
          SENTRY_REQUIRED: 'true',
          SENTRY_RELEASE: '   ',
          GIT_COMMIT: '',
          COMMIT_SHA: '',
          RENDER_GIT_COMMIT: '',
          GITHUB_SHA: '',
          NODE_ENV: 'production',
        },
        emptyDir,
        `import { captureFatalException, flushSentry } from '${path.join(REPO_ROOT, 'nest/src/sentry/sentry-runtime')}';
         captureFatalException(new Error('t2-blank-release-check'));
         await flushSentry(1500);
         console.log('preload-ready');
         process.exit(0);`,
      );
      expect(resNoRelease.exitCode).toBe(0);
      expect(resNoRelease.stdout).toContain('preload-ready');
      expect(resNoRelease.stderr).toContain('SENTRY_RELEASE_MISSING');
      expect(noReleaseReceiver.events).toHaveLength(1);
      expect(noReleaseReceiver.events[0]?.release).toBeUndefined();
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // Also verify typed SentryStartupContractError construction
    const contractErr = new SentryStartupContractError('SENTRY_DSN_INVALID', 'redacted');
    expect(contractErr).toBeInstanceOf(Error);
    expect(contractErr).toBeInstanceOf(SentryStartupContractError);
    expect(contractErr.code).toBe('SENTRY_DSN_INVALID');
    expect(contractErr.name).toBe('SentryStartupContractError');
  }, 40_000);

  it('T3: afterSendEvent throttles rejected/429/closed-port alerts, mounts via preload, and does not hang scripts on 403', async () => {
    let statusToReturn = 403;
    const fakeServer = startSentryTestReceiver({
      onRequest: (events) => {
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
      },
    });
    cleanups.push(() => fakeServer.stop());

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    const origWarn = console.warn;
    console.log = (...args: unknown[]) => {
      stdoutLines.push(args.map((a) => String(a)).join(' '));
    };
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.log = origLog;
      console.error = origError;
      console.warn = origWarn;
    });
    await configure({
      reset: true,
      sinks: { console: getConsoleSink({ formatter: devFormatter }) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: ['console'], lowestLevel: 'warning' },
        { category: [], sinks: ['console'], lowestLevel: 'debug' },
      ],
    });
    cleanups.push(async () => {
      await resetLogTape();
    });

    Sentry.init({
      dsn: fakeServer.dsn,
      integrations: baseIntegrationsFilter,
    });
    const client = Sentry.getClient()!;
    const scheduler = new VirtualTimeScheduler(undefined, 59_999);
    const observed: SentryTransportFailure[] = [];
    // Omit cooldownMs so default 60_000ms window is exercised directly against VirtualTimeScheduler boundaries
    const detach = attachSentryTransportMonitor(client, {
      scheduler,
      onFailure: (f) => observed.push(f),
    });
    cleanups.push(detach);

    // (a) HTTP 403 & HTTP 500 throttled per bucket at t=0, still throttled at t=59_999ms, and BOTH recover after t=60_000ms
    statusToReturn = 403;
    const piiSecret = 'RAW_USER_PII_DO_NOT_LEAK';
    Sentry.captureException(new Error(`err-1 ${piiSecret}`));
    await flushSentry(1500);
    Sentry.captureException(new Error(`err-2 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(1);

    statusToReturn = 500;
    Sentry.captureException(new Error(`err-500-1 ${piiSecret}`));
    await flushSentry(1500);
    Sentry.captureException(new Error(`err-500-2 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_500')).toHaveLength(1);

    // Before 60_000ms (maxFrames = 59_999): cooldown timers have NOT fired yet -> retries remain suppressed
    scheduler.flush();
    statusToReturn = 403;
    Sentry.captureException(new Error(`err-before-60s-403 ${piiSecret}`));
    await flushSentry(1500);
    statusToReturn = 500;
    Sentry.captureException(new Error(`err-before-60s-500 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(1);
    expect(observed.filter((f) => f.bucket === 'http_500')).toHaveLength(1);

    // Advance VirtualTimeScheduler past 60_000ms -> BOTH buckets expire and emit their next failure
    scheduler.maxFrames = 60_001;
    scheduler.flush();
    statusToReturn = 403;
    Sentry.captureException(new Error(`err-3 ${piiSecret}`));
    await flushSentry(1500);
    statusToReturn = 500;
    Sentry.captureException(new Error(`err-500-3 ${piiSecret}`));
    await flushSentry(1500);
    expect(observed.filter((f) => f.bucket === 'http_403')).toHaveLength(2);
    expect(observed.filter((f) => f.bucket === 'http_500')).toHaveLength(2);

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

    // (c) Closed port triggers transport_or_ratelimited cleanly
    await Sentry.close(200);
    detach();
    const deadServer = startSentryTestReceiver();
    const deadDsn = deadServer.dsn;
    await deadServer.stop();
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

    // (d) Exact per-bucket stderr line counts and zero leaked secrets/PII in stdout or stderr
    const strippedStderrLines = stderrLines.map((line) => Bun.stripANSI(line));
    const joinedStderr = strippedStderrLines.join('\n');
    const joinedStdout = Bun.stripANSI(stdoutLines.join('\n'));
    expect(strippedStderrLines.filter((line) => line.includes('[http_403]'))).toHaveLength(2);
    expect(strippedStderrLines.filter((line) => line.includes('[http_500]'))).toHaveLength(2);
    expect(strippedStderrLines.filter((line) => line.includes('[http_429]'))).toHaveLength(1);
    expect(strippedStderrLines.filter((line) => line.includes('[transport_or_ratelimited]'))).toHaveLength(2);
    expect(joinedStdout + joinedStderr).not.toContain('SYNTHETIC_SECRET_TOKEN');
    expect(joinedStdout + joinedStderr).not.toContain(piiSecret);

    // (e) Real instrument.ts preload mounts monitor AND exits naturally on 403 without 60s timer hang (A4)
    const preload403Server = startSentryTestReceiver({
      onRequest: () => new Response('rejected', { status: 403 }),
    });
    cleanups.push(() => preload403Server.stop());
    const preloadStartMs = Date.now();
    const proc403 = Bun.spawn(
      [
        process.execPath,
        '--preload',
        path.join(REPO_ROOT, 'instrument.ts'),
        '-e',
        `import { captureFatalException, flushSentry } from './nest/src/sentry/sentry-runtime';
         captureFatalException(new Error('standalone-403-secret RAW_PRELOAD_PII'));
         await flushSentry(1500);`,
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          ...CLEAN_SENTRY_ENV,
          SENTRY_DSN: preload403Server.dsn,
          SENTRY_RELEASE: 't3-preload@1.0.0',
          NODE_ENV: 'test',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [preloadExit, preloadStdout, preloadStderr] = await Promise.all([
      proc403.exited,
      new Response(proc403.stdout).text(),
      new Response(proc403.stderr).text(),
    ]);
    expect(preloadExit).toBe(0);
    // tells a hang from slow start-up on a busy machine
    expect(Date.now() - preloadStartMs).toBeLessThan(15_000);
    const strippedPreloadStderr = Bun.stripANSI(preloadStderr);
    const strippedPreloadStdout = Bun.stripANSI(preloadStdout);
    expect(strippedPreloadStderr).toContain('[http_403]');
    expect(strippedPreloadStdout + strippedPreloadStderr).not.toContain('SYNTHETIC_SECRET_TOKEN');
    expect(strippedPreloadStdout + strippedPreloadStderr).not.toContain('RAW_PRELOAD_PII');
  }, 40_000);

  it('T5: sendSentryProbe negative matrix distinguishes all failure reason codes and prefers initialized client options (A5)', async () => {
    // dsn_not_set
    delete process.env.SENTRY_DSN;
    const noDsn = await sendSentryProbe();
    expect(noDsn).toMatchObject({
      success: false,
      reason: 'dsn_not_set',
      flushed: false,
    });
    expect(noDsn.message.length).toBeGreaterThan(0);

    // dsn_invalid
    process.env.SENTRY_DSN = 'ftp://SYNTHETIC_KEY@invalid-dsn.local/abc';
    const invalidDsnRes = await sendSentryProbe();
    expect(invalidDsnRes).toMatchObject({
      success: false,
      reason: 'dsn_invalid',
      flushed: false,
    });
    expect(invalidDsnRes.message.length).toBeGreaterThan(0);

    // client_not_initialized
    process.env.SENTRY_DSN = 'http://SYNTHETIC_KEY@127.0.0.1:9/1';
    Sentry.setCurrentClient(undefined as never);
    const noClient = await sendSentryProbe();
    expect(noClient).toMatchObject({
      success: false,
      reason: 'client_not_initialized',
      flushed: false,
    });
    expect(noClient.message.length).toBeGreaterThan(0);

    // HTTP 403 & HTTP 429 + A5 metadata source-of-truth from initialized client options
    let serverStatus = 403;
    let injectUnrelatedDropDuringProbe = false;
    const fakeServer = startSentryTestReceiver({
      onRequest: (events) => {
        if (events.length === 0) return new Response(null, { status: 200 });
        if (injectUnrelatedDropDuringProbe) {
          injectUnrelatedDropDuringProbe = false;
          recordBeforeSendDrop('unrelated-drop-event-id');
        }
        return new Response('nope', { status: serverStatus });
      },
    });
    cleanups.push(() => fakeServer.stop());

    process.env.SENTRY_DSN = fakeServer.dsn;
    Sentry.init({
      dsn: fakeServer.dsn,
      release: 'client-bound-rel@1.0.0',
      environment: 'client-env',
      serverName: 'client-svc',
      integrations: baseIntegrationsFilter,
    });
    // Mutate env AFTER init -> probe MUST still report the initialized client's options (A5)
    process.env.SENTRY_RELEASE = 'mutated-env-rel@9.9.9';
    process.env.SENTRY_ENVIRONMENT = 'mutated-env';
    process.env.APP_NAME = 'mutated-svc';

    const res403 = await sendSentryProbe({ timeoutMs: 1500 });
    expect(res403).toMatchObject({
      success: false,
      reason: 'http_rejected',
      httpStatus: 403,
      flushed: true,
      release: 'client-bound-rel@1.0.0',
      environment: 'client-env',
      serverName: 'client-svc',
    });
    expect(res403.eventId).toBeTruthy();
    expect(res403.message.length).toBeGreaterThan(0);
    expect(fakeServer.events.some((e) => e.event_id === res403.eventId)).toBe(true);

    // Unrelated drop eventId occurring mid-probe must NOT mark a passing HTTP 200 probe as filtered_by_before_send
    serverStatus = 200;
    injectUnrelatedDropDuringProbe = true;
    const res200WithUnrelatedDrop = await sendSentryProbe({ timeoutMs: 1500 });
    expect(res200WithUnrelatedDrop).toMatchObject({
      success: true,
      httpStatus: 200,
      flushed: true,
    });

    serverStatus = 429;
    const res429 = await sendSentryProbe({ timeoutMs: 1500 });
    expect(res429).toMatchObject({
      success: false,
      reason: 'http_rejected',
      httpStatus: 429,
      flushed: true,
    });
    expect(res429.message.length).toBeGreaterThan(0);

    // beforeSend returns null -> filtered_by_before_send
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
    expect(resFiltered.message.length).toBeGreaterThan(0);

    // flush_timeout when server hangs beyond timeoutMs
    await Sentry.close(200);
    const hangingServer = startSentryTestReceiver({ delayMs: 600 });
    cleanups.push(() => hangingServer.stop());
    process.env.SENTRY_DSN = hangingServer.dsn;
    Sentry.init({ dsn: hangingServer.dsn, integrations: baseIntegrationsFilter });
    const resTimeout = await sendSentryProbe({ timeoutMs: 60 });
    expect(resTimeout).toMatchObject({
      success: false,
      reason: 'flush_timeout',
      flushed: false,
    });
    expect(resTimeout.message.length).toBeGreaterThan(0);

    // closed port -> delivery_unconfirmed
    await Sentry.close(200);
    const closedServer = startSentryTestReceiver();
    const closedDsn = closedServer.dsn;
    await closedServer.stop();
    process.env.SENTRY_DSN = closedDsn;
    Sentry.init({ dsn: closedDsn, integrations: baseIntegrationsFilter });
    const resClosed = await sendSentryProbe({ timeoutMs: 1500 });
    expect(resClosed).toMatchObject({
      success: false,
      reason: 'delivery_unconfirmed',
      flushed: true,
    });
    expect(resClosed.message.length).toBeGreaterThan(0);
  }, 40_000);

  it('T6: end-to-end preload structural filtering strips raw PII & secrets while preserving metadata and integrations contract', async () => {
    const fakeServer = startSentryTestReceiver();
    cleanups.push(() => fakeServer.stop());

    const script = `
      import * as Sentry from '@sentry/bun';
      import { captureFatalException, flushSentry, sendSentryProbe } from './nest/src/sentry/sentry-runtime';

      const client = Sentry.getClient();
      if (!client) throw new Error('Expected initialized Sentry client');
      const opts = client.getOptions();
      const integrationNames = (opts.integrations ?? []).map((i) => i.name);

      const userText = 'user said hello';
      const secretToken = 'sk-live-secret-999';
      const rawEmail = 'secret-user@example.com';
      const rawIp = '10.0.0.9';
      const rawError = new Error(\`Authorization: Bearer \${secretToken} \${userText}\`);
      if (!rawError.message.includes(userText) || !rawError.message.includes(secretToken)) {
        throw new Error('Expected raw error to contain sensitive text pre-send');
      }

      Sentry.setUser({ id: 'usr_987', email: rawEmail, ip_address: rawIp });
      const userOnScope = Sentry.getIsolationScope().getScopeData().user;
      if (userOnScope?.email !== rawEmail || userOnScope?.ip_address !== rawIp) {
        throw new Error('Expected user email and ip_address to be present on scope pre-send');
      }

      const eventId = captureFatalException(rawError, {
        userId: 'usr_987',
        tags: { safe_tag: 'billing_ok' },
      });
      await flushSentry(1500);

      // Verify instrument.ts wraps beforeSend with recordBeforeSendDrop in the real preload
      const origClientCapture = client.captureException.bind(client);
      client.captureException = ((_err, hint, currentScope) => {
        const noisy = new Error('MISSING_ENV_FILE');
        return origClientCapture(noisy, { ...hint, originalException: noisy }, currentScope);
      }) as typeof client.captureException;
      const noisyDropProbe = await sendSentryProbe({ timeoutMs: 1500 });
      client.captureException = origClientCapture;

      console.log(JSON.stringify({
        eventId,
        noisyDropReason: noisyDropProbe.success ? 'unexpected-success' : noisyDropProbe.reason,
        hadRawTextPreSend: true,
        hasTracesSampleRate: 'tracesSampleRate' in opts && opts.tracesSampleRate !== undefined,
        hasTracesSampler: 'tracesSampler' in opts && opts.tracesSampler !== undefined,
        hasVercelAI: integrationNames.includes('VercelAI'),
        hasDedupe: integrationNames.includes('Dedupe'),
        hasOnUncaught: integrationNames.includes('OnUncaughtException'),
        hasOnRejection: integrationNames.includes('OnUnhandledRejection'),
      }));
    `;

    const proc = Bun.spawn([process.execPath, '--preload', path.join(REPO_ROOT, 'instrument.ts'), '-e', script], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...CLEAN_SENTRY_ENV,
        SENTRY_DSN: fakeServer.dsn,
        SENTRY_RELEASE: 'rel-t6-1.0.0',
        SENTRY_ENVIRONMENT: 'staging',
        SENTRY_TRACES_SAMPLE_RATE: '0',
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
    expect(Bun.stripANSI(stderr)).toContain('Ignoring SENTRY_TRACES_SAMPLE_RATE');

    const jsonLine = stdout
      .trim()
      .split('\n')
      .find((l) => l.startsWith('{'));
    expect(jsonLine).toBeDefined();
    const meta = JSON.parse(jsonLine!) as {
      eventId: string;
      noisyDropReason: string;
      hadRawTextPreSend: boolean;
      hasTracesSampleRate: boolean;
      hasTracesSampler: boolean;
      hasVercelAI: boolean;
      hasDedupe: boolean;
      hasOnUncaught: boolean;
      hasOnRejection: boolean;
    };

    expect(meta.eventId).toBeTruthy();
    expect(meta.noisyDropReason).toBe('filtered_by_before_send');
    expect(meta.hadRawTextPreSend).toBe(true);
    expect(meta.hasTracesSampleRate).toBe(false);
    expect(meta.hasTracesSampler).toBe(false);
    expect(meta.hasVercelAI).toBe(false);
    expect(meta.hasDedupe).toBe(false);
    expect(meta.hasOnUncaught).toBe(false);
    expect(meta.hasOnRejection).toBe(false);

    const delivered: CapturedEnvelopeEvent | undefined = fakeServer.events.find((e) => e.event_id === meta.eventId);
    expect(delivered).toBeDefined();
    expect(delivered!.rawBody).not.toContain('user said hello');
    expect(delivered!.rawBody).not.toContain('sk-live-secret-999');
    expect(delivered!.rawBody).not.toContain('secret-user@example.com');
    expect(delivered!.rawBody).not.toContain('10.0.0.9');
    expect(delivered!.exception?.values?.[0]?.type).toBe('Error');
    expect(delivered!.release).toBe('rel-t6-1.0.0');
    expect(delivered!.environment).toBe('staging');
    expect(delivered!.server_name).toBe('t6-service');
    expect(delivered!.user).toEqual({ id: 'usr_987' });
    expect(delivered!.tags?.safe_tag).toBe('billing_ok');
  }, 40_000);
});
