import { HttpStatus, NotFoundException } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { GqlExecutionContext } from '@nestjs/graphql';

import { SysEnv } from '@app/env';
import { errorTranslationRequestSchema, isCodeCacheableErrorKey } from '@app/nest/common/i18n.interface';
import { ApiRes } from '@app/nest/common/response';
import { ErrorCodes } from '@app/nest/exceptions/error-codes';
import { requestRouteForLog } from '@app/nest/interceptors/log-redaction';
import { captureFatalException, normalizeEnvValue } from '@app/nest/sentry/sentry-runtime';
import { RequestContext } from '@app/nest/trace/request-context';
import { getAppLogger } from '@app/utils/app-logger';
import { getErrorMessage, getErrorName } from '@app/utils/error';

import { shouldReportDescriptorToSentry, shouldReportExceptionToSentry, toErrorDescriptor } from './error-descriptor';
import { projectExceptionForLog } from './exception-log-projection';
import { Oops } from './oops';
import { OopsError } from './oops-error';
import { PRESET_ERROR_SOURCE_LOCALE } from './preset-error-source';
import { toPublicError, toPublicErrors } from './public-error';
import { isVerbatimErrorsRequest } from './verbatim-errors';

import { GraphQLError } from 'graphql';
import * as _ from 'radash';
import { throwError } from 'rxjs';

import type { IdentityRequest } from '../types/identity.interface';
import type { HttpErrorDescriptor } from './error-descriptor';
import type { LogExceptionProjection } from './exception-log-projection';
import type { PublicError } from './public-error';
import type { II18nService } from '@app/nest/common/i18n.interface';
import type { ArgumentsHost, ExceptionFilter, ExecutionContext, INestApplication } from '@nestjs/common';
import type { Response } from 'express';
import type { Observable } from 'rxjs';

export { toErrorDescriptor } from './error-descriptor';
export type { HttpErrorDescriptor } from './error-descriptor';
export { UNKNOWN_ERROR_PUBLIC_MESSAGE } from './public-error';

type LocaleRequestLike = Omit<IdentityRequest, 'headers'> & {
  headers?: IdentityRequest['headers'];
};

/**
 * 读一个 header，同时兼容 Express 的普通对象和 fetch 的 `Headers`（Yoga/GraphQL 路径）。
 * Node 会把重复同名 header 合并成数组，这里按 RFC 7239 拼回逗号分隔列表。
 */
function readHeader(headers: unknown, name: string): string | undefined {
  if (!headers) return undefined;
  const get = (headers as { get?: (k: string) => string | null }).get;
  if (typeof get === 'function') return get.call(headers, name) ?? undefined;
  const raw = (headers as Record<string, unknown>)[name];
  if (Array.isArray(raw)) return raw.join(', ');
  return typeof raw === 'string' ? raw : undefined;
}

/**
 * 客户端地址 **+ 它的来源**。
 *
 * 为什么不直接打 `req.ip`：同一个进程里有三个日志点会打"客户端 IP"——
 * morgan 的 `:remote-addr`、`LoggerInterceptor`、以及本 filter——而它们对**同一次请求**
 * 打出过不同的值（2026-09-01 实测：morgan `10.30.1.237` vs `req.ip` `139.178.131.16`），
 * 且没有任何一处说明自己取的是哪个语义。结果是拿着日志无法判断哪个可信，
 * 一次限流类报障因此完全无法定位。
 *
 * 所以这里把**推导链一起打出来**：`req.ip` 的结果、它派生自的 XFF 原文、以及 CF 的判定。
 * 三者不一致时一眼可见，不必再去猜 `trust proxy` 跳数对不对。
 *
 * 只取这两个 header：它们本身就是地址，不引入新的 PII 面（`req.ip` 今天已在打）。
 */
export function clientAddr(req?: { ip?: string; headers?: unknown }): string {
  const ip = req?.ip ?? '-';
  const xff = readHeader(req?.headers, 'x-forwarded-for');
  const cf = readHeader(req?.headers, 'cf-connecting-ip');
  const parts = [ip];
  // xff 缺席是关键信号：没有 XFF 时 Express 会退回 socket 对端（= 网格代理 IP），
  // 此时 req.ip 看起来"合法"但不是客户端。显式打 `xff=-` 让这种情况可辨认。
  parts.push(`xff=${xff ?? '-'}`);
  if (cf && cf !== ip) parts.push(`cf=${cf}`);
  return parts.join(' ');
}

