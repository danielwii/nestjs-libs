import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

const OWNED = 'src/generic/demo/demo.service.ts';

describe('check-modx-files', () => {
  let project: string;
  beforeEach(async () => {
    project = await mkdtemp(join(tmpdir(), 'modx-files-'));
    await cp(join(import.meta.dir, 'fixtures/modx-project'), project, { recursive: true });
  });
  afterEach(() => rm(project, { recursive: true }));

  const check = () => {
    const run = Bun.spawnSync(['bun', join(import.meta.dir, 'check-modx-files.ts')], { cwd: project });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
  };

  it('passes an untouched project and names an addon without hashes, leaving modx.json alone', async () => {
    const before = await readFile(join(project, 'modx.json'), 'utf8');
    const { code, out } = check();
    expect(code).toBe(0);
    expect(out).toContain('modx files ok: 1 checked');
    expect(out).toContain('unprotected: old-addon@0.4.6');
    expect(await readFile(join(project, 'modx.json'), 'utf8')).toBe(before);
  });

  it('fails when an addon file is edited, and passes again once it is restored', async () => {
    const original = await readFile(join(project, OWNED), 'utf8');
    await writeFile(join(project, OWNED), `${original}// quick fix\n`);
    const edited = check();
    expect(edited.code).toBe(1);
    expect(edited.err).toContain(`edited: ${OWNED} (demo@1.2.0)`);
    expect(edited.err).toContain('Change the addon in danielwii/modx');

    await writeFile(join(project, OWNED), original);
    expect(check().code).toBe(0);
  });

  it('fails when an addon file is deleted', async () => {
    await rm(join(project, OWNED));
    const { code, err } = check();
    expect(code).toBe(1);
    expect(err).toContain(`deleted: ${OWNED} (demo@1.2.0)`);
  });

  it('lets the product change a file it owns', async () => {
    await writeFile(join(project, 'src/generic/demo/messages.ts'), 'export const messages = [];\n');
    expect(check().code).toBe(0);
  });

  it('fails instead of passing silently when there is no modx.json', async () => {
    await rm(join(project, 'modx.json'));
    expect(check().code).not.toBe(0);
  });
});
