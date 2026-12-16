import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { ApiFetcher } from '@app/utils/fetch';
import { PromptBuilder } from '@app/utils/prompt.xml';

import { embeddedNowInstructions, isCompiledInstructions, LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { stepCountIs, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { CompiledInstructions, LLMPrepareStepResult } from './index';
import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
sysEnvMut.AI_BEDROCK_API_KEY ??= 'test-bedrock-key';

const originalFetch = ApiFetcher.fetch;
let capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
let mockResponseMode: 'text' | 'object' | 'stream-text' | 'stream-tool' = 'text';
let mockResponder: ((requestIndex: number, body: Record<string, unknown>) => Response) | undefined;

function openRouterJson(content: string) {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test',
      object: 'chat.completion',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function openRouterTextStream(text: string): Response {
  const chunks = [
    {
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
    },
    {
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    },
  ];
  const sse = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function openRouterToolStream(argsJson: string): Response {
  const chunks = [
    {
      id: 'chatcmpl-tool-stream',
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
      id: 'chatcmpl-tool-stream',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        { index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: argsJson } }] }, finish_reason: null },
      ],
    },
    {
      id: 'chatcmpl-tool-stream',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    },
  ];
  const sse = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

beforeEach(() => {
  capturedRequests = [];
  mockResponseMode = 'text';
  mockResponder = undefined;
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const idx = capturedRequests.length;
    capturedRequests.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      body,
    });
    if (mockResponder) return mockResponder(idx, body);
    if (mockResponseMode === 'object') return openRouterJson('{"ok":true}');
    if (mockResponseMode === 'stream-text') return openRouterTextStream('{"ok":true}');
    if (mockResponseMode === 'stream-tool') return openRouterToolStream('{"ok":true}');
    return openRouterJson('ok');
  }) as typeof fetch;
  resetLLMClients();
});

afterEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  resetLLMClients();
});

