import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it } from 'bun:test';

it('enforces type-aware rules and retired exceptions through the lint script', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'libs-lint-'));
  try {
    for (const file of ['package.json', 'node_modules', 'oxlint.config.ts', 'lint-exceptions.mjs']) {
      symlinkSync(join(import.meta.dir, '..', file), join(cwd, file));
    }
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
