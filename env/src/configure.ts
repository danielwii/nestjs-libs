import 'reflect-metadata';

import { Oops } from '@app/nest/exceptions/oops';
import { getAppLogger } from '@app/utils/app-logger';
import { errorStack } from '@app/utils/error';

import { NODE_ENV } from './env';
import { createSchemaConfigSync } from './schema-config-sync';
import {
  applySettingStructure,
  applySettingUpdate,
  declaredDefault,
  effectiveSetting,
  planSettingMetadata,
  settingFormatSchema,
} from './settings-store';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { config } from '@dotenvx/dotenvx';
import JSON5 from 'json5';
import * as _ from 'radash';
import { z } from 'zod';

import type { SchemaConfigSync } from './schema-config-sync';
import type { SettingFormat } from './settings-store';

export type { ConfigSyncStats, SchemaConfigSync } from './schema-config-sync';
export type { SettingFormat } from './settings-store';

// ==================== Architectural Clean Cut: Zero Legacy Shims ====================
/**
 * 🏛️ Architectural Clean Cut: Zero Shims & Zero Reflection Magic.
 *
 * 历史反射验证装饰器（@Type, @IsString, @IsNumber, @IsBoolean, @IsOptional, @IsEnum, @Min）
 * 以及辅助函数（plainToInstance, validateSync）已彻底从核心库中物理移除。
 *
 * 现代环境配置请使用标准 Schema-First 方案：
 * import { createEnvConfig, baseEnvSchema } from '@danielwii/libs-cli/env';
 * 使用 Zod / @standard-schema/spec 进行声明式校验与转换（如 coerceBoolean, coerceNumber, .transform()）。
 */

const configureLogger = getAppLogger('Configure');

type HostSetVariables = {};

const DatabaseFieldSymbol = Symbol('DatabaseField');
/** Every decorated key of a class, inherited ones included. */
const DatabaseFieldKeysSymbol = Symbol('DatabaseFieldKeys');
const DatabaseFieldFormatSymbol = Symbol('DatabaseFieldFormat');
const DatabaseFieldDescriptionSymbol = Symbol('DatabaseFieldDescription');
const DatabaseFieldScopedSymbol = Symbol('DatabaseFieldScoped');

// ==================== LLM Model Field ====================

const llmModelFields = new Set<string>();

/**
 * 标记字段为 LLM Model 配置
 *
 * 被标记的字段会在启动时自动验证：
 * - Model 是否已注册
 * - 对应 Provider 的 API Key 是否已配置
 *
 * @example
 * ```typescript
 * class AppEnvironmentVariables extends AbstractEnvironmentVariables {
 *   @LLMModelField()
 *   DEFAULT_LLM_MODEL?: string;
 *
 *   @LLMModelField()
 *   I18N_LLM_MODEL?: string;
 * }
 * ```
 */
export function LLMModelField(): PropertyDecorator {
  return (_target, propertyKey) => {
    llmModelFields.add(propertyKey as string);
  };
}

/**
 * 获取所有标记为 @LLMModelField 的字段名
 */
export function getLLMModelFields(): string[] {
  return Array.from(llmModelFields);
}

// ==================== Modern Database Field (Colocation & Single Source of Truth) ====================

export const DATABASE_FIELD_METADATA = Symbol('DATABASE_FIELD_METADATA');

export interface DatabaseFieldOptions {
  description?: string;
  scoped?: boolean;
  /** Required when synchronizing this field with the settings store. */
  format?: SettingFormat;
}

export interface DatabaseFieldSpec {
  isDatabaseField: true;
  scoped: boolean;
  description?: string;
  format?: SettingFormat;
  schema: z.ZodType;
}

/**
 * 声明一个由数据库 (sys_app_settings) 受管的动态配置字段
 *
 * 1. 就近宣告 (Colocation)：在 Schema 字段旁显式标记，直观可见当前配置为 DB 受管
 * 2. 单一真理源 (Single Source of Truth)：继承 Schema 的强类型约束（如 min, max, enum 等）
 * 3. 动态双阶边界防卫 (Safe-Reject)：外部 DB 覆盖值必须完全通过该 Schema 的校验方可写入内存
 *
 * @example
 * ```typescript
 * export const appEnvSchema = baseEnvSchema.extend({
 *   TASK_BATCH_SIZE: asDatabaseField(
 *     z.number().int().min(10).max(5000).default(100),
 *     { format: 'number', description: '批次处理大小', scoped: true }
 *   ),
 *   FEATURE_FLAG: asDatabaseField(z.boolean().default(false), { format: 'boolean', description: '功能旗标' }),
 * });
 * ```
 */
export function asDatabaseField<T extends z.ZodType>(
  schema: T,
  descriptionOrOptions?: string | DatabaseFieldOptions,
): T {
  const options: DatabaseFieldOptions =
    typeof descriptionOrOptions === 'string' ? { description: descriptionOrOptions } : (descriptionOrOptions ?? {});

  const targetSchema = options.description ? schema.describe(options.description) : schema;

  const spec: DatabaseFieldSpec = {
    isDatabaseField: true,
    scoped: options.scoped === true,
    description: options.description,
    format: options.format,
    schema: targetSchema,
  };

  Object.defineProperty(targetSchema, DATABASE_FIELD_METADATA, {
    value: spec,
    writable: false,
    enumerable: false,
    configurable: true,
  });

  return targetSchema;
}

/**
 * 从 Schema 节点提取 DatabaseFieldSpec 元数据
 */
export function getDatabaseFieldSpec(schema: unknown): DatabaseFieldSpec | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  if (DATABASE_FIELD_METADATA in schema) {
    return (schema as Record<symbol, DatabaseFieldSpec>)[DATABASE_FIELD_METADATA];
  }
  const def = (schema as { _def?: Record<string, unknown> })._def;
  if (def) {
    if ('innerType' in def) return getDatabaseFieldSpec(def.innerType);
    if ('schema' in def) return getDatabaseFieldSpec(def.schema);
  }
  return undefined;
}

/**
 * 标记字段是否需要同步到数据库, 用于配置项的动态更新
 *
 * @param format 字段格式
 * @param descriptionOrOptions 描述字符串 或 { description?, scoped? } 选项
 *
 * scoped 字段写入项目 scope（需要 AppConfigure 传 scope），否则写入 'shared'
 */
export const DatabaseField =
  (
    format: 'string' | 'number' | 'boolean' | 'json' = 'string',
    descriptionOrOptions?: string | { description?: string; scoped?: boolean },
  ) =>
  (target: object, propertyKey: string) => {
    const description =
      typeof descriptionOrOptions === 'string' ? descriptionOrOptions : descriptionOrOptions?.description;
    const scoped = typeof descriptionOrOptions === 'object' ? descriptionOrOptions.scoped === true : false;

    Reflect.defineMetadata(DatabaseFieldSymbol, true, target, propertyKey);
    const inherited = (Reflect.getMetadata(DatabaseFieldKeysSymbol, target) ?? []) as readonly string[];
    Reflect.defineMetadata(DatabaseFieldKeysSymbol, [...inherited, propertyKey], target);
    Reflect.defineMetadata(DatabaseFieldFormatSymbol, format, target, propertyKey);
    if (description) {
      Reflect.defineMetadata(DatabaseFieldDescriptionSymbol, description, target, propertyKey);
    }
    if (scoped) {
      Reflect.defineMetadata(DatabaseFieldScopedSymbol, true, target, propertyKey);
    }
  };

