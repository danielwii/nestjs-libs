/**
 * LLM `ai` namespace integration tests.
 *
 * These tests mock the shared ApiFetcher so they verify the request boundary
 * without calling external providers.
 */

import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';

import { statelessInstructions } from './index';
import { extractProviderServiceTier, LLM, VERTEX_TIER_HEADER } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { stepCountIs, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
sysEnvMut.AI_GOOGLE_VERTEX_API_KEY ??= 'test-vertex-key';
sysEnvMut.AI_GOOGLE_API_KEY ??= 'test-google-key';
let savedBedrockApiKey: string | undefined;

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: string | undefined;
}

let capturedRequests: CapturedRequest[] = [];
let responseStatuses: number[] = [];
let streamResponse: string | undefined;
let scriptedResponses: Response[] = [];
const originalFetch = ApiFetcher.fetch;

beforeEach(() => {
  savedBedrockApiKey = sysEnvMut.AI_BEDROCK_API_KEY;
  sysEnvMut.AI_BEDROCK_API_KEY = 'test-bedrock-key';
  capturedRequests = [];
  responseStatuses = [400];
  streamResponse = undefined;
  scriptedResponses = [];
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    capturedRequests.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });

    const scripted = scriptedResponses.shift();
    if (scripted) return scripted;

    if (streamResponse !== undefined) {
      return new Response(streamResponse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }

    const status = responseStatuses.shift() ?? 400;
    return new Response(JSON.stringify({ error: { code: 400, message: 'mock-fetch' } }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  resetLLMClients();
});

afterEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  if (savedBedrockApiKey === undefined) delete sysEnvMut.AI_BEDROCK_API_KEY;
  else sysEnvMut.AI_BEDROCK_API_KEY = savedBedrockApiKey;
  resetLLMClients();
});

async function callIgnoringError(fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    const res = fn();
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      await res;
    }
  } catch {
    // mock fetch returns 400; tests only assert the emitted request.
  }
}

async function drain(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _part of stream) {
    // consume so the provider request and the end callbacks run
  }
}

function firstJsonBody(): Record<string, unknown> {
  expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
  const body = capturedRequests[0]?.body;
  expect(body).toBeDefined();
  return JSON.parse(body!) as Record<string, unknown>;
}

function jsonBody(index: number): unknown {
  return JSON.parse(capturedRequests[index]?.body ?? 'null');
}

const SIMPLE_MESSAGE = [{ role: 'user' as const, content: 'test' }];
const TEST_INSTRUCTIONS = statelessInstructions({ id: 'ai-options-test', text: 'You are a test assistant.' });
const lookupTool = tool({
  description: 'Lookup a city',
  inputSchema: z.object({ city: z.string() }),
  execute: async ({ city }) => ({ city }),
});

function openRouterToolStream(): string {
  const chunks = [
    {
      id: 'chatcmpl-stop-when',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call-stop-when',
                type: 'function',
                function: { name: 'lookup', arguments: '' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-stop-when',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"Taipei"}' } }] },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-stop-when',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    },
  ];

  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
}

