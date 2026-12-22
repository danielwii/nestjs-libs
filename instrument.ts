/**
 * OpenTelemetry + LogTape Instrumentation (preload)
 *
 * 共享的初始化脚本，放在 nestjs-libs 中统一管理。
 *
 * 使用方式：
 *   bun --preload ./libs/instrument.ts src/main.ts
 *
 * 功能：
 * - LogTape 日志初始化（必须在所有模块 import 前完成）
 * - gRPC 请求自动 tracing + traceparent 传播
 * - 可选：Langfuse span 导出（AI 相关 span）
 * - 可选：Sentry 错误追踪（native `@sentry/bun`，仅错误追踪，不接管 OTel）
 *
 * OTel 策略：
 * - 独立 NodeSDK（Minimal + GrpcInstrumentation + 可选 HTTP instrumentation）始终负责 OTel traceId/context，
 *   Langfuse（LANGFUSE_ENABLED=true）作为额外 SpanProcessor 挂载；HTTP tracing 未开 APP_OTEL_HTTP_INSTRUMENTATION_ENABLED 时由 bootstrap.ts 的 otelTraceMiddleware 处理
 *
 * gRPC Trace 传播机制：
 * - 客户端通过 gRPC metadata 传递 traceparent header
 * - 格式：00-{traceId}-{spanId}-{flags}（W3C Trace Context 标准）
 * - GrpcInstrumentation 自动解析并创建 span
 * - 服务端通过 trace.getSpan(context.active()) 获取当前 span
 *
 * 环境变量：
 * - OTEL_LOG_LEVEL: OpenTelemetry 日志级别（设为 NONE 禁用）
 * - LANGFUSE_ENABLED: 启用 Langfuse（需要 @langfuse/otel）
 * - LANGFUSE_PUBLIC_KEY, LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL: Langfuse 配置
 * - LANGFUSE_EXPORT_FULL_STACK: opt-in 'true' 让 grpc / http / prisma scope 的 span
 *     也导出到 Langfuse（默认 scope='gen_ai' / 'ai' / 'chat'）。用于全栈 trace 关联 / RCA 场景。
 *     注意: prisma scope 由 caller 自己创 (manual `trace.getTracer('prisma')` 或
 *     `@opentelemetry/instrumentation-prisma`)，此文件不自动注册 Prisma instrumentation。
 *     http scope 依赖 APP_OTEL_HTTP_INSTRUMENTATION_ENABLED 同时打开 — 只设
 *     LANGFUSE_EXPORT_FULL_STACK 而不开 HTTP instrumentation 会启动时 warn 提示。
 * - APP_OTEL_HTTP_INSTRUMENTATION_ENABLED: opt-in 'true' 注册
 *     @opentelemetry/instrumentation-http (按需安装) 让 inbound/outbound HTTP 请求
 *     自动创建 span。默认不开（避免额外 per-request overhead + span 量上涨）。
 *     注意: span name 保持 OTel semconv 默认（method-only，如 "GET" / "POST"）。
 *     路由信息在 `http.target` / `url.path` 属性里，按属性聚合即可；需要路由模板
 *     (`GET /users/:id`) 的应用应注册框架层 instrumentation（NestJS / Express），
 *     由它在路由匹配后填 `http.route` 并 enrich span name。
 * - SENTRY_DSN: Sentry DSN（启用 Sentry 错误上报，仅结构化异常，OTel 仍由独立 NodeSDK 负责）
 *
 * 注意事项：
 * - 必须在 NestJS 启动前加载（使用 --preload）
 * - 使用 connectMicroservice 时需要 { inheritAppConfig: true } 使全局 interceptors 生效
 */

// ==================== Env Loading ====================
// 必须最先执行：加载 .env 文件到 process.env
// 在所有 Schema.Config / getLogger 之前
import { registerAiSdkOtel } from '@app/nest/boot/ai-sdk-otel';
import {
  createOtlpTraceProcessor,
  describeOtlpEndpoint,
  resolveOtelServiceName,
  resolveOtlpTraceExportConfig,
  resolveOtlpTraceProtocol,
} from '@app/nest/boot/otlp-trace-exporter';
import { configureLogging } from '@app/nest/logging';
import {
  attachSentryTransportMonitor,
  evaluateSentryStartupContract,
  installSentryProcessErrorHandlers,
  normalizeEnvValue,
  resolveSentryConfig,
  SentryStartupContractError,
  wrapSentryBeforeSend,
} from '@app/nest/sentry/sentry-runtime';

