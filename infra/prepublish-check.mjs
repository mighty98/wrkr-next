// Run by `npm publish` (prepublishOnly). Refuses a publish that would ship something broken:
// a README placeholder, or a dependency on a local file. thewrkr is one self-contained package
// (the config, review and security engines are folded in and resolved through the "imports" map),
// so it must carry no file:/link: dependency; the optional @thewrkr/security-<platform> binary
// packages are pinned to their registry version, not a local path.
// `npm publish --dry-run` only warns, so the package contents can be checked any time.
// It also packs the package (dry run) and follows every import from the entry points: a file a
// command loads that is not in the tarball, or a package imported but not declared, stops the
// publish (infra/pack-closure.mjs). thewrkr@1.0.0 shipped without cli/verify/drivers/.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { packClosure } from './pack-closure.mjs';

const dry = process.env.npm_config_dry_run === 'true';
const problems = [];
if (/(^|[^$]){{/.test(readFileSync('README.md', 'utf8'))) problems.push('README.md still has a {{placeholder}}: fill it before publishing');
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
for (const [name, spec] of Object.entries({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
  if (/^(file|link):/.test(spec)) problems.push(`${name} is "${spec}": publish it, then depend on its registry version`);
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pack = JSON.parse(execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { encoding: 'utf8', shell: process.platform === 'win32', maxBuffer: 64 * 1024 * 1024 }))[0];
const closure = packClosure({ root: process.cwd(), pkg, packed: new Set(pack.files.map((f) => f.path)) });
for (const m of closure.missing) problems.push(`${m.file} is loaded (by ${m.from}) but not in the package: add it to "files"`);
for (const u of closure.undeclared) problems.push(`${u.name} is imported (by ${u.from}) but not declared in dependencies`);
for (const u of closure.unresolved) problems.push(`${u.spec} (in ${u.from}) does not resolve to a file`);
for (const c of closure.computed) problems.push(`${c.from} imports a path worked out at run time (import(${c.spec}...)): name the file literally, or add it to COMPUTED_OK in infra/pack-closure.mjs with why`);
if (!problems.length) console.log(`prepublish-check: ${closure.reached.length} files reached from the entry points, all in the package (${pack.files.length} packed)`);
for (const p of problems) console.error(`${dry ? 'warning' : 'error'}: ${p}`);
if (problems.length && !dry) process.exit(1);
