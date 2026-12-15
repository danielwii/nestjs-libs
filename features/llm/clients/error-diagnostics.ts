import { APICallError, NoObjectGeneratedError, RetryError } from 'ai';

const MAX_RESPONSE_BODY_BYTES = 65_536;
const MAX_DIAGNOSTIC_TOKEN_LENGTH = 64;

/** Matches `OPAQUE_VALUE` in `sentry-structure.ts` so emitted tokens survive Sentry `beforeSend`. */
const OPAQUE_TOKEN_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Bounded multi-word ASCII provider labels (e.g. `Google`, `Google AI Studio`, `Amazon Bedrock`). */
const PROVIDER_LABEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?: [A-Za-z0-9][A-Za-z0-9_.-]{0,63}){0,5}$/;

/** Structural token syntax checks for API keys, JWT headers, and Bearer credentials (not natural-language keywords). */
const CREDENTIAL_TOKEN_PATTERNS: readonly RegExp[] = [
  /^bearer\s+/i,
  /authorization\s*[:=]/i,
  /(?:^|[\s_.:-])(?:sk|pk|rk|or|ak)[-_][A-Za-z0-9_.-]{6,}/i,
  /AIza[0-9A-Za-z_-]{12,}/,
  /eyJ[0-9A-Za-z_-]{8,}\./,
];

/** Allowlisted, PII/secret-free upstream failure metadata for logs and Sentry. */
export interface SanitizedApiErrorDiagnostics {
  readonly statusCode?: number;
  readonly providerName?: string;
  readonly provider?: string;
  readonly errorCode?: string | number;
  readonly errorType?: string;
  readonly isRetryable?: boolean;
}

/** Flat Sentry projection (tags + primitive `llm` context matching `LLM_CONTEXT_KEYS` in `sentry-structure.ts`). */
export interface LlmSentryDiagnosticsProjection {
  readonly tags: Record<string, string>;
  readonly context: Record<string, string | number | boolean>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripControlChars(input: string): string {
  let out = '';
  let previousWasSpace = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isControlOrSpace = code <= 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    if (isControlOrSpace) {
      if (!previousWasSpace) {
        out += ' ';
        previousWasSpace = true;
      }
      continue;
    }
    out += input[i] ?? '';
    previousWasSpace = false;
  }
  return out.trim();
}

function looksLikeCredentialToken(value: string): boolean {
  return CREDENTIAL_TOKEN_PATTERNS.some((pattern) => pattern.test(value));
}

function parseStatusCode(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : undefined;
}

function parseProviderLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = stripControlChars(raw);
  if (normalized.length === 0 || normalized.length > MAX_DIAGNOSTIC_TOKEN_LENGTH) return undefined;
  if (!PROVIDER_LABEL_SHAPE.test(normalized) || looksLikeCredentialToken(normalized)) return undefined;
  return normalized;
}

function parseOpaqueIdentifier(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = stripControlChars(raw);
  if (normalized.length === 0 || normalized.length > MAX_DIAGNOSTIC_TOKEN_LENGTH) return undefined;
  if (!OPAQUE_TOKEN_SHAPE.test(normalized) || looksLikeCredentialToken(normalized)) return undefined;
  return normalized;
}

function parseOpaqueCode(raw: unknown): string | number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  return parseOpaqueIdentifier(raw);
}