import {
  bindOtelFlush,
  flushOtel,
  isDefaultLangfuseLlmScope,
  isFullStackExtraScope,
  resolveAiSdkOtelMissingDependencyDiagnostic,
  resolveLangfuseBaseUrl,
} from './instrument-helpers';
import { sentryStructureOptions } from './sentry-structure';

import { config as dotenvConfig } from '@dotenvx/dotenvx';
import { getLogger } from '@logtape/logtape';
import { diag } from '@opentelemetry/api';
import { getStringFromEnv } from '@opentelemetry/core';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { BatchSpanProcessor, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import * as Sentry from '@sentry/bun';

import type { SentryStartupDiagnostic } from '@app/nest/sentry/sentry-runtime';
import type { SpanExporter } from '@opentelemetry/sdk-trace-base';

export { flushOtel };
export type { OtelFlushResult } from './instrument-helpers';

dotenvConfig({ path: '.env.local', override: false, ignore: ['MISSING_ENV_FILE'] });
dotenvConfig({ path: '.env', override: false, ignore: ['MISSING_ENV_FILE'] });

// ==================== LogTape ====================
// 必须在所有应用模块 import 前完成，确保模块顶层代码（如 env validation）的日志可见
await configureLogging();

// ==================== Suppress noisy warnings ====================
const originalEmit = process.emit.bind(process);
process.emit = ((event: string, ...args: unknown[]) => {
  if (event === 'warning') {
    const warning = args[0] as { name?: string } | undefined;
    if (warning?.name === 'DeprecationWarning' || warning?.name === 'TimeoutNegativeWarning') {
      return false;
    }
  }
  return originalEmit.apply(process, [event, ...args] as Parameters<typeof originalEmit>);
}) as typeof process.emit;

// ==================== Optional dependencies ====================
// require() + try/catch 是可选依赖的正确模式：包可能未安装，import() 会报类型错误
let GrpcInstrumentation: (new () => unknown) | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- optional dependency
  GrpcInstrumentation = require('@opentelemetry/instrumentation-grpc').GrpcInstrumentation;
} catch {
  // gRPC instrumentation not installed, skip
}

let HttpInstrumentation: (new (opts?: unknown) => unknown) | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- optional dependency
  HttpInstrumentation = require('@opentelemetry/instrumentation-http').HttpInstrumentation;
} catch {
  // HTTP instrumentation not installed, skip
}

let LangfuseSpanProcessor: (new (opts: unknown) => unknown) | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- optional dependency
  LangfuseSpanProcessor = require('@langfuse/otel').LangfuseSpanProcessor;
} catch {
  // Langfuse not installed, skip
}

let OTLPTraceExporter: (new (opts: { url: string; headers?: Record<string, string> }) => SpanExporter) | null = null;
if (resolveOtlpTraceProtocol().supported) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- optional dependency
    OTLPTraceExporter = require('@opentelemetry/exporter-trace-otlp-http').OTLPTraceExporter;
  } catch {
    // OTLP HTTP exporter not installed, skip
  }
}

// ==================== Loggers ====================
const otelLogger = getLogger(['instrument', 'OpenTelemetry']);
const langfuseLogger = getLogger(['instrument', 'Langfuse']);
const sentryLogger = getLogger(['instrument', 'Sentry']);

// ==================== Helpers ====================

/**
 * Minimal exporter for development
 * Creates spans for traceId generation but produces no output
 */
class MinimalSpanExporter implements SpanExporter {
  export(_spans: unknown[], resultCallback: (result: { code: number }) => void) {
    resultCallback({ code: 0 });
  }
  shutdown() {
    return Promise.resolve();
  }
}