export class AbstractEnvironmentVariables implements HostSetVariables {
  // getter 而非实例属性：此类会被 structuredClone 复制，LogTape logger 不可序列化
  private get logger() {
    return getAppLogger(this.constructor.name);
  }
  private readonly hostname = os.hostname();

  ENV?: 'prd' | 'stg' | 'dev';

  NODE_ENV: NODE_ENV = NODE_ENV.Development;

  get isNodeDevelopment() {
    return process.env.NODE_ENV === 'development';
  }

  /**
   * 是否为 CLI 模式运行
   *
   * 用于区分 CLI 调试和正常服务运行，CLI 模式下可以：
   * - 输出调试文件（如 prompt JSON）
   * - 打印更详细的日志
   */
  get isCliMode(): boolean {
    return process.argv.some((arg) => arg.includes('cli.ts') || arg.includes('cli:'));
  }

  PORT: number = 3100;
  GRPC_PORT: number = 50051;
  /** gRPC 服务间通信共享密钥，用于微服务鉴权 */
  GRPC_SERVICE_TOKEN?: string;
  TZ = 'UTC';

  // 因为 有些服务器的 hostname 是 localhost，所以需要添加一个随机数来区分
  get NODE_NAME() {
    return os.hostname() === 'localhost' ? `localhost-${Date.now()}:${this.PORT}` : `${os.hostname()}:${this.PORT}`;
  }

  LOG_LEVEL: 'verbose' | 'debug' | 'log' | 'warn' | 'error' | 'fatal' = 'debug';

  @DatabaseField(
    'string',
    '系统API密钥，仅用于验证系统级内部API请求，不自行设置的话每次启动都会变更，注意: 不要外部使用',
  )
  API_KEY?: string = undefined;

  // used to debug dependency issues
  NEST_DEBUG?: string;

  DOPPLER_ENVIRONMENT?: string;

  SESSION_SECRET?: string;

  /** CORS 允许的前端域名（逗号分隔），未设置时禁止所有跨域请求 */
  APP_WEB_DOMAINS?: string;

  APP_NAME?: string;
  SERVICE_NAME?: string;
  TRACING_EXPORTER_URL?: string;
  LOG_REDACTION_KEY?: string;

  // ==================== OpenTelemetry 配置 ====================
  OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?: string;
  OTEL_EXPORTER_OTLP_PROTOCOL?: string;
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL?: string;
  OTEL_EXPORTER_OTLP_HEADERS?: string;
  OTEL_EXPORTER_OTLP_TRACES_HEADERS?: string;
  OTEL_LOG_LEVEL?: string;

  APP_PROXY_ENABLED?: boolean;
  APP_PROXY_HOST?: string;
  APP_PROXY_PORT?: number;

  // ==================== GraphQL ====================
  GRAPHQL_PLAYGROUND_ENABLED?: boolean;

  // ==================== LLM ====================
  AI_OPENROUTER_API_KEY?: string;
  AI_GOOGLE_API_KEY?: string;
  /** Vertex AI API key（优先用于 Express Mode；vertex-global 也可用它发 x-goog-api-key） */
  AI_GOOGLE_VERTEX_API_KEY?: string;
  /** Vertex AI project/global mode project id；`vertex-global:*` 的官方 PayGo 路径必需 */
  GOOGLE_VERTEX_PROJECT?: string;
  /** Vertex AI location；Priority/Flex PayGo 文档要求使用 global */
  GOOGLE_VERTEX_LOCATION?: string;
  AI_OPENAI_API_KEY?: string;
  /** AWS Bedrock API key（Bearer 认证；优先级：AI_BEDROCK_API_KEY > AWS_BEARER_TOKEN_BEDROCK > SigV4 静态凭证 > AWS credential chain（EKS Pod Identity / IRSA / ECS；单独设 AWS_PROFILE 不触发链，启用后 SDK 走含 fromIni() 的默认链）） */
  AI_BEDROCK_API_KEY?: string;
  /** AWS Bedrock region（优先级：AI_BEDROCK_REGION > AWS_REGION > 默认 us-east-1；本项目验证区域为 us-east-2，`us.*` inference profile 需美国区域端点） */
  AI_BEDROCK_REGION?: string;
  AI_JINA_API_KEY?: string;
  AI_VOYAGE_API_KEY?: string;
  /**
   * TypeSafe System One API key.
   * Official SDK default env is TYPESAFE_API_KEY — pass this value into TypeSafeClient({ apiKey }).
   */
  AI_TYPESAFE_API_KEY?: string;

  /** 默认 LLM 调用超时（毫秒），透传给 AI SDK 的 timeout 参数 */
  @DatabaseField('number', '默认 LLM 调用超时（毫秒）')
  AI_LLM_TIMEOUT_MS: number = 120_000;

  /** 默认 LLM 调用最大重试次数（429/5xx 自动重试，exponential backoff） */
  @DatabaseField('number', '默认 LLM 最大重试次数')
  AI_LLM_MAX_RETRIES: number = 2;

  /**
   * 请求入口日志（LoggerInterceptor）是否写出 HTTP body / RPC payload 的值（凭据键已脱敏、长字符串已截断）。
   * 默认 false：只写顶层键个数与 payload 总长度。
   * 刻意不加 @DatabaseField：打开它会让请求内容进日志，应是部署配置里看得见的决定，不能从数据库热切换。
   */
  LOG_REQUEST_PAYLOADS: boolean = false;

  INFRA_REDIS_URL?: string;

  // ==================== Cluster (node-registry) ====================
  // 对齐 modx node-registry addon：
  // - CLUSTER_ENABLED 控制整个模块是否激活（多实例部署 = true）
  // - TTL / heartbeat 间隔使用 modx 默认值（300s / 60s），env 可覆盖
  CLUSTER_ENABLED: boolean = true;
  CLUSTER_NODE_TTL_SECONDS?: string;
  CLUSTER_HEARTBEAT_INTERVAL_MS?: string;

  DATABASE_URL?: string;
  PRISMA_QUERY_LOGGER?: boolean;
  PRISMA_QUERY_LOGGER_WITH_PARAMS?: boolean;
  PRISMA_MIGRATION?: boolean;
  // 历史遗留：此开关已被 scope 隔离 + createdBy 归属机制取代。
  // 有 projectScope 时服务自动获得写权限，无需手动开启。
  // 保留字段定义仅为避免环境变量校验报错。
  APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
  @DatabaseField('number', 'Prisma 事务超时时间（毫秒）')
  PRISMA_TRANSACTION_TIMEOUT: number = 30_000;

