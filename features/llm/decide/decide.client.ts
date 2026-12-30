/**
 * Polymorphic `LLM.decide` / `LLM.safeDecide` Execution Engine
 *
 * Compiles unified `DecideParams<M, Q>` into provider-native wire requests for:
 * - TypeSafe Jev (`POST https://api.typesafe.ai/v1/systemone`)
 * - Google Gemini Decision 1 (`POST https://generativelanguage.googleapis.com/v1beta/decisions`)
 * - OpenAI Decisions API (`POST https://api.openai.com/v1/decisions`)
 * - OpenRouter Decisions (`POST https://openrouter.ai/api/v1/decisions`)
 *
 * Normalizes responses into isomorphic `DecideResult<Q, M>` with `TokenUsage` and USD `cost`.
 */

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { getAppLogger } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { applyOpenRouterDeny } from '@app/utils/openrouter-deny';

import { getTypeSafeApiKey } from '../../typesafe/api-key';
import { getCostFromUsage } from '../utils/cost-calculator';
import { createDecisionSafetyBlockError, DecideHttpError, resolveDecisionProvider } from './decide.errors';
import { DECISION_PART_BRAND } from './decide.types';

import { z } from 'zod';

import type { TokenUsage } from '../clients/llm.class';
import type {
  BoundingBox,
  BoxAnswer,
  ChoiceAnswer,
  ChoiceCriterionValue,
  DecideAnswers,
  DecideParams,
  DecideResult,
  DecisionAnswer,
  DecisionInput,
  DecisionInputPart,
  DecisionModelKey,
  DecisionProvider,
  DecisionQuestionFor,
  DecisionQuestions,
  GoogleDecisionProviderOptions,
  NoulAnswer,
  NoulQuestion,
  OpenAIDecisionProviderOptions,
  OpenRouterDecisionModelKey,
  OpenRouterDecisionProviderOptions,
  RefusalAnswer,
  ScoreAnswer,
  TypeSafeProviderOptions,
} from './decide.types';
import type { DataContent } from '@ai-sdk/provider-utils';

const DEFAULT_TYPESAFE_URL = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_GOOGLE_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const decideLogger = getAppLogger('features', 'LLM', 'decide');
const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1/decisions';
const DEFAULT_OPENROUTER_URL = 'https://openrouter.ai/api/v1/decisions';

export type DecideFetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

let testFetcher: DecideFetcher | null = null;

/**
 * Hermetic test seam for overriding the underlying HTTP fetcher in unit tests.
 */
export function setDecideFetcherForTest(fetcher: DecideFetcher | null): void {
  testFetcher = fetcher;
}

// ═══════════════════════════════════════════════════════════════════════════
// Shared Normalization & Compilation Helpers
// ═══════════════════════════════════════════════════════════════════════════

function isSingleDecisionInputPart(item: unknown): boolean {
  return typeof item === 'object' && item !== null && (item as Record<symbol, unknown>)[DECISION_PART_BRAND] === true;
}

export function isDecisionInputPartArray<M extends DecisionModelKey>(
  input: DecisionInput<M>,
): input is readonly DecisionInputPart<M>[] {
  return Array.isArray(input) && input.length > 0 && input.every(isSingleDecisionInputPart);
}

function googleDecisionContentType(mediaType: string): 'audio' | 'document' | 'image' | 'video' {
  if (mediaType.startsWith('audio/')) return 'audio';
  if (mediaType.startsWith('image/')) return 'image';
  if (mediaType.startsWith('video/')) return 'video';
  if (mediaType === 'application/pdf') return 'document';
  decideLogger.error`Google Decision API rejected media type ${mediaType}`;
  const reason = `Google Decision API does not support media type "${mediaType}"`;
  throw Oops.Validation('不支持该文件格式，请更换后重试', reason);
}

function toGoogleDecisionContent(part: DecisionInputPart<DecisionModelKey>): Record<string, unknown> {
  if (part.type === 'text') {
    return { type: 'text', text: part.text };
  }
  const contentType = googleDecisionContentType(part.mediaType);
  const located = 'fileUri' in part ? { uri: part.fileUri } : { data: toBase64(part.data) };
  return {
    type: contentType,
    ...located,
    mime_type: part.mediaType,
    ...(contentType !== 'audio' && part.resolution ? { resolution: part.resolution } : {}),
  };
}

function toBase64(data: DataContent): string {
  if (typeof data === 'string') {
    if (data.startsWith('data:')) {
      const commaIndex = data.indexOf(',');
      return commaIndex >= 0 ? data.slice(commaIndex + 1) : data;
    }
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('base64');
  }
  if (data instanceof Uint8Array) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('base64');
  }
  throw Oops.Panic.Invariant('Unsupported binary DataContent format');
}

function toDataUrl(data: DataContent, mediaType: string): string {
  if (typeof data === 'string') {
    if (data.startsWith('data:') || data.startsWith('http://') || data.startsWith('https://')) {
      return data;
    }
    return `data:${mediaType};base64,${data}`;
  }
  return `data:${mediaType};base64,${toBase64(data)}`;
}

