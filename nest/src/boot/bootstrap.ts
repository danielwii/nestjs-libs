import { Module, StandardSchemaValidationPipe, ValidationPipe } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { Transport } from '@nestjs/microservices';

import { SysEnv } from '@app/env';
import { validateLLMConfiguration } from '@app/features/llm';
import { BootModule } from '@app/nest/boot/boot.module';
import { addDescriptorSetReflection } from '@app/nest/boot/grpc-bootstrap';
import { addGrpcHealthService } from '@app/nest/boot/grpc-health';
import { runApp } from '@app/nest/boot/lifecycle';
import { clearGrpcMicroserviceRef, setGrpcMicroserviceRef, shutdownState } from '@app/nest/boot/shutdown-state';
import { doMigration } from '@app/nest/common/migration';
import { AnyExceptionFilter } from '@app/nest/exceptions/any-exception.filter';
import { GrpcExceptionFilter } from '@app/nest/exceptions/grpc-exception.filter';
import { Oops } from '@app/nest/exceptions/oops';
import { getConfiguredGrpcServiceToken, GrpcServiceTokenGuard } from '@app/nest/guards';
import { GraphqlAwareClassSerializerInterceptor } from '@app/nest/interceptors/graphql-aware-class-serializer.interceptor';
import { LoggerInterceptor } from '@app/nest/interceptors/logger.interceptor';
import { VisitorInterceptor } from '@app/nest/interceptors/visitor.interceptor';
import { configureLogging, LogtapeNestLogger } from '@app/nest/logging';
import { otelTraceMiddleware } from '@app/nest/middleware/otel-trace.middleware';
import { getAppLogger } from '@app/utils/app-logger';
import { normalizeTimezone } from '@app/utils/datetime';
import { maskSecret } from '@app/utils/security';

import { resolveInboundSchema } from '../contract';
import { createAccessLogMiddleware } from './access-log';
import { createSchedulerShutdownDecorator } from './scheduler-drain';
import { applySecurityHeaders } from './security-headers';

import os from 'node:os';

import compression from 'compression';
import { RedisStore } from 'connect-redis';
import cookieParser from 'cookie-parser';
import { json } from 'express';
import session from 'express-session';
import { graphqlUploadExpress } from 'graphql-upload-ts';
import { createClient } from 'redis';
import responseTime from 'response-time';

import type { SecurityHeadersOptions } from './security-headers';
import type { SysEnvConfigKey } from '@app/env';
import type { Server } from '@grpc/grpc-js';
import type { PackageDefinition } from '@grpc/proto-loader';
import type {
  ArgumentMetadata,
  DynamicModule,
  ForwardReference,
  INestApplication,
  INestMicroservice,
  LogLevel,
  NestInterceptor,
  PipeTransform,
  StandardSchemaValidationPipeOptions,
  Type,
} from '@nestjs/common';
import type { MicroserviceOptions } from '@nestjs/microservices';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

const bootstrapLogger = getAppLogger('boot', 'Bootstrap');

type IEntryNestModule = Type<unknown> | DynamicModule | ForwardReference | Promise<IEntryNestModule>;

/**
 * 包装用户的 AppModule，自动注入 BootModule
 */
export function wrapWithBootModule(AppModule: IEntryNestModule): Type<unknown> {
  @Module({
    imports: [BootModule, AppModule as Type<unknown>],
  })
  class WrappedAppModule {}
  return WrappedAppModule;
}

const allLogLevels: LogLevel[] = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'];
const GLOBAL_VALIDATION_PIPE_OPTIONS = { enableDebugMessages: true, transform: true, whitelist: true } as const;

export type BootstrapMode = 'api' | 'grpc' | 'scheduler';

export type ValidationMode = 'standard-schema' | 'legacy';

export type MissingSchemaPolicy = 'allow' | 'reject';

export interface AppStandardSchemaValidationPipeOptions extends StandardSchemaValidationPipeOptions {
  /**
   * 当入站参数（`@Body` / `@Query` / `@Param` / GraphQL `@Args`）的 `metatype` 是自定义 DTO 类，
   * 但既未在参数上绑定 `{ schema }`、类自身也无 `static schema` 时的处置策略：
   * - `'allow'`（迁移期默认）：原样放行，配合静态覆盖率门禁 `collectInboundContractCoverage` 分批推进存量迁移（Expand -> Contract）。
   * - `'reject'`（终态 Default-Deny）：立即抛出 `Oops.Panic.Config` 拒绝请求，封死运行时静默裸奔漏洞。
   */
  missingSchema?: MissingSchemaPolicy;
}

