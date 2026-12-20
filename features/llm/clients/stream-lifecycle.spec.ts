import { createStreamLifecycle, createStreamTerminalTracker } from './stream-lifecycle';

import { describe, expect, it } from 'bun:test';

interface ErrorEvent {
  error: unknown;
}

interface EndEvent {
  usage: { totalTokens: number };
  finalStep?: { usage: { totalTokens: number } };
}

interface AbortEvent {
  reason?: unknown;
}

function createHarness<ERROR_RESULT = void>(
  callbacks: Parameters<typeof createStreamLifecycle<ErrorEvent, EndEvent, AbortEvent, ERROR_RESULT>>[0] = {},
  signal?: AbortSignal,
  timedOut = false,
) {
  const trace: string[] = [];
  const failures: unknown[] = [];
  const loggedErrorResults: (ERROR_RESULT | undefined)[] = [];
  const lifecycle = createStreamLifecycle(callbacks, {
    signal,
    timedOut: () => timedOut,
    cleanup: () => trace.push('cleanup'),
    logErrorEvent: (_event, result) => {
      loggedErrorResults.push(result);
      trace.push('error-event');
    },
    logSuccess: (event) => trace.push(`success:${event.usage.totalTokens}`),
    logAbort: () => trace.push('abort'),
    logFailure: (error) => {
      failures.push(error);
      trace.push('failure');
    },
  });

  return { lifecycle, trace, loggedErrorResults, failures };
}

