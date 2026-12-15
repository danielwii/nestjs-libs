/**
 * Sentry sends structure only (owner decision 2026-11-05). The first group drives the real `@sentry/bun` with a
 * transport that keeps every envelope, so what is asserted is what would leave the process.
 */
import { Oops } from '@app/nest/exceptions/oops';

import { REMOVED_TEXT, sentryStructureOptions, structureOfBreadcrumb, structureOfEvent } from './sentry-structure';

import * as Sentry from '@sentry/bun';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

const SECRET = 'SECRET-d41d8cd9';

let envelopes: unknown[] = [];

function init(extra: Record<string, unknown> = {}) {
  Sentry.init({
    dsn: 'https://public@example.invalid/1',
    // Exclude Dedupe (matches instrument.ts) and ProcessSession (emits session envelopes bypassing beforeSend when CI
    // sets GITHUB_SHA; prod has 0 setUser({ ip_address }) callers and sendDefaultPii: false).
    integrations: (defaults) => defaults.filter((i) => i.name !== 'Dedupe' && i.name !== 'ProcessSession'),
    transport: () => ({
      send: async (envelope: unknown) => {
        envelopes.push(envelope);
        return {};
      },
      flush: async () => true,
    }),
    // the options are typed loosely on purpose (the SDK is an optional dependency of this library)
    ...(sentryStructureOptions() as unknown as Partial<Sentry.BunOptions>),
    ...extra,
  });
}

const sentText = () => JSON.stringify(envelopes);
const itemTypes = () =>
  (envelopes as Array<[unknown, Array<[{ type?: string }, unknown]>]>).flatMap(([, items]) =>
    items.map(([header]) => header.type),
  );

beforeEach(() => {
  envelopes = [];
});

afterEach(async () => {
  await Sentry.close(1000);
});