describe('LLM CompiledInstructions & prepareStep guards (CALO-SPEC-113 T5)', () => {
  const schema = z.object({ ok: z.boolean() });
  const perTurn = PromptBuilder.from({
    id: 't5-per-turn',
    role: 'Assistant',
    objective: 'Verify per-turn-now guard',
  }).compile({ nowMode: 'per-turn-now' });
  const stateless = statelessInstructions({ id: 't5-stateless', text: 'System instructions.' });
  const embedded = embeddedNowInstructions({
    id: 't5-embedded',
    text: '<prompt><now timezone="UTC">2024-01-15 Monday 10:30 in the morning</now></prompt>',
  });

  const msgWithoutNow = [{ role: 'user' as const, content: 'hello' }];
  const msgWithNow = [
    { role: 'user' as const, content: '<now timezone="UTC">2024-01-15 Monday 10:30 in the morning</now>\nhello' },
  ];
  const msgWithMultimodalNow = [
    {
      role: 'user' as const,
      content: [{ type: 'text' as const, text: '<now timezone="UTC">2024-01-15 Monday 10:30</now>\nhi' }],
    },
  ];

  it('re-exports compiled instruction helpers from features/llm/clients/index.ts', () => {
    expect(isCompiledInstructions(stateless)).toBe(true);
    expect(isCompiledInstructions(embedded)).toBe(true);
    expect(isCompiledInstructions(perTurn)).toBe(true);
  });

  it('rejects forged non-string instructions across Promise APIs before sending requests and throws synchronously on streaming APIs before opening streams', async () => {
    const forged = { kind: 'stateless', id: 'forged', text: 'Spoofed' } as unknown as typeof stateless;
    const fakeSymbol = Symbol('nestjs-libs.compiledInstructions');
    const spoofedSymbol = {
      [fakeSymbol]: true,
      kind: 'built',
      nowMode: 'timeless',
      text: 'Spoofed symbol',
    } as unknown as typeof stateless;

    await expect(
      LLM.generateText({
        id: 't5-forged-gt',
        model: 'openrouter:grok-4.3',
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);

    const safeTextRes = await LLM.safeGenerateText({
      id: 't5-forged-sgt',
      model: 'openrouter:grok-4.3',
      instructions: spoofedSymbol,
      messages: msgWithoutNow,
    });
    expect(safeTextRes.isErr()).toBe(true);
    expect(safeTextRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);

    await expect(
      LLM.generateObject({
        id: 't5-forged-go',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);

    await expect(
      LLM.generateObjectViaTool({
        id: 't5-forged-got',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);

    // Synchronous pre-stream throw for streamText, streamObject, and streamObjectViaTool
    expect(() =>
      LLM.streamText({
        id: 't5-forged-st',
        model: 'openrouter:grok-4.3',
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(() =>
      LLM.streamObject({
        id: 't5-forged-so',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(() =>
      LLM.streamObjectViaTool({
        id: 't5-forged-sot',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: forged,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(capturedRequests).toHaveLength(0);
  });

  it('rejects per-turn-now without <now in messages across Promise APIs before sending requests and throws synchronously on streaming APIs before opening streams', async () => {
    await expect(
      LLM.generateText({
        id: 't5-missing-now-gt',
        model: 'openrouter:grok-4.3',
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).rejects.toThrow(/<now/);

    await expect(
      LLM.generateObject({
        id: 't5-missing-now-go',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).rejects.toThrow(/<now/);

    await expect(
      LLM.generateObjectViaTool({
        id: 't5-missing-now-got',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).rejects.toThrow(/<now/);

    expect(() =>
      LLM.streamText({
        id: 't5-missing-now-st',
        model: 'openrouter:grok-4.3',
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(() =>
      LLM.streamObject({
        id: 't5-missing-now-so',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(() =>
      LLM.streamObjectViaTool({
        id: 't5-missing-now-sot',
        model: 'openrouter:grok-4.3',
        schema,
        instructions: perTurn,
        messages: msgWithoutNow,
      }),
    ).toThrow(Oops.Panic);

    expect(capturedRequests).toHaveLength(0);
  });

  it('unwraps per-turn-now (string & multimodal text part) and streamObjectViaTool when <now is present', async () => {
    await LLM.generateText({
      id: 't5-per-turn-ok-str',
      model: 'openrouter:grok-4.3',
      instructions: perTurn,
      messages: msgWithNow,
      maxRetries: 0,
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body.messages)).toContain('Verify per-turn-now guard');

    capturedRequests = [];
    mockResponseMode = 'stream-tool';
    const gen = LLM.streamObjectViaTool({
      id: 't5-per-turn-ok-tool-stream',
      model: 'openrouter:grok-4.3',
      schema,
      instructions: perTurn,
      messages: msgWithMultimodalNow,
      maxRetries: 0,
    });
    const events = [];
    for await (const evt of gen) events.push(evt);
    expect(events.some((e) => e.type === 'complete')).toBe(true);
    expect(capturedRequests).toHaveLength(1);
  });

  it('wrapPrepareStep validates instructions BEFORE `if (!llm) return safe;`, strips runtime system/model/providerOptions, and checks safe.messages ?? options.messages', async () => {
    const forged = { kind: 'stateless', id: 'forged-step', text: 'bad' } as unknown as typeof stateless;

    // 1. No `llm` override + forged instructions -> throws Oops.Panic before sending step request
    await expect(
      LLM.generateText({
        id: 't5-step-forged-no-llm',
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithoutNow,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({ instructions: forged }),
        },
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);
    expect(capturedRequests).toHaveLength(0);

    // 2. No `llm` override + per-turn-now when safe.messages drops <now -> throws Oops.Panic even though options.messages had <now
    await expect(
      LLM.generateText({
        id: 't5-step-missing-now-override-msgs',
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithNow,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({
            instructions: perTurn,
            messages: msgWithoutNow,
          }),
        },
      }),
    ).rejects.toThrow(/<now/);
    expect(capturedRequests).toHaveLength(0);

    // 3. No `llm` override + per-turn-now with <now in options.messages (safe.messages omitted) -> passes, strips runtime `system`, and logs warning; fails when options.messages lacks <now>
    await expect(
      LLM.generateText({
        id: 't5-step-per-turn-options-missing-now',
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithoutNow,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({ instructions: perTurn }),
        },
      }),
    ).rejects.toThrow(/<now/);
    expect(capturedRequests).toHaveLength(0);

    const logRecords: LogRecord[] = [];
    await resetLogTape();
    await configure({
      sinks: { mem: (r) => void (r.category[0] !== 'logtape' && logRecords.push(r)) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: [] },
        { category: [], lowestLevel: 'warning', sinks: ['mem'] },
      ],
    });
    try {
      await LLM.generateText({
        id: 't5-step-strip-system-no-llm',
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithNow,
        maxRetries: 0,
        ai: {
          prepareStep: () =>
            ({
              system: 'EVIL_BYPASS_SYSTEM',
              model: 'evil:model',
              providerOptions: { evil: true },
              instructions: perTurn,
            }) as unknown as LLMPrepareStepResult,
        },
      });
    } finally {
      await resetLogTape();
    }
    expect(capturedRequests).toHaveLength(1);
    const bodyStr = JSON.stringify(capturedRequests[0]!.body);
    expect(bodyStr).not.toContain('EVIL_BYPASS_SYSTEM');
    expect(bodyStr).toContain('Verify per-turn-now guard');
    expect(
      logRecords.some((r) => r.message.join('').includes('raw model/providerOptions/system are managed by LLM')),
    ).toBe(true);

    // 4. With `llm` override + per-turn-now satisfied by safe.messages
    capturedRequests = [];
    await LLM.generateText({
      id: 't5-step-with-llm-and-safe-msgs',
      model: 'openrouter:grok-4.3',
      instructions: stateless,
      messages: msgWithoutNow,
      maxRetries: 0,
      ai: {
        prepareStep: () =>
          ({
            system: 'EVIL_BYPASS_SYSTEM_WITH_LLM',
            instructions: perTurn,
            messages: msgWithNow,
            llm: { thinking: 'none' },
          }) as unknown as LLMPrepareStepResult,
      },
    });
    expect(capturedRequests).toHaveLength(1);
    const body2Str = JSON.stringify(capturedRequests[0]!.body);
    expect(body2Str).not.toContain('EVIL_BYPASS_SYSTEM_WITH_LLM');
    expect(body2Str).toContain('Verify per-turn-now guard');
  });

  it('strips standalone reserved system/model/providerOptions keys in wrapPrepareStep even without prepareStep.instructions (S5a N2)', async () => {
    for (const withLlmOverride of [false, true]) {
      capturedRequests = [];
      await LLM.generateText({
        id: `s9-standalone-reserved-${withLlmOverride ? 'llm' : 'no-llm'}`,
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithoutNow,
        maxRetries: 0,
        ai: {
          prepareStep: () =>
            ({
              system: 'EVIL_STANDALONE_SYSTEM',
              model: 'evil:standalone-model',
              providerOptions: { openrouter: { provider: { sort: 'price' } } },
              ...(withLlmOverride ? { llm: { thinking: 'none' } } : {}),
            }) as unknown as LLMPrepareStepResult,
        },
      });
      expect(capturedRequests).toHaveLength(1);
      const bodyStr = JSON.stringify(capturedRequests[0]!.body);
      expect(bodyStr).not.toContain('EVIL_STANDALONE_SYSTEM');
      expect(bodyStr).not.toContain('evil:standalone-model');
      expect(bodyStr).not.toContain('"sort":"price"');
      expect(bodyStr).toContain('System instructions.');
    }
  });

  it('snapshots validated instructions synchronously on streamObjectViaTool before later parameter mutation (R1 N2)', async () => {
    mockResponseMode = 'stream-tool';
    const mutableParams = {
      id: 's9-stream-tool-snapshot',
      model: 'openrouter:grok-4.3' as const,
      schema,
      instructions: stateless as CompiledInstructions,
      messages: msgWithoutNow,
      maxRetries: 0,
    };
    const iterator = LLM.streamObjectViaTool(mutableParams);
    mutableParams.instructions = perTurn;

    const events = [];
    for await (const event of iterator) {
      events.push(event);
    }
    expect(events.some((e) => e.type === 'complete')).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    const bodyStr = JSON.stringify(capturedRequests[0]!.body);
    expect(bodyStr).toContain('System instructions.');
    expect(bodyStr).not.toContain('Verify per-turn-now guard');
  });

  it('rejects raw string and undefined instructions on BaseParams and raw string on prepareStep.instructions at runtime (S9 Clean Cut)', async () => {
    const rawString = 'Raw string instructions' as unknown as typeof stateless;
    const omitted = undefined as unknown as typeof stateless;

    for (const invalid of [rawString, omitted]) {
      await expect(
        LLM.generateText({
          id: 's9-invalid-gt',
          model: 'openrouter:grok-4.3',
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).rejects.toBeInstanceOf(Oops.Panic);

      const safeRes = await LLM.safeGenerateText({
        id: 's9-invalid-sgt',
        model: 'openrouter:grok-4.3',
        instructions: invalid,
        messages: msgWithoutNow,
        maxRetries: 0,
      });
      expect(safeRes.isErr()).toBe(true);
      expect(safeRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);

      await expect(
        LLM.generateObject({
          id: 's9-invalid-go',
          model: 'openrouter:grok-4.3',
          schema,
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).rejects.toBeInstanceOf(Oops.Panic);

      await expect(
        LLM.generateObjectViaTool({
          id: 's9-invalid-got',
          model: 'openrouter:grok-4.3',
          schema,
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).rejects.toBeInstanceOf(Oops.Panic);

      expect(() =>
        LLM.streamText({
          id: 's9-invalid-st',
          model: 'openrouter:grok-4.3',
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).toThrow(Oops.Panic);

      expect(() =>
        LLM.streamObject({
          id: 's9-invalid-so',
          model: 'openrouter:grok-4.3',
          schema,
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).toThrow(Oops.Panic);

      expect(() =>
        LLM.streamObjectViaTool({
          id: 's9-invalid-sot',
          model: 'openrouter:grok-4.3',
          schema,
          instructions: invalid,
          messages: msgWithoutNow,
          maxRetries: 0,
        }),
      ).toThrow(Oops.Panic);
    }

    await expect(
      LLM.generateText({
        id: 's9-invalid-step-string',
        model: 'openrouter:grok-4.3',
        instructions: stateless,
        messages: msgWithoutNow,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({ instructions: rawString }),
        },
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);

    expect(capturedRequests).toHaveLength(0);

    // Optional prepareStep.instructions: returning undefined keeps the initial CompiledInstructions (ADR-0100)
    await LLM.generateText({
      id: 's9-optional-step-undefined',
      model: 'openrouter:grok-4.3',
      instructions: stateless,
      messages: msgWithoutNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ instructions: undefined }),
      },
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body)).toContain('System instructions.');
  });

  it('checkBedrockServiceTierSupport passes statelessInstructions probe prompt in Bedrock system payload', async () => {
    const matrix = await LLM.checkBedrockServiceTierSupport({
      keys: ['bedrock:kimi-k2.5'],
      tiers: ['flex'],
    });
    expect(matrix).toHaveLength(1);
    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0]!.body.system).toBeDefined();
    expect(JSON.stringify(capturedRequests[0]!.body.system)).toContain('Reply with exactly: ok');
  });

  it('blocks prepareStep returning only { messages } without <now> when inheriting per-turn-now across generateText, streamObject, and streamText', async () => {
    const tomorrowMessages = [{ role: 'user' as const, content: 'tomorrow' }];

    // 1. generateText rejects before sending any provider request
    await expect(
      LLM.generateText({
        id: 't5-f1-inherit-gt',
        model: 'openrouter:grok-4.3',
        instructions: perTurn,
        messages: msgWithNow,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({ messages: tomorrowMessages }),
        },
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);
    expect(capturedRequests).toHaveLength(0);

    // 2. streamObject surfaces OopsError through the stream error channel before sending any provider request
    const objStreamErrors: unknown[] = [];
    const objStream = LLM.streamObject({
      id: 't5-f1-inherit-so',
      model: 'openrouter:grok-4.3',
      schema,
      instructions: perTurn,
      messages: msgWithNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ messages: tomorrowMessages }),
        onError: ({ error }) => {
          objStreamErrors.push(error);
        },
      },
    });
    const objStreamParts: Array<{ type: string; error?: unknown }> = [];
    for await (const part of objStream.stream) {
      objStreamParts.push(part as { type: string; error?: unknown });
    }
    await expect(objStream.output).rejects.toThrow();
    expect(
      objStreamErrors.some((err) => err instanceof Oops.Panic) ||
        objStreamParts.some((p) => p.type === 'error' && p.error instanceof Oops.Panic),
    ).toBe(true);
    expect(capturedRequests).toHaveLength(0);

    // 3. streamText surfaces OopsError through the stream error channel before sending any provider request
    const textStreamErrors: unknown[] = [];
    const textStream = LLM.streamText({
      id: 't5-f1-inherit-st',
      model: 'openrouter:grok-4.3',
      instructions: perTurn,
      messages: msgWithNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ messages: tomorrowMessages }),
        onError: ({ error }) => {
          textStreamErrors.push(error);
        },
      },
    });
    const textStreamParts: Array<{ type: string; error?: unknown }> = [];
    for await (const part of textStream.stream) {
      textStreamParts.push(part as { type: string; error?: unknown });
    }
    expect(
      textStreamErrors.some((err) => err instanceof Oops.Panic) ||
        textStreamParts.some((p) => p.type === 'error' && p.error instanceof Oops.Panic),
    ).toBe(true);
    expect(capturedRequests).toHaveLength(0);
  });

  it('blocks multi-step tool-call loop at step 1 when prepareStep strips <now> without instructions (with and without llm override)', async () => {
    const lookupTool = tool({
      description: 'Lookup value',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ q }),
    });
    const tomorrowMessages = [{ role: 'user' as const, content: 'tomorrow' }];
    const toolCallResponse = () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-tool-step',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call-step-0', type: 'function', function: { name: 'lookup', arguments: '{"q":"ok"}' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    for (const withLlmOverride of [false, true]) {
      capturedRequests = [];
      mockResponder = () => toolCallResponse();

      await expect(
        LLM.generateText({
          id: `t5-f1-multistep-${withLlmOverride ? 'llm' : 'no-llm'}`,
          model: 'openrouter:grok-4.3',
          instructions: perTurn,
          messages: msgWithNow,
          maxRetries: 0,
          ai: {
            tools: { lookup: lookupTool },
            stopWhen: stepCountIs(2),
            prepareStep: ({ stepNumber }) => {
              if (stepNumber === 1) {
                return withLlmOverride
                  ? { messages: tomorrowMessages, llm: { thinking: 'none' } }
                  : { messages: tomorrowMessages };
              }
              return undefined;
            },
          },
        }),
      ).rejects.toBeInstanceOf(Oops.Panic);

      // Step 0 dispatched, step 1 blocked before hitting provider
      expect(capturedRequests).toHaveLength(1);
    }
  });

  it('tracks dynamic per-turn-now state across steps (timeless -> per-turn-now -> stripped fails; per-turn-now -> timeless succeeds)', async () => {
    const timeless = PromptBuilder.from({
      id: 't5-timeless',
      role: 'Assistant',
      objective: 'Verify timeless transition',
    }).compile({ nowMode: 'timeless' });
    const lookupTool = tool({
      description: 'Lookup value',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ q }),
    });
    const tomorrowMessages = [{ role: 'user' as const, content: 'tomorrow' }];

    mockResponder = () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-transition',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call-t0', type: 'function', function: { name: 'lookup', arguments: '{"q":"ok"}' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    // 1. Dynamic transition: timeless -> step 0 switches to per-turn-now + <now> -> step 1 replaces messages without <now> -> blocked before step 1
    capturedRequests = [];
    await expect(
      LLM.generateText({
        id: 't5-f1-timeless-to-per-turn',
        model: 'openrouter:grok-4.3',
        instructions: timeless,
        messages: msgWithoutNow,
        maxRetries: 0,
        ai: {
          tools: { lookup: lookupTool },
          stopWhen: stepCountIs(2),
          prepareStep: ({ stepNumber }) => {
            if (stepNumber === 0) return { instructions: perTurn, messages: msgWithNow };
            return { messages: tomorrowMessages };
          },
        },
      }),
    ).rejects.toBeInstanceOf(Oops.Panic);
    expect(capturedRequests).toHaveLength(1);

    // 2. Legitimate transition: per-turn-now -> step 0 switches to timeless + messages without <now> -> allowed
    capturedRequests = [];
    mockResponder = undefined;
    await LLM.generateText({
      id: 't5-f1-per-turn-to-timeless',
      model: 'openrouter:grok-4.3',
      instructions: perTurn,
      messages: msgWithNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ instructions: timeless, messages: tomorrowMessages }),
      },
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body.messages)).toContain('Verify timeless transition');

    // 3. Legitimate transition: per-turn-now -> step 0 switches to statelessInstructions + messages without <now> -> allowed
    capturedRequests = [];
    await LLM.generateText({
      id: 't5-f1-per-turn-to-stateless',
      model: 'openrouter:grok-4.3',
      instructions: perTurn,
      messages: msgWithNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ instructions: stateless, messages: tomorrowMessages }),
      },
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body.messages)).toContain('System instructions.');
  });

  it('omits empty system instructions from outbound OpenRouter request while keeping non-empty cache_control', async () => {
    await LLM.generateText({
      id: 'i18n-translate-empty',
      model: 'openrouter:gemini-3-flash-preview',
      instructions: statelessInstructions({ id: 'i18n-translate', text: '' }),
      messages: [{ role: 'user', content: 'Hello' }],
      maxRetries: 0,
    });
    expect(capturedRequests).toHaveLength(1);
    const emptyMsgs = capturedRequests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(emptyMsgs.some((m) => m.role === 'system')).toBe(false);
    expect(emptyMsgs).toEqual([{ role: 'user', content: 'Hello' }]);

    capturedRequests = [];
    await LLM.generateText({
      id: 'i18n-translate-nonempty',
      model: 'openrouter:gemini-3-flash-preview',
      instructions: statelessInstructions({ id: 'i18n-translate', text: 'Translate.' }),
      messages: [{ role: 'user', content: 'Hello' }],
      maxRetries: 0,
    });
    expect(capturedRequests).toHaveLength(1);
    const nonEmptyMsgs = capturedRequests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(nonEmptyMsgs.some((m) => m.role === 'system')).toBe(true);
    expect(JSON.stringify(nonEmptyMsgs)).toContain('cache_control');
    expect(JSON.stringify(nonEmptyMsgs)).toContain('ephemeral');
  });

  it('clears inherited outer instructions when prepareStep explicitly returns empty statelessInstructions', async () => {
    const outer = statelessInstructions({ id: 'outer-system', text: 'Outer system.' });
    const cleared = statelessInstructions({ id: 'clear-step', text: '' });

    // Case 1: step 0 overrides non-empty outer instructions with empty statelessInstructions -> 0 system messages
    await LLM.generateText({
      id: 'prepare-step-clear-step0',
      model: 'openrouter:gemini-3-flash-preview',
      instructions: outer,
      messages: [{ role: 'user', content: 'Hello' }],
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ instructions: cleared }),
      },
    });
    expect(capturedRequests).toHaveLength(1);
    const step0ClearMsgs = capturedRequests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(step0ClearMsgs.some((m) => m.role === 'system')).toBe(false);
    expect(JSON.stringify(step0ClearMsgs)).not.toContain('Outer system.');

    // Case 2: multi-step tool loop — step 0 sends outer, step 1 explicitly clears, step 2 omits override -> stays cleared
    capturedRequests = [];
    const lookupTool = tool({
      description: 'Lookup value',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ q }),
    });
    mockResponder = (idx) => {
      if (idx < 2) {
        return new Response(
          JSON.stringify({
            id: `chatcmpl-clear-${idx}`,
            object: 'chat.completion',
            created: 0,
            model: 'fixture-model',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `call-${idx}`,
                      type: 'function',
                      function: { name: 'lookup', arguments: '{"q":"ok"}' },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return openRouterJson('done');
    };

    await LLM.generateText({
      id: 'prepare-step-clear-multistep',
      model: 'openrouter:gemini-3-flash-preview',
      instructions: outer,
      messages: [{ role: 'user', content: 'Hello' }],
      maxRetries: 0,
      ai: {
        tools: { lookup: lookupTool },
        stopWhen: stepCountIs(3),
        prepareStep: ({ stepNumber }) => {
          if (stepNumber === 1) return { instructions: cleared };
          return { instructions: undefined };
        },
      },
    });
    expect(capturedRequests).toHaveLength(3);
    const msgsStep0 = capturedRequests[0]!.body.messages as Array<{ role: string; content: unknown }>;
    const msgsStep1 = capturedRequests[1]!.body.messages as Array<{ role: string; content: unknown }>;
    const msgsStep2 = capturedRequests[2]!.body.messages as Array<{ role: string; content: unknown }>;
    expect(msgsStep0.some((m) => m.role === 'system')).toBe(true);
    expect(JSON.stringify(msgsStep0)).toContain('Outer system.');
    expect(msgsStep1.some((m) => m.role === 'system')).toBe(false);
    expect(JSON.stringify(msgsStep1)).not.toContain('Outer system.');
    expect(msgsStep2.some((m) => m.role === 'system')).toBe(false);
    expect(JSON.stringify(msgsStep2)).not.toContain('Outer system.');
  });
});
