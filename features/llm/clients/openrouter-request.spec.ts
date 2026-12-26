import { LLMModelField } from '@app/env';

import { validateLLMConfiguration, validateModelKey, validateModelSpec } from '../types/model.types';
import { buildOpenRouterRequest } from './openrouter-request';

import { describe, expect, it } from 'bun:test';

const GEMMA = 'openrouter:google/gemma-4-31b-it';

describe('buildOpenRouterRequest', () => {
  it('turns every part of a spec into request fields', () => {
    expect(
      buildOpenRouterRequest(`${GEMMA}?reason=none&fallback=openrouter:gpt-6-luna&openrouter.routing=latency`),
    ).toEqual({
      model: 'google/gemma-4-31b-it',
      models: ['google/gemma-4-31b-it', 'openai/gpt-6-luna'],
      reasoning: { effort: 'none' },
      provider: { sort: 'latency', data_collection: 'deny' },
    });
  });

  it('reads an omitted reason as none, like LLM.*', () => {
    expect(buildOpenRouterRequest(GEMMA)).toEqual({
      model: 'google/gemma-4-31b-it',
      reasoning: { effort: 'none' },
      provider: { data_collection: 'deny' },
    });
  });

  it('raises reason=none where the model cannot stop reasoning, including with a reasoning-optional fallback', () => {
    expect(buildOpenRouterRequest('openrouter:glm-5.3-flash?reason=none').reasoning).toEqual({ effort: 'low' });
    expect(buildOpenRouterRequest(`openrouter:glm-5.3-flash?fallback=${GEMMA}`)).toEqual({
      model: 'z-ai/glm-5.3-flash',
      models: ['z-ai/glm-5.3-flash', 'google/gemma-4-31b-it'],
      reasoning: { effort: 'low' },
      provider: { data_collection: 'deny' },
    });
  });

  it.each([
    ['google/gemma-4-31b-it', 'not registered'],
    [`${GEMMA}?fallback=openrouter:no-such-model`, 'not registered'],
    [`${GEMMA}?fallback=google:gemini-2.5-flash`, 'not an OpenRouter model'],
    [`${GEMMA}?reason=none&fallback=openrouter:glm-5.3-flash`, 'specify reason=low explicitly'],
    [`${GEMMA}?fallback=openrouter:glm-5.3-flash`, 'specify reason=low explicitly'],
    [`${GEMMA}?reason=minimal`, 'Unknown reason'],
    [`${GEMMA}?tier=flex`, 'has been removed'],
    [`${GEMMA}?openrouter.routing=no-such-profile`, 'Unknown OpenRouter routing profile'],
  ])('refuses %s', (spec, message) => {
    expect(() => buildOpenRouterRequest(spec)).toThrow(message);
  });

  it('loads without the AI SDK, and neither openrouter-request nor its internal dependencies import AI SDK types', async () => {
    const entry = `${import.meta.dir}/openrouter-request.ts`;
    const checkedSources = [
      entry,
      `${import.meta.dir}/../../../utils/src/openrouter-deny.ts`,
      `${import.meta.dir}/../types/model.types.ts`,
    ];
    for (const file of checkedSources) {
      expect(await Bun.file(file).text()).not.toMatch(/from ['"](ai|@ai-sdk\/|@openrouter\/)/);
    }
    const built = await Bun.build({ entrypoints: [entry], packages: 'external', target: 'bun' });
    expect(built.success).toBe(true);
    const packages = new Bun.Transpiler({ loader: 'js' })
      .scanImports(await built.outputs[0]!.text())
      .map((i) => i.path);
    expect(packages).not.toBeEmpty();
    expect(packages.filter((name) => /^(ai|@ai-sdk\/.*|@openrouter\/.*)$/.test(name))).toEqual([]);
  });
});

describe('start-up validation of fallback models', () => {
  const spec = `${GEMMA}?fallback=openrouter:gpt-6-luna,openrouter:no-such-model`;

  it('names the fallback that is not registered', () => {
    expect(validateModelKey(spec).error).toContain('"openrouter:no-such-model" is not registered');
    const result = validateModelSpec(spec);
    expect(result.ok ? undefined : result.issues[0]).toMatchObject({
      code: 'UNKNOWN_MODEL',
      message: expect.stringContaining('"openrouter:no-such-model" is not registered'),
    });
  });

  it('makes the start-up check fail for a configured field', () => {
    const field = 'TEST_UNREGISTERED_FALLBACK_MODEL';
    LLMModelField()({}, field);
    process.env[field] = spec;
    try {
      const result = validateLLMConfiguration();
      expect(result.valid).toBe(false);
      expect(result.errors.join()).toContain(`[${field}] Model "openrouter:no-such-model" is not registered`);
    } finally {
      delete process.env[field]; // an unset field is skipped, so nothing is left behind for other tests
    }
  });

  it('reports removed parameters with their replacement instead of unregistered model', () => {
    const removedSpec = `${GEMMA}?tier=flex`;
    expect(validateModelKey(removedSpec)).toEqual({
      valid: false,
      error: `Model spec parameter "tier" has been removed; use "vertex.tier" in "${removedSpec}"`,
    });
    const specResult = validateModelSpec(removedSpec);
    expect(specResult.ok ? undefined : specResult.issues[0]).toEqual({
      code: 'REMOVED_PARAM',
      message: `Model spec parameter "tier" has been removed; use "vertex.tier" in "${removedSpec}"`,
    });

    const field = 'TEST_REMOVED_PARAM_MODEL';
    LLMModelField()({}, field);
    process.env[field] = removedSpec;
    try {
      const result = validateLLMConfiguration();
      expect(result.valid).toBe(false);
      expect(result.errors.join()).toContain(
        `[${field}] Model spec parameter "tier" has been removed; use "vertex.tier"`,
      );
    } finally {
      delete process.env[field];
    }
  });
});
