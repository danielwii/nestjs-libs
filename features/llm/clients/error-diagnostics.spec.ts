import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';

import { extractSanitizedApiErrorDiagnostics, findApiCallError, formatApiErrorDiagnostics } from './error-diagnostics';
import { LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { APICallError, NoOutputGeneratedError, RetryError } from 'ai';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
const originalOpenRouterKey = sysEnvMut.AI_OPENROUTER_API_KEY;
const originalFetch = ApiFetcher.fetch;

function makeApiCallError(overrides: {
  statusCode?: number;
  message?: string;
  responseBody?: string;
  data?: unknown;
  isRetryable?: boolean;
  responseHeaders?: Record<string, string>;
  requestBodyValues?: unknown;
}): APICallError {
  return new APICallError({
    message: overrides.message ?? 'Provider returned error with user prompt leaked here',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: overrides.requestBodyValues ?? {
      messages: [{ role: 'user', content: 'PRIVATE_USER_MESSAGE' }],
    },
    statusCode: overrides.statusCode ?? 429,
    responseHeaders: overrides.responseHeaders ?? {
      authorization: 'Bearer sk-header-secret-123456',
    },
    responseBody: overrides.responseBody,
    isRetryable: overrides.isRetryable ?? true,
    data: overrides.data,
  });
}

describe('extractSanitizedApiErrorDiagnostics', () => {
  it('extracts allowlisted statusCode and OpenRouter metadata.provider_name while dropping PII/secrets', () => {
    const body = JSON.stringify({
      error: {
        code: 429,
        type: 'rate_limit_error',
        message: 'Customer PII should not leak',
        metadata: {
          provider_name: 'Google',
          raw: 'SENSITIVE_USER_PROMPT Bearer sk-raw-secret-abcdef123456',
        },
      },
    });
    const apiError = makeApiCallError({ statusCode: 429, responseBody: body });

    const diagnostics = extractSanitizedApiErrorDiagnostics(apiError);

    expect(diagnostics).toEqual({
      statusCode: 429,
      providerName: 'Google',
      errorCode: 429,
      errorType: 'rate_limit_error',
      isRetryable: true,
    });

    const serialized = `${JSON.stringify(diagnostics)}${formatApiErrorDiagnostics(diagnostics)}`;
    expect(serialized).not.toContain('SENSITIVE_USER_PROMPT');
    expect(serialized).not.toContain('PRIVATE_USER_MESSAGE');
    expect(serialized).not.toContain('sk-raw-secret-abcdef123456');
    expect(serialized).not.toContain('sk-header-secret-123456');
    expect(serialized).not.toContain('Customer PII');
  });

  it('unwraps APICallError through RetryError, NoOutputGeneratedError, and OopsError chains', () => {
    const apiError = makeApiCallError({
      statusCode: 502,
      isRetryable: true,
      responseBody: JSON.stringify({
        error: {
          code: 'upstream_502',
          metadata: { provider_name: 'Vertex', provider: 'google-vertex' },
        },
      }),
    });

    const retryFromLast = new RetryError({
      message: 'Failed after 2 attempts',
      reason: 'maxRetriesExceeded',
      errors: [new Error('transient'), apiError],
    });
    expect(findApiCallError(retryFromLast)).toBe(apiError);
    expect(extractSanitizedApiErrorDiagnostics(retryFromLast)).toEqual({
      statusCode: 502,
      providerName: 'Vertex',
      provider: 'google-vertex',
      errorCode: 'upstream_502',
      isRetryable: true,
    });

    // No lastError? RetryError exposes errors[] (check fallback search in errors array)
    const noOutput = new NoOutputGeneratedError({ cause: apiError });
    const oopsWrapped = Oops.Block.AIModelRateLimited('openrouter:gemini-2.5-flash', { cause: retryFromLast });
    expect(extractSanitizedApiErrorDiagnostics(noOutput)?.providerName).toBe('Vertex');
    expect(extractSanitizedApiErrorDiagnostics(oopsWrapped)?.statusCode).toBe(502);
    expect(
      extractSanitizedApiErrorDiagnostics(LLM.classifyError(apiError, 'openrouter:gemini-2.5-flash')),
    ).toMatchObject({
      statusCode: 502,
      providerName: 'Vertex',
    });
  });

  it('guards against circular causes, oversized or malformed responseBody, control chars, and secret-shaped fields', () => {
    // Circular cause
    const a: { cause?: unknown } = {};
    const b: { cause?: unknown } = { cause: a };
    a.cause = b;
    expect(findApiCallError(a)).toBeUndefined();
    expect(extractSanitizedApiErrorDiagnostics(a)).toBeUndefined();
    expect(extractSanitizedApiErrorDiagnostics('plain string')).toBeUndefined();

    // Oversized body (> 65_536) is skipped safely without crashing; statusCode still survives
    const hugeBody = `{"error":{"metadata":{"provider_name":"Google"},"pad":"${'x'.repeat(70_000)}"}}`;
    const hugeError = makeApiCallError({ statusCode: 403, isRetryable: false, responseBody: hugeBody });
    expect(extractSanitizedApiErrorDiagnostics(hugeError)).toEqual({
      statusCode: 403,
      isRetryable: false,
    });

    // Malformed JSON and non-object `error` do not throw
    const badJson = makeApiCallError({ statusCode: 500, isRetryable: true, responseBody: '{broken-json' });
    expect(extractSanitizedApiErrorDiagnostics(badJson)).toEqual({ statusCode: 500, isRetryable: true });

    // Secret-like values in allowlisted keys are dropped; control chars stripped; > 64 chars truncated
    const secretInProvider = makeApiCallError({
      statusCode: 401,
      isRetryable: false,
      responseBody: JSON.stringify({
        error: {
          code: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
          type: 'auth\nerror\r\tmasked',
          metadata: {
            provider_name: 'https://user:pass@secret.example.com',
            provider: 'A'.repeat(80),
          },
        },
      }),
    });
    const diag = extractSanitizedApiErrorDiagnostics(secretInProvider);
    expect(diag?.statusCode).toBe(401);
    expect(diag?.errorCode).toBeUndefined();
    expect(diag?.providerName).toBeUndefined();
    expect(diag?.errorType).toBe('auth error masked');
    expect(diag?.provider).toHaveLength(64);
    expect(diag?.provider?.endsWith('…')).toBe(true);
  });

  it('formats diagnostics in deterministic key=value order and quotes spaced values', () => {
    expect(formatApiErrorDiagnostics(undefined)).toBe('');
    expect(
      formatApiErrorDiagnostics({
        statusCode: 429,
        providerName: 'Google AI Studio',
        errorCode: 'rate_limit',
        isRetryable: true,
      }),
    ).toBe(' statusCode=429 providerName="Google AI Studio" errorCode=rate_limit isRetryable=true');
  });
});

describe('LLM.logError & Sentry upstream diagnostics integration ($0)', () => {
  const capturedLogs: LogRecord[] = [];
  let withScopeSpy: ReturnType<typeof spyOn> | undefined;
  let captureExceptionSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(async () => {
    sysEnvMut.AI_OPENROUTER_API_KEY = 'test-openrouter-key';
    resetLLMClients();
    capturedLogs.length = 0;
    await configure({
      reset: true,
      sinks: {
        mem: (record) => {
          capturedLogs.push(record);
        },
      },
      loggers: [
        { category: [APP_NAME], lowestLevel: 'trace', sinks: ['mem'] },
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
      ],
    });
  });

  afterEach(async () => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    sysEnvMut.AI_OPENROUTER_API_KEY = originalOpenRouterKey;
    resetLLMClients();
    withScopeSpy?.mockRestore();
    captureExceptionSpy?.mockRestore();
    await resetLogTape();
  });

  it('emits sanitized statusCode and provider_name in [LLM:error], [LLM:fallback], and Sentry without raw PII', async () => {
    const scopeTags: Record<string, string> = {};
    const scopeContexts: Record<string, unknown> = {};
    withScopeSpy = spyOn(Sentry, 'withScope').mockImplementation(((cb: (scope: Sentry.Scope) => void) => {
      const fakeScope = {
        setUser: () => fakeScope,
        setTag: (key: string, val: string) => {
          scopeTags[key] = val;
          return fakeScope;
        },
        setContext: (name: string, ctx: Record<string, unknown>) => {
          scopeContexts[name] = ctx;
          return fakeScope;
        },
      } as unknown as Sentry.Scope;
      cb(fakeScope);
      return '';
    }) as typeof Sentry.withScope);
    captureExceptionSpy = spyOn(Sentry, 'captureException').mockImplementation(() => '');

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Provider returned error',
            metadata: {
              provider_name: 'Google',
              raw: 'TOP_SECRET_CHAT_MESSAGE sk-raw-token-999999',
            },
          },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      LLM.generateText({
        id: 'mis-2406-test',
        model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
        instructions: statelessInstructions({ id: 'mis-2406-test', text: 'System prompt' }),
        messages: [{ role: 'user', content: 'USER_PROMPT_DO_NOT_LOG_IN_DIAGNOSTICS' }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    const fallbackText = capturedLogs
      .map((r) => r.message.map(String).join(''))
      .find((line) => line.includes('[LLM:fallback]'));
    expect(fallbackText).toBeDefined();
    expect(fallbackText).toContain('statusCode=429');
    expect(fallbackText).toContain('providerName=Google');

    const errorLine = capturedLogs
      .map((r) => r.message.map(String).join(''))
      .find((line) => line.includes('[LLM:error]'));
    expect(errorLine).toBeDefined();
    expect(errorLine).toContain('statusCode=429');
    expect(errorLine).toContain('providerName=Google');
    expect(errorLine).not.toContain('providerData=');

    expect(scopeTags['llm.status_code']).toBe('429');
    expect(scopeTags['llm.upstream_provider']).toBe('Google');
    expect(scopeContexts.llm).toEqual({
      id: 'mis-2406-test',
      method: 'generateText',
      model: 'openrouter:gemini-2.5-flash-lite',
      upstreamDiagnostics: {
        statusCode: 429,
        providerName: 'Google',
        errorCode: 429,
        isRetryable: true,
      },
    });
    const sentrySerialized = JSON.stringify({ scopeTags, scopeContexts });
    expect(sentrySerialized).not.toContain('TOP_SECRET_CHAT_MESSAGE');
    expect(sentrySerialized).not.toContain('sk-raw-token-999999');
    expect(sentrySerialized).not.toContain('USER_PROMPT_DO_NOT_LOG_IN_DIAGNOSTICS');

    // Also verify streamText [LLM:error-event] includes sanitized upstream diagnostics
    capturedLogs.length = 0;
    const stream = LLM.streamText({
      id: 'mis-2406-stream-test',
      model: 'openrouter:gemini-2.5-flash',
      instructions: statelessInstructions({ id: 'mis-2406-stream-test', text: 'System prompt' }),
      messages: [{ role: 'user', content: 'USER_PROMPT_DO_NOT_LOG_IN_DIAGNOSTICS' }],
      maxRetries: 0,
    });
    for await (const _ of stream.textStream) {
      // consume stream so onError fires
    }
    const errorEventLine = capturedLogs
      .map((r) => r.message.map(String).join(''))
      .find((line) => line.includes('[LLM:error-event]'));
    expect(errorEventLine).toBeDefined();
    expect(errorEventLine).toContain('statusCode=429');
    expect(errorEventLine).toContain('providerName=Google');
  });
});
