/**
 * LLM Model Registry 类型定义
 *
 * 设计意图：
 * - Provider 和 Model 直接绑定（一个 Model Key 对应一个 Provider）
 * - Key 格式：provider:model（如 openrouter:gemini-2.5-flash）
 * - 同一模型可通过不同 Provider 访问（如 openrouter:gemini vs google:gemini）
 * - Provider 类型从 Model Registry 自动推导，无需单独维护
 *
 * Fallback 机制：
 * - 开发环境：model 不存在时直接报错（fail fast）
 * - 生产环境：model 不存在时 warning + fallback 到 DEFAULT_LLM_MODEL
 *
 * 扩展方式：
 * ```typescript
 * declare module '@app/features/llm' {
 *   interface LLMModelRegistry {
 *     'moonshot:kimi-k2': ModelConfig<'moonshot'>;
 *   }
 * }
 * registerModel('moonshot:kimi-k2', { provider: 'moonshot', modelId: 'kimi-k2', imageInput: false });
 * ```
 */

import { getLLMModelFields, SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { getAppLogger } from '@app/utils/app-logger';

import { isBedrockConfigured } from './bedrock-auth';

import { isDeepStrictEqual } from 'node:util';

/**
 * Google AI Studio（`google:*`）与 Vertex AI（`vertex:*` / `vertex-global:*`）路由、延迟与配额选型说明（2026-12 实证整理）：
 *
 * - **路由与排队（体感差距主因）**：
 *   - `google:*`（Gemini Developer API，`generativelanguage.googleapis.com`）采用单一全球入口、不锁区域；
 *   - Vertex 区域端点及 US/EU 多区域驻留端点受单区容量与排队抖动限制（公开案例中 EU 驻留端点在高峰窗口出现 30–120s TTFT 长尾，而同负载走 Developer API p90 约 4s，见 Google Issue #590940686）；
 *   - **`vertex-global:*`（Vertex Global 端点）**跨区调度以降低 429 与排队抖动（不保证数据驻留）。改用 Global 端点或购买 Provisioned Throughput 后，“AI Studio 更快更稳”并非普遍定律；2026 下半年多组实测与基准（如 Gemini 4 Argon / 3.8 Flash）显示 Vertex Global 延迟与尾延迟可持平或优于 AI Studio。
 * - **Express Mode（`vertex:*`）**：以 API key 访问 Vertex 子集，公开 RPM 较低（部分 Gemini 仅 10 RPM），且 URL 并非官方 Priority/Flex PayGo 路径；无证据表明其速度等同 `google:*` 或 `vertex-global:*`。
 * - **企业网关边界**：Vertex 提供 IAM/服务账号、VPC-SC、审计与区域驻留等产品边界；目前无官方文档或可复核基准证明 IAM/审计本身造成可观固定延迟。
 * - **配额与容量池**：两边限额口径独立（Developer API 按项目计 RPM/TPM/RPD 与 10 分钟滚动花费上限；Vertex Standard PayGo 按组织近 30 天消费从共享池分配 TPM 基线、无单模型 RPM）。**底层算力池是否共用 Google 未公开说明**。
 * - **Vertex PayGo 层级（`VertexTier`）**：通过 `X-Vertex-AI-LLM-Shared-Request-Type` header 传递；`vertex-global:*` 与官方 Priority/Flex PayGo URL 一致，`vertex:*` 为 Express Mode 兼容路径。具体支持列表以 `supportedTiers` + 运行时降级为准：
 *   - `standard`：组织级共享配额池（默认）；
 *   - `flex`：低优先级 / 低价，主动接受更长响应与更多限流（不适合延迟敏感交互）；
 *   - `priority`：买排队优先级与价格溢价，并非稳定的提速手段（OpenRouter 日读数与实测显示常与 standard 接近）；
 *   - 需稳定隔离容量应选用 **Provisioned Throughput**（预留容量，与共享 PayGo 池隔离）。
 *
 * @see https://aistudio.google.com/api-reference
 * @see https://aistudio.google.com/docs/rate-limits
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/learn/locations
 * @see https://cloud.google.com/blog/products/ai-machine-learning/reduce-429-errors-on-vertex-ai
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/dynamic-shared-quota
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/flex-paygo
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/priority-paygo
 */
export type VertexTier = 'standard' | 'flex' | 'priority';

/**
 * Vertex `X-Vertex-AI-LLM-Request-Type` header.
 *
 * 目前只暴露 Google 文档中用于“只使用 Flex/Priority PayGo”的 `shared`。
 * 未设置时保留默认行为：如有 Provisioned Throughput，先用 PT，再溢出到对应 tier。
 *
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/flex-paygo
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/priority-paygo
 */
export type VertexRequestType = 'shared';

/** Google/Vertex thinking 参数契约：按 route 选择 token budget 或离散 effort level。 */
export type GoogleThinkingMode = 'budget' | 'level';

/**
 * Google/Vertex `thinking=none` 的 live 传输。
 *
 * 不能从 `googleThinkingMode` 推导：Vertex 3.7 拒 `thinkingLevel:minimal`，
 * Google 3.5-lite / 3.6 拒 `thinkingBudget:0`。缺省 = budget-zero。
 */
export type GoogleNoneThinking = 'budget-zero' | 'level-minimal';

/** 模块级单例，避免 `supportedTiers` 缺省时每次调用都分配新数组 */
export const DEFAULT_SUPPORTED_TIERS: readonly VertexTier[] = ['standard'];

/** OpenRouter provider 排序策略。 */
export type OpenRouterProviderSort = 'price' | 'throughput' | 'latency';

/** OpenRouter provider routing，框架侧使用 camelCase，adapter 负责转成 OpenRouter payload。 */
export interface OpenRouterProviderRouting {
  /** Provider slugs to try in order. */
  order?: readonly string[];
  /** Only allow these provider slugs. */
  only?: readonly string[];
  /** Skip these provider slugs. */
  ignore?: readonly string[];
  /** OpenRouter `allow_fallbacks`. */
  allowFallbacks?: boolean;
  /** OpenRouter `require_parameters`. */
  requireParameters?: boolean;
  /** Sort providers by a supported OpenRouter dimension. */
  sort?: OpenRouterProviderSort;
  /** Escape hatch for OpenRouter provider-routing fields not promoted by this framework yet. */
  extra?: Record<string, unknown>;
}

export type OpenRouterRoutingProfile = { kind: 'auto' } | { kind: 'provider'; provider: OpenRouterProviderRouting };

const openRouterRoutingProfiles = new Map<string, OpenRouterRoutingProfile>([
  ['auto', { kind: 'auto' }],
  ['latency', { kind: 'provider', provider: { sort: 'latency' } }],
  ['bedrock', { kind: 'provider', provider: { only: ['amazon-bedrock'], allowFallbacks: false } }],
]);

export function registerOpenRouterRoutingProfile(name: string, profile: OpenRouterRoutingProfile): void {
  openRouterRoutingProfiles.set(name, profile);
}

export function getOpenRouterRoutingProfile(name: string): OpenRouterRoutingProfile | undefined {
  return openRouterRoutingProfiles.get(name);
}

/** OpenRouter-specific options parsed from model specs or accepted by call sites. */
export interface OpenRouterModelOptions {
  /** Named routing profile, resolved by the OpenRouter adapter. */
  routing?: string;
  /** Direct provider routing override. */
  provider?: OpenRouterProviderRouting;
}

/** Vertex-specific options parsed from model specs. */
export interface VertexModelOptions {
  tier?: VertexTier;
  requestType?: VertexRequestType;
}

/**
 * AWS Bedrock service tier（per-request inference 服务层级）。
 *
 * 通过 `bedrock.serviceTier` model-spec 参数传递，映射到 Converse API 的 serviceTier。
 * 各模型的可用层级以 AWS 官方文档为准。
 *
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/service-tiers-inference.html
 */
export type BedrockServiceTier = 'default' | 'reserved' | 'priority' | 'flex';

/**
 * Google AI Studio 的推理档位（仅 `google:` 路由）。
 *
 * 由 `google.serviceTier` model-spec 参数传入，原样进入 `providerOptions.google.serviceTier`。
 *
 * @see https://ai.google.dev/gemini-api/docs/pricing
 */
export const GOOGLE_SERVICE_TIERS = ['standard', 'flex', 'priority'] as const;
export type GoogleServiceTier = (typeof GOOGLE_SERVICE_TIERS)[number];

const VALID_GOOGLE_SERVICE_TIERS = new Set<string>(GOOGLE_SERVICE_TIERS);

export function isGoogleServiceTier(value: string): value is GoogleServiceTier {
  return VALID_GOOGLE_SERVICE_TIERS.has(value);
}

/** Google-specific options parsed from model specs. */
export interface GoogleModelOptions {
  serviceTier?: GoogleServiceTier;
}

/** Bedrock-specific options parsed from model specs. */
export interface BedrockModelOptions {
  serviceTier?: BedrockServiceTier;
}

/**
 * Model 配置接口
 */
export interface ModelConfig<P extends string = string> {
  /** Provider 标识 */
  provider: P;
  /** 实际 API Model ID（发送给 Provider 的值） */
  modelId: string;
  /**
   * 该模型能否接收图片输入（事实标记，必填）。
   *
   * Why：调用方要在发送前决定能否带图；没有这项事实，各消费方只能手写看图名单，每登记一个新模型就可能漏补且没有提醒。
   * 必填是为了让漏填在编译期失败。
   * Source：OpenRouter 取目录 `architecture.input_modalities`（openrouter-catalog.spec.live.ts 核对）；
   * 其他 provider 与已退出目录的模型取供应商官方文档。
   * Consumer：`supportsImageInput` / `filterImageInputModelSpec`。
   */
  imageInput: boolean;
  /** UI 显示名称（可选） */
  displayName?: string;
  /**
   * 已退出、或供應商已公告停用日的模型。明確指定的呼叫仍可解析；新的預設不能再選它。
   * 停用日依供應商而不同，只標真的有公告的那一條：
   * - Vertex（2026-12-21 版 https://docs.cloud.google.com/gemini/platform/models/model-versions）：gemini-2.5-flash 與 -lite
   *   2026-10-20，gemini-3.6-flash 與 3.7-flash 2027-01-28。
   * - Gemini API（https://ai.google.dev/gemini-api/docs/deprecations）：gemini-2.5-flash-lite 與 gemini-3.6-flash 沒有停用日。
   * - OpenRouter：看目錄的 `expiration_date`，由 openrouter-catalog.spec.live.ts 每週比對。
   * 不是沒人讀的註解：`getModelsEligibleForNewDefault` 會排除它，`getModel` 第一次用到時會記一條警告。
   */
  deprecated?: boolean;
  /**
   * 模型强制启用 reasoning，无法关闭
   *
   * 标记为 true 时：
   * - 默认/显式 thinking=none 会做**参数层 fallback**（见 `reasoningDefaultEffort`，默认 `low`）并 warn
   * - 不会发送 disableThinking / effort:none（避免 400 "Reasoning is mandatory"）
   * - validateModelSpec 可报告 REASONING_DISABLE_FORBIDDEN + suggestions
   *
   * 例：OpenRouter `google/gemini-3.5-flash`（mandatory）、MiniMax M2.5
   */
  reasoningRequired?: boolean;
  /**
   * 调用方请求 thinking=none 时，registry 要采用的非 none fallback effort。
   *
   * - mandatory 模型可设置它来覆盖默认的 low；
   * - capability 尚未实证的 route 可单独设置它作为保守策略，而不把
   *   `reasoningRequired` 错标为 true。
   *
   * 仅 `reasoningRequired` 表达“无法关闭 reasoning”的能力事实；本字段只表达
   * runtime fallback policy。不得为 none。
   */
  reasoningDefaultEffort?: 'minimal' | 'low' | 'medium' | 'high';
  /**
   * 能接受显式 `reason=minimal`。
   *
   * Why：用于「`none` 可以关闭思考、同时也支持 `minimal`」的模型；不标记的话显式 `minimal` 会被提高到 `low`。
   * `reasoningDefaultEffort: 'minimal'` 与 `googleNoneThinking: 'level-minimal'` 已表明支持，不必再标。
   * Source：Google 官方 thinking 文档与 OpenRouter 目录的 `reasoning.supported_efforts`。
   * Consumer：`resolveThinkingForModel`。
   */
  supportsMinimalReasoning?: boolean;
  /**
   * Google/Vertex thinking 参数模式（缺省 = budget，保持既有模型兼容性）。
   *
   * 当前 Gemini 3 官方接口使用 `thinkingLevel`；既有 live-probed compatibility routes
   * 可继续使用 `thinkingBudget`。仅适用于 google / vertex / vertex-global provider。
   */
  googleThinkingMode?: GoogleThinkingMode;
  /**
   * `thinking=none` 的 Google/Vertex 传输（缺省 = budget-zero）。
   *
   * 仅在 live 证明 `thinkingBudget:0` 会 400、且 `thinkingLevel:minimal`
   * 能把 reasoning_tokens 打到 0 时设置。不得从家族版本号推断。
   */
  googleNoneThinking?: GoogleNoneThinking;
  /**
   * 该模型端到端是否接受 messages 数组里的 system 条目（事实标记，缺省 = true）。
   *
   * 背景（2026-07-19 UNEE-SERVER-PQ）：ai@7.0.31 的 standardizePrompt 默认
   * `allowSystemInMessages=false`，客户端侧拒绝 system-in-messages——但多数
   * provider 适配层本来就会翻译（gemini → systemInstruction 等），历史流量普遍可用。
   * 因此缺省 true（ libs 调用 SDK 时透传 allowSystemInMessages: true ）；
   * 仅当实测 / 线上 400 证明某模型后端确实不接受时，单独标 `false`。
   * 事实来源：`features/llm/clients/system-in-messages.spec.live.ts`（e2e 探针）。
   */
  systemInMessages?: boolean;
  /**
   * 该模型支持的 Vertex tier 列表（仅 vertex / vertex-global provider 相关）
   *
   * - 未填 = 默认只支持 `standard`
   * - 其他 provider 应留空
   * - 以 Google 官方 Flex/Priority PayGo 文档列表为准
   *
   * 运行时传入不支持的 tier 不会抛异常，只 warn + 降级到 standard。
   */
  supportedTiers?: readonly VertexTier[];
}

/**
 * Model Registry 接口（项目层可通过 Declaration Merging 扩展）
 *
 * Key 格式：provider:model
 */
/**
 * Model Registry 接口（项目层可通过 Declaration Merging 扩展）
 *
 * Key 格式：provider:model
 *
 * OpenRouter Key 支持两种格式（等价，并存）：
 * - 简称：openrouter:gemini-2.5-flash
 * - 全称：openrouter:google/gemini-2.5-flash（与 OpenRouter modelId 一致）
 *
 * OpenRouter Provider 定价差异：
 * 各 provider 定价不同，选型时可通过 openrouter.provider.sort 控制路由偏好。
 *
 * ── 关于下方各条目 JSDoc 里的定价 ────────────────────────────────────────
 * 那些「定价参考（YYYY.MM）」是**记录时点的快照**，仅供选型时快速比较量级，
 * 不是当前值、也不是成本核算依据。实际成本以 provider 在响应里报的扣费额为准
 * （OpenRouter 每次都带，见 cost-calculator 的 withReportedCost）；兜底估算表
 * 及其口径见 `utils/cost-calculator.ts` 的 MODEL_PRICING 表头。
 *
 * 特别注意 service tier：OpenRouter 的 `/flex` `/priority` `/fast` 档需显式 opt-in
 * （`service_tier` 参数、tier 后缀 slug、或 `:floor` / `:nitro`），本库未做任何
 * opt-in，故默认路由**不可达**这些档 —— 引用 flex 价会低估约一半。
 *
 * @see https://openrouter.ai/models
 * @see https://openrouter.ai/docs/features/provider-routing
 */
export interface LLMModelRegistry {
  // ==================== OpenRouter ====================
  /**
   * Gemini 2.5 Flash — deprecated。明確呼叫仍可用；新的預設不能再選它。
   *
   * 定价参考（2026.02）：Input $0.30/M, Output $2.50/M, Context 1M
   * Live 2026-08-15 OpenRouter：disable thinking → 200 / reasoning_tokens=0（thinkingLevel 不支持）。
   *
   * @see https://openrouter.ai/google/gemini-2.5-flash
   */
  'openrouter:gemini-2.5-flash': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-2.5-flash': ModelConfig<'openrouter'>;
  /**
   * Gemini 2.5 Pro — 不考虑使用（output ≥ $10/M）
   *
   * @see https://openrouter.ai/google/gemini-2.5-pro
   */
  // 'openrouter:gemini-2.5-pro': ModelConfig<'openrouter'>;
  // 'openrouter:google/gemini-2.5-pro': ModelConfig<'openrouter'>;
  /**
   * Gemini 2.5 Flash Lite
   *
   * 定价参考（2026.02）：Input $0.10/M, Output $0.40/M, Context 1M
   * Live 2026-08-15 OpenRouter：disable thinking → 200 / reasoning_tokens=0（thinkingLevel 不支持）。
   *
   * @see https://openrouter.ai/google/gemini-2.5-flash-lite
   */
  'openrouter:gemini-2.5-flash-lite': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-2.5-flash-lite': ModelConfig<'openrouter'>;
  /**
   * Gemini 3 Flash Preview
   *
   * Live 2026-08-15 OpenRouter：disable thinking → 200 / reasoning_tokens=0；effort=low → 53。
   * 3.5+ Flash 在 OpenRouter 关不掉；本 key 仍是 OR 上可关 thinking 的 3 Flash。
   *
   * @see https://openrouter.ai/google/gemini-3-flash-preview
   */
  'openrouter:gemini-3-flash-preview': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3-flash-preview': ModelConfig<'openrouter'>;
  /**
   * Claude 3.5 Sonnet — 不考虑使用（output ≥ $10/M）
   *
   * @see https://openrouter.ai/anthropic/claude-3.5-sonnet
   */
  // 'openrouter:claude-3.5-sonnet': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-3.5-sonnet': ModelConfig<'openrouter'>;
  /**
   * Claude 3.5 Haiku — 绝对 legacy（OpenRouter 404；同槽位为 Haiku 4.5）
   *
   * @see https://openrouter.ai/anthropic/claude-3.5-haiku
   */
  // 'openrouter:claude-3.5-haiku': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-3.5-haiku': ModelConfig<'openrouter'>;
  /**
   * Claude 4 Sonnet
   *
   * 定价参考（2026.02）：Input $3/M, Output $15/M（≤200K），Context 1M
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-4
   */
  'openrouter:claude-4-sonnet': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-4': ModelConfig<'openrouter'>;
  /**
   * Claude Sonnet 4.5
   *
   * 定价参考（2026.02）：Input $3/M, Output $15/M, Context 1M
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-4.5
   */
  'openrouter:claude-sonnet-4.5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-4.5': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 4.1 — 不考虑使用（output ≥ $10/M）
   *
   * @see https://openrouter.ai/anthropic/claude-opus-4.1
   */
  // 'openrouter:claude-4.1-opus': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-4.1': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 4.5 - 最强 coding — 停用于 2026-09-05（input ≥ $5/M）
   *
   * 定价参考（2026.02）：Input $5/M, Output $25/M, Context 200K
   *
   * @see https://openrouter.ai/anthropic/claude-opus-4.5
   */
  // 'openrouter:claude-opus-4.5': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-4.5': ModelConfig<'openrouter'>;
  /**
   * GPT-4o Mini
   *
   * @deprecated OpenAI API 将于 2027-01-14 停用 GPT-4o、GPT-4o mini、GPT-4.1 和 GPT-4.1 mini。
   * 请评估 `openrouter:gpt-6-luna`，先用推理强度 `none` 对比质量、延迟和成本。
   * OpenRouter 下线时间以其公告为准。旧别名保留，不自动切换。
   * @see https://developers.openai.com/api/docs/deprecations/
   * @see https://help.openai.com/en/articles/20001600
   *
   * 定价参考（2026.02）：Input $0.15/M, Output $0.60/M, Context 128K
   *
   * @see https://openrouter.ai/openai/gpt-4o-mini
   */
  'openrouter:gpt-4o-mini': ModelConfig<'openrouter'>;
  /**
   * @deprecated OpenAI API 将于 2027-01-14 停用此模型。请评估 `openrouter:openai/gpt-6-luna`（推理强度 `none`）。
   * @see https://help.openai.com/en/articles/20001600
   */
  'openrouter:openai/gpt-4o-mini': ModelConfig<'openrouter'>;
  /**
   * Grok 3 Mini — 绝对 legacy（OpenRouter 404；4.x 线接班）
   *
   * @see https://openrouter.ai/x-ai/grok-3-mini
   */
  // 'openrouter:grok-3-mini': ModelConfig<'openrouter'>;
  // 'openrouter:x-ai/grok-3-mini': ModelConfig<'openrouter'>;
  /**
   * Grok 4.1 Fast — 绝对 legacy（LIVE 2026-08-15 OpenRouter 404 deprecated，官方改推 4.3）
   *
   * @see https://openrouter.ai/x-ai/grok-4.3
   */
  // 'openrouter:grok-4.1-fast': ModelConfig<'openrouter'>;
  // 'openrouter:x-ai/grok-4.1-fast': ModelConfig<'openrouter'>;
  /**
   * Step 3.5 Flash
   *
   * OpenRouter standard: Input $0.10/M, Output $0.30/M, Context 256K。
   * LIVE 2026-08-15 OpenRouter：disable → 400 mandatory。
   * `:free` slug 同日 404（paid only）。
   *
   * @see https://openrouter.ai/stepfun/step-3.5-flash
   */
  'openrouter:step-3.5-flash': ModelConfig<'openrouter'>;
  'openrouter:stepfun/step-3.5-flash': ModelConfig<'openrouter'>;
  // 'openrouter:stepfun/step-3.5-flash:free': ModelConfig<'openrouter'>; // LIVE 2026-08-15 OpenRouter 404
  /**
   * DeepSeek V3.2 - Roleplay #1
   *
   * 定价参考（2026.02）：Input $0.26/M, Output $0.38/M, Context 164K
   *
   * 特点：
   * - Roleplay 排名 #1
   * - 支持 reasoning 模式（可通过 reasoning_enabled 控制）
   * - DSA 稀疏注意力，长上下文高效
   * - GPT-5 级别推理能力
   *
   * Provider 定价（选型时注意）：
   * | Provider | Input | Output |
   * |----------|-------|--------|
   * | DeepInfra / AtlasCloud | $0.26 | $0.38 |
   * | NovitaAI | $0.269 | $0.40 |
   * | SiliconFlow | $0.27 | $0.42 |
   * | Parasail | $0.28 | $0.45 |
   * | Google Vertex | $0.56 | $1.68 | ← 贵 2-4x，慎用
   *
   * 建议：openrouter.provider.sort: 'price' 优先低价 provider
   */
  'openrouter:deepseek-v3.2': ModelConfig<'openrouter'>;
  'openrouter:deepseek/deepseek-v3.2': ModelConfig<'openrouter'>;
  /**
   * Kimi K2.5 - MoonshotAI 多模态模型
   *
   * 定价参考（2026.02）：Input $0.23/M, Output $3/M, Context 262K
   *
   * 视觉编码、Agent 工具调用能力强
   *
   * Provider 定价（选型时注意）：
   * | Provider | Input | Output |
   * |----------|-------|--------|
   * | SiliconFlow | $0.23 | $3 | ← 最低价
   * | DeepInfra | $0.45 | $2.25 |
   * | Inceptron / AtlasCloud / Together | $0.50 | $2.40-2.80 |
   * | NovitaAI / Moonshot / Fireworks / Baseten | $0.60 | $2.85-3 |
   * | Venice | $0.75 | $3.75 | ← 贵 2-3x
   *
   * 建议：openrouter.provider.sort: 'price' 优先 SiliconFlow
   *
   * @deprecated OpenRouter catalog `expiration_date: 2027-01-26`; explicit calls remain resolvable until removal.
   * @see https://openrouter.ai/moonshotai/kimi-k2.5
   */
  'openrouter:kimi-k2.5': ModelConfig<'openrouter'>;
  /** @deprecated OpenRouter catalog `expiration_date: 2027-01-26`; explicit calls remain resolvable until removal. */
  'openrouter:moonshotai/kimi-k2.5': ModelConfig<'openrouter'>;
  /**
   * OpenRouter Auto — 路由器，不是固定模型：底层模型/供应商由 OpenRouter 按请求选择，
   * 因此没有静态定价（成本按 API 返回值计）。注册于此使它成为模型设置的合法取值。
   *
   * @see https://openrouter.ai/openrouter/auto
   */
  'openrouter:openrouter/auto': ModelConfig<'openrouter'>;
  // GLM 5 - 不考虑使用（Z.ai，质量不够稳定）
  // 'openrouter:glm-5': ModelConfig<'openrouter'>;
  // 'openrouter:z-ai/glm-5': ModelConfig<'openrouter'>;
  /**
   * GLM 5.3 Flash（Z.ai）— 2026-09-16 注册为 calo V2 Root 候选，仅注册、未路由。
   *
   * OpenRouter 目录（2026-09-16）：canonical `z-ai/glm-5.3-flash-20260826`，context 1,310,720
   * （top provider 1,048,576 / max completion 131,072），$0.10/$0.3333 per 1M，cache read $0.02。
   * `reasoning.mandatory = true`：thinking=none 走参数层 fallback（见 reasoningRequired）。
   *
   * @see https://openrouter.ai/z-ai/glm-5.3-flash
   */
  'openrouter:glm-5.3-flash': ModelConfig<'openrouter'>;
  'openrouter:z-ai/glm-5.3-flash': ModelConfig<'openrouter'>;
  /**
   * Gemma 4 31B（Google 开源权重，多家供应商）— 2026-12-22 注册，calo-voice 已在直连使用。
   *
   * OpenRouter 目录（2026-12-22）：输入文本、图片、视频，context 262,144；最低价 $0.10/$0.34 per 1M，目录标价 $0.20/$0.40。
   * reasoning 可关，默认关闭。各家上限不同（max completion 8,192～235,929，个别 context 65,536），长输出要自行指定供应商。
   *
   * @see https://openrouter.ai/google/gemma-4-31b-it
   */
  'openrouter:gemma-4-31b-it': ModelConfig<'openrouter'>;
  'openrouter:google/gemma-4-31b-it': ModelConfig<'openrouter'>;
  /**
   * MiniMax M2.5 - Programming #1, Technology #1
   *
   * 定价参考（2026.02）：Input $0.30/M, Output $1.10/M, Context 196K
   *
   * 特点：
   * - SWE-Bench Verified 80.2%，Multi-SWE-Bench 51.3%
   * - 基于 M2.1 扩展到通用办公（Word/Excel/PPT）
   * - 多 Agent 协作、跨软件环境切换
   * - token 效率优化，规划式输出
   *
   * ⚠️ 限制：
   * - reasoning 强制开启，无法关闭（400 "Reasoning is mandatory"）
   * - Function Calling / 结构化输出能力差，容易漏字段（finishReason=stop 但 schema 不完整）
   * - 不适合需要严格 JSON Schema 遵守的场景（如 generateObject）
   *
   * Provider 定价（选型时注意）：
   * | Provider | Input | Output |
   * |----------|-------|--------|
   * | Inceptron | $0.30 | $1.10 | ← 最低价
   * | Parasail / Fireworks / AtlasCloud / Friendli / MiniMax | $0.30 | $1.20 |
   *
   * @see https://openrouter.ai/minimax/minimax-m2.5
   */
  'openrouter:minimax-m2.5': ModelConfig<'openrouter'>;
  'openrouter:minimax/minimax-m2.5': ModelConfig<'openrouter'>;
  /**
   * MiniMax M3
   *
   * OpenRouter standard: Input $0.30/M, Output $1.20/M, Context 1M.
   * Reasoning 可关闭。
   *
   * @see https://openrouter.ai/minimax/minimax-m3
   */
  'openrouter:minimax-m3': ModelConfig<'openrouter'>;
  'openrouter:minimax/minimax-m3': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.1 Flash Lite
   *
   * 定价参考（2026.03）：Input $0.25/M, Output $1.50/M, Context 1M
   * Live 2026-08-15 OpenRouter：disable thinking → 200 / reasoning_tokens=0；effort=low → 58。
   *
   * @see https://openrouter.ai/google/gemini-3.1-flash-lite
   */
  'openrouter:gemini-3.1-flash-lite': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.1-flash-lite': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.5 Flash - GA
   *
   * 定价参考（2026.05）：Input $1.50/M, Output $9/M, Context 1M
   * Live 2026-08-15 OpenRouter：disable thinking → 400 mandatory。Vertex Express 另测，见 vertex: key。
   *
   * @see https://openrouter.ai/google/gemini-3.5-flash
   */
  'openrouter:gemini-3.5-flash': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.5-flash': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.5 Flash-Lite - GA
   *
   * OpenRouter standard: Input $0.30/M, Output $2.50/M, Context 1,048,576, Max output 65,536.
   * Live 2026-08-15 OpenRouter：disable thinking → 400 mandatory。Vertex Express 另测，见 vertex: key。
   *
   * @see https://openrouter.ai/google/gemini-3.5-flash-lite
   */
  'openrouter:gemini-3.5-flash-lite': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.5-flash-lite': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.6 Flash - GA
   *
   * OpenRouter google-ai-studio 定价（2027-01-01 实核）：
   * - Standard: Input $1.50/M, Output $7.50/M ← 默认路由走这档
   * - Flex: Input $0.75/M, Output $3.75/M（需 opt-in，默认不可达）
   * - Priority: Input $2.70/M, Output $13.50/M（需 opt-in）
   * - Context 1,048,576；Max output 65,536
   *
   * Live 2026-08-15 OpenRouter：disable thinking → 400 mandatory。Vertex Express 另测，见 vertex: key。
   *
   * @see https://openrouter.ai/google/gemini-3.6-flash
   */
  'openrouter:gemini-3.6-flash': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.6-flash': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.7 Flash — deprecated for new defaults; explicit calls remain resolvable.
   * Google Cloud retirement: 2027-01-28; recommended replacement: Gemini 4 Hydrogen.
   * @see https://docs.cloud.google.com/gemini/platform/models/gemini/3-7-flash.md.txt
   *
   * OpenRouter google-ai-studio 定价（2027-01-01 实核）：
   * - Standard: Input $1.50/M, Output $7.50/M ← 默认路由走这档
   * - Flex: Input $0.75/M, Output $3.75/M（需 opt-in，默认不可达）
   * - Priority: Input $2.70/M, Output $13.50/M（需 opt-in）
   * - Context 1,048,576；Max output 65,536
   *
   * Live 2026-08-15 OpenRouter：disable thinking → 400 mandatory。未注册 vertex: 路由。
   *
   * @see https://openrouter.ai/google/gemini-3.7-flash
   */
  'openrouter:gemini-3.7-flash': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.7-flash': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.8 Flash - GA
   *
   * OpenRouter google-ai-studio 定价（2027-01-01 实核）：
   * - Standard: Input $1.50/M, Output $7.50/M ← 默认路由走这档
   * - Flex: Input $0.75/M, Output $3.75/M（需 opt-in，默认不可达）
   * - Priority: Input $2.70/M, Output $13.50/M（需 opt-in）
   * - Context 1,048,576；Max output 65,536
   *
   * Live 2026-09-05 OpenRouter：raw `reasoning:{enabled:false}` → 400 mandatory（3 次稳定复现，
   * 见 openrouter.2026-09-models.spec.live.ts），故 reasoningRequired: true。
   * 注意 thinking:'none' 下 reasoningTokens 实测在 0 与数十之间波动 —— mandatory 指
   * 「不可 disable」，不代表每次都产生 reasoning token。
   * google: / vertex: / vertex-global: 已注册；直连 disable 尚未 live-probed，none→low。
   *
   * @see https://openrouter.ai/google/gemini-3.8-flash
   */
  'openrouter:gemini-3.8-flash': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-3.8-flash': ModelConfig<'openrouter'>;
  /**
   * Gemini Helium / Gemini 4 Hydrogen / Neon / Carbon。官方 latest-model 頁。
   * OpenRouter 目錄 `reasoning.mandatory = true`：thinking=none 時 Helium 改送 minimal，Gemini 4 改送 low。
   *
   * @see https://aistudio.google.com/docs/latest-model
   */
  'openrouter:gemini-helium': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-helium': ModelConfig<'openrouter'>;
  'openrouter:gemini-4-hydrogen': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-4-hydrogen': ModelConfig<'openrouter'>;
  'openrouter:gemini-4-neon': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-4-neon': ModelConfig<'openrouter'>;
  'openrouter:gemini-4-carbon': ModelConfig<'openrouter'>;
  'openrouter:google/gemini-4-carbon': ModelConfig<'openrouter'>;

  /**
   * Gemini 3.1 Pro Preview — 不考虑使用（output ≥ $10/M）
   *
   * @see https://openrouter.ai/google/gemini-3.1-pro-preview
   */
  // 'openrouter:gemini-3.1-pro-preview': ModelConfig<'openrouter'>;
  // 'openrouter:google/gemini-3.1-pro-preview': ModelConfig<'openrouter'>;

  // ---- Anthropic Claude (4.5+) ----
  /**
   * Claude Haiku 4.5 - 低价快速
   *
   * 定价参考（2026.05）：Input $1/M, Output $5/M, Context 200K
   *
   * @see https://openrouter.ai/anthropic/claude-haiku-4.5
   */
  'openrouter:claude-haiku-4.5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-haiku-4.5': ModelConfig<'openrouter'>;
  /**
   * Claude Haiku 5.5 — OpenRouter anthropic/claude-haiku-5.5。from $0.10/$0.50 per 1M。
   * thinking 預設開，可關閉（2026-12-23 實測），不標 reasoningRequired。
   *
   * @see https://openrouter.ai/anthropic/claude-haiku-5.5
   */
  'openrouter:claude-haiku-5.5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-haiku-5.5': ModelConfig<'openrouter'>;
  // Claude Fable 5.2：Input $8/M, Output $40/M，比 Opus 5.5 貴。只留註解，不註冊。
  // @see https://platform.claude.com/docs/en/models/fable-5-2/overview
  /**
   * Claude Sonnet 4.6 - 旗舰对话/工具调用
   *
   * 定价参考（2026.05）：Input $3/M, Output $15/M, Context 1M
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-4.6
   */
  'openrouter:claude-sonnet-4.6': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-4.6': ModelConfig<'openrouter'>;
  /**
   * Claude Sonnet 5 - 1M context / adaptive reasoning
   *
   * OpenRouter standard: Input $2/M, Output $10/M, Max output 128K.
   * Reasoning 可关闭；provider 默认 medium，library 支持 low/medium/high 子集。
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-5
   */
  'openrouter:claude-sonnet-5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-5': ModelConfig<'openrouter'>;
  /**
   * Claude Sonnet 5.5 - 1M context / mandatory reasoning
   *
   * OpenRouter standard: Input $2/M, Output $10/M（与 Sonnet 5 同价）。
   * Reasoning 强制：live 探测 raw `reasoning:{enabled:false}` → 400 "Reasoning is mandatory"
   * （见 openrouter.2026-07-models.spec.live.ts），故 reasoningRequired: true（Sonnet 5 可关闭，5.5 不可）。
   * OpenRouter 元数据列出 temperature 参数（Sonnet 5 没有）。
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-5.5
   */
  'openrouter:claude-sonnet-5.5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-5.5': ModelConfig<'openrouter'>;
  /**
   * Claude Sonnet 5.6 - 1M context / mandatory reasoning
   *
   * OpenRouter standard: Input $2/M, Output $10/M（与 Sonnet 5.5 同价）。
   * Live 探测（2026-12-22）：raw `reasoning:{enabled:false}` → 400 "Reasoning is mandatory"，故 reasoningRequired: true；
   * `tool_choice:"required"` → 400 "does not support forced tool use"，与 supportsForcedToolChoice 的推导一致
   * （见 openrouter.2026-09-models.spec.live.ts）。
   *
   * @see https://openrouter.ai/anthropic/claude-sonnet-5.6
   */
  'openrouter:claude-sonnet-5.6': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-sonnet-5.6': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 4.6 — 停用于 2026-09-05（input ≥ $5/M）
   *
   * 定价参考（2026.05）：Input $5/M, Output $25/M, Context 1M
   *
   * @see https://openrouter.ai/anthropic/claude-opus-4.6
   */
  // 'openrouter:claude-opus-4.6': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-4.6': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 4.7 — 停用于 2026-09-05（input ≥ $5/M）
   *
   * 定价参考（2026.05）：Input $5/M, Output $25/M, Context 1M
   *
   * @see https://openrouter.ai/anthropic/claude-opus-4.7
   */
  // 'openrouter:claude-opus-4.7': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-4.7': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 4.8 - 1M context / optional reasoning — 停用于 2026-09-05（output $25/M）
   *
   * @see https://openrouter.ai/anthropic/claude-opus-4.8
   */
  // 'openrouter:claude-opus-4.8': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-4.8': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 5 - 最新旗舰 — 停用于 2026-09-05（output $25/M）
   *
   * Reasoning 可关闭；provider 默认 high。
   *
   * @see https://openrouter.ai/anthropic/claude-opus-5
   */
  // 'openrouter:claude-opus-5': ModelConfig<'openrouter'>;
  // 'openrouter:anthropic/claude-opus-5': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 5.5 - 1M context / frontier reasoning & agentic
   *
   * OpenRouter standard: Input $4/M, Output $20/M, Context 1M.
   * Reasoning 强制开启（mandatory: true，不支持 none，缺省 fallback 至 low）。
   *
   * @see https://openrouter.ai/anthropic/claude-opus-5.5
   */
  'openrouter:claude-opus-5.5': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-opus-5.5': ModelConfig<'openrouter'>;
  /**
   * Claude Opus 5.6 - 1M context / frontier reasoning & agentic
   *
   * OpenRouter standard: Input $4/M, Output $20/M, Context 1M（与 Opus 5.5 同价）。
   * Live 探测（2026-12-22）：raw `reasoning:{enabled:false}` → 400 "Reasoning is mandatory"，故 reasoningRequired: true
   * （缺省 fallback 至 low）；`tool_choice:"required"` → 400 "does not support forced tool use"。
   *
   * @see https://openrouter.ai/anthropic/claude-opus-5.6
   */
  'openrouter:claude-opus-5.6': ModelConfig<'openrouter'>;
  'openrouter:anthropic/claude-opus-5.6': ModelConfig<'openrouter'>;

  // ---- OpenAI GPT-5 ----
  /**
   * GPT-5.1
   *
   * 定价参考（2026.05）：Input $1.25/M, Output $10/M, Context 400K
   *
   * @see https://openrouter.ai/openai/gpt-5.1
   */
  'openrouter:gpt-5.1': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.1': ModelConfig<'openrouter'>;
  /**
   * GPT-5.2
   *
   * 定价参考（2026.05）：Input $1.75/M, Output $14/M, Context 400K
   *
   * @see https://openrouter.ai/openai/gpt-5.2
   */
  'openrouter:gpt-5.2': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.2': ModelConfig<'openrouter'>;
  /**
   * GPT-5.4 - 主力
   *
   * 定价参考（2026.05）：Input $2.50/M, Output $15/M, Context 1.05M
   *
   * @see https://openrouter.ai/openai/gpt-5.4
   */
  'openrouter:gpt-5.4': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.4': ModelConfig<'openrouter'>;
  /**
   * GPT-5.4 Mini
   *
   * 定价参考（2026.05）：Input $0.75/M, Output $4.50/M, Context 400K
   *
   * @see https://openrouter.ai/openai/gpt-5.4-mini
   */
  'openrouter:gpt-5.4-mini': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.4-mini': ModelConfig<'openrouter'>;
  /**
   * GPT-5.4 Nano
   *
   * 定价参考（2026.05）：Input $0.20/M, Output $1.25/M, Context 400K
   *
   * @see https://openrouter.ai/openai/gpt-5.4-nano
   */
  'openrouter:gpt-5.4-nano': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.4-nano': ModelConfig<'openrouter'>;
  /**
   * GPT-5.5 - 最新旗舰 — 停用于 2026-09-05（input ≥ $5/M）
   *
   * 定价参考（2026.05）：Input $5/M, Output $30/M, Context 1.05M
   *
   * @see https://openrouter.ai/openai/gpt-5.5
   */
  // 'openrouter:gpt-5.5': ModelConfig<'openrouter'>;
  // 'openrouter:openai/gpt-5.5': ModelConfig<'openrouter'>;
  /**
   * GPT-5.6 family - 1.05M context / 128K max output
   *
   * OpenRouter standard (≤272K input tokens):
   * - Luna: Input $1/M, Output $6/M
   * - Terra: Input $2.50/M, Output $15/M
   * - Sol: Input $5/M, Output $30/M
   *
   * >272K input tokens 使用 OpenRouter long-context override；API-returned cost 优先于静态估算。
   * Reasoning 支持 none/low/medium/high（provider 另支持 xhigh/max）。
   */
  'openrouter:gpt-5.6-luna': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.6-luna': ModelConfig<'openrouter'>;
  'openrouter:gpt-5.6-terra': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.6-terra': ModelConfig<'openrouter'>;
  'openrouter:gpt-5.6-sol': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-5.6-sol': ModelConfig<'openrouter'>;

  // ---- OpenAI GPT-6 ----
  /**
   * GPT-6 Sol
   *
   * OpenRouter standard (≤272K input tokens): Input $2/M, Output $10/M;
   * long context (>272K input): Input $4/M, Output $15/M. Context 1.05M.
   *
   * @see https://openrouter.ai/openai/gpt-6-sol
   */
  'openrouter:gpt-6-sol': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6-sol': ModelConfig<'openrouter'>;
  /**
   * GPT-6 Sol Pro
   *
   * OpenRouter standard (≤272K input tokens): Input $2/M, Output $10/M;
   * long context (>272K input): Input $4/M, Output $15/M. Context 1.05M.
   * Served with reasoning.mode set to 'pro'.
   *
   * @see https://openrouter.ai/openai/gpt-6-sol-pro
   */
  'openrouter:gpt-6-sol-pro': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6-sol-pro': ModelConfig<'openrouter'>;
  /**
   * GPT-6 Luna
   *
   * OpenRouter standard (≤272K input tokens): Input $0.10/M, Output $0.50/M;
   * long context (>272K input): Input $0.20/M, Output $0.75/M. Context 1.05M.
   *
   * @see https://openrouter.ai/openai/gpt-6-luna
   */
  'openrouter:gpt-6-luna': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6-luna': ModelConfig<'openrouter'>;
  /**
   * GPT-6 Luna Pro
   *
   * OpenRouter standard (≤272K input tokens): Input $0.10/M, Output $0.50/M;
   * long context (>272K input): Input $0.20/M, Output $0.75/M. Context 1.05M.
   * Served with reasoning.mode set to 'pro'.
   *
   * @see https://openrouter.ai/openai/gpt-6-luna-pro
   */
  'openrouter:gpt-6-luna-pro': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6-luna-pro': ModelConfig<'openrouter'>;
  /**
   * GPT-6.1 Terra
   *
   * OpenRouter standard (≤272K input tokens): Input $1/M, Output $5/M;
   * long context (>272K input): Input $2/M, Output $7.50/M. Context 1.05M.
   *
   * @see https://openrouter.ai/openai/gpt-6.1-terra
   */
  'openrouter:gpt-6.1-terra': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6.1-terra': ModelConfig<'openrouter'>;
  /**
   * GPT-6.2 Sol — OpenRouter openai/gpt-6.2-sol。Input $2/M, Output $10/M。
   * OpenRouter 目錄 `reasoning.mandatory = true`：thinking=none 改送 low。
   *
   * @see https://openrouter.ai/openai/gpt-6.2-sol
   */
  'openrouter:gpt-6.2-sol': ModelConfig<'openrouter'>;
  'openrouter:openai/gpt-6.2-sol': ModelConfig<'openrouter'>;
  // GPT-6.2 Astra：Input $8/M, Output $40/M，比 Opus 5.5 貴。只留註解，不註冊。
  // @see https://developers.openai.com/api/docs/models/gpt-6.2-astra

  // ---- xAI Grok (4.20+) ----
  /**
   * Grok 4.20 - 2M context
   *
   * OpenRouter standard (≤200K input tokens): Input $1.25/M, Output $2.50/M；
   * long context (>200K input): Input $2.50/M, Output $5/M.
   *
   * @see https://openrouter.ai/x-ai/grok-4.20
   */
  'openrouter:grok-4.20': ModelConfig<'openrouter'>;
  'openrouter:x-ai/grok-4.20': ModelConfig<'openrouter'>;
  /**
   * Grok 4.3 - 最新旗舰
   *
   * 定价参考（2026.05）：Input $1.25/M, Output $2.50/M, Context 1M
   *
   * @see https://openrouter.ai/x-ai/grok-4.3
   */
  'openrouter:grok-4.3': ModelConfig<'openrouter'>;
  'openrouter:x-ai/grok-4.3': ModelConfig<'openrouter'>;
  /**
   * Grok 4.5 - 500K context
   *
   * OpenRouter standard (≤200K input tokens): Input $2/M, Output $6/M；long context 为 $4/$12。
   * Reasoning 强制开启，provider 默认 high；library 对 no-thinking intent 以 low fallback。
   *
   * @see https://openrouter.ai/x-ai/grok-4.5
   */
  'openrouter:grok-4.5': ModelConfig<'openrouter'>;
  'openrouter:x-ai/grok-4.5': ModelConfig<'openrouter'>;
  /**
   * Grok 4.6 - 最新旗舰，500K context
   *
   * OpenRouter standard (≤200K input tokens): Input $2/M, Output $6/M；long context 为 $4/$12。
   * Reasoning 强制开启，provider 默认 high；library 对 no-thinking intent 以 low fallback。
   *
   * @see https://openrouter.ai/x-ai/grok-4.6
   */
  'openrouter:grok-4.6': ModelConfig<'openrouter'>;
  'openrouter:x-ai/grok-4.6': ModelConfig<'openrouter'>;
  /**
   * Grok 4.7 - 最新旗舰，500K context
   *
   * OpenRouter standard (≤200K input tokens): Input $1.60/M, Output $4.80/M;
   * long context (>200K input): Input $3.20/M, Output $9.60/M. Context 500K.
   * Reasoning 强制开启（mandatory: true，不支持 none，缺省 fallback 至 low）。
   *
   * @see https://openrouter.ai/x-ai/grok-4.7
   */
  'openrouter:grok-4.7': ModelConfig<'openrouter'>;
  'openrouter:x-ai/grok-4.7': ModelConfig<'openrouter'>;

  // ---- DeepSeek / MoonshotAI Kimi / Qwen ----
  /**
   * DeepSeek V4 Flash - 高性价比
   *
   * 定价参考（2026.05）：Input $0.112/M, Output $0.224/M, Context 1M
   *
   * @see https://openrouter.ai/deepseek/deepseek-v4-flash
   */
  'openrouter:deepseek-v4-flash': ModelConfig<'openrouter'>;
  'openrouter:deepseek/deepseek-v4-flash': ModelConfig<'openrouter'>;
  /**
   * DeepSeek V4.1 Flash 1017 (:nitro throughput-prioritized routing)
   *
   * OpenRouter catalog (2026-12): Input $0.045/M, Output $0.25/M (standard catalog; `:nitro` routes by
   * throughput and may hit fast/higher-rate endpoints, actual cost via reported usage.cost), Context 1M.
   * Reasoning optional (`supported_efforts` includes `none`); `structured_outputs` / `response_format` supported.
   *
   * @see https://openrouter.ai/deepseek/deepseek-v4.1-flash-1017
   */
  'openrouter:deepseek-v4.1-flash-1017:nitro': ModelConfig<'openrouter'>;
  'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro': ModelConfig<'openrouter'>;
  /**
   * DeepSeek V4 Pro - 旗舰推理
   *
   * 定价参考（2026.05）：Input $0.435/M, Output $0.87/M, Context 1M
   *
   * @see https://openrouter.ai/deepseek/deepseek-v4-pro
   */
  'openrouter:deepseek-v4-pro': ModelConfig<'openrouter'>;
  'openrouter:deepseek/deepseek-v4-pro': ModelConfig<'openrouter'>;
  /**
   * Kimi K2.6 - MoonshotAI 新一代
   *
   * 定价参考（2026.05）：Input $0.73/M, Output $3.49/M, Context 262K
   *
   * @see https://openrouter.ai/moonshotai/kimi-k2.6
   */
  'openrouter:kimi-k2.6': ModelConfig<'openrouter'>;
  'openrouter:moonshotai/kimi-k2.6': ModelConfig<'openrouter'>;
  /**
   * Kimi K2 Thinking - 推理特化（reasoning 强制开启）
   *
   * 定价参考（2026.05）：Input $0.60/M, Output $2.50/M, Context 262K
   *
   * @see https://openrouter.ai/moonshotai/kimi-k2-thinking
   */
  'openrouter:kimi-k2-thinking': ModelConfig<'openrouter'>;
  'openrouter:moonshotai/kimi-k2-thinking': ModelConfig<'openrouter'>;
  /**
   * Kimi K3 - 2.8T open-weight multimodal reasoning model
   *
   * OpenRouter standard: Input $3/M, Output $15/M, Context 1,048,576.
   * Reasoning metadata 为非强制，provider 默认 max；library 支持 low/high 子集。
   *
   * @see https://openrouter.ai/moonshotai/kimi-k3
   */
  'openrouter:kimi-k3': ModelConfig<'openrouter'>;
  'openrouter:moonshotai/kimi-k3': ModelConfig<'openrouter'>;
  /**
   * Kimi K2.7 Code - 代码特化（reasoning 强制开启）
   *
   * OpenRouter standard: Input $0.67/M, Output $3.40/M, Context 262K.
   *
   * @see https://openrouter.ai/moonshotai/kimi-k2.7-code
   */
  'openrouter:kimi-k2.7-code': ModelConfig<'openrouter'>;
  'openrouter:moonshotai/kimi-k2.7-code': ModelConfig<'openrouter'>;
  /**
   * Qwen3.6 Flash - 高性价比
   *
   * 定价参考（2026.05）：Input $0.1875/M, Output $1.125/M, Context 1M
   *
   * @see https://openrouter.ai/qwen/qwen3.6-flash
   */
  'openrouter:qwen3.6-flash': ModelConfig<'openrouter'>;
  'openrouter:qwen/qwen3.6-flash': ModelConfig<'openrouter'>;
  /**
   * Qwen3.7 Flash
   *
   * OpenRouter standard: Input $0.03/M, Output $0.13/M, Context 1M.
   * Reasoning 可关闭。
   *
   * @see https://openrouter.ai/qwen/qwen3.7-flash
   */
  'openrouter:qwen3.7-flash': ModelConfig<'openrouter'>;
  'openrouter:qwen/qwen3.7-flash': ModelConfig<'openrouter'>;
  /**
   * Qwen3.7 Max
   *
   * 定价参考（2026.05）：Input $2.50/M, Output $7.50/M, Context 1M
   *
   * @see https://openrouter.ai/qwen/qwen3.7-max
   */
  'openrouter:qwen3.7-max': ModelConfig<'openrouter'>;
  'openrouter:qwen/qwen3.7-max': ModelConfig<'openrouter'>;
  /**
   * Qwen3.8 Max - 最新旗舰
   *
   * OpenRouter standard: Input $2/M, Output $6/M, Context 1M.
   * Reasoning 强制开启，provider 默认 xhigh；library 对 no-thinking intent 以 low fallback。
   *
   * @see https://openrouter.ai/qwen/qwen3.8-max
   */
  'openrouter:qwen3.8-max': ModelConfig<'openrouter'>;
  'openrouter:qwen/qwen3.8-max': ModelConfig<'openrouter'>;

  // ---- Cohere ----
  /**
   * Command A+ - 企業級 Agentic Workflow 旗艦
   *
   * OpenRouter standard: Input $0.30/M, Output $1.50/M, Context 192K.
   * 支持 Strict Schema、Native Tool Calling 與結構化輸出。Reasoning 可關閉。
   *
   * @see https://openrouter.ai/cohere/command-a-plus
   */
  'openrouter:command-a-plus': ModelConfig<'openrouter'>;
  'openrouter:cohere/command-a-plus': ModelConfig<'openrouter'>;

  // ==================== Google Direct (AI Studio) ====================
  // LIVE 2026-08-15 generateText（disable=thinkingBudget:0 / thinkingLevel），非 resolveThinking。
  // TESTED disable → reasoning_tokens=0：2.5-flash/lite、3-flash-preview、3.1-flash-lite、3.5-flash、3.7-flash
  // TESTED thinkingLevel=low：3-preview 21、3.1-lite 57、3.5-flash 57、3.7-flash 57
  // 2.5 thinkingLevel=low → 400 "Thinking level is not supported"（保持缺省 budget）
  // 3.5-flash-lite / 3.6：thinkingBudget:0 → 400；none 走 thinkingLevel:minimal（reasoning_tokens=0）
  // 3.8-flash：2026-09-17 注册；disable 未 live-probed，none→low。
  'google:gemini-2.5-flash': ModelConfig<'google'>;
  // 'google:gemini-2.5-pro': ModelConfig<'google'>; // 不考虑使用（output ≥ $10/M）
  'google:gemini-2.5-flash-lite': ModelConfig<'google'>;
  'google:gemini-3-flash-preview': ModelConfig<'google'>;
  'google:gemini-3.1-flash-lite': ModelConfig<'google'>;
  'google:gemini-3.5-flash': ModelConfig<'google'>;
  'google:gemini-3.5-flash-lite': ModelConfig<'google'>;
  'google:gemini-3.6-flash': ModelConfig<'google'>;
  /** @deprecated New defaults should use an active Flash model; explicit calls remain resolvable. */
  'google:gemini-3.7-flash': ModelConfig<'google'>;
  'google:gemini-3.8-flash': ModelConfig<'google'>;
  // Gemini Helium / Gemini 4：官方 latest-model 頁。disable 未 live-probed；Helium none→minimal，Gemini 4 none→low。
  'google:gemini-helium': ModelConfig<'google'>;
  'google:gemini-4-hydrogen': ModelConfig<'google'>;
  'google:gemini-4-neon': ModelConfig<'google'>;
  'google:gemini-4-carbon': ModelConfig<'google'>;
  // 'google:gemini-3.1-pro-preview': ModelConfig<'google'>; // 不考虑使用（output ≥ $10/M）

  // ==================== Vertex AI (Express Mode) ====================
  // LIVE 2026-08-15 generateText（STG Vertex API key 實測）。
  // TESTED disable → reasoning_tokens=0：2.5-flash/lite、3-flash-preview、3.1-flash-lite、3.5-flash/lite、3.6-flash、3.7-flash
  // TESTED thinkingLevel：3-preview 57 / 3.1-lite 58 / 3.5 55 / 3.5-lite 50 / 3.6 59 / 3.7 medium=60 high=107（low=0）
  // 2.5 thinkingLevel=low → 400 thinking_level is not supported（保持缺省 budget）
  // 3.8-flash：2026-09-17 注册；Flex/Priority listed；disable 未 live-probed，none→low。
  'vertex:gemini-2.5-flash': ModelConfig<'vertex'>;
  // 'vertex:gemini-2.5-pro': ModelConfig<'vertex'>; // 不考虑使用（output ≥ $10/M）
  'vertex:gemini-2.5-flash-lite': ModelConfig<'vertex'>;
  'vertex:gemini-3-flash-preview': ModelConfig<'vertex'>;
  'vertex:gemini-3.1-flash-lite': ModelConfig<'vertex'>;
  'vertex:gemini-3.5-flash': ModelConfig<'vertex'>;
  'vertex:gemini-3.5-flash-lite': ModelConfig<'vertex'>;
  'vertex:gemini-3.6-flash': ModelConfig<'vertex'>;
  /** @deprecated New defaults should use an active Flash model; explicit calls remain resolvable. */
  'vertex:gemini-3.7-flash': ModelConfig<'vertex'>;
  'vertex:gemini-3.8-flash': ModelConfig<'vertex'>;
  'vertex:gemini-helium': ModelConfig<'vertex'>;
  'vertex:gemini-4-hydrogen': ModelConfig<'vertex'>;
  'vertex:gemini-4-neon': ModelConfig<'vertex'>;
  'vertex:gemini-4-carbon': ModelConfig<'vertex'>;
  // 'vertex:gemini-3.1-pro-preview': ModelConfig<'vertex'>; // 不考虑使用（output ≥ $10/M）

  // ==================== Vertex AI (project/global mode) ====================
  // UNTESTED 2026-08-15：測試環境無 GOOGLE_VERTEX_PROJECT，未做 live generateText。
  // 不得把上面 Express「可关 thinking」的结论套到这些 key。
  // 3.8-flash：2026-09-17 注册；与 3.6 一样保守 none→low。
  'vertex-global:gemini-2.5-flash': ModelConfig<'vertex-global'>;
  // 'vertex-global:gemini-2.5-pro': ModelConfig<'vertex-global'>; // 不考虑使用（output ≥ $10/M）
  'vertex-global:gemini-2.5-flash-lite': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3-flash-preview': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-helium': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-4-hydrogen': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-4-neon': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-4-carbon': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3.1-flash-lite': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3.5-flash': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3.5-flash-lite': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3.6-flash': ModelConfig<'vertex-global'>;
  'vertex-global:gemini-3.8-flash': ModelConfig<'vertex-global'>;
  // 'vertex-global:gemini-3.1-pro-preview': ModelConfig<'vertex-global'>; // 不考虑使用（output ≥ $10/M）

  // ==================== AWS Bedrock ====================
  // 模型可用性已在 mission-ai-v2（account 421454274824）/ us-east-2 验证（2026-07-17）。
  // Claude 全系为 inference-profile only，modelId 使用 us.anthropic.* 前缀。
  /**
   * Claude Haiku 4.5 - 低价快速
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/models-supported.html
   */
  'bedrock:claude-haiku-4.5': ModelConfig<'bedrock'>;
  /** Claude Sonnet 4.5 */
  'bedrock:claude-sonnet-4.5': ModelConfig<'bedrock'>;
  /** Claude Sonnet 4.6 */
  'bedrock:claude-sonnet-4.6': ModelConfig<'bedrock'>;
  /**
   * Claude Sonnet 5.6（US inference profile）。adaptive thinking，reasoning 不能关闭。
   *
   * @see https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html
   */
  'bedrock:claude-sonnet-5.6': ModelConfig<'bedrock'>;
  /** Claude Opus 4.5 — 停用于 2026-09-05（input ≥ $5/M） */
  // 'bedrock:claude-opus-4.5': ModelConfig<'bedrock'>;
  /** Claude Opus 4.6 — 停用于 2026-09-05（input ≥ $5/M） */
  // 'bedrock:claude-opus-4.6': ModelConfig<'bedrock'>;
  /** Kimi K2.5（on-demand，moonshotai.kimi-k2.5） */
  'bedrock:kimi-k2.5': ModelConfig<'bedrock'>;
  /** Kimi K2 Thinking（on-demand；reasoning 强制开启，无法关闭） */
  'bedrock:kimi-k2-thinking': ModelConfig<'bedrock'>;
  /** DeepSeek V3.2（on-demand） */
  'bedrock:deepseek-v3.2': ModelConfig<'bedrock'>;
  /** MiniMax M2.5（on-demand；reasoning 强制开启，无法关闭） */
  'bedrock:minimax-m2.5': ModelConfig<'bedrock'>;
  /** Amazon Nova Pro（inference profile） */
  'bedrock:nova-pro': ModelConfig<'bedrock'>;
  /** Amazon Nova Lite（inference profile / on-demand） */
  'bedrock:nova-lite': ModelConfig<'bedrock'>;
  /** Amazon Nova 2 Lite（inference profile；支持 maxReasoningEffort） */
  'bedrock:nova-2-lite': ModelConfig<'bedrock'>;
}

/**
 * 从 Registry 推导的 Model Key 联合类型
 */
export type LLMModelKey = keyof LLMModelRegistry;

/**
 * Thinking effort 级别（与 llm.class.ts 中的 ThinkingEffort 保持一致）
 *
 * 在 model.types.ts 中重新定义以避免循环依赖（model.types → llm.class → model.types）
 */
type ThinkingEffortLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high';

/**
 * Model Spec — 携带运行时参数的 Model Key
 *
 * 格式：`provider:model` 或 `provider:model?param=value&...`
 * 使用 URL query string 语法，用 URLSearchParams 解析。
 *
 * 参数嵌入 model key 的好处：
 * - 在 env.ts 中配置模型时同时指定参数，无需改业务代码
 * - 换模型时参数跟着走（Grok 需要 reason，Gemini 不需要）
 * - 调用方仍可通过显式参数覆盖
 *
 * 支持的参数：
 * - reason: thinking effort（none/minimal/low/medium/high；省略 = none，不能关闭 reasoning 的模型会按注册表策略提高；
 *   不支持 minimal 的模型把 minimal 提高到该模型的默认强度）
 *
 * @example
 * 'openrouter:grok-4.3?reason=low'  // Grok + low reasoning
 * 'openrouter:gemini-3.7-flash'           // Gemini, no params
 */
export type LLMModelSpec = LLMModelKey | `${LLMModelKey}?${string}`;

/**
 * parseModelSpec 的返回结果
 */
export interface ParsedModelSpec {
  key: LLMModelKey;
  provider: LLMProviderType;
  thinking: ThinkingEffortLevel | undefined;
  /**
   * Raw `reason` query when present but not in VALID_THINKING_EFFORTS.
   * Runtime still ignores it (`thinking` stays undefined); validateModelSpec reports it.
   */
  invalidReason: string | undefined;
  /** 最大重试次数（覆盖 AI_LLM_MAX_RETRIES） */
  maxRetries: number | undefined;
  /** 超时毫秒（覆盖 AI_LLM_TIMEOUT_MS） */
  timeout: number | undefined;
  /** 降级模型链，主模型失败后依次尝试 */
  fallbackModels: LLMModelKey[];
  /** Provider-namespaced Vertex options. */
  vertex: VertexModelOptions | undefined;
  /** Provider-namespaced OpenRouter options. */
  openrouter: OpenRouterModelOptions | undefined;
  /** Provider-namespaced Bedrock options. */
  bedrock: BedrockModelOptions | undefined;
  /** Provider-namespaced Google AI Studio options. */
  google: GoogleModelOptions | undefined;
}

const VALID_THINKING_EFFORTS = new Set<string>(['none', 'minimal', 'low', 'medium', 'high']);
const VALID_VERTEX_TIERS = new Set<string>(['standard', 'flex', 'priority']);
const VALID_VERTEX_REQUEST_TYPES = new Set<string>(['shared']);
const VALID_BEDROCK_SERVICE_TIERS = new Set<string>(['default', 'reserved', 'priority', 'flex']);
const REMOVED_MODEL_SPEC_PARAMS = new Map([
  ['tier', 'vertex.tier'],
  ['vertexRequestType', 'vertex.requestType'],
] as const);

function findRemovedModelSpecParam(params: URLSearchParams): readonly [string, string] | undefined {
  for (const [removed, canonical] of REMOVED_MODEL_SPEC_PARAMS) {
    if (params.has(removed)) return [removed, canonical];
  }
  return undefined;
}

function findRemovedParamInSpec(spec: string): readonly [string, string] | undefined {
  const qIdx = spec.indexOf('?');
  return qIdx === -1 ? undefined : findRemovedModelSpecParam(new URLSearchParams(spec.slice(qIdx + 1)));
}

function parseProviderFromKey(key: LLMModelKey): LLMProviderType {
  return key.slice(0, key.indexOf(':')) as LLMProviderType;
}

/** 备援候选的唯一读法：只读第一个 `fallback=`，逗号切分、去空白、丢掉空项。 */
function readFallbackCandidates(params: URLSearchParams): string[] {
  return (params.get('fallback') ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
}

/**
 * 解析 LLMModelSpec 为 base key + 参数
 *
 * @example
 * parseModelSpec('openrouter:grok-4.3?reason=low')
 * // → { key: 'openrouter:grok-4.3', thinking: 'low' }
 *
 * parseModelSpec('openrouter:gemini-3.7-flash')
 * // → { key: 'openrouter:gemini-3.7-flash', thinking: undefined }
 */
export function parseModelSpec(spec: LLMModelSpec): ParsedModelSpec {
  const qIdx = spec.indexOf('?');
  if (qIdx === -1) {
    const key = spec as LLMModelKey;
    return {
      key,
      provider: parseProviderFromKey(key),
      thinking: undefined,
      invalidReason: undefined,
      maxRetries: undefined,
      timeout: undefined,
      fallbackModels: [],
      vertex: undefined,
      openrouter: undefined,
      bedrock: undefined,
      google: undefined,
    };
  }
  const key = spec.slice(0, qIdx) as LLMModelKey;
  const provider = parseProviderFromKey(key);
  const params = new URLSearchParams(spec.slice(qIdx + 1));
  const removedParam = findRemovedModelSpecParam(params);
  if (removedParam) {
    const [removed, canonical] = removedParam;
    throw new Error(`Model spec parameter "${removed}" has been removed; use "${canonical}" in "${spec}"`);
  }

  const { ignored, ...options } = readModelSpecParams(spec, provider, params);
  for (const warn of ignored) warn();

  // fallback → fallback model chain（未注册的 warning + 跳过）
  const fallbackModels: LLMModelKey[] = [];
  for (const candidate of readFallbackCandidates(params)) {
    if (!isModelRegistered(candidate)) {
      logger.warning`[parseModelSpec] Fallback model "${candidate}" in "${spec}" not registered, skipping.`;
      continue;
    }
    fallbackModels.push(candidate);
  }

  return { key, provider, fallbackModels, ...options };
}

/**
 * `fallback` 以外的参数的唯一合法值规则。不认得的值不进结果，对应的警告放进 `ignored`：
 * `parseModelSpec` 发出警告后继续调用；图片能力判定则只要有一条就拒绝。
 */
function readModelSpecParams(spec: string, provider: LLMProviderType, params: URLSearchParams) {
  const ignored: Array<() => void> = [];

  // reason → thinking effort（无效值 warning + 忽略，不阻断；invalidReason 留给 validate）
  const reason = params.get('reason');
  let thinking: ThinkingEffortLevel | undefined;
  let invalidReason: string | undefined;
  if (reason !== null) {
    if (VALID_THINKING_EFFORTS.has(reason)) {
      thinking = reason as ThinkingEffortLevel;
    } else {
      invalidReason = reason;
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid reason "${reason}" in "${spec}", ignoring. Valid: ${[...VALID_THINKING_EFFORTS].join(', ')}`;
      });
    }
  }

  // retry → maxRetries（无效值 warning + 忽略）
  const retryRaw = params.get('retry');
  let maxRetries: number | undefined;
  if (retryRaw !== null) {
    const n = Number(retryRaw);
    if (/^\d+$/.test(retryRaw) && n >= 0) {
      maxRetries = n;
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid retry "${retryRaw}" in "${spec}", ignoring. Must be non-negative integer.`;
      });
    }
  }

  // timeout → timeout ms（无效值 warning + 忽略）
  const timeoutRaw = params.get('timeout');
  let timeout: number | undefined;
  if (timeoutRaw !== null) {
    const n = Number(timeoutRaw);
    if (/^\d+$/.test(timeoutRaw) && n >= 1000) {
      timeout = n;
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid timeout "${timeoutRaw}" in "${spec}", ignoring. Must be ≥ 1000ms.`;
      });
    }
  }

  // vertex.tier → Vertex AI tier.
  const tierRaw = params.get('vertex.tier');
  let tier: VertexTier | undefined;
  if (tierRaw !== null) {
    if (provider !== 'vertex' && provider !== 'vertex-global') {
      ignored.push(() => {
        logger.warning`[parseModelSpec] vertex.tier requested for non-vertex provider=${provider} in "${spec}", ignoring`;
      });
    } else if (VALID_VERTEX_TIERS.has(tierRaw)) {
      tier = tierRaw as VertexTier;
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid vertex.tier "${tierRaw}" in "${spec}", ignoring. Valid: ${[...VALID_VERTEX_TIERS].join(', ')}`;
      });
    }
  }

  // vertex.requestType → Vertex AI request type header.
  const vertexRequestTypeRaw = params.get('vertex.requestType');
  let vertexRequestType: VertexRequestType | undefined;
  if (vertexRequestTypeRaw !== null) {
    if (provider !== 'vertex' && provider !== 'vertex-global') {
      ignored.push(() => {
        logger.warning`[parseModelSpec] vertex.requestType requested for non-vertex provider=${provider} in "${spec}", ignoring`;
      });
    } else if (VALID_VERTEX_REQUEST_TYPES.has(vertexRequestTypeRaw)) {
      vertexRequestType = vertexRequestTypeRaw as VertexRequestType;
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid vertex.requestType "${vertexRequestTypeRaw}" in "${spec}", ignoring. Valid: ${[...VALID_VERTEX_REQUEST_TYPES].join(', ')}`;
      });
    }
  }

  // openrouter.routing → OpenRouter named routing profile.
  const openrouterRoutingRaw = params.get('openrouter.routing');
  let openrouter: OpenRouterModelOptions | undefined;
  if (openrouterRoutingRaw !== null) {
    if (provider === 'openrouter') {
      openrouter = { routing: openrouterRoutingRaw };
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] openrouter.routing requested for provider=${provider} in "${spec}", ignoring`;
      });
    }
  }

  // bedrock.serviceTier → Bedrock service tier.
  const serviceTierRaw = params.get('bedrock.serviceTier');
  let serviceTier: BedrockServiceTier | undefined;
  if (serviceTierRaw !== null) {
    if (provider !== 'bedrock') {
      ignored.push(() => {
        logger.warning`[parseModelSpec] bedrock.serviceTier requested for non-bedrock provider=${provider} in "${spec}", ignoring`;
      });
    } else if (VALID_BEDROCK_SERVICE_TIERS.has(serviceTierRaw)) {
      serviceTier = serviceTierRaw as BedrockServiceTier;
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid bedrock.serviceTier "${serviceTierRaw}" in "${spec}", ignoring. Valid: ${[...VALID_BEDROCK_SERVICE_TIERS].join(', ')}`;
      });
    }
  }

  const bedrock = serviceTier !== undefined ? { serviceTier } : undefined;

  // google.serviceTier → Google AI Studio service tier.
  const googleServiceTierRaw = params.get('google.serviceTier');
  let google: GoogleModelOptions | undefined;
  if (googleServiceTierRaw !== null) {
    if (provider !== 'google') {
      ignored.push(() => {
        logger.warning`[parseModelSpec] google.serviceTier requested for non-google provider=${provider} in "${spec}", ignoring`;
      });
    } else if (isGoogleServiceTier(googleServiceTierRaw)) {
      google = { serviceTier: googleServiceTierRaw };
    } else {
      ignored.push(() => {
        logger.warning`[parseModelSpec] Invalid google.serviceTier "${googleServiceTierRaw}" in "${spec}", ignoring. Valid: ${GOOGLE_SERVICE_TIERS.join(', ')}`;
      });
    }
  }

  const vertex =
    tier !== undefined || vertexRequestType !== undefined
      ? {
          ...(tier !== undefined ? { tier } : {}),
          ...(vertexRequestType !== undefined ? { requestType: vertexRequestType } : {}),
        }
      : undefined;

  return { thinking, invalidReason, maxRetries, timeout, vertex, openrouter, bedrock, google, ignored };
}

/** spec 认得的查询参数。严格读法下每个最多出现一次。 */
const MODEL_SPEC_PARAMS = [
  'fallback',
  'reason',
  'retry',
  'timeout',
  'vertex.tier',
  'vertex.requestType',
  'openrouter.routing',
  'bedrock.serviceTier',
  'google.serviceTier',
] as const;

/** 严格读法：重复的已知参数、未登记的路由名，或任何 `parseModelSpec` 会警告后忽略的值，都算不通过。 */
function hasStrictModelSpecParams(spec: string): boolean {
  const qIdx = spec.indexOf('?');
  if (qIdx === -1) return true;
  const key = spec.slice(0, qIdx);
  if (!isModelRegistered(key)) return false;
  const params = new URLSearchParams(spec.slice(qIdx + 1));
  const routing = params.get('openrouter.routing');
  return (
    MODEL_SPEC_PARAMS.every((name) => params.getAll(name).length <= 1) &&
    (routing === null || getOpenRouterRoutingProfile(routing) !== undefined) &&
    readModelSpecParams(spec, parseProviderFromKey(key), params).ignored.length === 0
  );
}

/**
 * 从 Registry 推导的 Provider 联合类型
 * 会自动包含所有注册的 Provider
 */
export type LLMProviderType = LLMModelRegistry[LLMModelKey]['provider'];

// ==================== 运行时 Registry ====================

const modelRegistry = new Map<string, ModelConfig>([
  // OpenRouter imageInput：目录 https://openrouter.ai/api/v1/models 的 architecture.input_modalities 含 image
  // （别名经 /models/:id/endpoints 解析）。已退出目录的 gemini-2.5-flash、claude-sonnet-4、step-3.5-flash、
  // kimi-k2-thinking 取供应商官方文档。
  // OpenRouter 模型（简称 + 全称成对，按模型分组）
  // Gemini 2.5 Flash — LIVE 2026-08-15 OpenRouter disable → 200 / reasoning_tokens=0
  [
    'openrouter:gemini-2.5-flash',
    { provider: 'openrouter', modelId: 'google/gemini-2.5-flash', imageInput: true, deprecated: true },
  ],
  [
    'openrouter:google/gemini-2.5-flash',
    { provider: 'openrouter', modelId: 'google/gemini-2.5-flash', imageInput: true, deprecated: true },
  ],
  // Gemini 2.5 Pro — 不考虑使用（output ≥ $10/M）
  // ['openrouter:gemini-2.5-pro', { provider: 'openrouter', modelId: 'google/gemini-2.5-pro' }],
  // ['openrouter:google/gemini-2.5-pro', { provider: 'openrouter', modelId: 'google/gemini-2.5-pro' }],
  // Gemini 2.5 Flash Lite — LIVE 2026-08-15 OpenRouter disable → 200 / reasoning_tokens=0
  [
    'openrouter:gemini-2.5-flash-lite',
    { provider: 'openrouter', modelId: 'google/gemini-2.5-flash-lite', imageInput: true },
  ],
  [
    'openrouter:google/gemini-2.5-flash-lite',
    { provider: 'openrouter', modelId: 'google/gemini-2.5-flash-lite', imageInput: true },
  ],
  // Gemini 3 Flash Preview — LIVE 2026-08-15 OpenRouter disable → 200 / reasoning_tokens=0
  [
    'openrouter:gemini-3-flash-preview',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3-flash-preview',
      imageInput: true,
      supportsMinimalReasoning: true,
    },
  ],
  [
    'openrouter:google/gemini-3-flash-preview',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3-flash-preview',
      imageInput: true,
      supportsMinimalReasoning: true,
    },
  ],
  // Claude 3.5 Sonnet — 不考虑使用（output ≥ $10/M）
  // ['openrouter:claude-3.5-sonnet', { provider: 'openrouter', modelId: 'anthropic/claude-3.5-sonnet' }],
  // ['openrouter:anthropic/claude-3.5-sonnet', { provider: 'openrouter', modelId: 'anthropic/claude-3.5-sonnet' }],
  // Claude 3.5 Haiku — 绝对 legacy
  // ['openrouter:claude-3.5-haiku', { provider: 'openrouter', modelId: 'anthropic/claude-3.5-haiku' }],
  // ['openrouter:anthropic/claude-3.5-haiku', { provider: 'openrouter', modelId: 'anthropic/claude-3.5-haiku' }],
  // Claude 4 Sonnet
  [
    'openrouter:claude-4-sonnet',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', imageInput: true, deprecated: true },
  ],
  [
    'openrouter:anthropic/claude-sonnet-4',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4', imageInput: true, deprecated: true },
  ],
  // Claude Sonnet 4.5
  [
    'openrouter:claude-sonnet-4.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.5', imageInput: true },
  ],
  [
    'openrouter:anthropic/claude-sonnet-4.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.5', imageInput: true },
  ],
  // Claude Opus 4.1 — 不考虑使用（output ≥ $10/M）
  // ['openrouter:claude-4.1-opus', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.1' }],
  // ['openrouter:anthropic/claude-opus-4.1', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.1' }],
  // Claude Opus 4.5
  // Claude Opus 4.5 — 停用于 2026-09-05（input ≥ $5/M）
  // ['openrouter:claude-opus-4.5', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.5' }],
  // ['openrouter:anthropic/claude-opus-4.5', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.5' }],
  // GPT-4o Mini
  ['openrouter:gpt-4o-mini', { provider: 'openrouter', modelId: 'openai/gpt-4o-mini', imageInput: true }],
  ['openrouter:openai/gpt-4o-mini', { provider: 'openrouter', modelId: 'openai/gpt-4o-mini', imageInput: true }],
  // Grok 3 Mini — 绝对 legacy
  // ['openrouter:grok-3-mini', { provider: 'openrouter', modelId: 'x-ai/grok-3-mini' }],
  // ['openrouter:x-ai/grok-3-mini', { provider: 'openrouter', modelId: 'x-ai/grok-3-mini' }],
  // Grok 4.1 Fast — LIVE 2026-08-15 OpenRouter 404 deprecated
  // ['openrouter:grok-4.1-fast', { provider: 'openrouter', modelId: 'x-ai/grok-4.1-fast' }],
  // ['openrouter:x-ai/grok-4.1-fast', { provider: 'openrouter', modelId: 'x-ai/grok-4.1-fast' }],
  // Step 3.5 Flash — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:step-3.5-flash',
    {
      provider: 'openrouter',
      modelId: 'stepfun/step-3.5-flash',
      imageInput: false,
      reasoningRequired: true,
      deprecated: true,
    },
  ],
  [
    'openrouter:stepfun/step-3.5-flash',
    {
      provider: 'openrouter',
      modelId: 'stepfun/step-3.5-flash',
      imageInput: false,
      reasoningRequired: true,
      deprecated: true,
    },
  ],
  // ['openrouter:stepfun/step-3.5-flash:free', { provider: 'openrouter', modelId: 'stepfun/step-3.5-flash:free', reasoningRequired: true }], // LIVE 404
  // DeepSeek V3.2
  ['openrouter:deepseek-v3.2', { provider: 'openrouter', modelId: 'deepseek/deepseek-v3.2', imageInput: false }],
  [
    'openrouter:deepseek/deepseek-v3.2',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v3.2', imageInput: false },
  ],
  // Kimi K2.5 — OpenRouter catalog expiration_date: 2027-01-26
  [
    'openrouter:kimi-k2.5',
    { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.5', imageInput: true, deprecated: true },
  ],
  [
    'openrouter:moonshotai/kimi-k2.5',
    { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.5', imageInput: true, deprecated: true },
  ],
  // GLM 5 - 不考虑使用
  // ['openrouter:glm-5', { provider: 'openrouter', modelId: 'z-ai/glm-5' }],
  // ['openrouter:z-ai/glm-5', { provider: 'openrouter', modelId: 'z-ai/glm-5' }],
  // OpenRouter Auto — 路由器；底层模型按请求决定，成本以 API 返回为准
  ['openrouter:openrouter/auto', { provider: 'openrouter', modelId: 'openrouter/auto', imageInput: true }],
  // GLM 5.3 Flash — OpenRouter metadata 2026-09-16: reasoning mandatory
  [
    'openrouter:glm-5.3-flash',
    { provider: 'openrouter', modelId: 'z-ai/glm-5.3-flash', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:z-ai/glm-5.3-flash',
    { provider: 'openrouter', modelId: 'z-ai/glm-5.3-flash', imageInput: true, reasoningRequired: true },
  ],
  ['openrouter:gemma-4-31b-it', { provider: 'openrouter', modelId: 'google/gemma-4-31b-it', imageInput: true }],
  ['openrouter:google/gemma-4-31b-it', { provider: 'openrouter', modelId: 'google/gemma-4-31b-it', imageInput: true }],
  // MiniMax M2.5 — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:minimax-m2.5',
    { provider: 'openrouter', modelId: 'minimax/minimax-m2.5', imageInput: false, reasoningRequired: true },
  ],
  [
    'openrouter:minimax/minimax-m2.5',
    { provider: 'openrouter', modelId: 'minimax/minimax-m2.5', imageInput: false, reasoningRequired: true },
  ],
  // MiniMax M3 — OpenRouter metadata: reasoning optional
  ['openrouter:minimax-m3', { provider: 'openrouter', modelId: 'minimax/minimax-m3', imageInput: true }],
  ['openrouter:minimax/minimax-m3', { provider: 'openrouter', modelId: 'minimax/minimax-m3', imageInput: true }],

  // Gemini 3.1 Flash Lite — LIVE 2026-08-15 OpenRouter disable → 200 / reasoning_tokens=0
  [
    'openrouter:gemini-3.1-flash-lite',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.1-flash-lite',
      imageInput: true,
      supportsMinimalReasoning: true,
    },
  ],
  [
    'openrouter:google/gemini-3.1-flash-lite',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.1-flash-lite',
      imageInput: true,
      supportsMinimalReasoning: true,
    },
  ],

  // Gemini 3.5 Flash via OpenRouter — LIVE 2026-08-15 disable → 400 mandatory；param-fallback to minimal
  [
    'openrouter:gemini-3.5-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.5-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],
  [
    'openrouter:google/gemini-3.5-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.5-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],

  // Gemini 3.5 Flash-Lite via OpenRouter — LIVE 2026-08-15 disable → 400 mandatory；param-fallback to minimal
  [
    'openrouter:gemini-3.5-flash-lite',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.5-flash-lite',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],
  [
    'openrouter:google/gemini-3.5-flash-lite',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.5-flash-lite',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],

  // Gemini 3.6 Flash via OpenRouter — LIVE 2026-08-15 disable → 400 mandatory；param-fallback to minimal
  [
    'openrouter:gemini-3.6-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.6-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
      deprecated: true,
    },
  ],
  [
    'openrouter:google/gemini-3.6-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.6-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
      deprecated: true,
    },
  ],

  // Gemini 3.7 Flash — deprecated for new defaults; OpenRouter reasoning remains mandatory.
  [
    'openrouter:gemini-3.7-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.7-flash',
      imageInput: true,
      deprecated: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:google/gemini-3.7-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.7-flash',
      imageInput: true,
      deprecated: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],

  // Gemini 3.8 Flash via OpenRouter — LIVE 2026-09-05 disable → 400 mandatory；未注册 vertex:/google:。param-fallback to low
  [
    'openrouter:gemini-3.8-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.8-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:google/gemini-3.8-flash',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-3.8-flash',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  // Gemini Helium and Gemini 4 via OpenRouter. 目录 supported_efforts（2026-12-28）：只有 Helium 含 minimal。
  [
    'openrouter:gemini-helium',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-helium',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],
  [
    'openrouter:google/gemini-helium',
    {
      provider: 'openrouter',
      modelId: 'google/gemini-helium',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'minimal',
    },
  ],
  [
    'openrouter:gemini-4-hydrogen',
    { provider: 'openrouter', modelId: 'google/gemini-4-hydrogen', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:google/gemini-4-hydrogen',
    { provider: 'openrouter', modelId: 'google/gemini-4-hydrogen', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:gemini-4-neon',
    { provider: 'openrouter', modelId: 'google/gemini-4-neon', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:google/gemini-4-neon',
    { provider: 'openrouter', modelId: 'google/gemini-4-neon', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:gemini-4-carbon',
    { provider: 'openrouter', modelId: 'google/gemini-4-carbon', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:google/gemini-4-carbon',
    { provider: 'openrouter', modelId: 'google/gemini-4-carbon', imageInput: true, reasoningRequired: true },
  ],

  // Gemini 3.1 Pro Preview — 不考虑使用（output ≥ $10/M）
  // ['openrouter:gemini-3.1-pro-preview', { provider: 'openrouter', modelId: 'google/gemini-3.1-pro-preview' }],
  // ['openrouter:google/gemini-3.1-pro-preview', { provider: 'openrouter', modelId: 'google/gemini-3.1-pro-preview' }],

  // Claude Haiku 4.5
  ['openrouter:claude-haiku-4.5', { provider: 'openrouter', modelId: 'anthropic/claude-haiku-4.5', imageInput: true }],
  [
    'openrouter:anthropic/claude-haiku-4.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-haiku-4.5', imageInput: true },
  ],
  ['openrouter:claude-haiku-5.5', { provider: 'openrouter', modelId: 'anthropic/claude-haiku-5.5', imageInput: true }],
  [
    'openrouter:anthropic/claude-haiku-5.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-haiku-5.5', imageInput: true },
  ],
  // Claude Fable 5.2：Input $8/M, Output $40/M，比 Opus 5.5 貴。只留註解，不註冊。
  // Claude Sonnet 4.6
  [
    'openrouter:claude-sonnet-4.6',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.6', imageInput: true },
  ],
  [
    'openrouter:anthropic/claude-sonnet-4.6',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.6', imageInput: true },
  ],
  // Claude Sonnet 5 — OpenRouter metadata: optional adaptive reasoning
  ['openrouter:claude-sonnet-5', { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5', imageInput: true }],
  [
    'openrouter:anthropic/claude-sonnet-5',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5', imageInput: true },
  ],
  // Claude Sonnet 5.5 — live: reasoning cannot be disabled; OpenRouter metadata: temperature supported
  [
    'openrouter:claude-sonnet-5.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5.5', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:anthropic/claude-sonnet-5.5',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5.5', imageInput: true, reasoningRequired: true },
  ],
  // Claude Sonnet 5.6 — live (2026-12-22): reasoning cannot be disabled; forced tool_choice rejected
  [
    'openrouter:claude-sonnet-5.6',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5.6', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:anthropic/claude-sonnet-5.6',
    { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5.6', imageInput: true, reasoningRequired: true },
  ],
  // Claude Opus 4.6
  // 停用于 2026-09-05（input ≥ $5/M）
  // ['openrouter:claude-opus-4.6', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.6' }],
  // ['openrouter:anthropic/claude-opus-4.6', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.6' }],
  // Claude Opus 4.7
  // 停用于 2026-09-05（input ≥ $5/M）
  // ['openrouter:claude-opus-4.7', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.7' }],
  // ['openrouter:anthropic/claude-opus-4.7', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.7' }],
  // Claude Opus 4.8 — 停用于 2026-09-05（output $25/M）
  // ['openrouter:claude-opus-4.8', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8' }],
  // ['openrouter:anthropic/claude-opus-4.8', { provider: 'openrouter', modelId: 'anthropic/claude-opus-4.8' }],
  // Claude Opus 5 — 停用于 2026-09-05（output $25/M）
  // ['openrouter:claude-opus-5', { provider: 'openrouter', modelId: 'anthropic/claude-opus-5' }],
  // ['openrouter:anthropic/claude-opus-5', { provider: 'openrouter', modelId: 'anthropic/claude-opus-5' }],
  // Claude Opus 5.5 — OpenRouter metadata: reasoning mandatory
  [
    'openrouter:claude-opus-5.5',
    {
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.5',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:anthropic/claude-opus-5.5',
    {
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.5',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  // Claude Opus 5.6 — live (2026-12-22): reasoning cannot be disabled; forced tool_choice rejected
  [
    'openrouter:claude-opus-5.6',
    {
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.6',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:anthropic/claude-opus-5.6',
    {
      provider: 'openrouter',
      modelId: 'anthropic/claude-opus-5.6',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],

  // GPT-5.1
  ['openrouter:gpt-5.1', { provider: 'openrouter', modelId: 'openai/gpt-5.1', imageInput: true }],
  ['openrouter:openai/gpt-5.1', { provider: 'openrouter', modelId: 'openai/gpt-5.1', imageInput: true }],
  // GPT-5.2
  ['openrouter:gpt-5.2', { provider: 'openrouter', modelId: 'openai/gpt-5.2', imageInput: true }],
  ['openrouter:openai/gpt-5.2', { provider: 'openrouter', modelId: 'openai/gpt-5.2', imageInput: true }],
  // GPT-5.4
  ['openrouter:gpt-5.4', { provider: 'openrouter', modelId: 'openai/gpt-5.4', imageInput: true }],
  ['openrouter:openai/gpt-5.4', { provider: 'openrouter', modelId: 'openai/gpt-5.4', imageInput: true }],
  // GPT-5.4 Mini
  ['openrouter:gpt-5.4-mini', { provider: 'openrouter', modelId: 'openai/gpt-5.4-mini', imageInput: true }],
  ['openrouter:openai/gpt-5.4-mini', { provider: 'openrouter', modelId: 'openai/gpt-5.4-mini', imageInput: true }],
  // GPT-5.4 Nano
  ['openrouter:gpt-5.4-nano', { provider: 'openrouter', modelId: 'openai/gpt-5.4-nano', imageInput: true }],
  ['openrouter:openai/gpt-5.4-nano', { provider: 'openrouter', modelId: 'openai/gpt-5.4-nano', imageInput: true }],
  // GPT-5.5
  // 停用于 2026-09-05（input ≥ $5/M）
  // ['openrouter:gpt-5.5', { provider: 'openrouter', modelId: 'openai/gpt-5.5' }],
  // ['openrouter:openai/gpt-5.5', { provider: 'openrouter', modelId: 'openai/gpt-5.5' }],
  // GPT-5.6 family — OpenRouter metadata: reasoning supports none
  ['openrouter:gpt-5.6-luna', { provider: 'openrouter', modelId: 'openai/gpt-5.6-luna', imageInput: true }],
  ['openrouter:openai/gpt-5.6-luna', { provider: 'openrouter', modelId: 'openai/gpt-5.6-luna', imageInput: true }],
  ['openrouter:gpt-5.6-terra', { provider: 'openrouter', modelId: 'openai/gpt-5.6-terra', imageInput: true }],
  ['openrouter:openai/gpt-5.6-terra', { provider: 'openrouter', modelId: 'openai/gpt-5.6-terra', imageInput: true }],
  ['openrouter:gpt-5.6-sol', { provider: 'openrouter', modelId: 'openai/gpt-5.6-sol', imageInput: true }],
  ['openrouter:openai/gpt-5.6-sol', { provider: 'openrouter', modelId: 'openai/gpt-5.6-sol', imageInput: true }],
  // GPT-6 family — OpenRouter metadata: reasoning supports none
  ['openrouter:gpt-6-sol', { provider: 'openrouter', modelId: 'openai/gpt-6-sol', imageInput: true }],
  ['openrouter:openai/gpt-6-sol', { provider: 'openrouter', modelId: 'openai/gpt-6-sol', imageInput: true }],
  ['openrouter:gpt-6-sol-pro', { provider: 'openrouter', modelId: 'openai/gpt-6-sol-pro', imageInput: true }],
  ['openrouter:openai/gpt-6-sol-pro', { provider: 'openrouter', modelId: 'openai/gpt-6-sol-pro', imageInput: true }],
  ['openrouter:gpt-6-luna', { provider: 'openrouter', modelId: 'openai/gpt-6-luna', imageInput: true }],
  ['openrouter:openai/gpt-6-luna', { provider: 'openrouter', modelId: 'openai/gpt-6-luna', imageInput: true }],
  ['openrouter:gpt-6-luna-pro', { provider: 'openrouter', modelId: 'openai/gpt-6-luna-pro', imageInput: true }],
  ['openrouter:openai/gpt-6-luna-pro', { provider: 'openrouter', modelId: 'openai/gpt-6-luna-pro', imageInput: true }],
  ['openrouter:gpt-6.1-terra', { provider: 'openrouter', modelId: 'openai/gpt-6.1-terra', imageInput: true }],
  ['openrouter:openai/gpt-6.1-terra', { provider: 'openrouter', modelId: 'openai/gpt-6.1-terra', imageInput: true }],
  [
    'openrouter:gpt-6.2-sol',
    { provider: 'openrouter', modelId: 'openai/gpt-6.2-sol', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:openai/gpt-6.2-sol',
    { provider: 'openrouter', modelId: 'openai/gpt-6.2-sol', imageInput: true, reasoningRequired: true },
  ],
  // GPT-6.2 Astra：Input $8/M, Output $40/M，比 Opus 5.5 貴。只留註解，不註冊。

  // Grok 4.20
  ['openrouter:grok-4.20', { provider: 'openrouter', modelId: 'x-ai/grok-4.20', imageInput: true }],
  ['openrouter:x-ai/grok-4.20', { provider: 'openrouter', modelId: 'x-ai/grok-4.20', imageInput: true }],
  // Grok 4.3
  ['openrouter:grok-4.3', { provider: 'openrouter', modelId: 'x-ai/grok-4.3', imageInput: true }],
  ['openrouter:x-ai/grok-4.3', { provider: 'openrouter', modelId: 'x-ai/grok-4.3', imageInput: true }],
  // Grok 4.5 — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:grok-4.5',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.5',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:x-ai/grok-4.5',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.5',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  // Grok 4.6 — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:grok-4.6',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.6',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:x-ai/grok-4.6',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.6',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  // Grok 4.7 — OpenRouter metadata: reasoning mandatory
  [
    'openrouter:grok-4.7',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.7',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:x-ai/grok-4.7',
    {
      provider: 'openrouter',
      modelId: 'x-ai/grok-4.7',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],

  // DeepSeek V4 Flash
  [
    'openrouter:deepseek-v4-flash',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v4-flash', imageInput: false },
  ],
  [
    'openrouter:deepseek/deepseek-v4-flash',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v4-flash', imageInput: false },
  ],
  // DeepSeek V4.1 Flash 1017 (:nitro) — OpenRouter metadata: reasoning optional (none supported), structured_outputs supported
  [
    'openrouter:deepseek-v4.1-flash-1017:nitro',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1017:nitro', imageInput: true },
  ],
  [
    'openrouter:deepseek/deepseek-v4.1-flash-1017:nitro',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v4.1-flash-1017:nitro', imageInput: true },
  ],
  // DeepSeek V4 Pro
  ['openrouter:deepseek-v4-pro', { provider: 'openrouter', modelId: 'deepseek/deepseek-v4-pro', imageInput: false }],
  [
    'openrouter:deepseek/deepseek-v4-pro',
    { provider: 'openrouter', modelId: 'deepseek/deepseek-v4-pro', imageInput: false },
  ],
  // Kimi K2.6
  ['openrouter:kimi-k2.6', { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.6', imageInput: true }],
  ['openrouter:moonshotai/kimi-k2.6', { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.6', imageInput: true }],
  // Kimi K2 Thinking — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:kimi-k2-thinking',
    {
      provider: 'openrouter',
      modelId: 'moonshotai/kimi-k2-thinking',
      imageInput: false,
      reasoningRequired: true,
      deprecated: true,
    },
  ],
  [
    'openrouter:moonshotai/kimi-k2-thinking',
    {
      provider: 'openrouter',
      modelId: 'moonshotai/kimi-k2-thinking',
      imageInput: false,
      reasoningRequired: true,
      deprecated: true,
    },
  ],
  // Kimi K3 — OpenRouter metadata: reasoning optional
  ['openrouter:kimi-k3', { provider: 'openrouter', modelId: 'moonshotai/kimi-k3', imageInput: true }],
  ['openrouter:moonshotai/kimi-k3', { provider: 'openrouter', modelId: 'moonshotai/kimi-k3', imageInput: true }],
  // Kimi K2.7 Code — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:kimi-k2.7-code',
    { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.7-code', imageInput: true, reasoningRequired: true },
  ],
  [
    'openrouter:moonshotai/kimi-k2.7-code',
    { provider: 'openrouter', modelId: 'moonshotai/kimi-k2.7-code', imageInput: true, reasoningRequired: true },
  ],
  // Qwen3.6 Flash
  ['openrouter:qwen3.6-flash', { provider: 'openrouter', modelId: 'qwen/qwen3.6-flash', imageInput: true }],
  ['openrouter:qwen/qwen3.6-flash', { provider: 'openrouter', modelId: 'qwen/qwen3.6-flash', imageInput: true }],
  // Qwen3.7 Flash — OpenRouter metadata: reasoning optional
  ['openrouter:qwen3.7-flash', { provider: 'openrouter', modelId: 'qwen/qwen3.7-flash', imageInput: true }],
  ['openrouter:qwen/qwen3.7-flash', { provider: 'openrouter', modelId: 'qwen/qwen3.7-flash', imageInput: true }],
  // Qwen3.7 Max
  ['openrouter:qwen3.7-max', { provider: 'openrouter', modelId: 'qwen/qwen3.7-max', imageInput: false }],
  ['openrouter:qwen/qwen3.7-max', { provider: 'openrouter', modelId: 'qwen/qwen3.7-max', imageInput: false }],
  // Qwen3.8 Max — LIVE 2026-08-15 OpenRouter disable → 400 mandatory
  [
    'openrouter:qwen3.8-max',
    {
      provider: 'openrouter',
      modelId: 'qwen/qwen3.8-max',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'openrouter:qwen/qwen3.8-max',
    {
      provider: 'openrouter',
      modelId: 'qwen/qwen3.8-max',
      imageInput: true,
      reasoningRequired: true,
      reasoningDefaultEffort: 'low',
    },
  ],

  // Cohere Command A+
  ['openrouter:command-a-plus', { provider: 'openrouter', modelId: 'cohere/command-a-plus', imageInput: true }],
  ['openrouter:cohere/command-a-plus', { provider: 'openrouter', modelId: 'cohere/command-a-plus', imageInput: true }],

  // Google imageInput：Gemini 均接收图片，https://ai.google.dev/gemini-api/docs/image-understanding
  // Google Direct — LIVE 2026-08-15：2.5 可关 thinking，但不支持 thinkingLevel（缺省 budget）
  ['google:gemini-2.5-flash', { provider: 'google', modelId: 'gemini-2.5-flash', imageInput: true, deprecated: true }],
  // ['google:gemini-2.5-pro', { provider: 'google', modelId: 'gemini-2.5-pro' }], // 不考虑使用
  ['google:gemini-2.5-flash-lite', { provider: 'google', modelId: 'gemini-2.5-flash-lite', imageInput: true }],
  // LIVE 2026-08-15：disable → reasoning_tokens=0；thinkingLevel=low 有 reasoning tokens
  [
    'google:gemini-3-flash-preview',
    {
      provider: 'google',
      modelId: 'gemini-3-flash-preview',
      imageInput: true,
      googleThinkingMode: 'level',
      supportsMinimalReasoning: true,
    },
  ],
  [
    'google:gemini-3.1-flash-lite',
    {
      provider: 'google',
      modelId: 'gemini-3.1-flash-lite',
      imageInput: true,
      googleThinkingMode: 'level',
      supportsMinimalReasoning: true,
    },
  ],
  // LIVE：disable → reasoning_tokens=0；thinkingLevel=low 有 reasoning tokens
  [
    'google:gemini-3.5-flash',
    {
      provider: 'google',
      modelId: 'gemini-3.5-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      supportsMinimalReasoning: true,
    },
  ],
  // LIVE：thinkingBudget:0 → 400；thinkingLevel:minimal → reasoning_tokens=0
  [
    'google:gemini-3.5-flash-lite',
    {
      provider: 'google',
      modelId: 'gemini-3.5-flash-lite',
      imageInput: true,
      googleThinkingMode: 'level',
      googleNoneThinking: 'level-minimal',
    },
  ],
  [
    'google:gemini-3.6-flash',
    {
      provider: 'google',
      modelId: 'gemini-3.6-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      googleNoneThinking: 'level-minimal',
    },
  ],
  [
    'google:gemini-3.7-flash',
    {
      provider: 'google',
      modelId: 'gemini-3.7-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      deprecated: true,
    },
  ],
  // Official thinking levels: low/medium/high（无 minimal）；disable 尚未 live-probed，none→low。
  [
    'google:gemini-3.8-flash',
    {
      provider: 'google',
      modelId: 'gemini-3.8-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  // Gemini Helium and Gemini 4 direct. disable 未 live-probed；Helium 支持 minimal（none→minimal），Gemini 4 none→low。
  [
    'google:gemini-helium',
    {
      provider: 'google',
      modelId: 'gemini-helium',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'minimal',
    },
  ],
  [
    'google:gemini-4-hydrogen',
    {
      provider: 'google',
      modelId: 'gemini-4-hydrogen',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'google:gemini-4-neon',
    {
      provider: 'google',
      modelId: 'gemini-4-neon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'google:gemini-4-carbon',
    {
      provider: 'google',
      modelId: 'gemini-4-carbon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  // ['google:gemini-3.1-pro-preview', { provider: 'google', modelId: 'gemini-3.1-pro-preview' }], // 不考虑使用

  // Vertex / Vertex-Global imageInput：Gemini 均接收图片，
  // https://docs.cloud.google.com/gemini/platform/models/capabilities/image-understanding
  // Vertex Express — LIVE 2026-08-15 Doppler AI_GOOGLE_VERTEX_API_KEY
  // 这些 key 保持既有 API-key Express Mode 语义；需要 Google 官方 project/global
  // Priority/Flex PayGo 路径时，使用下方 `vertex-global:*` key。
  // supportedTiers 以 Google 官方文档为准，更新时同步两个列表：
  // - Flex: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/flex-paygo
  // - Priority: https://docs.cloud.google.com/vertex-ai/generative-ai/docs/priority-paygo
  // LIVE：disable → reasoning_tokens=0；thinkingLevel=low → 400 not supported（保持缺省 budget）
  [
    'vertex:gemini-2.5-flash',
    {
      provider: 'vertex',
      modelId: 'gemini-2.5-flash',
      imageInput: true,
      supportedTiers: ['standard', 'priority'],
      deprecated: true,
    },
  ],
  // [
  //   'vertex:gemini-2.5-pro',
  //   { provider: 'vertex', modelId: 'gemini-2.5-pro', supportedTiers: ['standard', 'priority'] },
  // ], // 不考虑使用
  [
    'vertex:gemini-2.5-flash-lite',
    {
      provider: 'vertex',
      modelId: 'gemini-2.5-flash-lite',
      imageInput: true,
      supportedTiers: ['standard', 'priority'],
      deprecated: true,
    },
  ],
  // LIVE：disable → reasoning_tokens=0；thinkingLevel=low 有 reasoning tokens
  [
    'vertex:gemini-3-flash-preview',
    {
      provider: 'vertex',
      modelId: 'gemini-3-flash-preview',
      imageInput: true,
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex:gemini-3.1-flash-lite',
    {
      provider: 'vertex',
      modelId: 'gemini-3.1-flash-lite',
      imageInput: true,
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex:gemini-3.5-flash',
    {
      provider: 'vertex',
      modelId: 'gemini-3.5-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex:gemini-3.5-flash-lite',
    {
      provider: 'vertex',
      modelId: 'gemini-3.5-flash-lite',
      imageInput: true,
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex:gemini-3.6-flash',
    {
      provider: 'vertex',
      modelId: 'gemini-3.6-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
      deprecated: true,
    },
  ],
  // LIVE：disable → reasoning_tokens=0；thinkingLevel medium/high 有 reasoning tokens（low=0）
  [
    'vertex:gemini-3.7-flash',
    {
      provider: 'vertex',
      modelId: 'gemini-3.7-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      deprecated: true,
    },
  ],
  // Flex/Priority PayGo listed. Express disable 尚未 live-probed；none→low，不把 OR mandatory 套过来。
  [
    'vertex:gemini-3.8-flash',
    {
      provider: 'vertex',
      modelId: 'gemini-3.8-flash',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex:gemini-helium',
    {
      provider: 'vertex',
      modelId: 'gemini-helium',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex:gemini-4-hydrogen',
    {
      provider: 'vertex',
      modelId: 'gemini-4-hydrogen',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex:gemini-4-neon',
    {
      provider: 'vertex',
      modelId: 'gemini-4-neon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex:gemini-4-carbon',
    {
      provider: 'vertex',
      modelId: 'gemini-4-carbon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  // [
  //   'vertex:gemini-3.1-pro-preview',
  //   {
  //     provider: 'vertex',
  //     modelId: 'gemini-3.1-pro-preview',
  //     supportedTiers: ['standard', 'flex', 'priority'],
  //   },
  // ], // 不考虑使用

  // Vertex project/global — UNTESTED 2026-08-15（Doppler 无 GOOGLE_VERTEX_PROJECT）
  // 不得把 Express 的 disable 证据套到这些 key。3.5-lite / 3.6 的 reasoningDefaultEffort=low
  // 是保守策略，不是 live 证明 mandatory。
  // Google Priority/Flex PayGo 文档要求使用 /projects/{project}/locations/global/... 路径。
  [
    'vertex-global:gemini-2.5-flash',
    {
      provider: 'vertex-global',
      modelId: 'gemini-2.5-flash',
      imageInput: true,
      supportedTiers: ['standard', 'priority'],
      deprecated: true,
    },
  ],
  // [
  //   'vertex-global:gemini-2.5-pro',
  //   { provider: 'vertex-global', modelId: 'gemini-2.5-pro', supportedTiers: ['standard', 'priority'] },
  // ], // 不考虑使用
  [
    'vertex-global:gemini-2.5-flash-lite',
    {
      provider: 'vertex-global',
      modelId: 'gemini-2.5-flash-lite',
      imageInput: true,
      supportedTiers: ['standard', 'priority'],
      deprecated: true,
    },
  ],
  [
    'vertex-global:gemini-3-flash-preview',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3-flash-preview',
      imageInput: true,
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex-global:gemini-3.1-flash-lite',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3.1-flash-lite',
      imageInput: true,
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex-global:gemini-3.5-flash',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3.5-flash',
      imageInput: true,
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  // Express evidence does not establish project/global no-thinking behavior.
  // Keep this access profile on the lowest public effort until separately live-probed.
  [
    'vertex-global:gemini-3.5-flash-lite',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3.5-flash-lite',
      imageInput: true,
      reasoningDefaultEffort: 'low',
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  // The official project/global contract exposes thinking levels; keep no-thinking conservative until live-probed.
  [
    'vertex-global:gemini-3.6-flash',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3.6-flash',
      imageInput: true,
      reasoningDefaultEffort: 'low',
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
      deprecated: true,
    },
  ],
  [
    'vertex-global:gemini-3.8-flash',
    {
      provider: 'vertex-global',
      modelId: 'gemini-3.8-flash',
      imageInput: true,
      reasoningDefaultEffort: 'low',
      googleThinkingMode: 'level',
      supportedTiers: ['standard', 'flex', 'priority'],
    },
  ],
  [
    'vertex-global:gemini-helium',
    {
      provider: 'vertex-global',
      modelId: 'gemini-helium',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex-global:gemini-4-hydrogen',
    {
      provider: 'vertex-global',
      modelId: 'gemini-4-hydrogen',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex-global:gemini-4-neon',
    {
      provider: 'vertex-global',
      modelId: 'gemini-4-neon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  [
    'vertex-global:gemini-4-carbon',
    {
      provider: 'vertex-global',
      modelId: 'gemini-4-carbon',
      imageInput: true,
      googleThinkingMode: 'level',
      reasoningDefaultEffort: 'low',
    },
  ],
  // [
  //   'vertex-global:gemini-3.1-pro-preview',
  //   {
  //     provider: 'vertex-global',
  //     modelId: 'gemini-3.1-pro-preview',
  //     supportedTiers: ['standard', 'flex', 'priority'],
  //   },
  // ], // 不考虑使用

  // AWS Bedrock 模型
  // imageInput：各模型卡的 Input Modalities，https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html
  // 可用性已在 mission-ai-v2 (account 421454274824) / us-east-2 验证（2026-07-17）。
  // Claude 全系为 inference-profile only，modelId 必须带 us. 前缀；
  // 区域需为美国区域端点（us-east-1/us-east-2/us-west-2…），见 specs/2026-07-17-llm-bedrock-provider.tpdd.md。
  [
    'bedrock:claude-haiku-4.5',
    { provider: 'bedrock', modelId: 'us.anthropic.claude-haiku-4-5-20251001-v1:0', imageInput: true },
  ],
  [
    'bedrock:claude-sonnet-4.5',
    { provider: 'bedrock', modelId: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', imageInput: true },
  ],
  ['bedrock:claude-sonnet-4.6', { provider: 'bedrock', modelId: 'us.anthropic.claude-sonnet-4-6', imageInput: true }],
  [
    'bedrock:claude-sonnet-5.6',
    { provider: 'bedrock', modelId: 'us.anthropic.claude-sonnet-5-6', reasoningRequired: true, imageInput: true },
  ],
  // 停用于 2026-09-05（input ≥ $5/M）
  // ['bedrock:claude-opus-4.5', { provider: 'bedrock', modelId: 'us.anthropic.claude-opus-4-5-20251101-v1:0' }],
  // ['bedrock:claude-opus-4.6', { provider: 'bedrock', modelId: 'us.anthropic.claude-opus-4-6-v1' }],
  ['bedrock:kimi-k2.5', { provider: 'bedrock', modelId: 'moonshotai.kimi-k2.5', imageInput: true }],
  // LIVE 2026-08-15：plain / reasoningConfig.disabled 均 200；usage 无 reasoningTokens 字段，关没关上看不出来
  [
    'bedrock:kimi-k2-thinking',
    { provider: 'bedrock', modelId: 'moonshot.kimi-k2-thinking', imageInput: false, reasoningRequired: true },
  ],
  ['bedrock:deepseek-v3.2', { provider: 'bedrock', modelId: 'deepseek.v3.2', imageInput: false }],
  [
    'bedrock:minimax-m2.5',
    { provider: 'bedrock', modelId: 'minimax.minimax-m2.5', imageInput: false, reasoningRequired: true },
  ],
  ['bedrock:nova-pro', { provider: 'bedrock', modelId: 'us.amazon.nova-pro-v1:0', imageInput: true }],
  ['bedrock:nova-lite', { provider: 'bedrock', modelId: 'us.amazon.nova-lite-v1:0', imageInput: true }],
  ['bedrock:nova-2-lite', { provider: 'bedrock', modelId: 'us.amazon.nova-2-lite-v1:0', imageInput: true }],
]);

// ==================== 注册函数 ====================

/**
 * 注册新的 Model（项目层扩展时调用）
 *
 * @example
 * registerModel('moonshot:kimi-k2', { provider: 'moonshot', modelId: 'kimi-k2-turbo-preview', imageInput: false });
 */
export function registerModel<K extends string, P extends string>(key: K, config: ModelConfig<P>): void {
  // 类型已要求必填；这里拦 JavaScript 调用方与绕过类型的调用
  if (typeof config.imageInput !== 'boolean') {
    throw Oops.Panic.Config(`registerModel("${key}") requires a boolean imageInput`);
  }
  modelRegistry.set(key, config);
}

// ==================== 查询函数 ====================

const logger = getAppLogger('features', 'LLMModel');

/** Once per model and process: every call resolves its model here. */
const reportedDeprecated = new Set<string>();

/**
 * 获取 Model 配置
 *
 * Fallback 机制：
 * - 开发环境：model 不存在时直接报错（fail fast）
 * - 生产环境：model 不存在时 warning + fallback 到 DEFAULT_LLM_MODEL
 */
export function getModel(spec: LLMModelSpec): ModelConfig {
  const { key } = parseModelSpec(spec);
  const config = modelRegistry.get(key);
  if (config) {
    if (config.deprecated && !reportedDeprecated.has(key)) {
      reportedDeprecated.add(key);
      logger.warning`#getModel model "${key}" is deprecated and still in use; the provider may stop serving it. Change the setting that names it.`;
    }
    return config;
  }

  // Model 不存在，检查环境决定处理方式
  const fallbackKey = process.env.DEFAULT_LLM_MODEL;
  const isProd = SysEnv.environment.isProd;

  if (!isProd || !fallbackKey) {
    // 开发环境或未设置 fallback 模型：直接报错，快速发现问题 (Fail-Fast)
    throw new Error(`Unknown model: "${key}". Registered models: ${getRegisteredModels().join(', ')}`);
  }

  // 生产环境且配置了 fallback 模型：warning + fallback
  const fallbackConfig = modelRegistry.get(fallbackKey);
  if (!fallbackConfig) {
    // fallback 模型也不存在，必须报错
    throw new Error(
      `Unknown model: "${key}" and fallback model "${fallbackKey}" is also not registered. ` +
        `Check DEFAULT_LLM_MODEL configuration.`,
    );
  }

  logger.warning`#getModel Unknown model "${key}", falling back to "${fallbackKey}". This indicates a configuration issue that should be fixed.`;

  return fallbackConfig;
}

