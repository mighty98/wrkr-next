// Release prep. thewrkr is now one self-contained package: the config, review and security engines
// are folded in and resolved through the "imports" map (#config, #review, #security), so there are
// no @thewrkr/config|review|security file: dependencies left to switch to registry versions. The only
// separate packages are the optional @thewrkr/security-<platform> binaries, pinned to their registry
// version already. This step is kept so `npm run` chains that reference it do not break, and it still
// refuses any stray file:/link: dependency that would make a publish non-self-contained.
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
    const m = /^(file|link):(.+)$/.exec(spec);
    if (!m) continue;
    let version = null;
    try { version = JSON.parse(readFileSync(join(root, m[2], 'package.json'), 'utf8')).version; } catch { /* not a package dir */ }
    if (!version) { problems.push(`${name} is "${spec}" but has no resolvable version; a published package cannot depend on a local path`); continue; }
    changes.push(`${field}.${name}: ${spec} -> ^${version}`);
    pkg[field][name] = `^${version}`;
  }
}
for (const c of changes) console.log(`release-prep: ${c}`);
for (const p of problems) console.error(`release-prep: ${p}`);
if (problems.length) process.exit(1);
if (process.argv.includes('--write') && changes.length) { writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`); console.log('release-prep: package.json written'); }
else if (!changes.length) console.log('release-prep: nothing to switch (thewrkr is one self-contained package)');
