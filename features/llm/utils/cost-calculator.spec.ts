/**
 * Bedrock 成本计算测试（spec N3）
 *
 * bedrock key 通过 registry modelId 解析定价，不做字符串推导；
 * 未注册/未定价的模型返回 null。
 */

import 'reflect-metadata';

import { getModelsByProvider } from '../types/model.types';
import { extractVerifiedTokenCounts, getCostFromUsage } from './cost-calculator';

import { describe, expect, it } from 'bun:test';

describe('pricing table coverage', () => {
  it('estimates the bare Gemma 4 31B OpenRouter ID only when no actual cost is reported', () => {
    const model = 'google/gemma-4-31b-it';
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, model)).toBe(0.1);
    expect(getCostFromUsage({ inputTokens: 0, outputTokens: 1_000_000 }, model)).toBe(0.34);
    expect(getCostFromUsage({ inputTokens: 1_000_000, cost: 0.4 }, model)).toBe(0.4);
    expect(getCostFromUsage({ inputTokens: 1_000_000 }, model + ':free')).toBeNull();
  });

  it('prices Gemini Helium at standard input and output rates across routes', () => {
    for (const key of [
      'google:gemini-helium',
      'vertex:gemini-helium',
      'vertex-global:gemini-helium',
      'openrouter:gemini-helium',
      'openrouter:google/gemini-helium',
    ] as const) {
      expect(getCostFromUsage({ inputTokens: 100_000, outputTokens: 0 }, key)).toBeCloseTo(0.15);
      expect(getCostFromUsage({ inputTokens: 0, outputTokens: 100_000 }, key)).toBeCloseTo(0.75);
    }
  });

  // 路由器模型没有静态定价：底层模型按请求决定，成本以 API 返回值为准。
  const DYNAMIC_PRICING = ['openrouter:openrouter/auto'];

  it('resolves a cost for every registered openrouter key', () => {
    // 守两类静默失效：①表里漏定价 ②key→modelId 映射把 key 推导到不存在的条目
    // （stepfun 曾因不在前缀白名单里而恒返回 null）
    const usage = { inputTokens: 1_000_000, outputTokens: 0 };
    const unresolved = getModelsByProvider('openrouter')
      .filter((key) => !DYNAMIC_PRICING.includes(key))
      .filter((key) => getCostFromUsage(usage, key) === null);
    expect(unresolved).toEqual([]);
  });

  it('returns no static cost for a router model, so callers use the provider-reported cost', () => {
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, 'openrouter:openrouter/auto')).toBeNull();
  });
});

