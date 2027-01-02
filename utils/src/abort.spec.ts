import { raceWithAbort } from './abort';

import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { describe, expect, it } from 'bun:test';

/**
 * bun test 会把任何 unhandledRejection 记为当前用例失败（此时 `process.on('unhandledRejection')` 收不到事件），
 * 所以"晚到的 reject 没人接"这类用例只需在 reject 之后让出一轮事件循环。
 */

const listenerCount = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    (value) => {
      throw new Error(`expected a rejection, got ${String(value)}`);
    },
    (error: unknown) => error,
  );

const abortedWith = (reason?: unknown) => {
  const controller = new AbortController();
  controller.abort(reason);
  return controller.signal;
};

describe('raceWithAbort', () => {
  it('resolves with the value and leaves no listener on the signal', async () => {
    const { signal } = new AbortController();
    const source = Promise.withResolvers<string>();

    const raced = raceWithAbort(source.promise, signal);
    expect(listenerCount(signal)).toBe(1);
    source.resolve('done');

    expect(await raced).toBe('done');
    expect(listenerCount(signal)).toBe(0);
  });

  it.each([
    ['TypeError', new TypeError('bad input')],
    ['DOMException', new DOMException('timed out', 'TimeoutError')],
  ])('passes the same %s rejection through and leaves no listener', async (_label, failure) => {
    const { signal } = new AbortController();

    const error = await rejectionOf(raceWithAbort(Promise.reject(failure), signal));

    expect(error).toBe(failure);
    expect(listenerCount(signal)).toBe(0);
  });

  it('wraps a non-Error rejection and leaves no listener', async () => {
    const { signal } = new AbortController();
    const source = Promise.withResolvers<never>();

    const raced = rejectionOf(raceWithAbort(source.promise, signal));
    source.reject('boom');
    const error = await raced;

    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'boom');
    expect(listenerCount(signal)).toBe(0);
  });

  describe('signal already aborted', () => {
    it.each([
      ['a custom Error', new RangeError('caller gave up')],
      ['the default AbortError', undefined],
    ])('rejects with %s from the signal even if the promise is already resolved', async (_label, reason) => {
      const signal = abortedWith(reason);

      const error = await rejectionOf(raceWithAbort(Promise.resolve('ready'), signal));

      expect(error).toBe(signal.reason);
      expect(listenerCount(signal)).toBe(0);
    });

    it('rejects with a plain Error when the reason is not an Error', async () => {
      const error = await rejectionOf(raceWithAbort(Promise.resolve('ready'), abortedWith('stop')));

      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty('message', 'aborted');
    });

    it('does not leave a later rejection of the promise unhandled', async () => {
      const source = Promise.withResolvers<never>();

      await rejectionOf(raceWithAbort(source.promise, abortedWith('stop')));
      source.reject(new Error('late failure'));
      await nextTurn();
    });
  });

  describe('signal aborted while waiting', () => {
    it.each(['resolve', 'reject'] as const)(
      'rejects with the abort reason at once, and a later %s is ignored',
      async (outcome) => {
        const controller = new AbortController();
        const source = Promise.withResolvers<string>();
        const reason = new Error('caller gave up');

        const raced = rejectionOf(raceWithAbort(source.promise, controller.signal));
        controller.abort(reason);

        expect(await raced).toBe(reason);
        // 原 promise 可能永远不结束，监听不能等它结束才移除
        expect(listenerCount(controller.signal)).toBe(0);

        if (outcome === 'resolve') source.resolve('late value');
        else source.reject(new Error('late failure'));
        await nextTurn();
      },
    );

    it('rejects with a plain Error when the reason is not an Error', async () => {
      const controller = new AbortController();
      const { promise } = Promise.withResolvers<never>();

      const raced = rejectionOf(raceWithAbort(promise, controller.signal));
      controller.abort('non-error');
      const error = await raced;

      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty('message', 'aborted');
    });
  });
});