export interface BootstrapOptions {
  /** 启动模式：api（默认）、grpc、scheduler */
  mode?: BootstrapMode;
  packageJson?: {
    name: string;
    version: string;
  };
  /**
   * 本进程启动前必须非空的 SysEnv 配置字段（= process.env key）。
   *
   * - 类型为 {@link SysEnvConfigKey}：只能填 AbstractEnvironmentVariables 上的配置名，拼写错误在编译期暴露
   * - 与 mode 无关（api / grpc / scheduler 均校验）；共享 env 字段默认 optional，由各 app 在此声明硬依赖
   * - 判空：`process.env[name]` 缺失或 trim 后为空 → Panic.Config（crashloop）
   *
   * @example
   * ```ts
   * requiredEnvs: ['AI_GOOGLE_VERTEX_API_KEY']
   * ```
   */
  requiredEnvs?: readonly SysEnvConfigKey[];
  /** gRPC 微服务配置。api 模式下可选，grpc 模式下必需 */
  grpc?: {
    package: string | string[];
    protoPath: string | string[];
    /** 预编译 FileDescriptorSet 路径（启用 reflection + health） */
    descriptorSetPath?: string;
    /** gRPC 服务端口，默认从 SysEnv.GRPC_PORT 读取 */
    port?: number;
    /** proto-loader 选项 */
    loader?: object;
    /** 是否启用 gRPC reflection，默认 true */
    reflection?: boolean;
    /** 服务端可接收的单条消息上限（字节）。不设则不传给 grpc-js，沿用它的默认值（4 MiB）；超限的请求整条被拒（RESOURCE_EXHAUSTED）。 */
    maxReceiveMessageLength?: number;
    /** 服务端可发送的单条消息上限（字节）。不设则不传给 grpc-js，沿用它的默认值（不限）。 */
    maxSendMessageLength?: number;
  };
  /** 服务提供者标识（grpc 模式，用于异常追踪），默认从 grpc.package 提取 */
  grpcProvider?: string;
  /** HTTP 端口（grpc 模式下用于健康检查），默认从 SysEnv.PORT 读取 */
  httpPort?: number;
  /**
   * api 模式的 HTTP 安全响应头：不给就用 `API_SECURITY_HEADERS`；`defaults` 整份替换它，`routes` 按路径前缀换一份。
   * grpc、scheduler 模式不挂 helmet，这一项不起作用。参数写错时启动失败（`Oops.Panic.Config`）。
   */
  securityHeaders?: SecurityHeadersOptions;
  /**
   * 是否在 api 模式下挂载应用层 Express `compression` 中间件（默认 `true`）。
   * 前置边缘代理/CDN（如 Cloudflare）已负责压缩时可设为 `false`，避免应用进程事件循环重复做 zlib 压缩。
   * grpc、scheduler 模式不挂 compression，这一项不起作用。
   */
  compression?: boolean;
  /**
   * 全域 Standard Schema 校验管道配置。
   * - 默认：启用 NestJS 12 原生 StandardSchemaValidationPipe（自动拾取 @Body({ schema }), @Args({ schema }) 及 static schema）
   * - 设为 false：完全停用 StandardSchemaValidationPipe
   * - 传入 AppStandardSchemaValidationPipeOptions：自定义 Standard Schema 管道的配置（如 missingSchema: 'reject'、exceptionFactory 等）
   */
  standardSchemaValidationPipe?: boolean | AppStandardSchemaValidationPipeOptions;
  /**
   * 校验模式（必填，无默认值：忘填是编译错误，避免静默落回 legacy）。
   *
   * - `'standard-schema'`：全局管道只有 {@link AppStandardSchemaValidationPipe}（自动拾取 `@Body({ schema })`、
   *   `@Args({ schema })` 与类自身的 `static schema`）；不构造 class-validator 管道，也不构造 class-transformer
   *   序列化拦截器，启动不需要安装这两个包。
   * - `'legacy'`：在 Standard Schema 管道之外再挂 class-validator 双阶管道
   *   （{@link DualBoundaryValidationPipe}，`whitelist: true`）与 class-transformer 序列化拦截器
   *   （{@link GraphqlAwareClassSerializerInterceptor}），启动需要安装 `class-validator` 与 `class-transformer`。
   *
   * `'legacy'` 值已弃用（`@deprecated` 标在它挂载的两个 legacy 组件上，而不是整个字段，
   * 否则 `'standard-schema'` 的使用方也会被标弃用）。
   * 退出条件：最后一个仍有 class-validator DTO 或 `@Exclude` / `@Expose` 的消费方迁到
   * `'standard-schema'` 后，删除 `'legacy'` 值与这两个组件。
   */
  validation: ValidationMode;
}

export function hasGrpcMicroserviceConfigured(mode: BootstrapMode, options?: Pick<BootstrapOptions, 'grpc'>): boolean {
  return mode === 'grpc' || options?.grpc !== undefined;
}

export function isCompressionEnabled(options?: Pick<BootstrapOptions, 'compression'>): boolean {
  return options?.compression !== false;
}

/**
 * `options.grpc` → `Transport.GRPC` 的 options（bootstrap 与测试用同一个函数）。
 * 目标：这里是逐字段拷贝，没拷的字段永远到不了 grpc-js；消息大小上限（`maxReceiveMessageLength` / `maxSendMessageLength`）因此无处可设。
 * 保证：上限没设的键不出现在结果里（不是 `undefined`），行为与改动前完全一致；设了的原样透传。
 */
export function buildGrpcTransportOptions(
  grpc: NonNullable<BootstrapOptions['grpc']>,
  url: string,
  onLoadPackageDefinition?: (pkg: PackageDefinition, server: Pick<Server, 'addService'>) => void,
) {
  return {
    package: grpc.package,
    protoPath: grpc.protoPath,
    url,
    loader: grpc.loader,
    ...(grpc.maxReceiveMessageLength !== undefined && { maxReceiveMessageLength: grpc.maxReceiveMessageLength }),
    ...(grpc.maxSendMessageLength !== undefined && { maxSendMessageLength: grpc.maxSendMessageLength }),
    gracefulShutdown: true,
    onLoadPackageDefinition,
  };
}

/**
 * 启动日志里的消息大小上限：读的是传给 transport 的那个 options 对象（与 `buildGrpcTransportOptions` 同一份），所以日志上的值就是生效的值。
 * 没设的键写 `default`（沿用 grpc-js 的默认值）。
 */
export function describeGrpcMessageLimits(
  transportOptions: Pick<
    ReturnType<typeof buildGrpcTransportOptions>,
    'maxReceiveMessageLength' | 'maxSendMessageLength'
  >,
): string {
  return `maxReceive=${transportOptions.maxReceiveMessageLength ?? 'default'} maxSend=${transportOptions.maxSendMessageLength ?? 'default'}`;
}

