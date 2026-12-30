import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll } from 'bun:test';

/**
 * An empty directory to pass as `PWD` to a process spawned by a spec.
 *
 * `@app/env` resolves `.env*` against `process.env.PWD`, not against the working directory, and a child inherits the
 * parent's `PWD` even when `cwd` is set. Without this, running the specs from a consumer repository loads that
 * repository's `.env*` in the child. Call it at the top level of a spec file; the directory is removed after the file.
 */
export function isolatedPwd(): string {
  const directory = mkdtempSync(join(tmpdir(), 'libs-test-pwd-'));
  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}
