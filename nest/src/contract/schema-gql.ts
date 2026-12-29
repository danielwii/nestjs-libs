import 'reflect-metadata';

import { ArgsType, CLASS_TYPE_METADATA, Field, Float, ID, InputType, Int } from '@nestjs/graphql';

import { isStandardSchema, SCHEMA_DTO_BRAND } from './schema-dto';

import type { SchemaDtoConstructor } from './schema-dto';
import type { FieldOptions, ReturnTypeFuncValue } from '@nestjs/graphql';
import type { StandardSchemaV1 } from '@standard-schema/spec';

export type GqlInput<S extends StandardSchemaV1> = StandardSchemaV1.InferInput<S>;

export interface SchemaInputTypeOptions {
  description?: string;
  isOneOf?: boolean;
}

interface ZodDefLike {
  type?: string;
  format?: string;
  isInt?: boolean;
  check?: string;
  checks?: Array<{
    _zod?: { def?: ZodDefLike };
    def?: ZodDefLike;
  }>;
  innerType?: unknown;
  in?: unknown;
  schema?: unknown;
  element?: unknown;
  defaultValue?: unknown;
  entries?: Record<string, string | number>;
  shape?: Record<string, unknown> | (() => Record<string, unknown>);
}

interface ZodNodeLike {
  _zod?: { def?: ZodDefLike };
  def?: ZodDefLike;
  shape?: Record<string, unknown>;
  description?: string;
  isOptional?: () => boolean;
  isNullable?: () => boolean;
  meta?: () => Record<string, unknown> | undefined;
}

interface UnwrappedFieldAnalysis {
  leafNode: ZodNodeLike;
  leafDef: ZodDefLike;
  nullable: boolean;
  hasDefaultValue: boolean;
  defaultValue?: unknown;
  description?: string;
  meta: Record<string, unknown>;
}

interface DerivedFieldMeta {
  propertyKey: string;
  typeFn: () => ReturnTypeFuncValue;
  fieldOptions: FieldOptions;
}

type SchemaHostMeta = (
  | {
      kind: 'inputType';
      name: string;
      inputOptions: SchemaInputTypeOptions;
      registryKeys: object[];
    }
  | {
      kind: 'args';
    }
) & {
  fields: DerivedFieldMeta[];
  claimedBy?: object;
};

/**
 * 註冊表：紀錄已透過 createSchemaInputType() 搭配 @SchemaGqlType() 註冊的 Schema -> 具體子類映射，
 * 支援嵌套對象 Schema 自動解析對應的 GraphQL InputType。
 */
const SCHEMA_INPUT_TYPE_REGISTRY = new WeakMap<object, ReturnTypeFuncValue>();
const SCHEMA_HOST_META = new WeakMap<object, SchemaHostMeta>();

function getZodDef(node: unknown): ZodDefLike | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const candidate = node as ZodNodeLike;
  return candidate._zod?.def ?? candidate.def;
}

/**
 * 從根 Schema 提取物件欄位定義表 (shape)。
 * 支援直接 z.object() 或包裹在 pipe / transform / readonly 外層的物件 Schema。
 */
function extractObjectShape(schema: unknown, callerName: string): Record<string, unknown> {
  let current: unknown = schema;
  const visited = new Set<unknown>();

  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const node = current as ZodNodeLike;

    if (node.shape && typeof node.shape === 'object') {
      return node.shape;
    }

    const def = getZodDef(node);
    if (!def) break;

    if (def.shape) {
      return typeof def.shape === 'function' ? def.shape() : def.shape;
    }

    current = def.innerType ?? def.in ?? def.schema;
  }

  throw new TypeError(
    `[${callerName}] Schema must be a Zod object schema with an inspectable shape for automatic GraphQL SDL derivation.`,
  );
}

/**
 * 遞歸剝離欄位外層修飾器 (optional / nullable / default / prefault / readonly / pipe)，
 * 並沿途聚合 nullable 狀態、description 與 .meta() 元數據。
 */
