import fs from 'node:fs';
import path from 'node:path';

import { getLogger } from '@logtape/logtape';
import { groupBy, mergeMap, Subject, Subscription, throttleTime } from 'rxjs';

import type { SchedulerAction, SchedulerLike } from 'rxjs';

export type EnvMap = Record<string, string | undefined>;

export interface PackageMetadata {
  readonly name?: string;
  readonly version?: string;
}

export interface SentryResolvedConfig {
  readonly dsn?: string;
  readonly environment: string;
  readonly release?: string;
  readonly serverName?: string;
  readonly required: boolean;
}

export type SentryStartupDiagnosticCode =
  | 'SENTRY_ENABLED'
  | 'SENTRY_SKIPPED'
  | 'SENTRY_DSN_INVALID'
  | 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV'
  | 'SENTRY_RELEASE_MISSING'
  | 'SENTRY_NOT_INSTALLED'
  | 'SENTRY_INIT_FAILED';

export interface SentryStartupDiagnostic {
  readonly level: 'info' | 'warning' | 'error';
  readonly code: SentryStartupDiagnosticCode;
  readonly message: string;
  readonly fatal: boolean;
}

export interface SentryTransportResponse {
  readonly statusCode?: number;
}

export interface SentryEventLike {
  readonly event_id?: string;
}

export interface SentryMonitorableClient {
  getDsn(): unknown;
  on(
    hook: 'afterSendEvent',
    callback: (event: SentryEventLike, sendResponse: SentryTransportResponse) => void,
  ): () => void;
}

export interface SentryTransportFailure {
  readonly bucket: `http_${number}` | 'transport_or_ratelimited';
  readonly statusCode?: number;
  readonly reason: 'http_rejected' | 'transport_or_ratelimited';
  readonly eventId?: string;
}

export interface SentryTransportMonitorOptions {
  readonly cooldownMs?: number;
  readonly scheduler?: SchedulerLike;
  readonly onFailure?: (failure: SentryTransportFailure) => void;
}

export interface SentryFatalContext {
  readonly userId?: string;
  readonly tags?: Readonly<Record<string, string>>;
}

export interface SentryFlushResult {
  readonly flushed: boolean;
  readonly timedOut: boolean;
}

export type SentryProbeFailureReason =
  | 'sentry_not_installed'
  | 'dsn_not_set'
  | 'dsn_invalid'
  | 'client_not_initialized'
  | 'filtered_by_before_send'
  | 'http_rejected'
  | 'flush_timeout'
  | 'delivery_unconfirmed';

export interface SentryProbeMetadata {
  readonly release?: string;
  readonly environment?: string;
  readonly serverName?: string;
}

export interface SentryProcessErrorPolicy {
  readonly onUncaughtException: (err: unknown) => void;
  readonly onUnhandledRejection: (err: unknown) => void;
}

/**
 * Discriminated union returned by sendSentryProbe() and HTTP GET /sentry-debug.
 * Source: sentry-runtime.ts; Consumer: SentryDebugController & Ops curl probes (includes `message` for backward compatibility).
 * Invariant: `success: true` requires non-empty `eventId`, `flushed: true` from `flushSentry()`, and HTTP `200..299` in `afterSendEvent`.
 */
export type SentryProbeResult =
  | (SentryProbeMetadata & {
      readonly success: true;
      readonly eventId: string;
      readonly httpStatus: number;
      readonly flushed: true;
      readonly message: string;
    })
  | (SentryProbeMetadata & {
      readonly success: false;
      readonly reason: SentryProbeFailureReason;
      readonly flushed: boolean;
      readonly eventId?: string;
      readonly httpStatus?: number;
      readonly message: string;
    });

export class SentryStartupContractError extends Error {
  readonly code: SentryStartupDiagnosticCode;

  constructor(code: SentryStartupDiagnosticCode, message: string) {
    super(message);
    this.name = 'SentryStartupContractError';
    this.code = code;
  }
}

interface SentryScopeLike {
  setUser(user: { id?: string } | null): void;
  setTag(key: string, value: string): void;
}

interface SentryClientLike extends SentryMonitorableClient {
  getOptions?: () => Record<string, unknown>;
}

interface SentryBunModuleLike {
  getClient?: () => SentryClientLike | undefined;
  captureException?: (exception: unknown) => string;
  withScope?: <T>(callback: (scope: SentryScopeLike) => T) => T;
  flush?: (timeout?: number) => Promise<boolean> | boolean;
}

