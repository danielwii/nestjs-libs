/**
 * Google Vertex AI Client Factory (Express Mode)
 *
 * 使用 AI SDK + Vertex Provider，通过 API key 直接访问 Gemini。
 * Express Mode 不需要配置 project/location，公开 RPM 较低（部分 Gemini 仅 10 RPM），且 URL 不是 Google
 * Priority/Flex PayGo 文档里的 `/v1/projects/{project}/locations/global/...` 路径。
 *
 * 需要官方 Priority/Flex PayGo 或跨区全局调度以降低单区排队抖动 / 429 时，使用 `vertex-global:*` model key。
 * `google:*`、`vertex:*` 与 `vertex-global:*` 的路由、延迟与配额对比见 `features/llm/types/model.types.ts`（`VertexTier` 注释）。
 */

import { createVertex } from '@ai-sdk/google-vertex';

/**
 * Vertex AI 特有的 providerOptions。
 *
 * 注意：`vertex:*` 与 `vertex-global:*` 都使用 google 作为 providerOptions key
 *（与 Google AI Studio 相同）。
 *
 * @example
 * ```typescript
 * await streamText({
 *   model: vertex('gemini-2.5-flash'),
 *   messages: [...],
 *   providerOptions: vertexOptions({
 *     disableThinking: true,
 *   }),
 * });
 * ```
 */
export function vertexOptions(options: {
  /** 禁用 thinking 输出（设置 thinkingBudget: 0） */
  disableThinking?: boolean;
  /** Thinking token 预算（Gemini 2.x / compatibility routes） */
  thinkingBudget?: number;
  /** Thinking 强度等级（Gemini 3+） */
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
  /** 安全设置 */
  safetySettings?: Array<{
    category: string;
    threshold: string;
  }>;
}) {
  const { disableThinking, thinkingBudget, thinkingLevel, safetySettings } = options;

  const thinkingConfig = (() => {
    if (disableThinking) {
      return { thinkingBudget: 0 };
    }
    if (thinkingLevel !== undefined) {
      return { thinkingLevel };
    }
    if (thinkingBudget !== undefined) {
      return { thinkingBudget };
    }
    return undefined;
  })();

  // AI SDK 的 Vertex provider 使用 google 作为 providerOptions key；Express/global 模式一致。
  return {
    google: {
      ...(thinkingConfig && { thinkingConfig }),
      ...(safetySettings && { safetySettings }),
    },
  };
}

export { createVertex };
