// The release smoke: what a stranger does, with thewrkr as it would ship. Packs the one package,
// installs the tarball into an empty folder, then runs `thewrkr --help` and `wrkr check` on a
// small sample repository. Exit 1 when the install is broken (a missing file, an unresolved import).
//   node infra/tarball-smoke.mjs
// thewrkr is one self-contained package: the config, review and security engines are folded in
// (resolved through the "imports" map), so there are no @thewrkr/config|review|security tarballs to
// stitch together. The prebuilt security binaries stay as optional platform packages and are not
// needed for this smoke (installed with --omit=optional); wrkr check tolerates their absence.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';
const npm = win ? 'npm.cmd' : 'npm';
const work = mkdtempSync(join(tmpdir(), 'wrkr-tarball-smoke-'));
const say = (s) => console.log(`tarball-smoke: ${s}`);
const die = (s, detail) => { console.error(`tarball-smoke: FAILED: ${s}${detail ? `\n${String(detail).slice(0, 1500)}` : ''}`); try { rmSync(work, { recursive: true, force: true }); } catch { /* ignore */ } process.exit(1); };
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', shell: win && cmd === npm, windowsHide: true, ...opts });

const tarDir = join(work, 'tarballs');
mkdirSync(tarDir);
const packed = run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', tarDir], { cwd: root });
if (packed.status !== 0) die('npm pack of thewrkr failed', packed.stderr || packed.stdout);
const tgz = join(tarDir, JSON.parse(packed.stdout)[0].filename);
if (!existsSync(tgz)) die('the tarball of thewrkr is not where npm said', tgz);
say('packed thewrkr (one tarball)');

const proj = join(work, 'proj');
mkdirSync(proj);
const fileUrl = (p) => `file:${p.replace(/\\/g, '/')}`;
writeFileSync(join(proj, 'package.json'), JSON.stringify({
  name: 'smoke', version: '1.0.0', private: true,
  dependencies: { thewrkr: fileUrl(tgz) },
}, null, 1));
const inst = run(npm, ['install', '--ignore-scripts', '--omit=optional', '--no-audit', '--no-fund'], { cwd: proj });
if (inst.status !== 0) die('npm install of the tarball failed', inst.stderr || inst.stdout);
const mod = join(proj, 'node_modules', 'thewrkr');
if (!existsSync(join(mod, 'package.json'))) die('thewrkr is not installed');
// The folded engines must ship inside the one package (no @thewrkr/config|review|security on the registry).
for (const f of ['engine/config/index.js', 'engine/config/report.js', 'engine/review/src/index.js', 'engine/review/bin/wrkr-review.js', 'engine/security/lib/index.mjs', 'engine/security/bin/thewrkr-security.mjs']) {
  if (!existsSync(join(mod, ...f.split('/')))) die(`thewrkr is missing ${f} (the folded engine did not ship: check the "files" whitelist)`);
}
say('installed; the config, review and security engines are present in the one package');

const pkg = JSON.parse(readFileSync(join(mod, 'package.json'), 'utf8'));
const entry = join(mod, typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.thewrkr ?? Object.values(pkg.bin)[0]);
const env = { ...process.env, HOME: work, USERPROFILE: work, APPDATA: work, CI: '' };
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'WRKR_AI_URL']) delete env[k];
const help = run(process.execPath, [entry, '--help'], { cwd: proj, env });
if (help.status !== 0 || !/wrkr check/.test(help.stdout)) die('thewrkr --help does not work after install', help.stderr || help.stdout);
say('thewrkr --help works');

const sample = join(work, 'sample');
mkdirSync(sample);
const g = (...a) => run('git', a, { cwd: sample });
g('init', '-q', '-b', 'main'); g('config', 'user.email', 'a@b.c'); g('config', 'user.name', 'smoke');
writeFileSync(join(sample, 'package.json'), '{"name":"sample","version":"1.0.0"}\n');
g('add', '.'); g('commit', '-qm', 'init'); g('checkout', '-q', '-b', 'feature');
writeFileSync(join(sample, 'app.js'), 'export const add = (a, b) => a + b;\n');
g('add', '.'); g('commit', '-qm', 'add');
const check = run(process.execPath, [entry, 'check', '--checks', 'review,security', '--ai', 'none'], { cwd: sample, env });
const text = `${check.stdout}\n${check.stderr}`;
if (/ERR_MODULE_NOT_FOUND|Cannot find package|MODULE_NOT_FOUND|ERR_PACKAGE_IMPORT_NOT_DEFINED/.test(text)) die('wrkr check crashed on a missing module or import', text);
if (![0, 1, 2].includes(check.status)) die(`wrkr check exited ${check.status}`, text);
if (/Nothing found\./.test(check.stdout) && /skipped|not run/i.test(text)) die('wrkr check said "Nothing found." although a check did not run', text);
say(`wrkr check ran (exit ${check.status}): ${check.stdout.split('\n').filter(Boolean).slice(0, 3).join(' | ')}`);
try { rmSync(work, { recursive: true, force: true }); } catch { /* the OS cleans temp */ }
say('ok');