function configureDiagLogLevel() {
  const logLevel = getStringFromEnv('OTEL_LOG_LEVEL');
  if (logLevel?.toUpperCase() === 'NONE') {
    if (typeof diag.disable === 'function') {
      diag.disable();
    }
  }
}

function createLangfuseProcessor(): unknown | null {
  const enabled = getStringFromEnv('LANGFUSE_ENABLED');
  if (enabled !== 'true') return null;
  const baseUrl = resolveLangfuseBaseUrl(getStringFromEnv('LANGFUSE_BASE_URL'), getStringFromEnv('LANGFUSE_BASEURL'));
  if (!LangfuseSpanProcessor) {
    langfuseLogger.warning`${'@langfuse/otel not available'}`;
    return null;
  }

  const publicKey = getStringFromEnv('LANGFUSE_PUBLIC_KEY');
  const secretKey = getStringFromEnv('LANGFUSE_SECRET_KEY');
  if (!publicKey || !secretKey || !baseUrl) {
    langfuseLogger.warning`${'missing credentials'}`;
    return null;
  }

  const environmentTag = getStringFromEnv('LANGFUSE_TRACING_ENVIRONMENT') ?? process.env.NODE_ENV ?? 'dev';
  const fullStack = getStringFromEnv('LANGFUSE_EXPORT_FULL_STACK') === 'true';
  langfuseLogger.info`${`enabled host=${baseUrl} env=${environmentTag} fullStack=${fullStack}`}`;

  // Default: export the AI SDK v7 `gen_ai` and custom `ai` / `chat` scopes.
  // Opt-in LANGFUSE_EXPORT_FULL_STACK=true also exports gRPC client + HTTP +
  // Prisma spans so cross-service traces show the full request path in Langfuse.
  const shouldExportSpan = ({ otelSpan }: { otelSpan: Record<string, unknown> }) => {
    const span = otelSpan as {
      instrumentationScope?: { name?: string };
      name?: string;
      ended?: boolean;
      attributes?: Record<string, unknown>;
      spanContext?: () => { traceId?: string };
      _spanContext?: { traceId?: string };
    };
    const scope = typeof span.instrumentationScope?.name === 'string' ? span.instrumentationScope.name : '';
    const spanName = span.name ?? 'unknown';
    const traceId = span.spanContext?.()?.traceId ?? span._spanContext?.traceId ?? ''; // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- runtime shape varies
    const shouldExport = isDefaultLangfuseLlmScope(scope) || (fullStack && isFullStackExtraScope(scope));
    // @langfuse/otel v5+ also evaluates shouldExportSpan in onStart() before trace attributes are attached.
    if (shouldExport && span.ended !== false) {
      const hasTraceInput = !!span.attributes?.['langfuse.trace.input'];
      const hasTraceName = !!span.attributes?.['langfuse.trace.name'];
      langfuseLogger.debug`${`[${traceId}] export scope=${scope} span=${spanName} hasTraceInput=${hasTraceInput} hasTraceName=${hasTraceName}`}`;
    }
    return shouldExport;
  };

  return new LangfuseSpanProcessor({ publicKey, secretKey, baseUrl, shouldExportSpan });
}

// ==================== Sentry 错误追踪（独立于 OTel） ====================

/**
 * Sentry 仅负责错误追踪，不接管 OTel。
 *
 * 之前 Sentry 接管 OTel（TracerProvider/Sampler），导致 tracesSampler 的采样率（prod 5%）
 * 同时影响 Langfuse——95% 的 span 在创建时就被丢弃，Langfuse 收不到 trace 元数据。
 * 现在 Sentry 和 OTel/Langfuse 彻底分离，各管各的。
 */
function emitSentryStartupDiagnostic(diagnostic: SentryStartupDiagnostic) {
  if (diagnostic.code === 'SENTRY_SKIPPED') {
    sentryLogger.debug`${diagnostic.message}`;
    return;
  }
  const line = `${diagnostic.code}: ${diagnostic.message}`;
  if (diagnostic.level === 'error') {
    sentryLogger.error`${line}`;
  } else if (diagnostic.level === 'warning') {
    sentryLogger.warning`${line}`;
  } else {
    sentryLogger.info`${line}`;
  }
}

