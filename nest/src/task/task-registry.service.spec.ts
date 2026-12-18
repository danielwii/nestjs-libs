import { ErrorCodes } from '@app/nest/exceptions/error-codes';
import { Oops } from '@app/nest/exceptions/oops';
import { flushSentry } from '@app/nest/sentry/sentry-runtime';

import { TaskRegistryService } from './task-registry.service';

import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';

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

  it('T9: captures unhandled errors, Oops.Panic, and timeouts while ignoring non-fatal Oops 4xx', async () => {
    const receivedTags: Array<Record<string, string> | undefined> = [];
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const text = await req.text();
        const lines = text.split('\n').filter(Boolean);
        for (let i = 1; i + 1 < lines.length; i += 2) {
          const h = JSON.parse(lines[i]!) as { type?: string };
          if (h.type !== 'event') continue;
          const payload = JSON.parse(lines[i + 1]!) as { tags?: Record<string, string> };
          receivedTags.push(payload.tags);
        }
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      },
    });
    cleanups.push(() => server.stop(true));

    Sentry.init({
      dsn: `http://testkey@127.0.0.1:${server.port}/1`,
      integrations: (defaults) =>
        defaults.filter(
          (i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection',
        ),
    });

    const registry = createRegistry();

    // Unhandled Error -> reported
    await registry.run('sync-devices', async () => {
      throw new Error('unexpected-boom');
    });

    // Fatal Oops.Panic -> reported
    await registry.run('sync-billing', async () => {
      throw Oops.Panic.Database('db-down');
    });

    // Non-fatal 4xx Oops & Oops.Block -> NOT reported
    await registry.run('expected-validation', async () => {
      throw new Oops({ errorCode: ErrorCodes.CLIENT_INPUT_ERROR, oopsCode: 'T901', userMessage: 'skip' });
    });
    await registry.run('expected-block', async () => {
      throw Oops.Block.Forbidden('forbidden');
    });

    // Timeout -> reported with reason=timeout
    await registry.run(
      'slow-job',
      async ({ signal }) => {
        await sleep(5000, signal).catch(() => undefined);
      },
      { timeoutMs: 30 },
    );

    await flushSentry(1500);
    expect(receivedTags).toHaveLength(3);
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'sync-devices', reason: 'unhandled' }));
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'sync-billing', reason: 'unhandled' }));
    expect(receivedTags).toContainEqual(expect.objectContaining({ task: 'slow-job', reason: 'timeout' }));
  });
});