describe('createStreamLifecycle', () => {
  for (const first of ['usage', 'callback']) {
    for (const source of ['caller cancellation', 'managed timeout', 'SDK timeout']) {
      it(`classifies ${source} once with ${first} first`, async () => {
        const controller = new AbortController();
        const events: AbortEvent[] = [];
        const timeout = source !== 'caller cancellation';
        const { lifecycle, trace, failures } = createHarness(
          {
            onAbort: (event) => {
              events.push(event);
            },
          },
          controller.signal,
          source === 'managed timeout',
        );
        const reason = timeout ? new DOMException('deadline', 'TimeoutError') : new Error('stopped');
        if (source !== 'SDK timeout') controller.abort(reason);
        const event = { reason, steps: [1] };

        if (first === 'usage') lifecycle.fail(reason);
        await lifecycle.onAbort(event);
        if (first === 'callback') lifecycle.fail(reason);
        await lifecycle.onAbort({ reason: 'duplicate' });

        expect(events).toHaveLength(1);
        expect(events[0]).toBe(event);
        expect(lifecycle.getState()).toBe(timeout ? 'failure' : 'abort');
        expect(lifecycle.getOutcome()).toEqual(
          timeout ? { status: 'failed', error: reason } : { status: 'aborted', reason },
        );
        if (timeout) expect(failures[0]).toBe(reason);
        expect(trace).toEqual(['cleanup', timeout ? 'failure' : 'abort']);
      });
    }

    it(`keeps provider failures with ${first} first`, async () => {
      const controller = new AbortController();
      const { lifecycle, trace, failures } = createHarness({}, controller.signal);
      const error = new Error('client_cancelled');
      if (first === 'usage') lifecycle.fail(error);
      await lifecycle.onError({ error });
      if (first === 'callback') lifecycle.fail(error);
      expect(lifecycle.getOutcome()).toEqual({ status: 'failed', error });
      expect(failures[0]).toBe(error);
      expect(trace.filter((x) => x !== 'error-event')).toEqual(['cleanup', 'failure']);
    });
  }

  it('settles a rejected usage without waiting for a possibly absent abort callback', () => {
    const controller = new AbortController();
    const { lifecycle, trace } = createHarness({}, controller.signal);
    controller.abort();
    expect(lifecycle.fail(controller.signal.reason)).toBe(true);
    expect(lifecycle.getState()).toBe('abort');
    expect(trace).toEqual(['cleanup', 'abort']);
  });

  it('does not hide a distinct failure when cancellation races with it', () => {
    const controller = new AbortController();
    const { lifecycle, trace } = createHarness({}, controller.signal);
    controller.abort();
    const error = new Error('upstream');
    lifecycle.fail(error);
    expect(lifecycle.getOutcome()).toEqual({ status: 'failed', error });
    expect(trace).toEqual(['cleanup', 'failure']);
  });

  it('finalizes success once with aggregate usage rather than final-step usage', async () => {
    const { lifecycle, trace } = createHarness({
      onEnd: () => {
        trace.push('caller-end');
      },
    });

    await lifecycle.onEnd({
      usage: { totalTokens: 8 },
      finalStep: { usage: { totalTokens: 5 } },
    });
    await lifecycle.onEnd({ usage: { totalTokens: 13 } });

    expect(lifecycle.getState()).toBe('success');
    expect(trace).toEqual(['caller-end', 'cleanup', 'success:8']);
  });

  it('cleans up and logs success when the caller onEnd throws', async () => {
    const expected = new Error('caller end failed');
    const { lifecycle, trace } = createHarness({
      onEnd: () => {
        trace.push('caller-end');
        throw expected;
      },
    });

    expect(lifecycle.onEnd({ usage: { totalTokens: 5 } })).rejects.toBe(expected);
    await Promise.resolve();

    expect(lifecycle.getState()).toBe('success');
    expect(trace).toEqual(['caller-end', 'cleanup', 'success:5']);
  });

  it('keeps error events non-terminal and allows later success', async () => {
    const { lifecycle, trace } = createHarness({
      onError: () => {
        trace.push('caller-error');
      },
      onEnd: () => {
        trace.push('caller-end');
      },
    });

    await lifecycle.onError({ error: new Error('recoverable') });
    expect(lifecycle.getState()).toBe('pending');
    expect(trace).toEqual(['caller-error', 'error-event']);

    await lifecycle.onEnd({ usage: { totalTokens: 3 } });
    expect(trace).toEqual(['caller-error', 'error-event', 'caller-end', 'cleanup', 'success:3']);
  });

  it('forwards the caller onError result to both the SDK and the error-event log', async () => {
    const { lifecycle, trace, loggedErrorResults } = createHarness<void | { retry: true }>({
      onError: () => {
        trace.push('caller-error');
        return { retry: true };
      },
    });

    const result = await lifecycle.onError({ error: new Error('provider') });

    expect(result).toEqual({ retry: true });
    expect(loggedErrorResults).toEqual([{ retry: true }]);
    expect(lifecycle.getState()).toBe('pending');
    expect(trace).toEqual(['caller-error', 'error-event']);
  });

  it('logs the error event with an undefined result when the caller onError throws', async () => {
    const { lifecycle, loggedErrorResults } = createHarness<void | { retry: true }>({
      onError: () => {
        throw new Error('caller error callback failed');
      },
    });

    expect(lifecycle.onError({ error: new Error('provider') })).rejects.toThrow('caller error callback failed');
    await Promise.resolve();

    expect(loggedErrorResults).toEqual([undefined]);
  });

  it('logs an error event even when the caller callback throws', async () => {
    const expected = new Error('caller error callback failed');
    const { lifecycle, trace } = createHarness({
      onError: () => {
        trace.push('caller-error');
        throw expected;
      },
    });

    expect(lifecycle.onError({ error: new Error('provider event') })).rejects.toBe(expected);
    await Promise.resolve();

    expect(lifecycle.getState()).toBe('pending');
    expect(trace).toEqual(['caller-error', 'error-event']);
  });

  it('finalizes abort exactly once when the caller callback throws', async () => {
    const expected = new Error('caller abort failed');
    const { lifecycle, trace } = createHarness({
      onAbort: () => {
        trace.push('caller-abort');
        throw expected;
      },
    });

    expect(lifecycle.onAbort({ reason: 'cancelled' })).rejects.toBe(expected);
    await Promise.resolve();
    await lifecycle.onAbort({ reason: 'duplicate' });

    expect(lifecycle.getState()).toBe('abort');
    expect(trace).toEqual(['caller-abort', 'cleanup', 'abort']);
  });

  it('finalizes fatal failure exactly once', () => {
    const { lifecycle, trace } = createHarness();

    expect(lifecycle.fail(new Error('fatal'))).toBe(true);
    expect(lifecycle.fail(new Error('duplicate'))).toBe(false);

    expect(lifecycle.getState()).toBe('failure');
    expect(trace).toEqual(['cleanup', 'failure']);
  });

  it('lets the first terminal claim win', async () => {
    const { lifecycle, trace } = createHarness({
      onEnd: () => {
        trace.push('caller-end');
      },
      onAbort: () => {
        trace.push('caller-abort');
      },
    });

    const end = lifecycle.onEnd({ usage: { totalTokens: 1 } });
    const abort = lifecycle.onAbort({ reason: 'too late' });
    lifecycle.fail(new Error('too late'));
    await Promise.all([end, abort]);

    expect(lifecycle.getState()).toBe('success');
    expect(trace).toEqual(['caller-end', 'cleanup', 'success:1']);
  });

  it('captures non-undefined error diagnostics synchronously before caller onError and forwards them to fail()', async () => {
    const recordedEventDiags: Array<string | undefined> = [];
    const recordedFailDiags: Array<string | undefined> = [];
    let call = 0;

    const lifecycle = createStreamLifecycle<ErrorEvent, EndEvent, AbortEvent, void, string>(
      {
        onError: () => {
          throw new Error('caller failed');
        },
      },
      {
        cleanup: () => {},
        extractErrorDiagnostics: () => {
          call += 1;
          return call === 1 ? 'status=429' : undefined;
        },
        logErrorEvent: (_event, _result, diagnostics) => {
          recordedEventDiags.push(diagnostics);
        },
        logSuccess: () => {},
        logAbort: () => {},
        logFailure: (_error, lastErrorDiagnostics) => {
          recordedFailDiags.push(lastErrorDiagnostics);
        },
      },
    );

    expect(lifecycle.onError({ error: new Error('first') })).rejects.toThrow('caller failed');
    await Promise.resolve();
    expect(lifecycle.onError({ error: new Error('second without diag') })).rejects.toThrow('caller failed');
    await Promise.resolve();

    lifecycle.fail(new Error('NoOutputGeneratedError'));

    expect(recordedEventDiags).toEqual(['status=429', undefined]);
    expect(recordedFailDiags).toEqual(['status=429']);
    expect(lifecycle.getOutcome()).toEqual({
      status: 'failed',
      error: expect.any(Error),
      diagnostics: 'status=429',
    });
  });

  it('tracks typed StreamTerminalOutcome across pending, completed, and aborted states', async () => {
    const completed = createHarness();
    expect(completed.lifecycle.getOutcome()).toBeNull();
    await completed.lifecycle.onEnd({ usage: { totalTokens: 7 } });
    expect(completed.lifecycle.getOutcome()).toEqual({ status: 'completed' });

    const aborted = createHarness();
    await aborted.lifecycle.onAbort({ reason: 'client_disconnect' });
    expect(aborted.lifecycle.getOutcome()).toEqual({ status: 'aborted', reason: 'client_disconnect' });
  });
});

describe('createStreamTerminalTracker', () => {
  it('returns incomplete when stream ends without an explicit terminal transition (no silent success)', () => {
    const tracker = createStreamTerminalTracker<string>();
    expect(tracker.finalize()).toEqual({ status: 'incomplete' });
  });

  it('locks the first terminal outcome and rejects subsequent overrides', () => {
    const completed = createStreamTerminalTracker<string>();
    expect(completed.complete('thread-123')).toBe(true);
    expect(completed.fail(new Error('late error'))).toBe(false);
    expect(completed.abort('late abort')).toBe(false);
    expect(completed.finalize()).toEqual({ status: 'completed', value: 'thread-123' });

    const failed = createStreamTerminalTracker<string>();
    const err = new Error('upstream failure');
    expect(failed.fail(err)).toBe(true);
    expect(failed.complete('fake-thread')).toBe(false);
    expect(failed.finalize()).toEqual({ status: 'failed', error: err });

    const aborted = createStreamTerminalTracker<string>();
    expect(aborted.abort('client_closed')).toBe(true);
    expect(aborted.complete('thread-ignored')).toBe(false);
    expect(aborted.finalize()).toEqual({ status: 'aborted', reason: 'client_closed' });
  });
});
