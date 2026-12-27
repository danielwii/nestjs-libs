import { RpcException } from '@nestjs/microservices';

import { SysEnv } from '@app/env';
import { devFormatter, prodFormatter } from '@app/utils/log-formatter';

import * as logRedaction from '../interceptors/log-redaction';
import { LoggerInterceptor } from '../interceptors/logger.interceptor';
import { AnyExceptionFilter } from './any-exception.filter';
import {
  MAX_GRPC_ERROR_NESTING_DEPTH,
  projectExceptionForLog,
  REDACTED_NESTED_GRPC_ERROR,
  redactEmbeddedGrpcErrorText,
} from './exception-log-projection';
import { GrpcExceptionFilter } from './grpc-exception.filter';
import { Oops } from './oops';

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

  const formatBoth = () => {
    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      const prod = records.map((r) => prodFormatter(r)).join('\n');
      process.env.NODE_ENV = 'development';
      const dev = records.map((r) => devFormatter(r)).join('\n');
      return { prod, dev };
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  };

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

    expect(plainUpstreamPayload.code).toBe(grpcStatus.ALREADY_EXISTS);
    expect(plainUpstreamPayload.details).toContain(NAME);

    // Real @grpc/grpc-js ServiceError built via callErrorFromStatus (identical to live gRPC client errors).
    const serviceError = callErrorFromStatus(
      { code: plainUpstreamPayload.code, details: plainUpstreamPayload.details, metadata: new Metadata() },
      'upstream-call',
    );
    const originalServiceMessage = serviceError.message;
    const originalServiceDetails = serviceError.details;

    const assertSafeWithDiagnostics = (label: string) => {
      const { prod, dev } = formatBoth();
      expect(prod, `${label} prod must not leak userMessage`).not.toContain(NAME);
      expect(dev, `${label} dev must not leak userMessage`).not.toContain(NAME);
      expect(prod, `${label} prod must keep businessCode`).toContain('TAG_STALE');
      expect(prod, `${label} prod must keep provider`).toContain('upstream-svc');
      expect(prod, `${label} prod must keep internalDetails`).toContain('list=l1');
    };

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
    expect(plainUpstreamPayload.details).toContain(NAME);
    expect(downstreamFromPlain).not.toContain(NAME);
    expect(downstreamFromPlain).toContain('TAG_STALE');
    expect(downstreamFromPlain).toContain('upstream-svc');
    expect(downstreamFromPlain).toContain('list=l1');
    assertSafeWithDiagnostics('GrpcExceptionFilter plain payload');

    // 2. RpcException -> GrpcExceptionFilter: wire preserves code/details/message verbatim; log strips userMessage
    records.length = 0;
    const rpcException = new RpcException({
      code: plainUpstreamPayload.code,
      details: plainUpstreamPayload.details,
    });
    const rawRpcWire = await firstValueFrom(
      new GrpcExceptionFilter('downstream-svc').catch(rpcException, rpcHost),
    ).catch((thrown: unknown) => thrown);
    const rpcWire = z.object({ code: z.number(), details: z.string(), message: z.string() }).parse(rawRpcWire);
    expect(rpcWire.code).toBe(grpcStatus.ALREADY_EXISTS);
    expect(rpcWire.details).toBe(plainUpstreamPayload.details);
    expect(rpcWire.message).toBe(plainUpstreamPayload.details);
    assertSafeWithDiagnostics('GrpcExceptionFilter RpcException');

    // 3. AnyExceptionFilter HTTP & GraphQL checked SEPARATELY for ServiceError, plain { code, details }, and RpcException
    for (const [shapeName, payload] of [
      ['ServiceError', serviceError],
      ['plain { code, details }', plainUpstreamPayload],
      ['RpcException', rpcException],
    ] as const) {
      records.length = 0;
      await exits.HTTP!(payload);
      assertSafeWithDiagnostics(`AnyExceptionFilter HTTP (${shapeName})`);

      records.length = 0;
      await exits.GraphQL!(payload);
      assertSafeWithDiagnostics(`AnyExceptionFilter GraphQL (${shapeName})`);
    }

    // 4. AnyExceptionFilter HTTP filter-itself-failed fallback path & WS path
    records.length = 0;
    const failingResponse = {
      headersSent: false,
      status: () => {
        throw new Error('response stream closed');
      },
      json: () => failingResponse,
      setHeader: () => failingResponse,
      end: () => undefined,
    };
    await new AnyExceptionFilter().catch(serviceError, {
      getType: () => 'http',
      getArgs: () => [request, failingResponse],
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => failingResponse }),
    } as unknown as ArgumentsHost);
    assertSafeWithDiagnostics('AnyExceptionFilter HTTP filter-itself-failed');

    records.length = 0;
    await Promise.resolve(
      new AnyExceptionFilter().catch(plainUpstreamPayload, {
        getType: () => 'ws',
        getArgs: () => [undefined, {}, { req: request }, { path: { key: 'wsSub' } }],
        getArgByIndex: (index: number) => [undefined, {}, { req: request }, { path: { key: 'wsSub' } }][index],
        switchToWs: () => ({ getClient: () => ({ connectionParams: {} }) }),
        switchToHttp: () => ({ getRequest: () => undefined, getResponse: () => undefined }),
      } as unknown as ArgumentsHost),
    ).catch(() => undefined);
    assertSafeWithDiagnostics('AnyExceptionFilter WS');

    // 5. LoggerInterceptor (HTTP & RPC separately): logs projected value, rethrows exact original error unmutated
    for (const [shapeName, payload] of [
      ['ServiceError', serviceError],
      ['plain { code, details }', plainUpstreamPayload],
      ['RpcException', rpcException],
    ] as const) {
      for (const transport of ['http', 'rpc'] as const) {
        records.length = 0;
        const rethrown = await intercept(transport, payload);
        expect(rethrown, `LoggerInterceptor ${transport} (${shapeName}) must rethrow exact reference`).toBe(payload);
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
      assertSafeWithDiagnostics('LoggerInterceptor HTTP buildErrorInfo fallback');
    } finally {
      spy.mockRestore();
    }
  });

  it('reuses json-loose extraction for prefix/suffix braces, multi-hop nesting, direct GrpcError, and undefined', () => {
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

    // 4-level real nested upstream GrpcError: all 4 levels redacted while keeping codes/providers/innermost detail
    let nested4 = baseJson;
    for (let hop = 2; hop <= 4; hop++) {
      nested4 = JSON.stringify({
        httpStatus: 500,
        errorCode: '0x0401',
        businessCode: `HOP_${hop}`,
        userMessage: `Hop ${hop} secret ${NAME}`,
        internalDetails: nested4,
        provider: `svc-${hop}`,
      });
    }
    const redacted4 = redactEmbeddedGrpcErrorText(nested4);
    expect(redacted4).not.toContain(NAME);
    expect(redacted4).toContain('TAG_STALE');
    expect(redacted4).toContain('svc-4');
    expect(redacted4).toContain('list=l1');

    // Beyond MAX_GRPC_ERROR_NESTING_DEPTH: fails closed with sentinel instead of returning plaintext userMessage
    let deep = baseJson;
    for (let hop = 2; hop <= MAX_GRPC_ERROR_NESTING_DEPTH + 2; hop++) {
      deep = JSON.stringify({
        httpStatus: 500,
        errorCode: '0x0401',
        businessCode: `DEEP_${hop}`,
        userMessage: `Deep ${hop} ${NAME}`,
        internalDetails: deep,
        provider: `deep-${hop}`,
      });
    }
    const redactedDeep = redactEmbeddedGrpcErrorText(deep);
    expect(redactedDeep).not.toContain(NAME);
    expect(redactedDeep).toContain(REDACTED_NESTED_GRPC_ERROR);
    expect(redactedDeep).toContain(`deep-${MAX_GRPC_ERROR_NESTING_DEPTH + 2}`);

    // Direct GrpcError object & undefined edge case
    const directProjected = projectExceptionForLog(JSON.parse(baseJson));
    expect(directProjected.message).not.toContain(NAME);
    expect(directProjected.message).toContain('TAG_STALE');
    expect(directProjected.message).toContain('upstream-svc');

    const undefinedProjected = projectExceptionForLog(undefined);
    expect(undefinedProjected.message).toBe('undefined');
    expect(undefinedProjected.value).toBeUndefined();
  });
});