function compileNoulInstructions(question: NoulQuestion): string {
  if (!question.criteria || (!question.criteria.yes && !question.criteria.no)) {
    return question.instructions;
  }
  const lines = [question.instructions];
  if (question.criteria.yes) {
    lines.push(`Criteria for YES (true): ${question.criteria.yes}`);
  }
  if (question.criteria.no) {
    lines.push(`Criteria for NO (false): ${question.criteria.no}`);
  }
  return lines.join('\n');
}

function compileChoiceCriterionString(value: ChoiceCriterionValue | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  const parts: string[] = [];
  if (value.description) parts.push(value.description);
  if (value.notFor) parts.push(`Not for: ${value.notFor}`);
  if (value.examples && value.examples.length > 0) {
    parts.push(`Examples: ${value.examples.join('; ')}`);
  }
  return parts.join(' | ');
}

function computeChoiceAnswer<K extends string>(
  choiceKey: K,
  probabilities: Readonly<Record<K, number>>,
): ChoiceAnswer<K> {
  const entries = Object.entries(probabilities) as Array<[K, number]>;
  const sortedProbs = entries.map(([, p]) => p).sort((a, b) => b - a);
  const topProbability = probabilities[choiceKey];
  const runnerUpProbability = sortedProbs[1] ?? 0;
  const margin = Number(Math.max(0, topProbability - runnerUpProbability).toFixed(12));

  return {
    type: 'choice',
    choice: choiceKey,
    probabilities,
    topProbability,
    margin,
  };
}

function computeScoreAnswer(score: number, probabilities: readonly number[]): ScoreAnswer {
  const k = probabilities.length;
  const normalizedScore = k > 1 ? Number((score / (k - 1)).toFixed(12)) : 0;
  return {
    type: 'score',
    score,
    normalizedScore,
    probabilities,
  };
}

function normalizeScoreProbabilities(
  provider: DecisionProvider,
  questionKey: string,
  rawProbabilities: unknown,
  expectedLength: number,
): readonly number[] {
  if (Array.isArray(rawProbabilities)) {
    if (
      rawProbabilities.length === expectedLength &&
      rawProbabilities.every((item): item is number => typeof item === 'number' && Number.isFinite(item))
    ) {
      return rawProbabilities;
    }
    const ordered = new Array<number | undefined>(expectedLength).fill(undefined);
    for (const item of rawProbabilities) {
      if (item && typeof item === 'object') {
        const entry = item as { value?: unknown; label?: unknown; probability?: unknown };
        const idx =
          typeof entry.value === 'number'
            ? entry.value
            : typeof entry.label === 'string'
              ? Number.parseInt(entry.label, 10)
              : Number.NaN;
        if (
          Number.isInteger(idx) &&
          idx >= 0 &&
          idx < expectedLength &&
          typeof entry.probability === 'number' &&
          Number.isFinite(entry.probability)
        ) {
          ordered[idx] = entry.probability;
        }
      }
    }
    if (ordered.every((val): val is number => typeof val === 'number' && Number.isFinite(val))) {
      return ordered;
    }
    throw Oops.Panic.ExternalService(
      provider,
      `Malformed score probabilities for question "${questionKey}": expected ${expectedLength} finite numeric levels`,
    );
  }

  if (rawProbabilities && typeof rawProbabilities === 'object') {
    const record = rawProbabilities as Record<string, unknown>;
    const ordered = new Array<number>(expectedLength);
    for (let i = 0; i < expectedLength; i++) {
      const val = record[String(i)];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw Oops.Panic.ExternalService(
          provider,
          `Malformed score probabilities for question "${questionKey}": missing finite numeric level "${i}"`,
        );
      }
      ordered[i] = val;
    }
    return ordered;
  }

  throw Oops.Panic.ExternalService(
    provider,
    `Malformed score answer for question "${questionKey}": missing probabilities distribution`,
  );
}

function buildTokenUsage(modelKey: DecisionModelKey, inputTokens: number, cachedInputTokens = 0): TokenUsage {
  const totalInput = Math.max(0, inputTokens);
  const cachedRead = Math.min(Math.max(0, cachedInputTokens), totalInput);
  const noCacheTokens = Math.max(0, totalInput - cachedRead);

  const partialUsage = {
    inputTokens: totalInput,
    outputTokens: 0,
    inputTokenDetails: {
      noCacheTokens,
      cacheReadTokens: cachedRead,
      cacheWriteTokens: 0,
    },
  };

  const cost = getCostFromUsage(partialUsage, modelKey);

  return {
    inputTokens: totalInput,
    outputTokens: 0,
    totalTokens: totalInput,
    inputTokenDetails: {
      noCacheTokens,
      cacheReadTokens: cachedRead,
      cacheWriteTokens: 0,
    },
    ...(cost !== null ? { cost, costSource: 'estimated' } : {}),
  };
}

function toRefusalAnswer(
  params: { readonly id: string; readonly model: DecisionModelKey },
  questionKey: string,
  ...reasons: unknown[]
): RefusalAnswer {
  const reason = reasons.find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  decideLogger.warning`[LLM:refusal] id=${params.id}, model=${params.model}, question=${questionKey}, reason=${reason ?? '-'}`;
  return { type: 'refusal', ...(reason ? { reason } : {}) };
}

