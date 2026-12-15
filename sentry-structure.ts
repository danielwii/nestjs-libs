/**
 * What `instrument.ts` lets leave the process through Sentry: structure only.
 *
 * Why: an error report is written by whoever threw, and an exception message, a provider error or a breadcrumb can
 * hold request text (an email, something a user said). One filter at the single `Sentry.init` blocks every call site
 * at once, including the ones written later (owner decision 2026-11-05; the OpenRouter half is in
 * utils/src/openrouter-deny.ts).
 *
 * What an event keeps: the exception class names along the `cause` chain, an error code that passed a shape check
 * (read from `hint.originalException` through `describeErrorParts`, so no reporting site changes), verified stack frames
 * stripped of any untrusted `error.message` lines and variables/source lines, opaque identifiers (a user id, trace ids,
 * short tags), the fixed runtime
 * contexts, flat shape-checked `llm` diagnostics under `LLM_CONTEXT_KEYS`, and breadcrumb type, category and level.
 * Everything else is dropped: exception values, messages, request data, `extra`, free-text `llm` fields such as
 * `llm.providerError`, user fields other than `id`, the transaction name, the fingerprint. The event is rebuilt from
 * an allowlist, so a field the SDK adds later is dropped until it is added here.
 *
 * Not covered: transactions and Sentry Logs. They are not enabled (`tracesSampleRate`, `tracesSampler` and
 * `enableLogs` are left out of the options), and `beforeSendTransaction` and `beforeSendLog` drop everything so that
 * turning one on later does not send text (`beforeSendTransaction` only takes effect with `traceLifecycle: 'static'`). The noise filter is matched on the original event, before text is removed.
 */
import { describeErrorParts } from '@app/utils/describe-error';

type Json = Record<string, unknown>;

/** Events that are noise, not failures; matched against the message and exception texts before they are dropped. */
const NOISY_PATTERNS = [
  /MISSING_ENV_FILE/i,
  /injecting env/i,
  /#shutdownTracing/,
  /TimeoutNegativeWarning/,
  /DeprecationWarning/,
  /^[DI] \d{4}-\d{2}-\d{2}T.+\| v\d+\.\d+\.\d+ \d+ \|/, // @grpc/grpc-js debug/info logs written to stderr
];

/** Identifiers and short labels are released by shape alone (the same idea as the error code check in describe-error). */
export const OPAQUE_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/;
const CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/;

const EVENT_KEYS = [
  'event_id',
  'timestamp',
  'platform',
  'level',
  'release',
  'environment',
  'server_name',
  'sdk',
  'type',
];
/**
 * The contexts that stay, each with the fixed keys the SDK itself fills (@sentry/bun 11.10: the runtime from the Bun integration,
 * the rest from the node context integration). A key outside the list is dropped, so a context another piece of code set under one
 * of these names cannot carry text, and only a primitive value stays under a listed key.
 */
const CONTEXT_KEYS: Record<string, readonly string[]> = {
  runtime: ['name', 'version'],
  os: ['name', 'version', 'kernel_version', 'build'],
  device: [
    'arch',
    'boot_time',
    'memory_size',
    'free_memory',
    'processor_count',
    'cpu_description',
    'processor_frequency',
  ],
  app: ['app_start_time', 'app_memory', 'free_memory'],
  culture: ['locale', 'timezone'],
  cloud_resource: ['cloud.provider', 'cloud.region', 'cloud.platform'],
};
const TRACE_KEYS = ['trace_id', 'span_id', 'parent_span_id', 'op', 'status', 'origin'];
const LLM_CONTEXT_KEYS = [
  'id',
  'method',
  'model',
  'statusCode',
  'providerName',
  'provider',
  'errorCode',
  'errorType',
  'isRetryable',
] as const;
const FRAME_KEYS = ['filename', 'abs_path', 'module', 'function', 'lineno', 'colno', 'in_app', 'platform', 'package'];
const MECHANISM_KEYS = ['type', 'handled', 'source', 'exception_id', 'parent_id', 'is_exception_group'];
const LINKED_ERRORS_INDEX_RE = /^errors\[(\d+)\]$/;
const STACK_LINE_COL_RE = /^(.+?):(\d+):(\d+)$/;
const STACK_LINE_ONLY_RE = /^(.+?):(\d+)$/;

