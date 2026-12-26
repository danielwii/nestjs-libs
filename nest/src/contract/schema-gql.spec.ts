import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import {
  Args,
  ArgsType,
  Field,
  GraphQLSchemaBuilderModule,
  GraphQLSchemaFactory,
  InputType,
  Mutation,
  ObjectType,
  Query,
  registerEnumType,
  ResolveField,
  Resolver,
  TypeMetadataStorage,
} from '@nestjs/graphql';

import { resolveInboundSchema, SCHEMA_DTO_BRAND } from './schema-dto';
import { createSchemaArgsType, createSchemaInputType } from './schema-gql';

import { describe, expect, it } from 'bun:test';
import { printSchema } from 'graphql';
import { z } from 'zod';

enum ArticleVisibility {
  PUBLIC = 'PUBLIC',
  PRIVATE = 'PRIVATE',
}

registerEnumType(ArticleVisibility, { name: 'ArticleVisibility' });

describe('schema-gql (100% Zod v4 AST Native Auto-Derivation)', () => {
  const TagInputSchema = z
    .object({
      label: z.string().min(1),
    })
    .describe('標籤輸入對象')
    .readonly();

  class TagInput extends createSchemaInputType(TagInputSchema, 'TagInput') {}

  const CreateArticleSchema = z
    .object({
      title: z.string().min(1).describe('文章標題'),
      viewCount: z.number().int(),
      rank: z.int(),
      score: z.number(),
      authorId: z.string().uuid(),
      traceId: z.uuid(),
      customId: z.string().meta({ gqlType: 'ID' }),
      isPublished: z.boolean(),
      visibility: z.enum(ArticleVisibility),
      summary: z.string().describe('可選摘要').optional(),
      nullableNote: z.string().nullable(),
      defaultCategory: z.string().default('general'),
      optionalDefaultLimit: z.number().int().optional().default(20),
      prefaultNote: z.string().prefault('fallback'),
      legacySlug: z.string().optional().meta({ deprecationReason: '請改用 title 自動生成 slug' }),
      legacyCode: z.string().optional().meta({ deprecated: true, deprecationReason: 'will be removed' }),
      legacyFlag: z.boolean().optional().meta({ deprecated: true }),
      aliasedField: z.string().optional().meta({ gqlName: 'external_alias' }),
      tags: z.array(z.string()),
      nullableItemTags: z.array(z.string().nullable()),
      optionalNullableItemTags: z.array(z.string().nullable()).optional(),
      nestedTag: TagInputSchema.optional(),
    })
    .meta({ description: '建立文章輸入契約' });

  const QueryArgsSchema = z.object({
    keyword: z.string().describe('搜尋關鍵字'),
    limit: z.number().int().optional(),
    oldFilter: z.string().optional().meta({ deprecationReason: '已廢棄的過濾參數' }),
  });

  describe('createSchemaInputType factory', () => {
    it('應 100% 從 Zod v4 AST 自動推導建立帶有 @InputType 與字段元數據的基類，且受 resolveInboundSchema 認可', () => {
      class CreateArticleInput extends createSchemaInputType(CreateArticleSchema, 'CreateArticleInput') {}

      // 1. 驗證 Schema 綁定與品牌標記
      expect(CreateArticleInput.schema).toBe(CreateArticleSchema as any);
      expect((CreateArticleInput as any)[SCHEMA_DTO_BRAND]).toBe(true);

      // 2. 驗證可被單一真理源 resolveInboundSchema 識別
      const resolved = resolveInboundSchema(CreateArticleInput);
      expect(resolved).toBe(CreateArticleSchema as any);

      // 3. 驗證 NestJS GraphQL 原生元數據正確附加並可被子類繼承
      const classType = Reflect.getMetadata('graphql:class_type', CreateArticleInput);
      expect(classType).toBe('inputType');

      // TagInput 作為嵌套引用
      expect(TagInput.schema).toBe(TagInputSchema as any);
    });

    it('若傳入無效 Schema 或非物件 Schema 應拋出 TypeError (Fail-Fast)', () => {
      expect(() => createSchemaInputType({} as any, 'InvalidInput')).toThrow(TypeError);
      expect(() => createSchemaInputType(z.string() as any, 'InvalidScalarInput')).toThrow(TypeError);
    });

    it('若嵌套物件 Schema 未先透過 createSchemaInputType 註冊應拋出 TypeError (Fail-Fast)', () => {
      const UnregisteredNestedSchema = z.object({
        nested: z.object({ foo: z.string() }),
      });
      expect(() => createSchemaInputType(UnregisteredNestedSchema, 'BadParentInput')).toThrow(TypeError);
    });
  });

  describe('createSchemaArgsType factory', () => {
    it('應 100% 從 Zod v4 AST 自動推導建立帶有 @ArgsType 與字段元數據的基類，且受 resolveInboundSchema 認可', () => {
      class QueryArgsDto extends createSchemaArgsType(QueryArgsSchema) {}

      // 1. 驗證 Schema 綁定與品牌標記
      expect(QueryArgsDto.schema).toBe(QueryArgsSchema as any);
      expect((QueryArgsDto as any)[SCHEMA_DTO_BRAND]).toBe(true);

      // 2. 驗證可被單一真理源 resolveInboundSchema 識別
      const resolved = resolveInboundSchema(QueryArgsDto);
      expect(resolved).toBe(QueryArgsSchema as any);

      // 3. 驗證 NestJS GraphQL ArgsType 原生元數據正確附加並可被子類繼承
      const classType = Reflect.getMetadata('graphql:class_type', QueryArgsDto);
      expect(classType).toBe('args');
    });
  });

  describe('端到端 GraphQL SDL 真實生成驗證 (GraphQLSchemaFactory Dogfooding)', () => {
    it('應能被 NestJS GraphQLSchemaFactory 完整編譯並生成精確的 GraphQL SDL（含 String/Int/Float/ID/Boolean/Enum/List/Nullable/Description/NestedInput）', async () => {
      class CreateArticleInput extends createSchemaInputType(CreateArticleSchema, 'CreateArticleInput') {}
      class SearchArticleArgs extends createSchemaArgsType(QueryArgsSchema) {}

      @Resolver()
      class ArticleTestResolver {
        @Query(() => String)
        searchArticles(@Args() args: SearchArticleArgs): string {
          return args.keyword;
        }

        @Query(() => String)
        findByTag(@Args('tag') tag: TagInput): string {
          return tag.label;
        }

        @Mutation(() => String)
        createArticle(@Args('input') input: CreateArticleInput): string {
          return input.title;
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory = app.get(GraphQLSchemaFactory);
        const schema = await factory.create([ArticleTestResolver]);
        const sdl = printSchema(schema);

        // 驗證 ArgsType 展開至 Query 參數且保留 nullable、description 與 deprecationReason
        expect(sdl).toContain('searchArticles(');
        expect(sdl).toContain('"""搜尋關鍵字"""');
        expect(sdl).toContain('keyword: String!');
        expect(sdl).toContain('limit: Int');
        expect(sdl).toContain('oldFilter: String @deprecated(reason: "已廢棄的過濾參數")');

        // 驗證 InputType 類級 description 與所有標量、枚舉、陣列、可選、deprecationReason、別名與嵌套類型精確推導
        expect(sdl).toContain('"""建立文章輸入契約"""\ninput CreateArticleInput {');
        expect(sdl).toContain('"""標籤輸入對象"""\ninput TagInput {');
        expect(sdl).toContain('"""文章標題"""');
        expect(sdl).toContain('title: String!');
        expect(sdl).toContain('viewCount: Int!');
        expect(sdl).toContain('rank: Int!');
        expect(sdl).toContain('score: Float!');
        expect(sdl).toContain('authorId: ID!');
        expect(sdl).toContain('traceId: ID!');
        expect(sdl).toContain('customId: ID!');
        expect(sdl).toContain('isPublished: Boolean!');
        expect(sdl).toContain('visibility: ArticleVisibility!');
        expect(sdl).toContain('"""可選摘要"""');
        expect(sdl).toContain('summary: String');
        expect(sdl).not.toContain('summary: String!');
        expect(sdl).toContain('nullableNote: String');
        expect(sdl).not.toContain('nullableNote: String!');
        expect(sdl).toContain('defaultCategory: String! = "general"');
        expect(sdl).toContain('optionalDefaultLimit: Int = 20');
        expect(sdl).toContain('prefaultNote: String');
        expect(sdl).not.toContain('prefaultNote: String!');
        expect(sdl).toContain('legacySlug: String @deprecated(reason: "請改用 title 自動生成 slug")');
        expect(sdl).toContain('legacyCode: String @deprecated(reason: "will be removed")');
        expect(sdl).toContain('legacyFlag: Boolean @deprecated');
        expect(sdl).toContain('external_alias: String');
        expect(sdl).toContain('tags: [String!]!');
        expect(sdl).toContain('nullableItemTags: [String]!');
        expect(sdl).toContain('optionalNullableItemTags: [String]');
        expect(sdl).not.toContain('optionalNullableItemTags: [String]!');
        expect(sdl).toContain('nestedTag: TagInput');
        expect(sdl).toContain('input TagInput {');
        expect(sdl).toContain('label: String!');
      } finally {
        await app.close();
      }
    });

    it('應支援透過 createSchemaInputType 第三參數 options 顯式指定或覆蓋類級 description 與 isOneOf', async () => {
      const FilterOptionSchema = z
        .object({
          byId: z.string().optional(),
          byEmail: z.string().optional(),
        })
        .describe('預設描述');

      class ExplicitDescInput extends createSchemaInputType(FilterOptionSchema, 'ExplicitDescInput', {
        description: '覆蓋後的類級描述',
        isOneOf: true,
      }) {}

      @Resolver()
      class ExplicitDescResolver {
        @Query(() => String)
        filterUser(@Args('filter') filter: ExplicitDescInput): string {
          return filter.byId ?? filter.byEmail ?? '';
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        // 隔離全倉測試並行載入的其他模組（如 pagination.dto.ts 的 @InterfaceType/@ObjectType）對整份 printSchema 快照的干擾
        const storageAll = (
          TypeMetadataStorage as unknown as {
            metadataByTargetCollection?: { all?: { interface?: Map<unknown, unknown>; objectType?: unknown[] } };
          }
        ).metadataByTargetCollection?.all;
        storageAll?.interface?.clear();
        if (storageAll?.objectType) storageAll.objectType.length = 0;

        const factory = app.get(GraphQLSchemaFactory);
        const schema = await factory.create([ExplicitDescResolver]);
        const sdl = printSchema(schema);

        expect(sdl).toContain('"""覆蓋後的類級描述"""');
        expect(sdl).toContain('input ExplicitDescInput @oneOf {');
        expect(sdl).toBe(
          [
            'type Query {',
            '  filterUser(filter: ExplicitDescInput!): String!',
            '}',
            '',
            '"""覆蓋後的類級描述"""',
            'input ExplicitDescInput @oneOf {',
            '  byId: String',
            '  byEmail: String',
            '}',
          ].join('\n'),
        );
      } finally {
        await app.close();
      }
    });

    it('應支援同一 Schema 中並存多個不同的 createSchemaInputType 子類且互不誤判為外部裝飾器', async () => {
      const FirstHostSchema = z
        .object({
          alpha: z.string().describe('Alpha 欄位'),
        })
        .describe('第一個工廠子類');

      const SecondHostSchema = z
        .object({
          beta: z.number().int().optional().meta({ deprecationReason: '舊欄位' }),
        })
        .describe('第二個工廠子類');

      class FirstSubInput extends createSchemaInputType(FirstHostSchema, 'FirstSubInput') {}
      class SecondSubInput extends createSchemaInputType(SecondHostSchema, 'SecondSubInput') {}

      @Resolver()
      class MultiHostResolver {
        @Query(() => String)
        combineInputs(@Args('first') first: FirstSubInput, @Args('second') second: SecondSubInput): string {
          return `${first.alpha}:${second.beta ?? 0}`;
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const storageAll = (
          TypeMetadataStorage as unknown as {
            metadataByTargetCollection?: { all?: { interface?: Map<unknown, unknown>; objectType?: unknown[] } };
          }
        ).metadataByTargetCollection?.all;
        storageAll?.interface?.clear();
        if (storageAll?.objectType) storageAll.objectType.length = 0;

        const factory = app.get(GraphQLSchemaFactory);
        const schema = await factory.create([MultiHostResolver]);
        const sdl = printSchema(schema);

        expect(sdl).toBe(
          [
            'type Query {',
            '  combineInputs(first: FirstSubInput!, second: SecondSubInput!): String!',
            '}',
            '',
            '"""第一個工廠子類"""',
            'input FirstSubInput {',
            '  """Alpha 欄位"""',
            '  alpha: String!',
            '}',
            '',
            '"""第二個工廠子類"""',
            'input SecondSubInput {',
            '  beta: Int @deprecated(reason: "舊欄位")',
            '}',
          ].join('\n'),
        );
      } finally {
        await app.close();
      }
    });

    const cleanupInvalidTargets = (...targets: object[]) => {
      const targetSet = new Set(targets);
      const storage = TypeMetadataStorage as unknown as {
        queries?: Array<{ target: object }>;
        mutations?: Array<{ target: object }>;
        metadataByTargetCollection?: {
          storageMap?: Map<object, unknown>;
          all?: {
            inputType?: Array<{ target: object }>;
            argumentType?: Array<{ target: object }>;
          };
        };
      };
      if (storage.queries) {
        storage.queries = storage.queries.filter((q) => !targetSet.has(q.target));
      }
      if (storage.mutations) {
        storage.mutations = storage.mutations.filter((m) => !targetSet.has(m.target));
      }
      const all = storage.metadataByTargetCollection?.all;
      if (all?.inputType) {
        all.inputType.splice(0, all.inputType.length, ...all.inputType.filter((i) => !targetSet.has(i.target)));
      }
      if (all?.argumentType) {
        all.argumentType.splice(
          0,
          all.argumentType.length,
          ...all.argumentType.filter((a) => !targetSet.has(a.target)),
        );
      }
      for (const t of targets) {
        storage.metadataByTargetCollection?.storageMap?.delete(t);
      }
    };

    it('當 createSchemaInputType 子類重複標註 @InputType() 時應在 Schema 建構期 Fail-Fast 拋錯（且重試仍冪等拋錯）', async () => {
      const DupSchema = z.object({ name: z.string() }).describe('不應被覆寫的描述');

      @InputType()
      class DecoratedSubInput extends createSchemaInputType(DupSchema, 'DecoratedSubInput') {}

      @Resolver()
      class BadSubResolver {
        @Query(() => String)
        mutateBad(@Args('input') input: DecoratedSubInput): string {
          return input.name;
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory = app.get(GraphQLSchemaFactory);
        await expect(factory.create([BadSubResolver])).rejects.toThrow(
          '[createSchemaInputType] Subclass "DecoratedSubInput" must not be decorated with @InputType()',
        );
        // 驗證重試時不會因狀態污染而放行，依然冪等拋錯
        await expect(factory.create([BadSubResolver])).rejects.toThrow(
          '[createSchemaInputType] Subclass "DecoratedSubInput" must not be decorated with @InputType()',
        );
      } finally {
        cleanupInvalidTargets(DecoratedSubInput, BadSubResolver);
        await app.close();
      }
    });

    it('當 createSchemaInputType 子類重複標註 @InputType("Other") 時應在 Schema 建構期 Fail-Fast 拋錯', async () => {
      const DupSchema = z.object({ code: z.string() });

      @InputType('OtherInputName')
      class RenamedSubInput extends createSchemaInputType(DupSchema, 'RenamedSubInput') {}

      @Resolver()
      class BadRenamedResolver {
        @Query(() => String)
        mutateRenamed(@Args('input') input: RenamedSubInput): string {
          return input.code;
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory = app.get(GraphQLSchemaFactory);
        await expect(factory.create([BadRenamedResolver])).rejects.toThrow(
          '[createSchemaInputType] Subclass "RenamedSubInput" must not be decorated with @InputType()',
        );
      } finally {
        cleanupInvalidTargets(RenamedSubInput, BadRenamedResolver);
        await app.close();
      }
    });

    it('當 createSchemaInputType(S, "Custom") 子類被無參 @InputType() 劫持名稱時應 Fail-Fast 拋錯', async () => {
      const CustomSchema = z.object({ value: z.string() });

      @InputType()
      class HijackedNameInput extends createSchemaInputType(CustomSchema, 'CustomGraphQLInputName') {}

      @Resolver()
      class BadHijackResolver {
        @Query(() => String)
        mutateHijack(@Args('input') input: HijackedNameInput): string {
          return input.value;
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory = app.get(GraphQLSchemaFactory);
        await expect(factory.create([BadHijackResolver])).rejects.toThrow(
          '[createSchemaInputType] Subclass "HijackedNameInput" must not be decorated with @InputType()',
        );
      } finally {
        cleanupInvalidTargets(HijackedNameInput, BadHijackResolver);
        await app.close();
      }
    });

    it('前一個 Schema 含繼承 Resolver 後再建立新 Schema，仍應正確提升新 createSchemaInputType／createSchemaArgsType 與 @ResolveField 參數', async () => {
      @Resolver({ isAbstract: true })
      class BaseGreetingResolver {
        @Query(() => String)
        baseHello(): string {
          return 'hello';
        }
      }

      @Resolver()
      class ChildGreetingResolver extends BaseGreetingResolver {
        @Query(() => String)
        childHello(): string {
          return 'world';
        }
      }

      const app1 = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory1 = app1.get(GraphQLSchemaFactory);
        const schema1 = await factory1.create([ChildGreetingResolver]);
        expect(printSchema(schema1)).toContain('baseHello: String!');
      } finally {
        await app1.close();
      }

      const FollowUpInputSchema = z.object({ reason: z.string() });
      const FieldFilterSchema = z.object({ prefix: z.string().optional() });
      const FollowUpArgsSchema = z.object({ dryRun: z.boolean().optional() });

      class FollowUpInput extends createSchemaInputType(FollowUpInputSchema, 'FollowUpInput') {}
      class FieldFilterInput extends createSchemaInputType(FieldFilterSchema, 'FieldFilterInput') {}
      class FollowUpArgs extends createSchemaArgsType(FollowUpArgsSchema) {}

      @ObjectType()
      class FollowUpItem {
        @Field(() => String)
        id!: string;
      }

      @Resolver(() => FollowUpItem)
      class FollowUpItemResolver {
        @Query(() => FollowUpItem)
        followUpItem(@Args('input') input: FollowUpInput, @Args() args: FollowUpArgs): FollowUpItem {
          return { id: `${input.reason}:${String(args.dryRun ?? false)}` };
        }

        @ResolveField(() => String)
        label(@Args('filter') filter: FieldFilterInput): string {
          return filter.prefix ?? '';
        }
      }

      const app2 = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory2 = app2.get(GraphQLSchemaFactory);
        const schema2 = await factory2.create([FollowUpItemResolver]);
        const sdl2 = printSchema(schema2);

        expect(sdl2).toContain('followUpItem(input: FollowUpInput!, dryRun: Boolean): FollowUpItem!');
        expect(sdl2).toContain('label(filter: FieldFilterInput!): String!');
        expect(sdl2).toContain('input FollowUpInput {');
        expect(sdl2).toContain('input FieldFilterInput {');
      } finally {
        const storage = TypeMetadataStorage as unknown as {
          queries?: Array<{ target: object }>;
          fieldResolvers?: Array<{ target: object }>;
          metadataByTargetCollection?: {
            storageMap?: Map<object, unknown>;
            all?: {
              inputType?: Array<{ target: object }>;
              argumentType?: Array<{ target: object }>;
              objectType?: Array<{ target: object }>;
              resolver?: Array<{ target: object }>;
            };
          };
        };
        const targetSet = new Set<object>([
          BaseGreetingResolver,
          ChildGreetingResolver,
          FollowUpInput,
          FieldFilterInput,
          FollowUpArgs,
          FollowUpItem,
          FollowUpItemResolver,
        ]);
        if (storage.queries) {
          storage.queries = storage.queries.filter((q) => !targetSet.has(q.target));
        }
        if (storage.fieldResolvers) {
          storage.fieldResolvers = storage.fieldResolvers.filter((f) => !targetSet.has(f.target));
        }
        const all = storage.metadataByTargetCollection?.all;
        for (const list of [all?.inputType, all?.argumentType, all?.objectType, all?.resolver]) {
          if (list) {
            list.splice(0, list.length, ...list.filter((entry) => !targetSet.has(entry.target)));
          }
        }
        for (const t of targetSet) {
          storage.metadataByTargetCollection?.storageMap?.delete(t);
        }
        await app2.close();
      }
    });

    it('當 createSchemaArgsType 子類重複標註 @ArgsType() 時應在 Schema 建構期 Fail-Fast 拋錯（且重試仍冪等拋錯）', async () => {
      const DupArgsSchema = z.object({ page: z.number().int() });

      @ArgsType()
      class DecoratedSubArgs extends createSchemaArgsType(DupArgsSchema) {}

      @Resolver()
      class BadArgsResolver {
        @Query(() => String)
        queryBadArgs(@Args() args: DecoratedSubArgs): string {
          return String(args.page);
        }
      }

      const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
      try {
        const factory = app.get(GraphQLSchemaFactory);
        await expect(factory.create([BadArgsResolver])).rejects.toThrow(
          '[createSchemaArgsType] Subclass "DecoratedSubArgs" must not be decorated with @ArgsType()',
        );
        await expect(factory.create([BadArgsResolver])).rejects.toThrow(
          '[createSchemaArgsType] Subclass "DecoratedSubArgs" must not be decorated with @ArgsType()',
        );
      } finally {
        cleanupInvalidTargets(DecoratedSubArgs, BadArgsResolver);
        await app.close();
      }
    });
  });

  describe('編譯期型別安全驗證 (Type-Level Invariants)', () => {
    it('靜態型別負向約束：子類實例具備完整推導欄位，訪問未定義欄位時 tsc 報錯', () => {
      class MyArgs extends createSchemaArgsType(QueryArgsSchema) {}

      const instance = new MyArgs();
      const validKw: string = instance.keyword;
      expect(typeof validKw).toBe('undefined');

      // @ts-expect-error 訪問 Schema 之外未定義的欄位應報錯
      const invalid = instance.ghostField;
      expect(invalid).toBeUndefined();
    });
  });
});
