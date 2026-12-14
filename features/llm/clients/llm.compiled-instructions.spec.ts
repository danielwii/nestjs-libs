import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { ApiFetcher } from '@app/utils/fetch';
import { PromptBuilder } from '@app/utils/prompt.xml';

import { embeddedNowInstructions, isCompiledInstructions, LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LLMPrepareStepResult } from './index';
import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
sysEnvMut.AI_BEDROCK_API_KEY ??= 'test-bedrock-key';

const originalFetch = ApiFetcher.fetch;
let capturedRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
let mockResponseMode: 'text' | 'object' | 'stream-text' | 'stream-tool' = 'text';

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
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    capturedRequests.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      body,
    });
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

  it('rejects forged non-string instructions across all entry points before opening stream or sending request', async () => {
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

  it('rejects per-turn-now without <now in messages across all entry points before opening stream or sending request', async () => {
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

    // 3. No `llm` override + per-turn-now with <now in options.messages + runtime `system` strip & warning log
    const logRecords: LogRecord[] = [];
    await resetLogTape();
    await configure({
      sinks: { mem: (r) => void (r.category[0] !== 'logtape' && logRecords.push(r)) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: [] },
        { category: [], lowestLevel: 'warning', sinks: ['mem'] },
      ],
    });
    const stepCompiled = statelessInstructions({ id: 't5-step-ok', text: 'Step-level compiled prompt.' });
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
              instructions: stepCompiled,
            }) as unknown as LLMPrepareStepResult,
        },
      });
    } finally {
      await resetLogTape();
    }
    expect(capturedRequests).toHaveLength(1);
    const bodyStr = JSON.stringify(capturedRequests[0]!.body);
    expect(bodyStr).not.toContain('EVIL_BYPASS_SYSTEM');
    expect(bodyStr).toContain('Step-level compiled prompt.');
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

  it('retains transitional S5a string compatibility on BaseParams.instructions and prepareStep.instructions', async () => {
    await LLM.generateText({
      id: 't5-transitional-string',
      model: 'openrouter:grok-4.3',
      instructions: 'Transitional top-level string',
      messages: msgWithoutNow,
      maxRetries: 0,
      ai: {
        prepareStep: () => ({ instructions: 'Transitional step string' }),
      },
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body)).toContain('Transitional step string');
  });

  it('checkBedrockServiceTierSupport passes statelessInstructions probe prompt', async () => {
    const matrix = await LLM.checkBedrockServiceTierSupport({
      keys: ['bedrock:kimi-k2.5'],
      tiers: ['flex'],
    });
    expect(matrix).toHaveLength(1);
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.stringify(capturedRequests[0]!.body)).toContain('Reply with exactly: ok');
  });
});
