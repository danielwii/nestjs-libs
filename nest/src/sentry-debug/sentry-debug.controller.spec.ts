import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { AnyExceptionFilter } from '@app/nest/exceptions/any-exception.filter';
import { LocalOnlyGuard } from '@app/nest/guards';
import { attachSentryTransportMonitor } from '@app/nest/sentry/sentry-runtime';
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
      getRequest: () => ({ ip, socket: { remoteAddress: ip } }),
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

  it('T4: enforces HTTP @LocalOnly rejection and isolates probeEventId with concurrent 403 completing after probe 200', async () => {
    const guard = new LocalOnlyGuard();
    expect(() => guard.canActivate(makeMockHttpContext('192.0.2.1'))).toThrow();
    expect(guard.canActivate(makeMockHttpContext('127.0.0.1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::ffff:127.0.0.1'))).toBe(true);

    let bgEventId = '';
    const receivedProbeEnvelopeEventIds: string[] = [];

    let markBgArrived!: () => void;
    const bgArrived = new Promise<void>((resolve) => {
      markBgArrived = resolve;
    });
    let markProbeHandled!: () => void;
    const probeHandled = new Promise<void>((resolve) => {
      markProbeHandled = resolve;
    });

    const fakeSentryServer = startSentryTestReceiver({
      onRequest: async (events) => {
        const eventIds = events.map((e) => e.event_id).filter((id): id is string => Boolean(id));
        if (eventIds.length === 0) {
          return new Response(null, { status: 200 });
        }
        if (bgEventId && eventIds.every((id) => id === bgEventId)) {
          // Hold background 403 in-flight until probe 200 has already completed so 403 arrives LAST
          // inside sendSentryProbe's flush(), catching naive "last receipt wins" regressions.
          markBgArrived();
          await probeHandled;
          await Bun.sleep(15);
          return new Response('background rejected', { status: 403 });
        }
        for (const id of eventIds) {
          if (id !== bgEventId) {
            receivedProbeEnvelopeEventIds.push(id);
          }
        }
        markProbeHandled();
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
    const detachMonitor = attachSentryTransportMonitor(Sentry.getClient()!);
    cleanups.push(detachMonitor);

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

    // Concurrent background error rejected with HTTP 403 must be in-flight before GET /sentry-debug
    bgEventId = Sentry.captureException(new Error('concurrent-bg-403-noise'));
    await bgArrived;

    const res = await fetch(`http://127.0.0.1:${address.port}/sentry-debug`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      eventId?: string;
      httpStatus?: number;
      flushed: boolean;
      release?: string;
      environment?: string;
      serverName?: string;
      message: string;
    };

    expect(body).toMatchObject({
      success: true,
      httpStatus: 200,
      flushed: true,
      release: 't4-release@1.0.0',
      environment: 'staging',
      serverName: 't4-app',
    });
    expect(body.eventId).toBeTruthy();
    expect(body.eventId).not.toBe(bgEventId);
    expect(receivedProbeEnvelopeEventIds).toEqual([body.eventId!]);
    expect(body.message.length).toBeGreaterThan(0);
  });
});
