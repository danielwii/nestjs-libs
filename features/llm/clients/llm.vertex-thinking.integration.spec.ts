/**
 * Vertex Gemini thinking policy → HTTP request regression guard.
 *
 * Gemini 3.5 Flash-Lite has access-profile-specific evidence:
 * - Express `none` uses the live-proven `thinkingBudget: 0` switch;
 * - project/global `none` conservatively falls back to `thinkingLevel: low`;
 * - explicit low/medium/high use the official `thinkingLevel` field.
 */

import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';

import { statelessInstructions } from './index';
import { LLM } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LLMModelKey, LLMModelSpec } from '../types/model.types';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
const testEnv = {
  AI_GOOGLE_API_KEY: 'test-google-key',
  AI_OPENROUTER_API_KEY: 'test-openrouter-key',
  AI_GOOGLE_VERTEX_API_KEY: 'test-vertex-key',
  GOOGLE_VERTEX_PROJECT: 'test-project',
  GOOGLE_VERTEX_LOCATION: 'global',
};
const savedEnv = Object.fromEntries(Object.keys(testEnv).map((name) => [name, sysEnvMut[name]]));

beforeAll(() => {
  for (const [name, value] of Object.entries(testEnv)) sysEnvMut[name] ??= value;
});

afterAll(() => {
  Object.assign(sysEnvMut, savedEnv);
});

const originalFetch = ApiFetcher.fetch;
let capturedBodies: unknown[] = [];

beforeEach(() => {
  capturedBodies = [];
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (typeof init?.body === 'string') capturedBodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: { code: 400, message: 'mock-fetch' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  resetLLMClients();
});

afterEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  resetLLMClients();
});

async function captureThinkingConfig(model: LLMModelKey, thinking: 'none' | 'low'): Promise<unknown> {
  capturedBodies = [];
  try {
    await LLM.generateText({
      id: `vertex-thinking-${model}-${thinking}`,
      model,
      instructions: statelessInstructions({
        id: `vertex-thinking-${model}-${thinking}`,
        text: 'You are a test assistant.',
      }),
      messages: [{ role: 'user', content: 'test' }],
      thinking,
      maxRetries: 0,
    });
  } catch {
    // The mock response deliberately fails after the request has been captured.
  }

  expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
  const body = capturedBodies[0] as { generationConfig?: { thinkingConfig?: unknown } };
  return body.generationConfig?.thinkingConfig;
}

describe('LLM Vertex Gemini 3.5 Flash-Lite thinking requests', () => {
  it('does not extend Express no-thinking evidence to project/global', async () => {
    expect(await captureThinkingConfig('vertex:gemini-3.5-flash-lite', 'none')).toEqual({ thinkingBudget: 0 });
    expect(await captureThinkingConfig('vertex-global:gemini-3.5-flash-lite', 'none')).toEqual({
      thinkingLevel: 'low',
    });
  });

  it('uses thinkingLevel minimal for Google 3.6 none, not thinkingBudget zero', async () => {
    expect(await captureThinkingConfig('google:gemini-3.6-flash', 'none')).toEqual({ thinkingLevel: 'minimal' });
    expect(await captureThinkingConfig('vertex:gemini-3.6-flash', 'none')).toEqual({ thinkingBudget: 0 });
  });

  it('falls back to thinkingLevel low when disabling thinking is unverified', async () => {
    for (const model of [
      'vertex:gemini-helium',
      'vertex-global:gemini-helium',
      'google:gemini-3.8-flash',
      'vertex:gemini-3.8-flash',
      'vertex-global:gemini-3.8-flash',
    ] as const) {
      expect(await captureThinkingConfig(model, 'none')).toEqual({ thinkingLevel: 'low' });
    }
  });

  it('emits thinkingLevel for non-none effort on both access profiles', async () => {
    for (const model of [
      'vertex:gemini-3.5-flash-lite',
      'vertex-global:gemini-3.5-flash-lite',
    ] as const satisfies readonly LLMModelKey[]) {
      expect(await captureThinkingConfig(model, 'low')).toEqual({ thinkingLevel: 'low' });
    }
  });
});

const wireEffortSchema = z.object({
  generationConfig: z.object({ thinkingConfig: z.unknown().optional() }).optional(),
  reasoning: z.unknown().optional(),
});

/** The effort field of the request that leaves the process: Google `thinkingLevel`, OpenRouter `reasoning`. */
async function captureEffort(model: LLMModelSpec): Promise<unknown> {
  capturedBodies = [];
  try {
    await LLM.generateText({
      id: 'minimal-effort-wire',
      model,
      instructions: statelessInstructions({ id: 'minimal-effort-wire', text: 'You are a test assistant.' }),
      messages: [{ role: 'user', content: 'test' }],
      maxRetries: 0,
    });
  } catch {
    // The mock response deliberately fails after the request has been captured.
  }
  const body = wireEffortSchema.parse(capturedBodies[0]);
  return body.generationConfig?.thinkingConfig ?? body.reasoning;
}

describe('minimal effort on the wire', () => {
  it.each([
    ['google:gemini-helium', { thinkingLevel: 'minimal' }],
    ['google:gemini-helium?reason=minimal', { thinkingLevel: 'minimal' }],
    ['openrouter:gemini-helium', { effort: 'minimal' }],
    ['openrouter:gemini-helium?reason=minimal', { effort: 'minimal' }],
    ['google:gemini-4-neon?reason=minimal', { thinkingLevel: 'low' }],
    ['openrouter:gemini-4-neon?reason=minimal', { effort: 'low' }],
    // Routes where an omitted reason stays off, so an explicit minimal has to survive the public entry
    ['google:gemini-3-flash-preview', { thinkingBudget: 0 }],
    ['google:gemini-3-flash-preview?reason=minimal', { thinkingLevel: 'minimal' }],
    ['openrouter:gemini-3-flash-preview', { effort: 'none', enabled: false }],
    ['openrouter:gemini-3-flash-preview?reason=minimal', { effort: 'minimal' }],
  ] as const)('%s sends %p', async (model, sent) => {
    expect(await captureEffort(model)).toEqual(sent);
  });
});

describe('a raised effort is logged with what was asked for', () => {
  const lines: string[] = [];

  beforeEach(async () => {
    lines.length = 0;
    await resetLogTape();
    await configure({
      sinks: { capture: (record) => void lines.push(record.message.join('')) },
      loggers: [
        { category: [APP_NAME], lowestLevel: 'warning', sinks: ['capture'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
      ],
    });
  });
  afterEach(() => resetLogTape());

  it('names minimal and the effort that replaced it', async () => {
    await captureEffort('google:gemini-4-neon?reason=minimal');
    expect(lines).toContainEqual(expect.stringContaining('maps thinking=minimal to thinking=low'));
  });
});