/** The response may not repeat an error's text, so a client report can only be matched to its log line by the route. */
const routeForLog = (request: IdentityRequest | undefined): string => (request ? requestRouteForLog(request) : '');

/**
 * What each field failed on, nested issues included. The response replaces these texts (`toPublicErrors`), so the log is
 * the only place left that has them. Collected breadth-first (top-level entries before nested `errors`/`issues`) and
 * capped at 10, so a deeply nested union cannot evict later top-level fields from the log.
 */
function validationDetailsForLog(errors: unknown): string[] {
  if (Array.isArray(errors)) {
    if (errors.length === 0) return [];
    const details = collectIssuesBreadthFirst(errors);
    return [`${details.slice(0, 10).join('; ')}${details.length > 10 ? ` (+${details.length - 10})` : ''}`];
  }
  if (typeof errors === 'object' && errors !== null && !('message' in errors)) {
    const fieldErrors = (errors as Record<string, unknown>).fieldErrors;
    if (typeof fieldErrors === 'object' && fieldErrors !== null && !Array.isArray(fieldErrors)) {
      const fields = Object.keys(fieldErrors);
      if (fields.length > 0) {
        return [
          `fieldErrors=[${fields.slice(0, 10).join(', ')}${fields.length > 10 ? `, +${fields.length - 10}` : ''}]`,
        ];
      }
    }
    return [`{${Object.keys(errors).join(', ')}}`];
  }
  return [];
}

interface IssueQueueEntry {
  value: unknown;
  parentPath: readonly unknown[];
}

function collectIssuesBreadthFirst(items: readonly unknown[]): string[] {
  const details: string[] = [];
  const queue: IssueQueueEntry[] = items.map((value) => ({ value, parentPath: [] }));

  for (let idx = 0; idx < queue.length; idx++) {
    const entry = queue[idx];
    if (!entry) continue;
    const { value, parentPath } = entry;
    if (Array.isArray(value)) {
      for (const item of value) {
        queue.push({ value: item, parentPath });
      }
      continue;
    }
    if (typeof value !== 'object' || value === null) {
      details.push(String(value));
      continue;
    }
    const rec = value as Record<string, unknown>;
    // Its fields may hold the rejected input, so only field names (never values) are logged
    if (!('message' in rec)) {
      details.push(
        typeof rec.property === 'string' && rec.property.length > 0
          ? `property=${rec.property}`
          : `{${Object.keys(rec).join(', ')}}`,
      );
      continue;
    }
    const { path, message, errors, issues } = rec;
    const fullPath = [...parentPath, ...(Array.isArray(path) ? (path as unknown[]) : [])];
    details.push(`${fullPath.map(String).join('.')}: ${String(message)}`);
    for (const inner of [errors, issues]) {
      if (Array.isArray(inner)) {
        for (const child of inner) {
          queue.push({ value: child, parentPath: fullPath });
        }
      }
    }
  }

  return details;
}

/**
 * 路由 404 的日志文字。Nest 对没有路由匹配的路径抛 `NotFoundException(`Cannot ${method} ${originalUrl}`)`（@nestjs/core
 * routes-resolver 的 registerNotFoundHandler；router-explorer 里绑了 host 的路由也一样），文字带查询串，查询串里可能是凭证
 * （`?token=…`）。日志里按请求日志的同一规则写路径（`requestRouteForLog`：没匹配到路由就是不带查询串的路径）。
 * 只认结构：`NotFoundException` 且文字恰好等于 Nest 用这个请求拼出来的那句；应用自己抛的 404 保留自己的文字。
 */
function routeNotFoundLogMessage(exception: unknown, request: IdentityRequest | undefined): string | undefined {
  if (!(exception instanceof NotFoundException) || request === undefined) return undefined;
  if (getErrorMessage(exception) !== `Cannot ${request.method} ${request.originalUrl ?? request.url}`) return undefined;
  return `Cannot ${request.method} ${requestRouteForLog(request)}`;
}

