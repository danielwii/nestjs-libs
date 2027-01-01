/**
 * LLM SDK Client Helpers
 *
 * Canonical AI SDK v7 client and provider helpers
 *
 * @example
 * ```typescript
 * import { LLM, statelessInstructions } from '@app/features/llm';
 * import { z } from 'zod';
 *
 * // streamText
 * LLM.streamText({
 *   id: 'example',
 *   model: 'openrouter:gemini-2.5-flash',
 *   instructions: statelessInstructions({ id: 'example-stream', text: 'You are helpful' }),
 *   messages,
 * });
 *
 * // generateObject
 * const Schema = z.object({ type: z.string(), color: z.string() });
 * const { object } = await LLM.generateObject({
 *   id: 'example',
 *   model: 'google:gemini-2.5-flash',
 *   instructions: statelessInstructions({ id: 'example-object', text: 'Analyze the image' }),
 *   messages,
 *   schema: Schema,
 * });
 * ```
 */

// Explicit low-level provider helpers. Registered-model routing is owned by LLM / LLM.model().
export { bedrockServiceTierOptions, bedrockThinkingOptions, inferBedrockReasoningFamily } from './bedrock.client';
export { createGoogleClient, googleOptions, googleServiceTierOptions } from './google.client';
export { createVertex, vertexOptions } from './vertex.client';
// 预配置单例
export {
  bedrock,
  getBedrockProvider,
  getGoogleProvider,
  getLLMClientStatus,
  google,
  openrouter,
  resetLLMClients,
  vertex,
  vertexGlobal,
} from './llm.clients';
// 工厂函数与 OpenRouter 扩展点（需要自定义配置时使用）
export { createOpenRouterClient, openrouterOptions } from './openrouter.client';
export {
  buildOpenRouterRequest,
  getOpenRouterRoutingProfile,
  registerOpenRouterRoutingProfile,
  type OpenRouterRequest,
  type OpenRouterRoutingProfile,
} from './openrouter-request';

// Compiled instructions boundary helpers
export {
  appendBuiltPrompt,
  appendCompiledInstructions,
  embeddedNowInstructions,
  isCompiledInstructions,
  mapCompiledInstructions,
  statelessInstructions,
  type BuiltPrompt,
  type BuiltPromptNowMode,
  type CompileEmbeddedNowOptions,
  type CompilePerTurnNowOptions,
  type CompileTimelessOptions,
  type CompiledInstructions,
  type StatelessInstructions,
} from '@app/utils/prompt.xml';

// LLM 统一入口
export { choice, noul, score } from '../../typesafe/questions';
export { D } from '../decide';
export { summarizeMessage, summarizeMessages } from '../utils/message-summary';
export {
  LLM,
  type GenerateObjectResult,
  type GenerateTextResult,
  type LLMGenerateTextAIOptions,
  type LLMPrepareStepFunction,
  type LLMPrepareStepOptions,
  type LLMPrepareStepResult,
  type LLMStreamTextAIOptions,
  type LLMStreamTextResult,
  type Message,
  type StreamTextParams,
  type ThinkingEffort,
  type TokenCostSource,
  type TokenUsage,
  type WebSource,
} from './llm.class';
export {
  createFallbackStreamModel,
  isCommitStreamPart,
  type CreateFallbackStreamModelOptions,
  type StreamFallbackCandidate,
  type StreamFallbackHooks,
} from './stream-fallback';
export {
  createStreamLifecycle,
  createStreamTerminalTracker,
  type StreamLifecycle,
  type StreamLifecycleCallbacks,
  type StreamLifecycleEffects,
  type StreamTerminalOutcome,
  type StreamTerminalResult,
  type StreamTerminalState,
  type StreamTerminalTracker,
} from './stream-lifecycle';
