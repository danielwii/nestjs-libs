/**
 * LLM 成本计算工具
 *
 * 根据模型和 token 使用量计算成本
 *
 * 优先使用 API 返回的 cost（OpenRouter 现在支持），否则手动计算
 *
 * 价格数据来源：llm.clients.ts（2026-01）
 */

import { getModel, isModelRegistered } from '../types/model.types';

import type { BedrockServiceTier, GoogleServiceTier, LLMModelKey, VertexTier } from '../types/model.types';

/**
 * Bedrock service tier 价格系数（相对 standard on-demand）。
 *
 * 来源：AWS Bedrock pricing — Flex 为 on-demand 的 50%，Priority 为 +75%（1.75x）。
 * `reserved` 为承诺吞吐（非按 token 计费），不在此表，按 token 估算会误导，返回 null。
 *
 * @see https://aws.amazon.com/bedrock/pricing/
 */
const BEDROCK_SERVICE_TIER_MULTIPLIER: Record<Exclude<BedrockServiceTier, 'reserved'>, number> = {
  default: 1,
  flex: 0.5,
  priority: 1.75,
};

/**
 * Google AI Studio 档位相对 standard 价的系数（输入、输出、缓存读取同乘）。
 * 2027-01-01 核对：https://ai.google.dev/gemini-api/docs/pricing 与
 * OpenRouter `google-ai-studio/{,flex,priority}` endpoint。
 */
const GOOGLE_SERVICE_TIER_MULTIPLIER: Record<GoogleServiceTier, number> = {
  standard: 1,
  flex: 0.5,
  priority: 1.8,
};

/**
 * Vertex PayGo 档位相对 standard 价的系数（输入、输出、缓存读取同乘）。
 * 2027-01-02 核对：https://cloud.google.com/vertex-ai/generative-ai/pricing
 */
const VERTEX_TIER_MULTIPLIER: Record<VertexTier, number> = {
  standard: 1,
  flex: 0.5,
  priority: 1.8,
};

/** getCostFromUsage 的可选上下文 */
export interface CostContext {
  /** Bedrock service tier（来自 model spec 的 `bedrock.serviceTier` 参数） */
  bedrockServiceTier?: BedrockServiceTier;
  /** 仅 `google` provider 的模型套用；实走档位优先于请求档位。 */
  googleServiceTier?: GoogleServiceTier;
  /** 仅 `vertex` / `vertex-global` provider 的模型套用；实走 `trafficType` 优先于请求档位。 */
  vertexTier?: VertexTier;
}

// ═══════════════════════════════════════════════════════════════════════════
// 价格表（每百万 tokens）
// ═══════════════════════════════════════════════════════════════════════════

interface TokenPricing {
  input: number; // 每百万 input tokens 的成本（美元）
  output: number; // 每百万 output tokens 的成本（美元）
  cacheRead?: number; // 每百万缓存读取 input tokens 的成本（美元），缺省按 input
  cacheWrite?: number; // 每百万缓存写入 input tokens 的成本（美元），缺省按 input
}

/** usage 里缓存命中与写入的 input tokens；两者都包含在总 input tokens 内。 */
interface CacheTokens {
  read: number;
  write: number;
}

interface ModelPricing extends TokenPricing {
  /** 当 input tokens 严格超过阈值时，整次调用使用该档费率。 */
  longContext?: TokenPricing & { inputTokenThreshold: number };
}