export function resolveGrpcProvider(options?: Pick<BootstrapOptions, 'grpc' | 'grpcProvider'>): string {
  return (
    options?.grpcProvider ??
    (Array.isArray(options?.grpc?.package)
      ? (options.grpc.package[0]?.split('.').pop() ?? 'unknown')
      : (options?.grpc?.package.split('.').pop() ?? 'unknown'))
  );
}

/**
 * Hybrid（api/scheduler + gRPC）微服务与根应用共用 DI 容器，但必须拿**独立的** ApplicationConfig：
 * 否则 gRPC 异常交给根应用的 AnyExceptionFilter，它在 rpc 上下文里 throw GraphQLError
 * → unhandledRejection → 进程退出（calo-server 2026-09-03）。纯 grpc 模式继承根配置
 * （filter/guard 在 connect 之前已挂到 app 上），维持原样。
 *
 * ⚠️ **本函数只回答「要不要继承根配置」这一个问题，不含 `deferInitialization`。**
 * 延迟初始化必须与 `setIsInitHookCalled(true)` 成对出现（见
 * {@link connectGrpcMicroserviceWithBoundary}），单独把 `deferInitialization: true` 交给调用方
 * 会让 `startAllMicroservices()` 自己跑一遍 `onModuleInit`/`onApplicationBootstrap`
 * —— Bull handler 双注册、Prisma/Redis 双连（2026-09-03 unee-server 的 spec 逮到过）。
 * 所以这对儿只存在于 helper 内部，公开 API 不出售半截。
 *
 * 要接 microservice 请用 {@link connectGrpcMicroserviceWithBoundary}，不要拿本函数的返回值
 * 自己去 `connectMicroservice` —— 那样拿不到 gRPC 边界（守卫 / 过滤器 / 管道 / 拦截器）。
 */
export function resolveGrpcHybridAppOptions(mode: BootstrapMode): { inheritAppConfig: boolean } {
  return { inheritAppConfig: mode === 'grpc' };
}

/**
 * 把 gRPC microservice 接到 app 上，并保证边界（pipe / guard / interceptor / GrpcExceptionFilter）真正生效。
 * bootstrap 与需要自己 connect 的消费者都走这里；三件事缺一不可，见 resolveGrpcHybridAppOptions。
 */
export function connectGrpcMicroserviceWithBoundary(
  app: INestApplication,
  microserviceOptions: MicroserviceOptions,
  bootMode: BootstrapMode,
  provider: string,
  validation: ValidationMode,
  standardSchemaValidationPipeOption?: boolean | AppStandardSchemaValidationPipeOptions,
): INestMicroservice {
  const { inheritAppConfig } = resolveGrpcHybridAppOptions(bootMode);

  // deferInitialization 只在这里出现，且与下面的 setIsInitHookCalled 是**原子对**：
  // 不 defer → connectMicroservice 当场 registerListeners，enhancer 从 config 快照，
  //            之后 configureGrpcMicroserviceBoundary 装的一整套全部失效（静默）。
  // defer 了 → microservice.listen() 会在 !wasInitHookCalled 时自己跑一遍 lifecycle hook，
  //            必须把标记置上（Nest 非延迟路径自己就是这么做的），交还给 app.init() 跑一次。
  type DeferrableMicroservice = INestMicroservice & {
    setIsInitHookCalled(isInitHookCalled: boolean): void;
  };

  const grpcMs = app.connectMicroservice<MicroserviceOptions>(microserviceOptions, {
    inheritAppConfig,
    deferInitialization: !inheritAppConfig,
  });

  if (!inheritAppConfig) {
    (grpcMs as DeferrableMicroservice).setIsInitHookCalled(true);
    configureGrpcMicroserviceBoundary(
      grpcMs,
      app.get(Reflector),
      provider,
      validation,
      standardSchemaValidationPipeOption,
    );
  }
  return grpcMs;
}

const BUILTIN_SCALAR_OR_BOX_METATYPES = new Set<unknown>([
  String,
  Number,
  Boolean,
  Object,
  Array,
  Function,
  Symbol,
  BigInt,
  Date,
  Buffer,
  Uint8Array,
  ArrayBuffer,
]);

function isCustomClassMetatype(metatype: unknown): metatype is { name?: string } {
  return typeof metatype === 'function' && !BUILTIN_SCALAR_OR_BOX_METATYPES.has(metatype);
}

/**
 * 现代 Standard Schema 校验管道：支持参数级与类级 schema 自动拾取。
 * 当配置 `missingSchema: 'reject'` 时，对未绑定 Standard Schema 的自定义入站 DTO 类实施 Default-Deny (Safe-Reject) 拦截，
 * 杜绝因遗漏 schema 导致的静默裸奔放行。
 */
export class AppStandardSchemaValidationPipe extends StandardSchemaValidationPipe {
  private readonly missingSchema: MissingSchemaPolicy;

  constructor(
    options?: AppStandardSchemaValidationPipeOptions,
    private readonly mode: ValidationMode = 'standard-schema',
  ) {
    super(options);
    this.missingSchema = options?.missingSchema ?? 'allow';
  }

