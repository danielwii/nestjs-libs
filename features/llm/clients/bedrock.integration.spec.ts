/**
 * AWS Bedrock provider integration tests.
 *
 * 复用 llm.ai-options.integration.spec.ts 的 captured-fetch 模式：
 * mock 共享 ApiFetcher，验证请求边界（URL / headers / body），不触达外部服务。
 *
 * 覆盖 spec 的 M5/M6/M11/M12/N1/S2。
 */

import 'reflect-metadata';

import { SysEnv } from '@app/env';
import { ApiFetcher } from '@app/utils/fetch';

import { isolatedPwd } from '../../../env/src/testing/isolated-pwd';
import { registerModel } from '../types/model.types';
import { statelessInstructions } from './index';
import { LLM } from './llm.class';
import { getLLMClientStatus, resetLLMClients } from './llm.clients';

import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { LLMModelSpec } from '../types/model.types';

const sysEnvMut = SysEnv as unknown as Record<string, string | undefined>;

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: string | undefined;
}

let capturedRequests: CapturedRequest[] = [];
const originalFetch = ApiFetcher.fetch;

const AWS_ENV_KEYS = [
  'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
] as const;
let savedAwsEnv: Record<string, string | undefined> = {};
let savedBedrockApiKey: string | undefined;
let savedBedrockRegion: string | undefined;
let savedOpenRouterApiKey: string | undefined;