/**
 * 模型价格表 —— **兜底估算**，不是权威成本。
 *
 * 权威成本是 provider 在响应里报的实际扣费额：OpenRouter 的 usage accounting 默认开启，
 * `providerMetadata.openrouter.usage.cost` 每次都有，已由 llm.class 的 withReportedCost
 * 并入 usage，getCostFromUsage 会优先采用。本表只在 provider 不报成本时（Google / Vertex /
 * Bedrock 直连）或响应异常时使用。日志里的 `cost=$x(reported|est)` 标明当次走了哪条。
 *
 * ── 本表 openrouter 条目的口径（2026-09-05 全量校准）────────────────────────
 * 取「默认路由可达档的最低价」，行尾注释是取价的 endpoint tag。
 *
 * OpenRouter 一个模型有多个 endpoint，价格分三类：
 *  1. service tier（tag 后缀 `/flex` `/priority` `/fast`）—— **默认路由不可达**，
 *     必须显式 opt-in（`service_tier` 参数、tier 后缀 slug、或 `:floor` / `:nitro`）。
 *     本库 createOpenRouter 未做任何 opt-in，故这些档一律排除。
 *     曾因误记 flex 档导致 gemini-3.7/3.8 系统性低估一半（实测 reported $0.000245
 *     vs 表估 $0.000123）。
 *  2. 各 provider 的普通 endpoint —— 默认路由的候选池。
 *  3. 区域 / 量化变体（`/us`、`/fp8`、`/int4` 等）也在候选池内。
 *
 * 默认路由不是「取最低价」，而是先剔除近 30 秒有故障的 provider，再在候选池里按
 * **1/price² 加权随机**（$1 的比 $3 的高 9 倍概率）。所以：
 *  - 单 provider 模型（如 gemini 只有 Google）→ 本表值即实际值；
 *  - 多 provider 模型（如 deepseek-v4-pro 有 17 家）→ 本表是**下界**，实际期望值更高。
 * 这是选「最低价」的已知代价；要精确成本请依赖上面的 reported cost。
 *
 * ── 非 openrouter 条目 ──────────────────────────────────────────────────
 * 无前缀的 `gemini-*` 服务 `google:` / `vertex:` 路由，`us.anthropic.*` 等服务 `bedrock:`，
 * 它们的权威源是 Google / AWS 官方定价页，**不要拿 OpenRouter catalog 去改**。
 *
 * @see https://openrouter.ai/docs/features/provider-routing
 * @see https://openrouter.ai/docs/use-cases/usage-accounting
 * @see https://ai.google.dev/gemini-api/docs/pricing
 *
 * 更新频率：每月检查一次（对 /api/v1/models/{id}/endpoints 逐个核）
 */
