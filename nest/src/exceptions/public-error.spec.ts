import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  Module,
  NotFoundException,
  PayloadTooLargeException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';

import { SysEnv } from '@app/env';

import { AnyExceptionFilter } from './any-exception.filter';
import { ErrorCodes } from './error-codes';
import { Oops } from './oops';
import { PRESET_ERROR_SOURCE, PRESET_HTTP_SOURCE, PRESET_SOURCE_BY_KEY } from './preset-error-source';
import { toPublicError, toPublicErrors, UNKNOWN_ERROR_PUBLIC_MESSAGE } from './public-error';
import { VerbatimErrors } from './verbatim-errors';

import { configure, reset as resetLogTape } from '@logtape/logtape';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { GraphQLError } from 'graphql';
import { z, ZodError } from 'zod';

import type { ErrorCodeValue } from './error-codes';
import type { II18nService, PublicMessagePolicy } from '@app/nest/common/i18n.interface';

const HAN = /\p{Script=Han}/u;
const SECRET = 'vendor said: 余额不足 req_9f3 10.1.2.3';

const policy: PublicMessagePolicy = {
  fixed: new Set(['Event not found', 'Email already registered']),
  verbatim: [
    { match: 'Email already registered', kind: 'exact', reader: 'old iOS', exit: 'client reads the code' },
    { match: 'LIMIT_REACHED:', kind: 'prefix', reader: 'old iOS', exit: 'client reads the code' },
  ],
};

describe('preset source sentences (T14)', () => {
  it('tells apart what the user has to do', () => {
    // 0x0103 also covers a wrong verification code, so it must not say the session ended; a 401 does
    expect(PRESET_ERROR_SOURCE['0x0103']).toBe('验证未通过，请重试');
    expect(PRESET_HTTP_SOURCE).toMatchObject({
      '401': '认证失败，请重新登录',
      '403': '无权访问',
      '404': '请求的内容不存在',
      '413': '内容太大，请缩小后重试',
      '429': '请求过于频繁，请稍后再试',
    });
  });

  it('has a Chinese sentence for every error category and every HTTP status class', () => {
    for (const code of Object.values(ErrorCodes)) expect(PRESET_ERROR_SOURCE[code]).toMatch(HAN);
    for (const sentence of Object.values(PRESET_HTTP_SOURCE)) expect(sentence).toMatch(HAN);
    expect(Object.keys(PRESET_SOURCE_BY_KEY)).toHaveLength(
      Object.keys(PRESET_ERROR_SOURCE).length + Object.keys(PRESET_HTTP_SOURCE).length,
    );
  });

  it('does not send users to sign in, or name AI, for a vendor credential or quota problem', () => {
    expect(PRESET_ERROR_SOURCE[ErrorCodes.EXTERNAL_API_AUTH_FAILED]).not.toMatch(/登录|AI/);
    expect(PRESET_ERROR_SOURCE[ErrorCodes.EXTERNAL_API_QUOTA]).not.toMatch(/登录|AI/);
  });
});