/**
 * ⚠️  ErrorCodes 迁移说明（针对其他项目）
 *
 * 本文件已更新使用新的维度分类 ErrorCodes。如果你的项目还在使用旧的错误码，
 * 请参考以下迁移对照表：
 *
 * === 迁移对照表 ===
 * 旧错误码 → 新错误码 (责任方)
 *
 * BadRequest → CLIENT_INPUT_ERROR (前端开发者)
 * ZodError → CLIENT_VALIDATION_FAILED (前端开发者)
 * NotFound → CLIENT_AUTH_REQUIRED (前端开发者)
 * Unauthorized → CLIENT_AUTH_REQUIRED (前端开发者)
 * TooManyRequests → CLIENT_RATE_LIMITED (前端开发者)
 *
 * BusinessError → BUSINESS_RULE_VIOLATION (产品/业务人员)
 * Conflict → BUSINESS_DATA_CONFLICT (产品/业务人员)
 *
 * FetchError → EXTERNAL_SERVICE_ERROR (运维/DevOps)
 *
 * PrismaClientKnownRequestError → SYSTEM_DATABASE_ERROR (后端开发者)
 * Unexpected → SYSTEM_INTERNAL_ERROR (后端开发者)
 *
 * Outdated → DATA_VERSION_MISMATCH (数据管理员)
 * Undefined → 使用具体的错误码替代
 *
 * === 迁移步骤 ===
 * 1. 更新你项目中的 ErrorCodes 引用
 * 2. 根据错误场景选择合适的新错误码
 * 3. 考虑错误的责任方，选择对应维度的错误码
 * 4. 测试确保错误处理正常工作
 */

/**
 * 全局异常边界（HTTP / GraphQL）。
 *
 * ## 业务异常契约（熵减）
 * - **唯一**业务异常类型：`OopsError`（`Oops` / `Oops.Block` / `Oops.Panic`）
 * - 识别方式：**仅** `instanceof OopsError`（共享同一 class 身份）
 * - 手搓 plain object / 自定义「长得像」的异常：**不**走业务路径，走 descriptor 或 500 兜底
 *
 * 调用方应 `throw Oops.*` / `throw new Oops.Block(...)`，不要依赖形状兼容。
 */
// @Catch() // or app.useGlobalFilters(new AnyExceptionFilter())
/**
 * gRPC `status.INTERNAL`。**故意不 import `@grpc/grpc-js`**：本过滤器是 HTTP/GraphQL 的过滤器，
 * 纯 HTTP 消费者会直接 import 它（见 index.ts），而 `@grpc/grpc-js` 只是 devDependency ——
 * 顶层 runtime import 会让这些消费者在启动时挂在模块解析上（Codex review #51）。
 * 这个值只用于「接错线」兜底，不值得为它引入一个运行时依赖。
 */
const GRPC_STATUS_INTERNAL = 13;

export class AnyExceptionFilter implements ExceptionFilter {
  private readonly logger = getAppLogger('AnyExceptionFilter');
  private i18nService: II18nService | null = null;
  private i18nServiceRetrieved = false;

  constructor(
    private readonly app?: INestApplication, // 应用实例，用于延迟获取服务
  ) {}

  /**
   * 同步入口。rpc 分支必须**同步**返回 Observable：Nest 的 RpcProxy 在 `catchError` 里把过滤器返回值
   * 当 ObservableInput 订阅；返回 `Promise<Observable>` 时 RxJS 会订阅这个 Promise，然后把解出来的
   * Observable 当作一个 **next 值**发出去 —— 请求变成"成功"的垃圾响应而不是 INTERNAL（Codex review #51）。
   * HTTP / GraphQL 分支保持原先的 async 语义，交给 catchHttpOrGraphql。
   */
  catch(exception: unknown, host: ArgumentsHost): Observable<never> | Promise<unknown> {
    // rpc 上下文不归本过滤器管：本过滤器只会写 HTTP response 或 throw GraphQLError，而从 async filter
    // 抛出的 GraphQLError 在 @nestjs/microservices 里是 unhandledRejection → 进程退出。走到这里 = gRPC
    // microservice 没挂 GrpcExceptionFilter（应经 connectGrpcMicroserviceWithBoundary）。退化成 INTERNAL
    // 并把接线错误喊出来，不杀进程。
    if (host.getType() === 'rpc') {
      const miswiredError = Oops.Panic.Config(
        'gRPC boundary misconfigured: AnyExceptionFilter cannot map RPC exceptions',
        shouldReportExceptionToSentry(exception) ? { cause: exception } : undefined,
      );
      this.captureExceptionBySentry(miswiredError, host);
      this.logger
        .error`#catch RPC exception reached AnyExceptionFilter — gRPC microservice is missing GrpcExceptionFilter (use connectGrpcMicroserviceWithBoundary) ${exception}`;
      return throwError(() => ({
        code: GRPC_STATUS_INTERNAL,
        details: 'gRPC boundary misconfigured: AnyExceptionFilter cannot map RPC exceptions',
      }));
    }

    return this.catchHttpOrGraphql(exception, host);
  }

