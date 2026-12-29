import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';

import { getModel } from '../types/model.types';
import { getCostFromUsage } from '../utils/cost-calculator';
import { statelessInstructions } from './index';
import { LLM } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { stepCountIs, tool } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LLMModelSpec } from '../types/model.types';

const PRIMARY = 'openrouter:claude-sonnet-4.5' as const;
const FALLBACK = 'openrouter:gemini-3.8-flash' as const;
const SPEC = `${PRIMARY}?fallback=${FALLBACK}` as const;
const METHODS = ['object', 'text', 'tool'] as const;
type Method = (typeof METHODS)[number];
const schema = z.object({ city: z.string() });
const payload = { city: 'Taipei' };
const usage = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 };
const originalFetch = ApiFetcher.fetch;
let mode: Method;
let failNext: boolean;
let providerCost: number | undefined;
let toolStep: boolean;
let requests: Record<string, unknown>[];

beforeEach(() => {
  (SysEnv as unknown as Record<string, unknown>).AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';
  failNext = false;
  providerCost = undefined;
  toolStep = false;
  requests = [];
  ApiFetcher.fetch = (async (_url: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    if (failNext) {
      failNext = false;
      return Response.json({ error: { message: 'fixture transient failure' } }, { status: 503 });
    }
    const toolResponse = mode === 'tool' || (toolStep && requests.length === 1);
    return Response.json({
      id: 'fixture-success',
      object: 'chat.completion',
      created: 0,
      model: 'provider-model-id-is-not-a-registry-key',
      choices: [
        {
          index: 0,
          finish_reason: toolResponse ? 'tool_calls' : 'stop',
          message: {
            role: 'assistant',
            content: toolResponse ? null : JSON.stringify(payload),
            ...(toolResponse
              ? {
                  tool_calls: [
                    {
                      id: 'call-1',
                      type: 'function',
                      function: { name: 'extract', arguments: JSON.stringify(payload) },
                    },
                  ],
                }
              : {}),
          },
        },
      ],
      usage: { ...usage, ...(providerCost !== undefined ? { cost: providerCost } : {}) },
    });
  }) as typeof ApiFetcher.fetch;
  resetLLMClients();
});

afterEach(() => {
  ApiFetcher.fetch = originalFetch;
  resetLLMClients();
});

async function invoke(
  method: Method,
  model: LLMModelSpec,
  safe = false,
  prepareStep?: Parameters<typeof LLM.generateText>[0]['ai'],
) {
  mode = method;
  const params = {
    id: `actual-model-${method}`,
    model,
    instructions: statelessInstructions({ id: `actual-model-${method}`, text: 'Extract city.' }),
    messages: [{ role: 'user' as const, content: 'city' }],
    maxRetries: 0,
  };
  if (!safe) {
    if (method === 'text') return LLM.generateText({ ...params, ai: prepareStep });
    if (method === 'object') return LLM.generateObject({ ...params, schema });
    return LLM.generateObjectViaTool({ ...params, schema });
  }
  const result =
    method === 'text'
      ? await LLM.safeGenerateText(params)
      : method === 'object'
        ? await LLM.safeGenerateObject({ ...params, schema })
        : await LLM.safeGenerateObjectViaTool({ ...params, schema });
  if (result.isErr()) throw result.error;
  return result.value;
}

describe('LLM actual execution model', () => {
  it('T-S5.6-root-1: primary success exposes the bare key through all generation and safe APIs', async () => {
    for (const method of METHODS)
      for (const safe of [false, true]) {
        requests = [];
        const result = await invoke(method, SPEC, safe);
        expect(result.model).toBe(PRIMARY);
        expect(requests[0]?.model).toBe(getModel(PRIMARY).modelId);
        // Published Sonnet 4.5 rates: 1000 * $3/M + 1000 * $15/M.
        expect(getCostFromUsage(result.usage, result.model)).toBeCloseTo(0.018, 10);
      }
    const selected = await invoke('text', PRIMARY, false, { prepareStep: () => ({ llm: { model: FALLBACK } }) });
    expect(selected.model).toBe(FALLBACK);
    expect(requests.at(-1)?.model).toBe(getModel(FALLBACK).modelId);

    requests = [];
    toolStep = true;
    const reset = await invoke('text', PRIMARY, false, {
      tools: { extract: tool({ description: 'Extract city', inputSchema: schema, execute: (value) => value }) },
      stopWhen: stepCountIs(2),
      prepareStep: ({ stepNumber }) => (stepNumber === 0 ? { llm: { model: FALLBACK } } : undefined),
    });
    expect(reset.model).toBe(PRIMARY);
    expect(requests.map((request) => request.model)).toEqual([getModel(FALLBACK).modelId, getModel(PRIMARY).modelId]);
  });

  it('T-S5.6-root-2: retryable failure returns and prices the successful differently priced fallback', async () => {
    for (const method of METHODS)
      for (const safe of [false, true]) {
        requests = [];
        failNext = true;
        const result = await invoke(method, SPEC, safe);
        expect(result.model).toBe(FALLBACK);
        expect(requests).toHaveLength(2);
        expect(requests.at(-1)?.model).toBe(getModel(FALLBACK).modelId);
        // Gemini 3.8 Flash rates: 1000 * $0.75/M + 1000 * $3.75/M.
        expect(getCostFromUsage(result.usage, result.model)).toBeCloseTo(0.0045, 10);
      }
  });

  it('T-S5.6-root-3: provider reported USD including zero wins over local pricing', async () => {
    for (const cost of [0.123, 0]) {
      providerCost = cost;
      const result = await invoke('text', SPEC);
      expect(result.usage.cost).toBe(cost);
      expect(getCostFromUsage(result.usage, SPEC)).toBe(cost);
    }
  });

  it('T-S5.6-root-5: adding model preserves the business payload, usage and sources', async () => {
    for (const method of METHODS) {
      const result = await invoke(method, PRIMARY);
      if ('text' in result) {
        expect(result.text).toBe(JSON.stringify(payload));
        expect(result.sources).toEqual([]);
      } else expect(result.object).toEqual(payload);
      expect(result.usage).toMatchObject({ inputTokens: 1000, outputTokens: 1000, totalTokens: 2000 });
    }
  });

  it('labels the cost source on the usage and in the end-of-call log', async () => {
    const lines: string[] = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void lines.push(record.message.join('')) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
    });
    const endLines = () => lines.filter((line) => line.includes('[LLM:end]'));
    try {
      providerCost = 0.123;
      const reported = await invoke('text', PRIMARY);
      expect(reported.usage.costSource).toBe('reported');
      expect(endLines().at(-1)).toContain('cost=$0.123000(reported)');

      providerCost = 0;
      const zero = await invoke('text', PRIMARY);
      expect(zero.usage.cost).toBe(0);
      expect(zero.usage.costSource).toBe('reported');
      expect(endLines().at(-1)).toContain('cost=$0.000000(reported)');

      providerCost = undefined;
      const estimated = await invoke('text', PRIMARY);
      expect(estimated.usage.costSource).toBeUndefined();
      expect(endLines().at(-1)).toContain('cost=$0.018000(est)');
    } finally {
      await resetLogTape();
    }
  });
});
