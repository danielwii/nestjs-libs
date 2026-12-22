import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Module,
  NotFoundException,
  UnauthorizedException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef, NestFactory } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { ThrottlerException } from '@nestjs/throttler';

import { AbstractEnvironmentVariables, AppConfigure, SysEnv } from '@app/env';
import * as i18nContract from '@app/nest/common/i18n.interface';
import {
  errorTranslationRequestSchema,
  isCodeCacheableErrorKey,
  UNKNOWN_ERROR_I18N_KEY,
} from '@app/nest/common/i18n.interface';
import { flushSentry } from '@app/nest/sentry/sentry-runtime';
import { startSentryTestReceiver } from '@app/nest/sentry/sentry-test-receiver.fixture';
import { RequestContext } from '@app/nest/trace/request-context';
import { devFormatter } from '@app/utils/log-formatter';

import {
  AnyExceptionFilter,
  clientAddr,
  toErrorDescriptor,
  UNKNOWN_ERROR_PUBLIC_MESSAGE,
} from './any-exception.filter';
import { ErrorCodes } from './error-codes';
import { Oops } from './oops';
import { OopsError } from './oops-error';

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { status as GrpcStatus } from '@grpc/grpc-js';
import { configure, getConsoleSink, reset as resetLogTape } from '@logtape/logtape';
import * as Sentry from '@sentry/bun';
import { afterEach, describe, expect, it, mock } from 'bun:test';
import { GraphQLError } from 'graphql';
import { lastValueFrom, throwError } from 'rxjs';
import { ZodError } from 'zod';

import type { II18nService } from '@app/nest/common/i18n.interface';
import type { ArgumentsHost } from '@nestjs/common';
import type { Observable } from 'rxjs';

// ==================== Test Helpers ====================

const ORIGINAL_I18N_EXCEPTION_ENABLED = SysEnv.I18N_EXCEPTION_ENABLED;

afterEach(() => {
  SysEnv.I18N_EXCEPTION_ENABLED = ORIGINAL_I18N_EXCEPTION_ENABLED;
});

function createMockResponse(overrides?: { headersSent?: boolean; throwOnWrite?: boolean; endThrows?: boolean }) {
  const res: Record<string, unknown> = { headersSent: overrides?.headersSent ?? false };
  res.status = mock((code: number) => {
    if (overrides?.throwOnWrite) {
      throw new Error('Cannot set headers after they are sent to the client');
    }
    (res as { _statusCode: number })._statusCode = code;
    return res;
  });
  res.json = mock((body: unknown) => {
    if (overrides?.throwOnWrite) {
      throw new Error('Cannot set headers after they are sent to the client');
    }
    (res as { _body: unknown })._body = body;
    return res;
  });
  res.end = mock(() => {
    if (overrides?.endThrows) {
      throw new Error('response.end() failed too');
    }
    return res;
  });
  return res as {
    status: ReturnType<typeof mock>;
    json: ReturnType<typeof mock>;
    end: ReturnType<typeof mock>;
    headersSent: boolean;
    _statusCode: number;
    _body: unknown;
  };
}

function createMockRequest(
  overrides?: Partial<{
    ip: string;
    uid: string;
    preferredLocale: string;
    headers: Record<string, string>;
    path: string;
  }>,
) {
  return {
    ip: overrides?.ip ?? '127.0.0.1',
    user: { uid: overrides?.uid ?? 'test-user', preferredLocale: overrides?.preferredLocale },
    headers: overrides?.headers ?? {},
    path: overrides?.path ?? '/test',
  };
}

function createHttpHost(overrides?: {
  request?: ReturnType<typeof createMockRequest>;
  response?: ReturnType<typeof createMockResponse>;
}) {
  const response = overrides?.response ?? createMockResponse();
  const request = overrides?.request ?? createMockRequest();

  const host = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    switchToWs: () => ({ getClient: () => ({}) }),
    getType: () => 'http',
  } as unknown as ArgumentsHost;

  return { host, response, request };
}

function createGraphqlHost(overrides?: { request?: ReturnType<typeof createMockRequest> }) {
  const request = overrides?.request ?? createMockRequest();

  // GraphQL: getResponse() 返回空对象（无 status 方法）
  const host = {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => ({}) }),
    switchToWs: () => ({ getClient: () => ({}) }),
    getType: () => 'graphql',
  } as unknown as ArgumentsHost;

  return { host, request };
}

function getResponseBody(response: ReturnType<typeof createMockResponse>) {
  return response._body as { success: boolean; code?: string; message?: string; errors?: unknown };
}

function createStrictI18nApp(service: II18nService) {
  return {
    get: mock((token: unknown) => {
      if (token === ModuleRef) {
        return undefined;
      }
      if (token === 'I18nService') {
        return service;
      }
      throw new Error(`Unexpected DI token requested: ${String(token)}`);
    }),
  };
}

function createI18nFilter() {
  SysEnv.I18N_EXCEPTION_ENABLED = true;
  const translateErrorMessage = mock((options: { sourceMessage: string }) => Promise.resolve(options.sourceMessage));
  const app = createStrictI18nApp({
    getMessagesByLocale: async () => ({}),
    translateErrorMessage,
  });
  return { filter: new AnyExceptionFilter(app as never), translateErrorMessage };
}

// ==================== Tests ====================