  private async catchHttpOrGraphql(exception: unknown, host: ArgumentsHost) {
    let cachedProjection: LogExceptionProjection | undefined;
    const getProjectedException = (): LogExceptionProjection => {
      cachedProjection ??= projectExceptionForLog(exception);
      return cachedProjection;
    };

    const hostType = host.getType<'http' | 'graphql' | 'ws'>();
    const isGraphqlType = hostType === 'graphql';
    // GraphQL 场景 getResponse() 可能返回空对象，而非完整 Express Response
    const rawResponse = isGraphqlType ? undefined : host.switchToHttp().getResponse<Response | Record<string, never>>();
    const isGraphqlRequest =
      isGraphqlType || !rawResponse || !('status' in rawResponse) || typeof rawResponse.status !== 'function';

    const request = this.resolveRequest(host);

    if (hostType === 'ws') {
      const ws = host.switchToWs();
      const client = ws.getClient<{ connectionParams?: Record<string, unknown> }>();

      const params = (client as typeof client | undefined)?.connectionParams ?? {};

      this.logger
        .error`WS error ${{ transport: 'ws', connectionParams: maskConnectionParams(params) }} ${getProjectedException().value}`;
    }

    if (isGraphqlRequest) {
      if (exception instanceof OopsError) {
        return this.handleGraphqlOopsError(exception, request, host);
      }

      // 非 Oops：toErrorDescriptor 映射成带 extensions 的 GraphQLError
      // iOS 依赖 extensions.httpStatus 做自动登出等；裸 throw 不会带 httpStatus。
      const descriptor = toErrorDescriptor(exception);
      if (descriptor) {
        this.logMappedException(exception, request, descriptor, true);
        this.captureNormalExceptionIfReportable(exception, host, descriptor);
        const { message, errors } = await this.publicTexts(exception, descriptor.errors, request);
        throw new GraphQLError(message, {
          extensions: {
            code: descriptor.code,
            httpStatus: descriptor.httpStatus,
            userMessage: message,
            ...(errors !== undefined ? { errors } : {}),
          },
        });
      }

      // 未识别异常：兜底 500 + Sentry。原始报文只进日志，见 UNKNOWN_ERROR_PUBLIC_MESSAGE。
      this.captureNormalExceptionIfReportable(exception, host, null);
      const projected = getProjectedException();
      this.logger
        .error`<GraphqlRequest> (${request?.user?.uid})[${clientAddr(request)}] ${projected.name} ${projected.message} route=${routeForLog(request)} ${projected.value}`;
      const { message: publicMessage } = await this.publicTexts(exception, undefined, request);
      throw new GraphQLError(publicMessage, {
        extensions: {
          code: ErrorCodes.SYSTEM_INTERNAL_ERROR,
          httpStatus: HttpStatus.INTERNAL_SERVER_ERROR,
          userMessage: publicMessage,
        },
      });
    }

    const response = rawResponse as Response;

    // HTTP 分支绝不能向 Nest 抛 rejection：ExceptionsHandler.invokeCustomFilters 调用
    // 自定义过滤器时不 await 返回值，一个从 async 方法漏出的 reject（比如响应已提交后
    // response.status().json() 抛 `Cannot set headers after they are sent`）会变成
    // floating promise 的 unhandledRejection —— libs/lifecycle.ts 在 EXIT_ON_ERROR 下
    // 因此 process.exit(2)，一次客户端提前断开就能打挂整个进程。这里兜底吞掉过滤器
    // 自身的内部失败，上报 Sentry、记日志并尽力写一个 500（GraphQL / ws / rpc 分支不受影响，
    // 它们的 throw / Observable 是 Nest 期望的正常传播通道，不能被这层吞掉）。
    try {
      await this.handleHttp(exception, request, response, host, getProjectedException);
      return;
    } catch (internalError) {
      this.captureExceptionBySentry(internalError, host);
      const projected = getProjectedException();
      const projectedInternal = projectExceptionForLog(internalError);
      this.logger
        .error`#catchHttpOrGraphql HTTP filter itself failed while handling ${projected.name} ${projected.value}: ${projectedInternal.value}`;
      // 兜底写 500 本身也可能抛（如 body 序列化失败）；这是最后一道，只记日志。
      try {
        this.respond(
          response,
          HttpStatus.INTERNAL_SERVER_ERROR,
          { statusCode: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal server error' },
          request,
        );
      } catch (fallbackError) {
        this.logger.error`#catchHttpOrGraphql fallback 500 write failed ${fallbackError}`;
      }
      return;
    }
  }

  /**
   * HTTP 分支的实际处理逻辑，从 catchHttpOrGraphql 里抽出来是为了让调用方能用一层
   * try/catch 兜住过滤器自身的内部失败（见上方注释），而不影响 GraphQL/ws/rpc 分支。
   */
  private async handleHttp(
    exception: unknown,
    request: IdentityRequest | undefined,
    response: Response,
    host: ArgumentsHost,
    getProjectedException: () => LogExceptionProjection,
  ): Promise<void> {
    if (exception instanceof OopsError) {
      return this.handleOopsError(exception, request, response, host);
    }

    // 非 Oops：toErrorDescriptor 统一映射（与 GraphQL 分支共享规则）
    const descriptor = toErrorDescriptor(exception);
    if (descriptor) {
      this.logMappedException(exception, request, descriptor, false);
      this.captureNormalExceptionIfReportable(exception, host, descriptor);
      const { message, errors } = await this.publicTexts(exception, descriptor.errors, request);
      this.respond(
        response,
        descriptor.httpStatus,
        ApiRes.failure({
          code: descriptor.code,
          message,
          errors,
        }),
        request,
      );
      return;
    }

    // 只有未被识别的异常才交给 Sentry
    this.captureNormalExceptionIfReportable(exception, host, null);

    // 使用单一日誌投影边界安全提取 unknown 异常的属性
    const projected = getProjectedException();
    this.logger
      .error`(${request?.user?.uid})[${clientAddr(request)}] ${projected.name} ${projected.message} route=${routeForLog(request)} ${projected.value}`;

    // unexpected error, each error should be handled
    // Unknown errors have no authority to choose their public HTTP status.
    // Framework-native exceptions are normalized above by toErrorDescriptor;
    // anything reaching this branch must fail closed as 500 even if a raw or
    // forged object happens to expose a numeric `status` field.
    const status = HttpStatus.INTERNAL_SERVER_ERROR;
    const { message: publicMessage } = await this.publicTexts(exception, undefined, request);

    this.respond(response, status, { statusCode: status, message: publicMessage }, request);
  }

  /**
   * 唯一的 HTTP 响应写入点（三处 HTTP 写响应——toErrorDescriptor 分支、未知异常 500
   * 兜底、handleOopsError——都经过这里）。
   *
   * 为什么需要它：响应可能在过滤器执行到这里之前就已经提交（客户端提前断开连接时，
   * Bun/Node 的 HTTP 层会在响应中途抛错，framework 把这次抛错也路由给过滤器）。此时
   * 再调用 response.status().json() 会抛 `Cannot set headers after they are sent`。
   * 语义对齐 Nest 自带 BaseExceptionFilter 的 `isHeadersSent` / `end`：已提交的响应
   * 不再写 body，只尽力 end() 收尾；end() 本身失败也只记日志，绝不向上抛
   * （由 catchHttpOrGraphql 的 try/catch 兜底，这里提前处理是为了避免重复写日志）。
   */
  private respond(response: Response, status: number, body: unknown, request?: IdentityRequest): void {
    if (response.headersSent) {
      this.logger
        .warning`#respond response already committed, error body dropped status=${status} (${request?.user?.uid})[${clientAddr(request)}]`;
      try {
        response.end();
      } catch (endError) {
        this.logger.warning`#respond response.end() failed after headersSent ${endError}`;
      }
      return;
    }

    response.status(status).json(body);
  }

  /**
   * 统一日志入口：用 `toErrorDescriptor` 映射过的异常都走这里。
   *
   * - logLevel=error 时把原始 exception 附在末尾，保留 stack trace 便于排障
   * - 4xx (warning) 不带 stack，避免日志噪音
   * - GraphQL 上下文加 `<GraphqlRequest>` 前缀，方便在日志里按协议过滤
   */
  private logMappedException(
    exception: unknown,
    request: IdentityRequest | undefined,
    descriptor: HttpErrorDescriptor,
    isGraphql: boolean,
  ): void {
    const tag = isGraphql
      ? `<GraphqlRequest> (${request?.user?.uid})[${clientAddr(request)}]`
      : `(${request?.user?.uid})[${clientAddr(request)}]`;
    const name = getErrorName(exception);
    const text = (isGraphql ? undefined : routeNotFoundLogMessage(exception, request)) ?? descriptor.message;
    const message = [text, ...validationDetailsForLog(descriptor.errors)].join(' | ');
    const route = routeForLog(request);

    if (descriptor.logLevel === 'error') {
      this.logger
        .error`${tag} ${name}(${descriptor.httpStatus}) ${message} code=${descriptor.code} route=${route} ${exception}`;
    } else {
      this.logger.warning`${tag} ${name}(${descriptor.httpStatus}) ${message} code=${descriptor.code} route=${route}`;
    }
  }

  /**
   * 按协议边界严格解析请求对象：
   * - GraphQL：仅从 GqlExecutionContext.getContext() 提取 req/request/expressReq，
   *   绝不调用 switchToHttp().getRequest()（后者取到的是 resolver args[0] 即 parent，而非 HTTP request）。
   * - RPC：无 HTTP 请求上下文，返回 undefined。
   */
  private resolveRequest(host: ArgumentsHost): IdentityRequest | undefined {
    const hostType = host.getType<'http' | 'graphql' | 'rpc' | 'ws'>();
    if (hostType === 'rpc') {
      return undefined;
    }

    if (hostType === 'graphql') {
      try {
        const gqlCtx = GqlExecutionContext.create(host as unknown as ExecutionContext).getContext<{
          req?: IdentityRequest;
          request?: IdentityRequest;
          expressReq?: IdentityRequest;
        }>();
        return gqlCtx.req ?? gqlCtx.request ?? gqlCtx.expressReq;
      } catch {
        // Minimal GraphQL test hosts without Nest ExecutionContext fall back to RequestContext.
        return undefined;
      }
    }

    try {
      return host.switchToHttp().getRequest<IdentityRequest | undefined>();
    } catch {
      return undefined;
    }
  }

  /**
   * 选择性捕获异常到 Sentry
   * 业务异常（4xx Oops / Block）不应该被 Sentry 捕获，因为这些是预期的业务逻辑
   */
  private extractUserId(host: ArgumentsHost): string | undefined {
    const request = this.resolveRequest(host);
    return normalizeEnvValue(request?.user?.uid) ?? normalizeEnvValue(RequestContext.get<string>('userId'));
  }

  private captureNormalExceptionIfReportable(
    exception: unknown,
    host: ArgumentsHost,
    descriptor?: HttpErrorDescriptor | null,
  ): void {
    const reportable =
      descriptor !== undefined ? shouldReportDescriptorToSentry(descriptor) : shouldReportExceptionToSentry(exception);
    if (reportable) {
      this.captureExceptionBySentry(exception, host);
    }
  }

  private captureExceptionBySentry(exception: unknown, host: ArgumentsHost): void {
    const userId = this.extractUserId(host);
    const tags = host.getType() === 'rpc' ? { transport: 'rpc', miswired: 'true' } : undefined;
    captureFatalException(exception, {
      ...(userId !== undefined ? { userId } : {}),
      ...(tags !== undefined ? { tags } : {}),
    });
  }

  /**
   * 处理 OopsError，支持国际化翻译
   *
   * - httpStatus < 500: Oops / Block，warn 日志，不触发 Sentry
   * - httpStatus >= 500: Panic，error 日志，触发 Sentry
   */
  private async handleOopsError(
    exception: OopsError,
    request: IdentityRequest | undefined,
    response: Response,
    host: ArgumentsHost,
  ) {
    this.captureNormalExceptionIfReportable(exception, host);
    if (exception.isFatal()) {
      this.logger
        .error`(${request?.user?.uid})[${clientAddr(request)}] Oops.Panic ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    } else if (exception.httpStatus !== 422) {
      this.logger
        .warning`(${request?.user?.uid})[${clientAddr(request)}] Oops.Block(${exception.httpStatus}) ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    } else {
      this.logger
        .warning`(${request?.user?.uid})[${clientAddr(request)}] Oops ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    }

    const { message: translatedMessage } = await this.publicTexts(exception, undefined, request);

    this.respond(
      response,
      exception.httpStatus,
      ApiRes.failure({
        code: exception.getCombinedCode(),
        message: translatedMessage,
      }),
      request,
    );
  }

  /**
   * GraphQL extensions 契约（所有 GraphQL 错误路径都遵循）：
   * `{ code: string, httpStatus: number, userMessage: string, ...extras }`
   * iOS 客户端统一通过 extensions.httpStatus 判断登出/重试等行为，不依赖具体异常类型。
   * Oops 路径额外带 errorCode / businessCode（= oopsCode）；non-Oops 路径可能带 errors。
   */
  private async handleGraphqlOopsError(
    exception: OopsError,
    request: IdentityRequest | undefined,
    host: ArgumentsHost,
  ): Promise<never> {
    this.captureNormalExceptionIfReportable(exception, host);
    if (exception.isFatal()) {
      this.logger
        .error`(${request?.user?.uid})[${clientAddr(request)}] GraphQL Oops.Panic ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    } else if (exception.httpStatus !== 422) {
      this.logger
        .warning`(${request?.user?.uid})[${clientAddr(request)}] GraphQL Oops.Block(${exception.httpStatus}) ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    } else {
      this.logger
        .warning`(${request?.user?.uid})[${clientAddr(request)}] GraphQL Oops ${exception.getCombinedCode()} ${exception.internalDetails ?? '-'} route=${routeForLog(request)}`;
    }

    const { message: translatedMessage } = await this.publicTexts(exception, undefined, request);

    throw new GraphQLError(translatedMessage, {
      extensions: {
        code: exception.getCombinedCode(),
        httpStatus: exception.httpStatus,
        userMessage: translatedMessage,
        errorCode: exception.errorCode,
        businessCode: exception.oopsCode,
      },
    });
  }

  /**
   * 延迟获取 I18nService
   *
   * 【设计意图】
   * - INestApplication.get() 經 NestJS ExceptionsZone 包裝，服務不存在時會拋 UnknownElementException
   *   並觸發 process.exit(1)，外部 try/catch 無法接住。
   * - 改經 Nest 內建 ModuleRef（永遠註冊）取得選用服務，讓缺席時的 UnknownElementException
   *   能被 try/catch 安全接住並降級回 null，不影響既有 new AnyExceptionFilter(app) 簽名。
   * - 仍保留輕量測試替身（無 ModuleRef）回退 app.get() 的兼容性。
   */
  private getI18nService(): II18nService | null {
    if (this.i18nServiceRetrieved) {
      return this.i18nService;
    }

    if (!this.app) {
      return null;
    }

    this.i18nServiceRetrieved = true;

    try {
      // 使用字符串 token 获取服务，因为我们不想直接导入具体类
      const I18nServiceToken = 'I18nService';
      this.i18nService = this.resolveOptionalI18nService(I18nServiceToken);
      this.logger.debug`#getI18nService I18nService已启用`;
      return this.i18nService;
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.logger.warning`#getI18nService 获取失败: ${errorMsg}`;
      return null;
    }
  }

  private resolveOptionalI18nService(token: string): II18nService {
    let moduleRef: unknown;
    try {
      moduleRef = this.app?.get(ModuleRef);
    } catch {
      moduleRef = undefined;
    }

    if (moduleRef instanceof ModuleRef) {
      return moduleRef.get<II18nService>(token, { strict: false });
    }

    return (this.app as INestApplication).get<II18nService>(token, { strict: false });
  }

  /**
   * The only source of text for every HTTP and GraphQL response this filter writes. `toPublicError` first decides what
   * may be shown, independent of the translation switch; the translation service then picks the language.
   */
  private async publicTexts(
    exception: unknown,
    errors: unknown,
    request?: LocaleRequestLike,
  ): Promise<{ message: string; errors: unknown }> {
    const i18nService = this.getI18nService();
    const publicError = toPublicError(exception, i18nService?.publicMessagePolicy, {
      verbatim: isVerbatimErrorsRequest(request),
    });
    if (publicError.verbatim) return { message: publicError.source, errors };

    const message = await this.translate(publicError, i18nService, request);
    return { message, errors: toPublicErrors(errors, message) };
  }

  /** Falls back to `source`, which `toPublicError` has already cleared for users. */
  private async translate(
    { key, fallbackKey, source, sourceLocale }: PublicError,
    i18nService: II18nService | null,
    request?: LocaleRequestLike,
  ): Promise<string> {
    // Read on every error: the switch is hot-synced from the database. It governs dynamic translation only, but an
    // implementation that does not say it honours `staticOnly` would still call the model, so it is not called at all.
    const dynamic = SysEnv.I18N_EXCEPTION_ENABLED === true;
    if (!i18nService || (!dynamic && !i18nService.supportsStaticOnly)) return source;

    // A preset standing in for another key must not be cached as that key's translation.
    const presetForOtherKey = sourceLocale === PRESET_ERROR_SOURCE_LOCALE && key !== fallbackKey;
    const parsed = errorTranslationRequestSchema.safeParse({
      key,
      sourceMessage: source,
      targetLanguage: this.getLocaleFromRequest(request),
      ...(isCodeCacheableErrorKey(key) && !presetForOtherKey ? {} : { cacheableByCode: false }),
      ...(sourceLocale !== undefined ? { sourceLocale } : {}),
      fallbackKey,
      ...(dynamic ? {} : { staticOnly: true }),
    });
    if (!parsed.success) {
      const reason = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'root'}:${issue.message}`)
        .join(', ');
      this.logger.warning`#translate 非法翻譯請求，回退安全文案 key=${key} reason=${reason}`;
      return source;
    }

    try {
      const translated = await i18nService.translateErrorMessage(parsed.data);
      if (typeof translated !== 'string' || translated.trim().length === 0) {
        this.logger
          .warning`#translate 譯文為空或非法，回退原文 key=${key} reason=${translated === '' ? 'empty' : 'invalid_or_blank'}`;
        return source;
      }
      return translated;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warning`#translate 翻譯失敗，回退原文 key=${key} reason=${reason}`;
      return source;
    }
  }

