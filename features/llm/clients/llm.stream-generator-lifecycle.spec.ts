import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';

import { statelessInstructions } from './index';
import { LLM } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { stepCountIs, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';

const originalFetch = ApiFetcher.fetch;

function openRouterToolStream(): string {
  const chunks = [
    {
      id: 'chatcmpl-fixture',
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
                id: 'call-fixture',
                type: 'function',
                function: { name: 'extract', arguments: '' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '{"value":"ok"}' } }],
          },
          finish_reason: null,
        },
      ],
    },
    {
      id: 'chatcmpl-fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    },
  ];

  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
}

function createTrackingAbortSignal(): { signal: AbortSignal; removed: () => number } {
  let removeCount = 0;
  const listeners = new Set<unknown>();
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener(type: string, listener: unknown) {
      if (type === 'abort') listeners.add(listener);
    },
    removeEventListener(type: string, listener: unknown) {
      if (type === 'abort' && listeners.delete(listener)) removeCount += 1;
    },
  } as unknown as AbortSignal;

  return { signal, removed: () => removeCount };
}

beforeEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
    new Response(openRouterToolStream(), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as unknown as typeof fetch;
  resetLLMClients();
});

afterEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  resetLLMClients();
});

it('forwards the SDK timeout once with the original call ID and completed tool step', async () => {
  const firstResponse = ApiFetcher.fetch;
  let calls = 0;
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (...args: Parameters<typeof firstResponse>) => {
    if (++calls === 1) return firstResponse(...args);
    return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  let callId: string | undefined;
  const aborts: unknown[] = [];
  const stream = LLM.streamText({
    id: 'sdk-timeout',
    model: 'openrouter:gemini-2.5-flash',
    instructions: statelessInstructions({ id: 'sdk-timeout', text: 'Extract value.' }),
    messages: [{ role: 'user', content: 'extract value' }],
    maxRetries: 0,
    ai: {
      timeout: 500,
      tools: { extract: tool({ inputSchema: z.object({ value: z.string() }), execute: (input) => input }) },
      stopWhen: stepCountIs(2),
      onStart: (event) => {
        callId = event.callId;
      },
      onAbort: (event) => {
        aborts.push(event);
      },
    },
  });
  for await (const _ of stream.stream) {
    // Drain until the SDK cancels the second step.
  }
  const [usage] = await Promise.allSettled([stream.usage]);
  expect(usage.status).toBe('rejected');
  expect(calls).toBe(2);
  expect(callId).toBeString();
  expect(aborts).toHaveLength(1);
  expect(aborts[0]).toMatchObject({ callId, steps: [{ toolCalls: [{ toolCallId: 'call-fixture' }] }] });
});

describe('LLM.streamObjectViaTool lifecycle', () => {
  it('removes the abort listener when the SDK rejects invalid parameters synchronously', async () => {
    const tracking = createTrackingAbortSignal();
    const iterator = LLM.streamObjectViaTool({
      id: 'invalid-tokens',
      model: 'openrouter:grok-4.3',
      schema: z.object({ value: z.string() }),
      instructions: statelessInstructions({ id: 'invalid-tokens', text: 'Extract value.' }),
      messages: [{ role: 'user', content: 'extract value' }],
      abortSignal: tracking.signal,
      maxOutputTokens: 0,
    });
    await expect(iterator.next()).rejects.toThrow(/maxOutputTokens/);
    expect(tracking.removed()).toBe(1);
  });

  it('removes the caller abort listener when the consumer returns early', async () => {
    const tracking = createTrackingAbortSignal();
    const iterator = LLM.streamObjectViaTool({
      id: 'generator-early-return',
      model: 'openrouter:grok-4.3',
      schema: z.object({ value: z.string() }),
      instructions: statelessInstructions({ id: 'generator-early-return', text: 'Extract value.' }),
      messages: [{ role: 'user', content: 'extract value' }],
      abortSignal: tracking.signal,
      maxRetries: 0,
    });

    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: 'start', toolCallId: 'call-fixture' });
    expect(tracking.removed()).toBe(0);

    await iterator.return(undefined);

    expect(tracking.removed()).toBe(1);
  });
});
