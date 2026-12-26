import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { APP_NAME } from '@app/utils/app-logger';
import { ApiFetcher } from '@app/utils/fetch';
import { prodFormatter } from '@app/utils/log-formatter';

import { sentryStructureOptions } from '../../../sentry-structure';
import { DecideHttpError } from '../decide/decide-http-error';
import {
  extractSanitizedApiErrorDiagnostics,
  findApiCallError,
  findTransportErrorCode,
  formatApiErrorDiagnostics,
  projectLlmDiagnosticsForSentry,
} from './error-diagnostics';
import { LLM, statelessInstructions } from './index';
import { resetLLMClients } from './llm.clients';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { APICallError, NoOutputGeneratedError, RetryError } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
const originalOpenRouterKey = sysEnvMut.AI_OPENROUTER_API_KEY;
const originalFetch = ApiFetcher.fetch;

interface CapturedSentryEnvelopeEvent {
  tags?: Record<string, string>;
  contexts?: {
    llm?: Record<string, unknown>;
    error?: { name?: string; code?: string; causes?: string[] };
  };
  exception?: { values?: Array<{ type?: string; value?: string }> };
}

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

  it('extracts allowlisted diagnostics from DecideHttpError through OopsError cause without leaking free text or synthesizing absent fields', () => {
    const typeSafeCause = new DecideHttpError(
      'typesafe',
      'typesafe:jev-1.14.0',
      400,
      { detail: { error_type: 'max_tokens_exceeded', message: 'PRIVATE_DECIDE_PROMPT sk-secret-abcdef123456' } },
      'typesafe Decision API failed with status 400',
    );
    const wrapped = Oops.Panic.AIModelError('typesafe:jev-1.14.0', 'rejected', { cause: typeSafeCause });
    const diag = extractSanitizedApiErrorDiagnostics(wrapped);
    expect(diag).toEqual({
      statusCode: 400,
      providerName: 'TypeSafe',
      errorType: 'max_tokens_exceeded',
    });
    const sentry = projectLlmDiagnosticsForSentry(
      { id: 'decide-1', method: 'decide', model: 'typesafe:jev-1.14.0' },
      diag,
    );
    expect(sentry.tags).toEqual({
      'llm.id': 'decide-1',
      'llm.method': 'decide',
      'llm.model': 'typesafe:jev-1.14.0',
      'llm.status_code': '400',
      'llm.upstream_provider': 'TypeSafe',
      'llm.error_type': 'max_tokens_exceeded',
    });
    expect(sentry.tags['llm.error_code']).toBeUndefined();
    expect(JSON.stringify(sentry)).not.toContain('PRIVATE_DECIDE_PROMPT');
    expect(JSON.stringify(sentry)).not.toContain('sk-secret-abcdef123456');

    const openAiCause = new DecideHttpError(
      'openai',
      'openai:gpt-6-luna',
      400,
      { error: { code: 'invalid_schema', type: 'invalid_request_error', message: 'FREE_TEXT_ECHO' } },
      'openai Decision API failed with status 400',
    );
    expect(extractSanitizedApiErrorDiagnostics(openAiCause)).toEqual({
      statusCode: 400,
      providerName: 'OpenAI',
      errorCode: 'invalid_schema',
      errorType: 'invalid_request_error',
    });

    // Payload with only free-text message yields only statusCode + providerName (no synthesized code/type)
    const bareCause = new DecideHttpError(
      'typesafe',
      'typesafe:jev-1.14.0',
      402,
      { message: 'Insufficient credits for user@example.com' },
      'typesafe Decision API failed with status 402',
    );
    expect(extractSanitizedApiErrorDiagnostics(bareCause)).toEqual({
      statusCode: 402,
      providerName: 'TypeSafe',
    });
  });

  it('unwraps APICallError through RetryError (lastError and errors[] fallback), NoOutputGeneratedError, OopsError, depth 8/9, and cycles', () => {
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
      provider: 'Google Vertex',
      errorCode: 'upstream_502',
      isRetryable: true,
    });

    // When lastError is a plain Error without APICallError, findApiCallError walks RetryError.errors[] in reverse.
    const retryFromEarlierEntry = new RetryError({
      message: 'Failed after fallback',
      reason: 'maxRetriesExceeded',
      errors: [apiError, new Error('non-api-last-error')],
    });
    expect(findApiCallError(retryFromEarlierEntry)).toBe(apiError);

    const noOutput = new NoOutputGeneratedError({ cause: apiError });
    const oopsWrapped = Oops.Block.AIModelRateLimited('openrouter:gemini-2.5-flash', {
      cause: new Error('mid', { cause: noOutput }),
    });
    expect(findApiCallError(oopsWrapped)).toBe(apiError);

    // Depth guard: 8 wrapper hops succeed; 9 wrapper hops stop cleanly.
    let depth8: Error = apiError;
    for (let i = 0; i < 8; i += 1) {
      depth8 = new Error(`hop-${i}`, { cause: depth8 });
    }
    expect(findApiCallError(depth8)).toBe(apiError);
    const depth9 = new Error('hop-9', { cause: depth8 });
    expect(findApiCallError(depth9)).toBeUndefined();

    // Circular cause chain guard must terminate cleanly without APICallError.
    const cyclicA: { cause?: unknown } = {};
    const cyclicB: { cause?: unknown } = { cause: cyclicA };
    cyclicA.cause = cyclicB;
    expect(findApiCallError(cyclicA)).toBeUndefined();
    expect(extractSanitizedApiErrorDiagnostics(new Error('non-api'))).toBeUndefined();
  });

  it('enforces positive structural allowlists, UTF-8 64KB byte cap, C0/C1 control cleanup, and individual negative controls', () => {
    const positiveError = makeApiCallError({
      statusCode: 403,
      isRetryable: false,
      responseBody: JSON.stringify({
        error: {
          code: 'token_expired',
          type: 'auth_error',
          metadata: {
            provider_name: 'Google\u0085AI\r\n\tStudio',
          },
        },
      }),
    });
    const positiveDiag = extractSanitizedApiErrorDiagnostics(positiveError);
    expect(positiveDiag).toEqual({
      statusCode: 403,
      providerName: 'Google AI Studio',
      errorCode: 'token_expired',
      errorType: 'auth_error',
      isRetryable: false,
    });
    expect(formatApiErrorDiagnostics(positiveDiag)).toBe(
      ' statusCode=403 providerName="Google AI Studio" errorCode=token_expired errorType=auth_error isRetryable=false',
    );
    expect(
      projectLlmDiagnosticsForSentry({ id: 'req-1', method: 'generateText', model: 'openrouter:gemini' }, positiveDiag),
    ).toEqual({
      tags: {
        'llm.id': 'req-1',
        'llm.method': 'generateText',
        'llm.model': 'openrouter:gemini',
        'llm.status_code': '403',
        'llm.upstream_provider': 'Google_AI_Studio',
        'llm.error_code': 'token_expired',
        'llm.error_type': 'auth_error',
      },
      context: {
        id: 'req-1',
        method: 'generateText',
        model: 'openrouter:gemini',
        statusCode: 403,
        providerName: 'Google_AI_Studio',
        errorCode: 'token_expired',
        errorType: 'auth_error',
        isRetryable: false,
      },
    });

    // UTF-8 byte boundary: 22,000 CJK chars => UTF-16 length ~22,056 < 65,536, UTF-8 bytes ~66,056 > 65,536.
    const largeUtf8Body = JSON.stringify({
      error: {
        metadata: {
          provider_name: 'Google',
          note: '字'.repeat(22_000),
        },
      },
    });
    expect(largeUtf8Body.length).toBeLessThan(65_536);
    expect(Buffer.byteLength(largeUtf8Body, 'utf8')).toBeGreaterThan(65_536);
    const largeUtf8Error = makeApiCallError({ statusCode: 429, isRetryable: true, responseBody: largeUtf8Body });
    expect(extractSanitizedApiErrorDiagnostics(largeUtf8Error)).toEqual({
      statusCode: 429,
      isRetryable: true,
    });

    // Invalid JSON string and valid JSON with non-object error field must not break extraction.
    expect(
      extractSanitizedApiErrorDiagnostics(
        makeApiCallError({ statusCode: 500, isRetryable: false, responseBody: '{broken-json' }),
      ),
    ).toEqual({ statusCode: 500, isRetryable: false });
    expect(
      extractSanitizedApiErrorDiagnostics(
        makeApiCallError({
          statusCode: 500,
          isRetryable: false,
          responseBody: JSON.stringify({ error: 'string-error' }),
        }),
      ),
    ).toEqual({ statusCode: 500, isRetryable: false });

    // Non-string object/array fields must be ignored.
    const nonStringFields = makeApiCallError({
      statusCode: 429,
      isRetryable: true,
      responseBody: JSON.stringify({
        error: {
          code: ['nested'],
          type: { nested: true },
          metadata: { provider_name: { object: 'value' }, provider: ['array'] },
        },
      }),
    });
    expect(extractSanitizedApiErrorDiagnostics(nonStringFields)).toEqual({
      statusCode: 429,
      isRetryable: true,
    });

    // Individual sensitive/PII/URL/secret/colon negative controls for errorCode & errorType — tested one by one.
    const rejectedErrorCodes = [
      'X-Api-Key:dummy123456',
      'Authorization:Bearer',
      'Bearer my-secret-token',
      'sk-1234567890abcdef',
      'org_sk-123456789',
      'AIzaSyD1234567890abcdef12',
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig',
      'https://x.test/?access_token=abc123456',
      'user@example.com',
      'x'.repeat(120),
    ];

    for (const badCode of rejectedErrorCodes) {
      const err = makeApiCallError({
        statusCode: 429,
        isRetryable: true,
        responseBody: JSON.stringify({
          error: {
            code: badCode,
            type: badCode,
          },
        }),
      });
      expect(extractSanitizedApiErrorDiagnostics(err)).toEqual({
        statusCode: 429,
        isRetryable: true,
      });
    }

    // Closed provider allowlist: unrecognized or adversarial provider strings degrade cleanly to 'other' with zero echoed bytes.
    const unknownProviders = [
      'Google Bearer my-secret-token',
      'Router Bearer my-secret-token',
      'SomeNewProvider',
      'org_sk-123456789',
      'user@example.com',
      'https://x.test/?access_token=abc123456',
    ];

    for (const badProvider of unknownProviders) {
      const err = makeApiCallError({
        statusCode: 429,
        isRetryable: true,
        responseBody: JSON.stringify({
          error: {
            metadata: {
              provider_name: badProvider,
              provider: badProvider,
            },
          },
        }),
      });
      expect(extractSanitizedApiErrorDiagnostics(err)).toEqual({
        statusCode: 429,
        providerName: 'other',
        isRetryable: true,
      });
    }

    // Known providerName + unknown provider suppresses redundant 'provider=other'.
    expect(
      extractSanitizedApiErrorDiagnostics(
        makeApiCallError({
          statusCode: 429,
          isRetryable: true,
          responseBody: JSON.stringify({
            error: {
              metadata: {
                provider_name: 'Google',
                provider: 'Router Bearer my-secret-token',
              },
            },
          }),
        }),
      ),
    ).toEqual({
      statusCode: 429,
      providerName: 'Google',
      isRetryable: true,
    });
  });

  it('extracts closed-set transport error codes across APICallError, RetryError, and bare chains with negative controls', () => {
    const connRefused = Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
    const apiTransportError = new APICallError({
      message: 'Cannot connect to API',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      cause: connRefused,
      isRetryable: true,
    });
    expect(findTransportErrorCode(apiTransportError)).toBe('ECONNREFUSED');
    expect(extractSanitizedApiErrorDiagnostics(apiTransportError)).toEqual({
      errorCode: 'ECONNREFUSED',
      errorType: 'transport',
      isRetryable: true,
    });

    const retryWrapped = new RetryError({
      message: 'Failed after 2 attempts',
      reason: 'maxRetriesExceeded',
      errors: [apiTransportError, apiTransportError],
    });
    const oopsWrapped = Oops.Panic.ExternalService('openrouter:gemini-2.5-flash', 'network fail', {
      cause: retryWrapped,
    });
    expect(findTransportErrorCode(oopsWrapped)).toBe('ECONNREFUSED');
    expect(extractSanitizedApiErrorDiagnostics(oopsWrapped)).toEqual({
      errorCode: 'ECONNREFUSED',
      errorType: 'transport',
      isRetryable: true,
    });

    // Bare transport errors without APICallError still extract closed-set code + errorType='transport'.
    const bareClosed = Oops.Panic.ExternalService('openrouter', 'closed', {
      cause: Object.assign(new TypeError('socket closed'), { code: 'ConnectionClosed' }),
    });
    expect(extractSanitizedApiErrorDiagnostics(bareClosed)).toEqual({
      errorCode: 'ConnectionClosed',
      errorType: 'transport',
    });

    const nestedUndici = new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    });
    expect(extractSanitizedApiErrorDiagnostics(nestedUndici)).toEqual({
      errorCode: 'UND_ERR_CONNECT_TIMEOUT',
      errorType: 'transport',
    });

    // Negative controls: non-allowlisted codes and numeric DOMException.code must be ignored.
    for (const badCode of ['CUSTOM_SECRET', 'Bearer sk-123456', 'P2002', 20] as const) {
      const badErr = Object.assign(new Error('ignored'), { code: badCode });
      expect(findTransportErrorCode(badErr)).toBeUndefined();
      expect(extractSanitizedApiErrorDiagnostics(badErr)).toBeUndefined();
    }

    // Hostile getter and cyclic cause chain must fail closed.
    const throwingCodeErr = new Error('hostile');
    Object.defineProperty(throwingCodeErr, 'code', {
      get() {
        throw new Error('getter-boom');
      },
    });
    expect(findTransportErrorCode(throwingCodeErr)).toBeUndefined();

    // Cyclic cause chain guard must visit each node at most once (including back-edges crossing APICallError).
    let cycleCauseReads = 0;
    const cyclicA: { cause?: unknown } = {};
    const cyclicB: { cause?: unknown } = { cause: cyclicA };
    Object.defineProperty(cyclicA, 'cause', {
      get() {
        cycleCauseReads += 1;
        return cyclicB;
      },
    });
    expect(findTransportErrorCode(cyclicA)).toBeUndefined();
    expect(cycleCauseReads).toBe(1);

    cycleCauseReads = 0;
    expect(extractSanitizedApiErrorDiagnostics(cyclicA)).toBeUndefined();
    expect(cycleCauseReads).toBe(1);

    let rootBackEdgeReads = 0;
    const apiBackEdge = new APICallError({
      message: 'back-edge',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      isRetryable: true,
    });
    const rootBackEdge: { cause?: unknown } = {};
    Object.defineProperty(rootBackEdge, 'cause', {
      get() {
        rootBackEdgeReads += 1;
        return apiBackEdge;
      },
    });
    (apiBackEdge as { cause?: unknown }).cause = rootBackEdge;
    expect(extractSanitizedApiErrorDiagnostics(rootBackEdge)).toEqual({ isRetryable: true });
    expect(rootBackEdgeReads).toBe(1);

    // Depth guard: 8 total hops succeed and 9 total hops stop, both for bare chains and crossing APICallError.
    let depth8: Error = Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
    for (let i = 0; i < 8; i += 1) {
      depth8 = new Error(`hop-${i}`, { cause: depth8 });
    }
    expect(findTransportErrorCode(depth8)).toBe('ECONNREFUSED');
    expect(extractSanitizedApiErrorDiagnostics(depth8)).toEqual({
      errorCode: 'ECONNREFUSED',
      errorType: 'transport',
    });
    const depth9 = new Error('hop-9', { cause: depth8 });
    expect(findTransportErrorCode(depth9)).toBeUndefined();
    expect(extractSanitizedApiErrorDiagnostics(depth9)).toBeUndefined();

    expect(extractSanitizedApiErrorDiagnostics(apiTransportError, 0)).toEqual({ isRetryable: true });
    let apiNestedCause: Error = Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
    for (let i = 0; i < 6; i += 1) {
      apiNestedCause = new Error(`api-hop-${i}`, { cause: apiNestedCause });
    }
    const apiDepth7 = new APICallError({
      message: 'Cannot connect to API',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      cause: apiNestedCause,
      isRetryable: true,
    });
    const apiDepth8 = Oops.Panic.ExternalService('openrouter:gemini-2.5-flash', 'wrapped', {
      cause: apiDepth7,
    });
    expect(extractSanitizedApiErrorDiagnostics(apiDepth8)).toEqual({
      errorCode: 'ECONNREFUSED',
      errorType: 'transport',
      isRetryable: true,
    });
    const apiDepth9 = new Error('api-hop-9', { cause: apiDepth8 });
    expect(extractSanitizedApiErrorDiagnostics(apiDepth9)).toEqual({ isRetryable: true });

    // Independent HTTP precedence checks (N1): statusCode alone and payload errorCode alone each suppress transport fallback.
    const statusOnlyWithCause = new APICallError({
      message: 'Bad Gateway',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 502,
      isRetryable: true,
      cause: connRefused,
    });
    expect(extractSanitizedApiErrorDiagnostics(statusOnlyWithCause)).toEqual({
      statusCode: 502,
      isRetryable: true,
    });

    const payloadCodeOnlyWithCause = new APICallError({
      message: 'Upstream failed',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      isRetryable: true,
      responseBody: JSON.stringify({ error: { code: 'upstream_err' } }),
      cause: connRefused,
    });
    expect(extractSanitizedApiErrorDiagnostics(payloadCodeOnlyWithCause)).toEqual({
      errorCode: 'upstream_err',
      isRetryable: true,
    });

    // HTTP 502 with payload error.code keeps payload errorCode and does not force errorType='transport'.
    const http502WithCause = new APICallError({
      message: 'Bad Gateway',
      url: 'https://openrouter.ai/api/v1/chat/completions',
      requestBodyValues: {},
      statusCode: 502,
      isRetryable: true,
      responseBody: JSON.stringify({ error: { code: 'upstream_502', type: 'server_error' } }),
      cause: connRefused,
    });
    expect(extractSanitizedApiErrorDiagnostics(http502WithCause)).toEqual({
      statusCode: 502,
      errorCode: 'upstream_502',
      errorType: 'server_error',
      isRetryable: true,
    });

    // A2 mixed RetryError chains: attribute diagnostics to lastError rather than an earlier attempt's APICallError.
    const tlsLastError = Object.assign(new TypeError('self signed cert'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    const mixedTransportRetry = new RetryError({
      message: 'Failed after 2 attempts',
      reason: 'maxRetriesExceeded',
      errors: [apiTransportError, tlsLastError],
    });
    expect(extractSanitizedApiErrorDiagnostics(mixedTransportRetry)).toEqual({
      errorCode: 'DEPTH_ZERO_SELF_SIGNED_CERT',
      errorType: 'transport',
    });

    const earlierHttpApiError = makeApiCallError({
      statusCode: 502,
      responseBody: JSON.stringify({ error: { metadata: { provider_name: 'Google' } } }),
    });
    const resetLastError = Object.assign(new TypeError('socket reset'), { code: 'ECONNRESET' });
    const mixedHttpThenResetRetry = new RetryError({
      message: 'Failed after 2 attempts',
      reason: 'maxRetriesExceeded',
      errors: [earlierHttpApiError, resetLastError],
    });
    expect(extractSanitizedApiErrorDiagnostics(mixedHttpThenResetRetry)).toEqual({
      errorCode: 'ECONNRESET',
      errorType: 'transport',
    });
  });
});

