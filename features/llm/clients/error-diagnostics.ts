import { OPAQUE_VALUE } from '../../../sentry-structure';
import { DecideHttpError } from '../decide/decide-http-error';

import { APICallError, NoObjectGeneratedError, RetryError } from 'ai';

const MAX_RESPONSE_BODY_BYTES = 65_536;
const MAX_ERROR_CODE_LENGTH = 48;

/** Colon-free protocol code / type shape aligned with `describe-error.ts` (`ERROR_CODE_SHAPE`). */
const ERROR_CODE_SHAPE = /^[A-Za-z0-9_.-]{1,48}$/;

/** Structural single-token credential prefix guard (never natural-language keyword matching). */
const CREDENTIAL_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?:^|[_.-])(?:sk|pk|rk|or|ak|ghp|gho|ghs|pat)[-_][A-Za-z0-9_.-]{6,}/i,
  /AIza[0-9A-Za-z_-]{12,}/,
  /eyJ[0-9A-Za-z_-]{8,}\./,
  /^AKIA[0-9A-Z]{16}$/,
];

const UNKNOWN_UPSTREAM_PROVIDER = 'other';

/** Closed allowlist of low-level socket, DNS, Undici, Bun fetch, and TLS transport error codes. */
const KNOWN_TRANSPORT_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  // POSIX / Node / Bun socket & DNS
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENETDOWN',
  'EPROTO',
  'ESOCKETTIMEDOUT',
  'ERR_SOCKET_CLOSED',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_HTTP2_STREAM_CANCEL',
  'ERR_HTTP2_GOAWAY_SESSION',
  // Bun native fetch & TLS
  'ConnectionRefused',
  'ConnectionClosed',
  'FailedToOpenSocket',
  'UnableToVerifyLeafSignature',
  'SelfSignedCertificateInChain',
  'DepthZeroSelfSignedCert',
  'CertHasExpired',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  // Undici / Node fetch
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
  'UND_ERR_CLOSED',
  'UND_ERR_DESTROYED',
]);

/** Closed canonical map of recognized upstream LLM / router providers (lowercased lookup key -> canonical name). */
const KNOWN_UPSTREAM_PROVIDERS: ReadonlyMap<string, string> = new Map<string, string>([
  ['ai21', 'AI21'],
  ['alibaba', 'Alibaba'],
  ['amazon bedrock', 'Amazon Bedrock'],
  ['amazon-bedrock', 'Amazon Bedrock'],
  ['anthropic', 'Anthropic'],
  ['azure', 'Azure'],
  ['azure openai', 'Azure OpenAI'],
  ['azure-openai', 'Azure OpenAI'],
  ['baseten', 'Baseten'],
  ['bedrock', 'Amazon Bedrock'],
  ['byteplus', 'BytePlus'],
  ['cerebras', 'Cerebras'],
  ['chutes', 'Chutes'],
  ['cloudflare', 'Cloudflare'],
  ['cohere', 'Cohere'],
  ['crusoe', 'Crusoe'],
  ['deepinfra', 'DeepInfra'],
  ['deepseek', 'DeepSeek'],
  ['featherless', 'Featherless'],
  ['fireworks', 'Fireworks'],
  ['friendli', 'Friendli'],
  ['google', 'Google'],
  ['google ai studio', 'Google AI Studio'],
  ['google-ai-studio', 'Google AI Studio'],
  ['google vertex', 'Google Vertex'],
  ['google-vertex', 'Google Vertex'],
  ['groq', 'Groq'],
  ['hyperbolic', 'Hyperbolic'],
  ['inception', 'Inception'],
  ['lambda', 'Lambda'],
  ['liquid', 'Liquid'],
  ['mancer', 'Mancer'],
  ['minimax', 'MiniMax'],
  ['mistral', 'Mistral'],
  ['modal', 'Modal'],
  ['moonshot', 'MoonshotAI'],
  ['moonshot-ai', 'MoonshotAI'],
  ['moonshotai', 'MoonshotAI'],
  ['nebius', 'Nebius'],
  ['novita', 'Novita'],
  ['nvidia', 'Nvidia'],
  ['openai', 'OpenAI'],
  ['openrouter', 'OpenRouter'],
  ['parasail', 'Parasail'],
  ['perplexity', 'Perplexity'],
  ['phala', 'Phala'],
  ['replicate', 'Replicate'],
  ['sambanova', 'SambaNova'],
  ['siliconflow', 'SiliconFlow'],
  ['stealth', 'Stealth'],
  ['stepfun', 'StepFun'],
  ['targon', 'Targon'],
  ['together', 'Together'],
  ['together ai', 'Together AI'],
  ['together-ai', 'Together AI'],
  ['typesafe', 'TypeSafe'],
  ['venice', 'Venice'],
  ['vertex', 'Vertex'],
  ['x-ai', 'xAI'],
  ['xai', 'xAI'],
  ['z.ai', 'Z.AI'],
]);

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

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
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