function bootstrapSentry() {
  const config = resolveSentryConfig();
  const diagnostics = evaluateSentryStartupContract(config);
  for (const diagnostic of diagnostics) {
    emitSentryStartupDiagnostic(diagnostic);
  }

  const fatalDiagnostic = diagnostics.find((diagnostic) => diagnostic.fatal);
  if (fatalDiagnostic) {
    throw new SentryStartupContractError(fatalDiagnostic.code, fatalDiagnostic.message);
  }

  if (!config.dsn || diagnostics.some((diagnostic) => diagnostic.code === 'SENTRY_DSN_INVALID')) {
    return;
  }

  try {
    const structureOptions = sentryStructureOptions();
    const hasTracesSampleRateEnv = Object.prototype.hasOwnProperty.call(process.env, 'SENTRY_TRACES_SAMPLE_RATE');
    const rawTracesSampleRate = process.env.SENTRY_TRACES_SAMPLE_RATE;
    if (normalizeEnvValue(rawTracesSampleRate) !== undefined) {
      sentryLogger.warning`${'Ignoring SENTRY_TRACES_SAMPLE_RATE to keep Sentry error-only and prevent VercelAI tracing OOM'}`;
    }

    // Shield SENTRY_TRACES_SAMPLE_RATE during Sentry.init() so external env vars cannot re-enable tracing integrations.
    delete process.env.SENTRY_TRACES_SAMPLE_RATE;
    try {
      Sentry.init({
        dsn: config.dsn,
        // Always pass explicit string release ('' when resolved missing) so @sentry/node never re-reads raw whitespace
        // SENTRY_RELEASE from process.env while @sentry/core prepareEvent omits empty release strings on events.
        release: config.release ?? '',
        environment: config.environment,
        ...(config.serverName !== undefined ? { serverName: config.serverName } : {}),
        // [DOC-01 / DEF-10 C1] 严禁传入 `tracesSampleRate: 0`！
        // 在 @sentry/core 中 `hasSpansEnabled(options)` 判定条件为 `options.tracesSampleRate != null || !!options.tracesSampler`。
        // 传入 `0`（非 null/undefined）会让 `hasSpansEnabled` 返回 `true`，触发 @sentry/bun 挂载全部 32 个
        // tracing integrations（含 `VercelAI`，它会在 diagnostics_channel 上对多模态 Uint8Array 消息调用 JSON.stringify）。
        // 省略 `tracesSampleRate` 使 `hasSpansEnabled() === false`，仅加载错误追踪 integrations。
        // Only structure leaves the process (owner decision 2026-11-05): see sentry-structure.ts. Leaving tracesSampleRate,
        // tracesSampler and enableLogs out of these options is a premise of that file, not an omission.
        ...(structureOptions as unknown as Partial<Sentry.BunOptions>),
        beforeSend: wrapSentryBeforeSend(structureOptions.beforeSend) as unknown as Sentry.BunOptions['beforeSend'],
        // Remove Dedupe (drops distinct consecutive incidents) and SDK process error handlers
        // (OnUncaughtException/OnUnhandledRejection conflict with framework ignore rules and first-error latch;
        // unified single handler is mounted via installSentryProcessErrorHandlers).
        integrations: (defaults) => [
          ...defaults.filter(
            (integration) =>
              integration.name !== 'Dedupe' &&
              integration.name !== 'OnUncaughtException' &&
              integration.name !== 'OnUnhandledRejection',
          ),
          Sentry.bunRuntimeMetricsIntegration(),
        ],
      });
    } finally {
      if (hasTracesSampleRateEnv && rawTracesSampleRate !== undefined) {
        process.env.SENTRY_TRACES_SAMPLE_RATE = rawTracesSampleRate;
      } else {
        delete process.env.SENTRY_TRACES_SAMPLE_RATE;
      }
    }

    const client = Sentry.getClient();
    if (!client?.getDsn()) {
      sentryLogger.error`${'SENTRY_INIT_FAILED: Sentry client did not initialize with a valid DSN'}`;
      if (config.required) {
        throw new SentryStartupContractError('SENTRY_INIT_FAILED', 'Sentry client failed to initialize');
      }
      return;
    }

    attachSentryTransportMonitor(client);
    installSentryProcessErrorHandlers();
    sentryLogger.info`${`enabled (errors only, structure only, native bun) server=${config.serverName ?? 'unknown'} env=${config.environment}`}`;
  } catch (error) {
    if (error instanceof SentryStartupContractError) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    sentryLogger.error`${`SENTRY_INIT_FAILED: init failed (${reason})`}`;
    if (config.required) {
      throw new SentryStartupContractError('SENTRY_INIT_FAILED', `Sentry init failed: ${reason}`);
    }
  }
}