function analyzeFieldSchema(fieldSchema: unknown, isRoot = false): UnwrappedFieldAnalysis {
  let current: unknown = fieldSchema;
  let nullable = false;
  let hasDefaultValue = false;
  let defaultValue: unknown;
  let description: string | undefined;
  const mergedMeta: Record<string, unknown> = {};
  const visited = new Set<unknown>();

  while (current && typeof current === 'object' && !visited.has(current)) {
    visited.add(current);
    const node = current as ZodNodeLike;

    // 若當前節點已是透過 createSchemaInputType() 搭配 @SchemaGqlType() 註冊的嵌套 InputType Schema，
    // 停止向內剝離，避免將嵌套 InputType 自身的類級 description / meta 誤貼到父級欄位上。
    if (!isRoot && SCHEMA_INPUT_TYPE_REGISTRY.has(node)) {
      return {
        leafNode: node,
        leafDef: getZodDef(node) ?? {},
        nullable,
        hasDefaultValue,
        defaultValue,
        description,
        meta: mergedMeta,
      };
    }

    const nodeMeta = typeof node.meta === 'function' ? node.meta() : undefined;

    if (nodeMeta && typeof nodeMeta === 'object') {
      for (const [k, v] of Object.entries(nodeMeta)) {
        if (mergedMeta[k] === undefined) {
          mergedMeta[k] = v;
        }
      }
    }

    if (description === undefined) {
      const metaDesc = typeof nodeMeta?.description === 'string' ? nodeMeta.description : undefined;
      description = node.description ?? metaDesc;
    }

    const def = getZodDef(node);
    if (!def) {
      return { leafNode: node, leafDef: {}, nullable, hasDefaultValue, defaultValue, description, meta: mergedMeta };
    }

    if (def.type === 'optional' || def.type === 'nullable') {
      nullable = true;
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }

    if (def.type === 'default') {
      const resolvedDefault = def.defaultValue;
      if (!hasDefaultValue && resolvedDefault !== undefined && typeof resolvedDefault !== 'function') {
        hasDefaultValue = true;
        defaultValue = resolvedDefault;
      } else if (!hasDefaultValue) {
        nullable = true;
      }
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }

    if (def.type === 'prefault') {
      nullable = true;
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }

    if (def.type === 'nonoptional') {
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }

    if (def.type === 'readonly' || def.type === 'catch') {
      if (def.innerType) {
        current = def.innerType;
        continue;
      }
    }

    if (def.type === 'pipe' || def.type === 'transform') {
      const next = def.in ?? def.innerType ?? def.schema;
      if (next) {
        current = next;
        continue;
      }
    }

    return { leafNode: node, leafDef: def, nullable, hasDefaultValue, defaultValue, description, meta: mergedMeta };
  }

  return {
    leafNode: (current as ZodNodeLike | undefined) ?? {},
    leafDef: getZodDef(current) ?? {},
    nullable,
    hasDefaultValue,
    defaultValue,
    description,
    meta: mergedMeta,
  };
}

function isIntegerDef(def: ZodDefLike): boolean {
  if (def.type === 'int' || def.format === 'safeint' || def.format === 'int32' || def.isInt === true) {
    return true;
  }
  if (Array.isArray(def.checks)) {
    return def.checks.some((chk) => {
      const cDef = chk._zod?.def ?? chk.def;
      return cDef?.format === 'safeint' || cDef?.format === 'int32' || cDef?.isInt === true || cDef?.check === 'int';
    });
  }
  return false;
}

function isUuidOrIdDef(def: ZodDefLike, meta: Record<string, unknown>): boolean {
  if (meta.gqlId === true || meta.id === true || meta.gqlType === 'ID' || meta.gqlType === ID) {
    return true;
  }
  if (def.type === 'uuid' || def.type === 'guid' || def.format === 'uuid' || def.format === 'guid') {
    return true;
  }
  if (Array.isArray(def.checks)) {
    return def.checks.some((chk) => {
      const cDef = chk._zod?.def ?? chk.def;
      return cDef?.format === 'uuid' || cDef?.format === 'guid';
    });
  }
  return false;
}

