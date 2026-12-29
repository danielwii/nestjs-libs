import 'reflect-metadata';

import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { BootModule } from '@app/nest/boot/boot.module';
import { createSchedulerShutdownDecorator } from '@app/nest/boot/scheduler-drain';
import { TaskRegistryService } from '@app/nest/task/task-registry.service';

import { describe, expect, it } from 'bun:test';

interface CronOptions {
  name?: string;
  cronTime?: unknown;
  waitForCompletion?: boolean;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Minimal structural stand-in for `@nestjs/schedule`'s `SchedulerOrchestrator`
 * (exposing the same 6 public methods without importing `@nestjs/schedule`).
 */
@Injectable()
class FakeSchedulerOrchestrator {
  readonly crons = new Map<string, (...args: unknown[]) => unknown>();
  readonly intervals = new Map<string, (...args: unknown[]) => unknown>();
  readonly timeouts = new Map<string, (...args: unknown[]) => unknown>();
  readonly cronOptions = new Map<string, CronOptions>();
  stopCalls = { crons: 0, intervals: 0, timeouts: 0 };
  onCloseCronJobs: () => void = () => undefined;

  addCron(methodRef: (...args: unknown[]) => unknown, options: CronOptions): void {
    const key = options.name ?? String(options.cronTime);
    this.crons.set(key, methodRef);
    this.cronOptions.set(key, options);
  }

  addInterval(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void {
    this.intervals.set(name ?? String(timeout), methodRef);
  }

  addTimeout(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void {
    this.timeouts.set(name ?? String(timeout), methodRef);
  }

  closeCronJobs(): void {
    this.stopCalls.crons += 1;
    this.crons.clear();
    this.onCloseCronJobs();
  }

  clearIntervals(): void {
    this.stopCalls.intervals += 1;
    this.intervals.clear();
  }

  clearTimeouts(): void {
    this.stopCalls.timeouts += 1;
    this.timeouts.clear();
  }
}

describe('createSchedulerShutdownDecorator', () => {
  it('wires orchestrator registered before or after TaskRegistryService and drains in-flight callbacks before app.close teardown', async () => {
    const events: string[] = [];
    let releaseJob!: () => void;
    const jobGate = new Promise<void>((resolve) => {
      releaseJob = resolve;
    });
    let jobEntered!: () => void;
    const jobStarted = new Promise<void>((resolve) => {
      jobEntered = resolve;
    });

    @Injectable()
    class ResourceService {
      async onApplicationShutdown(): Promise<void> {
        events.push('resource:onApplicationShutdown');
      }
    }

    @Module({
      imports: [BootModule],
      providers: [FakeSchedulerOrchestrator, ResourceService],
    })
    class TestModule {}

    const app = await NestFactory.create(TestModule, {
      logger: false,
      instrument: { instanceDecorator: createSchedulerShutdownDecorator() },
    });
    await app.init();

    const orchestrator = app.get(FakeSchedulerOrchestrator);
    const taskRegistry = app.get(TaskRegistryService);

    orchestrator.addCron(
      async () => {
        events.push('cron:start');
        jobEntered();
        await jobGate;
        events.push('cron:end');
      },
      { name: 'scan-resume', cronTime: '30 * * * * *' },
    );

    const cronFn = orchestrator.crons.get('scan-resume')!;
    const inFlight = cronFn();
    await jobStarted;
    expect(taskRegistry.activeTaskCount).toBe(1);
    expect(taskRegistry.activeTaskNames).toEqual(['cron:scan-resume']);

    // Direct app.close() -> beforeApplicationShutdown drains tracked cron BEFORE onApplicationShutdown closes resources
    const stopRequested = deferred();
    orchestrator.onCloseCronJobs = stopRequested.resolve;
    const closePromise = app.close();
    await stopRequested.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(['cron:start']);
    releaseJob();

    await closePromise;
    await inFlight;

    expect(orchestrator.stopCalls).toEqual({ crons: 1, intervals: 1, timeouts: 1 });
    expect(events).toEqual(['cron:start', 'cron:end', 'resource:onApplicationShutdown']);

    // Post-shutdown tick must be skipped immediately
    let postShutdownRan = false;
    const postResult = taskRegistry.runTracked('cron:late', async () => {
      postShutdownRan = true;
    });
    expect(postResult).toBeUndefined();
    expect(postShutdownRan).toBe(false);
  });

  it('tracks intervals/timeouts, preserves sync return values and async rejections, and works when orchestrator is decorated before TaskRegistryService', async () => {
    const decorate = createSchedulerShutdownDecorator();
    const orchestrator = new FakeSchedulerOrchestrator();
    const taskRegistry = new TaskRegistryService();

    // Reverse order: orchestrator decorated first, TaskRegistryService second
    decorate(orchestrator);
    decorate(taskRegistry);

    const intervalGate = deferred();
    let intervalDone = false;
    orchestrator.addInterval(
      async () => {
        await intervalGate.promise;
        intervalDone = true;
      },
      1000,
      'poller',
    );

    orchestrator.addTimeout(() => 'sync-value', 50, 'once');

    const timeoutGate = deferred();
    orchestrator.addTimeout(() => timeoutGate.promise, 50, 'slow');

    orchestrator.addCron(
      async () => {
        throw new Error('job-boom');
      },
      { name: 'failing-cron', cronTime: '* * * * *', waitForCompletion: false },
    );

    // Cron options reach the scheduler untouched, so each job keeps its own overlap policy
    orchestrator.addCron(() => undefined, { name: 'plain-cron', cronTime: '* * * * *' });
    expect(orchestrator.cronOptions.get('failing-cron')).toStrictEqual({
      name: 'failing-cron',
      cronTime: '* * * * *',
      waitForCompletion: false,
    });
    expect(orchestrator.cronOptions.get('plain-cron')).toStrictEqual({ name: 'plain-cron', cronTime: '* * * * *' });

    // Sync return preserved without leaking into activeTaskCount
    expect(orchestrator.timeouts.get('once')!()).toBe('sync-value');
    expect(taskRegistry.activeTaskCount).toBe(0);

    // An async timeout stays in flight until it settles
    const slowTimeout = orchestrator.timeouts.get('slow')!();
    expect(taskRegistry.activeTaskNames).toEqual(['timeout:slow']);
    timeoutGate.resolve();
    await slowTimeout;
    expect(taskRegistry.activeTaskCount).toBe(0);

    // Rejection propagated unmodified while cleaning up activeTaskCount
    await expect(Promise.resolve(orchestrator.crons.get('failing-cron')!())).rejects.toThrow('job-boom');
    expect(taskRegistry.activeTaskCount).toBe(0);

    // Async interval tracked and drained cleanly
    const running = orchestrator.intervals.get('poller')!();
    expect(taskRegistry.activeTaskCount).toBe(1);
    let drainSettled = false;
    const draining = taskRegistry.drain(2000, 'SIGTERM').then((result) => {
      drainSettled = true;
      return result;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(drainSettled).toBe(false);
    intervalGate.resolve();
    const drainResult = await draining;
    await running;

    expect(intervalDone).toBe(true);
    expect(drainResult).toEqual({ drained: true, remaining: [] });
    expect(orchestrator.stopCalls).toEqual({ crons: 1, intervals: 1, timeouts: 1 });
  });
});