  override async transform<T = unknown>(value: T, metadata: ArgumentMetadata): Promise<T> {
    const rawSchema = resolveInboundSchema(metadata);
    if (!rawSchema) {
      // 注：在 @nestjs/core/pipes/pipes-consumer.js 中，ParamsTokenFactory.exchangeEnumForString(3)
      // 会将 HTTP @Body (RouteParamtypes.BODY = 3)、GraphQL @Args (GqlParamtype.ARGS = 3)
      // 与 gRPC @Payload (RpcParamtype.PAYLOAD = 3) 统一映射为 metadata.type === 'body'；
      // 而自定义参数装饰器 (@CurrentUser / @RawBody 等) 映射为 'custom'，属于框架上下文，绝不能误杀。
      if (
        this.mode === 'standard-schema' &&
        this.missingSchema === 'reject' &&
        (metadata.type === 'body' || metadata.type === 'query' || metadata.type === 'param') &&
        isCustomClassMetatype(metadata.metatype)
      ) {
        throw Oops.Panic.Config(
          `Inbound DTO '${metadata.metatype.name || 'AnonymousDto'}' is missing a bound Standard Schema in standard-schema validation mode`,
        );
      }
      return value;
    }
    return super.transform(value, { ...metadata, schema: rawSchema });
  }
}

/**
 * 双阶边界兼容校验管道：在 NestJS 12 迁移期提供平滑过渡。
 *
 * 架构意图：
 * 当参数携带 Standard Schema（显式声明或挂载在 metatype.schema）时，
 * 跳过底层 class-validator 的白名单过滤，防止 whitelist: true 将合法字段误杀。
 *
 * @deprecated 仅 `validation: 'legacy'` 挂载。退出条件：最后一个仍有 class-validator DTO 的消费方
 * 迁到 `'standard-schema'` 后，删除本类与 `'legacy'` 取值。
 */
export class DualBoundaryValidationPipe extends ValidationPipe {
  override toValidate(metadata: ArgumentMetadata): boolean {
    const rawSchema = resolveInboundSchema(metadata);
    if (rawSchema) {
      return false;
    }
    return super.toValidate(metadata);
  }
}

/**
 * 按校验模式组装全局管道。
 * - `'standard-schema'`：只有 {@link AppStandardSchemaValidationPipe}，不构造任何 class-validator 管道。
 * - `'legacy'`：Standard Schema 管道之后再挂 {@link DualBoundaryValidationPipe}（`GLOBAL_VALIDATION_PIPE_OPTIONS`）。
 * `standardSchemaValidationPipeOption === false` 仍可停用 Standard Schema 管道。
 */
export function createGlobalValidationPipes(
  mode: ValidationMode,
  standardSchemaValidationPipeOption?: boolean | AppStandardSchemaValidationPipeOptions,
): PipeTransform[] {
  const pipes: PipeTransform[] = [];
  if (standardSchemaValidationPipeOption !== false) {
    const options =
      typeof standardSchemaValidationPipeOption === 'object' ? standardSchemaValidationPipeOption : undefined;
    pipes.push(new AppStandardSchemaValidationPipe(options, mode));
  }
  if (mode === 'legacy') {
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- 唯一的 legacy 挂载点，随 'legacy' 取值一并删除
    pipes.push(new DualBoundaryValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS));
  }
  return pipes;
}

/**
 * 全局拦截器中与校验模式相关的部分：仅 `'legacy'` 构造 class-transformer 序列化拦截器
 * （Nest 在其构造函数里才加载 class-transformer，standard-schema 模式不触发）。
 */
function createGlobalSerializerInterceptors(mode: ValidationMode, reflector: Reflector): NestInterceptor[] {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- 唯一的 legacy 挂载点，随 'legacy' 取值一并删除
  return mode === 'legacy' ? [new GraphqlAwareClassSerializerInterceptor(reflector)] : [];
}

/**
 * @deprecated 只返回 legacy 管道，等价于 `createGlobalValidationPipes('legacy')` 的第二项。
 * 退出条件同 {@link DualBoundaryValidationPipe}。
 */
export function createGlobalValidationPipe(): ValidationPipe {
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- 本函数自身已弃用，与 legacy 取值同退出
  return new DualBoundaryValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS);
}

type GrpcMicroserviceBoundaryTarget = Pick<
  INestMicroservice,
  'useGlobalFilters' | 'useGlobalGuards' | 'useGlobalInterceptors' | 'useGlobalPipes'
>;

export function configureGrpcMicroserviceBoundary(
  target: GrpcMicroserviceBoundaryTarget,
  reflector: Reflector,
  provider: string,
  mode: ValidationMode,
  standardSchemaValidationPipeOption?: boolean | AppStandardSchemaValidationPipeOptions,
): void {
  target.useGlobalPipes(...createGlobalValidationPipes(mode, standardSchemaValidationPipeOption));
  target.useGlobalFilters(new GrpcExceptionFilter(provider));
  target.useGlobalGuards(new GrpcServiceTokenGuard());
  target.useGlobalInterceptors(...createGlobalSerializerInterceptors(mode, reflector), new LoggerInterceptor());
}

export function assertGrpcServiceTokenConfiguredForMode(
  mode: BootstrapMode,
  options?: Pick<BootstrapOptions, 'grpc'>,
): void {
  if (!hasGrpcMicroserviceConfigured(mode, options)) return;
  if (!getConfiguredGrpcServiceToken()) {
    throw Oops.Panic.Config('GRPC_SERVICE_TOKEN is required when gRPC microservice is configured');
  }
}

/**
 * 校验 app 声明的硬依赖 env：`process.env[key]` 必须存在且非空白。
 *
 * 与 mode 无关。共享 SysEnv 字段保持 @IsOptional；各 app 通过 BootstrapOptions.requiredEnvs 声明。
 */
