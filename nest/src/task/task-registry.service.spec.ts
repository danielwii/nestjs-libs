import { BadRequestException } from '@nestjs/common';

import { ErrorCodes } from '@app/nest/exceptions/error-codes';
import { Oops } from '@app/nest/exceptions/oops';
import { flushSentry } from '@app/nest/sentry/sentry-runtime';
import { startSentryTestReceiver } from '@app/nest/sentry/sentry-test-receiver.fixture';

import { TaskRegistryService } from './task-registry.service';

import { setImmediate } from 'node:timers/promises';

import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

function createRegistry(): TaskRegistryService {
  return new TaskRegistryService();
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });
}

describe('TaskRegistryService', () => {
  it('正常执行：fn 被调用，activeTaskCount 先增后减', async () => {
    const registry = createRegistry();
    let called = false;

    await registry.run('test-task', async () => {
      called = true;
      expect(registry.activeTaskCount).toBe(1);
    });

    expect(called).toBe(true);
    expect(registry.activeTaskCount).toBe(0);
  });

  it('超时 abort：signal.aborted === true + 任务被终止', async () => {
    const registry = createRegistry();
    let aborted = false;

    await registry.run(
      'slow-task',
      async ({ signal }) => {
        await sleep(5000, signal).catch(() => {
          aborted = true;
        });
      },
      { timeoutMs: 50 },
    );

    expect(aborted).toBe(true);
    expect(registry.activeTaskCount).toBe(0);
  });

  it('shutdown 拒绝新任务：fn 不被调用', async () => {
    const registry = createRegistry();
    let called = false;

    // 触发 shutdown
    await registry.beforeApplicationShutdown('SIGTERM');

    await registry.run('rejected-task', async () => {
      called = true;
    });

    expect(called).toBe(false);
    expect(registry.shuttingDown).toBe(true);
  });

  it('shutdown 等待运行中任务完成', async () => {
    const registry = createRegistry();
    let taskFinished = false;

    // 启动一个耗时任务（不 await）
    const taskPromise = registry.run('long-task', async () => {
      await sleep(100);
      taskFinished = true;
    });

    expect(registry.activeTaskCount).toBe(1);

    // 触发 shutdown — 应该等到任务完成
    const shutdownPromise = registry.beforeApplicationShutdown('SIGTERM');

    await Promise.all([taskPromise, shutdownPromise]);

    expect(taskFinished).toBe(true);
    expect(registry.activeTaskCount).toBe(0);
  });

  it('并发任务追踪：activeTaskCount 正确', async () => {
    const registry = createRegistry();

    const task1 = registry.run('task-1', async () => {
      await sleep(50);
    });
    const task2 = registry.run('task-2', async () => {
      await sleep(50);
    });
    const task3 = registry.run('task-3', async () => {
      await sleep(50);
    });

    expect(registry.activeTaskCount).toBe(3);

    await Promise.all([task1, task2, task3]);

    expect(registry.activeTaskCount).toBe(0);
  });

  it('fn 抛异常：错误被捕获，不抛到调用者', async () => {
    const registry = createRegistry();

    // 不应该抛出
    await registry.run('failing-task', async () => {
      throw new Error('business error');
    });

    expect(registry.activeTaskCount).toBe(0);
  });

  it('shuttingDown 初始为 false', () => {
    const registry = createRegistry();
    expect(registry.shuttingDown).toBe(false);
  });

  it('beforeApplicationShutdown 无任务时立即返回', async () => {
    const registry = createRegistry();
    await registry.beforeApplicationShutdown('SIGTERM');
    expect(registry.shuttingDown).toBe(true);
  });

  it('runTracked 一个任务完成时只移除自己，drain 继续等其余在途任务', async () => {
    const registry = createRegistry();
    const jobA = Promise.withResolvers<void>();
    const jobB = Promise.withResolvers<void>();
    const runningA = registry.runTracked('jobA', () => jobA.promise);
    const runningB = registry.runTracked('jobB', () => jobB.promise);
    expect(registry.activeTaskNames).toEqual(['jobA', 'jobB']);

    jobA.resolve();
    await runningA;
    expect(registry.activeTaskCount).toBe(1);
    expect(registry.activeTaskNames).toEqual(['jobB']);

    let drainSettled = false;
    const draining = registry.drain(2000, 'SIGTERM').then((result) => {
      drainSettled = true;
      return result;
    });
    await setImmediate();
    expect(drainSettled).toBe(false);

    jobB.resolve();
    await expect(draining).resolves.toEqual({ drained: true, remaining: [] });
    await runningB;
  });

  it('stopAccepting 等异步停接回调完成，已取消注册的回调不再执行', async () => {
    const registry = createRegistry();
    let removedCalls = 0;
    const unsubscribe = registry.registerStopHandler('removed', () => {
      removedCalls += 1;
    });
    unsubscribe();
    const poller = Promise.withResolvers<void>();
    registry.registerStopHandler('poller', () => poller.promise);

    let stopped = false;
    const stopping = registry.stopAccepting('SIGTERM').then(() => {
      stopped = true;
    });
    await setImmediate();
    expect(stopped).toBe(false);

    poller.resolve();
    await stopping;
    expect(removedCalls).toBe(0);
  });

  it('runTracked + stopAccepting + drain 幂等排空：停接新任务、等待在途完成，且超时后二次调用不重复等待', async () => {
    const registry = createRegistry();
    let stoppedCount = 0;
    registry.registerStopHandler('timers', () => {
      stoppedCount += 1;
    });

    const gate = Promise.withResolvers<void>();
    const inFlight = registry.runTracked('cron:batch', async () => {
      await gate.promise;
      return 'done';
    });

    expect(registry.activeTaskCount).toBe(1);
    expect(registry.activeTaskNames).toEqual(['cron:batch']);

    await registry.stopAccepting('SIGTERM');
    expect(stoppedCount).toBe(1);
    expect(registry.shuttingDown).toBe(true);
    // stopAccepting 幂等
    await registry.stopAccepting('SIGTERM');
    expect(stoppedCount).toBe(1);

    // shutdown 后新任务被跳过
    expect(registry.runTracked('cron:after-stop', async () => 'nope')).toBeUndefined();

    // drain 超时返回 remaining，且随后的 beforeApplicationShutdown 复用结果不二次等待
    const firstDrain = registry.drain(40, 'SIGTERM');
    await expect(firstDrain).resolves.toEqual({ drained: false, remaining: ['cron:batch'] });

    // 复用同一次 drain：不启动新的等待，任务仍被挂住时 shutdown 钩子直接返回
    expect(registry.drain(60_000, 'SIGTERM')).toBe(firstDrain);
    await registry.beforeApplicationShutdown('SIGTERM');
    expect(registry.activeTaskCount).toBe(1);

    gate.resolve();
    await expect(inFlight).resolves.toBe('done');
    expect(registry.activeTaskCount).toBe(0);
  });
});