function resolveGqlTypeFn(
  analysis: UnwrappedFieldAnalysis,
  propertyKey: string,
  callerName: string,
): () => ReturnTypeFuncValue {
  const { leafNode, leafDef, meta } = analysis;

  // 1. 優先支援 Zod v4 原生 .meta({ gqlType: 'ID' }) / .meta({ gqlId: true })
  if (meta.gqlId === true || meta.id === true || meta.gqlType === 'ID' || meta.gqlType === ID) {
    return () => ID;
  }
  if (meta.gqlType === 'Int' || meta.gqlType === Int) {
    return () => Int;
  }
  if (meta.gqlType === 'Float' || meta.gqlType === Float) {
    return () => Float;
  }
  if (typeof meta.gqlType === 'function' || (typeof meta.gqlType === 'object' && meta.gqlType !== null)) {
    const customType = meta.gqlType as ReturnTypeFuncValue;
    return () => customType;
  }

  // 2. 檢查是否為已透過 @SchemaGqlType() 註冊的嵌套 InputType Schema
  const lookupKey = SCHEMA_INPUT_TYPE_REGISTRY.has(leafNode)
    ? leafNode
    : leafNode.shape && typeof leafNode.shape === 'object' && SCHEMA_INPUT_TYPE_REGISTRY.has(leafNode.shape)
      ? leafNode.shape
      : undefined;
  const registeredInput = lookupKey ? SCHEMA_INPUT_TYPE_REGISTRY.get(lookupKey) : undefined;
  if (lookupKey && registeredInput) {
    return () => SCHEMA_INPUT_TYPE_REGISTRY.get(lookupKey) ?? registeredInput;
  }

  // 3. 根據 Zod v4 _zod.def.type 自動推導
  switch (leafDef.type) {
    case 'string':
    case 'uuid':
    case 'guid':
    case 'cuid':
    case 'cuid2':
    case 'ulid':
    case 'nanoid': {
      if (isUuidOrIdDef(leafDef, meta)) {
        return () => ID;
      }
      return () => String;
    }

    case 'number':
    case 'int': {
      if (isIntegerDef(leafDef)) {
        return () => Int;
      }
      return () => Float;
    }

    case 'boolean':
      return () => Boolean;

    case 'date':
      return () => Date;

    case 'enum':
    case 'nativeEnum': {
      if (leafDef.entries && typeof leafDef.entries === 'object') {
        const enumRef = leafDef.entries;
        return () => enumRef;
      }
      throw new TypeError(`[${callerName}] Enum field '${propertyKey}' is missing enum entries.`);
    }

    case 'array': {
      if (!leafDef.element) {
        throw new TypeError(`[${callerName}] Array field '${propertyKey}' is missing an element schema.`);
      }
      const elementAnalysis = analyzeFieldSchema(leafDef.element);
      const elementTypeFn = resolveGqlTypeFn(elementAnalysis, `${propertyKey}[]`, callerName);
      return () => [elementTypeFn()];
    }

    case 'object': {
      const registeredInput = SCHEMA_INPUT_TYPE_REGISTRY.get(leafNode);
      if (registeredInput) {
        return () => SCHEMA_INPUT_TYPE_REGISTRY.get(leafNode) ?? registeredInput;
      }
      throw new TypeError(
        `[${callerName}] Nested object field '${propertyKey}' must be created via createSchemaInputType() with @SchemaGqlType() first or annotated with .meta({ gqlType }).`,
      );
    }

    default:
      throw new TypeError(
        `[${callerName}] Unsupported Zod schema type '${leafDef.type ?? 'unknown'}' on field '${propertyKey}'.`,
      );
  }
}

function resolveFieldNullableOption(analysis: UnwrappedFieldAnalysis): boolean | 'items' | 'itemsAndList' {
  if (analysis.leafDef.type === 'array' && analysis.leafDef.element) {
    const elementAnalysis = analyzeFieldSchema(analysis.leafDef.element);
    if (elementAnalysis.nullable) {
      return analysis.nullable ? 'itemsAndList' : 'items';
    }
  }
  return analysis.nullable;
}

function resolveDeprecationReason(meta: Record<string, unknown>): string | undefined {
  if (typeof meta.deprecationReason === 'string') {
    return meta.deprecationReason;
  }
  if (typeof meta.deprecated === 'string') {
    return meta.deprecated;
  }
  if (meta.deprecated === true) {
    return 'No longer supported';
  }
  return undefined;
}

function resolveGqlFieldName(meta: Record<string, unknown>): string | undefined {
  if (typeof meta.gqlName === 'string' && meta.gqlName.length > 0) {
    return meta.gqlName;
  }
  return undefined;
}