describe('getCostFromUsage bedrock', () => {
  it('resolves pricing for bedrock keys via the registry modelId', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // us.anthropic.claude-sonnet-4-5-20250929-v1:0: $3/$15 per 1M
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5')).toBe(18);
  });

  it('resolves pricing for on-demand bedrock models', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // moonshotai.kimi-k2.5: $0.6/$3 per 1M
    expect(getCostFromUsage(usage, 'bedrock:kimi-k2.5')).toBeCloseTo(3.6);
    // deepseek.v3.2: $0.62/$1.85 per 1M
    expect(getCostFromUsage(usage, 'bedrock:deepseek-v3.2')).toBeCloseTo(2.47);
  });

  it('returns null for unregistered openrouter keys instead of guessing from the key string', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // 曾经这里按前缀猜 modelId（claude-* → anthropic/claude-*），于是未注册的
    // 'claude-4-opus' 也能命中定价表。猜测的代价是每加一家 provider 都要记得补一行 if，
    // stepfun 漏了就让它的成本恒为 null —— 已改为只认 registry。
    expect(getCostFromUsage(usage, 'openrouter:claude-4-opus')).toBeNull();
    expect(getCostFromUsage(usage, 'openrouter:no-such-model')).toBeNull();
  });

  it('resolves google direct keys through the registry too', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // google 分支曾把 key 的后半段直接当 modelId（不经 registry）。当前注册表里
    // 简称恰好都等于 modelId，所以行为等价；这条守的是「未注册即 null」这个统一约束，
    // 避免未来某个 google key 的 modelId 与简称不同时又走回猜的老路。
    expect(getCostFromUsage(usage, 'google:gemini-2.5-flash')).toBeCloseTo(2.8);
    expect(getCostFromUsage(usage, 'google:no-such-model')).toBeNull();
  });

  it('returns null for unregistered bedrock keys instead of throwing', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(getCostFromUsage(usage, 'bedrock:no-such-model')).toBeNull();
  });

  it('prefers API-returned cost over manual calculation', () => {
    const usage = { cost: 0.123, inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5')).toBe(0.123);
  });

  it('applies flex tier multiplier (50% of on-demand)', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // $3/$15 standard → flex: $1.5/$7.5
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5', { bedrockServiceTier: 'flex' })).toBe(9);
  });

  it('applies priority tier multiplier (1.75x of on-demand)', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // $3/$15 standard → priority: $5.25/$26.25
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5', { bedrockServiceTier: 'priority' })).toBe(31.5);
  });

  it('returns null for reserved tier (commitment-based, not per-token)', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5', { bedrockServiceTier: 'reserved' })).toBeNull();
  });

  it('default tier keeps standard pricing and non-bedrock providers ignore tier context', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(getCostFromUsage(usage, 'bedrock:claude-sonnet-4.5', { bedrockServiceTier: 'default' })).toBe(18);
    // openrouter key 不受 bedrockServiceTier 影响（google/gemini-3.5-flash: $1.5/$9）
    expect(getCostFromUsage(usage, 'openrouter:gemini-3.5-flash', { bedrockServiceTier: 'flex' })).toBeCloseTo(10.5);
  });

  it('uses OpenRouter standard pricing for both Gemini 3.6 Flash aliases', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // 2027-01-01 google-ai-studio standard：$1.50/M input + $7.50/M output。
    expect(getCostFromUsage(usage, 'openrouter:gemini-3.6-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'openrouter:google/gemini-3.6-flash')).toBeCloseTo(9);
  });

  it('resolves direct Vertex pricing through the registered modelId', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    expect(getCostFromUsage(usage, 'vertex:gemini-3.6-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'vertex-global:gemini-3.6-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'vertex:gemini-3.5-flash')).toBeCloseTo(10.5);
    expect(getCostFromUsage(usage, 'vertex-global:gemini-3.5-flash')).toBeCloseTo(10.5);
    expect(getCostFromUsage(usage, 'vertex:gemini-3.5-flash-lite')).toBeCloseTo(2.8);
    expect(getCostFromUsage(usage, 'vertex-global:gemini-3.5-flash-lite')).toBeCloseTo(2.8);
    expect(getCostFromUsage(usage, 'vertex:gemini-3.7-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'vertex:gemini-3.8-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'vertex-global:gemini-3.8-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'google:gemini-3.8-flash')).toBeCloseTo(9);
    expect(getCostFromUsage(usage, 'vertex:no-such-model')).toBeNull();
  });
});

