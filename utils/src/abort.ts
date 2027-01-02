/**
 * Abort 相关工具函数
 */

/**
 * 尽可能从第三方错误对象中提取"中断"信号。
 * - 支持 AbortError
 * - 支持 message 中包含 aborted/abort_signal/canceled 的情况
 * - 支持直接传递字符串
 */
export function extractAbortReason(err: unknown): string | null {
  if (!err) return null;

  const normalize = (value: string | null | undefined): string | null => {
    if (!value) return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  };

  if (err instanceof Error) {
    if (err.name === 'AbortError') {
      return normalize(err.message) ?? 'abort_signal';
    }
    const message = err.message ? err.message.toLowerCase() : '';
    if (message.includes('aborted') || message.includes('abort signal') || message.includes('canceled')) {
      return normalize(err.message) ?? 'abort_signal';
    }
    if (err.cause) {
      const fromCause = extractAbortReason(err.cause);
      if (fromCause) return fromCause;
    }
    return null;
  }

  if (typeof err === 'string') {
    const normalized = err.toLowerCase();
    if (normalized.includes('abort') || normalized.includes('canceled')) {
      return normalize(err) ?? 'abort_signal';
    }
    return null;
  }

  if (typeof err === 'object') {
    try {
      const stringified = JSON.stringify(err);
      return extractAbortReason(stringified);
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * 创建 AbortError
 */
export function createAbortError(reason?: string): Error {
  const error = new Error(reason ?? 'abort_signal');
  error.name = 'AbortError';
  return error;
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('aborted');
}

/**
 * 让调用方可以在 `signal` 中断时提前结束等待。
 *
 * - 只放弃等待，不取消 `promise` 背后的工作；要取消工作，得把 `signal` 传给产生 `promise` 的一方
 * - 中断时以 `signal.reason` reject（不是 Error 时换成 `new Error('aborted')`）
 * - `promise` 以非 Error 值 reject 时换成 `new Error(String(value))`
 * - 结束后移除挂在 `signal` 上的监听，同一个长寿命 signal 可以反复使用
 */
export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // 避免原 promise 稍后 reject 时触发 unhandledRejection；不影响其他仍在 await 原 promise 的调用方
    void promise.catch(() => {});
    throw toAbortError(signal);
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(toAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
