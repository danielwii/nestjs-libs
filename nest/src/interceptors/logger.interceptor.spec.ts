import { NotFoundException } from '@nestjs/common';

import { SysEnv } from '@app/env';

import { Oops } from '../exceptions/oops';
import * as logRedaction from './log-redaction';
import { isExpectedOopsError, LoggerInterceptor } from './logger.interceptor';

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';

import { configure, reset } from '@logtape/logtape';
import { lastValueFrom, of, throwError } from 'rxjs';

import type { LogRecord } from '@logtape/logtape';
import type { CallHandler, ExecutionContext } from '@nestjs/common';

describe('isExpectedOopsError', () => {
  it('returns true for expected non-fatal Oops', () => {
    expect(isExpectedOopsError(Oops.Validation('nope'))).toBe(true);
  });

  it('returns true for Oops.Block 4xx', () => {
    expect(isExpectedOopsError(Oops.Block.Unauthorized())).toBe(true);
    expect(isExpectedOopsError(Oops.Block.Forbidden())).toBe(true);
    expect(isExpectedOopsError(Oops.Block.NotFound('User'))).toBe(true);
  });

  it('returns false for Oops.Panic 5xx', () => {
    expect(isExpectedOopsError(Oops.Panic.Database('x'))).toBe(false);
    expect(isExpectedOopsError(Oops.Panic.ExternalService('Redis'))).toBe(false);
  });

  it('returns false for plain Error / plain shape / primitives', () => {
    expect(isExpectedOopsError(new Error('something broke'))).toBe(false);
    expect(isExpectedOopsError({ httpStatus: 422 })).toBe(false);
    expect(isExpectedOopsError(null)).toBe(false);
    expect(isExpectedOopsError(undefined)).toBe(false);
    expect(isExpectedOopsError('string error')).toBe(false);
    expect(isExpectedOopsError(42)).toBe(false);
  });
});

const PROBE = 'probe-payload-4c1e';

class FixtureController {
  handle(): void {}
}

function rpcContext(data: unknown): ExecutionContext {
  return {
    getType: () => 'rpc',
    getClass: () => FixtureController,
    getHandler: () => FixtureController.prototype.handle,
    switchToHttp: () => ({ getRequest: () => undefined }),
    switchToRpc: () => ({ getData: () => data, getContext: () => ({ get: () => [] }) }),
  } as unknown as ExecutionContext;
}

function httpContext(body: unknown): ExecutionContext {
  const req = {
    url: '/fixture',
    path: '/fixture',
    method: 'POST',
    body,
    query: {},
    params: {},
    headers: {},
    ips: [],
    hostname: 'localhost',
  };
  return {
    getType: () => 'http',
    getClass: () => FixtureController,
    getHandler: () => FixtureController.prototype.handle,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

const handler: CallHandler = { handle: () => of('done') };

describe('LoggerInterceptor request-entry payload log', () => {
  let records: LogRecord[] = [];

  beforeEach(async () => {
    records = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'debug' }],
    });
  });

  const originalLogRequestPayloads = SysEnv.LOG_REQUEST_PAYLOADS;

  afterEach(async () => {
    SysEnv.LOG_REQUEST_PAYLOADS = originalLogRequestPayloads;
    await reset();
  });

  const logged = () => JSON.stringify(records.map((record) => [record.message, record.properties]));

  async function run(context: ExecutionContext, interceptor = new LoggerInterceptor()) {
    await lastValueFrom(await interceptor.intercept(context, handler));
  }

  const rpcPayload = {
    subject: `${PROBE} short subject`,
    body_text: `${PROBE} short body`,
    history: [{ role: 'assistant', content: `${PROBE} derived answer` }],
    [`${PROBE}-key-name`]: 'x',
  };

  it('writes only the method, timing, key count and length for an RPC payload by default', async () => {
    await run(rpcContext(rpcPayload));

    expect(logged()).not.toContain(PROBE);
    expect(logged()).toContain('FixtureController.handle');
    expect(logged()).toContain('spent');
    expect(logged()).toContain('"topLevelKeys":4');
    expect(logged()).toContain(`"payloadLength":${JSON.stringify(rpcPayload).length}`);
  });

  it('writes only the key count and length for an HTTP body by default, including the failure log', async () => {
    const failing: CallHandler = { handle: () => throwError(() => new Error('fixture failure')) };

    await expect(
      lastValueFrom(await new LoggerInterceptor().intercept(httpContext(rpcPayload), failing)),
    ).rejects.toThrow('fixture failure');

    expect(logged()).not.toContain(PROBE);
    expect(logged()).toContain('"topLevelKeys":4');
    expect(logged()).toContain(`"payloadLength":${JSON.stringify(rpcPayload).length}`);
  });

  it('summarizes arrays, scalars, binary and unserializable payloads without throwing', async () => {
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;

    await run(rpcContext([1, 2, 3]));
    await run(rpcContext(null));
    await run(rpcContext(new Uint8Array(7)));
    await run(rpcContext(circular));
    await run(rpcContext({ big: 10n }));

    const entries = records
      .map((record) => record.message.map(String).join(''))
      .filter((line) => line.includes('data='));
    expect(entries).toHaveLength(5);
    const summaries = JSON.stringify(records.map((record) => record.message));
    expect(summaries).toContain('"topLevelKeys":3');
    expect(summaries).toContain('"payloadLength":7');
    expect(summaries).toContain('"payloadLength":null');
  });

  it('writes normalized values when the application opts in with the option', async () => {
    await run(
      rpcContext({ ...rpcPayload, apiKey: 'sk-live-secret' }),
      new LoggerInterceptor({ logPayloadValues: true }),
    );

    expect(logged()).toContain(`${PROBE} short subject`);
    expect(logged()).toContain(`${PROBE}-key-name`);
    expect(logged()).not.toContain('sk-live-secret');
    expect(logged()).not.toContain('topLevelKeys');
  });

  it('writes normalized values when SysEnv.LOG_REQUEST_PAYLOADS is on, and the option wins over it', async () => {
    SysEnv.LOG_REQUEST_PAYLOADS = true;
    await run(rpcContext(rpcPayload));
    expect(logged()).toContain(`${PROBE} short subject`);

    records = [];
    await run(rpcContext(rpcPayload), new LoggerInterceptor({ logPayloadValues: false }));
    expect(logged()).not.toContain(PROBE);
  });

  it('keeps payload values out when neither the option nor the setting is on', async () => {
    expect(SysEnv.LOG_REQUEST_PAYLOADS).toBe(false);
    await run(rpcContext(rpcPayload));
    expect(logged()).not.toContain(PROBE);

    SysEnv.LOG_REQUEST_PAYLOADS = false;
    records = [];
    await run(rpcContext(rpcPayload), new LoggerInterceptor({}));
    expect(logged()).not.toContain(PROBE);
  });
});

