import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { prodFormatter } from '@app/utils/log-formatter';

import { getModel } from '../types/model.types';
import { statelessInstructions } from './index';
import { isRetryableError, LLM } from './llm.class';
import { resetLLMClients } from './llm.clients';
import { createFallbackStreamModel, isCommitStreamPart, normalizeAbortReason } from './stream-fallback';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { APICallError, isStepCount, NoOutputGeneratedError, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { StreamFallbackCandidate } from './stream-fallback';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
const originalOpenRouterKey = sysEnvMut.AI_OPENROUTER_API_KEY;
const originalGoogleKey = sysEnvMut.AI_GOOGLE_API_KEY;
const originalFetch = ApiFetcher.fetch;

const EMPTY_USAGE = {
  inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 3, text: 3, reasoning: 0 },
};

function makeStubModel(provider: string, modelId: string, doStream: LanguageModelV4['doStream']): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider,
    modelId,
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('doGenerate not expected in stream fallback unit test');
    },
    doStream,
  };
}

function makePartStream(
  parts: readonly LanguageModelV4StreamPart[],
  failAfterParts?: Error,
): ReadableStream<LanguageModelV4StreamPart> {
  let index = 0;
  return new ReadableStream<LanguageModelV4StreamPart>({
    pull(controller) {
      if (index < parts.length) {
        controller.enqueue(parts[index]!);
        index += 1;
        return;
      }
      if (failAfterParts) {
        controller.error(failAfterParts);
        return;
      }
      controller.close();
    },
  });
}

