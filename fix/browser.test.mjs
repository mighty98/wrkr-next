// The browser resolver (engine/browser.js) on a fake cache and a fake
// project, with a fake installer (no download, no browser):
//   node fix/browser.test.mjs
// Order: the exact build; a compatible (newer) installed one; the system
// Chrome/Edge; an install (auto only, once per revision, its outcome kept);
// none, said as "not run (no browser: ...)".
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveBrowser, playwrightOf, browsersDir } from '../engine/browser.js';

// A project whose playwright (1.55.1) wants chromium_headless_shell-1193.
const project = mkdtempSync(join(tmpdir(), 'wrkr-br-app-'));
writeFileSync(join(project, 'package.json'), '{"name":"app"}');
const core = join(project, 'node_modules', 'playwright-core');
mkdirSync(core, { recursive: true });
writeFileSync(join(core, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.55.1', main: 'index.js' }));
writeFileSync(join(core, 'index.js'), '');
writeFileSync(join(core, 'browsers.json'), JSON.stringify({ browsers: [{ name: 'chromium', revision: '1193' }, { name: 'chromium-headless-shell', revision: '1193' }, { name: 'firefox', revision: '1490' }] }));

const cacheWith = (...builds) => {
  const c = mkdtempSync(join(tmpdir(), 'wrkr-br-cache-'));
  for (const [name, done = true] of builds.map((b) => [].concat(b))) build(c, name, done);
  return c;
};
function build(c, name, done = true) {
  const d = join(c, name, name.startsWith('chromium_headless') ? 'chrome-headless-shell-win64' : 'chrome-win');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, name.startsWith('chromium_headless') ? 'chrome-headless-shell.exe' : 'chrome.exe'), '');
  if (done) writeFileSync(join(c, name, 'INSTALLATION_COMPLETE'), '');
}
const noSystem = [];
const chrome = [{ channel: 'chrome', path: 'C:/Program Files/Google/Chrome/Application/chrome.exe' }];
const neverInstall = () => { throw new Error('no install expected'); };
const r = (cache, more = {}) => resolveBrowser({ projectDir: project, cache, system: noSystem, installer: neverInstall, fresh: true, env: {}, ...more });

let n = 0;
const test = (name, fn) => { try { fn(); n++; } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };

test('the project\'s own playwright is read', () => {
  const pw = playwrightOf(project);
  assert.equal(pw.version, '1.55.1');
  assert.equal(browsersDir({ env: { WRKR_BROWSERS_DIR: 'X:/b', PLAYWRIGHT_BROWSERS_PATH: 'Y:/c' } }), 'X:/b');
  assert.equal(browsersDir({ env: { PLAYWRIGHT_BROWSERS_PATH: '0' }, core: pw.core }), join(pw.core, '.local-browsers'));
});

test('exact: the revision the playwright was made for, reused', () => {
  const b = r(cacheWith('chromium_headless_shell-1193', 'chromium_headless_shell-1248'));
  assert.equal(b.ok, true);
  assert.equal(b.browser, 'chromium_headless_shell-1193');
  assert.equal(b.how, 'reused');
  assert.match(b.launch.executablePath, /chromium_headless_shell-1193\/chrome-headless-shell-win64\/chrome-headless-shell\.exe$/);
});

test('compatible: the closest newer build, same kind first; an older or unfinished one is not', () => {
  const b = r(cacheWith('chromium_headless_shell-1100', ['chromium_headless_shell-1200', false], 'chromium-1210', 'chromium_headless_shell-1248', 'chromium_headless_shell-1234'));
  assert.equal(b.browser, 'chromium_headless_shell-1234');
  assert.equal(b.how, 'fallback');
  assert.match(b.label, /playwright 1\.55\.1 wants chromium_headless_shell-1193/);
  assert.equal(r(cacheWith('chromium_headless_shell-1100', 'chromium-1210')).browser, 'chromium-1210', 'the other chromium kind when the same kind has none newer');
});

test('system: Chrome or Edge by channel when no build fits', () => {
  const b = r(cacheWith('chromium_headless_shell-1100'), { system: chrome });
  assert.deepEqual(b.launch, { channel: 'chrome' });
  assert.equal(b.how, 'fallback');
  assert.match(b.label, /system Chrome/);
});

test('install: auto installs the one browser once, into the cache, and keeps the outcome', () => {
  const cache = cacheWith();
  let calls = 0;
  const installer = ({ need, cache: into, pw }) => { calls++; assert.equal(need.name, 'chromium-headless-shell'); assert.equal(pw.version, '1.55.1'); build(into, `${need.dir}-${need.revision}`); };
  const b = r(cache, { installer, install: 'auto' });
  assert.equal(b.how, 'installed');
  assert.equal(b.browser, 'chromium_headless_shell-1193');
  assert.equal(calls, 1);
  assert.equal(JSON.parse(readFileSync(join(cache, '.wrkr-install-chromium_headless_shell-1193.json'), 'utf8')).ok, true);
  assert.ok(!existsSync(join(cache, '.wrkr-install-chromium_headless_shell-1193.lock')), 'the lock released');
  assert.equal(r(cache, { installer, install: 'auto' }).how, 'reused', 'then reused, not installed again');
  assert.equal(calls, 1);
});

test('install: a failure is kept and not tried again', () => {
  const cache = cacheWith();
  let calls = 0;
  const installer = () => { calls++; throw Object.assign(new Error('x'), { stderr: 'Download failed: 403' }); };
  const b = r(cache, { installer, install: 'auto' });
  assert.equal(b.ok, false);
  assert.match(b.label, /^not run \(no browser: install of chromium_headless_shell-1193 failed: Download failed: 403\)$/);
  assert.equal(r(cache, { installer, install: 'auto' }).ok, false);
  assert.equal(calls, 1);
});

test('install: a run waits for another run\'s install of the same revision', () => {
  const cache = cacheWith();
  mkdirSync(join(cache, '.wrkr-install-chromium_headless_shell-1193.lock'));
  const b = r(cache, { installer: neverInstall, install: 'auto', timeout: 3000 });
  assert.equal(b.ok, false);
  assert.match(b.reason, /another install of chromium_headless_shell-1193 held the lock/);
});

test('none: reuse-only and off never install, and say why', () => {
  for (const mode of ['reuse-only', 'off']) {
    const b = r(cacheWith('chromium_headless_shell-1100'), { install: mode });
    assert.equal(b.ok, false);
    assert.match(b.label, new RegExp(`^not run \\(no browser: chromium_headless_shell-1193 is not installed.*WRKR_BROWSER_INSTALL=${mode}\\)$`));
  }
  assert.match(r(cacheWith(), { env: { WRKR_BROWSER_INSTALL: 'reuse-only' }, install: null }).label, /reuse-only/, 'read from the environment');
  assert.match(resolveBrowser({ projectDir: tmpdir(), fresh: true }).label, /no playwright installed in the project/);
});

console.log(`${n} browser resolver tests passed${process.exitCode ? ' (some failed)' : ''}`);