function deriveAutoFields(
  schema: unknown,
  callerName: string,
): { shape: Record<string, unknown>; fields: DerivedFieldMeta[] } {
  const shape = extractObjectShape(schema, callerName);
  const fields: DerivedFieldMeta[] = [];

  for (const [propertyKey, fieldSchema] of Object.entries(shape)) {
    const analysis = analyzeFieldSchema(fieldSchema);
    const typeFn = resolveGqlTypeFn(analysis, propertyKey, callerName);
    const nullableOpt = resolveFieldNullableOption(analysis);
    const deprecationReason = resolveDeprecationReason(analysis.meta);
    const gqlName = resolveGqlFieldName(analysis.meta);
    const sharedFieldOptions: FieldOptions = {
      description: analysis.description,
      ...(deprecationReason !== undefined ? { deprecationReason } : {}),
      ...(gqlName !== undefined ? { name: gqlName } : {}),
      ...(analysis.hasDefaultValue ? { defaultValue: analysis.defaultValue } : {}),
    };
    const fieldOptions: FieldOptions =
      nullableOpt === true
        ? {
            nullable: true,
            ...sharedFieldOptions,
          }
        : {
            nullable: nullableOpt,
            ...sharedFieldOptions,
          };
    fields.push({ propertyKey, typeFn, fieldOptions });
  }

  return { shape, fields };
}

/**
 * Registers GraphQL `@InputType()` or `@ArgsType()` and Zod-derived `@Field()` metadata directly on a concrete
 * subclass of `createSchemaInputType()` or `createSchemaArgsType()` using only public `@nestjs/graphql` APIs.
 *
 * Because TypeScript evaluates class decorators bottom-up:
 * - A duplicate `@SchemaGqlType()` on the same class, or reusing a single factory host class across two
 *   subclasses, throws `Error` before mutating the registry or NestJS metadata.
 * - An `@InputType()` or `@ArgsType()` placed **below** `@SchemaGqlType()` writes `CLASS_TYPE_METADATA` first
 *   and is detected and rejected before `@SchemaGqlType()` registers its own fields or type metadata.
 * - **Known limitation:** Placing `@InputType('Other')` or `@ArgsType()` **above** `@SchemaGqlType()` executes
 *   after `@SchemaGqlType()` returns and overwrites the metadata in place via `@nestjs/graphql`'s `replaceOrPush`;
 *   the inner decorator cannot intercept it. Do not stack `@InputType()` or `@ArgsType()` above `@SchemaGqlType()`.
 */
export function SchemaGqlType(): ClassDecorator {
  return (target) => {
    const hostClass: unknown = Object.getPrototypeOf(target);
    const meta = hostClass && typeof hostClass === 'function' ? SCHEMA_HOST_META.get(hostClass) : undefined;
    if (!meta) {
      throw new TypeError(
        `[SchemaGqlType] "${target.name}" must directly extend createSchemaInputType() or createSchemaArgsType().`,
      );
    }

    if (meta.claimedBy === target) {
      throw new Error(
        `[SchemaGqlType] "${target.name}" is already decorated with @SchemaGqlType(). Remove the duplicate decorator.`,
      );
    }

    if (meta.claimedBy !== undefined) {
      const existingName =
        'name' in meta.claimedBy && typeof meta.claimedBy.name === 'string' ? meta.claimedBy.name : 'unknown';
      const factoryName = meta.kind === 'inputType' ? 'createSchemaInputType' : 'createSchemaArgsType';
      throw new Error(
        `[SchemaGqlType] Factory host class for "${target.name}" is already claimed by "${existingName}". Call ${factoryName}() separately for each subclass.`,
      );
    }

    const existingClassType: unknown = Reflect.getOwnMetadata(CLASS_TYPE_METADATA, target);
    if (existingClassType !== undefined) {
      const existingDecorator =
        existingClassType === 'inputType'
          ? '@InputType()'
          : existingClassType === 'args'
            ? '@ArgsType()'
            : typeof existingClassType === 'string'
              ? `GraphQL class metadata ("${existingClassType}")`
              : 'another GraphQL class decorator';
      const factoryName = meta.kind === 'inputType' ? 'createSchemaInputType' : 'createSchemaArgsType';
      throw new Error(
        `[${factoryName}] Subclass "${target.name}" must not be decorated with ${existingDecorator}. Remove ${existingDecorator} and let @SchemaGqlType() manage GraphQL metadata as the single source of truth.`,
      );
    }

    meta.claimedBy = target;

    if (meta.kind === 'inputType') {
      for (const key of meta.registryKeys) {
        SCHEMA_INPUT_TYPE_REGISTRY.set(key, target);
      }
      SCHEMA_INPUT_TYPE_REGISTRY.set(target, target);
    }

    const prototype = Reflect.get(target, 'prototype');
    for (const field of meta.fields) {
      Field(field.typeFn, field.fieldOptions)(prototype, field.propertyKey);
    }

    if (meta.kind === 'inputType') {
      InputType(meta.name, meta.inputOptions)(target);
    } else {
      ArgsType()(target);
    }
  };
}

