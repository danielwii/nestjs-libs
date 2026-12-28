import { Injectable } from '@nestjs/common';

import { SysEnv } from '@app/env';
import { shouldReportExceptionToSentry } from '@app/nest/exceptions/error-descriptor';
import { captureFatalException } from '@app/nest/sentry/sentry-runtime';
import { getAppLogger } from '@app/utils/app-logger';
import { getErrorMessage } from '@app/utils/error';

import type { BeforeApplicationShutdown } from '@nestjs/common';

// ==================== Types ====================

export interface TaskRunOptions {
  /** 任务超时，单位 ms，默认 60_000 */
  timeoutMs?: number;
}

/** 传递给任务函数的上下文 */
export interface TaskContext {
  /** 超时或 shutdown 时会 abort */
  signal: AbortSignal;
}

export type TaskFn = (ctx: TaskContext) => Promise<void>;

export type TaskStopHandler = () => void | Promise<void>;

export interface TaskDrainResult {
  /** 是否在超时前全部排空 */
  drained: boolean;
  /** 超时时仍在运行的任务名 */
  remaining: string[];
}

interface RunningTask {
  name: string;
  promise: Promise<void>;
}

interface RegisteredStopHandler {
  name: string;
  stop: TaskStopHandler;
}

// ==================== Service ====================

const DEFAULT_TIMEOUT_MS = 60_000;

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * 任务注册表 — 追踪运行中的后台/定时任务，提供超时控制、停接新任务和 graceful drain
 *
 * 设计参考 ConnectionManagerService（Set 追踪 + shuttingDown + lifecycle 提前触发 + beforeApplicationShutdown 兜底）。
 *
 * 两种接入方式：
 * 1. `run(name, fn, opts)`：受管任务（带超时 AbortSignal + 异常捕获与 Sentry 上报）
 * 2. `runTracked(name, fn)`：透传追踪（不改变任务自身的超时、重试或错误处理语义，供 `@nestjs/schedule` 等调度层统一接入）
 *
 * Shutdown 行为：
 * 1. `stopAccepting()`（lifecycle Phase 1 立即触发）：标记 shuttingDown、调用已注册的 stop handlers 停掉定时器/轮询器，阻止新任务启动
 * 2. `drain(timeoutMs)`（lifecycle Phase 3、app.close 之前触发）：等待所有在途任务完成（受 timeoutMs 保护），确保在 Prisma/Redis 断开前完成收尾
 * 3. `beforeApplicationShutdown()`（Phase 4 / 直接调 app.close() 兜底）：幂等复用同一次 drain，不重复等待
 */
@Injectable()
export class TaskRegistryService implements BeforeApplicationShutdown {
  private readonly logger = getAppLogger('TaskRegistry');
  private readonly runningTasks = new Set<RunningTask>();
  private readonly stopHandlers = new Set<RegisteredStopHandler>();
  private _shuttingDown = false;
  private _stopPromise: Promise<void> | undefined;
  private _drainPromise: Promise<TaskDrainResult> | undefined;

  /**
   * 注册 shutdown 停接回调（如停止 @nestjs/schedule 定时器、清理 setInterval）。
   * 返回取消注册函数。
   */
  registerStopHandler(name: string, stop: TaskStopHandler): () => void {
    const entry: RegisteredStopHandler = { name, stop };
    this.stopHandlers.add(entry);
    return () => {
      this.stopHandlers.delete(entry);
    };
  }

  /**
   * 执行一个受管理的任务
   *
   * - shutdown 中：跳过 + warning
   * - 超时：abort signal + error 日志（非预期，业务出问题了）
   * - fn 异常：捕获 + error 日志（不抛给调用者）
   * - 完成后自动清理
   */
  async run(name: string, fn: TaskFn, opts?: TaskRunOptions): Promise<void> {
    if (this._shuttingDown) {
      this.logger.warning`#run skipped (shutting down): ${name}`;
      return;
    }

    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const controller = new AbortController();

    const timeout = setTimeout(() => {
      const timeoutError = new Error(`Task "${name}" timed out after ${timeoutMs}ms`);
      this.logger.error`#run timeout (${timeoutMs}ms): ${name}`;
      captureFatalException(timeoutError, { tags: { task: name, reason: 'timeout' } });
      controller.abort(timeoutError);
    }, timeoutMs);

    const entry: RunningTask = { name, promise: Promise.resolve() };

    const taskPromise = Promise.resolve()
      .then(() => fn({ signal: controller.signal }))
      .catch((err: unknown) => {
        // 超时触发的 AbortError 已在 setTimeout 回调打过 error 日志并上报
        if (!controller.signal.aborted) {
          this.logger.error`#run failed: ${name} ${err}`;
          if (shouldReportExceptionToSentry(err)) {
            captureFatalException(err, { tags: { task: name, reason: 'unhandled' } });
          }
        }
      })
      .finally(() => {
        clearTimeout(timeout);
        this.runningTasks.delete(entry);
        this.logger.debug`#run completed: ${name} remaining=${this.runningTasks.size}`;
      });

    entry.promise = taskPromise;
    this.runningTasks.add(entry);
    this.logger.debug`#run started: ${name} running=${this.runningTasks.size}`;

    await taskPromise;
  }

