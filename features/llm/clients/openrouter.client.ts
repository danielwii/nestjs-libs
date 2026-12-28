/**
 * OpenRouter Client Factory
 *
 * 使用 @openrouter/ai-sdk-provider 访问 OpenRouter
 */

import { withOpenRouterDeny } from '@app/utils/openrouter-deny';

import { normalizeOpenRouterProviderRouting } from './openrouter-request';

import { createOpenRouter } from '@openrouter/ai-sdk-provider';

import type { OpenRouterProviderRouting } from '../types/model.types';

// 延迟导入 ApiFetcher，避免循环依赖
let cachedFetch: typeof fetch | undefined;
async function getProxyFetch(): Promise<typeof fetch> {
  if (!cachedFetch) {
    const { ApiFetcher } = await import('@app/utils/fetch');
    cachedFetch = ApiFetcher.fetch;
  }
  return cachedFetch;
}

export interface OpenRouterClientOptions {
  apiKey: string;
  /** 是否使用代理（默认使用 SysProxy 配置） */
  useProxy?: boolean;
  /** 自定义 fetch（不推荐，除非有特殊需求） */
  customFetch?: typeof fetch;
}

/**
 * 创建 OpenRouter 客户端（AI SDK 兼容）
 *
 * @example
 * ```typescript
 * const openrouter = await createOpenRouterClient({
 *   apiKey: env.AI_OPENROUTER_API_KEY,
 * });
 *
 * // 使用 AI SDK
 * const result = await streamText({
 *   model: openrouter('google/gemini-2.5-flash'),
 *   messages: [...],
 * });
 * ```
 */
export async function createOpenRouterClient(options: OpenRouterClientOptions) {
  const { apiKey, useProxy = true, customFetch } = options;

  // Every request to OpenRouter carries data_collection: 'deny' (owner decision 2026-11-05; see
  // openrouter-deny.ts). ApiFetcher.fetch applies it itself; a fetch the caller supplies, or the bare one, is wrapped.
  const fetchFn = customFetch
    ? withOpenRouterDeny(customFetch)
    : useProxy
      ? await getProxyFetch()
      : withOpenRouterDeny(fetch);

  return createOpenRouter({
    apiKey,
    fetch: fetchFn,
  });
}

/**
 * OpenRouter 特有的 providerOptions
 *
 * @example
 * ```typescript
 * await streamText({
 *   model: openrouter('google/gemini-2.5-flash'),
 *   messages: [...],
 *   providerOptions: openrouterOptions({
 *     disableThinking: true,
 *   }),
 * });
 * ```
 */
export function openrouterOptions(options: {
  /** 禁用 thinking/reasoning 输出 */
  disableThinking?: boolean;
  /** Reasoning 强度 */
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  /** 路由策略 */
  route?: 'fallback' | string;
  /** Provider routing 配置（camelCase，返回时转成 OpenRouter payload） */
  provider?: OpenRouterProviderRouting;
  /** 其他透传参数 */
  extra?: Record<string, unknown>;
}) {
  const { disableThinking, reasoningEffort, route, provider, extra } = options;

  const reasoning = (() => {
    if (disableThinking) {
      // 同时传 enabled: false 和 effort: 'none' 以确保兼容性
      // Grok 4.5/4.6 LIVE 2026-08-15：raw disable → 400 mandatory（4.1 Fast 已 404 deprecated）
      return { enabled: false, effort: 'none' };
    }
    if (reasoningEffort) {
      return { effort: reasoningEffort };
    }
    return undefined;
  })();

  const providerConfig = normalizeOpenRouterProviderRouting(provider);

  return {
    openrouter: {
      ...(reasoning && { reasoning }),
      ...(route && { route }),
      ...(providerConfig && { provider: providerConfig }),
      ...extra,
    },
  };
}