const MODEL_PRICING: Record<string, ModelPricing> = {
  // OpenRouter kt / coreweave/fp4 (2026-12-19). LiveKit Inference bills the same ID separately.
  // https://openrouter.ai/api/v1/models/google/gemma-4-31b-it/endpoints
  'google/gemma-4-31b-it': { input: 0.1, output: 0.34 },

  // Gemini 系列
  // Gemini 定价来源: https://ai.google.dev/gemini-api/docs/pricing
  // OpenRouter 和 Vertex/Google AI 直连价格相同
  'google/gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'google/gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  // 'google/gemini-2.5-pro': {
  //   input: 1.25,
  //   output: 10.0,
  //   longContext: { inputTokenThreshold: 200_000, input: 2.5, output: 15.0 },
  // }, // 不考虑使用
  'google/gemini-3-flash-preview': { input: 0.5, output: 3.0 },
  'google/gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'google/gemini-3.5-flash': { input: 1.5, output: 9.0 },
  'google/gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'google/gemini-3.6-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'google/gemini-3.7-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'google/gemini-3.8-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'google/gemini-helium': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'google/gemini-4-hydrogen': { input: 1.5, output: 7.5 }, // aistudio latest-model 2026-12-09
  'google/gemini-4-neon': { input: 3.0, output: 15.0 },
  'google/gemini-4-carbon': { input: 4.0, output: 20.0 },
  // 'google/gemini-3.1-pro-preview': { input: 2.0, output: 12.0 }, // 不考虑使用
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
  // 'gemini-2.5-pro': {
  //   input: 1.25,
  //   output: 10.0,
  //   longContext: { inputTokenThreshold: 200_000, input: 2.5, output: 15.0 },
  // }, // 不考虑使用
  'gemini-3-flash-preview': { input: 0.5, output: 3.0 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5 },
  'gemini-3.5-flash': { input: 1.5, output: 9.0 },
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-3.6-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'gemini-3.7-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'gemini-3.8-flash': { input: 1.5, output: 7.5, cacheRead: 0.15 },
  'gemini-helium': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
  'gemini-4-neon': { input: 3.0, output: 15.0 },
  'gemini-4-carbon': { input: 4.0, output: 20.0 },
  // 'gemini-3.1-pro-preview': { input: 2.0, output: 12.0 }, // 不考虑使用

  // Anthropic Claude 系列
  // 'anthropic/claude-3.5-sonnet': { input: 6.0, output: 30.0 }, // 不考虑使用
  // 'anthropic/claude-3.5-haiku': { input: 0.8, output: 4.0 }, // 绝对 legacy
  'anthropic/claude-sonnet-4': { input: 3.0, output: 15.0 },
  // 'anthropic/claude-4-sonnet': { input: 3.0, output: 15.0 }, // claude-sonnet-4 的旧命名别名；registry 未注册，2026-09-05 起不可达
  // 'anthropic/claude-opus-4.1': { input: 15.0, output: 75.0 }, // 不考虑使用
  // 'anthropic/claude-4-opus': { input: 5.0, output: 25.0 }, // registry 未注册，2026-09-05 起不可达
  'anthropic/claude-haiku-4.5': { input: 1.0, output: 5.0 },
  'anthropic/claude-haiku-5.5': { input: 0.1, output: 0.5 }, // from-price, OpenRouter 2026-12-09
  'anthropic/claude-sonnet-4.5': {
    input: 3.0,
    output: 15.0,
    longContext: { inputTokenThreshold: 200_000, input: 6.0, output: 22.5 },
  }, // claude-on-aws
  'anthropic/claude-sonnet-4.6': { input: 3.0, output: 15.0 },
  'anthropic/claude-sonnet-5': { input: 2.0, output: 10.0 },
  'anthropic/claude-sonnet-5.5': { input: 2.0, output: 10.0 },
  'anthropic/claude-sonnet-5.6': { input: 2.0, output: 10.0 },
  'anthropic/claude-opus-5.5': { input: 4.0, output: 20.0 },
  'anthropic/claude-opus-5.6': { input: 4.0, output: 20.0 },
  // 'anthropic/claude-opus-4.6': { input: 5.0, output: 25.0 }, // 停用于 2026-09-05
  // 'anthropic/claude-opus-4.7': { input: 5.0, output: 25.0 }, // 停用于 2026-09-05
  // 'anthropic/claude-opus-4.8': { input: 5.0, output: 25.0 }, // 停用于 2026-09-05
  // 'anthropic/claude-opus-5': { input: 5.0, output: 25.0 }, // 停用于 2026-09-05

  // xAI Grok
  // 'x-ai/grok-3-mini': { input: 0.3, output: 0.5 }, // 绝对 legacy
  // 'x-ai/grok-4.1-fast': { input: 0.2, output: 0.5 }, // LIVE 2026-08-15 OpenRouter 404 deprecated
  'x-ai/grok-4.20': {
    input: 1.25,
    output: 2.5,
    longContext: { inputTokenThreshold: 200_000, input: 2.5, output: 5.0 },
  },
  'x-ai/grok-4.3': { input: 1.25, output: 2.5 },
  'x-ai/grok-4.5': {
    input: 2.0,
    output: 6.0,
    longContext: { inputTokenThreshold: 200_000, input: 4.0, output: 12.0 },
  },
  'x-ai/grok-4.6': {
    input: 2.0,
    output: 6.0,
    longContext: { inputTokenThreshold: 200_000, input: 4.0, output: 12.0 },
  },
  'x-ai/grok-4.7': {
    input: 1.6,
    output: 4.8,
    longContext: { inputTokenThreshold: 200_000, input: 3.2, output: 9.6 },
  },

  // StepFun
  'stepfun/step-3.5-flash': { input: 0.1, output: 0.3 },
  // 'stepfun/step-3.5-flash:free': { input: 0, output: 0 }, // LIVE 2026-08-15 OpenRouter 404

  // DeepSeek（OpenRouter 最低价 provider：DeepInfra/AtlasCloud；Vertex 约 $0.56/$1.68）
  'deepseek/deepseek-v3.2': { input: 0.2088, output: 0.3096 }, // gmicloud/fp8
  'deepseek/deepseek-v4-flash': { input: 0.0679, output: 0.168 }, // digitalocean
  // OpenRouter catalog 基准价 $0.045/$0.25（:nitro 按吞吐路由可能命中更高价或 /fast 档，实际成本以 OpenRouter usage.cost 为准）
  'deepseek/deepseek-v4.1-flash-1017:nitro': { input: 0.045, output: 0.25 },
  'deepseek/deepseek-v4-pro': { input: 1.2, output: 1.2 }, // fireworks

  // Z.ai GLM 5.3 Flash（OpenRouter 2026-09-16 目录价：$0.10 / $0.3333 per 1M，cache read $0.02）
  'z-ai/glm-5.3-flash': { input: 0.1, output: 0.3333 },

  // MoonshotAI Kimi（OpenRouter 最低价 provider：SiliconFlow；Venice 约 $0.75/$3.75）
  'moonshotai/kimi-k2.5': { input: 0.45, output: 2.25 }, // siliconflow/int4
  'moonshotai/kimi-k2.6': { input: 0.5484, output: 2.3089 }, // decart/fp4
  'moonshotai/kimi-k2-thinking': { input: 0.6, output: 2.5 },
  'moonshotai/kimi-k3': { input: 2.55, output: 12.75 }, // makora
  'moonshotai/kimi-k2.7-code': { input: 0.7125, output: 3.0 }, // streamlake

  // Qwen
  'qwen/qwen3.6-flash': { input: 0.1875, output: 1.125 },
  'qwen/qwen3.7-flash': { input: 0.03, output: 0.13 },
  'qwen/qwen3.7-max': { input: 1.475, output: 4.425 }, // alibaba
  'qwen/qwen3.8-max': { input: 2.0, output: 6.0 },

  // Z.ai GLM - 不考虑使用
  // 'z-ai/glm-5': { input: 0.3, output: 2.55 },

  // MiniMax（Inceptron $1.10，其他 provider $1.20）
  'minimax/minimax-m2.5': { input: 0.27, output: 0.95 }, // venice
  'minimax/minimax-m3': { input: 0.23, output: 0.96 }, // coreweave/fp4

  // OpenAI
  'openai/gpt-4o-mini': { input: 0.15, output: 0.6 },
  'openai/gpt-5.1': { input: 1.25, output: 10.0 },
  'openai/gpt-5.2': { input: 1.75, output: 14.0 },
  // 'openai/gpt-5.2-pro': { input: 21.0, output: 168.0 }, // registry 未注册，2026-09-05 起不可达
  'openai/gpt-5.4': { input: 2.5, output: 15.0 },
  'openai/gpt-5.4-mini': { input: 0.75, output: 4.5 },
  'openai/gpt-5.4-nano': { input: 0.2, output: 1.25 },
  // 'openai/gpt-5.5': { input: 5.0, output: 30.0 }, // 停用于 2026-09-05
  // GPT-5.6 standard ≤272K input；long-context overrides are 2x input / 1.5x output.
  'openai/gpt-5.6-luna': {
    input: 0.2,
    output: 1.2,
    longContext: { inputTokenThreshold: 272_000, input: 0.4, output: 1.8 },
  }, // azure
  'openai/gpt-5.6-terra': {
    input: 2.0,
    output: 12.0,
    longContext: { inputTokenThreshold: 272_000, input: 4.0, output: 18.0 },
  }, // azure
  'openai/gpt-5.6-sol': {
    input: 2.0,
    output: 10.0,
    longContext: { inputTokenThreshold: 272_000, input: 4.0, output: 15.0 },
  }, // openai
  // GPT-6 standard ≤272K input; long-context overrides:
  'openai/gpt-6-luna': {
    input: 0.1,
    output: 0.5,
    longContext: { inputTokenThreshold: 272_000, input: 0.2, output: 0.75 },
  },
  'openai/gpt-6-luna-pro': {
    input: 0.1,
    output: 0.5,
    longContext: { inputTokenThreshold: 272_000, input: 0.2, output: 0.75 },
  },
  'openai/gpt-6-sol': {
    input: 2.0,
    output: 10.0,
    longContext: { inputTokenThreshold: 272_000, input: 4.0, output: 15.0 },
  },
  'openai/gpt-6-sol-pro': {
    input: 2.0,
    output: 10.0,
    longContext: { inputTokenThreshold: 272_000, input: 4.0, output: 15.0 },
  },
  'openai/gpt-6.1-terra': {
    input: 1.0,
    output: 5.0,
    longContext: { inputTokenThreshold: 272_000, input: 2.0, output: 7.5 },
  },
  'openai/gpt-6.2-sol': { input: 2.0, output: 10.0 }, // OpenRouter 2026-12-09；long context 未核
  // openai/gpt-6.2-astra：Input $8/M, Output $40/M，比 Opus 5.5 貴。不註冊。

  // Cohere
  'cohere/command-a-plus': { input: 0.3, output: 1.5 },

  // ==================== AWS Bedrock（key 为 registry 中的 Bedrock modelId）====================
  // 定价来源：AWS Bedrock pricing（经 models.dev 镜像核对，2026-07-17）
  // Claude us.* inference profile 与区域价格一致
  'us.anthropic.claude-haiku-4-5-20251001-v1:0': { input: 1.0, output: 5.0 },
  'us.anthropic.claude-sonnet-4-5-20250929-v1:0': { input: 3.0, output: 15.0 },
  'us.anthropic.claude-sonnet-4-6': { input: 3.0, output: 15.0 },
  // US inference profile，AWS Bedrock pricing https://aws.amazon.com/bedrock/pricing/（经 models.dev 镜像核对，2026-12-28）
  'us.anthropic.claude-sonnet-5-6': { input: 2.2, output: 11.0, cacheRead: 0.11, cacheWrite: 2.75 },
  // 停用于 2026-09-05（input ≥ $5/M）
  // 'us.anthropic.claude-opus-4-5-20251101-v1:0': { input: 5.0, output: 25.0 },
  // 'us.anthropic.claude-opus-4-6-v1': { input: 5.0, output: 25.0 },
  'moonshotai.kimi-k2.5': { input: 0.6, output: 3.0 },
  'moonshot.kimi-k2-thinking': { input: 0.6, output: 2.5 },
  'deepseek.v3.2': { input: 0.62, output: 1.85 },
  'minimax.minimax-m2.5': { input: 0.3, output: 1.2 },
  'us.amazon.nova-pro-v1:0': { input: 0.8, output: 3.2 },
  'us.amazon.nova-lite-v1:0': { input: 0.06, output: 0.24 },
  'us.amazon.nova-2-lite-v1:0': { input: 0.33, output: 2.75 },
};