  /**
   * 是否启用异常处理器的 I18n 翻译功能
   * 【设计意图】
   * - GraphQL 上下文中获取 I18nService 会触发 NestJS ExceptionsZone 异常传播导致应用崩溃
   * - 该功能非核心，失败时应降级到原始消息而非崩溃
   * - 默认禁用，等 I18nService 在所有上下文中可用后再启用
   */
  @DatabaseField('boolean', '是否启用异常处理器的 I18n 翻译功能')
  I18N_EXCEPTION_ENABLED?: boolean = false;

  // ==================== Feature Flags ====================
  FEATURE_SCHEDULER?: boolean;

  // 是否在遇到 uncaughtException 或 unhandledRejection 时自动退出进程
  EXIT_ON_ERROR: boolean = true;

  /**
   * 优雅关闭时等待进行中请求完成的超时时间（毫秒）
   *
   * 设计意图：
   * - SIGTERM 收到后，先停止接收新连接，然后等待现有请求完成
   * - 超过此时间后强制关闭，避免无限等待
   * - 应小于 K8s terminationGracePeriodSeconds 减去 preStop 延迟
   *
   * 计算公式：IN_FLIGHT_TIMEOUT_MS < terminationGracePeriodSeconds - preStop - DRAIN_DELAY_MS
   * 默认：60s（支持最长 1 分钟的请求如 chat API）
   */
  IN_FLIGHT_TIMEOUT_MS: number = 60_000;

  /**
   * 优雅关闭时的排空延迟（毫秒）
   *
   * 设计意图：
   * - 收到 shutdown 信号后，先标记 readiness=503 / gRPC=NOT_SERVING
   * - 然后等待此时间，让 K8s / LB 传播端点变更，停止路由新流量
   * - 之后才开始关闭服务器和等待 in-flight 请求
   *
   * SIGTERM 场景：preStop(10s) 已提前执行，排空延迟可用较短值
   * SIGUSR1 场景：无 preStop，需要完整排空延迟
   *
   * 默认 10s，覆盖 K8s readiness probe 周期(3s) + endpoint 传播延迟
   */
  DRAIN_DELAY_MS: number = 15_000;

  /**
   * gRPC drain grace period（毫秒）
   *
   * Phase 2.6 调用 grpc.Server.drain(port, graceTimeMs)，发送 GOAWAY 帧。
   * 已有连接在 graceTimeMs 内完成请求后被关闭，新连接立即被拒绝。
   * fire-and-forget：drain 的 grace 计时器和 Phase 3 的 in-flight timeout 并行跑。
   */
  GRPC_DRAIN_MS: number = 60_000;

  get environment() {
    const env = this.ENV ?? this.DOPPLER_ENVIRONMENT ?? 'dev';
    const isProd = env === 'prd';
    return {
      env,
      isProd,
    };
  }

  static get allFields() {
    const instance = new AbstractEnvironmentVariables();
    return Object.getOwnPropertyNames(instance);
  }

  /**
   * Retrieves the value of a specified field based on the hostname of the current system.
   *
   * @template F - The type of the field to retrieve
   * @param {F} field - The field to retrieve the value from
   * @param {HostSetVariables[F][0] | boolean} [fallback] - The fallback value to use if the retrieval fails
   * @returns {HostSetVariables[F][0]} - The retrieved value of the specified field
   */
  // getByHost<F extends keyof HostSetVariables>(
  //   field: F,
  //   fallback?: HostSetVariables[F][0] | boolean,
  // ): HostSetVariables[F][0] | boolean | undefined {
  //   try {
  //     const index = this.hostIndex;
  //     if (_.isNullish(index)) {
  //       this.logger.warn(f`#getByHost (${this.hostname}) ${{ field, index }}`);
  //       return _.isBoolean(fallback) ? _.pathOr(this, [field, 0]) : fallback;
  //     }
  //     this.logger.verbose(f`#getByHost (${this.hostname}) ${{ field, index }}`);
  //     return _.isBoolean(fallback)
  //       ? (_.prop(this[field], index) ?? _.pathOr(this, [field, 0]))
  //       : (_.prop(this[field], index) ?? fallback);
  //   } catch (e: unknown) {
  //     this.logger.error(
  //       f`#getByHost (${this.hostname}) ${field} ${e instanceof Error ? e.message : String(e)}`,
  //       onelineStackFromError(e),
  //     );
  //     return _.isBoolean(fallback) ? _.pathOr(this, [field, 0]) : fallback;
  //   }
  // }

  get hostIndex() {
    const part = this.hostname.split('-').pop();
    const index = typeof part === 'string' ? +part : null;
    return typeof index === 'number' && !isNaN(index) ? index : null;
  }

  /**
   * Retrieves the unique host based on the specified host ID and accept policy.
   *
   * @param {Object} options - The options for retrieving the unique host.
   * @param {number} options.hostId - The host ID to compare with the current host.
   * @param {boolean} options.acceptWhenNoIds - Specifies whether to accept when there are no host IDs available.
   * @returns {boolean} - True if the host ID matches the current host, or if there are no host IDs available and the accepted policy allows it. False otherwise.
   */
  getUniqueHost({
    hostId,
    acceptWhenNoIds,
    key,
  }: {
    hostId?: number;
    acceptWhenNoIds?: boolean;
    key: string;
  }): boolean {
    try {
      const host = hostId ?? 0;
      this.hostKeys[host] = [...(this.hostKeys[host] ?? []), key];
      const index = this.hostIndex;
      const on = index == null ? !!acceptWhenNoIds : index === host;
      this.logger.debug`#getUniqueHost (${this.hostname}) ${{ key }} ${{ host, index, acceptWhenNoIds, on }}`;
      return on;
    } catch {
      this.logger.warning`#getUniqueHost no hostIndex for ${this.hostname}`;
    }
    return !!acceptWhenNoIds;
  }

  hostKeys: Record<number, Array<string>> = {};
}

/**
 * SysEnv / AbstractEnvironmentVariables 上可映射到 `process.env` 的配置字段名。
 *
 * - 与 class 字段同名（如 `AI_GOOGLE_VERTEX_API_KEY`），供 bootstrap `requiredEnvs` 等启动契约使用
 * - 只保留标量配置形态（string | number | boolean | nullish），排除 `environment` 等对象 getter
 * - 再排除已知非 env 的 getter / 内部字段（不可映射到 process.env）
 *
 * @example
 * ```ts
 * const keys: SysEnvConfigKey[] = ['AI_GOOGLE_VERTEX_API_KEY', 'DATABASE_URL'];
 * ```
 */
type AbstractEnvironmentScalar = string | number | boolean | undefined | null;

type AbstractEnvironmentScalarKey = {
  [K in keyof AbstractEnvironmentVariables]-?: AbstractEnvironmentVariables[K] extends AbstractEnvironmentScalar
    ? K
    : never;
}[keyof AbstractEnvironmentVariables];

/** Getters / non-env members that look scalar but are not process.env keys. */
type AbstractEnvironmentNonEnvScalarKey = 'isNodeDevelopment' | 'isCliMode' | 'NODE_NAME' | 'hostIndex';

export type SysEnvConfigKey = Exclude<AbstractEnvironmentScalarKey, AbstractEnvironmentNonEnvScalarKey> & string;