describe('LLM ai namespace', () => {
  it('passes the canonical stopWhen condition to AI SDK execution', async () => {
    streamResponse = openRouterToolStream();
    let stopChecks = 0;

    const stream = LLM.streamText({
      id: 'ai-stop-when',
      model: 'openrouter:grok-4.3',
      instructions: TEST_INSTRUCTIONS,
      messages: SIMPLE_MESSAGE,
      maxRetries: 0,
      ai: {
        tools: { lookup: lookupTool },
        stopWhen: () => {
          stopChecks += 1;
          return true;
        },
      },
    });

    for await (const _chunk of stream.textStream) {
      // consume the provider stream so AI SDK evaluates the stop condition
    }

    expect(stopChecks).toBe(1);
  });

  it('generateText passes ai.tools and ai.toolChoice to AI SDK', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-generateText-tools',
        model: 'openrouter:grok-4.3',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          tools: { lookup: lookupTool },
          toolChoice: { type: 'tool', toolName: 'lookup' },
        },
      }),
    );

    const body = firstJsonBody();
    expect(body.tools).toBeArray();
    expect(JSON.stringify(body.tools)).toContain('lookup');
    expect(JSON.stringify(body.tool_choice)).toContain('lookup');
  });

  it('streamText passes ai.tools and ai.toolChoice to AI SDK', async () => {
    await callIgnoringError(async () => {
      const stream = LLM.streamText({
        id: 'ai-streamText-tools',
        model: 'openrouter:grok-4.3',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          tools: { lookup: lookupTool },
          toolChoice: { type: 'tool', toolName: 'lookup' },
        },
      });

      for await (const _chunk of stream.textStream) {
        // consume stream to trigger fetch
      }
    });

    const body = firstJsonBody();
    expect(body.tools).toBeArray();
    expect(JSON.stringify(body.tools)).toContain('lookup');
    expect(JSON.stringify(body.tool_choice)).toContain('lookup');
  });

  it('prepareStep.llm.model is translated through LLM model routing and ignores step-level tier headers', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-prepareStep-llm-model',
        model: 'openrouter:grok-4.3',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({
            llm: { model: 'vertex:gemini-2.5-flash?vertex.tier=priority' },
          }),
        },
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const first = capturedRequests[0]!;
    expect(first.url).toContain('aiplatform.googleapis.com');
    expect(first.headers.get(VERTEX_TIER_HEADER)).toBeNull();
  });

  it('prepareStep.llm without model keeps the current fallback attempt model', async () => {
    responseStatuses = [500, 400];

    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-prepareStep-fallback-attempt',
        model: 'openrouter:grok-4.3?fallback=vertex:gemini-2.5-flash',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({
            llm: { thinking: 'low' },
          }),
        },
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(2);
    expect(capturedRequests[0]!.url).toContain('openrouter.ai');
    expect(capturedRequests[1]!.url).toContain('aiplatform.googleapis.com');
  });

  it('model spec openrouter.routing=bedrock emits Bedrock-only provider routing', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-openrouter-routing-bedrock',
        model: 'openrouter:claude-sonnet-4.5?openrouter.routing=bedrock',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    const body = firstJsonBody();
    expect(body.provider).toEqual({
      only: ['amazon-bedrock'],
      allow_fallbacks: false,
    });
  });

  it('call-level openrouter provider routing overrides model spec routing', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-openrouter-routing-call-override',
        model: 'openrouter:claude-sonnet-4.5?openrouter.routing=latency',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        openrouter: {
          provider: {
            only: ['amazon-bedrock'],
            allowFallbacks: false,
          },
        },
      }),
    );

    const body = firstJsonBody();
    expect(body.provider).toEqual({
      only: ['amazon-bedrock'],
      allow_fallbacks: false,
    });
  });

  it('call-level openrouter.provider.sort emits OpenRouter provider.sort', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-openrouter-provider-sort',
        model: 'openrouter:claude-sonnet-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        openrouter: { provider: { sort: 'latency' } },
      }),
    );

    const body = firstJsonBody();
    expect(body.provider).toEqual({ sort: 'latency' });
  });

  it('prepareStep.llm.openrouter overrides current OpenRouter routing', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-prepareStep-openrouter-routing',
        model: 'openrouter:claude-sonnet-4.5?openrouter.routing=latency',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({
            llm: {
              openrouter: {
                provider: {
                  only: ['amazon-bedrock'],
                  allowFallbacks: false,
                },
              },
            },
          }),
        },
      }),
    );

    const body = firstJsonBody();
    const provider = body.provider as Record<string, unknown>;
    expect(provider.only).toEqual(['amazon-bedrock']);
    expect(provider.allow_fallbacks).toBe(false);
  });

  it('sends reasoning effort=none and json_schema response_format for deepseek-v4.1-flash-1017:nitro?reason=none', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'ai-deepseek-v41-flash-nitro-text',
        model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro?reason=none',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    const textBody = firstJsonBody();
    expect(textBody.model).toBe('deepseek/deepseek-v4.1-flash-1017:nitro');
    expect(textBody.reasoning).toEqual({ enabled: false, effort: 'none' });

    capturedRequests = [];
    await callIgnoringError(() =>
      LLM.generateObject({
        id: 'ai-deepseek-v41-flash-nitro-object',
        model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro?reason=none',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        schema: z.object({ ok: z.boolean() }),
        maxRetries: 0,
      }),
    );

    const objectBody = firstJsonBody();
    expect(objectBody.model).toBe('deepseek/deepseek-v4.1-flash-1017:nitro');
    expect(objectBody.reasoning).toEqual({ enabled: false, effort: 'none' });
    expect((objectBody.response_format as Record<string, unknown> | undefined)?.type).toBe('json_schema');
  });

  describe('prepareStep replaces providerOptions cleanly (no deep-merge contradictions)', () => {
    it('generateText: OpenRouter multi-step thinking none -> low keeps step 0 disabled and drops enabled:false on step 1', async () => {
      scriptedResponses = [
        Response.json({
          id: 'chatcmpl-step-0',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call-step-0', type: 'function', function: { name: 'lookup', arguments: '{"city":"Taipei"}' } },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
        }),
        Response.json({
          id: 'chatcmpl-step-1',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Taipei done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
        }),
      ];

      const result = await LLM.generateText({
        id: 'ai-step-openrouter-none-to-low',
        model: 'openrouter:grok-4.3',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        thinking: 'none',
        maxRetries: 0,
        ai: {
          tools: { lookup: lookupTool },
          stopWhen: ({ steps }) => steps.length >= 2,
          prepareStep: ({ stepNumber }) => (stepNumber === 0 ? undefined : { llm: { thinking: 'low' } }),
        },
      });
      expect(result.text).toBe('Taipei done');

      expect(capturedRequests).toHaveLength(2);
      expect(jsonBody(0)).toHaveProperty('reasoning', { enabled: false, effort: 'none' });
      expect(jsonBody(1)).toHaveProperty('reasoning', { effort: 'low' });
    });

    it('generateObject: OpenRouter thinking none -> low drops enabled:false', async () => {
      await callIgnoringError(() =>
        LLM.generateObject({
          id: 'ai-step-object-openrouter-none-to-low',
          model: 'openrouter:grok-4.3',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          schema: z.object({ ok: z.boolean() }),
          thinking: 'none',
          maxRetries: 0,
          ai: {
            prepareStep: () => ({ llm: { thinking: 'low' } }),
          },
        }),
      );

      const body = firstJsonBody();
      expect(body.reasoning).toEqual({ effort: 'low' });
    });

    it('generateText: Bedrock low -> none drops stale budgetTokens', async () => {
      let capturedStepProviderOptions: unknown;
      await callIgnoringError(() =>
        LLM.generateText({
          id: 'ai-step-bedrock-low-to-none',
          model: 'bedrock:claude-haiku-4.5',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          thinking: 'low',
          maxRetries: 0,
          ai: {
            onStepStart: (event) => {
              capturedStepProviderOptions = event.providerOptions;
            },
            prepareStep: () => ({ llm: { thinking: 'none' } }),
          },
        }),
      );

      expect(capturedStepProviderOptions).toEqual({
        bedrock: { reasoningConfig: { type: 'disabled' } },
      });
      const body = firstJsonBody();
      expect(body.additionalModelRequestFields).toEqual({ thinking: { type: 'disabled' } });
    });

    it('generateText: Vertex budget-zero -> level model drops stale thinkingBudget', async () => {
      await callIgnoringError(() =>
        LLM.generateText({
          id: 'ai-step-vertex-budget-to-level',
          model: 'vertex:gemini-2.5-flash',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          thinking: 'none',
          maxRetries: 0,
          ai: {
            prepareStep: () => ({
              llm: { model: 'vertex:gemini-3.5-flash', thinking: 'low' },
            }),
          },
        }),
      );

      const body = firstJsonBody();
      expect(body).toHaveProperty('generationConfig.thinkingConfig', { thinkingLevel: 'low' });
    });

    it('streamText: OpenRouter thinking none -> low drops enabled:false', async () => {
      await callIgnoringError(async () => {
        const stream = LLM.streamText({
          id: 'ai-step-stream-openrouter-none-to-low',
          model: 'openrouter:grok-4.3',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          thinking: 'none',
          maxRetries: 0,
          ai: {
            prepareStep: () => ({ llm: { thinking: 'low' } }),
          },
        });
        for await (const _chunk of stream.textStream) {
          // consume stream to trigger fetch
        }
      });

      const body = firstJsonBody();
      expect(body.reasoning).toEqual({ effort: 'low' });
    });

    it('streamObject: OpenRouter thinking none -> low drops enabled:false', async () => {
      await callIgnoringError(async () => {
        const stream = LLM.streamObject({
          id: 'ai-step-stream-object-openrouter-none-to-low',
          model: 'openrouter:grok-4.3',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          schema: z.object({ ok: z.boolean() }),
          thinking: 'none',
          maxRetries: 0,
          ai: {
            prepareStep: () => ({ llm: { thinking: 'low' } }),
          },
        });
        for await (const _chunk of stream.textStream) {
          // consume stream to trigger fetch
        }
      });

      const body = firstJsonBody();
      expect(body.reasoning).toEqual({ effort: 'low' });
    });

    it('streamText: Bedrock ?reason=low -> none drops stale budgetTokens', async () => {
      let capturedStepProviderOptions: unknown;
      await callIgnoringError(async () => {
        const stream = LLM.streamText({
          id: 'ai-step-stream-text-bedrock-low-to-none',
          model: 'bedrock:claude-haiku-4.5?reason=low',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          maxRetries: 0,
          ai: {
            onStepStart: (event) => {
              capturedStepProviderOptions = event.providerOptions;
            },
            prepareStep: () => ({ llm: { thinking: 'none' } }),
          },
        });
        for await (const _chunk of stream.textStream) {
          // consume stream to trigger fetch
        }
      });

      expect(capturedStepProviderOptions).toEqual({
        bedrock: { reasoningConfig: { type: 'disabled' } },
      });
      const body = firstJsonBody();
      expect(body.additionalModelRequestFields).toEqual({ thinking: { type: 'disabled' } });
      expect(JSON.stringify(body)).not.toContain('budget_tokens');
    });

    it('streamObject: Bedrock ?reason=low -> none drops stale budgetTokens', async () => {
      let capturedStepProviderOptions: unknown;
      await callIgnoringError(async () => {
        const stream = LLM.streamObject({
          id: 'ai-step-stream-object-bedrock-low-to-none',
          model: 'bedrock:claude-haiku-4.5?reason=low',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          schema: z.object({ ok: z.boolean() }),
          maxRetries: 0,
          ai: {
            onStepStart: (event) => {
              capturedStepProviderOptions = event.providerOptions;
            },
            prepareStep: () => ({ llm: { thinking: 'none' } }),
          },
        });
        for await (const _chunk of stream.textStream) {
          // consume stream to trigger fetch
        }
      });

      expect(capturedStepProviderOptions).toEqual({
        bedrock: { reasoningConfig: { type: 'disabled' } },
      });
      const body = firstJsonBody();
      expect(body.additionalModelRequestFields).toEqual({ thinking: { type: 'disabled' } });
      expect(JSON.stringify(body)).not.toContain('budget_tokens');
    });
  });

  describe('prepareStep keeps the attempt providerOptions on every entry point', () => {
    const schema = z.object({ ok: z.boolean() });
    type EntryParams = Pick<
      Parameters<typeof LLM.generateText>[0],
      'id' | 'model' | 'instructions' | 'messages' | 'thinking' | 'maxRetries' | 'ai'
    >;

    const streamingEntryPoints: [string, (params: EntryParams) => Promise<unknown>][] = [
      ['streamText', (params) => drain(LLM.streamText(params).textStream)],
      ['streamObject', (params) => drain(LLM.streamObject({ ...params, schema }).textStream)],
    ];
    const entryPoints: typeof streamingEntryPoints = [
      ['generateObject', (params) => LLM.generateObject({ ...params, schema })],
      ['generateText', (params) => LLM.generateText(params)],
      ...streamingEntryPoints,
    ];

    function entryParams(model: EntryParams['model'], ai: EntryParams['ai']): EntryParams {
      return {
        id: 'ai-step-entry-points',
        model,
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        thinking: 'none',
        maxRetries: 0,
        ai,
      };
    }

    describe.each(entryPoints)('%s', (_name, run) => {
      it('keeps the default reasoning without prepareStep', async () => {
        await callIgnoringError(() => run(entryParams('openrouter:grok-4.3', undefined)));

        expect(firstJsonBody()).toHaveProperty('reasoning', { enabled: false, effort: 'none' });
      });

      it('keeps the Bedrock service tier without prepareStep', async () => {
        await callIgnoringError(() =>
          run(entryParams('bedrock:claude-sonnet-4.5?bedrock.serviceTier=flex', undefined)),
        );

        expect(firstJsonBody()).toHaveProperty('serviceTier', { type: 'flex' });
      });

      it('takes the Bedrock service tier from the model a step switches to', async () => {
        await callIgnoringError(() =>
          run(
            entryParams('bedrock:claude-sonnet-4.5?bedrock.serviceTier=flex', {
              prepareStep: () => ({ llm: { model: 'bedrock:claude-sonnet-4.5?bedrock.serviceTier=priority' } }),
            }),
          ),
        );

        expect(firstJsonBody()).toHaveProperty('serviceTier', { type: 'priority' });
      });

      it('keeps the default reasoning when prepareStep returns nothing', async () => {
        await callIgnoringError(() => run(entryParams('openrouter:grok-4.3', { prepareStep: () => undefined })));

        expect(firstJsonBody()).toHaveProperty('reasoning', { enabled: false, effort: 'none' });
      });

      it('keeps the default reasoning when prepareStep returns a non-llm patch', async () => {
        await callIgnoringError(() =>
          run(entryParams('openrouter:grok-4.3', { prepareStep: () => ({ messages: SIMPLE_MESSAGE }) })),
        );

        expect(firstJsonBody()).toHaveProperty('reasoning', { enabled: false, effort: 'none' });
      });

      it('keeps the Bedrock service tier when a step only overrides thinking', async () => {
        await callIgnoringError(() =>
          run(
            entryParams('bedrock:claude-sonnet-4.5?bedrock.serviceTier=flex', {
              prepareStep: () => ({ llm: { thinking: 'low' } }),
            }),
          ),
        );

        expect(firstJsonBody()).toHaveProperty('serviceTier', { type: 'flex' });
      });
    });

    it.each(streamingEntryPoints)('%s: each fallback candidate sends its own reasoning options', async (_name, run) => {
      responseStatuses = [502, 400];

      await callIgnoringError(() =>
        run(entryParams('openrouter:grok-4.3?fallback=vertex:gemini-2.5-flash', { prepareStep: () => undefined })),
      );

      expect(capturedRequests).toHaveLength(2);
      expect(jsonBody(0)).toHaveProperty('reasoning', { enabled: false, effort: 'none' });
      expect(jsonBody(1)).toHaveProperty('generationConfig.thinkingConfig', { thinkingBudget: 0 });
    });
  });
});