describe('getCostFromUsage OpenRouter 2026-07 catalog additions', () => {
  const pricingCases = [
    {
      keys: ['openrouter:gemini-3.5-flash-lite', 'openrouter:google/gemini-3.5-flash-lite'],
      expected: 0.28,
    },
    { keys: ['openrouter:claude-sonnet-5', 'openrouter:anthropic/claude-sonnet-5'], expected: 1.2 },
    { keys: ['openrouter:claude-sonnet-5.5', 'openrouter:anthropic/claude-sonnet-5.5'], expected: 1.2 },
    { keys: ['openrouter:claude-sonnet-5.6', 'openrouter:anthropic/claude-sonnet-5.6'], expected: 1.2 },
    { keys: ['openrouter:gpt-5.6-luna', 'openrouter:openai/gpt-5.6-luna'], expected: 0.14 },
    { keys: ['openrouter:gpt-6-luna', 'openrouter:openai/gpt-6-luna'], expected: 0.06 },
    { keys: ['openrouter:glm-5.3-flash', 'openrouter:z-ai/glm-5.3-flash'], expected: 0.04333 },
    { keys: ['openrouter:gemma-4-31b-it', 'openrouter:google/gemma-4-31b-it'], expected: 0.044 },
    { keys: ['openrouter:gpt-5.6-terra', 'openrouter:openai/gpt-5.6-terra'], expected: 1.4 },
    { keys: ['openrouter:gpt-5.6-sol', 'openrouter:openai/gpt-5.6-sol'], expected: 1.2 },
    { keys: ['openrouter:grok-4.5', 'openrouter:x-ai/grok-4.5'], expected: 0.8 },
    { keys: ['openrouter:kimi-k3', 'openrouter:moonshotai/kimi-k3'], expected: 1.53 },
    { keys: ['openrouter:claude-opus-5.5', 'openrouter:anthropic/claude-opus-5.5'], expected: 2.4 },
    { keys: ['openrouter:claude-opus-5.6', 'openrouter:anthropic/claude-opus-5.6'], expected: 2.4 },
    { keys: ['openrouter:grok-4.7', 'openrouter:x-ai/grok-4.7'], expected: 0.64 },
    { keys: ['openrouter:command-a-plus', 'openrouter:cohere/command-a-plus'], expected: 0.18 },
    { keys: ['openrouter:gpt-6-sol', 'openrouter:openai/gpt-6-sol'], expected: 1.2 },
    { keys: ['openrouter:gpt-6-sol-pro', 'openrouter:openai/gpt-6-sol-pro'], expected: 1.2 },
    { keys: ['openrouter:gpt-6-luna', 'openrouter:openai/gpt-6-luna'], expected: 0.06 },
    { keys: ['openrouter:gpt-6-luna-pro', 'openrouter:openai/gpt-6-luna-pro'], expected: 0.06 },
    { keys: ['openrouter:gpt-6.1-terra', 'openrouter:openai/gpt-6.1-terra'], expected: 0.6 },
  ] as const;

  it('uses standard per-token fallback pricing for shorthand and canonical aliases', () => {
    // 100K input stays below the GPT-5.6/GPT-6/Grok long-context thresholds.
    const usage = { inputTokens: 100_000, outputTokens: 100_000 };
    for (const { keys, expected } of pricingCases) {
      for (const key of keys) {
        expect(getCostFromUsage(usage, key)).toBeCloseTo(expected);
      }
    }
  });

  it('applies GPT-5.6 long-context rates to both aliases above 272K input tokens', () => {
    const usage = { inputTokens: 300_000, outputTokens: 100_000 };
    const cases = [
      { keys: ['openrouter:gpt-5.6-luna', 'openrouter:openai/gpt-5.6-luna'], expected: 0.3 },
      { keys: ['openrouter:gpt-5.6-terra', 'openrouter:openai/gpt-5.6-terra'], expected: 3.0 },
      { keys: ['openrouter:gpt-5.6-sol', 'openrouter:openai/gpt-5.6-sol'], expected: 2.7 },
      { keys: ['openrouter:gpt-6-sol', 'openrouter:openai/gpt-6-sol'], expected: 2.7 },
      { keys: ['openrouter:gpt-6-sol-pro', 'openrouter:openai/gpt-6-sol-pro'], expected: 2.7 },
      { keys: ['openrouter:gpt-6-luna', 'openrouter:openai/gpt-6-luna'], expected: 0.135 },
      { keys: ['openrouter:gpt-6-luna-pro', 'openrouter:openai/gpt-6-luna-pro'], expected: 0.135 },
      { keys: ['openrouter:gpt-6.1-terra', 'openrouter:openai/gpt-6.1-terra'], expected: 1.35 },
    ] as const;

    for (const { keys, expected } of cases) {
      for (const key of keys) {
        expect(getCostFromUsage(usage, key)).toBeCloseTo(expected);
      }
    }
  });

  it('keeps GPT-5.6 standard rates at 272K and switches only above the threshold', () => {
    expect(getCostFromUsage({ inputTokens: 272_000, outputTokens: 100_000 }, 'openrouter:gpt-5.6-luna')).toBeCloseTo(
      0.1744,
    );
    expect(getCostFromUsage({ inputTokens: 272_001, outputTokens: 100_000 }, 'openrouter:gpt-5.6-luna')).toBeCloseTo(
      0.2888004,
    );
  });

  it('keeps Grok 4.5 standard rates at 200K and applies long-context rates above it', () => {
    for (const key of ['openrouter:grok-4.5', 'openrouter:x-ai/grok-4.5']) {
      expect(getCostFromUsage({ inputTokens: 200_000, outputTokens: 100_000 }, key)).toBeCloseTo(1);
      expect(getCostFromUsage({ inputTokens: 200_001, outputTokens: 100_000 }, key)).toBeCloseTo(2.000004);
    }
  });
});