export interface ISysAppSettingRecord {
  key: string;
  scope: string;
  value: string | null;
  defaultValue: string | null;
  format: string;
  description?: string | null;
  deprecatedAt?: Date | null;
  createdBy?: string | null;
}

export interface ISysAppSettingClient {
  sysAppSetting: {
    findMany(args?: { where?: { scope?: { in: string[] } } }): Promise<ISysAppSettingRecord[]>;
    updateMany(args: {
      where: { key: { in: string[] }; scope?: string; createdBy?: string };
      data: { deprecatedAt: Date | null };
    }): Promise<{ count: number }>;
    createMany(args: {
      data: Array<{
        key: string;
        scope: string;
        defaultValue: string | null;
        format: SettingFormat;
        description?: string | null;
        createdBy?: string | null;
      }>;
      skipDuplicates?: boolean;
    }): Promise<{ count: number }>;
    findUnique(args: { where: { scope_key: { scope: string; key: string } } }): Promise<ISysAppSettingRecord | null>;
    create(args: {
      data: {
        key: string;
        scope: string;
        value: string | null;
        defaultValue: string | null;
        format: SettingFormat;
        description?: string | null;
        createdBy?: string | null;
      };
    }): Promise<ISysAppSettingRecord>;
    update(args: {
      where: { scope_key: { scope: string; key: string }; createdBy?: string };
      data: { defaultValue?: string | null; description?: string | null; deprecatedAt?: Date | null };
    }): Promise<ISysAppSettingRecord>;
  };
}

export interface AppConfigureOptions {
  /**
   * 无数据库模式
   *
   * 设计意图：
   * - 适用于纯 gRPC 服务、CLI 工具等无数据库连接的项目
   * - sync() 方法将跳过数据库同步，仅保留环境变量加载和验证能力
   * - 使用 createNoDBConfigure() 工厂函数创建
   */
  noDB?: boolean;

  /**
   * 项目 scope 标识
   *
   * 多项目共享 sys_app_settings 表时，用于隔离 orphan 检测和 scoped 字段。
   * @DatabaseField 默认写入 scope='shared'，{ scoped: true } 写入此 scope。
   * 未设置时所有操作仅在 'shared' scope 内。
   */
  scope?: string;
}

// ==================== Modern Schema-First Env Configuration (Single Source of Truth) ====================

/**
 * 安全数值转换：空字串或純空格預處理為 undefined（使 default/optional 生效），非法字串交由 Zod 報錯
 */
export function coerceNumber<T extends z.ZodType>(schema: T) {
  return z.preprocess((v) => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === 'string' && v.trim() === '') return undefined;
    if (typeof v !== 'string' && typeof v !== 'number') return v;
    const n = Number(v);
    return Number.isNaN(n) ? v : n;
  }, schema);
}

/**
 * 安全布尔值转换：未提供、空字串或纯空格预处理为 undefined（使 default / optional 生效）
 */
export function coerceBoolean<T extends z.ZodType>(schema: T) {
  return z.preprocess((v) => {
    if (v === undefined || v === null) return undefined;
    if (typeof v === 'string' && v.trim() === '') return undefined;
    if (v === true || v === 'true' || v === 1 || v === '1') return true;
    if (v === false || v === 'false' || v === 0 || v === '0') return false;
    return v;
  }, schema);
}

/**
 * 现代通用环境变量 Schema，包含系统基础服务与默认 AI 配置
 */
export const baseEnvSchema = z.object({
  ENV: z.enum(['prd', 'stg', 'dev']).optional(),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: coerceNumber(z.number().int().min(1).max(65535).default(3100)),
  GRPC_PORT: coerceNumber(z.number().int().min(1).max(65535).default(50051)),
  TZ: z.string().default('UTC'),
  LOG_LEVEL: z.enum(['verbose', 'debug', 'log', 'warn', 'error', 'fatal']).default('debug'),
  API_KEY: asDatabaseField(z.string().optional(), {
    format: 'string',
    description: '系统API密钥，仅用于验证系统级内部API请求，不自行设置的话每次启动都会变更，注意: 不要外部使用',
  }),
  NEST_DEBUG: z.string().optional(),
  DOPPLER_ENVIRONMENT: z.string().optional(),
  SESSION_SECRET: z.string().optional(),
  APP_WEB_DOMAINS: z.string().optional(),
  APP_NAME: z.string().optional(),
  SERVICE_NAME: z.string().optional(),
  TRACING_EXPORTER_URL: z.string().optional(),
  LOG_REDACTION_KEY: z.string().optional(),
  OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().optional(),
  OTEL_EXPORTER_OTLP_PROTOCOL: z.string().optional(),
  OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: z.string().optional(),
  OTEL_EXPORTER_OTLP_HEADERS: z.string().optional(),
  OTEL_EXPORTER_OTLP_TRACES_HEADERS: z.string().optional(),
  OTEL_LOG_LEVEL: z.string().optional(),
  APP_PROXY_ENABLED: coerceBoolean(z.boolean().optional()),
  APP_PROXY_HOST: z.string().optional(),
  APP_PROXY_PORT: coerceNumber(z.number().int().min(1).max(65535).optional()),
  GRAPHQL_PLAYGROUND_ENABLED: coerceBoolean(z.boolean().optional()),
  AI_OPENROUTER_API_KEY: z.string().optional(),
  AI_GOOGLE_API_KEY: z.string().optional(),
  AI_GOOGLE_VERTEX_API_KEY: z.string().optional(),
  GOOGLE_VERTEX_PROJECT: z.string().optional(),
  GOOGLE_VERTEX_LOCATION: z.string().optional(),
  AI_OPENAI_API_KEY: z.string().optional(),
  AI_BEDROCK_API_KEY: z.string().optional(),
  AI_BEDROCK_REGION: z.string().optional(),
  AI_JINA_API_KEY: z.string().optional(),
  AI_VOYAGE_API_KEY: z.string().optional(),
  AI_TYPESAFE_API_KEY: z.string().optional(),
  AI_LLM_TIMEOUT_MS: asDatabaseField(coerceNumber(z.number().min(30_000).default(120_000)), {
    format: 'number',
    description: '默认 LLM 调用超时（毫秒）',
  }),
  AI_LLM_MAX_RETRIES: asDatabaseField(coerceNumber(z.number().min(0).default(2)), {
    format: 'number',
    description: '默认 LLM 最大重试次数',
  }),
  // 不是 database field：打开会让请求内容进日志，只能由部署配置决定
  LOG_REQUEST_PAYLOADS: coerceBoolean(z.boolean().default(false)),
  PRISMA_TRANSACTION_TIMEOUT: asDatabaseField(coerceNumber(z.number().default(30_000)), {
    format: 'number',
    description: 'Prisma 事务超时时间（毫秒）',
  }),
  I18N_EXCEPTION_ENABLED: asDatabaseField(coerceBoolean(z.boolean().default(false)), {
    format: 'boolean',
    description: '是否启用异常处理器的 I18n 翻译功能',
  }),
  INFRA_REDIS_URL: z.string().optional(),
  CLUSTER_ENABLED: coerceBoolean(z.boolean().default(true)),
  CLUSTER_NODE_TTL_SECONDS: z.string().optional(),
  CLUSTER_HEARTBEAT_INTERVAL_MS: z.string().optional(),
  DATABASE_URL: z.string().optional(),
  PRISMA_QUERY_LOGGER: coerceBoolean(z.boolean().optional()),
  PRISMA_QUERY_LOGGER_WITH_PARAMS: coerceBoolean(z.boolean().optional()),
  PRISMA_MIGRATION: coerceBoolean(z.boolean().optional()),
  APP_CONFIG_SYNC_WRITE_ENABLED: coerceBoolean(z.boolean().default(false)),
  FEATURE_SCHEDULER: coerceBoolean(z.boolean().optional()),
  EXIT_ON_ERROR: coerceBoolean(z.boolean().default(true)),
  IN_FLIGHT_TIMEOUT_MS: coerceNumber(z.number().default(60_000)),
  DRAIN_DELAY_MS: coerceNumber(z.number().default(15_000)),
  GRPC_DRAIN_MS: coerceNumber(z.number().default(60_000)),
  GRPC_SERVICE_TOKEN: z.string().optional(),
});