describe('LLM runtime diagnostics integration with real Sentry structure and prodFormatter', () => {
  const capturedLogs: LogRecord[] = [];
  let envelopes: unknown[] = [];

  const formattedLogs = () => capturedLogs.map((record) => prodFormatter(record));

  const sentEvents = (): CapturedSentryEnvelopeEvent[] =>
    (envelopes as Array<[unknown, Array<[{ type?: string }, CapturedSentryEnvelopeEvent]>]>).flatMap(([, items]) =>
      items.filter(([header]) => header.type === 'event').map(([, payload]) => payload),
    );

  beforeEach(async () => {
    capturedLogs.length = 0;
    envelopes = [];
    sysEnvMut.AI_OPENROUTER_API_KEY = 'sk-or-test-key';
    resetLLMClients();

    Sentry.init({
      dsn: 'https://public@example.invalid/1',
      integrations: (defaults) => defaults.filter((i) => i.name !== 'Dedupe'),
      transport: () => ({
        send: async (envelope: unknown) => {
          envelopes.push(envelope);
          return {};
        },
        flush: async () => true,
      }),
      ...(sentryStructureOptions() as unknown as Partial<Sentry.BunOptions>),
    });

    await resetLogTape();
    await configure({
      sinks: {
        capture: (record) => {
          capturedLogs.push(record);
        },
      },
      loggers: [
        { category: ['logtape', 'meta'], lowestLevel: 'warning', sinks: [] },
        { category: [APP_NAME], lowestLevel: 'debug', sinks: ['capture'] },
      ],
    });
  });

  afterEach(async () => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    sysEnvMut.AI_OPENROUTER_API_KEY = originalOpenRouterKey;
    resetLLMClients();
    await Sentry.close(1000);
    await resetLogTape();
  });

  it('redacts raw errors and secrets in prodFormatter and keeps flat diagnostics through real Sentry beforeSend on 502 fallback', async () => {
    const rawSecret = 'TOP_SECRET_CHAT_MESSAGE_502 sk-raw-secret-abcdef123456';
    const userPrompt = 'USER_PROMPT_PRIVATE_BODY_502';

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 502,
            message: `Upstream failed: ${rawSecret}`,
            metadata: {
              provider_name: 'Google',
              raw: rawSecret,
            },
          },
        }),
        { status: 502, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      LLM.generateText({
        id: 'mis-2406-fallback-502',
        model: 'openrouter:gemini-2.5-flash?fallback=openrouter:gemini-2.5-flash-lite',
        instructions: statelessInstructions({ id: 'mis-2406-fallback-502', text: 'System prompt' }),
        messages: [{ role: 'user', content: userPrompt }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    await Sentry.flush(1000);

    const lines = formattedLogs();
    const fallbackLine = lines.find((line) => line.includes('[LLM:fallback]'));
    const errorLine = lines.find((line) => line.includes('[LLM:error]'));
    expect(fallbackLine).toBeDefined();
    expect(fallbackLine).toContain('statusCode=502');
    expect(fallbackLine).toContain('providerName=Google');
    expect(fallbackLine).toContain('error=');
    expect(errorLine).toBeDefined();
    expect(errorLine).toContain('statusCode=502');
    expect(errorLine).toContain('providerName=Google');
    expect(errorLine).not.toContain('providerData=');

    const allLogsText = lines.join('\n');
    expect(allLogsText).not.toContain('TOP_SECRET_CHAT_MESSAGE_502');
    expect(allLogsText).not.toContain('sk-raw-secret-abcdef123456');
    expect(allLogsText).not.toContain(userPrompt);

    const events = sentEvents();
    expect(events.length).toBeGreaterThanOrEqual(2);
    const primaryEvent = events.find((e) => e.contexts?.llm?.model === 'openrouter:gemini-2.5-flash');
    const fallbackEvent = events.find((e) => e.contexts?.llm?.model === 'openrouter:gemini-2.5-flash-lite');
    expect(primaryEvent).toBeDefined();
    expect(fallbackEvent).toBeDefined();
    for (const [model, event] of [
      ['openrouter:gemini-2.5-flash', primaryEvent!],
      ['openrouter:gemini-2.5-flash-lite', fallbackEvent!],
    ] as const) {
      expect(event.tags?.['llm.status_code']).toBe('502');
      expect(event.tags?.['llm.upstream_provider']).toBe('Google');
      expect(event.contexts?.llm).toMatchObject({
        id: 'mis-2406-fallback-502',
        method: 'generateText',
        model,
        statusCode: 502,
        providerName: 'Google',
        errorCode: 502,
        isRetryable: true,
      });
    }
    const sentryText = JSON.stringify(envelopes);
    expect(sentryText).not.toContain('TOP_SECRET_CHAT_MESSAGE_502');
    expect(sentryText).not.toContain('sk-raw-secret-abcdef123456');
    expect(sentryText).not.toContain(userPrompt);
  });

  it('normalizes multi-word providerName for real Sentry tags/context while preserving spaces in logs (403 Google AI Studio)', async () => {
    const rawSecret = 'SECRET_RAW_403 sk-raw-secret-403xyz123';
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'forbidden_region',
            message: `Denied: ${rawSecret}`,
            metadata: {
              provider_name: 'Google AI Studio',
              raw: rawSecret,
            },
          },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      LLM.generateText({
        id: 'mis-2406-403-space',
        model: 'openrouter:gemini-2.5-flash',
        instructions: statelessInstructions({ id: 'mis-2406-403-space', text: 'System prompt' }),
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT_403' }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    await Sentry.flush(1000);

    const errorLine = formattedLogs().find((line) => line.includes('[LLM:error]'));
    expect(errorLine).toBeDefined();
    const errorMessage = (JSON.parse(errorLine!) as { message: string }).message;
    expect(errorMessage).toContain('statusCode=403');
    expect(errorMessage).toContain('providerName="Google AI Studio"');
    expect(errorLine).not.toContain('SECRET_RAW_403');
    expect(errorLine).not.toContain('PRIVATE_PROMPT_403');

    const event = sentEvents().at(-1)!;
    expect(event.tags?.['llm.status_code']).toBe('403');
    expect(event.tags?.['llm.upstream_provider']).toBe('Google_AI_Studio');
    expect(event.contexts?.llm).toMatchObject({
      statusCode: 403,
      providerName: 'Google_AI_Studio',
      errorCode: 'forbidden_region',
    });
    const sentryText = JSON.stringify(envelopes);
    expect(sentryText).not.toContain('SECRET_RAW_403');
    expect(sentryText).not.toContain('PRIVATE_PROMPT_403');
  });

  it('preserves upstream diagnostics from onError to terminal NoOutputGeneratedError and Sentry across all 3 streaming entrypoints on 429', async () => {
    const rawSecret = 'STREAM_SECRET_RAW Bearer sk-stream-secret-999999';
    const userPrompt = 'USER_PROMPT_STREAM_SECRET';

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: `Rate limit: ${rawSecret}`,
            metadata: {
              provider_name: 'Google',
              raw: rawSecret,
            },
          },
        }),
        { status: 429, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const assertStreamDiagnostics = async (runStream: () => Promise<void>, method: string, id: string) => {
      capturedLogs.length = 0;
      envelopes.length = 0;

      await runStream();
      // Allow observeStreamFailure's promise microtask and Sentry transport flush to settle.
      await new Promise((resolve) => setTimeout(resolve, 10));
      await Sentry.flush(1000);

      const lines = formattedLogs();
      const errorEventLine = lines.find(
        (line) => line.includes('[LLM:error-event]') && line.includes(`method=${method}`),
      );
      const terminalErrorLine = lines.find((line) => line.includes('[LLM:error]') && line.includes(`method=${method}`));

      expect(errorEventLine).toBeDefined();
      expect(errorEventLine).toContain('statusCode=429');
      expect(errorEventLine).toContain('providerName=Google');

      expect(terminalErrorLine).toBeDefined();
      expect(terminalErrorLine).toContain('statusCode=429');
      expect(terminalErrorLine).toContain('providerName=Google');

      const allLogsText = lines.join('\n');
      expect(allLogsText).not.toContain('STREAM_SECRET_RAW');
      expect(allLogsText).not.toContain('sk-stream-secret-999999');
      expect(allLogsText).not.toContain(userPrompt);

      const events = sentEvents();
      expect(events.length).toBeGreaterThanOrEqual(1);
      const event = events.at(-1)!;
      expect(event.tags?.['llm.status_code']).toBe('429');
      expect(event.tags?.['llm.upstream_provider']).toBe('Google');
      expect(event.contexts?.llm).toMatchObject({
        id,
        method,
        statusCode: 429,
        providerName: 'Google',
      });
      const sentryText = JSON.stringify(envelopes);
      expect(sentryText).not.toContain('STREAM_SECRET_RAW');
      expect(sentryText).not.toContain('sk-stream-secret-999999');
      expect(sentryText).not.toContain(userPrompt);
    };

    await assertStreamDiagnostics(
      async () => {
        const stream = LLM.streamText({
          id: 'stream-text-429',
          model: 'openrouter:gemini-2.5-flash',
          instructions: statelessInstructions({ id: 'stream-text-429', text: 'System' }),
          messages: [{ role: 'user', content: userPrompt }],
          maxRetries: 0,
        });
        for await (const _ of stream.textStream) {
          // drain
        }
        await Promise.allSettled([stream.usage]);
      },
      'streamText',
      'stream-text-429',
    );

    await assertStreamDiagnostics(
      async () => {
        const stream = LLM.streamObject({
          id: 'stream-object-429',
          model: 'openrouter:gemini-2.5-flash',
          schema: z.object({ ok: z.boolean() }),
          instructions: statelessInstructions({ id: 'stream-object-429', text: 'System' }),
          messages: [{ role: 'user', content: userPrompt }],
          maxRetries: 0,
        });
        for await (const _ of stream.partialOutputStream) {
          // drain
        }
        await Promise.allSettled([stream.usage]);
      },
      'streamObject',
      'stream-object-429',
    );

    await assertStreamDiagnostics(
      async () => {
        try {
          for await (const _ of LLM.streamObjectViaTool({
            id: 'stream-tool-429',
            model: 'openrouter:gemini-2.5-flash',
            schema: z.object({ ok: z.boolean() }),
            toolName: 'emit_result',
            toolDescription: 'Emit structured result',
            instructions: statelessInstructions({ id: 'stream-tool-429', text: 'System' }),
            messages: [{ role: 'user', content: userPrompt }],
            maxRetries: 0,
          })) {
            // drain
          }
        } catch {
          // terminal stream failure logs before rethrowing
        }
      },
      'streamObjectViaTool',
      'stream-tool-429',
    );
  });

  it('logs rawTextLength without rawText on NoObjectGeneratedError', async () => {
    const secretModelOutput = 'SECRET_RAW_MODEL_TEXT_NEVER_LOG_THIS';
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-invalid-obj',
          object: 'chat.completion',
          created: 1700000000,
          model: 'google/gemini-2.5-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: secretModelOutput },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      LLM.generateObject({
        id: 'mis-2406-no-object',
        model: 'openrouter:gemini-2.5-flash',
        schema: z.object({ ok: z.boolean() }),
        instructions: statelessInstructions({ id: 'mis-2406-no-object', text: 'System' }),
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT_NO_OBJ' }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    await Sentry.flush(1000);

    const noObjectLine = formattedLogs().find((line) => line.includes('[LLM:no-object]'));
    expect(noObjectLine).toBeDefined();
    const noObjectMessage = (JSON.parse(noObjectLine!) as { message: string }).message;
    expect(noObjectMessage).toContain(`rawTextLength=${secretModelOutput.length}`);

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain(secretModelOutput);
    expect(allText).not.toContain('PRIVATE_PROMPT_NO_OBJ');
  });

  it('degrades unrecognized providers to other and drops colon credential strings across real logs and Sentry transport', async () => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'X-Api-Key:dummy123456',
            type: 'X-Api-Key:dummy123456',
            message: 'Forbidden',
            metadata: {
              provider_name: 'Google Bearer my-secret-token',
              provider: 'Router Bearer my-secret-token',
            },
          },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await expect(
      LLM.generateText({
        id: 'mis-2406-403-adversarial',
        model: 'openrouter:gemini-2.5-flash',
        instructions: statelessInstructions({ id: 'mis-2406-403-adversarial', text: 'System prompt' }),
        messages: [{ role: 'user', content: 'PRIVATE_PROMPT_ADVERSARIAL' }],
        maxRetries: 0,
      }),
    ).rejects.toThrow();

    await Sentry.flush(1000);

    const errorLine = formattedLogs().find((line) => line.includes('[LLM:error]'));
    expect(errorLine).toBeDefined();
    const errorMessage = (JSON.parse(errorLine!) as { message: string }).message;
    expect(errorMessage).toContain('statusCode=403');
    expect(errorMessage).toContain('providerName=other');

    const event = sentEvents().at(-1)!;
    expect(event.tags?.['llm.status_code']).toBe('403');
    expect(event.tags?.['llm.upstream_provider']).toBe('other');
    expect(event.tags?.['llm.error_code']).toBeUndefined();
    expect(event.tags?.['llm.error_type']).toBeUndefined();
    expect(event.contexts?.llm).toMatchObject({
      statusCode: 403,
      providerName: 'other',
    });

    const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
    expect(allText).not.toContain('Bearer');
    expect(allText).not.toContain('my-secret-token');
    expect(allText).not.toContain('X-Api-Key');
    expect(allText).not.toContain('dummy123456');
    expect(allText).not.toContain('PRIVATE_PROMPT_ADVERSARIAL');
  });

  it('rebuilds stack frames cleanly across all 4 generation vectors with real default integrations and drops forged index.js/multiline frames', async () => {
    const poisonText =
      'Upstream error\n' +
      '    at handle (https://example.invalid/file?message=PRIVATE_MARKER:42:3)\n' +
      '    at fakeLocal (/app/src/SECRET_LOCAL.ts:9:1)\n' +
      '    at index.js:3:987654';

    const assertNoStackFrameLeak = async (runCall: () => Promise<unknown>, expectStatusCode?: number) => {
      envelopes = [];
      capturedLogs.length = 0;

      await expect(runCall()).rejects.toThrow();
      await Sentry.flush(1000);

      const events = sentEvents();
      expect(events.length).toBeGreaterThanOrEqual(1);
      const event = events.at(-1)!;
      if (expectStatusCode !== undefined) {
        expect(event.tags?.['llm.status_code']).toBe(String(expectStatusCode));
      }

      const frames =
        (
          event.exception?.values as
            | Array<{ stacktrace?: { frames?: Array<{ filename?: string; module?: string; colno?: number }> } }>
            | undefined
        )?.flatMap((v) => v.stacktrace?.frames ?? []) ?? [];
      expect(frames.some((frame) => frame.filename?.includes('llm.class.ts'))).toBe(true);
      expect(frames.some((frame) => frame.filename === 'index.js' || frame.colno === 987654)).toBe(false);

      const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
      expect(allText).not.toContain('PRIVATE_MARKER');
      expect(allText).not.toContain('SECRET_LOCAL');
      expect(allText).not.toContain('987654');
      expect(allText).not.toContain('example.invalid/file');
    };

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: poisonText,
            metadata: {
              provider_name: 'Google',
              raw: poisonText,
            },
          },
        }),
        { status: 403, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await assertNoStackFrameLeak(
      () =>
        LLM.generateText({
          id: 'mis-2406-frame-403-text',
          model: 'openrouter:gemini-2.5-flash',
          instructions: statelessInstructions({ id: 'mis-2406-frame-403-text', text: 'System' }),
          messages: [{ role: 'user', content: 'USER_PROMPT' }],
          maxRetries: 0,
        }),
      403,
    );

    await assertNoStackFrameLeak(
      () =>
        LLM.generateObject({
          id: 'mis-2406-frame-403-object',
          model: 'openrouter:gemini-2.5-flash',
          schema: z.object({ ok: z.boolean() }),
          instructions: statelessInstructions({ id: 'mis-2406-frame-403-object', text: 'System' }),
          messages: [{ role: 'user', content: 'USER_PROMPT' }],
          maxRetries: 0,
        }),
      403,
    );

    await assertNoStackFrameLeak(
      () =>
        LLM.generateObjectViaTool({
          id: 'mis-2406-frame-403-tool',
          model: 'openrouter:gemini-2.5-flash',
          schema: z.object({ ok: z.boolean() }),
          toolName: 'emit_result',
          toolDescription: 'Emit structured result',
          instructions: statelessInstructions({ id: 'mis-2406-frame-403-tool', text: 'System' }),
          messages: [{ role: 'user', content: 'USER_PROMPT' }],
          maxRetries: 0,
        }),
      403,
    );

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-poison-json',
          object: 'chat.completion',
          created: 1700000000,
          model: 'google/gemini-2.5-flash',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: poisonText },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    await assertNoStackFrameLeak(() =>
      LLM.generateObject({
        id: 'mis-2406-frame-json-parse',
        model: 'openrouter:gemini-2.5-flash',
        schema: z.object({ ok: z.boolean() }),
        instructions: statelessInstructions({ id: 'mis-2406-frame-json-parse', text: 'System' }),
        messages: [{ role: 'user', content: 'USER_PROMPT' }],
        maxRetries: 0,
      }),
    );
  });

  it('survives throwing cause getters in findApiCallError and LLM.generateText error logging (F5)', async () => {
    const throwingCauseError = new Error('outer-boom');
    Object.defineProperty(throwingCauseError, 'cause', {
      get() {
        throw new Error('getter-boom');
      },
      configurable: true,
    });

    expect(findApiCallError(throwingCauseError)).toBeUndefined();
    expect(extractSanitizedApiErrorDiagnostics(throwingCauseError)).toBeUndefined();

    let caught: unknown;
    try {
      await LLM.generateText({
        id: 'mis-2406-throwing-cause-getter',
        model: 'openrouter:gemini-2.5-flash',
        instructions: statelessInstructions({ id: 'mis-2406-throwing-cause-getter', text: 'System' }),
        messages: [{ role: 'user', content: 'USER_PROMPT' }],
        maxRetries: 0,
        ai: {
          prepareStep: () => {
            throw throwingCauseError;
          },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as { cause?: unknown }).cause).toBe(throwingCauseError);
    expect(String(caught)).not.toContain('getter-boom');

    // Note: `@sentry/core` `LinkedErrors` reads `error[key]` (`cause`) unguarded in `preprocessEvent`
    // before `beforeSend`, so the throwing getter case asserts runtime caller error preservation and
    // `[LLM:error]` logging while a normal `TypeError` cause control verifies real default-integration Sentry delivery.
    await Sentry.flush(1000);
    const errorLine = formattedLogs().find((line) => line.includes('[LLM:error]'));
    expect(errorLine).toBeDefined();
    expect(errorLine).not.toContain('getter-boom');

    envelopes = [];
    capturedLogs.length = 0;
    const controlError = new TypeError('normal-cause-control');
    let caughtControl: unknown;
    try {
      await LLM.generateText({
        id: 'mis-2406-normal-cause-control',
        model: 'openrouter:gemini-2.5-flash',
        instructions: statelessInstructions({ id: 'mis-2406-normal-cause-control', text: 'System' }),
        messages: [{ role: 'user', content: 'USER_PROMPT' }],
        maxRetries: 0,
        ai: {
          prepareStep: () => {
            throw controlError;
          },
        },
      });
    } catch (error) {
      caughtControl = error;
    }

    expect(caughtControl).toBeInstanceOf(Error);
    expect((caughtControl as { cause?: unknown }).cause).toBe(controlError);
    await Sentry.flush(1000);
    expect(formattedLogs().some((line) => line.includes('[LLM:error]'))).toBe(true);
    expect(sentEvents().length).toBeGreaterThanOrEqual(1);
  });

  it.each(['client_cancelled', 'TimeoutError'])('logs caller abort (%s) once without Sentry', async (name) => {
    const controller = new AbortController();
    const chunk = {
      id: 'fixture',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fixture',
      choices: [{ index: 0, delta: { role: 'assistant', content: 'hello' }, finish_reason: null }],
    };
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        new ReadableStream({
          start(body) {
            body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
            controller.signal.addEventListener('abort', () => body.close(), { once: true });
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      )) as unknown as typeof fetch;
    const callbacks: unknown[] = [];
    const stream = LLM.streamText({
      id: 'abort-stream',
      model: 'openrouter:gemini-2.5-flash',
      instructions: statelessInstructions({ id: 'abort-stream', text: 'System' }),
      messages: [{ role: 'user', content: 'test' }],
      maxRetries: 0,
      abortSignal: controller.signal,
      ai: {
        onAbort: (event) => {
          callbacks.push(event);
        },
      },
    });
    for await (const token of stream.textStream) {
      expect(token).toBe('hello');
      controller.abort(name === 'TimeoutError' ? Object.assign(new Error('stop'), { name }) : name);
    }
    const [result] = await Promise.allSettled([stream.usage]);
    expect(result.status).toBe('rejected');
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0]).toMatchObject({ steps: [], callId: expect.any(String) });
    await Sentry.flush(1000);
    expect(formattedLogs().filter((line) => line.includes('[LLM:abort]'))).toHaveLength(1);
    expect(formattedLogs().some((line) => line.includes('[LLM:error]'))).toBe(false);
    expect(sentEvents()).toHaveLength(0);
  });

  it('normalizes pre-aborted and async non-Error caller abort reasons to DOMException(AbortError) without cause=string', async () => {
    const abortPrompt = 'PRIVATE_ABORT_USER_PROMPT';
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })) as unknown as typeof fetch;

    const scenarios: Array<{ label: string; reason: unknown; triggerAsync: boolean }> = [
      { label: 'pre-string', reason: 'user_barge_in', triggerAsync: false },
      { label: 'async-string', reason: 'user_barge_in', triggerAsync: true },
      { label: 'pre-empty', reason: '', triggerAsync: false },
      { label: 'async-number', reason: 42, triggerAsync: true },
    ];

    for (const scenario of scenarios) {
      capturedLogs.length = 0;
      envelopes.length = 0;
      const controller = new AbortController();
      if (scenario.triggerAsync) {
        setTimeout(() => controller.abort(scenario.reason), 10);
      } else {
        controller.abort(scenario.reason);
      }

      let caught: unknown;
      try {
        await LLM.generateText({
          id: `abort-norm-${scenario.label}`,
          model: 'openrouter:gemini-2.5-flash',
          instructions: statelessInstructions({ id: `abort-norm-${scenario.label}`, text: 'System prompt' }),
          messages: [{ role: 'user', content: abortPrompt }],
          maxRetries: 0,
          abortSignal: controller.signal,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Oops.Panic);
      const panic = caught as Oops.Panic;
      expect(panic.oopsCode).toBe('AI01');
      expect(panic.cause).toBeInstanceOf(DOMException);
      expect((panic.cause as DOMException).name).toBe('AbortError');

      await Sentry.flush(1000);
      const errorLine = formattedLogs().find((line) => line.includes('[LLM:error]'));
      expect(errorLine).toBeDefined();
      expect(errorLine).toContain('cause=DOMException');
      expect(errorLine).not.toContain('cause=string');

      const event = sentEvents().at(-1)!;
      expect(event.contexts?.error?.causes).toEqual(['DOMException']);

      const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
      expect(allText).not.toContain(abortPrompt);
    }
  });

  it('logs and reports last-attempt transport diagnostics across maxRetries=0 and mixed maxRetries=1 without prompt leak', async () => {
    const netPrompt = 'PRIVATE_TRANSPORT_USER_PROMPT';
    let fetchCalls = 0;
    const scenarioFailures: Array<{ id: string; maxRetries: number; expectedCode: string; expectedCalls: number }> = [
      { id: 'transport-diag-0', maxRetries: 0, expectedCode: 'ECONNREFUSED', expectedCalls: 1 },
      { id: 'transport-diag-1-mixed', maxRetries: 1, expectedCode: 'DEPTH_ZERO_SELF_SIGNED_CERT', expectedCalls: 2 },
    ];

    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        throw Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' });
      }
      throw Object.assign(new TypeError('self signed cert in chain'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    }) as unknown as typeof fetch;

    for (const scenario of scenarioFailures) {
      fetchCalls = 0;
      capturedLogs.length = 0;
      envelopes.length = 0;

      await expect(
        LLM.generateText({
          id: scenario.id,
          model: 'openrouter:gemini-2.5-flash',
          instructions: statelessInstructions({ id: scenario.id, text: 'System prompt' }),
          messages: [{ role: 'user', content: netPrompt }],
          maxRetries: scenario.maxRetries,
        }),
      ).rejects.toThrow();

      expect(fetchCalls).toBe(scenario.expectedCalls);

      await Sentry.flush(1000);
      const errorLine = formattedLogs().find((line) => line.includes('[LLM:error]'));
      expect(errorLine).toBeDefined();
      expect(errorLine).toContain(`errorCode=${scenario.expectedCode}`);
      expect(errorLine).toContain('errorType=transport');
      if (scenario.maxRetries > 0) {
        expect(errorLine).not.toContain('errorCode=ECONNREFUSED');
      }

      const event = sentEvents().at(-1)!;
      expect(event.tags?.['llm.error_code']).toBe(scenario.expectedCode);
      expect(event.tags?.['llm.error_type']).toBe('transport');
      expect(event.contexts?.llm).toMatchObject({
        id: scenario.id,
        method: 'generateText',
        errorCode: scenario.expectedCode,
        errorType: 'transport',
      });

      const allText = `${formattedLogs().join('\n')}\n${JSON.stringify(envelopes)}`;
      expect(allText).not.toContain(netPrompt);
    }
  });
});
