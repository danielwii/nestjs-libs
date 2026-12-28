/**
 * What a model spec means to the OpenRouter API. Nothing here loads the AI SDK, so a service that calls OpenRouter with
 * another client (calo-voice uses LiveKit's OpenAI plugin) reads the same spec instead of keeping its own settings.
 */
import { applyOpenRouterDeny } from '@app/utils/openrouter-deny';

import {
  findUnregisteredModel,
  getModel,
  getModelId,
  parseModelSpec,
  resolveThinkingForModel,
} from '../types/model.types';

import type {
  LLMModelKey,
  LLMModelSpec,
  OpenRouterModelOptions,
  OpenRouterProviderRouting,
} from '../types/model.types';

// Same shape as the AI SDK's JSONObject, written here so that this file does not need the package even for types
type JSONValue = null | string | number | boolean | JSONObject | JSONValue[];
type JSONObject = { [key: string]: JSONValue | undefined };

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

export function mergeOpenRouterProviderRouting(
  ...routings: Array<OpenRouterProviderRouting | undefined>
): OpenRouterProviderRouting | undefined {
  let merged: OpenRouterProviderRouting | undefined;
  for (const routing of routings) {
    if (!routing) continue;
    merged = {
      ...(merged ?? {}),
      ...routing,
      ...(merged?.extra || routing.extra ? { extra: { ...(merged?.extra ?? {}), ...(routing.extra ?? {}) } } : {}),
    };
  }
  return merged;
}

export function mergeOpenRouterOptions(
  ...options: Array<OpenRouterModelOptions | undefined>
): OpenRouterModelOptions | undefined {
  let routing: string | undefined;
  let provider: OpenRouterProviderRouting | undefined;

  for (const option of options) {
    if (!option) continue;
    if (option.routing !== undefined) {
      routing = option.routing;
    }
    provider = mergeOpenRouterProviderRouting(provider, option.provider);
  }

  return routing !== undefined || provider !== undefined
    ? {
        ...(routing !== undefined ? { routing } : {}),
        ...(provider !== undefined ? { provider } : {}),
      }
    : undefined;
}

export function normalizeOpenRouterProviderRouting(
  routing: OpenRouterProviderRouting | undefined,
): JSONObject | undefined {
  if (!routing) return undefined;

  const { order, only, ignore, allowFallbacks, requireParameters, sort, extra } = routing;
  const payload: Record<string, unknown> = {
    ...(order !== undefined ? { order: [...order] } : {}),
    ...(only !== undefined ? { only: [...only] } : {}),
    ...(ignore !== undefined ? { ignore: [...ignore] } : {}),
    ...(allowFallbacks !== undefined ? { allow_fallbacks: allowFallbacks } : {}),
    ...(requireParameters !== undefined ? { require_parameters: requireParameters } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(extra ?? {}),
  };

  return Object.keys(payload).length > 0 ? (payload as JSONObject) : undefined;
}

export function resolveOpenRouterOptions(
  options: OpenRouterModelOptions | undefined,
  onUnknownProfile?: (name: string) => void,
): { openrouter?: JSONObject } | undefined {
  if (!options) return undefined;

  const profile = options.routing !== undefined ? getOpenRouterRoutingProfile(options.routing) : undefined;
  if (options.routing !== undefined && !profile) {
    onUnknownProfile?.(options.routing);
  }

  const profileProvider = profile?.kind === 'provider' ? profile.provider : undefined;
  const provider = normalizeOpenRouterProviderRouting(
    mergeOpenRouterProviderRouting(profileProvider, options.provider),
  );

  if (!provider) return undefined;
  return { openrouter: { provider } };
}

export interface OpenRouterRequest {
  model: string;
  /** The primary model and its fallbacks, in order; absent without a fallback. */
  models?: string[];
  reasoning: { effort: 'none' | 'low' | 'medium' | 'high' };
  provider: Record<string, unknown>;
}

/**
 * The fields of an OpenRouter chat request that a model spec decides, `data_collection: 'deny'` included.
 *
 * `retry` and `timeout` are not request fields; the caller's client owns them. Call it at start-up: a spec that cannot be
 * honoured in full (unknown model, fallback, reason or routing profile, or a fallback that rejects the reason) throws.
 *
 * @example
 * buildOpenRouterRequest('openrouter:gemma-4-31b-it?openrouter.routing=latency')
 * // { model: 'google/gemma-4-31b-it', reasoning: { effort: 'none' }, provider: { sort: 'latency', data_collection: 'deny' } }
 */
export function buildOpenRouterRequest(spec: string): OpenRouterRequest {
  const unknown = findUnregisteredModel(spec);
  if (unknown !== undefined) throw new Error(`Model "${unknown}" in "${spec}" is not registered`);
  const { key, thinking, invalidReason, fallbackModels, openrouter } = parseModelSpec(spec as LLMModelSpec);
  if (invalidReason !== undefined) throw new Error(`Unknown reason "${invalidReason}" in "${spec}"`);
  const keys: LLMModelKey[] = [key, ...fallbackModels];
  const foreign = keys.find((candidate) => getModel(candidate).provider !== 'openrouter');
  if (foreign) throw new Error(`Model "${foreign}" in "${spec}" is not an OpenRouter model`);

  const routing = resolveOpenRouterOptions(openrouter, (name) => {
    throw new Error(`Unknown OpenRouter routing profile "${name}" in "${spec}"`);
  });
  // As in LLM.*: an omitted reason means none, raised where the model cannot stop reasoning
  const effort = resolveThinkingForModel(key, thinking ?? 'none').thinking;
  // One request carries one reasoning setting, so a fallback that rejects it would never answer
  const unusable = fallbackModels.find((k) => resolveThinkingForModel(k, effort).thinking !== effort);
  if (unusable) {
    throw new Error(
      `Fallback "${unusable}" in "${spec}" does not accept reason=${effort}; specify reason=low explicitly`,
    );
  }
  return applyOpenRouterDeny({
    model: getModelId(key),
    ...(fallbackModels.length > 0 ? { models: keys.map((candidate) => getModelId(candidate)) } : {}),
    reasoning: { effort },
    ...routing?.openrouter,
  });
}