const DEFAULT_TRANSPORT_COOLDOWN_MS = 60_000;
const DEFAULT_FLUSH_TIMEOUT_MS = 2_000;
const DEPLOYED_ENV_RE = /^(production|prod|staging|stg)$/i;
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const activeProbeDropObservers = new Set<(eventId: string) => void>();
const sentryRuntimeLogger = getLogger(['instrument', 'Sentry']);

/**
 * Unref'd one-shot timeout scheduler for transport rejection cooldown windows.
 * Unlike RxJS `asyncScheduler` (which holds a ref'd `setInterval`), cooldown windows
 * never keep short-lived scripts alive after sending fails (e.g. HTTP 403).
 */
const unrefTimeoutScheduler: SchedulerLike = {
  now: () => Date.now(),
  schedule<T>(work: (this: SchedulerAction<T>, state?: T) => void, delay = 0, state?: T): Subscription {
    const subscription = new Subscription();
    const action: SchedulerAction<T> = Object.assign(subscription, {
      schedule: (nextState?: T, nextDelay?: number) => unrefTimeoutScheduler.schedule(work, nextDelay ?? 0, nextState),
    });
    const timer = setTimeout(() => {
      if (!subscription.closed) {
        work.call(action, state);
      }
    }, delay);
    timer.unref();
    subscription.add(() => {
      clearTimeout(timer);
    });
    return subscription;
  },
};

let activeProcessErrorPolicy: SentryProcessErrorPolicy | null = null;
let installedUncaughtListener: ((err: unknown) => void) | null = null;
let installedRejectionListener: ((err: unknown) => void) | null = null;
let standaloneExiting = false;

function getSentryModule(): SentryBunModuleLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- @sentry/bun is an optional peer dependency
    return require('@sentry/bun') as SentryBunModuleLike;
  } catch {
    return null;
  }
}