function parseJsonRecordSafely(raw: string | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BODY_BYTES) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function pickFirst<T>(candidates: readonly unknown[], parse: (raw: unknown) => T | undefined): T | undefined {
  for (const candidate of candidates) {
    const parsed = parse(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function toSentryOpaqueToken(value: string): string | undefined {
  const normalized = value.replaceAll(' ', '_');
  return OPAQUE_TOKEN_SHAPE.test(normalized) && !looksLikeCredentialToken(normalized) ? normalized : undefined;
}

function findInErrorChain<T>(
  error: unknown,
  match: (candidate: unknown) => candidate is T,
  maxDepth = 8,
): T | undefined {
  const visited = new Set<object>();

  const visit = (current: unknown, depth: number): T | undefined => {
    if (depth > maxDepth || current === null || current === undefined) return undefined;
    if (match(current)) return current;
    if (typeof current !== 'object') return undefined;
    if (visited.has(current)) return undefined;
    visited.add(current);

    if (RetryError.isInstance(current)) {
      const fromLast = visit(current.lastError, depth + 1);
      if (fromLast) return fromLast;
      for (let i = current.errors.length - 1; i >= 0; i -= 1) {
        const fromList = visit(current.errors.at(i), depth + 1);
        if (fromList) return fromList;
      }
    }

    const cause = (current as { cause?: unknown }).cause;
    return cause !== undefined ? visit(cause, depth + 1) : undefined;
  };

  return visit(error, 0);
}

/**
 * Unwrap nested AI SDK / Oops error chains (with cycle and depth guards) to locate the underlying `APICallError`.
 */
export function findApiCallError(error: unknown, maxDepth = 8): APICallError | undefined {
  return findInErrorChain(error, APICallError.isInstance, maxDepth);
}

/**
 * Unwrap nested error chains (with cycle and depth guards) to locate the underlying `NoObjectGeneratedError`.
 */
export function findNoObjectGeneratedError(error: unknown, maxDepth = 8): NoObjectGeneratedError | undefined {
  return findInErrorChain(error, NoObjectGeneratedError.isInstance, maxDepth);
}

/**
 * Extract allowlisted, PII- and secret-free HTTP/provider routing diagnostics from an error chain.
 * Never reads or emits `metadata.raw`, `message`, `requestBodyValues`, or HTTP headers.
 */
export function extractSanitizedApiErrorDiagnostics(error: unknown): SanitizedApiErrorDiagnostics | undefined {
  const apiError = findApiCallError(error);
  if (!apiError) return undefined;

  const payloads: Record<string, unknown>[] = [];
  if (isPlainRecord(apiError.data)) payloads.push(apiError.data);
  const parsedBody = parseJsonRecordSafely(apiError.responseBody);
  if (parsedBody) payloads.push(parsedBody);

  let providerName: string | undefined;
  let provider: string | undefined;
  let errorCode: string | number | undefined;
  let errorType: string | undefined;

  for (const root of payloads) {
    const errorObj = isPlainRecord(root.error) ? root.error : undefined;
    const metadata = isPlainRecord(errorObj?.metadata)
      ? errorObj.metadata
      : isPlainRecord(root.metadata)
        ? root.metadata
        : undefined;

    providerName ??= pickFirst(
      [metadata?.provider_name, metadata?.providerName, root.provider_name],
      parseProviderLabel,
    );
    provider ??= pickFirst([metadata?.provider, errorObj?.provider, root.provider], parseProviderLabel);
    errorCode ??= pickFirst([errorObj?.code, root.code, metadata?.code], parseOpaqueCode);
    errorType ??= pickFirst([errorObj?.type, root.type, errorObj?.status, root.status], parseOpaqueIdentifier);
  }

  const normalizedProvider = provider && provider !== providerName ? provider : undefined;
  const statusCode = parseStatusCode(apiError.statusCode);
  const isRetryable = typeof apiError.isRetryable === 'boolean' ? apiError.isRetryable : undefined;

  if (
    statusCode === undefined &&
    providerName === undefined &&
    normalizedProvider === undefined &&
    errorCode === undefined &&
    errorType === undefined &&
    isRetryable === undefined
  ) {
    return undefined;
  }

  return Object.freeze({
    ...(statusCode !== undefined && { statusCode }),
    ...(providerName !== undefined && { providerName }),
    ...(normalizedProvider !== undefined && { provider: normalizedProvider }),
    ...(errorCode !== undefined && { errorCode }),
    ...(errorType !== undefined && { errorType }),
    ...(isRetryable !== undefined && { isRetryable }),
  });
}

/**
 * Project sanitized LLM metadata into flat, shape-safe tags and `llm` context keys accepted by `sentry-structure.ts`.
 */
export function projectLlmDiagnosticsForSentry(
  meta: { id: string; method: string; model: string },
  diagnostics?: SanitizedApiErrorDiagnostics,
): LlmSentryDiagnosticsProjection {
  const tags: Record<string, string> = {
    'llm.id': meta.id,
    'llm.method': meta.method,
    'llm.model': meta.model,
  };
  const context: Record<string, string | number | boolean> = {
    id: meta.id,
    method: meta.method,
    model: meta.model,
  };

  if (diagnostics?.statusCode !== undefined) {
    tags['llm.status_code'] = String(diagnostics.statusCode);
    context.statusCode = diagnostics.statusCode;
  }

  const sentryProviderName = diagnostics?.providerName ? toSentryOpaqueToken(diagnostics.providerName) : undefined;
  const sentryProvider = diagnostics?.provider ? toSentryOpaqueToken(diagnostics.provider) : undefined;
  const upstreamProvider = sentryProviderName ?? sentryProvider;
  if (upstreamProvider) {
    tags['llm.upstream_provider'] = upstreamProvider;
  }
  if (sentryProviderName) context.providerName = sentryProviderName;
  if (sentryProvider) context.provider = sentryProvider;

  if (diagnostics?.errorCode !== undefined) {
    tags['llm.error_code'] = String(diagnostics.errorCode);
    context.errorCode = diagnostics.errorCode;
  }
  if (diagnostics?.errorType !== undefined) {
    tags['llm.error_type'] = diagnostics.errorType;
    context.errorType = diagnostics.errorType;
  }
  if (diagnostics?.isRetryable !== undefined) {
    context.isRetryable = diagnostics.isRetryable;
  }

  return { tags, context };
}

function formatScalarForLog(value: string | number | boolean): string {
  if (typeof value === 'string' && /\s/.test(value)) {
    return JSON.stringify(value);
  }
  return String(value);
}

/** Format sanitized diagnostics as a leading-space `key=value` log fragment, or `""` when empty. */
export function formatApiErrorDiagnostics(diagnostics: SanitizedApiErrorDiagnostics | undefined): string {
  if (!diagnostics) return '';
  const parts: string[] = [];
  if (diagnostics.statusCode !== undefined) parts.push(`statusCode=${diagnostics.statusCode}`);
  if (diagnostics.providerName !== undefined)
    parts.push(`providerName=${formatScalarForLog(diagnostics.providerName)}`);
  if (diagnostics.provider !== undefined) parts.push(`provider=${formatScalarForLog(diagnostics.provider)}`);
  if (diagnostics.errorCode !== undefined) parts.push(`errorCode=${formatScalarForLog(diagnostics.errorCode)}`);
  if (diagnostics.errorType !== undefined) parts.push(`errorType=${formatScalarForLog(diagnostics.errorType)}`);
  if (diagnostics.isRetryable !== undefined) parts.push(`isRetryable=${diagnostics.isRetryable}`);
  return parts.length > 0 ? ` ${parts.join(' ')}` : '';
}