describe('LoggerInterceptor request path in logs', () => {
  // A credential in a path segment (calo's 32-hex invite token) and another in the query string.
  const PATH_TOKEN = '5f0c2a9e8d7b46c1a3e2f1d0c9b8a7e6';
  const QUERY_TOKEN = 'b1c2d3e4f5a6978877665544332211ff';
  let records: LogRecord[] = [];

  beforeEach(async () => {
    records = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel: 'debug' }],
    });
  });

  afterEach(async () => {
    await reset();
  });

  const logged = () => JSON.stringify(records.map((record) => [record.message, record.properties]));

  /** An Express request as the interceptor sees it: routing has already run, so `route` is set when a route matched. */
  function invitesContext(route: { path: string } | undefined): ExecutionContext {
    const req = {
      url: `/api/invites/${PATH_TOKEN}?token=${QUERY_TOKEN}`,
      originalUrl: `/api/invites/${PATH_TOKEN}?token=${QUERY_TOKEN}`,
      baseUrl: '',
      path: `/api/invites/${PATH_TOKEN}`,
      route,
      method: 'GET',
      body: {},
      query: { token: QUERY_TOKEN },
      params: route ? { token: PATH_TOKEN } : {},
      headers: {},
      ips: [],
      hostname: 'localhost',
    };
    return {
      getType: () => 'http',
      getClass: () => FixtureController,
      getHandler: () => FixtureController.prototype.handle,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
  }

  const failing: CallHandler = { handle: () => throwError(() => new Error('fixture failure')) };

  it('writes the route template, not the token in the path, in the entry and the failure log', async () => {
    await expect(
      lastValueFrom(await new LoggerInterceptor().intercept(invitesContext({ path: '/api/invites/:token' }), failing)),
    ).rejects.toThrow('fixture failure');

    const entry = records.find((record) => record.message.map(String).join('').includes('call...'));
    expect(entry?.message.map(String).join('')).toContain('GET /api/invites/:token');
    expect(logged()).toContain('"path":"/api/invites/:token"');
    expect(logged()).not.toContain(PATH_TOKEN);
  });

  it('writes query parameter names but never their values', async () => {
    await expect(
      lastValueFrom(await new LoggerInterceptor().intercept(invitesContext({ path: '/api/invites/:token' }), failing)),
    ).rejects.toThrow('fixture failure');

    expect(logged()).toContain('"queryKeys":["token"]');
    expect(logged()).not.toContain(QUERY_TOKEN);
  });

  it('writes the path without its query string when no route matched', async () => {
    await expect(
      lastValueFrom(await new LoggerInterceptor().intercept(invitesContext(undefined), failing)),
    ).rejects.toThrow('fixture failure');

    expect(logged()).toContain(`"path":"/api/invites/${PATH_TOKEN}"`);
    expect(logged()).not.toContain(QUERY_TOKEN);
  });
});