/**
 * 創建 GraphQL `@InputType()` 類型的 Schema DTO 基類工廠（100% 從 Zod v4 AST 自動推導，零手寫字段表）。
 * 具體子類必須標註 `@SchemaGqlType()`，由公開 NestJS 裝飾器直接註冊元數據與嵌套註冊表。
 *
 * @param schema 符合 Standard Schema 規範的 Zod v4 物件 Schema
 * @param name GraphQL SDL 中的 InputType 唯一名稱
 * @param options 可選的 InputType 類級選項（如 description、isOneOf；若未傳入則自動讀取根 Schema 的 .describe() / .meta()）
 */
export function createSchemaInputType<S extends StandardSchemaV1>(
  schema: S,
  name: string,
  options?: SchemaInputTypeOptions,
): SchemaDtoConstructor<StandardSchemaV1.InferOutput<S>, StandardSchemaV1.InferInput<S>> {
  if (!isStandardSchema(schema)) {
    throw new TypeError(
      '[createSchemaInputType] The provided schema does not satisfy the Standard Schema specification.',
    );
  }

  // 1. 工廠呼叫當下立即從 Zod v4 AST 推導欄位定義（Fail-Fast），但不提前寫入任何 NestJS 裝飾器或嵌套註冊表
  const { shape, fields } = deriveAutoFields(schema, 'createSchemaInputType');

  // 2. 提取根 Schema 的類級元數據（options 顯式參數優先，否則讀取根 Schema 的 .describe() / .meta()）
  const rootAnalysis = analyzeFieldSchema(schema, true);
  const resolvedInputOptions: SchemaInputTypeOptions = {
    description: options?.description ?? rootAnalysis.description,
    isOneOf: options?.isOneOf ?? (rootAnalysis.meta.isOneOf === true ? true : undefined),
  };

  class SchemaInputHost {
    static readonly schema = schema;
    static readonly [SCHEMA_DTO_BRAND] = true as const;
  }

  Object.defineProperty(SchemaInputHost, 'name', { value: name });

  SCHEMA_HOST_META.set(SchemaInputHost, {
    kind: 'inputType',
    name,
    inputOptions: resolvedInputOptions,
    fields,
    registryKeys: [schema, rootAnalysis.leafNode, shape],
  });

  return SchemaInputHost;
}

/**
 * 創建 GraphQL `@ArgsType()` 類型的 Schema DTO 基類工廠（100% 從 Zod v4 AST 自動推導，零手寫字段表）。
 * 具體子類必須標註 `@SchemaGqlType()`，由公開 NestJS 裝飾器直接註冊元數據。
 *
 * @param schema 符合 Standard Schema 規範的 Zod v4 物件 Schema
 */
export function createSchemaArgsType<S extends StandardSchemaV1>(
  schema: S,
): SchemaDtoConstructor<StandardSchemaV1.InferOutput<S>, StandardSchemaV1.InferInput<S>> {
  if (!isStandardSchema(schema)) {
    throw new TypeError(
      '[createSchemaArgsType] The provided schema does not satisfy the Standard Schema specification.',
    );
  }

  // 1. 工廠呼叫當下立即從 Zod v4 AST 推導欄位定義（Fail-Fast），但不提前寫入任何 NestJS 裝飾器
  const { fields } = deriveAutoFields(schema, 'createSchemaArgsType');

  class SchemaArgsHost {
    static readonly schema = schema;
    static readonly [SCHEMA_DTO_BRAND] = true as const;
  }

  SCHEMA_HOST_META.set(SchemaArgsHost, {
    kind: 'args',
    fields,
  });

  return SchemaArgsHost;
}
