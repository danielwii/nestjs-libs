import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import {
  Args,
  ArgsType,
  CLASS_TYPE_METADATA,
  Field,
  GraphQLSchemaBuilderModule,
  GraphQLSchemaFactory,
  InputType,
  Mutation,
  ObjectType,
  OmitType,
  PartialType,
  PickType,
  Query,
  registerEnumType,
  ResolveField,
  Resolver,
} from '@nestjs/graphql';

import { resolveInboundSchema, SCHEMA_DTO_BRAND } from './schema-dto';
import { createSchemaArgsType, createSchemaInputType, SchemaGqlType } from './schema-gql';

import { describe, expect, it } from 'bun:test';
import { printSchema } from 'graphql';
import { z } from 'zod';

enum ArticleVisibility {
  PUBLIC = 'PUBLIC',
  PRIVATE = 'PRIVATE',
}

registerEnumType(ArticleVisibility, { name: 'ArticleVisibility' });

// Pre-declared (module top-level) classes for dual-schema and inherited-resolver regression checks
const PredeclaredFilterSchema = z
  .object({
    query: z.string().describe('Predeclared filter query'),
    deprecatedFlag: z.boolean().optional().meta({ deprecationReason: 'Use query instead' }),
  })
  .describe('Predeclared filter input');

@SchemaGqlType()
class PredeclaredFilterInput extends createSchemaInputType(PredeclaredFilterSchema, 'PredeclaredFilterInput') {}

const PredeclaredArgsSchema = z.object({
  page: z.number().int().describe('Page number'),
  oldSort: z.string().optional().meta({ deprecationReason: 'Deprecated sort arg' }),
});

@SchemaGqlType()
class PredeclaredSearchArgs extends createSchemaArgsType(PredeclaredArgsSchema) {}

const PredeclaredFieldArgSchema = z.object({
  includeArchived: z.boolean().optional().describe('Include archived items'),
});

@SchemaGqlType()
class PredeclaredFieldArgInput extends createSchemaInputType(PredeclaredFieldArgSchema, 'PredeclaredFieldArgInput') {}

@ObjectType('PredeclaredNode')
class PredeclaredNode {
  @Field(() => String)
  id!: string;
}

@Resolver(() => PredeclaredNode)
abstract class BasePredeclaredResolver {
  @Query(() => [PredeclaredNode])
  predeclaredNodes(
    @Args('filter') filter: PredeclaredFilterInput,
    @Args() args: PredeclaredSearchArgs,
  ): PredeclaredNode[] {
    return [{ id: `${filter.query}:${String(args.page)}` }];
  }

  @ResolveField(() => String)
  summary(@Args('options', { nullable: true }) options?: PredeclaredFieldArgInput): string {
    return String(options?.includeArchived ?? false);
  }
}

@Resolver(() => PredeclaredNode)
class ConcretePredeclaredResolver extends BasePredeclaredResolver {}

