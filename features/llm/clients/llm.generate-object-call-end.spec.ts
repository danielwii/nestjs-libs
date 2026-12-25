import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';

import { LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
sysEnvMut.AI_OPENROUTER_API_KEY ??= 'test-openrouter-key';

const originalFetch = ApiFetcher.fetch;

const openRouterResponse = (content: string) =>
  new Response(
    JSON.stringify({
      id: 'gen-call-end',
      provider: 'Modal',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      object: 'chat.completion',
      created: 0,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );

describe('LLM.generateObject ai options', () => {
  beforeEach(() => {
    resetLLMClients();
  });

  afterEach(() => {
    ApiFetcher.fetch = originalFetch;
    resetLLMClients();
  });

  it('delivers providerMetadata to ai.onLanguageModelCallEnd even when recordInputs and recordOutputs are false', async () => {
    ApiFetcher.fetch = (async () => openRouterResponse('{"ok":true}')) as unknown as typeof ApiFetcher.fetch;

    let directProviderMetadata: Record<string, unknown> | undefined;
    let telemetryProviderMetadata: Record<string, unknown> | undefined;

    const result = await LLM.generateObject({
      id: 'test-generate-object-call-end',
      model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'test-call-end', text: 'Return JSON.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
      ai: {
        onLanguageModelCallEnd: (event) => {
          directProviderMetadata = event.providerMetadata as Record<string, unknown> | undefined;
        },
      },
      telemetry: {
        isEnabled: true,
        recordInputs: false,
        recordOutputs: false,
        integrations: [
          {
            onLanguageModelCallEnd: (event) => {
              telemetryProviderMetadata = event.providerMetadata as Record<string, unknown> | undefined;
            },
          },
        ],
      },
    });

    expect(result.object).toEqual({ ok: true });
    expect(directProviderMetadata?.openrouter).toMatchObject({ provider: 'Modal' });
    expect(telemetryProviderMetadata).toBeUndefined();
  });

  it('still invokes ai.onLanguageModelCallEnd with providerMetadata when output fails validation', async () => {
    ApiFetcher.fetch = (async () => openRouterResponse('not-valid-json{')) as unknown as typeof ApiFetcher.fetch;

    let directProviderMetadata: Record<string, unknown> | undefined;

    const result = await LLM.safeGenerateObject({
      id: 'test-generate-object-call-end-invalid',
      model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'test-call-end-invalid', text: 'Return JSON.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
      ai: {
        onLanguageModelCallEnd: (event) => {
          directProviderMetadata = event.providerMetadata as Record<string, unknown> | undefined;
        },
      },
      telemetry: {
        isEnabled: true,
        recordInputs: false,
        recordOutputs: false,
      },
    });

    expect(result.isErr()).toBe(true);
    expect(directProviderMetadata?.openrouter).toMatchObject({ provider: 'Modal' });
  });

  it('merges ai.runtimeContext through mergeProvenanceRuntimeContext and preserves behavior when ai is omitted', async () => {
    ApiFetcher.fetch = (async () => openRouterResponse('{"ok":true}')) as unknown as typeof ApiFetcher.fetch;

    let observedContext: Record<string, unknown> | undefined;

    const withContext = await LLM.generateObject<{ ok: boolean }, Record<string, never>, { requestId: string }>({
      id: 'test-generate-object-runtime-context',
      model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'test-rc', text: 'Return JSON.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
      ai: {
        runtimeContext: { requestId: 'req-42' },
        onStepEnd: (event) => {
          observedContext = event.runtimeContext as Record<string, unknown> | undefined;
        },
      },
    });

    expect(withContext.object).toEqual({ ok: true });
    expect(observedContext?.requestId).toBe('req-42');

    const withoutAi = await LLM.generateObject({
      id: 'test-generate-object-no-ai',
      model: 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      schema: z.object({ ok: z.boolean() }),
      instructions: statelessInstructions({ id: 'test-no-ai', text: 'Return JSON.' }),
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });

    expect(withoutAi.object).toEqual({ ok: true });
  });
});
