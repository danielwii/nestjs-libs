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
import { LLM, VERTEX_TIER_HEADER } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
sysEnvMut.AI_GOOGLE_VERTEX_API_KEY ??= 'test-vertex-key';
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

    async function drain(stream: AsyncIterable<unknown>): Promise<void> {
      for await (const _part of stream) {
        // only the emitted request matters
      }
    }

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
