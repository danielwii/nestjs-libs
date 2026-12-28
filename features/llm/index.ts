/**
 * @app/features/llm - LLM 核心类型库
 *
 * 跨项目共享的 LLM 类型定义、Schema 验证、Provider 接口
 *
 * 扩展方式：
 * ```typescript
 * // 1. Declaration Merging 扩展类型
 * declare module '@app/features/llm' {
 *   interface LLMModelRegistry {
 *     'moonshot:kimi-k2': ModelConfig<'moonshot'>;
 *   }
 * }
 *
 * // 2. 运行时注册
 * import { registerModel } from '@app/features/llm';
 * registerModel('moonshot:kimi-k2', { provider: 'moonshot', modelId: 'kimi-k2-turbo', imageInput: false });
 * ```
 */

// Re-export useful types from AI SDK
export type { ProviderOptions } from '@ai-sdk/provider-utils';
export type { ModelMessage, LanguageModel } from 'ai';
// Clients (SDK helpers with proxy support)
export * from './clients';
// Providers
export * from './providers';
// Schemas
export * from './schemas';
// Types
export * from './types';
// Utils
export * from './utils/cost-calculator';
export { summarizeMessage, summarizeMessages } from './utils/message-summary';
export * from './utils/vector';
// Batch
export * from './batch';
// Polymorphic System-1 Decision Models (LLM.decide / LLM.safeDecide / D.*)
export * from './decide';
