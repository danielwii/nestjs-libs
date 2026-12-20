export type StreamTerminalState = 'pending' | 'success' | 'failure' | 'abort';

/** Explicit outcome recorded inside `createStreamLifecycle` for internal LLM streaming calls. */
export type StreamTerminalOutcome<DIAGNOSTICS = void> =
  | { readonly status: 'completed' }
  | { readonly status: 'failed'; readonly error: unknown; readonly diagnostics?: DIAGNOSTICS }
  | { readonly status: 'aborted'; readonly reason?: unknown };

/**
 * Discriminated terminal state contract for downstream stream consumers (for example gateway adapters),
 * distinguishing explicit completion from silent EOF (`incomplete`) so streams without a terminal event
 * cannot be mistakenly finalized as successful.
 */
export type StreamTerminalResult<T> =
  | { readonly status: 'completed'; readonly value: T }
  | { readonly status: 'failed'; readonly error: unknown }
  | { readonly status: 'aborted'; readonly reason?: unknown }
  | { readonly status: 'incomplete' };

export interface StreamTerminalTracker<T> {
  complete: (value: T) => boolean;
  fail: (error: unknown) => boolean;
  abort: (reason?: unknown) => boolean;
  finalize: () => StreamTerminalResult<T>;
}

/** Tracks an external stream consumer's single terminal transition; silent EOF yields `{ status: 'incomplete' }`. */
export function createStreamTerminalTracker<T>(): StreamTerminalTracker<T> {
  let settled: Exclude<StreamTerminalResult<T>, { readonly status: 'incomplete' }> | null = null;

  const setTerminal = (next: Exclude<StreamTerminalResult<T>, { readonly status: 'incomplete' }>): boolean => {
    if (settled !== null) return false;
    settled = next;
    return true;
  };

  return {
    complete: (value) => setTerminal({ status: 'completed', value }),
    fail: (error) => setTerminal({ status: 'failed', error }),
    abort: (reason) => setTerminal({ status: 'aborted', reason }),
    finalize: () => settled ?? { status: 'incomplete' },
  };
}

type MaybePromise<T = void> = T | PromiseLike<T>;

export interface StreamLifecycleCallbacks<ERROR_EVENT, END_EVENT, ABORT_EVENT, ERROR_RESULT = void> {
  onError?: (event: ERROR_EVENT) => MaybePromise<ERROR_RESULT>;
  onEnd?: (event: END_EVENT) => MaybePromise;
  onAbort?: (event: ABORT_EVENT) => MaybePromise;
}

export interface StreamLifecycleEffects<
  ERROR_EVENT,
  END_EVENT,
  ABORT_EVENT,
  ERROR_RESULT = void,
  ERROR_DIAGNOSTICS = void,
> {
  cleanup: () => void;
  extractErrorDiagnostics?: (event: ERROR_EVENT) => ERROR_DIAGNOSTICS | undefined;
  /** `result` 是 caller onError 的返回值；caller 抛错时为 `undefined`。 */
  logErrorEvent: (event: ERROR_EVENT, result: ERROR_RESULT | undefined, diagnostics?: ERROR_DIAGNOSTICS) => void;
  logSuccess: (event: END_EVENT) => void;
  logAbort: (event: ABORT_EVENT) => void;
  logFailure: (error: unknown, lastErrorDiagnostics?: ERROR_DIAGNOSTICS) => void;
}

export interface StreamLifecycle<ERROR_EVENT, END_EVENT, ABORT_EVENT, ERROR_RESULT = void, ERROR_DIAGNOSTICS = void> {
  onError: (event: ERROR_EVENT) => Promise<ERROR_RESULT | undefined>;
  onEnd: (event: END_EVENT) => Promise<void>;
  onAbort: (event: ABORT_EVENT) => Promise<void>;
  fail: (error: unknown) => boolean;
  getState: () => StreamTerminalState;
  getOutcome: () => StreamTerminalOutcome<ERROR_DIAGNOSTICS> | null;
}

