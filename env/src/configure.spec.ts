import {
  AbstractEnvironmentVariables,
  AppConfigure,
  baseEnvSchema,
  coerceBoolean,
  coerceNumber,
  createEnvConfig,
  DatabaseField,
  SysEnv,
} from './configure';

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { z } from 'zod';

import 'reflect-metadata';

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import * as _ from 'radash';

describe('AppConfigure', () => {
  describe('syncFromDB', () => {
    // 模拟一个配置类
    class TestEnvs {
      @DatabaseField('string', '测试字段')
      TEST_FIELD: string = 'default_code_value';
      APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
    }

    it('should separate code default value from runtime env value', async () => {
      // 1. 准备数据
      const originalEnvs = new TestEnvs(); // 原始快照 (Code Default)

      const activeEnvs = new TestEnvs();
      activeEnvs.TEST_FIELD = 'env_override_value'; // 模拟运行态 (Env Override)

      // Mock Prisma
      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() => Promise.resolve([])),
          createMany: mock(() => Promise.resolve({ count: 1 })),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve(null)),
          create: mock(() => Promise.resolve({})),
          update: mock(() => Promise.resolve({})),
        },
      };

      // 2. 执行同步
      // 现在传递两个副本（需要 scope 才能触发写入）
      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any, {
        scope: 'test-project',
      });

      // 3. 验证结果
      expect(mockPrisma.sysAppSetting.createMany).toHaveBeenCalled();

      const createData = (mockPrisma.sysAppSetting.createMany.mock.calls as any[][])[0]![0].data[0];

      expect(createData.key).toBe('TEST_FIELD');

      // [关键断言 1] defaultValue 应该是 originalEnvs 里的原始值
      expect(createData.defaultValue).toBe('default_code_value');

      // [关键断言 2] 初始创建时，value 应该为 null，不覆盖环境
      expect(createData.value).toBeNull();
    });

    it('should override active envs if database has a value', async () => {
      const originalEnvs = new TestEnvs();
      const activeEnvs = new TestEnvs(); // 当前是 'default_code_value'

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'TEST_FIELD',
                scope: 'shared',
                value: 'db_override_value',
                defaultValue: 'default_code_value',
                format: 'string',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'TEST_FIELD' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // [关键断言] activeEnvs 应该被 DB 的值覆盖
      expect(activeEnvs.TEST_FIELD).toBe('db_override_value');
    });

    it('should handle deprecation and restoration', async () => {
      class Envs {
        @DatabaseField('string') FIELD1: string = 'v1';
      }
      const original = new Envs();
      const active = new Envs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              { key: 'FIELD1', scope: 'shared', value: 'val', format: 'string' },
              {
                key: 'ORPHAN',
                scope: 'shared',
                value: 'old',
                format: 'string',
                deprecatedAt: null,
                createdBy: 'test-project',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 1 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock((args: Record<string, any>) => Promise.resolve({ key: args.where.key })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, original as any, active as any, {
        scope: 'test-project',
      });

      // Verify updateMany was called to deprecate ORPHAN
      const deprecateCall = (mockPrisma.sysAppSetting.updateMany.mock.calls as any[][])[0]![0];
      expect(deprecateCall.where.key.in).toContain('ORPHAN');
      expect(deprecateCall.data.deprecatedAt).toBeDefined();
    });

    it('should override activeEnvs with DB value when env var not effective (bug reproduction)', async () => {
      // 场景：代码默认值 60，环境变量应为 1440 但没生效，数据库 value=1440
      // 期望：syncFromDB 应该把 activeEnvs 覆盖为 1440
      class NumberEnvs {
        @DatabaseField('number', '每日配额')
        DAILY_MINUTES: number = 60; // 代码默认值
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const originalEnvs = new NumberEnvs(); // 60
      const activeEnvs = new NumberEnvs(); // 60（环境变量没生效的情况）

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'DAILY_MINUTES',
                scope: 'shared',
                value: 1440,
                defaultValue: '60',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'DAILY_MINUTES' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // [关键断言] activeEnvs 应该被 DB 的值覆盖为 1440
      expect(activeEnvs.DAILY_MINUTES).toBe(1440);
    });

    it('should NOT override activeEnvs when DB value equals activeEnvs', async () => {
      // 场景：环境变量已生效（1440），数据库 value 也是 1440
      // 期望：不触发覆盖日志，值保持 1440
      class NumberEnvs {
        @DatabaseField('number', '每日配额')
        DAILY_MINUTES: number = 60;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const originalEnvs = new NumberEnvs();
      originalEnvs.DAILY_MINUTES = 1440; // 模拟环境变量已覆盖

      const activeEnvs = new NumberEnvs();
      activeEnvs.DAILY_MINUTES = 1440; // 当前运行值

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'DAILY_MINUTES',
                scope: 'shared',
                value: 1440,
                defaultValue: '60',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'DAILY_MINUTES' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // 值应保持 1440
      expect(activeEnvs.DAILY_MINUTES).toBe(1440);
    });

    it('should handle number type correctly when DB stores as string', async () => {
      // 场景：数据库 format=number，但 value 存储可能是字符串（测试 JSON.parse 逻辑）
      class NumberEnvs {
        @DatabaseField('number', '每日配额')
        DAILY_MINUTES: number = 60;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const originalEnvs = new NumberEnvs();
      const activeEnvs = new NumberEnvs(); // 60

      // 注意：syncFromDB 内部会对非 string format 执行 JSON.parse
      // 这里模拟 findMany 返回已解析的值（1440 是数字类型）
      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'DAILY_MINUTES',
                scope: 'shared',
                value: 1440,
                defaultValue: '60',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'DAILY_MINUTES' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      expect(activeEnvs.DAILY_MINUTES).toBe(1440);
      expect(typeof activeEnvs.DAILY_MINUTES).toBe('number');
    });

    it('should skip overriding activeEnvs when DB value is invalid', async () => {
      class NumberEnvs {
        @DatabaseField('number', '默认 LLM 调用超时（毫秒）')
        AI_LLM_TIMEOUT_MS: number = 120_000;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const originalEnvs = new NumberEnvs();
      const activeEnvs = new NumberEnvs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'AI_LLM_TIMEOUT_MS',
                scope: 'shared',
                value: 'invalid-number',
                defaultValue: '60000',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'AI_LLM_TIMEOUT_MS' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // 不应被非法 DB 值覆盖
      expect(activeEnvs.AI_LLM_TIMEOUT_MS).toBe(120_000);
    });

    it('should reject DB overrides that violate schema constraints even if finite (Single Source of Truth Safe-Reject)', async () => {
      class LlmEnvs {
        @DatabaseField('number', '默认 LLM 调用超时（毫秒）')
        AI_LLM_TIMEOUT_MS: number = 120_000;
        @DatabaseField('number', '默认 LLM 最大重试次数')
        AI_LLM_MAX_RETRIES: number = 2;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const originalEnvs = new LlmEnvs();
      const activeEnvs = new LlmEnvs();

      // 场景 1: DB 中 AI_LLM_TIMEOUT_MS 为 500（违反 min(30_000) 约束），AI_LLM_MAX_RETRIES 为 -1（违反 min(0) 约束）
      const mockPrismaInvalid = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'AI_LLM_TIMEOUT_MS',
                scope: 'shared',
                value: 500, // 有限数值但违背 baseEnvSchema min(30_000)
                defaultValue: '120000',
                format: 'number',
              },
              {
                key: 'AI_LLM_MAX_RETRIES',
                scope: 'shared',
                value: -1, // 有限数值但违背 baseEnvSchema min(0)
                defaultValue: '2',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve(null)),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrismaInvalid as unknown as any, originalEnvs as any, activeEnvs as any);

      // 动态入境边界防守：违背 Schema 约束的值被安全拒绝，保留原有配置
      expect(activeEnvs.AI_LLM_TIMEOUT_MS).toBe(120_000);
      expect(activeEnvs.AI_LLM_MAX_RETRIES).toBe(2);

      // 场景 2: DB 中提供合法数值与可强制转换的字串数值
      const mockPrismaValid = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'AI_LLM_TIMEOUT_MS',
                scope: 'shared',
                value: 60_000,
                defaultValue: '120000',
                format: 'number',
              },
              {
                key: 'AI_LLM_MAX_RETRIES',
                scope: 'shared',
                value: '4', // 字符串可 coerce 为合法数字 4
                defaultValue: '2',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve(null)),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrismaValid as unknown as any, originalEnvs as any, activeEnvs as any);

      // 合法值应被成功应用并转换为 number
      expect(activeEnvs.AI_LLM_TIMEOUT_MS).toBe(60_000);
      expect(activeEnvs.AI_LLM_MAX_RETRIES).toBe(4);
      expect(typeof activeEnvs.AI_LLM_MAX_RETRIES).toBe('number');
    });

    // 2026-09-02 staging 事故：admin 把 boolean 行的 value 写成空串，JSON.parse('') 在
    // findMany().map() 里裸抛 → 整场 sync 每分钟炸，server/agents 的 DB 配置全部失效
    // （boot 时初始同步也炸 → APP_MAIN_CHAT_MODEL 等回落到过期的进程 env 值）。
    // 新契约：单行值坏（空串/非法 JSON）按「未设置」处理，绝不拖垮其它行。
    it('treats an empty-string value as unset instead of crashing the whole sync (0902 incident)', async () => {
      class Envs {
        @DatabaseField('boolean', '事故复现旗标')
        BROKEN_FLAG: boolean = false;
        @DatabaseField('string', '同批健康行')
        HEALTHY_FIELD: string = 'code-default';
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }
      const originalEnvs = new Envs();
      const activeEnvs = new Envs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              { key: 'BROKEN_FLAG', scope: 'shared', value: '', defaultValue: 'false', format: 'boolean' },
              { key: 'HEALTHY_FIELD', scope: 'shared', value: 'db-value', defaultValue: null, format: 'string' },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock((args: any) => Promise.resolve({ key: args?.where?.scope_key?.key })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // 空串行按未设置：保持代码默认，不炸
      expect(activeEnvs.BROKEN_FLAG).toBe(false);
      // 同批其它行照常应用
      expect(activeEnvs.HEALTHY_FIELD).toBe('db-value');
    });

    it('a single unparseable JSON value does not block other rows from applying', async () => {
      class Envs {
        @DatabaseField('number', '坏 JSON 行')
        BAD_NUMBER: number = 7;
        @DatabaseField('number', '好行')
        GOOD_NUMBER: number = 1;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }
      const originalEnvs = new Envs();
      const activeEnvs = new Envs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              { key: 'BAD_NUMBER', scope: 'shared', value: '{oops', defaultValue: '7', format: 'number' },
              { key: 'GOOD_NUMBER', scope: 'shared', value: '42', defaultValue: '1', format: 'number' },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock((args: any) => Promise.resolve({ key: args?.where?.scope_key?.key })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      expect(activeEnvs.BAD_NUMBER).toBe(7); // 坏行按未设置，保持默认
      expect(activeEnvs.GOOD_NUMBER).toBe(42); // 好行照常应用
    });

    it('should work when originalEnvs is created via structuredClone (loses prototype chain)', async () => {
      // 场景：模拟 AppConfigure 构造函数中的行为
      // this.vars = this.validate(); // plainToInstance 创建类实例
      // this.originalVars = structuredClone(this.vars); // 普通对象，丢失原型链
      //
      // Bug 复现：structuredClone 创建的对象没有原型链，Reflect.getMetadata 找不到装饰器
      // 修复：使用 activeEnvs（类实例）来查找装饰器元数据

      class NumberEnvs {
        @DatabaseField('number', '每日配额')
        DAILY_MINUTES: number = 60;
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = true;
      }

      const activeEnvs = new NumberEnvs(); // 类实例，有原型链
      const originalEnvs = structuredClone(activeEnvs); // 普通对象，无原型链！

      // 验证 structuredClone 确实丢失了原型链
      expect(Object.getPrototypeOf(activeEnvs)).toBe(NumberEnvs.prototype);
      expect(Object.getPrototypeOf(originalEnvs)).toBe(Object.prototype); // 普通对象

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'DAILY_MINUTES',
                scope: 'shared',
                value: 1440,
                defaultValue: '60',
                format: 'number',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'DAILY_MINUTES' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, originalEnvs as any, activeEnvs as any);

      // [关键断言] 即使 originalEnvs 是 structuredClone 创建的普通对象，
      // syncFromDB 应该能通过 activeEnvs 找到装饰器元数据，正确覆盖值
      expect(activeEnvs.DAILY_MINUTES).toBe(1440);
    });

    it('should update metadata if defaults or description change', async () => {
      class Envs {
        @DatabaseField('string', 'New Description')
        FIELD: string = 'new_default';
      }
      const original = new Envs();
      const active = new Envs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'FIELD',
                scope: 'shared',
                value: 'val',
                defaultValue: 'old_default',
                description: 'Old Description',
                format: 'string',
                // 本行归属同步方 —— 元数据更新以归属为前提（见下方归属隔离用例）。
                // 这条测的是「默认值/描述变了要写回」的机制，不是归属判断。
                createdBy: 'test-project',
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'FIELD', scope: 'shared', createdBy: 'test-project' })),
          update: mock(() => Promise.resolve({})),
        },
      };

      await AppConfigure.syncFromDB(mockPrisma as unknown as any, original as any, active as any, {
        scope: 'test-project',
      });

      expect(mockPrisma.sysAppSetting.update).toHaveBeenCalled();
      const updateData = (mockPrisma.sysAppSetting.update.mock.calls as any[][])[0]![0].data;
      expect(updateData.defaultValue).toBe('new_default');
      expect(updateData.description).toBe('New Description');
    });

    it('should skip all DB writes when no projectScope is provided', async () => {
      class Envs {
        @DatabaseField('string', 'New Description')
        FIELD: string = 'new_default';
      }
      const original = new Envs();
      const active = new Envs();

      const mockPrisma = {
        sysAppSetting: {
          findMany: mock(() =>
            Promise.resolve([
              {
                key: 'FIELD',
                scope: 'shared',
                value: 'db_value',
                defaultValue: 'old_default',
                description: 'Old Description',
                format: 'string',
                deprecatedAt: null,
              },
              {
                key: 'ORPHAN',
                scope: 'shared',
                value: 'old',
                format: 'string',
                deprecatedAt: null,
              },
            ]),
          ),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock(() => Promise.resolve({ key: 'FIELD' })),
          create: mock(() => Promise.resolve({})),
          update: mock(() => Promise.resolve({})),
        },
      };

      // no scope = no writes
      await AppConfigure.syncFromDB(mockPrisma as unknown as any, original as any, active as any);

      // 读路径仍生效
      expect(active.FIELD).toBe('db_value');
      // 写路径全部跳过
      expect(mockPrisma.sysAppSetting.updateMany).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.createMany).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.findUnique).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.create).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
    });
  });

  describe('sync (instance method)', () => {
    class TestEnvs extends AbstractEnvironmentVariables {
      @DatabaseField('string')
      KEY: string = 'default';
    }

    it('should call static syncFromDB with correct args', async () => {
      process.env.KEY = 'from-environment';
      const appConfig = new AppConfigure(TestEnvs);
      const mockPrisma = { sysAppSetting: {} };

      const originalSyncFromDB = AppConfigure.syncFromDB;
      const staticSpy = mock(async () => {});
      (AppConfigure as any).syncFromDB = staticSpy;

      try {
        await appConfig.sync(mockPrisma as any);

        expect(staticSpy).toHaveBeenCalledTimes(1);
        const calls = staticSpy.mock.calls[0] as any[];
        expect(calls[0]).toBe(mockPrisma);
        expect(calls[1]).toMatchObject({ KEY: 'default' });
        expect(calls[2]).toBe(appConfig.vars);
        expect(calls[3]).toEqual({ scope: undefined, baseline: appConfig.originalVars });
        expect(calls[3].baseline).toBe(appConfig.originalVars);
      } finally {
        delete process.env.KEY;
        (AppConfigure as any).syncFromDB = originalSyncFromDB;
      }
    });
  });

  describe('Validation and Debugging', () => {
    // AppConfigure loads .env files relative to PWD. These tests assert what happens when a variable is
    // absent, so they must not pick up the .env files of whichever project runs them (e.g. a consumer
    // repository that vendors this library and defines PORT in its .env.test).
    let originalPwd: string | undefined;
    let isolatedPwd: string;
    beforeEach(() => {
      originalPwd = process.env.PWD;
      isolatedPwd = fs.mkdtempSync(path.join(os.tmpdir(), 'appconfigure-spec-'));
      process.env.PWD = isolatedPwd;
    });
    afterEach(() => {
      if (originalPwd !== undefined) process.env.PWD = originalPwd;
      else delete process.env.PWD;
      fs.rmSync(isolatedPwd, { recursive: true, force: true });
    });

    it('allFields should return property names', () => {
      const fields = AbstractEnvironmentVariables.allFields;
      expect(fields).toContain('PORT');
      expect(fields).toContain('TZ');
    });

    it('should throw validation error for invalid base configs in production', () => {
      const ORIGINAL_NODE_ENV = process.env.NODE_ENV;
      const ORIGINAL_PORT = process.env.PORT;
      process.env.NODE_ENV = 'production';
      process.env.PORT = 'not-a-number';
      try {
        expect(() => new AppConfigure(AbstractEnvironmentVariables)).toThrow();
      } finally {
        if (ORIGINAL_PORT !== undefined) process.env.PORT = ORIGINAL_PORT;
        else delete process.env.PORT;
        process.env.NODE_ENV = ORIGINAL_NODE_ENV;
      }
    });

    it('should correctly coerce optional boolean and number environment variables', () => {
      const origPrismaMigration = process.env.PRISMA_MIGRATION;
      const origAppProxy = process.env.APP_PROXY_ENABLED;
      const origFeatureScheduler = process.env.FEATURE_SCHEDULER;
      const origInFlight = process.env.IN_FLIGHT_TIMEOUT_MS;
      const origProxyPort = process.env.APP_PROXY_PORT;

      process.env.PRISMA_MIGRATION = 'false';
      process.env.APP_PROXY_ENABLED = 'false';
      process.env.FEATURE_SCHEDULER = 'true';
      process.env.IN_FLIGHT_TIMEOUT_MS = '5000';
      process.env.APP_PROXY_PORT = '8080';

      try {
        const appConfig = new AppConfigure(AbstractEnvironmentVariables);
        expect(appConfig.vars.PRISMA_MIGRATION).toBe(false);
        expect(appConfig.vars.APP_PROXY_ENABLED).toBe(false);
        expect(appConfig.vars.FEATURE_SCHEDULER).toBe(true);
        expect(appConfig.vars.IN_FLIGHT_TIMEOUT_MS).toBe(5000);
        expect(appConfig.vars.APP_PROXY_PORT).toBe(8080);
      } finally {
        if (origPrismaMigration !== undefined) process.env.PRISMA_MIGRATION = origPrismaMigration;
        else delete process.env.PRISMA_MIGRATION;
        if (origAppProxy !== undefined) process.env.APP_PROXY_ENABLED = origAppProxy;
        else delete process.env.APP_PROXY_ENABLED;
        if (origFeatureScheduler !== undefined) process.env.FEATURE_SCHEDULER = origFeatureScheduler;
        else delete process.env.FEATURE_SCHEDULER;
        if (origInFlight !== undefined) process.env.IN_FLIGHT_TIMEOUT_MS = origInFlight;
        else delete process.env.IN_FLIGHT_TIMEOUT_MS;
        if (origProxyPort !== undefined) process.env.APP_PROXY_PORT = origProxyPort;
        else delete process.env.APP_PROXY_PORT;
      }
    });

    it('should preserve subclass constructor defaults when environment variables are absent', () => {
      class CustomAppEnvs extends AbstractEnvironmentVariables {
        override PORT = 4000;
        override PRISMA_TRANSACTION_TIMEOUT = 5000;
      }

      const origPort = process.env.PORT;
      const origTxTimeout = process.env.PRISMA_TRANSACTION_TIMEOUT;
      delete process.env.PORT;
      delete process.env.PRISMA_TRANSACTION_TIMEOUT;

      try {
        const appConfig = new AppConfigure(CustomAppEnvs);
        expect(appConfig.vars.PORT).toBe(4000);
        expect(appConfig.vars.PRISMA_TRANSACTION_TIMEOUT).toBe(5000);
      } finally {
        if (origPort !== undefined) process.env.PORT = origPort;
        else delete process.env.PORT;
        if (origTxTimeout !== undefined) process.env.PRISMA_TRANSACTION_TIMEOUT = origTxTimeout;
        else delete process.env.PRISMA_TRANSACTION_TIMEOUT;
      }
    });

    it('should allow environment variables to override subclass constructor defaults', () => {
      class CustomAppEnvs extends AbstractEnvironmentVariables {
        override PORT = 4000;
        override PRISMA_TRANSACTION_TIMEOUT = 5000;
      }

      const origPort = process.env.PORT;
      const origTxTimeout = process.env.PRISMA_TRANSACTION_TIMEOUT;
      process.env.PORT = '8080';
      process.env.PRISMA_TRANSACTION_TIMEOUT = '12000';

      try {
        const appConfig = new AppConfigure(CustomAppEnvs);
        expect(appConfig.vars.PORT).toBe(8080);
        expect(appConfig.vars.PRISMA_TRANSACTION_TIMEOUT).toBe(12000);
      } finally {
        if (origPort !== undefined) process.env.PORT = origPort;
        else delete process.env.PORT;
        if (origTxTimeout !== undefined) process.env.PRISMA_TRANSACTION_TIMEOUT = origTxTimeout;
        else delete process.env.PRISMA_TRANSACTION_TIMEOUT;
      }
    });

    it('should throw validation error if subclass constructor default violates schema constraints (Fail-Fast)', () => {
      class InvalidSubclassEnvs extends AbstractEnvironmentVariables {
        override PORT = -1;
      }

      const origPort = process.env.PORT;
      delete process.env.PORT;

      try {
        expect(() => new AppConfigure(InvalidSubclassEnvs)).toThrow(/Invalid subclass default for PORT/);
      } finally {
        if (origPort !== undefined) process.env.PORT = origPort;
        else delete process.env.PORT;
      }
    });

    it('should throw error if custom subclass numeric env variable is non-finite (Fail-Fast)', () => {
      class CustomWorkerEnvs extends AbstractEnvironmentVariables {
        WORKER_COUNT: number = 4;
      }

      const orig = process.env.WORKER_COUNT;
      process.env.WORKER_COUNT = 'oops';

      try {
        expect(() => new AppConfigure(CustomWorkerEnvs)).toThrow(
          /Invalid numeric environment variable for WORKER_COUNT/,
        );
      } finally {
        if (orig !== undefined) process.env.WORKER_COUNT = orig;
        else delete process.env.WORKER_COUNT;
      }
    });

    it('should throw error if custom subclass boolean env variable is invalid (Fail-Fast)', () => {
      class CustomBoolEnvs extends AbstractEnvironmentVariables {
        ENABLE_FEATURE: boolean = true;
      }

      const orig = process.env.ENABLE_FEATURE;
      process.env.ENABLE_FEATURE = 'not_a_boolean';

      try {
        expect(() => new AppConfigure(CustomBoolEnvs)).toThrow(
          /Invalid boolean environment variable for ENABLE_FEATURE/,
        );
      } finally {
        if (orig !== undefined) process.env.ENABLE_FEATURE = orig;
        else delete process.env.ENABLE_FEATURE;
      }
    });

    it('should correctly parse valid custom subclass numeric and boolean env overrides', () => {
      class CustomEnvs extends AbstractEnvironmentVariables {
        WORKER_COUNT: number = 4;
        ENABLE_FEATURE: boolean = true;
      }

      const origNum = process.env.WORKER_COUNT;
      const origBool = process.env.ENABLE_FEATURE;

      try {
        process.env.WORKER_COUNT = '16';
        process.env.ENABLE_FEATURE = 'false';
        const cfg1 = new AppConfigure(CustomEnvs);
        expect(cfg1.vars.WORKER_COUNT).toBe(16);
        expect(cfg1.vars.ENABLE_FEATURE).toBe(false);

        process.env.ENABLE_FEATURE = '0';
        const cfg2 = new AppConfigure(CustomEnvs);
        expect(cfg2.vars.ENABLE_FEATURE).toBe(false);

        process.env.ENABLE_FEATURE = '1';
        const cfg3 = new AppConfigure(CustomEnvs);
        expect(cfg3.vars.ENABLE_FEATURE).toBe(true);
      } finally {
        if (origNum !== undefined) process.env.WORKER_COUNT = origNum;
        else delete process.env.WORKER_COUNT;
        if (origBool !== undefined) process.env.ENABLE_FEATURE = origBool;
        else delete process.env.ENABLE_FEATURE;
      }
    });

    it('should cover debug logging paths', () => {
      const ORIGINAL_DEBUG = process.env.CONFIGURE_DEBUG;
      process.env.CONFIGURE_DEBUG = 'true';
      try {
        const appConfig = new AppConfigure(AbstractEnvironmentVariables);
        expect(appConfig.vars).toBeDefined();
      } finally {
        process.env.CONFIGURE_DEBUG = ORIGINAL_DEBUG;
      }
    });

    it('EnvironmentVariables properties coverage', () => {
      const envs = new AbstractEnvironmentVariables();
      expect(envs.environment.env).toBeDefined();
      expect(envs.isNodeDevelopment).toBe(process.env.NODE_ENV === 'development');
      expect(envs.NODE_NAME).toContain(os.hostname());
    });
  });

  describe('Host Logic', () => {
    class TestEnvs extends AbstractEnvironmentVariables {}

    it('hostIndex should return numeric suffix', () => {
      const envs = new TestEnvs();
      // @ts-ignore - hacking hostname for test
      (envs as any).hostname = 'app-server-1';
      expect(envs.hostIndex).toBe(1);

      // @ts-ignore
      (envs as any).hostname = 'localhost';
      expect(envs.hostIndex).toBeNull();
    });

    it('I18N_EXCEPTION_ENABLED transform coverage', () => {
      class TestI18n extends AbstractEnvironmentVariables {}
      process.env.I18N_EXCEPTION_ENABLED = 'true';
      const config1 = new AppConfigure(TestI18n);
      expect(config1.vars.I18N_EXCEPTION_ENABLED).toBe(true);

      process.env.I18N_EXCEPTION_ENABLED = 'false';
      const config2 = new AppConfigure(TestI18n);
      expect(config2.vars.I18N_EXCEPTION_ENABLED).toBe(false);

      delete process.env.I18N_EXCEPTION_ENABLED;
    });

    it('getUniqueHost should identify if it should run on current host', () => {
      const envs = new TestEnvs();
      // @ts-ignore
      (envs as any).hostname = 'app-server-1';

      expect(envs.getUniqueHost({ hostId: 1, key: 'task1' })).toBe(true);
      expect(envs.getUniqueHost({ hostId: 0, key: 'task2' })).toBe(false);
      expect(envs.getUniqueHost({ hostId: 2, key: 'task3' })).toBe(false);

      // acceptWhenNoIds logic
      // @ts-ignore
      (envs as any).hostname = 'localhost';
      expect(envs.getUniqueHost({ hostId: 1, key: 'task4', acceptWhenNoIds: true })).toBe(true);
      expect(envs.getUniqueHost({ hostId: 1, key: 'task5', acceptWhenNoIds: false })).toBe(false);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════
  // Scope 隔离
  // ═══════════════════════════════════════════════════════════════════════════

  describe('syncFromDB with scope', () => {
    // ─── helpers ──────────────────────────────────────────────────────────
    function buildScopedMock(
      rows: Array<
        Partial<{
          key: string;
          scope: string;
          value: unknown;
          defaultValue: string | null;
          format: string;
          description: string | null;
          deprecatedAt: Date | null;
          createdBy: string | null;
        }>
      >,
    ) {
      return {
        sysAppSetting: {
          findMany: mock(() => Promise.resolve(rows)),
          createMany: mock(() => Promise.resolve({ count: 1 })),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock((args: any) => {
            const { scope, key } = args.where.scope_key ?? {};
            const row = rows.find((r) => r.key === key && r.scope === scope);
            return Promise.resolve(row ?? null);
          }),
          create: mock(() => Promise.resolve({})),
          update: mock(() => Promise.resolve({})),
        },
      };
    }

    // ─── Cycle 0: Decorator { scoped: true } ──────────────────────────────

    describe('DatabaseField decorator overload', () => {
      it('should accept options object with scoped: true', () => {
        // 编译期 + 运行期不报错就算通过
        class TestEnvs {
          @DatabaseField('string', { description: 'scoped field', scoped: true })
          SCOPED_FIELD: string = 'val';
        }
        const envs = new TestEnvs();
        expect(envs.SCOPED_FIELD).toBe('val');
      });

      it('should still accept string description (backward compat)', () => {
        class TestEnvs {
          @DatabaseField('string', 'a description')
          FIELD: string = 'val';
        }
        const envs = new TestEnvs();
        expect(envs.FIELD).toBe('val');
      });
    });

    // ─── Cycle 3: 共享字段写入 scope='shared' ─────────────────────────────

    it('should create shared fields with scope="shared"', async () => {
      class Envs {
        @DatabaseField('string', 'desc')
        FIELD: string = 'val';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      expect(mockPrisma.sysAppSetting.createMany).toHaveBeenCalled();
      const createData = (mockPrisma.sysAppSetting.createMany.mock.calls as any[][])[0]![0].data[0];
      expect(createData.scope).toBe('shared');
      expect(createData.key).toBe('FIELD');
      expect(createData.createdBy).toBe('my-project');
    });

    // ─── Cycle 4: Scoped 字段写入 projectName ──────────────────────────────

    it('should create scoped fields with scope=projectName', async () => {
      class Envs {
        @DatabaseField('string', { description: 'scoped', scoped: true })
        MY_FIELD: string = 'val';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });

      expect(mockPrisma.sysAppSetting.createMany).toHaveBeenCalled();
      const createData = (mockPrisma.sysAppSetting.createMany.mock.calls as any[][])[0]![0].data[0];
      expect(createData.scope).toBe('ai-persona');
      expect(createData.createdBy).toBe('ai-persona');
    });

    // ─── Cycle 5: 读取优先级 scoped > shared > code default ────────────────

    it('should prefer project-scoped value over shared value', async () => {
      class Envs {
        @DatabaseField('string', { description: 'model', scoped: true })
        MY_MODEL: string = 'code-default';
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'MY_MODEL', scope: 'shared', value: 'shared-model', format: 'string' },
        { key: 'MY_MODEL', scope: 'ai-persona', value: 'scoped-model', format: 'string' },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });
      expect((active as any).MY_MODEL).toBe('scoped-model');
    });

    it('should fall back to shared value when no scoped value exists', async () => {
      class Envs {
        @DatabaseField('string', { description: 'model', scoped: true })
        MY_MODEL: string = 'code-default';
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'MY_MODEL', scope: 'shared', value: 'shared-model', format: 'string' },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });
      expect((active as any).MY_MODEL).toBe('shared-model');
    });

    it('should use code default when no DB values exist', async () => {
      class Envs {
        @DatabaseField('string', { description: 'model', scoped: true })
        MY_MODEL: string = 'code-default';
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });
      expect((active as any).MY_MODEL).toBe('code-default');
    });

    it('should apply shared field DB value (non-scoped field reads shared only)', async () => {
      class Envs {
        @DatabaseField('string', 'desc')
        SHARED_FIELD: string = 'code-default';
        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'SHARED_FIELD', scope: 'shared', value: 'db-value', format: 'string' },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });
      expect((active as any).SHARED_FIELD).toBe('db-value');
    });

    // ─── Cycle 6: Orphan 检测按 scope 隔离 ──────────────────────────────────

    it('should not deprecate other project scope rows', async () => {
      class Envs {
        @DatabaseField('string') FIELD1: string = 'v1';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'FIELD1', scope: 'shared', value: 'val', format: 'string' },
        { key: 'OTHER_PROJECT_FIELD', scope: 'other-project', value: 'val', format: 'string', deprecatedAt: null },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      // updateMany 不应该 deprecate 'other-project' scope 的行
      if (mockPrisma.sysAppSetting.updateMany.mock.calls.length > 0) {
        const calls = mockPrisma.sysAppSetting.updateMany.mock.calls as any[][];
        for (const call of calls) {
          const keys = call[0]?.where?.key?.in ?? [];
          expect(keys).not.toContain('OTHER_PROJECT_FIELD');
        }
      }
    });

    it('should deprecate orphans only in shared scope for shared fields', async () => {
      class Envs {
        @DatabaseField('string') FIELD1: string = 'v1';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'FIELD1', scope: 'shared', value: 'val', format: 'string' },
        {
          key: 'ORPHAN_SHARED',
          scope: 'shared',
          value: 'old',
          format: 'string',
          deprecatedAt: null,
          createdBy: 'my-project',
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      const calls = mockPrisma.sysAppSetting.updateMany.mock.calls as any[][];
      expect(calls.length).toBeGreaterThan(0);
      const deprecateCall = calls.find((c) => c[0]?.data?.deprecatedAt);
      expect(deprecateCall).toBeDefined();
      expect(deprecateCall![0].where.key.in).toContain('ORPHAN_SHARED');
    });

    it('should deprecate orphans in own project scope for scoped fields', async () => {
      class Envs {
        @DatabaseField('string', { description: 'scoped', scoped: true })
        SCOPED_FIELD: string = 'v1';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'SCOPED_FIELD', scope: 'my-project', value: 'val', format: 'string' },
        { key: 'OLD_SCOPED', scope: 'my-project', value: 'old', format: 'string', deprecatedAt: null },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      const calls = mockPrisma.sysAppSetting.updateMany.mock.calls as any[][];
      const deprecateCall = calls.find((c) => c[0]?.data?.deprecatedAt);
      expect(deprecateCall).toBeDefined();
      expect(deprecateCall![0].where.key.in).toContain('OLD_SCOPED');
    });

    // ─── Cycle 7: 向后兼容（无 scope = legacy） ──────────────────────────────

    it('should skip writes in legacy mode when no scope is provided', async () => {
      class Envs {
        @DatabaseField('string') FIELD: string = 'val';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      // 不传 options（legacy）→ no projectScope → no writes
      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any);

      expect(mockPrisma.sysAppSetting.createMany).not.toHaveBeenCalled();
    });

    // ─── Cycle 9: Scoped 字段无 scope 时 fallback ─────────────────────────

    it('should not write scoped fields when no project scope provided', async () => {
      class Envs {
        @DatabaseField('string', { description: 'model', scoped: true })
        MY_MODEL: string = 'default';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      // 不传 scope → no projectScope → no writes
      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any);

      expect(mockPrisma.sysAppSetting.createMany).not.toHaveBeenCalled();
    });

    // ─── Cycle 10: 元数据更新用复合键 ──────────────────────────────────────

    it('should use compound key (scope + key) for findUnique/update', async () => {
      class Envs {
        @DatabaseField('string', 'New Desc')
        FIELD: string = 'new_default';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'FIELD',
          scope: 'shared',
          value: 'val',
          defaultValue: 'old_default',
          description: 'Old Desc',
          format: 'string',
          // 同上：本行归属同步方，否则元数据更新会被归属隔离跳过，
          // 这条测的是复合键的用法，不是归属判断。
          createdBy: 'my-project',
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      expect(mockPrisma.sysAppSetting.findUnique).toHaveBeenCalled();
      const findCall = (mockPrisma.sysAppSetting.findUnique.mock.calls as any[][])[0]![0];
      expect(findCall.where.scope_key).toEqual({ scope: 'shared', key: 'FIELD' });
    });

    // ─── Cycle 8: sync() 实例方法传递 scope ──────────────────────────────────

    it('sync() should pass scope to syncFromDB', async () => {
      class TestEnvs extends AbstractEnvironmentVariables {
        @DatabaseField('string')
        KEY: string = 'default';
      }

      const appConfig = new AppConfigure(TestEnvs, { scope: 'test-project' });
      const originalSyncFromDB = AppConfigure.syncFromDB;
      const staticSpy = mock(async () => {});
      (AppConfigure as any).syncFromDB = staticSpy;

      try {
        await appConfig.sync({} as any);

        const calls = staticSpy.mock.calls[0] as any[];
        expect(calls[3]).toEqual({ scope: 'test-project', baseline: appConfig.originalVars });
        expect(calls[3].baseline).toBe(appConfig.originalVars);
      } finally {
        (AppConfigure as any).syncFromDB = originalSyncFromDB;
      }
    });

    // ─── 混合字段场景 ────────────────────────────────────────────────────────

    it('should handle mixed shared + scoped fields correctly', async () => {
      class Envs {
        @DatabaseField('string', 'shared desc')
        SHARED_KEY: string = 'shared-default';

        @DatabaseField('string', { description: 'project-only', scoped: true })
        SCOPED_KEY: string = 'scoped-default';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });

      expect(mockPrisma.sysAppSetting.createMany).toHaveBeenCalled();
      const createData = (mockPrisma.sysAppSetting.createMany.mock.calls as any[][])[0]![0].data as any[];
      const shared = createData.find((d: any) => d.key === 'SHARED_KEY');
      const scoped = createData.find((d: any) => d.key === 'SCOPED_KEY');
      expect(shared.scope).toBe('shared');
      expect(shared.createdBy).toBe('ai-persona');
      expect(scoped.scope).toBe('ai-persona');
      expect(scoped.createdBy).toBe('ai-persona');
    });

    it('should read scoped value for scoped field and shared value for shared field', async () => {
      class Envs {
        @DatabaseField('string', 'shared desc')
        SHARED_KEY: string = 'shared-default';

        @DatabaseField('string', { description: 'project-only', scoped: true })
        SCOPED_KEY: string = 'scoped-default';

        APP_CONFIG_SYNC_WRITE_ENABLED: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'SHARED_KEY', scope: 'shared', value: 'shared-db', format: 'string' },
        { key: 'SCOPED_KEY', scope: 'shared', value: 'shared-scoped-db', format: 'string' },
        { key: 'SCOPED_KEY', scope: 'ai-persona', value: 'project-scoped-db', format: 'string' },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });

      expect((active as any).SHARED_KEY).toBe('shared-db');
      expect((active as any).SCOPED_KEY).toBe('project-scoped-db');
    });

    // ─── createdBy 归属过滤 ─────────────────────────────────────────────

    it('should only deprecate shared orphans with matching createdBy', async () => {
      class Envs {
        @DatabaseField('string') FIELD1: string = 'v1';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        { key: 'FIELD1', scope: 'shared', value: 'val', format: 'string', createdBy: 'my-project' },
        {
          key: 'MY_ORPHAN',
          scope: 'shared',
          value: 'old',
          format: 'string',
          deprecatedAt: null,
          createdBy: 'my-project',
        },
        {
          key: 'OTHER_ORPHAN',
          scope: 'shared',
          value: 'old',
          format: 'string',
          deprecatedAt: null,
          createdBy: 'other-service',
        },
        { key: 'LEGACY_ORPHAN', scope: 'shared', value: 'old', format: 'string', deprecatedAt: null, createdBy: null },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-project' });

      const calls = mockPrisma.sysAppSetting.updateMany.mock.calls as any[][];
      const deprecateCall = calls.find((c) => c[0]?.data?.deprecatedAt);
      expect(deprecateCall).toBeDefined();
      // Only MY_ORPHAN should be deprecated (createdBy matches)
      expect(deprecateCall![0].where.key.in).toContain('MY_ORPHAN');
      expect(deprecateCall![0].where.key.in).not.toContain('OTHER_ORPHAN');
      expect(deprecateCall![0].where.key.in).not.toContain('LEGACY_ORPHAN');
    });

    it('should include createdBy when creating fields', async () => {
      class Envs {
        @DatabaseField('string', 'desc')
        SHARED_FIELD: string = 'val';
        @DatabaseField('string', { description: 'scoped', scoped: true })
        SCOPED_FIELD: string = 'val';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'my-app' });

      const createData = (mockPrisma.sysAppSetting.createMany.mock.calls as any[][])[0]![0].data as any[];
      for (const row of createData) {
        expect(row.createdBy).toBe('my-app');
      }
    });

    // ─── 元数据写入的归属隔离（2026-09-02 prod 发现的写冲突循环）────────────
    //
    // scope='shared' 的一行被 N 个服务共读共写，但 defaultValue 存的是「**某个服务**
    // 对这个 key 的代码默认值」—— 是 per-(service,key) 的事实，被存进了 per-key 的位置。
    // unee-prod 实测：PRISMA_TRANSACTION_TIMEOUT 被 unee-server 每分钟写 '30000'、
    // 被 unee-ai-persona 每分钟改回 '5000'，7 个进程 × 2 个 key ≈ 2 万次写/天，永不收敛。
    // 而两边的默认值本来就该不同（server 事务 30s、persona 5s 都是对的），
    // 所以这不可能靠「统一默认值」消除，只能靠归属隔离：不是自己的行就不写。
    //
    // 归属谓词与 orphan 检测保持同一条（createdBy === projectScope）：
    // createdBy 为 null 的历史行同样不碰 —— 「认领」会带来新危害（认领方将来
    // 删掉该字段时会去 deprecate 这一行，而其他服务还在用它）。

    it('does not overwrite shared metadata owned by another service', async () => {
      class Envs {
        @DatabaseField('boolean', 'verbose fetch log')
        LLM_FETCH_VERBOSE: boolean = false; // 本服务默认 false
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'LLM_FETCH_VERBOSE',
          scope: 'shared',
          value: null,
          defaultValue: 'true', // 另一个服务写的 true
          format: 'boolean',
          description: 'verbose fetch log',
          deprecatedAt: null,
          createdBy: 'unee-ai-persona', // ← 归属别人
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'unee-server' });

      // 不是我的行 —— 一次都不能写，否则就是每分钟把对方覆盖掉的那个循环
      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.create).not.toHaveBeenCalled();
    });

    it('does not touch legacy shared rows with null createdBy (same predicate as orphan detection)', async () => {
      class Envs {
        @DatabaseField('number', 'tx timeout')
        PRISMA_TRANSACTION_TIMEOUT: number = 30_000;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'PRISMA_TRANSACTION_TIMEOUT',
          scope: 'shared',
          value: null,
          defaultValue: '5000',
          format: 'number',
          description: 'tx timeout',
          deprecatedAt: null,
          createdBy: null, // ← 无主历史行
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'unee-server' });

      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
    });

    it('still updates metadata on rows this service owns', async () => {
      class Envs {
        @DatabaseField('number', 'tx timeout')
        PRISMA_TRANSACTION_TIMEOUT: number = 30_000;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'PRISMA_TRANSACTION_TIMEOUT',
          scope: 'shared',
          value: null,
          defaultValue: '5000', // 陈旧，本服务代码默认已改成 30000
          format: 'number',
          description: 'tx timeout',
          deprecatedAt: null,
          createdBy: 'unee-server', // ← 归属自己
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'unee-server' });

      expect(mockPrisma.sysAppSetting.update).toHaveBeenCalled();
      const call = (mockPrisma.sysAppSetting.update.mock.calls as any[][])[0]![0];
      expect(call.data.defaultValue).toBe('30000');
    });

    // project-scoped 行的归属由 scope 本身证明 —— 只有该 project 会写这个 scope，
    // 不存在跨服务冲突。这与上方 orphan 检测的不对称一致：shared orphan 按 createdBy
    // 过滤，project orphan 不过滤（scope 即足够的归属证明）。
    // 若这里也要求 createdBy，历史上 createdBy 为空的 project 行会被永久冻结元数据，
    // 而它们本来就没有冲突风险。
    it('still updates project-scoped rows even when createdBy is null (scope alone proves ownership)', async () => {
      class Envs {
        @DatabaseField('string', { description: 'new desc', scoped: true })
        SCOPED_FIELD: string = 'new_default';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'SCOPED_FIELD',
          scope: 'ai-persona', // = projectScope，本 project 独占
          value: null,
          defaultValue: 'old_default',
          description: 'old desc',
          format: 'string',
          deprecatedAt: null,
          createdBy: null, // ← 历史行无归属，但 scope 已经证明是我的
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'ai-persona' });

      expect(mockPrisma.sysAppSetting.update).toHaveBeenCalled();
      const call = (mockPrisma.sysAppSetting.update.mock.calls as any[][])[0]![0];
      expect(call.where.scope_key).toEqual({ scope: 'ai-persona', key: 'SCOPED_FIELD' });
      expect(call.data.defaultValue).toBe('new_default');
    });

    // 公开 API 的 `scope?: string` 允许传入保留值 'shared'。此时非 scoped 字段的
    // writeScope 也等于 projectScope，若归属豁免用 `writeScope === projectScope`
    // 判断，**所有** shared 行都会被判成自己的 —— 跨服务写冲突原样回来。
    // 归属豁免必须基于 isScoped，不能基于字符串相等。
    it('does not exempt unscoped rows when the caller passes the reserved scope "shared"', async () => {
      class Envs {
        @DatabaseField('boolean', 'verbose fetch log')
        LLM_FETCH_VERBOSE: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'LLM_FETCH_VERBOSE',
          scope: 'shared',
          value: null,
          defaultValue: 'true',
          format: 'boolean',
          description: 'verbose fetch log',
          deprecatedAt: null,
          createdBy: 'unee-ai-persona', // ← 归属别人
        },
      ]);

      // 调用方把保留值当作 project scope 传进来
      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'shared' });

      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.create).not.toHaveBeenCalled();
    });

    it('rejects the reserved scope "shared" for a scoped field too (degrades to read-only)', async () => {
      class Envs {
        @DatabaseField('string', { description: 'new desc', scoped: true })
        SCOPED_FIELD: string = 'new_default';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'SCOPED_FIELD',
          scope: 'shared',
          value: 'db-value',
          defaultValue: 'old_default',
          description: 'old desc',
          format: 'string',
          deprecatedAt: null,
          createdBy: 'someone-else',
        },
      ]);

      await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'shared' });

      // 只读降级：一个写都不能有
      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.create).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.createMany).not.toHaveBeenCalled();
      expect(mockPrisma.sysAppSetting.updateMany).not.toHaveBeenCalled();
      // 但读仍然照常生效
      expect(active.SCOPED_FIELD).toBe('db-value');
    });

    // 归属隔离止住了写循环，但它是静音的。shared 字段按定义应当全网一个默认值，
    // 值不一致就是有人用错了（子类改了基类默认值）。defaultValue 只取声明的默认值，
    // 部署 env 不参与。只在值真的不同时才报。
    it('reports a conflict when another service stored a different default for a shared field', async () => {
      class Envs {
        @DatabaseField('boolean', 'verbose fetch log')
        LLM_FETCH_VERBOSE: boolean = false; // 本服务 false
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'LLM_FETCH_VERBOSE',
          scope: 'shared',
          value: null,
          defaultValue: 'true', // 别人存的是 true
          format: 'boolean',
          description: 'verbose fetch log',
          deprecatedAt: null,
          createdBy: 'unee-ai-persona',
        },
      ]);

      const stats = await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, {
        scope: 'unee-server',
      });

      expect(stats.metadataSkippedNotOwned).toBe(1);
      expect(stats.metadataDefaultConflicts).toBe(1);
      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled(); // 报，但仍然不写
    });

    // 分歧告警会打印「本服务的值 vs DB 里的值」。凡是 isSensitive 判为真的字段都必须脱敏 ——
    // API_KEY 本身就是基类的 @DatabaseField，且「不自行设置每次启动都会变更」，
    // 也就是每个服务的值天然不同、必然命中告警分支。这个谓词一旦漏判，
    // 就是每分钟把两份真实凭据写进应用日志。
    it('isSensitive covers the credential-shaped keys the conflict warning could print', () => {
      for (const key of [
        'API_KEY', // 基类 @DatabaseField，天然每服务不同 → 必然触发分歧告警
        'SESSION_SECRET',
        'TELEGRAM_BOT_TOKEN',
        'SENTRY_DSN',
        'REDIS_PASSWORD',
        'DATABASE_URL',
        'AI_TYPESAFE_API_KEY',
      ]) {
        expect(AppConfigure.isSensitive(key)).toBe(true);
      }
      // 非敏感字段照常打印真实值 —— 分歧告警的价值就在于能看到 30000 vs 5000
      for (const key of ['PRISMA_TRANSACTION_TIMEOUT', 'LLM_FETCH_VERBOSE', 'APP_MAIN_CHAT_MODEL']) {
        expect(AppConfigure.isSensitive(key)).toBe(false);
      }
    });

    it('still counts the conflict for a sensitive field (redaction must not suppress detection)', async () => {
      class Envs {
        @DatabaseField('string', 'system api key')
        API_KEY?: string = 'local-secret';
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'API_KEY',
          scope: 'shared',
          value: null,
          defaultValue: 'other-service-secret',
          format: 'string',
          description: 'system api key',
          deprecatedAt: null,
          createdBy: 'unee-ai-persona',
        },
      ]);

      const stats = await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, {
        scope: 'unee-server',
      });

      // 脱敏只影响打印内容，不影响是否检出
      expect(stats.metadataDefaultConflicts).toBe(1);
      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
    });

    it('stays silent when the other service stored the same default (no conflict)', async () => {
      class Envs {
        @DatabaseField('boolean', 'verbose fetch log')
        LLM_FETCH_VERBOSE: boolean = false;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'LLM_FETCH_VERBOSE',
          scope: 'shared',
          value: null,
          defaultValue: 'false', // 与本服务一致 —— 正常情况
          format: 'boolean',
          description: 'verbose fetch log',
          deprecatedAt: null,
          createdBy: 'unee-ai-persona',
        },
      ]);

      const stats = await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, {
        scope: 'unee-server',
      });

      expect(stats.metadataSkippedNotOwned).toBe(1); // 仍然跳过（不是我的行）
      expect(stats.metadataDefaultConflicts).toBe(0); // 但不报 —— 没有分歧
    });

    it('converges: owner stops writing once defaultValue matches its code default', async () => {
      class Envs {
        @DatabaseField('number', 'tx timeout')
        PRISMA_TRANSACTION_TIMEOUT: number = 30_000;
      }
      const original = new Envs();
      const active = new Envs();
      const mockPrisma = buildScopedMock([
        {
          key: 'PRISMA_TRANSACTION_TIMEOUT',
          scope: 'shared',
          value: null,
          defaultValue: '30000', // 已与本服务代码默认一致
          format: 'number',
          description: 'tx timeout',
          deprecatedAt: null,
          createdBy: 'unee-server',
        },
      ]);

      // 稳态：同一份 DB 状态连跑 3 轮，一次写都不该有
      for (let i = 0; i < 3; i++) {
        await AppConfigure.syncFromDB(mockPrisma as any, original as any, active as any, { scope: 'unee-server' });
      }

      expect(mockPrisma.sysAppSetting.update).not.toHaveBeenCalled();
    });
  });

  describe('coerceBoolean & coerceNumber', () => {
    it('coerceBoolean safely coerces boolean values without string false trap', () => {
      const schema = coerceBoolean(z.boolean().default(true));

      expect(schema.parse(true)).toBe(true);
      expect(schema.parse('true')).toBe(true);
      expect(schema.parse(1)).toBe(true);
      expect(schema.parse('1')).toBe(true);

      // 关键生产踩坑防范：'false' 必须转为 false，绝不能因为 Boolean('false') === true 而误判为 true
      expect(schema.parse('false')).toBe(false);
      expect(schema.parse(false)).toBe(false);
      expect(schema.parse(0)).toBe(false);
      expect(schema.parse('0')).toBe(false);

      // 空字串或 undefined 必须回退到 default(true)
      expect(schema.parse('')).toBe(true);
      expect(schema.parse('   ')).toBe(true);
      expect(schema.parse(undefined)).toBe(true);
    });

    it('coerceNumber safely coerces numbers and treats empty string as undefined', () => {
      const schema = coerceNumber(z.number().default(42));

      expect(schema.parse(100)).toBe(100);
      expect(schema.parse('100')).toBe(100);
      expect(schema.parse('')).toBe(42);
      expect(schema.parse('  ')).toBe(42);
      expect(schema.parse(undefined)).toBe(42);
    });
  });

  describe('SysEnv DB hot-sync unification', () => {
    function snapshotSysEnvDbFields() {
      return {
        API_KEY: SysEnv.API_KEY,
        AI_LLM_TIMEOUT_MS: SysEnv.AI_LLM_TIMEOUT_MS,
        AI_LLM_MAX_RETRIES: SysEnv.AI_LLM_MAX_RETRIES,
        PRISMA_TRANSACTION_TIMEOUT: SysEnv.PRISMA_TRANSACTION_TIMEOUT,
        I18N_EXCEPTION_ENABLED: SysEnv.I18N_EXCEPTION_ENABLED,
      };
    }

    function restoreSysEnvDbFields(snapshot: ReturnType<typeof snapshotSysEnvDbFields>) {
      const target = SysEnv as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(snapshot)) {
        target[key] = value;
      }
    }

    function buildStatefulDbMock(
      rows: Array<
        Partial<{
          key: string;
          scope: string;
          value: unknown;
          defaultValue: string | null;
          format: string;
          description: string | null;
          deprecatedAt: Date | null;
          createdBy: string | null;
        }>
      >,
    ) {
      return {
        sysAppSetting: {
          findMany: mock(() => Promise.resolve(rows)),
          createMany: mock(() => Promise.resolve({ count: 0 })),
          updateMany: mock(() => Promise.resolve({ count: 0 })),
          findUnique: mock((args: { where?: { scope_key?: { scope: string; key: string } } }) => {
            const { scope, key } = args.where?.scope_key ?? {};
            const row = rows.find((r) => r.key === key && r.scope === scope);
            return Promise.resolve(row ?? null);
          }),
          create: mock(() => Promise.resolve({})),
          update: mock(() => Promise.resolve({})),
        },
      };
    }

    it('AppConfigure.sync propagates all 5 base @DatabaseField values to both vars and SysEnv and supports bidirectional toggles', async () => {
      const savedSysEnv = snapshotSysEnvDbFields();
      const savedKeys = [
        'LLM_FETCH_VERBOSE', // removed setting: a leftover environment value must not decide what this test sees
        'API_KEY',
        'AI_LLM_TIMEOUT_MS',
        'AI_LLM_MAX_RETRIES',
        'PRISMA_TRANSACTION_TIMEOUT',
        'I18N_EXCEPTION_ENABLED',
      ] as const;
      const savedProcEnv = new Map(savedKeys.map((k) => [k, process.env[k]]));
      for (const key of savedKeys) delete process.env[key];

      const originalPwd = process.env.PWD;
      const isolatedPwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sysenv-sync-app-'));
      process.env.PWD = isolatedPwd;

      try {
        class ConsumerEnvs extends AbstractEnvironmentVariables {}
        const appConfig = new AppConfigure(ConsumerEnvs, { scope: 'calo-server' });
        const dbRows: Array<Record<string, unknown>> = [
          {
            key: 'API_KEY',
            scope: 'shared',
            value: 'db-api-key',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
          {
            key: 'AI_LLM_TIMEOUT_MS',
            scope: 'shared',
            value: '45000',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
          {
            key: 'AI_LLM_MAX_RETRIES',
            scope: 'shared',
            value: '5',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
          // Left behind by a version that still had this setting: ignored, never applied.
          {
            key: 'LLM_FETCH_VERBOSE',
            scope: 'shared',
            value: 'true',
            format: 'boolean',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
          {
            key: 'PRISMA_TRANSACTION_TIMEOUT',
            scope: 'shared',
            value: '18000',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
          {
            key: 'I18N_EXCEPTION_ENABLED',
            scope: 'shared',
            value: 'true',
            format: 'boolean',
            deprecatedAt: null,
            createdBy: 'calo-server',
          },
        ];
        const prisma = buildStatefulDbMock(dbRows);

        await appConfig.sync(prisma as never);

        expect(appConfig.vars.API_KEY).toBe('db-api-key');
        expect(appConfig.vars.AI_LLM_TIMEOUT_MS).toBe(45_000);
        expect(appConfig.vars.AI_LLM_MAX_RETRIES).toBe(5);
        expect(appConfig.vars.PRISMA_TRANSACTION_TIMEOUT).toBe(18_000);
        expect(appConfig.vars.I18N_EXCEPTION_ENABLED).toBe(true);
        expect(appConfig.vars).not.toHaveProperty('LLM_FETCH_VERBOSE');

        expect(SysEnv.API_KEY).toBe('db-api-key');
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(45_000);
        expect(SysEnv.AI_LLM_MAX_RETRIES).toBe(5);
        expect(SysEnv.PRISMA_TRANSACTION_TIMEOUT).toBe(18_000);
        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(true);

        // Toggle boolean off and push an invalid timeout (min 30_000): valid toggle flips SysEnv, invalid is rejected
        dbRows.find((r) => r.key === 'I18N_EXCEPTION_ENABLED')!.value = 'false';
        dbRows.find((r) => r.key === 'AI_LLM_TIMEOUT_MS')!.value = '500';
        await appConfig.sync(prisma as never);

        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(false);
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(45_000);
      } finally {
        restoreSysEnvDbFields(savedSysEnv);
        for (const [k, v] of savedProcEnv) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        if (originalPwd === undefined) delete process.env.PWD;
        else process.env.PWD = originalPwd;
        fs.rmSync(isolatedPwd, { recursive: true, force: true });
      }
    });

    it('createEnvConfig.sync propagates base DB fields to SysEnv on success and leaves SysEnv untouched on validation failure', async () => {
      const savedSysEnv = snapshotSysEnvDbFields();
      const savedKeys = [
        'API_KEY',
        'AI_LLM_TIMEOUT_MS',
        'AI_LLM_MAX_RETRIES',
        'PRISMA_TRANSACTION_TIMEOUT',
        'I18N_EXCEPTION_ENABLED',
      ] as const;
      const savedProcEnv = new Map(savedKeys.map((k) => [k, process.env[k]]));
      for (const key of savedKeys) delete process.env[key];

      try {
        const schema = baseEnvSchema.extend({});
        const envConfig = createEnvConfig(schema, { scope: 'calo-schema-app', loadDotEnv: false });
        const dbRows: Array<Record<string, unknown>> = [
          {
            key: 'API_KEY',
            scope: 'shared',
            value: 'schema-db-key',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'calo-schema-app',
          },
          {
            key: 'AI_LLM_TIMEOUT_MS',
            scope: 'shared',
            value: '60000',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-schema-app',
          },
          {
            key: 'AI_LLM_MAX_RETRIES',
            scope: 'shared',
            value: '3',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-schema-app',
          },
          {
            key: 'PRISMA_TRANSACTION_TIMEOUT',
            scope: 'shared',
            value: '22000',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'calo-schema-app',
          },
          {
            key: 'I18N_EXCEPTION_ENABLED',
            scope: 'shared',
            value: 'true',
            format: 'boolean',
            deprecatedAt: null,
            createdBy: 'calo-schema-app',
          },
        ];
        const prisma = buildStatefulDbMock(dbRows);

        const first = await envConfig.sync(prisma as never);
        expect(first.isOk()).toBe(true);
        expect(SysEnv.API_KEY).toBe('schema-db-key');
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(60_000);
        expect(SysEnv.AI_LLM_MAX_RETRIES).toBe(3);
        expect(SysEnv.PRISMA_TRANSACTION_TIMEOUT).toBe(22_000);
        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(true);

        // Removing optional API_KEY from DB clears it on next sync back to undefined
        const apiKeyIdx = dbRows.findIndex((r) => r.key === 'API_KEY');
        dbRows.splice(apiKeyIdx, 1);
        const second = await envConfig.sync(prisma as never);
        expect(second.isOk()).toBe(true);
        expect(SysEnv.API_KEY).toBeUndefined();

        // Whole-snapshot rejection preserves previous SysEnv values
        dbRows.find((r) => r.key === 'I18N_EXCEPTION_ENABLED')!.value = 'false';
        dbRows.find((r) => r.key === 'AI_LLM_TIMEOUT_MS')!.value = '100';
        const invalid = await envConfig.sync(prisma as never);
        expect(invalid.isErr()).toBe(true);
        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(true);
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(60_000);
      } finally {
        restoreSysEnvDbFields(savedSysEnv);
        for (const [k, v] of savedProcEnv) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });

    it('AppConfigure.sync resets cleared/blank/deleted DB overrides to startup baseline and keeps SysEnv in sync', async () => {
      const savedSysEnv = snapshotSysEnvDbFields();
      const savedKeys = [
        'API_KEY',
        'AI_LLM_TIMEOUT_MS',
        'I18N_EXCEPTION_ENABLED',
        'CUSTOM_ENV_STR',
        'CUSTOM_DEF_STR',
        'CUSTOM_NUM',
        'CUSTOM_BOOL',
        'CUSTOM_JSON',
        'CUSTOM_STR_EMPTY',
      ] as const;
      const savedProcEnv = new Map(savedKeys.map((k) => [k, process.env[k]]));
      for (const key of savedKeys) delete process.env[key];

      process.env.AI_LLM_TIMEOUT_MS = '90000';
      process.env.CUSTOM_ENV_STR = 'env-startup-value';

      const originalPwd = process.env.PWD;
      const isolatedPwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-reset-'));
      process.env.PWD = isolatedPwd;

      try {
        class ResetTestEnvs extends AbstractEnvironmentVariables {
          @DatabaseField('string')
          CUSTOM_ENV_STR: string = 'declared-default';

          @DatabaseField('string')
          CUSTOM_DEF_STR: string = 'declared-only';

          @DatabaseField('number')
          CUSTOM_NUM: number = 10;

          @DatabaseField('boolean')
          CUSTOM_BOOL: boolean = true;

          @DatabaseField('json')
          CUSTOM_JSON: { flags: string[]; count: number } = { flags: ['base'], count: 1 };

          @DatabaseField('string')
          CUSTOM_STR_EMPTY: string = 'non-empty-default';
        }

        const appConfig = new AppConfigure(ResetTestEnvs, { scope: 'sample-reset-app' });
        const dbRows: Array<Record<string, unknown>> = [
          {
            key: 'API_KEY',
            scope: 'shared',
            value: 'db-secret',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'AI_LLM_TIMEOUT_MS',
            scope: 'shared',
            value: '45000',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'I18N_EXCEPTION_ENABLED',
            scope: 'shared',
            value: 'true',
            format: 'boolean',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_ENV_STR',
            scope: 'shared',
            value: 'db-env-str',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_DEF_STR',
            scope: 'shared',
            value: 'db-def-str',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_NUM',
            scope: 'shared',
            value: '42',
            format: 'number',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_BOOL',
            scope: 'shared',
            value: 'false',
            format: 'boolean',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_JSON',
            scope: 'shared',
            value: '{"flags":["db"],"count":9}',
            format: 'json',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
          {
            key: 'CUSTOM_STR_EMPTY',
            scope: 'shared',
            value: 'db-str',
            format: 'string',
            deprecatedAt: null,
            createdBy: 'sample-reset-app',
          },
        ];
        const prisma = buildStatefulDbMock(dbRows);

        // 1. Apply all DB overrides
        await appConfig.sync(prisma as never);
        expect(appConfig.vars.API_KEY).toBe('db-secret');
        expect(SysEnv.API_KEY).toBe('db-secret');
        expect(appConfig.vars.AI_LLM_TIMEOUT_MS).toBe(45_000);
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(45_000);
        expect(appConfig.vars.I18N_EXCEPTION_ENABLED).toBe(true);
        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(true);
        expect(appConfig.vars.CUSTOM_ENV_STR).toBe('db-env-str');
        expect(appConfig.vars.CUSTOM_DEF_STR).toBe('db-def-str');
        expect(appConfig.vars.CUSTOM_NUM).toBe(42);
        expect(appConfig.vars.CUSTOM_BOOL).toBe(false);
        expect(appConfig.vars.CUSTOM_JSON).toEqual({ flags: ['db'], count: 9 });
        expect(appConfig.vars.CUSTOM_STR_EMPTY).toBe('db-str');

        // 2. Clear to null (env-backed, default-backed, string/number/boolean/json), blank non-string, JSON 'null', empty string, and delete row
        dbRows.splice(
          dbRows.findIndex((r) => r.key === 'API_KEY'),
          1,
        ); // deleted row -> undefined
        dbRows.find((r) => r.key === 'AI_LLM_TIMEOUT_MS')!.value = null; // null -> env startup value 90_000
        dbRows.find((r) => r.key === 'I18N_EXCEPTION_ENABLED')!.value = '   '; // blank non-string -> default false
        dbRows.find((r) => r.key === 'CUSTOM_ENV_STR')!.value = null; // null -> env startup value
        dbRows.find((r) => r.key === 'CUSTOM_DEF_STR')!.value = null; // null -> declared default
        dbRows.find((r) => r.key === 'CUSTOM_NUM')!.value = ''; // empty non-string -> default 10
        dbRows.find((r) => r.key === 'CUSTOM_BOOL')!.value = '   '; // whitespace non-string -> default true
        dbRows.find((r) => r.key === 'CUSTOM_JSON')!.value = 'null'; // JSON null -> cloned baseline object
        dbRows.find((r) => r.key === 'CUSTOM_STR_EMPTY')!.value = ''; // format='string' '' stays valid override!

        await appConfig.sync(prisma as never);
        expect(appConfig.vars.API_KEY).toBeUndefined();
        expect(SysEnv.API_KEY).toBeUndefined();
        expect(appConfig.vars.AI_LLM_TIMEOUT_MS).toBe(90_000);
        expect(SysEnv.AI_LLM_TIMEOUT_MS).toBe(90_000);
        expect(appConfig.vars.I18N_EXCEPTION_ENABLED).toBe(false);
        expect(SysEnv.I18N_EXCEPTION_ENABLED).toBe(false);
        expect(appConfig.vars.CUSTOM_ENV_STR).toBe('env-startup-value');
        expect(appConfig.vars.CUSTOM_DEF_STR).toBe('declared-only');
        expect(appConfig.vars.CUSTOM_NUM).toBe(10);
        expect(appConfig.vars.CUSTOM_BOOL).toBe(true);
        expect(appConfig.vars.CUSTOM_JSON).toEqual({ flags: ['base'], count: 1 });
        expect(appConfig.vars.CUSTOM_STR_EMPTY).toBe('');

        // 3. Mutating reset JSON object/array must not contaminate originalVars
        appConfig.vars.CUSTOM_JSON.flags.push('mutated');
        appConfig.vars.CUSTOM_JSON.count = 999;
        expect(appConfig.originalVars.CUSTOM_JSON).toEqual({ flags: ['base'], count: 1 });
      } finally {
        restoreSysEnvDbFields(savedSysEnv);
        for (const [k, v] of savedProcEnv) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        if (originalPwd === undefined) delete process.env.PWD;
        else process.env.PWD = originalPwd;
        fs.rmSync(isolatedPwd, { recursive: true, force: true });
      }
    });

    it('syncFromDB keeps Safe-Reject on invalid JSON/values, preserves baseline isolation without option, and resets idempotently', async () => {
      class SyncStatsEnvs extends AbstractEnvironmentVariables {
        @DatabaseField('json')
        JSON_OPT: { items: string[] } = { items: ['init'] };

        @DatabaseField('boolean')
        BOOL_OPT: boolean = false;
      }

      const declared = new SyncStatsEnvs();
      const active = new SyncStatsEnvs();
      active.AI_LLM_TIMEOUT_MS = 95_000;
      active.JSON_OPT = { items: ['env-base'] };
      const baseline = structuredClone(active);
      const rows: Array<Record<string, unknown>> = [
        {
          key: 'API_KEY',
          scope: 'shared',
          value: 'keep-api-key',
          format: 'string',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'AI_LLM_MAX_RETRIES',
          scope: 'shared',
          value: '2',
          format: 'number',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'PRISMA_TRANSACTION_TIMEOUT',
          scope: 'shared',
          value: '30000',
          format: 'number',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'I18N_EXCEPTION_ENABLED',
          scope: 'shared',
          value: 'false',
          format: 'boolean',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'AI_LLM_TIMEOUT_MS',
          scope: 'shared',
          value: '60000',
          format: 'number',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'JSON_OPT',
          scope: 'shared',
          value: '{"items":["db"]}',
          format: 'json',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
        {
          key: 'BOOL_OPT',
          scope: 'shared',
          value: 'true',
          format: 'boolean',
          deprecatedAt: null,
          createdBy: 'sample-app',
        },
      ];
      const prisma = buildStatefulDbMock(rows);

      // Seed valid DB overrides first
      const seedStats = await AppConfigure.syncFromDB(prisma as never, declared, active, {
        scope: 'sample-app',
        baseline,
      });
      expect(seedStats.runtimeOverridesApplied).toBe(4);
      expect(active.AI_LLM_TIMEOUT_MS).toBe(60_000);
      expect(active.JSON_OPT).toEqual({ items: ['db'] });
      expect(active.BOOL_OPT).toBe(true);

      // Invalid JSON and invalid values: Safe-Reject (keep previous effective values, NOT missing, NOT reset)
      rows.find((r) => r.key === 'JSON_OPT')!.value = '{oops';
      rows.find((r) => r.key === 'AI_LLM_TIMEOUT_MS')!.value = '500';
      rows.find((r) => r.key === 'BOOL_OPT')!.value = 'yes';
      const invalidStats = await AppConfigure.syncFromDB(prisma as never, declared, active, {
        scope: 'sample-app',
        baseline,
      });
      expect(active.JSON_OPT).toEqual({ items: ['db'] });
      expect(active.AI_LLM_TIMEOUT_MS).toBe(60_000);
      expect(active.BOOL_OPT).toBe(true);
      expect(invalidStats.runtimeInvalidDBValue).toBe(3);
      expect(invalidStats.runtimeMissingDBValue).toBe(0);
      expect(invalidStats.runtimeOverridesReset).toBe(0);

      // Restore valid values, then clear JSON_OPT to null WITHOUT baseline -> keeps DB override (legacy skip behavior)
      rows.find((r) => r.key === 'JSON_OPT')!.value = null;
      rows.find((r) => r.key === 'AI_LLM_TIMEOUT_MS')!.value = '60000';
      rows.find((r) => r.key === 'BOOL_OPT')!.value = 'true';
      const noBaselineStats = await AppConfigure.syncFromDB(prisma as never, declared, active, {
        scope: 'sample-app',
      });
      expect(active.JSON_OPT).toEqual({ items: ['db'] });
      expect(noBaselineStats.runtimeMissingDBValue).toBeGreaterThanOrEqual(1);
      expect(noBaselineStats.runtimeOverridesReset).toBe(0);

      // Clear with baseline -> resets once (runtimeOverridesReset === 1), idempotent on repeat (=== 0)
      const resetStats = await AppConfigure.syncFromDB(prisma as never, declared, active, {
        scope: 'sample-app',
        baseline,
      });
      expect(active.JSON_OPT).toEqual({ items: ['env-base'] });
      expect(resetStats.runtimeOverridesReset).toBe(1);

      const repeatStats = await AppConfigure.syncFromDB(prisma as never, declared, active, {
        scope: 'sample-app',
        baseline,
      });
      expect(active.JSON_OPT).toEqual({ items: ['env-base'] });
      expect(repeatStats.runtimeOverridesReset).toBe(0);
    });
  });
});