function openRouterTextSse(content: string): string {
  const chunks = [
    {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    },
    {
      id: 'chatcmpl-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
}

function openRouterToolSse(jsonPayload: string): string {
  const chunks = [
    {
      id: 'chatcmpl-tool-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'extract', arguments: '' } }],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-tool-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: jsonPayload } }] }, finish_reason: null },
      ],
    },
    {
      id: 'chatcmpl-tool-1',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
    },
  ];
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
}

describe('isCommitStreamPart & createFallbackStreamModel', () => {
  it('classifies metadata, structural start/end blocks, keep-alive, empty deltas, error, and finish parts as pre-commit', () => {
    expect(isCommitStreamPart({ type: 'stream-start', warnings: [] })).toBe(false);
    expect(isCommitStreamPart({ type: 'response-metadata', id: 'r1' })).toBe(false);
    expect(isCommitStreamPart({ type: 'text-start', id: 't1' })).toBe(false);
    expect(isCommitStreamPart({ type: 'text-end', id: 't1' })).toBe(false);
    expect(isCommitStreamPart({ type: 'reasoning-start', id: 'rs1' })).toBe(false);
    expect(isCommitStreamPart({ type: 'reasoning-end', id: 'rs1' })).toBe(false);
    expect(isCommitStreamPart({ type: 'text-delta', id: 't1', delta: '' })).toBe(false);
    expect(isCommitStreamPart({ type: 'reasoning-delta', id: 'rs1', delta: '' })).toBe(false);
    expect(isCommitStreamPart({ type: 'ping' })).toBe(false);
    expect(isCommitStreamPart({ type: 'raw', rawValue: {} })).toBe(false);
    expect(isCommitStreamPart({ type: 'error', error: new Error('boom') })).toBe(false);
    expect(
      isCommitStreamPart({
        type: 'finish',
        usage: EMPTY_USAGE,
        finishReason: { unified: 'stop', raw: undefined },
      }),
    ).toBe(false);

    expect(isCommitStreamPart({ type: 'text-delta', id: 't1', delta: 'hi' })).toBe(true);
    expect(isCommitStreamPart({ type: 'reasoning-delta', id: 'rs1', delta: 'think' })).toBe(true);
    expect(isCommitStreamPart({ type: 'tool-input-start', id: 'tc1', toolName: 'extract' })).toBe(true);
  });

  it('buffers structural text-start/reasoning-start/empty deltas until generated content arrives before committing', async () => {
    const sseErrorPrimary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'p-text' },
          { type: 'text-delta', id: 'p-text', delta: '' },
          { type: 'error', error: { code: 502, message: 'Bad Gateway', metadata: { provider_name: 'Google' } } },
        ]),
      })),
    };
    const sseFallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 'f-text' },
          { type: 'text-delta', id: 'f-text', delta: 'recovered' },
          { type: 'text-end', id: 'f-text' },
          { type: 'finish', usage: EMPTY_USAGE, finishReason: { unified: 'stop', raw: undefined } },
        ]),
      })),
    };

    const sseModel = createFallbackStreamModel({
      candidates: [sseErrorPrimary, sseFallback],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });
    const sseResult = await sseModel.doStream({ prompt: [] });
    const sseParts: LanguageModelV4StreamPart[] = [];
    const sseReader = sseResult.stream.getReader();
    for (;;) {
      const { done, value } = await sseReader.read();
      if (done) break;
      sseParts.push(value);
    }
    expect(sseParts.map((p) => ('id' in p ? `${p.type}:${p.id}` : p.type))).toEqual([
      'stream-start',
      'text-start:f-text',
      'text-delta:f-text',
      'text-end:f-text',
      'finish',
    ]);

    const emptyReasoningPrimary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          { type: 'reasoning-start', id: 'p-reason' },
          { type: 'reasoning-end', id: 'p-reason' },
          {
            type: 'finish',
            usage: {
              inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
            finishReason: { unified: 'stop', raw: undefined },
          },
        ]),
      })),
    };
    const emptyReasoningFallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => ({
        stream: makePartStream([
          { type: 'text-start', id: 'f-text-2' },
          { type: 'text-delta', id: 'f-text-2', delta: 'after-empty-reasoning' },
          { type: 'text-end', id: 'f-text-2' },
          { type: 'finish', usage: EMPTY_USAGE, finishReason: { unified: 'stop', raw: undefined } },
        ]),
      })),
    };

    const emptyModel = createFallbackStreamModel({
      candidates: [emptyReasoningPrimary, emptyReasoningFallback],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });
    const emptyResult = await emptyModel.doStream({ prompt: [] });
    const emptyParts: LanguageModelV4StreamPart[] = [];
    const emptyReader = emptyResult.stream.getReader();
    for (;;) {
      const { done, value } = await emptyReader.read();
      if (done) break;
      emptyParts.push(value);
    }
    expect(emptyParts.map((p) => ('id' in p ? `${p.type}:${p.id}` : p.type))).toEqual([
      'text-start:f-text-2',
      'text-delta:f-text-2',
      'text-end:f-text-2',
      'finish',
    ]);
  });

  it('switches to fallback cleanly on pre-commit SSE error part or empty finish without leaking primary parts', async () => {
    const events: string[] = [];
    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'primary-meta' },
          {
            type: 'error',
            error: {
              code: 429,
              message: 'Provider returned error',
              metadata: { provider_name: 'Google' },
            },
          },
        ]),
      })),
    };
    const fallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          { type: 'response-metadata', id: 'fallback-meta' },
          { type: 'text-delta', id: 't1', delta: 'from-fallback' },
          { type: 'finish', usage: EMPTY_USAGE, finishReason: { unified: 'stop', raw: undefined } },
        ]),
      })),
    };

    const model = createFallbackStreamModel({
      candidates: [primary, fallback],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
      hooks: {
        onFallback: (from, to) => events.push(`fallback:${from.modelKey}->${to.modelKey}`),
        onFallbackSucceeded: (c) => events.push(`ok:${c.modelKey}`),
      },
    });

    const result = await model.doStream({ prompt: [] });
    const received: LanguageModelV4StreamPart[] = [];
    const reader = result.stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
    }

    expect(events).toEqual([
      'fallback:openrouter:gemini-2.5-flash->openrouter:gemini-2.5-flash-lite',
      'ok:openrouter:gemini-2.5-flash-lite',
    ]);
    expect(received.map((p) => p.type)).toEqual(['stream-start', 'response-metadata', 'text-delta', 'finish']);
    expect((received[1] as { id?: string }).id).toBe('fallback-meta');
  });

  it('retries pre-commit failure up to maxRetriesPerCandidate before switching to fallback', async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => {
        primaryCalls += 1;
        throw new APICallError({
          message: '502 Bad Gateway',
          url: 'https://openrouter.ai/api/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 502,
        });
      }),
    };
    const fallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => {
        fallbackCalls += 1;
        return {
          stream: makePartStream([
            { type: 'text-delta', id: 't1', delta: 'ok' },
            { type: 'finish', usage: EMPTY_USAGE, finishReason: { unified: 'stop', raw: undefined } },
          ]),
        };
      }),
    };

    const model = createFallbackStreamModel({
      candidates: [primary, fallback],
      maxRetriesPerCandidate: 2,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });

    const res = await model.doStream({ prompt: [] });
    const reader = res.stream.getReader();
    while (!(await reader.read()).done) {
      // drain
    }

    expect(primaryCalls).toBe(3);
    expect(fallbackCalls).toBe(1);
  });

  it('never switches to fallback if an error happens after the first output chunk commits', async () => {
    let fallbackCalls = 0;
    const midStreamError = new APICallError({
      message: 'Mid-stream drop',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 502,
    });

    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: makePartStream([{ type: 'text-delta', id: 't1', delta: 'partial-' }], midStreamError),
      })),
    };
    const fallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => {
        fallbackCalls += 1;
        return { stream: makePartStream([{ type: 'text-delta', id: 't1', delta: 'never-used' }]) };
      }),
    };

    const model = createFallbackStreamModel({
      candidates: [primary, fallback],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });

    const res = await model.doStream({ prompt: [] });
    const reader = res.stream.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: 'text-delta', id: 't1', delta: 'partial-' });
    await expect(reader.read()).rejects.toBe(midStreamError);
    expect(fallbackCalls).toBe(0);
  });

  it('treats empty pre-commit finish as NoOutputGeneratedError and falls back', async () => {
    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: makePartStream([
          { type: 'stream-start', warnings: [] },
          {
            type: 'finish',
            usage: {
              inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 0, text: 0, reasoning: 0 },
            },
            finishReason: { unified: 'other', raw: undefined },
          },
        ]),
      })),
    };
    const fallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => ({
        stream: makePartStream([
          { type: 'text-delta', id: 't1', delta: 'recovered' },
          { type: 'finish', usage: EMPTY_USAGE, finishReason: { unified: 'stop', raw: undefined } },
        ]),
      })),
    };

    const model = createFallbackStreamModel({
      candidates: [primary, fallback],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });

    const res = await model.doStream({ prompt: [] });
    const reader = res.stream.getReader();
    const first = await reader.read();
    expect(first.value).toEqual({ type: 'text-delta', id: 't1', delta: 'recovered' });
  });

  it('respects abortSignal and does not call fallback when aborted', async () => {
    const controller = new AbortController();
    let fallbackCalls = 0;

    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => {
        controller.abort(new DOMException('aborted', 'AbortError'));
        throw new APICallError({
          message: 'aborted retryable',
          url: 'https://openrouter.ai',
          requestBodyValues: {},
          statusCode: 502,
        });
      }),
    };
    const fallback: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash-lite',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash-lite', async () => {
        fallbackCalls += 1;
        return { stream: makePartStream([]) };
      }),
    };

    const model = createFallbackStreamModel({
      candidates: [primary, fallback],
      maxRetriesPerCandidate: 1,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });

    await expect(model.doStream({ prompt: [], abortSignal: controller.signal })).rejects.toThrow();
    expect(fallbackCalls).toBe(0);
  });

  it('normalizes string caller abort reason inside openCommittedCandidateStream pre-commit loop (N2)', async () => {
    const controller = new AbortController();
    let pullCount = 0;

    const primary: StreamFallbackCandidate = {
      modelKey: 'openrouter:gemini-2.5-flash',
      model: makeStubModel('openrouter', 'google/gemini-2.5-flash', async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          pull(streamController) {
            pullCount += 1;
            if (pullCount === 1) {
              streamController.enqueue({ type: 'stream-start', warnings: [] });
              controller.abort('user_barge_in');
              return;
            }
            streamController.close();
          },
        }),
      })),
    };

    const model = createFallbackStreamModel({
      candidates: [primary],
      maxRetriesPerCandidate: 0,
      isRetryable: isRetryableError,
      retryDelayMs: () => 0,
    });

    let caught: unknown;
    try {
      await model.doStream({ prompt: [], abortSignal: controller.signal });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(DOMException);
    expect((caught as DOMException).name).toBe('AbortError');
    expect((caught as DOMException).message).toBe('user_barge_in');
  });
});