/**
 * Owns one stream's terminal state. Error events remain non-terminal; the first
 * success, abort, or failure claim owns cleanup and terminal summary logging.
 *
 * `onError` forwards the caller callback's resolved value back to the SDK so
 * directives carried by the return value (e.g. `{ retry: true }`) survive the wrapper,
 * and hands the same value to `logErrorEvent` so the forwarded directive is observable.
 */
export function createStreamLifecycle<
  ERROR_EVENT,
  END_EVENT,
  ABORT_EVENT,
  ERROR_RESULT = void,
  ERROR_DIAGNOSTICS = void,
>(
  callbacks: StreamLifecycleCallbacks<ERROR_EVENT, END_EVENT, ABORT_EVENT, ERROR_RESULT>,
  effects: StreamLifecycleEffects<ERROR_EVENT, END_EVENT, ABORT_EVENT, ERROR_RESULT, ERROR_DIAGNOSTICS> &
    // A managed signal can settle before the SDK supplies an abort event.
    ({ signal?: never } | { signal: AbortSignal | undefined; timedOut: () => boolean; logAbort: () => void }),
): StreamLifecycle<ERROR_EVENT, END_EVENT, ABORT_EVENT, ERROR_RESULT, ERROR_DIAGNOSTICS> {
  let state: StreamTerminalState = 'pending';
  let lastErrorDiagnostics: ERROR_DIAGNOSTICS | undefined;
  let outcome: StreamTerminalOutcome<ERROR_DIAGNOSTICS> | null = null;

  const claim = (
    next: Exclude<StreamTerminalState, 'pending'>,
    nextOutcome: StreamTerminalOutcome<ERROR_DIAGNOSTICS>,
  ): boolean => {
    if (state !== 'pending') return false;
    state = next;
    outcome = nextOutcome;
    return true;
  };

  const finalize = (log: () => void): void => {
    try {
      effects.cleanup();
    } finally {
      log();
    }
  };

  // The SDK rejects usage with the signal's exact reason before it can deliver
  // onAbort. Do not substitute a synthetic event for the SDK's callId and steps.
  let abortDelivered = false;
  const rejectStream = (error: unknown): boolean => {
    if (state !== 'pending') return false;
    if (effects.signal?.aborted && error === effects.signal.reason && !effects.timedOut()) {
      claim('abort', { status: 'aborted', reason: error });
      finalize(effects.logAbort);
      return true;
    }
    claim('failure', {
      status: 'failed',
      error,
      ...(lastErrorDiagnostics !== undefined ? { diagnostics: lastErrorDiagnostics } : {}),
    });
    finalize(() => {
      effects.logFailure(error, lastErrorDiagnostics);
    });
    return true;
  };

  return {
    onError: async (event) => {
      const diagnostics = effects.extractErrorDiagnostics?.(event);
      if (diagnostics !== undefined) {
        lastErrorDiagnostics = diagnostics;
      }
      let result: ERROR_RESULT | undefined;
      try {
        result = await callbacks.onError?.(event);
        return result;
      } finally {
        effects.logErrorEvent(event, result, diagnostics);
      }
    },
    onEnd: async (event) => {
      if (!claim('success', { status: 'completed' })) return;
      try {
        await callbacks.onEnd?.(event);
      } finally {
        finalize(() => {
          effects.logSuccess(event);
        });
      }
    },
    onAbort: async (event) => {
      if (abortDelivered || state === 'success') return;
      abortDelivered = true;
      const reason =
        typeof event === 'object' && event !== null && 'reason' in event
          ? (event as { reason?: unknown }).reason
          : undefined;

      // The SDK also has its own deadline. It can abort without firing our signal.
      if (effects.signal && (effects.signal.aborted || reason !== undefined)) {
        rejectStream(reason ?? effects.signal.reason);
      }

      // A prior usage rejection owns cleanup, never delivery of the SDK event.
      if (state !== 'pending') {
        if (effects.signal) await callbacks.onAbort?.(event);
        return;
      }
      claim('abort', reason !== undefined ? { status: 'aborted', reason } : { status: 'aborted' });
      try {
        await callbacks.onAbort?.(event);
      } finally {
        finalize(() => {
          effects.logAbort(event);
        });
      }
    },
    fail: rejectStream,
    getState: () => state,
    getOutcome: () => outcome,
  };
}