describe('toPublicError (T15)', () => {
  it("keeps this service's own Oops sentence and leaves its language to the product", () => {
    expect(toPublicError(Oops.Block.NotFound('设备'), policy)).toEqual({
      key: 'errors.0x0101GN02',
      fallbackKey: 'errors.0x0101',
      source: '设备不存在',
    });
  });

  it('never returns internalDetails, a stack or a plain Error message', () => {
    const errors = [
      Oops.Panic.ExternalService('vendor', SECRET),
      Oops.Panic.Database('op', { cause: new Error(SECRET) }),
      new Error(SECRET),
      SECRET,
      { status: 400, message: SECRET },
      null,
    ];
    for (const error of errors) expect(JSON.stringify(toPublicError(error, policy))).not.toContain('req_9f3');
    expect(toPublicError(new Error(SECRET))).toEqual({
      key: 'errors.0x0405GN99',
      fallbackKey: 'errors.http.5xx',
      source: UNKNOWN_ERROR_PUBLIC_MESSAGE,
      sourceLocale: 'en',
    });
  });

  it('replaces framework exception text that is not listed, by status and not by code', () => {
    const cases: [HttpException, string][] = [
      [new BadRequestException(SECRET), 'errors.http.400'],
      [new ForbiddenException(SECRET), 'errors.http.403'],
      [new NotFoundException(`Thread ${SECRET} not found`), 'errors.http.404'],
      [new PayloadTooLargeException(SECRET), 'errors.http.413'],
      [new UnprocessableEntityException(SECRET), 'errors.http.422'],
      [new HttpException(SECRET, 418), 'errors.http.4xx'],
      [new HttpException({ code: 'X', message: SECRET }, 503), 'errors.http.5xx'],
    ];
    for (const [error, key] of cases) {
      const result = toPublicError(error, policy);
      expect(result).toMatchObject({ key, fallbackKey: key, sourceLocale: 'zh-Hans' });
      expect(result.source).not.toContain('req_9f3');
    }
    expect(toPublicError(new NotFoundException('x')).source).toBe('请求的内容不存在');
  });

  it('lets a listed fixed sentence through under a key no catalog has', () => {
    const result = toPublicError(new NotFoundException('Event not found'), policy);
    expect(result).toMatchObject({ source: 'Event not found', fallbackKey: 'errors.http.404' });
    expect(result.key).toMatch(/^errors\.builtin\.[0-9a-f]{16}$/);
    expect(result.sourceLocale).toBeUndefined();
    expect(toPublicError(new NotFoundException('Event not found!'), policy).source).toBe('请求的内容不存在');
  });

  it('puts verbatim before fixed, for framework exceptions and Oops alike', () => {
    expect(toPublicError(new BadRequestException('Email already registered'), policy).verbatim).toBe(true);
    expect(toPublicError(new BadRequestException('LIMIT_REACHED: already have 3'), policy)).toMatchObject({
      source: 'LIMIT_REACHED: already have 3',
      verbatim: true,
    });
    expect(toPublicError(Oops.Validation('Email already registered'), policy).verbatim).toBe(true);
    expect(toPublicError(new BadRequestException('not LIMIT_REACHED: 3'), policy).verbatim).toBeUndefined();
  });

  it('on a device route sends Zod texts as thrown, but no database, fetch or unknown error', () => {
    const device = { verbatim: true };
    expect(toPublicError(new ZodError([]), policy, device)).toMatchObject({
      source: 'Invalid parameters',
      verbatim: true,
    });
    const fetchError = Object.assign(new Error(SECRET), { name: 'FetchError' });
    const prismaError = Object.assign(new Error(SECRET), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
      clientVersion: '7.10.1',
    });
    for (const error of [prismaError, fetchError, new Error(SECRET)]) {
      const result = toPublicError(error, policy, device);
      expect(result.verbatim).toBeUndefined();
      expect(result.source).not.toContain('req_9f3');
    }
  });

  it('uses the category for errors this library words itself', () => {
    expect(toPublicError(new ZodError([]))).toMatchObject({ key: 'errors.0x0102' });
    expect(toPublicError(Object.assign(new Error(SECRET), { name: 'FetchError' }))).toMatchObject({
      key: 'errors.0x0305',
    });
  });
});

describe('toPublicErrors', () => {
  it('keeps shape, paths and codes and replaces every sentence', () => {
    expect(toPublicErrors(SECRET, 'P')).toBe('P');
    expect(toPublicErrors([SECRET, SECRET], 'P')).toEqual(['P', 'P']);
    expect(toPublicErrors([{ path: ['a', 0], code: 'too_small', message: SECRET }], 'P')).toEqual([
      { path: ['a', 0], code: 'too_small', message: 'P' },
    ]);
    expect(toPublicErrors({ field: 'a', message: SECRET }, 'P')).toEqual({ field: 'a', message: 'P' });
    expect(toPublicErrors(undefined, 'P')).toBeUndefined();
  });

  it('does not send an object it does not understand', () => {
    const validationError = { property: 'email', value: 'user@example.com', constraints: { isEmail: SECRET } };
    expect(toPublicErrors([validationError], 'P')).toEqual([{ message: 'P' }]);
    expect(toPublicErrors({ formErrors: [], fieldErrors: { email: [SECRET] } }, 'P')).toEqual({ message: 'P' });
  });

  it('replaces the sentences Zod nests inside a union or a record key', () => {
    const schema = z.object({
      union: z.union([z.string(SECRET), z.object({ a: z.number(SECRET) })]),
      record: z.record(z.string().regex(/^x/, SECRET), z.number()),
    });
    const issues = schema.safeParse({ union: { a: 'b' }, record: { b: 1 } }).error?.issues;
    expect(JSON.stringify(issues).split('req_9f3').length - 1).toBe(3);
    const shown = toPublicErrors(issues, 'P');
    expect(JSON.stringify(shown)).not.toContain('req_9f3');
    expect(shown).toMatchObject([
      {
        code: 'invalid_union',
        path: ['union'],
        message: 'P',
        errors: [[{ path: [], message: 'P' }], [{ path: ['a'], message: 'P' }]],
      },
      { code: 'invalid_key', path: ['record', 'b'], message: 'P', issues: [{ code: 'invalid_format', message: 'P' }] },
    ]);
  });
});