/**
 * 获取实际 API Model ID
 *
 * @example
 * getModelId('openrouter:claude-sonnet-4.5') // → 'anthropic/claude-sonnet-4.5'
 */
export function getModelId(spec: LLMModelSpec): string {
  return getModel(spec).modelId;
}

/**
 * 获取 Provider
 *
 * @example
 * getProvider('openrouter:gemini-2.5-flash') // → 'openrouter'
 */
export function getProvider(spec: LLMModelSpec): LLMProviderType {
  return getModel(spec).provider as LLMProviderType;
}

/**
 * 未标注 supportedTiers 的模型默认走 `['standard']`。
 * 调用方可预先判断；也可直接传 tier，运行时不支持会 warn + 降级。
 *
 * @example
 * getSupportedTiers('vertex-global:gemini-3.1-flash-lite') // → ['standard', 'flex', 'priority']
 * getSupportedTiers('vertex:gemini-2.5-flash-lite')                 // → ['standard', 'priority']
 * getSupportedTiers('openrouter:grok-4.3')                     // → ['standard']
 */
export function getSupportedTiers(spec: LLMModelSpec): readonly VertexTier[] {
  return getModel(spec).supportedTiers ?? DEFAULT_SUPPORTED_TIERS;
}

/**
 * 检查 Model Key 是否已注册（严格匹配，不接受带参数的 spec）
 */
