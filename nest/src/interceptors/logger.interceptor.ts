import { HttpException } from '@nestjs/common';
import { GqlExecutionContext } from '@nestjs/graphql';

import { SysEnv } from '@app/env';
import { projectExceptionForLog } from '@app/nest/exceptions/exception-log-projection';
import { OopsError } from '@app/nest/exceptions/oops-error';
import { RequestContext } from '@app/nest/trace/request-context';
import { getAppLogger } from '@app/utils/app-logger';

import { nameOwnServerSpanByRoute } from '../middleware/otel-trace.middleware';
import { normalizeHeadersForLog, normalizePayloadForLog, requestRouteForLog } from './log-redaction';

import { context, trace } from '@opentelemetry/api';
import * as _ from 'radash';
import { catchError, finalize } from 'rxjs';

import type { IdentityRequest } from '../types/identity.interface';
import type { LogSafePayloadValue } from './log-redaction';
import type { CallHandler, ExecutionContext, NestInterceptor } from '@nestjs/common';
import type { Request } from 'express';
import type { Observable } from 'rxjs';

/**
 * 是否为「预期业务异常」：`OopsError` 且非 fatal（httpStatus < 500）。
 *
 * 与 exception filter 契约一致：只认 `instanceof OopsError`，不看 plain shape。
 * 用 `httpStatus` 字段判断 fatal，避免在 logging 路径调用可能带副作用的 method。
 *
 * @internal exported for testing
 */
export function isExpectedOopsError(error: unknown): boolean {
  return error instanceof OopsError && error.httpStatus < 500;
}

function isNotFoundError(error: unknown): boolean {
  if (error instanceof OopsError) {
    return error.httpStatus === 404;
  }
  if (error instanceof HttpException) {
    return error.getStatus() === 404;
  }
  return (error as { status?: unknown } | null)?.status === 404;
}

/** What the request-entry log writes about a payload by default: sizes only, no keys and no values. */
export interface PayloadSummary {
  /** Number of top-level keys (object) or items (array). */
  topLevelKeys: number;
  /** Length of the payload's JSON form (byte length for binary); `null` when unserializable or measured via `wireBytes`. */
  payloadLength: number | null;
  /** HTTP `Content-Length` wire byte count when used in place of re-serializing `req.body` via `JSON.stringify`. */
  wireBytes?: number;
}

function countTopLevelKeys(value: unknown): number {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return 0;
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  if (typeof value === 'object' && value !== null) {
    return Object.keys(value).length;
  }
  return 0;
}

function parseContentLength(raw: string | string[] | undefined): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function snapshotHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    copy[key] = Array.isArray(value) ? [...value] : value;
  }
  return copy;
}

function summarizeHttpBodyAtEntry(
  rawBody: unknown,
  contentLengthHeader: string | string[] | undefined,
): PayloadSummary {
  if (rawBody instanceof ArrayBuffer || ArrayBuffer.isView(rawBody)) {
    return { topLevelKeys: 0, payloadLength: rawBody.byteLength };
  }
  const contentLength = parseContentLength(contentLengthHeader);
  if (contentLength !== null) {
    // 单独以 wireBytes 记录 Content-Length（网络字节数，含未解析的 multipart 上传 / 多字节 UTF-8 / 传输压缩），不与 JSON UTF-16 长度混用
    return { topLevelKeys: countTopLevelKeys(rawBody), payloadLength: null, wireBytes: contentLength };
  }
  if (rawBody === undefined) {
    // 保留与原 summarizePayload(req.body ?? {}) 一致的输出，避免无 body 且无 Content-Length 的 GET/DELETE 调 JSON.stringify
    return { topLevelKeys: 0, payloadLength: 2 };
  }
  return summarizePayload(rawBody);
}

function summarizePayload(value: unknown): PayloadSummary {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    return { topLevelKeys: 0, payloadLength: value.byteLength };
  }
  const topLevelKeys = countTopLevelKeys(value);
  try {
    // JSON.stringify returns undefined (not a string) for values such as `undefined` or a bare function
    const json = JSON.stringify(value) as string | undefined;
    return { topLevelKeys, payloadLength: json?.length ?? null };
  } catch {
    // circular structures and BigInt values cannot be serialized
    return { topLevelKeys, payloadLength: null };
  }
}

