import { SysEnv } from '@app/env';

import { LoggerInterceptor } from '../interceptors/logger.interceptor';
import { AnyExceptionFilter } from './any-exception.filter';
import { GrpcExceptionFilter } from './grpc-exception.filter';
import { Oops } from './oops';

import { configure, reset } from '@logtape/logtape';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { firstValueFrom, lastValueFrom, throwError } from 'rxjs';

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
const exits: Record<string, (error: OopsError) => Promise<unknown>> = {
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

async function intercept(type: 'http' | 'rpc', error: OopsError): Promise<unknown> {
  const context = {
    getType: () => type,
    getClass: () => Fixture,
    getHandler: () => Fixture.prototype.handle,
    switchToHttp: () => ({ getRequest: () => request }),
    switchToRpc: () => ({ getData: () => ({}), getContext: () => undefined }),
  } as unknown as ExecutionContext;
  const result = await new LoggerInterceptor().intercept(context, { handle: () => throwError(() => error) });
  return lastValueFrom(result).catch((thrown: OopsError) => thrown.userMessage);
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
});