/**
 * 根据 modelId 获取价格
 *
 * @param modelId - 模型 ID（OpenRouter 格式或 Google 直连格式）
 * @returns 价格信息，如果未找到返回 null
 */
function getPricing(modelId: string, promptTokens: number): TokenPricing | null {
  const pricing = MODEL_PRICING[modelId];
  if (!pricing) return null;

  if (pricing.longContext && promptTokens > pricing.longContext.inputTokenThreshold) {
    return pricing.longContext;
  }

  return pricing;
}

// ═══════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════
// System-1 决策模型定价表（与生成式 LLMModelRegistry 物理隔离，输出 Token 恒为 0）
// ═══════════════════════════════════════════════════════════════════════════

interface DecisionModelPricing {
  /** 每百万非缓存输入 token 价格（美元） */
  input: number;
  /** 每百万缓存命中输入 token 价格（美元，缺省与 input 相同） */
  cachedInput?: number;
}

/**
 * 闭集决策模型定价表（美元 / 百万输入 Token）
 *
 * - TypeSafe Jev (`jev-1.16.0` / `jev-1.14.0` / `jev-latest`): $0.042 / 1M input，标准价，输出免费
 *   来源 https://docs.typesafe.ai/models.md（2026-12-28 读取）。此表只记标准价，不按日期分支：
 *   - `jev-1.16.0` 有 50% 推广价 $0.021，到 2026-12-31（UTC）止
 *   - `jev-1.16.0` 是 LTSafe 版本（自 2026-12-16 发布起保证 24 个月）
 *   - 美区端点 `api.us.typesafe.ai` 按 1.1× 计费，本表未计
 * - Google Gemini Decision 1 (`gemini-decision-1`): $0.06 / 1M input ($0.006 / 1M cached)
 * - OpenAI Decisions API (`gpt-6-luna`): $0.10 / 1M input ($0.01 / 1M cached)
 */
