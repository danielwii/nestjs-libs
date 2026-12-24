/**
 * Fails when a file that a modx addon owns was edited or deleted in the product.
 *
 * Why: `modx add` copies files. A fix made in one copy never reaches the others, and the copies drift apart. Change the
 * addon in modx and upgrade it instead.
 *
 * It lives in libs, not in the addon, so that it is not one of the files it guards. `modx` writes the hashes
 * (`installed.<addon>.fileHashes` in `modx.json`); this script only reads them.
 *
 * Covered: files listed in `fileHashes`. Not covered: files the product owns or another addon patches (modx does not
 * list them), addons installed before hashes existed (reported as unprotected, never recorded here), and someone who
 * edits the file and its hash together.
 *
 * Usage, from the root of the product: bun libs/scripts/check-modx-files.ts
 */
import { join } from 'node:path';

import { z } from 'zod';

const ModxFilesSchema = z.object({
  installed: z.record(
    z.string(),
    z.object({ version: z.string(), fileHashes: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)).optional() }),
  ),
});

const root = process.argv[2] ?? process.cwd();
const config = ModxFilesSchema.parse(await Bun.file(join(root, 'modx.json')).json());

let checked = 0;
const problems: string[] = [];
for (const [addon, { version, fileHashes }] of Object.entries(config.installed)) {
  if (!fileHashes) {
    console.log(
      `unprotected: ${addon}@${version} was installed without file hashes; reinstall it to protect its files`,
    );
    continue;
  }
  for (const [path, expected] of Object.entries(fileHashes)) {
    checked += 1;
    const file = Bun.file(join(root, path));
    if (!(await file.exists())) problems.push(`deleted: ${path} (${addon}@${version})`);
    else if (new Bun.CryptoHasher('sha256').update(await file.bytes()).digest('hex') !== expected)
      problems.push(`edited: ${path} (${addon}@${version})`);
  }
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  console.error('These files belong to a modx addon. Change the addon in danielwii/modx, then upgrade it here.');
  process.exit(1);
}
console.log(`modx files ok: ${checked} checked`);
