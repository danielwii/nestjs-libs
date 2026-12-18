import 'reflect-metadata';

import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import { LocalOnlyGuard } from '@app/nest/guards';
import { attachSentryTransportMonitor } from '@app/nest/sentry/sentry-runtime';

import { SentryDebugController } from './sentry-debug.controller';

import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it } from 'bun:test';

import type { ExecutionContext } from '@nestjs/common';

@Module({
  controllers: [SentryDebugController],
})
class SentryDebugTestModule {}

function parseEnvelopeEventIds(rawBuffer: Uint8Array): string[] {
  const text = new TextDecoder().decode(rawBuffer);
  const lines = text.split('\n').filter((line) => line.length > 0);
  const ids: string[] = [];

  for (let i = 1; i + 1 < lines.length; i += 2) {
    const headerLine = lines[i];
    const payloadLine = lines[i + 1];
    if (!headerLine || !payloadLine) continue;
    try {
      const itemHeader = JSON.parse(headerLine) as { type?: string };
      if (itemHeader.type !== 'event') continue;
      const payload = JSON.parse(payloadLine) as { event_id?: string };
      if (payload.event_id) ids.push(payload.event_id);
    } catch {
      // Ignore non-JSON envelope payloads.
    }
  }
  return ids;
}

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

  it('T4: enforces LocalOnlyGuard IPs and isolates probeEventId from concurrent HTTP 403 errors', async () => {
    const guard = new LocalOnlyGuard();
    expect(() => guard.canActivate(makeMockHttpContext('192.0.2.1'))).toThrow();
    expect(guard.canActivate(makeMockHttpContext('127.0.0.1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::1'))).toBe(true);
    expect(guard.canActivate(makeMockHttpContext('::ffff:127.0.0.1'))).toBe(true);

    let bgEventId = '';
    const receivedProbeEnvelopeEventIds: string[] = [];

    const fakeSentryServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const raw = new Uint8Array(await req.arrayBuffer());
        const eventIds = parseEnvelopeEventIds(raw);
        if (eventIds.length === 0) {
          return new Response(null, { status: 200 });
        }
        if (bgEventId && eventIds.every((id) => id === bgEventId)) {
          return new Response('background rejected', { status: 403 });
        }
        for (const id of eventIds) {
          if (id !== bgEventId) {
            receivedProbeEnvelopeEventIds.push(id);
          }
        }
        return new Response(JSON.stringify({ id: eventIds[0] }), { status: 200 });
      },
    });
    cleanups.push(() => fakeSentryServer.stop(true));

    const dsn = `http://testkey@127.0.0.1:${fakeSentryServer.port}/1`;
    process.env.SENTRY_DSN = dsn;
    process.env.SENTRY_RELEASE = 't4-release@1.0.0';
    process.env.SENTRY_ENVIRONMENT = 'staging';
    process.env.APP_NAME = 't4-app';

    Sentry.init({
      dsn,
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
    await app.init();
    const httpServer = await app.listen(0, '127.0.0.1');
    cleanups.push(async () => {
      await app.close();
    });

    const address = httpServer.address() as { port: number };
    // Concurrent background error rejected with HTTP 403 should not taint probe result
    bgEventId = Sentry.captureException(new Error('concurrent-bg-403-noise'));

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