function readPackageMetadataFallback(): PackageMetadata | undefined {
  try {
    const pkgPath = path.join(process.cwd(), 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as Record<string, unknown>;
    return {
      name: typeof parsed.name === 'string' ? parsed.name : undefined,
      version: typeof parsed.version === 'string' ? parsed.version : undefined,
    };
  } catch {
    return undefined;
  }
}

function sanitizeEventId(eventId: string | undefined): string | undefined {
  if (typeof eventId !== 'string') return undefined;
  return SAFE_EVENT_ID_RE.test(eventId) ? eventId : undefined;
}

function firstNonEmptyEnv(env: EnvMap, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = normalizeEnvValue(env[key]);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

export function normalizeEnvValue(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function isValidSentryDsn(dsn: string): boolean {
  const normalized = normalizeEnvValue(dsn);
  if (!normalized || /\s/.test(dsn)) return false;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.hostname.length === 0 || parsed.username.length === 0) return false;

  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  const segments = trimmedPath.split('/').filter(Boolean);
  const projectId = segments.at(-1);
  return typeof projectId === 'string' && /^\d+$/.test(projectId);
}

export function resolveSentryConfig(env: EnvMap = process.env, pkg?: PackageMetadata): SentryResolvedConfig {
  const resolvedPkg = pkg ?? readPackageMetadataFallback();
  const pkgName = normalizeEnvValue(resolvedPkg?.name);
  const pkgVersion = normalizeEnvValue(resolvedPkg?.version);
  const pkgRelease = pkgName && pkgVersion ? `${pkgName}@${pkgVersion}` : undefined;

  const dsn = normalizeEnvValue(env.SENTRY_DSN);
  const release =
    firstNonEmptyEnv(env, ['SENTRY_RELEASE', 'GIT_COMMIT', 'COMMIT_SHA', 'RENDER_GIT_COMMIT', 'GITHUB_SHA']) ??
    pkgRelease;
  const serverName =
    firstNonEmptyEnv(env, ['APP_NAME', 'SENTRY_SERVER_NAME', 'SERVICE_NAME', 'OTEL_SERVICE_NAME']) ?? pkgName;
  const environment = firstNonEmptyEnv(env, ['SENTRY_ENVIRONMENT', 'APP_ENV', 'NODE_ENV']) ?? 'development';
  const required = normalizeEnvValue(env.SENTRY_REQUIRED) === 'true';

  return {
    ...(dsn !== undefined ? { dsn } : {}),
    environment,
    ...(release !== undefined ? { release } : {}),
    ...(serverName !== undefined ? { serverName } : {}),
    required,
  };
}

export function evaluateSentryStartupContract(config: SentryResolvedConfig): readonly SentryStartupDiagnostic[] {
  const diagnostics: SentryStartupDiagnostic[] = [];

  if (config.dsn !== undefined && !isValidSentryDsn(config.dsn)) {
    diagnostics.push({
      level: 'error',
      code: 'SENTRY_DSN_INVALID',
      message: 'SENTRY_DSN format is invalid (DSN redacted)',
      fatal: config.required,
    });
    return diagnostics;
  }

  if (config.dsn === undefined) {
    if (DEPLOYED_ENV_RE.test(config.environment)) {
      diagnostics.push({
        level: 'warning',
        code: 'SENTRY_DSN_MISSING_IN_DEPLOYED_ENV',
        message: `SENTRY_DSN is not set in deployed environment (${config.environment})`,
        fatal: config.required,
      });
    } else {
      diagnostics.push({
        level: 'info',
        code: 'SENTRY_SKIPPED',
        message: 'skipped (SENTRY_DSN not set)',
        fatal: false,
      });
    }
    return diagnostics;
  }

  if (config.release === undefined) {
    diagnostics.push({
      level: 'warning',
      code: 'SENTRY_RELEASE_MISSING',
      message: 'SENTRY_RELEASE could not be resolved from env or package.json; events will lack release metadata',
      fatal: false,
    });
  }

  return diagnostics;
}

export function attachSentryTransportMonitor(
  client: SentryMonitorableClient,
  options?: SentryTransportMonitorOptions,
): () => void {
  const cooldownMs = options?.cooldownMs ?? DEFAULT_TRANSPORT_COOLDOWN_MS;
  const scheduler = options?.scheduler ?? unrefTimeoutScheduler;
  const failures$ = new Subject<SentryTransportFailure>();

  const subscription = failures$
    .pipe(
      groupBy((failure) => failure.bucket),
      mergeMap((bucket$) => bucket$.pipe(throttleTime(cooldownMs, scheduler, { leading: true, trailing: false }))),
    )
    .subscribe((failure) => {
      const eventSuffix = failure.eventId ? ` eventId=${failure.eventId}` : '';
      if (failure.reason === 'http_rejected' && (failure.statusCode ?? 0) >= 400) {
        sentryRuntimeLogger.error`[${failure.bucket}] Sentry envelope rejected with HTTP ${failure.statusCode}${eventSuffix}`;
      } else {
        sentryRuntimeLogger.warning`[${failure.bucket}] Sentry delivery failure reason=${failure.reason} statusCode=${failure.statusCode ?? 'none'}${eventSuffix}`;
      }
      options?.onFailure?.(failure);
    });

  const off = client.on('afterSendEvent', (event, sendResponse) => {
    const statusCode = sendResponse.statusCode;
    if (typeof statusCode === 'number' && statusCode >= 200 && statusCode < 300) {
      return;
    }

    const eventId = sanitizeEventId(event.event_id);
    if (typeof statusCode === 'number') {
      failures$.next({
        bucket: `http_${statusCode}`,
        statusCode,
        reason: 'http_rejected',
        ...(eventId !== undefined ? { eventId } : {}),
      });
      return;
    }

    failures$.next({
      bucket: 'transport_or_ratelimited',
      reason: 'transport_or_ratelimited',
      ...(eventId !== undefined ? { eventId } : {}),
    });
  });

  return () => {
    off();
    subscription.unsubscribe();
    failures$.complete();
  };
}

export function recordBeforeSendDrop(eventId: string | undefined): void {
  if (typeof eventId !== 'string' || eventId.length === 0) return;
  for (const observer of activeProbeDropObservers) {
    observer(eventId);
  }
}

export function wrapSentryBeforeSend<TEvent extends SentryEventLike, THint>(
  beforeSend?: (event: TEvent, hint?: THint) => TEvent | null,
): (event: TEvent, hint?: THint) => TEvent | null {
  return (event: TEvent, hint?: THint): TEvent | null => {
    if (!beforeSend) return event;
    const processed = beforeSend(event, hint);
    if (processed === null) {
      recordBeforeSendDrop(event.event_id);
    }
    return processed;
  };
}

export function captureFatalException(error: unknown, context?: SentryFatalContext): string | undefined {
  const Sentry = getSentryModule();
  if (!Sentry || typeof Sentry.captureException !== 'function') {
    return undefined;
  }
  const client = Sentry.getClient?.();
  if (!client?.getDsn()) {
    return undefined;
  }

  try {
    const hasTags = context?.tags !== undefined && Object.keys(context.tags).length > 0;
    if ((context?.userId || hasTags) && typeof Sentry.withScope === 'function') {
      const resolvedContext = context;
      return Sentry.withScope((scope) => {
        if (resolvedContext.userId) {
          scope.setUser({ id: resolvedContext.userId });
        }
        if (resolvedContext.tags) {
          for (const [key, value] of Object.entries(resolvedContext.tags)) {
            scope.setTag(key, value);
          }
        }
        return Sentry.captureException?.(error);
      });
    }
    return Sentry.captureException(error);
  } catch {
    return undefined;
  }
}

export async function flushSentry(timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<SentryFlushResult> {
  const Sentry = getSentryModule();
  if (!Sentry || typeof Sentry.flush !== 'function') {
    return { flushed: true, timedOut: false };
  }

  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_FLUSH_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    return await Promise.race<SentryFlushResult>([
      Promise.resolve(Sentry.flush(effectiveTimeoutMs))
        .then((ok) => ({ flushed: ok, timedOut: false }))
        .catch(() => ({ flushed: false, timedOut: false })),
      new Promise<SentryFlushResult>((resolve) => {
        // Keep timer ref'd (#24cfb3fb): shutdown Phase 5 has stopped servers already,
        // so unref'ing lets Bun exit early with code 0 instead of preserving exit code 42.
        timer = setTimeout(() => {
          resolve({ flushed: false, timedOut: true });
        }, effectiveTimeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export async function exitWithSentryFlush(exitCode: number, timeoutMs = DEFAULT_FLUSH_TIMEOUT_MS): Promise<never> {
  await flushSentry(timeoutMs);
  process.exit(exitCode);
}

function handleProcessErrorEvent(eventName: 'uncaughtException' | 'unhandledRejection', err: unknown): void {
  if (activeProcessErrorPolicy) {
    if (eventName === 'uncaughtException') {
      activeProcessErrorPolicy.onUncaughtException(err);
    } else {
      activeProcessErrorPolicy.onUnhandledRejection(err);
    }
    return;
  }

  captureFatalException(err, { tags: { mechanism: eventName } });
  console.error(`[Sentry] Unhandled ${eventName} in standalone script:`, err);
  if (!standaloneExiting && process.listenerCount(eventName) === 1) {
    standaloneExiting = true;
    void exitWithSentryFlush(1);
  }
}

export function installSentryProcessErrorHandlers(): () => void {
  if (!installedUncaughtListener) {
    installedUncaughtListener = (err: unknown) => {
      handleProcessErrorEvent('uncaughtException', err);
    };
    process.on('uncaughtException', installedUncaughtListener);
  }

  if (!installedRejectionListener) {
    installedRejectionListener = (err: unknown) => {
      handleProcessErrorEvent('unhandledRejection', err);
    };
    process.on('unhandledRejection', installedRejectionListener);
  }

  return () => {
    if (installedUncaughtListener) {
      process.off('uncaughtException', installedUncaughtListener);
      installedUncaughtListener = null;
    }
    if (installedRejectionListener) {
      process.off('unhandledRejection', installedRejectionListener);
      installedRejectionListener = null;
    }
    standaloneExiting = false;
  };
}

export function registerAppProcessErrorPolicy(policy: SentryProcessErrorPolicy): () => void {
  activeProcessErrorPolicy = policy;
  installSentryProcessErrorHandlers();

  return () => {
    if (activeProcessErrorPolicy === policy) {
      activeProcessErrorPolicy = null;
    }
  };
}

function resolveProbeMetadata(config: SentryResolvedConfig, client?: SentryClientLike): SentryProbeMetadata {
  const clientOptions = client?.getOptions?.();
  const clientRelease =
    typeof clientOptions?.release === 'string' ? normalizeEnvValue(clientOptions.release) : undefined;
  const clientEnvironment =
    typeof clientOptions?.environment === 'string' ? normalizeEnvValue(clientOptions.environment) : undefined;
  const clientServerName =
    typeof clientOptions?.serverName === 'string' ? normalizeEnvValue(clientOptions.serverName) : undefined;

  const release = clientRelease ?? config.release;
  const environment = clientEnvironment ?? config.environment;
  const serverName = clientServerName ?? config.serverName;

  return {
    ...(release !== undefined ? { release } : {}),
    environment,
    ...(serverName !== undefined ? { serverName } : {}),
  };
}

export async function sendSentryProbe(options?: { readonly timeoutMs?: number }): Promise<SentryProbeResult> {
  const config = resolveSentryConfig();
  const fallbackMetadata = resolveProbeMetadata(config);

  const Sentry = getSentryModule();
  if (!Sentry) {
    return {
      ...fallbackMetadata,
      success: false,
      reason: 'sentry_not_installed',
      flushed: false,
      message: '@sentry/bun not installed',
    };
  }

  if (config.dsn === undefined) {
    return {
      ...fallbackMetadata,
      success: false,
      reason: 'dsn_not_set',
      flushed: false,
      message: 'SENTRY_DSN not set',
    };
  }

  if (!isValidSentryDsn(config.dsn)) {
    return {
      ...fallbackMetadata,
      success: false,
      reason: 'dsn_invalid',
      flushed: false,
      message: 'SENTRY_DSN is invalid',
    };
  }

  const client = Sentry.getClient?.();
  if (!client?.getDsn() || typeof Sentry.captureException !== 'function') {
    return {
      ...fallbackMetadata,
      success: false,
      reason: 'client_not_initialized',
      flushed: false,
      message: 'Sentry client not initialized',
    };
  }

  const activeMetadata = resolveProbeMetadata(config, client);
  const receipts = new Map<string, SentryTransportResponse>();
  const droppedInProbe = new Set<string>();
  const onDrop = (eventId: string) => {
    droppedInProbe.add(eventId);
  };
  activeProbeDropObservers.add(onDrop);
  const off = client.on('afterSendEvent', (event, sendResponse) => {
    if (typeof event.event_id === 'string' && event.event_id.length > 0) {
      receipts.set(event.event_id, sendResponse);
    }
  });

  let probeEventId: string | undefined;
  try {
    const probeError = new Error(
      `[Sentry Test] triggered at ${Temporal.Now.instant().toString({ smallestUnit: 'millisecond' })}`,
    );
    probeEventId = Sentry.captureException(probeError);
    if (!probeEventId) {
      return {
        ...activeMetadata,
        success: false,
        reason: 'delivery_unconfirmed',
        flushed: false,
        message: 'Sentry captureException returned no eventId',
      };
    }

    const flushResult = await flushSentry(options?.timeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS);
    if (droppedInProbe.has(probeEventId)) {
      return {
        ...activeMetadata,
        success: false,
        reason: 'filtered_by_before_send',
        flushed: false,
        eventId: probeEventId,
        message: `Probe event ${probeEventId} filtered out by beforeSend`,
      };
    }

    if (flushResult.timedOut || !flushResult.flushed) {
      return {
        ...activeMetadata,
        success: false,
        reason: 'flush_timeout',
        flushed: false,
        eventId: probeEventId,
        message: `Sentry flush timed out before delivery confirmation (${probeEventId})`,
      };
    }

    const receipt = receipts.get(probeEventId);
    const statusCode = receipt?.statusCode;
    if (typeof statusCode === 'number' && statusCode >= 200 && statusCode < 300) {
      return {
        ...activeMetadata,
        success: true,
        eventId: probeEventId,
        httpStatus: statusCode,
        flushed: true,
        message: `Test error delivered to Sentry (HTTP ${statusCode})`,
      };
    }

    if (typeof statusCode === 'number') {
      return {
        ...activeMetadata,
        success: false,
        reason: 'http_rejected',
        flushed: true,
        eventId: probeEventId,
        httpStatus: statusCode,
        message: `Sentry rejected probe event with HTTP ${statusCode}`,
      };
    }

    return {
      ...activeMetadata,
      success: false,
      reason: 'delivery_unconfirmed',
      flushed: true,
      eventId: probeEventId,
      message: `Sentry delivery unconfirmed (${probeEventId})`,
    };
  } finally {
    off();
    activeProbeDropObservers.delete(onDrop);
    droppedInProbe.clear();
    receipts.clear();
  }
}