export function isModelRegistered(key: string): key is LLMModelKey {
  return modelRegistry.has(key);
}

/**
 * 检查 Model Spec 是否有效（支持 `provider:model?param=value` 格式）：主模型和每个 fallback 都已注册，且没有已移除的参数。
 * 启动校验和配置 schema 都走这里；运行时 parseModelSpec 仍会跳过未注册的 fallback，不中断调用。
 */
export function isModelSpecValid(spec: string): spec is LLMModelSpec {
  if (findUnregisteredModel(spec) !== undefined) return false;
  const qIdx = spec.indexOf('?');
  return qIdx === -1 || findRemovedModelSpecParam(new URLSearchParams(spec.slice(qIdx + 1))) === undefined;
}

/** The first model a spec names, primary or fallback, that is not registered. */
export function findUnregisteredModel(spec: string): string | undefined {
  const qIdx = spec.indexOf('?');
  const baseKey = qIdx === -1 ? spec : spec.slice(0, qIdx);
  const fallbacks = qIdx === -1 ? [] : readFallbackCandidates(new URLSearchParams(spec.slice(qIdx + 1)));
  return [baseKey, ...fallbacks].find((key) => !modelRegistry.has(key));
}

/**
 * 这个 spec 能否带图发送：主模型和每个 fallback 都已注册且 `imageInput` 为 true。
 *
 * Fail-closed：空白、`isModelSpecValid` 不通过、重复 `fallback=`、或带 `parseModelSpec` 会忽略的参数值一律 false，
 * 不走 `getModel` 的 `DEFAULT_LLM_MODEL` 回退。
 */
