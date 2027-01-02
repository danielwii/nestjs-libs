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
import { EventStreamCodec } from '@smithy/eventstream-codec';
import { fromUtf8, toUtf8 } from '@smithy/util-utf8';
import { stepCountIs, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
sysEnvMut.AI_GOOGLE_VERTEX_API_KEY ??= 'test-vertex-key';
let savedGoogleApiKey: string | undefined;
let savedBedrockApiKey: string | undefined;
let savedVertexProject: string | undefined;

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
  savedGoogleApiKey = sysEnvMut.AI_GOOGLE_API_KEY;
  sysEnvMut.AI_GOOGLE_API_KEY ??= 'test-google-key';
  savedBedrockApiKey = sysEnvMut.AI_BEDROCK_API_KEY;
  sysEnvMut.AI_BEDROCK_API_KEY = 'test-bedrock-key';
  savedVertexProject = sysEnvMut.GOOGLE_VERTEX_PROJECT;
  sysEnvMut.GOOGLE_VERTEX_PROJECT ??= 'test-project';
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
  if (savedGoogleApiKey === undefined) delete sysEnvMut.AI_GOOGLE_API_KEY;
  else sysEnvMut.AI_GOOGLE_API_KEY = savedGoogleApiKey;
  if (savedVertexProject === undefined) delete sysEnvMut.GOOGLE_VERTEX_PROJECT;
  else sysEnvMut.GOOGLE_VERTEX_PROJECT = savedVertexProject;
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

interface GeminiReply {
  part?: object;
  input?: number;
  output?: number;
  serviceTier?: string;
  trafficType?: string;
  /** Sent verbatim, for replies that report only part of the counts. */
  usageMetadata?: object;
}

/** Google AI Studio and Vertex share this response shape. Without token counts the reply carries no usage at all. */
function geminiReply({
  part = { text: 'ok' },
  input,
  output,
  serviceTier,
  trafficType,
  usageMetadata,
}: GeminiReply = {}): string {
  return JSON.stringify({
    candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP' }],
    ...(input !== undefined &&
      output !== undefined && {
        usageMetadata: {
          promptTokenCount: input,
          candidatesTokenCount: output,
          totalTokenCount: input + output,
          ...(serviceTier && { serviceTier }),
          ...(trafficType && { trafficType }),
        },
      }),
    ...(usageMetadata && { usageMetadata }),
  });
}

function jsonResponse(body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'application/json', ...headers } });
}

/** The `key=value` fields of a log line, so assertions do not depend on the wording around them. */
function logFields(line: string): Record<string, string> {
  return Object.fromEntries(
    Array.from(line.matchAll(/(\w+)=((?:[^,\s]|,(?!\s))+)/g), ([, key, value]) => [key!, value!]),
  );
}