describe('AnyExceptionFilter', () => {
  const filter = new AnyExceptionFilter();

  // ==================== HTTP: OopsError ====================

  describe('HTTP: OopsError', () => {
    it('Oops 422 → warning 级别 + 422 响应', async () => {
      const { host, response } = createHttpHost();
      const exception = new Oops({
        errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
        oopsCode: 'GN01',
        userMessage: '参数不合法',
      });

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(422);
      const body = getResponseBody(response);
      expect(body.success).toBe(false);
      expect(body.code).toContain('GN01');
      expect(body.message).toBe('参数不合法');
    });

    it('Oops.Block 403 → Block warning + 403 响应', async () => {
      const { host, response } = createHttpHost();
      const exception = Oops.Block.Forbidden('admin');

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(403);
      const body = getResponseBody(response);
      expect(body.success).toBe(false);
      expect(body.code).toContain('GN05');
    });

    it('Oops.Block 401 → 401 响应', async () => {
      const { host, response } = createHttpHost();
      const exception = Oops.Block.Unauthorized('token expired');

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(401);
      const body = getResponseBody(response);
      expect(body.success).toBe(false);
    });

    it('Oops.Block 429 → 429 响应', async () => {
      const { host, response } = createHttpHost();
      const exception = Oops.Block.RateLimited('API');

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(429);
    });

    it('Oops.Panic 500 → error 级别 + 500 响应', async () => {
      const { host, response } = createHttpHost();
      const exception = Oops.Panic.Database('insert');

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(500);
      const body = getResponseBody(response);
      expect(body.success).toBe(false);
    });
  });

  describe('Oops observability routing', () => {
    it('does not send expected Oops or Block errors to Sentry', async () => {
      const scopedFilter = new AnyExceptionFilter();
      const captureExceptionBySentry = mock(() => undefined);
      Object.assign(scopedFilter as object, { captureExceptionBySentry });

      await scopedFilter.catch(
        new Oops({
          errorCode: ErrorCodes.BUSINESS_RULE_VIOLATION,
          oopsCode: 'TS05',
          userMessage: 'expected rejection',
        }),
        createHttpHost().host,
      );
      await scopedFilter.catch(Oops.Block.Unauthorized('expired token'), createHttpHost().host);

      expect(captureExceptionBySentry).not.toHaveBeenCalled();
    });

    it('sends HTTP and GraphQL Panic errors to Sentry exactly once per boundary event', async () => {
      const scopedFilter = new AnyExceptionFilter();
      const captureExceptionBySentry = mock(() => undefined);
      Object.assign(scopedFilter as object, { captureExceptionBySentry });

      const httpPanic = Oops.Panic.Database('http query');
      await scopedFilter.catch(httpPanic, createHttpHost().host);
      expect(captureExceptionBySentry).toHaveBeenCalledTimes(1);
      expect(captureExceptionBySentry).toHaveBeenLastCalledWith(httpPanic, expect.anything());

      const graphqlPanic = Oops.Panic.ExternalService('graphql provider');
      await expect(scopedFilter.catch(graphqlPanic, createGraphqlHost().host)).rejects.toBeInstanceOf(GraphQLError);
      expect(captureExceptionBySentry).toHaveBeenCalledTimes(2);
      expect(captureExceptionBySentry).toHaveBeenLastCalledWith(graphqlPanic, expect.anything());
    });
  });

  // ==================== HTTP: 非 OopsError 不走业务路径 ====================

  describe('HTTP: plain shape is not an OopsError', () => {
    it('凑齐字段的 plain object → 不按 422 业务路径处理', async () => {
      const { host, response } = createHttpHost();
      const exception = {
        httpStatus: 422,
        userMessage: 'hand-rolled',
        getCombinedCode: () => '0x0201LEGACY',
        getInternalDetails: () => 'internal',
      };

      await filter.catch(exception, host);

      // 契约：仅 instanceof OopsError 获得业务语义；手搓形状走兜底
      expect(response.status).toHaveBeenCalledWith(500);
    });
  });

  // ==================== HTTP: NestJS 内置异常 ====================

  describe('HTTP: NestJS 内置异常', () => {
    it('BadRequestException → 400 + CLIENT_INPUT_ERROR', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new BadRequestException('invalid field'), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_INPUT_ERROR);
    });

    it('UnauthorizedException → 401 + CLIENT_AUTH_REQUIRED', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new UnauthorizedException('not logged in'), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNAUTHORIZED);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_AUTH_REQUIRED);
    });

    it('NotFoundException → 404 + CLIENT_AUTH_REQUIRED', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new NotFoundException('resource not found'), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.NOT_FOUND);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_AUTH_REQUIRED);
    });

    it('ConflictException → 409 + BUSINESS_DATA_CONFLICT', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new ConflictException('duplicate'), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.CONFLICT);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.BUSINESS_DATA_CONFLICT);
    });

    it('ThrottlerException → 429 + CLIENT_RATE_LIMITED', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new ThrottlerException('too many requests'), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.TOO_MANY_REQUESTS);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_RATE_LIMITED);
    });

    it('UnprocessableEntityException + BUSINESS_RULE_VIOLATION cause → warning 级别', async () => {
      const { host, response } = createHttpHost();
      const exception = new UnprocessableEntityException('rule violated');
      (exception as unknown as { cause: string }).cause = ErrorCodes.BUSINESS_RULE_VIOLATION;

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.BUSINESS_RULE_VIOLATION);
    });

    it('UnprocessableEntityException + 无效 cause → SYSTEM_INTERNAL_ERROR', async () => {
      const { host, response } = createHttpHost();
      const exception = new UnprocessableEntityException('unknown issue');

      await filter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
    });

    it('HttpException 4xx → warning，CLIENT_INPUT_ERROR', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new HttpException('not acceptable', HttpStatus.NOT_ACCEPTABLE), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.NOT_ACCEPTABLE);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_INPUT_ERROR);
    });

    it('HttpException 5xx → error + SYSTEM_INTERNAL_ERROR', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new HttpException('gateway timeout', HttpStatus.GATEWAY_TIMEOUT), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.GATEWAY_TIMEOUT);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
    });
  });

  // ==================== HTTP: 第三方异常 ====================

  describe('HTTP: 第三方异常', () => {
    it('ZodError → 400 + VALIDATION_FAILED + issues', async () => {
      const { host, response } = createHttpHost();
      const zodError = new ZodError([
        { code: 'invalid_type', expected: 'string', path: ['name'], message: 'Expected string' } as never,
      ]);

      await filter.catch(zodError, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.BAD_REQUEST);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.CLIENT_VALIDATION_FAILED);
      expect(body.errors).toEqual([expect.objectContaining({ path: expect.any(Array), message: body.message })]);
    });

    it('PrismaKnownRequestError（有 clientVersion）→ 422 + DATABASE_ERROR', async () => {
      const { host, response } = createHttpHost();
      const prismaError = Object.assign(new Error('Unique constraint'), {
        code: 'P2002',
        clientVersion: '5.0.0',
        meta: { target: ['email'] },
      });

      await filter.catch(prismaError, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.SYSTEM_DATABASE_ERROR);
    });

    it('PrismaKnownRequestError（有构造函数名）→ 422 + DATABASE_ERROR', async () => {
      const { host, response } = createHttpHost();

      class PrismaClientKnownRequestError extends Error {
        code = 'P2002';
      }
      const prismaError = new PrismaClientKnownRequestError('Unique constraint');

      await filter.catch(prismaError, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.SYSTEM_DATABASE_ERROR);
    });

    it('非 Prisma 错误（code 以 P 开头但无 clientVersion）→ 不走 Prisma 路径', async () => {
      const { host, response } = createHttpHost();
      const fakeError = Object.assign(new Error('not prisma'), { code: 'P9999' });

      await filter.catch(fakeError, host);

      // 走到兜底 500，不是 422 DATABASE_ERROR
      expect(response.status).toHaveBeenCalledWith(500);
    });

    it('FetchError → 422 + EXTERNAL_SERVICE_ERROR', async () => {
      const { host, response } = createHttpHost();
      const fetchError = new Error('connection refused');
      fetchError.name = 'FetchError';

      await filter.catch(fetchError, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.UNPROCESSABLE_ENTITY);
      const body = getResponseBody(response);
      expect(body.code).toBe(ErrorCodes.EXTERNAL_SERVICE_ERROR);
    });
  });

  // ==================== HTTP: 兜底 ====================

  describe('HTTP: 兜底', () => {
    it('unknown Error → 500', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new Error('something broke'), host);

      expect(response.status).toHaveBeenCalledWith(500);
    });

    it('unknown Error 不把原始报文回给客户端', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(new TypeError("Cannot read properties of undefined (reading 'trim')"), host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
      expect(response._body).toEqual({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Internal server error',
      });
    });

    it('unknown Error 即使伪造 status 也仍为 500 + Sentry', async () => {
      const scopedFilter = new AnyExceptionFilter();
      const captureExceptionBySentry = mock(() => undefined);
      Object.assign(scopedFilter as object, { captureExceptionBySentry });
      const { host, response } = createHttpHost();
      const exception = Object.assign(new Error('forged status'), { status: HttpStatus.UNAUTHORIZED });

      await scopedFilter.catch(exception, host);

      expect(response.status).toHaveBeenCalledWith(HttpStatus.INTERNAL_SERVER_ERROR);
      expect(response._body).toEqual({
        statusCode: HttpStatus.INTERNAL_SERVER_ERROR,
        message: 'Internal server error',
      });
      expect(captureExceptionBySentry).toHaveBeenCalledTimes(1);
      expect(captureExceptionBySentry).toHaveBeenCalledWith(exception, host);
    });

    it('非 Error 对象（string）→ 500', async () => {
      const { host, response } = createHttpHost();

      await filter.catch('raw string error', host);

      expect(response.status).toHaveBeenCalledWith(500);
    });

    it('null → 500', async () => {
      const { host, response } = createHttpHost();

      await filter.catch(null, host);

      expect(response.status).toHaveBeenCalledWith(500);
    });
  });

  // ==================== HTTP: 响应已提交（headersSent）====================
  //
  // 事故背景：客户端 socket 在响应中途超时/断开 → Bun 的 HTTP 层在响应过程中抛错
  // （例如 `TypeError (kRequest)`）→ Nest 把这次抛错也路由给过滤器 → 过滤器的 HTTP
  // 分支无条件 response.status().json() → `Cannot set headers after they are sent`。
  // 因为 Nest 的 ExceptionsHandler.invokeCustomFilters 调用自定义过滤器**不 await**，
  // 这个 async 方法里漏出的 reject 变成 floating promise 的 unhandledRejection ——
  // libs/lifecycle.ts 的处理器在 EXIT_ON_ERROR 下 process.exit(2)，一次客户端超时
  // 就能打挂整个进程。这组用例锁住：headersSent 时不再重复写入，且过滤器永远 resolve。
  describe('HTTP: 响应已提交（headersSent）', () => {
    it('M1 未知 Error + 已提交响应 → resolve，不重复写入，end 被调用', async () => {
      const response = createMockResponse({ headersSent: true, throwOnWrite: true });
      const { host } = createHttpHost({ response });

      await filter.catch(new Error('client disconnected mid-response'), host);

      expect(response.json).not.toHaveBeenCalled();
      expect(response.end).toHaveBeenCalled();
    });

    it('M2 BadRequestException（toErrorDescriptor 分支）+ 已提交响应 → resolve，不重复写入', async () => {
      const response = createMockResponse({ headersSent: true, throwOnWrite: true });
      const { host } = createHttpHost({ response });

      await filter.catch(new BadRequestException('invalid field'), host);

      expect(response.json).not.toHaveBeenCalled();
      expect(response.end).toHaveBeenCalled();
    });

    it('M3 Oops.Panic（handleOopsError，含 await 翻译）+ 已提交响应 → resolve，不重复写入', async () => {
      const response = createMockResponse({ headersSent: true, throwOnWrite: true });
      const { host } = createHttpHost({ response });

      await filter.catch(Oops.Panic.Database('insert'), host);

      expect(response.json).not.toHaveBeenCalled();
      expect(response.end).toHaveBeenCalled();
    });

    it('M4 未提交响应时三条路径 status/body 与之前完全一致，且不调用 end', async () => {
      const cases: Array<[unknown, number]> = [
        [new Error('boom'), 500],
        [new BadRequestException('bad'), HttpStatus.BAD_REQUEST],
        [Oops.Panic.Database('insert'), 500],
      ];

      for (const [exception, expectedStatus] of cases) {
        const { host, response } = createHttpHost();
        await filter.catch(exception, host);
        expect(response.status).toHaveBeenCalledWith(expectedStatus);
        expect(response.json).toHaveBeenCalled();
        expect(response.end).not.toHaveBeenCalled();
      }
    });

    it('M5 已提交响应且 response.end() 本身也抛 → 仍 resolve，不向上抛', async () => {
      const response = createMockResponse({ headersSent: true, throwOnWrite: true, endThrows: true });
      const { host } = createHttpHost({ response });

      await filter.catch(new Error('boom'), host);

      expect(response.end).toHaveBeenCalled();
    });

    it('M7 未提交响应但 json() 本身抛（如序列化失败）→ 仍 resolve，不向上抛', async () => {
      const response = createMockResponse({ headersSent: false, throwOnWrite: true });
      const { host } = createHttpHost({ response });
      await expect(filter.catch(new Error('boom'), host)).resolves.toBeUndefined();
      expect(response.end).not.toHaveBeenCalled();
    });

    it('M6 GraphQL 分支不受影响：异常仍然原样 throw GraphQLError（不被 HTTP 的兜底吞掉）', async () => {
      const { host } = createGraphqlHost();

      await expect(filter.catch(new Error('unexpected graphql error'), host)).rejects.toBeInstanceOf(GraphQLError);
      await expect(filter.catch(Oops.Panic.ExternalService('provider'), host)).rejects.toBeInstanceOf(GraphQLError);
    });
  });

  // ==================== GraphQL ====================

  describe('GraphQL', () => {
    it('OopsError → throw GraphQLError + extensions', async () => {
      const { host } = createGraphqlHost();
      const exception = new Oops({
        errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
        oopsCode: 'GN01',
        userMessage: '参数不合法',
      });

      await expect(filter.catch(exception, host)).rejects.toThrow();

      try {
        await filter.catch(exception, host);
      } catch (e: unknown) {
        const gqlError = e as { message: string; extensions: Record<string, unknown> };
        expect(gqlError.message).toBe('参数不合法');
        expect(gqlError.extensions.code).toContain('GN01');
        expect(gqlError.extensions.httpStatus).toBe(422);
      }
    });

    it('OopsError extensions 包含 errorCode', async () => {
      const { host } = createGraphqlHost();
      const exception = Oops.Validation('test');

      try {
        await filter.catch(exception, host);
      } catch (e: unknown) {
        const gqlError = e as { extensions: Record<string, unknown> };
        expect(gqlError.extensions.errorCode).toBeDefined();
      }
    });

    it('plain shape → GraphQL 兜底 500，不带业务 code', async () => {
      const { host } = createGraphqlHost();
      const exception = {
        httpStatus: 422,
        userMessage: 'hand-rolled graphql',
        getCombinedCode: () => '0x0201LEGACY',
        getInternalDetails: () => 'detail',
      };

      try {
        await filter.catch(exception, host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
        expect(gqlError.extensions.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
      }
    });

    it('UnauthorizedException → GraphQLError + extensions.httpStatus=401 (iOS auto-logout 依赖)', async () => {
      const { host } = createGraphqlHost();
      const exception = new UnauthorizedException('not authed');

      try {
        await filter.catch(exception, host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.UNAUTHORIZED);
        expect(gqlError.extensions.code).toBe(ErrorCodes.CLIENT_AUTH_REQUIRED);
        expect(gqlError.message).toBe('认证失败，请重新登录');
      }
    });

    it('BadRequestException → GraphQLError + extensions.httpStatus=400', async () => {
      const { host } = createGraphqlHost();
      const exception = new BadRequestException('invalid field');

      try {
        await filter.catch(exception, host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.BAD_REQUEST);
        expect(gqlError.extensions.code).toBe(ErrorCodes.CLIENT_INPUT_ERROR);
      }
    });

    it('ZodError → GraphQLError + extensions.httpStatus=400 + errors', async () => {
      const { host } = createGraphqlHost();
      const zodError = new ZodError([
        { code: 'invalid_type', expected: 'string', path: ['name'], message: 'Expected string' } as never,
      ]);

      try {
        await filter.catch(zodError, host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.BAD_REQUEST);
        expect(gqlError.extensions.code).toBe(ErrorCodes.CLIENT_VALIDATION_FAILED);
        expect(gqlError.extensions.errors).toEqual([
          expect.objectContaining({ path: expect.any(Array), message: gqlError.message }),
        ]);
      }
    });

    it('ThrottlerException → GraphQLError + extensions.httpStatus=429', async () => {
      const { host } = createGraphqlHost();

      try {
        await filter.catch(new ThrottlerException('rate limited'), host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.TOO_MANY_REQUESTS);
        expect(gqlError.extensions.code).toBe(ErrorCodes.CLIENT_RATE_LIMITED);
      }
    });

    it('未识别异常 → GraphQLError + extensions.httpStatus=500 + userMessage (兜底)', async () => {
      const { host } = createGraphqlHost();
      const exception = new Error('unexpected graphql error');

      try {
        await filter.catch(exception, host);
        expect.unreachable('should have thrown');
      } catch (e) {
        expect(e).toBeInstanceOf(GraphQLError);
        const gqlError = e as GraphQLError;
        expect(gqlError.extensions.httpStatus).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
        expect(gqlError.extensions.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
        expect(gqlError.extensions.userMessage).toBe('Internal server error');
        expect(gqlError.message).toBe('Internal server error');
      }
    });
  });

  // ==================== i18n 翻译降级 ====================

  describe('i18n 翻译', () => {
    it('HTTP 普通请求头和 GraphQL Fetch Headers 以同一错误键及用户语言查询文案', async () => {
      const previous = SysEnv.I18N_EXCEPTION_ENABLED;
      SysEnv.I18N_EXCEPTION_ENABLED = true;
      try {
        const exception = Oops.Panic.Database('internal operation');
        const message = 'The system is busy. Please try again later.';
        const translateErrorMessage = mock(async (input: Parameters<II18nService['translateErrorMessage']>[0]) =>
          input.targetLanguage === 'en' ? message : input.sourceMessage,
        );
        const service: II18nService = {
          getMessagesByLocale: async () => ({}),
          translateErrorMessage,
        };
        const localized = new AnyExceptionFilter(createStrictI18nApp(service) as never);
        const request = createMockRequest({ headers: { 'x-locale': 'en' } });
        const http = createHttpHost({ request });
        await localized.catch(exception, http.host);
        expect(getResponseBody(http.response)).toMatchObject({ code: exception.getCombinedCode(), message });
        const gql = new ExecutionContextHost([
          null,
          {},
          {
            request: new Request('https://example.test/graphql', {
              headers: { 'X-Locale': 'en' },
            }),
          },
          {},
        ]);
        gql.setType('graphql');
        await expect(localized.catch(exception, gql)).rejects.toMatchObject({
          message,
          extensions: { code: exception.getCombinedCode(), userMessage: message },
        });
        expect(translateErrorMessage).toHaveBeenCalledTimes(2);
        for (const args of translateErrorMessage.mock.calls) {
          expect(args).toEqual([
            {
              key: 'errors.0x0401GN09',
              sourceMessage: '系统繁忙，请稍后重试',
              targetLanguage: 'en',
              fallbackKey: 'errors.0x0401',
            },
          ]);
        }
      } finally {
        SysEnv.I18N_EXCEPTION_ENABLED = previous;
      }
    });

    const expectExactUnknown500Http = (
      response: ReturnType<typeof createMockResponse>,
      expectedMessage: string,
    ) => {
      expect(response._statusCode).toBe(500);
      expect(response.status).toHaveBeenCalledWith(500);
      expect(response._body).toEqual({
        statusCode: 500,
        message: expectedMessage,
      });
    };

    const expectExactUnknown500Graphql = async (promise: Promise<unknown>, expectedMessage: string) => {
      try {
        await promise;
        expect.unreachable('expected GraphQLError to be thrown');
      } catch (caught: unknown) {
        expect(caught).toBeInstanceOf(GraphQLError);
        const gqlErr = caught as GraphQLError;
        expect(gqlErr.message).toBe(expectedMessage);
        expect(gqlErr.extensions).toEqual({
          code: '0x0405',
          httpStatus: 500,
          userMessage: expectedMessage,
        });
      }
    };

    it('T2: 未知 500（HTTP / GraphQL）僅送固定翻譯鍵與兜底文案，失敗、空值或關閉開關皆回退安全文案且不改 wire 結構', async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = true;
      expect(UNKNOWN_ERROR_I18N_KEY).toBe('errors.0x0405GN99');
      expect(UNKNOWN_ERROR_PUBLIC_MESSAGE).toBe('Internal server error');

      const localizedFallback = '服务暂时不可用，请稍后重试';
      const translateErrorMessage = mock(
        async (_input: Parameters<II18nService['translateErrorMessage']>[0]) => localizedFallback,
      );
      const service: II18nService = {
        getMessagesByLocale: async () => ({}),
        translateErrorMessage,
      };
      const localized = new AnyExceptionFilter(createStrictI18nApp(service) as never);
      const secretError = new Error('secret db password leaked');

      const http = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'zh-Hans' } }) });
      await localized.catch(secretError, http.host);
      expectExactUnknown500Http(http.response, localizedFallback);

      const gql = new ExecutionContextHost([
        null,
        {},
        { request: new Request('https://example.test/graphql', { headers: { 'x-locale': 'zh-Hans' } }) },
        {},
      ]);
      gql.setType('graphql');
      await expectExactUnknown500Graphql(localized.catch(secretError, gql) as Promise<unknown>, localizedFallback);

      expect(translateErrorMessage).toHaveBeenCalledTimes(2);
      for (const args of translateErrorMessage.mock.calls) {
        expect(args).toEqual([
          {
            key: 'errors.0x0405GN99',
            sourceMessage: 'Internal server error',
            targetLanguage: 'zh-Hans',
            sourceLocale: 'en',
            fallbackKey: 'errors.http.5xx',
          },
        ]);
      }

      // 翻譯拋錯 / 回空字串 / 回純空白 → HTTP 與 GraphQL 均回退固定安全文案
      for (const badImpl of [
        async () => {
          throw new Error('translator down');
        },
        async () => '',
        async () => '   ',
      ]) {
        const broken = new AnyExceptionFilter(
          createStrictI18nApp({ getMessagesByLocale: async () => ({}), translateErrorMessage: badImpl }) as never,
        );
        const resHttp = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'zh-Hans' } }) });
        await broken.catch(secretError, resHttp.host);
        expectExactUnknown500Http(resHttp.response, 'Internal server error');

        const resGql = new ExecutionContextHost([
          null,
          {},
          { request: new Request('https://example.test/graphql', { headers: { 'x-locale': 'zh-Hans' } }) },
          {},
        ]);
        resGql.setType('graphql');
        await expectExactUnknown500Graphql(broken.catch(secretError, resGql) as Promise<unknown>, 'Internal server error');
      }

      // 關閉翻譯開關 → HTTP 與 GraphQL 均不呼叫翻譯並回退固定安全文案（未註冊服務情境見下方真實 Nest 容器測試）
      SysEnv.I18N_EXCEPTION_ENABLED = false;
      const disabledHttp = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'zh-Hans' } }) });
      await localized.catch(secretError, disabledHttp.host);
      expectExactUnknown500Http(disabledHttp.response, 'Internal server error');

      const disabledGql = new ExecutionContextHost([
        null,
        {},
        { request: new Request('https://example.test/graphql', { headers: { 'x-locale': 'zh-Hans' } }) },
        {},
      ]);
      disabledGql.setType('graphql');
      await expectExactUnknown500Graphql(
        localized.catch(secretError, disabledGql) as Promise<unknown>,
        'Internal server error',
      );
      expect(translateErrorMessage).toHaveBeenCalledTimes(2);
    });

    it('A1 真實 Nest 容器：開啟翻譯且未註冊 I18nService 時不退出程序並安全降級，已註冊時透過 ModuleRef 正常翻譯', async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = true;

      @Module({})
      class EmptyModule {}

      const emptyApp = await NestFactory.create(EmptyModule, { logger: false });
      try {
        const realFilter = new AnyExceptionFilter(emptyApp);
        const secretError = new Error('boom-missing-i18n');

        const http = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'zh-Hans' } }) });
        await realFilter.catch(secretError, http.host);
        expectExactUnknown500Http(http.response, 'Internal server error');

        const gql = new ExecutionContextHost([
          null,
          {},
          { request: new Request('https://example.test/graphql', { headers: { 'x-locale': 'zh-Hans' } }) },
          {},
        ]);
        gql.setType('graphql');
        await expectExactUnknown500Graphql(
          realFilter.catch(secretError, gql) as Promise<unknown>,
          'Internal server error',
        );

        const oopsHttp = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'en' } }) });
        await realFilter.catch(Oops.Panic.Database('db down'), oopsHttp.host);
        expect(getResponseBody(oopsHttp.response).message).toBe('系统繁忙，请稍后重试');
      } finally {
        await emptyApp.close();
      }

      const translateErrorMessage = mock(
        async (_input: Parameters<II18nService['translateErrorMessage']>[0]) => '服务暂时不可用（Nest DI）',
      );
      @Module({
        providers: [
          {
            provide: 'I18nService',
            useValue: { getMessagesByLocale: async () => ({}), translateErrorMessage },
          },
        ],
      })
      class WithI18nModule {}

      const wiredApp = await NestFactory.create(WithI18nModule, { logger: false });
      try {
        const wiredFilter = new AnyExceptionFilter(wiredApp);
        const http = createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'zh-Hans' } }) });
        await wiredFilter.catch(new Error('boom-with-i18n'), http.host);
        expectExactUnknown500Http(http.response, '服务暂时不可用（Nest DI）');

        const gql = new ExecutionContextHost([
          null,
          {},
          { request: new Request('https://example.test/graphql', { headers: { 'x-locale': 'zh-Hans' } }) },
          {},
        ]);
        gql.setType('graphql');
        await expectExactUnknown500Graphql(
          wiredFilter.catch(new Error('boom-with-i18n'), gql) as Promise<unknown>,
          '服务暂时不可用（Nest DI）',
        );
        expect(translateErrorMessage).toHaveBeenCalledTimes(2);
      } finally {
        await wiredApp.close();
      }
    });

    it('A2 空或純空白原文改用該類型的預設句查翻譯，4xx 不出現 Internal server error', async () => {
      const translateErrorMessage = mock(
        async (_input: Parameters<II18nService['translateErrorMessage']>[0]) => 'translated preset',
      );
      const localized = new AnyExceptionFilter(
        createStrictI18nApp({ getMessagesByLocale: async () => ({}), translateErrorMessage }) as never,
      );
      const request = () => createMockRequest({ headers: { 'x-locale': 'en' } });

      SysEnv.I18N_EXCEPTION_ENABLED = true;
      const http = createHttpHost({ request: request() });
      await localized.catch(Oops.Validation(''), http.host);
      expect(http.response._statusCode).toBe(400);
      expect(getResponseBody(http.response)).toMatchObject({ code: '0x0101GN01', message: 'translated preset' });
      await expect(
        localized.catch(Oops.Validation('   '), createGraphqlHost({ request: request() }).host),
      ).rejects.toMatchObject({ message: 'translated preset', extensions: { code: '0x0101GN01', httpStatus: 400 } });
      expect(translateErrorMessage.mock.calls[0]).toEqual([
        {
          key: 'errors.0x0101GN01',
          sourceMessage: '无法处理这个请求，请检查后重试',
          targetLanguage: 'en',
          sourceLocale: 'zh-Hans',
          fallbackKey: 'errors.0x0101',
          // The preset must not be stored as this code's own translation.
          cacheableByCode: false,
        },
      ]);

      SysEnv.I18N_EXCEPTION_ENABLED = false;
      const disabled = createHttpHost({ request: request() });
      await localized.catch(Oops.Validation(''), disabled.host);
      expect(getResponseBody(disabled.response).message).toBe('无法处理这个请求，请检查后重试');
      expect(translateErrorMessage).toHaveBeenCalledTimes(2);
    });

    it('N6 翻譯降級紀錄：非法請求、空白譯文與拋錯均同時記錄 key= 與 reason=', async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = true;
      const stderrLines: string[] = [];
      const origError = console.error;
      const origWarn = console.warn;
      const origLog = console.log;
      console.error = (...args: unknown[]) => stderrLines.push(args.map(String).join(' '));
      console.warn = (...args: unknown[]) => stderrLines.push(args.map(String).join(' '));
      console.log = (...args: unknown[]) => stderrLines.push(args.map(String).join(' '));
      await configure({
        reset: true,
        sinks: { console: getConsoleSink({ formatter: devFormatter }) },
        loggers: [
          { category: ['logtape', 'meta'], sinks: ['console'], lowestLevel: 'warning' },
          { category: [], sinks: ['console'], lowestLevel: 'debug' },
        ],
      });
      try {
        const emptyFilter = new AnyExceptionFilter(
          createStrictI18nApp({
            getMessagesByLocale: async () => ({}),
            translateErrorMessage: async () => '',
          }) as never,
        );
        await emptyFilter.catch(
          Oops.Validation(''),
          createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'en' } }) }).host,
        );
        await emptyFilter.catch(
          new Error('empty-translation'),
          createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'en' } }) }).host,
        );

        const throwFilter = new AnyExceptionFilter(
          createStrictI18nApp({
            getMessagesByLocale: async () => ({}),
            translateErrorMessage: async () => {
              throw new Error('translator down');
            },
          }) as never,
        );
        await throwFilter.catch(
          new Error('throw-translation'),
          createHttpHost({ request: createMockRequest({ headers: { 'x-locale': 'en' } }) }).host,
        );

        const joined = Bun.stripANSI(stderrLines.join('\n'));
        expect(joined).toContain('key=errors.0x0101GN01');
        expect(joined).toContain('key=errors.0x0405GN99');
        expect(joined).toContain('reason=empty');
        expect(joined).toContain('reason=translator down');
      } finally {
        console.error = origError;
        console.warn = origWarn;
        console.log = origLog;
        await resetLogTape();
      }
    });

    it('T3: isCodeCacheableErrorKey 封鎖 4 個共用碼且無公開 Set（含別名），filter 僅收緊不拒絕存量長碼', async () => {
      for (const [exportName, value] of Object.entries(i18nContract)) {
        expect(value instanceof Set, `unexpected Set export: ${exportName}`).toBe(false);
      }
      for (const banned of [
        'errors.0x0101GN01',
        'errors.0x0101GN02',
        'errors.0x0101VALIDATION_ERROR',
        'errors.0x0305AI04',
      ]) {
        expect(isCodeCacheableErrorKey(banned)).toBe(false);
      }
      for (const allowed of [
        'errors.0x0401GN09',
        'errors.0x0106DEVICE_NAME_TAKEN',
        'errors.0x0401READ_UNAVAILABLE',
        'errors.0x0405GN99',
      ]) {
        expect(isCodeCacheableErrorKey(allowed)).toBe(true);
      }

      expect(
        errorTranslationRequestSchema.safeParse({
          key: 'errors.0x0401READ_UNAVAILABLE',
          sourceMessage: 'Read unavailable',
          targetLanguage: null,
        }).success,
      ).toBe(true);
      expect(errorTranslationRequestSchema.safeParse({ key: '', sourceMessage: 'x' }).success).toBe(false);
      expect(errorTranslationRequestSchema.safeParse({ key: 'errors.0x0101GN01', sourceMessage: '   ' }).success).toBe(
        false,
      );

      SysEnv.I18N_EXCEPTION_ENABLED = true;
      const calls: Array<Parameters<II18nService['translateErrorMessage']>[0]> = [];
      const localized = new AnyExceptionFilter(
        createStrictI18nApp({
          getMessagesByLocale: async () => ({}),
          translateErrorMessage: mock(async (opts: Parameters<II18nService['translateErrorMessage']>[0]) => {
            calls.push(opts);
            return opts.sourceMessage;
          }),
        }) as never,
      );
      const req = createMockRequest({ headers: { 'x-locale': 'en' } });

      await localized.catch(Oops.Validation('音量必须在 0-100'), createHttpHost({ request: req }).host);
      await localized.catch(Oops.Block.NotFound('Calendar event'), createHttpHost({ request: req }).host);
      await localized.catch(
        Oops.Panic.AIObjectGenerationFailed('gpt-5', 'length'),
        createHttpHost({ request: req }).host,
      );
      await localized.catch(
        new Oops({
          errorCode: '0x0401',
          oopsCode: 'READ_UNAVAILABLE',
          userMessage: 'Read unavailable',
        }),
        createHttpHost({ request: req }).host,
      );

      expect(calls[0]?.cacheableByCode).toBe(false);
      expect(calls[1]?.cacheableByCode).toBe(false);
      expect(calls[2]?.cacheableByCode).toBe(false);
      expect(calls[3]).toEqual({
        key: 'errors.0x0401READ_UNAVAILABLE',
        sourceMessage: 'Read unavailable',
        targetLanguage: 'en',
        fallbackKey: 'errors.0x0401',
      });
    });

    it('AnyExceptionFilter 接錯線的 sync rpc 兜底不呼叫 II18nService（正式 gRPC 隔離見 grpc-exception.filter.spec.ts T4）', async () => {
      SysEnv.I18N_EXCEPTION_ENABLED = true;
      const translateErrorMessage = mock(async () => 'translated');
      const localized = new AnyExceptionFilter(
        createStrictI18nApp({ getMessagesByLocale: async () => ({}), translateErrorMessage }) as never,
      );
      const rpcHost = new ExecutionContextHost([{}, {}, {}]);
      rpcHost.setType('rpc');
      const exception = new Oops({
        errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
        oopsCode: 'VALIDATION_ERROR',
        userMessage: '参数非法',
      });
      await expect(lastValueFrom(localized.catch(exception, rpcHost) as Observable<unknown>)).rejects.toThrow();
      expect(translateErrorMessage).not.toHaveBeenCalled();
    });

    it('i18nService 不存在 → 返回原始 userMessage', async () => {
      const filterNoApp = new AnyExceptionFilter();
      const { host, response } = createHttpHost();
      const exception = Oops.Validation('原始消息');

      await filterNoApp.catch(exception, host);

      const body = getResponseBody(response);
      expect(body.message).toBe('原始消息');
    });

    it('x-locale 优先于 request.user.preferredLocale', async () => {
      const { filter: filterWithI18n, translateErrorMessage } = createI18nFilter();
      const { host } = createHttpHost({
        request: createMockRequest({
          headers: { 'x-locale': ' en-US ' },
          preferredLocale: 'zh-Hant',
        }),
      });

      await filterWithI18n.catch(Oops.Validation('原始消息'), host);

      expect(translateErrorMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          targetLanguage: 'en-US',
        }),
      );
    });

    it('x-locale 缺失时 fallback 到 typed request.user.preferredLocale', async () => {
      const { filter: filterWithI18n, translateErrorMessage } = createI18nFilter();
      const { host } = createHttpHost({
        request: createMockRequest({
          preferredLocale: ' zh-Hant ',
        }),
      });

      await filterWithI18n.catch(Oops.Validation('原始消息'), host);

      expect(translateErrorMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          targetLanguage: 'zh-Hant',
        }),
      );
    });

    it('headers 缺失时 fallback 到 typed request.user.preferredLocale', async () => {
      const { filter: filterWithI18n, translateErrorMessage } = createI18nFilter();
      const request = createMockRequest({
        preferredLocale: ' zh-Hant ',
      }) as ReturnType<typeof createMockRequest> & { headers?: Record<string, string> };
      Reflect.deleteProperty(request, 'headers');

      await filterWithI18n.catch(Oops.Validation('原始消息'), createHttpHost({ request }).host);

      expect(translateErrorMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          targetLanguage: 'zh-Hant',
        }),
      );
    });

    it('空 x-locale 和 wildcard x-locale fallback 到 preferredLocale', async () => {
      const emptyCase = createI18nFilter();
      await emptyCase.filter.catch(
        Oops.Validation('原始消息'),
        createHttpHost({ request: createMockRequest({ headers: { 'x-locale': ' ' }, preferredLocale: 'ja' }) }).host,
      );
      expect(emptyCase.translateErrorMessage).toHaveBeenCalledWith(expect.objectContaining({ targetLanguage: 'ja' }));

      const wildcardCase = createI18nFilter();
      await wildcardCase.filter.catch(
        Oops.Validation('原始消息'),
        createHttpHost({ request: createMockRequest({ headers: { 'x-locale': '*' }, preferredLocale: 'ko' }) }).host,
      );
      expect(wildcardCase.translateErrorMessage).toHaveBeenCalledWith(
        expect.objectContaining({ targetLanguage: 'ko' }),
      );
    });

    it('重复语言头不作为单个语言覆盖用户偏好', async () => {
      const { filter, translateErrorMessage } = createI18nFilter();
      const request = createMockRequest({ headers: { 'x-locale': 'en, zh-Hans' }, preferredLocale: 'ja' });
      await filter.catch(Oops.Validation('原始消息'), createHttpHost({ request }).host);
      expect(translateErrorMessage).toHaveBeenCalledWith(expect.objectContaining({ targetLanguage: 'ja' }));
    });

    it('空 preferredLocale / wildcard preferredLocale / product-specific user.language 都不作为语言信号', async () => {
      for (const user of [
        { uid: 'u1', preferredLocale: ' ' },
        { uid: 'u1', preferredLocale: '*' },
        { uid: 'u1', language: 'zh-Hans' },
      ]) {
        const { filter: filterWithI18n, translateErrorMessage } = createI18nFilter();
        const request = createMockRequest();
        request.user = user as never;

        await filterWithI18n.catch(Oops.Validation('原始消息'), createHttpHost({ request }).host);

        expect(translateErrorMessage).toHaveBeenCalledWith(expect.objectContaining({ targetLanguage: null }));
      }
    });
  });
});