export function supportsImageInput(spec: string): boolean {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!isModelSpecValid(trimmed) || !hasStrictModelSpecParams(trimmed)) return false;
  const { key, fallbackModels } = parseModelSpec(trimmed);
  return [key, ...fallbackModels].every((model) => modelRegistry.get(model)?.imageInput === true);
}

/** `filterImageInputModelSpec` 的结果。 */
export interface FilteredImageInputModelSpec {
  /** 可直接发给 LLM 调用的 spec；fallback 只剩能看图的模型。 */
  model: LLMModelSpec;
  /** 主模型键，供日志与计费归属。 */
  primaryKey: LLMModelKey;
  /** 这次调用可能落到的模型：主模型在前，其后按原顺序排列保留的 fallback。 */
  allowedModels: LLMModelKey[];
  /** 因为不能看图或未注册而拿掉的 fallback（去重、按原顺序），供调用方记录链路为何变短。 */
  droppedFallbacks: string[];
}

/**
 * 带图请求用：保留能看图的部分 fallback 链，而不是整条拒绝。
 *
 * 主模型不能看图、未注册，或参数不通过与 `supportsImageInput` 相同的严格读法时返回 null。
 * 非 fallback 参数的值保留；查询字串由 `URLSearchParams` 重建，因此是百分号编码的。与主模型重复的 fallback 直接略过。
 */
