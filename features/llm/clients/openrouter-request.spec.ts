import { LLMModelField } from '@app/env';

import { validateLLMConfiguration, validateModelKey, validateModelSpec } from '../types/model.types';
import { buildOpenRouterRequest } from './openrouter-request';

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'bun:test';
import { parseSync, Visitor } from 'oxc-parser';

const GEMMA = 'openrouter:google/gemma-4-31b-it';
const AI_SDK_SPECIFIER_RE = /^(ai(\/.*)?|@ai-sdk\/.*|@openrouter\/.*)$/;

function collectModuleSpecifiers(filePath: string): string[] {
  const { program, errors } = parseSync(filePath, readFileSync(filePath, 'utf8'));
  expect(errors).toEqual([]);
  const specifiers: string[] = [];
  const record = (specifier: string | undefined) => {
    if (specifier) specifiers.push(specifier);
  };

  new Visitor({
    ImportDeclaration(node) {
      record(node.source.value);
    },
    ExportAllDeclaration(node) {
      record(node.source.value);
    },
    ExportNamedDeclaration(node) {
      record(node.source?.value);
    },
    TSImportType(node) {
      record(node.source.value);
    },
    TSExternalModuleReference(node) {
      record(node.expression.value);
    },
    ImportExpression(node) {
      if (node.source.type === 'Literal' && typeof node.source.value === 'string') {
        record(node.source.value);
      }
    },
    CallExpression({ callee, arguments: args }) {
      if (callee.type !== 'Identifier' || callee.name !== 'require' || args.length !== 1) return;
      const [arg] = args;
      if (arg?.type === 'Literal' && typeof arg.value === 'string') {
        record(arg.value);
      }
    },
  }).visit(program);

  return specifiers;
}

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

  it.each(['openrouter:gemini-helium', 'openrouter:gemini-helium?reason=minimal'])(
    'asks %s for minimal effort, also with a fallback that supports it',
    (spec) => {
      expect(buildOpenRouterRequest(spec).reasoning).toEqual({ effort: 'minimal' });
      const separator = spec.includes('?') ? '&' : '?';
      expect(buildOpenRouterRequest(`${spec}${separator}fallback=openrouter:gemini-3.5-flash`)).toMatchObject({
        models: ['google/gemini-helium', 'google/gemini-3.5-flash'],
        reasoning: { effort: 'minimal' },
      });
    },
  );

  it.each([
    ['openrouter:gemini-3-flash-preview', 'none'],
    ['openrouter:gemini-3-flash-preview?reason=minimal', 'minimal'],
  ] as const)('%s asks for effort %s', (spec, effort) => {
    expect(buildOpenRouterRequest(spec).reasoning).toEqual({ effort });
  });

  it.each([
    ['google/gemma-4-31b-it', 'not registered'],
    [`${GEMMA}?fallback=openrouter:no-such-model`, 'not registered'],
    [`${GEMMA}?fallback=google:gemini-2.5-flash`, 'not an OpenRouter model'],
    [`${GEMMA}?reason=none&fallback=openrouter:glm-5.3-flash`, 'specify reason=low explicitly'],
    [`${GEMMA}?fallback=openrouter:glm-5.3-flash`, 'specify reason=low explicitly'],
    [`${GEMMA}?reason=ultra`, 'Unknown reason'],
    ['openrouter:gemini-helium?reason=minimal&fallback=openrouter:gemini-4-neon', 'specify reason=low explicitly'],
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
      const aiSpecifiers = collectModuleSpecifiers(file).filter((name) => AI_SDK_SPECIFIER_RE.test(name));
      expect({ file, aiSpecifiers }).toEqual({ file, aiSpecifiers: [] });
    }
    const built = await Bun.build({ entrypoints: [entry], packages: 'external', target: 'bun' });
    expect(built.success).toBe(true);
    const packages = new Bun.Transpiler({ loader: 'js' })
      .scanImports(await built.outputs[0]!.text())
      .map((i) => i.path);
    expect(packages).not.toBeEmpty();
    expect(packages.filter((name) => AI_SDK_SPECIFIER_RE.test(name))).toEqual([]);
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
