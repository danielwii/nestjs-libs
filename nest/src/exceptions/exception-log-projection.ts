import { getErrorMessage, getErrorName } from '@app/utils/error';
import { extractFirstJsonObject } from '@app/utils/json-loose';

import { z } from 'zod';

/**
 * Single source of truth for the serialized `GrpcError` payload emitted by `GrpcExceptionFilter`
 * (aligned with `contract/exceptions/grpc-error.ts`).
 *
 * Uses `z.looseObject` so additive upstream diagnostic fields survive structured log projection
 * while `userMessage` is stripped before writing to logs or downstream `internalDetails`.
 */
export const GrpcErrorSchema = z.looseObject({
  httpStatus: z.number(),
  errorCode: z.string(),
  businessCode: z.string(),
  userMessage: z.string(),
  internalDetails: z.string().optional(),
  provider: z.string(),
});

export type GrpcError = z.infer<typeof GrpcErrorSchema>;

/**
 * Maximum nesting depth for recursive upstream `GrpcError` log projection.
 * Real microservice call chains span 1–4 hops; 8 hops accommodates deep chains before
 * failing closed with `REDACTED_NESTED_GRPC_ERROR` to guard against pathological payloads.
 */
export const MAX_GRPC_ERROR_NESTING_DEPTH = 8;

export const REDACTED_NESTED_GRPC_ERROR = '[REDACTED_NESTED_GRPC_ERROR]';

export interface LogExceptionProjection {
  /** Error name for log headers (`undefined` when unknown). */
  readonly name: string | undefined;
  /** Log-safe summary message derived strictly from the already-projected `value`. */
  readonly message: string;
  /** Non-mutating log-safe representation to pass to structured loggers. */
  readonly value: unknown;
}

/**
 * Structural shape of `@nestjs/microservices` `RpcException`.
 *
 * `@nestjs/microservices` is an optional peer dependency (`package.json`), so this shared
 * projection module must not hold a top-level runtime import from it — pure HTTP consumers
 * load `AnyExceptionFilter` and `LoggerInterceptor` without installing `@nestjs/microservices`.
 */
interface RpcExceptionLike extends Error {
  getError(): unknown;
}

function isRpcExceptionLike(value: unknown): value is RpcExceptionLike {
  return value instanceof Error && typeof Reflect.get(value, 'getError') === 'function';
}

function stripUserMessage(payload: GrpcError, depth: number): Record<string, unknown> {
  const { userMessage: _omitted, ...rest } = payload;
  if (typeof rest.internalDetails === 'string') {
    rest.internalDetails = redactEmbeddedGrpcErrorText(rest.internalDetails, depth + 1);
  }
  return rest;
}

function redactLine(line: string, depth: number): string {
  if (!line.includes('{') || !line.includes('"userMessage"')) return line;

  let cursor = 0;
  let output = '';
  let changed = false;

  while (cursor < line.length) {
    const remaining = line.slice(cursor);
    const candidate = extractFirstJsonObject(remaining);
    if (!candidate) {
      output += remaining;
      break;
    }

    const relStart = remaining.indexOf(candidate);
    if (relStart < 0) {
      // `extractFirstJsonObject` stripped markdown fences around/within `remaining`;
      // if the extracted JSON is a `GrpcError`, fail closed on the remainder.
      try {
        const parsed: unknown = JSON.parse(candidate);
        const checked = GrpcErrorSchema.safeParse(parsed);
        if (checked.success) {
          return `${output}${JSON.stringify(stripUserMessage(checked.data, depth))}`;
        }
      } catch {
        // Not valid JSON; advance past first '{' below.
      }
      const nextBrace = remaining.indexOf('{');
      if (nextBrace < 0) {
        output += remaining;
        break;
      }
      output += remaining.slice(0, nextBrace + 1);
      cursor += nextBrace + 1;
      continue;
    }

    let replaced: string | null = null;
    try {
      const parsed: unknown = JSON.parse(candidate);
      const checked = GrpcErrorSchema.safeParse(parsed);
      if (checked.success) {
        replaced = JSON.stringify(stripUserMessage(checked.data, depth));
      }
    } catch {
      // Non-JSON or non-GrpcError object (e.g. `context={}`); advance past opening `{` below.
    }

    if (replaced !== null) {
      output += remaining.slice(0, relStart) + replaced;
      cursor += relStart + candidate.length;
      changed = true;
    } else {
      output += remaining.slice(0, relStart + 1);
      cursor += relStart + 1;
    }
  }

  return changed ? output : line;
}

/**
 * Removes `userMessage` from any serialized upstream `GrpcError` JSON embedded in a log string
 * (raw JSON, `@grpc/grpc-js` `<code> <STATUS>: {...}` message, or Error stack header), delegating
 * balanced JSON object extraction to `utils/src/json-loose.ts` (`extractFirstJsonObject`) and
 * failing closed when nesting exceeds `MAX_GRPC_ERROR_NESTING_DEPTH`.
 */
export function redactEmbeddedGrpcErrorText(text: string, depth = 0): string {
  if (!text.includes('{') || !text.includes('"userMessage"')) {
    return text;
  }
  if (depth >= MAX_GRPC_ERROR_NESTING_DEPTH) {
    return REDACTED_NESTED_GRPC_ERROR;
  }

  const lines = text.split('\n');
  let changed = false;
  const next: string[] = [];
  for (const line of lines) {
    const redacted = redactLine(line, depth);
    if (redacted !== line) changed = true;
    next.push(redacted);
  }
  return changed ? next.join('\n') : text;
}

