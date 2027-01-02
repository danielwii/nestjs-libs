/**
 * LLM 统一入口
 *
 * 封装 Vercel AI SDK，提供简洁的静态方法调用：
 * - 使用 LLMModelKey 自动路由到正确的 Provider
 * - thinking 参数控制推理强度（默认关闭）
 * - 统一的错误处理和日志
 *
 * @example
 * ```typescript
 * import { LLM, statelessInstructions } from '@app/features/llm';
 *
 * const instructions = statelessInstructions({ id: 'analyzer', text: 'You are...' });
 *
 * const { object } = await LLM.generateObject({
 *   id: 'example-object',
 *   model: 'openrouter:grok-4.3',
 *   schema: MySchema,
 *   instructions,
 *   messages: [{ role: 'user', content: 'Hello' }],
 * });
 *
 * // 开启 thinking
 * const { object: reasoned } = await LLM.generateObject({
 *   id: 'example-object-thinking',
 *   model: 'openrouter:grok-4.3',
 *   schema: MySchema,
 *   instructions,
 *   messages,
 *   thinking: 'high',
 * });
 * ```
 */

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { mergeProvenanceLlmTags } from '@app/nest/trace/provenance-context';
import { RequestContext } from '@app/nest/trace/request-context';
import { getAppLogger } from '@app/utils/app-logger';
import { describeError } from '@app/utils/describe-error';
import { ApiFetcher } from '@app/utils/fetch';
import { isCompiledInstructions, statelessInstructions } from '@app/utils/prompt.xml';

import { getTypeSafeClient } from '../../typesafe/client';
import { classifyTypeSafeError } from '../../typesafe/errors';
import { classifyDecideError, executeDecide } from '../decide';
import { llmCaptureSchema } from '../schemas/capture.schema';
import { EMBEDDING_MODELS } from '../types/embedding.types';
import {
  allowsSystemInMessages,
  DEFAULT_SUPPORTED_TIERS,
  getModel,
  getProvider,
  getRegisteredModels,
  isGoogleServiceTier,
  parseModelSpec,
  resolveThinkingForModel,
  supportsForcedToolChoice,
} from '../types/model.types';
import { extractVerifiedTokenCounts, getCostFromUsage } from '../utils/cost-calculator';
import { summarizeMessages } from '../utils/message-summary';
import { bedrockServiceTierOptions } from './bedrock.client';
import {
  extractSanitizedApiErrorDiagnostics,
  findNoObjectGeneratedError,
  formatApiErrorDiagnostics,
  isModelNotServed,
  projectLlmDiagnosticsForSentry,
} from './error-diagnostics';
import { googleServiceTierOptions } from './google.client';
import { getOpenAI, getOpenRouter } from './llm.clients';
import { createLanguageModel } from './model-router';
import { resolveOpenRouterOptions } from './openrouter-request';
import { disableThinkingOptions, reasoningEffortOptions } from './options.helpers';
import { createFallbackStreamModel, normalizeAbortReason } from './stream-fallback';
import { createStreamLifecycle } from './stream-lifecycle';
import { DEFAULT_LLM_TELEMETRY as DEFAULT_TELEMETRY } from './telemetry-policy';
import { describeUnparseableOutputShape, formatUnparseableOutputShape } from './unparseable-output-shape';

import { combineHeaders, normalizeHeaders } from '@ai-sdk/provider-utils';
import * as Sentry from '@sentry/bun';
import {
  APICallError,
  embed,
  extractJsonMiddleware,
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  RetryError,
  streamText,
  tool,
  jsonSchema as wrapJsonSchema,
  wrapLanguageModel,
  zodSchema,
} from 'ai';
import { ResultAsync } from 'neverthrow';
import { z } from 'zod';

import type { DecideParams, DecideResult, DecisionModelKey, DecisionQuestions } from '../decide';
import type { EmbeddingModel, EmbeddingModelKey, EmbeddingProvider, EmbeddingTaskType } from '../types/embedding.types';
import type {
  BedrockModelOptions,
  BedrockServiceTier,
  GoogleModelOptions,
  GoogleServiceTier,
  LLMModelKey,
  LLMModelSpec,
  LLMProviderType,
  OpenRouterModelOptions,
  VertexModelOptions,
  VertexRequestType,
  VertexTier,
} from '../types/model.types';
import type { SanitizedApiErrorDiagnostics } from './error-diagnostics';
import type { StreamFallbackCandidate } from './stream-fallback';
/**
 * 仅对已知会包裹 markdown 代码块的模型启用 extractJsonMiddleware。
 *
 * 背景：
 * Kimi K2.5 在 response_format: json 场景下，偶发返回 ```json ... ```，
 * parseCompleteOutput 期望纯 JSON（以 `{` 开头），会导致 JSON.parse 失败。
 *
 * @see https://ai-sdk.dev/docs/reference/ai-sdk-core/extract-json-middleware
 */
import type { JSONObject, LanguageModelV4 } from '@ai-sdk/provider';
import type { Context } from '@ai-sdk/provider-utils';
import type { OopsError } from '@app/nest/exceptions/oops-error';
import type { CompiledInstructions } from '@app/utils/prompt.xml';
import type { Questions, SystemOneRequest, SystemOneResult } from '@typesafe-ai/sdk';
import type {
  LanguageModel,
  ModelMessage,
  PrepareStepFunction,
  PrepareStepResult,
  ProviderMetadata,
  StopCondition,
  StreamTextOnErrorRetryCallback,
  StreamTextResult,
  TelemetryOptions,
  ToolChoice,
  ToolSet,
} from 'ai';
import type * as NodeFs from 'node:fs';

/**
 * `buildProviderOptions` 的精确返回类型：仅包含实际使用的 provider 键，
 * 值对齐 AI SDK 的 `JSONObject`，可直接传给 `providerOptions`（即 `SharedV3ProviderOptions = Record<string, JSONObject>`）。
 */
type ProviderOptionsSurface = {
  openrouter?: JSONObject;
  google?: JSONObject;
  vertex?: JSONObject;
  bedrock?: JSONObject;
};

// ═══════════════════════════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════════════════════════

/** 仅这些模型启用 JSON 代码块剥离中间件 */
const MODELS_NEEDING_EXTRACT_JSON = new Set<LLMModelKey>(['openrouter:kimi-k2.5', 'openrouter:moonshotai/kimi-k2.5']);

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Thinking 强度
 *
 * - none: 关闭推理（默认，适合结构化输出）
 * - minimal: 最低限度推理（不支持的模型提高到该模型默认强度）
 * - low: 轻度推理
 * - medium: 中度推理
 * - high: 深度推理
 */
export type ThinkingEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high';

/** 消息格式：支持纯文本和多模态内容（音频、图片等） */
export type Message = ModelMessage;

/** `TokenUsage.cost` 的来源：`reported`＝供应商回报的实际扣费额；`estimated`＝本地价表估算。 */
export type TokenCostSource = 'reported' | 'estimated';

/** Token 使用量 */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Provider 原始 usage metadata。Vertex project/global 返回的 PayGo 验证字段在
   * `raw.trafficType`，例如 `ON_DEMAND_PRIORITY` / `ON_DEMAND_FLEX` / `ON_DEMAND`。
   */
  raw?: unknown;
  /** 供应商回报的实走 service tier（目前只有 Google AI Studio 回报）。 */
  serviceTier?: string;
  /**
   * 费用（USD），来源由 `costSource` 区分；未填 `costSource` 时视为供应商实报。
   * 存在时 getCostFromUsage 直接采用，不再按 MODEL_PRICING 重算。
   * @see sumProviderReportedCost
   */
  cost?: number;
  /**
   * `cost` 的来源。`reported`＝供应商回报的实际扣费额，`estimated`＝本地价表估算。
   * 为向后兼容，未填且 `cost !== undefined` 时视为 `reported`。
   */
  costSource?: TokenCostSource;
  /**
   * 命中/写入提示缓存的输入 token。AI SDK v7 把它放在 usage.inputTokenDetails 下，
   * 不是顶层 cachedInputTokens（那是 provider 层 LanguageModelV2Usage 的字段）。
   * OpenRouter 上的 Anthropic 只有在请求带 cache_control 时才可能 > 0（见 buildProviderOptions）。
   */
  inputTokenDetails?: {
    noCacheTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  };
}

type LLMReservedAIKeys = 'model' | 'providerOptions' | 'output';
/**
 * 在 `ai` namespace 中被禁止的键：
 * - prompt owner 字段（instructions/system/prompt/messages）由 wrapper 顶层参数唯一拥有，
 *   不允许通过 ai namespace 出现第二个 owner
 * - onFinish 是 v7 的 deprecated alias，公共面只暴露 onEnd
 */
type LLMBannedAIKeys = 'instructions' | 'system' | 'prompt' | 'messages' | 'onFinish';
type LLMWrappedAIKeys = LLMReservedAIKeys | LLMBannedAIKeys | 'prepareStep';

export interface LLMPrepareStepOptions {
  /** Step-level model spec. Translated through LLM's normal model/provider normalization. */
  model?: LLMModelSpec;
  /** Step-level thinking override. Defaults to current step model spec semantics. */
  thinking?: ThinkingEffort;
  /** OpenRouter provider routing override for the step model. */
  openrouter?: OpenRouterModelOptions;
  /** Provider model id suffix for the step model. */
  modelIdSuffix?: string;
}

export type LLMPrepareStepResult<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context> =
  | (Omit<NonNullable<PrepareStepResult<TOOLS, RUNTIME_CONTEXT>>, LLMReservedAIKeys | 'instructions' | 'system'> & {
      instructions?: CompiledInstructions;
      llm?: LLMPrepareStepOptions;
    })
  | undefined;

export type LLMPrepareStepFunction<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context> = (
  options: Parameters<PrepareStepFunction<TOOLS, RUNTIME_CONTEXT>>[0],
) => LLMPrepareStepResult<TOOLS, RUNTIME_CONTEXT> | PromiseLike<LLMPrepareStepResult<TOOLS, RUNTIME_CONTEXT>>;

export type LLMGenerateTextAIOptions<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context> = Omit<
  Parameters<typeof generateText<TOOLS, RUNTIME_CONTEXT>>[0],
  LLMWrappedAIKeys
> & {
  prepareStep?: LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT>;
};

export type LLMStreamTextAIOptions<
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
  OUTPUT extends Output.Output = Output.Output<string, string, never>,
> = Omit<Parameters<typeof streamText<TOOLS, RUNTIME_CONTEXT, OUTPUT>>[0], LLMWrappedAIKeys> & {
  prepareStep?: LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT>;
};

/**
 * `onError` 的返回值：AI SDK 用它承载 `{ retry: true }` 重试指令
 * （需调用方显式配置 `streamRetries`）。lifecycle 包装器必须原样透传。
 */
type StreamOnErrorResult = Awaited<ReturnType<StreamTextOnErrorRetryCallback>>;

/** SDK 契约下 onError 的非空返回值只有 `{ retry: true }` 一种形态，故「是对象」即等价于请求重试。 */
const isStreamRetryRequested = (result: StreamOnErrorResult | undefined): boolean => typeof result === 'object';

/**
 * A streamText request that opts out of the SDK's single-consumer mode (`experimental_lowMemory`, ai ≥ 7.0.143).
 * `LLMStreamTextResult` promises the full result (replay and final-content getters), so the wrapper pins
 * `experimental_lowMemory: false`; this also selects the SDK overload that returns `StreamTextResult`.
 */
type FullStreamTextRequest<
  TOOLS extends ToolSet,
  RUNTIME_CONTEXT extends Context,
  OUTPUT extends Output.Output,
> = Parameters<typeof streamText<TOOLS, RUNTIME_CONTEXT, OUTPUT>>[0] & { experimental_lowMemory: false };

/** Canonical AI SDK v7 stream result. The deprecated `fullStream` alias is intentionally hidden. */
export type LLMStreamTextResult<
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
  OUTPUT extends Output.Output = Output.Output,
> = Omit<StreamTextResult<TOOLS, RUNTIME_CONTEXT, OUTPUT>, 'fullStream'>;

/**
 * Web 搜索来源引用
 *
 * 统一了 AI SDK `Source` 类型中 URL 和文档两种变体。
 * 由 provider-defined tools（如 googleSearch、OpenRouter :online）自动返回。
 */
export type WebSource = {
  id: string;
  url: string;
  title?: string;
};

/** 基础参数 */
interface BaseParams {
  /** 业务标识，用于日志中区分调用方（如 'subconscious', 'signal-extractor'） */
  id: string;
  /** LLM Model Spec，如 'openrouter:grok-4.3' 或 'openrouter:grok-4.3?reason=low' */
  model: LLMModelSpec;
  /** System prompt（AI SDK v7 词汇：instructions） */
  instructions: CompiledInstructions;
  /** 消息列表 */
  messages: Message[];
  /** Thinking 强度，默认 'none' */
  thinking?: ThinkingEffort;
  /** OpenRouter provider routing options（仅 openrouter 有效） */
  openrouter?: OpenRouterModelOptions;
  /** 温度 */
  temperature?: number;
  /** 最大输出 token */
  maxOutputTokens?: number;
  /** 中断信号（与 timeout 二选一，abortSignal 优先） */
  abortSignal?: AbortSignal;
  /** 超时时间（毫秒），未传 abortSignal 时生效，默认 60000 */
  timeout?: number;
  /** 最大重试次数（覆盖 spec 和 env 默认值） */
  maxRetries?: number;
  /** Telemetry 配置 */
  telemetry?: TelemetryOptions;
}

/** 结构化对象生成基础参数（供 generateObject / streamObject / *ViaTool 共用） */
interface BaseObjectParams<T> extends BaseParams {
  /** Zod Schema */
  schema: z.ZodType<T>;
}

/** generateObject 参数 */
interface GenerateObjectParams<
  T,
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
> extends BaseObjectParams<T> {
  /** AI SDK 原生参数（含 onLanguageModelCallEnd、runtimeContext 等），LLM 保留 model/providerOptions/output 并转译 prepareStep.llm */
  ai?: LLMGenerateTextAIOptions<TOOLS, RUNTIME_CONTEXT>;
}

/** generateText 参数 */
interface GenerateTextParams<
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
> extends BaseParams {
  /** AI SDK 原生参数，LLM 保留 model/providerOptions 并转译 prepareStep.llm */
  ai?: LLMGenerateTextAIOptions<TOOLS, RUNTIME_CONTEXT>;

  /**
   * Model ID 后缀
   *
   * 拼接到 LLMModelRegistry 中的 modelId 后面，用于 provider 特定功能。
   * 例如 OpenRouter 的 `:online` 搜索插件：
   *
   * model='openrouter:grok-4.3' + modelIdSuffix=':online'
   * → provider 收到 'x-ai/grok-4.3:online'
   */
  modelIdSuffix?: string;
}

export interface StreamTextParams<
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
  OUTPUT extends Output.Output = Output.Output<string, string, never>,
> extends BaseParams {
  /** AI SDK 原生参数，LLM 保留 model/providerOptions 并转译 prepareStep.llm */
  ai?: LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>;
  /**
   * 结构化输出规格（如 Output.object({schema})），与 ai.tools 同开——工具调用循环的中间
   * step 正常调用工具，循环自然终止的终态 step 按此规格产出结构化对象。镜像
   * StreamObjectParams 的 schema 顶层参数模式；省略时行为与扩展前完全一致（加法式）。
   */
  output?: OUTPUT;
}

interface StreamObjectParams<
  T,
  TOOLS extends ToolSet = ToolSet,
  RUNTIME_CONTEXT extends Context = Context,
> extends BaseObjectParams<T> {
  /** AI SDK 原生参数（tools/toolChoice/stopWhen 均经此传入），LLM 保留 model/providerOptions/output 并转译 prepareStep.llm */
  ai?: LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>;
}

/** generateObject 返回值 */
export interface GenerateObjectResult<T> {
  /** Registry key used by the successful execution, after fallback selection; used for caller accounting. */
  model: LLMModelKey;
  object: T;
  usage: TokenUsage;
}

/** generateText 返回值 */
export interface GenerateTextResult {
  /** Registry key used by the final successful step, after fallback and prepareStep selection. */
  model: LLMModelKey;
  text: string;
  usage: TokenUsage;
  /**
   * Web 搜索来源引用
   *
   * 当使用 provider-defined web search tools 时（如 OpenRouter :online、@ai-sdk/google googleSearch），
   * AI SDK 自动从 provider 响应中提取 URL 引用。
   *
   * 无 web search 时为空数组。
   */
  sources: WebSource[];
}

// ═══════════════════════════════════════════════════════════════════════════
// Provider Options
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 从 LLMModelSpec 解析出 base key + 合并 thinking
 *
 * spec 里的 `?reason=low` 作为默认值，调用方显式传 `thinking` 时覆盖。
 */
/** resolveSpec 返回值 */
interface ResolvedSpec {
  key: LLMModelKey;
  /**
   * Caller/spec intent before per-key registry fallback.
   * Each fallback modelKey re-resolves via resolveThinkingForModel(modelKey, requestedThinking).
   */
  requestedThinking: ThinkingEffort;
  /** Effective thinking for the primary key only (after param fallback if any). */
  thinking: ThinkingEffort;
  maxRetries: number;
  timeout: number;
  fallbackModels: LLMModelKey[];
  /** Provider-namespaced Vertex request options. */
  vertex: VertexModelOptions | undefined;
  /** OpenRouter provider-namespaced options. */
  openrouter: OpenRouterModelOptions | undefined;
  /** Bedrock provider-namespaced options. */
  bedrock: BedrockModelOptions | undefined;
  google: GoogleModelOptions | undefined;
}

const specLogger = getAppLogger('features', 'LLM', 'spec');

/**
 * 从 LLMModelSpec 解析出完整运行时参数
 *
 * 优先级：caller 显式参数 > spec 参数 > env 默认值
 */
