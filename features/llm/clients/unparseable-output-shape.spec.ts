import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { prodFormatter } from '@app/utils/log-formatter';

import { sentryStructureOptions } from '../../../sentry-structure';
import { LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';
import { describeUnparseableOutputShape, formatUnparseableOutputShape } from './unparseable-output-shape';

import { isParsableJson } from '@ai-sdk/provider-utils';
import { configure, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { JSONParseError, NoObjectGeneratedError, RetryError, TypeValidationError } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LogRecord } from '@logtape/logtape';

const LogLineSchema = z.object({ message: z.string() });
const RequestBodySchema = z.object({ model: z.string().optional() });
const SentryEnvelopeEventSchema = z.object({
  tags: z.record(z.string(), z.string()).optional(),
  contexts: z
    .object({
      llm: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  exception: z
    .object({
      values: z
        .array(
          z.object({
            type: z.string().optional(),
            value: z.string().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});
const SentryEnvelopeSchema = z.tuple([
  z.unknown(),
  z.array(z.tuple([z.object({ type: z.string().optional() }), z.unknown()])),
]);

type CapturedSentryEvent = z.infer<typeof SentryEnvelopeEventSchema>;

function buildSentryStructureBunOptions(): Partial<Sentry.BunOptions> {
  const structureOptions = sentryStructureOptions();
  return {
    traceLifecycle: structureOptions.traceLifecycle,
    beforeSendTransaction: structureOptions.beforeSendTransaction,
    beforeSendLog: structureOptions.beforeSendLog,
    beforeSend: (event, hint) => {
      const cleaned = structureOptions.beforeSend(Object.fromEntries(Object.entries(event)), hint);
      if (cleaned === null) return null;
      for (const key of Object.keys(event)) {
        if (!(key in cleaned)) {
          Reflect.deleteProperty(event, key);
        }
      }
      return Object.assign(event, cleaned);
    },
    beforeBreadcrumb: (crumb) => {
      const cleaned = structureOptions.beforeBreadcrumb(Object.fromEntries(Object.entries(crumb)));
      if (cleaned === null) return null;
      for (const key of Object.keys(crumb)) {
        if (!(key in cleaned)) {
          Reflect.deleteProperty(crumb, key);
        }
      }
      return Object.assign(crumb, cleaned);
    },
  };
}

const EMPTY_USAGE = {
  inputTokens: 5,
  inputTokenDetails: { noCacheTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokens: 5,
  outputTokenDetails: { textTokens: 5, reasoningTokens: 0 },
  totalTokens: 10,
};

const BASE_RESPONSE = { id: 'resp-1', timestamp: new Date(1700000000000), modelId: 'google/gemini-2.5-flash' };

function makeJsonParseNoObjectError(text: string | undefined): NoObjectGeneratedError {
  if (text !== undefined) {
    // Structural guard: ensure every fixture genuinely fails JSON.parse rather than mimicking a parse error.
    expect(isParsableJson(text)).toBe(false);
  }
  return new NoObjectGeneratedError({
    message: 'No object generated: could not parse the response.',
    cause: new JSONParseError({ text: text ?? '', cause: new SyntaxError('Unexpected token') }),
    text,
    response: BASE_RESPONSE,
    usage: EMPTY_USAGE,
    finishReason: 'stop',
  });
}

function makeChatCompletionResponse(model: string, content: string): Response {
  return new Response(
    JSON.stringify({
      id: `chatcmpl-${model}`,
      object: 'chat.completion',
      created: 1700000000,
      model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('describeUnparseableOutputShape', () => {
  it('classifies truncated object output without complete top-level objects', () => {
    const error = makeJsonParseNoObjectError('{"ok": "truncated');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 0,
      charsAfterFirstObject: null,
      firstObjectParses: null,
      hasBareNewlineInString: false,
    });
  });

  it('detects bare newline inside a truncated string literal', () => {
    const error = makeJsonParseNoObjectError('{"ok": "line1\nline2');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 0,
      charsAfterFirstObject: null,
      firstObjectParses: null,
      hasBareNewlineInString: true,
    });
  });

  it('classifies markdown code-fenced JSON and counts trailing fence chars', () => {
    const trailing = '\n```';
    const error = makeJsonParseNoObjectError(`\`\`\`json\n{"ok":true}${trailing}  `);

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'fence',
      hasCodeFence: true,
      topLevelObjects: 1,
      charsAfterFirstObject: trailing.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('counts multiple top-level objects and ignores newlines outside strings', () => {
    const tail = '\n{"b":2}';
    const error = makeJsonParseNoObjectError(`{"a":1}${tail}`);

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 2,
      charsAfterFirstObject: tail.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('counts nested objects as one top-level object', () => {
    const error = makeJsonParseNoObjectError('{"outer":{"ok":true},"next":1} trailing');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 9,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('trims leading whitespace and newlines before classifying startsWith', () => {
    const error = makeJsonParseNoObjectError('  \n  {"ok":true} trailing');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 9,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('detects code fences that appear after leading prose', () => {
    const error = makeJsonParseNoObjectError('Sure, here is JSON:\n```json\n{"ok":true}\n```');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'other',
      hasCodeFence: true,
      topLevelObjects: 1,
      charsAfterFirstObject: 4,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('keeps scanning past 5 objects to detect bare newlines in later objects', () => {
    const error = makeJsonParseNoObjectError('{}{}{}{}{}{"s":"a\nb"}');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 5,
      charsAfterFirstObject: 19,
      firstObjectParses: true,
      hasBareNewlineInString: true,
    });
  });

  it('caps topLevelObjects at 5 when 6 complete objects appear', () => {
    const error = makeJsonParseNoObjectError('{"a":1}{"a":2}{"a":3}{"a":4}{"a":5}{"a":6}');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 5,
      charsAfterFirstObject: '{"a":2}{"a":3}{"a":4}{"a":5}{"a":6}'.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('reports trailing prose length trimmed at end and flags invalid first object JSON', () => {
    const tail = ' trailing prose';
    const error = makeJsonParseNoObjectError(`{"a": }${tail}   \n`);

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: tail.length,
      firstObjectParses: false,
      hasBareNewlineInString: false,
    });
  });

  it('distinguishes bare \\n and \\r in strings from escaped \\\\n sequences', () => {
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError('{"a":"x\ry"}'))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 0,
      firstObjectParses: false,
      hasBareNewlineInString: true,
    });

    const tail = ' trailing';
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(`{"a":"x\\ny"}${tail}`))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: tail.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('handles escaped quotes (\\") and escaped backslashes before closing quotes (\\\\")', () => {
    // \" keeps the string open, so the brace inside the string does not close the object
    // and the literal newline afterwards is still inside the string.
    const escapedQuote = '{"a":"still \\"open} \nend"}';
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(escapedQuote))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 0,
      firstObjectParses: false,
      hasBareNewlineInString: true,
    });

    // \\" ends the string cleanly, so the brace closes the object and the trailing newline is outside strings.
    const tail = '\ntrailing';
    const escapedBackslash = `{"a":"path\\\\"}${tail}`;
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(escapedBackslash))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: tail.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('ignores an unpaired quote in leading prose when depth is 0', () => {
    const error = makeJsonParseNoObjectError('Note "unclosed quote before JSON: {"ok":true}');

    expect(describeUnparseableOutputShape(error)).toEqual({
      startsWith: 'other',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 0,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('classifies empty/whitespace-only and array-prefixed outputs', () => {
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError('   \n\t  '))).toEqual({
      startsWith: 'empty',
      hasCodeFence: false,
      topLevelObjects: 0,
      charsAfterFirstObject: null,
      firstObjectParses: null,
      hasBareNewlineInString: false,
    });

    const tail = '] trailing';
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(`[{"ok":true}${tail}`))).toEqual({
      startsWith: 'array',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: tail.length,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('returns undefined for non-JSONParseError cause, missing text, or unrelated errors', () => {
    const typeValidationError = new NoObjectGeneratedError({
      message: 'Schema mismatch',
      cause: new TypeValidationError({ value: { ok: 'nope' }, cause: new Error('expected boolean') }),
      text: '{"ok":"nope"}',
      response: BASE_RESPONSE,
      usage: EMPTY_USAGE,
      finishReason: 'stop',
    });

    expect(describeUnparseableOutputShape(typeValidationError)).toBeUndefined();
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(undefined))).toBeUndefined();
    expect(describeUnparseableOutputShape(new Error('plain failure'))).toBeUndefined();
  });

  it('unwraps nested error chains to extract shape', () => {
    const inner = makeJsonParseNoObjectError('{"a": "SECRET_NEVER_IN_SHAPE');
    const wrapped = new RetryError({
      message: 'Retries exhausted',
      reason: 'maxRetriesExceeded',
      errors: [new Error('outer', { cause: inner })],
    });

    expect(describeUnparseableOutputShape(wrapped)).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 0,
      charsAfterFirstObject: null,
      firstObjectParses: null,
      hasBareNewlineInString: false,
    });
  });
});

describe('formatUnparseableOutputShape', () => {
  it('returns empty string for undefined and exact key=value suffix for a shape', () => {
    expect(formatUnparseableOutputShape(undefined)).toBe('');
    expect(
      formatUnparseableOutputShape({
        startsWith: 'object',
        hasCodeFence: false,
        topLevelObjects: 0,
        charsAfterFirstObject: null,
        firstObjectParses: null,
        hasBareNewlineInString: false,
      }),
    ).toBe(
      ', startsWith=object, hasCodeFence=false, topLevelObjects=0, charsAfterFirstObject=null, firstObjectParses=null, hasBareNewlineInString=false',
    );
  });
});

describe('LLM.generateObject [LLM:no-object] shape logging', () => {
  const originalOpenRouterKey = SysEnv.AI_OPENROUTER_API_KEY;
  const originalFetch = ApiFetcher.fetch;
  const capturedLogs: LogRecord[] = [];
  let envelopes: unknown[] = [];

  const formattedLogs = () => capturedLogs.map((record) => prodFormatter(record));

  const noObjectMessages = (): string[] =>
    formattedLogs()
      .filter((line) => line.includes('[LLM:no-object]'))
      .map((line) => LogLineSchema.parse(JSON.parse(line)).message);

  const sentEvents = (): CapturedSentryEvent[] =>
    envelopes.flatMap((envelope) => {
      const [, items] = SentryEnvelopeSchema.parse(envelope);
      return items
        .filter(([header]) => header.type === 'event')
        .map(([, payload]) => SentryEnvelopeEventSchema.parse(payload));
    });

  beforeEach(async () => {
    capturedLogs.length = 0;
    envelopes = [];
    SysEnv.AI_OPENROUTER_API_KEY = 'sk-or-test-key';
    resetLLMClients();

    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      integrations: (defaults) => defaults.filter((i) => i.name !== 'Dedupe'),
      transport: () => ({
        send: async (envelope: unknown) => {
          envelopes.push(envelope);
          return {};
        },
        flush: async () => true,
      }),
      ...buildSentryStructureBunOptions(),
    });

    await resetLogTape();
    await configure({
      sinks: {
        capture: (record) => {
          capturedLogs.push(record);
        },
      },
      loggers: [
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
        { category: [APP_NAME], lowestLevel: 'debug', sinks: ['capture'] },
      ],
    });
  });

  afterEach(async () => {
    ApiFetcher.fetch = originalFetch;
    SysEnv.AI_OPENROUTER_API_KEY = originalOpenRouterKey;
    resetLLMClients();
    await Sentry.close(1000);
    await resetLogTape();
  });

  it('logs primary unparseable shape and model when fallback succeeds, without leaking raw text', async () => {
    const secretMarker = 'SECRET_PRIMARY_BODY_1';
    const tail = '\n{"extra":true}\n```';
    const badPrimaryText = `\`\`\`json\n{"ok":"${secretMarker}\nLINE2"}${tail}`;
    const calledModels: string[] = [];

    ApiFetcher.fetch = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === 'string' ? RequestBodySchema.parse(JSON.parse(init.body)) : {};
        const requestedModel = body.model ?? '';
        calledModels.push(requestedModel);
        if (requestedModel.includes('gemini-2.5-flash-lite')) {
          return makeChatCompletionResponse(requestedModel, JSON.stringify({ ok: true }));
        }
        return makeChatCompletionResponse(requestedModel, badPrimaryText);
      },
      { preconnect: originalFetch.preconnect },
    );

    const result = await LLM.generateObject({
      id: 'shape-fallback-ok',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'shape-fallback-ok', text: 'System' }),
      messages: [{ role: 'user', content: 'PRIVATE_PROMPT_1' }],
      maxRetries: 0,
    });

    await Sentry.flush(1000);

    expect(calledModels).toEqual(['google/gemini-2.5-flash', 'google/gemini-2.5-flash-lite']);
    expect(result.model).toBe('openrouter:gemini-2.5-flash-lite');
    expect(result.object).toEqual({ ok: true });

    const messages = noObjectMessages();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toBe(
      `[LLM:no-object] id=shape-fallback-ok, model=openrouter:gemini-2.5-flash, finishReason=stop, rawTextLength=${badPrimaryText.length}, startsWith=fence, hasCodeFence=true, topLevelObjects=2, charsAfterFirstObject=${tail.length}, firstObjectParses=false, hasBareNewlineInString=true`,
    );

    const events = sentEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.contexts?.llm).toMatchObject({
      id: 'shape-fallback-ok',
      method: 'generateObject',
      model: 'openrouter:gemini-2.5-flash',
    });
    expect(events[0]?.exception?.values?.length).toBeGreaterThanOrEqual(1);

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain(secretMarker);
    expect(allText).not.toContain('LINE2');
    expect(allText).not.toContain('PRIVATE_PROMPT_1');
  });

  it('logs shape only for primary JSONParseError and omits shape for fallback TypeValidationError', async () => {
    const primarySecret = 'SECRET_PRIMARY_BODY_2';
    const fallbackSecret = 'SECRET_FALLBACK_WRONG_TYPE';
    const badPrimaryText = `{"ok":"${primarySecret}`;
    const wrongTypeFallbackText = JSON.stringify({ ok: fallbackSecret });
    const calledModels: string[] = [];

    ApiFetcher.fetch = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const body = typeof init?.body === 'string' ? RequestBodySchema.parse(JSON.parse(init.body)) : {};
        const requestedModel = body.model ?? '';
        calledModels.push(requestedModel);
        if (requestedModel.includes('gemini-2.5-flash-lite')) {
          return makeChatCompletionResponse(requestedModel, wrongTypeFallbackText);
        }
        return makeChatCompletionResponse(requestedModel, badPrimaryText);
      },
      { preconnect: originalFetch.preconnect },
    );

    await expect(
      LLM.generateObject({
        id: 'shape-fallback-type-error',
        model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
        schema: z.object({ ok: z.boolean() }),
        instructions: statelessInstructions({ id: 'shape-fallback-type-error', text: 'System' }),
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT_2' }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    await Sentry.flush(1000);

    expect(calledModels).toEqual(['google/gemini-2.5-flash', 'google/gemini-2.5-flash-lite']);

    const messages = noObjectMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0]).toBe(
      `[LLM:no-object] id=shape-fallback-type-error, model=openrouter:gemini-2.5-flash, finishReason=stop, rawTextLength=${badPrimaryText.length}, startsWith=object, hasCodeFence=false, topLevelObjects=0, charsAfterFirstObject=null, firstObjectParses=null, hasBareNewlineInString=false`,
    );
    expect(messages[1]).toBe(
      `[LLM:no-object] id=shape-fallback-type-error, model=openrouter:gemini-2.5-flash-lite, finishReason=stop, rawTextLength=${wrongTypeFallbackText.length}`,
    );

    const events = sentEvents();
    expect(events).toHaveLength(2);
    const primaryEvent = events.find((e) => e.contexts?.llm?.model === 'openrouter:gemini-2.5-flash');
    const fallbackEvent = events.find((e) => e.contexts?.llm?.model === 'openrouter:gemini-2.5-flash-lite');
    expect(primaryEvent).toBeDefined();
    expect(fallbackEvent).toBeDefined();
    for (const [model, event] of [
      ['openrouter:gemini-2.5-flash', primaryEvent],
      ['openrouter:gemini-2.5-flash-lite', fallbackEvent],
    ] as const) {
      expect(event?.contexts?.llm).toMatchObject({
        id: 'shape-fallback-type-error',
        method: 'generateObject',
        model,
      });
      expect(event?.exception?.values?.length).toBeGreaterThanOrEqual(1);
    }

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain(primarySecret);
    expect(allText).not.toContain(fallbackSecret);
    expect(allText).not.toContain('PRIVATE_PROMPT_2');
  });
});