export function filterImageInputModelSpec(spec: string): FilteredImageInputModelSpec | null {
  if (typeof spec !== 'string') return null;
  const trimmed = spec.trim();
  const qIdx = trimmed.indexOf('?');
  const primaryKey = qIdx === -1 ? trimmed : trimmed.slice(0, qIdx);
  if (!isModelRegistered(primaryKey) || !hasStrictModelSpecParams(trimmed)) return null;

  const params = new URLSearchParams(qIdx === -1 ? '' : trimmed.slice(qIdx + 1));
  const kept: LLMModelKey[] = [];
  const droppedFallbacks: string[] = [];
  for (const key of new Set(readFallbackCandidates(params))) {
    if (key === primaryKey) continue;
    if (isModelRegistered(key) && modelRegistry.get(key)?.imageInput === true) kept.push(key);
    else droppedFallbacks.push(key);
  }

  params.delete('fallback');
  if (kept.length) params.set('fallback', kept.join(','));
  const query = params.toString();
  const model = query ? `${primaryKey}?${query}` : primaryKey;
  // 主模型能否看图在这里判定；重建后读出的备援链必须就是保留下来的那一串
  if (!isModelSpecValid(model) || !supportsImageInput(model)) return null;
  if (!isDeepStrictEqual(parseModelSpec(model).fallbackModels, kept)) return null;

  return { model, primaryKey, allowedModels: [primaryKey, ...kept], droppedFallbacks };
}