function resolveSpec(
  modelSpec: LLMModelSpec,
  callerThinking: ThinkingEffort,
  callerMaxRetries: number | undefined,
  callerTimeout: number | undefined,
): ResolvedSpec {
  const parsed = parseModelSpec(modelSpec);
  // 调用方显式传了非 'none' 的 thinking → 用调用方的
  // 调用方用默认 'none' 且 spec 有 reason → 用 spec 的
  const requestedThinking = callerThinking !== 'none' ? callerThinking : (parsed.thinking ?? 'none');
  // Per-key policy may conservatively map none to a non-none effort.
  const { thinking, paramFallbackApplied } = resolveThinkingForModel(parsed.key, requestedThinking);
  if (paramFallbackApplied) {
    specLogger.warning`[resolveSpec] ${parsed.key} maps thinking=${requestedThinking} to thinking=${thinking} by registry policy`;
  }
  const maxRetries = callerMaxRetries ?? parsed.maxRetries ?? SysEnv.AI_LLM_MAX_RETRIES;
  const timeout = callerTimeout ?? parsed.timeout ?? SysEnv.AI_LLM_TIMEOUT_MS;
  const fallbackModels = parsed.fallbackModels;
  const vertex = parsed.vertex;
  const openrouter = parsed.openrouter;
  const bedrock = parsed.bedrock;
  const google = parsed.google;

  // 有非默认参数时打印生效值，方便排查
  const hasSpecParams =
    parsed.thinking !== undefined ||
    parsed.maxRetries !== undefined ||
    parsed.timeout !== undefined ||
    fallbackModels.length > 0 ||
    vertex !== undefined ||
    openrouter !== undefined ||
    bedrock !== undefined ||
    google !== undefined ||
    paramFallbackApplied;
  if (hasSpecParams) {
    const parts: string[] = [];
    if (thinking !== 'none') parts.push(`thinking=${thinking}`);
    if (paramFallbackApplied) parts.push('reasoningParamFallback=true');
    parts.push(`retry=${maxRetries}`);
    parts.push(`timeout=${timeout}ms`);
    if (fallbackModels.length > 0) parts.push(`fallback=[${fallbackModels.join(',')}]`);
    if (vertex?.tier !== undefined) parts.push(`vertex.tier=${vertex.tier}`);
    if (vertex?.requestType !== undefined) parts.push(`vertex.requestType=${vertex.requestType}`);
    if (openrouter?.routing !== undefined) parts.push(`openrouter.routing=${openrouter.routing}`);
    if (bedrock?.serviceTier !== undefined) parts.push(`bedrock.serviceTier=${bedrock.serviceTier}`);
    if (google?.serviceTier !== undefined) parts.push(`google.serviceTier=${google.serviceTier}`);
    specLogger.info`[resolveSpec] ${parsed.key} → ${parts.join(', ')}`;
  }

  return {
    key: parsed.key,
    requestedThinking,
    thinking,
    maxRetries,
    timeout,
    fallbackModels,
    vertex,
    openrouter,
    bedrock,
    google,
  };
}

function resolveOpenRouterCallOptions(
  specOpenRouter: OpenRouterModelOptions | undefined,
  callOpenRouter: OpenRouterModelOptions | undefined,
): OpenRouterModelOptions | undefined {
  return callOpenRouter ?? specOpenRouter;
}

function messageContentHasNowTag(content: unknown): boolean {
  if (typeof content === 'string') return content.includes('<now');
  if (!Array.isArray(content)) return false;
  return content.some(
    (part) =>
      typeof part === 'object' &&
      part !== null &&
      'text' in part &&
      typeof (part as { text?: unknown }).text === 'string' &&
      (part as { text: string }).text.includes('<now'),
  );
}

function messagesContainNowTag(messages: readonly Message[] | undefined): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((message) => messageContentHasNowTag(message.content));
}

function resolveInstructionsText(
  instructions: CompiledInstructions,
  messages: readonly Message[] | undefined,
  callSiteId: string,
): string {
  if (!isCompiledInstructions(instructions)) {
    throw Oops.Panic.Invariant(
      `Invalid CompiledInstructions at ${callSiteId}: expected a sealed envelope from Prompt.compile, embeddedNowInstructions, or statelessInstructions`,
    );
  }
  if (instructions.kind === 'built' && instructions.nowMode === 'per-turn-now' && !messagesContainNowTag(messages)) {
    throw Oops.Panic.Invariant(`per-turn-now instructions at ${callSiteId} require a <now tag in messages`);
  }
  return instructions.text;
}

function isPerTurnNowInstructions(instructions: CompiledInstructions): boolean {
  return (
    isCompiledInstructions(instructions) && instructions.kind === 'built' && instructions.nowMode === 'per-turn-now'
  );
}

/**
 * OpenRouter/Anthropic prompt caching is prefix-based and only materialises at explicit breakpoints.
 * OpenRouter's automatic mode breakpoints the last message only, so the static prefix (tools +
 * system) is never cached on its own and every new turn re-bills it. Carrying the system prompt as
 * a system message with its own cacheControl adds a breakpoint right after it, making tools +
 * system a reusable cache entry across turns. Other providers get the plain string.
 */
function cachedInstructions(modelKey: LLMModelKey, instructionsText: string) {
  if (instructionsText.length === 0) return undefined;
  if (getProvider(modelKey) !== 'openrouter') return instructionsText;
  return {
    role: 'system' as const,
    content: instructionsText,
    providerOptions: { openrouter: { cacheControl: { type: 'ephemeral' } } },
  };
}

/**
 * 根据 Provider 和 thinking 强度生成 providerOptions
 *
 * reasoningRequired 模型（如 MiniMax M2.5、Grok 4.1 Fast）：
 * thinking='none' 时不发送 disableThinking，避免 400 错误。
 */
function buildProviderOptions(
  provider: LLMProviderType,
  thinking: ThinkingEffort,
  modelKey: LLMModelKey,
  openrouter?: OpenRouterModelOptions,
  bedrock?: BedrockModelOptions,
  google?: GoogleModelOptions,
): ProviderOptionsSurface {
  const modelConfig = getModel(modelKey);
  const thinkingOptions: ProviderOptionsSurface =
    thinking === 'none'
      ? modelConfig.reasoningRequired
        ? {}
        : disableThinkingOptions(provider, modelConfig.modelId, modelConfig.googleNoneThinking)
      : reasoningEffortOptions(provider, thinking, modelConfig.modelId, modelConfig.googleThinkingMode);

  if (bedrock && provider !== 'bedrock') {
    aiLogger.warning`[buildProviderOptions] bedrock options requested for non-bedrock provider=${provider} (model=${modelKey}), ignoring`;
  }
  if (google && provider !== 'google') {
    aiLogger.warning`[buildProviderOptions] google options requested for non-google provider=${provider} (model=${modelKey}), ignoring`;
  }
  if (openrouter && provider !== 'openrouter') {
    aiLogger.warning`[buildProviderOptions] openrouter options requested for non-openrouter provider=${provider} (model=${modelKey}), ignoring`;
  }

  if (provider === 'bedrock') {
    if (!bedrock?.serviceTier) return thinkingOptions;
    const serviceTierOptions = bedrockServiceTierOptions(bedrock.serviceTier);
    return {
      bedrock: {
        ...thinkingOptions.bedrock,
        ...serviceTierOptions.bedrock,
      },
    };
  }

  if (provider === 'google') {
    if (!google?.serviceTier) return thinkingOptions;
    return {
      google: {
        ...thinkingOptions.google,
        ...googleServiceTierOptions(google.serviceTier).google,
      },
    };
  }

  if (provider !== 'openrouter') return thinkingOptions;

  const routingOptions = resolveOpenRouterOptions(openrouter, (name) => {
    aiLogger.warning`[buildProviderOptions] unknown OpenRouter routing profile="${name}" (model=${modelKey}), ignoring`;
  });

  // Request-level cache_control → OpenRouter "Anthropic automatic caching". Claude via OpenRouter never
  // caches unless the request carries cache_control; other providers cache on their own and ignore it.
  // Measured 2026-09-15 (STG, claude-sonnet-5): cacheReadTokens=0 on every step without this.
  return {
    openrouter: {
      ...thinkingOptions.openrouter,
      cacheControl: { type: 'ephemeral' },
      ...routingOptions?.openrouter,
    },
  };
}

const aiLogger = getAppLogger('features', 'LLM', 'ai');

function stripJsonCodeFence(text: string): string {
  const trimmed = text.trim();
  const jsonMatch = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```\s*$/);
  if (jsonMatch?.[1]) return jsonMatch[1].trim();
  if (trimmed.startsWith('```')) return trimmed.replace(/^```(?:json)?\s*\n?/, '').trim();
  return trimmed;
}

function createLanguageModelForCall(
  modelKey: LLMModelKey,
  modelIdSuffix: string | undefined,
  options?: { extractJson?: boolean },
): LanguageModel {
  const languageModel = createLanguageModel(modelKey, modelIdSuffix);
  if (!options?.extractJson || !MODELS_NEEDING_EXTRACT_JSON.has(modelKey)) {
    return languageModel;
  }

  return wrapLanguageModel({
    model: languageModel as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: extractJsonMiddleware({ transform: stripJsonCodeFence }),
  });
}

function getRuntimeContextTags(runtimeContext: Context | undefined): string[] {
  const tags = runtimeContext?.tags;
  return Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === 'string') : [];
}

export function mergeProvenanceRuntimeContext<RUNTIME_CONTEXT extends Context>(
  runtimeContext?: RUNTIME_CONTEXT,
): RUNTIME_CONTEXT | undefined {
  const tags = mergeProvenanceLlmTags(getRuntimeContextTags(runtimeContext));
  if (tags.length === 0) return runtimeContext;

  if (runtimeContext !== undefined) {
    return {
      ...runtimeContext,
      tags,
    };
  }

  return { tags } as unknown as RUNTIME_CONTEXT;
}

/**
 * Every model call passes its telemetry through here. The AI SDK treats an omitted `recordInputs` / `recordOutputs` as
 * "record", so a partial object such as `{ isEnabled: true }` would capture content; fill each omitted item from the
 * default policy (not recorded). Only an explicit `true` records content.
 */
export function withProvenanceTelemetry<RUNTIME_CONTEXT extends Context, TOOLS extends ToolSet>(
  telemetry: TelemetryOptions<RUNTIME_CONTEXT, TOOLS>,
): TelemetryOptions<RUNTIME_CONTEXT, TOOLS> {
  if (telemetry.isEnabled === false) {
    return telemetry;
  }

  return {
    ...telemetry,
    recordInputs: telemetry.recordInputs ?? DEFAULT_TELEMETRY.recordInputs,
    recordOutputs: telemetry.recordOutputs ?? DEFAULT_TELEMETRY.recordOutputs,
    includeRuntimeContext: {
      ...telemetry.includeRuntimeContext,
      tags: true,
    },
  };
}

/** 一步实际用哪个模型、请求了哪个档位：费用与日志按步取这里，不按整次调用取一个值。 */
interface ExecutedStepSelection {
  readonly modelKey: LLMModelKey;
  readonly googleServiceTier?: GoogleServiceTier;
  readonly bedrockServiceTier?: BedrockServiceTier;
  readonly vertexTier?: Exclude<VertexTier, 'standard'>;
  readonly vertexRequestType?: VertexRequestType;
}

/** 唯一的构造点。档位只保留给它所属的 provider；Vertex 档位以实际发出的 header 为准。 */
function executedStepSelection(
  modelKey: LLMModelKey,
  bedrock: BedrockModelOptions | undefined,
  google: GoogleModelOptions | undefined,
  headers: Record<string, string | undefined> | undefined,
): ExecutedStepSelection {
  const provider = getProvider(modelKey);
  return {
    modelKey,
    bedrockServiceTier: provider === 'bedrock' ? bedrock?.serviceTier : undefined,
    googleServiceTier: provider === 'google' ? google?.serviceTier : undefined,
    vertexTier: extractSentVertexTier(modelKey, headers),
    vertexRequestType: extractSentVertexRequestType(modelKey, headers),
  };
}

/** 收集一次 attempt 内各步的选择：prepareStep 换模型，或流式备援提交了某个候选。 */
function createStepTracker() {
  const selections = new Map<number, ExecutedStepSelection>();
  let last: ExecutedStepSelection | undefined;
  let currentStep = 0;
  return {
    selections,
    lastModelKey: (): LLMModelKey | undefined => last?.modelKey,
    beginStep(stepNumber: number): void {
      currentStep = stepNumber;
    },
    select(stepNumber: number, selection: ExecutedStepSelection | undefined): void {
      if (selection) selections.set(stepNumber, selection);
      else selections.delete(stepNumber);
      last = selection;
    },
    // prepareStep 换了模型的步骤不走备援链，所以与 select(step, selection) 不会落在同一步。
    commitCandidate(selection: ExecutedStepSelection): void {
      selections.set(currentStep, selection);
    },
  };
}

interface ResolveAIOptionsContext {
  id: string;
  method: string;
  modelSpec: LLMModelSpec;
  modelIdSuffix?: string;
  thinking: ThinkingEffort;
  openrouter?: OpenRouterModelOptions;
  bedrock?: BedrockModelOptions;
  google?: GoogleModelOptions;
  /** Attempt-level providerOptions carried into prepareStep so AI SDK never deep-merges stale keys across steps. */
  defaultProviderOptions?: ProviderOptionsSurface;
  extractJson?: boolean;
  initialInstructions: CompiledInstructions;
  /** Final request headers of this attempt; a prepareStep model override is still sent with them. */
  attemptHeaders?: Record<string, string>;
  /** Reports each step's selection; undefined means the SDK uses this attempt's default. `named`: the step named the model itself. */
  onStepSelected?: (stepNumber: number, selection: ExecutedStepSelection | undefined, named: boolean) => void;
}

function wrapPrepareStep<TOOLS extends ToolSet, RUNTIME_CONTEXT extends Context>(
  prepareStep: LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT> | undefined,
  context: ResolveAIOptionsContext,
): PrepareStepFunction<TOOLS, RUNTIME_CONTEXT> | undefined {
  if (!prepareStep) return undefined;

  let activePerTurnNow = isPerTurnNowInstructions(context.initialInstructions);

  return async (options) => {
    if (options.stepNumber === 0) {
      activePerTurnNow = isPerTurnNowInstructions(context.initialInstructions);
    }
    context.onStepSelected?.(options.stepNumber, undefined, false);
    const result = await prepareStep(options);
    if (!result) {
      if (activePerTurnNow && !messagesContainNowTag(options.messages)) {
        throw Oops.Panic.Invariant(
          `per-turn-now instructions at ${context.id}:prepareStep require a <now tag in messages`,
        );
      }
      return context.defaultProviderOptions !== undefined
        ? { providerOptions: context.defaultProviderOptions }
        : undefined;
    }

    const unsafe = result as Record<string, unknown>;
    if ('model' in unsafe || 'providerOptions' in unsafe || 'system' in unsafe) {
      aiLogger.warning`[prepareStep] id=${context.id}, method=${context.method}: raw model/providerOptions/system are managed by LLM and ignored; use llm.model or instructions instead`;
    }

    const { model: _model, providerOptions: _providerOptions, system: _system, llm, ...safe } = unsafe;
    const stepMessages = (safe.messages as Message[] | undefined) ?? options.messages;
    if (safe.instructions !== undefined) {
      const rawStepInstructions = safe.instructions as CompiledInstructions;
      const resolvedStepInstructions = resolveInstructionsText(
        rawStepInstructions,
        stepMessages,
        `${context.id}:prepareStep`,
      );
      safe.instructions = resolvedStepInstructions.length === 0 ? [] : resolvedStepInstructions;
      activePerTurnNow = isPerTurnNowInstructions(rawStepInstructions);
    } else if (activePerTurnNow && !messagesContainNowTag(stepMessages)) {
      throw Oops.Panic.Invariant(
        `per-turn-now instructions at ${context.id}:prepareStep require a <now tag in messages`,
      );
    }
    if (safe.runtimeContext !== undefined) {
      safe.runtimeContext = mergeProvenanceRuntimeContext(safe.runtimeContext as RUNTIME_CONTEXT);
    }

    if (!llm) {
      return context.defaultProviderOptions !== undefined
        ? { ...safe, providerOptions: context.defaultProviderOptions }
        : safe;
    }

    const llmOptions = llm as LLMPrepareStepOptions;
    const targetModelSpec = llmOptions.model ?? context.modelSpec;
    const targetModelIdSuffix = llmOptions.modelIdSuffix ?? (llmOptions.model ? undefined : context.modelIdSuffix);
    const stepThinking = llmOptions.thinking ?? (llmOptions.model ? 'none' : context.thinking);
    const stepSpec = resolveSpec(targetModelSpec, stepThinking, undefined, undefined);
    if (stepSpec.fallbackModels.length > 0) {
      aiLogger.warning`[prepareStep] id=${context.id}, method=${context.method}: step-level fallback models are ignored because AI SDK PrepareStepResult can only return one model`;
    }
    const stepTier = stepSpec.vertex?.tier;
    if ((stepTier && stepTier !== 'standard') || stepSpec.vertex?.requestType) {
      aiLogger.warning`[prepareStep] id=${context.id}, method=${context.method}: step-level tier/requestType is ignored because AI SDK PrepareStepResult does not support step-level headers`;
    }

    const provider = getProvider(stepSpec.key);
    const stepOpenRouter = resolveOpenRouterCallOptions(
      llmOptions.model ? stepSpec.openrouter : context.openrouter,
      llmOptions.openrouter,
    );
    const stepBedrock = llmOptions.model ? stepSpec.bedrock : (context.bedrock ?? stepSpec.bedrock);
    const stepGoogle = llmOptions.model ? stepSpec.google : (context.google ?? stepSpec.google);
    context.onStepSelected?.(
      options.stepNumber,
      executedStepSelection(stepSpec.key, stepBedrock, stepGoogle, context.attemptHeaders),
      llmOptions.model !== undefined,
    );
    return {
      ...safe,
      model: createLanguageModelForCall(stepSpec.key, targetModelIdSuffix, {
        extractJson: context.extractJson,
      }),
      providerOptions: buildProviderOptions(
        provider,
        stepSpec.thinking,
        stepSpec.key,
        stepOpenRouter,
        stepBedrock,
        stepGoogle,
      ),
    };
  };
}

type ResolvedLLMAIOptions<
  TOOLS extends ToolSet,
  RUNTIME_CONTEXT extends Context,
  OPTIONS extends {
    prepareStep?: LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT>;
  },
