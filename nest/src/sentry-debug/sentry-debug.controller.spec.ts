import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { AnyExceptionFilter } from '@app/nest/exceptions/any-exception.filter';
import { LocalOnlyGuard } from '@app/nest/guards';
import { attachSentryTransportMonitor, recordBeforeSendDrop } from '@app/nest/sentry/sentry-runtime';
import { startSentryTestReceiver } from '@app/nest/sentry/sentry-test-receiver.fixture';

import { SentryDebugController } from './sentry-debug.controller';

import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';

import type { ExecutionContext } from '@nestjs/common';

@Module({
  controllers: [SentryDebugController],
})
class SentryDebugTestModule {}

function makeMockHttpContext(ip: string): ExecutionContext {
  return {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => ({ ip, headers: {}, socket: { remoteAddress: ip } }),
    }),
  } as unknown as ExecutionContext;
}

describe('SentryDebugController (@LocalOnly GET /sentry-debug · T4)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  const origEnv = { ...process.env };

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

    for (const key of ['SENTRY_DSN', 'SENTRY_RELEASE', 'SENTRY_ENVIRONMENT', 'APP_NAME']) {
      if (origEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = origEnv[key];
      }
    }
  });

  it('T4: enforces HTTP @LocalOnly rejection and isolates probeEventId regardless of concurrent 403/drop order', async () => {
    const guard = new LocalOnlyGuard();
    expect(() => guard.canActivate(makeMockHttpContext('192.0.2.1'))).toThrow();
    expect(guard.canActivate(makeMockHttpContext('127.0.0.1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::ffff:127.0.0.1'))).toBe(true);

    let bgEventId = '';
    let orderMode: 'bg_first' | 'bg_last' = 'bg_first';
    const receivedProbeEnvelopeEventIds: string[] = [];

    let markBgFirstArrived!: () => void;
    const bgFirstArrived = new Promise<void>((resolve) => {
      markBgFirstArrived = resolve;
    });
    let markProbe1Arrived!: () => void;
    const probe1Arrived = new Promise<void>((resolve) => {
      markProbe1Arrived = resolve;
    });
    let markBg1AfterSend!: () => void;
    const bg1AfterSend = new Promise<void>((resolve) => {
      markBg1AfterSend = resolve;
    });

    let markBgLastArrived!: () => void;
    const bgLastArrived = new Promise<void>((resolve) => {
      markBgLastArrived = resolve;
    });
    let markProbe2AfterSend!: () => void;
    const probe2AfterSend = new Promise<void>((resolve) => {
      markProbe2AfterSend = resolve;
    });

    const fakeSentryServer = startSentryTestReceiver({
      onRequest: async (events) => {
        const eventIds = events.map((e) => e.event_id).filter((id): id is string => Boolean(id));
        if (eventIds.length === 0) {
          return new Response(null, { status: 200 });
        }
        if (bgEventId && eventIds.every((id) => id === bgEventId)) {
          if (orderMode === 'bg_first') {
            markBgFirstArrived();
            await probe1Arrived;
            return new Response('background rejected first', { status: 403 });
          }
          markBgLastArrived();
          await probe2AfterSend;
          return new Response('background rejected last', { status: 403 });
        }
        for (const id of eventIds) {
          receivedProbeEnvelopeEventIds.push(id);
        }
        if (orderMode === 'bg_first') {
          markProbe1Arrived();
          // Ensure client received bg 403 afterSendEvent BEFORE probe 200 responds (kills "first receipt wins")
          await bg1AfterSend;
        }
        if (orderMode === 'bg_last') {
          // Inject unrelated drop WHILE probe2's observer is actively registered inside sendSentryProbe()
          recordBeforeSendDrop('unrelated-concurrent-drop');
        }
        return new Response(JSON.stringify({ id: eventIds[0] }), { status: 200 });
      },
    });
    cleanups.push(() => fakeSentryServer.stop());

    process.env.SENTRY_DSN = fakeSentryServer.dsn;
    process.env.SENTRY_RELEASE = 't4-release@1.0.0';
    process.env.SENTRY_ENVIRONMENT = 'staging';
    process.env.APP_NAME = 't4-app';

    Sentry.init({
      dsn: fakeSentryServer.dsn,
      release: 't4-release@1.0.0',
      environment: 'staging',
      serverName: 't4-app',
      integrations: (defaults) =>
        defaults.filter(
          (i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection',
        ),
    });
    const client = Sentry.getClient()!;
    const detachMonitor = attachSentryTransportMonitor(client, { cooldownMs: 60_000 });
    cleanups.push(detachMonitor);
    const offHook = client.on('afterSendEvent', (event, sendResponse) => {
      if (event.event_id === bgEventId && orderMode === 'bg_first') {
        markBg1AfterSend();
      }
      if (orderMode === 'bg_last' && event.event_id !== bgEventId && sendResponse.statusCode === 200) {
        markProbe2AfterSend();
      }
    });
    cleanups.push(offHook);

    const app = await NestFactory.create(SentryDebugTestModule, { logger: false });
    // Enable trust proxy in test app so X-Forwarded-For exercises real HTTP non-localhost rejection through Nest guards/filters
    (app.getHttpAdapter().getInstance() as { set: (k: string, v: unknown) => void }).set('trust proxy', 1);
    app.useGlobalFilters(new AnyExceptionFilter(app));
    await app.init();
    const httpServer = await app.listen(0, '127.0.0.1');
    cleanups.push(async () => {
      await app.close();
    });

    const address = httpServer.address() as { port: number };
    const remoteRes = await fetch(`http://127.0.0.1:${address.port}/sentry-debug`, {
      headers: { 'x-forwarded-for': '203.0.113.42' },
    });
    expect(remoteRes.status).toBe(403);

    // Phase A: Concurrent 403 fires afterSendEvent FIRST while probe1 awaits flush -> probe1 still gets HTTP 200
    orderMode = 'bg_first';
    const bgId1 = Sentry.captureException(new Error('concurrent-bg-403-first'));
    bgEventId = bgId1;
    await bgFirstArrived;

    const res1 = await fetch(`http://127.0.0.1:${address.port}/sentry-debug`);
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      success: boolean;
      eventId?: string;
      httpStatus?: number;
      flushed: boolean;
      release?: string;
      environment?: string;
      serverName?: string;
      message: string;
    };
    expect(body1).toMatchObject({
      success: true,
      httpStatus: 200,
      flushed: true,
      release: 't4-release@1.0.0',
      environment: 'staging',
      serverName: 't4-app',
    });
    expect(body1.eventId).toBeTruthy();
    expect(body1.eventId).not.toBe(bgId1);
    expect(body1.message.length).toBeGreaterThan(0);

    // Phase B: Probe2 receives 200 FIRST while bg2 403 fires LAST + unrelated beforeSend drop occurs mid-probe -> still HTTP 200
    orderMode = 'bg_last';
    const bgId2 = Sentry.captureException(new Error('concurrent-bg-403-last'));
    bgEventId = bgId2;
    await bgLastArrived;

    const res2 = await fetch(`http://127.0.0.1:${address.port}/sentry-debug`);
    expect(res2.status).toBe(200);
    const body2 = (await res2.json()) as typeof body1;
    expect(body2).toMatchObject({
      success: true,
      httpStatus: 200,
      flushed: true,
      release: 't4-release@1.0.0',
      environment: 'staging',
      serverName: 't4-app',
    });
    expect(body2.eventId).toBeTruthy();
    expect(body2.eventId).not.toBe(bgId2);
    expect(body2.message.length).toBeGreaterThan(0);
    expect(receivedProbeEnvelopeEventIds).toEqual([body1.eventId!, body2.eventId!]);
  });
});
