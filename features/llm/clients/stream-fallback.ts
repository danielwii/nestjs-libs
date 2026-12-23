import { findApiCallError } from './error-diagnostics';

import { APICallError, NoOutputGeneratedError } from 'ai';

import type { LLMModelKey } from '../types/model.types';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
  LanguageModelV4StreamResult,
  SharedV4Headers,
  SharedV4ProviderOptions,
} from '@ai-sdk/provider';

/** Single resolved candidate model in a streaming fallback chain. */
export interface StreamFallbackCandidate {
  readonly modelKey: LLMModelKey;
  readonly model: LanguageModelV4 | (() => LanguageModelV4);
  readonly providerOptions?: SharedV4ProviderOptions;
  readonly headers?: SharedV4Headers;
}

/** Observability and active-model tracking callbacks invoked across stream fallback transitions. */
export interface StreamFallbackHooks {
  readonly onAttemptStart?: (candidate: StreamFallbackCandidate, attempt: number, total: number) => void;
  readonly onFallback?: (
    from: StreamFallbackCandidate,
    to: StreamFallbackCandidate,
    error: unknown,
    attempt: number,
    total: number,
  ) => void;
  readonly onCommit?: (candidate: StreamFallbackCandidate, attempt: number, total: number) => void;
  readonly onFallbackSucceeded?: (
    candidate: StreamFallbackCandidate,
    attempt: number,
    total: number,
    tried: readonly LLMModelKey[],
  ) => void;
  readonly onFallbackExhausted?: (
    error: unknown,
    attempt: number,
    total: number,
    tried: readonly LLMModelKey[],
  ) => void;
}

export interface CreateFallbackStreamModelOptions {
  readonly candidates: readonly StreamFallbackCandidate[];
  readonly maxRetriesPerCandidate: number;
  readonly isRetryable: (error: unknown) => boolean;
  readonly retryDelayMs?: (attemptIndex: number) => number;
  readonly hooks?: StreamFallbackHooks;
  /**
   * Models that answered 404, filled here and skipped by later requests. Pass one set per LLM call: the SDK calls `doStream` once
   * per tool step, and each step would otherwise ask the withdrawn model again. Omitted, every request starts from the first model.
   */
  readonly notServed?: Set<LLMModelKey>;
}

const DEFAULT_BASE_RETRY_DELAY_MS = 100;
const DEFAULT_MAX_RETRY_DELAY_MS = 2000;

function defaultRetryDelayMs(attemptIndex: number): number {
  return Math.min(DEFAULT_MAX_RETRY_DELAY_MS, DEFAULT_BASE_RETRY_DELAY_MS * 2 ** attemptIndex);
}

/**
 * Returns `true` when a `LanguageModelV4StreamPart` represents real generated output sent to the caller.
 * Metadata, structural block boundaries (`*-start`/`*-end`), keep-alive, empty deltas, error, and terminal
 * `finish` parts stay pre-commit so pre-first-chunk fallback can switch cleanly without splicing partial output.
 */
export function isCommitStreamPart(part: LanguageModelV4StreamPart): boolean {
  switch (part.type) {
    case 'stream-start':
    case 'response-metadata':
    case 'text-start':
    case 'text-end':
    case 'reasoning-start':
    case 'reasoning-end':
    case 'ping':
    case 'raw':
    case 'error':
    case 'finish':
      return false;
    case 'text-delta':
    case 'reasoning-delta':
      return part.delta.length > 0;
    default:
      return true;
  }
}

const resolvedCandidateModels = new WeakMap<StreamFallbackCandidate, LanguageModelV4>();

