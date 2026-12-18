// Every relative import in the npm package must itself be in the package: a file left out of
// package.json "files" works in a checkout and crashes after `npx thewrkr`. Run before publishing:
//   node infra/pack-check.mjs        (exit 1 and the missing files when something is left out)
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

const root = join(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: process.platform === 'win32' });
const files = new Set(JSON.parse(out)[0].files.map((f) => f.path.replace(/\\/g, '/')));
const IMPORT = /(?:^|[\s;(])(?:import|export)\s[^'"`;]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|^\s*import\s*['"](\.{1,2}\/[^'"]+)['"]/gm;
// A published package cannot depend on a folder of this repository: the install "succeeds" and leaves dangling links.
const pkgJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const fileDeps = Object.entries({ ...pkgJson.dependencies, ...pkgJson.optionalDependencies }).filter(([, v]) => /^(file|link):/.test(v));
if (fileDeps.length) {
  const msg = `pack-check: ${fileDeps.map(([n, v]) => `${n} is "${v}"`).join(', ')}: run node infra/release-prep.mjs --write after publishing the sub-packages (the install smoke, node infra/tarball-smoke.mjs, packs them together)`;
  if (process.env.WRKR_PACK_ALLOW_FILE === '1') console.warn(`warning: ${msg}`); else { console.error(msg); process.exit(1); }
}
const missing = new Map();
for (const f of files) {
  if (!/\.(m?js|cjs)$/.test(f)) continue;
  const text = readFileSync(join(root, f), 'utf8');
  for (const m of text.matchAll(IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3];
    const target = posix.normalize(posix.join(posix.dirname(f), spec));
    if (files.has(target)) continue;
    if (!existsSync(join(root, target))) continue; // optional or generated at run time
    if (!missing.has(target)) missing.set(target, f);
  }
}
if (missing.size) {
  console.error(`pack-check: ${missing.size} imported file(s) are not in the package (add them to "files" in package.json):`);
  for (const [t, from] of missing) console.error(`  ${t}   (imported by ${from})`);
  process.exit(1);
}
console.log(`pack-check: ${files.size} files; every relative import is packed`);
