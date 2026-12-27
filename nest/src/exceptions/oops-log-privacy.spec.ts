import { RpcException } from '@nestjs/microservices';

import { SysEnv } from '@app/env';
import { devFormatter, prodFormatter } from '@app/utils/log-formatter';

import * as logRedaction from '../interceptors/log-redaction';
import { LoggerInterceptor } from '../interceptors/logger.interceptor';
import { AnyExceptionFilter } from './any-exception.filter';
import { projectExceptionForLog, redactEmbeddedGrpcErrorText } from './exception-log-projection';
import { GrpcExceptionFilter } from './grpc-exception.filter';
import { Oops } from './oops';

import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { status as grpcStatus, Metadata } from '@grpc/grpc-js';
import { callErrorFromStatus } from '@grpc/grpc-js/build/src/call';
import { configure, reset } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { firstValueFrom, lastValueFrom, throwError } from 'rxjs';
import { z } from 'zod';

import type { OopsError } from './oops-error';
import type { LogRecord } from '@logtape/logtape';
import type { ArgumentsHost, ExecutionContext } from '@nestjs/common';

const NAME = 'Alice Example';
const sentence = `Tag "${NAME}" is no longer on this list`;

const variants: Array<[string, string, (internalDetails?: string) => OopsError]> = [
  [
    'Oops',
    '0x0504TAG_STALE',
    (d) => new Oops({ errorCode: '0x0504', oopsCode: 'TAG_STALE', userMessage: sentence, internalDetails: d }),
  ],
  [
    'Oops.Block',
    '0x0504TAG_STALE',
    (d) =>
      new Oops.Block({
        httpStatus: 409,
        errorCode: '0x0504',
        oopsCode: 'TAG_STALE',
        userMessage: sentence,
        internalDetails: d,
      }),
  ],
  [
    'Oops.Panic',
    '0x0504TAG_STALE',
    (d) => new Oops.Panic({ errorCode: '0x0504', oopsCode: 'TAG_STALE', userMessage: sentence, internalDetails: d }),
  ],
];

class Fixture {
  handle(): void {}
}

const request = { url: '/lists/1', path: '/lists/1', method: 'POST', headers: {}, query: {}, params: {}, ips: [] };

/** Runs the error through one real exit and returns what the caller of the service gets. */
const exits: Record<string, (error: unknown) => Promise<unknown>> = {
  HTTP: async (error) => {
    let body: unknown;
    const response = {
      headersSent: false,
      status: () => response,
      json: (value: unknown) => {
        body = value;
        return response;
      },
      setHeader: () => response,
    };
    await new AnyExceptionFilter().catch(error, {
      getType: () => 'http',
      getArgs: () => [request, response],
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    } as unknown as ArgumentsHost);
    return body;
  },
  GraphQL: async (error) => {
    const args = [undefined, {}, { req: request }, { path: { key: 'saveList' } }];
    const host = {
      getType: () => 'graphql',
      getArgs: () => args,
      getArgByIndex: (index: number) => args[index],
      switchToHttp: () => ({ getRequest: () => undefined, getResponse: () => undefined }),
    } as unknown as ArgumentsHost;
    return Promise.resolve(new AnyExceptionFilter().catch(error, host)).catch((thrown: Error) => thrown.message);
  },
  gRPC: async (error) => {
    let metadata = '';
    const args = [
      {},
      undefined,
      { sendMetadata: (value: { getMap(): object }) => (metadata = JSON.stringify(value.getMap())) },
    ];
    const host = { getType: () => 'rpc', getArgByIndex: (index: number) => args[index] } as unknown as ArgumentsHost;
    const sent = await firstValueFrom(new GrpcExceptionFilter('fixture').catch(error, host)).catch(
      (thrown: { details: string }) => thrown.details,
    );
    if (typeof sent === 'string') return sent;
    const bytes = Object.values(JSON.parse(metadata) as Record<string, { data: number[] }>)[0]?.data ?? [];
    return Buffer.from(bytes).toString('utf-8');
  },
  'LoggerInterceptor (HTTP)': (error) => intercept('http', error),
  'LoggerInterceptor (RPC)': (error) => intercept('rpc', error),
};

