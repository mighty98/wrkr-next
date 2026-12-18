// Release step 1: the root package depends on @thewrkr/config, review and security by `file:` in this repository.
// A published package cannot: switch them to their registry versions (read from the packages themselves, so the
// versions cannot drift). Publish the sub-packages first. Run with --write to edit package.json; without it, only
// says what would change.
//   node infra/release-prep.mjs [--write]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgFile = join(root, 'package.json');
const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
const changes = [];
const problems = [];
for (const field of ['dependencies', 'optionalDependencies']) {
  for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
    const m = /^file:(.+)$/.exec(spec);
    if (!m) continue;
    const dep = JSON.parse(readFileSync(join(root, m[1], 'package.json'), 'utf8'));
    if (dep.name !== name) { problems.push(`${name} points at ${m[1]}, which is ${dep.name}`); continue; }
    changes.push(`${field}.${name}: ${spec} -> ^${dep.version}`);
    pkg[field][name] = `^${dep.version}`;
  }
}
// One version for everything that ships together.
const versions = new Map([[pkg.name, pkg.version]]);
for (const p of ['packages/config', 'packages/review', 'packages/security']) { const j = JSON.parse(readFileSync(join(root, p, 'package.json'), 'utf8')); versions.set(j.name, j.version); }
if (new Set(versions.values()).size > 1) problems.push(`versions differ: ${[...versions].map(([n, v]) => `${n} ${v}`).join(', ')} (ship them as one version)`);
for (const c of changes) console.log(`release-prep: ${c}`);
for (const p of problems) console.error(`release-prep: ${p}`);
if (problems.length) process.exit(1);
if (process.argv.includes('--write') && changes.length) { writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`); console.log('release-prep: package.json written (publish @thewrkr/config, review, security and its platform packages first)'); }
else if (!changes.length) console.log('release-prep: nothing to switch');