export function assertRequiredEnvs(keys?: readonly SysEnvConfigKey[]): void {
  if (!keys?.length) return;

  const missing = keys.filter((name) => {
    const value = process.env[name];
    return value == null || value.trim() === '';
  });

  if (missing.length > 0) {
    throw Oops.Panic.Config(
      `required env(s) not set: ${missing.join(', ')} — declare only what this process needs; shared SysEnv fields stay optional`,
    );
  }
}

export async function bootstrap(
  AppModule: IEntryNestModule,
  onInit: ((app: INestApplication) => Promise<void>) | undefined,
  options: BootstrapOptions,
) {
  const mode: BootstrapMode = options.mode ?? 'api';
  const isApi = mode === 'api';
  const isGrpc = mode === 'grpc';
  const grpcProvider = resolveGrpcProvider(options);

  // --- NODE_ENV 检查（api / grpc 必须设置） ---
  if ((isApi || isGrpc) && !process.env.NODE_ENV) throw new Error('NODE_ENV is not set');
  assertGrpcServiceTokenConfiguredForMode(mode, options);
  // 全 mode：app 声明的硬依赖（如 LLM key）；缺则 crashloop，避免请求期软失败
  assertRequiredEnvs(options.requiredEnvs);

  const now = Date.now();

  // --- 日志级别 ---
  const logLevel: LogLevel = SysEnv.LOG_LEVEL;
  const levels = allLogLevels.slice(allLogLevels.indexOf(logLevel), allLogLevels.length);
  const notShowLogLevels = allLogLevels.slice(0, allLogLevels.indexOf(logLevel));
  bootstrapLogger.info`[Config] Log level set to "${SysEnv.LOG_LEVEL}" - Enabled levels: ${levels.join(', ')}`;
  if (notShowLogLevels.length) {
    bootstrapLogger.warning`[Config] Disabled log levels: ${notShowLogLevels.join(', ')}`;
  }

  // --- api 专属：LLM 校验 + DB migration ---
  if (isApi) {
    const llmValidation = validateLLMConfiguration();
    if (!llmValidation.valid) {
      throw Oops.Panic.Config(`LLM configuration invalid: ${llmValidation.errors.join(', ')}`);
    }
    llmValidation.warnings.forEach((w: string) => {
      bootstrapLogger.warning`[LLM] ${w}`;
    });

    // DB migration（PRISMA_MIGRATION=true 时执行，必须在 Nest 初始化之前）
    doMigration();
  }

  // --- 创建应用 ---
  await configureLogging(logLevel);
  // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- @nestjs/common declares NestApplicationContextOptions as a class rather than an interface
  const app = await NestFactory.create<NestExpressApplication>(wrapWithBootModule(AppModule), {
    logger: new LogtapeNestLogger(),
    instrument: {
      instanceDecorator: createSchedulerShutdownDecorator(),
    },
  });
  if (isApi) {
    app.set('query parser', 'extended');
  }

  // --- ValidationPipe（所有模式） ---
  app.useGlobalPipes(...createGlobalValidationPipes(options.validation, options.standardSchemaValidationPipe));

  // --- ExceptionFilter ---
  if (isGrpc) {
    // gRPC 模式：提取 provider 名称用于异常追踪
    app.useGlobalFilters(new GrpcExceptionFilter(grpcProvider));
  } else {
    // api / scheduler：AnyExceptionFilter
    app.useGlobalFilters(new AnyExceptionFilter(app));
    if (isApi) {
      bootstrapLogger.info`[Config] AnyExceptionFilter initialized with app reference for lazy i18n support`;
    }
  }
  if (isGrpc) {
    app.useGlobalGuards(new GrpcServiceTokenGuard());
  }

  // --- Interceptors ---
  app.useGlobalInterceptors(...createGlobalSerializerInterceptors(options.validation, app.get(Reflector)));
  if (!isGrpc) {
    // api / scheduler：VisitorInterceptor
    app.useGlobalInterceptors(new VisitorInterceptor());
  }
  app.useGlobalInterceptors(new LoggerInterceptor());

  // --- ShutdownHooks ---
  // 不调 app.enableShutdownHooks()：NestJS 内部会监听 SIGTERM 直接调 app.close()，
  // 与 lifecycle.ts 的 5-phase gracefulShutdown 竞争，导致 drain delay 被跳过。
  // lifecycle.ts 的 gracefulShutdown 全权控制 shutdown，Phase 4 手动调 app.close()。

  // --- api 专属：HTTP middleware ---
  if (isApi) {
    // 安全响应头必须挂在 enableCors 之前：cors 中间件会直接结束允许来源的 OPTIONS 预检，挂在它后面预检响应就没有这些头。
    applySecurityHeaders(app, options.securityHeaders);

    /*
    https://github.com/expressjs/cors#configuration-options
    https://github.com/expressjs/cors#configuring-cors-asynchronously
      不要盲目反射 Origin 头
      严格校验 Origin 头，避免出现权限泄露
      不要配置 Access-Control-Allow-Origin: null
      HTTPS 网站不要信任 HTTP 域
      不要信任全部自身子域，减少攻击面
      不要配置 Origin:* 和 Credentials: true，CORS 规定无法同时使用
      增加 Vary: Origin 头来区分不同来源的缓存
     */
    const isLocalhost = (origin: string) => /^https?:\/\/localhost(:\d+)?$/.test(origin);
    const allowedDomains = SysEnv.APP_WEB_DOMAINS?.split(',')
      .map((d) => d.trim())
      .filter(Boolean);

    const corsOrigin = (requestOrigin: string | undefined, callback: (err: Error | null, allow?: boolean) => void) => {
      // 无 Origin 头（如服务端调用、curl）→ 放行
      if (!requestOrigin) {
        callback(null, true);
        return;
      }
      // dev 环境 localhost 任意端口放行
      if (process.env.NODE_ENV !== 'production' && isLocalhost(requestOrigin)) {
        callback(null, true);
        return;
      }
      // 白名单匹配（支持 https://app.example.com 或 app.example.com 两种配置格式）
      if (allowedDomains?.length) {
        const allowed = allowedDomains.some(
          (domain) => requestOrigin === domain || requestOrigin === `https://${domain}`,
        );
        callback(null, allowed);
        return;
      }
      // 未配置 APP_WEB_DOMAINS → 禁止跨域
      callback(null, false);
    };

    bootstrapLogger.info`[Config] CORS enabled: allowedDomains=${allowedDomains?.join(', ') ?? 'none (dev=localhost only)'}`;
    app.enableCors({ credentials: true, origin: corsOrigin });

    // see https://expressjs.com/en/guide/behind-proxies.html
    // 设置以后，req.ips 是 ip 数组；如果未经过代理，则为 []. 若不设置，则 req.ips 恒为 []
    app.set('trust proxy', 1);

    if (SysEnv.SESSION_SECRET) {
      if (!SysEnv.INFRA_REDIS_URL)
        throw Oops.Panic.Config('INFRA_REDIS_URL is not set and required for session storage');
      // connect-redis v9+ only supports the official `redis` client (not ioredis).
      const client = createClient({ url: SysEnv.INFRA_REDIS_URL });
      client.on('error', (err) => {
        bootstrapLogger.error`[Config] Session Redis client error: ${err}`;
      });
      await client.connect();
      bootstrapLogger.info`[Config] Session enabled with secret: "${maskSecret(SysEnv.SESSION_SECRET)}"`;

      app.use(
        session({
          store: new RedisStore({ client }),
          secret: SysEnv.SESSION_SECRET,
          resave: false,
          saveUninitialized: true,
          cookie: SysEnv.environment.isProd ? { secure: true } : {},
        }),
      );
    }

    app.use(cookieParser());

    // 标准化 X-Forwarded-For header
    // Node.js 会把多个同名 header 合并成数组，但 morgan 的 forwarded 库期望字符串
    // 按 RFC 7239，多个 header 应视为逗号分隔的列表，第一个 IP 是真实客户端
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const xff = req.headers['x-forwarded-for'];
      if (Array.isArray(xff)) {
        req.headers['x-forwarded-for'] = xff.join(', ');
      }
      next();
    });

    // combined 格式 + xff + response-time（毫秒）；URL 位写路由模板而不是原始 URL，见 access-log.ts
    app.use(createAccessLogMiddleware());

    if (isCompressionEnabled(options)) {
      app.use(
        compression({
          filter: (req, res) => {
            // 设计意图：SSE 需要逐块推送，任何压缩都会导致代理/IOT 端缓存整包再吐出
            const contentTypeHeader = res.getHeader('Content-Type');
            const contentType = Array.isArray(contentTypeHeader)
              ? contentTypeHeader.join(';')
              : typeof contentTypeHeader === 'string'
                ? contentTypeHeader
                : '';
            if (contentType.toLowerCase().includes('text/event-stream')) {
              return false;
            }
            return compression.filter(req, res);
          },
        }),
      );
    }
    app.use(responseTime());
    app.use(json({ limit: '1mb' }));

    // 只对 GraphQL 端点启用文件上传中间件，避免影响 REST API 的 multipart 处理
    app.use(
      '/graphql',
      graphqlUploadExpress({
        maxFileSize: 10 * 1024 * 1024,
        maxFiles: 10,
      }),
    );
  }

  // --- api / scheduler：disable x-powered-by ---
  if (!isGrpc) {
    app.disable('x-powered-by');
  }

  // --- api / scheduler：OTel trace header middleware ---
  // 无条件 mount：
  // - Sentry 模式下，middleware 读取 Sentry 已建的 SERVER span 写 trace header
  // - 非 Sentry 模式下，middleware 自己建 span 并写 header
  // 任一模式都需要 middleware 在 guard 之前写好 X-Trace-Id / traceparent，保证
  // 认证失败等异常路径的响应也带 trace 信息（iOS / 日志关联依赖）。
  if (!isGrpc) {
    bootstrapLogger.info`[Config] OTel trace header middleware mounted (sentry=${!!process.env.SENTRY_DSN})`;
    app.use(otelTraceMiddleware);
  }

  // --- onInit 回调 ---
  if (onInit) await onInit(app);

  // --- gRPC 微服务配置 ---
  let grpcPort: number | undefined;
  if (options.grpc) {
    grpcPort = isGrpc ? (options.grpc.port ?? SysEnv.GRPC_PORT) : SysEnv.GRPC_PORT;
    const enableReflection = options.grpc.reflection !== false;
    const transportOptions = buildGrpcTransportOptions(
      options.grpc,
      `0.0.0.0:${grpcPort}`,
      options.grpc.descriptorSetPath
        ? (_pkg: PackageDefinition, server: Pick<Server, 'addService'>) => {
            const dsPath = options.grpc?.descriptorSetPath;
            if (!dsPath) return;
            if (enableReflection) addDescriptorSetReflection(server, dsPath);
            addGrpcHealthService(server, dsPath, () => shutdownState.value);
          }
        : undefined,
    );
    const grpcMs = connectGrpcMicroserviceWithBoundary(
      app,
      {
        transport: Transport.GRPC,
        options: transportOptions,
      },
      mode,
      grpcProvider,
      options.validation,
      options.standardSchemaValidationPipe,
    );
    try {
      // Run Nest lifecycle hooks (onModuleInit / onApplicationBootstrap) before binding the gRPC port.
      // Safe against duplicate hooks across both pure grpc and hybrid api+grpc modes:
      // - connectMicroservice() sets isConnectedToApplication=true, so NestMicroservice.registerModules() skips hooks.
      // - NestMicroservice.registerModules() also guards both init and bootstrap hooks behind wasInitHookCalled.
      // - NestApplication.listen() skips init() once isInitialized is true.
      await app.init();
      setGrpcMicroserviceRef(grpcMs, grpcPort);
      await app.startAllMicroservices();
    } catch (error) {
      clearGrpcMicroserviceRef();
      await app.close().catch((closeErr: unknown) => {
        bootstrapLogger.warning`[gRPC] Failed to close app after startup error: ${closeErr}`;
      });
      throw error;
    }
    bootstrapLogger.info`[gRPC] Microservice started on port ${grpcPort}${enableReflection ? ' (reflection enabled)' : ''} ${describeGrpcMessageLimits(transportOptions)}`;
  }

  // --- listen ---
  const port = isGrpc ? (options.httpPort ?? SysEnv.PORT) : SysEnv.PORT;

  await runApp(app, { mode })
    .listen(port)
    .then(() => {
      printBanner(mode, { app, port, grpcPort, options, startedAt: now });
    });

  return app;
}