/** Shown where a message was: the event had text, and the text was removed. */
export const REMOVED_TEXT = '[text removed]';

function isJson(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeGet(obj: unknown, key: string): unknown {
  if ((typeof obj !== 'object' && typeof obj !== 'function') || obj === null) return undefined;
  try {
    return (obj as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isPrimitive(value: unknown): boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function pick(source: Json, keys: readonly string[]): Json {
  const picked: Json = {};
  for (const key of keys) if (source[key] !== undefined) picked[key] = source[key];
  return picked;
}

function opaque(value: unknown): string | undefined {
  const text = typeof value === 'number' ? String(value) : value;
  return typeof text === 'string' && OPAQUE_VALUE.test(text) ? text : undefined;
}

function opaqueContextValue(value: unknown): string | number | boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  return typeof value === 'string' ? opaque(value) : undefined;
}

function textOf(event: Json): string {
  const logentry = isJson(event.logentry) ? event.logentry : {};
  const exception = isJson(event.exception) ? event.exception : {};
  const values = Array.isArray(exception.values) ? exception.values : [];
  const texts = values.filter(isJson).map((v) => [v.type, v.value].filter((x) => typeof x === 'string' && x).join(':'));
  return [event.message, logentry.formatted, logentry.message, ...texts]
    .filter((x): x is string => typeof x === 'string' && x !== '')
    .join('\n');
}

function resolveLinkedChildError(parent: Error, source: string): Error | undefined {
  let candidate: unknown;
  if (source === 'cause' || source === 'error' || source === 'suppressed') {
    candidate = safeGet(parent, source);
  } else {
    const match = LINKED_ERRORS_INDEX_RE.exec(source);
    if (!match) return undefined;
    const list = safeGet(parent, 'errors');
    candidate = Array.isArray(list) ? list[Number(match[1])] : undefined;
  }
  return candidate instanceof Error ? candidate : undefined;
}

/**
 * Maps each Sentry exception entry index to its originating JS `Error` using `mechanism` chain metadata
 * (`exception_id`, `parent_id`, `source`). Unmapped or non-`Error` entries fail closed.
 */
function resolveExceptionErrors(values: readonly unknown[], originalException: unknown): Map<number, Error> {
  const resolved = new Map<number, Error>();
  if (!(originalException instanceof Error)) return resolved;

  if (values.length === 1) {
    const only = values[0];
    const mech = isJson(only) && isJson(only.mechanism) ? only.mechanism : undefined;
    if (mech?.exception_id === undefined || mech.exception_id === 0) {
      resolved.set(0, originalException);
      return resolved;
    }
  }

  const byExceptionId = new Map<number, Json>();
  for (const item of values) {
    if (!isJson(item) || !isJson(item.mechanism)) continue;
    if (typeof item.mechanism.exception_id === 'number') {
      byExceptionId.set(item.mechanism.exception_id, item);
    }
  }

  const cache = new Map<number, Error | null>();
  const resolveById = (id: number, visiting: Set<number>): Error | undefined => {
    if (cache.has(id)) return cache.get(id) ?? undefined;
    if (id === 0) {
      cache.set(0, originalException);
      return originalException;
    }
    if (visiting.has(id)) return undefined;
    visiting.add(id);

    const entry = byExceptionId.get(id);
    const mech = entry && isJson(entry.mechanism) ? entry.mechanism : undefined;
    const parentId = mech?.parent_id;
    const source = mech?.source;
    const result =
      typeof parentId === 'number' && typeof source === 'string'
        ? (() => {
            const parentErr = resolveById(parentId, visiting);
            return parentErr ? resolveLinkedChildError(parentErr, source) : undefined;
          })()
        : undefined;
    visiting.delete(id);
    cache.set(id, result ?? null);
    return result;
  };

  for (let i = 0; i < values.length; i += 1) {
    const item = values[i];
    const mech = isJson(item) && isJson(item.mechanism) ? item.mechanism : undefined;
    if (typeof mech?.exception_id !== 'number') continue;
    const err = resolveById(mech.exception_id, new Set<number>());
    if (err) resolved.set(i, err);
  }
  return resolved;
}

function stripExactErrorHeader(stack: string, err: Error, message: string): string | null {
  const ctorName = safeGet(safeGet(err, 'constructor'), 'name');
  const candidates = [safeGet(err, 'name'), ctorName, 'Error'];
  const prefixes: string[] = [];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && CLASS_NAME.test(candidate) && !prefixes.includes(candidate)) {
      prefixes.push(candidate);
    }
  }

  for (const prefixName of prefixes) {
    if (message.length > 0) {
      const header = `${prefixName}: ${message}`;
      if (stack === header) return '';
      if (stack.startsWith(`${header}\n`)) return stack.slice(header.length + 1);
      if (stack.startsWith(`${header}\r\n`)) return stack.slice(header.length + 2);
    } else {
      if (stack === prefixName || stack === `${prefixName}: `) return '';
      if (stack.startsWith(`${prefixName}\n`)) return stack.slice(prefixName.length + 1);
      if (stack.startsWith(`${prefixName}\r\n`)) return stack.slice(prefixName.length + 2);
      if (stack.startsWith(`${prefixName}: \n`)) return stack.slice(prefixName.length + 3);
      if (stack.startsWith(`${prefixName}: \r\n`)) return stack.slice(prefixName.length + 4);
    }
  }
  return null;
}

/**
 * Strips the untrusted `${name}: ${message}` header from `err.stack` so forged `at fn (...)` lines embedded inside
 * multiline error messages or model outputs can never survive as stack lines. Returns `null` (fail closed) if the
 * stack prefix does not match cleanly.
 */
function extractVerifiedStackLines(err: Error): readonly string[] | null {
  const stack = safeGet(err, 'stack');
  const message = safeGet(err, 'message');
  if (typeof stack !== 'string' || stack.length === 0 || typeof message !== 'string') return null;

  const body = stripExactErrorHeader(stack, err, message);
  if (body === null) return null;
  if (body.length === 0) return [];
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function isUnsafeUnverifiedPath(value: string): boolean {
  return /^https?:\/\//i.test(value) || /[?#\s]/.test(value);
}

function isInAppFilename(filename: string): boolean {
  return (
    !filename.includes('/node_modules/') &&
    !filename.includes('\\node_modules\\') &&
    !filename.startsWith('node:') &&
    !filename.startsWith('bun:') &&
    filename !== 'native' &&
    filename !== 'unknown' &&
    filename !== ':0'
  );
}

/**
 * Reconstructs a single structured Sentry frame exclusively from an engine stack line whose `${name}: ${message}`
 * prefix has already been stripped, ensuring untrusted message or model output bytes can never enter frame fields.
 */
function parseVerifiedStackLine(line: string): Json | null {
  if (!line.startsWith('at ')) return null;
  const rest = line.slice(3).trim();
  if (!rest) return null;

  let fnName = '?';
  let location = rest;
  if (rest.endsWith(')') && rest.includes(' (')) {
    const openParen = rest.lastIndexOf(' (');
    fnName = rest.slice(0, openParen).trim();
    location = rest.slice(openParen + 2, -1).trim();
  }

  let filename = location;
  let lineno: number | undefined;
  let colno: number | undefined;
  const lineColMatch = STACK_LINE_COL_RE.exec(location);
  if (lineColMatch) {
    filename = lineColMatch[1] ?? '';
    lineno = Number(lineColMatch[2]);
    colno = Number(lineColMatch[3]);
  } else {
    const lineOnlyMatch = STACK_LINE_ONLY_RE.exec(location);
    if (lineOnlyMatch) {
      filename = lineOnlyMatch[1] ?? '';
      lineno = Number(lineOnlyMatch[2]);
    }
  }
  if (!filename) return null;

  return {
    filename,
    function: fnName.length > 0 ? fnName : '?',
    ...(lineno !== undefined ? { lineno } : {}),
    ...(colno !== undefined ? { colno } : {}),
    in_app: isInAppFilename(filename),
  };
}

/** Rebuilds Sentry bottom-to-top frames strictly from verified header-stripped stack lines. */
function parseVerifiedStackFrames(verifiedLines: readonly string[]): Json[] {
  const frames: Json[] = [];
  for (const line of verifiedLines) {
    const frame = parseVerifiedStackLine(line);
    if (frame) frames.push(frame);
  }
  return frames.reverse();
}

function structureOfUnverifiedFrame(frame: unknown): Json | null {
  if (!isJson(frame)) return null;
  const picked = pick(frame, FRAME_KEYS);
  const rawPath =
    typeof picked.abs_path === 'string' && picked.abs_path.length > 0
      ? picked.abs_path
      : typeof picked.filename === 'string' && picked.filename.length > 0
        ? picked.filename
        : undefined;
  if (!rawPath) return null;

  if (typeof picked.abs_path === 'string' && isUnsafeUnverifiedPath(picked.abs_path)) return null;
  if (typeof picked.filename === 'string' && isUnsafeUnverifiedPath(picked.filename)) return null;
  if (typeof picked.module === 'string' && isUnsafeUnverifiedPath(picked.module)) return null;
  return picked;
}

function structureOfException(
  value: unknown,
  verifiedLines: readonly string[] | null,
  hasOriginalException: boolean,
): Json {
  if (!isJson(value)) return {};
  const type = typeof value.type === 'string' && CLASS_NAME.test(value.type) ? value.type : 'Error';

  let keptFrames: Json[] | undefined;
  if (hasOriginalException) {
    if (verifiedLines && verifiedLines.length > 0) {
      const rebuilt = parseVerifiedStackFrames(verifiedLines);
      if (rebuilt.length > 0) keptFrames = rebuilt;
    }
  } else if (typeof value.value !== 'string' || !/[\r\n]/.test(value.value)) {
    const rawFrames =
      isJson(value.stacktrace) && Array.isArray(value.stacktrace.frames) ? value.stacktrace.frames : undefined;
    if (rawFrames) {
      const filtered = rawFrames
        .map((frame) => structureOfUnverifiedFrame(frame))
        .filter((frame): frame is Json => frame !== null);
      if (filtered.length > 0) keptFrames = filtered;
    }
  }

  return {
    type,
    ...(isJson(value.mechanism) ? { mechanism: pick(value.mechanism, MECHANISM_KEYS) } : {}),
    ...(typeof value.module === 'string' && OPAQUE_VALUE.test(value.module) ? { module: value.module } : {}),
    ...(keptFrames ? { stacktrace: { frames: keptFrames } } : {}),
  };
}

function structureOfBreadcrumbs(breadcrumbs: unknown): Json[] | undefined {
  if (!Array.isArray(breadcrumbs)) return undefined;
  return breadcrumbs.flatMap((crumb: unknown) => {
    const kept = structureOfBreadcrumb(isJson(crumb) ? crumb : null);
    return kept ? [kept] : [];
  });
}

/**
 * The structure of one breadcrumb, or `null` for a console one. Text (`message`) and `data` (urls, bodies) never
 * stay; what stays says what kind of thing happened and when.
 */
export function structureOfBreadcrumb<T extends Json>(crumb: T | null): Json | null {
  if (crumb === null || crumb.category === 'console') return null;
  const category = opaque(crumb.category);
  const type = opaque(crumb.type);
  return {
    ...(crumb.timestamp !== undefined ? { timestamp: crumb.timestamp } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(crumb.level !== undefined ? { level: crumb.level } : {}),
  };
}

/**
 * `beforeSend`: the event rebuilt from structure only, or `null` for noise.
 *
 * `hint.originalException` supplies the error code/`cause` class names (`describeErrorParts`) and the raw `Error.stack`
 * verified after stripping the exact `${name}: ${message}` header so stack frames are rebuilt strictly from trusted
 * engine lines; message text is never emitted. An event with text but no exception (a captured message) keeps a fixed
 * marker where the text was.
 */
export function structureOfEvent(event: Json, hint?: { originalException?: unknown }): Json | null {
  const haystack = textOf(event);
  if (haystack && NOISY_PATTERNS.some((pattern) => pattern.test(haystack))) return null;

  const out = pick(event, EVENT_KEYS);

  const exception = isJson(event.exception) ? event.exception : undefined;
  const values = exception && Array.isArray(exception.values) ? exception.values : undefined;
  if (values) {
    const hasOriginalException = hint?.originalException !== undefined;
    const resolvedErrors = hasOriginalException
      ? resolveExceptionErrors(values, hint.originalException)
      : new Map<number, Error>();
    out.exception = {
      values: values.map((value, index) => {
        const err = resolvedErrors.get(index);
        const verifiedLines = err ? extractVerifiedStackLines(err) : null;
        return structureOfException(value, verifiedLines, hasOriginalException);
      }),
    };
  } else if (haystack) out.logentry = { message: REMOVED_TEXT };

  const tags: Record<string, string> = {};
  if (isJson(event.tags)) {
    for (const [key, value] of Object.entries(event.tags)) {
      const shaped = opaque(value);
      if (OPAQUE_VALUE.test(key) && shaped !== undefined) tags[key] = shaped;
    }
  }

  const contexts: Json = {};
  if (isJson(event.contexts)) {
    for (const [name, keys] of Object.entries(CONTEXT_KEYS)) {
      const context = event.contexts[name];
      if (!isJson(context)) continue;
      const kept = Object.fromEntries(Object.entries(pick(context, keys)).filter(([, value]) => isPrimitive(value)));
      if (Object.keys(kept).length > 0) contexts[name] = kept;
    }
    if (isJson(event.contexts.trace)) {
      contexts.trace = Object.fromEntries(
        Object.entries(pick(event.contexts.trace, TRACE_KEYS)).filter(([, value]) => isPrimitive(value)),
      );
    }
    if (isJson(event.contexts.llm)) {
      const kept: Json = {};
      for (const key of LLM_CONTEXT_KEYS) {
        const shaped = opaqueContextValue(event.contexts.llm[key]);
        if (shaped !== undefined) kept[key] = shaped;
      }
      if (Object.keys(kept).length > 0) contexts.llm = kept;
    }
  }
  if (hint?.originalException instanceof Error) {
    const { name, code, causes } = describeErrorParts(hint.originalException);
    contexts.error = { name, ...(code !== undefined ? { code } : {}), causes };
    if (code !== undefined) tags.error_code = code;
  }
  if (Object.keys(contexts).length > 0) out.contexts = contexts;
  if (Object.keys(tags).length > 0) out.tags = tags;

  const userId = isJson(event.user) ? opaque(event.user.id) : undefined;
  if (userId !== undefined) out.user = { id: userId };

  const breadcrumbs = structureOfBreadcrumbs(event.breadcrumbs);
  if (breadcrumbs && breadcrumbs.length > 0) out.breadcrumbs = breadcrumbs;

  return out;
}

/**
 * The part of the `Sentry.init` options that decides what may leave. `instrument.ts` spreads it into `init`; the spec
 * asserts what it contains and what it leaves out.
 */
export function sentryStructureOptions() {
  return {
    sendDefaultPii: false,
    beforeSend: (event: Json, hint?: { originalException?: unknown }) => structureOfEvent(event, hint),
    beforeBreadcrumb: (crumb: Json) => structureOfBreadcrumb(crumb),
    // With the SDK default (`traceLifecycle: 'stream'`) @sentry/bun 11.10 ignores beforeSendTransaction and sends spans
    // as span items that carry the segment name and the user's email, name and IP (found by sentry-structure.spec.ts). 'static'
    // makes the drop below take effect, so switching tracing on later still sends no text.
    traceLifecycle: 'static' as const,
    beforeSendTransaction: () => null,
    beforeSendLog: () => null,
  };
}
