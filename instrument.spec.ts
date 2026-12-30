/**
 * Unit tests for helpers in `instrument-helpers.ts`.
 *
 * `instrument.ts` runs side effects on import (NodeSDK + Sentry bootstrap), so
 * pure logic worth testing lives in `instrument-helpers.ts` and is imported
 * here directly — single source of truth, no drift risk.
 */

import { isolatedPwd } from './env/src/testing/isolated-pwd';
import {
  bindOtelFlush,
  flushOtel,
  isDefaultLangfuseLlmScope,
  isFullStackExtraScope,
  resolveAiSdkOtelMissingDependencyDiagnostic,
  resolveLangfuseBaseUrl,
} from './instrument-helpers';

import { describe, expect, it } from 'bun:test';

const childPwd = isolatedPwd();

describe('isFullStackExtraScope', () => {
  it('matches the gRPC instrumentation scope', () => {
    expect(isFullStackExtraScope('@opentelemetry/instrumentation-grpc')).toBe(true);
  });

  it('matches the HTTP instrumentation scope', () => {
    expect(isFullStackExtraScope('@opentelemetry/instrumentation-http')).toBe(true);
  });

  it('matches the manual prisma tracer scope', () => {
    expect(isFullStackExtraScope('prisma')).toBe(true);
  });

  it('matches @prisma/* scope prefix (instrumentation package variants)', () => {
    expect(isFullStackExtraScope('@prisma/instrumentation')).toBe(true);
    expect(isFullStackExtraScope('@prisma/client')).toBe(true);
  });

  it('rejects unknown / AI / arbitrary scopes', () => {
    expect(isFullStackExtraScope('')).toBe(false);
    expect(isFullStackExtraScope('ai')).toBe(false);
    expect(isFullStackExtraScope('@nestjs/common')).toBe(false);
    expect(isFullStackExtraScope('app')).toBe(false);
    expect(isFullStackExtraScope('@opentelemetry/sdk-node')).toBe(false);
  });
});

describe('isDefaultLangfuseLlmScope', () => {
  it('matches AI SDK GenAI and custom AI/chat telemetry scopes', () => {
    expect(isDefaultLangfuseLlmScope('gen_ai')).toBe(true);
    expect(isDefaultLangfuseLlmScope('ai')).toBe(true);
    expect(isDefaultLangfuseLlmScope('chat')).toBe(true);
  });

  it('rejects non-LLM telemetry scopes', () => {
    expect(isDefaultLangfuseLlmScope('')).toBe(false);
    expect(isDefaultLangfuseLlmScope('@opentelemetry/instrumentation-http')).toBe(false);
    expect(isDefaultLangfuseLlmScope('prisma')).toBe(false);
  });
});

describe('resolveLangfuseBaseUrl', () => {
  it('returns the canonical setting', () => {
    expect(resolveLangfuseBaseUrl('https://langfuse.example.com', undefined)).toBe('https://langfuse.example.com');
  });

  it('returns undefined when the canonical setting is absent', () => {
    expect(resolveLangfuseBaseUrl(undefined, undefined)).toBeUndefined();
  });

  it('rejects the removed setting instead of treating it as a fallback', () => {
    expect(() => resolveLangfuseBaseUrl(undefined, 'https://legacy.example.com')).toThrow(
      'LANGFUSE_BASEURL has been removed; use LANGFUSE_BASE_URL',
    );
  });

  it('rejects ambiguous configuration when both spellings are present', () => {
    expect(() => resolveLangfuseBaseUrl('https://langfuse.example.com', 'https://legacy.example.com')).toThrow(
      'LANGFUSE_BASEURL has been removed; use LANGFUSE_BASE_URL',
    );
  });
});