// ---------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------

const BANNER_WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] as const;

function toBannerZdt(instant: Temporal.Instant, timezone: string): Temporal.ZonedDateTime {
  return instant.toZonedDateTimeISO(normalizeTimezone(timezone) ?? 'UTC');
}

function formatBannerDateTime(zdt: Temporal.ZonedDateTime): string {
  const date = `${zdt.year.toString().padStart(4, '0')}-${zdt.month.toString().padStart(2, '0')}-${zdt.day.toString().padStart(2, '0')}`;
  const time = `${zdt.hour.toString().padStart(2, '0')}:${zdt.minute.toString().padStart(2, '0')}:${zdt.second.toString().padStart(2, '0')}`;
  return `${date} ${BANNER_WEEKDAYS[zdt.dayOfWeek - 1]} ${time}`;
}

function printBanner(
  mode: BootstrapMode,
  ctx: {
    app: NestExpressApplication;
    port: number;
    grpcPort: number | undefined;
    options: BootstrapOptions | undefined;
    startedAt: number;
  },
) {
  const startTime = Temporal.Now.instant();
  const nodeVersion = process.version;
  const bunVersion = 'Bun' in globalThis ? (globalThis as unknown as { Bun: { version: string } }).Bun.version : null;
  const runtimeVersions = bunVersion ? `Node ${nodeVersion} / Bun ${bunVersion}` : `Node ${nodeVersion}`;

  if (mode === 'api') {
    printApiBanner(ctx, startTime, runtimeVersions);
  } else if (mode === 'grpc') {
    printGrpcBanner(ctx, startTime, runtimeVersions);
  } else {
    printSchedulerBanner(ctx, startTime, runtimeVersions);
  }
}