> = Omit<OPTIONS, 'prepareStep'> & {
  prepareStep?: PrepareStepFunction<TOOLS, RUNTIME_CONTEXT>;
};

function resolveLLMAIOptions<
  TOOLS extends ToolSet,
  RUNTIME_CONTEXT extends Context,
  OPTIONS extends {
    tools?: TOOLS;
    stopWhen?: StopCondition<TOOLS, RUNTIME_CONTEXT> | Array<StopCondition<TOOLS, RUNTIME_CONTEXT>>;
    prepareStep?: LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT>;
  },
>(
  ai: OPTIONS | undefined,
  context: ResolveAIOptionsContext,
): ResolvedLLMAIOptions<TOOLS, RUNTIME_CONTEXT, OPTIONS> | undefined {
  if (!ai) return undefined;

  const source = ai as Record<string, unknown>;
  if ('model' in source || 'providerOptions' in source || 'system' in source || 'instructions' in source) {
    aiLogger.warning`[options] id=${context.id}, method=${context.method}: raw model/providerOptions/system/instructions are managed by LLM and ignored`;
  }

  const {
    model: _model,
    providerOptions: _providerOptions,
    system: _system,
    instructions: _instructions,
    ...safe
  } = source;
  const merged = { ...safe } as Record<string, unknown>;
  if (merged.prepareStep) {
    merged.prepareStep = wrapPrepareStep(merged.prepareStep as LLMPrepareStepFunction<TOOLS, RUNTIME_CONTEXT>, context);
  }

  return merged as ResolvedLLMAIOptions<TOOLS, RUNTIME_CONTEXT, OPTIONS>;
}

/** header 名大小写不敏感：统一转小写后合并，LLM 自己发的覆盖调用方的。 */
function mergeHeaders(
  aiHeaders: Record<string, string | undefined> | undefined,
  llmHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const merged = normalizeHeaders(combineHeaders(normalizeHeaders(aiHeaders), normalizeHeaders(llmHeaders)));
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function sentVertexHeader(
  modelKey: LLMModelKey,
  headers: Record<string, string | undefined> | undefined,
  name: string,
): string | undefined {
  const provider = getProvider(modelKey);
  if (provider !== 'vertex' && provider !== 'vertex-global') return undefined;
  return normalizeHeaders(headers)[name.toLowerCase()]?.trim().toLowerCase();
}

function extractSentVertexTier(
  modelKey: LLMModelKey,
  headers: Record<string, string | undefined> | undefined,
): Exclude<VertexTier, 'standard'> | undefined {
  const value = sentVertexHeader(modelKey, headers, VERTEX_TIER_HEADER);
  return value === 'flex' || value === 'priority' ? value : undefined;
}

function extractSentVertexRequestType(
  modelKey: LLMModelKey,
  headers: Record<string, string | undefined> | undefined,
): VertexRequestType | undefined {
  const value = sentVertexHeader(modelKey, headers, VERTEX_REQUEST_TYPE_HEADER);
  return value === 'shared' ? value : undefined;
}

/** 导出给测试文件共享同一真相源 */
/**
 * 非 standard tier 命中时 Vertex 在 `usageMetadata.trafficType` 回报的值。
 * 实测 2026-09-05：无 header → `ON_DEMAND`，`tier=priority` → `ON_DEMAND_PRIORITY`。
 */
const VERTEX_TIER_TRAFFIC_TYPE: Record<Exclude<VertexTier, 'standard'>, string> = {
  priority: 'ON_DEMAND_PRIORITY',
  flex: 'ON_DEMAND_FLEX',
};

export const VERTEX_TIER_HEADER = 'X-Vertex-AI-LLM-Shared-Request-Type';
export const VERTEX_REQUEST_TYPE_HEADER = 'X-Vertex-AI-LLM-Request-Type';

const tierLogger = getAppLogger('features', 'LLM', 'tier');

/**
 * 四种情况的行为契约：
 * - `undefined` / `standard`：不发 header，返回 undefined
 * - 非 vertex / vertex-global provider：warn + 降级
 * - 模型不支持该 tier：warn + 降级
 * - 支持：info 日志 + 返回 header 对象
 *
 * 导出仅供单元测试；运行时视为模块内部 API。
 *
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/flex-paygo
 * @see https://docs.cloud.google.com/vertex-ai/generative-ai/docs/priority-paygo
 */
export function buildTierHeaders(
  modelKey: LLMModelKey,
  tier: VertexTier | undefined,
  vertexRequestType?: VertexRequestType,
): Record<string, string> | undefined {
  if (!tier || tier === 'standard') {
    if (vertexRequestType) {
      tierLogger.warning`[buildTierHeaders] vertexRequestType=${vertexRequestType} requires tier=flex|priority (model=${modelKey}), ignoring`;
    }
    return undefined;
  }

  const config = getModel(modelKey);
  if (config.provider !== 'vertex' && config.provider !== 'vertex-global') {
    tierLogger.warning`[buildTierHeaders] tier=${tier} requested for non-vertex provider=${config.provider} (model=${modelKey}), ignoring`;
    return undefined;
  }

  // 直接用已获取的 config 读 supportedTiers，避免 getSupportedTiers 再次查 registry
  const supported = config.supportedTiers ?? DEFAULT_SUPPORTED_TIERS;
  if (!supported.includes(tier)) {
    tierLogger.warning`[buildTierHeaders] tier=${tier} not supported for model=${modelKey}, falling back to standard. supported=[${supported.join(',')}]`;
    return undefined;
  }

  const requestTypePart = vertexRequestType ? `, requestType=${vertexRequestType}` : ', requestType=default';
  tierLogger.info`[buildTierHeaders] provider=${config.provider}, tier=${tier}${requestTypePart} applied for model=${modelKey}; verify actual routing via usage.raw.trafficType`;
  return {
    ...(vertexRequestType ? { [VERTEX_REQUEST_TYPE_HEADER]: vertexRequestType } : {}),
    [VERTEX_TIER_HEADER]: tier,
  };
}

/** 一步生成的 provider metadata 载体 —— `StepResult` 与 end event 的 steps 都满足。 */
interface StepProviderMetadataCarrier {
  readonly providerMetadata?: ProviderMetadata;
}

/**
 * Provider 报告的权威成本（USD）。
 *
 * OpenRouter 的 usage accounting 默认开启，每次响应都在
 * `providerMetadata.openrouter.usage.cost` 带回实际扣费额 —— 它反映真实命中的
 * provider 与 service tier，而 MODEL_PRICING 只是标价快照，可能过期或记错档位。
 *
 * 多步生成里每一步各有自己的 cost，必须逐步累加：`finalStep` 只是 `steps.at(-1)`，
 * 拿它单独算会漏掉前面所有步骤。
 *
 * 返回 undefined 表示该 provider 没报告成本（如 Google/Vertex/Bedrock 直连），
 * 调用方回退到定价表估算。
 */
export function sumProviderReportedCost(steps: readonly StepProviderMetadataCarrier[]): number | undefined {
  if (steps.length === 0) return undefined;
  let total = 0;
  for (const step of steps) {
    const openrouter = step.providerMetadata?.openrouter as { usage?: { cost?: unknown } } | undefined;
    const cost = openrouter?.usage?.cost;
    // 覆盖不全就整体不可信：prepareStep 的 llm.model 可以逐 step 切 provider，
    // 混合调用里只有 OpenRouter 步骤带 cost。返回部分和会被 getCostFromUsage 当成权威值、
    // 跳过兜底估算，于是非 OpenRouter 步骤的花费被静默漏掉 —— 方向是低估。
    // 宁可整体退回估算（口径一致、覆盖全部 token），也不要「权威值 + 漏项」。
    if (typeof cost !== 'number') return undefined;
    total += cost;
  }
  return total;
}

/**
 * Provider 原始 usage metadata，挂到 `TokenUsage.raw` 供 extractTrafficType 读取。
 *
 * Vertex / Google 把 PayGo 验证字段放在 `providerMetadata.<provider>.usageMetadata`
 * （实测 vertex 路由的 key 是 `vertex`，值形如 `{ trafficType: 'ON_DEMAND_PRIORITY', ... }`），
 * 而 AI SDK 标准 usage 只有 token 计数。不接上这一步，`raw` 永远是 undefined，
 * buildTierHeaders 日志里那句「verify actual routing via usage.raw.trafficType」就指向空值，
 * tier header 到底有没有命中 Priority/Flex PayGo 无从验证。
 *
 * 多步生成只取最后一个带 usageMetadata 的 step：trafficType 是枚举不是数值，累加无意义。
 */
export function extractProviderUsageMetadata(steps: readonly StepProviderMetadataCarrier[]): unknown {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const providerMetadata = steps[i]?.providerMetadata;
    if (!providerMetadata) continue;
    for (const providerKey of ['vertex', 'google'] as const) {
      const metadata = (providerMetadata[providerKey] as { usageMetadata?: unknown } | undefined)?.usageMetadata;
      if (metadata !== undefined && metadata !== null) return metadata;
    }
  }
  return undefined;
}

/** SDK 的一步执行结果（`result.steps` / `event.steps`）里算费与核对档位要用的部分。 */
interface CompletedStepRecord {
  readonly stepNumber: number;
  readonly finishReason?: string;
  readonly usage?: TokenUsage;
  readonly providerMetadata?: ProviderMetadata;
}

interface StepExecution {
  readonly steps?: readonly CompletedStepRecord[];
  /** 没有另选、备援也没提交过的步骤用这个。 */
  readonly defaultSelection: ExecutedStepSelection;
  readonly stepSelections?: ReadonlyMap<number, ExecutedStepSelection>;
}

/** 一步的费用：未知就是未知，不补成 0。 */
type StepCostResolution =
  | { readonly kind: 'reported' | 'estimated'; readonly cost: number }
  | { readonly kind: 'unknown'; readonly reason: 'missing-usage' | 'unpriced' };

type AggregateCostSummary =
  | { readonly kind: 'complete'; readonly cost: number; readonly costSource: TokenCostSource }
  | {
      readonly kind: 'incomplete';
      readonly knownCostSubtotal: number;
      readonly knownSteps: number;
      readonly totalSteps: number;
    }
  | { readonly kind: 'unknown' };

interface TierMismatch {
  readonly stepNumber: number;
  readonly modelKey: LLMModelKey;
  readonly requested: string;
  readonly expected?: string;
  readonly actual: string;
}

/** 按步配对「选了什么」和「回报了什么」，算出整次调用的费用、要印的档位与未兑现的请求。 */
function resolveStepsBillingAndTiers(
  usage: TokenUsage,
  { steps = [], defaultSelection, stepSelections }: StepExecution,
) {
  // 没有逐步记录时，把整体 usage 当成唯一的一步。
  const records: readonly CompletedStepRecord[] = steps.length > 0 ? steps : [{ stepNumber: 0, usage }];
  const notHonored: TierMismatch[] = [];
  const settled = records.map((step) => {
    const selection = stepSelections?.get(step.stepNumber) ?? defaultSelection;
    const { modelKey, vertexTier } = selection;
    const requestedGoogleTier = selection.googleServiceTier;
    const actualGoogleTier =
      getProvider(modelKey) !== 'google'
        ? undefined
        : steps.length > 0
          ? extractProviderServiceTier([step])
          : usage.serviceTier;
    const lower = actualGoogleTier?.toLowerCase();
    const billedGoogleTier = lower !== undefined && isGoogleServiceTier(lower) ? lower : requestedGoogleTier;
    const rawUsageMetadata = steps.length > 0 ? extractProviderUsageMetadata([step]) : usage.raw;
    const trafficType = extractTrafficType({ raw: rawUsageMetadata });
    const verified = extractVerifiedTokenCounts(step.usage, { provider: getProvider(modelKey), rawUsageMetadata });

    const resolveCost = (): StepCostResolution => {
      const reported = steps.length > 0 ? sumProviderReportedCost([step]) : usage.cost;
      if (reported !== undefined && Number.isFinite(reported)) {
        const estimatedUpstream = steps.length === 0 && usage.costSource === 'estimated';
        return { kind: estimatedUpstream ? 'estimated' : 'reported', cost: reported };
      }
      if (!verified) return { kind: 'unknown', reason: 'missing-usage' };
      // 保留 step.usage 的缓存明细，计数换成核实过的。
      const cost = getCostFromUsage({ ...step.usage, ...verified }, modelKey, {
        bedrockServiceTier: selection.bedrockServiceTier,
        googleServiceTier: billedGoogleTier,
      });
      return cost === null ? { kind: 'unknown', reason: 'unpriced' } : { kind: 'estimated', cost };
    };

    if (requestedGoogleTier && actualGoogleTier && lower !== requestedGoogleTier) {
      notHonored.push({
        stepNumber: step.stepNumber,
        modelKey,
        requested: requestedGoogleTier,
        actual: actualGoogleTier,
      });
    }
    if (vertexTier && trafficType && trafficType !== VERTEX_TIER_TRAFFIC_TYPE[vertexTier]) {
      notHonored.push({
        stepNumber: step.stepNumber,
        modelKey,
        requested: vertexTier,
        expected: VERTEX_TIER_TRAFFIC_TYPE[vertexTier],
        actual: trafficType,
      });
    }
    return {
      ...selection,
      inputTokens: verified?.inputTokens,
      outputTokens: verified?.outputTokens,
      hasTokens: verified !== null,
      actualGoogleTier,
      trafficType,
      cost: resolveCost(),
    };
  });

  const counted = settled.filter((step) => step.hasTokens);
  const priced = settled.flatMap((step) => (step.cost.kind === 'unknown' ? [] : [step.cost]));
  const subtotal = priced.reduce((sum, { cost }) => sum + cost, 0);
  const costSummary: AggregateCostSummary =
    priced.length === settled.length
      ? {
          kind: 'complete',
          cost: subtotal,
          costSource: priced.every(({ kind }) => kind === 'reported') ? 'reported' : 'estimated',
        }
      : priced.length > 0
        ? { kind: 'incomplete', knownCostSubtotal: subtotal, knownSteps: priced.length, totalSteps: settled.length }
        : { kind: 'unknown' };
  const distinct = (values: Array<string | undefined>): string =>
    [...new Set(values.filter((value) => value !== undefined))].join(',');

  return {
    costSummary,
    totalSteps: settled.length,
    knownUsageSteps: counted.length,
    knownInputTokens: counted.reduce((sum, step) => sum + (step.inputTokens ?? 0), 0),
    knownOutputTokens: counted.reduce((sum, step) => sum + (step.outputTokens ?? 0), 0),
    vertexTier: distinct(settled.map((step) => step.vertexTier)),
    vertexRequestType: distinct(settled.map((step) => step.vertexRequestType)),
    bedrockServiceTier: distinct(settled.map((step) => step.bedrockServiceTier)),
    requestedGoogleTier: distinct(settled.map((step) => step.googleServiceTier)),
    actualGoogleTier: distinct(settled.map((step) => step.actualGoogleTier)),
    trafficType: distinct(settled.map((step) => step.trafficType)),
    notHonored,
  };
}

function formatCostLogPart(summary: AggregateCostSummary): string {
  if (summary.kind === 'unknown') return ', cost=unknown';
  if (summary.kind === 'incomplete') {
    return `, cost=unknown (known=$${summary.knownCostSubtotal.toFixed(6)}, ${summary.knownSteps}/${summary.totalSteps} steps)`;
  }
  return `, cost=$${summary.cost.toFixed(6)}(${summary.costSource === 'reported' ? 'reported' : 'est'})`;
}

/**
 * Google AI Studio 回报的实走 service tier。
 *
 * `@ai-sdk/google` 把 `usageMetadata.serviceTier` 或响应头 `x-gemini-service-tier` 写进
 * `providerMetadata.google.serviceTier`。多步生成取最后一个带值的 step。
 */
export function extractProviderServiceTier(steps: readonly StepProviderMetadataCarrier[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const google = steps[i]?.providerMetadata?.google as
      { serviceTier?: unknown; usageMetadata?: { serviceTier?: unknown; service_tier?: unknown } | null } | undefined;
    const tier = google?.serviceTier ?? google?.usageMetadata?.serviceTier ?? google?.usageMetadata?.service_tier;
    if (typeof tier === 'string' && tier !== '') return tier;
  }
  return undefined;
}

/**
 * 把 provider 侧的权威 usage 事实并入 usage：
 * - `cost` → getCostFromUsage 优先采用它而非本地估算
 * - `raw`  → extractTrafficType 据此报告实际命中的 Vertex tier
 * - `serviceTier` → logEnd 据此按实走的 Google 档位算费
 */
function withProviderUsage(usage: TokenUsage, steps: readonly StepProviderMetadataCarrier[]): TokenUsage {
  const cost = sumProviderReportedCost(steps);
  const raw = extractProviderUsageMetadata(steps);
  const serviceTier = extractProviderServiceTier(steps);
  if (cost === undefined && raw === undefined && serviceTier === undefined) return usage;
  return {
    ...usage,
    ...(cost !== undefined && { cost, costSource: 'reported' as const }),
    ...(raw !== undefined && { raw }),
    ...(serviceTier !== undefined && { serviceTier }),
  };
}

function extractTrafficType(usage: TokenUsage): string | undefined {
  const raw = usage.raw;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  const value = record.trafficType ?? record.traffic_type;
  return typeof value === 'string' ? value : undefined;
}

