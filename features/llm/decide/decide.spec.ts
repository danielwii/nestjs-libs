import { SysEnv } from '@app/env';
import { isolatedPwd } from '@app/env/testing/isolated-pwd';
import { Oops } from '@app/nest/exceptions/oops';

import { extractSanitizedApiErrorDiagnostics } from '../clients/error-diagnostics';
import { LLM } from '../clients/llm.class';
import { isDecisionInputPartArray } from '../index';
import { getCostFromUsage } from '../utils/cost-calculator';
import { D } from './d';
import { setDecideFetcherForTest } from './decide.client';
import { classifyDecideError, DecideHttpError } from './decide.errors';

import assert from 'node:assert/strict';
import { join } from 'node:path';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Result } from 'neverthrow';
import { z } from 'zod';

import type {
  DecideParams,
  DecisionModelKey,
  GoogleDecisionModelKey,
  MapQuestionToAnswer,
  NoulQuestion,
  OpenAIDecisionModelKey,
  OpenRouterDecisionModelKey,
  RefusalAnswer,
  ScoreAnswer,
  TypeSafeDecisionModelKey,
} from './decide.types';

describe('LLM.decide & LLM.safeDecide + D.* Polymorphic Decision Engine', () => {
  const prevTypeSafeKey = SysEnv.AI_TYPESAFE_API_KEY;
  const prevGoogleKey = SysEnv.AI_GOOGLE_API_KEY;
  const prevOpenAIKey = SysEnv.AI_OPENAI_API_KEY;
  const prevOpenRouterKey = SysEnv.AI_OPENROUTER_API_KEY;

  beforeEach(() => {
    SysEnv.AI_TYPESAFE_API_KEY = 'ts-test-key';
    SysEnv.AI_GOOGLE_API_KEY = 'google-test-key';
    SysEnv.AI_OPENAI_API_KEY = 'openai-test-key';
    SysEnv.AI_OPENROUTER_API_KEY = 'openrouter-test-key';
  });

  afterEach(() => {
    setDecideFetcherForTest(null);
    SysEnv.AI_TYPESAFE_API_KEY = prevTypeSafeKey;
    SysEnv.AI_GOOGLE_API_KEY = prevGoogleKey;
    SysEnv.AI_OPENAI_API_KEY = prevOpenAIKey;
    SysEnv.AI_OPENROUTER_API_KEY = prevOpenRouterKey;
  });

  it('marks the locally priced decision cost as estimated on the usage and in the end-of-call log', async () => {
    setDecideFetcherForTest(
      Object.assign(
        async () =>
          Response.json({
            model: 'jev-1.14.0',
            answers: { ok: { type: 'noul', noul: 0.9 } },
            usage: { input_tokens: 2000 },
          }),
        { preconnect: fetch.preconnect },
      ),
    );
    const lines: string[] = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void lines.push(record.message.join('')) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
    });

    try {
      const result = await LLM.decide({
        id: 'decide-cost-source',
        model: 'typesafe:jev-1.14.0',
        input: 'text',
        questions: { ok: D.noul('Is it ok?') },
      });

      // 2000 input tokens at Jev's $0.042 per million, worked out by hand rather than through the price table.
      expect(result.usage.cost).toBeCloseTo(0.000084, 9);
      expect(result.usage.costSource).toBe('estimated');
      expect(lines.find((line) => line.includes('[LLM:end]'))).toContain('cost=$0.000084(est)');
    } finally {
      await resetLogTape();
    }
  });

  it('compiles TypeSafe (typesafe:jev-1.14.0) wire request with multimodal assets, headers, and normalizes noul/choice/score/box answers + cost', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    setDecideFetcherForTest((async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          model: 'jev-1.14.0',
          answers: {
            isInvoice: { type: 'noul', noul: 0.94 },
            route: {
              type: 'choice',
              choice: 'billing',
              probabilities: { billing: 0.82, tech: 0.12, sales: 0.06 },
              confidence: 0.82,
            },
            urgency: {
              type: 'score',
              score: 1.7,
              probabilities: { '0': 0.05, '1': 0.2, '2': 0.75 },
              confidence: 0.75,
            },
            totalAmountBox: {
              type: 'box',
              box: { top: 0.12, bottom: 0.18, left: 0.65, right: 0.88 },
              confidence: 0.91,
            },
          },
          usage: { input_tokens: 2000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch);

    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    const result = await LLM.decide({
      id: 'ts-multimodal-test',
      model: 'typesafe:jev-1.14.0',
      input: [
        D.text('Inspect the attached receipt image:'),
        D.image(pngBytes, { mediaType: 'image/png', key: 'receipt_img' }),
      ],
      questions: {
        isInvoice: D.noul('Is this document an invoice?', {
          yes: 'Contains line items and total due',
          no: 'General correspondence',
        }),
        route: D.choice('Which department owns this?', {
          billing: {
            description: 'Invoices and payment issues',
            notFor: 'API bugs',
            examples: ['Refund request'],
          },
          tech: 'Technical troubleshooting',
          sales: null,
        }),
        urgency: D.score('Rate urgency from 0 to 2', ['Low', 'Medium', 'Critical']),
        totalAmountBox: D.box('Locate the total due amount on the receipt'),
      },
      providerOptions: {
        typesafe: { longContext: true },
      },
    });

    expect(capturedUrl).toBe('https://api.typesafe.ai/v1/systemone');
    expect(capturedHeaders['Authorization']).toBe('Bearer ts-test-key');
    expect(capturedHeaders['TypeSafe-Danger-Zone-Images']).toBe('true');
    expect(capturedHeaders['TypeSafe-Danger-Zone-Long-Context']).toBe('true');

    expect(capturedBody).toEqual({
      model: 'jev-1.14.0',
      state: 'Inspect the attached receipt image:\n<asset:receipt_img>',
      assets: {
        receipt_img: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
      },
      questions: {
        isInvoice: {
          type: 'noul',
          instructions: 'Is this document an invoice?',
          criteria: {
            true: 'Contains line items and total due',
            false: 'General correspondence',
          },
        },
        route: {
          type: 'choice',
          instructions: 'Which department owns this?',
          criteria: {
            billing: {
              description: 'Invoices and payment issues',
              not_for: 'API bugs',
              examples: ['Refund request'],
            },
            tech: 'Technical troubleshooting',
            sales: null,
          },
        },
        urgency: {
          type: 'score',
          instructions: 'Rate urgency from 0 to 2',
          criteria: ['Low', 'Medium', 'Critical'],
        },
        totalAmountBox: {
          type: 'box',
          instructions: 'Locate the total due amount on the receipt',
        },
      },
    });

    expect(result.model).toBe('jev-1.14.0');
    expect(result.answers.isInvoice).toEqual({
      type: 'noul',
      probability: 0.94,
    });
    expect(result.answers.route.type).toBe('choice');
    expect(result.answers.route.choice).toBe('billing');
    expect(result.answers.route.topProbability).toBeCloseTo(0.82, 6);
    expect(result.answers.route.margin).toBeCloseTo(0.7, 6);

    expect(result.answers.urgency).toEqual({
      type: 'score',
      score: 1.7,
      normalizedScore: 0.85,
      probabilities: [0.05, 0.2, 0.75],
    });

    // Verify JSON round-trip preserves exact ScoreAnswer shape (readonly number[], no stringified keys)
    const roundTripped = JSON.parse(JSON.stringify(result.answers.urgency)) as ScoreAnswer;
    expect(roundTripped).toEqual(result.answers.urgency);
    expect(Array.isArray(roundTripped.probabilities)).toBe(true);

    expect(result.answers.totalAmountBox).toEqual({
      type: 'box',
      box: { top: 0.12, bottom: 0.18, left: 0.65, right: 0.88 },
      confidence: 0.91,
    });

    // 2000 tokens * $0.042 / 1M = $0.000084
    expect(result.usage.inputTokens).toBe(2000);
    expect(result.usage.outputTokens).toBe(0);
    expect(result.usage.cost).toBeCloseTo(0.000084, 9);
  });

  it('sends typesafe:jev-1.16.0 with noul and box questions and bills input tokens only', async () => {
    let capturedBody: unknown;
    setDecideFetcherForTest((async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          model: 'jev-1.16.0',
          answers: {
            isInvoice: { type: 'noul', noul: 0.9 },
            total: { type: 'box', box: { top: 0.1, bottom: 0.2, left: 0.3, right: 0.4 }, confidence: 0.8 },
          },
          usage: { input_tokens: 2000, output_tokens: 300 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch);

    const result = await LLM.decide({
      id: 'ts-jev-1-16',
      model: 'typesafe:jev-1.16.0',
      input: 'Invoice total: 42',
      questions: { isInvoice: D.noul('Is this an invoice?'), total: D.box('Locate the total') },
    });

    expect(capturedBody).toMatchObject({
      model: 'jev-1.16.0',
      questions: { isInvoice: { type: 'noul' }, total: { type: 'box' } },
    });
    expect([result.answers.isInvoice.type, result.answers.total.type]).toEqual(['noul', 'box']);
    // Output is free: the adapter records no output tokens even when the response reports some
    expect([result.usage.inputTokens, result.usage.outputTokens]).toEqual([2000, 0]);
    expect(result.usage.cost).toBeCloseTo(0.000084, 9);
  });

  it('compiles Google (google:gemini-decision-1) wire request with PDF + fileUri parts, strips symmetric confidence on noul, and bills cached tokens at $0.006/1M', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    setDecideFetcherForTest((async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          model: 'gemini-decision-1',
          answers: {
            hasSignature: {
              type: 'noul',
              noul: 0.88,
              confidence: 0.76, // Symmetric 2 * |0.88 - 0.5| — must be stripped
            },
            docType: {
              type: 'choice',
              choice: 'contract',
              probabilities: { contract: 0.75, nda: 0.2, invoice: 0.05 },
              confidence: 0.75,
            },
            quality: {
              type: 'score',
              score: 2.4,
              probabilities: [0.0, 0.1, 0.4, 0.5],
              confidence: 0.5,
            },
          },
          usage: {
            total_input_tokens: 10_000,
            total_cached_tokens: 6_000,
            total_tokens: 10_000,
            total_output_tokens: 0,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch);

    const pdfBytes = Buffer.from('%PDF-1.7 fake content');
    const result = await LLM.decide({
      id: 'google-multimodal-test',
      model: 'google:gemini-decision-1',
      input: [
        D.text('Verify contract execution status:'),
        D.audio(Uint8Array.from([1, 2, 3]), { mediaType: 'audio/wav' }),
        D.image(Uint8Array.from([9, 8, 7])),
        D.pdf(pdfBytes, { resolution: 'high' }),
        D.fileUri('gs://corp-contracts/annex-a.mp4', {
          mediaType: 'video/mp4',
          resolution: 'low',
        }),
      ],
      questions: {
        hasSignature: D.noul('Is the contract signed by both parties?', {
          yes: 'Both signature blocks contain ink or digital signatures',
          no: 'One or both signature blocks are blank',
        }),
        docType: D.choice('Classify document type', ['contract', 'nda', 'invoice'] as const),
        quality: D.score('Scan legibility', ['Unreadable', 'Poor', 'Good', 'Crisp']),
      },
    });

    expect(capturedUrl).toBe('https://generativelanguage.googleapis.com/v1beta/decisions');
    expect(capturedHeaders['x-goog-api-key']).toBe('google-test-key');
    expect(capturedBody).toEqual({
      model: 'gemini-decision-1',
      input: [
        { type: 'text', text: 'Verify contract execution status:' },
        { type: 'audio', data: Buffer.from([1, 2, 3]).toString('base64'), mime_type: 'audio/wav' },
        { type: 'image', data: Buffer.from([9, 8, 7]).toString('base64'), mime_type: 'image/png' },
        {
          type: 'document',
          data: pdfBytes.toString('base64'),
          mime_type: 'application/pdf',
          resolution: 'high',
        },
        {
          type: 'video',
          uri: 'gs://corp-contracts/annex-a.mp4',
          mime_type: 'video/mp4',
          resolution: 'low',
        },
      ],
      questions: {
        hasSignature: {
          type: 'noul',
          instructions:
            'Is the contract signed by both parties?\nCriteria for YES (true): Both signature blocks contain ink or digital signatures\nCriteria for NO (false): One or both signature blocks are blank',
        },
        docType: {
          type: 'choice',
          instructions: 'Classify document type',
          criteria: { contract: '', nda: '', invoice: '' },
        },
        quality: {
          type: 'score',
          instructions: 'Scan legibility',
          criteria: ['Unreadable', 'Poor', 'Good', 'Crisp'],
        },
      },
    });

    // Verify symmetric `confidence` is stripped from NoulAnswer
    expect(result.answers.hasSignature).toEqual({
      type: 'noul',
      probability: 0.88,
    });
    expect('confidence' in result.answers.hasSignature).toBe(false);

    expect(result.answers.docType.choice).toBe('contract');
    expect(result.answers.docType.topProbability).toBeCloseTo(0.75, 6);
    expect(result.answers.docType.margin).toBeCloseTo(0.55, 6);

    expect(result.answers.quality).toEqual({
      type: 'score',
      score: 2.4,
      normalizedScore: 0.8,
      probabilities: [0.0, 0.1, 0.4, 0.5],
    });

    // 4000 uncached * $0.06/1M ($0.00024) + 6000 cached * $0.006/1M ($0.000036) = $0.000276
    expect(result.usage.inputTokens).toBe(10_000);
    expect(result.usage.inputTokenDetails?.noCacheTokens).toBe(4_000);
    expect(result.usage.inputTokenDetails?.cacheReadTokens).toBe(6_000);
    expect(result.usage.cost).toBeCloseTo(0.000276, 8);
  });

  it('compiles OpenAI (openai:gpt-6-luna) Record questions into named predicate/choice/score array, re-indexes answers, and bills cached tokens at $0.01/1M', async () => {
    let capturedBody: Record<string, unknown> = {};

    setDecideFetcherForTest((async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      return new Response(
        JSON.stringify({
          id: 'dec_123',
          model: 'gpt-6-luna-2026-10',
          answers: [
            {
              type: 'predicate',
              name: 'needsEscalation',
              probability: 0.15,
            },
            {
              type: 'choice',
              name: 'intent',
              choice: 'refund',
              probabilities: [
                { value: 'refund', probability: 0.6 },
                { value: 'exchange', probability: 0.35 },
                { value: 'cancel', probability: 0.05 },
              ],
              confidence: 0.6,
            },
            {
              type: 'score',
              name: 'sentiment',
              score: 0.5,
              probabilities: [
                { value: 0, label: '0', probability: 0.6 },
                { value: 1, label: '1', probability: 0.3 },
                { value: 2, label: '2', probability: 0.1 },
              ],
              confidence: 0.6,
            },
          ],
          usage: {
            input_tokens: 5_000,
            input_tokens_details: { cached_tokens: 2_000 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch);

    const safeResult = await LLM.safeDecide({
      id: 'openai-test',
      model: 'openai:gpt-6-luna',
      input: { customerId: 'cust_42', message: 'I want my money back' },
      questions: {
        needsEscalation: D.noul('Does this message threaten legal action?'),
        intent: D.choice('Primary customer intent', {
          refund: 'Wants money returned',
          exchange: 'Wants replacement item',
          cancel: null,
        }),
        sentiment: D.score('Customer satisfaction', ['Angry', 'Neutral', 'Happy']),
      },
    });

    expect(safeResult.isOk()).toBe(true);
    const result = safeResult._unsafeUnwrap();

    expect(capturedBody).toEqual({
      model: 'gpt-6-luna',
      input: JSON.stringify({ customerId: 'cust_42', message: 'I want my money back' }),
      questions: [
        {
          type: 'predicate',
          name: 'needsEscalation',
          instructions: 'Does this message threaten legal action?',
        },
        {
          type: 'choice',
          name: 'intent',
          instructions: 'Primary customer intent',
          choices: [
            { value: 'refund', description: 'Wants money returned' },
            { value: 'exchange', description: 'Wants replacement item' },
            { value: 'cancel' },
          ],
        },
        {
          type: 'score',
          name: 'sentiment',
          instructions: 'Customer satisfaction',
          levels: [
            { label: '0', description: 'Angry' },
            { label: '1', description: 'Neutral' },
            { label: '2', description: 'Happy' },
          ],
        },
      ],
    });

    expect(result.answers.needsEscalation).toEqual({
      type: 'noul',
      probability: 0.15,
    });
    expect(result.answers.intent).toEqual({
      type: 'choice',
      choice: 'refund',
      probabilities: { refund: 0.6, exchange: 0.35, cancel: 0.05 },
      topProbability: 0.6,
      margin: 0.25,
    });
    expect(result.answers.sentiment).toEqual({
      type: 'score',
      score: 0.5,
      normalizedScore: 0.25,
      probabilities: [0.6, 0.3, 0.1],
    });

    // 3000 uncached * $0.10/1M ($0.0003) + 2000 cached * $0.01/1M ($0.00002) = $0.00032
    expect(result.usage.cost).toBeCloseTo(0.00032, 8);
  });

  it('D.noul refuses criteria under any key but yes / no, which would otherwise be sent as null', () => {
    const wireNames: object = { true: 'asks for a refund', false: 'does not' };
    expect(() => D.noul('Is it a refund request?', wireNames)).toThrow('got: true, false');
    expect(D.noul('Is it a refund request?', { yes: 'asks for a refund' }).criteria).toEqual({
      yes: 'asks for a refund',
    });
  });

  it('evaluates polarity-neutral D.band and D.choiceBand thresholds and rejects invalid thresholds', () => {
    expect(D.band({ probability: 0.12 }, { low: 0.2, high: 0.8 })).toBe('low');
    expect(D.band({ probability: 0.5 }, { low: 0.2, high: 0.8 })).toBe('abstain');
    expect(D.band({ probability: 0.8 }, { low: 0.2, high: 0.8 })).toBe('high');
    expect(D.band({ normalizedScore: 0.9 }, { low: 0.3, high: 0.75 })).toBe('high');
    expect(D.band(0.05, { low: 0.1, high: 0.9 })).toBe('low');

    try {
      D.band(0.5, { low: 0.8, high: 0.2 });
      expect.unreachable('Expected D.band to throw Oops.Panic.Invariant');
    } catch (err) {
      expect(err).toBeInstanceOf(Oops.Panic);
      expect((err as Oops.Panic).getCombinedCode()).toBe('0x0403GN08');
    }
    try {
      D.choiceBand({ topProbability: 0.72, margin: 0.35 }, { minProbability: 1.5, minMargin: 0.2 });
      expect.unreachable('Expected D.choiceBand to throw Oops.Panic.Invariant');
    } catch (err) {
      expect(err).toBeInstanceOf(Oops.Panic);
      expect((err as Oops.Panic).getCombinedCode()).toBe('0x0403GN08');
    }

    expect(D.choiceBand({ topProbability: 0.72, margin: 0.35 }, { minProbability: 0.7, minMargin: 0.2 })).toBe(
      'confident',
    );
    expect(D.choiceBand({ topProbability: 0.72, margin: 0.12 }, { minProbability: 0.7, minMargin: 0.2 })).toBe(
      'abstain',
    );
  });

  it("classifies HTTP 402/429 as RateLimited, Google/OpenAI HTTP 400 safety blocks as AI03 Block, non-safety HTTP 400/422 as AI01 Panic with sanitized cause, and returns an OpenAI refusal as that question's answer", async () => {
    // 1. TypeSafe HTTP 402 quota exhausted -> AIModelRateLimited (AI02)
    setDecideFetcherForTest(
      async () =>
        new Response(JSON.stringify({ message: 'Insufficient credits' }), {
          status: 402,
        }),
    );

    const quotaRes = await LLM.safeDecide({
      id: 'err-402',
      model: 'typesafe:jev-1.14.0',
      input: 'hello',
      questions: { q: D.noul('test') },
    });
    expect(quotaRes.isErr()).toBe(true);
    const quotaErr = quotaRes._unsafeUnwrapErr();
    expect(quotaErr).toBeInstanceOf(Oops.Block);
    expect(quotaErr.oopsCode).toBe('AI02');
    expect(quotaErr.httpStatus).toBe(429);

    // 1b. HTTP 429 rate limited -> AIModelRateLimited (AI02) with preserved DecideHttpError cause
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            detail: { error_type: 'rate_limit_exceeded', message: 'ECHO_429_RAW_SECRET too many requests' },
          }),
          { status: 429 },
        ),
    );

    const rateLimitRes = await LLM.safeDecide({
      id: 'err-429',
      model: 'typesafe:jev-1.14.0',
      input: 'hello',
      questions: { q: D.noul('test') },
    });
    expect(rateLimitRes.isErr()).toBe(true);
    const rateLimitErr = rateLimitRes._unsafeUnwrapErr();
    expect(rateLimitErr).toBeInstanceOf(Oops.Block);
    expect(rateLimitErr.oopsCode).toBe('AI02');
    expect(rateLimitErr.httpStatus).toBe(429);
    expect(rateLimitErr.internalDetails ?? '').not.toContain('ECHO_429_RAW_SECRET');
    expect(rateLimitErr.cause).toBeInstanceOf(DecideHttpError);
    expect((rateLimitErr.cause as DecideHttpError).status).toBe(429);
    expect(JSON.stringify((rateLimitErr.cause as DecideHttpError).body)).toContain('ECHO_429_RAW_SECRET');
    expect(extractSanitizedApiErrorDiagnostics(rateLimitErr)).toEqual({
      statusCode: 429,
      providerName: 'TypeSafe',
      errorType: 'rate_limit_exceeded',
    });

    // 2. Google HTTP 400 structured SAFETY block -> AI03 Block with sanitized internalDetails
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              status: 'INVALID_ARGUMENT',
              message: 'ECHO_SAFETY_TEXT_400 Request blocked by SAFETY filter',
              details: [{ reason: 'SAFETY' }],
            },
          }),
          { status: 400 },
        ),
    );

    const safetyRes = await LLM.safeDecide({
      id: 'err-google-safety',
      model: 'google:gemini-decision-1',
      input: 'test',
      questions: { q: D.noul('test') },
    });
    expect(safetyRes.isErr()).toBe(true);
    const safetyErr = safetyRes._unsafeUnwrapErr();
    expect(safetyErr.oopsCode).toBe('AI03');
    expect(safetyErr.internalDetails ?? '').toContain('statusCode=400');
    expect(safetyErr.internalDetails ?? '').toContain('providerName=Google');
    expect(safetyErr.internalDetails ?? '').toContain('errorType=INVALID_ARGUMENT');
    expect(safetyErr.internalDetails ?? '').not.toContain('ECHO_SAFETY_TEXT_400');
    expect(safetyErr.cause).toBeInstanceOf(DecideHttpError);
    expect(JSON.stringify((safetyErr.cause as DecideHttpError).body)).toContain('ECHO_SAFETY_TEXT_400');

    // 2b. HTTP 400 with free-text 'safety' in validation message (F2 regression) -> AI01 Panic (NOT AI03, NOT 400)
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              status: 'INVALID_ARGUMENT',
              message: "Invalid schema for question 'safety': options must be non-empty",
            },
          }),
          { status: 400 },
        ),
    );

    const freeTextSafetyRes = await LLM.safeDecide({
      id: 'err-google-validation-with-safety-word',
      model: 'google:gemini-decision-1',
      input: 'test',
      questions: { safety: D.noul('test') },
    });
    expect(freeTextSafetyRes.isErr()).toBe(true);
    const freeTextSafetyErr = freeTextSafetyRes._unsafeUnwrapErr();
    expect(freeTextSafetyErr).toBeInstanceOf(Oops.Panic);
    expect(freeTextSafetyErr.httpStatus).toBe(500);
    expect(freeTextSafetyErr.getCombinedCode()).toBe('0x0305AI01');
    expect(freeTextSafetyErr.userMessage).toBe('服务暂时不可用，请稍后重试');
    expect(freeTextSafetyErr.internalDetails ?? '').toContain('errorType=INVALID_ARGUMENT');
    expect(freeTextSafetyErr.internalDetails ?? '').not.toContain('options must be non-empty');
    expect(freeTextSafetyErr.cause).toBeInstanceOf(DecideHttpError);
    expect(JSON.stringify((freeTextSafetyErr.cause as DecideHttpError).body)).toContain('options must be non-empty');

    // 2c. OpenAI HTTP 400 structured content_policy_violation code -> AI03 Block
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'content_policy_violation',
              type: 'invalid_request_error',
              message: 'ECHO_OPENAI_POLICY_RAW Blocked by policy',
            },
          }),
          { status: 400 },
        ),
    );

    const openaiPolicyRes = await LLM.safeDecide({
      id: 'err-openai-policy-code',
      model: 'openai:gpt-6-luna',
      input: 'test',
      questions: { q: D.noul('test') },
    });
    expect(openaiPolicyRes.isErr()).toBe(true);
    const openaiPolicyErr = openaiPolicyRes._unsafeUnwrapErr();
    expect(openaiPolicyErr.oopsCode).toBe('AI03');
    expect(openaiPolicyErr.internalDetails ?? '').toContain('errorCode=content_policy_violation');
    expect(openaiPolicyErr.internalDetails ?? '').not.toContain('ECHO_OPENAI_POLICY_RAW');

    // 3. Google HTTP 400 malformed schema -> AI01 Panic with neutral userMessage, sanitized internalDetails, preserved cause
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            error: { status: 'INVALID_ARGUMENT', message: 'questions field is malformed' },
          }),
          { status: 400 },
        ),
    );

    const validationRes = await LLM.safeDecide({
      id: 'err-google-validation',
      model: 'google:gemini-decision-1',
      input: 'test',
      questions: { q: D.noul('test') },
    });
    expect(validationRes.isErr()).toBe(true);
    const validationErr = validationRes._unsafeUnwrapErr();
    expect(validationErr).toBeInstanceOf(Oops.Panic);
    expect(validationErr.httpStatus).toBe(500);
    expect(validationErr.getCombinedCode()).toBe('0x0305AI01');
    expect(validationErr.userMessage).toBe('服务暂时不可用，请稍后重试');
    expect(validationErr.internalDetails ?? '').toContain('errorType=INVALID_ARGUMENT');
    expect(validationErr.internalDetails ?? '').not.toContain('questions field is malformed');
    expect(validationErr.cause).toBeInstanceOf(DecideHttpError);
    expect((validationErr.cause as DecideHttpError).status).toBe(400);
    expect(JSON.stringify((validationErr.cause as DecideHttpError).body)).toContain('questions field is malformed');

    // 3b. TypeSafe HTTP 400 max_tokens_exceeded -> AI01 Panic, sanitized diagnostics extracted via cause, raw echo omitted
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            detail: {
              error_type: 'max_tokens_exceeded',
              message: 'ECHO_TYPESAFE_USER_PROMPT_SECRET exceeded 4096 tokens',
            },
          }),
          { status: 400 },
        ),
    );

    const maxTokensRes = await LLM.safeDecide({
      id: 'err-typesafe-max-tokens',
      model: 'typesafe:jev-1.14.0',
      input: 'hello',
      questions: { q: D.noul('test') },
    });
    expect(maxTokensRes.isErr()).toBe(true);
    const maxTokensErr = maxTokensRes._unsafeUnwrapErr();
    expect(maxTokensErr).toBeInstanceOf(Oops.Panic);
    expect(maxTokensErr.httpStatus).toBe(500);
    expect(maxTokensErr.getCombinedCode()).toBe('0x0305AI01');
    expect(maxTokensErr.userMessage).toBe('服务暂时不可用，请稍后重试');
    expect(maxTokensErr.internalDetails ?? '').toContain('errorType=max_tokens_exceeded');
    expect(maxTokensErr.internalDetails ?? '').not.toContain('ECHO_TYPESAFE_USER_PROMPT_SECRET');
    expect(maxTokensErr.userMessage).not.toContain('ECHO_TYPESAFE_USER_PROMPT_SECRET');
    expect(maxTokensErr.cause).toBeInstanceOf(DecideHttpError);
    expect(JSON.stringify((maxTokensErr.cause as DecideHttpError).body)).toContain('ECHO_TYPESAFE_USER_PROMPT_SECRET');
    expect(extractSanitizedApiErrorDiagnostics(maxTokensErr)).toEqual({
      statusCode: 400,
      providerName: 'TypeSafe',
      errorType: 'max_tokens_exceeded',
    });

    // 3c. TypeSafe HTTP 422 unprocessable schema -> AI01 Panic (NOT Oops.Validation), sanitized cause & diagnostics
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            detail: {
              error_type: 'unprocessable_schema',
              message: 'ECHO_422_RAW_SECRET invalid question definition',
            },
          }),
          { status: 422 },
        ),
    );

    const unprocessableRes = await LLM.safeDecide({
      id: 'err-typesafe-422',
      model: 'typesafe:jev-1.14.0',
      input: 'hello',
      questions: { q: D.noul('test') },
    });
    expect(unprocessableRes.isErr()).toBe(true);
    const unprocessableErr = unprocessableRes._unsafeUnwrapErr();
    expect(unprocessableErr).toBeInstanceOf(Oops.Panic);
    expect(unprocessableErr.httpStatus).toBe(500);
    expect(unprocessableErr.getCombinedCode()).toBe('0x0305AI01');
    expect(unprocessableErr.userMessage).toBe('服务暂时不可用，请稍后重试');
    expect(unprocessableErr.internalDetails ?? '').toContain('statusCode=422');
    expect(unprocessableErr.internalDetails ?? '').toContain('errorType=unprocessable_schema');
    expect(unprocessableErr.internalDetails ?? '').not.toContain('ECHO_422_RAW_SECRET');
    expect(unprocessableErr.userMessage).not.toContain('ECHO_422_RAW_SECRET');
    expect(unprocessableErr.cause).toBeInstanceOf(DecideHttpError);
    expect((unprocessableErr.cause as DecideHttpError).status).toBe(422);
    expect(JSON.stringify((unprocessableErr.cause as DecideHttpError).body)).toContain('ECHO_422_RAW_SECRET');
    expect(extractSanitizedApiErrorDiagnostics(unprocessableErr)).toEqual({
      statusCode: 422,
      providerName: 'TypeSafe',
      errorType: 'unprocessable_schema',
    });

    // 4. OpenAI refusal item -> that question's answer; the other questions are still answered
    setDecideFetcherForTest(async () =>
      Response.json({
        model: 'gpt-6-luna',
        answers: [
          { type: 'refusal', name: 'withReason', reason: 'Policy violation' },
          { type: 'refusal', name: 'withMessage', reason: '  ', message: 'Declined' },
          { type: 'refusal', name: 'bare' },
          { type: 'predicate', name: 'ok', probability: 0.9 },
        ],
        usage: { input_tokens: 10 },
      }),
    );

    const refusalRes = await LLM.decide({
      id: 'err-openai-refusal',
      model: 'openai:gpt-6-luna',
      input: 'test',
      questions: { withReason: D.noul('a'), withMessage: D.noul('b'), bare: D.noul('c'), ok: D.noul('d') },
    });
    expect(refusalRes.answers).toStrictEqual({
      withReason: { type: 'refusal', reason: 'Policy violation' },
      withMessage: { type: 'refusal', reason: 'Declined' },
      bare: { type: 'refusal' },
      ok: { type: 'noul', probability: 0.9 },
    });
  });

  it('fails fast with Oops.Panic.ExternalService (GN10) when upstream decision answers are malformed or missing probability fields (F3)', async () => {
    // 1. Missing probability on noul answer
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: { q: { type: 'noul' } },
            usage: { input_tokens: 10 },
          }),
          { status: 200 },
        ),
    );

    const missingNoulRes = await LLM.safeDecide({
      id: 'err-f3-missing-noul',
      model: 'typesafe:jev-1.14.0',
      input: 'test',
      questions: { q: D.noul('test') },
    });
    expect(missingNoulRes.isErr()).toBe(true);
    expect(missingNoulRes._unsafeUnwrapErr().oopsCode).toBe('GN10');
    expect(missingNoulRes._unsafeUnwrapErr().internalDetails).toContain('answers.q.noul:');

    // 2. Missing probabilities map on choice answer
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: { c: { type: 'choice', choice: 'a' } },
            usage: { input_tokens: 10 },
          }),
          { status: 200 },
        ),
    );

    const missingChoiceProbsRes = await LLM.safeDecide({
      id: 'err-f3-missing-choice-probs',
      model: 'typesafe:jev-1.14.0',
      input: 'test',
      questions: { c: D.choice('pick', ['a', 'b'] as const) },
    });
    expect(missingChoiceProbsRes.isErr()).toBe(true);
    expect(missingChoiceProbsRes._unsafeUnwrapErr().oopsCode).toBe('GN10');
    expect(missingChoiceProbsRes._unsafeUnwrapErr().internalDetails).toContain('answers.c.probabilities:');

    // 3. Missing score level in probabilities map on score answer
    setDecideFetcherForTest(
      async () =>
        new Response(
          JSON.stringify({
            model: 'jev-1.14.0',
            answers: { s: { type: 'score', score: 1, probabilities: { '0': 0.5 } } },
            usage: { input_tokens: 10 },
          }),
          { status: 200 },
        ),
    );

    const missingScoreLevelRes = await LLM.safeDecide({
      id: 'err-f3-missing-score-level',
      model: 'typesafe:jev-1.14.0',
      input: 'test',
      questions: { s: D.score('rate', ['low', 'high'] as const) },
    });
    expect(missingScoreLevelRes.isErr()).toBe(true);
    expect(missingScoreLevelRes._unsafeUnwrapErr().oopsCode).toBe('GN10');
    expect(missingScoreLevelRes._unsafeUnwrapErr().internalDetails).toContain('answers.s.probabilities.1:');
  });

  it('distinguishes ordinary JSON records from decision parts through the public LLM export', () => {
    expect(isDecisionInputPartArray([{ type: 'file', record: 'raw-id' }])).toBe(false);
    expect(isDecisionInputPartArray([D.text('Receipt'), D.image(Uint8Array.of(1, 2, 3))])).toBe(true);
  });

  it('disambiguates domain JSON arrays with type="text" or type="file" from branded D.* multimodal parts (F4 / #4549863171)', async () => {
    let capturedBody: Record<string, unknown> | undefined;
    const answerWith = (body: object) =>
      setDecideFetcherForTest(async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json(body);
      });
    answerWith({
      model: 'gemini-decision-1',
      answers: { ok: { type: 'noul', noul: 0.9 } },
      usage_metadata: { prompt_token_count: 12 },
    });

    // 1. Domain JSON array starting with { type: 'file', id: 'doc_1' } on Google must be JSON-serialized as input string
    const domainFileArray = [{ type: 'file', id: 'doc_1' }];
    await LLM.decide({
      id: 'f4-domain-file-array',
      model: 'google:gemini-decision-1',
      input: domainFileArray,
      questions: { ok: D.noul('is valid?') },
    });
    expect(capturedBody?.input).toBe(JSON.stringify(domainFileArray));

    // 2. Mixed JSON array [{ type: 'text', text: 'x' }, { type: 'event', value: 1 }] on TypeSafe must be passed as state without assets
    const mixedDomainArray = [
      { type: 'text', text: 'x' },
      { type: 'event', value: 1 },
    ];
    answerWith({ model: 'jev-1.14.0', answers: { ok: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 12 } });
    await LLM.decide({
      id: 'f4-mixed-domain-array',
      model: 'typesafe:jev-1.14.0',
      input: mixedDomainArray,
      questions: { ok: D.noul('is valid?') },
    });
    expect(capturedBody?.state).toEqual(mixedDomainArray);
    expect(capturedBody?.assets).toBeUndefined();
  });

  it('keeps decision models isolated from generative LLMModelRegistry while computing cost for both prefixed and bare decision model keys', () => {
    for (const key of [
      'typesafe:jev-1.16.0',
      'jev-1.16.0',
      'typesafe:jev-1.14.0',
      'jev-1.14.0',
      'typesafe:jev-latest',
      'jev-latest',
      'typesafe:jev-preview',
      'jev-preview',
    ]) {
      expect([key, getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 500_000 }, key)]).toEqual([key, 0.042]);
    }
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, 'google:gemini-decision-1')).toBeCloseTo(
      0.06,
      6,
    );
    expect(getCostFromUsage({ inputTokens: 1_000_000, outputTokens: 0 }, 'openai:gpt-6-luna')).toBeCloseTo(0.1, 6);
  });

  it('enforces compile-time capability matrix via @ts-expect-error when unsupported media or question types are paired with a model family', () => {
    // 1. D.box is rejected on google:* and openai:*
    const _invalidGoogleBox: DecideParams<'google:gemini-decision-1'> = {
      id: 'compile-check-1',
      model: 'google:gemini-decision-1',
      input: 'hello',
      questions: {
        // @ts-expect-error D.box is only supported on typesafe:* models
        loc: D.box('find button'),
      },
    };

    const _invalidOpenAIBox: DecideParams<'openai:gpt-6-luna'> = {
      id: 'compile-check-2',
      model: 'openai:gpt-6-luna',
      input: 'hello',
      questions: {
        // @ts-expect-error D.box is only supported on typesafe:* models
        loc: D.box('find button'),
      },
    };

    // 2. D.pdf, D.audio, D.video, D.fileUri are rejected on typesafe:* and openai:*
    const _invalidTypeSafePdf: DecideParams<'typesafe:jev-1.14.0'> = {
      id: 'compile-check-3',
      model: 'typesafe:jev-1.14.0',
      // @ts-expect-error D.pdf is only supported on google:* models
      input: [D.pdf(new Uint8Array([1, 2, 3]))],
      questions: { ok: D.noul('is valid?') },
    };

    const _invalidOpenAIAudio: DecideParams<'openai:gpt-6-luna'> = {
      id: 'compile-check-4',
      model: 'openai:gpt-6-luna',
      // @ts-expect-error D.audio is only supported on google:* models
      input: [D.audio(new Uint8Array([1, 2, 3]), { mediaType: 'audio/mp3' })],
      questions: { ok: D.noul('is valid?') },
    };

    const _invalidTypeSafeFileUri: DecideParams<'typesafe:jev-1.14.0'> = {
      id: 'compile-check-5',
      model: 'typesafe:jev-1.14.0',
      // @ts-expect-error D.fileUri is only supported on google:* models
      input: [D.fileUri('gs://bucket/img.png', { mediaType: 'image/png' })],
      questions: { ok: D.noul('is valid?') },
    };

    // 3. jev-1.16.0 has the same capabilities as 1.14.0: box accepted, pdf rejected
    const _validJev116Box: DecideParams<'typesafe:jev-1.16.0'> = {
      id: 'compile-check-6',
      model: 'typesafe:jev-1.16.0',
      input: 'hello',
      questions: { loc: D.box('find button') },
    };

    const _invalidJev116Pdf: DecideParams<'typesafe:jev-1.16.0'> = {
      id: 'compile-check-7',
      model: 'typesafe:jev-1.16.0',
      // @ts-expect-error D.pdf is only supported on google:* models
      input: [D.pdf(new Uint8Array([1, 2, 3]))],
      questions: { ok: D.noul('is valid?') },
    };

    expect([_validJev116Box.model, _invalidJev116Pdf.model]).toEqual(['typesafe:jev-1.16.0', 'typesafe:jev-1.16.0']);
    expect(_invalidGoogleBox.model).toBe('google:gemini-decision-1');
    expect(_invalidOpenAIBox.model).toBe('openai:gpt-6-luna');
    expect(_invalidTypeSafePdf.model).toBe('typesafe:jev-1.14.0');
    expect(_invalidOpenAIAudio.model).toBe('openai:gpt-6-luna');
    expect(_invalidTypeSafeFileUri.model).toBe('typesafe:jev-1.14.0');
  });

  it('sanitizes internalDetails across all DecideHttpError status branches and classifies caller/media boundaries cleanly', async () => {
    const rawSecret = 'RAW_PROVIDER_BODY_SECRET_9911';
    for (const [status, expectedCode] of [
      [400, '0x0305AI01'],
      [422, '0x0305AI01'],
      [401, '0x0402GN11'],
      [403, '0x0402GN11'],
      [408, '0x0305AI01'],
      [504, '0x0305AI01'],
      [500, '0x0305AI01'],
    ] as const) {
      const originalError = new DecideHttpError(
        'typesafe',
        'typesafe:jev-1.14.0',
        status,
        { message: rawSecret },
        `HTTP ${status}: ${rawSecret}`,
      );
      const classified = classifyDecideError(originalError, 'typesafe:jev-1.14.0');
      expect(classified).toBeInstanceOf(Oops.Panic);
      expect(classified.getCombinedCode()).toBe(expectedCode);
      expect(classified.internalDetails ?? '').not.toContain(rawSecret);
      expect(classified.userMessage).not.toContain(rawSecret);
      expect(classified.cause).toBe(originalError);
    }

    setDecideFetcherForTest(async () => {
      throw new Error('Unexpected network call during boundary validation test');
    });

    // Unsupported media type on Google Decision keeps HTTP 400 with neutral Chinese userMessage
    const badMediaRes = await LLM.safeDecide({
      id: 'err-google-bad-media',
      model: 'google:gemini-decision-1',
      input: [D.image('abc', { mediaType: 'text/plain' as never })],
      questions: { q: D.noul('test') },
    });
    expect(badMediaRes.isErr()).toBe(true);
    const badMediaErr = badMediaRes._unsafeUnwrapErr();
    expect(badMediaErr).toBeInstanceOf(Oops.Block);
    expect(badMediaErr.httpStatus).toBe(400);
    expect(badMediaErr.userMessage).toBe('不支持该文件格式，请更换后重试');
    expect(badMediaErr.internalDetails).toContain('text/plain');

    // Empty questions & unsupported model key throw Oops.Panic.Invariant (0x0403GN08)
    const emptyQRes = await LLM.safeDecide({
      id: 'err-empty-questions',
      model: 'typesafe:jev-1.14.0',
      input: 'hello',
      questions: {} as never,
    });
    expect(emptyQRes.isErr()).toBe(true);
    expect(emptyQRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);
    expect(emptyQRes._unsafeUnwrapErr().getCombinedCode()).toBe('0x0403GN08');

    const badModelRes = await LLM.safeDecide({
      id: 'err-bad-model',
      model: 'unknown:model',
      input: 'hello',
      questions: { q: D.noul('test') },
    } as never);
    expect(badModelRes.isErr()).toBe(true);
    expect(badModelRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);
    expect(badModelRes._unsafeUnwrapErr().getCombinedCode()).toBe('0x0403GN08');

    // Unsupported fileUri on TypeSafe / OpenAI throws Oops.Panic.Invariant (0x0403GN08)
    for (const model of ['typesafe:jev-1.14.0', 'openai:gpt-6-luna'] as const) {
      const uriRes = await LLM.safeDecide({
        id: `err-file-uri-${model}`,
        model,
        input: [D.fileUri('gs://bucket/doc.pdf', { mediaType: 'application/pdf' }) as never],
        questions: { q: D.noul('test') },
      });
      expect(uriRes.isErr()).toBe(true);
      expect(uriRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);
      expect(uriRes._unsafeUnwrapErr().getCombinedCode()).toBe('0x0403GN08');
    }

    // Unsupported question type on Google / OpenAI throws Oops.Panic.Invariant (0x0403GN08)
    for (const model of ['google:gemini-decision-1', 'openai:gpt-6-luna'] as const) {
      const badQRes = await LLM.safeDecide({
        id: `err-bad-q-${model}`,
        model,
        input: 'hello',
        questions: { box: D.box('find') } as never,
      });
      expect(badQRes.isErr()).toBe(true);
      expect(badQRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);
      expect(badQRes._unsafeUnwrapErr().getCombinedCode()).toBe('0x0403GN08');
    }

    // Unsupported binary DataContent throws Oops.Panic.Invariant (0x0403GN08)
    const badBinaryRes = await LLM.safeDecide({
      id: 'err-bad-binary',
      model: 'google:gemini-decision-1',
      input: [D.image(12345 as never, { mediaType: 'image/png' })],
      questions: { q: D.noul('test') },
    });
    expect(badBinaryRes.isErr()).toBe(true);
    expect(badBinaryRes._unsafeUnwrapErr()).toBeInstanceOf(Oops.Panic);
    expect(badBinaryRes._unsafeUnwrapErr().getCombinedCode()).toBe('0x0403GN08');
  });

  const choiceQuestions = { ok: D.choice('Which?', ['a', 'b']) };
  const scoreQuestions = { ok: D.score('How much?', ['low', 'high']) };
  const choiceAnswer = { type: 'choice', choice: 'a', probabilities: { a: 0.6, b: 0.4 } };
  const scoreAnswer = { type: 'score', score: 0.5, probabilities: { '0': 0.5, '1': 0.5 } };
  /** Fields a provider may add that say nothing about the answer. */
  const extras = { evidence: [], provider: 'Google', id: 'req-1', truncated: false };
  const answeredChoice = {
    type: 'choice',
    choice: 'a',
    probabilities: { a: 0.6, b: 0.4 },
    topProbability: 0.6,
    margin: 0.2,
  } as const;
  const answeredScore = { type: 'score', score: 0.5, normalizedScore: 0.5, probabilities: [0.5, 0.5] } as const;

  describe('openrouter:openai/gpt-6-luna-decisions', () => {
    const model = 'openrouter:openai/gpt-6-luna-decisions';
    const servedModel = 'openai/gpt-6-luna-decisions-20261006';
    const policy = { only: ['openai'], zdr: true, data_collection: 'deny' };
    // 1×1 pictures that real decoders accept.
    const jpegBase64 =
      '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==';
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEX/AAAZ4gk3AAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==';
    const jpeg = Buffer.from(jpegBase64, 'base64');
    const png = Buffer.from(pngBase64, 'base64');
    const childPwd = isolatedPwd();

    const wireRequest = z.object({
      model: z.string().min(1),
      state: z.union([z.string().min(1), z.array(z.unknown()).min(1), z.record(z.string(), z.unknown())]),
      questions: z
        .record(z.string(), z.object({ type: z.enum(['noul', 'choice', 'score']), instructions: z.string() }))
        .refine((questions) => Object.keys(questions).length > 0),
    });
    /** Why the service would turn the request down, from its contract. */
    function rejection(
      init: RequestInit | undefined,
      answerKeys: readonly string[] | undefined,
    ): { status: number; message: string } | undefined {
      const headers = new Headers(init?.headers);
      if (init?.method !== 'POST') return { status: 405, message: 'method not allowed' };
      if (headers.get('content-type') !== 'application/json') return { status: 415, message: 'expected JSON' };
      if (!headers.get('authorization')?.startsWith('Bearer ')) return { status: 401, message: 'missing bearer key' };
      const request = wireRequest.safeParse(JSON.parse(String(init.body)));
      if (!request.success) return { status: 400, message: 'not a DecisionsV1Request' };
      const asked = Object.keys(request.data.questions).sort().join();
      if (answerKeys && asked !== [...answerKeys].sort().join()) {
        return { status: 400, message: 'the canned answers are not for these questions' };
      }
      return undefined;
    }

    function serve(body: unknown, status: number, answerKeys?: readonly string[]) {
      const calls: Array<{ url: string; headers: unknown; body: unknown }> = [];
      setDecideFetcherForTest(async (input, init) => {
        calls.push({ url: String(input), headers: init?.headers, body: JSON.parse(String(init?.body)) });
        const rejected = rejection(init, answerKeys);
        if (rejected) return Response.json({ error: rejected }, { status: rejected.status });
        return Response.json(body, { status });
      });
      return calls;
    }

    /** The service: it turns down what the contract does not allow and answers the questions it was asked. */
    function respondWith(body: ReturnType<typeof response>) {
      return serve(body, 200, Object.keys(body.answers));
    }

    /** An error reply, or one the contract does not allow. The request is still checked. */
    function replyWith(body: unknown, status = 200) {
      return serve(body, status);
    }

    /** A `DecisionsV1Response` with every field the OpenAPI document requires. */
    function response(answers: Record<string, unknown>, usage: Record<string, unknown> = {}) {
      return {
        id: 'gen-decision-1',
        model: servedModel,
        provider: 'OpenAI',
        answers,
        usage: { input_tokens: 10, output_tokens: 0, cost: 0, ...usage },
      };
    }

    const ask = { id: 'openrouter-test', model, input: 'text', questions: { ok: D.noul('Is it ok?') } } as const;
    const okAnswer = { ok: { type: 'noul', noul: 0.9 } };

    /** The call as an untyped caller would make it, for inputs the types already reject. */
    function decideUnchecked(params: unknown): ReturnType<typeof LLM.safeDecide> {
      return Reflect.apply(LLM.safeDecide, LLM, [params]);
    }

    async function loggedLines(run: () => Promise<unknown>): Promise<string[]> {
      const lines: string[] = [];
      await configure({
        reset: true,
        sinks: { memory: (record) => void lines.push(record.message.join('')) },
        loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
      });
      try {
        await run();
        return lines;
      } finally {
        await resetLogTape();
      }
    }

    it('compiles multimodal input and noul/choice/score questions, and normalizes the answers', async () => {
      // The data URLs expected below carry whole pictures: a real decoder reads both fixtures.
      for (const [bytes, format] of [
        [jpeg, 'jpeg'],
        [png, 'png'],
      ] as const) {
        const picture = new Bun.Image(bytes);
        expect((await picture.metadata()).format).toBe(format);
        await picture.png().bytes();
      }
      const calls = respondWith(
        response({
          ok: { type: 'noul', noul: 0.9, confidence: 0.9 },
          both: { type: 'noul', noul: 0.2 },
          route: { type: 'choice', choice: 'billing', probabilities: { billing: 0.7, tech: 0.2, other: 0.1 } },
          urgency: { type: 'score', score: 1.5, probabilities: { '0': 0, '1': 0.5, '2': 0.5 } },
        }),
      );

      const result = await LLM.decide({
        id: 'openrouter-wire',
        model,
        input: [
          D.text('Look at this:'),
          D.image(jpeg, { mediaType: 'image/jpeg' }),
          D.image(png, { mediaType: 'image/png' }),
        ],
        questions: {
          ok: D.noul('Is it ok?', { yes: 'fine' }),
          both: D.noul('Is it urgent?', { yes: 'blocks work', no: 'can wait' }),
          route: D.choice('Where?', {
            billing: { description: 'Money', notFor: 'bugs', examples: ['refund'] },
            tech: 'Bugs',
            other: null,
          }),
          urgency: D.score('How urgent?', ['low', 'mid', 'high']),
        },
      });

      expect(calls).toEqual([
        {
          url: 'https://openrouter.ai/api/v1/decisions',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer openrouter-test-key' },
          body: {
            model: 'openai/gpt-6-luna-decisions',
            state: [
              'Look at this:',
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
              { type: 'image_url', image_url: { url: `data:image/png;base64,${pngBase64}` } },
            ],
            questions: {
              ok: { type: 'noul', instructions: 'Is it ok?', criteria: { true: 'fine', false: null } },
              both: {
                type: 'noul',
                instructions: 'Is it urgent?',
                criteria: { true: 'blocks work', false: 'can wait' },
              },
              route: {
                type: 'choice',
                instructions: 'Where?',
                criteria: { billing: 'Money | Not for: bugs | Examples: refund', tech: 'Bugs', other: null },
              },
              urgency: { type: 'score', instructions: 'How urgent?', criteria: ['low', 'mid', 'high'] },
            },
            provider: policy,
          },
        },
      ]);
      expect(result.answers).toStrictEqual({
        ok: { type: 'noul', probability: 0.9 },
        both: { type: 'noul', probability: 0.2 },
        route: {
          type: 'choice',
          choice: 'billing',
          probabilities: { billing: 0.7, tech: 0.2, other: 0.1 },
          topProbability: 0.7,
          margin: 0.5,
        },
        urgency: { type: 'score', score: 1.5, normalizedScore: 0.75, probabilities: [0, 0.5, 0.5] },
      });
      expect(result.model).toBe(servedModel);
    });

    it('pins google/gemini-decision-2 to Vertex, and takes its answer and reported cost', async () => {
      const served = 'google/gemini-decision-2-20261215';
      const calls = respondWith({
        ...response({ ok: { type: 'noul', noul: 0.9, confidence: 0.9 } }, { cost: 0.0001 }),
        model: served,
        provider: 'Google',
      });

      const result = await LLM.decide({ ...ask, model: 'openrouter:google/gemini-decision-2' });

      expect(calls.map((call) => call.body)).toEqual([
        {
          model: 'google/gemini-decision-2',
          state: 'text',
          questions: { ok: { type: 'noul', instructions: 'Is it ok?' } },
          provider: { only: ['google-vertex'], zdr: true, data_collection: 'deny' },
        },
      ]);
      expect(result.answers).toStrictEqual({ ok: { type: 'noul', probability: 0.9 } });
      expect(result.model).toBe(served);
      expect(result.usage).toMatchObject({ cost: 0.0001, costSource: 'reported' });
    });

    it.each([['plain text'], [{ ticket: 7, tags: ['a'] }], [['a', 'b']]])(
      'sends %p as state unchanged, with the data policy, to an overridden endpoint too',
      async (input) => {
        const calls = respondWith(response(okAnswer));

        await LLM.decide({
          ...ask,
          input,
          providerOptions: { openrouter: { apiKey: 'other-key', baseUrl: 'https://proxy.test/decisions' } },
        });

        expect(calls).toEqual([
          {
            url: 'https://proxy.test/decisions',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer other-key' },
            body: {
              model: 'openai/gpt-6-luna-decisions',
              state: input,
              questions: { ok: { type: 'noul', instructions: 'Is it ok?' } },
              provider: policy,
            },
          },
        ]);
      },
    );

    it.each([
      [undefined, 'env-key', 'Bearer env-key'],
      ['sys-key', 'env-key', 'Bearer sys-key'],
    ])('takes the key from SysEnv (%p) before the process environment (%p)', async (sysKey, envKey, expected) => {
      const prevEnvKey = process.env.AI_OPENROUTER_API_KEY;
      process.env.AI_OPENROUTER_API_KEY = envKey;
      SysEnv.AI_OPENROUTER_API_KEY = sysKey;
      const calls = respondWith(response(okAnswer));

      try {
        await LLM.decide(ask);
        expect(calls.map((call) => call.headers)).toEqual([
          { 'Content-Type': 'application/json', Authorization: expected },
        ]);
      } finally {
        if (prevEnvKey === undefined) delete process.env.AI_OPENROUTER_API_KEY;
        else process.env.AI_OPENROUTER_API_KEY = prevEnvKey;
      }
    });

    it.each([
      [0.00042, { cost: 0.00042, costSource: 'reported' as const }, 'cost=$0.000420(reported)', respondWith],
      [0, { cost: 0, costSource: 'reported' as const }, 'cost=$0.000000(reported)', respondWith],
      [undefined, {}, undefined, respondWith],
      [-1, {}, undefined, (body: unknown) => serve(body, 200, ['ok'])],
      ['0.5', {}, undefined, (body: unknown) => serve(body, 200, ['ok'])],
    ])('takes only a reported cost (%p) and never estimates one', async (cost, expected, logged, reply) => {
      reply(
        response(okAnswer, {
          input_tokens: 100,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 40 },
          cost,
        }),
      );
      let usage: unknown;

      const lines = await loggedLines(async () => {
        usage = (await LLM.decide(ask)).usage;
      });

      expect(usage).toStrictEqual({
        inputTokens: 100,
        outputTokens: 7,
        totalTokens: 107,
        inputTokenDetails: { noCacheTokens: 60, cacheReadTokens: 40, cacheWriteTokens: 0 },
        ...expected,
      });
      const end = lines.find((line) => line.includes('[LLM:end]'));
      expect(end).toBeDefined();
      if (logged) expect(end).toContain(logged);
      else expect(end).not.toContain('cost=');
    });

    it('prints no cost when none is reported, even if the price table can price the model key', () => {
      // A child process: registering the key in the model registry cannot be undone.
      const script = `
        import { LLM } from './features/llm/clients/llm.class';
        import { D, setDecideFetcherForTest } from './features/llm/decide';
        import { registerModel } from './features/llm/types/model.types';
        import { getCostFromUsage } from './features/llm/utils/cost-calculator';
        import { configure } from '@logtape/logtape';

        const model = '${model}';
        registerModel(model, { provider: 'openrouter', modelId: 'openai/gpt-6-luna', imageInput: true });
        const lines = [];
        await configure({
          reset: true,
          sinks: { memory: (record) => void lines.push(record.message.join('')) },
          loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'info' }],
        });
        let request;
        setDecideFetcherForTest(async (_url, init) => {
          request = { method: init.method, headers: init.headers, body: init.body };
          return Response.json(${JSON.stringify(response(okAnswer, { input_tokens: 1000, cost: undefined }))});
        });
        await LLM.decide({ id: 'child', model, input: 'x', questions: { ok: D.noul('ok?') } });
        console.log(JSON.stringify({
          priceable: getCostFromUsage({ inputTokens: 1000 }, model) > 0,
          end: lines.find((line) => line.includes('[LLM:end]')),
          request,
        }));
      `;

      const child = Bun.spawnSync([process.execPath, '--no-env-file', '-e', script], {
        cwd: join(import.meta.dir, '../../..'),
        env: { ...process.env, PWD: childPwd, AI_OPENROUTER_API_KEY: 'child-key' },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      expect(child.stderr.toString()).toBe('');
      const printed: unknown = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? '{}');
      const request = z.object({ method: z.string(), headers: z.record(z.string(), z.string()), body: z.string() });
      const out = z.object({ priceable: z.boolean(), end: z.string(), request }).parse(printed);
      expect(rejection(out.request, ['ok'])).toBeUndefined();
      expect(out.priceable).toBe(true);
      expect(out.end).toContain('tokens=1000');
      expect(out.end).not.toContain('cost=');
    });

    it('keeps cached tokens within the input', async () => {
      respondWith(response(okAnswer, { input_tokens: 10, input_tokens_details: { cached_tokens: 99 } }));

      expect((await LLM.decide(ask)).usage.inputTokenDetails).toStrictEqual({
        noCacheTokens: 0,
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
      });
    });

    it('returns a refused question as its answer, logs it, and the bands abstain on it', async () => {
      respondWith(
        response({
          ok: { type: 'noul', noul: 0.9 },
          no: { type: 'refusal' },
          why: { type: 'refusal', reason: 'Declined' },
          blank: { type: 'refusal', reason: ' ' },
        }),
      );
      let answers: unknown;

      const lines = await loggedLines(async () => {
        ({ answers } = await LLM.decide({
          ...ask,
          questions: { ok: D.noul('a'), no: D.noul('b'), why: D.noul('c'), blank: D.noul('d') },
        }));
      });

      expect(answers).toStrictEqual({
        ok: { type: 'noul', probability: 0.9 },
        no: { type: 'refusal' },
        why: { type: 'refusal', reason: 'Declined' },
        blank: { type: 'refusal' },
      });
      expect(lines.filter((line) => line.includes('[LLM:refusal]'))).toContain(
        `[LLM:refusal] id=openrouter-test, model=${model}, question=why, reason=Declined`,
      );

      const refusal = { type: 'refusal' } as const;
      expect(D.band(refusal, { low: 0.2, high: 0.8 })).toBe('abstain');
      expect(D.choiceBand(refusal, { minProbability: 0 })).toBe('abstain');
      for (const run of [
        () => D.band(refusal, { low: 0.8, high: 0.2 }),
        () => D.choiceBand(refusal, { minProbability: 2 }),
      ]) {
        const error = Result.fromThrowable(run, (thrown) => thrown)()._unsafeUnwrapErr();
        assert(error instanceof Oops.Panic);
        expect(error.getCombinedCode()).toBe('0x0403GN08');
      }
    });

    it('drops fields that say nothing about the answer', async () => {
      respondWith({
        ...response({
          ok: { type: 'noul', noul: 0.9, ...extras },
          route: { ...choiceAnswer, ...extras },
          urgency: { ...scoreAnswer, legend: { '0': 'low', '1': ['high', { why: 'x' }] }, ...extras },
          no: { type: 'refusal', ...extras },
        }),
        ...extras,
      });

      const result = await LLM.decide({
        ...ask,
        questions: { ...ask.questions, route: choiceQuestions.ok, urgency: scoreQuestions.ok, no: D.noul('b') },
      });

      expect(result.answers).toStrictEqual({
        ok: { type: 'noul', probability: 0.9 },
        route: answeredChoice,
        urgency: answeredScore,
        no: { type: 'refusal' },
      });
    });

    const choiceCase = (answer: object) => [response({ ok: answer }), { questions: choiceQuestions }] as const;
    const scoreCase = (answer: object) => [response({ ok: answer }), { questions: scoreQuestions }] as const;

    it.each([
      ['an answer of another type', response({ ok: choiceAnswer }), {}, 'answers.ok.type:'],
      ['an answer without a type', response({ ok: { noul: 0.9 } }), {}, 'answers.ok.type:'],
      ['another provider’s type', response({ ok: { type: 'predicate', noul: 0.9 } }), {}, 'answers.ok.type:'],
      [
        'a noul above 1 beside a usable probability',
        response({ ok: { type: 'noul', noul: 2, probability: 0.7 } }),
        {},
        'answers.ok.noul:',
      ],
      ['a probability below 0', response({ ok: { type: 'noul', noul: -0.1 } }), {}, 'answers.ok.noul:'],
      [
        'an option probability above 1',
        ...choiceCase({ ...choiceAnswer, probabilities: { a: 2, b: 0 } }),
        'answers.ok.probabilities.a:',
      ],
      [
        'an undeclared option',
        ...choiceCase({ ...choiceAnswer, probabilities: { a: 0.6, b: 0.4, extra: 0 } }),
        'answers.ok.probabilities:',
      ],
      ['a choice without probabilities', ...choiceCase({ type: 'choice', choice: 'a' }), 'answers.ok.probabilities:'],
      [
        'a choice missing an option',
        ...choiceCase({ ...choiceAnswer, probabilities: { a: 0.6 } }),
        'answers.ok.probabilities.b:',
      ],
      ['a winner that is not an option', ...choiceCase({ ...choiceAnswer, choice: 'z' }), 'answers.ok.choice:'],
      [
        'a winner named like an object member',
        ...choiceCase({ ...choiceAnswer, choice: 'constructor' }),
        'answers.ok.choice:',
      ],
      ['a score above its scale', ...scoreCase({ ...scoreAnswer, score: 2 }), 'answers.ok.score:'],
      [
        'a level probability above 1',
        ...scoreCase({ ...scoreAnswer, probabilities: { '0': 2, '1': 0 } }),
        'answers.ok.probabilities.0:',
      ],
      [
        'an undeclared level',
        ...scoreCase({ ...scoreAnswer, probabilities: { '0': 0.5, '1': 0.5, '2': 0 } }),
        'answers.ok.probabilities:',
      ],
      ['level probabilities as a list', ...scoreCase({ ...scoreAnswer, probabilities: [0.5, 0.5] }), 'probabilities:'],
      [
        'a legend level the question does not have',
        ...scoreCase({ ...scoreAnswer, legend: { '0': 'low', '1': 'high', '9': 'Z' } }),
        'answers.ok.legend:',
      ],
      ['a refusal with a confidence', response({ ok: { type: 'refusal', confidence: 2 } }), {}, 'confidence:'],
      ['a refusal that also answers', response({ ok: { type: 'refusal', noul: 0.9 } }), {}, 'answers.ok.noul:'],
      ['a `__proto__` answer', response({ ...okAnswer, ['__proto__']: 2 }), {}, 'answers:'],
      ['no model name', { ...response(okAnswer), model: undefined }, {}, 'model:'],
      ['a numeric model name', { ...response(okAnswer), model: 42 }, {}, 'model:'],
      ['no usage', { ...response(okAnswer), usage: undefined }, {}, 'usage:'],
      ['no output token count', response(okAnswer, { output_tokens: undefined }), {}, 'usage.output_tokens:'],
      ['a fractional token count', response(okAnswer, { input_tokens: 10.5 }), {}, 'usage.input_tokens:'],
      ['a token count that is not a number', response(okAnswer, { input_tokens: 'bad' }), {}, 'usage.input_tokens:'],
      ['a negative token count', response(okAnswer, { output_tokens: -1 }), {}, 'usage.output_tokens:'],
      [
        'a negative cached token count',
        response(okAnswer, { input_tokens_details: { cached_tokens: -1 } }),
        {},
        'usage.input_tokens_details.cached_tokens:',
      ],
      ['no answers', { ...response(okAnswer), answers: undefined }, {}, 'answers:'],
      ['no answer for a question', response({}), {}, 'answers.ok:'],
    ])('fails on %s', async (_name, body, override, named) => {
      replyWith(body);

      const error = (await decideUnchecked({ ...ask, ...override }))._unsafeUnwrapErr();

      expect(error).toBeInstanceOf(Oops.Panic);
      expect(error.getCombinedCode()).toBe('0x0305GN10');
      expect(error.internalDetails).toContain(named);
    });

    it.each([
      ['typesafe:jev-1.14.0', 'state', false],
      ['google:gemini-decision-1', 'input', true],
      ['openai:gpt-6-luna', 'input', true],
      [model, 'state', false],
    ])('sends part-shaped JSON to %s as the JSON it is', async (target, field, stringified) => {
      for (const input of [
        [{ type: 'text', text: 'invoice' }],
        [{ type: 'file', data: 'abc', mediaType: 'image/png' }],
      ]) {
        let sent: unknown;
        const openrouterCalls = target === model ? respondWith(response(okAnswer)) : undefined;
        if (!openrouterCalls) {
          setDecideFetcherForTest(async (_url, init) => {
            sent = JSON.parse(String(init?.body));
            return Response.json({
              answers: target.startsWith('openai:')
                ? [{ type: 'predicate', name: 'ok', probability: 0.9 }]
                : { ok: { type: 'noul', noul: 0.9 } },
            });
          });
        }

        expect((await decideUnchecked({ ...ask, model: target, input })).isOk()).toBe(true);
        const body = z.record(z.string(), z.unknown()).parse(openrouterCalls ? openrouterCalls[0]?.body : sent);
        expect(body[field]).toEqual(stringified ? JSON.stringify(input) : input);
        expect(isDecisionInputPartArray(input)).toBe(false);
      }
    });

    it('still knows a spread copy of a D.* part as a part', () => {
      expect(isDecisionInputPartArray([{ ...D.image(jpeg, { mediaType: 'image/jpeg' }), key: 'receipt' }])).toBe(true);
    });

    it('fails with Panic.Config, without calling out, when no API key is configured', async () => {
      const prevEnvKey = process.env.AI_OPENROUTER_API_KEY;
      delete process.env.AI_OPENROUTER_API_KEY;
      SysEnv.AI_OPENROUTER_API_KEY = '';
      const calls = respondWith(response(okAnswer));

      try {
        const error = (await LLM.safeDecide(ask))._unsafeUnwrapErr();
        expect(error).toBeInstanceOf(Oops.Panic);
        expect(error.getCombinedCode()).toBe('0x0402GN11');
        expect(calls).toEqual([]);
      } finally {
        if (prevEnvKey !== undefined) process.env.AI_OPENROUTER_API_KEY = prevEnvKey;
      }
    });

    it.each([
      [401, Oops.Panic, '0x0402GN11'],
      [403, Oops.Panic, '0x0402GN11'],
      [402, Oops.Block, undefined],
      [429, Oops.Block, undefined],
      [400, Oops.Panic, '0x0305AI01'],
      [422, Oops.Panic, '0x0305AI01'],
    ] as const)('classifies HTTP %i', async (status, type, code) => {
      replyWith({ error: { code: status, message: 'upstream said no' } }, status);

      const error = (await LLM.safeDecide(ask))._unsafeUnwrapErr();

      expect(error).toBeInstanceOf(type);
      if (code) expect(error.getCombinedCode()).toBe(code);
      else expect(error.httpStatus).toBe(429);
      expect(extractSanitizedApiErrorDiagnostics(error)).toMatchObject({
        statusCode: status,
        providerName: 'OpenRouter',
      });
    });

    it.each([
      ['a box question', { questions: { ok: D.box('find') } }, 'box'],
      ['a fileUri part', { input: [D.fileUri('gs://b/a.png', { mediaType: 'image/png' })] }, 'fileUri'],
      ['a model with no declared upstream', { model: 'openrouter:other/model' }, 'other/model'],
    ])('refuses %s before calling out', async (_name, override, named) => {
      const calls = respondWith(response(okAnswer));

      const error = (await decideUnchecked({ ...ask, ...override }))._unsafeUnwrapErr();

      expect(error).toBeInstanceOf(Oops.Panic);
      expect(error.getCombinedCode()).toBe('0x0403GN08');
      expect(error.internalDetails).toContain(named);
      expect(calls).toEqual([]);
    });

    it('lets only openai, openrouter and unnarrowed models answer with a refusal', () => {
      type CanRefuse<M extends DecisionModelKey> =
        Extract<MapQuestionToAnswer<NoulQuestion, M>, RefusalAnswer> extends never ? false : true;
      // The compiler is the check: a wrong entry does not type-check.
      const canRefuse: [
        CanRefuse<TypeSafeDecisionModelKey>,
        CanRefuse<GoogleDecisionModelKey>,
        CanRefuse<OpenAIDecisionModelKey>,
        CanRefuse<OpenRouterDecisionModelKey>,
        CanRefuse<DecisionModelKey>,
      ] = [false, false, true, true, true];

      // Never run: the compiler checks the types `decide` and `safeDecide` infer from the model.
      const inferred = async () => {
        const typesafe = await LLM.decide({ ...ask, model: 'typesafe:jev-1.14.0' });
        const openrouter = await LLM.decide(ask);
        const safe = (await LLM.safeDecide(ask))._unsafeUnwrap();
        const fromTypesafe: number = typesafe.answers.ok.probability;
        // @ts-expect-error an answer that may be a refusal has no probability until narrowed
        const fromDecide: number = openrouter.answers.ok.probability;
        // @ts-expect-error safeDecide carries the model into the answer type as well
        const fromSafeDecide: number = safe.answers.ok.probability;
        return [fromTypesafe, fromDecide, fromSafeDecide];
      };

      void canRefuse;
      void inferred;
    });

    it('rejects media, question types and options it does not support at compile time', () => {
      const base = { id: 'compile-openrouter', model, questions: { ok: D.noul('is valid?') } } as const;
      // The compiler is the check: each entry holds exactly one error.
      const invalid: Array<DecideParams<typeof model>> = [
        // @ts-expect-error D.box is only supported on typesafe:* models
        { ...base, input: 'x', questions: { ok: D.box('find') } },
        // @ts-expect-error D.pdf is only supported on google:* models
        { ...base, input: [D.pdf('x')] },
        // @ts-expect-error D.audio is only supported on google:* models
        { ...base, input: [D.audio('x', { mediaType: 'audio/mp3' })] },
        // @ts-expect-error D.video is only supported on google:* models
        { ...base, input: [D.video('x')] },
        // @ts-expect-error D.fileUri is only supported on google:* models
        { ...base, input: [D.fileUri('gs://b/a.png', { mediaType: 'image/png' })] },
        // @ts-expect-error the zero-data-retention rule has no switch
        { ...base, input: 'x', providerOptions: { openrouter: { zdr: false } } },
        // @ts-expect-error the training opt-out has no switch
        { ...base, input: 'x', providerOptions: { openrouter: { data_collection: 'allow' } } },
        // @ts-expect-error the upstream pin has no switch
        { ...base, input: 'x', providerOptions: { openrouter: { only: ['azure'] } } },
        // @ts-expect-error provider routing cannot be overridden
        { ...base, input: 'x', providerOptions: { openrouter: { provider: {} } } },
      ];

      const gemini = { ...base, model: 'openrouter:google/gemini-decision-2' } as const;
      const invalidOnGemini: Array<DecideParams<'openrouter:google/gemini-decision-2'>> = [
        // @ts-expect-error D.box is only supported on typesafe:* models
        { ...gemini, input: 'x', questions: { ok: D.box('find') } },
        // @ts-expect-error D.pdf is only supported on google:* models
        { ...gemini, input: [D.pdf('x')] },
        // @ts-expect-error D.audio is only supported on google:* models
        { ...gemini, input: [D.audio('x', { mediaType: 'audio/mp3' })] },
        // @ts-expect-error D.video is only supported on google:* models
        { ...gemini, input: [D.video('x')] },
        // @ts-expect-error D.fileUri is only supported on google:* models
        { ...gemini, input: [D.fileUri('gs://b/a.png', { mediaType: 'image/png' })] },
      ];

      void invalid;
      void invalidOnGemini;
    });
  });

  describe('response decoding of TypeSafe, Google and OpenAI', () => {
    const typesafe = 'typesafe:jev-1.14.0';
    const google = 'google:gemini-decision-1';
    const openai = 'openai:gpt-6-luna';

    /** A reply that keys answers by question name (TypeSafe, Google). */
    const keyed = (ok: unknown) => ({ answers: { ok } });
    /** A reply that lists answers, each naming its question (OpenAI). */
    const listed = (...answers: object[]) => ({ answers: answers.map((answer) => ({ name: 'ok', ...answer })) });

    const noul = D.noul('ok?');
    const choice = choiceQuestions.ok;
    const score = scoreQuestions.ok;
    const box = D.box('where');
    const noulAnswer = { type: 'noul', noul: 0.9 };
    const boxAnswer = { type: 'box', box: null, confidence: 0.5 };
    const predicate = { type: 'predicate', probability: 0.9 };
    const option = (value: string, probability: number) => ({ value, probability });
    const level = (value: number, probability: number, label = String(value)) => ({ value, label, probability });
    const listedChoice = { ...choiceAnswer, probabilities: [option('a', 0.6), option('b', 0.4)] };
    const listedScore = { ...scoreAnswer, probabilities: [level(0, 0.5), level(1, 0.5)] };
    const legend = { '0': 'low', '1': 'high' };

    it.each([
      [
        typesafe,
        'a noul above 1 beside a usable probability',
        keyed({ type: 'noul', noul: 2, probability: 0.7 }),
        noul,
        'noul:',
      ],
      [
        typesafe,
        'a noul that also has a probability',
        keyed({ ...noulAnswer, probability: 0.7 }),
        noul,
        'probability:',
      ],
      [typesafe, 'a choice that also has a noul', keyed({ ...choiceAnswer, noul: 0.9 }), choice, 'noul:'],
      [typesafe, 'a score that also has a choice', keyed({ ...scoreAnswer, choice: 'a' }), score, 'choice:'],
      [typesafe, 'a box that also has a noul', keyed({ ...boxAnswer, noul: 0.9 }), box, 'noul:'],
      [
        typesafe,
        'a noul that also has a distribution',
        keyed({ ...noulAnswer, probabilities: {} }),
        noul,
        'answers.ok.probabilities:',
      ],
      [typesafe, 'a noul that also has a box', keyed({ ...noulAnswer, box: null }), noul, 'answers.ok.box:'],
      [typesafe, 'a choice that also has a legend', keyed({ ...choiceAnswer, legend }), choice, 'answers.ok.legend:'],
      [typesafe, 'a choice typed `score`', keyed({ ...choiceAnswer, type: 'score' }), choice, 'answers.ok.type:'],
      [typesafe, 'a score typed `choice`', keyed({ ...scoreAnswer, type: 'choice' }), score, 'answers.ok.type:'],
      [typesafe, 'a box typed `noul`', keyed({ ...boxAnswer, type: 'noul' }), box, 'answers.ok.type:'],
      [typesafe, 'a box with no confidence field', keyed({ type: 'box', box: null }), box, 'answers.ok.confidence:'],
      [typesafe, 'a noul confidence above 1', keyed({ ...noulAnswer, confidence: 2 }), noul, 'confidence:'],
      [typesafe, 'a choice confidence above 1', keyed({ ...choiceAnswer, confidence: 2 }), choice, 'confidence:'],
      [typesafe, 'a score confidence above 1', keyed({ ...scoreAnswer, confidence: 2 }), score, 'confidence:'],
      [typesafe, 'a box confidence above 1', keyed({ ...boxAnswer, confidence: 2 }), box, 'answers.ok.confidence:'],
      [typesafe, 'a box without a confidence', keyed({ ...boxAnswer, confidence: null }), box, 'confidence:'],
      [typesafe, 'a box answer without `box`', keyed({ type: 'box', confidence: 0.5 }), box, 'answers.ok.box:'],
      ...(['top', 'bottom', 'left', 'right'] as const).map(
        (edge) =>
          [
            typesafe,
            `a box ${edge} edge above 1`,
            keyed({ ...boxAnswer, box: { top: 0, bottom: 1, left: 0, right: 1, [edge]: 2 } }),
            box,
            `answers.ok.box.${edge}:`,
          ] as const,
      ),
      [typesafe, 'a noul above 1', keyed({ type: 'noul', noul: 2 }), noul, 'answers.ok.noul:'],
      [
        typesafe,
        'an undeclared option',
        keyed({ ...choiceAnswer, probabilities: { a: 0.6, b: 0.4, extra: 0 } }),
        choice,
        'answers.ok.probabilities:',
      ],
      [
        typesafe,
        'an undeclared level',
        keyed({ ...scoreAnswer, probabilities: { '0': 0.5, '1': 0.5, '2': 0 } }),
        score,
        'answers.ok.probabilities:',
      ],
      [
        typesafe,
        'level probabilities as a list',
        keyed({ ...scoreAnswer, probabilities: [0.5, 0.5] }),
        score,
        'answers.ok.probabilities:',
      ],
      [typesafe, 'a score above its scale', keyed({ ...scoreAnswer, score: 2 }), score, 'answers.ok.score:'],
      [typesafe, 'a score below 0', keyed({ ...scoreAnswer, score: -1 }), score, 'answers.ok.score:'],
      [
        typesafe,
        'a legend level the question does not have',
        keyed({ ...scoreAnswer, legend: { ...legend, '9': 'Z' } }),
        score,
        'answers.ok.legend:',
      ],
      [
        typesafe,
        'a legend missing a level',
        keyed({ ...scoreAnswer, legend: { '0': 'low' } }),
        score,
        'answers.ok.legend.1:',
      ],
      [
        typesafe,
        'a legend description that is a number',
        keyed({ ...scoreAnswer, legend: { ...legend, '0': 7 } }),
        score,
        'answers.ok.legend.0:',
      ],
      [typesafe, 'a `__proto__` answer', { answers: { ok: noulAnswer, ['__proto__']: 2 } }, noul, 'answers:'],
      [
        typesafe,
        'a `__proto__` option',
        keyed({ ...choiceAnswer, probabilities: { a: 0.6, b: 0.4, ['__proto__']: 2 } }),
        choice,
        'answers.ok.probabilities:',
      ],
      [
        typesafe,
        'a `__proto__` level',
        keyed({ ...scoreAnswer, probabilities: { '0': 0.5, '1': 0.5, ['__proto__']: 2 } }),
        score,
        'answers.ok.probabilities:',
      ],
      [
        typesafe,
        'a `__proto__` legend level',
        keyed({ ...scoreAnswer, legend: { ...legend, ['__proto__']: 'X' } }),
        score,
        'answers.ok.legend:',
      ],
      [typesafe, 'answers as a list', { answers: [] }, noul, 'answers:'],
      [
        typesafe,
        'an option named like an object member and left out',
        keyed({ type: 'choice', choice: 'b', probabilities: { b: 1 } }),
        D.choice('Which?', ['constructor', 'b']),
        'answers.ok.probabilities.constructor:',
      ],
      [
        typesafe,
        'a winner named like an object member',
        keyed({ ...choiceAnswer, choice: 'constructor' }),
        choice,
        'answers.ok.choice:',
      ],
      [typesafe, 'a numeric model name', { ...keyed(noulAnswer), model: 42 }, noul, 'model:'],
      [
        typesafe,
        'a negative token count',
        { ...keyed(noulAnswer), usage: { input_tokens: -1 } },
        noul,
        'usage.input_tokens:',
      ],
      [google, 'an OpenAI `predicate`', keyed(predicate), noul, 'answers.ok.type:'],
      [google, 'an answer without a type', keyed({ noul: 0.9 }), noul, 'answers.ok.type:'],
      [google, 'a refusal, which it has none of', keyed({ type: 'refusal', noul: 0.9 }), noul, 'answers.ok.type:'],
      [
        google,
        'a level list of the wrong length',
        keyed({ ...scoreAnswer, probabilities: [0.5, 0.3, 0.2] }),
        score,
        'answers.ok.probabilities:',
      ],
      [
        google,
        'a listed level above 1',
        keyed({ ...scoreAnswer, probabilities: [2, 0] }),
        score,
        'answers.ok.probabilities.0:',
      ],
      [google, 'a `__proto__` answer', { answers: { ok: noulAnswer, ['__proto__']: 2 } }, noul, 'answers:'],
      [
        google,
        'a winner named like an object member',
        keyed({ ...choiceAnswer, choice: 'toString' }),
        choice,
        'answers.ok.choice:',
      ],
      [openai, 'one question answered twice', listed(predicate, predicate), noul, 'answers.1:'],
      [openai, 'an answer to a question not asked', listed(predicate, { ...predicate, name: 'x' }), noul, 'answers.1:'],
      [openai, 'no answer for a question', listed(), noul, 'answers.ok:'],
      [openai, 'answers under `decisions`', { decisions: listed(predicate).answers }, noul, 'answers:'],
      [openai, 'a predicate above 1', listed({ ...predicate, probability: 2 }), noul, 'answers.ok.probability:'],
      [openai, 'a `noul` type', listed({ type: 'noul', probability: 0.9 }), noul, 'answers.ok.type:'],
      [openai, 'a predicate that also has a noul', listed({ ...predicate, noul: 0.9 }), noul, 'answers.ok.noul:'],
      [openai, 'a choice that also has a score', listed({ ...listedChoice, score: 1 }), choice, 'answers.ok.score:'],
      [openai, 'a score with a legend', listed({ ...listedScore, legend }), score, 'answers.ok.legend:'],
      [openai, 'a predicate confidence above 1', listed({ ...predicate, confidence: 2 }), noul, 'confidence:'],
      [
        openai,
        'an option listed twice, first above 1',
        listed({ ...listedChoice, probabilities: [option('a', 2), option('a', 0.7), option('b', 0.3)] }),
        choice,
        'answers.ok.probabilities.0.probability:',
      ],
      [
        openai,
        'an option listed twice',
        listed({ ...listedChoice, probabilities: [option('a', 0.5), option('a', 0.5), option('b', 0)] }),
        choice,
        'answers.ok.probabilities.1:',
      ],
      [
        openai,
        'another option in place of one asked for',
        listed({ ...listedChoice, probabilities: [option('a', 0.3), option('c', 0.7)] }),
        choice,
        'answers.ok.probabilities.1:',
      ],
      [
        openai,
        'a choice missing an option',
        listed({ ...listedChoice, probabilities: [option('a', 0.6)] }),
        choice,
        'answers.ok.probabilities.b:',
      ],
      [
        openai,
        'a winner named like an object member',
        listed({ ...listedChoice, choice: 'constructor' }),
        choice,
        'answers.ok.choice:',
      ],
      [
        openai,
        'a level label that does not name the level',
        listed({ ...listedScore, probabilities: [level(0, 0.5, '1'), level(1, 0.5)] }),
        score,
        'answers.ok.probabilities.0.label:',
      ],
      [
        openai,
        'a level the question does not have',
        listed({ ...listedScore, probabilities: [level(0, 0.5), level(1, 0.5), level(2, 0)] }),
        score,
        'answers.ok.probabilities.2:',
      ],
      [
        openai,
        'a listed level above 1',
        listed({ ...listedScore, probabilities: [level(0, 2), level(1, 0)] }),
        score,
        'answers.ok.probabilities.0.probability:',
      ],
      [openai, 'a refusal with a confidence', listed({ type: 'refusal', confidence: 2 }), noul, 'confidence:'],
      [openai, 'a refusal that also answers', listed({ type: 'refusal', probability: 0.9 }), noul, 'probability:'],
    ] as const)('%s: fails on %s', async (target, _name, body, question, named) => {
      setDecideFetcherForTest(async () => Response.json(body));

      const result = await LLM.safeDecide({ id: 'bad-reply', model: target, input: 'x', questions: { ok: question } });
      const error = result._unsafeUnwrapErr();

      expect(error).toBeInstanceOf(Oops.Panic);
      expect(error.getCombinedCode()).toBe('0x0305GN10');
      expect(error.internalDetails).toContain(named);
    });

    it.each([
      [typesafe, 'a question', { answers: { ok: noulAnswer, madeUpName: noulAnswer } }, noul],
      [typesafe, 'an option', keyed({ ...choiceAnswer, probabilities: { a: 0.6, b: 0.4, madeUpName: 0 } }), choice],
      [openai, 'a question', listed(predicate, { ...predicate, name: 'madeUpName' }), noul],
    ] as const)('%s: does not repeat %s the provider made up', async (target, _name, body, question) => {
      setDecideFetcherForTest(async () => Response.json(body));

      const result = await LLM.safeDecide({ id: 'made-up', model: target, input: 'x', questions: { ok: question } });
      const error = result._unsafeUnwrapErr();

      expect(error.getCombinedCode()).toBe('0x0305GN10');
      expect(error.internalDetails).not.toContain('madeUpName');
    });

    it('keeps what the provider sent, or the schema failure, on the cause', async () => {
      const causeOf = async (ok: object) => {
        setDecideFetcherForTest(async () => Response.json(keyed(ok)));
        const result = await LLM.safeDecide({ id: 'cause', model: typesafe, input: 'x', questions: { ok: choice } });
        return result._unsafeUnwrapErr().cause;
      };

      expect(String(await causeOf({ ...choiceAnswer, choice: 'refunds' }))).toContain('refunds');
      expect(await causeOf({ ...choiceAnswer, confidence: 2 })).toBeInstanceOf(z.ZodError);
    });

    it('Google: a blocked request is the block, whether or not it also answers', async () => {
      setDecideFetcherForTest(async () => Response.json({ promptFeedback: { blockReason: 'SAFETY' } }));

      const result = await LLM.safeDecide({ id: 'blocked', model: google, input: 'x', questions: { ok: noul } });

      expect(result._unsafeUnwrapErr().oopsCode).toBe('AI03');
    });

    const questions = { ok: D.noul('a'), route: choiceQuestions.ok, urgency: scoreQuestions.ok };
    const answers = { ok: { type: 'noul', probability: 0.9 }, route: answeredChoice, urgency: answeredScore } as const;
    const extended = {
      ok: { ...noulAnswer, ...extras },
      route: { ...choiceAnswer, confidence: 0.6, ...extras },
      urgency: { ...scoreAnswer, legend: { '0': { en: 'low' }, '1': ['high', { why: 'x' }] }, ...extras },
    };

    it('TypeSafe: drops fields that say nothing about the answer, and takes a null box and token count', async () => {
      setDecideFetcherForTest(async () =>
        Response.json({
          answers: { ...extended, where: { ...boxAnswer, ...extras } },
          usage: { input_tokens: null, output_tokens: null },
          ...extras,
        }),
      );

      const result = await LLM.decide({
        id: 'extras',
        model: typesafe,
        input: 'x',
        questions: { ...questions, where: box },
      });

      expect(result.answers).toStrictEqual({ ...answers, where: { type: 'box', box: null, confidence: 0.5 } });
      expect(result.usage.inputTokens).toBe(0);
    });

    it('Google: drops fields that say nothing about the answer', async () => {
      setDecideFetcherForTest(async () => Response.json({ answers: extended, ...extras }));

      const result = await LLM.decide({ id: 'extras', model: google, input: 'x', questions });

      expect(result.answers).toStrictEqual(answers);
    });

    it('OpenAI: pairs answers and options by name in any order, and drops fields it has no use for', async () => {
      setDecideFetcherForTest(async () =>
        Response.json({
          answers: [
            {
              ...listedScore,
              name: 'urgency',
              probabilities: [level(1, 0.3), { ...level(0, 0.7), ...extras }],
              ...extras,
            },
            { ...listedChoice, name: 'route', probabilities: [option('b', 0.4), option('a', 0.6)], ...extras },
            { ...predicate, name: 'ok', ...extras },
          ],
          ...extras,
        }),
      );

      const result = await LLM.decide({ id: 'extras', model: openai, input: 'x', questions });

      expect(result.answers).toStrictEqual({
        ...answers,
        urgency: { type: 'score', score: 0.5, normalizedScore: 0.5, probabilities: [0.7, 0.3] },
      });
    });
  });
});
