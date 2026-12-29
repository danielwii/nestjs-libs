import 'reflect-metadata';

import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { BootModule } from '@app/nest/boot/boot.module';
import { createSchedulerShutdownDecorator } from '@app/nest/boot/scheduler-drain';
import { TaskRegistryService } from '@app/nest/task/task-registry.service';

import { setImmediate } from 'node:timers/promises';

import { describe, expect, it, vi } from 'bun:test';

interface CronOptions {
  name?: string;
  cronTime: string;
  waitForCompletion?: boolean;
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
  readonly intervalDelays = new Map<string, number>();
  readonly timeoutDelays = new Map<string, number>();
  stopCalls = { crons: 0, intervals: 0, timeouts: 0 };

  addCron(methodRef: (...args: unknown[]) => unknown, options: CronOptions): void {
    const key = options.name ?? options.cronTime;
    this.crons.set(key, methodRef);
    this.cronOptions.set(key, options);
  }

  addInterval(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void {
    this.intervals.set(name ?? String(timeout), methodRef);
    this.intervalDelays.set(name ?? String(timeout), timeout);
  }

  addTimeout(methodRef: (...args: unknown[]) => unknown, timeout: number, name?: string): void {
    this.timeouts.set(name ?? String(timeout), methodRef);
    this.timeoutDelays.set(name ?? String(timeout), timeout);
  }

  closeCronJobs(): void {
    this.stopCalls.crons += 1;
    this.crons.clear();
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
    const jobGate = Promise.withResolvers<void>();
    const jobStarted = Promise.withResolvers<void>();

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
        jobStarted.resolve();
        await jobGate.promise;
        events.push('cron:end');
      },
      { name: 'scan-resume', cronTime: '30 * * * * *' },
    );

    const cronFn = orchestrator.crons.get('scan-resume')!;
    const inFlight = cronFn();
    await jobStarted.promise;
    expect(taskRegistry.activeTaskCount).toBe(1);
    expect(taskRegistry.activeTaskNames).toEqual(['cron:scan-resume']);

    // Direct app.close() -> beforeApplicationShutdown drains tracked cron BEFORE onApplicationShutdown closes resources
    const closePromise = app.close();
    // Wait for the drain to begin without relying on the stop handlers, so a missing one fails an assertion here
    await vi.waitFor(() => {
      expect(taskRegistry.shuttingDown).toBe(true);
    });
    await setImmediate();
    expect(orchestrator.stopCalls).toEqual({ crons: 1, intervals: 1, timeouts: 1 });
    expect(events).toEqual(['cron:start']);
    jobGate.resolve();

    await closePromise;
    await inFlight;

    expect(events).toEqual(['cron:start', 'cron:end', 'resource:onApplicationShutdown']);

    // Post-shutdown tick must be skipped immediately
    let postShutdownRan = false;
    const postResult = taskRegistry.runTracked('cron:late', async () => {
      postShutdownRan = true;
    });
    expect(postResult).toBeUndefined();
    expect(postShutdownRan).toBe(false);
  });

  it('runs callbacks before any TaskRegistryService exists, and repeated decoration wraps and stops once', async () => {
    const decorate = createSchedulerShutdownDecorator();
    const orchestrator = new FakeSchedulerOrchestrator();
    decorate(orchestrator);
    decorate(orchestrator);
    orchestrator.addTimeout(() => 'ran', 2500, 'early');
    expect(orchestrator.timeouts.get('early')!()).toBe('ran');

    const taskRegistry = decorate(new TaskRegistryService());
    decorate(orchestrator);
    const job = Promise.withResolvers<void>();
    orchestrator.addTimeout(() => job.promise, 2500, 'slow');
    const running = orchestrator.timeouts.get('slow')!();
    expect(taskRegistry.activeTaskNames).toEqual(['timeout:slow']);

    await taskRegistry.stopAccepting();
    expect(orchestrator.stopCalls).toEqual({ crons: 1, intervals: 1, timeouts: 1 });
    job.resolve();
    await running;
  });

  it('tracks intervals/timeouts, preserves sync return values and async rejections, and works when orchestrator is decorated before TaskRegistryService', async () => {
    const decorate = createSchedulerShutdownDecorator();
    const orchestrator = new FakeSchedulerOrchestrator();
    const taskRegistry = new TaskRegistryService();

    // Reverse order: orchestrator decorated first, TaskRegistryService second
    decorate(orchestrator);
    decorate(taskRegistry);

    const intervalGate = Promise.withResolvers<void>();
    let intervalDone = false;
    orchestrator.addInterval(
      async () => {
        await intervalGate.promise;
        intervalDone = true;
      },
      1500,
      'poller',
    );

    orchestrator.addTimeout(() => 'sync-value', 2500, 'once');

    const timeoutGate = Promise.withResolvers<void>();
    orchestrator.addTimeout(() => timeoutGate.promise, 3500, 'slow');

    // Delays and names reach the scheduler unchanged
    expect([...orchestrator.intervalDelays]).toEqual([['poller', 1500]]);
    expect([...orchestrator.timeoutDelays]).toEqual([
      ['once', 2500],
      ['slow', 3500],
    ]);

    orchestrator.addCron(
      async () => {
        throw new Error('job-boom');
      },
      { name: 'failing-cron', cronTime: '* * * * *' },
    );

    // Cron options reach the scheduler untouched, so each job keeps its own overlap policy (all three states)
    const overlapOptions: CronOptions[] = [
      { name: 'omitted', cronTime: '0 * * * *' },
      { name: 'overlapping', cronTime: '0 * * * *', waitForCompletion: false },
      { name: 'exclusive', cronTime: '0 * * * *', waitForCompletion: true },
    ];
    for (const options of overlapOptions) orchestrator.addCron(() => undefined, options);
    const received = ['omitted', 'overlapping', 'exclusive'].map((name) => orchestrator.cronOptions.get(name));
    expect(received.map((options) => options?.waitForCompletion)).toEqual([undefined, false, true]);
    received.forEach((options, index) => expect(options).toBe(overlapOptions[index]));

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
    await setImmediate();
    expect(orchestrator.stopCalls).toEqual({ crons: 1, intervals: 1, timeouts: 1 });
    expect(drainSettled).toBe(false);
    intervalGate.resolve();
    const drainResult = await draining;
    await running;

    expect(intervalDone).toBe(true);
    expect(drainResult).toEqual({ drained: true, remaining: [] });
  });
});