function sseResponse(...data: string[]): Response {
  return new Response(data.map((chunk) => `data: ${chunk}\n\n`).join(''), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function bedrockStream(usage: object): Response {
  const codec = new EventStreamCodec(toUtf8, fromUtf8);
  const events = [
    ['messageStart', { role: 'assistant' }],
    ['contentBlockDelta', { contentBlockIndex: 0, delta: { text: 'ok' } }],
    ['messageStop', { stopReason: 'end_turn' }],
    ['metadata', { usage }],
  ] as const;
  const frames = events.map(([type, payload]) =>
    codec.encode({
      headers: {
        ':message-type': { type: 'string', value: 'event' },
        ':event-type': { type: 'string', value: type },
      },
      body: fromUtf8(JSON.stringify(payload)),
    }),
  );
  return new Response(new Blob(frames), {
    status: 200,
    headers: { 'content-type': 'application/vnd.amazon.eventstream' },
  });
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
  let warnings: string[] = [];
  const warningLines = () => warnings;

  beforeEach(async () => {
    lines = [];
    warnings = [];
    await configure({
      reset: true,
      sinks: {
        memory: (record) => {
          lines.push(record.message.join(''));
          if (record.level === 'warning') warnings.push(record.message.join(''));
        },
      },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
    });
  });
  afterEach(async () => {
    await resetLogTape();
  });

  const geminiBody = (serviceTier?: string): string => geminiReply({ input: 10_000, output: 10_000, serviceTier });

  const endLine = () => lines.find((line) => line.includes('[LLM:end]')) ?? '';
  const notHonored = () => lines.filter((line) => line.includes('[LLM:tier-not-honored]')).map(logFields);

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
      const body = geminiReply({ part, input: 10_000, output: 10_000, serviceTier: 'priority' });
      scriptedResponses = [streaming ? sseResponse(body) : jsonResponse(body)];

      await run();

      expect(endLine()).toContain(', googleServiceTier=flex, actualServiceTier=priority');
      expect(endLine()).toContain('cost=$0.162000(est)');
    },
  );

  const openRouterCompletion = JSON.stringify({
    id: 'or-1',
    model: 'google/gemini-3.8-flash',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const openRouterChunk = JSON.stringify({
    id: 'or-1',
    model: 'google/gemini-3.8-flash',
    choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  const openRouterStream = () => sseResponse(openRouterChunk, '[DONE]');
  const withFallback: Parameters<typeof LLM.generateText>[0] = {
    ...base,
    model: `${FLEX}&fallback=openrouter:gemini-3.8-flash`,
  };

  it.each([
    [503, 'generateText', () => jsonResponse(openRouterCompletion), () => LLM.generateText(withFallback)],
    [429, 'generateText', () => jsonResponse(openRouterCompletion), () => LLM.generateText(withFallback)],
    [503, 'streamText', openRouterStream, () => drain(LLM.streamText(withFallback).textStream)],
  ] as const)('drops the tier when a %p sends %s to an OpenRouter fallback', async (status, _name, reply, run) => {
    scriptedResponses = [
      new Response(JSON.stringify({ error: { code: status, message: 'busy' } }), { status }),
      reply(),
    ];

    await run();

    expect(capturedRequests).toHaveLength(2);
    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
    expect(jsonBody(1)).not.toHaveProperty('serviceTier');
    expect(jsonBody(1)).not.toHaveProperty('service_tier');
    expect(endLine()).toContain('model=openrouter:gemini-3.8-flash');
    expect(endLine()).not.toContain('googleServiceTier');
    expect(warningLines().filter((line) => line.startsWith('[buildProviderOptions]'))).toEqual([]);
  });

  it.each([
    ['usageMetadata agrees', 'flex', {}, 'flex', 'cost=$0.045000(est)', 0],
    ['usageMetadata differs', 'standard', {}, 'standard', 'cost=$0.090000(est)', 1],
    ['the header agrees', undefined, { 'x-gemini-service-tier': 'flex' }, 'flex', 'cost=$0.045000(est)', 0],
    ['the header differs', undefined, { 'x-gemini-service-tier': 'priority' }, 'priority', 'cost=$0.162000(est)', 1],
    ['nothing is reported', undefined, {}, undefined, 'cost=$0.045000(est)', 0],
    ['the report is upper case', 'FLEX', {}, 'FLEX', 'cost=$0.045000(est)', 0],
  ] as const)('prices by the tier actually served when %s', async (_name, inBody, headers, actual, cost, warnings) => {
    scriptedResponses = [jsonResponse(geminiBody(inBody), headers)];

    const result = await LLM.generateText({ ...base, model: FLEX });

    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
    expect(result.usage.serviceTier).toBe(actual);
    expect(endLine()).toContain(', googleServiceTier=flex');
    expect(endLine()).toContain(cost);
    if (actual) expect(endLine()).toContain(`, actualServiceTier=${actual}`);
    else expect(endLine()).not.toContain('actualServiceTier');
    expect(notHonored()).toHaveLength(warnings);
    if (warnings) expect(notHonored()[0]).toMatchObject({ requested: 'flex', actual, step: '0' });
  });

  const usageBody = (part: object, tokens: number, serviceTier?: string): string =>
    geminiReply({ part, input: tokens, output: tokens, serviceTier });

  const PRIORITY = 'google:gemini-3.8-flash?google.serviceTier=priority';
  const lookupCall = { functionCall: { name: 'lookup', args: { city: 'x' } } };

  it.each(['flex', 'FLEX'])('prices a reported %s tier when none was asked for', async (served) => {
    scriptedResponses = [jsonResponse(usageBody({ text: 'ok' }, 1000, served))];

    const result = await LLM.generateText({ ...base, model: 'google:gemini-3.8-flash' });

    expect(firstJsonBody()).not.toHaveProperty('serviceTier');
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

    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
    expect(jsonBody(1)).toHaveProperty('serviceTier', 'priority');
    expect(endLine()).toContain(`, googleServiceTier=flex,priority, actualServiceTier=${actual},`);
    expect(endLine()).toContain(cost);
    expect(notHonored()).toHaveLength(warnings);
    if (warnings) expect(notHonored()[0]).toMatchObject({ requested: 'flex', actual: 'standard', step: '0' });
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

    expect(capturedRequests.map(({ url }) => url.includes('openrouter'))).toEqual([true, false]);
    expect(endLine()).toContain('model=google:gemini-3.8-flash,');
    expect(endLine()).toContain('cost=$0.504500(est)');
  });

  it.each([
    ['generateText', (params: Parameters<typeof LLM.generateText>[0]) => LLM.generateText(params)],
    ['generateObject', (params: Parameters<typeof LLM.generateText>[0]) => LLM.generateObject({ ...params, schema })],
  ] as const)('%s reports the tier a step switched to', async (_name, run) => {
    for (const served of ['priority', undefined]) {
      lines = [];
      scriptedResponses = [jsonResponse(usageBody(answer, 10_000, served))];

      await run({ ...base, model: FLEX, ai: { prepareStep: () => ({ llm: { model: PRIORITY } }) } });

      expect(jsonBody(capturedRequests.length - 1)).toHaveProperty('serviceTier', 'priority');
      expect(endLine()).toContain(', googleServiceTier=priority');
      expect(endLine()).toContain('cost=$0.162000(est)');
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
    scriptedResponses = [sseResponse(usageBody(answer, 10_000, 'priority'))];

    await run({ ...base, model: FLEX, ai: { prepareStep: () => ({ llm: { model: PRIORITY } }) } });

    expect(endLine()).toContain(', googleServiceTier=priority, actualServiceTier=priority');
    expect(endLine()).toContain('cost=$0.162000(est)');
    expect(notHonored()).toEqual([]);

    lines = [];
    scriptedResponses = [
      sseResponse(openRouterChunk.replace('"content":"ok"', '"content":"{\\"ok\\":true}"'), '[DONE]'),
    ];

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

    expect(firstJsonBody()).toHaveProperty('serviceTier', { type: 'flex' });
    expect(endLine()).toContain(', bedrockServiceTier=flex,');
    expect(endLine()).toContain('cost=$9.000000(est)');
  });

  it('sends the thinking config when no tier is asked for', async () => {
    await callIgnoringError(() => LLM.generateText({ ...base, model: 'google:gemini-3.8-flash?reason=low' }));

    expect(firstJsonBody()).toHaveProperty('generationConfig.thinkingConfig.thinkingLevel', 'low');
    expect(firstJsonBody()).not.toHaveProperty('serviceTier');
  });

  it('keeps a tier reported by header alone', async () => {
    const body = geminiReply();
    scriptedResponses = [jsonResponse(body, { 'x-gemini-service-tier': 'flex' })];

    const result = await LLM.generateText({ ...base, model: FLEX });

    expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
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
    expect(warningLines().filter((line) => line.startsWith('[buildProviderOptions]'))).toEqual([]);
  });

  it('reports the served tier of a streamed call', async () => {
    scriptedResponses = [sseResponse(geminiBody('standard'))];

    await drain(LLM.streamText({ ...base, model: FLEX }).textStream);

    expect(endLine()).toContain(', googleServiceTier=flex, actualServiceTier=standard');
    expect(endLine()).toContain('cost=$0.090000(est)');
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

describe('[LLM:end] attributes every step to what ran it', () => {
  const schema = z.object({ ok: z.boolean() });
  const base = { id: 'per-step', instructions: TEST_INSTRUCTIONS, messages: SIMPLE_MESSAGE, maxRetries: 0 };
  const FLEX_CHAIN = 'google:gemini-3.8-flash?google.serviceTier=flex&fallback=openrouter:gemini-3.8-flash' as const;
  const VERTEX = 'vertex:gemini-3.8-flash' as const;
  const lookup = { functionCall: { name: 'lookup', args: { city: 'x' } } };
  const tools = { tools: { lookup: lookupTool }, stopWhen: stepCountIs(2) };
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

  const endLine = () => lines.find((line) => line.includes('[LLM:end]')) ?? '';
  const endFields = () => logFields(endLine());
  const notHonored = () => lines.filter((line) => line.includes('[LLM:tier-not-honored]')).map(logFields);
  const providers = () =>
    capturedRequests.map(({ url }) =>
      ['generativelanguage', 'openrouter', 'aiplatform', 'bedrock'].find((name) => url.includes(name)),
    );
  const busy = () => new Response(JSON.stringify({ error: { code: 503, message: 'busy' } }), { status: 503 });

  const openRouterReply = (input: number, output: number, cost: number, content = '{"ok":true}') =>
    JSON.stringify({
      id: 'or-1',
      model: 'google/gemini-3.8-flash',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content },
          message: { role: 'assistant', content },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, cost },
    });

  const entryPoints = [
    ['streamText', (params: Parameters<typeof LLM.streamText>[0]) => drain(LLM.streamText(params).textStream)],
    [
      'streamObject',
      (params: Parameters<typeof LLM.streamText>[0]) => drain(LLM.streamObject({ ...params, schema }).textStream),
    ],
  ] as const;

  describe.each(entryPoints)('%s with a fallback chain', (_name, run) => {
    it.each([
      ['downgraded, no prepareStep', 2000, 'standard', '$0.516500(est)', 1, undefined],
      ['downgraded, prepareStep keeps the model', 2000, 'standard', '$0.516500(est)', 1, () => undefined],
      ['honored', 1000, 'flex', '$0.504500(est)', 0, undefined],
    ] as const)('keeps the first step on Google Flex: %s', async (_case, output, served, cost, misses, prepareStep) => {
      scriptedResponses = [
        sseResponse(geminiReply({ part: lookup, input: 1000, output, serviceTier: served })),
        busy(),
        sseResponse(openRouterReply(3000, 500, 0.5)),
      ];

      await run({ ...base, model: FLEX_CHAIN, ai: { ...tools, ...(prepareStep && { prepareStep }) } });

      expect(providers()).toEqual(['generativelanguage', 'generativelanguage', 'openrouter']);
      expect(jsonBody(0)).toHaveProperty('serviceTier', 'flex');
      expect(jsonBody(1)).toHaveProperty('serviceTier', 'flex');
      expect(jsonBody(2)).not.toHaveProperty('serviceTier');
      expect(jsonBody(2)).not.toHaveProperty('service_tier');
      expect(endLine()).toContain(`, googleServiceTier=flex, actualServiceTier=${served},`);
      expect(endLine()).toContain(`(in=4000, out=${output + 500})`);
      expect(endLine()).toContain(`cost=${cost}`);
      expect(notHonored()).toHaveLength(misses);
      if (misses) expect(notHonored()[0]).toMatchObject({ step: '0', requested: 'flex', actual: 'standard' });
    });
  });

  it('keeps a prepareStep override on its step and lets the next one fall back', async () => {
    scriptedResponses = [
      sseResponse(geminiReply({ part: lookup, input: 2000, output: 1000, serviceTier: 'priority' })),
      busy(),
      sseResponse(openRouterReply(500, 500, 0.25)),
    ];

    await drain(
      LLM.streamText({
        ...base,
        model: FLEX_CHAIN,
        ai: {
          ...tools,
          prepareStep: ({ stepNumber }) =>
            stepNumber === 0 ? { llm: { model: 'google:gemini-3.5-flash?google.serviceTier=priority' } } : undefined,
        },
      }).textStream,
    );

    expect(providers()).toEqual(['generativelanguage', 'generativelanguage', 'openrouter']);
    expect(endLine()).toContain(', googleServiceTier=priority, actualServiceTier=priority,');
    expect(endLine()).toContain('cost=$0.271600(est)');
  });

  // Different token counts and different price tables: swapping either between the steps changes the total.
  it('prices each step by its own usage, model and tier', async () => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 2000, serviceTier: 'flex' })),
      jsonResponse(geminiReply({ input: 3000, output: 500, serviceTier: 'priority' })),
    ];

    await LLM.generateText({
      ...base,
      model: 'google:gemini-3.8-flash?google.serviceTier=flex',
      ai: {
        ...tools,
        prepareStep: ({ stepNumber }) =>
          stepNumber === 1 ? { llm: { model: 'google:gemini-3.5-flash?google.serviceTier=priority' } } : undefined,
      },
    });

    expect(capturedRequests.map(({ url }) => url.match(/models\/([^:]+)/)?.[1])).toEqual([
      'gemini-3.8-flash',
      'gemini-3.5-flash',
    ]);
    expect(endLine()).toContain('cost=$0.024450(est)');
  });

  const sentVertexHeaders = () =>
    capturedRequests.map(({ headers }) => [
      headers.get('X-Vertex-AI-LLM-Shared-Request-Type'),
      headers.get('X-Vertex-AI-LLM-Request-Type'),
    ]);

  it('checks the Vertex tier of every step', async () => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 1000, trafficType: 'ON_DEMAND' })),
      jsonResponse(geminiReply({ input: 1000, output: 1000, trafficType: 'ON_DEMAND_PRIORITY' })),
    ];

    await LLM.generateText({ ...base, model: `${VERTEX}?vertex.tier=priority`, ai: tools });

    expect(sentVertexHeaders()).toEqual([
      ['priority', null],
      ['priority', null],
    ]);
    expect(endFields()).toMatchObject({ vertexTier: 'priority', trafficType: 'ON_DEMAND,ON_DEMAND_PRIORITY' });
    expect(endLine()).not.toContain('vertexRequestType=');
    expect(notHonored()).toEqual([
      expect.objectContaining({
        step: '0',
        requested: 'priority',
        expected: 'ON_DEMAND_PRIORITY',
        actual: 'ON_DEMAND',
      }),
    ]);
  });

  // 1000 in and 2000 out on gemini-3.8-flash: $0.0165 standard, $0.00825 Flex, $0.0297 Priority.
  describe.each([VERTEX, 'vertex-global:gemini-3.8-flash'] as const)('%s tier pricing', (model) => {
    it.each([
      ['Flex served as asked', 'flex', 'ON_DEMAND_FLEX', '0.008250', 0],
      ['Priority served as asked', 'priority', 'ON_DEMAND_PRIORITY', '0.029700', 0],
      ['a lower-case reply', 'flex', 'on_demand_flex', '0.008250', 0],
      // Without an asked tier the price can only come from reading the reply.
      ['a lower-case reply unasked', undefined, 'on_demand_priority', '0.029700', 0],
      ['Flex downgraded', 'flex', 'ON_DEMAND', '0.016500', 1],
      ['Priority downgraded', 'priority', 'ON_DEMAND', '0.016500', 1],
      ['Flex served unasked', undefined, 'ON_DEMAND_FLEX', '0.008250', 0],
      ['Priority served unasked', undefined, 'ON_DEMAND_PRIORITY', '0.029700', 0],
      ['Flex with no reply', 'flex', undefined, '0.008250', 0],
      ['Priority with no reply', 'priority', undefined, '0.029700', 0],
      ['Flex with an unknown reply', 'flex', 'SOMETHING_NEW', '0.008250', 1],
    ] as const)('prices %s', async (_case, tier, trafficType, cost, misses) => {
      scriptedResponses = [jsonResponse(geminiReply({ input: 1000, output: 2000, trafficType }))];

      await LLM.generateText({ ...base, model: tier ? `${model}?vertex.tier=${tier}` : model });

      expect(sentVertexHeaders()).toEqual([[tier ?? null, null]]);
      expect(endLine()).toContain(`cost=$${cost}(est)`);
      expect(notHonored()).toHaveLength(misses);
    });
  });

  // Different token counts per step: swapping them, or giving both steps one tier, changes the total.
  it('prices each Vertex step by the tier that served it', async () => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 2000, trafficType: 'ON_DEMAND' })),
      jsonResponse(geminiReply({ input: 3000, output: 500, trafficType: 'ON_DEMAND_PRIORITY' })),
    ];

    await LLM.generateText({ ...base, model: `${VERTEX}?vertex.tier=priority`, ai: tools });

    expect(sentVertexHeaders()).toEqual([
      ['priority', null],
      ['priority', null],
    ]);
    expect(endLine()).toContain('cost=$0.031350(est)');
  });

  it.each(['ON_DEMAND_FLEX', undefined])(
    'keeps a streamed Vertex Flex step at Flex price after a fallback (reply: %s)',
    async (trafficType) => {
      scriptedResponses = [
        sseResponse(geminiReply({ part: lookup, input: 1000, output: 2000, trafficType })),
        busy(),
        sseResponse(openRouterReply(3000, 500, 0.5)),
      ];

      await drain(
        LLM.streamText({
          ...base,
          model: `${VERTEX}?vertex.tier=flex&fallback=openrouter:gemini-3.8-flash`,
          ai: tools,
        }).textStream,
      );

      expect(providers()).toEqual(['aiplatform', 'aiplatform', 'openrouter']);
      expect(sentVertexHeaders()).toEqual([
        ['flex', null],
        ['flex', null],
        [null, null],
      ]);
      expect(endLine()).toContain('cost=$0.508250(est)');
    },
  );

  it.each([
    [
      'both headers from the caller',
      VERTEX,
      { 'X-Vertex-AI-LLM-Shared-Request-Type': 'priority', 'X-Vertex-AI-LLM-Request-Type': 'shared' },
      ['priority', 'shared'],
      ['priority', 'shared'],
    ],
    [
      'only the request type',
      VERTEX,
      { 'X-Vertex-AI-LLM-Request-Type': 'shared' },
      [null, 'shared'],
      [undefined, 'shared'],
    ],
    [
      'a caller header the model spec overrides in another case',
      `${VERTEX}?vertex.tier=priority`,
      { 'x-vertex-ai-llm-shared-request-type': 'flex' },
      ['priority', null],
      ['priority', undefined],
    ],
  ] as const)('reports the Vertex headers sent with %s', async (_case, model, headers, sent, [tier, requestType]) => {
    scriptedResponses = [jsonResponse(geminiReply({ input: 1000, output: 1000 }))];

    await LLM.generateText({ ...base, model, ai: { headers: { ...headers, 'x-caller': 'kept' } } });

    expect(sentVertexHeaders()).toEqual([[...sent]]);
    expect(capturedRequests[0]?.headers.get('x-caller')).toBe('kept');
    expect(endFields().vertexTier).toBe(tier);
    expect(endFields().vertexRequestType).toBe(requestType);
  });

  const TIERED = `${VERTEX}?vertex.tier=priority` as const;
  const vertexParams: typeof base & {
    model: typeof TIERED;
    schema: typeof schema;
    ai?: Parameters<typeof LLM.generateText>[0]['ai'];
  } = { ...base, model: TIERED, schema };
  const answer = { text: '{"ok":true}' };
  const toolAnswer = { functionCall: { name: 'extract', args: { ok: true } } };
  const oneShot = (part: object) => jsonResponse(geminiReply({ part, input: 1, output: 1 }));
  const streamed = (part: object) => sseResponse(geminiReply({ part, input: 1, output: 1 }));

  it.each([
    ['generateText', () => oneShot(answer), () => LLM.generateText(vertexParams)],
    ['generateObject', () => oneShot(answer), () => LLM.generateObject(vertexParams)],
    ['generateObjectViaTool', () => oneShot(toolAnswer), () => LLM.generateObjectViaTool(vertexParams)],
    ['streamText', () => streamed(answer), () => drain(LLM.streamText(vertexParams).textStream)],
    ['streamObject', () => streamed(answer), () => drain(LLM.streamObject(vertexParams).textStream)],
    ['streamObjectViaTool', () => streamed(toolAnswer), () => drain(LLM.streamObjectViaTool(vertexParams))],
  ] as const)('%s logs the Vertex tier it sent', async (_name, reply, run: () => Promise<unknown>) => {
    scriptedResponses = [reply()];

    await run();

    expect(sentVertexHeaders()).toEqual([['priority', null]]);
    expect(endFields().vertexTier).toBe('priority');
  });

  it.each([
    ['generateText', () => oneShot(answer), (p: typeof vertexParams) => LLM.generateText(p)],
    ['generateObject', () => oneShot(answer), (p: typeof vertexParams) => LLM.generateObject(p)],
    ['streamText', () => streamed(answer), (p: typeof vertexParams) => drain(LLM.streamText(p).textStream)],
    ['streamObject', () => streamed(answer), (p: typeof vertexParams) => drain(LLM.streamObject(p).textStream)],
  ] as const)('%s keeps the Vertex tier on a step that prepareStep switches', async (_name, reply, run) => {
    scriptedResponses = [reply()];

    await run({ ...vertexParams, ai: { prepareStep: () => ({ llm: { thinking: 'low' } }) } });

    expect(sentVertexHeaders()).toEqual([['priority', null]]);
    expect(endFields().vertexTier).toBe('priority');
  });

  it('does not read Vertex headers for another provider', async () => {
    scriptedResponses = [jsonResponse(geminiReply({ input: 1000, output: 1000 }))];

    await LLM.generateText({
      ...base,
      model: 'google:gemini-3.8-flash',
      ai: { headers: { 'X-Vertex-AI-LLM-Shared-Request-Type': 'priority' } },
    });

    expect(endLine()).toContain('[LLM:end]');
    expect(endLine()).not.toContain('vertexTier=');
  });

  it.each([
    ['google:gemini-3.8-flash', { serviceTier: 'standard' }, 'actualServiceTier', 'standard'],
    [VERTEX, { trafficType: 'ON_DEMAND' }, 'trafficType', 'ON_DEMAND'],
  ] as const)('prints what %s reports when no tier was asked for', async (model, reply, field, value) => {
    scriptedResponses = [jsonResponse(geminiReply({ input: 1000, output: 1000, ...reply }))];

    await LLM.generateText({ ...base, model });

    expect(endFields()[field]).toBe(value);
    expect(endLine()).not.toContain('googleServiceTier=');
    expect(endLine()).not.toContain('vertexTier=');
    expect(notHonored()).toEqual([]);
  });

  it('settles the finished step of a broken stream and leaves the failed one unknown', async () => {
    scriptedResponses = [
      sseResponse(geminiReply({ part: lookup, input: 1000, output: 1000, serviceTier: 'standard' })),
      sseResponse(JSON.stringify({ error: { code: 500, message: 'broken', status: 'INTERNAL' } })),
    ];

    await drain(
      LLM.streamText({ ...base, model: 'google:gemini-3.8-flash?google.serviceTier=flex', ai: tools }).textStream,
    );

    expect(endLine()).toContain('tokens=unknown (known=2000, in=1000, out=1000, 1/2 steps)');
    expect(endLine()).toContain('cost=unknown (known=$0.009000, 1/2 steps)');
    expect(notHonored()).toEqual([expect.objectContaining({ step: '0' })]);
  });

  it.each([
    ['Google', 'google:gemini-3.8-flash?google.serviceTier=flex', { serviceTier: 'flex' }, { serviceTier: 'standard' }],
    ['Vertex', `${VERTEX}?vertex.tier=priority`, { trafficType: 'ON_DEMAND_PRIORITY' }, { trafficType: 'ON_DEMAND' }],
  ] as const)('names the %s step whose tier was not honoured', async (_name, model, honoured, downgraded) => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 1000, ...honoured })),
      jsonResponse(geminiReply({ input: 1000, output: 1000, ...downgraded })),
    ];

    await LLM.generateText({ ...base, model, ai: tools });

    expect(notHonored()).toEqual([expect.objectContaining({ step: '1' })]);
  });

  describe.each([
    ['generateText', jsonResponse, (model: 'google:gemini-3.8-flash') => LLM.generateText({ ...base, model })],
    [
      'streamText',
      sseResponse,
      (model: 'google:gemini-3.8-flash') => drain(LLM.streamText({ ...base, model }).textStream),
    ],
  ] as const)('%s with the counts Google actually sent', (_name, respond, run) => {
    const settle = async (usageMetadata: object) => {
      scriptedResponses = [respond(geminiReply({ usageMetadata }))];
      await run('google:gemini-3.8-flash');
    };

    it.each([
      ['only the served tier', { serviceTier: 'flex' }],
      ['no output count', { promptTokenCount: 1000, serviceTier: 'flex' }],
      ['no input count', { candidatesTokenCount: 10 }],
      ['a negative count', { promptTokenCount: -1, candidatesTokenCount: 10 }],
    ])('leaves a reply with %s unpriced', async (_case, usageMetadata) => {
      await settle(usageMetadata);

      expect(endLine()).toContain('tokens=unknown (in=?, out=?)');
      expect(endLine()).toContain(', cost=unknown');
      expect(endLine()).not.toContain('$');
    });

    it.each([
      [
        'explicit zeros',
        { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
        'in=0, out=0',
        '0.000000',
      ],
      ['reasoning output alone', { promptTokenCount: 1000, thoughtsTokenCount: 50 }, 'in=1000, out=50', '0.001875'],
      [
        'tool-use input',
        { promptTokenCount: 500, toolUsePromptTokenCount: 200, candidatesTokenCount: 300 },
        'in=700, out=300',
        '0.003300',
      ],
      [
        'cached input',
        { promptTokenCount: 1000, candidatesTokenCount: 1000, cachedContentTokenCount: 1000 },
        'in=1000, out=1000',
        '0.007650',
      ],
    ])('prices %s', async (_case, usageMetadata, counts, cost) => {
      await settle(usageMetadata);

      expect(endLine()).toContain(`(${counts})`);
      expect(endLine()).toContain(`cost=$${cost}(est)`);
    });
  });

  it('does not take filled-in zeros for Vertex counts either', async () => {
    scriptedResponses = [jsonResponse(geminiReply({ usageMetadata: { promptTokenCount: 1000 } }))];

    await LLM.generateText({ ...base, model: VERTEX });

    expect(endLine()).toContain(', cost=unknown');
  });

  it('keeps the known subtotal when a later step reports no output count', async () => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 1000 })),
      jsonResponse(geminiReply({ usageMetadata: { promptTokenCount: 1000 } })),
    ];

    await LLM.generateText({ ...base, model: 'google:gemini-3.8-flash', ai: tools });

    expect(endLine()).toContain('tokens=unknown (known=2000, in=1000, out=1000, 1/2 steps)');
    expect(endLine()).toContain('cost=unknown (known=$0.009000, 1/2 steps)');
  });

  const bedrockReply = (usage: object) =>
    jsonResponse(
      JSON.stringify({
        output: { message: { role: 'assistant', content: [{ text: 'ok' }] } },
        stopReason: 'end_turn',
        usage,
      }),
    );

  it('does not price a call without usage as zero', async () => {
    scriptedResponses = [jsonResponse(geminiReply())];

    await LLM.generateText({ ...base, model: 'google:gemini-3.8-flash' });

    expect(endLine()).toContain('tokens=unknown (in=?, out=?)');
    expect(endLine()).toContain(', cost=unknown');
    expect(endLine()).not.toContain('$');
  });

  it('keeps the known subtotal when a step runs on a tier without a price', async () => {
    scriptedResponses = [
      jsonResponse(geminiReply({ part: lookup, input: 1000, output: 1000 })),
      bedrockReply({ inputTokens: 500, outputTokens: 500, totalTokens: 1000 }),
    ];

    await LLM.generateText({
      ...base,
      model: 'google:gemini-3.8-flash',
      ai: {
        ...tools,
        prepareStep: ({ stepNumber }) =>
          stepNumber === 1 ? { llm: { model: 'bedrock:claude-sonnet-4.5?bedrock.serviceTier=reserved' } } : undefined,
      },
    });

    expect(endLine()).toContain('tokens=3000 (in=1500, out=1500)');
    expect(endLine()).toContain('cost=unknown (known=$0.009000, 1/2 steps)');
  });

  it('keeps a reported cost of zero', async () => {
    scriptedResponses = [jsonResponse(openRouterReply(1000, 1000, 0, 'ok'))];

    await LLM.generateText({ ...base, model: 'openrouter:gemini-3.8-flash' });

    expect(endLine()).toContain('cost=$0.000000(reported)');
  });

  const millionEach = { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 };

  it.each([
    ['flex', () => [bedrockStream(millionEach)], 'flex', '$9.000000(est)'],
    ['reserved', () => [bedrockStream(millionEach)], 'reserved', 'unknown'],
    ['flex', () => [busy(), sseResponse(openRouterReply(1000, 1000, 0.5, 'ok'))], undefined, '$0.500000(reported)'],
  ] as const)(
    'attributes a Bedrock %s primary with a fallback configured',
    async (requested, responses, logged, cost) => {
      scriptedResponses = responses();
      const fallsBack = scriptedResponses.length > 1;

      await drain(
        LLM.streamText({
          ...base,
          model: `bedrock:claude-sonnet-4.5?bedrock.serviceTier=${requested}&fallback=openrouter:gemini-3.8-flash`,
        }).textStream,
      );

      expect(providers()).toEqual(fallsBack ? ['bedrock', 'openrouter'] : ['bedrock']);
      expect(jsonBody(0)).toHaveProperty('serviceTier', { type: requested });
      if (fallsBack) expect(jsonBody(1)).not.toHaveProperty('serviceTier');
      expect(endFields().bedrockServiceTier).toBe(logged);
      expect(endLine()).toContain(`cost=${cost}`);
    },
  );

  describe.each(entryPoints)('%s step callbacks', (_name, run) => {
    it.each([
      ['both names', true, ['current']],
      ['the older name alone', false, ['older']],
    ] as const)('calls the caller with %s', async (_case, withCurrent, expected) => {
      scriptedResponses = [sseResponse(geminiReply({ part: { text: '{"ok":true}' }, input: 1, output: 1 }))];
      const called: string[] = [];

      await run({
        ...base,
        model: 'google:gemini-3.8-flash',
        ai: {
          ...(withCurrent && { onStepStart: () => void called.push('current') }),
          experimental_onStepStart: () => void called.push('older'),
        },
      });

      expect(called).toEqual([...expected]);
    });
  });
});