function resolveDecisionApiKey(
  envVarName: string,
  explicitKey: string | undefined,
  sysEnvValue: string | undefined,
  processEnvValue: string | undefined,
): string {
  for (const candidate of [explicitKey, sysEnvValue, processEnvValue]) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  throw Oops.Panic.Config(`${envVarName} is not configured`);
}

/** Decodes a provider's value with `schema`; a failure names each field below `at` and keeps the Zod error as cause. */
function decodeDecisionResponse<T>(
  provider: DecisionProvider,
  schema: z.ZodType<T>,
  value: unknown,
  ...at: string[]
): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues
    .map((issue) => `${[...at, ...issue.path].join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  throw Oops.Panic.ExternalService(provider, `Malformed Decision API response: ${issues}`, { cause: parsed.error });
}

const modelNameSchema = z.string().min(1).optional();
const tokenCountSchema = z.number().min(0).optional();
const answerSchema = z.record(z.string(), z.unknown());
/** A probability, a confidence, or a box edge normalized to the image. */
const probabilitySchema = z.number().min(0).max(1);
const distributionSchema = z.record(z.string(), probabilitySchema);
const answersByNameSchema = z.record(z.string(), answerSchema).optional();

async function postDecisionRequest(
  provider: DecisionProvider,
  modelKey: DecisionModelKey,
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const fetcher = testFetcher ?? ApiFetcher.fetch;
  const response = await fetcher(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    let parsedBody: unknown;
    try {
      const text = await response.text();
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = text;
      }
    } catch {
      parsedBody = null;
    }

    throw new DecideHttpError(
      provider,
      modelKey,
      response.status,
      parsedBody,
      `${provider} Decision API failed with status ${response.status}`,
    );
  }

  return response.json();
}

// ═══════════════════════════════════════════════════════════════════════════
// 1. TypeSafe Jev Adapter (`/v1/systemone`)
// ═══════════════════════════════════════════════════════════════════════════

const TypeSafeWireResponseSchema = z.object({
  model: modelNameSchema,
  answers: answersByNameSchema,
  usage: z.object({ input_tokens: tokenCountSchema }).optional(),
});

async function executeTypeSafeDecide<M extends DecisionModelKey, Q extends DecisionQuestions<M>>(
  params: DecideParams<M, Q>,
  signal?: AbortSignal,
): Promise<DecideResult<Q, M>> {
  const tsOptions = (params.providerOptions as { typesafe?: TypeSafeProviderOptions } | undefined)?.typesafe;
  const explicitKey = tsOptions?.apiKey?.trim();
  const apiKey = explicitKey && explicitKey.length > 0 ? explicitKey : getTypeSafeApiKey();
  const url = tsOptions?.baseUrl ?? DEFAULT_TYPESAFE_URL;
  const modelId = params.model.slice('typesafe:'.length);

  let state: unknown;
  const assets: Record<string, string> = {};

  if (typeof params.input === 'string') {
    state = params.input;
  } else if (isDecisionInputPartArray(params.input)) {
    const textChunks: string[] = [];
    const autoAssetTags: string[] = [];
    let imageIdx = 0;

    for (const part of params.input) {
      if (part.type === 'text') {
        textChunks.push(part.text);
      } else {
        if ('fileUri' in part) {
          throw Oops.Panic.Invariant('TypeSafe Jev does not support fileUri parts; use inline D.image()');
        }
        const assetKey = part.key ?? `image_${imageIdx++}`;
        assets[assetKey] = toDataUrl(part.data, part.mediaType);
        autoAssetTags.push(`<asset:${assetKey}>`);
      }
    }

    const joinedText = textChunks.join('\n');
    const missingTags = autoAssetTags.filter((tag) => !joinedText.includes(tag));
    state = [joinedText, ...missingTags].filter((s) => s.length > 0).join('\n');
  } else {
    state = params.input;
  }

  const wireQuestions: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(params.questions)) {
    if (q.type === 'noul') {
      wireQuestions[key] = {
        type: 'noul',
        instructions: q.instructions,
        ...(q.criteria
          ? {
              criteria: {
                true: q.criteria.yes ?? null,
                false: q.criteria.no ?? null,
              },
            }
          : {}),
      };
    } else if (q.type === 'choice') {
      const wireCriteria: Record<string, unknown> = {};
      for (const [choiceKey, val] of Object.entries(q.criteria)) {
        if (val && typeof val === 'object') {
          wireCriteria[choiceKey] = {
            ...(val.description ? { description: val.description } : {}),
            ...(val.notFor ? { not_for: val.notFor } : {}),
            ...(val.examples ? { examples: [...val.examples] } : {}),
          };
        } else {
          wireCriteria[choiceKey] = val ?? null;
        }
      }
      wireQuestions[key] = {
        type: 'choice',
        instructions: q.instructions,
        criteria: wireCriteria,
      };
    } else if (q.type === 'score') {
      wireQuestions[key] = {
        type: 'score',
        instructions: q.instructions,
        criteria: [...q.criteria],
      };
    } else {
      wireQuestions[key] = {
        type: 'box',
        instructions: q.instructions,
      };
    }
  }

  const hasAssets = Object.keys(assets).length > 0;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    ...(hasAssets ? { 'TypeSafe-Danger-Zone-Images': 'true' } : {}),
    ...(tsOptions?.longContext ? { 'TypeSafe-Danger-Zone-Long-Context': 'true' } : {}),
  };

  const wireBody: Record<string, unknown> = {
    model: modelId,
    state,
    ...(hasAssets ? { assets } : {}),
    questions: wireQuestions,
  };

  const raw = decodeDecisionResponse(
    'typesafe',
    TypeSafeWireResponseSchema,
    await postDecisionRequest('typesafe', params.model, url, headers, wireBody, signal),
  );

  const rawAnswers = raw.answers ?? {};
  const normalizedAnswers: Record<string, DecisionAnswer> = {};

  for (const [key, q] of Object.entries(params.questions)) {
    const rawAns = rawAnswers[key];
    if (!rawAns) {
      throw Oops.Panic.ExternalService('typesafe', `Missing answer for question "${key}" in TypeSafe response`);
    }
    normalizedAnswers[key] = normalizeProviderAnswer('typesafe', key, q, rawAns);
  }

  const inputTokens = raw.usage?.input_tokens ?? 0;

  return {
    answers: normalizedAnswers as DecideAnswers<Q, M>,
    usage: buildTokenUsage(params.model, inputTokens, 0),
    model: raw.model ?? modelId,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Google Gemini Decision 1 Adapter (`/v1beta/decisions`)
// ═══════════════════════════════════════════════════════════════════════════

const GoogleWireResponseSchema = z.object({
  model: modelNameSchema,
  answers: answersByNameSchema,
  promptFeedback: z
    .object({ blockReason: z.string().optional(), blockReasonMessage: z.string().optional() })
    .optional(),
  block_reason: z.string().optional(),
  usage_metadata: z
    .object({
      prompt_token_count: tokenCountSchema,
      cached_content_token_count: tokenCountSchema,
      total_token_count: tokenCountSchema,
    })
    .optional(),
  usage: z
    .object({
      input_tokens: tokenCountSchema,
      total_input_tokens: tokenCountSchema,
      total_tokens: tokenCountSchema,
      cached_tokens: tokenCountSchema,
      total_cached_tokens: tokenCountSchema,
      input_tokens_details: z.object({ cached_tokens: tokenCountSchema }).optional(),
    })
    .optional(),
});

async function executeGoogleDecide<M extends DecisionModelKey, Q extends DecisionQuestions<M>>(
  params: DecideParams<M, Q>,
  signal?: AbortSignal,
): Promise<DecideResult<Q, M>> {
  const googleOpts = (params.providerOptions as { google?: GoogleDecisionProviderOptions } | undefined)?.google;
  const apiKey = resolveDecisionApiKey(
    'AI_GOOGLE_API_KEY',
    googleOpts?.apiKey,
    SysEnv.AI_GOOGLE_API_KEY,
    process.env.AI_GOOGLE_API_KEY,
  );
  const url = googleOpts?.baseUrl ?? DEFAULT_GOOGLE_URL;
  const modelId = params.model.slice('google:'.length);

  let wireInput: unknown;
  if (typeof params.input === 'string') {
    wireInput = params.input;
  } else if (isDecisionInputPartArray(params.input)) {
    wireInput = params.input.map((part) => toGoogleDecisionContent(part));
  } else {
    wireInput = JSON.stringify(params.input);
  }

  const wireQuestions: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(params.questions)) {
    if (q.type === 'noul') {
      wireQuestions[key] = {
        type: 'noul',
        instructions: compileNoulInstructions(q),
      };
    } else if (q.type === 'choice') {
      const wireCriteria: Record<string, string> = {};
      for (const [choiceKey, val] of Object.entries(q.criteria)) {
        wireCriteria[choiceKey] = compileChoiceCriterionString(val);
      }
      wireQuestions[key] = {
        type: 'choice',
        instructions: q.instructions,
        criteria: wireCriteria,
      };
    } else if (q.type === 'score') {
      wireQuestions[key] = {
        type: 'score',
        instructions: q.instructions,
        criteria: [...q.criteria],
      };
    } else {
      throw Oops.Panic.Invariant(`Google Decision API does not support question type "${q.type}"`);
    }
  }

  const body = await postDecisionRequest(
    'google',
    params.model,
    url,
    { 'x-goog-api-key': apiKey },
    {
      model: modelId,
      input: wireInput,
      questions: wireQuestions,
    },
    signal,
  );

  const raw = decodeDecisionResponse('google', GoogleWireResponseSchema, body);

  const blockReason = raw.promptFeedback?.blockReason ?? raw.block_reason;
  if (blockReason) {
    throw createDecisionSafetyBlockError(params.model, raw.promptFeedback?.blockReasonMessage ?? blockReason);
  }

  const rawAnswers = raw.answers ?? {};
  const normalizedAnswers: Record<string, DecisionAnswer> = {};

  for (const [key, q] of Object.entries(params.questions)) {
    const rawAns = rawAnswers[key];
    if (!rawAns) {
      throw Oops.Panic.ExternalService('google', `Missing answer for question "${key}" in Google Decision response`);
    }
    normalizedAnswers[key] = normalizeProviderAnswer('google', key, q, rawAns);
  }

  const inputTokens =
    raw.usage_metadata?.prompt_token_count ??
    raw.usage?.total_input_tokens ??
    raw.usage?.input_tokens ??
    raw.usage?.total_tokens ??
    0;
  const cachedTokens =
    raw.usage_metadata?.cached_content_token_count ??
    raw.usage?.total_cached_tokens ??
    raw.usage?.cached_tokens ??
    raw.usage?.input_tokens_details?.cached_tokens ??
    0;

  return {
    answers: normalizedAnswers as DecideAnswers<Q, M>,
    usage: buildTokenUsage(params.model, inputTokens, cachedTokens),
    model: raw.model ?? modelId,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 3. OpenAI Decisions API Adapter (`/v1/decisions`)
// ═══════════════════════════════════════════════════════════════════════════

const OpenAIWireResponseSchema = z.object({
  id: z.string().optional(),
  model: modelNameSchema,
  answers: z.array(answerSchema).optional(),
  decisions: z.array(answerSchema).optional(),
  usage: z
    .object({
      input_tokens: tokenCountSchema,
      input_tokens_details: z.object({ cached_tokens: tokenCountSchema }).optional(),
    })
    .optional(),
});

async function executeOpenAIDecide<M extends DecisionModelKey, Q extends DecisionQuestions<M>>(
  params: DecideParams<M, Q>,
  signal?: AbortSignal,
): Promise<DecideResult<Q, M>> {
  const openaiOpts = (params.providerOptions as { openai?: OpenAIDecisionProviderOptions } | undefined)?.openai;
  const apiKey = resolveDecisionApiKey(
    'AI_OPENAI_API_KEY',
    openaiOpts?.apiKey,
    SysEnv.AI_OPENAI_API_KEY,
    process.env.AI_OPENAI_API_KEY,
  );
  const url = openaiOpts?.baseUrl ?? DEFAULT_OPENAI_URL;
  const modelId = params.model.slice('openai:'.length);

  let wireInput: unknown;
  if (typeof params.input === 'string') {
    wireInput = params.input;
  } else if (isDecisionInputPartArray(params.input)) {
    const contentParts = params.input.map((part) => {
      if (part.type === 'text') {
        return { type: 'input_text', text: part.text };
      }
      if ('fileUri' in part) {
        throw Oops.Panic.Invariant('OpenAI Decisions API does not support fileUri parts; use D.image()');
      }
      return {
        type: 'input_image',
        image_url: toDataUrl(part.data, part.mediaType),
      };
    });
    wireInput = [{ role: 'user', content: contentParts }];
  } else {
    wireInput = JSON.stringify(params.input);
  }

  const wireQuestions: Array<Record<string, unknown>> = [];
  for (const [name, q] of Object.entries(params.questions)) {
    if (q.type === 'noul') {
      wireQuestions.push({
        type: 'predicate',
        name,
        instructions: compileNoulInstructions(q),
      });
    } else if (q.type === 'choice') {
      const choices = Object.entries(q.criteria).map(([value, crit]) => {
        const description = compileChoiceCriterionString(crit);
        return description ? { value, description } : { value };
      });
      wireQuestions.push({
        type: 'choice',
        name,
        instructions: q.instructions,
        choices,
      });
    } else if (q.type === 'score') {
      const levels = q.criteria.map((description, idx) => ({
        label: String(idx),
        description,
      }));
      wireQuestions.push({
        type: 'score',
        name,
        instructions: q.instructions,
        levels,
      });
    } else {
      throw Oops.Panic.Invariant(`OpenAI Decisions API does not support question type "${q.type}"`);
    }
  }

  const body = await postDecisionRequest(
    'openai',
    params.model,
    url,
    { Authorization: `Bearer ${apiKey}` },
    {
      model: modelId,
      input: wireInput,
      questions: wireQuestions,
    },
    signal,
  );

  const raw = decodeDecisionResponse('openai', OpenAIWireResponseSchema, body);

  const answerItems = raw.answers ?? raw.decisions ?? [];
  const answerByName = new Map<string, Record<string, unknown>>();
  for (const item of answerItems) {
    if (typeof item.name === 'string') {
      answerByName.set(item.name, item);
    }
  }

  const normalizedAnswers: Record<string, DecisionAnswer> = {};
  for (const [name, q] of Object.entries(params.questions)) {
    const rawAns = answerByName.get(name);
    if (!rawAns) {
      throw Oops.Panic.ExternalService('openai', `Missing answer for question "${name}" in OpenAI Decisions response`);
    }
    if (rawAns.type === 'refusal') {
      normalizedAnswers[name] = toRefusalAnswer(params, name, rawAns.reason, rawAns.message);
      continue;
    }
    normalizedAnswers[name] = normalizeProviderAnswer('openai', name, q, rawAns);
  }

  const inputTokens = raw.usage?.input_tokens ?? 0;
  const cachedTokens = raw.usage?.input_tokens_details?.cached_tokens ?? 0;

  return {
    answers: normalizedAnswers as DecideAnswers<Q, M>,
    usage: buildTokenUsage(params.model, inputTokens, cachedTokens),
    model: raw.model ?? modelId,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. OpenRouter Decisions Adapter (`/api/v1/decisions`)
// ═══════════════════════════════════════════════════════════════════════════

/** `DecisionsV1Response` of OpenRouter's OpenAPI document, narrowed to the question types sent from here. */
const OpenRouterWireAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('noul'), noul: probabilitySchema }),
  // `probabilities` is optional in the document; our answer types cannot be built without it.
  z.object({ type: z.literal('choice'), choice: z.string().min(1), probabilities: distributionSchema }),
  z.object({ type: z.literal('score'), score: z.number().min(0), probabilities: distributionSchema }),
  z.object({ type: z.literal('refusal'), reason: z.string().optional() }),
]);
type OpenRouterWireAnswer = z.infer<typeof OpenRouterWireAnswerSchema>;

const reportedTokenCountSchema = z.number().int().min(0);

const OpenRouterWireResponseSchema = z.object({
  model: z.string().min(1),
  answers: z.record(z.string(), OpenRouterWireAnswerSchema),
  usage: z.object({
    input_tokens: reportedTokenCountSchema,
    output_tokens: reportedTokenCountSchema,
    input_tokens_details: z.object({ cached_tokens: reportedTokenCountSchema }).optional(),
    // An unusable cost is left out of the usage; it is not a reason to lose the answers.
    cost: z.unknown().optional(),
  }),
});

/** The one upstream each OpenRouter decision model may be served by. A new model key has to declare its own. */
const OPENROUTER_DECISION_PROVIDER_ONLY: Readonly<Record<OpenRouterDecisionModelKey, readonly [string, ...string[]]>> =
  {
    'openrouter:google/gemini-decision-2': ['google-vertex'],
    'openrouter:openai/gpt-6-luna-decisions': ['openai'],
  };

/** Only the cost OpenRouter reports is used; there is no local price for these models, so nothing is estimated. */
function buildReportedUsage(usage: z.infer<typeof OpenRouterWireResponseSchema>['usage']): TokenUsage {
  const inputTokens = usage.input_tokens;
  const outputTokens = usage.output_tokens;
  const cacheReadTokens = Math.min(usage.input_tokens_details?.cached_tokens ?? 0, inputTokens);
  const cost = usage.cost;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    inputTokenDetails: {
      noCacheTokens: inputTokens - cacheReadTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
    },
    ...(typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? { cost, costSource: 'reported' } : {}),
  };
}

async function executeOpenRouterDecide<M extends DecisionModelKey, Q extends DecisionQuestions<M>>(
  params: DecideParams<M, Q>,
  signal?: AbortSignal,
): Promise<DecideResult<Q, M>> {
  const openrouterOpts = (params.providerOptions as { openrouter?: OpenRouterDecisionProviderOptions } | undefined)
    ?.openrouter;
  const apiKey = resolveDecisionApiKey(
    'AI_OPENROUTER_API_KEY',
    openrouterOpts?.apiKey,
    SysEnv.AI_OPENROUTER_API_KEY,
    process.env.AI_OPENROUTER_API_KEY,
  );
  const url = openrouterOpts?.baseUrl ?? DEFAULT_OPENROUTER_URL;
  const modelId = params.model.slice('openrouter:'.length);
  if (!Object.hasOwn(OPENROUTER_DECISION_PROVIDER_ONLY, params.model)) {
    throw Oops.Panic.Invariant(`No upstream is declared for OpenRouter decision model "${params.model}"`);
  }
  const upstreams = OPENROUTER_DECISION_PROVIDER_ONLY[params.model as OpenRouterDecisionModelKey];

  let state: unknown;
  if (isDecisionInputPartArray(params.input)) {
    // In a `state` array OpenRouter takes text as a bare string, not as a `{ type: 'text' }` object.
    state = params.input.map((part) => {
      if (part.type === 'text') return part.text;
      if ('fileUri' in part) {
        throw Oops.Panic.Invariant('OpenRouter Decisions API does not support fileUri parts; use D.image()');
      }
      return { type: 'image_url', image_url: { url: toDataUrl(part.data, part.mediaType) } };
    });
  } else {
    state = params.input;
  }

  const wireQuestions: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(params.questions)) {
    if (q.type === 'noul') {
      wireQuestions[key] = {
        type: 'noul',
        instructions: q.instructions,
        ...(q.criteria ? { criteria: { true: q.criteria.yes ?? null, false: q.criteria.no ?? null } } : {}),
      };
    } else if (q.type === 'choice') {
      const wireCriteria: Record<string, string | null> = {};
      for (const [choiceKey, val] of Object.entries(q.criteria)) {
        // Rich criteria are flattened: the OpenAI backend behind this route rejects nested objects.
        wireCriteria[choiceKey] = val === null || val === undefined ? null : compileChoiceCriterionString(val);
      }
      wireQuestions[key] = { type: 'choice', instructions: q.instructions, criteria: wireCriteria };
    } else if (q.type === 'score') {
      wireQuestions[key] = { type: 'score', instructions: q.instructions, criteria: [...q.criteria] };
    } else {
      throw Oops.Panic.Invariant(`OpenRouter Decisions API does not support question type "${q.type}"`);
    }
  }

  // Data policy, with no switch for the caller:
  // - `only` pins the upstream, so a second host added by OpenRouter later is not used without a code change.
  // - `zdr: true` routes only to endpoints on OpenRouter's zero-data-retention list.
  // - `data_collection: 'deny'` excludes providers that may train on the request.
  // Zero data retention does not always mean "nothing is kept". `/api/v1/endpoints/zdr` lists
  // `openai/gpt-6-luna-decisions` (tag `openai`) with `safety_retention: true`, so that upstream may still retain some
  // content for abuse and safety monitoring; `google/gemini-decision-2` (tag `google-vertex/global`) is listed with
  // `safety_retention: false`.
  const wireBody = applyOpenRouterDeny({
    model: modelId,
    state,
    questions: wireQuestions,
    provider: { only: [...upstreams], zdr: true },
  });

  const body = await postDecisionRequest(
    'openrouter',
    params.model,
    url,
    { Authorization: `Bearer ${apiKey}` },
    wireBody,
    signal,
  );
  const raw = decodeDecisionResponse('openrouter', OpenRouterWireResponseSchema, body);

  const normalizedAnswers: Record<string, DecisionAnswer> = {};

  for (const [key, q] of Object.entries(params.questions)) {
    const answer = raw.answers[key];
    if (!answer) {
      throw Oops.Panic.ExternalService(
        'openrouter',
        `Missing answer for question "${key}" in OpenRouter Decisions response`,
      );
    }
    normalizedAnswers[key] =
      answer.type === 'refusal' ? toRefusalAnswer(params, key, answer.reason) : toOpenRouterAnswer(key, q, answer);
  }

  return {
    answers: normalizedAnswers as DecideAnswers<Q, M>,
    usage: buildReportedUsage(raw.usage),
    model: raw.model,
  };
}

function toOpenRouterAnswer(
  questionKey: string,
  question: DecisionQuestionFor<DecisionModelKey>,
  answer: Exclude<OpenRouterWireAnswer, { type: 'refusal' }>,
): DecisionAnswer {
  if (question.type === 'noul' && answer.type === 'noul') return { type: 'noul', probability: answer.noul };
  if (question.type === 'choice' && answer.type === 'choice') {
    return toChoiceAnswer('openrouter', questionKey, question.criteria, answer.choice, answer.probabilities);
  }
  if (question.type === 'score' && answer.type === 'score') {
    const levels = question.criteria.length;
    const scoreSchema = z.number().max(levels - 1);
    const score = decodeDecisionResponse('openrouter', scoreSchema, answer.score, 'answers', questionKey, 'score');
    return computeScoreAnswer(
      score,
      normalizeScoreProbabilities('openrouter', questionKey, answer.probabilities, levels),
    );
  }
  throw Oops.Panic.ExternalService(
    'openrouter',
    `Unexpected answer type for ${question.type} question "${questionKey}"`,
  );
}

// ═══════════════════════════════════════════════════════════════════════════
// Unified Answer Normalizer
// ═══════════════════════════════════════════════════════════════════════════

/** The `type` values a provider may put on the answer to each question type (OpenAI calls `noul` a `predicate`). */
const ANSWER_TYPES: Readonly<Record<DecisionQuestionFor<DecisionModelKey>['type'], readonly [string, ...string[]]>> = {
  noul: ['noul', 'predicate'],
  choice: ['choice'],
  score: ['score'],
  box: ['box'],
};

function toChoiceAnswer(
  provider: DecisionProvider,
  questionKey: string,
  criteria: Readonly<Record<string, unknown>>,
  choiceKey: string,
  reported: Readonly<Record<string, number>>,
): ChoiceAnswer {
  const probsRecord: Record<string, number> = {};
  for (const optionKey of Object.keys(criteria)) {
    const p = reported[optionKey];
    if (p === undefined) {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed choice answer for question "${questionKey}": missing finite probability for option "${optionKey}"`,
      );
    }
    probsRecord[optionKey] = p;
  }

  if (probsRecord[choiceKey] === undefined) {
    throw Oops.Panic.ExternalService(
      provider,
      `Malformed choice answer for question "${questionKey}": the winning choice has no probability`,
      { cause: new Error(`Winning choice "${choiceKey}" is not an option of the question`) },
    );
  }

  return computeChoiceAnswer(choiceKey, probsRecord);
}