// ==================== toErrorDescriptor（纯函数，独立测试） ====================

describe('toErrorDescriptor', () => {
  it('ZodError → 400 + CLIENT_VALIDATION_FAILED + issues', () => {
    const zodError = new ZodError([
      { code: 'invalid_type', expected: 'string', path: ['name'], message: 'Expected string' } as never,
    ]);
    const desc = toErrorDescriptor(zodError);
    expect(desc).not.toBeNull();
    expect(desc?.httpStatus).toBe(HttpStatus.BAD_REQUEST);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_VALIDATION_FAILED);
    expect(desc?.errors).toBeDefined();
    expect(desc?.logLevel).toBe('warning');
  });

  it('UnauthorizedException → 401 + CLIENT_AUTH_REQUIRED', () => {
    const desc = toErrorDescriptor(new UnauthorizedException('not authed'));
    expect(desc?.httpStatus).toBe(HttpStatus.UNAUTHORIZED);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_AUTH_REQUIRED);
    expect(desc?.message).toBe('not authed');
    expect(desc?.logLevel).toBe('warning');
  });

  it('BadRequestException → 400 + CLIENT_INPUT_ERROR', () => {
    const desc = toErrorDescriptor(new BadRequestException('bad'));
    expect(desc?.httpStatus).toBe(HttpStatus.BAD_REQUEST);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_INPUT_ERROR);
  });

  it('NotFoundException → 404 + CLIENT_AUTH_REQUIRED', () => {
    const desc = toErrorDescriptor(new NotFoundException('nope'));
    expect(desc?.httpStatus).toBe(HttpStatus.NOT_FOUND);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_AUTH_REQUIRED);
  });

  it('ConflictException → 409 + BUSINESS_DATA_CONFLICT', () => {
    const desc = toErrorDescriptor(new ConflictException('dup'));
    expect(desc?.httpStatus).toBe(HttpStatus.CONFLICT);
    expect(desc?.code).toBe(ErrorCodes.BUSINESS_DATA_CONFLICT);
  });

  it('ThrottlerException → 429 + CLIENT_RATE_LIMITED', () => {
    const desc = toErrorDescriptor(new ThrottlerException('too many'));
    expect(desc?.httpStatus).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_RATE_LIMITED);
  });

  it('error-descriptor does not import optional throttler at module scope', () => {
    const source = readFileSync(join(import.meta.dir, 'error-descriptor.ts'), 'utf8');

    expect(source).not.toContain('@nestjs/throttler');
  });

  it('UnprocessableEntityException + BUSINESS_RULE_VIOLATION cause → warning', () => {
    const exception = new UnprocessableEntityException('rule violated');
    (exception as unknown as { cause: string }).cause = ErrorCodes.BUSINESS_RULE_VIOLATION;
    const desc = toErrorDescriptor(exception);
    expect(desc?.httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(desc?.code).toBe(ErrorCodes.BUSINESS_RULE_VIOLATION);
    expect(desc?.logLevel).toBe('warning');
  });

  it('UnprocessableEntityException + 无效 cause → SYSTEM_INTERNAL_ERROR + error 级别', () => {
    const desc = toErrorDescriptor(new UnprocessableEntityException('unknown'));
    expect(desc?.httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(desc?.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
    expect(desc?.logLevel).toBe('error');
  });

  it('HttpException 4xx → 状态码 + CLIENT_INPUT_ERROR + warning', () => {
    const desc = toErrorDescriptor(new HttpException('not acceptable', HttpStatus.NOT_ACCEPTABLE));
    expect(desc?.httpStatus).toBe(HttpStatus.NOT_ACCEPTABLE);
    expect(desc?.code).toBe(ErrorCodes.CLIENT_INPUT_ERROR);
    expect(desc?.logLevel).toBe('warning');
  });

  it('HttpException 5xx → 状态码 + SYSTEM_INTERNAL_ERROR + error', () => {
    const desc = toErrorDescriptor(new HttpException('gateway timeout', HttpStatus.GATEWAY_TIMEOUT));
    expect(desc?.httpStatus).toBe(HttpStatus.GATEWAY_TIMEOUT);
    expect(desc?.code).toBe(ErrorCodes.SYSTEM_INTERNAL_ERROR);
    expect(desc?.logLevel).toBe('error');
  });

  it('Prisma P2002 (鸭子类型) → 422 + SYSTEM_DATABASE_ERROR', () => {
    const prismaError = Object.assign(new Error('unique constraint'), {
      code: 'P2002',
      clientVersion: '5.0.0',
    });
    const desc = toErrorDescriptor(prismaError);
    expect(desc?.httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(desc?.code).toBe(ErrorCodes.SYSTEM_DATABASE_ERROR);
  });

  it('FetchError (by name) → 422 + EXTERNAL_SERVICE_ERROR', () => {
    const err = new Error('connection refused');
    err.name = 'FetchError';
    const desc = toErrorDescriptor(err);
    expect(desc?.httpStatus).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    expect(desc?.code).toBe(ErrorCodes.EXTERNAL_SERVICE_ERROR);
  });

  it('未识别的 Error → null (调用方兜底 500)', () => {
    expect(toErrorDescriptor(new Error('unknown'))).toBeNull();
  });

  it('null / string / object → null', () => {
    expect(toErrorDescriptor(null)).toBeNull();
    expect(toErrorDescriptor('string error')).toBeNull();
    expect(toErrorDescriptor({ foo: 'bar' })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// clientAddr —— 客户端地址 + 来源标注
//
// 背景（2026-09-01）：同一个进程里 morgan / LoggerInterceptor / AnyExceptionFilter
// 三处都打"客户端 IP"，对**同一次请求**打出过不同的值，且没有任何一处说明取的是哪个语义。
// 结果是一次限流报障完全无法定位——不知道 req.ip 是从什么 XFF 推出来的。
// 这几条锁住"推导链必须可见"。
// ─────────────────────────────────────────────────────────────────────────────
describe('clientAddr: 客户端地址必须带来源', () => {
  it('正常链路：req.ip 与 XFF 一起打出，可核对', () => {
    const out = clientAddr({
      ip: '139.178.131.16',
      headers: { 'x-forwarded-for': '139.178.131.16,10.30.1.237' },
    });
    expect(out).toContain('139.178.131.16');
    expect(out).toContain('xff=139.178.131.16,10.30.1.237');
  });

  it('🔴 XFF 缺席必须显式标 `xff=-`（这是最关键的一条）', () => {
    // 没有 XFF 时 Express 退回 socket 对端 = 网格代理 IP。
    // 旧写法只打 `[10.30.0.185]`，看起来是个合法地址，无从判断它不是客户端 —— 正是这点
    // 让我们把一个代理 IP 当成了真实客户端。
    const out = clientAddr({ ip: '10.30.0.185', headers: {} });
    expect(out).toContain('10.30.0.185');
    expect(out).toContain('xff=-');
  });

  it('CF 判定与 req.ip 不一致时必须暴露出来', () => {
    const out = clientAddr({
      ip: '10.30.0.185',
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    });
    expect(out).toContain('cf=203.0.113.7');
  });

  it('一致时不重复打 cf（避免噪音）', () => {
    const out = clientAddr({
      ip: '203.0.113.7',
      headers: { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '203.0.113.7' },
    });
    expect(out).not.toContain('cf=');
  });

  it('兼容 fetch 的 Headers（Yoga/GraphQL 路径与 Express 不同源）', () => {
    const headers = new Headers({ 'x-forwarded-for': '198.51.100.9, 10.30.1.1' });
    const out = clientAddr({ ip: '198.51.100.9', headers });
    expect(out).toContain('xff=198.51.100.9, 10.30.1.1');
  });

  it('Node 把重复 header 合成数组时按 RFC 7239 拼回列表', () => {
    const out = clientAddr({ ip: '1.2.3.4', headers: { 'x-forwarded-for': ['1.2.3.4', '10.0.0.1'] } });
    expect(out).toContain('xff=1.2.3.4, 10.0.0.1');
  });

  it('request 整个缺席时不抛', () => {
    expect(() => clientAddr(undefined)).not.toThrow();
    expect(clientAddr(undefined)).toContain('-');
  });
});

// ==================== rpc host：接线错误兜底 ====================
// 走到这里 = gRPC microservice 没挂 GrpcExceptionFilter。要求：不 throw（throw = unhandledRejection = 进程退出），
// 不碰 HTTP response，返回带 INTERNAL 的 gRPC 错误流。

describe('AnyExceptionFilter: rpc host', () => {
  it('返回 INTERNAL 的错误流而不是 throw', async () => {
    const filter = new AnyExceptionFilter();
    const host = {
      getType: () => 'rpc',
      switchToHttp: () => {
        throw new Error('must not touch the HTTP host in rpc context');
      },
    } as unknown as ArgumentsHost;

    // 故意不 await：必须**同步**拿到 Observable。Nest 在 catchError 里把 Promise<Observable> 当普通值发出，
    // 先 await 再订阅会把这个错误完全掩盖（Codex review #51 —— 初版就是这么漏掉的）。
    const result = filter.catch(new Error('boom'), host);
    expect(result).not.toBeInstanceOf(Promise);
    expect(typeof (result as Observable<unknown>).subscribe).toBe('function');
    const emitted = await new Promise<unknown>((resolve) => {
      (result as Observable<unknown>).subscribe({ next: () => resolve('next'), error: resolve });
    });
    // 对着真 grpc-js 的 enum 断言：过滤器本体为了不引入 runtime 依赖而硬编码了 13，
    // 这条测试保证它不会与上游漂移（spec 可以自由用 devDependency）。
    expect(emitted).toMatchObject({ code: GrpcStatus.INTERNAL });
  });
});

// ==================== I18n DB 热同步双向切换回归 ====================

describe('AnyExceptionFilter: I18n DB hot-sync latching regression', () => {
  it('re-checks SysEnv.I18N_EXCEPTION_ENABLED after initial false and responds to AppConfigure.sync true/false flips', async () => {
    const savedEnabled = SysEnv.I18N_EXCEPTION_ENABLED;
    const savedProc = process.env.I18N_EXCEPTION_ENABLED;
    delete process.env.I18N_EXCEPTION_ENABLED;
    const originalPwd = process.env.PWD;
    const isolatedPwd = mkdtempSync(join(tmpdir(), 'any-exception-i18n-'));
    process.env.PWD = isolatedPwd;

    try {
      SysEnv.I18N_EXCEPTION_ENABLED = false;
      class ConsumerEnvs extends AbstractEnvironmentVariables {}
      const appConfig = new AppConfigure(ConsumerEnvs, { scope: 'calo-server' });

      const translateErrorMessage = mock(({ sourceMessage }: { sourceMessage: string }) =>
        Promise.resolve(`[translated] ${sourceMessage}`),
      );
      const app = createStrictI18nApp({
        getMessagesByLocale: async () => ({}),
        translateErrorMessage,
      });
      const countI18nLookups = () => app.get.mock.calls.filter(([token]) => token === 'I18nService').length;
      const filter = new AnyExceptionFilter(app as never);
      const makeException = () =>
        new Oops({
          errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
          oopsCode: 'GN01',
          userMessage: 'raw message',
        });

      // 1. Pre-sync default (false): the service is looked up for its public-message policy, but never asked to translate
      const host1 = createHttpHost();
      await filter.catch(makeException(), host1.host);
      expect(getResponseBody(host1.response).message).toBe('raw message');
      expect(translateErrorMessage).not.toHaveBeenCalled();

      // 2. DB sync sets I18N_EXCEPTION_ENABLED='true': filter resolves I18nService and translates
      const dbRows = [
        {
          key: 'I18N_EXCEPTION_ENABLED',
          scope: 'shared',
          value: 'true',
          defaultValue: 'false',
          format: 'boolean',
          description: 'i18n switch',
          deprecatedAt: null,
          createdBy: 'calo-server',
        },
      ];
      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() => Promise.resolve(dbRows)),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve(dbRows[0] ?? null)),
          create: mock(() => Promise.resolve({})),
          update: mock(() => Promise.resolve({})),
        },
      };
      await appConfig.sync(mockPrisma as never);
      expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(true);

      const host2 = createHttpHost();
      await filter.catch(makeException(), host2.host);
      expect(countI18nLookups()).toBe(1);
      expect(getResponseBody(host2.response).message).toBe('[translated] raw message');

      // 3. DB sync flips I18N_EXCEPTION_ENABLED back to 'false': immediately returns raw message without a translation call
      dbRows[0]!.value = 'false';
      await appConfig.sync(mockPrisma as never);
      expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(false);

      const host3 = createHttpHost();
      await filter.catch(makeException(), host3.host);
      expect(countI18nLookups()).toBe(1);
      expect(translateErrorMessage).toHaveBeenCalledTimes(1);
      expect(getResponseBody(host3.response).message).toBe('raw message');
    } finally {
      SysEnv.I18N_EXCEPTION_ENABLED = savedEnabled;
      if (savedProc === undefined) delete process.env.I18N_EXCEPTION_ENABLED;
      else process.env.I18N_EXCEPTION_ENABLED = savedProc;
      if (originalPwd === undefined) delete process.env.PWD;
      else process.env.PWD = originalPwd;
      rmSync(isolatedPwd, { recursive: true, force: true });
    }
  });

  it('degrades to raw message and caches lookup failure once when app.get throws', async () => {
    SysEnv.I18N_EXCEPTION_ENABLED = true;
    const app = {
      get: mock((token: unknown) => {
        if (token === ModuleRef) {
          return undefined;
        }
        throw new Error('UnknownElementException: I18nService');
      }),
    };
    const countI18nLookups = () => app.get.mock.calls.filter(([token]) => token === 'I18nService').length;
    const filter = new AnyExceptionFilter(app as never);
    const exception = new Oops({
      errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
      oopsCode: 'GN01',
      userMessage: 'fallback raw',
    });

    const host1 = createHttpHost();
    await filter.catch(exception, host1.host);
    expect(getResponseBody(host1.response).message).toBe('fallback raw');
    expect(countI18nLookups()).toBe(1);

    const host2 = createHttpHost();
    await filter.catch(exception, host2.host);
    expect(getResponseBody(host2.response).message).toBe('fallback raw');
    expect(countI18nLookups()).toBe(1);
  });
});

describe('AnyExceptionFilter Sentry wiring (LIBS-SPEC-003 S2 · T7 & T8)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
    try {
      Sentry.getGlobalScope().setUser(null);
      Sentry.getIsolationScope().setUser(null);
      Sentry.getCurrentScope().setUser(null);
      await Sentry.close(200);
    } catch {
      // ignore cleanup error
    }
    Sentry.setCurrentClient(undefined as never);
  });

  function setupSentryWithReceiver(beforeSendHook?: (event: Sentry.ErrorEvent, hint: Sentry.EventHint) => void) {
    const receiver = startSentryTestReceiver();
    cleanups.push(() => receiver.stop());

    Sentry.getGlobalScope().setUser(null);
    Sentry.getIsolationScope().setUser(null);
    Sentry.getCurrentScope().setUser(null);
    Sentry.init({
      dsn: receiver.dsn,
      integrations: (defaults) =>
        defaults.filter(
          (i) => i.name !== 'Dedupe' && i.name !== 'OnUncaughtException' && i.name !== 'OnUnhandledRejection',
        ),
      beforeSend(event, hint) {
        beforeSendHook?.(event, hint);
        return event;
      },
    });

    return receiver.events;
  }

  it('T7: reports miswired rpc Panic (without leaking 4xx causes) and exact handleHttp internalError with stderr log', async () => {
    const originals: unknown[] = [];
    const received = setupSentryWithReceiver((_event, hint) => {
      originals.push(hint.originalException);
    });

    const filter = new AnyExceptionFilter();
    const rpcHost = {
      getType: () => 'rpc',
      switchToHttp: () => ({ getRequest: () => undefined, getResponse: () => ({}) }),
      switchToWs: () => ({ getClient: () => ({}) }),
    } as unknown as ArgumentsHost;

    // (a1) miswired RPC with 5xx Error -> reports structured Oops.Panic(GN11) wrapping rpcErr as cause
    const rpcErr = new Error('miswired-rpc-boom');
    const rpcObs$ = filter.catch(rpcErr, rpcHost) as ReturnType<typeof throwError>;
    await expect(lastValueFrom(rpcObs$)).rejects.toMatchObject({ code: GrpcStatus.INTERNAL });
    await flushSentry(1500);

    expect(received).toHaveLength(1);
    expect(originals[0]).toBeInstanceOf(Oops.Panic);
    expect((originals[0] as OopsError).oopsCode).toBe('GN11');
    expect((originals[0] as Error).cause).toBe(rpcErr);
    expect(received[0]?.tags).toMatchObject({ transport: 'rpc', miswired: 'true' });

    // (a2) miswired RPC with 4xx Block / BadRequestException -> still reports structured wiring Panic, NEVER raw 4xx cause
    const rpc4xxBlock = Oops.Block.Forbidden('rpc-4xx-forbidden');
    const rpc4xxHttp = new BadRequestException('rpc-400-bad');
    await expect(
      lastValueFrom(filter.catch(rpc4xxBlock, rpcHost) as ReturnType<typeof throwError>),
    ).rejects.toMatchObject({ code: GrpcStatus.INTERNAL });
    await expect(
      lastValueFrom(filter.catch(rpc4xxHttp, rpcHost) as ReturnType<typeof throwError>),
    ).rejects.toMatchObject({ code: GrpcStatus.INTERNAL });
    await flushSentry(1500);

    expect(received).toHaveLength(3);
    expect(originals[1]).toBeInstanceOf(Oops.Panic);
    expect((originals[1] as OopsError).oopsCode).toBe('GN11');
    expect((originals[1] as Error).cause).toBeUndefined();
    expect(originals[2]).toBeInstanceOf(Oops.Panic);
    expect((originals[2] as OopsError).oopsCode).toBe('GN11');
    expect((originals[2] as Error).cause).toBeUndefined();

    // (b) HTTP 4xx input causes response.status() to throw internalError -> ONLY internalError hits Sentry & error logged
    const stderrLines: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map((a) => String(a)).join(' '));
    };
    cleanups.push(() => {
      console.error = origError;
    });
    await configure({
      reset: true,
      sinks: { console: getConsoleSink({ formatter: devFormatter }) },
      loggers: [
        { category: ['logtape', 'meta'], sinks: ['console'], lowestLevel: 'warning' },
        { category: [], sinks: ['console'], lowestLevel: 'debug' },
      ],
    });
    cleanups.push(async () => {
      await resetLogTape();
    });

    const internalError = new TypeError('headers-write-failed-internal');
    const oops4xx = new Oops({
      errorCode: ErrorCodes.CLIENT_INPUT_ERROR,
      oopsCode: 'T7B1',
      userMessage: 'expected validation',
    });
    const brokenResponse = {
      headersSent: false,
      status: mock(() => {
        throw internalError;
      }),
      json: mock(() => brokenResponse),
      end: mock(() => brokenResponse),
    };
    const brokenHost = createHttpHost({ response: brokenResponse as never });

    await filter.catch(oops4xx, brokenHost.host);
    await flushSentry(1500);

    expect(received).toHaveLength(4);
    expect(originals[3]).toBe(internalError);
    expect(originals[3]).not.toBe(oops4xx);
    expect(received[3]?.type).toBe('TypeError');
    const joinedStderr = Bun.stripANSI(stderrLines.join('\n'));
    expect(joinedStderr).toContain('HTTP filter itself failed');
    expect(joinedStderr).toContain('headers-write-failed-internal');
  });

  it('T8: attaches caller user.id via ExecutionContextHost GraphQL (ignoring parent.user.uid) & RequestContext while excluding 4xx', async () => {
    const received = setupSentryWithReceiver();
    const filter = new AnyExceptionFilter();

    // HTTP 500 attaches request.user.uid
    const httpHost = createHttpHost({
      request: createMockRequest({ uid: 'http-uid-42' }),
    });
    await filter.catch(new Error('http-fatal-500'), httpHost.host);

    // Real Nest ExecutionContextHost GraphQL resolver host where parent has user.uid -> MUST read req caller, NOT parent!
    const realGqlHostWithParent = new ExecutionContextHost([
      { user: { uid: 'parent-owner-uid' } },
      {},
      { req: { ip: '127.0.0.1', headers: {}, user: { uid: 'gql-caller-uid-77' }, path: '/graphql' } },
      {},
    ]);
    realGqlHostWithParent.setType('graphql');
    await expect(
      filter.catch(new Error('gql-resolver-boom'), realGqlHostWithParent) as Promise<unknown>,
    ).rejects.toBeInstanceOf(GraphQLError);

    // GraphQL Panic falls back to RequestContext userId when GraphQL context request has no user
    const realGqlHostNoUser = new ExecutionContextHost([
      { user: { uid: 'parent-should-never-leak' } },
      {},
      { req: { ip: '127.0.0.1', headers: {}, path: '/graphql' } },
      {},
    ]);
    realGqlHostNoUser.setType('graphql');
    const gqlPanic = Oops.Panic.Database('gql-db-panic');
    await expect(
      RequestContext.run({ userId: 'gql-uid-99' }, () => filter.catch(gqlPanic, realGqlHostNoUser) as Promise<unknown>),
    ).rejects.toBeInstanceOf(GraphQLError);

    // HTTP & GraphQL 4xx Oops, Oops.Block, HttpException(400), NotFoundException(404) must ALL be excluded
    await filter.catch(
      new Oops({ errorCode: ErrorCodes.CLIENT_INPUT_ERROR, oopsCode: 'T84X', userMessage: '422' }),
      createHttpHost().host,
    );
    await filter.catch(Oops.Block.Forbidden('forbidden'), createHttpHost().host);
    await filter.catch(new HttpException('bad', HttpStatus.BAD_REQUEST), createHttpHost().host);
    await filter.catch(new NotFoundException('missing'), createHttpHost().host);

    await expect(
      filter.catch(
        new Oops({ errorCode: ErrorCodes.CLIENT_INPUT_ERROR, oopsCode: 'GQL4', userMessage: 'gql-422' }),
        realGqlHostWithParent,
      ) as Promise<unknown>,
    ).rejects.toBeInstanceOf(GraphQLError);
    await expect(
      filter.catch(Oops.Block.Forbidden('gql-forbidden'), realGqlHostWithParent) as Promise<unknown>,
    ).rejects.toBeInstanceOf(GraphQLError);
    await expect(
      filter.catch(new BadRequestException('gql-bad-request'), realGqlHostWithParent) as Promise<unknown>,
    ).rejects.toBeInstanceOf(GraphQLError);
    await expect(
      filter.catch(new NotFoundException('gql-missing'), realGqlHostWithParent) as Promise<unknown>,
    ).rejects.toBeInstanceOf(GraphQLError);

    await flushSentry(1500);
    expect(received).toHaveLength(3);
    const users = received.map((r) => r.user);
    expect(users).toContainEqual({ id: 'http-uid-42' });
    expect(users).toContainEqual({ id: 'gql-caller-uid-77' });
    expect(users).toContainEqual({ id: 'gql-uid-99' });
    expect(users).not.toContainEqual({ id: 'parent-owner-uid' });
    expect(users).not.toContainEqual({ id: 'parent-should-never-leak' });
  });
});
