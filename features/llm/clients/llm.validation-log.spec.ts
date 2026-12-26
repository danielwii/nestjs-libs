import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';
import { devFormatter, prodFormatter } from '@app/utils/log-formatter';

import { statelessInstructions } from './index';
import { LLM } from './llm.class';
import { resetLLMClients } from './llm.clients';

import { configure, reset } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { z } from 'zod';

import type { LogRecord } from '@logtape/logtape';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;
const MODEL = 'openrouter:claude-sonnet-5';
const SECRET_RAW_ECHO = 'USER_SECRET_VALUE_9f2a';
const SECRET_FIELD_VALUE = 'NOT_A_NUM_8c1b';
const SECRET_EMBED_BODY = 'ECHOED_USER_TEXT_4b7e';

describe('LLM log redaction on tool validation and embedding HTTP errors', () => {
  const originalFetcher = ApiFetcher.fetch;
  const originalGlobalFetch = globalThis.fetch;
  const originalOpenRouterKey = sysEnvMut.AI_OPENROUTER_API_KEY;
  const originalGeminiKey = sysEnvMut.AI_GOOGLE_API_KEY;
  const originalJinaKey = sysEnvMut.AI_JINA_API_KEY;
  const originalVoyageKey = sysEnvMut.AI_VOYAGE_API_KEY;
  const originalNodeEnv = process.env.NODE_ENV;
  const records: LogRecord[] = [];

  beforeEach(async () => {
    records.length = 0;
    sysEnvMut.AI_OPENROUTER_API_KEY = 'test-openrouter-key';
    sysEnvMut.AI_GOOGLE_API_KEY = 'test-gemini-key';
    sysEnvMut.AI_JINA_API_KEY = 'test-jina-key';
    sysEnvMut.AI_VOYAGE_API_KEY = 'test-voyage-key';
    resetLLMClients();
    await configure({
      reset: true,
      sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'debug' }],
    });
  });

  afterEach(async () => {
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetcher;
    globalThis.fetch = originalGlobalFetch;
    sysEnvMut.AI_OPENROUTER_API_KEY = originalOpenRouterKey;
    sysEnvMut.AI_GOOGLE_API_KEY = originalGeminiKey;
    sysEnvMut.AI_JINA_API_KEY = originalJinaKey;
    sysEnvMut.AI_VOYAGE_API_KEY = originalVoyageKey;
    process.env.NODE_ENV = originalNodeEnv;
    resetLLMClients();
    await reset();
  });

  it('generateObjectViaTool validation failure logs only field paths, issue codes, and lengths — never raw output, field values, or custom messages', async () => {
    const toolArguments = JSON.stringify({
      note: SECRET_RAW_ECHO,
      count: SECRET_FIELD_VALUE,
    });
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(
        JSON.stringify({
          id: 'chatcmpl-val-1',
          object: 'chat.completion',
          created: 0,
          model: 'fixture-model',
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'call-1', type: 'function', function: { name: 'extract', arguments: toolArguments } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;

    const schema = z.object({
      note: z.string().superRefine((val, ctx) => {
        ctx.addIssue({ code: 'custom', message: `Rejected custom note: ${val}` });
      }),
      count: z.number(),
    });

    await expect(
      LLM.generateObjectViaTool({
        id: 'val-redaction-probe',
        model: MODEL,
        schema,
        instructions: statelessInstructions({ id: 'val-redaction', text: 'Extract fields.' }),
        messages: [{ role: 'user', content: 'extract' }],
        maxRetries: 0,
      }),
    ).rejects.toMatchObject({
      oopsCode: 'AI04',
      internalDetails: expect.stringContaining('validation-failed'),
    });

    process.env.NODE_ENV = 'production';
    const prodLines = records.map((r) => prodFormatter(r)).join('\n');
    process.env.NODE_ENV = 'development';
    const devLines = records.map((r) => devFormatter(r)).join('\n');

    expect(prodLines).toContain('[LLM:validation-failed]');
    expect(prodLines).toContain(`rawInputLength=${toolArguments.length}`);
    expect(prodLines).toContain(`preprocessedLength=${toolArguments.length}`);
    expect(prodLines).toContain('issueCount=2');
    expect(prodLines).toContain('note:custom');
    expect(prodLines).toContain('count:invalid_type');

    for (const output of [prodLines, devLines]) {
      expect(output).not.toContain(SECRET_RAW_ECHO);
      expect(output).not.toContain(SECRET_FIELD_VALUE);
      expect(output).not.toContain('Rejected custom note');
      expect(output).not.toContain('rawInput=');
      expect(output).not.toContain('preprocessed=');
    }
  });

  it('embedding HTTP errors record status and bodyLength without embedding raw response body into Oops message or logs', async () => {
    const errorBody = JSON.stringify({ error: { message: `Invalid text: ${SECRET_EMBED_BODY}` } });
    (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async () =>
      new Response(errorBody, {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    const models = [
      'jina:jina-embeddings-v5-text-small',
      'voyage:voyage-3.5-lite',
      'gemini:gemini-embedding-001',
    ] as const;

    for (const model of models) {
      records.length = 0;
      let caught: unknown;
      try {
        await LLM.embedding({ id: `embed-err-${model}`, model, text: 'hello' });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const err = caught as Error & { internalDetails?: string };
      expect(err.message).toContain(`HTTP 400 (bodyLength=${errorBody.length})`);
      expect(err.message).not.toContain(SECRET_EMBED_BODY);
      expect(err.internalDetails ?? '').not.toContain(SECRET_EMBED_BODY);
      expect(records.map((r) => prodFormatter(r)).join('\n')).not.toContain(SECRET_EMBED_BODY);
    }
  });
});
