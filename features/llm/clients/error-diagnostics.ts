import { APICallError, RetryError } from 'ai';

const MAX_RESPONSE_BODY_BYTES = 65_536;
const MAX_DIAGNOSTIC_SCALAR_LENGTH = 64;

const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /bearer\s+/i,
  /\b(?:sk|pk|rk|or|ak|api[_-]?key|token|secret)[-_:=][a-z0-9_.-]{6,}/i,
  /\bAIza[0-9A-Za-z_-]{16,}/,
  /\beyJ[0-9A-Za-z_-]{10,}\./,
  /authorization\s*[:=]/i,
  /https?:\/\/[^/\s]*@/i,
  /[?&](?:api[_-]?key|token|secret|auth)=/i,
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripControlChars(input: string): string {
  let out = '';
  let previousWasSpace = false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    const isControl = code < 0x20 || code === 0x7f;
    if (isControl) {
      if (!previousWasSpace) {
        out += ' ';
        previousWasSpace = true;
      }
      continue;
    }
    out += input[i] ?? '';
    previousWasSpace = input[i] === ' ';
  }
  return out.trim();
}

function sanitizeDiagnosticScalar(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = stripControlChars(raw);
  if (!normalized) return undefined;
  if (SENSITIVE_VALUE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return undefined;
  }
  return normalized.length > MAX_DIAGNOSTIC_SCALAR_LENGTH
    ? `${normalized.slice(0, MAX_DIAGNOSTIC_SCALAR_LENGTH - 1)}…`
    : normalized;
}

function sanitizeCodeValue(raw: unknown): string | number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : undefined;
  }
  return sanitizeDiagnosticScalar(raw);
}

function parseJsonRecordSafely(raw: string | undefined): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RESPONSE_BODY_BYTES) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function pickFirstString(candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    const sanitized = sanitizeDiagnosticScalar(candidate);
    if (sanitized !== undefined) return sanitized;
  }
  return undefined;
}

function pickFirstCode(candidates: readonly unknown[]): string | number | undefined {
  for (const candidate of candidates) {
    const sanitized = sanitizeCodeValue(candidate);
    if (sanitized !== undefined) return sanitized;
  }
  return undefined;
}

/**
 * Unwrap nested AI SDK / Oops error chains (with cycle and depth guards) to locate the underlying `APICallError`.
 */
export function findApiCallError(error: unknown, maxDepth = 8): APICallError | undefined {
  const visited = new Set<object>();

  const visit = (current: unknown, depth: number): APICallError | undefined => {
    if (depth > maxDepth || current === null || current === undefined) return undefined;
    if (APICallError.isInstance(current)) return current;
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

    providerName ??= pickFirstString([metadata?.provider_name, metadata?.providerName, root.provider_name]);
    provider ??= pickFirstString([metadata?.provider, errorObj?.provider, root.provider]);
    errorCode ??= pickFirstCode([errorObj?.code, root.code, metadata?.code]);
    errorType ??= pickFirstString([errorObj?.type, root.type, errorObj?.status, root.status]);
  }

  const normalizedProvider = provider && provider !== providerName ? provider : undefined;
  const statusCode = Number.isInteger(apiError.statusCode) ? apiError.statusCode : undefined;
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

  return {
    ...(statusCode !== undefined && { statusCode }),
    ...(providerName !== undefined && { providerName }),
    ...(normalizedProvider !== undefined && { provider: normalizedProvider }),
    ...(errorCode !== undefined && { errorCode }),
    ...(errorType !== undefined && { errorType }),
    ...(isRetryable !== undefined && { isRetryable }),
  };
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