describe('LoggerInterceptor lazy payload and header processing', () => {
  let records: LogRecord[] = [];

  async function configureLevel(lowestLevel: 'debug' | 'info') {
    records = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => void (record.category[0] !== 'logtape' && records.push(record)) },
      loggers: [{ category: [], sinks: ['memory'], lowestLevel }],
    });
  }

  afterEach(async () => {
    await reset();
  });

  function instrumentedHttpContext(opts: { contentLength?: string; includeBody?: boolean } = {}) {
    let bodySerialized = 0;

    const body =
      opts.includeBody === false
        ? undefined
        : {
            toJSON() {
              bodySerialized += 1;
              return { kind: 'large-body' };
            },
          };

    const headers: Record<string, string> = {
      'user-agent': 'Calo/2.4.0',
      authorization: 'Bearer secret.jwt.token',
      ...(opts.contentLength !== undefined ? { 'content-length': opts.contentLength } : {}),
    };

    const req = {
      url: '/api/events',
      path: '/api/events',
      method: opts.includeBody === false ? 'GET' : 'POST',
      body,
      query: {},
      params: {},
      headers,
      ips: ['203.0.113.10'],
      hostname: 'api.example.com',
    };

    const ctx = {
      getType: () => 'http',
      getClass: () => FixtureController,
      getHandler: () => FixtureController.prototype.handle,
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;

    return {
      ctx,
      req,
      bodySerialized: () => bodySerialized,
    };
  }

  it('skips body JSON.stringify and header redaction on successful HTTP requests (Content-Length POST and bodyless GET)', async () => {
    await configureLevel('debug');
    const normalizeHeadersSpy = spyOn(logRedaction, 'normalizeHeadersForLog');
    const stringifySpy = spyOn(JSON, 'stringify');
    try {
      const post = instrumentedHttpContext({ contentLength: '256000' });
      await lastValueFrom(await new LoggerInterceptor().intercept(post.ctx, handler));
      expect(post.bodySerialized()).toBe(0);

      const get = instrumentedHttpContext({ includeBody: false });
      await lastValueFrom(await new LoggerInterceptor().intercept(get.ctx, handler));
      expect(get.bodySerialized()).toBe(0);

      expect(stringifySpy).not.toHaveBeenCalled();
      expect(normalizeHeadersSpy).not.toHaveBeenCalled();
    } finally {
      stringifySpy.mockRestore();
      normalizeHeadersSpy.mockRestore();
    }
  });

  it('skips body JSON.stringify and header redaction on 404 HTTP errors (NotFoundException and Oops.Block.NotFound)', async () => {
    await configureLevel('debug');
    const normalizeHeadersSpy = spyOn(logRedaction, 'normalizeHeadersForLog');
    try {
      const nest404 = instrumentedHttpContext({ contentLength: '1024' });
      await expect(
        lastValueFrom(
          await new LoggerInterceptor().intercept(nest404.ctx, {
            handle: () => throwError(() => new NotFoundException('route not found')),
          }),
        ),
      ).rejects.toThrow('route not found');
      expect(nest404.bodySerialized()).toBe(0);

      const oops404 = instrumentedHttpContext({ contentLength: '1024' });
      await expect(
        lastValueFrom(
          await new LoggerInterceptor().intercept(oops404.ctx, {
            handle: () => throwError(() => Oops.Block.NotFound('Event')),
          }),
        ),
      ).rejects.toThrow('Event');
      expect(oops404.bodySerialized()).toBe(0);
      expect(normalizeHeadersSpy).not.toHaveBeenCalled();
    } finally {
      normalizeHeadersSpy.mockRestore();
    }
  });

  it('logs Content-Length wireBytes and redacted headers on non-404 HTTP errors without JSON.stringify', async () => {
    await configureLevel('debug');
    const normalizeHeadersSpy = spyOn(logRedaction, 'normalizeHeadersForLog');
    try {
      const { ctx, bodySerialized } = instrumentedHttpContext({ contentLength: '256000' });
      const failing500: CallHandler = { handle: () => throwError(() => new Error('boom')) };

      await expect(lastValueFrom(await new LoggerInterceptor().intercept(ctx, failing500))).rejects.toThrow('boom');

      expect(bodySerialized()).toBe(0);
      expect(normalizeHeadersSpy).toHaveBeenCalledTimes(1);
      const out = JSON.stringify(records.map((record) => record.message));
      expect(out).toContain('"payloadLength":null');
      expect(out).toContain('"wireBytes":256000');
      expect(out).not.toContain('secret.jwt.token');

      records = [];
      const unparsedUpload = instrumentedHttpContext({ includeBody: false, contentLength: '524288' });
      await expect(
        lastValueFrom(await new LoggerInterceptor().intercept(unparsedUpload.ctx, failing500)),
      ).rejects.toThrow('boom');
      const uploadOut = JSON.stringify(records.map((record) => record.message));
      expect(uploadOut).toContain('"topLevelKeys":0');
      expect(uploadOut).toContain('"payloadLength":null');
      expect(uploadOut).toContain('"wireBytes":524288');
    } finally {
      normalizeHeadersSpy.mockRestore();
    }
  });

  it('keeps entry-time body, headers, hostname, and ips consistent when handler mutates them before throwing, and preserves original error if log building throws', async () => {
    await configureLevel('debug');
    const bodyObj: Record<string, unknown> = { id: 1 };
    const { ctx, req } = instrumentedHttpContext();
    req.body = bodyObj as unknown as typeof req.body;
    const setCookieHeader = ['a=1'];
    (req.headers as Record<string, unknown>)['set-cookie'] = setCookieHeader;
    let ipsGetterReads = 0;
    const ipsBacking = ['203.0.113.10'];
    Object.defineProperty(req, 'ips', {
      configurable: true,
      get() {
        ipsGetterReads += 1;
        return ipsBacking;
      },
    });

    await expect(
      lastValueFrom(
        await new LoggerInterceptor().intercept(ctx, {
          handle: () => {
            req.headers['x-principal-email'] = 'internal@example.invalid';
            setCookieHeader.push('b=2');
            req.hostname = 'rewritten.internal';
            ipsBacking.push('10.0.0.1');
            bodyObj.derived = true;
            return throwError(() => new Error('handler failed'));
          },
        }),
      ),
    ).rejects.toThrow('handler failed');

    expect(ipsGetterReads).toBe(1);
    const out = JSON.stringify(records.map((record) => record.message));
    expect(out).not.toContain('internal@example.invalid');
    expect(out).toContain('"set-cookie":{"present":true,"kind":"cookie_value","length":1');
    expect(out).toContain('"hostname":"api.example.com"');
    expect(out).not.toContain('rewritten.internal');
    expect(out).toContain('"ips":["203.0.113.10"]');
    expect(out).not.toContain('10.0.0.1');
    expect(out).toContain('"topLevelKeys":1');
    expect(out).toContain('"payloadLength":8');

    const normalizeHeadersSpy = spyOn(logRedaction, 'normalizeHeadersForLog').mockImplementation(() => {
      throw new Error('redaction exploded');
    });
    try {
      await expect(
        lastValueFrom(
          await new LoggerInterceptor().intercept(httpContext({ id: 1 }), {
            handle: () => throwError(() => new Error('original handler error')),
          }),
        ),
      ).rejects.toThrow('original handler error');
    } finally {
      normalizeHeadersSpy.mockRestore();
    }
  });

  it('snapshots pre-mutation HTTP input body on opt-in payload logging when handler mutates req.body before throwing', async () => {
    await configureLevel('debug');
    const body = { id: 'client-input' };
    const mutatingFailing: CallHandler = {
      handle: () => {
        body.id = 'server-internal';
        return throwError(() => new Error('boom'));
      },
    };

    await expect(
      lastValueFrom(
        await new LoggerInterceptor({ logPayloadValues: true }).intercept(httpContext(body), mutatingFailing),
      ),
    ).rejects.toThrow('boom');

    const out = JSON.stringify(records.map((record) => record.message));
    expect(out).toContain('"id":"client-input"');
    expect(out).not.toContain('server-internal');
  });

  it('skips RPC payload serialization when debug logging is disabled, and snapshots pre-mutation input when enabled', async () => {
    let serialized = 0;
    const payload = {
      state: 'before',
      toJSON() {
        serialized += 1;
        return { state: this.state };
      },
    };
    const mutatingHandler: CallHandler = {
      handle: () => {
        payload.state = 'after';
        return of('done');
      },
    };

    await configureLevel('info');
    await lastValueFrom(await new LoggerInterceptor().intercept(rpcContext(payload), mutatingHandler));
    void records.map((record) => record.message);
    expect(serialized).toBe(0);

    payload.state = 'before';
    await configureLevel('debug');
    await lastValueFrom(await new LoggerInterceptor().intercept(rpcContext(payload), mutatingHandler));
    expect(serialized).toBe(1);

    payload.state = 'before';
    await configureLevel('debug');
    await lastValueFrom(
      await new LoggerInterceptor({ logPayloadValues: true }).intercept(rpcContext(payload), mutatingHandler),
    );
    const debugOut = JSON.stringify(records.map((record) => record.message));
    expect(debugOut).toContain('"state":"before"');
    expect(debugOut).not.toContain('"state":"after"');
  });
});
