// The release smoke: what a stranger does, with the packages as they would ship. Packs the CLI and its three
// sub-packages, installs the tarballs into an empty folder, then runs `thewrkr --help` and `wrkr check` on a
// small sample repository. Exit 1 when the install is broken (a missing file, a dependency that is a dangling link).
//   node infra/tarball-smoke.mjs
// (Until the sub-packages are published, the root tarball's @thewrkr/* dependencies are pointed at the packed
// tarballs with npm "overrides", which is also what the registry versions will resolve to.)
import { execFileSync, spawnSync } from 'node:child_process';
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

const tgz = {};
const tarDir = join(work, 'tarballs');
mkdirSync(tarDir);
for (const [name, dir] of [['@thewrkr/config', 'packages/config'], ['@thewrkr/review', 'packages/review'], ['@thewrkr/security', 'packages/security'], ['thewrkr', '.']]) {
  const r = run(npm, ['pack', '--ignore-scripts', '--json', '--pack-destination', tarDir], { cwd: join(root, dir) });
  if (r.status !== 0) die(`npm pack of ${name} failed`, r.stderr || r.stdout);
  tgz[name] = join(tarDir, JSON.parse(r.stdout)[0].filename);
  if (!existsSync(tgz[name])) die(`the tarball of ${name} is not where npm said`, tgz[name]);
}
say(`packed ${Object.keys(tgz).length} tarballs`);

const proj = join(work, 'proj');
mkdirSync(proj);
const fileUrl = (p) => `file:${p.replace(/\\/g, '/')}`;
writeFileSync(join(proj, 'package.json'), JSON.stringify({
  name: 'smoke', version: '1.0.0', private: true,
  dependencies: { thewrkr: fileUrl(tgz.thewrkr) },
  overrides: { '@thewrkr/config': fileUrl(tgz['@thewrkr/config']), '@thewrkr/review': fileUrl(tgz['@thewrkr/review']), '@thewrkr/security': fileUrl(tgz['@thewrkr/security']) },
}, null, 1));
const inst = run(npm, ['install', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: proj });
if (inst.status !== 0) die('npm install of the tarballs failed', inst.stderr || inst.stdout);
for (const name of ['@thewrkr/config', '@thewrkr/review', '@thewrkr/security']) {
  if (!existsSync(join(proj, 'node_modules', ...name.split('/'), 'package.json'))) die(`${name} is not installed (a dangling link?)`);
}
say('installed');

const pkg = JSON.parse(readFileSync(join(proj, 'node_modules', 'thewrkr', 'package.json'), 'utf8'));
const entry = join(proj, 'node_modules', 'thewrkr', typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.thewrkr ?? Object.values(pkg.bin)[0]);
const env = { ...process.env, HOME: work, USERPROFILE: work, APPDATA: work, CI: '', WRKR_CLOUD: '' };
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'WRKR_API_KEY', 'WRKR_AI_URL']) delete env[k];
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
if (/ERR_MODULE_NOT_FOUND|Cannot find package|MODULE_NOT_FOUND/.test(text)) die('wrkr check crashed on a missing module', text);
if (![0, 1, 2].includes(check.status)) die(`wrkr check exited ${check.status}`, text);
if (/Nothing found\./.test(check.stdout) && /skipped|not run/i.test(text)) die('wrkr check said "Nothing found." although a check did not run', text);
say(`wrkr check ran (exit ${check.status}): ${check.stdout.split('\n').filter(Boolean).slice(0, 3).join(' | ')}`);
try { rmSync(work, { recursive: true, force: true }); } catch { /* the OS cleans temp */ }
say('ok');