export interface LoggerInterceptorOptions {
  /**
   * Write request / RPC payload values to the log (credential-like keys and oversized values are still masked).
   * Off by default: the entry log then carries only the top-level key count and the payload length.
   * When not set, the typed `SysEnv.LOG_REQUEST_PAYLOADS` deployment setting (default false) decides.
   */
  logPayloadValues?: boolean;
}

export class LoggerInterceptor implements NestInterceptor {
  private readonly logger = getAppLogger('LoggerInterceptor');

  constructor(private readonly options: LoggerInterceptorOptions = {}) {}

  private shouldLogPayloadValues(): boolean {
    return this.options.logPayloadValues ?? SysEnv.LOG_REQUEST_PAYLOADS;
  }

  /**
   * The only place a request or RPC payload is turned into something loggable: a summary unless the application
   * explicitly asked for values.
   */
  private payloadForLog(value: unknown): LogSafePayloadValue | PayloadSummary {
    return this.shouldLogPayloadValues() ? normalizePayloadForLog(value) : summarizePayload(value);
  }

  public intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> | Promise<Observable<unknown>> {
    // 注意：Subscription 必须直接返回原始结果，任何额外的 pipe 都会把 AsyncIterator 变成 Observable，
    // 导致 graphql-transport-ws 收到 {} 而不是流式数据。
    // NestJS switchToHttp() 在 GraphQL 场景返回空对象，类型声明为可空
    let req: IdentityRequest | undefined = ctx.switchToHttp().getRequest<IdentityRequest | undefined>();

    const isGraphql = ctx.getType<'http' | 'graphql'>() === 'graphql';
    const gqlExecutionContext = isGraphql ? GqlExecutionContext.create(ctx) : null;
    const gqlOperation = gqlExecutionContext?.getInfo()?.operation?.operation ?? null;

    // NestJS GraphQL 请求时 switchToHttp().getRequest() 返回空对象，需要从 GqlContext 获取

    if (!req && gqlExecutionContext) {
      const gqlContext = gqlExecutionContext.getContext<Record<string, unknown>>();
      req = gqlContext.req as IdentityRequest | undefined;

      if (req) {
        const ua = req.headers['user-agent'];
        this.logger
          .info`-> #${ctx.getClass().name}.${ctx.getHandler().name} isGraphql=${isGraphql} gqlOperation=${gqlOperation} ua=${ua}`;
      }
    }

    if (gqlOperation === 'subscription' && gqlExecutionContext) {
      const gqlInfo = gqlExecutionContext.getInfo();
      const handlerName = gqlInfo?.fieldName ?? ctx.getHandler().name ?? 'anonymous';
      const wsReq = (gqlExecutionContext.getContext<Record<string, unknown>>().req ?? {}) as Omit<
        Request,
        'headers'
      > & {
        headers?: Record<string, unknown>;
      };
      const wsUa = wsReq.headers?.['user-agent'];
      if (this.logger.isEnabledFor('debug')) {
        this.logger
          .debug`-> (subscription) #${ctx.getClass().name}.${handlerName} ua=${wsUa} headers=${maskWsHeaders(wsReq.headers)}`;
      }
      const result = next.handle();
      const rawResult: unknown = result;
      let constructorName = typeof rawResult;
      let hasAsyncIterator = false;
      let hasSubscribe = false;

      if (typeof rawResult === 'object' && rawResult !== null) {
        const ctor = Reflect.get(rawResult, 'constructor');
        if (ctor && typeof ctor === 'function' && typeof ctor.name === 'string') {
          constructorName = ctor.name;
        }
        hasAsyncIterator = typeof Reflect.get(rawResult, Symbol.asyncIterator) === 'function';
        hasSubscribe = typeof Reflect.get(rawResult, 'subscribe') === 'function';
      }

      this.logger
        .debug`<- (subscription) #${ctx.getClass().name}.${handlerName} resultType=${typeof result} constructor=${constructorName} hasAsyncIterator=${hasAsyncIterator} hasSubscribe=${hasSubscribe}`;
      return result;
    }

    // gRPC request handling
    if (ctx.getType() === 'rpc') {
      return this.handleRpcRequest(ctx, next);
    }

    // ws subscription request - NestJS 某些场景下 req 可能为空

    if (!req) {
      this.logger
        .warning`Request object is empty, skipping logging for ${ctx.getClass().name}.${ctx.getHandler().name}`;
      return next.handle();
    }

    // 到这里 Express 已匹配路由：日志和 span 名都用路由模板，不用原始 URL（路径段 / 查询串可能带凭据，
    // 见 requestRouteForLog）。先给 otelTraceMiddleware 自建的 span 改名，handler 里的日志 spanName 才带模板。
    const route = requestRouteForLog(req);
    nameOwnServerSpanByRoute(req);

    // Express 的 req.ips 是每次读取都会重算 proxyaddr.all() 的 getter，入口只读一次并浅拷贝复用。
    const rawIps = req.ips;
    // 获取客户端真实 IP：优先使用 Cloudflare cf-connecting-ip，其次 x-forwarded-for，最后 req.ip
    const cfConnectingIp = req.headers['cf-connecting-ip'];
    const realIp =
      typeof cfConnectingIp === 'string' ? cfConnectingIp : (req.headers['x-forwarded-for'] ?? req.ip ?? rawIps[0]);
    const ipAddress = Array.isArray(realIp) ? realIp.at(0) : realIp;

    // CF-Ray 用于 Cloudflare 日志追踪
    const cfRay = req.headers['cf-ray'];
    // 入口阶段捕获一致的客户端入参元数据（headers / queryKeys / ips / hostname / body 摘要），
    // 有 Content-Length 或无 body 时 O(1) 完成（零 JSON.stringify）；高开销的 headers HMAC 脱敏推迟到非 404 异常分支。
    const entryHeaders = snapshotHeaders(req.headers);
    const entryQueryKeys = Object.keys(req.query);
    const entryIps = Array.isArray(rawIps) ? [...rawIps] : rawIps;
    const entryHostname = req.hostname;
    const entryBodySummary: LogSafePayloadValue | PayloadSummary = this.shouldLogPayloadValues()
      ? normalizePayloadForLog(req.body ?? {})
      : summarizeHttpBodyAtEntry(req.body, req.headers['content-length']);
    const buildErrorInfo = () => ({
      // 路由模板（未匹配时为去掉查询串的路径）；路径参数的值不写，参数名已在模板里
      path: route,
      body: entryBodySummary,
      // 查询串只写参数名，值可能是凭据
      queryKeys: entryQueryKeys,
      headers: normalizeHeadersForLog(entryHeaders),
      /*
            raw: req.raw,
            id: req.id,
            */
      ip: ipAddress !== '::1' ? ipAddress?.replace(/:\d+$/, '') : ipAddress,
      // parsedIp: ip.toBuffer(req.ip).toString('utf8'),
      ips: entryIps,
      hostname: entryHostname,
      // isMobile: req.isMobile,
      // sessionID: req.sessionID,
      // signedCookies: req.signedCookies,
      // session: req.session,
    });

    const uid = req.user?.uid;
    // handler.name 在 OpenTelemetry 插件下可能为空字符串或被覆盖

    const TAG = `(${uid ?? 'anonymous'}) #${ctx.getClass().name}.${ctx.getHandler().name || 'anonymous'}`;

    // 健康检查路径，跳过日志记录

    const isHealthCheck = req.path.startsWith('/health') || req.path === '/';

    const currentSpan = trace.getSpan(context.active());
    const spanTraceId = currentSpan?.spanContext().traceId;
    const headerTraceId = typeof req.headers['x-trace-id'] === 'string' ? req.headers['x-trace-id'].trim() : undefined;
    const traceId = spanTraceId ?? headerTraceId ?? `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const userIdFromRequest = req.user?.userId;

    return RequestContext.run({ traceId, userId: userIdFromRequest ?? null }, () => {
      if (!isHealthCheck) {
        this.logger
          .debug`-> ${TAG} call... ip=${ipAddress} cfRay=${cfRay} ${req.method} ${route} ua=${req.headers['user-agent']}`;
      }

      const now = Date.now();
      return next.handle().pipe(
        finalize(() => {
          if (!isHealthCheck) {
            this.logger.debug`<- ${TAG} spent ${Date.now() - now}ms`;
          }
        }),
        catchError((e) => {
          if (!isNotFoundError(e)) {
            const safeError = projectExceptionForLog(e).value;
            try {
              this.logger.warning`${TAG} ${buildErrorInfo()}: ${safeError}`;
            } catch (logError) {
              this.logger.warning`${TAG} failed to build error log context (${logError}): ${safeError}`;
            }
          }
          throw e;
        }),
      );
    });
  }

  /**
   * Handle gRPC/RPC requests with logging and tracing
   *
   * gRPC trace propagation via metadata:
   * - Client sends `traceparent` header in gRPC metadata
   * - Format: "00-{traceId}-{spanId}-{flags}" (W3C Trace Context)
   * - We extract traceId from metadata or OpenTelemetry span
   *
   * 日志格式与 HTTP 保持一致：
   * -> (rpc) #Class.method call... data={...}
   * <- (rpc) #Class.method spent Xms
   */
  private handleRpcRequest(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const rpcCtx = ctx.switchToRpc();
    const data = rpcCtx.getData();
    const rpcContext = rpcCtx.getContext();

    const className = ctx.getClass().name;
    const handlerName = ctx.getHandler().name;
    const TAG = `(rpc) #${className}.${handlerName}`;

    // Extract traceId from gRPC metadata or OpenTelemetry span
    const traceId = this.extractGrpcTraceId(rpcContext);

    return RequestContext.run({ traceId, userId: null }, () => {
      // 仅在 debug 级别启用时同步快照入参摘要/脱敏：既避免非 debug 环境白跑 JSON.stringify，
      // 又防止缓冲 sink 延迟求值把 handler 原地修改后的 data 记成入参。
      if (this.logger.isEnabledFor('debug')) {
        const logSafeData = this.payloadForLog(data);
        this.logger.debug`-> ${TAG} call... data=${logSafeData}`;
      }

      const now = Date.now();
      return next.handle().pipe(
        finalize(() => {
          this.logger.debug`<- ${TAG} spent ${Date.now() - now}ms`;
        }),
        catchError((e) => {
          // 非 fatal OopsError 是预期拒绝（如 MG40001 设备离线），用 warn 级别避免
          // 污染 Sentry/Loki ERROR 信号。Oops.Panic 和 unknown 仍按 error 级别。
          if (isExpectedOopsError(e)) {
            this.logger.warning`${TAG} expected: ${e}`;
          } else {
            this.logger.error`${TAG} error: ${projectExceptionForLog(e).value}`;
          }
          throw e;
        }),
      );
    });
  }

