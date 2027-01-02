import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { prodFormatter } from '@app/utils/log-formatter';

import { sentryStructureOptions } from '../../../sentry-structure';
import { LLM, statelessInstructions } from './index';
import { VERTEX_TIER_HEADER } from './llm.class';
import { resetLLMClients } from './llm.clients';
import { describeUnparseableOutputShape, formatUnparseableOutputShape } from './unparseable-output-shape';

import { isParsableJson } from '@ai-sdk/provider-utils';
import { configure, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { JSONParseError, NoObjectGeneratedError, RetryError, tool, TypeValidationError } from 'ai';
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

  const linesWith = (tag: string) => capturedLogs.filter((record) => prodFormatter(record).includes(tag));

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

    expect(linesWith('[LLM:error]')).toHaveLength(0);
    expect(sentEvents()).toHaveLength(0);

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

    expect(linesWith('[LLM:error]')).toHaveLength(1);
    const events = sentEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.contexts?.llm).toMatchObject({
      id: 'shape-fallback-type-error',
      method: 'generateObject',
      model: 'openrouter:gemini-2.5-flash-lite',
    });
    expect(events[0]?.exception?.values?.length).toBeGreaterThanOrEqual(1);

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain(primarySecret);
    expect(allText).not.toContain(fallbackSecret);
    expect(allText).not.toContain('PRIVATE_PROMPT_2');
  });

  describe('only a failure the caller sees is reported', () => {
    type Model = Parameters<typeof LLM.generateText>[0]['model'];
    const PRIMARY = 'openrouter:gemini-2.5-flash';
    const SECOND = 'openrouter:gemini-2.5-flash-lite';
    const CHAIN = `${PRIMARY}?fallback=${SECOND}` as const;

    const prompt = (id: string) => ({
      id,
      instructions: statelessInstructions({ id, text: 'System' }),
      messages: [{ role: 'user' as const, content: 'hello' }],
      maxRetries: 0,
    });
    const schema = z.object({ ok: z.boolean() });

    const methods = [
      {
        method: 'generateText',
        call: (id: string, model: Model) => LLM.generateText({ ...prompt(id), model }),
        message: { role: 'assistant', content: 'ok' },
      },
      {
        method: 'generateObject',
        call: (id: string, model: Model) => LLM.generateObject({ ...prompt(id), model, schema }),
        message: { role: 'assistant', content: '{"ok":true}' },
      },
      {
        method: 'generateObjectViaTool',
        call: (id: string, model: Model) => LLM.generateObjectViaTool({ ...prompt(id), model, schema }),
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'extract', arguments: '{"ok":true}' } }],
        },
      },
    ];

    const failure = (status: number) =>
      new Response(JSON.stringify({ error: { code: status, message: 'mock-failure' } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const success = (message: object) =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          model: 'mock',
          choices: [{ index: 0, message, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    /** 依次用给定的回应应答，返回实际被请求的 model。 */
    const serve = (...responses: Response[]): string[] => {
      const requested: string[] = [];
      ApiFetcher.fetch = Object.assign(
        async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
          requested.push(RequestBodySchema.parse(JSON.parse(String(init?.body))).model ?? '');
          return responses.shift() ?? failure(500);
        },
        { preconnect: originalFetch.preconnect },
      );
      resetLLMClients();
      return requested;
    };

    const reported = async () => {
      await Sentry.flush(1000);
      return {
        errorLines: linesWith('[LLM:error]').length,
        events: sentEvents().map((event) => event.contexts?.llm?.model),
      };
    };

    describe.each(methods)('$method', ({ method, call, message }) => {
      it('reports nothing when the fallback answers after a temporary failure', async () => {
        const requested = serve(failure(503), success(message));

        await call(`recovered-${method}`, CHAIN);

        expect(requested).toEqual(['google/gemini-2.5-flash', 'google/gemini-2.5-flash-lite']);
        expect(await reported()).toEqual({ errorLines: 0, events: [] });
        expect(linesWith('[LLM:fallback]').map((record) => record.level)).toEqual(['warning']);
        expect(linesWith('[LLM:fallback-ok]')).toHaveLength(1);
      });

      it('keeps the error level for a withdrawn model without reporting it', async () => {
        serve(failure(404), success(message));

        await call(`withdrawn-${method}`, CHAIN);

        expect(await reported()).toEqual({ errorLines: 0, events: [] });
        expect(linesWith('[LLM:fallback]').map((record) => record.level)).toEqual(['error']);
      });

      it('reports once, for the last model, when the whole chain fails', async () => {
        serve(failure(503), failure(503));

        await expect(call(`exhausted-${method}`, CHAIN)).rejects.toThrow();

        expect(await reported()).toEqual({ errorLines: 1, events: [SECOND] });
        expect(linesWith('[LLM:fallback-exhausted]')).toHaveLength(1);
      });

      it('reports once when the failure cannot fall back', async () => {
        const requested = serve(failure(400));

        await expect(call(`refused-${method}`, CHAIN)).rejects.toThrow();

        expect(requested).toHaveLength(1);
        expect(await reported()).toEqual({ errorLines: 1, events: [PRIMARY] });
      });

      it('reports once when there is no fallback', async () => {
        serve(failure(503));

        await expect(call(`single-${method}`, PRIMARY)).rejects.toThrow();

        expect(await reported()).toEqual({ errorLines: 1, events: [PRIMARY] });
      });
    });

    it.each(['generateText', 'generateObject'] as const)(
      '%s reports a forced tool choice refused before the request',
      async (method) => {
        const requested = serve();
        const model: Model = 'openrouter:claude-sonnet-5.5';
        const ai = { tools: { lookup: tool({ inputSchema: schema }) }, toolChoice: 'required' as const };
        const params = { ...prompt(`forced-${method}`), model, ai };

        await expect(
          method === 'generateText' ? LLM.generateText(params) : LLM.generateObject({ ...params, schema }),
        ).rejects.toThrow();

        expect(requested).toEqual([]);
        expect(await reported()).toEqual({ errorLines: 1, events: [model] });
      },
    );
  });

  describe('tier settings on a fallback that is not Vertex', () => {
    const originalVertexKey = SysEnv.AI_GOOGLE_VERTEX_API_KEY;
    const CHAIN = 'vertex:gemini-3.8-flash?vertex.tier=flex&fallback=openrouter:gemini-3.8-flash';
    const ALONE = 'openrouter:gemini-3.8-flash?vertex.tier=flex';
    const chunk = (delta: object, finishReason: string | null) =>
      `data: ${JSON.stringify({ id: 'c1', model: 'mock', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

    const methods = [
      {
        method: 'generateText',
        call: async (params: Parameters<typeof LLM.generateText>[0]) => (await LLM.generateText(params)).text,
        reply: () =>
          new Response(
            JSON.stringify({
              id: 'c1',
              model: 'mock',
              choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      },
      {
        method: 'streamText',
        call: async (params: Parameters<typeof LLM.streamText>[0]) => {
          let text = '';
          for await (const part of LLM.streamText(params).textStream) text += part;
          return text;
        },
        reply: () =>
          new Response(`${chunk({ role: 'assistant', content: 'ok' }, null)}${chunk({}, 'stop')}data: [DONE]\n\n`, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          }),
      },
    ];

    beforeEach(() => {
      SysEnv.AI_GOOGLE_VERTEX_API_KEY = 'test-vertex-key';
    });

    afterEach(() => {
      SysEnv.AI_GOOGLE_VERTEX_API_KEY = originalVertexKey;
    });

    const serve = (reply: () => Response) => {
      ApiFetcher.fetch = Object.assign(
        async (url: string | URL | Request): Promise<Response> => {
          const target = url instanceof Request ? url.url : url.toString();
          if (target.includes('openrouter.ai')) return reply();
          return new Response(JSON.stringify({ error: { code: 503, message: 'mock-failure' } }), { status: 503 });
        },
        { preconnect: originalFetch.preconnect },
      );
      resetLLMClients();
    };
    const tierWarnings = () => linesWith('[buildTierHeaders]').filter((record) => record.level === 'warning');

    it.each(methods)('$method does not warn when it falls back', async ({ method, call, reply }) => {
      serve(reply);

      const text = await call({
        id: `tier-fallback-${method}`,
        model: CHAIN,
        instructions: statelessInstructions({ id: 'tier-fallback', text: 'System' }),
        messages: [{ role: 'user', content: 'hello' }],
        maxRetries: 0,
      });

      expect(text).toBe('ok');
      expect(linesWith('[LLM:fallback-ok]')).toHaveLength(1);
      expect(tierWarnings()).toHaveLength(0);
    });

    it.each(methods)('$method still warns when the primary model is not Vertex', async ({ method, call, reply }) => {
      serve(reply);

      await call({
        id: `tier-primary-${method}`,
        model: ALONE,
        instructions: statelessInstructions({ id: 'tier-primary', text: 'System' }),
        messages: [{ role: 'user', content: 'hello' }],
        maxRetries: 0,
      });

      // 非 Vertex 的主模型在解析 spec 時就丟掉 tier，警告由那裡發
      expect(linesWith('[parseModelSpec] vertex.tier requested for non-vertex')).not.toHaveLength(0);
    });

    it('keeps the tier on a vertex-global fallback', async () => {
      const originalProject = SysEnv.GOOGLE_VERTEX_PROJECT;
      const originalLocation = SysEnv.GOOGLE_VERTEX_LOCATION;
      SysEnv.GOOGLE_VERTEX_PROJECT = 'test-project';
      SysEnv.GOOGLE_VERTEX_LOCATION = 'global';
      const tiers: (string | null)[] = [];
      ApiFetcher.fetch = Object.assign(
        async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
          tiers.push(new Headers(init?.headers).get(VERTEX_TIER_HEADER));
          return new Response(JSON.stringify({ error: { code: 503, message: 'mock-failure' } }), { status: 503 });
        },
        { preconnect: originalFetch.preconnect },
      );
      resetLLMClients();

      try {
        await expect(
          LLM.generateText({
            id: 'tier-vertex-global',
            model: 'vertex:gemini-3.8-flash?vertex.tier=flex&fallback=vertex-global:gemini-3.8-flash',
            instructions: statelessInstructions({ id: 'tier-vertex-global', text: 'System' }),
            messages: [{ role: 'user', content: 'hello' }],
            maxRetries: 0,
          }),
        ).rejects.toThrow();
      } finally {
        SysEnv.GOOGLE_VERTEX_PROJECT = originalProject;
        SysEnv.GOOGLE_VERTEX_LOCATION = originalLocation;
      }

      expect(tiers).toEqual(['flex', 'flex']);
    });
  });
});