describe('google.serviceTier on the wire and in the end-of-call log', () => {
  const FLEX = 'google:gemini-3.8-flash?google.serviceTier=flex' as const;
  const schema = z.object({ ok: z.boolean() });
  const base = { id: 'google-tier', instructions: TEST_INSTRUCTIONS, messages: SIMPLE_MESSAGE, maxRetries: 0 };
  let lines: string[] = [];

  beforeEach(async () => {
    lines = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void lines.push(record.message.join('')) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
    });
  });
  afterEach(async () => {
    await resetLogTape();
  });

  function geminiBody(serviceTier?: string): string {
    return JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: 1_000_000,
        candidatesTokenCount: 1_000_000,
        totalTokenCount: 2_000_000,
        ...(serviceTier && { serviceTier }),
      },
    });
  }

  function jsonResponse(body: string, headers: Record<string, string> = {}): Response {
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json', ...headers } });
  }

  const endLine = () => lines.find((line) => line.includes('[LLM:end]')) ?? '';
  const notHonored = () => lines.filter((line) => line.includes('[LLM:tier-not-honored]'));

  it.each([
    ['generateText', () => LLM.generateText({ ...base, model: FLEX })],
    ['generateObject', () => LLM.generateObject({ ...base, model: FLEX, schema })],
    ['generateObjectViaTool', () => LLM.generateObjectViaTool({ ...base, model: FLEX, schema })],
    ['streamText', () => drain(LLM.streamText({ ...base, model: FLEX }).textStream)],
    ['streamObject', () => drain(LLM.streamObject({ ...base, model: FLEX, schema }).textStream)],
    ['streamObjectViaTool', () => drain(LLM.streamObjectViaTool({ ...base, model: FLEX, schema }))],
    [
      'stream fallback chain',
      () => drain(LLM.streamText({ ...base, model: `${FLEX}&fallback=openrouter:gemini-3.8-flash` }).textStream),
    ],
  ] as const)('%s sends the requested tier', async (_name, run: () => Promise<unknown>) => {
    await callIgnoringError(run);

    expect(firstJsonBody()).toHaveProperty('serviceTier', 'flex');
  });

  it('keeps the thinking config next to the tier', async () => {
    await callIgnoringError(() => LLM.generateText({ ...base, model: `${FLEX}&reason=low` }));

    expect(firstJsonBody()).toHaveProperty('serviceTier', 'flex');
    expect(firstJsonBody()).toHaveProperty('generationConfig.thinkingConfig.thinkingLevel', 'low');
  });

  const entryPoints: [string, (ai: Parameters<typeof LLM.generateText>[0]['ai']) => Promise<unknown>][] = [
    ['generateText', (ai) => LLM.generateText({ ...base, model: FLEX, ai })],
    ['generateObject', (ai) => LLM.generateObject({ ...base, model: FLEX, schema, ai })],
    ['streamText', (ai) => drain(LLM.streamText({ ...base, model: FLEX, ai }).textStream)],
    ['streamObject', (ai) => drain(LLM.streamObject({ ...base, model: FLEX, schema, ai }).textStream)],
  ];

  describe.each(entryPoints)('%s with prepareStep', (_name, run) => {
    it.each([
      ['another model with its own tier', { model: 'google:gemini-3.8-flash?google.serviceTier=priority' }, 'priority'],
      ['only a thinking override', { thinking: 'low' }, 'flex'],
    ] as const)('naming %s sends that tier', async (_case, llm, expected) => {
      await callIgnoringError(() => run({ prepareStep: () => ({ llm }) }));

      expect(firstJsonBody()).toHaveProperty('serviceTier', expected);
    });
  });

  const answer = { text: '{"ok":true}' };
  const toolAnswer = { functionCall: { name: 'extract', args: { ok: true } } };

  it.each([
    ['generateObject', answer, false, () => LLM.generateObject({ ...base, model: FLEX, schema })],
    ['generateObjectViaTool', toolAnswer, false, () => LLM.generateObjectViaTool({ ...base, model: FLEX, schema })],
    ['streamText', answer, true, () => drain(LLM.streamText({ ...base, model: FLEX }).textStream)],
    ['streamObject', answer, true, () => drain(LLM.streamObject({ ...base, model: FLEX, schema }).textStream)],
    ['streamObjectViaTool', toolAnswer, true, () => drain(LLM.streamObjectViaTool({ ...base, model: FLEX, schema }))],
  ] as const)(
    '%s logs the requested and the served tier',
    async (_name, part, streaming, run: () => Promise<unknown>) => {
      const body = JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 1_000_000,
          candidatesTokenCount: 1_000_000,
          totalTokenCount: 2_000_000,
          serviceTier: 'priority',
        },
      });
      if (streaming) streamResponse = `data: ${body}\n\n`;
      else scriptedResponses = [jsonResponse(body)];

      await run();

      expect(endLine()).toContain(', googleServiceTier=flex, actualServiceTier=priority');
      expect(endLine()).toContain('cost=$16.200000(est)');
    },
  );

  const openRouterCompletion = JSON.stringify({
    id: 'or-1',
    model: 'google/gemini-3.8-flash',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const openRouterStream = `data: ${JSON.stringify({
    id: 'or-1',
    model: 'google/gemini-3.8-flash',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })}\n\ndata: [DONE]\n\n`;
  const withFallback: Parameters<typeof LLM.generateText>[0] = {
    ...base,
    model: `${FLEX}&fallback=openrouter:gemini-3.8-flash`,
  };

  it.each([
    [503, 'generateText', openRouterCompletion, () => LLM.generateText(withFallback)],
    [429, 'generateText', openRouterCompletion, () => LLM.generateText(withFallback)],
    [503, 'streamText', openRouterStream, () => drain(LLM.streamText(withFallback).textStream)],
  ] as const)('drops the tier when a %p sends %s to an OpenRouter fallback', async (status, _name, reply, run) => {
    scriptedResponses = [
      new Response(JSON.stringify({ error: { code: status, message: 'busy' } }), { status }),
      jsonResponse(reply, reply === openRouterStream ? { 'content-type': 'text/event-stream' } : {}),
    ];

    await run();

    expect(capturedRequests).toHaveLength(2);
    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
    expect(jsonBody(1)).not.toHaveProperty('serviceTier');
    expect(jsonBody(1)).not.toHaveProperty('service_tier');
    expect(endLine()).toContain('model=openrouter:gemini-3.8-flash');
    expect(endLine()).not.toContain('googleServiceTier');
    expect(lines.filter((line) => line.includes('options requested for non-'))).toEqual([]);
  });

  it.each([
    ['usageMetadata agrees', 'flex', {}, 'flex', 'cost=$4.500000(est)', 0],
    ['usageMetadata differs', 'standard', {}, 'standard', 'cost=$9.000000(est)', 1],
    ['the header agrees', undefined, { 'x-gemini-service-tier': 'flex' }, 'flex', 'cost=$4.500000(est)', 0],
    ['the header differs', undefined, { 'x-gemini-service-tier': 'priority' }, 'priority', 'cost=$16.200000(est)', 1],
    ['nothing is reported', undefined, {}, undefined, 'cost=$4.500000(est)', 0],
    ['the report is upper case', 'FLEX', {}, 'FLEX', 'cost=$4.500000(est)', 0],
  ] as const)('prices by the tier actually served when %s', async (_name, inBody, headers, actual, cost, warnings) => {
    scriptedResponses = [jsonResponse(geminiBody(inBody), headers)];

    const result = await LLM.generateText({ ...base, model: FLEX });

    expect(result.usage.serviceTier).toBe(actual);
    expect(endLine()).toContain(', googleServiceTier=flex');
    expect(endLine()).toContain(cost);
    if (actual) expect(endLine()).toContain(`, actualServiceTier=${actual}`);
    else expect(endLine()).not.toContain('actualServiceTier');
    expect(notHonored()).toHaveLength(warnings);
    if (warnings) expect(notHonored()[0]).toContain(`requested=flex, actual=${actual}`);
  });

  function usageBody(part: object, tokens: number, serviceTier?: string): string {
    return JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: tokens,
        candidatesTokenCount: tokens,
        totalTokenCount: tokens * 2,
        ...(serviceTier && { serviceTier }),
      },
    });
  }

  const PRIORITY = 'google:gemini-3.8-flash?google.serviceTier=priority';
  const lookupCall = { functionCall: { name: 'lookup', args: { city: 'x' } } };

  it.each(['flex', 'FLEX'])('prices a reported %s tier when none was asked for', async (served) => {
    scriptedResponses = [jsonResponse(usageBody({ text: 'ok' }, 1000, served))];

    const result = await LLM.generateText({ ...base, model: 'google:gemini-3.8-flash' });

    expect(result.usage.serviceTier).toBe(served);
    expect(endLine()).toContain(`, actualServiceTier=${served}`);
    expect(endLine()).toContain('cost=$0.004500(est)');
    expect(endLine()).not.toContain('googleServiceTier=');
    expect(notHonored()).toEqual([]);
  });

  it.each([
    ['both tiers are honored', 'flex', 'flex,priority', 'cost=$0.020700(est)', 0],
    ['the first step is not honored', 'standard', 'standard,priority', 'cost=$0.025200(est)', 1],
  ] as const)('prices each step by its own tier when %s', async (_name, first, actual, cost, warnings) => {
    scriptedResponses = [
      jsonResponse(usageBody(lookupCall, 1000, first)),
      jsonResponse(usageBody({ text: 'ok' }, 1000, 'priority')),
    ];

    await LLM.generateText({
      ...base,
      model: FLEX,
      ai: {
        tools: { lookup: lookupTool },
        stopWhen: stepCountIs(2),
        prepareStep: ({ stepNumber }) => (stepNumber === 1 ? { llm: { model: PRIORITY } } : undefined),
      },
    });

    expect(endLine()).toContain(`, googleServiceTier=flex,priority, actualServiceTier=${actual},`);
    expect(endLine()).toContain(cost);
    expect(notHonored()).toHaveLength(warnings);
    if (warnings) expect(notHonored()[0]).toContain('requested=flex, actual=standard');
  });

  it('adds the reported cost of an OpenRouter step to the estimate of a Google step', async () => {
    scriptedResponses = [
      jsonResponse(
        JSON.stringify({
          id: 'or-1',
          model: 'google/gemini-3.8-flash',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"city":"x"}' } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000, cost: 0.5 },
        }),
      ),
      jsonResponse(usageBody({ text: 'ok' }, 1000)),
    ];

    await LLM.generateText({
      ...base,
      model: FLEX,
      ai: {
        tools: { lookup: lookupTool },
        stopWhen: stepCountIs(2),
        prepareStep: ({ stepNumber }) =>
          stepNumber === 0 ? { llm: { model: 'openrouter:gemini-3.8-flash' } } : undefined,
      },
    });

    expect(endLine()).toContain('model=google:gemini-3.8-flash,');
    expect(endLine()).toContain('cost=$0.504500(est)');
  });

  it.each([
    ['generateText', (params: Parameters<typeof LLM.generateText>[0]) => LLM.generateText(params)],
    ['generateObject', (params: Parameters<typeof LLM.generateText>[0]) => LLM.generateObject({ ...params, schema })],
  ] as const)('%s reports the tier a step switched to', async (_name, run) => {
    for (const served of ['priority', undefined]) {
      lines = [];
      scriptedResponses = [jsonResponse(usageBody(answer, 1_000_000, served))];

      await run({ ...base, model: FLEX, ai: { prepareStep: () => ({ llm: { model: PRIORITY } }) } });

      expect(endLine()).toContain(', googleServiceTier=priority');
      expect(endLine()).toContain('cost=$16.200000(est)');
      expect(notHonored()).toEqual([]);
    }
  });

  it.each([
    ['streamText', (params: Parameters<typeof LLM.streamText>[0]) => drain(LLM.streamText(params).textStream)],
    [
      'streamObject',
      (params: Parameters<typeof LLM.streamText>[0]) => drain(LLM.streamObject({ ...params, schema }).textStream),
    ],
  ] as const)('%s logs the model and tier a step switched to', async (_name, run) => {
    streamResponse = `data: ${usageBody(answer, 1_000_000, 'priority')}\n\n`;

    await run({ ...base, model: FLEX, ai: { prepareStep: () => ({ llm: { model: PRIORITY } }) } });

    expect(endLine()).toContain(', googleServiceTier=priority, actualServiceTier=priority');
    expect(endLine()).toContain('cost=$16.200000(est)');
    expect(notHonored()).toEqual([]);

    lines = [];
    streamResponse = openRouterStream.replace('"content":"ok"', '"content":"{\\"ok\\":true}"');

    await run({ ...base, model: FLEX, ai: { prepareStep: () => ({ llm: { model: 'openrouter:gemini-3.8-flash' } }) } });

    expect(endLine()).toContain('model=openrouter:gemini-3.8-flash,');
    expect(endLine()).not.toContain('googleServiceTier');
  });

  it('logs and prices the Bedrock tier of a finished call', async () => {
    scriptedResponses = [
      jsonResponse(
        JSON.stringify({
          output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
          stopReason: 'end_turn',
          usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 },
        }),
      ),
    ];

    await LLM.generateText({ ...base, model: 'bedrock:claude-sonnet-4.5?bedrock.serviceTier=flex' });

    expect(endLine()).toContain(', bedrockServiceTier=flex,');
    expect(endLine()).toContain('cost=$9.000000(est)');
  });

  it('sends the thinking config when no tier is asked for', async () => {
    await callIgnoringError(() => LLM.generateText({ ...base, model: 'google:gemini-3.8-flash?reason=low' }));

    expect(firstJsonBody()).toHaveProperty('generationConfig.thinkingConfig.thinkingLevel', 'low');
    expect(firstJsonBody()).not.toHaveProperty('serviceTier');
  });

  it('keeps a tier reported by header alone', async () => {
    const body = JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    });
    scriptedResponses = [jsonResponse(body, { 'x-gemini-service-tier': 'flex' })];

    const result = await LLM.generateText({ ...base, model: FLEX });

    expect(result.usage.serviceTier).toBe('flex');
  });

  it.each([
    ['generateText', openRouterCompletion, (params: typeof withFallback) => LLM.generateText(params)],
    [
      'generateObject',
      openRouterCompletion.replace('"content":"ok"', '"content":"{\\"ok\\":true}"'),
      (params: typeof withFallback) => LLM.generateObject({ ...params, schema }),
    ],
  ] as const)('%s keeps the primary tier away from a fallback that runs prepareStep', async (_name, reply, run) => {
    scriptedResponses = [
      new Response(JSON.stringify({ error: { code: 503, message: 'busy' } }), { status: 503 }),
      jsonResponse(reply),
    ];

    await run({ ...withFallback, ai: { prepareStep: () => ({ llm: { thinking: 'low' } }) } });

    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
    expect(jsonBody(1)).not.toHaveProperty('serviceTier');
    expect(lines.filter((line) => line.includes('options requested for non-'))).toEqual([]);
  });

  it('reports the served tier of a streamed call', async () => {
    streamResponse = `data: ${geminiBody('standard')}\n\n`;

    await drain(LLM.streamText({ ...base, model: FLEX }).textStream);

    expect(endLine()).toContain(', googleServiceTier=flex, actualServiceTier=standard');
    expect(endLine()).toContain('cost=$9.000000(est)');
    expect(notHonored()).toHaveLength(1);
  });
});

describe('extractProviderServiceTier', () => {
  const step = (google: Record<string, string | null | Record<string, string>>) => ({ providerMetadata: { google } });

  it('takes the last step that reports a tier', () => {
    expect(extractProviderServiceTier([step({ serviceTier: 'flex' }), step({ serviceTier: 'standard' })])).toBe(
      'standard',
    );
    expect(extractProviderServiceTier([step({ serviceTier: 'flex' }), {}, step({ serviceTier: null })])).toBe('flex');
  });

  it.each(['serviceTier', 'service_tier'])('falls back to usageMetadata.%s', (key) => {
    expect(extractProviderServiceTier([step({ serviceTier: null, usageMetadata: { [key]: 'flex' } })])).toBe('flex');
  });

  it('reports nothing for an empty value or another provider', () => {
    expect(extractProviderServiceTier([step({ serviceTier: '' })])).toBeUndefined();
    expect(extractProviderServiceTier([{ providerMetadata: { vertex: { serviceTier: 'flex' } } }])).toBeUndefined();
  });
});