function printApiBanner(
  ctx: {
    app: NestExpressApplication;
    port: number;
    grpcPort: number | undefined;
    options: BootstrapOptions | undefined;
    startedAt: number;
  },
  startTime: Temporal.Instant,
  runtimeVersions: string,
) {
  const sysEnvTime = toBannerZdt(startTime, SysEnv.TZ);
  const localTime = toBannerZdt(startTime, Temporal.Now.timeZoneId());
  const utcTime = toBannerZdt(startTime, 'UTC');
  const server = ctx.app.getHttpServer();
  const address = server.address();
  const bindAddress = address
    ? typeof address === 'string'
      ? address
      : `${address.address}:${address.port}`
    : 'unknown';

  // 环境配置安全检查：生产模式下必须明确指定业务环境 (Fail-Fast)
  // 设计意图：防止在生产模式(NODE_ENV=production)下误用默认的 dev 环境，导致数据混乱或安全问题
  if (process.env.NODE_ENV === 'production') {
    if (!SysEnv.ENV && !SysEnv.DOPPLER_ENVIRONMENT) {
      throw Oops.Panic.Config(
        'NODE_ENV=production requires explicit ENV (e.g. prd/stg) or DOPPLER_ENVIRONMENT; ' +
          'refusing to boot with unsafe fallback "dev" to prevent data contamination across environments.',
      );
    }
  }

  // 环境信息说明：
  // - NODE_ENV: Node.js 运行模式（技术层面）- 控制代码优化、日志详细度、热重载等
  // - ENV: 业务环境标识（业务层面）- 控制连接哪个数据库、是否真实支付、发送真实通知等
  const runtimeModeDesc =
    process.env.NODE_ENV === 'production'
      ? '生产模式(代码优化)'
      : process.env.NODE_ENV === 'development'
        ? '开发模式(热重载)'
        : '测试模式';

  const businessEnvDesc = SysEnv.environment.isProd
    ? '生产环境(真实数据)'
    : SysEnv.environment.env === 'stg'
      ? '预发布环境(测试数据)'
      : '开发环境(测试数据)';

  bootstrapLogger.info`🦋 [Server] API Server started successfully`;
  bootstrapLogger.info`┌─ 环境配置 ─────────────────────────────────────────────`;
  bootstrapLogger.info`│ Node Runtime (NODE_ENV): ${process.env.NODE_ENV ?? 'N/A'} - ${runtimeModeDesc}`;
  bootstrapLogger.info`│ Business Env (ENV): ${SysEnv.environment.env} - ${businessEnvDesc} → isProd=${SysEnv.environment.isProd}`;
  bootstrapLogger.info`│ Doppler Env: ${SysEnv.DOPPLER_ENVIRONMENT ?? 'N/A'}`;
  bootstrapLogger.info`├─ 应用信息 ─────────────────────────────────────────────`;
  bootstrapLogger.info`│ App Version: ${ctx.options?.packageJson?.name ?? 'unknown'}-v${ctx.options?.packageJson?.version ?? 'unknown'}`;
  bootstrapLogger.info`│ Host: ${os.hostname()}`;
  bootstrapLogger.info`│ Node Name: ${SysEnv.NODE_NAME}`;
  bootstrapLogger.info`│ Bind: ${bindAddress}`;
  bootstrapLogger.info`│ Port: ${ctx.port}`;
  bootstrapLogger.info`│ PID: ${process.pid}`;
  bootstrapLogger.info`├─ 运行时信息 ───────────────────────────────────────────`;
  bootstrapLogger.info`│ Platform: ${process.platform}`;
  bootstrapLogger.info`│ Runtime: ${runtimeVersions}`;
  bootstrapLogger.info`│ SysEnv.TZ Time: ${formatBannerDateTime(sysEnvTime)} (${sysEnvTime.timeZoneId})`;
  bootstrapLogger.info`│ Local Time: ${formatBannerDateTime(localTime)} (${localTime.timeZoneId})`;
  bootstrapLogger.info`│ UTC Time: ${formatBannerDateTime(utcTime)}`;
  bootstrapLogger.info`└─ Startup Time: ${Date.now() - ctx.startedAt}ms`;
}