const DECISION_MODEL_PRICING: Readonly<Record<string, DecisionModelPricing>> = {
  'typesafe:jev-1.16.0': { input: 0.042 },
  'typesafe:jev-1.14.0': { input: 0.042 },
  'typesafe:jev-latest': { input: 0.042 },
  'typesafe:jev-preview': { input: 0.042 },
  'jev-1.16.0': { input: 0.042 },
  'jev-1.14.0': { input: 0.042 },
  'jev-latest': { input: 0.042 },
  'jev-preview': { input: 0.042 },
  'google:gemini-decision-1': { input: 0.06, cachedInput: 0.006 },
  'gemini-decision-1': { input: 0.06, cachedInput: 0.006 },
  'openai:gpt-6-luna': { input: 0.1, cachedInput: 0.01 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01 },
};

function calculateDecisionModelCost(modelKey: string, promptTokens: number, cachedPromptTokens = 0): number | null {
  const pricing = DECISION_MODEL_PRICING[modelKey];
  if (!pricing) return null;

  const totalInput = Math.max(0, promptTokens);
  const cachedInput = Math.min(Math.max(0, cachedPromptTokens), totalInput);
  const uncachedInput = Math.max(0, totalInput - cachedInput);
  const cachedRate = pricing.cachedInput ?? pricing.input;

  return (uncachedInput / 1_000_000) * pricing.input + (cachedInput / 1_000_000) * cachedRate;
}