// ==================== OTel：独立 NodeSDK（Langfuse + gRPC） ====================

/**
 * 独立的 OTel pipeline，不受 Sentry 采样率影响。
 * 所有 span 100% recording → shouldExportSpan 默认只导出 scope='gen_ai' / 'ai' / 'chat' 给 Langfuse。
 */
function bootstrapOtel(langfuseProcessor: unknown | null, otlpProcessor: unknown | null) {
  const spanProcessors: unknown[] = [];
  if (langfuseProcessor) spanProcessors.push(langfuseProcessor);
  if (otlpProcessor) spanProcessors.push(otlpProcessor);
  if (spanProcessors.length === 0) {
    otelLogger.debug`${'no processors, using minimal exporter'}`;
    spanProcessors.push(new SimpleSpanProcessor(new MinimalSpanExporter()));
  }

  // HTTP instrumentation is opt-in via APP_OTEL_HTTP_INSTRUMENTATION_ENABLED=true.
  // Adds measurable per-request overhead + a non-trivial span volume — default off
  // preserves the historical behavior. Apps that want full http→grpc→llm trace
  // correlation (typical RCA / observability use case) opt in.
  //
  // Env name uses APP_ prefix to avoid the OTEL_* namespace reserved by the
  // OpenTelemetry SDK spec (future spec additions could otherwise silently collide).
  const httpInstrumentationEnabled = getStringFromEnv('APP_OTEL_HTTP_INSTRUMENTATION_ENABLED') === 'true';

  // Coupling guard: LANGFUSE_EXPORT_FULL_STACK=true expects HTTP scope spans to
  // exist; if HTTP instrumentation isn't enabled, the http allowlist entry is
  // dead and Langfuse won't show the http layer of the trace. Warn explicitly so
  // operators don't think full-stack export is broken.
  if (langfuseProcessor) {
    const fullStackOn = getStringFromEnv('LANGFUSE_EXPORT_FULL_STACK') === 'true';
    if (fullStackOn && !httpInstrumentationEnabled) {
      otelLogger.warning`${'LANGFUSE_EXPORT_FULL_STACK=true but HTTP instrumentation is off — no spans from @opentelemetry/instrumentation-http will be created or exported. Set APP_OTEL_HTTP_INSTRUMENTATION_ENABLED=true to enable.'}`;
    }
  }

  const instrumentations: unknown[] = [];
  if (GrpcInstrumentation) instrumentations.push(new GrpcInstrumentation());
  if (httpInstrumentationEnabled && HttpInstrumentation) {
    // Span name stays at OTel semconv default ("GET" / "POST" / ...) — method only.
    //
    // Why not enrich with the path here:
    // - HTTP instrumentation has no router context (Express/Nest haven't matched
    //   the route yet when this fires). Any path embedded in span name is either
    //   the raw URL (cardinality bomb: `/users/123` / `/users/456` / …) or a
    //   regex-sanitized approximation (false positives on slugs, false negatives
    //   on unfamiliar ID formats).
    // - OTel semantic conventions say span name should be `{method} {http.route}`
    //   where `http.route` is the route template — that's the **framework
    //   instrumentation's** job (e.g. `@opentelemetry/instrumentation-nestjs-core`),
    //   not the HTTP layer's.
    // - Path / target is still available on the span via standard attributes
    //   (`http.target`, `url.path`, eventually `http.route`). Dashboards group
    //   by attribute when they need per-route p99.
    //
    // Apps that want span name like `GET /users/:id` should install framework
    // instrumentation that resolves the route template and enriches the span.
    instrumentations.push(new HttpInstrumentation());
  } else if (httpInstrumentationEnabled && !HttpInstrumentation) {
    otelLogger.warning`${'APP_OTEL_HTTP_INSTRUMENTATION_ENABLED=true but @opentelemetry/instrumentation-http not installed'}`;
  }

  const serviceName = resolveOtelServiceName();

  const sdk = new NodeSDK({
    serviceName,
    spanProcessors: spanProcessors as never[],
    instrumentations: instrumentations as never[],
    autoDetectResources: false,
    resourceDetectors: [],
    // Left out, NodeSDK exports metrics and logs to http://localhost:4318 as soon as anything records one, and
    // `sdk.shutdown()` then retries against nothing for seconds. Off unless the standard variable asks for an exporter.
    metricReaders: getStringFromEnv('OTEL_METRICS_EXPORTER') ? undefined : [],
    logRecordProcessors: getStringFromEnv('OTEL_LOGS_EXPORTER') ? undefined : [],
  });

  try {
    sdk.start();
    const aiSdkOtel = registerAiSdkOtel();
    if (aiSdkOtel.status === 'registered') {
      otelLogger.info`${'AI SDK OTel integration registered'}`;
    } else if (aiSdkOtel.status === 'already_registered') {
      otelLogger.debug`${'AI SDK OTel integration already registered'}`;
    } else if (aiSdkOtel.status === 'dependency_missing') {
      const diagnostic = resolveAiSdkOtelMissingDependencyDiagnostic(aiSdkOtel.packageName, langfuseProcessor !== null);
      if (diagnostic.severity === 'warning') {
        otelLogger.warning`${diagnostic.message}`;
      } else {
        otelLogger.debug`${diagnostic.message}`;
      }
    } else {
      otelLogger.error`AI SDK OTel integration failed: ${aiSdkOtel.error}`;
    }
    const httpLabel = httpInstrumentationEnabled && HttpInstrumentation ? ' + HTTP' : '';
    const otlpLabel = otlpProcessor ? ' + OTLP' : '';
    otelLogger.info`${`started service=${serviceName}${GrpcInstrumentation ? ' + gRPC' : ''}${httpLabel}${langfuseProcessor ? ' + Langfuse' : ''}${otlpLabel}`}`;
  } catch (error) {
    otelLogger.error`${`failed: ${error instanceof Error ? error.message : String(error)}`}`;
    return;
  }

  bindOtelFlush(
    () => sdk.shutdown(),
    (reason) => {
      otelLogger.error`${`shutdown failed: ${reason}`}`;
    },
  );

  process.once('SIGTERM', () => void flushOtel());
  process.once('beforeExit', () => void flushOtel());
}

