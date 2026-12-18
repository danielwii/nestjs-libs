import { parseEnvelope } from '@sentry/core';

import type { Event as SentryEvent } from '@sentry/core';

export interface CapturedEnvelopeEvent {
  readonly event_id?: string;
  readonly release?: string;
  readonly environment?: string;
  readonly server_name?: string;
  readonly user?: { readonly id?: string | number; readonly email?: string };
  readonly tags?: Readonly<Record<string, string>>;
  readonly exception?: {
    readonly values?: ReadonlyArray<{ readonly type?: string; readonly value?: string }>;
  };
  readonly type?: string;
  readonly rawBody: string;
  readonly completedAtMs: number;
}

export interface SentryTestReceiverOptions {
  readonly delayMs?: number;
  readonly hangForever?: boolean;
  readonly onRequest?: (events: readonly CapturedEnvelopeEvent[], req: Request) => Response | Promise<Response>;
}

export interface SentryTestReceiver {
  readonly dsn: string;
  readonly events: CapturedEnvelopeEvent[];
  readonly stop: () => void | Promise<void>;
  readonly getArrivedRequestsCount: () => number;
  readonly getTotalEventRequests: () => number;
  readonly getLastCompletionTimeMs: () => number | undefined;
}

/**
 * Decode Sentry SDK envelope payload via `@sentry/core`'s official `parseEnvelope`.
 */
export function decodeSentryEnvelopeEvents(
  rawBuffer: Uint8Array<ArrayBuffer>,
  contentEncoding: string | null = null,
): CapturedEnvelopeEvent[] {
  const bytes = contentEncoding === 'gzip' ? Bun.gunzipSync(rawBuffer) : rawBuffer;
  const [, items] = parseEnvelope(bytes);
  const decoded: CapturedEnvelopeEvent[] = [];

  for (const [header, payload] of items) {
    if (header.type !== 'event' || typeof payload !== 'object' || payload instanceof Uint8Array) {
      continue;
    }
    const event = payload as SentryEvent;
    const rawBody = JSON.stringify(event);
    decoded.push({
      event_id: event.event_id,
      release: event.release,
      environment: event.environment,
      server_name: event.server_name,
      user: event.user ? { id: event.user.id, email: event.user.email } : undefined,
      tags: event.tags as Readonly<Record<string, string>> | undefined,
      exception: event.exception,
      type: event.exception?.values?.[0]?.type,
      rawBody,
      completedAtMs: 0,
    });
  }

  return decoded;
}

export function startSentryTestReceiver(options?: SentryTestReceiverOptions): SentryTestReceiver {
  const events: CapturedEnvelopeEvent[] = [];
  let arrivedRequestsCount = 0;
  let totalEventRequests = 0;
  let lastCompletionTimeMs: number | undefined;

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const raw = new Uint8Array(await req.arrayBuffer());
      const parsed = decodeSentryEnvelopeEvents(raw, req.headers.get('content-encoding'));
      if (parsed.length > 0) {
        arrivedRequestsCount += 1;
      }

      if (options?.hangForever) {
        await new Promise(() => undefined);
      }
      if (options?.delayMs) {
        await Bun.sleep(options.delayMs);
      }

      const response = options?.onRequest
        ? await options.onRequest(parsed, req)
        : new Response(JSON.stringify({ id: 'ok' }), { status: 200 });

      // Record events only AFTER any simulated latency / async handler completes so causal
      // flush-before-exit tests cannot pass if the client exits before HTTP response finishes.
      const completedAtMs = Date.now();
      if (parsed.length > 0) {
        totalEventRequests += 1;
        lastCompletionTimeMs = completedAtMs;
        for (const item of parsed) {
          events.push({ ...item, completedAtMs });
        }
      }

      return response;
    },
  });

  const dsn = `http://SYNTHETIC_SECRET_TOKEN@127.0.0.1:${server.port}/1`;
  return {
    dsn,
    events,
    stop: () => server.stop(true),
    getArrivedRequestsCount: () => arrivedRequestsCount,
    getTotalEventRequests: () => totalEventRequests,
    getLastCompletionTimeMs: () => lastCompletionTimeMs,
  };
}