  /**
   * Extract traceId from gRPC metadata or OpenTelemetry span
   *
   * Priority:
   * 1. OpenTelemetry active span (if gRPC instrumentation enabled)
   * 2. gRPC metadata `traceparent` header (W3C format: 00-{traceId}-{spanId}-{flags})
   * 3. gRPC metadata `x-trace-id` header (custom header)
   * 4. Generate new traceId
   */
  private extractGrpcTraceId(rpcContext: unknown): string {
    // 1. Try OpenTelemetry span first (requires @opentelemetry/instrumentation-grpc)
    const currentSpan = trace.getSpan(context.active());
    const spanTraceId = currentSpan?.spanContext().traceId;
    if (spanTraceId) {
      return spanTraceId;
    }

    // 2. Try gRPC metadata (fallback if no OpenTelemetry instrumentation)
    // NestJS gRPC context is a @grpc/grpc-js Metadata object
    const metadata = rpcContext as { get?: (key: string) => string[] } | undefined;
    if (metadata?.get) {
      // Try W3C traceparent format: "00-{traceId}-{spanId}-{flags}"
      const traceparent = metadata.get('traceparent')[0];
      if (traceparent) {
        const parts = traceparent.split('-');
        if (parts.length >= 2 && parts[1]?.length === 32) {
          return parts[1];
        }
      }

      // Try custom x-trace-id header
      const xTraceId = metadata.get('x-trace-id')[0];
      if (xTraceId) {
        return xTraceId.trim();
      }
    }

    // 3. Generate new traceId
    return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
}

function maskWsHeaders(headers?: Record<string, unknown>) {
  return normalizeHeadersForLog(headers);
}