function formatTierLogPart(tier?: VertexTier, vertexRequestType?: VertexRequestType): string {
  if (!tier || tier === 'standard') return '';
  const requestTypePart = vertexRequestType ? `, vertexRequestType=${vertexRequestType}` : '';
  return `, vertexTier=${tier}${requestTypePart}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Timeout Helper
// ═══════════════════════════════════════════════════════════════════════════

/**
 * 将 timeout + abortSignal 合并为单一 AbortSignal，自管理生命周期
 *
 * 为什么不直接传 timeout 给 AI SDK：
 * AI SDK 内部用 AbortSignal.timeout() 实现超时，但超时后 DOMException
 * 会作为 unhandledRejection 浮出（SDK 内部 promise 链未完全处理 abort）。
 * 用 setTimeout + AbortController 替代，我们控制 abort 时机，
 * 不会产生浮动的 DOMException。
 */
function createManagedSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }, timeoutMs);

  // 外部信号取消时，同步 abort
  let callerHandler: (() => void) | undefined;
  if (callerSignal) {
    if (callerSignal.aborted) {
      clearTimeout(timer);
      controller.abort(normalizeAbortReason(callerSignal.reason));
    } else {
      callerHandler = () => {
        clearTimeout(timer);
        controller.abort(normalizeAbortReason(callerSignal.reason));
      };
      callerSignal.addEventListener('abort', callerHandler, { once: true });
    }
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (callerHandler && callerSignal) {
        callerSignal.removeEventListener('abort', callerHandler);
      }
    },
  };
}

function observeStreamFailure(usage: PromiseLike<unknown>, onFailure: (error: unknown) => void): void {
  // Fatal streams can reject usage without an onEnd/onAbort terminal callback.
  void Promise.resolve(usage).catch(onFailure);
}

// ═══════════════════════════════════════════════════════════════════════════
// Retry & Fallback
// ═══════════════════════════════════════════════════════════════════════════

const fallbackLogger = getAppLogger('features', 'LLM', 'fallback');
/** 与 LLM 类的 logger 同一分类，`[LLM:no-object]` 的查询条件不变。 */
const noObjectLogger = getAppLogger('features', 'LLM');

/** Reasoning-policy 400s: after param-level fallback still fails → allow provider fallback chain */
function isReasoningPolicyError(error: unknown): boolean {
  // APICallError extends Error — check it first so responseBody is included
  const msg = APICallError.isInstance(error)
    ? `${error.message} ${error.responseBody ?? ''}`
    : error instanceof Error
      ? error.message
      : String(error);
  return /reasoning is mandatory/i.test(msg) || /cannot be disabled/i.test(msg);
}

/** 判断换一个模型是否可能成功（404/429/5xx/timeout/生成失败/reasoning 策略 400）；不可能的直接抛 */
export function isRetryableError(error: unknown): boolean {
  if (RetryError.isInstance(error)) {
    return error.reason !== 'abort' && isRetryableError(error.lastError);
  }
  if (error instanceof Oops || error instanceof Oops.Block || error instanceof Oops.Panic) {
    const cause = error.cause;
    if (cause !== undefined) return isRetryableError(cause);
    if (error instanceof Oops.Block && error.httpStatus === 429) return true;
    // AI model error wrapper may carry reasoning-mandatory 400 in message
    if (isReasoningPolicyError(error)) return true;
    return false;
  }
  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    if (status === 408 || status === 429 || (status !== undefined && status >= 500)) return true;
    // The provider does not serve this model (any more), or no upstream may: the same call to another model can work
    if (status === 404) return true;
    // Aggregator-proxied upstream 403 (e.g. OpenRouter shared node region/moderation block) -> switch to fallback channel
    if (status === 403 && extractSanitizedApiErrorDiagnostics(error)?.providerName !== undefined) return true;
    // Param fallback already applied at resolveSpec; remaining reasoning 400s → next provider in chain
    if (status === 400 && isReasoningPolicyError(error)) return true;
    return false;
  }
  // NoObjectGeneratedError：模型生成了文本但无法解析为合法 JSON。
  // HTTP 层面是 200 OK，但实际上是模型能力或格式问题，应 fallback 到其他模型重试。
  if (NoObjectGeneratedError.isInstance(error)) return true;
  // NoOutputGeneratedError：名字与上面几乎一样，含义完全不同 —— 模型**什么都没生成**
  // （`_output == null`），不像上面那个还带 text/finishReason/usage。
  // 生产实测（unee-ai-persona）：同 trace 的 `[LLM:end]` 是 `tokens=- (in=0, out=0)` ——
  // 连输入 token 都没计，说明 provider 返回的是空壳响应，与安全过滤 / token 上限 /
  // 模型能力都无关。这是典型的可重试场景，换个 provider 通常就好。
  // 漏了这一条的后果：配好的 fallback 一次都不会被调用，日志里表现为
  // `[LLM:fallback-exhausted] tried=[<只有主模型>]`（24h 内 70 events / 36 users）。
  if (NoOutputGeneratedError.isInstance(error)) return true;
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (error instanceof Error && error.message.includes('timed out')) return true;
  if (isReasoningPolicyError(error)) return true;
  return false;
}

/** 只有 Vertex 候选吃 tier；链上其他 provider 静默略过（非 Vertex 主模型的误配由 parseModelSpec 警告）。 */
function resolveAttemptTierHeaders(
  modelKey: LLMModelKey,
  vertex: ResolvedSpec['vertex'],
): Record<string, string> | undefined {
  const provider = getProvider(modelKey);
  if (provider !== 'vertex' && provider !== 'vertex-global') return undefined;
  return buildTierHeaders(modelKey, vertex?.tier, vertex?.requestType);
}

/** 生成结果解析不了时记下输出的形状（只有 warning，不进 Sentry）；备援救回时主模型的这条仍要在。 */
function logNoObjectShape(id: string, modelKey: string, error: unknown): void {
  const noObjectError = findNoObjectGeneratedError(error);
  if (!noObjectError) return;
  const rawTextLength = noObjectError.text !== undefined ? String(noObjectError.text.length) : '-1';
  const shapePart = formatUnparseableOutputShape(describeUnparseableOutputShape(noObjectError));
  noObjectLogger.warn`[LLM:no-object] id=${id}, model=${modelKey}, finishReason=${noObjectError.finishReason ?? 'unknown'}, rawTextLength=${rawTextLength}${shapePart}`;
}

/** A 404 does not pass by itself: every call uses the fallback until someone changes the model, so it is logged as an error. */
function logFallback(params: {
  id: string;
  method: string;
  from: LLMModelKey;
  to: LLMModelKey | undefined;
  error: unknown;
}): void {
  const { id, method, from, to = 'none', error } = params;
  const diagPart = formatApiErrorDiagnostics(extractSanitizedApiErrorDiagnostics(error));
  const errorDesc = describeError(error);
  if (isModelNotServed(error)) {
    fallbackLogger.error`[LLM:fallback] id=${id}, method=${method}, model=${from} is not served${diagPart} error=${errorDesc}. Trying ${to}`;
  } else {
    fallbackLogger.warning`[LLM:fallback] id=${id}, method=${method}, model=${from}${diagPart} error=${errorDesc}. Trying ${to}`;
  }
  logNoObjectShape(id, from, error);
}

/** Fallback attempt metadata, passed to execute callbacks for logging */
interface FallbackAttempt {
  /** 1-based attempt number */
  attempt: number;
  /** total number of models in the chain */
  total: number;
}

/**
 * 带 fallback 的执行器（仅用于 generate* 等 async 方法）
 *
 * 主模型重试耗尽后，依次尝试 fallback 模型。
 * 每个 fallback 模型同样使用 spec 的 retry/timeout 配置。
 * `reportTerminal` 只在错误要抛给调用方时调用一次；被备援接住的失败不上报。
 */
async function withFallback<T>(
  id: string,
  method: string,
  spec: ResolvedSpec,
  execute: (modelKey: LLMModelKey, fb: FallbackAttempt) => Promise<T>,
  reportTerminal: (modelKey: LLMModelKey, error: unknown) => void,
  canFallBack: (error: unknown) => boolean = isRetryableError,
): Promise<T> {
  const allModels = [spec.key, ...spec.fallbackModels];
  const total = allModels.length;
  let lastError: unknown;
  for (const [i, modelKey] of allModels.entries()) {
    const fb: FallbackAttempt = { attempt: i + 1, total };
    try {
      const result = await execute(modelKey, fb);
      if (i > 0) {
        fallbackLogger.info`[LLM:fallback-ok] id=${id}, method=${method}, succeeded=${modelKey}, attempt=${i + 1}/${total}, tried=[${allModels.slice(0, i + 1).join(',')}]`;
      }
      return result;
    } catch (error) {
      lastError = error;
      const isLast = i === allModels.length - 1;
      if (isLast || !canFallBack(error)) {
        reportTerminal(modelKey, error);
        if (total > 1) {
          fallbackLogger.error`[LLM:fallback-exhausted] id=${id}, method=${method}, attempt=${i + 1}/${total}, tried=[${allModels.slice(0, i + 1).join(',')}]`;
        }
        throw error;
      }
      const nextModel = allModels.at(i + 1);
      logFallback({ id, method, from: modelKey, to: nextModel, error });
    }
  }
  throw lastError;
}

interface StreamingFallbackSetup {
  readonly model: LanguageModel;
  readonly maxRetries: number;
  readonly getActiveModelKey: () => LLMModelKey;
  readonly getAttempt: () => FallbackAttempt | undefined;
  /** 主模型的最终请求 header。 */
  readonly headers: Record<string, string> | undefined;
  readonly getActiveSelection: () => ExecutedStepSelection;
}

function createStreamingFallbackSetup(params: {
  readonly id: string;
  readonly method: string;
  readonly spec: ResolvedSpec;
  readonly openrouterOptions: OpenRouterModelOptions | undefined;
  readonly callerHeaders: Parameters<typeof mergeHeaders>[0];
  readonly extractJson?: boolean;
  readonly validateCandidate?: (modelKey: LLMModelKey) => void;
  readonly onStepCommit: (selection: ExecutedStepSelection) => void;
}): StreamingFallbackSetup {
  const { id, method, spec, openrouterOptions, callerHeaders, extractJson, validateCandidate } = params;
  validateCandidate?.(spec.key);

  // 每个候选的 header 只算一次：发给 SDK 的与记账用的是同一份。
  const prepare = (modelKey: LLMModelKey) => {
    const headers = mergeHeaders(callerHeaders, resolveAttemptTierHeaders(modelKey, spec.vertex));
    return { headers, selection: executedStepSelection(modelKey, spec.bedrock, spec.google, headers) };
  };
  const primary = prepare(spec.key);

  if (spec.fallbackModels.length === 0) {
    return {
      model: createLanguageModelForCall(spec.key, undefined, extractJson ? { extractJson: true } : undefined),
      maxRetries: spec.maxRetries,
      getActiveModelKey: () => spec.key,
      getAttempt: () => undefined,
      headers: primary.headers,
      getActiveSelection: () => primary.selection,
    };
  }

  const allModels = [spec.key, ...spec.fallbackModels];
  for (const candidateKey of spec.fallbackModels) {
    validateCandidate?.(candidateKey);
  }

  let activeModelKey: LLMModelKey = spec.key;
  let activeSelection = primary.selection;
  const selections = new Map<LLMModelKey, ExecutedStepSelection>();
  let currentAttempt = 1;
  const total = allModels.length;

  const candidates: StreamFallbackCandidate[] = allModels.map((candidateKey, candidateIndex) => {
    const effectiveThinking = resolveThinkingForModel(candidateKey, spec.requestedThinking).thinking;
    const candidateProvider = getProvider(candidateKey);
    const providerOptions = buildProviderOptions(
      candidateProvider,
      effectiveThinking,
      candidateKey,
      openrouterOptions,
      spec.bedrock,
      candidateProvider === 'google' ? spec.google : undefined,
    );
    const { headers, selection } = candidateIndex === 0 ? primary : prepare(candidateKey);
    selections.set(candidateKey, selection);
    const modelOptions = extractJson ? { extractJson: true } : undefined;
    const buildCandidateModel = () =>
      createLanguageModelForCall(candidateKey, undefined, modelOptions) as unknown as LanguageModelV4;
    return {
      modelKey: candidateKey,
      // Primary still constructs eagerly so missing primary credentials fail fast; fallbacks defer until attempted.
      model: candidateIndex === 0 ? buildCandidateModel() : buildCandidateModel,
      providerOptions,
      headers,
    };
  });

  const wrappedModel = createFallbackStreamModel({
    candidates,
    notServed: new Set(),
    maxRetriesPerCandidate: spec.maxRetries,
    isRetryable: isRetryableError,
    hooks: {
      onAttemptStart: (candidate, attempt) => {
        activeModelKey = candidate.modelKey;
        activeSelection = selections.get(activeModelKey) ?? primary.selection;
        currentAttempt = attempt;
      },
      onCommit: (candidate, attempt) => {
        activeModelKey = candidate.modelKey;
        activeSelection = selections.get(activeModelKey) ?? primary.selection;
        currentAttempt = attempt;
        params.onStepCommit(activeSelection);
      },
      onFallback: (from, to, error) => {
        logFallback({ id, method, from: from.modelKey, to: to.modelKey, error });
      },
      onFallbackSucceeded: (candidate, attempt, totalCount, tried) => {
        fallbackLogger.info`[LLM:fallback-ok] id=${id}, method=${method}, succeeded=${candidate.modelKey}, attempt=${attempt}/${totalCount}, tried=[${tried.join(',')}]`;
      },
      onFallbackExhausted: (_error, attempt, totalCount, tried) => {
        fallbackLogger.error`[LLM:fallback-exhausted] id=${id}, method=${method}, attempt=${attempt}/${totalCount}, tried=[${tried.join(',')}]`;
      },
    },
  });

  return {
    model: wrappedModel,
    // Retries per candidate run inside `createFallbackStreamModel` so outer AI SDK retries stay disabled.
    maxRetries: 0,
    getActiveModelKey: () => activeModelKey,
    getAttempt: () => ({ attempt: currentAttempt, total }),
    headers: primary.headers,
    getActiveSelection: () => activeSelection,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// LLM Class
// ═══════════════════════════════════════════════════════════════════════════

/** checkBedrockServiceTierSupport 的单行结果 */
export interface BedrockServiceTierAvailability {
  /** registry key(如 'bedrock:kimi-k2.5') */
  key: string;
  /** Bedrock modelId(如 'moonshotai.kimi-k2.5') */
  modelId: string;
  flex: boolean | 'unknown';
  priority: boolean | 'unknown';
  /** 判定为 unknown 时的错误信息 */
  errors?: { flex?: string; priority?: string };
}

/** checkBedrockServiceTierSupport 的选项 */
export interface CheckBedrockServiceTierSupportOptions {
  /** 要探测的 key,默认全部注册的 bedrock:* */
  keys?: LLMModelKey[];
  /** 要探测的 tier,默认 ['flex', 'priority'] */
  tiers?: Array<'flex' | 'priority'>;
  /** 单次探测超时(毫秒),默认 45000 */
  timeoutMs?: number;
  /** 可注入的探测执行器(测试用),默认走真实 generateText */
  probe?: (spec: string) => Promise<void>;
}

export class LLM {
  private static readonly logger = getAppLogger('features', 'LLM');

  // ─────────────────────────────────────────────────────────────────────────
  // Logging Helpers
  // ─────────────────────────────────────────────────────────────────────────

  private static logStart(
    id: string,
    method: string,
    modelKey: string,
    thinking?: ThinkingEffort,
    fb?: FallbackAttempt,
    tier?: VertexTier,
    vertexRequestType?: VertexRequestType,
  ): void {
    const thinkingPart = thinking && thinking !== 'none' ? `, thinking=${thinking}` : '';
    const fbPart = fb && fb.total > 1 ? `, attempt=${fb.attempt}/${fb.total}` : '';
    const tierPart = formatTierLogPart(tier, vertexRequestType);
    LLM.logger.info`[LLM:start] id=${id}, method=${method}, model=${modelKey}${thinkingPart}${tierPart}${fbPart}`;
  }

  /**
   * CLI 模式下自动保存 LLM 完整请求到文件
   *
   * 包含重放所需的一切：instructions（system prompt）、messages、完整 JSON Schema、model。
   * 任何项目都能用 `LLM.replayFromFile()` 重放，不需要项目代码。
   *
   * 保存路径：/tmp/llm-{id}.request.json
   */
  private static captureRequest(
    id: string,
    method: string,
    modelKey: string,
    schema: z.ZodType,
    messages: Message[],
    instructionsText: string,
    extra?: Record<string, unknown>,
  ): void {
    if (!SysEnv.isCliMode) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('node:fs') as typeof NodeFs;
      const jsonSchemaObj = zodSchema(schema).jsonSchema;
      const path = `/tmp/llm-${id}.request.json`;
      fs.writeFileSync(
        path,
        JSON.stringify(
          {
            id,
            method,
            model: modelKey,
            instructions: instructionsText,
            messages,
            jsonSchema: jsonSchemaObj,
            ...extra,
            capturedAt: Temporal.Now.instant().toString({ smallestUnit: 'millisecond' }),
          },
          null,
          2,
        ),
      );
      LLM.logger.info`[LLM:capture] ${path}`;
    } catch {
      // capture 失败不影响主流程
    }
  }

  /**
   * 从 capture 文件重放 LLM 请求
   *
   * 跨项目通用：读文件 → 用 jsonSchema 包装 → 调 LLM → 返回结果。
   * 不依赖任何项目代码，不需要 Zod schema。
   */
  static async replayFromFile(filePath: string): Promise<{ output: unknown; usage: unknown }> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs') as typeof NodeFs;

    const rawData: unknown = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const parsedCapture = llmCaptureSchema.safeParse(rawData);
    if (!parsedCapture.success) {
      throw new Error(`Invalid AI SDK v7 capture file:\n${z.prettifyError(parsedCapture.error)}`);
    }

    const data = parsedCapture.data;
    const { id, method, model: modelKey, messages, jsonSchema: schemaObj, toolName, toolDescription } = data;
    const { instructions } = data;

    LLM.logger.info`[LLM:replay] id=${id}, method=${method}, model=${modelKey}`;

    const schema = wrapJsonSchema(schemaObj);
    const languageModel = createLanguageModel(modelKey as LLMModelKey);
    const startTime = Date.now();

    let output: unknown;
    let usage: unknown;

    if (method === 'generateObject' || method === 'streamObject') {
      // streamObject/generateObject 都走 Output.object（replay 不需要流式）
      const result = await generateText({
        model: languageModel,
        output: Output.object({ schema }),
        instructions: instructions?.length ? instructions : undefined,
        messages,
        allowSystemInMessages: allowsSystemInMessages(modelKey as LLMModelKey),
      });

      const duration = Date.now() - startTime;
      const cost = getCostFromUsage(result.usage, modelKey);
      LLM.logger
        .info`[LLM:replay:end] duration=${duration}ms, tokens=${result.usage.totalTokens ?? '-'}, cost=${cost !== null ? `$${cost.toFixed(6)}` : 'N/A'}`;

      output = result.output;
      usage = { ...result.usage, cost };
    } else {
      const tName = toolName ?? 'extract';
      const tools: ToolSet = {
        [tName]: tool({
          description: toolDescription ?? 'Extract structured data',
          inputSchema: schema,
        }),
      };
      const toolChoice: ToolChoice<typeof tools> = { type: 'tool', toolName: tName };
      const result = await generateText({
        model: languageModel,
        instructions: instructions?.length ? instructions : undefined,
        messages,
        tools,
        toolChoice,
        allowSystemInMessages: allowsSystemInMessages(modelKey as LLMModelKey),
      });

      const duration = Date.now() - startTime;
      const cost = getCostFromUsage(result.usage, modelKey);
      LLM.logger
        .info`[LLM:replay:end] duration=${duration}ms, tokens=${result.usage.totalTokens ?? '-'}, cost=${cost !== null ? `$${cost.toFixed(6)}` : 'N/A'}`;

      const toolCall = result.toolCalls.at(0);
      if (!toolCall || !('input' in toolCall)) {
        throw new Error('No tool call returned from LLM replay');
      }
      output = toolCall.input;
      usage = { ...result.usage, cost };
    }

    return { output, usage };
  }

  /**
   * Schema keys + messages 摘要日志
   *
   * 帮助排查"空 schema"等结构性问题，不需要开 Proxyman。
   */
  private static logInputSummary(id: string, schema: z.ZodType, messages: Message[], instructionsText: string): void {
    // [DEF-10 C1 Eliminate] 使用 LogTape 原生惰性回呼：非 debug 级别下零计算、零分配；
    // 开启 debug 时按 AI SDK ModelMessage 强类型分派摘要，严禁对二进制 Buffer 调用 JSON.stringify。
    LLM.logger.debug((l) => {
      const schemaKeys =
        'shape' in schema && typeof schema.shape === 'object' && schema.shape !== null
          ? Object.keys(schema.shape)
          : ['(non-object schema)'];
      const msgSummary = summarizeMessages(messages);
      const instructionsPart = instructionsText ? `, instructions=${instructionsText.length}ch` : '';

      return l`[LLM:input] id=${id}, schema=[${schemaKeys.join(',')}], messages=[${msgSummary}]${instructionsPart}`;
    });
  }

  private static logEnd(
    id: string,
    method: string,
    modelKey: string,
    startTime: number,
    usage: TokenUsage,
    fb?: FallbackAttempt,
    execution?: StepExecution,
  ): void {
    const duration = Date.now() - startTime;
    // decide 适配器自己决定 cost（实报或价表估算）；没给就是没有，这里不再按价表补算。
    const billing = execution && resolveStepsBillingAndTiers(usage, execution);
    const inputTokens = billing ? billing.knownInputTokens : (usage.inputTokens ?? usage.promptTokens ?? 0);
    const outputTokens = billing ? billing.knownOutputTokens : (usage.outputTokens ?? usage.completionTokens ?? 0);
    const totalTokens = inputTokens + outputTokens;
    let tokensPart = `tokens=${totalTokens || '-'} (in=${inputTokens}, out=${outputTokens})`;
    if (billing && billing.knownUsageSteps < billing.totalSteps) {
      tokensPart =
        billing.knownUsageSteps > 0
          ? `tokens=unknown (known=${totalTokens}, in=${inputTokens}, out=${outputTokens}, ${billing.knownUsageSteps}/${billing.totalSteps} steps)`
          : 'tokens=unknown (in=?, out=?)';
    }
    let costStr: string;
    if (billing) {
      costStr = formatCostLogPart(billing.costSummary);
    } else {
      const cost = method === 'decide' ? (usage.cost ?? null) : getCostFromUsage(usage, modelKey);
      // 标注来源：reported=provider 实际扣费额，est=MODEL_PRICING 标价估算（可能过期/档位不符）
      const costSource = usage.costSource === 'estimated' || usage.cost === undefined ? 'est' : 'reported';
      costStr = cost !== null ? `, cost=$${cost.toFixed(6)}(${costSource})` : '';
    }
    const fbPart = fb && fb.total > 1 ? `, attempt=${fb.attempt}/${fb.total}` : '';
    // 缓存命中此前只能从 cost 的数量级反推：同样输入量、成本差一个量级。直接报出来，
    // 因为提示布局改动（静态在前、时钟只出现一次）的收益就体现在这个比例上。
    const cacheRead = usage.inputTokenDetails?.cacheReadTokens ?? 0;
    const cacheWrite = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
    const cachePart = inputTokens > 0 ? `, cache=${cacheRead}r/${cacheWrite}w of ${inputTokens}` : '';
    const trafficType = billing ? billing.trafficType : extractTrafficType(usage);
    const tierParts = (
      [
        ['vertexTier', billing?.vertexTier],
        ['vertexRequestType', billing?.vertexRequestType],
        ['bedrockServiceTier', billing?.bedrockServiceTier],
        ['googleServiceTier', billing?.requestedGoogleTier],
        ['actualServiceTier', billing?.actualGoogleTier],
      ] as const
    )
      .map(([label, value]) => (value ? `, ${label}=${value}` : ''))
      .join('');
    const trafficPart = trafficType ? `, trafficType=${trafficType}` : '';
    LLM.logger
      .info`[LLM:end] id=${id}, method=${method}, model=${modelKey}${tierParts}, duration=${duration}ms, ${tokensPart}${cachePart}${costStr}${fbPart}${trafficPart}`;

    // 请求了非 standard tier 但实际按别的档路由：不报错，只把请求与回报并排暴露出来。
    for (const miss of billing?.notHonored ?? []) {
      const expectedPart = miss.expected ? `, expected=${miss.expected}` : '';
      LLM.logger
        .warning`[LLM:tier-not-honored] id=${id}, model=${miss.modelKey}, step=${miss.stepNumber}, requested=${miss.requested}${expectedPart}, actual=${miss.actual}`;
    }
  }

  private static logTTFT(id: string, startTime: number): void {
    const ttft = Date.now() - startTime;
    LLM.logger.debug`[LLM:ttft] id=${id}, ttft=${ttft}ms`;
  }

  /**
   * 统一错误处理：NestJS logger + Sentry
   *
   * AI SDK 默认 onError 会裸 console.error(error)，被 Sentry console integration
   * 拦截后变成 [object Object]。这里统一收归，确保：
   * 1. NestJS logger → Loki 可查
   * 2. Sentry.captureException → 结构化上报，附带 id/method/model 上下文
   */
  private static logError(
    id: string,
    method: string,
    modelKey: string,
    error: unknown,
    fallbackDiagnostics?: SanitizedApiErrorDiagnostics,
  ): void {
    const errorDesc = describeError(error);
    const diagnostics = extractSanitizedApiErrorDiagnostics(error) ?? fallbackDiagnostics;
    const diagPart = formatApiErrorDiagnostics(diagnostics);
    LLM.logger.error`[LLM:error] id=${id}, method=${method}, model=${modelKey}${diagPart} error=${errorDesc}`;

    logNoObjectShape(id, modelKey, error);

    const sentryProjection = projectLlmDiagnosticsForSentry({ id, method, model: modelKey }, diagnostics);
    Sentry.withScope((scope) => {
      const userId = RequestContext.get<string>('userId');
      if (userId) scope.setUser({ id: userId });
      for (const [key, value] of Object.entries(sentryProjection.tags)) {
        scope.setTag(key, value);
      }
      scope.setContext('llm', sentryProjection.context);
      Sentry.captureException(error instanceof Error ? error : new Error(errorDesc));
    });
  }

  /**
   * 流式错误事件（非终态）。
   *
   * `onErrorResult` 是 caller onError 回调透传回 AI SDK 的返回值 —— 记录它是为了让
   * 「retry 指令确实被交回 SDK」这件事在生产可观测；`streamRetries` 未配置时 SDK 会
   * 静默忽略该指令，这里显式告警，避免又一个「注册了但没进管线」。
   */
  private static logErrorEvent(
    id: string,
    method: string,
    modelKey: string,
    error: unknown,
    onErrorResult?: StreamOnErrorResult,
    streamRetries?: number,
    preExtractedDiagnostics?: SanitizedApiErrorDiagnostics,
  ): void {
    // onErrorResult 原值直出，不经任何判断 —— 判断写错会让日志本身骗人
    const errorDesc = describeError(error);
    const diagPart = formatApiErrorDiagnostics(preExtractedDiagnostics ?? extractSanitizedApiErrorDiagnostics(error));
    LLM.logger
      .warning`[LLM:error-event] id=${id}, method=${method}, model=${modelKey}${diagPart}, onErrorResult=${onErrorResult}, error=${errorDesc}`;
    if (isStreamRetryRequested(onErrorResult) && streamRetries === undefined) {
      LLM.logger
        .warning`[LLM:retry-ignored] id=${id}, method=${method}, model=${modelKey} — onError returned {retry:true} but ai.streamRetries is unset, the AI SDK will ignore it`;
    }
  }

  private static toResult<T>(promise: Promise<T>, modelSpec: LLMModelKey | LLMModelSpec): ResultAsync<T, OopsError> {
    return ResultAsync.fromPromise(promise, (error: unknown) => LLM.classifyError(error, modelSpec));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Generation Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * 结构化对象生成（Promise 版，throws on error）
   *
   * Internal throwing implementation used by the Result boundary adapter.
   * @see neverthrow-result-pattern skill
   */
  private static async generateObjectCore<
    T,
    TOOLS extends ToolSet = ToolSet,
    RUNTIME_CONTEXT extends Context = Context,
  >(params: GenerateObjectParams<T, TOOLS, RUNTIME_CONTEXT>): Promise<GenerateObjectResult<T>> {
    const {
      model: modelSpec,
      id,
      schema,
      instructions,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry: callerTelemetry,
      ai,
    } = params;

    const resolvedInstructions = resolveInstructionsText(instructions, messages, id);
    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);
    const telemetry = callerTelemetry ?? ai?.telemetry ?? DEFAULT_TELEMETRY;

    // Mirror generateTextCore: fallback only retries a whole call after 404 while nothing has been done yet.
    let nothingDone = true;
    const execute = async (modelKey: LLMModelKey, fb: FallbackAttempt) => {
      let actualModel = modelKey;
      const tracker = createStepTracker();
      const startTime = Date.now();
      // Per-key policy from original intent (not primary's already-fallback'd thinking)
      const effectiveThinking = resolveThinkingForModel(modelKey, spec.requestedThinking).thinking;
      LLM.logStart(id, 'generateObject', modelKey, effectiveThinking, fb, spec.vertex?.tier, spec.vertex?.requestType);
      LLM.logInputSummary(id, schema, messages, resolvedInstructions);
      LLM.captureRequest(id, 'generateObject', modelKey, schema, messages, resolvedInstructions);

      const languageModel = createLanguageModel(modelKey);
      const provider = getProvider(modelKey);
      const providerOptions = buildProviderOptions(
        provider,
        effectiveThinking,
        modelKey,
        openrouterOptions,
        spec.bedrock,
        provider === 'google' ? spec.google : undefined,
      );
      const tierHeaders = resolveAttemptTierHeaders(modelKey, spec.vertex);
      const headers = mergeHeaders(ai?.headers, tierHeaders);
      const aiOptions = resolveLLMAIOptions<TOOLS, RUNTIME_CONTEXT, LLMGenerateTextAIOptions<TOOLS, RUNTIME_CONTEXT>>(
        ai,
        {
          id,
          method: 'generateObject',
          modelSpec: modelKey,
          attemptHeaders: headers,
          onStepSelected: (stepNumber, selection, named) => {
            tracker.select(stepNumber, selection);
            actualModel = selection?.modelKey ?? modelKey;
            if (named) nothingDone = false;
          },
          thinking: effectiveThinking,
          openrouter: openrouterOptions,
          bedrock: spec.bedrock,
          google: provider === 'google' ? spec.google : undefined,
          defaultProviderOptions: providerOptions,
          initialInstructions: instructions,
        },
      );

      // Mirror generateTextCore: refuse forced tool choice before the network on models that reject it.
      const requestedToolChoice = aiOptions?.toolChoice;
      if (
        requestedToolChoice !== undefined &&
        (requestedToolChoice === 'required' || typeof requestedToolChoice === 'object') &&
        !supportsForcedToolChoice(modelKey)
      ) {
        const refused = Oops.Panic.AIToolChoiceUnsupported(
          modelKey,
          typeof requestedToolChoice === 'string' ? requestedToolChoice : `tool:${requestedToolChoice.toolName}`,
        );
        throw refused;
      }

      const { signal, cleanup } = createManagedSignal(spec.timeout, abortSignal ?? aiOptions?.abortSignal);
      const runtimeContext = mergeProvenanceRuntimeContext<RUNTIME_CONTEXT>(aiOptions?.runtimeContext);

      const output = Output.object({ schema });
      try {
        const result = await generateText<TOOLS, RUNTIME_CONTEXT, typeof output>({
          ...(aiOptions ?? {}),
          onStepEnd: async (step) => {
            nothingDone = false;
            // The SDK's own order; without it, setting onStepEnd here would silence a caller that uses the older name
            // oxlint-disable-next-line typescript/no-deprecated -- callers may still use it
            await (aiOptions?.onStepEnd ?? aiOptions?.onStepFinish)?.(step);
          },
          model: languageModel,
          output,
          instructions: cachedInstructions(modelKey, resolvedInstructions),
          prompt: undefined,
          messages,
          // Omit top-level providerOptions when prepareStep is present so AI SDK does not deep-merge stale keys across steps.
          providerOptions: aiOptions?.prepareStep ? undefined : providerOptions,
          headers,
          ...(temperature !== undefined ? { temperature } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          maxRetries: spec.maxRetries,
          abortSignal: signal,
          telemetry: withProvenanceTelemetry(telemetry),
          ...(runtimeContext !== undefined ? { runtimeContext } : {}),
          allowSystemInMessages: allowsSystemInMessages(modelKey),
        } as Parameters<typeof generateText<TOOLS, RUNTIME_CONTEXT, typeof output>>[0]);

        cleanup();
        LLM.logEnd(id, 'generateObject', actualModel, startTime, withProviderUsage(result.usage, result.steps), fb, {
          steps: result.steps,
          defaultSelection: executedStepSelection(modelKey, spec.bedrock, spec.google, headers),
          stepSelections: tracker.selections,
        });

        return {
          model: actualModel,
          object: result.output,
          usage: withProviderUsage(result.usage, result.steps),
        };
      } catch (error) {
        cleanup();
        const classified = LLM.classifyError(error, modelKey);
        throw classified;
      }
    };
    return withFallback(
      id,
      'generateObject',
      spec,
      execute,
      (modelKey, error) => {
        LLM.logError(id, 'generateObject', modelKey, error);
      },
      (error) => isRetryableError(error) && (nothingDone || !isModelNotServed(error)),
    );
  }

  /**
   * generateObject 的 Result 包装版
   *
   * 返回 ResultAsync<T, OopsError>，调用方可 `.unwrapOr(fallback)` 降级。
   * 错误自动分类为 Oops 业务异常（rate limit / API error / object generation failed）。
   *
   * @example
   * ```typescript
   * const result = await LLM.safeGenerateObject({ ... })
   *   .orTee(e => logger.warn(e.getInternalDetails()));
   * return result.unwrapOr(fallback);
   * ```
   */
  static safeGenerateObject<T, TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: GenerateObjectParams<T, TOOLS, RUNTIME_CONTEXT>,
  ): ResultAsync<GenerateObjectResult<T>, OopsError> {
    return LLM.toResult(LLM.generateObjectCore(params), params.model);
  }

  /**
   * 结构化对象生成（边界适配层）
   *
   * 这是受支持的 Promise/throw 边界。内部编排应使用 `safeGenerateObject`；
   * 需要 Promise 契约的框架边界可使用本方法，将 Err(OopsError) 转为 throw。
   */
  static async generateObject<T, TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: GenerateObjectParams<T, TOOLS, RUNTIME_CONTEXT>,
  ): Promise<GenerateObjectResult<T>> {
    return (await LLM.safeGenerateObject(params)).match(
      (value) => value,
      (error) => {
        throw error;
      },
    );
  }

  /**
   * generateObjectViaTool 的 Result 包装版
   */
  static safeGenerateObjectViaTool<T>(
    params: BaseObjectParams<T> & { toolName?: string; toolDescription?: string; parallelToolCalls?: boolean },
  ): ResultAsync<GenerateObjectResult<T>, OopsError> {
    return LLM.toResult(LLM.generateObjectViaToolCore(params), params.model);
  }

  /**
   * 通过 Tool Calling 生成结构化对象（边界适配层）
   *
   * 这是受支持的 Promise/throw 边界。内部编排应使用 `safeGenerateObjectViaTool`；
   * 需要 Promise 契约的框架边界可使用本方法，将 Err(OopsError) 转为 throw。
   */
  static async generateObjectViaTool<T>(
    params: BaseObjectParams<T> & {
      toolName?: string;
      toolDescription?: string;
      parallelToolCalls?: boolean;
    },
  ): Promise<GenerateObjectResult<T>> {
    return (await LLM.safeGenerateObjectViaTool(params)).match(
      (value) => value,
      (error) => {
        throw error;
      },
    );
  }

  /**
   * generateText 的 Result 包装版
   */
  static safeGenerateText<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: GenerateTextParams<TOOLS, RUNTIME_CONTEXT>,
  ): ResultAsync<GenerateTextResult, OopsError> {
    return LLM.toResult(LLM.generateTextCore(params), params.model);
  }

  /**
   * 文本生成（边界适配层）
   *
   * 内部实现统一走 `safeGenerateText`，这里只在边界处将 Err(OopsError) 转为 throw。
   */
  static async generateText<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: GenerateTextParams<TOOLS, RUNTIME_CONTEXT>,
  ): Promise<GenerateTextResult> {
    return (await LLM.safeGenerateText(params)).match(
      (value) => value,
      (error) => {
        throw error;
      },
    );
  }

  /**
   * 将 unknown 错误分类为 OopsError
   *
   * AI SDK 错误 → 结构化业务异常：
   * - APICallError 429 → Oops.Block.AIModelRateLimited
   * - APICallError other → Oops.Panic.AIModelError
   * - NoObjectGeneratedError → Oops.Panic.AIObjectGenerationFailed
   * - Timeout → Oops.Panic.AIModelError
   * - 其他 → Oops.Panic.ExternalService
   */
  static classifyError(error: unknown, modelSpec: LLMModelKey | LLMModelSpec): OopsError {
    const model = modelSpec.split('?').at(0) ?? 'unknown';

    if (error instanceof Oops || error instanceof Oops.Block || error instanceof Oops.Panic) {
      return error;
    }

    if (!(error instanceof Error)) {
      return Oops.Panic.ExternalService(model, `Non-Error thrown: ${String(error)}`, { cause: error });
    }

    // Timeout
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return Oops.Panic.AIModelError(model, `Timeout: ${error.message}`, { cause: error });
    }

    // API 调用错误（网络、限流、服务端）
    if (APICallError.isInstance(error)) {
      if (error.statusCode === 429) {
        return Oops.Block.AIModelRateLimited(model, { cause: error });
      }
      return Oops.Panic.AIModelError(model, error.message, { cause: error });
    }

    // 结构化输出生成失败（调用成功但输出不可用）
    if (NoObjectGeneratedError.isInstance(error)) {
      // The SDK's FinishReason must stay a subset of AIObjectFailureReason; a new SDK reason fails here.
      return Oops.Panic.AIObjectGenerationFailed(model, error.finishReason ?? 'unknown', { cause: error });
    }

    // Fallback
    return Oops.Panic.ExternalService(model, error.message, { cause: error });
  }

  /**
   * 文本生成
   *
   * @example
   * ```typescript
   * const { text } = await LLM.generateText({
   *   id: 'example-text',
   *   model: 'openrouter:grok-4.3',
   *   instructions: statelessInstructions({ id: 'example-text', text: 'You are helpful.' }),
   *   messages: [{ role: 'user', content: 'Hello' }],
   * });
   * ```
   */
  private static async generateTextCore<TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: GenerateTextParams<TOOLS, RUNTIME_CONTEXT>,
  ): Promise<GenerateTextResult> {
    const {
      model: modelSpec,
      id,
      instructions,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry: callerTelemetry,
      ai,
      modelIdSuffix,
    } = params;

    const resolvedInstructions = resolveInstructionsText(instructions, messages, id);
    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);
    const telemetry = callerTelemetry ?? ai?.telemetry ?? DEFAULT_TELEMETRY;

    // The fallback runs the whole call again. After a 404 that is right only while nothing has been done: a finished step may
    // have run tools, and a step that names its own model would name the same one again.
    // It holds for the whole call: switching the model does not undo what an earlier model did.
    let nothingDone = true;
    const execute = async (modelKey: LLMModelKey, fb: FallbackAttempt) => {
      let actualModel = modelKey;
      const tracker = createStepTracker();
      const startTime = Date.now();
      const effectiveThinking = resolveThinkingForModel(modelKey, spec.requestedThinking).thinking;
      LLM.logStart(id, 'generateText', modelKey, effectiveThinking, fb, spec.vertex?.tier, spec.vertex?.requestType);

      const languageModel = createLanguageModelForCall(modelKey, modelIdSuffix);
      const provider = getProvider(modelKey);
      const providerOptions = buildProviderOptions(
        provider,
        effectiveThinking,
        modelKey,
        openrouterOptions,
        spec.bedrock,
        provider === 'google' ? spec.google : undefined,
      );
      const tierHeaders = resolveAttemptTierHeaders(modelKey, spec.vertex);
      const headers = mergeHeaders(ai?.headers, tierHeaders);
      const aiOptions = resolveLLMAIOptions<TOOLS, RUNTIME_CONTEXT, LLMGenerateTextAIOptions<TOOLS, RUNTIME_CONTEXT>>(
        ai,
        {
          id,
          method: 'generateText',
          modelSpec: modelKey,
          attemptHeaders: headers,
          onStepSelected: (stepNumber, selection, named) => {
            tracker.select(stepNumber, selection);
            actualModel = selection?.modelKey ?? modelKey;
            if (named) nothingDone = false;
          },
          modelIdSuffix,
          thinking: effectiveThinking,
          openrouter: openrouterOptions,
          bedrock: spec.bedrock,
          google: provider === 'google' ? spec.google : undefined,
          defaultProviderOptions: providerOptions,
          initialInstructions: instructions,
        },
      );

      // A forced tool choice on a model that rejects it can only fail at the provider. Refuse before the request, naming
      // the model and the rule; the caller's toolChoice is never rewritten (supportsForcedToolChoice, model.types.ts).
      const requestedToolChoice = aiOptions?.toolChoice;
      if (
        requestedToolChoice !== undefined &&
        (requestedToolChoice === 'required' || typeof requestedToolChoice === 'object') &&
        !supportsForcedToolChoice(modelKey)
      ) {
        const refused = Oops.Panic.AIToolChoiceUnsupported(
          modelKey,
          typeof requestedToolChoice === 'string' ? requestedToolChoice : `tool:${requestedToolChoice.toolName}`,
        );
        throw refused;
      }

      const { signal, cleanup } = createManagedSignal(spec.timeout, abortSignal ?? aiOptions?.abortSignal);
      const runtimeContext = mergeProvenanceRuntimeContext<RUNTIME_CONTEXT>(aiOptions?.runtimeContext);

      try {
        const result = await generateText({
          ...(aiOptions ?? {}),
          onStepEnd: async (step) => {
            nothingDone = false;
            // The SDK's own order; without it, setting onStepEnd here would silence a caller that uses the older name
            // oxlint-disable-next-line typescript/no-deprecated -- callers may still use it
            await (aiOptions?.onStepEnd ?? aiOptions?.onStepFinish)?.(step);
          },
          model: languageModel,
          instructions: cachedInstructions(modelKey, resolvedInstructions),
          prompt: undefined,
          messages,
          providerOptions: aiOptions?.prepareStep ? undefined : providerOptions,
          headers,
          ...(temperature !== undefined ? { temperature } : {}),
          ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
          maxRetries: spec.maxRetries,
          abortSignal: signal,
          telemetry: withProvenanceTelemetry(telemetry),
          ...(runtimeContext !== undefined ? { runtimeContext } : {}),
          allowSystemInMessages: allowsSystemInMessages(modelKey),
        });

        cleanup();

        const sourcesCount = result.sources.length;
        if (sourcesCount > 0) {
          LLM.logger.debug`[LLM:sources] id=${id}, sources=${sourcesCount}`;
        }

        LLM.logEnd(id, 'generateText', actualModel, startTime, withProviderUsage(result.usage, result.steps), fb, {
          steps: result.steps,
          defaultSelection: executedStepSelection(modelKey, spec.bedrock, spec.google, headers),
          stepSelections: tracker.selections,
        });

        return {
          model: actualModel,
          text: result.text,
          usage: withProviderUsage(result.usage, result.steps),
          sources: extractWebSources(result.sources),
        };
      } catch (error) {
        cleanup();
        const classified = LLM.classifyError(error, modelKey);
        throw classified;
      }
    };
    return withFallback(
      id,
      'generateText',
      spec,
      execute,
      (modelKey, error) => {
        LLM.logError(id, 'generateText', modelKey, error);
      },
      (error) => isRetryableError(error) && (nothingDone || !isModelNotServed(error)),
    );
  }

  /**
   * 流式结构化对象生成
   *
   * 对白名单模型（当前仅 Kimi）应用 extractJsonMiddleware，其他模型保持原始逻辑。
   * 见 MODELS_NEEDING_EXTRACT_JSON。
   *
   * @example
   * ```typescript
   * const stream = LLM.streamObject({
   *   id: 'example-stream-object',
   *   model: 'openrouter:grok-4.3',
   *   schema: MySchema,
   *   instructions: statelessInstructions({ id: 'example-stream-object', text: 'Extract schema.' }),
   *   messages,
   * });
   *
   * for await (const chunk of stream.partialObjectStream) {
   *   console.log(chunk);
   * }
   * ```
   */
  static streamObject<T, TOOLS extends ToolSet = ToolSet, RUNTIME_CONTEXT extends Context = Context>(
    params: StreamObjectParams<T, TOOLS, RUNTIME_CONTEXT>,
  ): LLMStreamTextResult<TOOLS, RUNTIME_CONTEXT, ReturnType<typeof Output.object<T>>> {
    const startTime = Date.now();
    const {
      model: modelSpec,
      id,
      schema,
      instructions,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry: callerTelemetry,
      ai,
    } = params;

    const resolvedInstructions = resolveInstructionsText(instructions, messages, id);
    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);
    const { key: modelKey } = spec;
    const provider = getProvider(modelKey);
    const providerOptions = buildProviderOptions(
      provider,
      spec.thinking,
      modelKey,
      openrouterOptions,
      spec.bedrock,
      provider === 'google' ? spec.google : undefined,
    );
    const tracker = createStepTracker();
    const streamSetup = createStreamingFallbackSetup({
      id,
      method: 'streamObject',
      spec,
      openrouterOptions,
      callerHeaders: ai?.headers,
      extractJson: true,
      onStepCommit: (selection) => {
        tracker.commitCandidate(selection);
      },
    });
    const aiOptions = resolveLLMAIOptions<TOOLS, RUNTIME_CONTEXT, LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>>(ai, {
      id,
      method: 'streamObject',
      modelSpec: modelKey,
      attemptHeaders: streamSetup.headers,
      onStepSelected: (stepNumber, selection) => {
        tracker.select(stepNumber, selection);
      },
      thinking: spec.thinking,
      openrouter: openrouterOptions,
      bedrock: spec.bedrock,
      google: provider === 'google' ? spec.google : undefined,
      defaultProviderOptions: providerOptions,
      extractJson: true,
      initialInstructions: instructions,
    });
    const telemetry: TelemetryOptions<RUNTIME_CONTEXT, TOOLS> =
      callerTelemetry ?? aiOptions?.telemetry ?? DEFAULT_TELEMETRY;
    LLM.logStart(
      id,
      'streamObject',
      modelKey,
      spec.thinking,
      streamSetup.getAttempt(),
      spec.vertex?.tier,
      spec.vertex?.requestType,
    );
    LLM.logInputSummary(id, schema, messages, resolvedInstructions);
    LLM.captureRequest(id, 'streamObject', modelKey, schema, messages, resolvedInstructions);

    const model = streamSetup.model;

    const managed = createManagedSignal(spec.timeout, abortSignal ?? aiOptions?.abortSignal);

    let ttftLogged = false;

    type StreamOnErrorEvent = Parameters<NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>['onError']>>[0];
    type StreamOnChunkEvent = Parameters<NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>['onChunk']>>[0];
    type StreamOnEndEvent = Parameters<NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>['onEnd']>>[0];
    type StreamOnAbortEvent = Parameters<NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT>['onAbort']>>[0];

    // spread 前剥离 caller 的原始生命周期回调，统一在下方组合为单一 handler，
    // 终态清理和日志只执行一次，SDK 的原始中止通知可能在终态之后才送达。
    const {
      onEnd: callerOnEnd,
      onError: callerOnError,
      onChunk: callerOnChunk,
      onAbort: callerOnAbort,
      onStepStart: callerOnStepStart,
      // oxlint-disable-next-line typescript/no-deprecated -- callers may still use it
      experimental_onStepStart: callerExperimentalOnStepStart,
      ...restAiOptions
    } = aiOptions ?? {};

    const resolveActualModelKey = () => tracker.lastModelKey() ?? streamSetup.getActiveModelKey();

    const lifecycle = createStreamLifecycle<
      StreamOnErrorEvent,
      StreamOnEndEvent,
      StreamOnAbortEvent,
      StreamOnErrorResult,
      SanitizedApiErrorDiagnostics
    >(
      {
        onError: callerOnError,
        onEnd: callerOnEnd,
        onAbort: callerOnAbort,
      },
      {
        ...managed,
        extractErrorDiagnostics: (event) => extractSanitizedApiErrorDiagnostics(event.error),
        logErrorEvent: (event, result, diagnostics) => {
          LLM.logErrorEvent(
            id,
            'streamObject',
            resolveActualModelKey(),
            event.error,
            result,
            aiOptions?.streamRetries,
            diagnostics,
          );
        },
        logSuccess: (event) => {
          LLM.logEnd(
            id,
            'streamObject',
            resolveActualModelKey(),
            startTime,
            withProviderUsage(event.usage, event.steps),
            streamSetup.getAttempt(),
            {
              steps: event.steps,
              defaultSelection: streamSetup.getActiveSelection(),
              stepSelections: tracker.selections,
            },
          );
        },
        logAbort: () => {
          LLM.logger
            .info`[LLM:abort] id=${id}, method=streamObject, model=${resolveActualModelKey()}, duration=${Date.now() - startTime}ms`;
        },
        logFailure: (error, lastErrorDiagnostics) => {
          LLM.logError(id, 'streamObject', resolveActualModelKey(), error, lastErrorDiagnostics);
        },
      },
    );

    const output = Output.object({ schema });
    const streamRequest = {
      ...restAiOptions,
      model,
      output,
      instructions: cachedInstructions(modelKey, resolvedInstructions),
      prompt: undefined,
      messages,
      providerOptions: aiOptions?.prepareStep ? undefined : providerOptions,
      headers: streamSetup.headers,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      maxRetries: streamSetup.maxRetries,
      abortSignal: managed.signal,
      telemetry: withProvenanceTelemetry(telemetry),
      runtimeContext: mergeProvenanceRuntimeContext<RUNTIME_CONTEXT>(aiOptions?.runtimeContext),
      allowSystemInMessages: allowsSystemInMessages(modelKey),
      onError: lifecycle.onError,
      onStepStart: async (event: Parameters<NonNullable<typeof callerOnStepStart>>[0]) => {
        tracker.beginStep(event.stepNumber);
        // The SDK's own order: the current name wins over the older one
        await (callerOnStepStart ?? callerExperimentalOnStepStart)?.(event);
      },
      onChunk: async (event: StreamOnChunkEvent) => {
        await callerOnChunk?.(event);
        if (!ttftLogged) {
          LLM.logTTFT(id, startTime);
          ttftLogged = true;
        }
      },
      onAbort: lifecycle.onAbort,
      onEnd: lifecycle.onEnd,
      experimental_lowMemory: false,
    } as FullStreamTextRequest<TOOLS, RUNTIME_CONTEXT, typeof output>;

    try {
      const result = streamText<TOOLS, RUNTIME_CONTEXT, typeof output>(streamRequest);
      observeStreamFailure(result.usage, (error) => {
        lifecycle.fail(error);
      });
      return result;
    } catch (error) {
      lifecycle.fail(error);
      throw error;
    }
  }

  /**
   * 流式文本生成
   *
   * @example
   * ```typescript
   * const stream = LLM.streamText({
   *   id: 'example-stream-text',
   *   model: 'openrouter:grok-4.3',
   *   instructions: statelessInstructions({ id: 'example-stream-text', text: 'You are helpful.' }),
   *   messages,
   * });
   *
   * for await (const chunk of stream.textStream) {
   *   process.stdout.write(chunk);
   * }
   * ```
   */
  static streamText<
    TOOLS extends ToolSet = ToolSet,
    RUNTIME_CONTEXT extends Context = Context,
    OUTPUT extends Output.Output = Output.Output<string, string, never>,
  >(params: StreamTextParams<TOOLS, RUNTIME_CONTEXT, OUTPUT>): LLMStreamTextResult<TOOLS, RUNTIME_CONTEXT, OUTPUT> {
    const startTime = Date.now();
    const {
      model: modelSpec,
      id,
      instructions,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry: callerTelemetry,
      output,
      ai,
    } = params;

    const resolvedInstructions = resolveInstructionsText(instructions, messages, id);
    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);
    const { key: modelKey } = spec;
    const provider = getProvider(modelKey);
    const providerOptions = buildProviderOptions(
      provider,
      spec.thinking,
      modelKey,
      openrouterOptions,
      spec.bedrock,
      provider === 'google' ? spec.google : undefined,
    );
    const tracker = createStepTracker();
    const streamSetup = createStreamingFallbackSetup({
      id,
      method: 'streamText',
      spec,
      openrouterOptions,
      callerHeaders: ai?.headers,
      onStepCommit: (selection) => {
        tracker.commitCandidate(selection);
      },
    });
    const aiOptions = resolveLLMAIOptions<
      TOOLS,
      RUNTIME_CONTEXT,
      LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>
    >(ai, {
      id,
      method: 'streamText',
      modelSpec: modelKey,
      attemptHeaders: streamSetup.headers,
      onStepSelected: (stepNumber, selection) => {
        tracker.select(stepNumber, selection);
      },
      thinking: spec.thinking,
      openrouter: openrouterOptions,
      bedrock: spec.bedrock,
      google: provider === 'google' ? spec.google : undefined,
      defaultProviderOptions: providerOptions,
      initialInstructions: instructions,
    });
    const telemetry: TelemetryOptions<RUNTIME_CONTEXT, TOOLS> =
      callerTelemetry ?? aiOptions?.telemetry ?? DEFAULT_TELEMETRY;
    LLM.logStart(
      id,
      'streamText',
      modelKey,
      spec.thinking,
      streamSetup.getAttempt(),
      spec.vertex?.tier,
      spec.vertex?.requestType,
    );

    const languageModel = streamSetup.model;
    const managed = createManagedSignal(spec.timeout, abortSignal ?? aiOptions?.abortSignal);

    let ttftLogged = false;

    type StreamOnErrorEvent = Parameters<
      NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>['onError']>
    >[0];
    type StreamOnChunkEvent = Parameters<
      NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>['onChunk']>
    >[0];
    type StreamOnEndEvent = Parameters<NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>['onEnd']>>[0];
    type StreamOnAbortEvent = Parameters<
      NonNullable<LLMStreamTextAIOptions<TOOLS, RUNTIME_CONTEXT, OUTPUT>['onAbort']>
    >[0];

    const {
      onEnd: callerOnEnd,
      onError: callerOnError,
      onChunk: callerOnChunk,
      onAbort: callerOnAbort,
      onStepStart: callerOnStepStart,
      // oxlint-disable-next-line typescript/no-deprecated -- callers may still use it
      experimental_onStepStart: callerExperimentalOnStepStart,
      ...restAiOptions
    } = aiOptions ?? {};

    const resolveActualModelKey = () => tracker.lastModelKey() ?? streamSetup.getActiveModelKey();

    const lifecycle = createStreamLifecycle<
      StreamOnErrorEvent,
      StreamOnEndEvent,
      StreamOnAbortEvent,
      StreamOnErrorResult,
      SanitizedApiErrorDiagnostics
    >(
      {
        onError: callerOnError,
        onEnd: callerOnEnd,
        onAbort: callerOnAbort,
      },
      {
        ...managed,
        extractErrorDiagnostics: (event) => extractSanitizedApiErrorDiagnostics(event.error),
        logErrorEvent: (event, result, diagnostics) => {
          LLM.logErrorEvent(
            id,
            'streamText',
            resolveActualModelKey(),
            event.error,
            result,
            aiOptions?.streamRetries,
            diagnostics,
          );
        },
        logSuccess: (event) => {
          LLM.logEnd(
            id,
            'streamText',
            resolveActualModelKey(),
            startTime,
            withProviderUsage(event.usage, event.steps),
            streamSetup.getAttempt(),
            {
              steps: event.steps,
              defaultSelection: streamSetup.getActiveSelection(),
              stepSelections: tracker.selections,
            },
          );
        },
        logAbort: () => {
          LLM.logger
            .info`[LLM:abort] id=${id}, method=streamText, model=${resolveActualModelKey()}, duration=${Date.now() - startTime}ms`;
        },
        logFailure: (error, lastErrorDiagnostics) => {
          LLM.logError(id, 'streamText', resolveActualModelKey(), error, lastErrorDiagnostics);
        },
      },
    );

    const streamRequest: FullStreamTextRequest<TOOLS, RUNTIME_CONTEXT, OUTPUT> = {
      ...restAiOptions,
      model: languageModel,
      instructions: cachedInstructions(modelKey, resolvedInstructions),
      prompt: undefined,
      messages,
      providerOptions: aiOptions?.prepareStep ? undefined : providerOptions,
      headers: streamSetup.headers,
      ...(output !== undefined ? { output } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      maxRetries: streamSetup.maxRetries,
      abortSignal: managed.signal,
      telemetry: withProvenanceTelemetry(telemetry),
      runtimeContext: mergeProvenanceRuntimeContext<RUNTIME_CONTEXT>(aiOptions?.runtimeContext),
      allowSystemInMessages: allowsSystemInMessages(modelKey),
      onError: lifecycle.onError,
      onStepStart: async (event: Parameters<NonNullable<typeof callerOnStepStart>>[0]) => {
        tracker.beginStep(event.stepNumber);
        // The SDK's own order: the current name wins over the older one
        await (callerOnStepStart ?? callerExperimentalOnStepStart)?.(event);
      },
      onChunk: async (event: StreamOnChunkEvent) => {
        await callerOnChunk?.(event);
        if (!ttftLogged) {
          LLM.logTTFT(id, startTime);
          ttftLogged = true;
        }
      },
      onAbort: lifecycle.onAbort,
      onEnd: lifecycle.onEnd,
      experimental_lowMemory: false,
    };

    try {
      const result = streamText<TOOLS, RUNTIME_CONTEXT, OUTPUT>(streamRequest);
      observeStreamFailure(result.usage, (error) => {
        lifecycle.fail(error);
      });
      return result;
    } catch (error) {
      lifecycle.fail(error);
      throw error;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Tool Calling 模式
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * 通过 Tool Calling 生成结构化对象（Promise 版，throws on error）
   *
   * Internal throwing implementation used by the Result boundary adapter.
   */
  private static async generateObjectViaToolCore<T>(
    params: BaseObjectParams<T> & {
      /** Tool 名称 */
      toolName?: string;
      /** Tool 描述（帮助 LLM 理解何时使用） */
      toolDescription?: string;
      /**
       * 是否允许模型并行生成多个 tool call（默认 false）
       *
       * generateObjectViaTool 只定义 1 个 tool、只取第一个结果，
       * 但 Gemini 等模型在 tool calling 模式下会生成数百个重复 tool call。
       * 设为 false 可防止 token 浪费。仅 OpenRouter provider 支持此参数。
       */
      parallelToolCalls?: boolean;
    },
  ): Promise<GenerateObjectResult<T>> {
    const {
      model: modelSpec,
      id,
      schema,
      instructions,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry = DEFAULT_TELEMETRY,
      toolName = 'extract',
      toolDescription = 'Extract structured data from the input',
      parallelToolCalls = true,
    } = params;

    const resolvedInstructions = resolveInstructionsText(instructions, messages, id);
    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);

    const execute = async (modelKey: LLMModelKey, fb: FallbackAttempt) => {
      const startTime = Date.now();
      const effectiveThinking = resolveThinkingForModel(modelKey, spec.requestedThinking).thinking;
      LLM.logStart(
        id,
        'generateObjectViaTool',
        modelKey,
        effectiveThinking,
        fb,
        spec.vertex?.tier,
        spec.vertex?.requestType,
      );
      LLM.logInputSummary(id, schema, messages, resolvedInstructions);
      LLM.captureRequest(id, 'generateObjectViaTool', modelKey, schema, messages, resolvedInstructions, {
        toolName,
        toolDescription,
      });

      const languageModel = createLanguageModel(modelKey);
      const provider = getProvider(modelKey);
      const baseProviderOptions = buildProviderOptions(
        provider,
        effectiveThinking,
        modelKey,
        openrouterOptions,
        spec.bedrock,
        provider === 'google' ? spec.google : undefined,
      );

      // OpenRouter 支持 parallelToolCalls 参数控制并行 tool call
      const providerOptions =
        provider === 'openrouter'
          ? {
              ...baseProviderOptions,
              openrouter: {
                ...baseProviderOptions.openrouter,
                parallelToolCalls,
              },
            }
          : baseProviderOptions;
      const headers = mergeHeaders(undefined, resolveAttemptTierHeaders(modelKey, spec.vertex));

      // 创建 Tool，将 Schema 作为 inputSchema
      const tools = {
        [toolName]: tool({
          description: toolDescription,
          inputSchema: schema,
        }),
      };

      // 强制使用指定的 Tool。模型不接受强制 tool 时（supportsForcedToolChoice，如 Anthropic 系 + 强制 reasoning）
      // 改发 'auto'（仍只有这一个 tool），并在下面要求确实调用了它；没调用 → no-tool-call，不把文本当对象，不静默重试。
      const forced = supportsForcedToolChoice(modelKey);
      const toolChoice = forced ? { type: 'tool' as const, toolName } : ('auto' as const);

      const { signal, cleanup } = createManagedSignal(spec.timeout, abortSignal);

      try {
        const result = await generateText({
          model: languageModel,
          instructions: cachedInstructions(modelKey, resolvedInstructions),
          messages,
          tools,
          toolChoice,
          providerOptions,
          headers,
          temperature,
          maxOutputTokens,
          maxRetries: spec.maxRetries,
          abortSignal: signal,
          telemetry: withProvenanceTelemetry(telemetry),
          runtimeContext: mergeProvenanceRuntimeContext(),
          allowSystemInMessages: allowsSystemInMessages(modelKey),
        });

        cleanup();
        LLM.logEnd(
          id,
          'generateObjectViaTool',
          modelKey,
          startTime,
          withProviderUsage(result.usage, result.steps),
          fb,
          {
            steps: result.steps,
            defaultSelection: executedStepSelection(modelKey, spec.bedrock, spec.google, headers),
          },
        );

        // 从 toolCalls 中提取结果（只取第一个，忽略可能的重复 tool call）
        const toolCall = result.toolCalls.at(0);
        if (!toolCall || !('input' in toolCall) || (!forced && toolCall.toolName !== toolName)) {
          throw Oops.Panic.AIObjectGenerationFailed(modelKey, 'no-tool-call', {
            cause: new Error(
              forced ? 'No tool call returned from LLM' : `Tool "${toolName}" was not called (toolChoice auto)`,
            ),
          });
        }

        if (!parallelToolCalls && result.toolCalls.length > 1) {
          LLM.logger
            .warning`[LLM:warn] id=${id} generateObjectViaTool returned ${result.toolCalls.length} tool calls (expected 1), using first`;
        }

        // 预处理：部分模型（如 Grok）将嵌套对象序列化为 JSON 字符串
        // 在验证前尝试还原，无法还原的保持原样交给 safeParse 报错
        const rawInput = toolCall.input;
        const preprocessed = coerceStringifiedObjects(rawInput);

        // safeParse 验证：fail fast，不兜底修复
        const parseResult = schema.safeParse(preprocessed);
        if (!parseResult.success) {
          // 完整打印原始 tool call 输出——这是诊断 validation 失败的关键证据
          LLM.logger.warning`[LLM:validation-failed] id=${id} rawInput=${JSON.stringify(rawInput)}`;
          LLM.logger.warning`[LLM:validation-failed] id=${id} preprocessed=${JSON.stringify(preprocessed)}`;

          const issues = parseResult.error.issues
            .slice(0, 5)
            .map((i) => {
              // 从原始输入中提取失败字段的实际值
              let actual: unknown = preprocessed;
              for (const seg of i.path) {
                if (actual != null && typeof actual === 'object') {
                  actual = (actual as Record<string, unknown>)[String(seg)];
                } else {
                  actual = undefined;
                  break;
                }
              }
              const actualStr = actual === undefined ? '' : ` (got ${JSON.stringify(actual)})`;
              return `${i.path.join('.')}: ${i.message}${actualStr}`;
            })
            .join('; ');
          // Diagnostic detail goes to the log; the error message stays the same for every validation failure.
          LLM.logger.warning`[LLM:validation-failed] id=${id} issues=${issues}`;
          throw Oops.Panic.AIObjectGenerationFailed(modelKey, 'validation-failed', { cause: parseResult.error });
        }

        return {
          model: modelKey,
          object: parseResult.data,
          usage: withProviderUsage(result.usage, result.steps),
        };
      } catch (error) {
        cleanup();
        const classified = LLM.classifyError(error, modelKey);
        throw classified;
      }
    };
    return withFallback(id, 'generateObjectViaTool', spec, execute, (modelKey, error) => {
      LLM.logError(id, 'generateObjectViaTool', modelKey, error);
    });
  }

  /**
   * 通过 Tool Calling 流式生成结构化对象（实验性）
   *
   * 与 streamObject 的区别：
   * - streamObject: 使用 Structured Output 模式（Output.object）
   * - streamObjectViaTool: 使用 Tool Calling 模式
   *
   * Tool Calling 模式优势：
   * - 某些模型（如 Gemini 3 Flash）在 Tool Calling 上表现更好
   * - 提供更丰富的流式事件（tool-call-streaming-start, tool-call-delta）
   *
   * @example
   * ```typescript
   * const stream = LLM.streamObjectViaTool({
   *   id: 'example-stream-tool',
   *   model: 'openrouter:gemini-3.7-flash',
   *   schema: MySchema,
   *   instructions: statelessInstructions({ id: 'example-stream-tool', text: 'Analyze user input.' }),
   *   toolName: 'analyze',
   *   toolDescription: '分析用户输入',
   *   messages,
   * });
   *
   * for await (const event of stream) {
   *   if (event.type === 'partial') {
   *     console.log('Partial:', event.object);
   *   } else if (event.type === 'complete') {
   *     console.log('Complete:', event.object);
   *   }
   * }
   * ```
   */
  static streamObjectViaTool<T>(
    params: BaseObjectParams<T> & {
      /** Tool 名称 */
      toolName?: string;
      /** Tool 描述（帮助 LLM 理解何时使用） */
      toolDescription?: string;
    },
  ): AsyncGenerator<ToolStreamEvent<T>> {
    // Synchronous pre-stream validation so forged envelopes or missing per-turn <now fail before opening a stream.
    const resolvedInstructions = resolveInstructionsText(params.instructions, params.messages, params.id);
    return LLM.streamObjectViaToolCore(params, resolvedInstructions);
  }

  private static async *streamObjectViaToolCore<T>(
    params: BaseObjectParams<T> & {
      /** Tool 名称 */
      toolName?: string;
      /** Tool 描述（帮助 LLM 理解何时使用） */
      toolDescription?: string;
    },
    resolvedInstructions: string,
  ): AsyncGenerator<ToolStreamEvent<T>> {
    const startTime = Date.now();
    const {
      model: modelSpec,
      id,
      schema,
      messages,
      thinking: callerThinking = 'none',
      openrouter,
      temperature,
      maxOutputTokens,
      abortSignal,
      timeout: callerTimeout,
      maxRetries: callerMaxRetries,
      telemetry = DEFAULT_TELEMETRY,
      toolName = 'extract',
      toolDescription = 'Extract structured data from the input',
    } = params;

    const spec = resolveSpec(modelSpec, callerThinking, callerMaxRetries, callerTimeout);
    const openrouterOptions = resolveOpenRouterCallOptions(spec.openrouter, openrouter);
    const { key: modelKey } = spec;
    const tracker = createStepTracker();
    const streamSetup = createStreamingFallbackSetup({
      id,
      method: 'streamObjectViaTool',
      spec,
      openrouterOptions,
      callerHeaders: undefined,
      onStepCommit: (selection) => {
        tracker.commitCandidate(selection);
      },
      validateCandidate: (candidateKey) => {
        // 强制使用指定的 Tool。流式没有「事后确认 tool 被调用」的整体点，所以不支持强制 tool 的模型在发请求前直接拒绝
        // （否则只会得到 provider 400）；不改成 'auto'，避免文本回复被静默当成「没有对象」。
        if (!supportsForcedToolChoice(candidateKey)) throw Oops.Panic.AIToolChoiceUnsupported(candidateKey, 'tool');
      },
    });
    LLM.logStart(
      id,
      'streamObjectViaTool',
      modelKey,
      spec.thinking,
      streamSetup.getAttempt(),
      spec.vertex?.tier,
      spec.vertex?.requestType,
    );

    const languageModel = streamSetup.model;
    const provider = getProvider(modelKey);
    const providerOptions = buildProviderOptions(
      provider,
      spec.thinking,
      modelKey,
      openrouterOptions,
      spec.bedrock,
      provider === 'google' ? spec.google : undefined,
    );
    // 创建 Tool，将 Schema 作为 inputSchema
    const tools = {
      [toolName]: tool({
        description: toolDescription,
        inputSchema: schema,
      }),
    };

    const toolChoice = { type: 'tool' as const, toolName };

    const managed = createManagedSignal(spec.timeout, abortSignal);
    const lifecycle = createStreamLifecycle<
      { error: unknown },
      { usage: TokenUsage; steps: readonly CompletedStepRecord[] },
      Record<string, never>,
      undefined,
      SanitizedApiErrorDiagnostics
    >(
      {},
      {
        ...managed,
        extractErrorDiagnostics: (event) => extractSanitizedApiErrorDiagnostics(event.error),
        logErrorEvent: (event, result, diagnostics) => {
          LLM.logErrorEvent(
            id,
            'streamObjectViaTool',
            streamSetup.getActiveModelKey(),
            event.error,
            result,
            undefined,
            diagnostics,
          );
        },
        logSuccess: (event) => {
          LLM.logEnd(
            id,
            'streamObjectViaTool',
            streamSetup.getActiveModelKey(),
            startTime,
            event.usage,
            streamSetup.getAttempt(),
            {
              steps: event.steps,
              defaultSelection: streamSetup.getActiveSelection(),
              stepSelections: tracker.selections,
            },
          );
        },
        logAbort: () => {
          LLM.logger
            .info`[LLM:abort] id=${id}, method=streamObjectViaTool, model=${streamSetup.getActiveModelKey()}, duration=${Date.now() - startTime}ms`;
        },
        logFailure: (error, lastErrorDiagnostics) => {
          LLM.logError(id, 'streamObjectViaTool', streamSetup.getActiveModelKey(), error, lastErrorDiagnostics);
        },
      },
    );

    try {
      const result = streamText({
        model: languageModel,
        instructions: cachedInstructions(modelKey, resolvedInstructions),
        messages,
        tools,
        toolChoice,
        providerOptions,
        headers: streamSetup.headers,
        temperature,
        maxOutputTokens,
        maxRetries: streamSetup.maxRetries,
        abortSignal: managed.signal,
        telemetry: withProvenanceTelemetry(telemetry),
        runtimeContext: mergeProvenanceRuntimeContext(),
        allowSystemInMessages: allowsSystemInMessages(modelKey),
        onError: lifecycle.onError,
        onStepStart: (event) => {
          tracker.beginStep(event.stepNumber);
        },
      });

      let ttftLogged = false;

      // 用于累积 JSON 字符串
      let jsonBuffer = '';
      let lastPartial: Partial<T> | null = null;

      // 遍历 v7 canonical stream 获取 tool-input 相关事件
      for await (const event of result.stream) {
        if (!ttftLogged) {
          LLM.logTTFT(id, startTime);
          ttftLogged = true;
        }

        if (event.type === 'tool-input-start') {
          // Tool input 开始
          jsonBuffer = '';
          yield { type: 'start', toolCallId: event.id };
        } else if (event.type === 'tool-input-delta') {
          // 增量 JSON 参数
          const delta: string = event.delta;
          jsonBuffer += delta;

          // 尝试解析部分 JSON
          const partial = tryParsePartialJson<T>(jsonBuffer);
          if (partial && JSON.stringify(partial) !== JSON.stringify(lastPartial)) {
            lastPartial = partial;
            yield { type: 'partial', object: partial };
          }
        } else if (event.type === 'tool-call') {
          // Tool call 完成，获取完整参数
          yield { type: 'complete', object: event.input as T, toolCallId: event.toolCallId };
        }
      }

      const steps = await result.steps;
      const usage = withProviderUsage(await result.usage, steps);
      await lifecycle.onEnd({ usage, steps });
      yield { type: 'usage', usage };
    } catch (error) {
      lifecycle.fail(error);
      throw error;
    } finally {
      if (lifecycle.getState() === 'pending') await lifecycle.onAbort({});
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Embedding
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * 文本向量化
   *
   * 统一入口，支持 provider:model 格式自动路由。
   *
   * @example
   * ```typescript
   * const vector = await LLM.embedding({
   *   id: 'sculptor-dedup',
   *   model: 'openai:text-embedding-3-small',
   *   text: 'some text',
   * });
   * ```
   */
  static async embedding(params: {
    id: string;
    model: EmbeddingModelKey;
    text: string;
    /** Jina/Gemini task type（LoRA adapter 切换），OpenAI 忽略 */
    task?: EmbeddingTaskType;
    abortSignal?: AbortSignal;
    /** 超时时间（毫秒），默认 60000 */
    timeout?: number;
  }): Promise<{ embedding: number[]; usage: TokenUsage }> {
    const startTime = Date.now();
    const { id, model: modelKey, text, task, abortSignal, timeout } = params;

    if (!text || text.trim().length === 0) {
      throw Oops.Panic.Invariant(`Embedding input text is empty: id=${id} type=${typeof text} length=${text.length}`);
    }

    const taskPart = task ? `, task=${task}` : '';
    LLM.logger
      .debug`[LLM:embedding] id=${id} text="${text.slice(0, 80)}${text.length > 80 ? '...' : ''}" (${text.length} chars)${taskPart}`;
    LLM.logStart(id, 'embedding', modelKey);

    const [provider, modelId] = modelKey.split(':') as [EmbeddingProvider, string];

    switch (provider) {
      case 'openai': {
        // OpenAI 不支持 task type，忽略
        const embeddingModel = getOpenAI().embeddingModel(modelId);
        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          const result = await embed({
            model: embeddingModel,
            value: text,
            abortSignal: signal,
          });
          cleanup();

          const usage: TokenUsage = { inputTokens: result.usage.tokens, outputTokens: 0 };
          LLM.logEnd(id, 'embedding', modelKey, startTime, usage);
          return { embedding: result.embedding, usage };
        } catch (error) {
          cleanup();
          throw error;
        }
      }

      case 'openrouter': {
        // OpenRouter 透传上游供应商（当前仅 openai/*），API 与 OpenAI 兼容，走 AI SDK provider
        const embeddingModel = getOpenRouter().textEmbeddingModel(modelId);
        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          const result = await embed({
            model: embeddingModel,
            value: text,
            abortSignal: signal,
          });
          cleanup();

          const usage: TokenUsage = { inputTokens: result.usage.tokens, outputTokens: 0 };
          LLM.logEnd(id, 'embedding', modelKey, startTime, usage);
          return { embedding: result.embedding, usage };
        } catch (error) {
          cleanup();
          throw error;
        }
      }

      case 'jina': {
        const apiKey = SysEnv.AI_JINA_API_KEY;
        if (!apiKey) {
          throw Oops.Panic.Config('AI_JINA_API_KEY is not configured');
        }

        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          // Matryoshka 模型（v5-nano 默认 768d）需显式指定维度以匹配 DB schema
          const modelMeta = EMBEDDING_MODELS[modelId as EmbeddingModel];
          const body: Record<string, unknown> = {
            model: modelId,
            input: [text],
            normalized: true,
            ...(modelMeta.dimensions ? { dimensions: modelMeta.dimensions } : {}),
          };
          if (task) body.task = task;

          const response = await ApiFetcher.fetch('https://api.jina.ai/v1/embeddings', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal,
          });

          if (!response.ok) {
            const errorText = await response.text();
            throw Oops.Panic.ExternalService('jina', `API error: ${response.status} - ${errorText}`);
          }

          const result = (await response.json()) as {
            data: Array<{ embedding: number[] }>;
            usage: { total_tokens?: number; prompt_tokens?: number };
          };

          cleanup();

          const embedding = result.data[0]?.embedding;
          if (!embedding) {
            throw Oops.Panic.ExternalService('jina', `Returned empty embedding (id=${id})`);
          }

          const totalTokens = result.usage.total_tokens ?? result.usage.prompt_tokens ?? 0;
          const usage: TokenUsage = { inputTokens: totalTokens, outputTokens: 0 };
          LLM.logEnd(id, 'embedding', modelKey, startTime, usage);
          return { embedding, usage };
        } catch (error) {
          cleanup();
          throw error;
        }
      }

      case 'voyage': {
        const apiKey = SysEnv.AI_VOYAGE_API_KEY;
        if (!apiKey) {
          throw Oops.Panic.Config('AI_VOYAGE_API_KEY is not configured');
        }

        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          const response = await ApiFetcher.fetch('https://api.voyageai.com/v1/embeddings', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ model: modelId, input: [text] }),
            signal,
          });

          if (!response.ok) {
            const errorText = await response.text();
            throw Oops.Panic.ExternalService('voyage', `API error: ${response.status} - ${errorText}`);
          }

          const result = (await response.json()) as {
            data: Array<{ embedding: number[] }>;
            usage: { total_tokens?: number };
          };

          cleanup();

          const embedding = result.data[0]?.embedding;
          if (!embedding) {
            throw Oops.Panic.ExternalService('voyage', `Returned empty embedding (id=${id})`);
          }

          const usage: TokenUsage = { inputTokens: result.usage.total_tokens ?? 0, outputTokens: 0 };
          LLM.logEnd(id, 'embedding', modelKey, startTime, usage);
          return { embedding, usage };
        } catch (error) {
          cleanup();
          throw error;
        }
      }

      case 'gemini': {
        const apiKey = SysEnv.AI_GOOGLE_API_KEY;
        if (!apiKey) {
          throw Oops.Panic.Config('AI_GOOGLE_API_KEY is not configured (embedding)');
        }

        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          const body: Record<string, unknown> = {
            content: { parts: [{ text }] },
          };
          // Gemini 用大写枚举格式，映射 Jina 风格 task type
          if (task) {
            const TASK_MAP: Record<string, string> = {
              'retrieval.query': 'RETRIEVAL_QUERY',
              'retrieval.passage': 'RETRIEVAL_DOCUMENT',
              'text-matching': 'SEMANTIC_SIMILARITY',
              classification: 'CLASSIFICATION',
              clustering: 'CLUSTERING',
            };
            body.taskType = TASK_MAP[task] ?? task;
          }

          // The key travels in a header: a URL (and its query string) ends up in logs, traces and proxies.
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:embedContent`;
          const response = await ApiFetcher.fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
            body: JSON.stringify(body),
            signal,
          });

          if (!response.ok) {
            const errorText = await response.text();
            throw Oops.Panic.ExternalService('gemini', `API error: ${response.status} - ${errorText}`);
          }

          const result = (await response.json()) as {
            embedding: { values: number[] };
          };

          cleanup();

          const embedding = result.embedding.values;
          if (embedding.length === 0) {
            throw Oops.Panic.ExternalService('gemini', `Returned empty embedding (id=${id})`);
          }

          // Gemini embedContent 不返回 token usage
          const usage: TokenUsage = { inputTokens: 0, outputTokens: 0 };
          LLM.logEnd(id, 'embedding', modelKey, startTime, usage);
          return { embedding, usage };
        } catch (error) {
          cleanup();
          throw error;
        }
      }
    }
  }

  /**
   * TypeSafe System One (Jev) 原生決策客戶端
   *
   * @deprecated Prefer `LLM.decide({ model: 'typesafe:jev-1.14.0', ... })` or `LLM.safeDecide(...)`.
   */
  static async systemOne<const Q extends Questions>(
    params: SystemOneRequest<Q> & {
      id: string;
      timeout?: number;
      abortSignal?: AbortSignal;
    },
  ): Promise<SystemOneResult<Q>> {
    const { id, timeout, abortSignal, ...request } = params;

    const model = request.model ?? 'jev-latest';
    const modelKey = `typesafe:${model}`;
    const startTime = Date.now();

    const questionNames = Object.keys(request.questions).join(',');
    LLM.logger.debug`[LLM:input] id=${id}, method=systemOne, questions=[${questionNames}]`;
    LLM.logStart(id, 'systemOne', modelKey);

    const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
    try {
      const result = await getTypeSafeClient().systemOne(request, { signal });
      cleanup();
      LLM.logEnd(id, 'systemOne', `typesafe:${result.model}`, startTime, {
        inputTokens: result.usage.input_tokens ?? undefined,
        outputTokens: result.usage.output_tokens ?? undefined,
      });
      return result;
    } catch (error) {
      cleanup();
      const classified = classifyTypeSafeError(error, modelKey);
      LLM.logError(id, 'systemOne', modelKey, classified);
      throw classified;
    }
  }

  /**
   * Polymorphic System-1 Decision Models (`typesafe:*` | `google:*` | `openai:*` | `openrouter:*`) — Safe `ResultAsync` entry
   *
   * Compiles `D.noul`, `D.choice`, `D.score`, `D.box` and multimodal inputs (`D.text`, `D.image`,
   * `D.pdf`, `D.audio`, `D.video`, `D.fileUri`) into provider-native wire calls. TypeSafe, Google and OpenAI
   * usage has zero output tokens; OpenRouter's are recorded from its response.
   */
  static safeDecide<const M extends DecisionModelKey, const Q extends DecisionQuestions<M>>(
    params: DecideParams<M, Q>,
  ): ResultAsync<DecideResult<Q, M>, OopsError> {
    return ResultAsync.fromPromise(
      (async () => {
        const { id, model: modelKey, timeout, abortSignal } = params;
        const startTime = Date.now();
        const questionNames = Object.keys(params.questions).join(',');

        LLM.logger.debug`[LLM:input] id=${id}, method=decide, model=${modelKey}, questions=[${questionNames}]`;
        LLM.logStart(id, 'decide', modelKey);

        const { signal, cleanup } = createManagedSignal(timeout ?? SysEnv.AI_LLM_TIMEOUT_MS, abortSignal);
        try {
          const result = await executeDecide(params, signal);
          cleanup();
          LLM.logEnd(id, 'decide', modelKey, startTime, result.usage);
          return result;
        } catch (error) {
          cleanup();
          const classified = classifyDecideError(error, modelKey);
          LLM.logError(id, 'decide', modelKey, classified);
          throw classified;
        }
      })(),
      (error) => classifyDecideError(error, params.model),
    );
  }

  /**
   * Polymorphic System-1 Decision Models (`typesafe:*` | `google:*` | `openai:*` | `openrouter:*`)
   */
  static async decide<const M extends DecisionModelKey, const Q extends DecisionQuestions<M>>(
    params: DecideParams<M, Q>,
  ): Promise<DecideResult<Q, M>> {
    return (await LLM.safeDecide(params)).match(
      (value) => value,
      (error) => {
        throw error;
      },
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 便捷方法
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * 获取 LanguageModel 实例
   *
   * 用于需要直接使用 AI SDK 的场景
   */
  static model(key: LLMModelSpec): LanguageModel {
    return createLanguageModel(key);
  }

  /**
   * 探测当前账号/区域下各 bedrock 模型的 serviceTier 支持矩阵(live 调用)。
   *
   * tier 支持度随账号/区域/AWS 扩容动态变化(2026-07-20 实证:Claude 全系与 nova-lite
   * 在 us-east-1/us-east-2 均不接受 flex/priority,kimi/deepseek/minimax/nova-pro/
   * nova-2 接受),因此库内不写死矩阵,由使用方在目标账号/区域自查。
   * 每次探测对每个 key 的每个 tier 发一次最小 generateText(maxRetries=0),
   * "service tier is not supported" 判定为不支持,其余错误标 unknown 并附错误信息。
   *
   * @example
   * ```ts
   * const matrix = await LLM.checkBedrockServiceTierSupport();
   * console.table(matrix);
   * ```
   */
  static async checkBedrockServiceTierSupport(
    options?: CheckBedrockServiceTierSupportOptions,
  ): Promise<BedrockServiceTierAvailability[]> {
    const keys = options?.keys ?? (getRegisteredModels().filter((k) => k.startsWith('bedrock:')) as LLMModelKey[]);
    const tiers = options?.tiers ?? ['flex', 'priority'];
    const probe =
      options?.probe ??
      (async (spec: string) => {
        await LLM.generateText({
          id: 'bedrock-tier-availability-probe',
          model: spec as LLMModelSpec,
          instructions: statelessInstructions({
            id: 'bedrock-tier-availability-probe',
            text: 'Reply with exactly: ok',
          }),
          messages: [{ role: 'user', content: 'Reply with exactly: ok' }],
          maxRetries: 0,
          timeout: options?.timeoutMs ?? 45_000,
        });
      });

    const matrix: BedrockServiceTierAvailability[] = [];
    for (const key of keys) {
      const row: BedrockServiceTierAvailability = {
        key,
        modelId: getModel(key).modelId,
        flex: 'unknown',
        priority: 'unknown',
      };
      for (const tier of tiers) {
        try {
          await probe(`${key}?bedrock.serviceTier=${tier}`);
          row[tier] = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/service tier is not supported/i.test(message)) {
            row[tier] = false;
          } else {
            row[tier] = 'unknown';
            row.errors = { ...row.errors, [tier]: message.slice(0, 200) };
          }
        }
      }
      matrix.push(row);
    }
    return matrix;
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Tool Stream Event Types
// ═══════════════════════════════════════════════════════════════════════════

/** Tool 流式事件类型 */
export type ToolStreamEvent<T> =
  | { type: 'start'; toolCallId: string }
  | { type: 'partial'; object: Partial<T> }
  | { type: 'complete'; object: T; toolCallId: string }
  | { type: 'usage'; usage: TokenUsage };

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * AI SDK Source 的最小子集（`Source` 类型未从 `ai` 包导出）。
 *
 * @see LanguageModelV3Source（@ai-sdk/provider 内部类型）
 */
interface AiSdkSource {
  type: 'source';
  sourceType: string;
  id: string;
  url?: string;
  title?: string;
}

/**
 * 从 AI SDK Source[] 中提取 URL 类型的 WebSource
 *
 * AI SDK 的 Source 有 url 和 document 两种变体，
 * Web Search 场景只关心 url 类型。
 */
function extractWebSources(sources: AiSdkSource[] | undefined): WebSource[] {
  if (!sources?.length) return [];

  return sources
    .filter((s): s is AiSdkSource & { sourceType: 'url'; url: string } => s.sourceType === 'url' && !!s.url)
    .map((s) => ({
      id: s.id,
      url: s.url,
      title: s.title,
    }));
}

/**
 * 部分模型（如 Grok）在 tool calling 时将嵌套对象序列化为 JSON 字符串，
 * 且可能使用欧洲小数格式（0,5 → 应为 0.5）和截断输出。
 *
 * 处理流程（顶层字段，不递归）：
 * 1. 值是 string 且以 { 或 [ 开头 → 尝试还原
 * 2. 修复欧洲小数：(\d),(\d) → $1.$2（在非字符串上下文中安全）
 * 3. 尝试 JSON.parse → 成功则替换
 * 4. parse 失败（截断）→ tryParsePartialJson 补全括号后再试
 * 5. 全部失败 → 保持原样，交给 safeParse 报错
 */
export function coerceStringifiedObjects(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;

  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === 'null') {
      result[key] = null;
    } else if (typeof value === 'string' && (value.startsWith('{') || value.startsWith('['))) {
      // 修复欧洲小数：0,5 → 0.5（仅在数字之间替换，不影响 JSON 逗号分隔符）
      const fixed = value.replace(/(\d),(\d)/g, '$1.$2');
      try {
        result[key] = JSON.parse(fixed);
      } catch {
        // JSON.parse 失败（截断）→ 尝试 partial parse
        const partial = tryParsePartialJson(fixed);
        result[key] = partial ?? value;
      }
    } else {
      result[key] = value;
    }
  }
  return result;
}

