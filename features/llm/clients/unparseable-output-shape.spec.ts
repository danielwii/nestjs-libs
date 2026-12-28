import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { prodFormatter } from '@app/utils/log-formatter';

import { sentryStructureOptions } from '../../../sentry-structure';
import { LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';
import { describeUnparseableOutputShape, formatUnparseableOutputShape } from './unparseable-output-shape';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { JSONParseError, NoObjectGeneratedError, RetryError, TypeValidationError } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LogRecord } from '@logtape/logtape';

const EMPTY_USAGE = {
  inputTokens: 5,
  inputTokenDetails: { noCacheTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
  outputTokens: 5,
  outputTokenDetails: { textTokens: 5, reasoningTokens: 0 },
  totalTokens: 10,
};

const BASE_RESPONSE = { id: 'resp-1', timestamp: new Date(1700000000000), modelId: 'google/gemini-2.5-flash' };

function makeJsonParseNoObjectError(text: string | undefined): NoObjectGeneratedError {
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

    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError('{"a":"x\\ny"}'))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 0,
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
    const escapedBackslash = '{"a":"path\\\\"}\n';
    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError(escapedBackslash))).toEqual({
      startsWith: 'object',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 0,
      firstObjectParses: true,
      hasBareNewlineInString: false,
    });
  });

  it('ignores stray quotes in leading prose when depth is 0', () => {
    const error = makeJsonParseNoObjectError('Here\'s "my" answer: {"ok":true}');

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

    expect(describeUnparseableOutputShape(makeJsonParseNoObjectError('[{"ok":true}]'))).toEqual({
      startsWith: 'array',
      hasCodeFence: false,
      topLevelObjects: 1,
      charsAfterFirstObject: 1,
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
      .map((line) => (JSON.parse(line) as { message: string }).message);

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
      ...(sentryStructureOptions() as unknown as Partial<Sentry.BunOptions>),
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
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : {};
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
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { model?: string }) : {};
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

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain(primarySecret);
    expect(allText).not.toContain(fallbackSecret);
    expect(allText).not.toContain('PRIVATE_PROMPT_2');
  });
});