beforeEach(() => {
  capturedRequests = [];
  // 隔离 AWS 凭证环境变量，避免本地开发环境污染测试
  savedAwsEnv = {};
  for (const key of AWS_ENV_KEYS) {
    savedAwsEnv[key] = process.env[key];
    delete process.env[key];
  }
  savedBedrockApiKey = sysEnvMut.AI_BEDROCK_API_KEY;
  sysEnvMut.AI_BEDROCK_API_KEY = 'test-bedrock-key';
  savedBedrockRegion = sysEnvMut.AI_BEDROCK_REGION;
  delete sysEnvMut.AI_BEDROCK_REGION;
  // prepareStep 测试的 base model 走 openrouter
  savedOpenRouterApiKey = sysEnvMut.AI_OPENROUTER_API_KEY;
  sysEnvMut.AI_OPENROUTER_API_KEY = 'test-openrouter-key';

  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = (async (
    url: string | URL | Request,
    init?: RequestInit,
  ) => {
    capturedRequests.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(JSON.stringify({ error: { code: 400, message: 'mock-fetch' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  resetLLMClients();
});

afterEach(() => {
  (ApiFetcher as unknown as { fetch: typeof fetch }).fetch = originalFetch;
  for (const key of AWS_ENV_KEYS) {
    if (savedAwsEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedAwsEnv[key];
  }
  if (savedBedrockApiKey === undefined) delete sysEnvMut.AI_BEDROCK_API_KEY;
  else sysEnvMut.AI_BEDROCK_API_KEY = savedBedrockApiKey;
  if (savedBedrockRegion === undefined) delete sysEnvMut.AI_BEDROCK_REGION;
  else sysEnvMut.AI_BEDROCK_REGION = savedBedrockRegion;
  if (savedOpenRouterApiKey === undefined) delete sysEnvMut.AI_OPENROUTER_API_KEY;
  else sysEnvMut.AI_OPENROUTER_API_KEY = savedOpenRouterApiKey;
  resetLLMClients();
});

async function callIgnoringError(fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    const res = fn();
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      await res;
    }
  } catch {
    // mock fetch 返回 400；测试只断言发出的请求。
  }
}

function firstJsonBody(): Record<string, unknown> {
  expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
  const body = capturedRequests[0]?.body;
  expect(body).toBeDefined();
  return JSON.parse(body!) as Record<string, unknown>;
}

const SIMPLE_MESSAGE = [{ role: 'user' as const, content: 'test' }];
const TEST_INSTRUCTIONS = statelessInstructions({ id: 'bedrock-integration', text: 'You are a test assistant.' });

const childPwd = isolatedPwd();

describe('bedrock client', () => {
  it('M5: LLM.model() routes bedrock keys to the bedrock provider', () => {
    const languageModel = LLM.model('bedrock:claude-haiku-4.5') as { provider: string; modelId: string };
    expect(languageModel.provider).toBe('amazon-bedrock');
    expect(languageModel.modelId).toBe('us.anthropic.claude-haiku-4-5-20251001-v1:0');
  });

  it('M6: error lists all four supported auth modes including credential chain when unset', () => {
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    expect(() => LLM.model('bedrock:claude-haiku-4.5')).toThrow(
      /AI_BEDROCK_API_KEY.*AWS_BEARER_TOKEN_BEDROCK.*AWS_ACCESS_KEY_ID.*credential chain.*EKS Pod Identity\/IRSA\/ECS/s,
    );
  });

  it('M6: error hints at profile export when only AWS_PROFILE is set', () => {
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    process.env.AWS_PROFILE = 'mission-ai-v2';
    expect(() => LLM.model('bedrock:claude-haiku-4.5')).toThrow(/AWS_PROFILE.*export static credentials/s);
  });

  it('M6/chain: EKS Pod Identity endpoint credentials are fetched via token file and used for SigV4 signing', async () => {
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    const mockAccessKeyId = 'ASIAPODIDENTITYTEST';
    const mockSecretAccessKey = 'mock-pod-identity-secret-key';
    const mockSessionToken = 'mock-pod-identity-session-token';
    const mockAuthToken = 'test-pod-identity-auth-token';
    const credentialRequests: Array<{ path: string; authorization: string | null }> = [];
    const tokenDir = mkdtempSync(join(tmpdir(), 'bedrock-token-'));
    const tokenFile = join(tokenDir, 'pod-identity-token');
    writeFileSync(tokenFile, mockAuthToken, 'utf8');

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        credentialRequests.push({
          path: new URL(req.url).pathname,
          authorization: req.headers.get('authorization'),
        });
        return Response.json({
          AccessKeyId: mockAccessKeyId,
          SecretAccessKey: mockSecretAccessKey,
          Token: mockSessionToken,
          Expiration: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      },
    });

    try {
      // Isolate local ~/.aws/{credentials,config} because fromNodeProviderChain runs fromIni() before remoteProvider().
      process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/aws/credentials';
      process.env.AWS_CONFIG_FILE = '/nonexistent/aws/config';
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = `http://127.0.0.1:${server.port}/v1/credentials`;
      process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE = tokenFile;

      await callIgnoringError(() =>
        LLM.generateText({
          id: 'bedrock-pod-identity',
          model: 'bedrock:claude-haiku-4.5',
          instructions: TEST_INSTRUCTIONS,
          messages: SIMPLE_MESSAGE,
          maxRetries: 0,
        }),
      );

      expect(credentialRequests.length).toBeGreaterThanOrEqual(1);
      expect(credentialRequests[0]!.path).toBe('/v1/credentials');
      expect(credentialRequests[0]!.authorization).toBe(mockAuthToken);

      expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
      const authorization = capturedRequests[0]!.headers.get('authorization') ?? '';
      expect(authorization).toContain('AWS4-HMAC-SHA256');
      expect(authorization).toContain(mockAccessKeyId);
      expect(capturedRequests[0]!.headers.get('x-amz-security-token')).toBe(mockSessionToken);
    } finally {
      server.stop(true);
      rmSync(tokenDir, { recursive: true, force: true });
    }
  });

  it('M6/chain: higher-priority credentials override EKS Pod Identity without hitting the credential endpoint', async () => {
    let credentialHits = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        credentialHits += 1;
        return Response.json({
          AccessKeyId: 'SHOULD_NOT_BE_USED',
          SecretAccessKey: 'should-not-be-used',
          Token: 'should-not-be-used',
          Expiration: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });
      },
    });

    try {
      process.env.AWS_SHARED_CREDENTIALS_FILE = '/nonexistent/aws/credentials';
      process.env.AWS_CONFIG_FILE = '/nonexistent/aws/config';
      const uri = `http://127.0.0.1:${server.port}/v1/credentials`;
      const cases = [
        {
          name: 'AI_BEDROCK_API_KEY',
          setup: () => {
            sysEnvMut.AI_BEDROCK_API_KEY = 'override-api-key';
          },
          assertHeader: (headers: Headers) => expect(headers.get('authorization')).toBe('Bearer override-api-key'),
        },
        {
          name: 'AWS_BEARER_TOKEN_BEDROCK',
          setup: () => {
            delete sysEnvMut.AI_BEDROCK_API_KEY;
            process.env.AWS_BEARER_TOKEN_BEDROCK = 'override-bearer-token';
          },
          assertHeader: (headers: Headers) => expect(headers.get('authorization')).toBe('Bearer override-bearer-token'),
        },
        {
          name: 'static SigV4',
          setup: () => {
            delete sysEnvMut.AI_BEDROCK_API_KEY;
            delete process.env.AWS_BEARER_TOKEN_BEDROCK;
            process.env.AWS_ACCESS_KEY_ID = 'STATICAKIDOVERRIDE';
            process.env.AWS_SECRET_ACCESS_KEY = 'static-secret-override';
          },
          assertHeader: (headers: Headers) => {
            const auth = headers.get('authorization') ?? '';
            expect(auth).toContain('AWS4-HMAC-SHA256');
            expect(auth).toContain('STATICAKIDOVERRIDE');
          },
        },
      ];

      for (const testCase of cases) {
        capturedRequests = [];
        resetLLMClients();
        process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = uri;
        process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN = 'unused-token';
        testCase.setup();

        await callIgnoringError(() =>
          LLM.generateText({
            id: `bedrock-precedence-${testCase.name}`,
            model: 'bedrock:claude-haiku-4.5',
            instructions: TEST_INSTRUCTIONS,
            messages: SIMPLE_MESSAGE,
            maxRetries: 0,
          }),
        );

        expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
        testCase.assertHeader(capturedRequests[0]!.headers);
        expect(credentialHits).toBe(0);
      }
    } finally {
      server.stop(true);
    }
  });

  it('M6/chain: getLLMClientStatus().bedrock.configured reflects credential chain env boundaries', () => {
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    expect(getLLMClientStatus().bedrock.configured).toBe(false);

    const chainCases: ReadonlyArray<readonly [(typeof AWS_ENV_KEYS)[number], string]> = [
      ['AWS_CONTAINER_CREDENTIALS_FULL_URI', 'http://127.0.0.1:80/v1/credentials'],
      ['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', '/v2/credentials/abc'],
      ['AWS_WEB_IDENTITY_TOKEN_FILE', '/var/run/secrets/eks.amazonaws.com/serviceaccount/token'],
    ];

    for (const [key, validValue] of chainCases) {
      process.env[key] = validValue;
      expect(getLLMClientStatus().bedrock.configured).toBe(true);

      process.env[key] = '';
      expect(getLLMClientStatus().bedrock.configured).toBe(false);

      process.env[key] = '   ';
      expect(getLLMClientStatus().bedrock.configured).toBe(false);

      delete process.env[key];
      expect(getLLMClientStatus().bedrock.configured).toBe(false);
    }
  });

  const repoRoot = resolve(import.meta.dir, '../../..');

  interface PeerLogRecord {
    level: string;
    message: string;
    properties: Record<string, unknown>;
    formatted: string;
  }

  interface PeerProbeResult {
    ok: boolean;
    initialized: boolean;
    errorName?: string;
    oopsCode?: string | null;
    errorMessage?: string;
    causeMessage?: string | null;
    causeCode?: string | null;
    causeName?: string | null;
    logs: PeerLogRecord[];
  }

  type PeerFailureMode = 'missing' | 'broken-main' | 'no-root-export' | 'transitive-missing' | 'null-export';
  type PeerStageMode = PeerFailureMode | 'factory-throws';

  function stageTempPeerRepo(
    pkgName: '@ai-sdk/amazon-bedrock' | '@aws-sdk/credential-providers',
    mode: PeerStageMode,
    exportName: string,
    factoryErrorMessage?: string,
  ): string {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'bedrock-peer-'));
    // Copy llm.clients.ts so createRequire(import.meta.url) resolves from tmpRoot/node_modules.
    const clientsDir = join(tmpRoot, 'features/llm/clients');
    mkdirSync(clientsDir, { recursive: true });
    copyFileSync(join(repoRoot, 'features/llm/clients/llm.clients.ts'), join(clientsDir, 'llm.clients.ts'));
    symlinkSync(
      join(repoRoot, 'features/llm/clients/openrouter-strict-tools.middleware.ts'),
      join(clientsDir, 'openrouter-strict-tools.middleware.ts'),
    );
    symlinkSync(join(repoRoot, 'features/llm/clients/vertex.fetch.ts'), join(clientsDir, 'vertex.fetch.ts'));
    symlinkSync(join(repoRoot, 'features/llm/types'), join(tmpRoot, 'features/llm/types'));
    symlinkSync(join(repoRoot, 'env'), join(tmpRoot, 'env'));
    symlinkSync(join(repoRoot, 'nest'), join(tmpRoot, 'nest'));
    symlinkSync(join(repoRoot, 'utils'), join(tmpRoot, 'utils'));
    copyFileSync(join(repoRoot, 'tsconfig.json'), join(tmpRoot, 'tsconfig.json'));
    copyFileSync(join(repoRoot, 'tsconfig.base.json'), join(tmpRoot, 'tsconfig.base.json'));
    copyFileSync(join(repoRoot, 'package.json'), join(tmpRoot, 'package.json'));

    const [scope, pkgLeaf] = pkgName.split('/') as [string, string];
    const tmpNm = join(tmpRoot, 'node_modules');
    mkdirSync(tmpNm, { recursive: true });
    for (const entry of readdirSync(join(repoRoot, 'node_modules'))) {
      if (entry === scope) {
        const tmpScope = join(tmpNm, scope);
        mkdirSync(tmpScope, { recursive: true });
        for (const scoped of readdirSync(join(repoRoot, 'node_modules', scope))) {
          if (scoped === pkgLeaf) continue;
          symlinkSync(join(repoRoot, 'node_modules', scope, scoped), join(tmpScope, scoped));
        }
        continue;
      }
      symlinkSync(join(repoRoot, 'node_modules', entry), join(tmpNm, entry));
    }

    if (mode !== 'missing') {
      const pkgDir = join(tmpNm, scope, pkgLeaf);
      mkdirSync(pkgDir, { recursive: true });
      if (mode === 'broken-main') {
        writeFileSync(
          join(pkgDir, 'package.json'),
          JSON.stringify({ name: pkgName, main: 'does-not-exist.cjs' }),
          'utf8',
        );
      } else if (mode === 'no-root-export') {
        writeFileSync(
          join(pkgDir, 'package.json'),
          JSON.stringify({ name: pkgName, exports: { './sub': './sub.cjs' } }),
          'utf8',
        );
        writeFileSync(join(pkgDir, 'sub.cjs'), 'module.exports = {};\n', 'utf8');
      } else {
        writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: pkgName, main: 'index.cjs' }), 'utf8');
        if (mode === 'transitive-missing') {
          writeFileSync(join(pkgDir, 'index.cjs'), "module.exports = require('./missing-dependency.cjs');\n", 'utf8');
        } else if (mode === 'null-export') {
          writeFileSync(join(pkgDir, 'index.cjs'), `module.exports = { ${exportName}: null };\n`, 'utf8');
        } else {
          const msg = JSON.stringify(factoryErrorMessage ?? 'factory boom');
          writeFileSync(
            join(pkgDir, 'index.cjs'),
            `module.exports = { ${exportName}: () => { throw new Error(${msg}); } };\n`,
            'utf8',
          );
        }
      }
    }
    return tmpRoot;
  }

  function expectStructuredPeerFailureLog(
    result: PeerProbeResult,
    pkg: string,
    expectedMissing: boolean,
    errorKeyword: string,
  ): void {
    expect(typeof result.causeMessage).toBe('string');
    expect(result.causeMessage!.trim().length).toBeGreaterThan(0);
    expect(result.causeMessage!).toContain(errorKeyword);
    expect(result.logs.filter((entry) => entry.message.includes('[bedrock:init]'))).toHaveLength(0);
    const failureLog = result.logs.find((entry) => entry.message.includes('[bedrock:peer-load-failed]'));
    expect(failureLog).toBeDefined();
    expect(failureLog!.level).toBe('error');
    expect(failureLog!.properties.pkg).toBe(pkg);
    expect(failureLog!.properties.missing).toBe(expectedMissing);
    expect(failureLog!.properties.error).toBe(result.causeMessage);
    const parsedFormatted = JSON.parse(failureLog!.formatted) as Record<string, unknown>;
    expect(parsedFormatted.pkg).toBe(pkg);
    expect(parsedFormatted.missing).toBe(expectedMissing);
    expect(parsedFormatted.error).toBe(result.causeMessage);
  }

  async function runPeerProbeInSubprocess(
    rootDir: string,
    envOverrides: Record<string, string>,
  ): Promise<PeerProbeResult> {
    const script = `
      import { configure } from '@logtape/logtape';
      import { APP_NAME } from ${JSON.stringify(join(rootDir, 'utils/src/app-logger.ts'))};
      import { prodFormatter } from ${JSON.stringify(join(rootDir, 'utils/src/log-formatter.ts'))};
      const logs = [];
      await configure({
        reset: true,
        sinks: {
          silent: () => {},
          memory: (record) => {
            logs.push({
              level: record.level,
              message: record.message.map((p) => (typeof p === 'string' ? p : String(p))).join(''),
              properties: record.properties,
              formatted: prodFormatter(record),
            });
          },
        },
        loggers: [
          { category: ['logtape', 'meta'], lowestLevel: 'fatal', sinks: ['silent'] },
          { category: [APP_NAME, 'features', 'LLM', 'clients'], lowestLevel: 'info', sinks: ['memory'] },
        ],
      });
      const { getBedrockProvider, getLLMClientStatus, resetLLMClients } = await import(
        ${JSON.stringify(join(rootDir, 'features/llm/clients/llm.clients.ts'))}
      );
      resetLLMClients();
      try {
        getBedrockProvider();
        console.log('__PROBE__' + JSON.stringify({ ok: true, initialized: getLLMClientStatus().bedrock.initialized, logs }));
      } catch (err) {
        console.log(
          '__PROBE__' +
            JSON.stringify({
              ok: false,
              initialized: getLLMClientStatus().bedrock.initialized,
              errorName: err?.name,
              oopsCode: err?.oopsCode ?? null,
              errorMessage: err?.message,
              causeMessage: err?.cause instanceof Error ? err.cause.message : null,
              causeCode: err?.cause?.code ?? null,
              causeName: err?.cause instanceof Error ? err.cause.name : null,
              logs,
            }),
        );
      }
    `;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: rootDir,
      env: {
        ...process.env,
        PWD: childPwd,
        AI_BEDROCK_API_KEY: '',
        AWS_BEARER_TOKEN_BEDROCK: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: '',
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '',
        AWS_WEB_IDENTITY_TOKEN_FILE: '',
        ...envOverrides,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, `stderr: ${stderr}`).toBe(0);
    const probeLine = stdout.split('\n').find((line) => line.startsWith('__PROBE__'));
    expect(probeLine, `stdout: ${stdout}\nstderr: ${stderr}`).toBeDefined();
    return JSON.parse(probeLine!.slice('__PROBE__'.length)) as PeerProbeResult;
  }

  it('M6/chain: LogTape sink captures exactly one [bedrock:init] on success', async () => {
    const okResult = await runPeerProbeInSubprocess(repoRoot, { AI_BEDROCK_API_KEY: 'probe-api-key' });
    expect(okResult.ok).toBe(true);
    expect(okResult.initialized).toBe(true);
    expect(okResult.logs.filter((entry) => entry.message.includes('[bedrock:init]'))).toHaveLength(1);
  });

  const highPriorityCredentialCases: ReadonlyArray<{ name: string; env: Record<string, string> }> = [
    {
      name: 'api-key',
      env: {
        AI_BEDROCK_API_KEY: 'override-key',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials',
      },
    },
    {
      name: 'bearer-token',
      env: {
        AWS_BEARER_TOKEN_BEDROCK: 'override-bearer-token',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials',
      },
    },
    {
      name: 'static-sigv4',
      env: {
        AWS_ACCESS_KEY_ID: 'OVERRIDEAKID',
        AWS_SECRET_ACCESS_KEY: 'override-secret',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials',
      },
    },
  ];

  for (const testCase of highPriorityCredentialCases) {
    it(`M6/chain: high-priority credential (${testCase.name}) bypasses missing @aws-sdk/credential-providers`, async () => {
      const tmpRoot = stageTempPeerRepo('@aws-sdk/credential-providers', 'missing', 'fromNodeProviderChain');
      try {
        const result = await runPeerProbeInSubprocess(tmpRoot, testCase.env);
        expect(result.ok, testCase.name).toBe(true);
        expect(result.initialized, testCase.name).toBe(true);
        expect(result.logs.filter((entry) => entry.message.includes('[bedrock:init]'))).toHaveLength(1);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  }

  const peerFailureTargets: ReadonlyArray<{
    pkg: '@ai-sdk/amazon-bedrock' | '@aws-sdk/credential-providers';
    exportName: string;
    env: Record<string, string>;
  }> = [
    {
      pkg: '@ai-sdk/amazon-bedrock',
      exportName: 'createAmazonBedrock',
      env: { AI_BEDROCK_API_KEY: 'probe-api-key' },
    },
    {
      pkg: '@aws-sdk/credential-providers',
      exportName: 'fromNodeProviderChain',
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials' },
    },
  ];

  const peerFailureModes: ReadonlyArray<{
    mode: PeerFailureMode;
    expectedMissing: boolean;
    errorKeyword: (pkg: string) => string;
    expectInstallHint: boolean;
    expectedCauseName?: string;
  }> = [
    { mode: 'missing', expectedMissing: true, errorKeyword: (pkg) => pkg, expectInstallHint: true },
    { mode: 'broken-main', expectedMissing: false, errorKeyword: (pkg) => pkg, expectInstallHint: false },
    { mode: 'no-root-export', expectedMissing: false, errorKeyword: (pkg) => pkg, expectInstallHint: false },
    {
      mode: 'transitive-missing',
      expectedMissing: false,
      errorKeyword: () => './missing-dependency.cjs',
      expectInstallHint: false,
    },
    {
      mode: 'null-export',
      expectedMissing: false,
      errorKeyword: () => 'must be a function, got null',
      expectInstallHint: false,
      expectedCauseName: 'TypeError',
    },
  ];

  for (const target of peerFailureTargets) {
    for (const spec of peerFailureModes) {
      it(`M6/chain: optional peer ${target.pkg} classifies filesystem failure mode "${spec.mode}"`, async () => {
        const tmpRoot = stageTempPeerRepo(target.pkg, spec.mode, target.exportName);
        try {
          const result = await runPeerProbeInSubprocess(tmpRoot, target.env);
          const keyword = spec.errorKeyword(target.pkg);
          expect(result.ok, `${target.pkg}/${spec.mode}`).toBe(false);
          expect(result.initialized, `${target.pkg}/${spec.mode}`).toBe(false);
          expect(result.errorName, `${target.pkg}/${spec.mode}`).toBe('Panic');
          expect(result.oopsCode, `${target.pkg}/${spec.mode}`).toBe('GN11');
          if (spec.expectInstallHint) {
            expect(result.errorMessage, `${target.pkg}/${spec.mode}`).toContain(`bun add ${target.pkg}`);
            expect(
              result.causeCode === 'MODULE_NOT_FOUND' ||
                result.causeCode === 'ERR_MODULE_NOT_FOUND' ||
                result.causeName === 'ResolveMessage',
              `${target.pkg}/${spec.mode}`,
            ).toBe(true);
          } else {
            expect(result.errorMessage, `${target.pkg}/${spec.mode}`).toContain(
              `failed to load optional peer "${target.pkg}"`,
            );
            expect(result.errorMessage, `${target.pkg}/${spec.mode}`).not.toContain('bun add');
            expect(typeof result.causeMessage, `${target.pkg}/${spec.mode}`).toBe('string');
            expect(result.causeMessage!, `${target.pkg}/${spec.mode}`).toContain(keyword);
            expect(result.errorMessage, `${target.pkg}/${spec.mode}`).toContain(result.causeMessage!);
          }
          if (spec.expectedCauseName) {
            expect(result.causeName, `${target.pkg}/${spec.mode}`).toBe(spec.expectedCauseName);
          }
          expectStructuredPeerFailureLog(result, target.pkg, spec.expectedMissing, keyword);
        } finally {
          rmSync(tmpRoot, { recursive: true, force: true });
        }
      });
    }
  }

  const peerFactoryErrorCases: ReadonlyArray<{
    pkg: '@ai-sdk/amazon-bedrock' | '@aws-sdk/credential-providers';
    exportName: string;
    env: Record<string, string>;
    boom: string;
  }> = [
    {
      pkg: '@ai-sdk/amazon-bedrock',
      exportName: 'createAmazonBedrock',
      env: { AI_BEDROCK_API_KEY: 'probe-api-key' },
      boom: 'bedrock factory boom',
    },
    {
      pkg: '@aws-sdk/credential-providers',
      exportName: 'fromNodeProviderChain',
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials' },
      boom: 'provider factory boom',
    },
  ];

  for (const c of peerFactoryErrorCases) {
    it(`M6/chain: factory error from optional peer ${c.pkg} emits zero [bedrock:init] logs and leaves initialized=false`, async () => {
      const tmpRoot = stageTempPeerRepo(c.pkg, 'factory-throws', c.exportName, c.boom);
      try {
        const result = await runPeerProbeInSubprocess(tmpRoot, c.env);
        expect(result.ok, c.pkg).toBe(false);
        expect(result.initialized, c.pkg).toBe(false);
        expect(result.errorMessage, c.pkg).toContain(c.boom);
        expect(result.logs.filter((entry) => entry.message.includes('[bedrock:init]'))).toHaveLength(0);
      } finally {
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  }

  it('M6/chain: Phase 1 req.resolve failure preserves exact original cause reference', async () => {
    const script = `
      import { mock } from 'bun:test';
      import * as realMod from 'node:module';
      const realCreateRequire = realMod.createRequire;
      const originalResolveErr = Object.assign(new Error('sentinel-resolve-failure'), { code: 'MODULE_NOT_FOUND' });
      mock.module('node:module', () => ({
        ...realMod,
        createRequire(url) {
          const fakeReq = realCreateRequire(url);
          const origResolve = fakeReq.resolve;
          fakeReq.resolve = Object.assign(
            (id) => {
              if (id === '@aws-sdk/credential-providers') throw originalResolveErr;
              return origResolve(id);
            },
            { paths: () => [] },
          );
          return fakeReq;
        },
      }));
      const { getBedrockProvider, resetLLMClients } = await import(${JSON.stringify(new URL('./llm.clients.ts', import.meta.url).pathname)});
      resetLLMClients();
      try {
        getBedrockProvider();
        process.exit(2);
      } catch (err) {
        console.log(JSON.stringify({
          name: err?.name,
          oopsCode: err?.oopsCode ?? null,
          causeSameRef: err?.cause === originalResolveErr,
          causeMessage: err?.cause instanceof Error ? err.cause.message : null,
        }));
        process.exit(0);
      }
    `;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        PWD: childPwd,
        AI_BEDROCK_API_KEY: '',
        AWS_BEARER_TOKEN_BEDROCK: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, `stderr: ${stderr}`).toBe(0);
    const result = JSON.parse(stdout.trim()) as {
      name?: string;
      oopsCode?: string | null;
      causeSameRef?: boolean;
      causeMessage?: string | null;
    };
    expect(result.name).toBe('Panic');
    expect(result.oopsCode).toBe('GN11');
    expect(result.causeSameRef).toBe(true);
    expect(result.causeMessage).toBe('sentinel-resolve-failure');
  });

  it('M6/chain: non-MODULE_NOT_FOUND load failure preserves exact original cause reference and avoids install hint', async () => {
    const script = `
      import { mock } from 'bun:test';
      const originalError = new SyntaxError('broken peer bundle');
      mock.module('@aws-sdk/credential-providers', () => {
        throw originalError;
      });
      const { getBedrockProvider, resetLLMClients } = await import(${JSON.stringify(new URL('./llm.clients.ts', import.meta.url).pathname)});
      resetLLMClients();
      try {
        getBedrockProvider();
        process.exit(2);
      } catch (err) {
        console.log(JSON.stringify({
          name: err?.name,
          message: err?.message,
          oopsCode: err?.oopsCode ?? null,
          causeSameRef: err?.cause === originalError,
          causeMessage: err?.cause instanceof Error ? err.cause.message : null,
        }));
        process.exit(0);
      }
    `;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        PWD: childPwd,
        AI_BEDROCK_API_KEY: '',
        AWS_BEARER_TOKEN_BEDROCK: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:80/v1/credentials',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, `stderr: ${stderr}`).toBe(0);
    const result = JSON.parse(stdout.trim()) as {
      name?: string;
      message?: string;
      oopsCode?: string | null;
      causeSameRef?: boolean;
      causeMessage?: string | null;
    };
    expect(result.name).toBe('Panic');
    expect(result.oopsCode).toBe('GN11');
    expect(result.message).toContain('failed to load optional peer "@aws-sdk/credential-providers"');
    expect(result.message).toContain('broken peer bundle');
    expect(result.message).not.toContain('bun add');
    expect(result.causeSameRef).toBe(true);
    expect(result.causeMessage).toBe('broken peer bundle');
  });

  it('M6/chain: passes resolved AI_BEDROCK_REGION as clientConfig.region to fromNodeProviderChain for IRSA', async () => {
    const script = `
      import { mock } from 'bun:test';
      let capturedInit = null;
      mock.module('@aws-sdk/credential-providers', () => ({
        fromNodeProviderChain(init) {
          capturedInit = init ?? null;
          return async () => ({
            accessKeyId: 'ASIAIRSATEST',
            secretAccessKey: 'mock-secret',
            sessionToken: 'mock-token',
          });
        },
      }));
      const { SysEnv } = await import(${JSON.stringify(new URL('../../../env/src/index.ts', import.meta.url).pathname)});
      const { getBedrockProvider, resetLLMClients } = await import(${JSON.stringify(new URL('./llm.clients.ts', import.meta.url).pathname)});
      delete SysEnv.AI_BEDROCK_API_KEY;
      SysEnv.AI_BEDROCK_REGION = 'ap-northeast-1';
      resetLLMClients();
      getBedrockProvider();
      console.log(JSON.stringify(capturedInit));
    `;
    const proc = Bun.spawn([process.execPath, '-e', script], {
      cwd: resolve(import.meta.dir, '../../..'),
      env: {
        ...process.env,
        PWD: childPwd,
        AI_BEDROCK_API_KEY: '',
        AWS_BEARER_TOKEN_BEDROCK: '',
        AWS_ACCESS_KEY_ID: '',
        AWS_SECRET_ACCESS_KEY: '',
        AWS_REGION: '',
        AWS_WEB_IDENTITY_TOKEN_FILE: '/var/run/secrets/eks.amazonaws.com/serviceaccount/token',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode, `stderr: ${stderr}`).toBe(0);
    expect(JSON.parse(stdout.trim())).toEqual({ clientConfig: { region: 'ap-northeast-1' } });
  });

  it('M6/S2: SigV4 env credentials alone are accepted and used for signing', async () => {
    delete sysEnvMut.AI_BEDROCK_API_KEY;
    process.env.AWS_ACCESS_KEY_ID = 'test-akid';
    process.env.AWS_SECRET_ACCESS_KEY = 'test-secret';

    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-sigv4',
        model: 'bedrock:claude-haiku-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const authorization = capturedRequests[0]!.headers.get('authorization') ?? '';
    expect(authorization).toContain('AWS4-HMAC-SHA256');
    expect(authorization).toContain('test-akid');
  });

  it('region: AWS_REGION is honored when AI_BEDROCK_REGION is unset', async () => {
    process.env.AWS_REGION = 'us-west-2';

    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-aws-region',
        model: 'bedrock:claude-haiku-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    expect(capturedRequests[0]!.url).toContain('bedrock-runtime.us-west-2');
  });

  it('region: AI_BEDROCK_REGION takes precedence over AWS_REGION', async () => {
    sysEnvMut.AI_BEDROCK_REGION = 'us-east-2';
    process.env.AWS_REGION = 'us-west-2';

    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-region-precedence',
        model: 'bedrock:claude-haiku-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    expect(capturedRequests[0]!.url).toContain('bedrock-runtime.us-east-2');
  });

  it('region: defaults to us-east-1 when nothing is configured', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-region-default',
        model: 'bedrock:claude-haiku-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    expect(capturedRequests[0]!.url).toContain('bedrock-runtime.us-east-1');
  });
});

describe('bedrock request payload', () => {
  it('M11a/S2: serviceTier lands in the Converse payload for tier-capable models', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-service-tier-capable',
        model: 'bedrock:kimi-k2.5?bedrock.serviceTier=flex',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const first = capturedRequests[0]!;
    // 请求经 ApiFetcher.fetch 发出（被本测试捕获即证明 S2）
    expect(first.url).toContain('bedrock-runtime.');
    expect(first.url).toContain('moonshotai.kimi-k2.5');
    expect(first.headers.get('authorization')).toBe('Bearer test-bedrock-key');

    const body = firstJsonBody();
    expect(body.serviceTier).toEqual({ type: 'flex' });
  });

  it('M11b: reasoning budget lands for anthropic models without serviceTier', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-reason-budget',
        model: 'bedrock:claude-sonnet-4.5?reason=low',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    const first = capturedRequests[0]!;
    expect(first.url).toContain('us.anthropic.claude-sonnet-4-5');
    const body = firstJsonBody();
    expect(body.serviceTier).toBeUndefined();
    const additional = body.additionalModelRequestFields as Record<string, unknown>;
    expect(additional.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });

  it('M11c: tier 参数全透传——Claude 请求 flex 也照样下发(用户自由,AWS 侧自行裁决)', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-tier-passthrough',
        model: 'bedrock:claude-sonnet-4.5?bedrock.serviceTier=flex',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    // 库不做家族拦截:支持与否由目标账号/区域决定(LLM.checkBedrockServiceTierSupport 自查)
    const body = firstJsonBody();
    expect(body.serviceTier).toEqual({ type: 'flex' });
  });

  it('M11: thinking=none emits reasoningConfig disabled for anthropic keys', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-no-thinking',
        model: 'bedrock:claude-haiku-4.5',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    const body = firstJsonBody();
    // @ai-sdk/amazon-bedrock >= 5.0.126 将 reasoningConfig.type=disabled 映射为 additionalModelRequestFields.thinking={ type: 'disabled' }
    expect(JSON.stringify(body)).not.toContain('reasoningConfig');
    const additional = body.additionalModelRequestFields as Record<string, unknown>;
    expect(additional.thinking).toEqual({ type: 'disabled' });
    expect(body.serviceTier).toBeUndefined();
  });

  it('adaptive-only model emits thinking.type=adaptive + output_config.effort', async () => {
    // 注册的 12 个 key 均非 adaptive-only（opus-4.7 因账户未开通已移除），
    // 用 registerModel 扩展点注册测试专用 key 覆盖 adaptive 家族 wire shape。
    registerModel('bedrock:test-adaptive-only', {
      provider: 'bedrock',
      modelId: 'us.anthropic.claude-opus-4-8',
      imageInput: true,
    });

    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-adaptive-thinking',
        model: 'bedrock:test-adaptive-only?reason=low' as LLMModelSpec,
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    const body = firstJsonBody();
    const additional = body.additionalModelRequestFields as Record<string, unknown>;
    // Opus 4.7+ 对 enabled+budget_tokens 返回 400，必须是 adaptive + output_config.effort
    expect(additional.thinking).toEqual({ type: 'adaptive' });
    expect(additional.output_config).toEqual({ effort: 'low' });
    expect(JSON.stringify(additional)).not.toContain('budget_tokens');
  });

  it.each([
    ['none', 'low'],
    ['medium', 'medium'],
  ])('claude-sonnet-5.6 reason=%s sends adaptive thinking at effort %s and no temperature', async (reason, effort) => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-sonnet-5-6',
        model: `bedrock:claude-sonnet-5.6?reason=${reason}` as LLMModelSpec,
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        temperature: 0.7,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests[0]?.url).toContain('us.anthropic.claude-sonnet-5-6');
    const body = firstJsonBody();
    // The whole field, so a change in what the SDK adds is seen. block_binding and its beta come from
    // @ai-sdk/amazon-bedrock's capability entry for this model, not from this library.
    expect(body.additionalModelRequestFields).toEqual({
      anthropic_beta: ['thinking-binding-controls-2026-08-01'],
      thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
      output_config: { effort },
    });
    expect(JSON.stringify(body)).not.toContain('budget_tokens');
    expect(JSON.stringify(body)).not.toContain('temperature');
  });

  it('M12: reasoningRequired model with reason=none never receives disable options', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-reasoning-required',
        model: 'bedrock:kimi-k2-thinking?reason=none',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    expect(capturedRequests[0]!.url).toContain('moonshot.kimi-k2-thinking');
    const body = firstJsonBody();
    expect(JSON.stringify(body)).not.toContain('reasoningConfig');
    expect(JSON.stringify(body)).not.toContain('thinking');
  });

  it('N1: prepareStep.llm.model routes step request to bedrock with step thinking', async () => {
    await callIgnoringError(() =>
      LLM.generateText({
        id: 'bedrock-prepare-step',
        model: 'openrouter:grok-4.3',
        instructions: TEST_INSTRUCTIONS,
        messages: SIMPLE_MESSAGE,
        maxRetries: 0,
        ai: {
          prepareStep: () => ({
            llm: { model: 'bedrock:claude-haiku-4.5?reason=low' },
          }),
        },
      }),
    );

    expect(capturedRequests.length).toBeGreaterThanOrEqual(1);
    const first = capturedRequests[0]!;
    expect(first.url).toContain('bedrock-runtime.');
    expect(first.url).toContain('us.anthropic.claude-haiku-4-5');
    const body = firstJsonBody();
    const additional = body.additionalModelRequestFields as Record<string, unknown>;
    expect(additional.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });
});