describe('AnyExceptionFilter exits (T16)', () => {
  const originalSwitch = SysEnv.I18N_EXCEPTION_ENABLED;
  afterEach(() => {
    SysEnv.I18N_EXCEPTION_ENABLED = originalSwitch;
  });

  /** What a synced modx service does with the request, reduced to the static catalog. */
  function staticService(translate = mock((_: Parameters<II18nService['translateErrorMessage']>[0]) => {})) {
    const en: Record<string, string> = {
      'errors.http.404': 'The requested resource was not found.',
      'errors.http.400': "This request couldn't be processed.",
      'errors.0x0405GN99': 'Internal server error',
    };
    const service: II18nService = {
      publicMessagePolicy: policy,
      supportsStaticOnly: true,
      getMessagesByLocale: async () => ({}),
      translateErrorMessage: async (request) => {
        translate(request);
        return (
          en[request.key] ?? (request.sourceLocale ? en[request.fallbackKey ?? ''] : undefined) ?? request.sourceMessage
        );
      },
    };
    return { service, translate };
  }

  const appWith = (service: II18nService | undefined) =>
    ({ get: (token: unknown) => (token === 'I18nService' ? service : undefined) }) as never;

  async function http(filter: AnyExceptionFilter, error: unknown) {
    let status = 0;
    let body: Record<string, unknown> = {};
    const response = {
      headersSent: false,
      status: (code: number) => {
        status = code;
        return { json: (value: Record<string, unknown>) => (body = value) };
      },
    };
    const request = { headers: { 'x-locale': 'en' }, method: 'GET', url: '/api/things/42?token=t' };
    await filter.catch(error, new ExecutionContextHost([request, response]));
    return { status, body };
  }

  async function graphql(filter: AnyExceptionFilter, error: unknown) {
    const host = new ExecutionContextHost([
      null,
      {},
      { req: { headers: { 'x-locale': 'en' }, method: 'POST', url: '/graphql?token=t' } },
      {},
    ]);
    host.setType('graphql');
    const thrown = await Promise.resolve(filter.catch(error, host) as Promise<unknown>).catch((e: unknown) => e);
    return thrown as GraphQLError;
  }

  for (const enabled of [true, false]) {
    it(`shows the status sentence in the user's language and keeps the wire contract, switch ${enabled ? 'on' : 'off'}`, async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = enabled;
      const { service, translate } = staticService();
      const filter = new AnyExceptionFilter(appWith(service));

      const error = new NotFoundException(`Thread ${SECRET} not found`);
      const viaHttp = await http(filter, error);
      expect(viaHttp.status).toBe(404);
      expect(viaHttp.body).toMatchObject({
        code: '0x0103',
        message: 'The requested resource was not found.',
        errors: 'The requested resource was not found.',
      });
      const viaGraphql = await graphql(filter, error);
      expect(viaGraphql.message).toBe('The requested resource was not found.');
      expect(viaGraphql.extensions).toEqual({
        code: '0x0103',
        httpStatus: 404,
        userMessage: 'The requested resource was not found.',
        errors: 'The requested resource was not found.',
      });
      expect(translate.mock.calls.map(([request]) => request.staticOnly)).toEqual(
        enabled ? [undefined, undefined] : [true, true],
      );

      const unknown = await http(filter, new Error(SECRET));
      expect(unknown).toEqual({ status: 500, body: { statusCode: 500, message: 'Internal server error' } });
      expect(JSON.stringify([viaHttp.body, viaGraphql.extensions, unknown.body])).not.toContain('req_9f3');
    });

    it(`keeps a listed sentence and a verbatim one word for word, switch ${enabled ? 'on' : 'off'}`, async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = enabled;
      const { service, translate } = staticService();
      const filter = new AnyExceptionFilter(appWith(service));
      expect((await http(filter, new NotFoundException('Event not found'))).body.message).toBe('Event not found');
      translate.mockClear();
      const verbatim = await http(filter, new BadRequestException('LIMIT_REACHED: already have 3'));
      expect(verbatim.body).toMatchObject({
        message: 'LIMIT_REACHED: already have 3',
        errors: 'LIMIT_REACHED: already have 3',
      });
      expect(translate).not.toHaveBeenCalled();
    });
  }

  it('with the switch off, does not call a service that never said it honours staticOnly', async () => {
    SysEnv.I18N_EXCEPTION_ENABLED = false;
    const translateErrorMessage = mock(async () => 'called the model');
    const filter = new AnyExceptionFilter(appWith({ getMessagesByLocale: async () => ({}), translateErrorMessage }));
    expect((await http(filter, new NotFoundException(SECRET))).body.message).toBe('请求的内容不存在');
    expect(translateErrorMessage).not.toHaveBeenCalled();
  });

  it("asks not to cache a preset standing in for another code, but still caches an error's own sentence", async () => {
    SysEnv.I18N_EXCEPTION_ENABLED = true;
    const { service, translate } = staticService();
    const filter = new AnyExceptionFilter(appWith(service));
    const config = { errorCode: '0x0305', oopsCode: 'MG30015' } as const;
    await http(filter, new Oops({ ...config, userMessage: ' ' }));
    await http(filter, new Oops({ ...config, userMessage: '设备不在线' }));
    expect(translate.mock.calls.map(([request]) => [request.key, request.cacheableByCode])).toEqual([
      ['errors.0x0305MG30015', false],
      ['errors.0x0305MG30015', undefined],
    ]);
    expect(JSON.stringify(translate.mock.calls)).not.toContain('req_9f3');
  });

  it('logs the replaced texts with the route, without the query string', async () => {
    const lines: string[] = [];
    await configure({
      reset: true,
      sinks: { memory: (record) => lines.push(record.message.map(String).join('')) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: [] },
        { category: [], sinks: ['memory'], lowestLevel: 'debug' },
      ],
    });
    try {
      await http(new AnyExceptionFilter(), new BadRequestException(SECRET));
      await http(
        new AnyExceptionFilter(),
        new BadRequestException(['name must be a string', 'age must be an integer']),
      );
      await http(new AnyExceptionFilter(), z.object({ items: z.array(z.number()) }).safeParse({ items: ['x'] }).error);
      await http(
        new AnyExceptionFilter(),
        new BadRequestException(Array.from({ length: 12 }, (_, i) => `bad field ${i}.`)),
      );
      await http(new AnyExceptionFilter(), Oops.Validation('for the user', 'oops text'));
      await http(
        new AnyExceptionFilter(),
        new Oops({
          errorCode: '0x0101',
          oopsCode: 'T422',
          userMessage: 'for the user',
          internalDetails: 'http 422 oops text',
        }),
      );
      await http(new AnyExceptionFilter(), Oops.Panic.Database('panic text'));
      await http(new AnyExceptionFilter(), new Error('unknown text'));
      await graphql(new AnyExceptionFilter(), Oops.Validation('for the user', 'graphql oops text'));
      await graphql(
        new AnyExceptionFilter(),
        new Oops({
          errorCode: '0x0101',
          oopsCode: 'G422',
          userMessage: 'for the user',
          internalDetails: 'graphql 422 oops text',
        }),
      );
      await graphql(new AnyExceptionFilter(), Oops.Panic.Database('graphql panic text'));
      await graphql(new AnyExceptionFilter(), new Error('graphql unknown text'));
      const gift = z.object({ gift: z.union([z.string(), z.object({ amount: z.number('amount is required') })]) });
      await http(new AnyExceptionFilter(), gift.safeParse({ gift: {} }).error);
      // N1: a union with >10 nested issues must not evict a sibling top-level field from the 10-item cap
      const wideUnion = z.object({
        gift: z.union([
          z.object({ a1: z.string(), a2: z.string(), a3: z.string(), a4: z.string() }),
          z.object({ b1: z.string(), b2: z.string(), b3: z.string(), b4: z.string() }),
          z.object({ c1: z.string(), c2: z.string(), c3: z.string(), c4: z.string() }),
        ]),
        name: z.string('name is required'),
      });
      await http(new AnyExceptionFilter(), wideUnion.safeParse({ gift: {}, name: 123 }).error);
      // N3: record key errors use `issues` instead of `errors`
      const recordSchema = z.object({
        record: z.record(z.string().regex(/^x/, 'key must start with x'), z.number()),
      });
      await http(new AnyExceptionFilter(), recordSchema.safeParse({ record: { bad: 1 } }).error);
      // N2: ValidationError logs `property` name (not value); generic object logs keys; flattenError logs `fieldErrors` keys
      await http(new AnyExceptionFilter(), new BadRequestException([{ property: 'email', value: 'user@example.com' }]));
      await http(new AnyExceptionFilter(), new BadRequestException([{ foo: 'secret-val', bar: 2 }]));
      const flat = z.flattenError(
        z
          .object({
            email: z.string(),
            age: z.number({ error: 'AGE_ERR_SENTINEL_7a2c' }),
          })
          .safeParse({ email: 1, age: 'bad-age-val' }).error!,
      );
      expect(JSON.stringify(flat)).toContain('AGE_ERR_SENTINEL_7a2c');
      await http(new AnyExceptionFilter(), new BadRequestException({ message: flat }));
    } finally {
      await resetLogTape();
    }
    const line = lines.find((entry) => entry.includes('BadRequestException(400)'));
    expect(line).toContain(SECRET);
    expect(line).toContain('route=/api/things/42');
    expect(line).not.toContain('token=t');
    for (const text of ['oops text', 'http 422 oops text', 'panic text', 'unknown text']) {
      expect(lines.find((entry) => entry.includes(text))).toContain('route=/api/things/42');
    }
    for (const text of ['graphql oops text', 'graphql 422 oops text', 'graphql panic text', 'graphql unknown text']) {
      expect(lines.find((entry) => entry.includes(text))).toContain('route=/graphql');
    }
    expect(lines.join('')).not.toContain('token=t');
    const long = lines.find((entry) => entry.includes('bad field 9.'));
    expect(long).toContain('(+2)');
    expect(long).not.toContain('bad field 10.');
    // Which field failed is no longer in the response, so it has to be here
    expect(lines.some((entry) => entry.includes('name must be a string; age must be an integer'))).toBe(true);
    expect(lines.some((entry) => entry.includes('items.0: Invalid input'))).toBe(true);
    expect(lines.some((entry) => entry.includes('gift.amount: amount is required'))).toBe(true);
    const wideLine = lines.find((entry) => entry.includes('name: name is required'));
    expect(wideLine).toBeDefined();
    expect(wideLine).toContain('gift:');
    expect(wideLine).toContain('(+4)');
    expect(lines.some((entry) => entry.includes('record.bad: key must start with x'))).toBe(true);
    expect(lines.some((entry) => entry.includes('property=email'))).toBe(true);
    expect(lines.some((entry) => entry.includes('{foo, bar}'))).toBe(true);
    expect(lines.some((entry) => entry.includes('fieldErrors=[email, age]'))).toBe(true);
    expect(lines.join('')).not.toContain('user@example.com');
    expect(lines.join('')).not.toContain('secret-val');
    expect(lines.join('')).not.toContain('AGE_ERR_SENTINEL_7a2c');
  });

  it('does not leak framework text without any translation service', async () => {
    const { body } = await http(new AnyExceptionFilter(), new BadRequestException([`${SECRET} must be an email`]));
    expect(body.errors).toEqual(['无法处理这个请求，请检查后重试']);
    expect(JSON.stringify(body)).not.toContain('req_9f3');
  });
});