/**
 * 尝试解析部分 JSON 字符串
 *
 * 处理不完整的 JSON，尽可能提取已有字段
 */
function tryParsePartialJson<T>(jsonString: string): Partial<T> | null {
  if (!jsonString.trim()) return null;

  // 首先尝试直接解析（可能是完整 JSON）
  try {
    return JSON.parse(jsonString) as T;
  } catch {
    // 不是完整 JSON，尝试修复
  }

  // 尝试补全 JSON（添加缺失的括号）
  let fixedJson = jsonString.trim();

  // 计算未闭合的括号
  let braceCount = 0;
  let bracketCount = 0;
  let inString = false;
  let escapeNext = false;

  for (const char of fixedJson) {
    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (char === '\\') {
      escapeNext = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (char === '{') braceCount++;
    else if (char === '}') braceCount--;
    else if (char === '[') bracketCount++;
    else if (char === ']') bracketCount--;
  }

  // 如果在字符串中间，截断到最后一个完整的引号
  if (inString) {
    const lastQuote = fixedJson.lastIndexOf('"');
    if (lastQuote > 0) {
      fixedJson = fixedJson.substring(0, lastQuote + 1);
      // 重新计算括号
      braceCount = 0;
      bracketCount = 0;
      inString = false;
      for (const char of fixedJson) {
        if (escapeNext) {
          escapeNext = false;
          continue;
        }
        if (char === '\\') {
          escapeNext = true;
          continue;
        }
        if (char === '"') {
          inString = !inString;
          continue;
        }
        if (inString) continue;
        if (char === '{') braceCount++;
        else if (char === '}') braceCount--;
        else if (char === '[') bracketCount++;
        else if (char === ']') bracketCount--;
      }
    }
  }

  // 移除末尾不完整的键值对
  // 例如 `{"a": 1, "b":` -> `{"a": 1`
  fixedJson = fixedJson.replace(/,\s*"[^"]*"\s*:\s*$/, '');
  fixedJson = fixedJson.replace(/,\s*$/, '');

  // 补全括号
  fixedJson += ']'.repeat(Math.max(0, bracketCount));
  fixedJson += '}'.repeat(Math.max(0, braceCount));

  try {
    return JSON.parse(fixedJson) as Partial<T>;
  } catch {
    return null;
  }
}