async function intercept(type: 'http' | 'rpc', error: unknown): Promise<unknown> {
  const context = {
    getType: () => type,
    getClass: () => Fixture,
    getHandler: () => Fixture.prototype.handle,
    switchToHttp: () => ({ getRequest: () => request }),
    switchToRpc: () => ({ getData: () => ({}), getContext: () => undefined }),
  } as unknown as ExecutionContext;
  const result = await new LoggerInterceptor().intercept(context, { handle: () => throwError(() => error) });
  return lastValueFrom(result).catch((thrown: unknown) =>
    thrown && typeof thrown === 'object' && 'userMessage' in thrown
      ? (thrown as { userMessage: unknown }).userMessage
      : thrown,
  );
}

describe('the sentence for the user stays out of the logs', () => {
  const records: LogRecord[] = [];
  const i18nEnabled = SysEnv.I18N_EXCEPTION_ENABLED;

  beforeEach(async () => {
    SysEnv.I18N_EXCEPTION_ENABLED = false;
    records.length = 0;
    await configure({
      reset: true,
      sinks: { memory: (record) => void records.push(record) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: [] },
        { category: [], sinks: ['memory'], lowestLevel: 'debug' },
      ],
    });
  });

  afterEach(async () => {
    SysEnv.I18N_EXCEPTION_ENABLED = i18nEnabled;
    await reset();
  });

  /** Everything a formatter could print: message, stack and structured fields. */
  const logged = () =>
    records
      .flatMap((record) => [...record.message, ...Object.values(record.properties)])
      .map((value) => (value instanceof Error ? `${value.message} ${value.stack}` : (JSON.stringify(value) ?? '')))
      .join('\n');

  const formatRecords = (target: readonly LogRecord[]) => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prod = target.map((r) => prodFormatter(r)).join('\n');
      process.env.NODE_ENV = 'development';
      const dev = target.map((r) => devFormatter(r)).join('\n');
      return { prod, dev };
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  };

  const formatBoth = () => formatRecords(records);

  for (const [exit, run] of Object.entries(exits)) {
    for (const [name, code, make] of variants) {
      it(`${exit}: ${name} without internalDetails logs its code only; the caller still gets the sentence`, async () => {
        expect(JSON.stringify(await run(make()))).toContain(NAME);
        expect(logged()).toContain(code);
        expect(logged()).not.toContain(NAME);
      });

      it(`${exit}: ${name} with internalDetails logs them`, async () => {
        expect(JSON.stringify(await run(make('list=l1 tags=3')))).toContain(NAME);
        expect(logged()).toContain('list=l1 tags=3');
        expect(logged()).not.toContain(NAME);
      });
    }
  }

  it('gRPC: a Panic logs its stack in the field `stack`', async () => {
    const error = new Oops.Panic({ errorCode: '0x0504', oopsCode: 'TAG_STALE', userMessage: sentence });
    await exits.gRPC?.(error);
    expect(records.map((record) => record.properties.stack)).toContain(error.stack);
  });

  it('message, getInternalDetails and stack carry the code, never the sentence', () => {
    for (const [, code, make] of variants) {
      const error = make();
      expect(error.message).toBe(code);
      expect(error.getInternalDetails()).toBe(code);
      expect(error.stack).not.toContain(NAME);
      expect(error.userMessage).toBe(sentence);
    }
  });

  it('single exception-log boundary strips userMessage across Filters and LoggerInterceptor without mutating wire payloads', async () => {
    // Capture a real { code, details } payload emitted by an upstream GrpcExceptionFilter (HTTP 409 -> ALREADY_EXISTS = 6).
    const upstreamError = new Oops.Block({
      httpStatus: 409,
      errorCode: '0x0504',
      oopsCode: 'TAG_STALE',
      userMessage: sentence,
      internalDetails: 'list=l1',
      provider: 'upstream-svc',
    });
    const rpcHost = { getType: () => 'rpc', getArgByIndex: () => undefined } as unknown as ArgumentsHost;
    const rawPlainUpstream = await firstValueFrom(
      new GrpcExceptionFilter('upstream-svc').catch(upstreamError, rpcHost),
    ).catch((thrown: unknown) => thrown);
    const plainUpstreamPayload = z.object({ code: z.number(), details: z.string() }).parse(rawPlainUpstream);
    const originalPlainDetails = plainUpstreamPayload.details;
    const parsedGrpcError = z
      .looseObject({
        httpStatus: z.number(),
        errorCode: z.string(),
        businessCode: z.string(),
        userMessage: z.string(),
        internalDetails: z.string().optional(),
        provider: z.string(),
      })
      .parse(JSON.parse(originalPlainDetails));

    expect(plainUpstreamPayload.code).toBe(grpcStatus.ALREADY_EXISTS);
    expect(originalPlainDetails).toContain(NAME);

    // Real @grpc/grpc-js ServiceError built via callErrorFromStatus (identical to live gRPC client errors).
    const serviceError = callErrorFromStatus(
      { code: plainUpstreamPayload.code, details: originalPlainDetails, metadata: new Metadata() },
      'upstream-call',
    );
    const originalServiceMessage = serviceError.message;
    const originalServiceDetails = serviceError.details;

    // Direct projection check on Error.details (verifies projected Error copy strips userMessage from .details too)
    const projectedServiceError = projectExceptionForLog(serviceError);
    expect(projectedServiceError.value).toBeInstanceOf(Error);
    expect(projectedServiceError.value).not.toBe(serviceError);
    const projectedErrorDetails = Reflect.get(projectedServiceError.value as object, 'details');
    expect(typeof projectedErrorDetails).toBe('string');
    expect(String(projectedErrorDetails)).not.toContain(NAME);
    expect(String(projectedErrorDetails)).toContain('TAG_STALE');
    expect(Reflect.get(projectedServiceError.value as object, 'code')).toBe(grpcStatus.ALREADY_EXISTS);
    expect(serviceError.details).toBe(originalServiceDetails);

    const assertTargetSafeWithDiagnostics = (
      target: readonly LogRecord[],
      label: string,
      expected = { secret: NAME, code: 'TAG_STALE', provider: 'upstream-svc', detail: 'list=l1' },
    ) => {
      const { prod, dev } = formatRecords(target);
      expect(prod, `${label} prod must not leak userMessage`).not.toContain(expected.secret);
      expect(dev, `${label} dev must not leak userMessage`).not.toContain(expected.secret);
      expect(prod, `${label} prod must keep businessCode`).toContain(expected.code);
      expect(prod, `${label} prod must keep provider`).toContain(expected.provider);
      expect(prod, `${label} prod must keep internalDetails`).toContain(expected.detail);
    };

    const assertSafeWithDiagnostics = (label: string) => assertTargetSafeWithDiagnostics(records, label);

    // 1a. Real ServiceError -> GrpcExceptionFilter [UnknownError]
    records.length = 0;
    const downstreamFromServiceError = await firstValueFrom(
      new GrpcExceptionFilter('downstream-svc').catch(serviceError, rpcHost),
    ).catch((thrown: { details: string }) => thrown.details);
    expect(serviceError.message).toBe(originalServiceMessage);
    expect(serviceError.details).toBe(originalServiceDetails);
    expect(downstreamFromServiceError).not.toContain(NAME);
    expect(downstreamFromServiceError).toContain('TAG_STALE');
    expect(downstreamFromServiceError).toContain('upstream-svc');
    expect(downstreamFromServiceError).toContain('list=l1');
    assertSafeWithDiagnostics('GrpcExceptionFilter ServiceError');

    // 1b. Plain { code, details } object -> GrpcExceptionFilter [UnknownError] (preserves diagnostics, no [object Object])
    records.length = 0;
    const downstreamFromPlain = await firstValueFrom(
      new GrpcExceptionFilter('downstream-svc').catch(plainUpstreamPayload, rpcHost),
    ).catch((thrown: { details: string }) => thrown.details);
    expect(plainUpstreamPayload.details).toBe(originalPlainDetails);
    expect(downstreamFromPlain).not.toContain(NAME);
    expect(downstreamFromPlain).toContain('TAG_STALE');
    expect(downstreamFromPlain).toContain('upstream-svc');
    expect(downstreamFromPlain).toContain('list=l1');
    assertSafeWithDiagnostics('GrpcExceptionFilter plain payload');

    // 2. Structured RpcException shapes -> GrpcExceptionFilter (wire verbatim, single getError(), pre-serialization log projection)
    const rpcException = new RpcException({
      code: plainUpstreamPayload.code,
      details: originalPlainDetails,
    });
    const rpcWithParsedDetails = new RpcException({
      code: plainUpstreamPayload.code,
      details: parsedGrpcError,
    });
    const rpcWithNestedPlain = new RpcException({
      code: plainUpstreamPayload.code,
      details: plainUpstreamPayload,
    });
    const rpcWithShortMessage = new RpcException({
      ...plainUpstreamPayload,
      message: 'failed',
    });

    for (const [label, candidate, expectedWireDetails] of [
      ['RpcException(plain)', rpcException, originalPlainDetails],
      ['RpcException({code, details: full})', rpcWithParsedDetails, JSON.stringify(parsedGrpcError)],
      ['RpcException({code, details: plain})', rpcWithNestedPlain, JSON.stringify(plainUpstreamPayload)],
      ['RpcException({...plain, message})', rpcWithShortMessage, originalPlainDetails],
    ] as const) {
      records.length = 0;
      const getErrorSpy = spyOn(candidate, 'getError');
      try {
        const rawRpcWire = await firstValueFrom(
          new GrpcExceptionFilter('downstream-svc').catch(candidate, rpcHost),
        ).catch((thrown: unknown) => thrown);
        const rpcWire = z.object({ code: z.number(), details: z.string(), message: z.string() }).parse(rawRpcWire);
        expect(getErrorSpy.mock.calls.length, `GrpcExceptionFilter ${label} must read getError() once`).toBe(1);
        expect(rpcWire.code).toBe(grpcStatus.ALREADY_EXISTS);
        expect(rpcWire.details).toBe(expectedWireDetails);
        expect(rpcWire.message).toBe(expectedWireDetails);
        assertSafeWithDiagnostics(`GrpcExceptionFilter ${label}`);
      } finally {
        getErrorSpy.mockRestore();
      }
    }

    // 3. AnyExceptionFilter HTTP & GraphQL checked SEPARATELY for ServiceError, plain, and all RpcException shapes
    for (const [shapeName, payload] of [
      ['ServiceError', serviceError],
      ['plain { code, details }', plainUpstreamPayload],
      ['RpcException(plain)', rpcException],
      ['RpcException({code, details: full})', rpcWithParsedDetails],
      ['RpcException({code, details: plain})', rpcWithNestedPlain],
      ['RpcException({...plain, message})', rpcWithShortMessage],
    ] as const) {
      records.length = 0;
      await exits.HTTP!(payload);
      assertSafeWithDiagnostics(`AnyExceptionFilter HTTP (${shapeName})`);

      records.length = 0;
      await exits.GraphQL!(payload);
      assertSafeWithDiagnostics(`AnyExceptionFilter GraphQL (${shapeName})`);
    }

    // 4. AnyExceptionFilter HTTP filter-itself-failed fallback path:
    //    - projects original exception ONCE across handleHttp + catch(internalError)
    //    - inspects the filter-itself-failed LogRecord separately (both original & secret-bearing internalError redacted with diagnostics)
    records.length = 0;
    const INTERNAL_SECRET = 'Bob InternalSecret';
    const internalUpstream = new Oops.Panic({
      errorCode: '0x0401',
      oopsCode: 'WRITE_FAIL',
      userMessage: `Stream for "${INTERNAL_SECRET}" closed`,
      internalDetails: 'socket=closed',
      provider: 'sink-svc',
    });
    const rawInternalPayload = await firstValueFrom(
      new GrpcExceptionFilter('sink-svc').catch(internalUpstream, rpcHost),
    ).catch((thrown: unknown) => thrown);
    const internalPayload = z.object({ code: z.number(), details: z.string() }).parse(rawInternalPayload);
    const secretInternalError = callErrorFromStatus(
      { code: internalPayload.code, details: internalPayload.details, metadata: new Metadata() },
      'response-write',
    );
    const failingResponse = {
      headersSent: false,
      status: () => {
        throw secretInternalError;
      },
      json: () => failingResponse,
      setHeader: () => failingResponse,
      end: () => undefined,
    };
    const httpFailRpc = new RpcException({ code: plainUpstreamPayload.code, details: originalPlainDetails });
    const httpFailGetErrorSpy = spyOn(httpFailRpc, 'getError');
    try {
      await new AnyExceptionFilter().catch(httpFailRpc, {
        getType: () => 'http',
        getArgs: () => [request, failingResponse],
        switchToHttp: () => ({ getRequest: () => request, getResponse: () => failingResponse }),
      } as unknown as ArgumentsHost);
      expect(
        httpFailGetErrorSpy.mock.calls.length,
        'AnyExceptionFilter HTTP -> filter-itself-failed must project original exception ONCE',
      ).toBe(1);
    } finally {
      httpFailGetErrorSpy.mockRestore();
    }
    const filterFailedRecord = records.find((r) =>
      r.message.some((part) => typeof part === 'string' && part.includes('HTTP filter itself failed')),
    );
    expect(filterFailedRecord).toBeDefined();
    assertTargetSafeWithDiagnostics([filterFailedRecord!], 'AnyExceptionFilter HTTP filter-itself-failed (original)');
    assertTargetSafeWithDiagnostics([filterFailedRecord!], 'AnyExceptionFilter HTTP filter-itself-failed (internal)', {
      secret: INTERNAL_SECRET,
      code: 'WRITE_FAIL',
      provider: 'sink-svc',
      detail: 'socket=closed',
    });

    // 4b. AnyExceptionFilter WS -> GraphQL fallback path:
    //     - projects original exception ONCE across WS + GraphQL logs
    //     - inspects WS LogRecord and GraphQL LogRecord independently
    records.length = 0;
    const wsRpc = new RpcException({ code: plainUpstreamPayload.code, details: originalPlainDetails });
    const wsGetErrorSpy = spyOn(wsRpc, 'getError');
    try {
      await Promise.resolve(
        new AnyExceptionFilter().catch(wsRpc, {
          getType: () => 'ws',
          getArgs: () => [undefined, {}, { req: request }, { path: { key: 'wsSub' } }],
          getArgByIndex: (index: number) => [undefined, {}, { req: request }, { path: { key: 'wsSub' } }][index],
          switchToWs: () => ({ getClient: () => ({ connectionParams: {} }) }),
          switchToHttp: () => ({ getRequest: () => undefined, getResponse: () => undefined }),
        } as unknown as ArgumentsHost),
      ).catch(() => undefined);
      expect(
        wsGetErrorSpy.mock.calls.length,
        'AnyExceptionFilter WS -> GraphQL fallback must project exception ONCE',
      ).toBe(1);
    } finally {
      wsGetErrorSpy.mockRestore();
    }
    const wsRecord = records.find((r) =>
      r.message.some((part) => typeof part === 'string' && part.includes('WS error')),
    );
    const wsGqlRecord = records.find((r) =>
      r.message.some((part) => typeof part === 'string' && part.includes('<GraphqlRequest>')),
    );
    expect(wsRecord).toBeDefined();
    expect(wsGqlRecord).toBeDefined();
    assertTargetSafeWithDiagnostics([wsRecord!], 'AnyExceptionFilter WS record');
    assertTargetSafeWithDiagnostics([wsGqlRecord!], 'AnyExceptionFilter WS->GraphQL record');

    // 5. LoggerInterceptor (HTTP & RPC separately): logs projected value, rethrows exact original error with unmutated fields
    for (const [shapeName, payload] of [
      ['ServiceError', serviceError],
      ['plain { code, details }', plainUpstreamPayload],
      ['RpcException(plain)', rpcException],
      ['RpcException({code, details: full})', rpcWithParsedDetails],
      ['RpcException({code, details: plain})', rpcWithNestedPlain],
      ['RpcException({...plain, message})', rpcWithShortMessage],
    ] as const) {
      for (const transport of ['http', 'rpc'] as const) {
        records.length = 0;
        const rethrown = await intercept(transport, payload);
        expect(rethrown, `LoggerInterceptor ${transport} (${shapeName}) must rethrow exact reference`).toBe(payload);
        expect(serviceError.message).toBe(originalServiceMessage);
        expect(serviceError.details).toBe(originalServiceDetails);
        expect(plainUpstreamPayload.details).toBe(originalPlainDetails);
        assertSafeWithDiagnostics(`LoggerInterceptor ${transport} (${shapeName})`);
      }
    }

    // 5b. LoggerInterceptor HTTP fallback log path when buildErrorInfo() throws
    records.length = 0;
    const spy = spyOn(logRedaction, 'normalizeHeadersForLog').mockImplementationOnce(() => {
      throw new Error('header redactor boom');
    });
    try {
      const rethrown = await intercept('http', serviceError);
      expect(rethrown).toBe(serviceError);
      expect(serviceError.message).toBe(originalServiceMessage);
      expect(serviceError.details).toBe(originalServiceDetails);
      assertSafeWithDiagnostics('LoggerInterceptor HTTP buildErrorInfo fallback');
    } finally {
      spy.mockRestore();
    }
  });

  it('reuses json-loose extraction for prefix/suffix braces, multi-hop nesting (exact depth 8/9), direct GrpcError, and undefined', () => {
    const baseJson = JSON.stringify({
      httpStatus: 409,
      errorCode: '0x0504',
      businessCode: 'TAG_STALE',
      userMessage: sentence,
      internalDetails: 'list=l1',
      provider: 'upstream-svc',
    });

    // Prefix & trailing braces (`context={}`) no longer bypass extraction
    const withBraces = `meta={req:1} 6 ALREADY_EXISTS: ${baseJson} context={}`;
    const redactedWithBraces = redactEmbeddedGrpcErrorText(withBraces);
    expect(redactedWithBraces).not.toContain(NAME);
    expect(redactedWithBraces).toContain('TAG_STALE');
    expect(redactedWithBraces).toContain('upstream-svc');
    expect(redactedWithBraces).toContain('list=l1');
    expect(redactedWithBraces).toContain('context={}');

    const buildNested = (hops: number) => {
      let current = baseJson;
      for (let hop = 2; hop <= hops; hop++) {
        current = JSON.stringify({
          httpStatus: 500,
          errorCode: '0x0401',
          businessCode: `HOP_${hop}`,
          userMessage: `Hop ${hop} secret ${NAME}`,
          internalDetails: current,
          provider: `svc-${hop}`,
        });
      }
      return current;
    };

    // 4-level real nested upstream GrpcError: all 4 levels redacted while keeping codes/providers/innermost detail
    const nested4 = buildNested(4);
    expect(nested4).toContain(NAME);
    const redacted4 = redactEmbeddedGrpcErrorText(nested4);
    expect(redacted4).not.toContain(NAME);
    expect(redacted4).toContain('TAG_STALE');
    expect(redacted4).toContain('svc-4');
    expect(redacted4).toContain('list=l1');

    // Independent contract assertion for exact nesting depth boundary (8 preserved, 9 fails closed with literal sentinel)
    const nested8 = buildNested(8);
    expect(nested8).toContain(NAME);
    const redacted8 = redactEmbeddedGrpcErrorText(nested8);
    expect(redacted8).not.toContain(NAME);
    expect(redacted8).not.toContain('[REDACTED_NESTED_GRPC_ERROR]');
    expect(redacted8).toContain('TAG_STALE');
    expect(redacted8).toContain('svc-8');
    expect(redacted8).toContain('list=l1');

    const nested9 = buildNested(9);
    expect(nested9).toContain(NAME);
    const redacted9 = redactEmbeddedGrpcErrorText(nested9);
    expect(redacted9).not.toContain(NAME);
    expect(redacted9).toContain('[REDACTED_NESTED_GRPC_ERROR]');
    expect(redacted9).toContain('svc-9');

    // Direct GrpcError object & undefined edge case
    const directProjected = projectExceptionForLog(JSON.parse(baseJson));
    expect(directProjected.message).not.toContain(NAME);
    expect(directProjected.message).toContain('TAG_STALE');
    expect(directProjected.message).toContain('upstream-svc');

    const undefinedProjected = projectExceptionForLog(undefined);
    expect(undefinedProjected.message).toBe('undefined');
    expect(undefinedProjected.value).toBeUndefined();
  });

  it('loads AnyExceptionFilter and LoggerInterceptor without optional @nestjs/microservices installed', () => {
    const repoRoot = resolve(import.meta.dir, '../../..');
    const scratchDir = mkdtempSync(join(tmpdir(), 'nestjs-libs-no-ms-'));
    try {
      for (const rel of ['package.json', 'tsconfig.json', 'env', 'utils', 'nest']) {
        cpSync(join(repoRoot, rel), join(scratchDir, rel), { recursive: true });
      }
      const scratchModules = join(scratchDir, 'node_modules');
      mkdirSync(scratchModules);
      const repoModules = join(repoRoot, 'node_modules');
      for (const entry of readdirSync(repoModules)) {
        if (entry === '@nestjs') continue;
        symlinkSync(join(repoModules, entry), join(scratchModules, entry));
      }
      const scratchNestDir = join(scratchModules, '@nestjs');
      mkdirSync(scratchNestDir);
      for (const entry of readdirSync(join(repoModules, '@nestjs'))) {
        if (entry === 'microservices') continue;
        symlinkSync(join(repoModules, '@nestjs', entry), join(scratchNestDir, entry));
      }

      const probeScript = [
        'let msMissing = false;',
        "try { await import('@nestjs/microservices'); } catch { msMissing = true; }",
        "if (!msMissing) { console.error('UNEXPECTED_MS_FOUND'); process.exit(2); }",
        "const { AnyExceptionFilter } = await import('./nest/src/exceptions/any-exception.filter.ts');",
        "const { LoggerInterceptor } = await import('./nest/src/interceptors/logger.interceptor.ts');",
        "if (typeof AnyExceptionFilter !== 'function' || typeof LoggerInterceptor !== 'function') process.exit(3);",
        "console.log('LOADED_WITHOUT_MICROSERVICES');",
      ].join(' ');

      const result = Bun.spawnSync(['bun', '--no-install', '-e', probeScript], {
        cwd: scratchDir,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stdout = new TextDecoder().decode(result.stdout);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode, `stderr: ${stderr}`).toBe(0);
      expect(stdout).toContain('LOADED_WITHOUT_MICROSERVICES');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