function extractCachedInputTokens(usageObj: Record<string, unknown>): number {
  const details = usageObj.inputTokenDetails as Record<string, unknown> | undefined;
  if (details && typeof details.cacheReadTokens === 'number') {
    return details.cacheReadTokens;
  }
  const snakeDetails = usageObj.input_tokens_details as Record<string, unknown> | undefined;
  if (snakeDetails && typeof snakeDetails.cached_tokens === 'number') {
    return snakeDetails.cached_tokens;
  }
  if (typeof usageObj.cached_content_token_count === 'number') {
    return usageObj.cached_content_token_count;
  }
  if (typeof usageObj.cachedInputTokens === 'number') {
    return usageObj.cachedInputTokens;
  }
  return 0;
}

function extractCacheWriteTokens(usageObj: Record<string, unknown>): number {
  const details = usageObj.inputTokenDetails as Record<string, unknown> | undefined;
  return typeof details?.cacheWriteTokens === 'number' ? details.cacheWriteTokens : 0;
}

// ═══════════════════════════════════════════════════════════════════════════
// 成本计算
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 计算 LLM 调用成本（内部使用）
 */
function calculateCost(
  modelId: string,
  promptTokens: number,
  completionTokens: number,
  cache: CacheTokens,
  multiplier = 1,
): number | null {
  const decisionCost = calculateDecisionModelCost(modelId, promptTokens);
  if (decisionCost !== null) return decisionCost * multiplier;

  const pricing = getPricing(modelId, promptTokens);
  if (!pricing) return null;

  const totalInput = Math.max(0, promptTokens);
  const cacheRead = Math.min(Math.max(0, cache.read), totalInput);
  const cacheWrite = Math.min(Math.max(0, cache.write), totalInput - cacheRead);
  // 整段按 input 价算，再加缓存段与 input 价的差：没有缓存价的模型结果与不区分缓存时逐位相同
  const cacheAdjustment =
    cacheRead * ((pricing.cacheRead ?? pricing.input) - pricing.input) +
    cacheWrite * ((pricing.cacheWrite ?? pricing.input) - pricing.input);
  const inputCost = (promptTokens / 1_000_000) * pricing.input + cacheAdjustment / 1_000_000;
  const outputCost = (completionTokens / 1_000_000) * pricing.output;

  return (inputCost + outputCost) * multiplier;
}

/**
 * 从 LLMModelKey 计算成本（内部使用）
 */
function calculateCostFromKey(
  modelKey: LLMModelKey | string,
  promptTokens: number,
  completionTokens: number,
  context?: CostContext,
  cache: CacheTokens = { read: 0, write: 0 },
): number | null {
  const decisionCost = calculateDecisionModelCost(modelKey, promptTokens, cache.read);
  if (decisionCost !== null) return decisionCost;

  // registry 是 key → modelId 的唯一来源。不按 provider 分支自己解析：
  // 早期 openrouter 从 key 字符串猜前缀（漏了 stepfun，成本恒 null）、google 直接把
  // key 后半段当 modelId，而 vertex / bedrock 查 registry —— 同一件事四种写法。
  if (isModelRegistered(modelKey)) {
    const config = getModel(modelKey);

    let multiplier = 1;
    if (config.provider === 'bedrock') {
      // reserved 为承诺吞吐（非按 token 计费），按标准价估算会误导，返回 null
      if (context?.bedrockServiceTier === 'reserved') return null;
      multiplier = BEDROCK_SERVICE_TIER_MULTIPLIER[context?.bedrockServiceTier ?? 'default'];
    } else if (config.provider === 'google') {
      multiplier = GOOGLE_SERVICE_TIER_MULTIPLIER[context?.googleServiceTier ?? 'standard'];
    } else if (config.provider === 'vertex' || config.provider === 'vertex-global') {
      multiplier = VERTEX_TIER_MULTIPLIER[context?.vertexTier ?? 'standard'];
    }

    return calculateCost(config.modelId, promptTokens, completionTokens, cache, multiplier);
  }

  // 裸 modelId 直接查表（包括带 `:nitro` 等 OpenRouter 路由后缀的裸 modelId）
  if (!modelKey.includes(':') || Object.hasOwn(MODEL_PRICING, modelKey)) {
    return calculateCost(modelKey, promptTokens, completionTokens, cache);
  }

  return null;
}

