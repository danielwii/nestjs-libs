import 'reflect-metadata';

import { LLMModelField, SysEnv } from '@app/env';
import { APP_NAME } from '@app/utils/app-logger';

import {
  filterImageInputModelSpec,
  getModel,
  getModelId,
  getModelsEligibleForNewDefault,
  getProvider,
  getRegisteredModels,
  isModelRegistered,
  isModelSpecValid,
  isProviderConfigured,
  isReasoningMandatory,
  parseModelSpec,
  registerModel,
  registerOpenRouterRoutingProfile,
  resolveThinkingForModel,
  supportsForcedToolChoice,
  supportsImageInput,
  validateLLMConfiguration,
  validateModelKey,
  validateModelSpec,
} from './model.types';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { LLMModelKey, LLMModelSpec } from './model.types';

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

/** 从 registry 取一个已知存在的 key */
const KNOWN_KEY: LLMModelKey = 'openrouter:gemini-2.5-flash';
const KNOWN_KEY_2: LLMModelKey = 'google:gemini-2.5-flash';

// ─────────────────────────────────────────────────────────────────────────────
// parseModelSpec
// ─────────────────────────────────────────────────────────────────────────────

describe('parseModelSpec', () => {
  it('should parse plain key (no params)', () => {
    const result = parseModelSpec(KNOWN_KEY);
    expect(result.key).toBe(KNOWN_KEY);
    expect(result.thinking).toBeUndefined();
    expect(result.maxRetries).toBeUndefined();
    expect(result.timeout).toBeUndefined();
    expect(result.fallbackModels).toEqual([]);
  });

  it('should parse reason param', () => {
    const spec = `${KNOWN_KEY}?reason=high` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.key).toBe(KNOWN_KEY);
    expect(result.thinking).toBe('high');
  });

  it('should parse all valid reason values', () => {
    for (const level of ['none', 'minimal', 'low', 'medium', 'high'] as const) {
      const result = parseModelSpec(`${KNOWN_KEY}?reason=${level}` as LLMModelSpec);
      expect(result.thinking).toBe(level);
    }
  });

  it('keeps reason=minimal as written', () => {
    expect(parseModelSpec('openrouter:gemini-3-flash-preview?reason=minimal').thinking).toBe('minimal');
  });

  it('should ignore invalid reason with warning (not throw)', () => {
    const spec = `${KNOWN_KEY}?reason=ultra` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.key).toBe(KNOWN_KEY);
    expect(result.thinking).toBeUndefined();
    expect(result.invalidReason).toBe('ultra');
  });

  it('should leave invalidReason undefined for valid or omitted reason', () => {
    expect(parseModelSpec(KNOWN_KEY).invalidReason).toBeUndefined();
    expect(parseModelSpec(`${KNOWN_KEY}?reason=low` as LLMModelSpec).invalidReason).toBeUndefined();
  });

  it('should parse retry param', () => {
    const spec = `${KNOWN_KEY}?retry=5` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.maxRetries).toBe(5);
  });

  it('should accept retry=0', () => {
    const spec = `${KNOWN_KEY}?retry=0` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.maxRetries).toBe(0);
  });

  it('should ignore invalid retry (negative)', () => {
    const spec = `${KNOWN_KEY}?retry=-1` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.maxRetries).toBeUndefined();
  });

  it('should ignore invalid retry (non-integer)', () => {
    const spec = `${KNOWN_KEY}?retry=abc` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.maxRetries).toBeUndefined();
  });

  it('should parse timeout param', () => {
    const spec = `${KNOWN_KEY}?timeout=30000` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.timeout).toBe(30000);
  });

  it('should ignore timeout < 1000ms', () => {
    const spec = `${KNOWN_KEY}?timeout=500` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.timeout).toBeUndefined();
  });

  it('should ignore non-numeric timeout', () => {
    const spec = `${KNOWN_KEY}?timeout=fast` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.timeout).toBeUndefined();
  });

  it('should parse fallback param with single model', () => {
    const spec = `${KNOWN_KEY}?fallback=${KNOWN_KEY_2}` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.fallbackModels).toEqual([KNOWN_KEY_2]);
  });

  it('should parse fallback param with multiple models', () => {
    const spec = `${KNOWN_KEY}?fallback=${KNOWN_KEY_2},openrouter:gemini-3.7-flash` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.fallbackModels).toHaveLength(2);
    expect(result.fallbackModels[0]).toBe(KNOWN_KEY_2);
    expect(result.fallbackModels[1]).toBe('openrouter:gemini-3.7-flash');
  });

  it('should skip unregistered fallback model with warning', () => {
    const spec = `${KNOWN_KEY}?fallback=nonexistent:model,${KNOWN_KEY_2}` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.fallbackModels).toEqual([KNOWN_KEY_2]);
  });

  it('should parse all params together', () => {
    const spec = `${KNOWN_KEY}?reason=low&retry=3&timeout=45000&fallback=${KNOWN_KEY_2}` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.key).toBe(KNOWN_KEY);
    expect(result.thinking).toBe('low');
    expect(result.maxRetries).toBe(3);
    expect(result.timeout).toBe(45000);
    expect(result.fallbackModels).toEqual([KNOWN_KEY_2]);
  });

  it('should parse openrouter.routing as provider-namespaced options', () => {
    const spec = 'openrouter:claude-sonnet-4.5?openrouter.routing=bedrock' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.provider).toBe('openrouter');
    expect(result.openrouter).toEqual({ routing: 'bedrock' });
    expect(result.vertex).toBeUndefined();
  });

  it('should ignore openrouter.routing on non-openrouter providers', () => {
    const spec = 'google:gemini-2.5-flash?openrouter.routing=bedrock' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.provider).toBe('google');
    expect(result.openrouter).toBeUndefined();
  });

  it('should handle empty query string gracefully', () => {
    const spec = `${KNOWN_KEY}?` as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.key).toBe(KNOWN_KEY);
    expect(result.thinking).toBeUndefined();
    expect(result.maxRetries).toBeUndefined();
    expect(result.timeout).toBeUndefined();
    expect(result.fallbackModels).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// isModelRegistered / isModelSpecValid
// ─────────────────────────────────────────────────────────────────────────────

describe('isModelRegistered', () => {
  it('should return true for registered key', () => {
    expect(isModelRegistered(KNOWN_KEY)).toBe(true);
  });

  it('should return false for unregistered key', () => {
    expect(isModelRegistered('nonexistent:model')).toBe(false);
  });

  it('should return false for key with query string (strict)', () => {
    expect(isModelRegistered(`${KNOWN_KEY}?reason=low`)).toBe(false);
  });
});

describe('isModelSpecValid', () => {
  it('should return true for plain key', () => {
    expect(isModelSpecValid(KNOWN_KEY)).toBe(true);
  });

  it('should return true for key with query string', () => {
    expect(isModelSpecValid(`${KNOWN_KEY}?reason=low`)).toBe(true);
  });

  it('should return false for unregistered base key', () => {
    expect(isModelSpecValid('nonexistent:model?reason=low')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getModel / getModelId / getProvider
// ─────────────────────────────────────────────────────────────────────────────

describe('getModel', () => {
  it('should return config for plain key', () => {
    const config = getModel(KNOWN_KEY);
    expect(config.provider).toBe('openrouter');
    expect(config.modelId).toBeDefined();
  });

  it('should return config for spec with params', () => {
    const config = getModel(`${KNOWN_KEY}?reason=high&retry=3` as LLMModelSpec);
    expect(config.provider).toBe('openrouter');
  });

  it('should return Vertex direct Gemini 3.5 Flash variants', () => {
    const regional = getModel('vertex:gemini-3.5-flash');
    const global = getModel('vertex-global:gemini-3.5-flash');

    expect(regional.provider).toBe('vertex');
    expect(regional.modelId).toBe('gemini-3.5-flash');
    expect(global.provider).toBe('vertex-global');
    expect(global.modelId).toBe('gemini-3.5-flash');
  });

  it('registers the official July Vertex route additions', () => {
    const cases = [
      ['vertex:gemini-3.5-flash-lite', 'vertex', 'gemini-3.5-flash-lite'],
      ['vertex-global:gemini-3.5-flash-lite', 'vertex-global', 'gemini-3.5-flash-lite'],
      ['vertex-global:gemini-3.6-flash', 'vertex-global', 'gemini-3.6-flash'],
    ] as const;

    for (const [key, provider, modelId] of cases) {
      expect(getModel(key)).toMatchObject({ provider, modelId });
    }
  });
});

describe('getModelId', () => {
  it('should return modelId from spec', () => {
    const id = getModelId(KNOWN_KEY);
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(0);
  });

  it('should return modelId for Vertex direct Gemini 3.5 Flash variants', () => {
    expect(getModelId('vertex:gemini-3.5-flash')).toBe('gemini-3.5-flash');
    expect(getModelId('vertex-global:gemini-3.5-flash')).toBe('gemini-3.5-flash');
  });

  it('returns modelIds for the official July Vertex route additions', () => {
    expect(getModelId('vertex:gemini-3.5-flash-lite')).toBe('gemini-3.5-flash-lite');
    expect(getModelId('vertex-global:gemini-3.5-flash-lite')).toBe('gemini-3.5-flash-lite');
    expect(getModelId('vertex-global:gemini-3.6-flash')).toBe('gemini-3.6-flash');
  });
});

describe('getProvider', () => {
  it('should return provider from spec', () => {
    expect(getProvider(KNOWN_KEY)).toBe('openrouter');
    expect(getProvider(KNOWN_KEY_2)).toBe('google');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// validateModelKey
// ─────────────────────────────────────────────────────────────────────────────

describe('validateModelKey', () => {
  it('should not reject registered key as unregistered', () => {
    const result = validateModelKey(KNOWN_KEY);
    // CI 上可能没有 API key，provider 检查会失败，但 key 本身是注册的
    if (!result.valid) {
      expect(result.error).not.toContain('not registered');
    }
  });

  it('should not reject spec with query string as unregistered', () => {
    const result = validateModelKey(`${KNOWN_KEY}?reason=low`);
    if (!result.valid) {
      expect(result.error).not.toContain('not registered');
    }
  });

  it('should reject unregistered key', () => {
    const result = validateModelKey('nonexistent:model');
    expect(result.valid).toBe(false);
    expect(result.error).toContain('not registered');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// validateModelSpec / reasoning policy (Gemini 3.5/3.6 Flash)
// ─────────────────────────────────────────────────────────────────────────────

describe('reasoning policy: OpenRouter vs direct Vertex Gemini Flash', () => {
  it('M1: marks openrouter gemini-3.5-flash as reasoningRequired', () => {
    expect(getModel('openrouter:gemini-3.5-flash').reasoningRequired).toBe(true);
    expect(getModel('openrouter:google/gemini-3.5-flash').reasoningRequired).toBe(true);
    expect(getModel('openrouter:gemini-3.5-flash').reasoningDefaultEffort).toBe('minimal');
  });

  it('registers both OpenRouter gemini-3.6-flash aliases with mandatory reasoning', () => {
    for (const key of ['openrouter:gemini-3.6-flash', 'openrouter:google/gemini-3.6-flash'] as const) {
      const config = getModel(key);
      expect(config.modelId).toBe('google/gemini-3.6-flash');
      expect(config.reasoningRequired).toBe(true);
      expect(config.reasoningDefaultEffort).toBe('minimal');
    }
  });

  it('keeps Gemini 3 Flash Preview registered and optional-reasoning', () => {
    for (const key of ['openrouter:gemini-3-flash-preview', 'openrouter:google/gemini-3-flash-preview'] as const) {
      expect(getModel(key)).toMatchObject({
        provider: 'openrouter',
        modelId: 'google/gemini-3-flash-preview',
      });
      expect(getModel(key).reasoningRequired).not.toBe(true);
      expect(resolveThinkingForModel(key, 'none')).toEqual({
        thinking: 'none',
        paramFallbackApplied: false,
      });
    }
    expect(getModel('vertex:gemini-3-flash-preview').modelId).toBe('gemini-3-flash-preview');
    expect(getModel('google:gemini-3-flash-preview').modelId).toBe('gemini-3-flash-preview');
  });

  it('registers both OpenRouter gemini-3.7-flash aliases with mandatory reasoning', () => {
    for (const key of ['openrouter:gemini-3.7-flash', 'openrouter:google/gemini-3.7-flash'] as const) {
      const config = getModel(key);
      expect(config.modelId).toBe('google/gemini-3.7-flash');
      expect(config.reasoningRequired).toBe(true);
      expect(config.reasoningDefaultEffort).toBe('low');
    }
  });

  it('registers both OpenRouter gemini-3.8-flash aliases with mandatory reasoning', () => {
    for (const key of ['openrouter:gemini-3.8-flash', 'openrouter:google/gemini-3.8-flash'] as const) {
      const config = getModel(key);
      expect(config.provider).toBe('openrouter');
      expect(config.modelId).toBe('google/gemini-3.8-flash');
      expect(config.reasoningRequired).toBe(true);
      expect(config.reasoningDefaultEffort).toBe('low');
    }
  });

  it('falls gemini-3.8-flash none back to low like the other mandatory-reasoning routes', () => {
    for (const key of ['openrouter:gemini-3.8-flash', 'openrouter:google/gemini-3.8-flash'] as const) {
      expect(resolveThinkingForModel(key, 'none')).toEqual({ thinking: 'low', paramFallbackApplied: true });
    }
  });

  it('registers untested google/vertex/vertex-global gemini-3.8-flash with conservative none→low', () => {
    const routes = [
      { key: 'google:gemini-3.8-flash', provider: 'google' },
      { key: 'vertex:gemini-3.8-flash', provider: 'vertex' },
      { key: 'vertex-global:gemini-3.8-flash', provider: 'vertex-global' },
    ] as const;

    for (const { key, provider } of routes) {
      expect(isModelRegistered(key)).toBe(true);
      const config = getModel(key);
      expect(config).toMatchObject({
        provider,
        modelId: 'gemini-3.8-flash',
        googleThinkingMode: 'level',
        reasoningDefaultEffort: 'low',
      });
      expect(config.reasoningRequired).not.toBe(true);
      expect(resolveThinkingForModel(key, 'none')).toEqual({
        thinking: 'low',
        paramFallbackApplied: true,
      });
    }

    expect(getModel('vertex:gemini-3.8-flash').supportedTiers).toEqual(['standard', 'flex', 'priority']);
    expect(getModel('vertex-global:gemini-3.8-flash').supportedTiers).toEqual(['standard', 'flex', 'priority']);
  });

  it('keeps live-probed Vertex Express Gemini Flash routes non-mandatory', () => {
    expect(getModel('vertex:gemini-3.5-flash').reasoningRequired).not.toBe(true);
    expect(getModel('vertex:gemini-3.6-flash')).toMatchObject({
      provider: 'vertex',
      modelId: 'gemini-3.6-flash',
    });
    expect(getModel('vertex:gemini-3.6-flash').reasoningRequired).not.toBe(true);
    expect(getModel('vertex:gemini-3.7-flash').reasoningRequired).not.toBe(true);
    expect(getModel('google:gemini-3.5-flash').reasoningRequired).not.toBe(true);
    expect(getModel('google:gemini-3.5-flash-lite')).toMatchObject({
      googleNoneThinking: 'level-minimal',
    });
    expect(getModel('google:gemini-3.6-flash')).toMatchObject({
      googleNoneThinking: 'level-minimal',
    });
    expect(getModel('google:gemini-3.7-flash').reasoningRequired).not.toBe(true);
    expect(getModel('vertex:gemini-3.7-flash').googleNoneThinking).toBeUndefined();
  });

  it('tunes live-probed Gemini 3.x routes to thinkingLevel and leaves 2.5 on budget', () => {
    const levelRoutes = [
      'google:gemini-3-flash-preview',
      'google:gemini-3.1-flash-lite',
      'google:gemini-3.5-flash',
      'google:gemini-3.5-flash-lite',
      'google:gemini-3.6-flash',
      'google:gemini-3.7-flash',
      'vertex:gemini-3-flash-preview',
      'vertex:gemini-3.1-flash-lite',
      'vertex:gemini-3.5-flash',
      'vertex:gemini-3.5-flash-lite',
      'vertex:gemini-3.6-flash',
      'vertex:gemini-3.7-flash',
    ] as const;
    for (const key of levelRoutes) {
      expect(getModel(key)).toMatchObject({ googleThinkingMode: 'level' });
      expect(getModel(key).reasoningRequired).not.toBe(true);
      expect(getModel(key).reasoningDefaultEffort).toBeUndefined();
    }

    const budgetRoutes = [
      'google:gemini-2.5-flash',
      'google:gemini-2.5-flash-lite',
      'vertex:gemini-2.5-flash',
      'vertex:gemini-2.5-flash-lite',
    ] as const;
    for (const key of budgetRoutes) {
      expect(getModel(key).googleThinkingMode).toBeUndefined();
      expect(getModel(key).reasoningRequired).not.toBe(true);
    }
  });

  it('routes both OpenRouter Helium aliases to the published Google model ID', () => {
    for (const key of ['openrouter:gemini-helium', 'openrouter:google/gemini-helium'] as const) {
      expect(getModel(key)).toMatchObject({ provider: 'openrouter', modelId: 'google/gemini-helium' });
    }
  });

  it('registers the 2026-12 flagship additions and leaves the expensive pair unregistered', () => {
    expect(getModel('google:gemini-4-hydrogen').modelId).toBe('gemini-4-hydrogen');
    expect(getModel('vertex:gemini-4-neon').modelId).toBe('gemini-4-neon');
    expect(getModel('vertex-global:gemini-4-carbon').modelId).toBe('gemini-4-carbon');
    expect(getModel('openrouter:openai/gpt-6.2-sol').modelId).toBe('openai/gpt-6.2-sol');
    expect(getModel('openrouter:anthropic/claude-haiku-5.5').modelId).toBe('anthropic/claude-haiku-5.5');
    expect(isModelRegistered('openrouter:openai/gpt-6.2-astra')).toBe(false);
    expect(isModelRegistered('openrouter:anthropic/claude-fable-5-2')).toBe(false);
  });

  it('keeps an explicit gemini-2.5-flash call working and excludes it from new defaults', () => {
    expect(getModel('google:gemini-2.5-flash').modelId).toBe('gemini-2.5-flash');
    expect(getModel('openrouter:gemini-2.5-flash').deprecated).toBe(true);

    const eligible = getModelsEligibleForNewDefault('google');
    expect(eligible).not.toContain('google:gemini-2.5-flash');
    // Retired on Vertex only: the same model has its own date at each provider
    expect(eligible).toContain('google:gemini-2.5-flash-lite');
    expect(eligible).toContain('google:gemini-3-flash-preview');
    expect(getModelsEligibleForNewDefault('vertex')).not.toContain('vertex:gemini-2.5-flash');
    expect(getModelsEligibleForNewDefault('vertex-global')).not.toContain('vertex-global:gemini-2.5-flash');
    expect(getModelsEligibleForNewDefault('openrouter')).not.toContain('openrouter:gemini-2.5-flash');
    expect(getModelsEligibleForNewDefault('openrouter')).not.toContain('openrouter:google/gemini-2.5-flash');
  });

  // T1: existing explicit calls remain resolvable; new-default candidates omit every retiring Gemini key.
  it.each([
    ['google:gemini-3.7-flash', 'google', 'gemini-3.7-flash'],
    ['vertex:gemini-3.7-flash', 'vertex', 'gemini-3.7-flash'],
    ['openrouter:gemini-3.7-flash', 'openrouter', 'google/gemini-3.7-flash'],
    ['openrouter:google/gemini-3.7-flash', 'openrouter', 'google/gemini-3.7-flash'],
    ['vertex:gemini-2.5-flash-lite', 'vertex', 'gemini-2.5-flash-lite'],
    ['vertex:gemini-3.6-flash', 'vertex', 'gemini-3.6-flash'],
    ['openrouter:gemini-3.6-flash', 'openrouter', 'google/gemini-3.6-flash'],
  ] as const)('keeps explicit %s working and excludes it from new defaults', (key, provider, modelId) => {
    expect({
      modelId: getModel(key).modelId,
      eligible: getModelsEligibleForNewDefault(provider).includes(key),
    }).toEqual({ modelId, eligible: false });
  });

  // T2: retiring 3.7 must not exclude the active 3.8 routes.
  it.each([
    ['google:gemini-3.8-flash', 'google'],
    ['vertex:gemini-3.8-flash', 'vertex'],
    ['openrouter:gemini-3.8-flash', 'openrouter'],
    ['openrouter:google/gemini-3.8-flash', 'openrouter'],
  ] as const)('keeps %s eligible for new defaults', (key, provider) => {
    expect(getModelsEligibleForNewDefault(provider)).toContain(key);
  });

  it('does not treat untested vertex-global keys as Express-proven disable routes', () => {
    expect(getModel('vertex-global:gemini-3.5-flash').googleThinkingMode).toBeUndefined();
    expect(getModel('vertex-global:gemini-3.5-flash').reasoningDefaultEffort).toBeUndefined();
    expect(getModel('vertex-global:gemini-3-flash-preview').reasoningDefaultEffort).toBeUndefined();
    expect(getModel('vertex-global:gemini-3.6-flash').reasoningDefaultEffort).toBe('low');
  });

  it('keeps Gemini 3.5 Flash-Lite policy separate across Vertex access profiles', () => {
    const express = getModel('vertex:gemini-3.5-flash-lite');
    const global = getModel('vertex-global:gemini-3.5-flash-lite');

    expect(express).toMatchObject({
      provider: 'vertex',
      modelId: 'gemini-3.5-flash-lite',
      googleThinkingMode: 'level',
    });
    expect(express.reasoningRequired).not.toBe(true);
    expect(express.reasoningDefaultEffort).toBeUndefined();
    expect(global).toMatchObject({
      provider: 'vertex-global',
      modelId: 'gemini-3.5-flash-lite',
      reasoningDefaultEffort: 'low',
      googleThinkingMode: 'level',
    });
    expect(global.reasoningRequired).not.toBe(true);
    expect(isReasoningMandatory('vertex-global:gemini-3.5-flash-lite')).toBe(false);
  });

  it('keeps project/global Gemini 3.6 Flash conservative until separately changed', () => {
    expect(getModel('vertex-global:gemini-3.6-flash')).toMatchObject({
      reasoningDefaultEffort: 'low',
      googleThinkingMode: 'level',
    });
    expect(isReasoningMandatory('vertex-global:gemini-3.6-flash')).toBe(false);
  });

  it('param-fallbacks OpenRouter 3.6 none → minimal but keeps live-probed Vertex Express none', () => {
    expect(resolveThinkingForModel('openrouter:gemini-3.6-flash', 'none')).toEqual({
      thinking: 'minimal',
      paramFallbackApplied: true,
    });
    expect(resolveThinkingForModel('vertex:gemini-3.6-flash', 'none')).toEqual({
      thinking: 'none',
      paramFallbackApplied: false,
    });
  });

  it('keeps Express no-thinking but conservatively falls project/global back to low', () => {
    const expressKey = 'vertex:gemini-3.5-flash-lite';
    expect(resolveThinkingForModel(expressKey, 'none')).toEqual({
      thinking: 'none',
      paramFallbackApplied: false,
    });
    const expressResult = validateModelSpec(expressKey, { thinking: 'none' });
    const expressIssues = expressResult.ok ? expressResult.warnings : expressResult.issues;
    expect(expressIssues.some((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
    if (expressResult.ok) expect(expressResult.effectiveThinking).toBe('none');

    const globalKey = 'vertex-global:gemini-3.5-flash-lite';
    expect(resolveThinkingForModel(globalKey, 'none')).toEqual({
      thinking: 'low',
      paramFallbackApplied: true,
    });
    const globalResult = validateModelSpec(globalKey, { thinking: 'none' });
    const globalIssues = globalResult.ok ? globalResult.warnings : globalResult.issues;
    expect(globalIssues.some((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
    if (globalResult.ok) expect(globalResult.effectiveThinking).toBe('low');
  });

  it('still param-fallbacks project/global Gemini 3.6 Flash no-thinking intent', () => {
    const key = 'vertex-global:gemini-3.6-flash';
    expect(resolveThinkingForModel(key, 'none')).toEqual({
      thinking: 'low',
      paramFallbackApplied: true,
    });
    const result = validateModelSpec(key, { thinking: 'none' });
    const issues = result.ok ? result.warnings : result.issues;
    expect(issues.some((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
    if (result.ok) expect(result.effectiveThinking).toBe('low');
  });

  it('warns and suggests reason=minimal for OpenRouter 3.6 no-thinking intent', () => {
    const result = validateModelSpec('openrouter:gemini-3.6-flash', { thinking: 'none' });
    const issues = result.ok ? result.warnings : result.issues;
    expect(issues.find((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')?.suggestions).toEqual([
      'openrouter:gemini-3.6-flash?reason=minimal',
    ]);
    if (result.ok) expect(result.effectiveThinking).toBe('minimal');
  });

  it('resolveThinkingForModel param-fallbacks none → minimal on OR 3.5-flash', () => {
    const { thinking, paramFallbackApplied } = resolveThinkingForModel('openrouter:gemini-3.5-flash', 'none');
    expect(paramFallbackApplied).toBe(true);
    expect(thinking).toBe('minimal');
  });

  it('resolveThinkingForModel keeps none on vertex 3.5-flash', () => {
    const { thinking, paramFallbackApplied } = resolveThinkingForModel('vertex:gemini-3.5-flash', 'none');
    expect(paramFallbackApplied).toBe(false);
    expect(thinking).toBe('none');
  });

  it('M2/M3: validateModelSpec disable intent warns with param-fallback suggestion', () => {
    const result = validateModelSpec('openrouter:gemini-3.5-flash', { thinking: 'none' });
    const issues = result.ok ? result.warnings : result.issues;
    const w = issues.find((i) => i.code === 'REASONING_DISABLE_FORBIDDEN');
    expect(w).toBeDefined();
    expect(w?.suggestions).toEqual(['openrouter:gemini-3.5-flash?reason=minimal']);
    if (result.ok) {
      expect(result.effectiveThinking).toBe('minimal');
    }
  });

  it('M4: validateModelSpec reason=low has no disable warning', () => {
    const result = validateModelSpec('openrouter:gemini-3.5-flash?reason=low');
    const issues = result.ok ? result.warnings : result.issues;
    expect(issues.some((i) => i.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
    if (result.ok) {
      expect(result.effectiveThinking).toBe('low');
    }
  });

  it('M5: validateModelSpec vertex allows thinking none', () => {
    const result = validateModelSpec('vertex:gemini-3.5-flash', { thinking: 'none' });
    // may fail PROVIDER_NOT_CONFIGURED in CI without keys
    if (!result.ok) {
      expect(result.issues[0]?.code).toBe('PROVIDER_NOT_CONFIGURED');
      return;
    }
    expect(result.effectiveThinking).toBe('none');
    expect(result.warnings.some((w) => w.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
  });

  it('N3: unknown model fails validation', () => {
    const result = validateModelSpec('nonexistent:model');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues[0]?.code).toBe('UNKNOWN_MODEL');
  });

  it('N4: invalid reason=ultra is reported as REASONING_EFFORT_UNSUPPORTED', () => {
    const result = validateModelSpec(`${KNOWN_KEY}?reason=ultra`);
    const issues = result.ok ? result.warnings : result.issues;
    const w = issues.find((i) => i.code === 'REASONING_EFFORT_UNSUPPORTED');
    expect(w).toBeDefined();
    expect(w?.message).toContain('ultra');
    // runtime treats as omitted — not a hard fail from the typo alone
    if (result.ok) {
      expect(result.parsed.invalidReason).toBe('ultra');
      expect(result.parsed.thinking).toBeUndefined();
    } else {
      // provider may be unconfigured in CI; typo warning still present
      expect(result.issues.some((i) => i.code === 'REASONING_EFFORT_UNSUPPORTED')).toBe(true);
    }
  });

  it('N5: invalid reason on mandatory model does not emit REASONING_DISABLE_FORBIDDEN', () => {
    const result = validateModelSpec('openrouter:gemini-3.5-flash?reason=ultra');
    const issues = result.ok ? result.warnings : result.issues;
    expect(issues.some((i) => i.code === 'REASONING_EFFORT_UNSUPPORTED')).toBe(true);
    expect(issues.some((i) => i.code === 'REASONING_DISABLE_FORBIDDEN')).toBe(false);
    if (result.ok) {
      // param-fallback still applies for effective effort (request path)
      expect(result.effectiveThinking).toBe('minimal');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OpenRouter catalog additions (2026-07)
// ─────────────────────────────────────────────────────────────────────────────

const openRouterCatalogAdditions = [
  {
    keys: ['openrouter:gemini-3.5-flash-lite', 'openrouter:google/gemini-3.5-flash-lite'],
    modelId: 'google/gemini-3.5-flash-lite',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:claude-sonnet-5', 'openrouter:anthropic/claude-sonnet-5'],
    modelId: 'anthropic/claude-sonnet-5',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:claude-sonnet-5.5', 'openrouter:anthropic/claude-sonnet-5.5'],
    modelId: 'anthropic/claude-sonnet-5.5',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:claude-sonnet-5.6', 'openrouter:anthropic/claude-sonnet-5.6'],
    modelId: 'anthropic/claude-sonnet-5.6',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:gpt-5.6-luna', 'openrouter:openai/gpt-5.6-luna'],
    modelId: 'openai/gpt-5.6-luna',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6-luna', 'openrouter:openai/gpt-6-luna'],
    modelId: 'openai/gpt-6-luna',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:glm-5.3-flash', 'openrouter:z-ai/glm-5.3-flash'],
    modelId: 'z-ai/glm-5.3-flash',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:gemma-4-31b-it', 'openrouter:google/gemma-4-31b-it'],
    modelId: 'google/gemma-4-31b-it',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-5.6-terra', 'openrouter:openai/gpt-5.6-terra'],
    modelId: 'openai/gpt-5.6-terra',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-5.6-sol', 'openrouter:openai/gpt-5.6-sol'],
    modelId: 'openai/gpt-5.6-sol',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:grok-4.5', 'openrouter:x-ai/grok-4.5'],
    modelId: 'x-ai/grok-4.5',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:kimi-k3', 'openrouter:moonshotai/kimi-k3'],
    modelId: 'moonshotai/kimi-k3',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:claude-opus-5.5', 'openrouter:anthropic/claude-opus-5.5'],
    modelId: 'anthropic/claude-opus-5.5',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:claude-opus-5.6', 'openrouter:anthropic/claude-opus-5.6'],
    modelId: 'anthropic/claude-opus-5.6',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:grok-4.7', 'openrouter:x-ai/grok-4.7'],
    modelId: 'x-ai/grok-4.7',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:command-a-plus', 'openrouter:cohere/command-a-plus'],
    modelId: 'cohere/command-a-plus',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6-sol', 'openrouter:openai/gpt-6-sol'],
    modelId: 'openai/gpt-6-sol',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6-sol-pro', 'openrouter:openai/gpt-6-sol-pro'],
    modelId: 'openai/gpt-6-sol-pro',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6-luna', 'openrouter:openai/gpt-6-luna'],
    modelId: 'openai/gpt-6-luna',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6-luna-pro', 'openrouter:openai/gpt-6-luna-pro'],
    modelId: 'openai/gpt-6-luna-pro',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:gpt-6.1-terra', 'openrouter:openai/gpt-6.1-terra'],
    modelId: 'openai/gpt-6.1-terra',
    reasoningRequired: false,
  },
] as const;

describe('OpenRouter 2026-07 model catalog additions', () => {
  it('registers shorthand and canonical aliases with provider-specific reasoning metadata', () => {
    for (const entry of openRouterCatalogAdditions) {
      for (const key of entry.keys) {
        expect(getModel(key)).toMatchObject({
          provider: 'openrouter',
          modelId: entry.modelId,
        });
        expect(getModel(key).reasoningRequired === true).toBe(entry.reasoningRequired);
      }
    }
  });

  it('falls none back to the lowest effort only for mandatory-reasoning additions', () => {
    for (const entry of openRouterCatalogAdditions) {
      const lowest = entry.modelId === 'google/gemini-3.5-flash-lite' ? 'minimal' : 'low';
      for (const key of entry.keys) {
        expect(resolveThinkingForModel(key, 'none')).toEqual({
          thinking: entry.reasoningRequired ? lowest : 'none',
          paramFallbackApplied: entry.reasoningRequired,
        });
      }
    }
  });

  it('suggests the lowest public effort for mandatory Gemini and Grok keys', () => {
    for (const [key, lowest] of [
      ['openrouter:gemini-3.5-flash-lite', 'minimal'],
      ['openrouter:grok-4.5', 'low'],
    ] as const) {
      const result = validateModelSpec(key, { thinking: 'none' });
      const issues = result.ok ? result.warnings : result.issues;
      expect(issues.find((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')?.suggestions).toEqual([
        `${key}?reason=${lowest}`,
      ]);
      if (result.ok) expect(result.effectiveThinking).toBe(lowest);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OpenRouter catalog additions (2026-08)
// ─────────────────────────────────────────────────────────────────────────────

const openRouterAugustCatalogAdditions = [
  // opus-4.8 / opus-5 停用于 2026-09-05，见 model.types.ts
  // {
  //   keys: ['openrouter:claude-opus-4.8', 'openrouter:anthropic/claude-opus-4.8'],
  //   modelId: 'anthropic/claude-opus-4.8',
  //   reasoningRequired: false,
  // },
  // {
  //   keys: ['openrouter:claude-opus-5', 'openrouter:anthropic/claude-opus-5'],
  //   modelId: 'anthropic/claude-opus-5',
  //   reasoningRequired: false,
  // },
  {
    keys: ['openrouter:grok-4.6', 'openrouter:x-ai/grok-4.6'],
    modelId: 'x-ai/grok-4.6',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:qwen3.7-flash', 'openrouter:qwen/qwen3.7-flash'],
    modelId: 'qwen/qwen3.7-flash',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:qwen3.8-max', 'openrouter:qwen/qwen3.8-max'],
    modelId: 'qwen/qwen3.8-max',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:minimax-m3', 'openrouter:minimax/minimax-m3'],
    modelId: 'minimax/minimax-m3',
    reasoningRequired: false,
  },
  {
    keys: ['openrouter:kimi-k2.7-code', 'openrouter:moonshotai/kimi-k2.7-code'],
    modelId: 'moonshotai/kimi-k2.7-code',
    reasoningRequired: true,
  },
  {
    keys: ['openrouter:gemini-3.7-flash', 'openrouter:google/gemini-3.7-flash'],
    modelId: 'google/gemini-3.7-flash',
    reasoningRequired: true,
  },
] as const;

describe('OpenRouter 2026-08 model catalog additions', () => {
  it('registers shorthand and canonical aliases with provider-specific reasoning metadata', () => {
    for (const entry of openRouterAugustCatalogAdditions) {
      for (const key of entry.keys) {
        expect(getModel(key)).toMatchObject({
          provider: 'openrouter',
          modelId: entry.modelId,
        });
        expect(getModel(key).reasoningRequired === true).toBe(entry.reasoningRequired);
      }
    }
  });

  it('falls none back to low only for mandatory-reasoning additions', () => {
    for (const entry of openRouterAugustCatalogAdditions) {
      for (const key of entry.keys) {
        expect(resolveThinkingForModel(key, 'none')).toEqual({
          thinking: entry.reasoningRequired ? 'low' : 'none',
          paramFallbackApplied: entry.reasoningRequired,
        });
      }
    }
  });

  it('suggests the lowest public effort for mandatory Grok and Qwen keys', () => {
    for (const key of ['openrouter:grok-4.6', 'openrouter:qwen3.8-max'] as const) {
      const result = validateModelSpec(key, { thinking: 'none' });
      const issues = result.ok ? result.warnings : result.issues;
      expect(issues.find((issue) => issue.code === 'REASONING_DISABLE_FORBIDDEN')?.suggestions).toEqual([
        `${key}?reason=low`,
      ]);
      if (result.ok) expect(result.effectiveThinking).toBe('low');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AWS Bedrock provider
// ─────────────────────────────────────────────────────────────────────────────

describe('bedrock model keys', () => {
  it('M1: should parse and resolve a bedrock key to its registry modelId', () => {
    const result = parseModelSpec('bedrock:claude-sonnet-4.5');
    expect(result.provider).toBe('bedrock');
    expect(result.bedrock).toBeUndefined();

    const config = getModel('bedrock:claude-sonnet-4.5');
    expect(config.provider).toBe('bedrock');
    expect(config.modelId).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
  });

  it('M1: should register the full initial bedrock model set', () => {
    const expected: Partial<Record<LLMModelKey, string>> = {
      'bedrock:claude-haiku-4.5': 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      'bedrock:claude-sonnet-4.5': 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
      'bedrock:claude-sonnet-4.6': 'us.anthropic.claude-sonnet-4-6',
      // opus-4.5 / opus-4.6 停用于 2026-09-05（input ≥ $5/M），见 model.types.ts
      // 'bedrock:claude-opus-4.5': 'us.anthropic.claude-opus-4-5-20251101-v1:0',
      // 'bedrock:claude-opus-4.6': 'us.anthropic.claude-opus-4-6-v1',
      'bedrock:kimi-k2.5': 'moonshotai.kimi-k2.5',
      'bedrock:kimi-k2-thinking': 'moonshot.kimi-k2-thinking',
      'bedrock:deepseek-v3.2': 'deepseek.v3.2',
      'bedrock:minimax-m2.5': 'minimax.minimax-m2.5',
      'bedrock:nova-pro': 'us.amazon.nova-pro-v1:0',
      'bedrock:nova-lite': 'us.amazon.nova-lite-v1:0',
      'bedrock:nova-2-lite': 'us.amazon.nova-2-lite-v1:0',
    };
    for (const [key, modelId] of Object.entries(expected)) {
      expect(isModelRegistered(key)).toBe(true);
      expect(getModelId(key as LLMModelKey)).toBe(modelId);
    }
  });

  it('M1: should mark kimi-k2-thinking and minimax-m2.5 as reasoningRequired', () => {
    expect(getModel('bedrock:kimi-k2-thinking').reasoningRequired).toBe(true);
    expect(getModel('bedrock:minimax-m2.5').reasoningRequired).toBe(true);
  });

  it('M2: should parse bedrock.serviceTier as provider-namespaced options', () => {
    const spec = 'bedrock:claude-haiku-4.5?bedrock.serviceTier=flex' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.provider).toBe('bedrock');
    expect(result.bedrock).toEqual({ serviceTier: 'flex' });
    expect(result.vertex).toBeUndefined();
    expect(result.openrouter).toBeUndefined();
  });

  it('M2: should parse all valid bedrock.serviceTier values', () => {
    for (const tier of ['default', 'reserved', 'priority', 'flex'] as const) {
      const result = parseModelSpec(`bedrock:claude-haiku-4.5?bedrock.serviceTier=${tier}` as LLMModelSpec);
      expect(result.bedrock).toEqual({ serviceTier: tier });
    }
  });

  it('M3: should ignore bedrock.serviceTier on non-bedrock providers with warning', () => {
    const spec = 'openrouter:claude-sonnet-4.5?bedrock.serviceTier=flex' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.provider).toBe('openrouter');
    expect(result.bedrock).toBeUndefined();
  });

  it.each(['standard', 'flex', 'priority'] as const)('parses google.serviceTier=%s', (serviceTier) => {
    const result = parseModelSpec(`google:gemini-3.8-flash?google.serviceTier=${serviceTier}`);
    expect(result.google).toEqual({ serviceTier });
  });

  it.each([
    'google:gemini-3.8-flash',
    'google:gemini-3.8-flash?google.serviceTier=default',
    'google:gemini-3.8-flash?google.serviceTier=FLEX',
    'vertex:gemini-3.8-flash?google.serviceTier=flex',
    'vertex-global:gemini-3.8-flash?google.serviceTier=flex',
    'openrouter:gemini-3.8-flash?google.serviceTier=flex',
    'bedrock:claude-haiku-4.5?google.serviceTier=flex',
  ] as const)('leaves google options unset for %p', (spec) => {
    expect(parseModelSpec(spec).google).toBeUndefined();
  });

  it.each([
    ['openrouter:gemini-3.8-flash?google.serviceTier=flex', 'provider=openrouter'],
    ['google:gemini-3.8-flash?google.serviceTier=turbo', '"turbo"'],
  ] as const)('warns about the ignored value in %p', async (spec, rejected) => {
    const lines: string[] = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void lines.push(record.message.join('')) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'warning' }],
    });
    try {
      parseModelSpec(spec);
    } finally {
      await resetLogTape();
    }
    // The parameter and what was rejected, not the wording around them
    expect(lines.filter((line) => line.includes('google.serviceTier'))).toEqual([expect.stringContaining(rejected)]);
  });

  it('M4: should ignore invalid bedrock.serviceTier value with warning', () => {
    const spec = 'bedrock:claude-haiku-4.5?bedrock.serviceTier=turbo' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.provider).toBe('bedrock');
    expect(result.bedrock).toBeUndefined();
  });

  it('N2: should keep a bedrock fallback model in the chain', () => {
    const spec = 'openrouter:gemini-3.5-flash?fallback=bedrock:claude-haiku-4.5' as LLMModelSpec;
    const result = parseModelSpec(spec);
    expect(result.fallbackModels).toEqual(['bedrock:claude-haiku-4.5']);
  });

  class TestBedrockConfig {
    @LLMModelField()
    BEDROCK_CHAIN_TEST_MODEL?: string;
  }
  void TestBedrockConfig;

  const withIsolatedBedrockEnv = (fn: () => void): void => {
    const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
    const savedSysKey = sysEnvMut.AI_BEDROCK_API_KEY;
    const keys = [
      'BEDROCK_CHAIN_TEST_MODEL',
      'AWS_BEARER_TOKEN_BEDROCK',
      'AWS_ACCESS_KEY_ID',
      'AWS_SECRET_ACCESS_KEY',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI',
      'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
      'AWS_WEB_IDENTITY_TOKEN_FILE',
    ] as const;
    const saved: Record<string, string | undefined> = {};
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    try {
      fn();
    } finally {
      if (savedSysKey === undefined) delete sysEnvMut.AI_BEDROCK_API_KEY;
      else sysEnvMut.AI_BEDROCK_API_KEY = savedSysKey;
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  };

  it('M13: validateModelKey should fail a bedrock key when no credentials are configured', () => {
    withIsolatedBedrockEnv(() => {
      process.env.BEDROCK_CHAIN_TEST_MODEL = 'bedrock:claude-haiku-4.5';
      expect(isProviderConfigured('bedrock')).toBe(false);
      const result = validateModelKey('bedrock:claude-haiku-4.5');
      expect(result.valid).toBe(false);
      expect(result.error).toContain('bedrock');
      expect(result.error).toContain('AI_BEDROCK_API_KEY');
      expect(result.error).toContain('AWS_CONTAINER_CREDENTIALS_FULL_URI');
      const specResult = validateModelSpec('bedrock:claude-haiku-4.5');
      expect(specResult.ok).toBe(false);
      if (!specResult.ok) {
        const specMessages = specResult.issues.map((i) => i.message).join('\n');
        expect(specMessages).toContain('AI_BEDROCK_API_KEY');
        expect(specMessages).toContain('AWS_CONTAINER_CREDENTIALS_FULL_URI');
      }
      const configResult = validateLLMConfiguration();
      expect(configResult.valid).toBe(false);
      const errorText = configResult.errors.join('\n');
      expect(errorText).toContain('BEDROCK_CHAIN_TEST_MODEL');
      expect(errorText).toContain('AI_BEDROCK_API_KEY');
      expect(errorText).toContain('AWS_CONTAINER_CREDENTIALS_FULL_URI');
      const warningText = configResult.warnings.join('\n');
      expect(warningText).toContain('bedrock');
      expect(warningText).toContain('AI_BEDROCK_API_KEY');
      expect(warningText).toContain('AWS_CONTAINER_CREDENTIALS_FULL_URI');
    });
  });

  it('M13: validateModelKey should pass a bedrock key when AI_BEDROCK_API_KEY is set', () => {
    withIsolatedBedrockEnv(() => {
      const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
      sysEnvMut.AI_BEDROCK_API_KEY = 'test-bedrock-key';
      expect(isProviderConfigured('bedrock')).toBe(true);
      const result = validateModelKey('bedrock:claude-haiku-4.5');
      expect(result.valid).toBe(true);
    });
  });

  it('M13: validateModelKey should pass a bedrock key when SigV4 env credentials are set', () => {
    withIsolatedBedrockEnv(() => {
      process.env.AWS_ACCESS_KEY_ID = 'test-akid';
      process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';
      expect(isProviderConfigured('bedrock')).toBe(true);
      const result = validateModelKey('bedrock:claude-haiku-4.5');
      expect(result.valid).toBe(true);
    });
  });

  it('M13: credential chain env vars satisfy isProviderConfigured, validateModelKey, validateModelSpec, and validateLLMConfiguration', () => {
    const chainVars = [
      ['AWS_CONTAINER_CREDENTIALS_FULL_URI', 'http://127.0.0.1:80/v1/credentials'],
      ['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/abc'],
      ['AWS_WEB_IDENTITY_TOKEN_FILE', '/var/run/secrets/eks.amazonaws.com/serviceaccount/token'],
    ] as const;

    for (const [key, validValue] of chainVars) {
      withIsolatedBedrockEnv(() => {
        process.env.BEDROCK_CHAIN_TEST_MODEL = 'bedrock:claude-haiku-4.5';
        process.env[key] = validValue;
        expect(isProviderConfigured('bedrock')).toBe(true);
        expect(validateModelKey('bedrock:claude-haiku-4.5').valid).toBe(true);
        expect(validateModelSpec('bedrock:claude-haiku-4.5').ok).toBe(true);
        const validConfig = validateLLMConfiguration();
        expect(validConfig.valid).toBe(true);
        expect(validConfig.errors).toEqual([]);
        expect(validConfig.warnings.join('\n')).not.toContain('bedrock');

        process.env[key] = '   ';
        expect(isProviderConfigured('bedrock')).toBe(false);
        expect(validateModelKey('bedrock:claude-haiku-4.5').valid).toBe(false);
        expect(validateLLMConfiguration().valid).toBe(false);
      });
    }
  });
});

describe('supportsForcedToolChoice', () => {
  // One rule: an Anthropic-family route AND reasoningRequired cannot be forced to call a tool.
  it('is false for a mandatory-reasoning Anthropic model on OpenRouter', () => {
    expect(supportsForcedToolChoice('openrouter:claude-sonnet-5.5')).toBe(false);
    expect(supportsForcedToolChoice('openrouter:anthropic/claude-sonnet-5.5')).toBe(false);
    // 5.6：live 探测已证实 OpenRouter 对 tool_choice:"required" 回 400（openrouter.2026-09-models.spec.live.ts）
    for (const key of [
      'openrouter:claude-sonnet-5.6',
      'openrouter:anthropic/claude-sonnet-5.6',
      'openrouter:claude-opus-5.6',
      'openrouter:anthropic/claude-opus-5.6',
    ] as const) {
      expect(supportsForcedToolChoice(key)).toBe(false);
    }
  });

  it('keeps the answer through a spec with params', () => {
    expect(supportsForcedToolChoice('openrouter:claude-sonnet-5.5?reason=medium')).toBe(false);
    expect(supportsForcedToolChoice('openrouter:claude-sonnet-5?reason=medium')).toBe(true);
  });

  it('is true for Anthropic models whose reasoning is optional', () => {
    expect(supportsForcedToolChoice('openrouter:claude-sonnet-5')).toBe(true);
    expect(supportsForcedToolChoice('openrouter:claude-sonnet-4.6')).toBe(true);
    expect(supportsForcedToolChoice('bedrock:claude-sonnet-4.6')).toBe(true);
    expect(supportsForcedToolChoice('bedrock:claude-haiku-4.5')).toBe(true);
  });

  it('is true for a mandatory-reasoning model that is not Anthropic-family', () => {
    expect(getModel('openrouter:minimax-m2.5').reasoningRequired).toBe(true);
    expect(supportsForcedToolChoice('openrouter:minimax-m2.5')).toBe(true);
    expect(supportsForcedToolChoice('openrouter:grok-4.5')).toBe(true);
  });

  it('is true for a non-reasoning-required model of any family', () => {
    expect(supportsForcedToolChoice('openrouter:grok-4.3')).toBe(true);
  });

  it('applies the same rule to every registered Anthropic-family mandatory-reasoning key', () => {
    const anthropicFamily = /(^|[./])anthropic[./]|^claude-/i;
    for (const key of getRegisteredModels()) {
      const config = getModel(key as LLMModelKey);
      const expected = !(config.reasoningRequired === true && anthropicFamily.test(config.modelId));
      expect(supportsForcedToolChoice(key as LLMModelKey)).toBe(expected);
    }
  });
});

describe('DeepSeek V4.1 Flash 1017 (:nitro)', () => {
  it('registers canonical and shorthand :nitro aliases without mandatory reasoning', () => {
    for (const key of [
      'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      'openrouter:deepseek-v4.1-flash-1017:nitro',
    ] as const) {
      expect(isModelRegistered(key)).toBe(true);
      expect(getModel(key)).toEqual({
        provider: 'openrouter',
        modelId: 'deepseek/deepseek-v4.1-flash-1017:nitro',
        imageInput: true,
      });
      expect(isReasoningMandatory(key)).toBe(false);
      expect(supportsForcedToolChoice(key)).toBe(true);
    }
  });

  it('parses and validates ?reason=none without fallback', () => {
    const spec: LLMModelSpec = 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro?reason=none';
    const parsed = parseModelSpec(spec);

    expect(parsed.key).toBe('openrouter:deepseek/deepseek-v4.1-flash-1017:nitro');
    expect(parsed.provider).toBe('openrouter');
    expect(parsed.thinking).toBe('none');
    expect(parsed.invalidReason).toBeUndefined();
    expect(resolveThinkingForModel(parsed.key, 'none')).toEqual({
      thinking: 'none',
      paramFallbackApplied: false,
    });

    const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
    const savedKey = sysEnvMut.AI_OPENROUTER_API_KEY;
    sysEnvMut.AI_OPENROUTER_API_KEY = 'test-openrouter-key';
    try {
      const validation = validateModelSpec(spec);
      expect(validation).toEqual({
        ok: true,
        parsed,
        warnings: [],
        effectiveThinking: 'none',
      });
    } finally {
      sysEnvMut.AI_OPENROUTER_API_KEY = savedKey;
    }
  });
});

describe('getModel: a deprecated model still in use', () => {
  const lines: string[] = [];

  beforeEach(async () => {
    lines.length = 0;
    await resetLogTape();
    await configure({
      sinks: { capture: (record) => void lines.push(`${record.level} ${record.message.join('')}`) },
      loggers: [
        { category: [APP_NAME], lowestLevel: 'warning', sinks: ['capture'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
      ],
    });
  });
  afterEach(() => resetLogTape());

  it('is reported once, with its key, and resolves as before', () => {
    const key = 'test:deprecated-once' as LLMModelKey;
    registerModel(key, { provider: 'test', modelId: 'test/deprecated-once', imageInput: false, deprecated: true });

    expect(getModel(`${key}?reason=low`).modelId).toBe('test/deprecated-once');
    getModel(key);
    expect(lines).toEqual([expect.stringMatching(/^warning .*test:deprecated-once.* is deprecated and still in use/)]);
  });

  it('says nothing about an active model', () => {
    const key = 'test:active-first-use' as LLMModelKey;
    registerModel(key, { provider: 'test', modelId: 'test/active', imageInput: false });
    getModel(key);
    expect(lines).toEqual([]);
  });
});

describe('bedrock:claude-sonnet-5.6', () => {
  it('is registered next to 4.6, with mandatory reasoning and no forced tool choice', () => {
    expect([isModelRegistered('bedrock:claude-sonnet-5.6'), isModelRegistered('bedrock:claude-sonnet-4.6')]).toEqual([
      true,
      true,
    ]);
    expect(isReasoningMandatory('bedrock:claude-sonnet-5.6')).toBe(true);
    expect(supportsForcedToolChoice('bedrock:claude-sonnet-5.6')).toBe(false);
  });
});

describe('imageInput: the registry states which models accept images', () => {
  it('is a boolean on every registered model', () => {
    const registered = getRegisteredModels().filter(isModelRegistered);
    expect(registered.length).toBeGreaterThan(0);
    const missing = registered.filter((key) => typeof getModel(key).imageInput !== 'boolean');
    expect(missing).toEqual([]);
  });

  it('refuses a registration that omits it or passes a non-boolean', () => {
    const attempts = [
      // @ts-expect-error imageInput is required: `bun run verify` fails here if it ever becomes optional
      () => registerModel('test:no-image-fact', { provider: 'test', modelId: 'test/x' }),
      // @ts-expect-error imageInput must be a boolean
      () => registerModel('test:string-image-fact', { provider: 'test', modelId: 'test/x', imageInput: 'yes' }),
    ];
    for (const attempt of attempts) {
      expect(attempt).toThrow(
        expect.objectContaining({ oopsCode: 'GN11', internalDetails: expect.stringContaining('imageInput') }),
      );
    }
    expect([isModelRegistered('test:no-image-fact'), isModelRegistered('test:string-image-fact')]).toEqual([
      false,
      false,
    ]);
  });
});

describe('supportsImageInput', () => {
  const sees = 'openrouter:claude-sonnet-5.6';
  const textOnly = 'openrouter:deepseek-v3.2';

  it.each([
    sees,
    `  ${sees}  `,
    'bedrock:claude-sonnet-4.6',
    'bedrock:claude-sonnet-5.6',
    'google:gemini-3.8-flash',
    'openrouter:openrouter/auto',
    `${sees}?reason=low&fallback=google:gemini-3.8-flash,bedrock:claude-sonnet-4.6`,
    `${sees}?reason=none&retry=0&timeout=1000&openrouter.routing=latency`,
    'vertex:gemini-3.8-flash?vertex.tier=flex&vertex.requestType=shared',
    'bedrock:claude-sonnet-4.6?bedrock.serviceTier=flex',
    'google:gemini-3.8-flash?google.serviceTier=flex',
  ])('accepts %p', (spec) => {
    expect(supportsImageInput(spec)).toBe(true);
  });

  it.each([
    textOnly,
    'openrouter:qwen3.7-max',
    'bedrock:deepseek-v3.2',
    'openrouter:not-registered',
    `${sees}?fallback=google:gemini-3.8-flash,${textOnly}`,
    `${sees}?fallback=openrouter:not-registered`,
    `${sees}?tier=flex`,
    '',
    '   ',
  ])('rejects %p', (spec) => {
    expect(supportsImageInput(spec)).toBe(false);
  });

  it('does not borrow DEFAULT_LLM_MODEL for an unknown key in production', () => {
    const saved = { env: SysEnv.ENV, fallback: process.env.DEFAULT_LLM_MODEL };
    SysEnv.ENV = 'prd';
    process.env.DEFAULT_LLM_MODEL = sees;
    try {
      // The premise: getModel answers an unknown key with the image-capable default here
      // @ts-expect-error an unregistered key, as an untyped caller would pass it
      expect(getModel('openrouter:not-registered').imageInput).toBe(true);
      expect(supportsImageInput('openrouter:not-registered')).toBe(false);
      expect(filterImageInputModelSpec('openrouter:not-registered')).toBeNull();
    } finally {
      SysEnv.ENV = saved.env;
      if (saved.fallback === undefined) delete process.env.DEFAULT_LLM_MODEL;
      else process.env.DEFAULT_LLM_MODEL = saved.fallback;
    }
  });
});

describe('filterImageInputModelSpec', () => {
  it('fails closed on a value that is not a string, as does supportsImageInput', () => {
    // @ts-expect-error a JavaScript caller can pass an unset setting
    expect(supportsImageInput(undefined)).toBe(false);
    // @ts-expect-error a JavaScript caller can pass an unset setting
    expect(filterImageInputModelSpec(undefined)).toBeNull();
  });

  const primary = 'openrouter:claude-sonnet-5.6';
  const gemini = 'google:gemini-3.8-flash';
  const claude = 'bedrock:claude-sonnet-4.6';
  const textOnly = 'openrouter:deepseek-v3.2';
  const otherTextOnly = 'openrouter:qwen3.7-max';

  it.each(['openrouter:deepseek-v3.2', 'openrouter:not-registered', `${textOnly}?fallback=${gemini}`, '', '   '])(
    'returns null when the primary cannot take images: %p',
    (spec) => {
      expect(filterImageInputModelSpec(spec)).toBeNull();
    },
  );

  it('returns null for a removed parameter', () => {
    expect(filterImageInputModelSpec(`${primary}?tier=flex&fallback=${gemini}`)).toBeNull();
  });

  it('keeps a plain key as it is', () => {
    expect(filterImageInputModelSpec(` ${primary} `)).toEqual({
      model: primary,
      primaryKey: primary,
      allowedModels: [primary],
      droppedFallbacks: [],
    });
  });

  it('drops text-only and unregistered fallbacks once each, in order, and keeps the other parameters', () => {
    const result = filterImageInputModelSpec(
      `${primary}?reason=low&fallback=${otherTextOnly},${gemini},openrouter:not-registered,${otherTextOnly},${textOnly}` +
        '&openrouter.routing=latency',
    );
    expect(result).toEqual({
      model: `${primary}?reason=low&openrouter.routing=latency&fallback=google%3Agemini-3.8-flash`,
      primaryKey: primary,
      allowedModels: [primary, gemini],
      droppedFallbacks: [otherTextOnly, 'openrouter:not-registered', textOnly],
    });
  });

  it('leaves only the primary and its parameters when every fallback is dropped', () => {
    expect(filterImageInputModelSpec(`${primary}?fallback=${textOnly}&reason=low`)).toEqual({
      model: `${primary}?reason=low`,
      primaryKey: primary,
      allowedModels: [primary],
      droppedFallbacks: [textOnly],
    });
  });

  it('skips the primary and duplicates among the fallbacks', () => {
    const result = filterImageInputModelSpec(
      `${primary}?fallback=${primary}, ${gemini},${claude},${gemini},${textOnly}&retry=2`,
    );
    expect([result?.allowedModels, result?.droppedFallbacks]).toEqual([[primary, gemini, claude], [textOnly]]);
    expect(parseModelSpec(result!.model)).toEqual(parseModelSpec(`${primary}?retry=2&fallback=${gemini},${claude}`));
  });

  it('writes back a fallback key containing "+" so that it still names that model', () => {
    registerModel('test:sees+plus', { provider: 'test', modelId: 'test/plus', imageInput: true });
    const result = filterImageInputModelSpec(`${primary}?fallback=${encodeURIComponent('test:sees+plus')}`);
    expect(parseModelSpec(result!.model).fallbackModels.map(String)).toEqual(['test:sees+plus']);
  });

  it('does not let "&" inside a fallback key turn into a parameter', () => {
    const key = 'openrouter:gpt-4o-mini&retry=5';
    registerModel(key, { provider: 'openrouter', modelId: 'openai/gpt-4o-mini', imageInput: true });
    const result = filterImageInputModelSpec(`${primary}?fallback=${encodeURIComponent(key)}&retry=2`);
    const parsed = parseModelSpec(result!.model);
    expect([parsed.fallbackModels.map(String), parsed.maxRetries]).toEqual([[key], 2]);
  });
});

describe('image input: what parseModelSpec tolerates is refused', () => {
  const sees = 'openrouter:claude-sonnet-5.6';

  it.each([
    `${sees}?fallback=google:gemini-3.8-flash&fallback=openrouter:deepseek-v3.2`,
    `${sees}?fallback=google:gemini-3.8-flash&fallback=openrouter:not-registered`,
    `${sees}?reason=ultra`,
    `${sees}?retry=-1`,
    `${sees}?timeout=1`,
    'vertex:gemini-3.8-flash?vertex.tier=bogus',
    'vertex:gemini-3.8-flash?vertex.requestType=bogus',
    'bedrock:claude-sonnet-4.6?bedrock.serviceTier=bogus',
    `${sees}?vertex.tier=flex`,
    `${sees}?vertex.requestType=shared`,
    `${sees}?bedrock.serviceTier=flex`,
    'google:gemini-3.8-flash?openrouter.routing=latency',
    'google:gemini-3.8-flash?google.serviceTier=bogus',
    'google:gemini-3.8-flash?google.serviceTier=flex&google.serviceTier=priority',
    `${sees}?google.serviceTier=flex`,
  ])('refuses %p in both functions', (spec) => {
    // The premise: the spec passes the lenient check, so the refusal comes from the strict one
    expect(isModelSpecValid(spec)).toBe(true);
    expect([supportsImageInput(spec), filterImageInputModelSpec(spec)]).toEqual([false, null]);
  });
});

describe('image input: parameters are read strictly', () => {
  const sees = 'openrouter:claude-sonnet-5.6';

  it('accepts a routing profile only once it is registered', () => {
    const spec = `${sees}?openrouter.routing=image-input-test-profile`;
    expect([supportsImageInput(spec), filterImageInputModelSpec(spec)]).toEqual([false, null]);
    registerOpenRouterRoutingProfile('image-input-test-profile', { kind: 'auto' });
    expect([supportsImageInput(spec), filterImageInputModelSpec(spec)?.model]).toEqual([true, spec]);
  });

  it('refuses a routing profile nobody registered', () => {
    const spec = `${sees}?openrouter.routing=fast`;
    expect([supportsImageInput(spec), filterImageInputModelSpec(spec)]).toEqual([false, null]);
  });

  it.each([
    ['openrouter:gpt-4o-mini', 'reason=low', 'reason=ultra'],
    ['openrouter:gpt-4o-mini', 'retry=2', 'retry=-1'],
    ['openrouter:gpt-4o-mini', 'timeout=1000', 'timeout=1'],
    ['vertex:gemini-3.8-flash', 'vertex.tier=flex', 'vertex.tier=bogus'],
    ['vertex:gemini-3.8-flash', 'vertex.requestType=shared', 'vertex.requestType=bogus'],
    ['bedrock:claude-sonnet-4.6', 'bedrock.serviceTier=flex', 'bedrock.serviceTier=bogus'],
    ['openrouter:gpt-4o-mini', 'openrouter.routing=latency', 'openrouter.routing=bogus'],
  ])('refuses a repeated parameter on %s: %s then %s', (key, first, second) => {
    expect(supportsImageInput(`${key}?${first}`)).toBe(true);
    const spec = `${key}?${first}&${second}`;
    expect([supportsImageInput(spec), filterImageInputModelSpec(spec)]).toEqual([false, null]);
  });
});

describe('reason=minimal capability, route by route', () => {
  // [key, what none resolves to, what an explicit minimal resolves to]
  it.each([
    ['google:gemini-helium', 'minimal', 'minimal'],
    ['openrouter:gemini-helium', 'minimal', 'minimal'],
    ['openrouter:google/gemini-helium', 'minimal', 'minimal'],
    ['openrouter:gemini-3.5-flash', 'minimal', 'minimal'],
    ['openrouter:google/gemini-3.5-flash', 'minimal', 'minimal'],
    ['openrouter:gemini-3.5-flash-lite', 'minimal', 'minimal'],
    ['openrouter:google/gemini-3.5-flash-lite', 'minimal', 'minimal'],
    ['openrouter:gemini-3.6-flash', 'minimal', 'minimal'],
    ['openrouter:google/gemini-3.6-flash', 'minimal', 'minimal'],
    ['openrouter:gemini-3-flash-preview', 'none', 'minimal'],
    ['openrouter:google/gemini-3-flash-preview', 'none', 'minimal'],
    ['google:gemini-3-flash-preview', 'none', 'minimal'],
    ['openrouter:gemini-3.1-flash-lite', 'none', 'minimal'],
    ['openrouter:google/gemini-3.1-flash-lite', 'none', 'minimal'],
    ['google:gemini-3.1-flash-lite', 'none', 'minimal'],
    ['google:gemini-3.5-flash', 'none', 'minimal'],
    ['google:gemini-3.5-flash-lite', 'none', 'minimal'],
    ['google:gemini-3.6-flash', 'none', 'minimal'],
    ['google:gemini-4-neon', 'low', 'low'],
    ['google:gemini-4-hydrogen', 'low', 'low'],
    ['google:gemini-4-carbon', 'low', 'low'],
    ['openrouter:gemini-4-neon', 'low', 'low'],
    ['openrouter:gemini-4-hydrogen', 'low', 'low'],
    ['openrouter:gemini-4-carbon', 'low', 'low'],
    ['google:gemini-3.8-flash', 'low', 'low'],
    ['openrouter:gemini-3.8-flash', 'low', 'low'],
    ['openrouter:gemini-3.7-flash', 'low', 'low'],
    ['google:gemini-2.5-flash', 'none', 'low'],
    ['google:gemini-3.7-flash', 'none', 'low'],
    ['bedrock:claude-sonnet-4.6', 'none', 'low'],
    ['bedrock:claude-sonnet-5.6', 'low', 'low'],
    // vertex routes are deliberately unchanged
    ['vertex:gemini-helium', 'low', 'low'],
    ['vertex-global:gemini-helium', 'low', 'low'],
    ['vertex:gemini-3.5-flash', 'none', 'low'],
  ] as const)('%s: none → %s, minimal → %s', (key, forNone, forMinimal) => {
    expect([resolveThinkingForModel(key, 'none'), resolveThinkingForModel(key, 'minimal')]).toEqual([
      { thinking: forNone, paramFallbackApplied: forNone !== 'none' },
      { thinking: forMinimal, paramFallbackApplied: forMinimal !== 'minimal' },
    ]);
  });

  it.each([
    ['openrouter:gemini-4-neon?reason=minimal', ['REASONING_EFFORT_UNSUPPORTED']],
    ['openrouter:gemini-4-neon', ['REASONING_DISABLE_FORBIDDEN']],
    ['openrouter:gemini-helium?reason=minimal', []],
  ] as const)('validateModelSpec(%s) reports %p', (spec, codes) => {
    const result = validateModelSpec(spec);
    const issues = result.ok ? result.warnings : result.issues;
    const reported: string[] = issues.map((issue) => issue.code);
    expect(reported.filter((code) => code !== 'PROVIDER_NOT_CONFIGURED')).toEqual([...codes]);
  });
});

describe('reason=minimal on a model without it', () => {
  it('validates as a supported value that is raised, not as an unknown one', () => {
    const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
    const savedKey = sysEnvMut.AI_OPENROUTER_API_KEY;
    sysEnvMut.AI_OPENROUTER_API_KEY = 'test-openrouter-key';
    try {
      const result = validateModelSpec('openrouter:gemini-4-neon?reason=minimal');
      expect(result).toMatchObject({
        ok: true,
        effectiveThinking: 'low',
        warnings: [
          { code: 'REASONING_EFFORT_UNSUPPORTED', message: expect.stringContaining('"minimal" adjusted to "low"') },
        ],
      });
      expect(result.ok && result.parsed.invalidReason).toBeUndefined();
    } finally {
      sysEnvMut.AI_OPENROUTER_API_KEY = savedKey;
    }
  });
});
