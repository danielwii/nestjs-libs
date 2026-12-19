import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'bun:test';

function withLintWorkspace(run: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'libs-lint-'));
  try {
    for (const file of ['package.json', 'node_modules', 'oxlint.config.ts', 'lint-exceptions.mjs']) {
      symlinkSync(join(import.meta.dir, '..', file), join(cwd, file));
    }
    run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it('enforces type-aware rules and retired exceptions through the lint script', () => {
  withLintWorkspace((cwd) => {
    writeFileSync(
      join(cwd, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, target: 'esnext', types: [] },
        files: ['probe.ts'],
      }),
    );
    writeFileSync(
      join(cwd, 'probe.ts'),
      `
      import './old/business.exception/deep';
      export { FatalException as Old } from '@/common/exceptions';
      export const BusinessErrorCode: any = 0;
      Promise.resolve();
    `,
    );
    const result = Bun.spawnSync([process.execPath, 'run', 'lint', '--format', 'json', 'probe.ts'], { cwd });
    const { diagnostics } = JSON.parse(result.stdout.toString()) as {
      diagnostics: { code: string; severity: string }[];
    };
    expect(result.exitCode).toBe(1);
    expect(
      diagnostics
        .filter((d) => d.severity === 'error')
        .map((d) => d.code)
        .sort(),
    ).toEqual([
      'eslint(no-restricted-imports)',
      'eslint(no-restricted-imports)',
      'libs(no-retired-exceptions)',
      'libs(no-retired-exceptions)',
      'typescript(no-explicit-any)',
      'typescript(no-floating-promises)',
    ]);
  });
});

it('keeps required and optional Nest injections working after lint:fix', () => {
  withLintWorkspace((cwd) => {
    for (const path of ['tsconfig.json', 'nest/src/health', 'nest/src/grpc', 'nest/src/boot/shutdown-state.ts']) {
      cpSync(join(import.meta.dir, '..', path), join(cwd, path), { recursive: true });
    }
    symlinkSync(join(import.meta.dir, '..', 'utils'), join(cwd, 'utils'));
    const fix = Bun.spawnSync([process.execPath, 'run', 'lint:fix', 'nest/src/health', 'nest/src/grpc'], { cwd });
    expect(fix.exitCode, fix.stdout.toString() + fix.stderr.toString()).toBe(0);

    writeFileSync(
      join(cwd, 'boot.ts'),
      `
      import { strict as assert } from 'node:assert';
      import { Module } from '@nestjs/common';
      import { NestFactory } from '@nestjs/core';
      import { HealthModule } from './nest/src/health/health.module';
      import { HealthRegistry } from './nest/src/health/health-registry';
      import { GrpcClientModule } from './nest/src/grpc/grpc-client.module';

      @Module({ imports: [HealthModule, GrpcClientModule.register({
        token: 'TEST', name: 'test', address: () => 'localhost:1',
        clientFactory: () => ({}), healthCheckFactory: () => async () => true,
      })] })
      class App {}
      const app = await NestFactory.createApplicationContext(App, { abortOnError: false, logger: false });
      try {
        const indicators = app.get(HealthRegistry).getByType('topology');
        assert.equal(indicators.length, 1);
        assert.equal((await indicators[0].check()).name, 'grpc:test');
      } finally {
        await app.close();
      }
    `,
    );
    const boot = Bun.spawnSync([process.execPath, 'boot.ts'], { cwd });
    expect(boot.exitCode, boot.stderr.toString()).toBe(0);
  });
});