describe('getCostFromUsage OpenRouter 2026-08 catalog additions', () => {
  const pricingCases = [
    // opus-4.8 / opus-5 停用于 2026-09-05，见 model.types.ts
    // { keys: ['openrouter:claude-opus-4.8', 'openrouter:anthropic/claude-opus-4.8'], expected: 3 },
    // { keys: ['openrouter:claude-opus-5', 'openrouter:anthropic/claude-opus-5'], expected: 3 },
    { keys: ['openrouter:grok-4.6', 'openrouter:x-ai/grok-4.6'], expected: 0.8 },
    { keys: ['openrouter:qwen3.7-flash', 'openrouter:qwen/qwen3.7-flash'], expected: 0.016 },
    { keys: ['openrouter:qwen3.8-max', 'openrouter:qwen/qwen3.8-max'], expected: 0.8 },
    { keys: ['openrouter:minimax-m3', 'openrouter:minimax/minimax-m3'], expected: 0.119 },
    { keys: ['openrouter:kimi-k2.7-code', 'openrouter:moonshotai/kimi-k2.7-code'], expected: 0.37125 },
    { keys: ['openrouter:gemini-3.7-flash', 'openrouter:google/gemini-3.7-flash'], expected: 0.9 },
    { keys: ['openrouter:gemini-3.8-flash', 'openrouter:google/gemini-3.8-flash'], expected: 0.9 },
  ] as const;

  it('uses standard per-token fallback pricing for shorthand and canonical aliases', () => {
    const usage = { inputTokens: 100_000, outputTokens: 100_000 };
    for (const { keys, expected } of pricingCases) {
      for (const key of keys) {
        expect(getCostFromUsage(usage, key)).toBeCloseTo(expected);
      }
    }
  });

  it('keeps Grok 4.6 standard rates at 200K and applies long-context rates above it', () => {
    for (const key of ['openrouter:grok-4.6', 'openrouter:x-ai/grok-4.6']) {
      expect(getCostFromUsage({ inputTokens: 200_000, outputTokens: 100_000 }, key)).toBeCloseTo(1);
      expect(getCostFromUsage({ inputTokens: 200_001, outputTokens: 100_000 }, key)).toBeCloseTo(2.000004);
    }
  });
});

describe('getCostFromUsage Grok 4.20 long-context', () => {
  it('keeps standard rates at 200K input and switches input and output rates only above it', () => {
    for (const key of ['openrouter:grok-4.20', 'openrouter:x-ai/grok-4.20']) {
      expect(getCostFromUsage({ inputTokens: 200_000, outputTokens: 100_000 }, key)).toBeCloseTo(0.5);
      expect(getCostFromUsage({ inputTokens: 200_001, outputTokens: 100_000 }, key)).toBeCloseTo(1.0000025);
    }
  });
});