describe('resolveAiSdkOtelMissingDependencyDiagnostic', () => {
  it('keeps an optional missing integration at debug when Langfuse is inactive', () => {
    expect(resolveAiSdkOtelMissingDependencyDiagnostic('@ai-sdk/otel', false)).toEqual({
      severity: 'debug',
      message: 'AI SDK OTel integration skipped because @ai-sdk/otel is not installed',
    });
  });

  it('warns that LLM spans are unavailable when Langfuse is active', () => {
    expect(resolveAiSdkOtelMissingDependencyDiagnostic('@ai-sdk/otel', true)).toEqual({
      severity: 'warning',
      message:
        'AI SDK OTel integration skipped because @ai-sdk/otel is not installed; Langfuse is active, but AI SDK LLM spans from this integration will not be produced or exported',
    });
  });
});

describe('instrument.ts preload with SENTRY_DSN enabled (Sentry error-only & multimodal OOM regression)', () => {
  it('disables Sentry spans/VercelAI integration and never JSON.stringifies Uint8Array image bytes during LLM.generateObject', () => {
    const probeScript = `
      import * as Sentry from '@sentry/bun';
      import { z } from 'zod';
      import { LLM, statelessInstructions } from './features/llm/clients';

      const client = Sentry.getClient();
      if (!client) {
        throw new Error('Expected Sentry client to be initialized by instrument.ts preload');
      }

      const origStringify = JSON.stringify;
      let maxStringifyLen = 0;
      let sawByteExpansion = false;
      JSON.stringify = function (...args: Parameters<typeof JSON.stringify>) {
        const res = origStringify.apply(this, args);
        if (typeof res === 'string') {
          if (res.length > maxStringifyLen) maxStringifyLen = res.length;
          if (res.length > 1_000_000 && res.includes('{"0":')) {
            sawByteExpansion = true;
          }
        }
        return res;
      } as typeof JSON.stringify;

      let authHeader: string | null = null;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        authHeader = headers.get('authorization');
        return new Response(
          origStringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1700000000,
            model: 'google/gemini-2.5-flash',
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: '{"ok":true}',
                },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const { object } = await LLM.generateObject({
        id: 'sentry-preload-4img',
        model: 'openrouter:gemini-2.5-flash',
        schema: z.object({ ok: z.boolean() }),
        instructions: statelessInstructions({ id: 'sentry-preload-4img', text: 'Inspect 4 images.' }),
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Inspect 4 images' },
              { type: 'image', image: new Uint8Array(1_500_000).fill(200) },
              { type: 'image', image: new Uint8Array(1_500_000).fill(201) },
              { type: 'image', image: new Uint8Array(1_500_000).fill(202) },
              { type: 'image', image: new Uint8Array(1_500_000).fill(203) },
            ],
          },
        ],
      });

      console.log(origStringify({
        ok: object.ok,
        authHeader,
        tracesSampleRate: client.getOptions().tracesSampleRate,
        hasTracesSampler: client.getOptions().tracesSampler !== undefined,
        hasVercelAI: client.getIntegrationByName('VercelAI') !== undefined,
        sawByteExpansion,
        maxStringifyLen,
      }));
      process.exit(0);
    `;

    const proc = Bun.spawnSync(['bun', '--preload', './instrument.ts', '-e', probeScript], {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        PWD: childPwd,
        SENTRY_DSN: 'https://public@sentry.example.com/1',
        AI_OPENROUTER_API_KEY: 'sk-or-test-key',
        OTEL_LOG_LEVEL: 'NONE',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const stdout = proc.stdout.toString().trim();
    const stderr = proc.stderr.toString().trim();
    if (proc.exitCode !== 0) {
      throw new Error(`Preload probe failed (exit=${proc.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }

    const lastLine = stdout.split('\n').at(-1) ?? '';
    const result = JSON.parse(lastLine) as {
      ok: boolean;
      authHeader: string | null;
      tracesSampleRate?: number;
      hasTracesSampler: boolean;
      hasVercelAI: boolean;
      sawByteExpansion: boolean;
      maxStringifyLen: number;
    };

    expect(result.ok).toBe(true);
    expect(result.authHeader).toBe('Bearer sk-or-test-key');
    // Even a zero sample rate enables Sentry's tracing integrations; both options must be absent.
    expect(result.tracesSampleRate).toBeUndefined();
    expect(result.hasTracesSampler).toBe(false);
    expect(result.hasVercelAI).toBe(false);
    expect(result.sawByteExpansion).toBe(false);
    // OpenRouter HTTP request body encodes 4 * 1.5MB as base64 (~8MB), far below the 76.9M-char byte-indexed expansion
    expect(result.maxStringifyLen).toBeLessThan(15_000_000);
  });

  it('removes the default Dedupe integration so distinct consecutive failures with identical stack/type are all delivered while same-instance re-captures stay deduplicated', () => {
    const probeScript = `
      import * as Sentry from '@sentry/bun';
      import { Oops } from './nest/src/exceptions/oops';

      const client = Sentry.getClient();
      if (!client) {
        throw new Error('Expected Sentry client to be initialized by instrument.ts preload');
      }

      const hasDedupe = client.getIntegrationByName('Dedupe') !== undefined;
      const hasBunRuntimeMetrics = client.getIntegrationByName('BunRuntimeMetrics') !== undefined;

      let sentEvents = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('sentry.example.com')) {
          const body =
            typeof init?.body === 'string'
              ? init.body
              : init?.body instanceof Uint8Array
                ? Buffer.from(init.body).toString('utf8')
                : '';
          for (const line of body.split('\\n')) {
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as { type?: string };
              if (parsed.type === 'event') sentEvents += 1;
            } catch {
              // ignore non-JSON lines if any
            }
          }
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return origFetch(input, init);
      }) as unknown as typeof fetch;

      function captureDatabaseFailure() {
        Sentry.captureException(Oops.Panic.Database('query'));
      }

      captureDatabaseFailure();
      captureDatabaseFailure();
      await Sentry.flush(2000);
      const distinctCount = sentEvents;

      const sameInstance = Oops.Panic.Config('same-instance');
      Sentry.captureException(sameInstance);
      Sentry.captureException(sameInstance);
      await Sentry.flush(2000);
      const sameInstanceDelta = sentEvents - distinctCount;

      console.log(JSON.stringify({ hasDedupe, hasBunRuntimeMetrics, distinctCount, sameInstanceDelta }));
      process.exit(0);
    `;

    const proc = Bun.spawnSync(['bun', '--preload', './instrument.ts', '-e', probeScript], {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        PWD: childPwd,
        SENTRY_DSN: 'https://public@sentry.example.com/1',
        OTEL_LOG_LEVEL: 'NONE',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const stdout = proc.stdout.toString().trim();
    const stderr = proc.stderr.toString().trim();
    if (proc.exitCode !== 0) {
      throw new Error(`Dedupe preload probe failed (exit=${proc.exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    }

    const lastLine = stdout.split('\n').at(-1) ?? '';
    const result = JSON.parse(lastLine) as {
      hasDedupe: boolean;
      hasBunRuntimeMetrics: boolean;
      distinctCount: number;
      sameInstanceDelta: number;
    };

    expect(result.hasDedupe).toBe(false);
    expect(result.hasBunRuntimeMetrics).toBe(true);
    expect(result.distinctCount).toBe(2);
    expect(result.sameInstanceDelta).toBe(1);
  });
});

describe('instrument.ts preload with LANGFUSE_ENABLED=true (@langfuse/otel v6 wire contract)', () => {
  it('sends v4 header + gzipped OTLP traces, filters non-LLM scopes, and logs shouldExportSpan once on end', async () => {
    interface CapturedTraceRequest {
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly body: Uint8Array<ArrayBuffer>;
    }
    const captured: CapturedTraceRequest[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = new Uint8Array(await req.arrayBuffer());
        captured.push({
          path: url.pathname,
          headers: Object.fromEntries(req.headers.entries()),
          body,
        });
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    try {
      const probeScript = `
        import { trace } from '@opentelemetry/api';

        const llmSpan = trace.getTracer('gen_ai').startSpan('langfuse-v4-wire-test');
        llmSpan.setAttribute('langfuse.trace.name', 'wire-contract-trace');
        llmSpan.setAttribute('langfuse.trace.input', JSON.stringify({ ok: true }));
        llmSpan.end();

        const droppedSpan = trace.getTracer('unmatched.scope').startSpan('dropped-non-llm-span');
        droppedSpan.end();

        const flushResult = await (globalThis as { __otelFlush?: () => Promise<{ ok: boolean }> }).__otelFlush?.();
        if (!flushResult?.ok) {
          throw new Error(\`Expected __otelFlush to succeed, got \${JSON.stringify(flushResult)}\`);
        }
        process.exit(0);
      `;

      const proc = Bun.spawn(['bun', '--preload', './instrument.ts', '-e', probeScript], {
        cwd: import.meta.dir,
        env: {
          ...process.env,
          PWD: childPwd,
          LANGFUSE_ENABLED: 'true',
          LANGFUSE_BASE_URL: `http://127.0.0.1:${server.port}`,
          LANGFUSE_PUBLIC_KEY: 'pk-lf-test',
          LANGFUSE_SECRET_KEY: 'sk-lf-test',
          LOG_LEVEL: 'debug',
          OTEL_LOG_LEVEL: 'NONE',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (exitCode !== 0) {
        throw new Error(`Langfuse v6 wire probe failed (exit=${exitCode}):\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
      }

      const traceRequests = captured.filter((req) => req.path === '/api/public/otel/v1/traces');
      expect(traceRequests.length).toBeGreaterThanOrEqual(1);
      const wireReq = traceRequests[0];
      if (!wireReq) {
        throw new Error('Expected at least one trace export request to /api/public/otel/v1/traces');
      }

      const expectedAuth = `Basic ${Buffer.from('pk-lf-test:sk-lf-test').toString('base64')}`;
      expect(wireReq.headers['x-langfuse-ingestion-version']).toBe('4');
      expect(wireReq.headers['content-encoding']).toBe('gzip');
      expect(wireReq.headers.authorization).toBe(expectedAuth);

      const decodedPayloads = traceRequests
        .map((req) => Buffer.from(Bun.gunzipSync(req.body)).toString('utf8'))
        .join('\n');
      expect(decodedPayloads).toContain('langfuse-v4-wire-test');
      expect(decodedPayloads).toContain('langfuse.trace.name');
      expect(decodedPayloads).not.toContain('dropped-non-llm-span');

      const combinedLogs = `${stdout}\n${stderr}`;
      const exportLogMatches = combinedLogs.match(
        /export scope=gen_ai span=langfuse-v4-wire-test hasTraceInput=true hasTraceName=true/g,
      );
      expect(exportLogMatches).toHaveLength(1);
      expect(combinedLogs).not.toContain('span=langfuse-v4-wire-test hasTraceInput=false');
    } finally {
      server.stop(true);
    }
  });
});

describe('flushOtel', () => {
  it('returns failure when shutdown throws, and success when it does not', async () => {
    const failures: string[] = [];
    bindOtelFlush(
      () => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:9')),
      (reason) => failures.push(reason),
    );
    const failed = await flushOtel();
    expect(failed).toEqual({ ok: false, reason: 'connect ECONNREFUSED 127.0.0.1:9' });
    expect(failures).toEqual(['connect ECONNREFUSED 127.0.0.1:9']);

    bindOtelFlush(
      () => Promise.resolve(),
      () => failures.push('should-not-log'),
    );
    await expect(flushOtel()).resolves.toEqual({ ok: true });
    expect(failures).toEqual(['connect ECONNREFUSED 127.0.0.1:9']);
  });

  it('uses the same function for __otelFlush', async () => {
    bindOtelFlush(
      () => Promise.reject(new Error('same-failure')),
      () => {},
    );
    expect((globalThis as { __otelFlush?: unknown }).__otelFlush).toBe(flushOtel);
    const fromExport = await flushOtel();
    const fromGlobal = await (globalThis as unknown as { __otelFlush: typeof flushOtel }).__otelFlush();
    expect(fromGlobal).toEqual(fromExport);
    expect(fromGlobal).toEqual({ ok: false, reason: 'same-failure' });
  });
});
