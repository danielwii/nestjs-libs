import { z } from 'zod';

/**
 * Contract shape of serialized upstream `GrpcError` JSON emitted by `GrpcExceptionFilter`.
 * When an upstream gRPC error escapes without client-side reconstruction into `OopsError`,
 * its JSON carries `userMessage` (which may quote user-entered text).
 */
const UpstreamGrpcErrorPayloadSchema = z.looseObject({
  httpStatus: z.number(),
  errorCode: z.string(),
  businessCode: z.string(),
  userMessage: z.string(),
  internalDetails: z.string().optional(),
  provider: z.string(),
});

const MAX_REDACTION_DEPTH = 3;

function stripUserMessageFromPayload(
  payload: z.infer<typeof UpstreamGrpcErrorPayloadSchema>,
  depth: number,
): Record<string, unknown> {
  const { userMessage: _omitted, ...rest } = payload;
  if (typeof rest.internalDetails === 'string') {
    rest.internalDetails = redactUpstreamGrpcErrorText(rest.internalDetails, depth + 1);
  }
  return rest;
}

function redactLine(line: string, depth: number): string {
  if (!line.includes('"userMessage"') || !line.includes('{')) return line;

  const end = line.lastIndexOf('}');
  if (end < 0) return line;

  let start = line.indexOf('{');
  while (start >= 0 && start < end) {
    const candidate = line.slice(start, end + 1);
    try {
      const parsed: unknown = JSON.parse(candidate);
      const checked = UpstreamGrpcErrorPayloadSchema.safeParse(parsed);
      if (checked.success) {
        const sanitized = stripUserMessageFromPayload(checked.data, depth);
        return `${line.slice(0, start)}${JSON.stringify(sanitized)}${line.slice(end + 1)}`;
      }
    } catch {
      // Try next `{` in case a prefix contained an earlier brace.
    }
    start = line.indexOf('{', start + 1);
  }

  return line;
}

/**
 * Removes `userMessage` from any serialized upstream `GrpcError` JSON embedded in a log string
 * (raw JSON, `@grpc/grpc-js` `<code> <STATUS>: {...}` message, or Error stack header), while
 * preserving error codes, provider, and `internalDetails` for diagnostics.
 */
export function redactUpstreamGrpcErrorText(text: string, depth = 0): string {
  if (depth >= MAX_REDACTION_DEPTH || !text.includes('"userMessage"') || !text.includes('{')) {
    return text;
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

/**
 * Returns a non-mutating log-safe copy of an unknown exception when it carries an unreconstructed
 * upstream `GrpcError` payload (`Error`, `string`, or plain `{ code, details }` / `GrpcError` object).
 */
export function redactExceptionForLog(exception: unknown): unknown {
  if (exception instanceof Error) {
    const redactedMessage = redactUpstreamGrpcErrorText(exception.message);
    const redactedStack = exception.stack !== undefined ? redactUpstreamGrpcErrorText(exception.stack) : undefined;
    if (redactedMessage === exception.message && redactedStack === exception.stack) {
      return exception;
    }
    const copy = new Error(redactedMessage);
    copy.name = exception.name;
    if (redactedStack !== undefined) {
      copy.stack = redactedStack;
    }
    return copy;
  }

  if (typeof exception === 'string') {
    return redactUpstreamGrpcErrorText(exception);
  }

  if (exception !== null && typeof exception === 'object') {
    const directPayload = UpstreamGrpcErrorPayloadSchema.safeParse(exception);
    if (directPayload.success) {
      return stripUserMessageFromPayload(directPayload.data, 0);
    }

    const record = exception as Record<string, unknown>;
    const rawDetails = record.details;
    const rawMessage = record.message;
    const nextDetails = typeof rawDetails === 'string' ? redactUpstreamGrpcErrorText(rawDetails) : rawDetails;
    const nextMessage = typeof rawMessage === 'string' ? redactUpstreamGrpcErrorText(rawMessage) : rawMessage;
    if (nextDetails !== rawDetails || nextMessage !== rawMessage) {
      return {
        ...record,
        ...(typeof rawDetails === 'string' ? { details: nextDetails } : {}),
        ...(typeof rawMessage === 'string' ? { message: nextMessage } : {}),
      };
    }
  }

  return exception;
}
