import { validateModelKey, validateModelSpec } from '../types/model.types';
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

  it('sends only the model and the data policy for a bare key', () => {
    expect(buildOpenRouterRequest(GEMMA)).toEqual({
      model: 'google/gemma-4-31b-it',
      provider: { data_collection: 'deny' },
    });
  });

  it('raises reason=none where the model cannot stop reasoning', () => {
    expect(buildOpenRouterRequest('openrouter:glm-5.3-flash?reason=none').reasoning).toEqual({ effort: 'low' });
  });

  it.each([
    ['google/gemma-4-31b-it', 'not registered'],
    [`${GEMMA}?fallback=openrouter:no-such-model`, 'not registered'],
    [`${GEMMA}?fallback=google:gemini-2.5-flash`, 'not an OpenRouter model'],
    [`${GEMMA}?reason=none&fallback=openrouter:glm-5.3-flash`, 'does not accept reason=none'],
    [`${GEMMA}?reason=minimal`, 'Unknown reason'],
    [`${GEMMA}?openrouter.routing=no-such-profile`, 'Unknown OpenRouter routing profile'],
  ])('refuses %s', (spec, message) => {
    expect(() => buildOpenRouterRequest(spec)).toThrow(message);
  });

  it('loads and type-checks without the AI SDK', async () => {
    const entry = `${import.meta.dir}/openrouter-request.ts`;
    expect(await Bun.file(entry).text()).not.toMatch(/from '(ai|@ai-sdk\/|@openrouter\/)/);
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
});