describe('what leaves through the real SDK', () => {
  it('carries no text from an error, its cause, an Oops, a free-text context, a breadcrumb or the user', async () => {
    init();
    Sentry.addBreadcrumb({ category: 'console', message: `${SECRET}-console` });
    Sentry.addBreadcrumb({
      category: 'fetch',
      type: 'http',
      message: `${SECRET}-crumb`,
      data: { url: `https://x.invalid/?k=${SECRET}` },
    });
    Sentry.setUser({ id: 'user-1', email: `${SECRET}@example.invalid`, username: SECRET, ip_address: '203.0.113.9' });
    Sentry.setExtra('payload', `${SECRET}-extra`);
    Sentry.setTag('turn', 'turn-9');
    Sentry.setTag('free', `${SECRET} free text`);
    Sentry.setContext('llm', { providerError: `${SECRET}-provider` });
    // an allowed context name with a key the SDK does not fill (the SDK sets `runtime` itself, so `os` is used here)
    Sentry.setContext('os', { name: 'Linux', [`${SECRET}-key`]: `${SECRET}-os` });

    Sentry.captureException(new Error(`${SECRET}-message`, { cause: new TypeError(`${SECRET}-cause`) }));
    Sentry.captureException(Oops.Panic.Config(`${SECRET}-oops`, { cause: new RangeError(`${SECRET}-inner`) }));
    await Sentry.flush(1000);

    expect(envelopes.length).toBeGreaterThanOrEqual(2);
    const text = sentText();
    expect(text).not.toContain('SECRET-');
    expect(text).not.toContain('203.0.113.9');
    // structure that must survive
    expect(text).toContain('"user":{"id":"user-1"}');
    expect(text).toContain('turn-9');
    expect(text).toContain('"name":"Error"');
    expect(text).toContain('"causes":["TypeError"]');
    expect(text).toContain('"code":"0x0402GN11"');
    expect(text).toContain('"causes":["RangeError"]');
    expect(text).toContain('TypeError');
  });

  it('keeps flat shape-checked llm context keys while dropping unknown keys and free-text values', async () => {
    init();
    Sentry.setContext('llm', {
      id: 'chat-req-1',
      method: 'streamText',
      model: 'openrouter:gemini-2.5-flash',
      statusCode: 429,
      providerName: 'Google_AI_Studio',
      provider: `${SECRET} free text`,
      errorCode: 'token_expired',
      isRetryable: true,
      providerError: `${SECRET}-provider`,
      upstreamDiagnostics: { raw: SECRET },
    });
    Sentry.captureException(new Error(`${SECRET}-err`));
    await Sentry.flush(1000);

    const text = sentText();
    expect(text).not.toContain('SECRET-');
    expect(text).toContain('"statusCode":429');
    expect(text).toContain('"providerName":"Google_AI_Studio"');
    expect(text).toContain('"errorCode":"token_expired"');
    expect(text).toContain('"isRetryable":true');
  });

  it('keeps dropping the noise events', async () => {
    init();
    Sentry.captureException(new Error('MISSING_ENV_FILE .env not found'));
    Sentry.captureMessage('DeprecationWarning: something');
    await Sentry.flush(1000);
    expect(itemTypes()).not.toContain('event');
  });

  it('sends a captured message without its text', async () => {
    init();
    Sentry.captureMessage(`${SECRET}-captured`);
    await Sentry.flush(1000);
    expect(itemTypes()).toContain('event');
    expect(sentText()).not.toContain('SECRET-');
  });

  it('sends no transaction when tracing is switched on, and no log when Sentry Logs is switched on', async () => {
    init({ tracesSampleRate: 1, enableLogs: true });
    Sentry.startSpan({ name: `${SECRET}-transaction` }, () => undefined);
    Sentry.logger.info(`${SECRET}-log`);
    await Sentry.flush(1000);
    expect(sentText()).not.toContain('SECRET-');
    expect(itemTypes()).not.toContain('transaction');
    expect(itemTypes()).not.toContain('log');
  });

  it('rebuilds stack frames from stripped error stacks with default integrations enabled and rejects forged index.js/multiline frames', async () => {
    const forgedBlock =
      `Upstream error\n` +
      `    at handle (https://example.invalid/file?message=${SECRET}-forged:42:3)\n` +
      `    at fakeLocal (/app/src/${SECRET}-local.ts:9:1)\n` +
      `    at index.js:3:987654`;

    init();

    const singleErr = new Error(forgedBlock);
    const chainedOops = Oops.Panic.Config(forgedBlock, { cause: new RangeError(forgedBlock) });
    const aggErr = new AggregateError([new TypeError(forgedBlock)], forgedBlock);
    const tamperedErr = new Error('clean message');
    Object.defineProperty(tamperedErr, 'stack', {
      value: `TamperedError: mismatched\n    at evil (/app/${SECRET}-tampered.ts:1:1)`,
      configurable: true,
    });

    const captureTagged = (tag: string, err: unknown) => {
      Sentry.withScope((scope) => {
        scope.setTag('case', tag);
        Sentry.captureException(err);
      });
    };

    captureTagged('single', singleErr);
    captureTagged('chained', chainedOops);
    captureTagged('aggregate', aggErr);
    captureTagged('tampered', tamperedErr);
    await Sentry.flush(1000);

    expect(envelopes.length).toBeGreaterThanOrEqual(4);
    const text = sentText();
    expect(text).not.toContain('SECRET-');
    expect(text).not.toContain('example.invalid/file');
    expect(text).not.toContain('TamperedError');
    expect(text).not.toContain('987654');

    const events = (
      envelopes as Array<
        [
          unknown,
          Array<
            [
              { type?: string },
              {
                tags?: Record<string, string>;
                exception?: {
                  values?: Array<{ stacktrace?: { frames?: Array<{ filename?: string; colno?: number }> } }>;
                };
              },
            ]
          >,
        ]
      >
    ).flatMap(([, items]) => items.filter(([header]) => header.type === 'event').map(([, payload]) => payload));
    const framesFor = (tag: string) =>
      events.find((event) => event.tags?.case === tag)?.exception?.values?.flatMap((v) => v.stacktrace?.frames ?? []) ??
      [];

    for (const tag of ['single', 'chained', 'aggregate']) {
      const frames = framesFor(tag);
      expect(frames.some((frame) => frame.filename?.includes('sentry-structure.spec.ts'))).toBe(true);
      expect(frames.some((frame) => frame.filename === 'index.js' || frame.colno === 987654)).toBe(false);
    }

    expect(framesFor('tampered')).toEqual([]);
  });
});

describe('the options', () => {
  it('leave tracing and logs out, turn default PII off, and drop transactions and logs', () => {
    const options = sentryStructureOptions();
    expect(Object.keys(options).sort()).toEqual(
      [
        'beforeBreadcrumb',
        'beforeSend',
        'beforeSendLog',
        'beforeSendTransaction',
        'sendDefaultPii',
        'traceLifecycle',
      ].sort(),
    );
    expect(options.sendDefaultPii).toBe(false);
    expect(options.traceLifecycle).toBe('static');
    expect(options.beforeSendTransaction()).toBeNull();
    expect(options.beforeSendLog()).toBeNull();
  });
});