  /**
   * 从请求中提取用户语言偏好
   *
   * 【设计意图】
   * - 优先 x-locale 请求头
   * - 兜底 authenticated identity claim: request.user.preferredLocale
   * - 不读取产品特定字段，如 request.user.language
   * - 不做任何 locale 规范化或验证
   * - 返回 null 表示没有可用语言信号
   * - 所有语言逻辑交给 i18nService 处理
   */
  private getLocaleFromRequest(request?: LocaleRequestLike): string | null {
    if (!request) {
      return null;
    }

    // A locale is a single value. Preserve the identity fallback for repeated headers.
    const xLocale = readHeader(request.headers, 'x-locale');

    if (typeof xLocale === 'string') {
      const trimmed = xLocale.trim();

      // 过滤空字符串和通配符
      if (trimmed && trimmed !== '*' && !trimmed.includes(',')) {
        return trimmed; // 原样返回：'zh-Hans', 'zh-hans', 'en', 'zh', ...
      }
    }

    const preferredLocale = request.user?.preferredLocale;
    if (typeof preferredLocale === 'string') {
      const trimmed = preferredLocale.trim();
      if (trimmed && trimmed !== '*') {
        return trimmed;
      }
    }

    return null;
  }
}

function maskConnectionParams(params: Record<string, unknown>) {
  const clone: Record<string, unknown> = { ...params };
  for (const key of Object.keys(clone)) {
    if (/authorization/i.test(key) && typeof clone[key] === 'string') {
      const value = clone[key];
      clone[key] = value.length > 20 ? `${value.slice(0, 20)}…` : value;
    }
  }
  return clone;
}