/** 各家 usage 对输入／输出计数的叫法；算费与完整性判定共用这一份。 */
const INPUT_TOKEN_ALIASES = ['inputTokens', 'promptTokens', 'input_tokens', 'prompt_token_count'] as const;
const OUTPUT_TOKEN_ALIASES = ['outputTokens', 'completionTokens', 'output_tokens'] as const;

function readTokenAlias(usage: Record<string, unknown>, aliases: readonly string[]): number | undefined {
  return aliases.map((alias) => usage[alias]).find((value): value is number => typeof value === 'number');
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Google `usageMetadata` 一侧的总数：至少回报一项，且回报的每一项都是合法计数；否则这一侧未知。 */
function sumGoogleCounts(metadata: Record<string, unknown>, fields: readonly string[]): number | null {
  const reported = fields.map((field) => metadata[field]).filter((value) => value !== undefined && value !== null);
  return reported.length > 0 && reported.every(isTokenCount) ? reported.reduce((sum, value) => sum + value, 0) : null;
}

export interface VerifiedTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/**
 * 供应商确实回报了输入与输出两侧时返回计数，否则 null（未知，不是 0）。
 *
 * `@ai-sdk/google` 的换算会把缺的计数补 0，所以 Google / Vertex 只认原始 `usageMetadata`
 * （`rawUsageMetadata`，未传则用 `usage.raw`）。
 */
export function extractVerifiedTokenCounts(
  usage: unknown,
  options?: { readonly provider?: string; readonly rawUsageMetadata?: unknown },
): VerifiedTokenCounts | null {
  if (!usage || typeof usage !== 'object') return null;
  const usageObj = usage as Record<string, unknown>;
  const provider = options?.provider;
  const metadata = options?.rawUsageMetadata ?? usageObj.raw;

  if (
    (provider === 'google' || provider === 'vertex' || provider === 'vertex-global') &&
    metadata &&
    typeof metadata === 'object'
  ) {
    const raw = metadata as Record<string, unknown>;
    const inputTokens = sumGoogleCounts(raw, ['promptTokenCount', 'toolUsePromptTokenCount']);
    const outputTokens = sumGoogleCounts(raw, ['candidatesTokenCount', 'thoughtsTokenCount']);
    return inputTokens === null || outputTokens === null ? null : { inputTokens, outputTokens };
  }

  const inputTokens = readTokenAlias(usageObj, INPUT_TOKEN_ALIASES);
  const outputTokens = readTokenAlias(usageObj, OUTPUT_TOKEN_ALIASES);
  return isTokenCount(inputTokens) && isTokenCount(outputTokens) ? { inputTokens, outputTokens } : null;
}

/**
 * 从 usage 对象中获取成本
 *
 * 优先使用 API 返回的 cost，否则手动计算
 *
 * @param usage - AI SDK 返回的 usage 对象
 * @param modelKey - LLMModelKey（fallback 计算用）
 * @returns 成本（美元），如果无法计算返回 null
 */
export function getCostFromUsage(
  usage: unknown,
  modelKey?: LLMModelKey | string,
  context?: CostContext,
): number | null {
  if (!usage || typeof usage !== 'object') return null;
  const usageObj = usage as Record<string, unknown>;

  // 优先使用 API 返回的 cost
  if (typeof usageObj.cost === 'number') {
    return usageObj.cost;
  }

  // Fallback: 手动计算
  if (modelKey) {
    const inputTokens = readTokenAlias(usageObj, INPUT_TOKEN_ALIASES) ?? 0;
    const outputTokens = readTokenAlias(usageObj, OUTPUT_TOKEN_ALIASES) ?? 0;
    const cache = { read: extractCachedInputTokens(usageObj), write: extractCacheWriteTokens(usageObj) };
    return calculateCostFromKey(modelKey, inputTokens, outputTokens, context, cache);
  }

  return null;
}