/** TypeSafe, Google and OpenAI answers; OpenRouter's are decoded by their own schema. */
function normalizeProviderAnswer(
  provider: DecisionProvider,
  questionKey: string,
  question: DecisionQuestionFor<DecisionModelKey>,
  rawAns: Record<string, unknown>,
): DecisionAnswer {
  const decode = <T>(schema: z.ZodType<T>, value: unknown, field: string): T =>
    decodeDecisionResponse(provider, schema, value, 'answers', questionKey, field);

  // Where a provider sends `type`, it has to match the question.
  if (rawAns.type !== undefined) decode(z.enum(ANSWER_TYPES[question.type]), rawAns.type, 'type');

  if (question.type === 'noul') {
    const probability =
      typeof rawAns.probability === 'number' && Number.isFinite(rawAns.probability)
        ? rawAns.probability
        : typeof rawAns.noul === 'number' && Number.isFinite(rawAns.noul)
          ? rawAns.noul
          : undefined;
    if (probability === undefined) {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed noul answer for question "${questionKey}": missing finite numeric probability`,
      );
    }
    const answer: NoulAnswer = { type: 'noul', probability: decode(probabilitySchema, probability, 'probability') };
    return answer;
  }

  if (question.type === 'choice') {
    const choiceKey = typeof rawAns.choice === 'string' && rawAns.choice.length > 0 ? rawAns.choice : undefined;
    if (!choiceKey) {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed choice answer for question "${questionKey}": missing non-empty string choice`,
      );
    }

    const rawProbs = rawAns.probabilities;
    if (!rawProbs || typeof rawProbs !== 'object') {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed choice answer for question "${questionKey}": missing probabilities distribution`,
      );
    }

    const parsedProbs: Record<string, number> = {};
    if (Array.isArray(rawProbs)) {
      for (const item of rawProbs) {
        if (!item || typeof item !== 'object') {
          throw Oops.Panic.ExternalService(
            provider,
            `Malformed choice probability entry for question "${questionKey}"`,
          );
        }
        const entry = item as { value?: unknown; probability?: unknown };
        if (
          typeof entry.value !== 'string' ||
          typeof entry.probability !== 'number' ||
          !Number.isFinite(entry.probability)
        ) {
          throw Oops.Panic.ExternalService(
            provider,
            `Malformed choice probability entry for question "${questionKey}": expected string value and finite probability`,
          );
        }
        parsedProbs[entry.value] = entry.probability;
      }
    } else {
      for (const [k, v] of Object.entries(rawProbs as Record<string, unknown>)) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw Oops.Panic.ExternalService(
            provider,
            `Malformed choice probability for question "${questionKey}" option "${k}": expected finite number`,
          );
        }
        parsedProbs[k] = v;
      }
    }

    return toChoiceAnswer(
      provider,
      questionKey,
      question.criteria,
      choiceKey,
      decode(distributionSchema, parsedProbs, 'probabilities'),
    );
  }

  if (question.type === 'score') {
    if (typeof rawAns.score !== 'number' || !Number.isFinite(rawAns.score)) {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed score answer for question "${questionKey}": missing finite numeric score`,
      );
    }
    const probabilities = normalizeScoreProbabilities(
      provider,
      questionKey,
      rawAns.probabilities,
      question.criteria.length,
    );
    // Every value the provider sent, not only the levels the question declares.
    const sent = Object.entries(rawAns.probabilities as object).map(([key, item]: [string, unknown]) => [
      key,
      typeof item === 'object' && item !== null && 'probability' in item ? item.probability : item,
    ]);
    decode(distributionSchema, Object.fromEntries(sent), 'probabilities');
    const scoreSchema = z
      .number()
      .min(0)
      .max(question.criteria.length - 1);
    return computeScoreAnswer(decode(scoreSchema, rawAns.score, 'score'), probabilities);
  }

  if (typeof rawAns.confidence !== 'number' || !Number.isFinite(rawAns.confidence)) {
    throw Oops.Panic.ExternalService(
      provider,
      `Malformed box answer for question "${questionKey}": missing finite numeric confidence`,
    );
  }

  const rawBox = rawAns.box as BoundingBox | null | undefined;
  if (rawBox !== null && rawBox !== undefined) {
    if (
      typeof rawBox !== 'object' ||
      typeof rawBox.top !== 'number' ||
      !Number.isFinite(rawBox.top) ||
      typeof rawBox.bottom !== 'number' ||
      !Number.isFinite(rawBox.bottom) ||
      typeof rawBox.left !== 'number' ||
      !Number.isFinite(rawBox.left) ||
      typeof rawBox.right !== 'number' ||
      !Number.isFinite(rawBox.right)
    ) {
      throw Oops.Panic.ExternalService(
        provider,
        `Malformed box coordinates for question "${questionKey}": expected finite top/bottom/left/right numbers`,
      );
    }
  }

  const confidence = decode(probabilitySchema, rawAns.confidence, 'confidence');
  if (rawBox) {
    decode(z.array(probabilitySchema), [rawBox.top, rawBox.bottom, rawBox.left, rawBox.right], 'box');
  }

  const boxAnswer: BoxAnswer = {
    type: 'box',
    box: rawBox
      ? {
          top: rawBox.top,
          bottom: rawBox.bottom,
          left: rawBox.left,
          right: rawBox.right,
        }
      : null,
    confidence,
  };
  return boxAnswer;
}

// ═══════════════════════════════════════════════════════════════════════════
// Public Entry Point for `LLM.safeDecide` / `LLM.decide`
// ═══════════════════════════════════════════════════════════════════════════

export async function executeDecide<const M extends DecisionModelKey, const Q extends DecisionQuestions<M>>(
  params: DecideParams<M, Q>,
  signal?: AbortSignal,
): Promise<DecideResult<Q, M>> {
  const questionKeys = Object.keys(params.questions);
  if (questionKeys.length === 0) {
    throw Oops.Panic.Invariant('LLM.decide requires at least one question in `questions`');
  }

  const provider = resolveDecisionProvider(params.model);
  switch (provider) {
    case 'typesafe':
      return executeTypeSafeDecide(params, signal);
    case 'google':
      return executeGoogleDecide(params, signal);
    case 'openai':
      return executeOpenAIDecide(params, signal);
    case 'openrouter':
      return executeOpenRouterDecide(params, signal);
  }
}