  /**
   * 透传追踪一次后台/定时任务执行，不吞异常、不附加额外超时。
   *
   * - shutdown 中：跳过并返回 undefined
   * - 同步返回：直接返回结果，不进入在途集合
   * - 异步返回：在途期间计入 runningTasks 供 drain 等待，原样返回/抛出原 Promise 结果
   */
  runTracked<T>(name: string, fn: () => Promise<T> | T): Promise<T | undefined> | T | undefined {
    if (this._shuttingDown) {
      this.logger.debug`#runTracked skipped (shutting down): ${name}`;
      return undefined;
    }

    const result = fn();
    if (!isPromiseLike<T>(result)) {
      return result;
    }

    const entry: RunningTask = { name, promise: Promise.resolve() };
    const cleanup = () => {
      this.runningTasks.delete(entry);
      this.logger.debug`#runTracked completed: ${name} remaining=${this.runningTasks.size}`;
    };
    // 在返回给调用方的 Promise 决议/拒绝前同步移除在途条目，保证调用方 await 恢复时 activeTaskCount 已归零；
    // entry.promise 永不 reject，供 drain 安全等待，同时原样透传原值或异常给调用方。
    const tracked = Promise.resolve(result).then(
      (value) => {
        cleanup();
        return value;
      },
      (error: unknown) => {
        cleanup();
        throw error;
      },
    );
    entry.promise = tracked.then(
      () => undefined,
      () => undefined,
    );
    this.runningTasks.add(entry);
    this.logger.debug`#runTracked started: ${name} running=${this.runningTasks.size}`;

    return tracked;
  }

  /** 是否正在关闭 */
  get shuttingDown(): boolean {
    return this._shuttingDown;
  }

  /** 当前运行中的任务数 */
  get activeTaskCount(): number {
    return this.runningTasks.size;
  }

  /** 当前运行中的任务名列表 */
  get activeTaskNames(): string[] {
    return Array.from(this.runningTasks, (t) => t.name);
  }

  /**
   * 立即停止接收新任务并运行所有已注册的 stop handler（幂等）。
   *
   * 由 lifecycle.ts Phase 1 调用，确保 drain 延迟与关闭期间不再触发新的定时任务。
   */
  stopAccepting(signal?: string): Promise<void> {
    this._shuttingDown = true;
    if (this._stopPromise) return this._stopPromise;

    this._stopPromise = (async () => {
      const handlers = Array.from(this.stopHandlers);
      if (handlers.length === 0) return;
      this.logger
        .info`#stopAccepting signal=${signal ?? 'unknown'} stopping ${handlers.length} handler(s) activeTasks=${this.runningTasks.size}`;
      await Promise.allSettled(
        handlers.map(async ({ name, stop }) => {
          try {
            await stop();
          } catch (error) {
            this.logger.warning`#stopAccepting handler "${name}" failed: ${getErrorMessage(error)}`;
          }
        }),
      );
    })();

    return this._stopPromise;
  }

  /**
   * 停止新任务并等待所有在途任务完成（幂等）。
   *
   * 由 lifecycle.ts Phase 3（在 app.close() 销毁 Prisma/Redis 之前）调用；
   * 若已执行过一次 drain（无论完成或超时），后续调用（如 beforeApplicationShutdown）直接复用结果，避免二次等待。
   */
  drain(timeoutMs?: number, signal?: string): Promise<TaskDrainResult> {
    if (this._drainPromise) return this._drainPromise;

    this._drainPromise = (async () => {
      await this.stopAccepting(signal);

      if (this.runningTasks.size === 0) {
        this.logger.info`#drain signal=${signal ?? 'unknown'} no running tasks`;
        return { drained: true, remaining: [] };
      }

      const deadline = timeoutMs !== undefined && timeoutMs > 0 ? Date.now() + timeoutMs : undefined;
      this.logger
        .info`#drain signal=${signal ?? 'unknown'} waiting for ${this.runningTasks.size} task(s): ${this.activeTaskNames.join(', ')}`;

      while (this.runningTasks.size > 0) {
        const snapshot = Array.from(this.runningTasks, (t) => t.promise);
        const allSettled = Promise.allSettled(snapshot).then(() => true as const);

        if (deadline === undefined) {
          await allSettled;
          continue;
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;

        let timer: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, remainingMs);
        });
        const settled = await Promise.race([allSettled, timedOut]);
        clearTimeout(timer);
        if (!settled) break;
      }

      const remaining = this.activeTaskNames;
      if (remaining.length > 0) {
        this.logger
          .warning`#drain signal=${signal ?? 'unknown'} timed out after ${timeoutMs ?? 0}ms remaining=${remaining.length}: ${remaining.join(', ')}`;
        return { drained: false, remaining };
      }

      this.logger.info`#drain signal=${signal ?? 'unknown'} all tasks drained`;
      return { drained: true, remaining: [] };
    })();

    return this._drainPromise;
  }

  /**
   * NestJS shutdown 钩子 — 直接调 app.close()（未经过 lifecycle.ts Phase 3）时的兜底排空。
   */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    await this.drain(SysEnv.IN_FLIGHT_TIMEOUT_MS, signal);
  }
}