describe('isRetryableError 403 & 408 policy', () => {
  it('treats OpenRouter-proxied 403 with metadata.provider_name as retryable while keeping direct 403 non-retryable', () => {
    const openrouterUpstream403 = new APICallError({
      message: 'Forbidden by upstream node',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 403,
      responseBody: JSON.stringify({ error: { code: 'forbidden_region', metadata: { provider_name: 'Google' } } }),
    });
    const direct403 = new APICallError({
      message: 'Invalid account permissions',
      url: 'https://api.example.com',
      requestBodyValues: {},
      statusCode: 403,
      responseBody: JSON.stringify({ error: { code: 'permission_denied' } }),
    });
    const timeout408 = new APICallError({
      message: 'Request Timeout',
      url: 'https://openrouter.ai',
      requestBodyValues: {},
      statusCode: 408,
    });

    expect(isRetryableError(openrouterUpstream403)).toBe(true);
    expect(isRetryableError(direct403)).toBe(false);
    expect(isRetryableError(timeout408)).toBe(true);
  });
});

describe('LLM streaming entrypoints end-to-end ?fallback= integration ($0 HTTP stub)', () => {
  const capturedLogs: LogRecord[] = [];
  const formattedLogs = () => capturedLogs.map((record) => prodFormatter(record).trimEnd());

  beforeEach(async () => {
    capturedLogs.length = 0;
    sysEnvMut.AI_OPENROUTER_API_KEY = 'sk-or-test-key';
    resetLLMClients();
    await resetLogTape();
    await configure({
      sinks: {
        capture: (record) => {
          capturedLogs.push(record);
        },
      },
      loggers: [
        { category: [APP_NAME], lowestLevel: 'info', sinks: ['capture'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: ['capture'] },
      ],
    });
  });

  afterEach(async () => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    sysEnvMut.AI_OPENROUTER_API_KEY = originalOpenRouterKey;
    sysEnvMut.AI_GOOGLE_API_KEY = originalGoogleKey;
    resetLLMClients();
    await resetLogTape();
  });

  // The body OpenRouter sent for google/gemini-2.5-flash on 2026-12-23, after the model was withdrawn
  const WITHDRAWN = {
    error: {
      message:
        'google/gemini-2.5-flash is no longer available on OpenRouter: no provider serves this model anymore. See available models at https://openrouter.ai/models',
      code: 404,
    },
  };

  const PRIMARY = 'google/gemini-2.5-flash';
  const BACKUP = 'google/gemini-2.5-flash-lite';
  const sse = (body: string) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  const completion = (model: string, message: object, finish_reason: string) =>
    Response.json({
      id: 'gen-1',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, ...message }, finish_reason }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });

  interface SentBody {
    readonly model: string;
    readonly stream?: boolean;
    readonly messages: readonly { readonly role: string }[];
  }

  /** PRIMARY is withdrawn; BACKUP calls the tool `extract` first when `toolFirst`, and answers otherwise. Returns every request sent. `inStream`: the 404 comes as the first event after HTTP 200. */
  function withdrawPrimary(answer: string, options: { toolFirst?: boolean; inStream?: boolean } = {}): SentBody[] {
    const sent: SentBody[] = [];
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as SentBody;
      sent.push(body);
      if (body.model === PRIMARY) {
        return options.inStream
          ? sse(`data: ${JSON.stringify(WITHDRAWN)}\n\ndata: [DONE]\n\n`)
          : Response.json(WITHDRAWN, { status: 404 });
      }
      if (body.model !== BACKUP) throw new Error(`unexpected model ${body.model}`);
      if (options.toolFirst && !body.messages.some(({ role }) => role === 'tool')) {
        if (body.stream) return sse(openRouterToolSse(answer));
        const call = { id: 'call-1', type: 'function', function: { name: 'extract', arguments: answer } };
        return completion(body.model, { tool_calls: [call] }, 'tool_calls');
      }
      return body.stream ? sse(openRouterTextSse(answer)) : completion(body.model, { content: answer }, 'stop');
    }) as unknown as typeof fetch;
    return sent;
  }

  const withdrawnCall = {
    id: 'model-withdrawn',
    model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite' as const,
    instructions: statelessInstructions({ id: 'model-withdrawn', text: 'Answer.' }),
    messages: [{ role: 'user' as const, content: 'hi' }],
    schema: z.object({ answer: z.string() }),
    maxRetries: 2,
  };
  const ENTRIES = [
    'generateText',
    'generateObject',
    'generateObjectViaTool',
    'streamText',
    'streamObject',
    'streamObjectViaTool',
  ] as const;
  type Entry = (typeof ENTRIES)[number];
  const ANSWER = '{"answer":"yes"}';

  async function call(entry: Entry, ai?: object): Promise<unknown> {
    const { schema, ...text } = { ...withdrawnCall, ...(ai ? { ai } : {}) };
    const object = { ...text, schema };
    switch (entry) {
      case 'generateText':
        return JSON.parse((await LLM.generateText(text)).text);
      case 'generateObject':
        return (await LLM.generateObject(object)).object;
      case 'generateObjectViaTool':
        return (await LLM.generateObjectViaTool(object)).object;
      case 'streamText': {
        const stream = LLM.streamText(text);
        let answer = '';
        for await (const chunk of stream.textStream) answer += chunk;
        await stream.usage;
        return JSON.parse(answer);
      }
      case 'streamObject': {
        const stream = LLM.streamObject(object);
        for await (const _partial of stream.partialOutputStream);
        return stream.output;
      }
      case 'streamObjectViaTool':
        for await (const event of LLM.streamObjectViaTool(object)) if (event.type === 'complete') return event.object;
        return undefined;
    }
  }

  const fallbackLines = () => capturedLogs.filter((record) => prodFormatter(record).includes('[LLM:fallback] '));

  it.each([
    ...ENTRIES.map((entry) => ({ entry, inStream: false })),
    ...ENTRIES.filter((entry) => entry.startsWith('stream')).map((entry) => ({ entry, inStream: true })),
  ])(
    '$entry (404 inside the stream: $inStream): a withdrawn model is asked once, its fallback answers, and the switch is logged as an error',
    async ({ entry, inStream }) => {
      const sent = withdrawPrimary(ANSWER, { toolFirst: entry.endsWith('ViaTool'), inStream });

      expect(await call(entry)).toEqual({ answer: 'yes' });
      expect(sent.map(({ model }) => model)).toEqual([PRIMARY, BACKUP]);
      expect(fallbackLines().map(({ level }) => level)).toEqual(['error']);
      expect(prodFormatter(fallbackLines()[0]!)).toContain(
        'model=openrouter:gemini-2.5-flash is not served statusCode=404',
      );
    },
  );

  const lookup = () => {
    let runs = 0;
    const extract = tool({
      description: 'Look it up',
      inputSchema: z.object({ answer: z.string() }),
      execute: (input) => {
        runs += 1;
        return input;
      },
    });
    return { ai: { tools: { extract }, stopWhen: isStepCount(2) }, runs: () => runs };
  };

  it.each(['generateText', 'streamText', 'streamObject'] as const)(
    '%s: later tool steps stay on the fallback and do not ask the withdrawn model again',
    async (entry) => {
      const sent = withdrawPrimary(ANSWER, { toolFirst: true });
      const { ai, runs } = lookup();

      expect(await call(entry, ai)).toEqual({ answer: 'yes' });
      expect(runs()).toBe(1);
      expect(sent.map(({ model }) => model)).toEqual([PRIMARY, BACKUP, BACKUP]);
      expect(fallbackLines()).toHaveLength(1);
    },
  );

  it('generateText: does not start over once a step has finished, so no tool runs twice', async () => {
    const sent: string[] = [];
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as SentBody;
      sent.push(body.model);
      // The model is withdrawn between the first and the second step
      if (body.messages.some(({ role }) => role === 'tool')) return Response.json(WITHDRAWN, { status: 404 });
      const call = { id: 'call-1', type: 'function', function: { name: 'extract', arguments: ANSWER } };
      return completion(body.model, { tool_calls: [call] }, 'tool_calls');
    }) as unknown as typeof fetch;
    const { ai, runs } = lookup();
    let finishedSteps = 0;

    const result = call('generateText', { ...ai, onStepEnd: () => void (finishedSteps += 1) });
    await expect(result).rejects.toMatchObject({ provider: 'openrouter:gemini-2.5-flash' });
    expect(runs()).toBe(1);
    expect(finishedSteps).toBe(1);
    expect(sent).toEqual([PRIMARY, PRIMARY]);
    expect(fallbackLines()).toEqual([]);
  });

  it('generateText: remembers a finished step after switching models, so a withdrawn second model does not start it over', async () => {
    const sent: string[] = [];
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as SentBody;
      sent.push(body.model);
      if (body.model === PRIMARY) return Response.json(WITHDRAWN, { status: 404 });
      if (body.model === BACKUP && body.messages.some(({ role }) => role === 'tool')) {
        const error = { code: 'blocked', message: 'Blocked by shared node', metadata: { provider_name: 'Google' } };
        return Response.json({ error }, { status: 403 });
      }
      const call = { id: 'call-1', type: 'function', function: { name: 'extract', arguments: ANSWER } };
      return completion(body.model, { tool_calls: [call] }, 'tool_calls');
    }) as unknown as typeof fetch;
    const { ai, runs } = lookup();
    const { schema: _schema, ...text } = withdrawnCall;
    // BACKUP runs the tool and is then refused; PRIMARY is withdrawn; the third model must not be reached
    const model = 'openrouter:gemini-2.5-flash-lite?fallback=openrouter:gemini-2.5-flash,openrouter:gemini-3.5-flash';

    await expect(LLM.generateText({ ...text, model, ai, maxRetries: 0 })).rejects.toMatchObject({
      provider: 'openrouter:gemini-2.5-flash',
    });
    expect(runs()).toBe(1);
    expect(sent).toEqual([BACKUP, BACKUP, PRIMARY]);
  });

  it.each(['onStepEnd', 'onStepFinish'] as const)(
    'generateText still tells the caller about a finished step through %s',
    async (name) => {
      withdrawPrimary(ANSWER);
      let finished = 0;
      await call('generateText', { [name]: () => void (finished += 1) });
      expect(finished).toBe(1);
    },
  );

  it('generateText: does not start over when the step names the withdrawn model itself', async () => {
    const sent = withdrawPrimary(ANSWER);
    const prepareStep = () => ({ llm: { model: 'openrouter:gemini-2.5-flash' } });
    await expect(call('generateText', { prepareStep })).rejects.toMatchObject({
      provider: 'openrouter:gemini-2.5-flash',
    });
    expect(sent.map(({ model }) => model)).toEqual([PRIMARY]);
  });

  it('asks the withdrawn model again in the next call: nothing is remembered between calls', async () => {
    const sent = withdrawPrimary(ANSWER);
    await call('streamText');
    await call('streamText');
    expect(sent.map(({ model }) => model)).toEqual([PRIMARY, BACKUP, PRIMARY, BACKUP]);
  });

  it('fails on the first answer when a withdrawn model has no fallback', async () => {
    const sent = withdrawPrimary(ANSWER);
    const { schema: _schema, ...text } = withdrawnCall;
    await expect(LLM.generateText({ ...text, model: 'openrouter:gemini-2.5-flash' })).rejects.toMatchObject({
      provider: 'openrouter:gemini-2.5-flash',
    });
    expect(sent.map(({ model }) => model)).toEqual([PRIMARY]);
  });

  it('LLM.streamText switches to ?fallback= on OpenRouter upstream 403 before first chunk and never emits [LLM:fallback-ignored]', async () => {
    const requestedModels: string[] = [];
    const primaryModelId = getModel('openrouter:gemini-2.5-flash').modelId;
    const fallbackModelId = getModel('openrouter:gemini-2.5-flash-lite').modelId;

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      requestedModels.push(parsed.model ?? 'unknown');
      if (parsed.model === primaryModelId) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'moderation_blocked',
              message: 'Blocked by shared node',
              metadata: { provider_name: 'Google' },
            },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(openRouterTextSse('hello-from-fallback'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const stream = LLM.streamText({
      id: 'mis-2404-stream-text-403',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      instructions: statelessInstructions({ id: 'mis-2404-stream-text-403', text: 'Reply hello.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });

    let text = '';
    for await (const chunk of stream.textStream) {
      text += chunk;
    }
    await stream.usage;

    expect(text).toBe('hello-from-fallback');
    expect(requestedModels).toEqual([primaryModelId, fallbackModelId]);

    const logs = formattedLogs().join('\n');
    // Only a withdrawn model is an error; an upstream refusal can pass by itself
    expect(fallbackLines().map(({ level }) => level)).toEqual(['warning']);
    expect(logs).not.toContain('[LLM:fallback-ignored]');
    expect(logs).toContain(
      '[LLM:fallback] id=mis-2404-stream-text-403, method=streamText, model=openrouter:gemini-2.5-flash statusCode=403 providerName=Google',
    );
    expect(logs).toContain(
      '[LLM:fallback-ok] id=mis-2404-stream-text-403, method=streamText, succeeded=openrouter:gemini-2.5-flash-lite, attempt=2/2',
    );
    expect(logs).toContain(
      '[LLM:end] id=mis-2404-stream-text-403, method=streamText, model=openrouter:gemini-2.5-flash-lite',
    );
    expect(logs).toContain('attempt=2/2');
  });

  it('LLM.streamText switches cleanly on SSE HTTP 200 error event before first chunk', async () => {
    const primaryModelId = getModel('openrouter:gemini-2.5-flash').modelId;

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (parsed.model === primaryModelId) {
        const sseError = `data: ${JSON.stringify({
          error: { code: 429, message: 'Rate limited mid-setup', metadata: { provider_name: 'Google' } },
        })}\n\ndata: [DONE]\n\n`;
        return new Response(sseError, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(openRouterTextSse('sse-fallback-ok'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const stream = LLM.streamText({
      id: 'mis-2404-sse-error',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      instructions: statelessInstructions({ id: 'mis-2404-sse-error', text: 'Reply.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });

    let text = '';
    for await (const chunk of stream.textStream) {
      text += chunk;
    }
    expect(text).toBe('sse-fallback-ok');
    expect(formattedLogs().join('\n')).toContain('statusCode=429 providerName=Google');
  });

  it('LLM.streamObject switches to ?fallback= on pre-first-chunk 502', async () => {
    const primaryModelId = getModel('openrouter:gemini-2.5-flash').modelId;

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (parsed.model === primaryModelId) {
        return new Response(
          JSON.stringify({ error: { code: 502, message: 'Bad Gateway', metadata: { provider_name: 'Google' } } }),
          {
            status: 502,
            headers: { 'content-type': 'application/json' },
          },
        );
      }
      return new Response(openRouterTextSse('{"ok":true}'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const stream = LLM.streamObject({
      id: 'mis-2404-stream-object-502',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'mis-2404-stream-object-502', text: 'Return json.' }),
      messages: [{ role: 'user', content: 'go' }],
      maxRetries: 0,
    });

    const finals: unknown[] = [];
    for await (const obj of stream.partialOutputStream) {
      finals.push(obj);
    }
    const output = await stream.output;
    expect(output).toEqual({ ok: true });
    expect(finals.length).toBeGreaterThanOrEqual(1);
    expect(formattedLogs().join('\n')).toContain(
      '[LLM:fallback-ok] id=mis-2404-stream-object-502, method=streamObject',
    );
  });

  it('LLM.streamObjectViaTool switches to ?fallback= on pre-first-chunk 429 and emits full tool events', async () => {
    const primaryModelId = getModel('openrouter:gemini-2.5-flash').modelId;

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
      if (parsed.model === primaryModelId) {
        return new Response(
          JSON.stringify({ error: { code: 429, message: 'Quota hit', metadata: { provider_name: 'Google' } } }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(openRouterToolSse('{"answer":"yes"}'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof fetch;

    const emitted: Array<{ type: string; object?: unknown }> = [];
    for await (const ev of LLM.streamObjectViaTool({
      id: 'mis-2404-stream-tool-429',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      schema: z.object({ answer: z.string() }),
      instructions: statelessInstructions({ id: 'mis-2404-stream-tool-429', text: 'Extract answer.' }),
      messages: [{ role: 'user', content: 'go' }],
      maxRetries: 0,
    })) {
      emitted.push(ev);
    }

    expect(emitted.some((e) => e.type === 'start')).toBe(true);
    expect(emitted.some((e) => e.type === 'complete' && JSON.stringify(e.object) === '{"answer":"yes"}')).toBe(true);
    expect(emitted.some((e) => e.type === 'usage')).toBe(true);
    const logs = formattedLogs().join('\n');
    expect(logs).toContain('[LLM:fallback-ok] id=mis-2404-stream-tool-429, method=streamObjectViaTool');
    expect(logs).toContain(
      '[LLM:end] id=mis-2404-stream-tool-429, method=streamObjectViaTool, model=openrouter:gemini-2.5-flash-lite',
    );
  });

  it('logs [LLM:fallback-exhausted] when every streaming candidate fails', async () => {
    let calls = 0;
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({ error: { code: 502, message: 'Bad Gateway', metadata: { provider_name: 'Google' } } }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const stream = LLM.streamText({
      id: 'mis-2404-exhausted',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      instructions: statelessInstructions({ id: 'mis-2404-exhausted', text: 'Reply.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });
    for await (const _ of stream.textStream) {
      // drain
    }
    await expect(stream.usage).rejects.toThrow(NoOutputGeneratedError);
    expect(calls).toBe(2);
    expect(formattedLogs().join('\n')).toContain('[LLM:fallback-exhausted] id=mis-2404-exhausted, method=streamText');
  });

  it('stops immediately on direct 401 without calling fallback', async () => {
    let calls = 0;
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { code: 401, message: 'Bad key' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const nonRetryStream = LLM.streamText({
      id: 'mis-2404-401',
      model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
      instructions: statelessInstructions({ id: 'mis-2404-401', text: 'Reply.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });
    for await (const _ of nonRetryStream.textStream) {
      // drain
    }
    await expect(nonRetryStream.usage).rejects.toThrow();
    expect(calls).toBe(1);
    expect(formattedLogs().join('\n')).toContain(
      '[LLM:fallback-exhausted] id=mis-2404-401, method=streamText, attempt=1/2',
    );
  });

  it('defers fallback provider initialization until attempted so unconfigured backup keys do not break healthy primary', async () => {
    sysEnvMut.AI_GOOGLE_API_KEY = undefined;
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(openRouterTextSse('primary-ok-without-google-key'), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })) as unknown as typeof fetch;

    const stream = LLM.streamText({
      id: 'mis-2404-lazy-fallback-client',
      model: 'openrouter:gemini-2.5-flash?fallback=google:gemini-2.5-flash',
      instructions: statelessInstructions({ id: 'mis-2404-lazy-fallback-client', text: 'Reply.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });

    let text = '';
    for await (const chunk of stream.textStream) {
      text += chunk;
    }
    await stream.usage;
    expect(text).toBe('primary-ok-without-google-key');
  });
});

describe('normalizeAbortReason', () => {
  it('passes through existing Error and DOMException instances unchanged', () => {
    const err = new Error('custom abort');
    const domErr = new DOMException('user_barge_in', 'AbortError');
    expect(normalizeAbortReason(err)).toBe(err);
    expect(normalizeAbortReason(domErr)).toBe(domErr);
  });

  it('wraps non-empty strings into DOMException(AbortError) with the original message', () => {
    const normalized = normalizeAbortReason('user_barge_in');
    expect(normalized).toBeInstanceOf(DOMException);
    expect(normalized.name).toBe('AbortError');
    expect(normalized.message).toBe('user_barge_in');
  });

  it.each([
    ['empty string', ''],
    ['number', 42],
    ['plain object', { reason: 'cancel' }],
    ['undefined', undefined],
  ])('falls back to default AbortError message for %s', (_label, reason) => {
    const normalized = normalizeAbortReason(reason);
    expect(normalized).toBeInstanceOf(DOMException);
    expect(normalized.name).toBe('AbortError');
    expect(normalized.message).toBe('The operation was aborted.');
  });
});