function resolveCandidateModel(candidate: StreamFallbackCandidate): LanguageModelV4 {
  const cached = resolvedCandidateModels.get(candidate);
  if (cached) return cached;
  const resolved = typeof candidate.model === 'function' ? candidate.model() : candidate.model;
  resolvedCandidateModels.set(candidate, resolved);
  return resolved;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseHttpStatusCode(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function normalizeStreamPartError(rawError: unknown, candidate: StreamFallbackCandidate): Error {
  if (rawError instanceof Error) return rawError;
  if (isPlainObject(rawError)) {
    const statusCode =
      parseHttpStatusCode(rawError.statusCode) ??
      parseHttpStatusCode(rawError.status) ??
      parseHttpStatusCode(rawError.code);
    const message =
      typeof rawError.message === 'string' && rawError.message.length > 0 ? rawError.message : 'Stream error event';
    const isRetryable = statusCode === 408 || statusCode === 429 || (statusCode !== undefined && statusCode >= 500);
    let responseBody: string | undefined;
    try {
      responseBody = JSON.stringify({ error: rawError });
    } catch {
      responseBody = undefined;
    }
    return new APICallError({
      message,
      url: resolveCandidateModel(candidate).provider,
      requestBodyValues: {},
      statusCode,
      responseBody,
      data: rawError,
      isRetryable,
    });
  }
  return new Error(typeof rawError === 'string' ? rawError : 'Unknown stream error event');
}

export function normalizeAbortReason(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  const message = typeof reason === 'string' && reason.length > 0 ? reason : 'The operation was aborted.';
  return new DOMException(message, 'AbortError');
}

function buildAbortError(signal: AbortSignal): Error {
  return normalizeAbortReason(signal.reason);
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw buildAbortError(signal);
  if (ms <= 0) return;
  if (!signal) {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(buildAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

type StreamPartReadResult =
  | { readonly done: true; readonly value?: LanguageModelV4StreamPart | undefined }
  | { readonly done: false; readonly value: LanguageModelV4StreamPart };

interface StreamPartReader {
  read(): Promise<StreamPartReadResult>;
  cancel(reason?: unknown): Promise<void>;
}

function wrapReaderWithBufferedParts(
  reader: StreamPartReader,
  initialParts: readonly LanguageModelV4StreamPart[],
): ReadableStream<LanguageModelV4StreamPart> {
  let initialSent = false;
  return new ReadableStream<LanguageModelV4StreamPart>({
    pull: async (controller) => {
      if (!initialSent) {
        initialSent = true;
        for (const part of initialParts) {
          controller.enqueue(part);
        }
        return;
      }
      const chunk = await reader.read();
      if (chunk.done) {
        controller.close();
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

async function openCommittedCandidateStream(
  candidate: StreamFallbackCandidate,
  callOptions: LanguageModelV4CallOptions,
  hasRemainingFallbackOrRetry: boolean,
): Promise<LanguageModelV4StreamResult> {
  const candidateCallOptions: LanguageModelV4CallOptions = {
    ...callOptions,
    ...(Object.hasOwn(candidate, 'providerOptions') ? { providerOptions: candidate.providerOptions } : {}),
    ...(Object.hasOwn(candidate, 'headers') ? { headers: candidate.headers } : {}),
  };

  const model = resolveCandidateModel(candidate);
  const rawResult = await model.doStream(candidateCallOptions);
  const reader = rawResult.stream.getReader();
  const bufferedParts: LanguageModelV4StreamPart[] = [];

  try {
    for (;;) {
      if (callOptions.abortSignal?.aborted) {
        throw buildAbortError(callOptions.abortSignal);
      }
      const { done, value } = await reader.read();
      if (done) {
        if (hasRemainingFallbackOrRetry) {
          throw new NoOutputGeneratedError({ message: 'Stream closed before emitting output.' });
        }
        if (bufferedParts.length === 0) {
          throw new NoOutputGeneratedError({ message: 'Stream closed without any parts.' });
        }
        return { ...rawResult, stream: wrapReaderWithBufferedParts(reader, bufferedParts) };
      }

      if (value.type === 'error') {
        throw normalizeStreamPartError(value.error, candidate);
      }

      if (value.type === 'finish') {
        const outputTokens = value.usage.outputTokens.total ?? 0;
        const isEmptyOrErrored = value.finishReason.unified === 'error' || outputTokens === 0;
        if (isEmptyOrErrored && hasRemainingFallbackOrRetry) {
          throw new NoOutputGeneratedError({ message: 'No output generated before stream finish.' });
        }
        return { ...rawResult, stream: wrapReaderWithBufferedParts(reader, [...bufferedParts, value]) };
      }

      bufferedParts.push(value);
      if (isCommitStreamPart(value)) {
        return { ...rawResult, stream: wrapReaderWithBufferedParts(reader, bufferedParts) };
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  }
}

/**
 * Wraps a list of candidate `LanguageModelV4` instances so `doStream` performs pre-first-chunk retries and
 * fallback switching cleanly before handing the committed `ReadableStream` downstream to the AI SDK.
 */
export function createFallbackStreamModel(options: CreateFallbackStreamModelOptions): LanguageModelV4 {
  const {
    candidates,
    maxRetriesPerCandidate,
    isRetryable,
    retryDelayMs = defaultRetryDelayMs,
    hooks,
    notServed,
  } = options;
  const primary = candidates[0];
  if (!primary) {
    throw new TypeError('createFallbackStreamModel requires at least one candidate');
  }
  const primaryModel = resolveCandidateModel(primary);

  return {
    specificationVersion: primaryModel.specificationVersion,
    provider: primaryModel.provider,
    modelId: primaryModel.modelId,
    supportedUrls: primaryModel.supportedUrls,
    doGenerate: (callOptions) => primaryModel.doGenerate(callOptions),
    doStream: async (callOptions) => {
      const total = candidates.length;
      const tried: LLMModelKey[] = [];
      const retries = Math.max(0, maxRetriesPerCandidate);

      const queue = candidates.filter((candidate) => !notServed?.has(candidate.modelKey));

      for (const [queueIndex, candidate] of queue.entries()) {
        const attemptNumber = candidates.indexOf(candidate) + 1;
        tried.push(candidate.modelKey);
        hooks?.onAttemptStart?.(candidate, attemptNumber, total);

        for (let retryIndex = 0; retryIndex <= retries; retryIndex += 1) {
          const isLastCandidate = queueIndex === queue.length - 1;
          const isLastAttemptForCandidate = retryIndex === retries;
          const hasRemaining = !(isLastCandidate && isLastAttemptForCandidate);

          try {
            const committedResult = await openCommittedCandidateStream(candidate, callOptions, hasRemaining);
            hooks?.onCommit?.(candidate, attemptNumber, total);
            if (attemptNumber > 1) {
              hooks?.onFallbackSucceeded?.(candidate, attemptNumber, total, tried);
            }
            return committedResult;
          } catch (error) {
            const aborted = callOptions.abortSignal?.aborted ?? false;
            const retryable = !aborted && isRetryable(error);

            if (!retryable) {
              if (total > 1) {
                hooks?.onFallbackExhausted?.(error, attemptNumber, total, tried);
              }
              throw error;
            }

            // Asking again does not bring a model back; go to the next one at once
            const withdrawn = findApiCallError(error)?.statusCode === 404;
            if (withdrawn) notServed?.add(candidate.modelKey);
            if (!isLastAttemptForCandidate && !withdrawn) {
              await sleepWithAbort(retryDelayMs(retryIndex), callOptions.abortSignal);
              continue;
            }

            const nextCandidate = queue[queueIndex + 1];
            if (nextCandidate) {
              hooks?.onFallback?.(candidate, nextCandidate, error, attemptNumber, total);
              break;
            }

            if (total > 1) {
              hooks?.onFallbackExhausted?.(error, attemptNumber, total, tried);
            }
            throw error;
          }
        }
      }

      throw new NoOutputGeneratedError({ message: 'All streaming fallback candidates exhausted.' });
    },
  };
}