/**
 * Resolve untrusted provider labels exclusively via a closed canonical lookup table.
 * Unrecognized non-empty strings degrade cleanly to `'other'` so arbitrary external strings never reach logs or Sentry.
 */
function resolveProviderLabel(candidates: readonly unknown[]): string | undefined {
  let hasNonEmptyString = false;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const normalized = stripControlChars(candidate);
    if (normalized.length === 0) continue;
    hasNonEmptyString = true;
    const canonical = KNOWN_UPSTREAM_PROVIDERS.get(normalized.toLowerCase());
    if (canonical !== undefined) return canonical;
  }
  return hasNonEmptyString ? UNKNOWN_UPSTREAM_PROVIDER : undefined;
}

function parseOpaqueIdentifier(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = stripControlChars(raw);
  if (normalized.length === 0 || normalized.length > MAX_ERROR_CODE_LENGTH) return undefined;
  if (!ERROR_CODE_SHAPE.test(normalized) || looksLikeCredentialToken(normalized)) return undefined;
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
  return OPAQUE_VALUE.test(normalized) && !looksLikeCredentialToken(normalized) ? normalized : undefined;
}

function safeReadProp(target: object, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

type ErrorChainContinue = <U>(next: unknown, nestedExtract: (node: object) => U | undefined) => U | undefined;
type ErrorChainExtractor<T> = (candidate: object, continueFrom: ErrorChainContinue) => T | undefined;

function walkErrorChain<T>(error: unknown, extract: ErrorChainExtractor<T>, maxDepth = 8): T | undefined {
  const visited = new Set<object>();

  const visit = <U>(current: unknown, depth: number, currentExtract: ErrorChainExtractor<U>): U | undefined => {
    if (depth > maxDepth || current === null || current === undefined) return undefined;
    if (typeof current !== 'object') return undefined;
    if (visited.has(current)) return undefined;
    visited.add(current);

    const continueFrom: ErrorChainContinue = (next, nestedExtract) =>
      visit(next, depth + 1, (node) => nestedExtract(node));

    const extracted = currentExtract(current, continueFrom);
    if (extracted !== undefined) return extracted;

    if (RetryError.isInstance(current)) {
      const fromLast = visit(safeReadProp(current, 'lastError'), depth + 1, currentExtract);
      if (fromLast !== undefined) return fromLast;
      const errorsList = safeReadProp(current, 'errors');
      if (Array.isArray(errorsList)) {
        for (let i = errorsList.length - 1; i >= 0; i -= 1) {
          const fromList = visit(errorsList.at(i), depth + 1, currentExtract);
          if (fromList !== undefined) return fromList;
        }
      }
    }

    const cause = safeReadProp(current, 'cause');
    return cause !== undefined ? visit(cause, depth + 1, currentExtract) : undefined;
  };

  return visit(error, 0, extract);
}

/**
 * Unwrap nested AI SDK / Oops error chains (with cycle and depth guards) to locate the underlying `APICallError`.
 */
export function findApiCallError(error: unknown, maxDepth = 8): APICallError | undefined {
  return walkErrorChain(error, (candidate) => (APICallError.isInstance(candidate) ? candidate : undefined), maxDepth);
}

/** HTTP 404: the provider does not serve this model (any more), or no upstream may. Asking again does not help; another model can. */
export function isModelNotServed(error: unknown): boolean {
  return findApiCallError(error)?.statusCode === 404;
}

/**
 * Unwrap nested error chains (with cycle and depth guards) to locate the underlying `NoObjectGeneratedError`.
 */
export function findNoObjectGeneratedError(error: unknown, maxDepth = 8): NoObjectGeneratedError | undefined {
  return walkErrorChain(
    error,
    (candidate) => (NoObjectGeneratedError.isInstance(candidate) ? candidate : undefined),
    maxDepth,
  );
}

function readKnownTransportErrorCode(candidate: object): string | undefined {
  const raw = safeReadProp(candidate, 'code');
  return typeof raw === 'string' && KNOWN_TRANSPORT_ERROR_CODES.has(raw) ? raw : undefined;
}

/**
 * Unwrap nested error chains (with cycle and depth guards) to extract a closed-set network/TLS transport `code`.
 */
export function findTransportErrorCode(error: unknown, maxDepth = 8): string | undefined {
  return walkErrorChain(error, readKnownTransportErrorCode, maxDepth);
}

function extractFromApiCallError(
  apiError: APICallError,
  continueFrom: ErrorChainContinue,
): SanitizedApiErrorDiagnostics | undefined {
  const payloads: Record<string, unknown>[] = [];
  if (isPlainRecord(apiError.data)) payloads.push(apiError.data);
  const parsedBody = parseJsonRecordSafely(apiError.responseBody);
  if (parsedBody) payloads.push(parsedBody);

  const providerNameCandidates: unknown[] = [];
  const providerCandidates: unknown[] = [];
  let errorCode: string | number | undefined;
  let errorType: string | undefined;

  for (const root of payloads) {
    const errorObj = isPlainRecord(root.error) ? root.error : undefined;
    const metadata = isPlainRecord(errorObj?.metadata)
      ? errorObj.metadata
      : isPlainRecord(root.metadata)
        ? root.metadata
        : undefined;

    providerNameCandidates.push(metadata?.provider_name, metadata?.providerName, root.provider_name);
    providerCandidates.push(metadata?.provider, errorObj?.provider, root.provider);
    errorCode ??= pickFirst([errorObj?.code, root.code, metadata?.code], parseOpaqueCode);
    errorType ??= pickFirst([errorObj?.type, root.type, errorObj?.status, root.status], parseOpaqueIdentifier);
  }

  const providerName = resolveProviderLabel(providerNameCandidates);
  const provider = resolveProviderLabel(providerCandidates);
  const normalizedProvider =
    provider !== undefined &&
    provider !== providerName &&
    !(providerName !== undefined && provider === UNKNOWN_UPSTREAM_PROVIDER)
      ? provider
      : undefined;
  const statusCode = parseStatusCode(apiError.statusCode);
  const isRetryable = typeof apiError.isRetryable === 'boolean' ? apiError.isRetryable : undefined;

  if (statusCode === undefined && errorCode === undefined) {
    const apiCause = safeReadProp(apiError, 'cause');
    const transportCode =
      readKnownTransportErrorCode(apiError) ??
      (apiCause !== undefined ? continueFrom(apiCause, readKnownTransportErrorCode) : undefined);
    if (transportCode !== undefined) {
      errorCode = transportCode;
      errorType ??= 'transport';
    }
  }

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

function extractFromDecideHttpError(decideError: DecideHttpError): SanitizedApiErrorDiagnostics | undefined {
  const payloads: Record<string, unknown>[] = [];
  if (isPlainRecord(decideError.body)) {
    payloads.push(decideError.body);
  } else if (typeof decideError.body === 'string') {
    const parsedBody = parseJsonRecordSafely(decideError.body);
    if (parsedBody) payloads.push(parsedBody);
  }

  let errorCode: string | number | undefined;
  let errorType: string | undefined;

  for (const root of payloads) {
    const detailObj = isPlainRecord(root.detail) ? root.detail : undefined;
    const errorObj = isPlainRecord(root.error) ? root.error : undefined;
    const promptFeedback = isPlainRecord(root.promptFeedback) ? root.promptFeedback : undefined;
    const detailReason =
      errorObj && Array.isArray(errorObj.details)
        ? errorObj.details.map((item) => (isPlainRecord(item) ? item.reason : undefined)).find((v) => v !== undefined)
        : undefined;

    errorCode ??= pickFirst(
      [detailObj?.code, detailObj?.error_code, errorObj?.code, root.code, root.error_code],
      parseOpaqueCode,
    );
    errorType ??= pickFirst(
      [
        detailObj?.error_type,
        detailObj?.type,
        errorObj?.type,
        errorObj?.status,
        detailReason,
        root.error_type,
        root.type,
        root.status,
        root.block_reason,
        promptFeedback?.blockReason,
      ],
      parseOpaqueIdentifier,
    );
  }

  const statusCode = parseStatusCode(decideError.status);
  const providerName = resolveProviderLabel([decideError.provider]);

  if (statusCode === undefined && providerName === undefined && errorCode === undefined && errorType === undefined) {
    return undefined;
  }

  return Object.freeze({
    ...(statusCode !== undefined && { statusCode }),
    ...(providerName !== undefined && { providerName }),
    ...(errorCode !== undefined && { errorCode }),
    ...(errorType !== undefined && { errorType }),
  });
}

/**
 * Extract allowlisted, PII- and secret-free HTTP/provider routing diagnostics from an error chain.
 * Uses a single attempt-first walk (shared `visited` and `maxDepth`) to prefer the latest attempt that
 * yields sanitized diagnostics (falling back to earlier attempts in `RetryError.errors` only when the
 * latest attempt has no extractable diagnostics).
 * Never reads or emits `metadata.raw`, `message`, `requestBodyValues`, or HTTP headers.
 */
export function extractSanitizedApiErrorDiagnostics(
  error: unknown,
  maxDepth = 8,
): SanitizedApiErrorDiagnostics | undefined {
  return walkErrorChain(
    error,
    (candidate, continueFrom) => {
      if (APICallError.isInstance(candidate)) {
        return extractFromApiCallError(candidate, continueFrom);
      }
      if (candidate instanceof DecideHttpError) {
        return extractFromDecideHttpError(candidate);
      }
      const transportCode = readKnownTransportErrorCode(candidate);
      return transportCode !== undefined
        ? Object.freeze({ errorCode: transportCode, errorType: 'transport' })
        : undefined;
    },
    maxDepth,
  );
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