/**
 * 获取所有已注册的 Model Keys
 */
export function getRegisteredModels(): string[] {
  return Array.from(modelRegistry.keys());
}

/**
 * 获取指定 Provider 的所有 Model Keys
 */
export function getModelsByProvider(provider: LLMProviderType): string[] {
  return Array.from(modelRegistry.entries())
    .filter(([, config]) => config.provider === provider)
    .map(([key]) => key);
}

/** 新的預設可選的模型。deprecated 的鍵仍可由 getModel 解析，但不能從這裡被選成新預設。 */
export function getModelsEligibleForNewDefault(provider: LLMProviderType): string[] {
  return Array.from(modelRegistry.entries())
    .filter(([, config]) => config.provider === provider && config.deprecated !== true)
    .map(([key]) => key);
}

// ==================== Provider 配置验证 ====================

/**
 * Provider 到环境变量的映射
 */
interface ProviderConfigRequirement {
  envVar: string;
  configHint?: string;
  configured: () => boolean;
}

/** Provider → canonical configuration requirement mapping. */
const providerConfigRequirements: Partial<Record<string, ProviderConfigRequirement>> = {
  openrouter: {
    envVar: 'AI_OPENROUTER_API_KEY',
    configured: () => !!SysEnv.AI_OPENROUTER_API_KEY,
  },
  google: {
    envVar: 'AI_GOOGLE_API_KEY',
    configured: () => !!SysEnv.AI_GOOGLE_API_KEY,
  },
  vertex: {
    envVar: 'AI_GOOGLE_VERTEX_API_KEY',
    configured: () => !!SysEnv.AI_GOOGLE_VERTEX_API_KEY,
  },
  'vertex-global': {
    envVar: 'GOOGLE_VERTEX_PROJECT',
    configured: () => !!SysEnv.GOOGLE_VERTEX_PROJECT,
  },
  bedrock: {
    // 认证优先级：AI_BEDROCK_API_KEY > AWS_BEARER_TOKEN_BEDROCK > SigV4 静态凭证 > AWS credential chain（EKS Pod Identity / IRSA / ECS；单独设 AWS_PROFILE 不触发链，启用后 SDK 走含 fromIni() 的默认链）
    envVar: 'AI_BEDROCK_API_KEY',
    configHint:
      'AI_BEDROCK_API_KEY, AWS_BEARER_TOKEN_BEDROCK, AWS_ACCESS_KEY_ID+AWS_SECRET_ACCESS_KEY, or an AWS credential chain (AWS_CONTAINER_CREDENTIALS_FULL_URI / AWS_CONTAINER_CREDENTIALS_RELATIVE_URI / AWS_WEB_IDENTITY_TOKEN_FILE)',
    configured: isBedrockConfigured,
  },
  openai: {
    envVar: 'AI_OPENAI_API_KEY',
    configured: () => !!SysEnv.AI_OPENAI_API_KEY,
  },
};