describe('schema-gql (100% Zod v4 AST Native Auto-Derivation)', () => {
  const TagInputSchema = z
    .object({
      label: z.string().min(1),
    })
    .describe('標籤輸入對象')
    .readonly();

  @SchemaGqlType()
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

  async function buildSchema(resolvers: Parameters<GraphQLSchemaFactory['create']>[0]) {
    const app = await NestFactory.createApplicationContext(GraphQLSchemaBuilderModule, { logger: false });
    try {
      const factory = app.get(GraphQLSchemaFactory);
      return await factory.create(resolvers);
    } finally {
      await app.close();
    }
  }

  describe('createSchemaInputType factory', () => {
    it('應 100% 從 Zod v4 AST 自動推導建立帶有 @InputType 與字段元數據的具體子類，且工廠 host 與子類均受 resolveInboundSchema 認可', () => {
      const CreateArticleInputHost = createSchemaInputType(CreateArticleSchema, 'CreateArticleInput');
      expect(CreateArticleInputHost.schema).toBe(CreateArticleSchema);
      expect(Reflect.get(CreateArticleInputHost, SCHEMA_DTO_BRAND)).toBe(true);
      expect(resolveInboundSchema(CreateArticleInputHost)).toBe(CreateArticleSchema);

      @SchemaGqlType()
      class CreateArticleInput extends CreateArticleInputHost {}

      // 1. 驗證 Schema 綁定與品牌標記
      expect(CreateArticleInput.schema).toBe(CreateArticleSchema);
      expect(Reflect.get(CreateArticleInput, SCHEMA_DTO_BRAND)).toBe(true);

      // 2. 驗證可被單一真理源 resolveInboundSchema 識別
      const resolved = resolveInboundSchema(CreateArticleInput);
      expect(resolved).toBe(CreateArticleSchema);

      // 3. 驗證 NestJS GraphQL 原生元數據只附加於顯式標註 @SchemaGqlType() 的具體子類
      const classType: unknown = Reflect.getOwnMetadata(CLASS_TYPE_METADATA, CreateArticleInput);
      expect(classType).toBe('inputType');

      // TagInput 作為嵌套引用
      expect(TagInput.schema).toBe(TagInputSchema);
      expect(Reflect.get(TagInput, SCHEMA_DTO_BRAND)).toBe(true);
      expect(resolveInboundSchema(TagInput)).toBe(TagInputSchema);
    });

    it('未貼 @SchemaGqlType() 時工廠基類與子類不得預寫 class_type 元數據', () => {
      const BareSchema = z.object({ title: z.string() });
      class BareInput extends createSchemaInputType(BareSchema, 'BareInput') {}

      const hostClass: unknown = Object.getPrototypeOf(BareInput);
      expect(Reflect.getOwnMetadata(CLASS_TYPE_METADATA, BareInput)).toBeUndefined();
      if (hostClass && typeof hostClass === 'function') {
        expect(Reflect.getOwnMetadata(CLASS_TYPE_METADATA, hostClass)).toBeUndefined();
      }
      expect(BareInput.schema).toBe(BareSchema);
      expect(Reflect.get(BareInput, SCHEMA_DTO_BRAND)).toBe(true);
    });

    it('若傳入無效 Schema、非物件 Schema 或不支援的 Zod 欄位型別應拋出 TypeError (Fail-Fast)', () => {
      // @ts-expect-error object with shape but missing ~standard must be rejected by isStandardSchema()
      expect(() => createSchemaInputType({ shape: { name: z.string() } }, 'InvalidInput')).toThrow(TypeError);
      expect(() => createSchemaInputType(z.string(), 'InvalidScalarInput')).toThrow(TypeError);
      expect(() =>
        createSchemaInputType(z.object({ bad: z.map(z.string(), z.string()) }), 'UnsupportedFieldInput'),
      ).toThrow(TypeError);
    });

    it('若嵌套物件 Schema 未先透過 createSchemaInputType() 搭配 @SchemaGqlType() 註冊應拋出 TypeError (Fail-Fast)', () => {
      const UnregisteredNestedSchema = z.object({
        nested: z.object({ foo: z.string() }),
      });
      expect(() => createSchemaInputType(UnregisteredNestedSchema, 'BadParentInput')).toThrow(TypeError);
    });

    it('若嵌套子類忘記貼 @SchemaGqlType()，父工廠必須立即拋出 TypeError (Fail-Fast)', () => {
      const UndecoratedChildSchema = z.object({ code: z.string() });
      class UndecoratedChildInput extends createSchemaInputType(UndecoratedChildSchema, 'UndecoratedChildInput') {}
      expect(UndecoratedChildInput.schema).toBe(UndecoratedChildSchema);

      const ParentOfUndecoratedSchema = z.object({
        child: UndecoratedChildSchema,
      });
      expect(() => createSchemaInputType(ParentOfUndecoratedSchema, 'ParentOfUndecoratedInput')).toThrow(TypeError);
    });
  });

  describe('createSchemaArgsType factory', () => {
    it('應 100% 從 Zod v4 AST 自動推導建立帶有 @ArgsType 與字段元數據的具體子類，且工廠 host 與子類均受 resolveInboundSchema 認可', () => {
      const QueryArgsHost = createSchemaArgsType(QueryArgsSchema);
      expect(QueryArgsHost.schema).toBe(QueryArgsSchema);
      expect(Reflect.get(QueryArgsHost, SCHEMA_DTO_BRAND)).toBe(true);
      expect(resolveInboundSchema(QueryArgsHost)).toBe(QueryArgsSchema);
      expect(Reflect.getOwnMetadata(CLASS_TYPE_METADATA, QueryArgsHost)).toBeUndefined();

      @SchemaGqlType()
      class QueryArgsDto extends QueryArgsHost {}

      // 1. 驗證 Schema 綁定與品牌標記
      expect(QueryArgsDto.schema).toBe(QueryArgsSchema);
      expect(Reflect.get(QueryArgsDto, SCHEMA_DTO_BRAND)).toBe(true);

      // 2. 驗證可被單一真理源 resolveInboundSchema 識別
      const resolved = resolveInboundSchema(QueryArgsDto);
      expect(resolved).toBe(QueryArgsSchema);

      // 3. 驗證 NestJS GraphQL ArgsType 原生元數據附加於具體子類
      const classType: unknown = Reflect.getOwnMetadata(CLASS_TYPE_METADATA, QueryArgsDto);
      expect(classType).toBe('args');
    });

    it('未貼 @SchemaGqlType() 時 ArgsType 工廠基類與子類不得預寫 class_type 元數據', () => {
      const BareArgsHost = createSchemaArgsType(z.object({ cursor: z.string().optional() }));
      class BareArgs extends BareArgsHost {}

      expect(Reflect.getOwnMetadata(CLASS_TYPE_METADATA, BareArgsHost)).toBeUndefined();
      expect(Reflect.getOwnMetadata(CLASS_TYPE_METADATA, BareArgs)).toBeUndefined();
    });

    it('若傳入無效 Schema、非物件 Schema 或不支援的 Zod 欄位型別應拋出 TypeError (Fail-Fast)', () => {
      // @ts-expect-error object with shape but missing ~standard must be rejected by isStandardSchema()
      expect(() => createSchemaArgsType({ shape: { page: z.number() } })).toThrow(TypeError);
      expect(() => createSchemaArgsType(z.string())).toThrow(TypeError);
      expect(() => createSchemaArgsType(z.object({ bad: z.map(z.string(), z.string()) }))).toThrow(TypeError);
    });
  });

  describe('端到端 GraphQL SDL 真實生成驗證 (GraphQLSchemaFactory Dogfooding)', () => {
    it('應能被 NestJS GraphQLSchemaFactory 完整編譯並生成精確的 GraphQL SDL（含 String/Int/Float/ID/Boolean/Enum/List/Nullable/Description/NestedInput）', async () => {
      @SchemaGqlType()
      class CreateArticleInput extends createSchemaInputType(CreateArticleSchema, 'CreateArticleInput') {}

      @SchemaGqlType()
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

      const schema = await buildSchema([ArticleTestResolver]);
      const sdl = printSchema(schema);

      // 驗證 ArgsType 展開至 Query 參數且保留 nullable、description 與 deprecationReason
      expect(sdl).toContain('searchArticles(');
      expect(sdl).toContain('"""搜尋關鍵字"""');
      expect(sdl).toContain('keyword: String!');
      expect(sdl).toContain('limit: Int');
      expect(sdl).not.toContain('limit: Int!');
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
      expect(sdl).not.toContain('external_alias: String!');
      expect(sdl).toContain('tags: [String!]!');
      expect(sdl).toContain('nullableItemTags: [String]!');
      expect(sdl).toContain('optionalNullableItemTags: [String]');
      expect(sdl).not.toContain('optionalNullableItemTags: [String]!');
      expect(sdl).toContain('nestedTag: TagInput');
      expect(sdl).toContain('input TagInput {');
      expect(sdl).toContain('label: String!');
    });

    it('應支援透過 createSchemaInputType 第三參數 options 顯式指定或覆蓋類級 description 與 isOneOf', async () => {
      const FilterOptionSchema = z
        .object({
          byId: z.string().optional(),
          byEmail: z.string().optional(),
        })
        .describe('預設描述');

      @SchemaGqlType()
      class ExplicitDescDto extends createSchemaInputType(FilterOptionSchema, 'ExplicitDescInput', {
        description: '覆蓋後的類級描述',
        isOneOf: true,
      }) {}

      @Resolver()
      class ExplicitDescResolver {
        @Query(() => String)
        filterUser(@Args('filter') filter: ExplicitDescDto): string {
          return filter.byId ?? filter.byEmail ?? '';
        }
      }

      const schema = await buildSchema([ExplicitDescResolver]);
      const sdl = printSchema(schema);

      expect(sdl).toContain('filterUser(filter: ExplicitDescInput!): String!');
      expect(sdl).toContain(
        ['"""覆蓋後的類級描述"""', 'input ExplicitDescInput @oneOf {', '  byId: String', '  byEmail: String', '}'].join(
          '\n',
        ),
      );
    });

    it('應支援根 Schema .meta({ isOneOf: true }) 與透過解包後內層物件節點查找嵌套 InputType', async () => {
      const MetaOneOfSchema = z
        .object({
          bySlug: z.string().optional(),
          byTag: TagInputSchema.unwrap().optional(),
        })
        .meta({ isOneOf: true });

      @SchemaGqlType()
      class MetaOneOfDto extends createSchemaInputType(MetaOneOfSchema, 'MetaOneOfInput') {}

      @Resolver()
      class MetaOneOfResolver {
        @Query(() => String)
        findByOneOf(@Args('filter') filter: MetaOneOfDto): string {
          return filter.bySlug ?? filter.byTag?.label ?? '';
        }
      }

      const sdl = printSchema(await buildSchema([MetaOneOfResolver]));
      expect(sdl).toContain('input MetaOneOfInput @oneOf {');
      expect(sdl).toContain('byTag: TagInput');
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

      @SchemaGqlType()
      class FirstSubInput extends createSchemaInputType(FirstHostSchema, 'FirstSubInput') {}

      @SchemaGqlType()
      class SecondSubInput extends createSchemaInputType(SecondHostSchema, 'SecondSubInput') {}

      @Resolver()
      class MultiHostResolver {
        @Query(() => String)
        combineInputs(@Args('first') first: FirstSubInput, @Args('second') second: SecondSubInput): string {
          return `${first.alpha}:${second.beta ?? 0}`;
        }
      }

      const schema = await buildSchema([MultiHostResolver]);
      const sdl = printSchema(schema);

      expect(sdl).toContain('combineInputs(first: FirstSubInput!, second: SecondSubInput!): String!');
      expect(sdl).toContain(
        ['"""第一個工廠子類"""', 'input FirstSubInput {', '  """Alpha 欄位"""', '  alpha: String!', '}'].join('\n'),
      );
      expect(sdl).toContain(
        ['"""第二個工廠子類"""', 'input SecondSubInput {', '  beta: Int @deprecated(reason: "舊欄位")', '}'].join('\n'),
      );
    });

    it('預先宣告的 InputType / ArgsType / @ResolveField 輸入與繼承 Resolver 在同程序連續建構兩次 Schema 仍產出完整 SDL', async () => {
      const firstSdl = printSchema(await buildSchema([ConcretePredeclaredResolver]));
      const secondSdl = printSchema(await buildSchema([ConcretePredeclaredResolver]));

      for (const sdl of [firstSdl, secondSdl]) {
        expect(sdl).toContain('predeclaredNodes(');
        expect(sdl).toContain('filter: PredeclaredFilterInput!');
        expect(sdl).toContain('"""Page number"""');
        expect(sdl).toContain('page: Int!');
        expect(sdl).toContain('oldSort: String @deprecated(reason: "Deprecated sort arg")');
        expect(sdl).toContain('summary(options: PredeclaredFieldArgInput): String!');
        expect(sdl).toContain(
          [
            '"""Predeclared filter input"""',
            'input PredeclaredFilterInput {',
            '  """Predeclared filter query"""',
            '  query: String!',
            '  deprecatedFlag: Boolean @deprecated(reason: "Use query instead")',
            '}',
          ].join('\n'),
        );
        expect(sdl).toContain(
          [
            'input PredeclaredFieldArgInput {',
            '  """Include archived items"""',
            '  includeArchived: Boolean',
            '}',
          ].join('\n'),
        );
      }
    });

    it('延後宣告的 InputType / ArgsType 在同程序連續建構兩次 Schema 均成功', async () => {
      const DeferredInputSchema = z.object({
        name: z.string().describe('Deferred name'),
      });
      const DeferredArgsSchema = z.object({
        limit: z.number().int().optional(),
      });

      @SchemaGqlType()
      class DeferredInput extends createSchemaInputType(DeferredInputSchema, 'DeferredInput') {}

      @SchemaGqlType()
      class DeferredArgs extends createSchemaArgsType(DeferredArgsSchema) {}

      @Resolver()
      class DeferredResolver {
        @Query(() => String)
        deferredQuery(@Args('input') input: DeferredInput, @Args() args: DeferredArgs): string {
          return `${input.name}:${String(args.limit ?? 0)}`;
        }
      }

      const firstSdl = printSchema(await buildSchema([DeferredResolver]));
      const secondSdl = printSchema(await buildSchema([DeferredResolver]));

      for (const sdl of [firstSdl, secondSdl]) {
        expect(sdl).toContain('deferredQuery(input: DeferredInput!, limit: Int): String!');
        expect(sdl).toContain(['input DeferredInput {', '  """Deferred name"""', '  name: String!', '}'].join('\n'));
      }
    });

    it('官方 PartialType / PickType / OmitType 衍生自 @SchemaGqlType() 類別時均保留欄位與 @deprecated(reason: ...)', async () => {
      const PostSchema = z
        .object({
          title: z.string().describe('Post title'),
          summary: z.string().optional().describe('Post summary'),
          legacySlug: z.string().optional().meta({ deprecationReason: 'Use title instead' }),
        })
        .describe('Create post input');

      @SchemaGqlType()
      class CreatePostInput extends createSchemaInputType(PostSchema, 'CreatePostInput') {}

      @InputType()
      class UpdatePostInput extends PartialType(CreatePostInput) {}

      @InputType()
      class PickPostInput extends PickType(CreatePostInput, ['title', 'legacySlug']) {}

      @InputType()
      class OmitPostInput extends OmitType(CreatePostInput, ['summary']) {}

      @Resolver()
      class MappedTypesResolver {
        @Query(() => String)
        postsPing(): string {
          return 'ok';
        }

        @Mutation(() => String)
        updatePost(@Args('input') input: UpdatePostInput): string {
          return input.title ?? '';
        }

        @Mutation(() => String)
        pickPost(@Args('input') input: PickPostInput): string {
          return input.title;
        }

        @Mutation(() => String)
        omitPost(@Args('input') input: OmitPostInput): string {
          return input.title;
        }
      }

      const sdl = printSchema(await buildSchema([MappedTypesResolver]));

      expect(sdl).toContain(
        [
          'input UpdatePostInput {',
          '  """Post title"""',
          '  title: String',
          '',
          '  """Post summary"""',
          '  summary: String',
          '  legacySlug: String @deprecated(reason: "Use title instead")',
          '}',
        ].join('\n'),
      );
      expect(sdl).toContain(
        [
          'input PickPostInput {',
          '  """Post title"""',
          '  title: String!',
          '  legacySlug: String @deprecated(reason: "Use title instead")',
          '}',
        ].join('\n'),
      );
      expect(sdl).toContain(
        [
          'input OmitPostInput {',
          '  """Post title"""',
          '  title: String!',
          '  legacySlug: String @deprecated(reason: "Use title instead")',
          '}',
        ].join('\n'),
      );
    });
  });

  describe('@SchemaGqlType() Fail-Fast 護欄', () => {
    it('漏貼 @SchemaGqlType() 的子類在建構 Schema 時應失敗', async () => {
      const MissingDecSchema = z.object({ value: z.string() });
      class MissingDecInput extends createSchemaInputType(MissingDecSchema, 'MissingDecInput') {}

      @Resolver()
      class MissingDecResolver {
        @Query(() => String)
        missingDec(@Args('input') input: MissingDecInput): string {
          return input.value;
        }
      }

      await expect(buildSchema([MissingDecResolver])).rejects.toThrow(/MissingDecInput|input type/i);
    });

    it('將 @SchemaGqlType() 貼在非工廠子類上應立即拋出 TypeError', () => {
      let caught: unknown;
      try {
        @SchemaGqlType()
        class PlainClass {}
        void PlainClass;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(TypeError);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('SchemaGqlType');
      expect(message).toContain('PlainClass');
    });

    it('同一類別重複貼 @SchemaGqlType() 應立即拋出 Error', () => {
      const DupDecSchema = z.object({ name: z.string() });
      let caught: unknown;
      try {
        @SchemaGqlType()
        @SchemaGqlType()
        class DoubleDecoratedInput extends createSchemaInputType(DupDecSchema, 'DoubleDecoratedInput') {}
        void DoubleDecoratedInput;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('DoubleDecoratedInput');
      expect(message).toContain('SchemaGqlType');
      expect(message).toContain('already decorated');
    });

    it('同一 ArgsType 類別重複貼 @SchemaGqlType() 應立即拋出 Error', () => {
      const DupArgsSchema = z.object({ page: z.number().int() });
      let caught: unknown;
      try {
        @SchemaGqlType()
        @SchemaGqlType()
        class DoubleDecoratedArgs extends createSchemaArgsType(DupArgsSchema) {}
        void DoubleDecoratedArgs;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('DoubleDecoratedArgs');
      expect(message).toContain('SchemaGqlType');
      expect(message).toContain('already decorated');
    });

    it('兩個不同子類共用同一個 factory host class 時第二個應立即拋出 Error，且第一個仍可建構 Schema', async () => {
      const SharedHostSchema = z.object({ code: z.string() });
      const SharedHost = createSchemaInputType(SharedHostSchema, 'SharedHostInput');

      @SchemaGqlType()
      class FirstClaimerInput extends SharedHost {}

      let caught: unknown;
      try {
        @SchemaGqlType()
        class SecondClaimerInput extends SharedHost {}
        void SecondClaimerInput;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('SecondClaimerInput');
      expect(message).toContain('FirstClaimerInput');

      @Resolver()
      class FirstClaimerResolver {
        @Query(() => String)
        firstClaimer(@Args('input') input: FirstClaimerInput): string {
          return input.code;
        }
      }

      const sdl = printSchema(await buildSchema([FirstClaimerResolver]));
      expect(sdl).toContain(['input SharedHostInput {', '  code: String!', '}'].join('\n'));
    });

    it('兩個 ArgsType 子類共用同一個 factory host class 時第二個應立即拋出 Error', () => {
      const SharedArgsHost = createSchemaArgsType(z.object({ cursor: z.string().optional() }));

      @SchemaGqlType()
      class FirstArgsClaimer extends SharedArgsHost {}
      expect(FirstArgsClaimer.schema).toBeDefined();

      let caught: unknown;
      try {
        @SchemaGqlType()
        class SecondArgsClaimer extends SharedArgsHost {}
        void SecondArgsClaimer;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).toContain('SecondArgsClaimer');
      expect(message).toContain('FirstArgsClaimer');
    });

    it('在 @SchemaGqlType() 下方放置 @InputType() / @InputType("Other") / @ArgsType()（含混用）應立即拋錯且不汙染註冊表與後續正常 Schema 建構', async () => {
      const DupInputSchema = z.object({ name: z.string() }).describe('不應被覆寫的描述');
      const DupArgsSchema = z.object({ page: z.number().int() });

      const captureError = (fn: () => unknown): unknown => {
        try {
          fn();
          return undefined;
        } catch (err) {
          return err;
        }
      };

      const lowerInputErr = captureError(() => {
        @SchemaGqlType()
        @InputType()
        class LowerInputType extends createSchemaInputType(DupInputSchema, 'LowerInputType') {}
        return LowerInputType;
      });
      expect(lowerInputErr).toBeInstanceOf(Error);
      expect(lowerInputErr instanceof Error ? lowerInputErr.message : '').toContain('LowerInputType');
      expect(lowerInputErr instanceof Error ? lowerInputErr.message : '').toContain('@InputType()');

      // 拒絕後不得寫入嵌套註冊表：以同一個 DupInputSchema 當嵌套欄位仍須拋 TypeError
      expect(() => createSchemaInputType(z.object({ nested: DupInputSchema }), 'ParentOfRejected')).toThrow(TypeError);

      const lowerRenamedErr = captureError(() => {
        @SchemaGqlType()
        @InputType('OtherInputName')
        class LowerRenamedInputType extends createSchemaInputType(DupInputSchema, 'LowerRenamedInputType') {}
        return LowerRenamedInputType;
      });
      expect(lowerRenamedErr).toBeInstanceOf(Error);
      expect(lowerRenamedErr instanceof Error ? lowerRenamedErr.message : '').toContain('LowerRenamedInputType');
      expect(lowerRenamedErr instanceof Error ? lowerRenamedErr.message : '').toContain('@InputType()');

      const lowerMixedErr = captureError(() => {
        @SchemaGqlType()
        @ArgsType()
        class LowerMixedInputType extends createSchemaInputType(DupInputSchema, 'LowerMixedInputType') {}
        return LowerMixedInputType;
      });
      expect(lowerMixedErr).toBeInstanceOf(Error);
      expect(lowerMixedErr instanceof Error ? lowerMixedErr.message : '').toContain('LowerMixedInputType');
      expect(lowerMixedErr instanceof Error ? lowerMixedErr.message : '').toContain('@ArgsType()');

      const lowerArgsErr = captureError(() => {
        @SchemaGqlType()
        @ArgsType()
        class LowerArgsType extends createSchemaArgsType(DupArgsSchema) {}
        return LowerArgsType;
      });
      expect(lowerArgsErr).toBeInstanceOf(Error);
      expect(lowerArgsErr instanceof Error ? lowerArgsErr.message : '').toContain('LowerArgsType');
      expect(lowerArgsErr instanceof Error ? lowerArgsErr.message : '').toContain('@ArgsType()');

      // 確認上述負向案例拋錯後，同程序後續正常 Schema 建構完全不受汙染
      const HealthySchema = z.object({ ok: z.boolean() });

      @SchemaGqlType()
      class HealthyInput extends createSchemaInputType(HealthySchema, 'HealthyInput') {}

      @Resolver()
      class HealthyResolver {
        @Query(() => Boolean)
        healthyCheck(@Args('input') input: HealthyInput): boolean {
          return input.ok;
        }
      }

      const sdl = printSchema(await buildSchema([HealthyResolver]));
      expect(sdl).toContain('healthyCheck(input: HealthyInput!): Boolean!');
      expect(sdl).toContain(['input HealthyInput {', '  ok: Boolean!', '}'].join('\n'));
    });
  });

  describe('編譯期型別安全驗證 (Type-Level Invariants)', () => {
    it('靜態型別負向約束：子類實例具備完整推導欄位，訪問未定義欄位時 tsc 報錯', () => {
      @SchemaGqlType()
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
