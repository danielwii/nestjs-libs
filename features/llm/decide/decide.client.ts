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
import { isPlainRecord } from '../clients/error-diagnostics';
import { getCostFromUsage } from '../utils/cost-calculator';
import { createDecisionSafetyBlockError, DecideHttpError, resolveDecisionProvider } from './decide.errors';
import { DECISION_PART_BRAND } from './decide.types';

import { z } from 'zod';

import type { TokenUsage } from '../clients/llm.class';
import type {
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

function rejectDecisionResponse(provider: DecisionProvider, problem: string, options?: { cause: unknown }): never {
  throw Oops.Panic.ExternalService(provider, `Malformed Decision API response: ${problem}`, options);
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
  rejectDecisionResponse(provider, issues, { cause: parsed.error });
}

const plainRecordSchema = z.custom<Record<string, unknown>>(isPlainRecord);

/**
 * Decodes an object that has to hold exactly the keys asked for. The keys are read off the parsed JSON itself, because
 * `z.record()` drops a `__proto__` key before it validates anything.
 */
function decodeExactOwnRecord<T>(
  provider: DecisionProvider,
  raw: unknown,
  expectedKeys: readonly string[],
  valueSchema: z.ZodType<T>,
  ...at: string[]
): Map<string, T> {
  const record = decodeDecisionResponse(provider, plainRecordSchema, raw, ...at);
  const missing = expectedKeys.find((key) => !Object.hasOwn(record, key));
  if (missing !== undefined) rejectDecisionResponse(provider, `${[...at, missing].join('.')}: missing required key`);
  // Every key asked for is there, so any further one was not. Its name is the provider's text and is not repeated.
  if (Object.keys(record).length !== expectedKeys.length) {
    rejectDecisionResponse(provider, `${at.join('.')}: unexpected key`);
  }
  return new Map(
    expectedKeys.map((key) => [key, decodeDecisionResponse(provider, valueSchema, record[key], ...at, key)]),
  );
}

/** The same rule for a list whose entries name their own key: each key asked for exactly once, and no other. */
function decodeExactKeyedArray<TItem, TKey extends string | number>(
  provider: DecisionProvider,
  raw: unknown,
  expectedKeys: readonly TKey[],
  itemSchema: z.ZodType<TItem>,
  getKey: (item: TItem) => TKey,
  ...at: string[]
): Map<TKey, TItem> {
  const expected = new Set(expectedKeys);
  const found = new Map<TKey, TItem>();
  for (const [index, entry] of decodeDecisionResponse(provider, z.array(z.unknown()), raw, ...at).entries()) {
    const item = decodeDecisionResponse(provider, itemSchema, entry, ...at, String(index));
    const key = getKey(item);
    if (!expected.has(key) || found.has(key)) {
      rejectDecisionResponse(provider, `${[...at, index].join('.')}: not asked for, or listed twice`);
    }
    found.set(key, item);
  }
  return new Map(
    expectedKeys.map((key) => {
      const item = found.get(key);
      if (item === undefined) rejectDecisionResponse(provider, `${[...at, key].join('.')}: missing required key`);
      return [key, item];
    }),
  );
}

const modelNameSchema = z.string().min(1).optional();
const tokenCountSchema = z.number().min(0).optional();
/** A probability, a confidence, or a box edge normalized to the image. */
const probabilitySchema = z.number().min(0).max(1);
const confidenceSchema = probabilitySchema.optional();

// ── Answer schemas ──
// Not `.strict()`: a field that says nothing about the answer (an id, a note) is dropped, not refused.

const forbiddenField = z.undefined().optional();
/** The fields that carry an answer's value. A schema overrides its own; any other one contradicts the `type`. */
const noOtherValueFields = {
  noul: forbiddenField,
  probability: forbiddenField,
  choice: forbiddenField,
  probabilities: forbiddenField,
  score: forbiddenField,
  box: forbiddenField,
  legend: forbiddenField,
};

const noulAnswerSchema = z.object({
  ...noOtherValueFields,
  type: z.literal('noul'),
  noul: probabilitySchema,
  confidence: confidenceSchema,
});
/** `probabilities` is decoded against the options of the question. */
const choiceAnswerSchema = z.object({
  ...noOtherValueFields,
  type: z.literal('choice'),
  choice: z.string(),
  probabilities: z.unknown(),
  confidence: confidenceSchema,
});
/** `probabilities` and `legend` are decoded against the levels of the question. */
function scoreAnswerSchema(levels: number) {
  return z.object({
    ...noOtherValueFields,
    type: z.literal('score'),
    score: z
      .number()
      .min(0)
      .max(levels - 1),
    probabilities: z.unknown(),
    legend: z.unknown().optional(),
    confidence: confidenceSchema,
  });
}
/** A level's description, echoed back as the text or JSON it was sent as. */
const scoreLegendValueSchema = z.union([z.string(), z.array(z.unknown()), plainRecordSchema]);
const boxAnswerSchema = z.object({
  ...noOtherValueFields,
  type: z.literal('box'),
  box: z
    .object({ top: probabilitySchema, bottom: probabilitySchema, left: probabilitySchema, right: probabilitySchema })
    .nullable(),
  confidence: probabilitySchema,
});
const refusalAnswerSchema = z.object({
  ...noOtherValueFields,
  type: z.literal('refusal'),
  reason: z.string().optional(),
  confidence: forbiddenField,
});

/** Picks the refusal schema; the schema then checks the whole answer. */
function declaresRefusal(answer: unknown): boolean {
  return isPlainRecord(answer) && answer.type === 'refusal';
}

function toChoiceAnswer(
  provider: DecisionProvider,
  questionKey: string,
  choice: string,
  probabilities: ReadonlyMap<string, number>,
): ChoiceAnswer {
  if (!probabilities.has(choice)) {
    rejectDecisionResponse(provider, `answers.${questionKey}.choice: not one of the options of the question`, {
      cause: new Error(`Winning choice "${choice}" is not an option of the question`),
    });
  }
  return computeChoiceAnswer(choice, Object.fromEntries(probabilities));
}

/** One answer from a provider that keys them by question name (TypeSafe, Google, OpenRouter). */
function decodeNamedAnswer(
  provider: DecisionProvider,
  questionKey: string,
  question: DecisionQuestionFor<DecisionModelKey>,
  raw: unknown,
): DecisionAnswer {
  const at = ['answers', questionKey];

  if (question.type === 'noul') {
    return { type: 'noul', probability: decodeDecisionResponse(provider, noulAnswerSchema, raw, ...at).noul };
  }

  if (question.type === 'choice') {
    const answer = decodeDecisionResponse(provider, choiceAnswerSchema, raw, ...at);
    const probabilities = decodeExactOwnRecord(
      provider,
      answer.probabilities,
      Object.keys(question.criteria),
      probabilitySchema,
      ...at,
      'probabilities',
    );
    return toChoiceAnswer(provider, questionKey, answer.choice, probabilities);
  }

  if (question.type === 'score') {
    const answer = decodeDecisionResponse(provider, scoreAnswerSchema(question.criteria.length), raw, ...at);
    const levels = question.criteria.map((_, level) => String(level));
    // Google may also list the level probabilities in order.
    const probabilities =
      provider === 'google' && Array.isArray(answer.probabilities)
        ? decodeDecisionResponse(
            provider,
            z.array(probabilitySchema).length(levels.length),
            answer.probabilities,
            ...at,
            'probabilities',
          )
        : [
            ...decodeExactOwnRecord(
              provider,
              answer.probabilities,
              levels,
              probabilitySchema,
              ...at,
              'probabilities',
            ).values(),
          ];
    if (answer.legend !== undefined) {
      decodeExactOwnRecord(provider, answer.legend, levels, scoreLegendValueSchema, ...at, 'legend');
    }
    return computeScoreAnswer(answer.score, probabilities);
  }

  // Only TypeSafe is ever asked `box`; the other adapters refuse the question before calling out.
  const { box, confidence } = decodeDecisionResponse(provider, boxAnswerSchema, raw, ...at);
  const answer: BoxAnswer = { type: 'box', box, confidence };
  return answer;
}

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
  answers: z.unknown(),
  usage: z.object({ input_tokens: tokenCountSchema.nullable() }).optional(),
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

  const answers = decodeExactOwnRecord('typesafe', raw.answers, Object.keys(params.questions), z.unknown(), 'answers');
  const inputTokens = raw.usage?.input_tokens ?? 0;

  return {
    answers: Object.fromEntries(
      Object.entries(params.questions).map(([key, q]) => [
        key,
        decodeNamedAnswer('typesafe', key, q, answers.get(key)),
      ]),
    ) as DecideAnswers<Q, M>,
    usage: buildTokenUsage(params.model, inputTokens, 0),
    model: raw.model ?? modelId,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 2. Google Gemini Decision 1 Adapter (`/v1beta/decisions`)
// ═══════════════════════════════════════════════════════════════════════════

const GoogleWireResponseSchema = z.object({
  model: modelNameSchema,
  // A blocked request carries no answers; every other reply is checked for them below.
  answers: z.unknown().optional(),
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

  const answers = decodeExactOwnRecord('google', raw.answers, Object.keys(params.questions), z.unknown(), 'answers');

  return {
    answers: Object.fromEntries(
      Object.entries(params.questions).map(([key, q]) => [key, decodeNamedAnswer('google', key, q, answers.get(key))]),
    ) as DecideAnswers<Q, M>,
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
  answers: z.unknown(),
  usage: z
    .object({
      input_tokens: tokenCountSchema,
      input_tokens_details: z.object({ cached_tokens: tokenCountSchema }).optional(),
    })
    .optional(),
});

/** Only the name is read here, to pair each answer with its question; the other fields are kept for its own schema. */
const openAIAnswerItemSchema = z.looseObject({ name: z.string() });
const openAIPredicateSchema = z.object({
  ...noOtherValueFields,
  type: z.literal('predicate'),
  probability: probabilitySchema,
  confidence: confidenceSchema,
});
const openAIChoiceEntrySchema = z.object({ value: z.string(), probability: probabilitySchema });
const openAIScoreEntrySchema = z
  .object({ value: z.number(), label: z.string(), probability: probabilitySchema })
  .refine((entry) => String(entry.value) === entry.label, { path: ['label'], error: 'does not name the level' });
const openAIRefusalSchema = refusalAnswerSchema.extend({ message: z.string().optional() });

function decodeOpenAIAnswer(
  params: { readonly id: string; readonly model: DecisionModelKey },
  name: string,
  question: DecisionQuestionFor<DecisionModelKey>,
  raw: unknown,
): DecisionAnswer {
  const at = ['answers', name];

  if (declaresRefusal(raw)) {
    const { reason, message } = decodeDecisionResponse('openai', openAIRefusalSchema, raw, ...at);
    return toRefusalAnswer(params, name, reason, message);
  }

  if (question.type === 'noul') {
    return {
      type: 'noul',
      probability: decodeDecisionResponse('openai', openAIPredicateSchema, raw, ...at).probability,
    };
  }

  if (question.type === 'choice') {
    const answer = decodeDecisionResponse('openai', choiceAnswerSchema, raw, ...at);
    const entries = decodeExactKeyedArray(
      'openai',
      answer.probabilities,
      Object.keys(question.criteria),
      openAIChoiceEntrySchema,
      (entry) => entry.value,
      ...at,
      'probabilities',
    );
    const probabilities = new Map(Array.from(entries, ([value, entry]) => [value, entry.probability]));
    return toChoiceAnswer('openai', name, answer.choice, probabilities);
  }

  if (question.type === 'score') {
    // A `legend` is not part of this provider's score answer.
    const schema = scoreAnswerSchema(question.criteria.length).extend({ legend: forbiddenField });
    const answer = decodeDecisionResponse('openai', schema, raw, ...at);
    const entries = decodeExactKeyedArray(
      'openai',
      answer.probabilities,
      question.criteria.map((_, level) => level),
      openAIScoreEntrySchema,
      (entry) => entry.value,
      ...at,
      'probabilities',
    );
    return computeScoreAnswer(
      answer.score,
      Array.from(entries.values(), (entry) => entry.probability),
    );
  }

  throw Oops.Panic.Invariant(`OpenAI Decisions API does not support question type "${question.type}"`);
}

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

  const items = decodeExactKeyedArray(
    'openai',
    raw.answers,
    Object.keys(params.questions),
    openAIAnswerItemSchema,
    (item) => item.name,
    'answers',
  );
  const inputTokens = raw.usage?.input_tokens ?? 0;
  const cachedTokens = raw.usage?.input_tokens_details?.cached_tokens ?? 0;

  return {
    answers: Object.fromEntries(
      Object.entries(params.questions).map(([name, q]) => [name, decodeOpenAIAnswer(params, name, q, items.get(name))]),
    ) as DecideAnswers<Q, M>,
    usage: buildTokenUsage(params.model, inputTokens, cachedTokens),
    model: raw.model ?? modelId,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// 4. OpenRouter Decisions Adapter (`/api/v1/decisions`)
// ═══════════════════════════════════════════════════════════════════════════

const reportedTokenCountSchema = z.number().int().min(0);

/** `DecisionsV1Response` of OpenRouter's OpenAPI document; each answer is decoded against the question it answers. */
const OpenRouterWireResponseSchema = z.object({
  model: z.string().min(1),
  answers: z.unknown(),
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

  const answers = decodeExactOwnRecord(
    'openrouter',
    raw.answers,
    Object.keys(params.questions),
    z.unknown(),
    'answers',
  );

  return {
    answers: Object.fromEntries(
      Object.entries(params.questions).map(([key, q]) => {
        const answer = answers.get(key);
        if (!declaresRefusal(answer)) return [key, decodeNamedAnswer('openrouter', key, q, answer)];
        const { reason } = decodeDecisionResponse('openrouter', refusalAnswerSchema, answer, 'answers', key);
        return [key, toRefusalAnswer(params, key, reason)];
      }),
    ) as DecideAnswers<Q, M>,
    usage: buildReportedUsage(raw.usage),
    model: raw.model,
  };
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