describe('TaskRegistryService Sentry capture (LIBS-SPEC-003 S2 · T9)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    try {
      await Sentry.close(200);
    } catch {
      // ignore
    }
    Sentry.setCurrentClient(undefined as never);
  });

  it('T9: captures unhandled/sync throws, Oops.Panic, and timeouts while excluding 4xx Oops & protocol errors', async () => {
    const receiver = startSentryTestReceiver();
    cleanups.push(() => receiver.stop());

    Sentry.init({
      dsn: receiver.dsn,
      integrations: (defaults) =>
        defaults.filter(
          (i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection',
        ),
    });

    const registry = createRegistry();

    // Async unhandled Error -> reported
    await registry.run('sync-devices', async () => {
      throw new Error('unexpected-boom');
    });

    // Sync throw BEFORE returning Promise -> captured as unhandled & clears timeout timer (N3)
    await registry.run(
      'sync-throw-job',
      (() => {
        throw new Error('sync-before-promise');
      }) as never,
      { timeoutMs: 25 },
    );

    // Fatal Oops.Panic -> reported
    await registry.run('sync-billing', async () => {
      throw Oops.Panic.Database('db-down');
    });

    // Non-fatal 4xx Oops, Oops.Block, BadRequestException(400), ZodError -> NOT reported (A1)
    await registry.run('expected-validation', async () => {
      throw new Oops({ errorCode: ErrorCodes.CLIENT_INPUT_ERROR, oopsCode: 'T901', userMessage: 'skip' });
    });
    await registry.run('expected-block', async () => {
      throw Oops.Block.Forbidden('forbidden');
    });
    await registry.run('expected-bad-request', async () => {
      throw new BadRequestException('invalid task input');
    });
    await registry.run('expected-zod', async () => {
      z.string().parse(123);
    });

    // Timeout -> reported with reason=timeout
    await registry.run(
      'slow-job',
      async ({ signal }) => {
        await sleep(5000, signal).catch(() => undefined);
      },
      { timeoutMs: 30 },
    );

    // Wait past sync-throw-job's 25ms timeout to prove timer was cleared and emits no fake timeout
    await Bun.sleep(45);
    await flushSentry(1500);
    const receivedTags = receiver.events.map((e) => e.tags);
    expect(receivedTags).toHaveLength(4);
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'sync-devices', reason: 'unhandled' }));
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'sync-throw-job', reason: 'unhandled' }));
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'sync-billing', reason: 'unhandled' }));
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'slow-job', reason: 'timeout' }));
    expect(receivedTags).not.toContainEqual(expect.objectContaining({ task: 'sync-throw-job', reason: 'timeout' }));
  });
});