describe('getCostFromUsage requires an execution model key', () => {
  it('T-S5.6-root-4: rejects routing specifications without masking the missing actual model', () => {
    const usage = { inputTokens: 2426, outputTokens: 215 };
    for (const key of [
      'vertex:gemini-3.8-flash?fallback=openrouter:gemini-3.8-flash',
      'vertex:gemini-3.8-flash?thinking=low&fallback=openrouter:gemini-3.8-flash',
      'vertex:nonexistent-model?fallback=openrouter:gemini-3.8-flash',
    ])
      expect(getCostFromUsage(usage, key)).toBeNull();
  });
});

describe('getCostFromUsage DeepSeek V4.1 Flash 1017 (:nitro)', () => {
  it('resolves catalog fallback pricing for both :nitro aliases and bare modelId', () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
    // Catalog rate: $0.045/M input + $0.25/M output = $0.295
    expect(getCostFromUsage(usage, 'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro')).toBeCloseTo(0.295);
    expect(getCostFromUsage(usage, 'openrouter:deepseek-v4.1-flash-1017:nitro')).toBeCloseTo(0.295);
    expect(getCostFromUsage(usage, 'deepseek/deepseek-v4.1-flash-1017:nitro')).toBeCloseTo(0.295);
  });

  it('rejects ?reason=none query string per execution-key contract and prefers reported cost', () => {
    expect(
      getCostFromUsage(
        { inputTokens: 1_000_000, outputTokens: 1_000_000 },
        'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro?reason=none',
      ),
    ).toBeNull();
    expect(
      getCostFromUsage(
        { cost: 0.42, inputTokens: 1_000_000, outputTokens: 1_000_000 },
        'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
      ),
    ).toBe(0.42);
  });
});

describe('getCostFromUsage: Claude Sonnet 5.6 on Bedrock, with cache pricing', () => {
  const key = 'bedrock:claude-sonnet-5.6';
  // inputTokens is the total the Bedrock adapter reports: noCache + cacheRead + cacheWrite
  const cached = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    inputTokenDetails: { noCacheTokens: 500_000, cacheReadTokens: 300_000, cacheWriteTokens: 200_000 },
  };
  const cachedInputCost = 0.5 * 2.2 + 0.3 * 0.11 + 0.2 * 2.75;

  it('prices uncached input and output', () => {
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, key)).toBeCloseTo(2.2, 10);
    expect(getCostFromUsage({ inputTokens: 0, outputTokens: 1_000_000 }, key)).toBeCloseTo(11, 10);
  });

  it.each([
    [undefined, 1],
    ['flex', 0.5],
    ['priority', 1.75],
  ] as const)('prices cache reads and writes separately (service tier %s)', (bedrockServiceTier, multiplier) => {
    expect(getCostFromUsage(cached, key, { bedrockServiceTier })).toBeCloseTo(cachedInputCost * multiplier, 10);
  });

  it('never bills more cached tokens than the input total', () => {
    const usage = { inputTokens: 100_000, inputTokenDetails: { cacheReadTokens: 80_000, cacheWriteTokens: 80_000 } };
    expect(getCostFromUsage(usage, key)).toBeCloseTo(0.08 * 0.11 + 0.02 * 2.75, 10);
    const readOnly = { inputTokens: 100_000, inputTokenDetails: { cacheReadTokens: 150_000 } };
    expect(getCostFromUsage(readOnly, key)).toBeCloseTo(0.1 * 0.11, 10);
    const negative = { inputTokens: 100_000, inputTokenDetails: { cacheReadTokens: -5, cacheWriteTokens: -5 } };
    expect(getCostFromUsage(negative, key)).toBeCloseTo(0.22, 10);
  });

  it('leaves a model without cache prices at the input rate', () => {
    expect(getCostFromUsage(cached, 'bedrock:claude-sonnet-4.5')).toBe(3);
  });
});