/**
 * 检查 Provider 是否已配置 canonical credential/configuration field
 */
export function isProviderConfigured(provider: string): boolean {
  return providerConfigRequirements[provider]?.configured() ?? false;
}

/**
 * 获取 Provider 配置状态
 */
export function getProviderStatus(): Record<string, { configured: boolean; envVar: string }> {
  return Object.entries(providerConfigRequirements).reduce<Record<string, { configured: boolean; envVar: string }>>(
    (acc, [provider, requirement]) => {
      if (!requirement) return acc;
      acc[provider] = {
        configured: requirement.configured(),
        envVar: requirement.envVar,
      };
      return acc;
    },
    {},
  );
}

export interface LLMConfigurationValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * 验证单个 Model Key
 */
export function validateModelKey(modelKey: string): { valid: boolean; error?: string } {
  const removedParam = findRemovedParamInSpec(modelKey);
  if (removedParam) {
    const [removed, canonical] = removedParam;
    return {
      valid: false,
      error: `Model spec parameter "${removed}" has been removed; use "${canonical}" in "${modelKey}"`,
    };
  }

  // 检查 Model 是否已注册（支持 spec 格式）
  if (!isModelSpecValid(modelKey)) {
    return {
      valid: false,
      error: `Model "${findUnregisteredModel(modelKey) ?? modelKey}" is not registered. Available: ${getRegisteredModels().join(', ')}`,
    };
  }

  // 检查 Provider 是否配置了 API Key（strip query string）
  const qIdx = modelKey.indexOf('?');
  const baseKey = qIdx === -1 ? modelKey : modelKey.slice(0, qIdx);
  const config = modelRegistry.get(baseKey);
  if (config) {
    const provider = config.provider;
    if (!isProviderConfigured(provider)) {
      const requirement = providerConfigRequirements[provider];
      return {
        valid: false,
        error: `Provider "${provider}" for model "${modelKey}" is not configured. Set ${requirement?.configHint ?? requirement?.envVar ?? provider}.`,
      };
    }
  }

  return { valid: true };
}

