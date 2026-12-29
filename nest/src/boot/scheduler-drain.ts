import { TaskRegistryService } from '@app/nest/task/task-registry.service';

interface CronOptionsLike {
  name?: string;
  cronTime?: unknown;
}

/**
 * Structural contract matching `@nestjs/schedule`'s public `SchedulerOrchestrator` methods.
 *
 * Kept structural so `@app/nest/boot` adds zero dependency on `@nestjs/schedule` (consumers like
 * services using bare intervals do not install `@nestjs/schedule` and must not inherit a peer-group
 * split on `@nestjs/core`).
 */
interface SchedulerOrchestratorLike {
  addCron(methodRef: (...args: unknown[]) => unknown, options: CronOptionsLike): void;
  addInterval(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void;
  addTimeout(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void;
  closeCronJobs(): void;
  clearIntervals(): void;
  clearTimeouts(): void;
}

function isSchedulerOrchestrator(instance: unknown): instance is SchedulerOrchestratorLike {
  if (typeof instance !== 'object' || instance === null) return false;
  const candidate = instance as Record<string, unknown>;
  return (
    typeof candidate.addCron === 'function' &&
    typeof candidate.addInterval === 'function' &&
    typeof candidate.addTimeout === 'function' &&
    typeof candidate.closeCronJobs === 'function' &&
    typeof candidate.clearIntervals === 'function' &&
    typeof candidate.clearTimeouts === 'function'
  );
}

/**
 * NestJS `instrument.instanceDecorator` bridging `@nestjs/schedule` into `TaskRegistryService`.
 *
 * Why this exists:
 * 1. `@nestjs/schedule`'s `SchedulerOrchestrator` stops timers in `beforeApplicationShutdown()`,
 *    which NestJS executes *after* `onModuleDestroy()`. Without an earlier stop hook, cron ticks
 *    continue firing while `onModuleDestroy` disconnects database and Redis pools.
 * 2. `@nestjs/schedule`'s `SchedulerRegistry.deleteCronJob()` calls `cronJob.stop()` synchronously
 *    without awaiting in-flight async callbacks, and `cron` only tracks async completion when
 *    `waitForCompletion: true` is set.
 *
 * Bridging at `SchedulerOrchestrator.addCron/addInterval/addTimeout` (all public methods) wraps
 * every timer-triggered callback through `TaskRegistryService.runTracked()` without touching
 * direct method calls, overlap semantics (`waitForCompletion`), or per-job boilerplate, and
 * registers an idempotent stop handler so Phase 1 stops all timers immediately on SIGTERM.
 */
export function createSchedulerShutdownDecorator(): <T>(instance: T) => T {
  let taskRegistry: TaskRegistryService | undefined;
  const orchestrators = new Set<SchedulerOrchestratorLike>();
  const wrappedOrchestrators = new WeakSet<SchedulerOrchestratorLike>();
  const registeredStopOrchestrators = new WeakSet<SchedulerOrchestratorLike>();

  const wireStopHandlers = () => {
    if (!taskRegistry) return;
    for (const orchestrator of orchestrators) {
      if (registeredStopOrchestrators.has(orchestrator)) continue;
      registeredStopOrchestrators.add(orchestrator);
      taskRegistry.registerStopHandler('nestjs-schedule', () => {
        orchestrator.clearTimeouts();
        orchestrator.clearIntervals();
        orchestrator.closeCronJobs();
      });
    }
  };

  const wrapCallback = (
    label: string,
    methodRef: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) => {
    return (...args: unknown[]) => {
      if (taskRegistry) {
        return taskRegistry.runTracked(label, () => methodRef(...args));
      }
      return methodRef(...args);
    };
  };

  const instrumentOrchestrator = (orchestrator: SchedulerOrchestratorLike) => {
    if (wrappedOrchestrators.has(orchestrator)) return;
    wrappedOrchestrators.add(orchestrator);

    const origAddCron = orchestrator.addCron.bind(orchestrator);
    const origAddInterval = orchestrator.addInterval.bind(orchestrator);
    const origAddTimeout = orchestrator.addTimeout.bind(orchestrator);

    orchestrator.addCron = (methodRef, options) => {
      const name =
        typeof options.name === 'string' && options.name.length > 0
          ? options.name
          : typeof options.cronTime === 'string'
            ? options.cronTime
            : options.cronTime instanceof Date
              ? options.cronTime.toISOString()
              : 'unnamed';
      origAddCron(wrapCallback(`cron:${name}`, methodRef), options);
    };

    orchestrator.addInterval = (methodRef, timeout, name) => {
      const label = `interval:${name !== undefined && name.length > 0 ? name : String(timeout)}`;
      origAddInterval(wrapCallback(label, methodRef), timeout, name);
    };

    orchestrator.addTimeout = (methodRef, timeout, name) => {
      const label = `timeout:${name !== undefined && name.length > 0 ? name : String(timeout)}`;
      origAddTimeout(wrapCallback(label, methodRef), timeout, name);
    };
  };

  return <T>(instance: T): T => {
    if (instance instanceof TaskRegistryService) {
      taskRegistry = instance;
      wireStopHandlers();
      return instance;
    }

    if (isSchedulerOrchestrator(instance)) {
      orchestrators.add(instance);
      instrumentOrchestrator(instance);
      wireStopHandlers();
    }

    return instance;
  };
}
