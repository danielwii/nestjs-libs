import { SysEnv } from '@app/env';
import { Oops } from '@app/nest/exceptions/oops';
import { ApiFetcher } from '@app/utils/fetch';
import { devFormatter, prodFormatter } from '@app/utils/log-formatter';

import { LLMBatch, OpenRouterBatchClient } from './llm-batch.class';

import { configure, reset } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { LogRecord } from '@logtape/logtape';

describe('LLMBatch (Generic OpenRouter Batch SDK)', () => {
  const originalFetch = ApiFetcher.fetch;
  const originalKey = SysEnv.AI_OPENROUTER_API_KEY;

  beforeEach(() => {
    (SysEnv as { AI_OPENROUTER_API_KEY: string }).AI_OPENROUTER_API_KEY = 'test-openrouter-key';
  });

  afterEach(() => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
    (SysEnv as { AI_OPENROUTER_API_KEY?: string }).AI_OPENROUTER_API_KEY = originalKey;
  });

  it('exports OpenRouterBatchClient as an equivalent alias', () => {
    expect(OpenRouterBatchClient).toBe(LLMBatch);
  });

  describe('create', () => {
    it('M1 & N1: successfully creates a batch job with normalized model prefix', async () => {
      let capturedUrl = '';
      let capturedInit: RequestInit | undefined;

      (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            id: 'batch_test_123',
            endpoint: '/v1/chat/completions',
            model: 'openai/gpt-6-sol',
            status: 'validating',
            created_at: 1790100000,
            request_counts: { total: 2, completed: 0, failed: 0 },
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const res = await LLMBatch.create({
        model: 'openrouter:gpt-6-sol',
        requests: [
          { custom_id: 'req-1', body: { messages: [{ role: 'user', content: 'hello' }] } },
          { custom_id: 'req-2', body: { messages: [{ role: 'user', content: 'world' }] } },
        ],
      });

      expect(capturedUrl).toBe('https://openrouter.ai/api/v1/batches');
      expect(capturedInit?.method).toBe('POST');
      const headers = capturedInit?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe('Bearer test-openrouter-key');

      const body = JSON.parse(capturedInit?.body as string);
      expect(body.model).toBe('openai/gpt-6-sol');
      expect(body.endpoint).toBe('/v1/chat/completions');
      expect(body.requests[0]?.body.model).toBe('openai/gpt-6-sol');

      expect(res.id).toBe('batch_test_123');
      expect(res.status).toBe('validating');
    });

    it('writes data_collection deny into the body of every request in the batch, over a value the caller wrote', async () => {
      let capturedInit: RequestInit | undefined;
      (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (_url, init) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({
            id: 'batch_deny',
            endpoint: '/v1/chat/completions',
            model: 'openai/gpt-6-sol',
            status: 'validating',
            created_at: 1790100000,
            request_counts: { total: 2, completed: 0, failed: 0 },
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      await LLMBatch.create({
        model: 'openrouter:gpt-6-sol',
        requests: [
          {
            custom_id: 'req-1',
            body: {
              messages: [{ role: 'user', content: 'hello' }],
              provider: { data_collection: 'allow', order: ['openai'] },
            },
          },
          { custom_id: 'req-2', body: { messages: [{ role: 'user', content: 'world' }] } },
        ],
      });

      const body = JSON.parse(capturedInit?.body as string);
      expect(body.requests).toHaveLength(2);
      expect(body.requests[0]?.body.provider).toEqual({ data_collection: 'deny', order: ['openai'] });
      expect(body.requests[1]?.body.provider).toEqual({ data_collection: 'deny' });
    });

    it('M2: rejects duplicate custom_id in the same batch with Oops.Validation before HTTP call', async () => {
      let httpCalled = false;
      (ApiFetcher as unknown as { fetch: unknown }).fetch = (async () => {
        httpCalled = true;
        return new Response('{}');
      }) as unknown as typeof fetch;

      try {
        await LLMBatch.create({
          model: 'openai/gpt-6-sol',
          requests: [
            { custom_id: 'duplicate-id', body: { messages: [{ role: 'user', content: '1' }] } },
            { custom_id: 'duplicate-id', body: { messages: [{ role: 'user', content: '2' }] } },
          ],
        });
        expect.unreachable('Should have thrown Oops.Validation');
      } catch (err) {
        expect(httpCalled).toBe(false);
        expect(err).toBeInstanceOf(Oops.Block);
        const oops = err as Oops.Block;
        expect(oops.httpStatus).toBe(400);
        expect(oops.userMessage).toContain('Duplicate custom_id detected');
      }
    });

    it('M3: rejects empty requests list with Oops.Validation', async () => {
      try {
        await LLMBatch.create({
          model: 'openai/gpt-6-sol',
          requests: [],
        });
        expect.unreachable('Should have thrown Oops.Validation');
      } catch (err) {
        expect(err).toBeInstanceOf(Oops.Block);
      }
    });

    it('rejects model names that normalize to an empty ID with Oops.Validation', async () => {
      let httpCalled = false;
      (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () => {
        httpCalled = true;
        return new Response('{}');
      }) as unknown as typeof fetch;

      // 1. Whitespace only model
      try {
        await LLMBatch.create({
          model: '   ',
          requests: [{ custom_id: 'c1', body: { messages: [{ role: 'user', content: 'hi' }] } }],
        });
        expect.unreachable('Should have rejected whitespace-only model');
      } catch (err) {
        expect(err).toBeInstanceOf(Oops.Block);
        expect(httpCalled).toBe(false);
      }

      // 2. Exact 'openrouter:' prefix without model ID
      try {
        await LLMBatch.create({
          model: 'openrouter:',
          requests: [{ custom_id: 'c1', body: { messages: [{ role: 'user', content: 'hi' }] } }],
        });
        expect.unreachable('Should have rejected prefix-only model');
      } catch (err) {
        expect(err).toBeInstanceOf(Oops.Block);
        const oops = err as Oops.Block;
        expect(oops.userMessage).toContain('Model name cannot be empty');
        expect(httpCalled).toBe(false);
      }
    });

    it('M4: throws Oops.Panic.Config if AI_OPENROUTER_API_KEY is not configured', async () => {
      (SysEnv as { AI_OPENROUTER_API_KEY: string }).AI_OPENROUTER_API_KEY = '';

      try {
        await LLMBatch.create({
          model: 'openai/gpt-6-sol',
          requests: [{ custom_id: '1', body: { messages: [{ role: 'user', content: 'test' }] } }],
        });
        expect.unreachable('Should have thrown Oops.Panic.Config');
      } catch (err) {
        expect(err).toBeInstanceOf(Oops.Panic);
        const oops = err as Oops;
        expect(oops.message).toContain('AI_OPENROUTER_API_KEY is not set');
      }
    });

    it('M7: maps remote 429 to Oops.Block.AIModelRateLimited and 500 to Oops.Panic.ExternalService without logging raw error body', async () => {
      const records: LogRecord[] = [];
      await configure({
        reset: true,
        sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
        loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'debug' }],
      });

      try {
        const rateLimitBody = 'Rate limit reached: BATCH_SECRET_429_PROBE';
        (ApiFetcher as unknown as { fetch: unknown }).fetch = (async () => {
          return new Response(rateLimitBody, { status: 429 });
        }) as unknown as typeof fetch;

        try {
          await LLMBatch.create({
            model: 'openai/gpt-6-sol',
            requests: [{ custom_id: '1', body: { messages: [{ role: 'user', content: 'test' }] } }],
          });
          expect.unreachable('Should have thrown rate limit exception');
        } catch (err) {
          expect(err).toBeInstanceOf(Oops.Block);
          const oops = err as Oops.Block;
          expect(oops.httpStatus).toBe(429);
          expect(oops.message).not.toContain('BATCH_SECRET_429_PROBE');
          expect(String(oops.cause ?? '')).not.toContain('BATCH_SECRET_429_PROBE');
        }

        const serverErrorBody = 'Internal Server Error: BATCH_SECRET_500_PROBE';
        (ApiFetcher as unknown as { fetch: unknown }).fetch = (async () => {
          return new Response(serverErrorBody, { status: 500 });
        }) as unknown as typeof fetch;

        try {
          await LLMBatch.create({
            model: 'openai/gpt-6-sol',
            requests: [{ custom_id: '1', body: { messages: [{ role: 'user', content: 'test' }] } }],
          });
          expect.unreachable('Should have thrown ExternalService exception');
        } catch (err) {
          expect(err).toBeInstanceOf(Oops.Panic);
          const oops = err as Oops;
          expect(oops.message).toContain('External service error: openrouter');
          expect(oops.message).toContain(`HTTP 500, bodyLength=${serverErrorBody.length}`);
          expect(oops.message).not.toContain('BATCH_SECRET_500_PROBE');
          expect(String(oops.cause ?? '')).not.toContain('BATCH_SECRET_500_PROBE');
        }

        const prevEnv = process.env.NODE_ENV;
        let prodOut = '';
        let devOut = '';
        try {
          process.env.NODE_ENV = 'production';
          prodOut = records.map((r) => prodFormatter(r)).join('\n');
          process.env.NODE_ENV = 'development';
          devOut = records.map((r) => devFormatter(r)).join('\n');
        } finally {
          process.env.NODE_ENV = prevEnv;
        }
        expect(prodOut).toContain(`bodyLength=${rateLimitBody.length}`);
        expect(prodOut).toContain(`bodyLength=${serverErrorBody.length}`);
        for (const out of [prodOut, devOut]) {
          expect(out).not.toContain('BATCH_SECRET_429_PROBE');
          expect(out).not.toContain('BATCH_SECRET_500_PROBE');
          expect(out).not.toContain('body=');
        }
      } finally {
        await reset();
      }
    });

    it('redacts raw response schema issue details when OpenRouter returns an invalid Batch response structure', async () => {
      const records: LogRecord[] = [];
      await configure({
        reset: true,
        sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
        loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'debug' }],
      });

      try {
        (ApiFetcher as unknown as { fetch: unknown }).fetch = (async () =>
          new Response(JSON.stringify({ id: 123, status: 'INVALID_BATCH_TOKEN_9e1c' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })) as unknown as typeof fetch;

        await expect(
          LLMBatch.create({
            model: 'openai/gpt-6-sol',
            requests: [{ custom_id: '1', body: { messages: [{ role: 'user', content: 'test' }] } }],
          }),
        ).rejects.toBeInstanceOf(Oops.Panic);

        const prevEnv = process.env.NODE_ENV;
        let prodOut = '';
        try {
          process.env.NODE_ENV = 'production';
          prodOut = records.map((r) => prodFormatter(r)).join('\n');
        } finally {
          process.env.NODE_ENV = prevEnv;
        }
        expect(prodOut).toContain('issueCount=2');
        expect(prodOut).toContain('id:invalid_type');
        expect(prodOut).not.toContain('INVALID_BATCH_TOKEN_9e1c');
      } finally {
        await reset();
      }
    });
  });

  describe('get', () => {
    it('M5: queries batch status by id', async () => {
      let capturedUrl = '';

      (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (url) => {
        capturedUrl = String(url);
        return new Response(
          JSON.stringify({
            id: 'batch_xyz',
            status: 'completed',
            request_counts: { total: 1, completed: 1, failed: 0 },
            results: [{ custom_id: 'req-1', response: { text: 'ok' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const res = await LLMBatch.get('batch_xyz');
      expect(capturedUrl).toBe('https://openrouter.ai/api/v1/batches/batch_xyz');
      expect(res.id).toBe('batch_xyz');
      expect(res.status).toBe('completed');
      expect(res.results?.length).toBe(1);
    });

    it('rejects empty batchId with Oops.Validation', async () => {
      try {
        await LLMBatch.get('   ');
        expect.unreachable('Should have thrown Oops.Validation');
      } catch (err) {
        expect(err).toBeInstanceOf(Oops.Block);
      }
    });
  });

  describe('cancel', () => {
    it('M6: sends cancel request to cancel endpoint', async () => {
      let capturedUrl = '';
      let capturedMethod = '';

      (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (url, init) => {
        capturedUrl = String(url);
        capturedMethod = init?.method ?? 'GET';
        return new Response(
          JSON.stringify({
            id: 'batch_xyz',
            status: 'cancelled',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const res = await LLMBatch.cancel('batch_xyz');
      expect(capturedUrl).toBe('https://openrouter.ai/api/v1/batches/batch_xyz/cancel');
      expect(capturedMethod).toBe('POST');
      expect(res.status).toBe('cancelled');
    });
  });

  describe('getResults', () => {
    it('S1: maps inlined results by custom_id on completed batch', () => {
      const batch = {
        id: 'b1',
        status: 'completed' as const,
        results: [
          { custom_id: 'user-1', response: { reply: 'hello' } },
          { custom_id: 'user-2', response: { reply: 'world' } },
        ],
      };

      const resultsMap = LLMBatch.getResults(batch);
      expect(resultsMap.size).toBe(2);
      expect(resultsMap.get('user-1')?.response).toEqual({ reply: 'hello' });
      expect(resultsMap.get('user-2')?.response).toEqual({ reply: 'world' });
    });

    it('S1: throws Oops.Validation if batch is not completed', () => {
      const batch = {
        id: 'b1',
        status: 'in_progress' as const,
      };

      expect(() => LLMBatch.getResults(batch)).toThrow(Oops.Block);
    });
  });
});