function printGrpcBanner(
  ctx: {
    port: number;
    grpcPort: number | undefined;
    options: BootstrapOptions | undefined;
    startedAt: number;
  },
  startTime: Temporal.Instant,
  runtimeVersions: string,
) {
  const utcTime = toBannerZdt(startTime, 'UTC');
  const enableReflection = ctx.options?.grpc?.reflection !== false;

  bootstrapLogger.info`🦋 [Server] gRPC Server started successfully`;
  bootstrapLogger.info`┌─ 环境配置 ─────────────────────────────────────────────`;
  bootstrapLogger.info`│ Node Runtime (NODE_ENV): ${process.env.NODE_ENV ?? 'N/A'}`;
  bootstrapLogger.info`│ Business Env (ENV): ${SysEnv.environment.env} → isProd=${SysEnv.environment.isProd}`;
  bootstrapLogger.info`│ Doppler Env: ${SysEnv.DOPPLER_ENVIRONMENT ?? 'N/A'}`;
  bootstrapLogger.info`├─ 应用信息 ─────────────────────────────────────────────`;
  bootstrapLogger.info`│ App Version: ${ctx.options?.packageJson?.name ?? 'unknown'}-v${ctx.options?.packageJson?.version ?? 'unknown'}`;
  bootstrapLogger.info`│ Host: ${os.hostname()}`;
  bootstrapLogger.info`│ gRPC Port: ${ctx.grpcPort}${enableReflection ? ' (reflection enabled)' : ''}`;
  bootstrapLogger.info`│ HTTP Port: ${ctx.port} (health check)`;
  bootstrapLogger.info`│ Service Token: ${process.env.GRPC_SERVICE_TOKEN ? 'configured' : 'not configured'}`;
  bootstrapLogger.info`│ PID: ${process.pid}`;
  bootstrapLogger.info`├─ 运行时信息 ───────────────────────────────────────────`;
  bootstrapLogger.info`│ Platform: ${process.platform}`;
  bootstrapLogger.info`│ Runtime: ${runtimeVersions}`;
  bootstrapLogger.info`│ UTC Time: ${formatBannerDateTime(utcTime)}`;
  bootstrapLogger.info`└─ Startup Time: ${Date.now() - ctx.startedAt}ms`;
}

function printSchedulerBanner(
  ctx: {
    port: number;
    options: BootstrapOptions | undefined;
    startedAt: number;
  },
  startTime: Temporal.Instant,
  runtimeVersions: string,
) {
  const sysEnvTime = toBannerZdt(startTime, SysEnv.TZ);
  bootstrapLogger.info`🦋 [Scheduler] Scheduler process started successfully`;
  bootstrapLogger.info`┌─ 配置 ─────────────────────────────────────────────────`;
  bootstrapLogger.info`│ Mode: scheduler`;
  bootstrapLogger.info`│ Env: ${SysEnv.environment.env} (isProd=${SysEnv.environment.isProd})`;
  bootstrapLogger.info`│ Doppler: ${SysEnv.DOPPLER_ENVIRONMENT ?? 'N/A'}`;
  bootstrapLogger.info`├─ 应用 ─────────────────────────────────────────────────`;
  bootstrapLogger.info`│ App: ${ctx.options?.packageJson?.name ?? 'unknown'}-v${ctx.options?.packageJson?.version ?? 'unknown'}`;
  bootstrapLogger.info`│ Host: ${os.hostname()}`;
  bootstrapLogger.info`│ Port: ${ctx.port}`;
  bootstrapLogger.info`│ PID: ${process.pid}`;
  bootstrapLogger.info`├─ 运行时 ───────────────────────────────────────────────`;
  bootstrapLogger.info`│ Platform: ${process.platform}`;
  bootstrapLogger.info`│ Runtime: ${runtimeVersions}`;
  bootstrapLogger.info`│ Time: ${formatBannerDateTime(sysEnvTime)} (${sysEnvTime.timeZoneId})`;
  bootstrapLogger.info`└─ Startup: ${Date.now() - ctx.startedAt}ms`;
}