describe('getCostFromUsage Google service tier', () => {
  const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
  const cachedOnly = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    inputTokenDetails: { noCacheTokens: 0, cacheReadTokens: 1_000_000, cacheWriteTokens: 0 },
  };

  it.each([
    ['google:gemini-3.6-flash', 0.15],
    ['google:gemini-3.8-flash', 0.15],
    ['google:gemini-helium', 0.075],
  ] as const)('scales input, output and cache reads of %s', (key, cacheReadPrice) => {
    for (const [googleServiceTier, multiplier] of [
      [undefined, 1],
      ['standard', 1],
      ['flex', 0.5],
      ['priority', 1.8],
    ] as const) {
      const inputOnly = { inputTokens: 1_000_000, outputTokens: 0 };
      const outputOnly = { inputTokens: 0, outputTokens: 1_000_000 };
      expect(getCostFromUsage(inputOnly, key, { googleServiceTier })).toBeCloseTo(1.5 * multiplier, 10);
      expect(getCostFromUsage(outputOnly, key, { googleServiceTier })).toBeCloseTo(7.5 * multiplier, 10);
      expect(getCostFromUsage(cachedOnly, key, { googleServiceTier })).toBeCloseTo(cacheReadPrice * multiplier, 10);
    }
  });

  it.each([
    ['openrouter:gemini-3.6-flash', 0.15],
    ['openrouter:gemini-3.7-flash', 0.15],
    ['openrouter:gemini-3.8-flash', 0.15],
    ['openrouter:gemini-helium', 0.075],
    ['vertex:gemini-3.7-flash', 0.15],
  ] as const)('prices cache reads of %s', (key, cacheReadPrice) => {
    expect(getCostFromUsage(cachedOnly, key)).toBeCloseTo(cacheReadPrice, 10);
  });

  it.each([
    'openrouter:gemini-3.6-flash',
    'openrouter:gemini-3.7-flash',
    'openrouter:gemini-3.8-flash',
    'google:gemini-3.6-flash',
    'vertex:gemini-3.7-flash',
    'google:gemini-3.8-flash',
    'openrouter:gemini-helium',
    'google:gemini-helium',
  ] as const)('prices input and output of %s separately', (key) => {
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, key)).toBeCloseTo(1.5, 10);
    expect(getCostFromUsage({ inputTokens: 0, outputTokens: 1_000_000 }, key)).toBeCloseTo(7.5, 10);
  });

  it.each(['openrouter:gemini-3.8-flash', 'vertex:gemini-3.8-flash', 'vertex-global:gemini-3.8-flash'] as const)(
    'ignores the Google tier on %s',
    (key) => {
      for (const googleServiceTier of ['flex', 'priority'] as const) {
        expect(getCostFromUsage(usage, key, { googleServiceTier })).toBeCloseTo(9, 10);
      }
    },
  );

  it('prefers a reported cost over the tier estimate', () => {
    expect(getCostFromUsage({ ...usage, cost: 0.25 }, 'google:gemini-3.8-flash', { googleServiceTier: 'flex' })).toBe(
      0.25,
    );
  });
});