export type BaseEnv = z.infer<typeof baseEnvSchema>;

/** Base-library `@DatabaseField` keys derived from the single schema authority (`baseEnvSchema`). */
const BASE_DATABASE_FIELD_KEYS: ReadonlySet<string> = new Set(
  Object.entries(baseEnvSchema.shape)
    .filter(([, fieldSchema]) => getDatabaseFieldSpec(fieldSchema) !== undefined)
    .map(([key]) => key),
);

// 🛡️ 静态编译期类型防卫：确保 baseEnvSchema 的每一个键名都与 AbstractEnvironmentVariables 中的属性对齐，杜绝命名漂移
export type _AssertBaseEnvKeys<T extends keyof AbstractEnvironmentVariables = keyof BaseEnv> = T;
export type _AssertBaseEnvCoverage<T extends keyof BaseEnv = SysEnvConfigKey> = T;

/**
 * 获取标准环境信息（对齐 AbstractEnvironmentVariables.environment 行为，支持 DOPPLER_ENVIRONMENT 回退）
 */
export function getEnvironment(vars: { ENV?: string; DOPPLER_ENVIRONMENT?: string }): {
  env: 'prd' | 'stg' | 'dev' | string;
  isProd: boolean;
} {
  const env = vars.ENV ?? vars.DOPPLER_ENVIRONMENT ?? 'dev';
  return {
    env,
    isProd: env === 'prd',
  };
}

export class AppConfigure<T extends AbstractEnvironmentVariables> {
  private readonly logger = getAppLogger(this.constructor.name);

  /** 敏感字段 redact：匹配命名规范或精确名称，日志输出替换为 *** */
  /**
   * 该 key 的值是否敏感、不可进日志。
   *
   * public 是为了可被单测直接钉住：它同时被启动日志和 syncFromDB 的默认值分歧告警使用，
   * 后者会打印「本服务的值 vs DB 里的值」——一旦这个谓词漏判，凭据就会每分钟进一次日志。
   */
  public static isSensitive(key: string): boolean {
    return /(_KEY|_SECRET|_TOKEN|_DSN|_PASSWORD)$/.test(key) || key === 'DATABASE_URL';
  }

  public readonly vars: T;
  /** Startup snapshot, environment values included. Not a source of defaults: see `declaredDefaults`. */
  public readonly originalVars: T;
  /** What the class initializers and base schema declare, per key of `vars`; the source of stored `defaultValue`. */
  private readonly declaredDefaults: Readonly<Record<string, unknown>>;

  /** sys 自动推断：EnvsClass === AbstractEnvironmentVariables 时为 SysEnv */
  private readonly sys: boolean;

  /**
   * 记录每个 key 的来源：'host'（K8s/系统环境变量）或 .env 文件路径
   * 用于启动日志区分 process.env vs .env 文件来源，帮助发现配置覆盖问题
   */
  private readonly envSourceMap: Map<string, string>;

  /**
   * Order of precedence:
   * process.env
   * .env.$(NODE_ENV).local
   * .env.local (Not checked when NODE_ENV is test.)
   * .env.$(NODE_ENV)
   * .env
   * @param EnvsClass - 环境变量类
   * @param options - 配置选项（scope 默认从 APP_NAME 环境变量获取）
   */
  constructor(
    readonly EnvsClass: new () => T,
    private readonly options: AppConfigureOptions = {},
  ) {
    // sys 自动推断：基类 = 系统配置，子类 = 应用配置
    this.sys = EnvsClass === (AbstractEnvironmentVariables as unknown);
    // scope 默认从 APP_NAME 环境变量获取，无需手动传
    if (!options.scope && process.env.APP_NAME) {
      options.scope = process.env.APP_NAME;
    }
    const envFilePath = (() => {
      switch (process.env.NODE_ENV) {
        case NODE_ENV.Test:
          // 测试环境应保持隔离：不要加载开发者本地的 `.env.local`（可能包含代理/证书等本机配置，甚至干扰解析）。
          // 允许使用可选的 `.env.test.local` 覆盖测试配置。
          return ['.env.test.local', '.env.test'];
        case NODE_ENV.Production:
          return ['.env.local', '.env'];
        default:
          return ['.env.development.local', '.env.local', '.env.development', '.env'];
      }
    })();

    // 在加载任何 .env 文件前，记录已有的 key（来自 K8s/系统 host 环境）
    const sourceMap = new Map<string, string>();
    for (const key of Object.keys(process.env)) {
      sourceMap.set(key, 'host');
    }

    if (this.sys) this.logger.info`load env from paths: ${envFilePath}`;
    envFilePath.forEach((env) => {
      // 使用 process.env.PWD 而不是 process.cwd() 的原因：
      // 1. process.cwd() 在 monorepo 项目中可能会指向子目录（如 .mastra/output）
      // 2. process.env.PWD 会保持原始的工作目录，即项目根目录
      // 3. 这样可以确保 .env 文件从正确的项目根目录加载，而不是从构建输出目录加载
      const fullPath = path.resolve(process.env.PWD ?? '', env);
      if (this.sys) this.logger.info`envFilePath: ${fullPath}`;
      // dotenvx 对于缺失文件会输出一条 “injecting env (0)” 的噪音日志（即使配置了 ignore MISSING_ENV_FILE）。
      // 这里主动跳过不存在的文件，保持启动/测试输出干净。
      if (!fs.existsSync(fullPath)) {
        return;
      }
      // override: false → host env 优先；加载后 diff 出新增 key 记录来源文件
      const beforeKeys = new Set(Object.keys(process.env));
      config({ path: fullPath, override: false, ignore: ['MISSING_ENV_FILE'] });
      for (const key of Object.keys(process.env)) {
        if (!beforeKeys.has(key)) sourceMap.set(key, env);
      }
    });
    this.envSourceMap = sourceMap;
    this.vars = this.validate();
    this.originalVars = structuredClone(this.vars); // 创建副本
    this.declaredDefaults = this.collectDeclaredDefaults();
  }