// ==================== Bootstrap ====================

function bootstrapTracing() {
  configureDiagLogLevel();

  // Sentry：仅错误追踪，不接管 OTel（无条件进入配置决议与启动守卫）
  bootstrapSentry();

  // OTel：独立 pipeline，Langfuse / OTLP 可并行导出
  const langfuseProcessor = createLangfuseProcessor();
  const otlpConfig = resolveOtlpTraceExportConfig();
  const otlpProcessor = otlpConfig.enabled
    ? createOtlpTraceProcessor(otlpConfig, { OTLPTraceExporter, BatchSpanProcessor })
    : null;
  if (!otlpConfig.enabled) {
    if (otlpConfig.warning) {
      otelLogger.warning`${otlpConfig.warning}`;
    }
  } else {
    if (otlpProcessor) {
      otelLogger.info`${`OTLP exporter enabled endpoint=${describeOtlpEndpoint(otlpConfig.endpoint)} headers=${Object.keys(otlpConfig.headers).length}`}`;
    } else {
      otelLogger.warning`${`OTLP trace endpoint configured (${describeOtlpEndpoint(otlpConfig.endpoint)}) but @opentelemetry/exporter-trace-otlp-http is not installed`}`;
    }
  }
  bootstrapOtel(langfuseProcessor, otlpProcessor);
}

bootstrapTracing();