describe('getCostFromUsage Vertex tier', () => {
  const inputOnly = { inputTokens: 1_000_000, outputTokens: 0 };
  const outputOnly = { inputTokens: 0, outputTokens: 1_000_000 };
  const cachedOnly = { ...inputOnly, inputTokenDetails: { cacheReadTokens: 1_000_000 } };

  it.each([
    ['vertex:gemini-3.8-flash', 0.15],
    ['vertex-global:gemini-3.8-flash', 0.15],
    ['vertex:gemini-helium', 0.075],
  ] as const)('scales input, output and cache reads of %s', (key, cacheReadPrice) => {
    for (const [vertexTier, multiplier] of [
      [undefined, 1],
      ['standard', 1],
      ['flex', 0.5],
      ['priority', 1.8],
    ] as const) {
      expect(getCostFromUsage(inputOnly, key, { vertexTier })).toBeCloseTo(1.5 * multiplier, 10);
      expect(getCostFromUsage(outputOnly, key, { vertexTier })).toBeCloseTo(7.5 * multiplier, 10);
      expect(getCostFromUsage(cachedOnly, key, { vertexTier })).toBeCloseTo(cacheReadPrice * multiplier, 10);
    }
  });

  it.each(['google:gemini-3.8-flash', 'openrouter:gemini-3.8-flash', 'bedrock:claude-sonnet-4.5'] as const)(
    'ignores the Vertex tier on %s',
    (key) => {
      const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
      const untiered = getCostFromUsage(usage, key);
      expect(untiered).toBeGreaterThan(0);
      for (const vertexTier of ['flex', 'priority'] as const) {
        expect(getCostFromUsage(usage, key, { vertexTier })).toBe(untiered);
      }
    },
  );

  it('prefers a reported cost over the tier estimate', () => {
    expect(getCostFromUsage({ ...inputOnly, cost: 0.25 }, 'vertex:gemini-3.8-flash', { vertexTier: 'flex' })).toBe(
      0.25,
    );
  });
});

describe('extractVerifiedTokenCounts', () => {
  it.each([
    ['AI SDK names', { inputTokens: 10, outputTokens: 5 }, { inputTokens: 10, outputTokens: 5 }],
    ['older names', { promptTokens: 10, completionTokens: 5 }, { inputTokens: 10, outputTokens: 5 }],
    ['explicit zeros', { inputTokens: 0, outputTokens: 0 }, { inputTokens: 0, outputTokens: 0 }],
    ['no input', { outputTokens: 5 }, null],
    ['no output', { inputTokens: 10 }, null],
    ['a negative count', { inputTokens: -1, outputTokens: 5 }, null],
    ['NaN', { inputTokens: 10, outputTokens: Number.NaN }, null],
    ['Infinity', { inputTokens: Number.POSITIVE_INFINITY, outputTokens: 5 }, null],
    ['nothing', undefined, null],
  ])('reads %s', (_case, usage, expected) => {
    expect(extractVerifiedTokenCounts(usage)).toEqual(expected);
  });

  const filled = { inputTokens: 0, outputTokens: 0 };

  it.each([
    ['both sides', { promptTokenCount: 10, candidatesTokenCount: 5 }, { inputTokens: 10, outputTokens: 5 }],
    ['reasoning only', { promptTokenCount: 10, thoughtsTokenCount: 5 }, { inputTokens: 10, outputTokens: 5 }],
    [
      'tool-use input only',
      { toolUsePromptTokenCount: 10, candidatesTokenCount: 5 },
      { inputTokens: 10, outputTokens: 5 },
    ],
    ['explicit zeros', { promptTokenCount: 0, candidatesTokenCount: 0 }, filled],
    ['no output', { promptTokenCount: 10 }, null],
    ['no counts', { serviceTier: 'flex' }, null],
    ['a negative part', { promptTokenCount: 10, toolUsePromptTokenCount: -1, candidatesTokenCount: 5 }, null],
    ['a NaN part', { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: Number.NaN }, null],
  ])('trusts only the raw Google metadata: %s', (_case, raw, expected) => {
    for (const provider of ['google', 'vertex', 'vertex-global']) {
      expect(extractVerifiedTokenCounts({ ...filled, raw }, { provider })).toEqual(expected);
      expect(extractVerifiedTokenCounts(filled, { provider, rawUsageMetadata: raw })).toEqual(expected);
    }
  });

  it('does not read Google metadata for another provider', () => {
    expect(extractVerifiedTokenCounts({ ...filled, raw: {} }, { provider: 'openrouter' })).toEqual(filled);
  });
});