function safeMessageFromProjected(projectedValue: unknown): string {
  if (projectedValue === undefined) return 'undefined';
  if (projectedValue === null) return 'null';
  if (typeof projectedValue === 'string') return projectedValue;
  if (
    typeof projectedValue === 'object' &&
    !(projectedValue instanceof Error) &&
    'details' in projectedValue &&
    Reflect.get(projectedValue, 'details') !== undefined
  ) {
    try {
      const serialized = JSON.stringify(projectedValue);
      if (typeof serialized === 'string') return serialized;
    } catch {
      return '[Unserializable]';
    }
  }
  const msg = getErrorMessage(projectedValue);
  if (typeof msg === 'string') return msg;
  return typeof projectedValue === 'symbol' ? projectedValue.toString() : '[Unserializable]';
}

function projectFieldValue(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return redactEmbeddedGrpcErrorText(value, depth);
  }
  if (typeof value === 'object' && value !== null) {
    return projectExceptionForLogInternal(value, depth + 1, seen).value;
  }
  return value;
}

function projectExceptionForLogInternal(
  exception: unknown,
  depth: number,
  seen: WeakSet<object>,
): LogExceptionProjection {
  if (exception === undefined || exception === null) {
    return { name: undefined, message: String(exception), value: exception };
  }

  if (typeof exception === 'string') {
    const safe = redactEmbeddedGrpcErrorText(exception, depth);
    return { name: undefined, message: safe, value: safe };
  }

  if (depth >= MAX_GRPC_ERROR_NESTING_DEPTH) {
    return { name: undefined, message: REDACTED_NESTED_GRPC_ERROR, value: REDACTED_NESTED_GRPC_ERROR };
  }

  if (typeof exception === 'object') {
    if (seen.has(exception)) {
      return { name: undefined, message: '[Circular]', value: '[Circular]' };
    }
    seen.add(exception);
    try {
      if (isRpcExceptionLike(exception)) {
        const inner = projectExceptionForLogInternal(exception.getError(), depth + 1, seen);
        const copy = new Error(inner.message);
        copy.name = exception.name || 'RpcException';
        if (exception.stack !== undefined) {
          copy.stack = redactEmbeddedGrpcErrorText(exception.stack, depth);
        }
        return { name: copy.name, message: copy.message, value: copy };
      }

      if (exception instanceof Error) {
        const redactedMessage = redactEmbeddedGrpcErrorText(exception.message, depth);
        const redactedStack =
          exception.stack !== undefined ? redactEmbeddedGrpcErrorText(exception.stack, depth) : undefined;
        const hasDetails = 'details' in exception;
        const rawDetails: unknown = hasDetails ? Reflect.get(exception, 'details') : undefined;
        const redactedDetails = hasDetails ? projectFieldValue(rawDetails, depth, seen) : undefined;

        if (
          redactedMessage === exception.message &&
          redactedStack === exception.stack &&
          redactedDetails === rawDetails
        ) {
          return { name: getErrorName(exception), message: exception.message, value: exception };
        }

        const copy = new Error(redactedMessage);
        copy.name = exception.name;
        if (redactedStack !== undefined) {
          copy.stack = redactedStack;
        }
        const rawCode: unknown = Reflect.get(exception, 'code');
        if (rawCode !== undefined) {
          Object.assign(copy, { code: rawCode });
        }
        if (hasDetails && redactedDetails !== undefined) {
          Object.assign(copy, { details: redactedDetails });
        }
        return { name: copy.name, message: copy.message, value: copy };
      }

      const directPayload = GrpcErrorSchema.safeParse(exception);
      if (directPayload.success) {
        const safe = stripUserMessage(directPayload.data, depth);
        return { name: getErrorName(safe), message: safeMessageFromProjected(safe), value: safe };
      }

      const hasDetails = 'details' in exception;
      const hasMessage = 'message' in exception;
      const rawDetails: unknown = hasDetails ? Reflect.get(exception, 'details') : undefined;
      const rawMessage: unknown = hasMessage ? Reflect.get(exception, 'message') : undefined;
      const nextDetails = hasDetails ? projectFieldValue(rawDetails, depth, seen) : undefined;
      const nextMessage = hasMessage ? projectFieldValue(rawMessage, depth, seen) : undefined;

      const safeValue =
        nextDetails !== rawDetails || nextMessage !== rawMessage
          ? {
              ...exception,
              ...(hasDetails ? { details: nextDetails } : {}),
              ...(hasMessage ? { message: nextMessage } : {}),
            }
          : exception;

      return {
        name: getErrorName(safeValue),
        message: safeMessageFromProjected(safeValue),
        value: safeValue,
      };
    } finally {
      seen.delete(exception);
    }
  }

  const fallback =
    typeof exception === 'number' || typeof exception === 'boolean' || typeof exception === 'bigint'
      ? `${exception}`
      : typeof exception === 'symbol'
        ? exception.toString()
        : '[Function]';
  return { name: undefined, message: fallback, value: exception };
}

/**
 * Single exception-to-log projection boundary shared by `AnyExceptionFilter`, `GrpcExceptionFilter`,
 * and `LoggerInterceptor`.
 *
 * Projects an unknown exception without mutating the transport object (supporting `Error`,
 * `RpcException`-like wrappers, direct `GrpcError`, structured `{ code, details, message }`
 * objects, strings, and primitives) and derives `message` from the projected `value` so
 * `userMessage` is stripped while upstream diagnostic fields survive structured logging.
 */
export function projectExceptionForLog(exception: unknown): LogExceptionProjection {
  return projectExceptionForLogInternal(exception, 0, new WeakSet<object>());
}
