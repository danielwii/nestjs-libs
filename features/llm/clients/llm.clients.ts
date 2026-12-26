/**
 * 预配置 LLM 客户端单例
 *
 * 设计意图：
 * - 零配置使用，apiKey 和 proxy 全部从 SysEnv 读取
 * - 懒加载，首次使用时才初始化
 * - 直接导出可用的 provider 函数
 *
 * ## 模型选型指南（2026-01）
 *
 * | 场景 | 推荐模型 | 理由 |
 * |------|---------|------|
 * | generateObject 批量输出 | `google('gemini-2.5-flash')` | 原生支持 structured output，thinking tokens 免费 |
 * | 多轮工具编排 | `openrouter('x-ai/grok-4.3')` | Grok 4.1 Fast 已下线；4.3 $1.25/$2.50/M，1M ctx |
 * | 复杂推理 | `openrouter('google/gemini-3.7-flash')` | 强制 reasoning，标价低于旧 Pro 线 |
 * | 大上下文 | `openrouter('x-ai/grok-4.20')` | 2M context window |
 *
 * ## Provider 选择：bedrock vs openrouter
 *
 * 同一模型家族（Claude/Kimi/DeepSeek/MiniMax）两边都有时的取舍：
 * - `bedrock:*`：企业合规/数据驻留（流量不进第三方代理）、AWS 账单整合、serviceTier 分层
 * - `openrouter:*`：模型更全、无需 AWS 凭证、定价透明
 *
 * ## 价格参考（2026-01）
 *
 * | 模型 | Input | Output | 备注 |
 * |------|-------|--------|------|
 * | gemini-2.5-flash | $0.15/M | $0.60/M | thinking tokens 免费 |
 * | gemini-3.7-flash | $0.375/M | $1.875/M | OpenRouter；reasoning 强制 |
 * | grok-4.3 | $1.25/M | $2.50/M | 1M ctx；4.1 Fast 已 deprecated |
 * | claude-4-sonnet | $3/M | $15/M | 编码/Agent 能力强 |
 *
 * @example
 * ```typescript
 * import { openrouter, google } from '@app/features/llm';
 * import { streamText, generateObject } from 'ai';
 *
 * // 直接使用，无需任何配置
 * await streamText({
 *   model: openrouter('google/gemini-2.5-flash'),
 *   messages: [...],
 * });
 *
 * await generateObject({
 *   model: google('gemini-2.5-flash'),
 *   schema: MySchema,
 *   messages: [...],
 * });
 * ```
 */

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { getAppLogger } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';

import { isBedrockConfigured, resolveBedrockAuthMode } from '../types/bedrock-auth';
import { openRouterStrictToolsMiddleware } from './openrouter-strict-tools.middleware';
import { createVertexFetch } from './vertex.fetch';

import { lstatSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { wrapLanguageModel } from 'ai';

// type-only：编译期即被擦除，不会触发运行时模块解析（optional peer 惰性加载见下方 loadBedrockFactory / loadAwsCredentialProvider）
import type { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import type { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import type { LanguageModel } from 'ai';

// ============================================================================
// 单例缓存
// ============================================================================

let _openrouter: ReturnType<typeof createOpenRouter> | null = null;
let _google: ReturnType<typeof createGoogleGenerativeAI> | null = null;
let _vertex: ReturnType<typeof createVertex> | null = null;
let _vertexGlobal: ReturnType<typeof createVertex> | null = null;
let _openai: ReturnType<typeof createOpenAI> | null = null;
let _bedrock: ReturnType<typeof createAmazonBedrock> | null = null;

// ============================================================================
// Optional peer 惰性加载
// ============================================================================

/**
 * `@ai-sdk/amazon-bedrock` 是 optional peer 且 ESM-only。
 * 静态 import 会让未安装该包的既有使用者在加载本模块时就 ERR_MODULE_NOT_FOUND，
 * 因此改为首次使用 bedrock 时才经 require(esm) 同步加载（Node ≥22.12 / bun 均支持）。
 */
const clientLogger = getAppLogger('features', 'LLM', 'clients');

function describeLoadError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const INSTALLED_PACKAGE_ERROR_CODES = new Set([
  'ERR_PACKAGE_PATH_NOT_EXPORTED',
  'ERR_INVALID_PACKAGE_CONFIG',
  'ERR_INVALID_PACKAGE_TARGET',
]);

/**
 * Determines whether a package directory/entry exists in `node_modules` even when
 * `req.resolve(pkgName)` fails (for example, broken `main`, missing `"."` export, or corrupt `package.json`).
 * Fails closed (`true`) on unexpected filesystem errors so a broken install is never misreported as missing.
 */
function isPeerPackagePresent(req: NodeJS.Require, pkgName: string, err: unknown): boolean {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && INSTALLED_PACKAGE_ERROR_CODES.has(code)) {
      return true;
    }
  }
  const parts = pkgName.split('/');
  for (const searchDir of req.resolve.paths(pkgName) ?? []) {
    try {
      lstatSync(join(searchDir, ...parts));
      return true;
    } catch (statErr) {
      const code = (statErr as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return true;
      }
    }
  }
  return false;
}

function failPeerLoad(pkgName: string, missing: boolean, message: string, cause: unknown): never {
  const errorDesc = describeLoadError(cause);
  clientLogger.error('[bedrock:peer-load-failed] Failed to load optional peer {pkg}', {
    pkg: pkgName,
    missing,
    error: errorDesc,
  });
  throw Oops.Panic.Config(message, { cause });
}

/**
 * Loads a function export from an optional peer dependency using native module resolution:
 * - Phase 1 (`req.resolve`): absent package -> `missing: true` with install hint; present but
 *   unresolvable package (broken `main`, missing `"."` export, corrupt manifest) -> `missing: false`.
 * - Phase 2 (`req` + `typeof !== 'function'`): load failure, missing transitive dependency, or
 *   wrong export shape -> `missing: false`, never suggests `bun add`.
 *
 * Relies on the native Node/Bun module cache plus `_bedrock` singleton (no duplicate factory cache).
 */
function loadOptionalPeerExport<T>(pkgName: string, exportName: string, missingMessage: string, label: string): T {
  const req = createRequire(import.meta.url);
  let resolvedPath: string;
  try {
    resolvedPath = req.resolve(pkgName);
  } catch (err) {
    if (!isPeerPackagePresent(req, pkgName, err)) {
      failPeerLoad(pkgName, true, missingMessage, err);
    }
    failPeerLoad(pkgName, false, `${label} failed to load optional peer "${pkgName}": ${describeLoadError(err)}`, err);
  }

  try {
    const mod = req(resolvedPath) as Record<string, unknown>;
    const value = mod[exportName];
    if (typeof value !== 'function') {
      throw new TypeError(
        `Export "${exportName}" from "${pkgName}" must be a function, got ${value === null ? 'null' : typeof value}.`,
      );
    }
    return value as T;
  } catch (err) {
    failPeerLoad(pkgName, false, `${label} failed to load optional peer "${pkgName}": ${describeLoadError(err)}`, err);
  }
}

function loadBedrockFactory(): typeof createAmazonBedrock {
  return loadOptionalPeerExport<typeof createAmazonBedrock>(
    '@ai-sdk/amazon-bedrock',
    'createAmazonBedrock',
    'bedrock:* models require the optional peer "@ai-sdk/amazon-bedrock". Install it first (e.g. bun add @ai-sdk/amazon-bedrock).',
    'bedrock:* models',
  );
}

/**
 * `@aws-sdk/credential-providers` is an optional peer loaded lazily only when entering the
 * credential chain branch, so API key / bearer token / static SigV4 users never resolve it.
 */
function loadAwsCredentialProvider(): typeof fromNodeProviderChain {
  return loadOptionalPeerExport<typeof fromNodeProviderChain>(
    '@aws-sdk/credential-providers',
    'fromNodeProviderChain',
    'bedrock:* with AWS credential chain (EKS Pod Identity/IRSA/ECS) requires the optional peer "@aws-sdk/credential-providers". Install it first (e.g. bun add @aws-sdk/credential-providers).',
    'bedrock:* with AWS credential chain',
  );
}

/**
 * Bedrock 凭证缺失时的场景化提示。
 *
 * 单独设置 AWS_PROFILE 不会触发 credential chain；只有在同时设置了 credential chain
 * 环境变量（启用 fromNodeProviderChain）时，AWS SDK 才会按标准链顺序包含 fromIni()。
 */
function bedrockCredentialHint(): string {
  if (process.env.AWS_PROFILE) {
    return ' AWS_PROFILE alone does not trigger the credential chain; export static credentials (aws configure export-credentials --format env), set AI_BEDROCK_API_KEY, or configure a credential chain env var.';
  }
  return '';
}

// ============================================================================
// OpenRouter 客户端
// ============================================================================

/**
 * 获取 OpenRouter 客户端单例
 *
 * 自动使用：
 * - SysEnv.AI_OPENROUTER_API_KEY
 * - ApiFetcher.fetch（带代理；发往 OpenRouter 的请求在这里被写上 provider.data_collection: 'deny'，见 utils/src/openrouter-deny.ts）
 */
export function getOpenRouter() {
  if (!_openrouter) {
    const apiKey = SysEnv.AI_OPENROUTER_API_KEY;
    if (!apiKey) {
      throw Oops.Panic.Config('AI_OPENROUTER_API_KEY is not configured');
    }
    _openrouter = createOpenRouter({
      apiKey,
      fetch: ApiFetcher.fetch,
    });
  }
  return _openrouter;
}

/**
 * OpenRouter 模型选择器
 *
 * @example
 * ```typescript
 * openrouter('google/gemini-2.5-flash')
 * openrouter('anthropic/claude-sonnet-4.5')
 * openrouter('x-ai/grok-4.3')
 * ```
 */
export const openrouter = (modelId: string): LanguageModel =>
  // The one place every OpenRouter language model comes from: strict tool use is realised here (see the middleware).
  wrapLanguageModel({ model: getOpenRouter()(modelId), middleware: openRouterStrictToolsMiddleware(modelId) });

// ============================================================================
// Google AI 客户端
// ============================================================================

/**
 * 获取 Google AI 客户端单例
 *
 * 自动使用：
 * - SysEnv.AI_GOOGLE_API_KEY
 * - ApiFetcher.fetch（带代理）
 */
function getGoogle() {
  if (!_google) {
    const apiKey = SysEnv.AI_GOOGLE_API_KEY;
    if (!apiKey) {
      throw Oops.Panic.Config('AI_GOOGLE_API_KEY is not configured');
    }
    _google = createGoogleGenerativeAI({
      apiKey,
      fetch: ApiFetcher.fetch,
    });
  }
  return _google;
}

/**
 * Google AI 模型选择器
 *
 * @example
 * ```typescript
 * google('gemini-2.5-flash')
 * google('gemini-2.5-flash-thinking')
 * ```
 */
export const google = (modelId: string): LanguageModel => getGoogle()(modelId);

/**
 * 获取 Google AI Provider 实例（含 tools）
 *
 * 用于需要 provider-defined tools 的场景，如 Google Search Grounding：
 *
 * @example
 * ```typescript
 * import { getGoogleProvider } from '@app/features/llm/clients';
 *
 * const google = getGoogleProvider();
 * const tools = { googleSearch: google.tools.googleSearch({}) };
 * ```
 */
export function getGoogleProvider() {
  return getGoogle();
}

// ============================================================================
// Vertex AI 客户端 (Express Mode)
// ============================================================================

/**
 * 获取 Vertex AI 客户端单例 (Express Mode)
 *
 * 自动使用：
 * - SysEnv.AI_GOOGLE_VERTEX_API_KEY
 * - Express Mode（无需 project/location）
 */
function getVertex() {
  if (!_vertex) {
    const apiKey = SysEnv.AI_GOOGLE_VERTEX_API_KEY;
    if (!apiKey) {
      throw Oops.Panic.Config('AI_GOOGLE_VERTEX_API_KEY is not configured');
    }
    clientLogger.info`[vertex:init] mode=express, auth=api-key, baseURL=default-express, project=none, location=none`;
    _vertex = createVertex({
      apiKey,
      fetch: createVertexFetch(ApiFetcher.fetch),
    });
  }
  return _vertex;
}

/**
 * Vertex AI 模型选择器 (Express Mode)
 *
 * @example
 * ```typescript
 * vertex('gemini-2.5-flash')
 * vertex('gemini-3.6-flash')
 * ```
 */
export const vertex = (modelId: string): LanguageModel => getVertex()(modelId);

// ============================================================================
// Vertex AI 客户端 (project/global mode)
// ============================================================================

function getVertexGlobalProject(): string {
  const project = SysEnv.GOOGLE_VERTEX_PROJECT;
  if (!project) {
    throw Oops.Panic.Config('GOOGLE_VERTEX_PROJECT is not configured for vertex-global provider');
  }
  return project;
}

function getVertexGlobalLocation(): 'global' {
  const location = SysEnv.GOOGLE_VERTEX_LOCATION ?? 'global';
  if (location !== 'global') {
    throw Oops.Panic.Config(`vertex-global provider requires GOOGLE_VERTEX_LOCATION=global, got "${location}"`);
  }
  return 'global';
}

/**
 * 获取 Vertex AI project/global 客户端单例
 *
 * 用于 Google Priority PayGo 官方路径：
 * /v1/projects/{project}/locations/global/publishers/google/models/...
 *
 * 注意：
 * - URL 固定为 project/global，不使用 Express Mode URL
 * - 有 Vertex API key 时使用 x-goog-api-key
 * - 没有 API key 时由 ADC / service account / Workload Identity 提供 OAuth
 * - 真实是否命中 Priority/Flex PayGo 以响应 usage.raw.trafficType 为准
 */
function getVertexGlobal() {
  if (!_vertexGlobal) {
    const project = getVertexGlobalProject();
    const location = getVertexGlobalLocation();
    const encodedProject = encodeURIComponent(project);
    const apiKey = SysEnv.AI_GOOGLE_VERTEX_API_KEY;
    const auth = apiKey ? 'api-key' : 'adc-or-service-account';
    const baseURL = `https://aiplatform.googleapis.com/v1/projects/${encodedProject}/locations/${location}/publishers/google`;

    clientLogger.info`[vertex-global:init] mode=project-global, project=${project}, location=${location}, auth=${auth}, baseURL=${baseURL}`;

    _vertexGlobal = createVertex({
      apiKey,
      project,
      location,
      baseURL,
      fetch: createVertexFetch(ApiFetcher.fetch),
    });
  }
  return _vertexGlobal;
}

/**
 * Vertex AI 模型选择器 (project/global mode)
 *
 * @example
 * ```typescript
 * vertexGlobal('gemini-2.5-flash')
 * ```
 */
export const vertexGlobal = (modelId: string): LanguageModel => getVertexGlobal()(modelId);

// ============================================================================
// AWS Bedrock 客户端
// ============================================================================

/**
 * 获取 AWS Bedrock 客户端单例
 *
 * 认证优先级（向下兼容，高优先级胜出）：
 * 1. SysEnv.AI_BEDROCK_API_KEY（Bearer API key）
 * 2. AWS_BEARER_TOKEN_BEDROCK 环境变量（provider 自身 fallback）
 * 3. AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY（SigV4）
 * 4. AWS credential chain（EKS Pod Identity / IRSA / ECS，经 @aws-sdk/credential-providers 惰性加载）
 *
 * 注意：单独设置 AWS_PROFILE 不会触发 credential chain；一旦通过上述环境变量启用
 * fromNodeProviderChain，AWS SDK 会按标准默认链顺序执行（含 fromIni()）。
 *
 * Region 优先级：SysEnv.AI_BEDROCK_REGION > AWS_REGION > us-east-1；
 * `us.*` inference profile（Claude 全系）需美国区域端点。
 */
function getBedrock() {
  if (!_bedrock) {
    const auth = resolveBedrockAuthMode();
    if (!auth) {
      throw Oops.Panic.Config(
        `AWS Bedrock credentials are not configured. Set AI_BEDROCK_API_KEY, AWS_BEARER_TOKEN_BEDROCK, AWS_ACCESS_KEY_ID+AWS_SECRET_ACCESS_KEY, or configure an AWS credential chain (EKS Pod Identity/IRSA/ECS via AWS_CONTAINER_CREDENTIALS_FULL_URI, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, or AWS_WEB_IDENTITY_TOKEN_FILE).${bedrockCredentialHint()}`,
      );
    }
    const apiKey = auth === 'api-key' ? SysEnv.AI_BEDROCK_API_KEY : undefined;
    const region = SysEnv.AI_BEDROCK_REGION ?? process.env.AWS_REGION ?? 'us-east-1';
    const createBedrock = loadBedrockFactory();
    const credentialProvider =
      auth === 'aws-credential-chain' ? loadAwsCredentialProvider()({ clientConfig: { region } }) : undefined;
    _bedrock = createBedrock({
      ...(apiKey ? { apiKey } : {}),
      ...(credentialProvider ? { credentialProvider } : {}),
      region,
      fetch: ApiFetcher.fetch,
    });
    clientLogger.info`[bedrock:init] region=${region}, auth=${auth}, baseURL=default`;
  }
  return _bedrock;
}

/**
 * AWS Bedrock 模型选择器
 *
 * @example
 * ```typescript
 * bedrock('us.anthropic.claude-sonnet-4-5-20250929-v1:0')
 * bedrock('moonshotai.kimi-k2.5')
 * ```
 */
export const bedrock = (modelId: string): LanguageModel => getBedrock()(modelId);

/**
 * 获取 Bedrock Provider 实例（含 provider-defined tools）
 */
export function getBedrockProvider() {
  return getBedrock();
}

// ============================================================================
// 客户端状态检查
// ============================================================================

/**
 * 检查 LLM 客户端配置状态
 */
export function getLLMClientStatus() {
  return {
    openrouter: {
      configured: !!SysEnv.AI_OPENROUTER_API_KEY,
      initialized: !!_openrouter,
    },
    google: {
      configured: !!SysEnv.AI_GOOGLE_API_KEY,
      initialized: !!_google,
    },
    vertex: {
      configured: !!SysEnv.AI_GOOGLE_VERTEX_API_KEY,
      initialized: !!_vertex,
    },
    vertexGlobal: {
      configured: !!SysEnv.GOOGLE_VERTEX_PROJECT,
      initialized: !!_vertexGlobal,
    },
    bedrock: {
      configured: isBedrockConfigured(),
      initialized: !!_bedrock,
    },

    proxy: {
      enabled: SysEnv.APP_PROXY_ENABLED ?? false,
      host: SysEnv.APP_PROXY_ENABLED ? `${SysEnv.APP_PROXY_HOST}:${SysEnv.APP_PROXY_PORT}` : null,
    },
  };
}

/**
 * 重置客户端（测试用）
 */
export function resetLLMClients() {
  _openrouter = null;
  _google = null;
  _vertex = null;
  _vertexGlobal = null;
  _openai = null;
  _bedrock = null;
}

// ============================================================================
// OpenAI 客户端（用于 Embedding）
// ============================================================================

/**
 * 获取 OpenAI 客户端单例
 *
 * 自动使用：
 * - SysEnv.AI_OPENAI_API_KEY
 * - ApiFetcher.fetch（带代理）
 */
export function getOpenAI() {
  if (!_openai) {
    const apiKey = SysEnv.AI_OPENAI_API_KEY;
    if (!apiKey) {
      throw Oops.Panic.Config('AI_OPENAI_API_KEY is not configured');
    }
    _openai = createOpenAI({
      apiKey,
      fetch: ApiFetcher.fetch,
    });
  }
  return _openai;
}