  private collectDeclaredDefaults(): Record<string, unknown> {
    const declared = new this.EnvsClass() as Record<string, unknown>;
    const baseShape = baseEnvSchema.shape as Record<string, z.ZodType | undefined>;
    return Object.fromEntries(
      Object.getOwnPropertyNames(this.vars).map((key) => {
        const baseSchema = baseShape[key];
        return [key, baseSchema ? declaredDefault(baseSchema, declared[key]) : declared[key]];
      }),
    );
  }

  private validate(): T {
    const instance = new this.EnvsClass();
    // `@DatabaseField() FOO?: string;` creates no own property. Without this, only a process whose environment
    // supplies FOO would manage it: the others deprecate its row and never read its database value.
    for (const key of (Reflect.getMetadata(DatabaseFieldKeysSymbol, instance) ?? []) as readonly string[]) {
      if (!(key in instance)) (instance as Record<string, unknown>)[key] = undefined;
    }
    const config = process.env;

    const isEnvClass = instance instanceof AbstractEnvironmentVariables;

    // 1. 核心契约先行 (Single Source of Truth & Ingress Coercion)
    // 只要是 AbstractEnvironmentVariables 及其子类，基础系统环境变量一律由 baseEnvSchema 完成强类型转换与清洗
    if (isEnvClass) {
      const parseResult = baseEnvSchema.safeParse(config);
      if (!parseResult.success) {
        this.logger.error`[SYS] Base environment validation failed:`;
        for (const issue of parseResult.error.issues) {
          this.logger.error`  ${issue.path.join('.')}: ${issue.message}`;
        }
        throw new Error(parseResult.error.issues.map((i) => i.path.join('.')).join(', '));
      }
      // 关键：将由 Schema 严格校验与类型转换 (Coercion) 后的强类型数据回赋给实例
      // 优先级规范：External Ingress (process.env) > Subclass Constructor Defaults (instance[key]) > Base Schema Fallback
      for (const [key, parsedVal] of Object.entries(parseResult.data)) {
        const rawVal = config[key];
        const isSupplied = rawVal !== undefined && (typeof rawVal !== 'string' || rawVal.trim() !== '');
        if (isSupplied) {
          // 外部显式提供了环境变量：采用经 Schema 校验与清洗后的强类型值
          (instance as Record<string, unknown>)[key] = parsedVal;
        } else {
          // 外部未提供环境变量：子类/实例构造函数默认值优先
          const currentVal = (instance as Record<string, unknown>)[key];
          if (currentVal !== undefined) {
            // 启动期双阶边界防卫 (Fail-Fast)：校验子类构造函数默认值是否符合 Schema 契约约束
            const fieldSchema = (baseEnvSchema.shape as Record<string, z.ZodType | undefined>)[key];
            if (fieldSchema) {
              const checkResult = fieldSchema.safeParse(currentVal);
              if (!checkResult.success) {
                this.logger.error`[SYS] Subclass default value validation failed for ${key}:`;
                for (const issue of checkResult.error.issues) {
                  this.logger.error`  ${issue.path.join('.')}: ${issue.message}`;
                }
                throw new Error(
                  `Invalid subclass default for ${key}: ${checkResult.error.issues.map((i) => i.message).join(', ')}`,
                );
              }
              (instance as Record<string, unknown>)[key] = checkResult.data;
            }
          } else {
            // 实例上为 undefined，回落到 Schema default
            (instance as Record<string, unknown>)[key] = parsedVal;
          }
        }
      }
    }

    // 2. 针对子类扩展的自定义属性（不在 baseEnvSchema 中的属性），做原生补充赋值与类型转换
    const baseKeys = isEnvClass ? new Set(Object.keys(baseEnvSchema.shape)) : new Set<string>();
    for (const key of Object.getOwnPropertyNames(instance)) {
      if (key === 'constructor' || key === 'logger' || baseKeys.has(key)) continue;
      const rawVal = config[key];
      if (rawVal !== undefined && rawVal !== '') {
        const defaultVal = (instance as Record<string, unknown>)[key];
        if (typeof defaultVal === 'number') {
          const num = Number(rawVal);
          if (!Number.isFinite(num)) {
            this.logger.error`[SYS] Invalid numeric environment variable for ${key}: ${rawVal}`;
            throw new Error(`Invalid numeric environment variable for ${key}: ${rawVal}`);
          }
          (instance as Record<string, unknown>)[key] = num;
        } else if (typeof defaultVal === 'boolean') {
          const lower = rawVal.trim().toLowerCase();
          if (['true', '1', 'yes', 'on'].includes(lower)) {
            (instance as Record<string, unknown>)[key] = true;
          } else if (['false', '0', 'no', 'off'].includes(lower)) {
            (instance as Record<string, unknown>)[key] = false;
          } else {
            this.logger.error`[SYS] Invalid boolean environment variable for ${key}: ${rawVal}`;
            throw new Error(`Invalid boolean environment variable for ${key}: ${rawVal}`);
          }
        } else {
          (instance as Record<string, unknown>)[key] = rawVal;
        }
      }
    }
    // 处理环境变量中存在但实例未声明默认值的键
    for (const [key, rawVal] of Object.entries(config)) {
      if (rawVal !== undefined && !(key in instance)) {
        (instance as Record<string, unknown>)[key] = rawVal;
      }
    }

    // 启动时打印配置项来源
    if (process.env.NODE_ENV !== NODE_ENV.Test) {
      const src = (key: string) => this.envSourceMap.get(key) ?? 'default';

      if (isEnvClass) {
        Object.entries(instance as object).forEach(([key, value]) => {
          if (
            key.includes('_ENABLE') ||
            key.startsWith('APP_') ||
            key.startsWith('AI_') ||
            key.startsWith('LOG_') ||
            key.startsWith('OTEL_') ||
            key.startsWith('FEATURE_')
          ) {
            const display = AppConfigure.isSensitive(key) ? '***' : value;
            this.logger.debug`[ENV] ${key}=${display} (from ${src(key)})`;
          }
        });
      }

      Object.entries(instance as object).forEach(([key, value]) => {
        if (!this.sys && !Object.getOwnPropertyNames(AbstractEnvironmentVariables.prototype).includes(key)) return;
        const isDatabaseField = Reflect.getMetadata(DatabaseFieldSymbol, AbstractEnvironmentVariables.prototype, key);
        if (key.includes('_ENABLE')) {
          const display = AppConfigure.isSensitive(key) ? '***' : value;
          this.logger
            .info`[${this.sys ? 'SYS' : 'App'}] ${isDatabaseField ? '<- DB -> ' : ''}[${src(key)}] ${{ key, value: display }}`;
        }
      });
      Object.entries(instance as object).forEach(([key, value]) => {
        if (!this.sys && !Object.getOwnPropertyNames(AbstractEnvironmentVariables.prototype).includes(key)) return;
        const isDatabaseField = Reflect.getMetadata(DatabaseFieldSymbol, AbstractEnvironmentVariables.prototype, key);
        if (key.startsWith('APP_')) {
          const display = AppConfigure.isSensitive(key) ? '***' : value;
          this.logger
            .info`[${this.sys ? 'SYS' : 'App'}] ${isDatabaseField ? '<- DB -> ' : ''}[${src(key)}] ${{ key, value: display }}`;
        }
      });
    }
    configureLogger.debug`[${this.sys ? 'SYS' : 'App'}] Configure validated`;
    return instance;
  }

