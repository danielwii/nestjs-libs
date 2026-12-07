/**
 * Helpers shared by `instrument.ts` and `instrument.spec.ts`.
 *
 * The flush binder keeps process state. The other helpers are pure.
 * This module does not start the SDK, so tests can import it directly.
 */

/** `ok: true` means `sdk.shutdown()` did not throw. It does not mean Langfuse or OTLP delivered the spans. */
export type OtelFlushResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

type OtelShutdown = () => Promise<void>;
type OtelFlushFailureLog = (reason: string) => void;

let otelShutdown: OtelShutdown | null = null;
let logOtelFlushFailure: OtelFlushFailureLog = () => {};

export function bindOtelFlush(shutdown: OtelShutdown, logFailure: OtelFlushFailureLog): void {
  otelShutdown = shutdown;
  logOtelFlushFailure = logFailure;
  (globalThis as { __otelFlush?: typeof flushOtel }).__otelFlush = flushOtel;
}

export async function flushOtel(): Promise<OtelFlushResult> {
  if (!otelShutdown) {
    const reason = 'otel sdk is not started';
    logOtelFlushFailure(reason);
    return { ok: false, reason };
  }
  try {
    await otelShutdown();
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logOtelFlushFailure(reason);
    return { ok: false, reason };
  }
}

/**
 * Span scope matchers that are not default LLM telemetry but remain useful for
 * cross-service trace correlation in Langfuse. Opt-in via
 * LANGFUSE_EXPORT_FULL_STACK=true.
 *
 * Coverage:
 * - `@opentelemetry/instrumentation-grpc` — auto-registered by instrument.ts
 *   when the package is installed.
 * - `@opentelemetry/instrumentation-http` — auto-registered by instrument.ts
 *   when `APP_OTEL_HTTP_INSTRUMENTATION_ENABLED=true` and the package is installed.
 * - `prisma` / `@prisma/*` — **NOT auto-registered.** The host app creates these
 *   spans, either via manual `trace.getTracer('prisma')` or by registering
 *   `@opentelemetry/instrumentation-prisma`. The scope string differs between
 *   mechanisms — accept both via prefix match.
 */
export function isFullStackExtraScope(scope: string): boolean {
  return (
    scope === '@opentelemetry/instrumentation-grpc' ||
    scope === '@opentelemetry/instrumentation-http' ||
    scope === 'prisma' ||
    scope.startsWith('@prisma/')
  );
}

/** Default AI and chat OpenTelemetry scopes exported to Langfuse. */
export function isDefaultLangfuseLlmScope(scope: string): boolean {
  return scope === 'gen_ai' || scope === 'ai' || scope === 'chat';
}

/**
 * Resolve the one supported Langfuse endpoint setting.
 *
 * The removed spelling is an input contract violation, not a fallback source:
 * accepting it here would keep configuration drift invisible during startup.
 */
export function resolveLangfuseBaseUrl(
  baseUrl: string | undefined,
  removedBaseUrl: string | undefined,
): string | undefined {
  if (removedBaseUrl !== undefined) {
    throw new Error('LANGFUSE_BASEURL has been removed; use LANGFUSE_BASE_URL');
  }

  return baseUrl;
}

export interface AiSdkOtelMissingDependencyDiagnostic {
  severity: 'debug' | 'warning';
  message: string;
}

/** Make a missing optional AI integration visible when Langfuse depends on it. */
export function resolveAiSdkOtelMissingDependencyDiagnostic(
  packageName: string,
  langfuseActive: boolean,
): AiSdkOtelMissingDependencyDiagnostic {
  const message = `AI SDK OTel integration skipped because ${packageName} is not installed`;

  if (!langfuseActive) {
    return { severity: 'debug', message };
  }

  return {
    severity: 'warning',
    message: `${message}; Langfuse is active, but AI SDK LLM spans from this integration will not be produced or exported`,
  };
}