// ==================== Model Spec Validation (reasoning policy) ====================

export type ModelSpecIssueCode =
  | 'UNKNOWN_MODEL'
  | 'PROVIDER_NOT_CONFIGURED'
  | 'REASONING_DISABLE_FORBIDDEN'
  | 'REASONING_EFFORT_UNSUPPORTED'
  | 'REMOVED_PARAM';

export interface ModelSpecIssue {
  code: ModelSpecIssueCode;
  message: string;
  /** Advisory alternate specs (registered keys / key?reason=); not auto-applied */
  suggestions?: string[];
}

export type ModelSpecValidation =
  | { ok: true; parsed: ParsedModelSpec; warnings: ModelSpecIssue[]; effectiveThinking: ThinkingEffortLevel }
  | { ok: false; issues: ModelSpecIssue[] };

const DEFAULT_MANDATORY_REASONING_EFFORT: Exclude<ThinkingEffortLevel, 'none'> = 'low';

/**
 * Whether this model forbids disabling reasoning (gateway/model contract).
 */
export function isReasoningMandatory(key: LLMModelKey): boolean {
  return getModel(key).reasoningRequired === true;
}

/**
 * Whether a request to this model may force a tool call: `toolChoice: 'required'` or `{ type: 'tool' }`.
 *
 * Rule (one rule, no per-model list): false when the route is Anthropic-family (a model id under `anthropic/` on
 * OpenRouter, `*.anthropic.*` on Bedrock, or a bare `claude-*` id) AND the model is `reasoningRequired`; true otherwise.
 * Why: Anthropic rejects a forced tool choice while extended reasoning is on, and a `reasoningRequired` model cannot
 * have reasoning switched off, so the request can only fail ("tool_choice: type tool and any are not supported").
 * Evidence: a live probe of a mandatory-reasoning Anthropic model through OpenRouter answers 400 to `required` and to
 * `{ type: 'tool' }`, and answers a tool call to `auto` with one tool; the same family's reasoning-optional model
 * accepts `required` (openrouter.2026-09-models.spec.live.ts). A non-Anthropic mandatory-reasoning model (e.g. MiniMax
 * M2.5) is not affected, which is why the route is part of the rule.
 * Callers that would force a tool must branch on this (`'auto'` and check the tool was called); the libs helpers that
 * force one themselves do so (generateObjectViaTool) or refuse before the network (generateText, streamObjectViaTool).
 * `spec` may carry `?params`; an unknown key resolves as `getModel` does.
 */
export function supportsForcedToolChoice(spec: LLMModelSpec | LLMModelKey): boolean {
  const config = getModel(spec);
  if (config.reasoningRequired !== true) return true;
  return !/(^|[./])anthropic[./]|^claude-/i.test(config.modelId);
}

/**
 * Whether this model end-to-end accepts system entries inside messages (default true).
 * libs 调用 AI SDK 时据此透传 `allowSystemInMessages`；仅实测/线上 400 证明
 * 后端不接受的模型在 registry 单独标 `systemInMessages: false`。
 */
export function allowsSystemInMessages(key: LLMModelKey): boolean {
  return getModel(key).systemInMessages !== false;
}

/** 这个登记项能否接受 `minimal`。唯一的能力判定。 */
function supportsMinimalThinking(config: ModelConfig): boolean {
  return (
    config.reasoningDefaultEffort === 'minimal' ||
    config.googleNoneThinking === 'level-minimal' ||
    config.supportsMinimalReasoning === true
  );
}

/**
 * Resolve caller thinking intent against the per-key runtime fallback policy.
 *
 * `reasoningRequired` is capability truth and defaults its fallback to low.
 * `reasoningDefaultEffort` may also be set alone for a conservative route policy whose
 * disable capability is not yet proven. A fallback alone must not be interpreted as
 * evidence that reasoning is mandatory.
 */
export function resolveThinkingForModel(
  key: LLMModelKey,
  requested: ThinkingEffortLevel,
): { thinking: ThinkingEffortLevel; paramFallbackApplied: boolean } {
  if (requested !== 'none' && requested !== 'minimal') {
    return { thinking: requested, paramFallbackApplied: false };
  }
  const config = getModel(key);
  if (requested === 'minimal') {
    if (supportsMinimalThinking(config)) return { thinking: 'minimal', paramFallbackApplied: false };
    return {
      thinking: config.reasoningDefaultEffort ?? DEFAULT_MANDATORY_REASONING_EFFORT,
      paramFallbackApplied: true,
    };
  }
  const effort =
    config.reasoningDefaultEffort ?? (config.reasoningRequired ? DEFAULT_MANDATORY_REASONING_EFFORT : undefined);
  if (effort === undefined) {
    return { thinking: 'none', paramFallbackApplied: false };
  }
  return { thinking: effort, paramFallbackApplied: true };
}

function buildParamFallbackSuggestion(key: LLMModelKey): string {
  const effort = getModel(key).reasoningDefaultEffort ?? DEFAULT_MANDATORY_REASONING_EFFORT;
  return `${key}?reason=${effort}`;
}

/**
 * Typed validation of an LLMModelSpec + optional thinking intent.
 *
 * - Configuration validation: pass `{ thinking: 'none' }` (framework default) to catch
 *   mandatory-reasoning models that cannot disable thinking.
 * - Does not auto-switch providers; `suggestions` are advisory only.
 * - When disable is forbidden, `ok` is still true if the model is registered and provider
 *   configured — with a REASONING_DISABLE_FORBIDDEN **warning** and `effectiveThinking`
 *   after param-level fallback (runtime will use that effort).
 */
export function validateModelSpec(spec: string, options?: { thinking?: ThinkingEffortLevel }): ModelSpecValidation {
  const removedParam = findRemovedParamInSpec(spec);
  if (removedParam) {
    const [removed, canonical] = removedParam;
    return {
      ok: false,
      issues: [
        {
          code: 'REMOVED_PARAM',
          message: `Model spec parameter "${removed}" has been removed; use "${canonical}" in "${spec}"`,
        },
      ],
    };
  }

  if (!isModelSpecValid(spec)) {
    return {
      ok: false,
      issues: [
        {
          code: 'UNKNOWN_MODEL',
          message: `Model "${findUnregisteredModel(spec) ?? spec}" is not registered. Available: ${getRegisteredModels().join(', ')}`,
        },
      ],
    };
  }

  const parsed = parseModelSpec(spec);
  const warnings: ModelSpecIssue[] = [];

  // Typo / unknown reason= value: report before treating as omitted (runtime still ignores)
  if (parsed.invalidReason !== undefined) {
    warnings.push({
      code: 'REASONING_EFFORT_UNSUPPORTED',
      message:
        `Invalid reason "${parsed.invalidReason}" in "${spec}". ` +
        `Valid: ${[...VALID_THINKING_EFFORTS].join(', ')}. Treated as omitted at runtime.`,
    });
  }

  const requested: ThinkingEffortLevel = options?.thinking ?? parsed.thinking ?? 'none';
  const { thinking: effectiveThinking, paramFallbackApplied } = resolveThinkingForModel(parsed.key, requested);

  // Skip disable warning when the root cause was an invalid reason= typo (not an intentional none)
  if (
    requested === 'none' &&
    paramFallbackApplied &&
    isReasoningMandatory(parsed.key) &&
    parsed.invalidReason === undefined
  ) {
    const suggestion = buildParamFallbackSuggestion(parsed.key);
    warnings.push({
      code: 'REASONING_DISABLE_FORBIDDEN',
      message:
        `Model "${parsed.key}" requires reasoning and cannot use thinking=none / effort:none; ` +
        `param-fallback to reason=${effectiveThinking}. ` +
        `If the call still fails with 400, configure ?fallback=… for provider fallback.`,
      suggestions: [suggestion],
    });
  }

  if (requested !== 'none' && requested !== effectiveThinking) {
    warnings.push({
      code: 'REASONING_EFFORT_UNSUPPORTED',
      message: `Thinking effort "${requested}" adjusted to "${effectiveThinking}" for "${parsed.key}".`,
    });
  }

  // Provider credentials after policy checks so CI without keys still exercises reasoning warnings
  if (!isProviderConfigured(parsed.provider)) {
    const requirement = providerConfigRequirements[parsed.provider];
    return {
      ok: false,
      issues: [
        ...warnings,
        {
          code: 'PROVIDER_NOT_CONFIGURED',
          message: `Provider "${parsed.provider}" for model "${spec}" is not configured. Set ${requirement?.configHint ?? requirement?.envVar ?? parsed.provider}.`,
        },
      ],
    };
  }

  return { ok: true, parsed, warnings, effectiveThinking };
}

/**
 * 验证 LLM 配置
 *
 * 自动验证所有标记了 @LLMModelField() 装饰器的配置字段：
 * 1. Model 是否已注册
 * 2. 对应 Provider 的 API Key 是否已配置
 *
 * @example
 * // 在 bootstrap 中调用
 * const result = validateLLMConfiguration();
 * if (!result.valid) {
 *   throw new Error(`LLM configuration invalid: ${result.errors.join(', ')}`);
 * }
 * result.warnings.forEach(w => logger.warn(w));
 */
export function validateLLMConfiguration(): LLMConfigurationValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  // 获取所有标记了 @LLMModelField() 的字段
  const llmModelFields = getLLMModelFields();
  const envValues = SysEnv as unknown as Record<string, string | undefined>;

  // 如果没有任何 LLM model 字段，跳过验证
  if (llmModelFields.length === 0) {
    return { valid: true, errors, warnings };
  }

  // 验证每个配置的 model
  for (const fieldName of llmModelFields) {
    const modelKey = envValues[fieldName] ?? process.env[fieldName];

    // 跳过未配置的字段
    if (!modelKey) {
      continue;
    }

    const result = validateModelKey(modelKey);
    if (!result.valid && result.error) {
      errors.push(`[${fieldName}] ${result.error}`);
    }
  }

  // 可选：检查其他已注册模型的 Provider 状态（作为警告）
  const providerStatus = getProviderStatus();
  const unconfiguredProviders = Object.entries(providerStatus)
    .filter(([, status]) => !status.configured)
    .map(([provider, status]) => `${provider} (${providerConfigRequirements[provider]?.configHint ?? status.envVar})`);

  if (unconfiguredProviders.length > 0) {
    warnings.push(`Unconfigured providers: ${unconfiguredProviders.join(', ')}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}