  /**
   * 同步配置到数据库
   *
   * 无数据库项目使用 createNoDBConfigure() 创建实例，sync() 会自动跳过
   */
  async sync(prisma: ISysAppSettingClient) {
    if (this.options.noDB) {
      this.logger.debug`${'#sync skipped (noDB mode)'}`;
      return;
    }
    await AppConfigure.syncFromDB(prisma, this.declaredDefaults, this.vars, {
      scope: this.options.scope,
      baseline: this.originalVars,
    });
    syncBaseDatabaseFieldsToSysEnv(this.vars as unknown as Record<string, unknown>);
  }

  static async syncFromDB<T extends object>(
    prisma: ISysAppSettingClient,
    /** Declared default per managed field; stored as `defaultValue`, so it must not carry environment values. */
    declaredDefaults: object,
    activeEnvs: T,
    options?: { scope?: string; baseline?: object },
  ) {
    const SHARED = 'shared';
    const rawScope = options?.scope;
    const projectScope = rawScope === SHARED ? undefined : rawScope;
    const validateDbValue = (
      field: string,
      rawValue: unknown,
    ): { ok: true; value: unknown } | { ok: false; reason: string } => {
      try {
        // 1. 核心契约先行 (Single Source of Truth & Safe-Reject)
        // 若字段在 baseEnvSchema 中有明确定义，必须完全通过对应 Schema 节点的校验与转制（包括数值范围约束）
        const baseSchema = (baseEnvSchema.shape as Record<string, z.ZodType>)[field];
        if (baseSchema) {
          const result = baseSchema.safeParse(rawValue);
          if (result.success) {
            return { ok: true, value: result.data };
          }
          return {
            ok: false,
            reason: result.error.issues.map((i) => `${i.path.join('.') || field}: ${i.message}`).join('; '),
          };
        }

        const format = Reflect.getMetadata(DatabaseFieldFormatSymbol, activeEnvs, field) as string | undefined;
        let converted = rawValue;
        if (format === 'number') {
          const num = typeof rawValue === 'number' ? rawValue : Number(rawValue);
          if (!Number.isFinite(num)) {
            return { ok: false, reason: `${field} must be a valid finite number` };
          }
          converted = num;
        } else if (format === 'boolean') {
          if (typeof rawValue === 'boolean') {
            converted = rawValue;
          } else {
            const str = String(rawValue).trim().toLowerCase();
            if (['true', '1'].includes(str)) converted = true;
            else if (['false', '0'].includes(str)) converted = false;
            else return { ok: false, reason: `${field} must be a boolean` };
          }
        } else if (format === 'json') {
          if (typeof rawValue === 'string') {
            try {
              converted = JSON5.parse(rawValue);
            } catch {
              return { ok: false, reason: `${field} must be valid JSON` };
            }
          }
        } else if (format === 'string') {
          if (typeof rawValue !== 'string') {
            converted = String(rawValue);
          }
        }
        return { ok: true, value: converted };
      } catch (error: unknown) {
        return {
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    };
    const fields = Object.getOwnPropertyNames(declaredDefaults)
      .filter((field) => Reflect.getMetadata(DatabaseFieldSymbol, activeEnvs, field))
      .map((field) => ({
        field,
        format: settingFormatSchema.parse(Reflect.getMetadata(DatabaseFieldFormatSymbol, activeEnvs, field)),
        description: Reflect.getMetadata(DatabaseFieldDescriptionSymbol, activeEnvs, field) as string | undefined,
        isScoped: Reflect.getMetadata(DatabaseFieldScopedSymbol, activeEnvs, field) === true,
        defaultValue: (declaredDefaults as Record<string, unknown>)[field],
        value: (activeEnvs as Record<string, unknown>)[field],
      }));
    const logger = getAppLogger('AppConfigure');
    const writeEnabled = !!projectScope;
    if (rawScope === SHARED) logger.error`#syncFromDB reserved project scope; using read-only mode`;
    const appSettings = await prisma.sysAppSetting.findMany({
      where: { scope: { in: projectScope ? [SHARED, projectScope] : [SHARED] } },
    });
    const stats = {
      runtimeOverridesApplied: 0,
      runtimeOverridesUnchanged: 0,
      runtimeOverridesReset: 0,
      runtimeMissingDBValue: 0,
      runtimeInvalidDBValue: 0,
      metadataDeprecatedMarked: 0,
      metadataRestored: 0,
      metadataCreated: 0,
      metadataUpdated: 0,
      metadataUpdateFailed: 0,
      metadataSkippedNotOwned: 0,
      metadataDefaultConflicts: 0,
    };
    const baseline = options?.baseline as Record<string, unknown> | undefined;
    const cloneBaselineValue = (value: unknown, fieldName: string): unknown => {
      if (typeof value !== 'object' || value === null) return value;
      try {
        return structuredClone(value);
      } catch (error) {
        logger.warning`#syncFromDB failed to clone baseline for ${fieldName}: ${error instanceof Error ? error.message : String(error)}`;
        return value;
      }
    };
    const metadata = projectScope ? planSettingMetadata(fields, appSettings, projectScope) : undefined;
    if (metadata) {
      await applySettingStructure(prisma, metadata);
      stats.metadataDeprecatedMarked = metadata.deprecations.reduce((n, item) => n + item.keys.length, 0);
      stats.metadataRestored = metadata.restorations.reduce((n, item) => n + item.keys.length, 0);
      stats.metadataCreated = metadata.creations.length;
      stats.metadataSkippedNotOwned = metadata.skippedNotOwned;
      stats.metadataDefaultConflicts = metadata.conflicts.length;
      if (metadata.conflicts.length)
        logger.warning`#syncFromDB shared default conflicts: ${metadata.conflicts.join(', ')}`;
    }
    // Preserve the legacy per-field admission contract. Schema runtimes validate the whole snapshot.
    for (const field of fields) {
      const row = effectiveSetting(field, appSettings, projectScope);
      let value: unknown = row?.value;
      if (row && row.format !== 'string' && value != null) {
        const raw = typeof value === 'string' ? value.trim() : value;
        if (raw === '') value = null;
        else {
          try {
            value = typeof raw === 'string' ? JSON.parse(raw) : raw;
          } catch {
            stats.runtimeInvalidDBValue++;
            logger.warning`#syncFromDB invalid stored JSON for ${field.field}`;
            continue;
          }
        }
      }
      if (value == null) {
        stats.runtimeMissingDBValue++;
        if (baseline) {
          const rawBaseline = Object.hasOwn(baseline, field.field) ? baseline[field.field] : field.defaultValue;
          const baselineValue = cloneBaselineValue(rawBaseline, field.field);
          if (!_.isEqual(field.value, baselineValue)) {
            (activeEnvs as Record<string, unknown>)[field.field] = baselineValue;
            stats.runtimeOverridesReset++;
            logger.info`#syncFromDB reset cleared override for ${field.field}`;
          }
        }
        continue;
      }
      const validated = validateDbValue(field.field, value);
      if (!validated.ok) {
        stats.runtimeInvalidDBValue++;
        logger.warning`#syncFromDB invalid stored value for ${field.field}`;
      } else if (!_.isEqual(field.value, validated.value)) {
        (activeEnvs as Record<string, unknown>)[field.field] = validated.value;
        stats.runtimeOverridesApplied++;
      } else stats.runtimeOverridesUnchanged++;
    }
    if (metadata && projectScope) {
      for (const update of metadata.updates) {
        stats.metadataUpdated++;
        try {
          await applySettingUpdate(prisma, update, projectScope);
        } catch (error) {
          // Existing callers consume these statistics; the schema runtime instead returns Err.
          stats.metadataUpdateFailed++;
          logger.error`#syncFromDB metadata update failed for ${update.field.field}: ${errorStack(error)}`;
        }
      }
    }
    if (!projectScope && fields.some((field) => field.isScoped)) {
      logger.warning`#syncFromDB scoped fields without project scope use shared values in read-only mode`;
    }
    logger.info`#syncFromDB mode=${writeEnabled ? 'read-write' : 'read-only'} scope=${projectScope ?? SHARED} managed=${fields.length} stats=${JSON.stringify(stats)}`;
    return stats;
  }
}

/**
 * 创建无数据库模式的 AppConfigure
 *
 * 适用于纯 gRPC 服务、CLI 工具等无数据库连接的项目。
 * sync() 方法会自动跳过，仅保留环境变量加载和验证能力。
 *
 * @example
 * ```typescript
 * import { AbstractEnvironmentVariables, createNoDBConfigure } from '@app/env';
 *
 * class EnvironmentVariables extends AbstractEnvironmentVariables {
 *   override DATABASE_URL?: string; // 覆盖为可选
 *   WEATHER_API_KEY?: string;
 * }
 *
 * export const AppEnvs = createNoDBConfigure(EnvironmentVariables).vars;
 * ```
 */
export function createNoDBConfigure<T extends AbstractEnvironmentVariables>(EnvsClass: new () => T): AppConfigure<T> {
  return new AppConfigure(EnvsClass, { noDB: true });
}

export const SysEnv = new AppConfigure(AbstractEnvironmentVariables).vars;

/**
 * Propagates synced base `@DatabaseField` values from consumer `AppEnvs` / `createEnvConfig().vars`
 * into the `SysEnv` singleton so `@app/libs` runtime readers observe DB updates without duplicating state.
 */
function syncBaseDatabaseFieldsToSysEnv(source: Record<string, unknown>, candidateKeys?: Iterable<string>): void {
  if (source === (SysEnv as unknown)) return;
  const target = SysEnv as unknown as Record<string, unknown>;
  for (const key of candidateKeys ?? BASE_DATABASE_FIELD_KEYS) {
    if (!BASE_DATABASE_FIELD_KEYS.has(key)) continue;
    target[key] = Object.hasOwn(source, key) ? source[key] : undefined;
  }
}

export interface CreateEnvConfigOptions {
  scope?: string;
  loadDotEnv?: boolean;
}

/**
 * 现代 Schema-First 环境变量配置加载器
 *
 * 1. 级联加载 .env 文件（遵从 host -> .env.[local] -> defaults 优先序）
 * 2. 基于 Standard Schema / Zod 校验，自动完成类型转换与推导
 * 3. 敏感字段自动脱敏日志输出
 */
export function createEnvConfig<T extends z.ZodRawShape>(
  schema: z.ZodObject<T>,
  options: CreateEnvConfigOptions = {},
): {
  vars: z.infer<z.ZodObject<T>>;
  envSourceMap: Map<string, string>;
  isSensitive: (key: string) => boolean;
  environment: {
    env: string;
    isProd: boolean;
  };
  databaseFields: Array<{ key: string; spec: DatabaseFieldSpec }>;
  sync: SchemaConfigSync;
} {
  const envSourceMap = new Map<string, string>();
  for (const key of Object.keys(process.env)) {
    envSourceMap.set(key, 'host');
  }

  if (options.loadDotEnv !== false) {
    const envFilePath = (() => {
      switch (process.env.NODE_ENV) {
        case NODE_ENV.Test:
          return ['.env.test.local', '.env.test'];
        case NODE_ENV.Production:
          return ['.env.local', '.env'];
        default:
          return ['.env.development.local', '.env.local', '.env.development', '.env'];
      }
    })();

    envFilePath.forEach((env) => {
      const fullPath = path.resolve(process.env.PWD ?? '', env);
      if (!fs.existsSync(fullPath)) return;
      const beforeKeys = new Set(Object.keys(process.env));
      config({ path: fullPath, override: false, ignore: ['MISSING_ENV_FILE'] });
      for (const key of Object.keys(process.env)) {
        if (!beforeKeys.has(key)) envSourceMap.set(key, env);
      }
    });
  }

  const rawBaseline = { ...process.env };
  const parsed = schema.safeParse(rawBaseline);
  if (!parsed.success) {
    const logger = getAppLogger('Configure');
    logger.error`[Env] Configuration validation failed:`;
    for (const issue of parsed.error.issues) {
      const pathStr = issue.path.join('.');
      logger.error`  ${pathStr}: ${issue.message}`;
    }
    throw new Error(`Environment validation failed: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }

  const rawVars = parsed.data as Record<string, unknown>;
  const configuredEnv = [rawVars.ENV, rawVars.DOPPLER_ENVIRONMENT].find(
    (value): value is string => typeof value === 'string' && value.trim().length > 0,
  );
  if (
    (rawBaseline.NODE_ENV === NODE_ENV.Production || rawVars.NODE_ENV === NODE_ENV.Production) &&
    configuredEnv === undefined
  ) {
    throw Oops.Panic.Config('Production configuration requires ENV or DOPPLER_ENVIRONMENT');
  }
  const resolvedEnv = configuredEnv ?? 'dev';
  const environment = {
    env: resolvedEnv,
    isProd: resolvedEnv === 'prd',
  };

  const databaseFields: Array<{ key: string; spec: DatabaseFieldSpec }> = [];
  for (const [key, fieldSchema] of Object.entries(schema.shape)) {
    const spec = getDatabaseFieldSpec(fieldSchema);
    if (spec) {
      databaseFields.push({ key, spec });
    }
  }

  return {
    vars: parsed.data,
    envSourceMap,
    isSensitive: AppConfigure.isSensitive,
    environment,
    databaseFields,
    sync: createSchemaConfigSync(schema, {
      vars: parsed.data,
      rawBaseline,
      databaseFields,
      envSourceMap,
      scope: options.scope,
      onApplied: () => {
        syncBaseDatabaseFieldsToSysEnv(
          parsed.data,
          databaseFields.map((field) => field.key),
        );
      },
    }),
  };
}