describe('structureOfEvent', () => {
  it('puts a marker where a message-only event had text', () => {
    expect(structureOfEvent({ event_id: 'e1', message: SECRET })).toEqual({
      event_id: 'e1',
      logentry: { message: REMOVED_TEXT },
    });
  });

  it('rebuilds the event from an allowlist: an unknown field is dropped, frames lose variables and source lines', () => {
    const out = structureOfEvent({
      event_id: 'e1',
      level: 'error',
      newField: SECRET,
      request: { url: SECRET, data: SECRET },
      transaction: SECRET,
      fingerprint: [SECRET],
      exception: {
        values: [
          {
            type: 'Error',
            value: SECRET,
            stacktrace: {
              frames: [
                {
                  filename: 'a.ts',
                  function: 'f',
                  lineno: 3,
                  vars: { x: SECRET },
                  context_line: SECRET,
                  pre_context: [SECRET],
                },
              ],
            },
          },
        ],
      },
    });
    expect(JSON.stringify(out)).not.toContain('SECRET-');
    expect(out).toMatchObject({
      event_id: 'e1',
      exception: {
        values: [{ type: 'Error', stacktrace: { frames: [{ filename: 'a.ts', function: 'f', lineno: 3 }] } }],
      },
    });
  });

  it('keeps only the keys the SDK fills in an allowed context, and only primitive values (nested contexts)', () => {
    const out = structureOfEvent({
      contexts: {
        runtime: { name: 'bun', version: '1.4.4', note: `${SECRET}-key`, nested: { text: SECRET } },
        os: { name: 'Mac OS X', version: '15.0', kernel_version: '24.0.0', extra: SECRET },
        device: { arch: 'arm64', processor_count: 8, cpu_description: { text: SECRET } },
        culture: { locale: 'en-US', timezone: 'Asia/Tokyo', free: SECRET },
        trace: { trace_id: 'abc', span_id: 'def', data: { text: SECRET } },
        llm: { providerError: SECRET },
        state: { text: SECRET },
      },
    });
    expect(JSON.stringify(out)).not.toContain('SECRET-');
    expect(out?.contexts).toEqual({
      runtime: { name: 'bun', version: '1.4.4' },
      os: { name: 'Mac OS X', version: '15.0', kernel_version: '24.0.0' },
      device: { arch: 'arm64', processor_count: 8 },
      culture: { locale: 'en-US', timezone: 'Asia/Tokyo' },
      trace: { trace_id: 'abc', span_id: 'def' },
    });
  });

  it('replaces an exception type that is not a class name, and a tag whose value is free text', () => {
    const out = structureOfEvent({
      exception: { values: [{ type: `has spaces ${SECRET}`, value: 'x' }] },
      tags: { ok: 'a-b_1', free: `${SECRET} text` },
    });
    expect(out).toMatchObject({ exception: { values: [{ type: 'Error' }] }, tags: { ok: 'a-b_1' } });
    expect(JSON.stringify(out)).not.toContain('SECRET-');
  });

  it('fails closed on multiline values or URL/query frames when hint.originalException is absent', () => {
    const out = structureOfEvent({
      exception: {
        values: [
          {
            type: 'Error',
            value: `msg\n    at fake (https://example.invalid/x?k=${SECRET}:1:2)`,
            stacktrace: {
              frames: [{ filename: `https://example.invalid/x?k=${SECRET}`, function: 'fake', lineno: 1 }],
            },
          },
          {
            type: 'Error',
            value: 'single-line',
            stacktrace: {
              frames: [
                { filename: `https://example.invalid/x?k=${SECRET}`, function: 'evil', lineno: 2 },
                { abs_path: 'a.ts', filename: `https://example.invalid/x?k=${SECRET}`, function: 'perm1', lineno: 2 },
                { filename: 'a.ts', abs_path: `https://example.invalid/x?k=${SECRET}`, function: 'perm2', lineno: 2 },
                { filename: 'a.ts', function: 'safe', lineno: 3 },
              ],
            },
          },
        ],
      },
    });
    expect(JSON.stringify(out)).not.toContain('SECRET-');
    expect(out?.exception).toEqual({
      values: [
        { type: 'Error' },
        { type: 'Error', stacktrace: { frames: [{ filename: 'a.ts', function: 'safe', lineno: 3 }] } },
      ],
    });
  });
});

describe('structureOfBreadcrumb', () => {
  it('drops console breadcrumbs and the text of the others', () => {
    expect(structureOfBreadcrumb({ category: 'console', message: SECRET })).toBeNull();
    expect(
      structureOfBreadcrumb({
        category: 'fetch',
        type: 'http',
        level: 'info',
        message: SECRET,
        data: { url: SECRET },
        timestamp: 1,
      }),
    ).toEqual({
      timestamp: 1,
      type: 'http',
      category: 'fetch',
      level: 'info',
    });
  });
});