describe('@VerbatimErrors in a real Nest application', () => {
  @Controller()
  class DeviceController {
    @Get('device')
    @VerbatimErrors()
    device() {
      throw new BadRequestException('BATCH_GAP_1,3');
    }

    @Get('device-parse')
    @VerbatimErrors()
    deviceParse() {
      z.object({ batch: z.number('BATCH_MISSING') }).parse({});
    }

    @Get('user')
    user() {
      throw new BadRequestException('BATCH_GAP_1,3');
    }
  }

  @Module({ controllers: [DeviceController] })
  class DeviceModule {}

  it('sends machine codes as thrown on the marked route only', async () => {
    const app = await NestFactory.create(DeviceModule, { logger: false });
    app.useGlobalFilters(new AnyExceptionFilter(app));
    await app.listen(0, '127.0.0.1');
    try {
      const base = await app.getUrl();
      const device = (await (await fetch(`${base}/device`)).json()) as Record<string, unknown>;
      expect(device).toMatchObject({ code: '0x0101', message: 'BATCH_GAP_1,3', errors: 'BATCH_GAP_1,3' });
      const parse = (await (await fetch(`${base}/device-parse`)).json()) as Record<string, unknown>;
      expect(parse).toMatchObject({
        message: 'Invalid parameters',
        errors: [{ path: ['batch'], message: 'BATCH_MISSING' }],
      });
      const user = (await (await fetch(`${base}/user`)).json()) as Record<string, unknown>;
      expect(user).toMatchObject({ code: '0x0101', message: '无法处理这个请求，请检查后重试' });
      expect(JSON.stringify(user)).not.toContain('BATCH_GAP');
    } finally {
      await app.close();
    }
  });
});
