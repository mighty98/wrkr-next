// The browser a run launches, resolved the same way wherever it runs (the
// laptop, a deploy image, a cloud runner): for the engine and the fix agent
// (our own playwright) and for an app's own end-to-end tests (that app's
// playwright).
//
// 1. Need: the exact build the playwright in question was made for, read
//    from its browsers.json (chromium-headless-shell, else chromium).
// 2. Reuse, in order: that exact revision in the browser cache
//    (WRKR_BROWSERS_DIR, else PLAYWRIGHT_BROWSERS_PATH, else the
//    ms-playwright cache); a compatible installed revision (a newer build of
//    either chromium kind: a playwright drives later builds than its own, not
//    earlier ones); the system Chrome or Edge (a channel). Anything but the
//    exact build is recorded as a fallback: results can differ.
// 3. Install when nothing fits and WRKR_BROWSER_INSTALL=auto (the default;
//    reuse-only and off never install): that playwright's own installer for
//    that one browser into the shared cache, once per revision, under a lock
//    (concurrent runs wait for it) with a timeout. The outcome is kept in the
//    cache, so a failed install is not tried again.
// 4. Report: every resolution says which browser and revision, and how
//    (reused, fallback, installed); none says "not run (no browser: ...)".
// Resolution reads the disk only (and runs an install at most), so it is
// synchronous and remembered per playwright and cache.
import { existsSync, readFileSync, readdirSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OWN = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL_TIMEOUT = 10 * 60_000;

// The browser cache: WRKR_BROWSERS_DIR, PLAYWRIGHT_BROWSERS_PATH (0: the
// playwright package's own .local-browsers), else playwright's default.
export function browsersDir({ env = process.env, core = null } = {}) {
  const set = env.WRKR_BROWSERS_DIR || env.PLAYWRIGHT_BROWSERS_PATH;
  if (set === '0' && core) return join(core, '.local-browsers');
  if (set && set !== '0') return set;
  if (process.platform === 'win32') return join(env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ms-playwright');
}

// The playwright-core a project runs (its own node_modules; through
// @playwright/test or playwright when only those are direct dependencies).
export function playwrightOf(projectDir) {
  const from = (dir) => { try { return dirname(createRequire(join(dir, 'package.json')).resolve('playwright-core/package.json')); } catch { return null; } };
  const via = (dir, name) => { try { return dirname(createRequire(join(dir, 'package.json')).resolve(`${name}/package.json`)); } catch { return null; } };
  let core = from(projectDir);
  for (const chain of [['@playwright/test', 'playwright'], ['playwright']]) {
    if (core) break;
    let d = projectDir;
    for (const name of chain) d = d && via(d, name);
    core = d && from(d);
  }
  if (!core || !existsSync(join(core, 'browsers.json'))) return null;
  return { core, version: JSON.parse(readFileSync(join(core, 'package.json'), 'utf8')).version, browsers: JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8')).browsers };
}

// What a playwright needs: { name, dir, revision } of its headless build
// (chromium-headless-shell in playwright 1.49+, chromium before).
export function needOf(pw) {
  const b = pw.browsers.find((x) => x.name === 'chromium-headless-shell') ?? pw.browsers.find((x) => x.name === 'chromium');
  return b && { name: b.name, dir: b.name.replace(/-/g, '_'), revision: Number(b.revision), browserVersion: b.browserVersion ?? null };
}

const exeIn = (d, depth = 4) => {
  let entries;
  try { entries = readdirSync(d, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) if (e.isFile() && /^(?:headless_shell|chrome-headless-shell|chrome|Chromium|Google Chrome for Testing)(?:\.exe)?$/.test(e.name)) return join(d, e.name);
  for (const e of entries) if (e.isDirectory() && depth > 0) { const x = exeIn(join(d, e.name), depth - 1); if (x) return x; }
  return null;
};

// Installed builds in the cache: finished downloads with an executable.
export function installedBuilds(cache) {
  if (!existsSync(cache)) return [];
  return readdirSync(cache).map((n) => /^(chromium(?:_headless_shell)?)-(\d+)$/.exec(n)).filter(Boolean)
    .filter((m) => existsSync(join(cache, m[0], 'INSTALLATION_COMPLETE')))
    .map((m) => ({ dir: m[0], kind: m[1], revision: Number(m[2]), exe: exeIn(join(cache, m[0])) })).filter((b) => b.exe);
}

const SYSTEM = {
  win32: [['chrome', 'Google/Chrome/Application/chrome.exe'], ['msedge', 'Microsoft/Edge/Application/msedge.exe']],
  darwin: [['chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'], ['msedge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']],
  linux: [['chrome', '/opt/google/chrome/chrome'], ['msedge', '/opt/microsoft/msedge/msedge']],
};
// The system browsers playwright launches by channel: [{ channel, path }].
export function systemBrowsers(env = process.env) {
  const roots = [env.ProgramFiles ?? 'C:/Program Files', env['ProgramFiles(x86)'] ?? 'C:/Program Files (x86)', env.LOCALAPPDATA].filter(Boolean);
  const list = SYSTEM[process.platform] ?? SYSTEM.linux;
  return list.flatMap(([channel, p]) => (process.platform === 'win32' ? roots.map((r) => join(r, p)) : [p]).filter((x) => existsSync(x)).slice(0, 1).map((path) => ({ channel, path: path.replace(/\\/g, '/') })));
}

// The default installer: the project's own playwright, that one browser,
// into the cache.
export function playwrightInstall({ pw, need, cache, timeout = INSTALL_TIMEOUT }) {
  const args = need.name === 'chromium-headless-shell' ? ['install', '--only-shell', 'chromium'] : ['install', 'chromium'];
  execFileSync(process.execPath, [join(pw.core, 'cli.js'), ...args], { stdio: 'pipe', timeout, env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: cache } });
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Install `need` once per revision: the outcome is kept in the cache
// (.wrkr-install-<dir>-<rev>.json) and a failure is not tried again; runs at
// the same time wait on one lock (a directory), stale after the timeout.
function installOnce({ pw, need, cache, installer, timeout }) {
  const id = `${need.dir}-${need.revision}`;
  const record = join(cache, `.wrkr-install-${id}.json`);
  const lock = join(cache, `.wrkr-install-${id}.lock`);
  mkdirSync(cache, { recursive: true });
  const t0 = Date.now();
  for (;;) {
    if (existsSync(record)) return JSON.parse(readFileSync(record, 'utf8'));
    try { mkdirSync(lock); break; } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > timeout) rmSync(lock, { recursive: true, force: true }); } catch {}
      if (Date.now() - t0 > timeout) return { ok: false, reason: `another install of ${id} held the lock past ${Math.round(timeout / 1000)}s` };
      sleep(2000);
    }
  }
  try {
    if (existsSync(record)) return JSON.parse(readFileSync(record, 'utf8'));
    let out;
    try {
      installer({ pw, need, cache, timeout });
      out = existsSync(join(cache, id, 'INSTALLATION_COMPLETE')) ? { ok: true } : { ok: false, reason: `the installer finished but ${id} is not in ${cache}` };
    } catch (e) {
      out = { ok: false, reason: `install of ${id} failed: ${(e.signal ? `timed out after ${Math.round(timeout / 1000)}s` : String(e.stderr || e.message).trim().split('\n').pop()).slice(0, 200)}` };
    }
    writeFileSync(record, JSON.stringify({ ...out, at: new Date().toISOString(), playwright: pw.version }));
    return out;
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

// Resolve the browser for the playwright at `projectDir` (default: ours).
// Returns { ok: true, launch, browser, revision, how, wanted, playwright,
// label } with `launch` the launch options ({ executablePath } or
// { channel }), or { ok: false, reason, wanted, label }.
// (`cache`, `system`, `installer`, `install` are for tests and settings.)
const memo = new Map();
export function resolveBrowser({ projectDir = OWN, env = process.env, cache = null, system = null, installer = playwrightInstall, install = null, timeout = INSTALL_TIMEOUT, fresh = false } = {}) {
  const pw = playwrightOf(projectDir);
  if (!pw) return none('no playwright installed in the project', null);
  const need = needOf(pw);
  if (!need) return none(`playwright ${pw.version} names no chromium build`, null);
  cache ??= browsersDir({ env, core: pw.core });
  const key = `${pw.core}|${cache}`;
  if (!fresh && memo.has(key)) return memo.get(key);
  const wanted = `${need.dir}-${need.revision}`;
  const mode = install ?? env.WRKR_BROWSER_INSTALL ?? 'auto';
  const found = (b, how, note) => ({ ok: true, launch: { executablePath: b.exe.replace(/\\/g, '/') }, browser: b.dir, revision: b.revision, how, wanted, playwright: pw.version, label: `${b.dir} (${how}${note ? `; ${note}` : ''})` });
  const pick = () => {
    const builds = installedBuilds(cache);
    const exact = builds.find((b) => b.kind === need.dir && b.revision === need.revision);
    if (exact) return found(exact, 'reused');
    const newer = builds.filter((b) => b.revision > need.revision)
      .sort((a, b) => (a.kind !== need.dir) - (b.kind !== need.dir) || a.revision - b.revision);
    if (newer.length) return found(newer[0], 'fallback', `playwright ${pw.version} wants ${wanted}`);
    const sys = (system ?? systemBrowsers(env))[0];
    if (sys) return { ok: true, launch: { channel: sys.channel }, browser: `${sys.channel} (system)`, revision: null, how: 'fallback', wanted, playwright: pw.version, label: `the system ${sys.channel === 'msedge' ? 'Edge' : 'Chrome'} (fallback, channel '${sys.channel}', ${sys.path}; playwright ${pw.version} wants ${wanted})` };
    return null;
  };
  let r = pick();
  if (!r) {
    if (mode !== 'auto') r = none(`${wanted} is not installed, no compatible build or system Chrome/Edge, and WRKR_BROWSER_INSTALL=${mode}`, wanted);
    else {
      const done = installOnce({ pw, need, cache, installer, timeout });
      const b = done.ok && installedBuilds(cache).find((x) => x.kind === need.dir && x.revision === need.revision);
      r = b ? found(b, 'installed') : none(done.reason ?? `${wanted} installed without an executable`, wanted);
    }
  }
  memo.set(key, r);
  return r;
}
const none = (reason, wanted) => ({ ok: false, reason, wanted, label: `not run (no browser: ${reason})` });

// Launch options for our own runs (engine, fix agent): merged into `opts`.
// Letters are smoothed in grey: with colour (LCD) they get a fringe that differs from machine to machine and lies outside what
// the browser paints anew when an element changes, so pictures could not be compared.
// Throws when no browser can be had (the caller's run reports it).
export function launchOptions(opts = {}) {
  const r = resolveBrowser();
  if (!r.ok) throw new Error(r.label);
  return { ...opts, ...r.launch, args: [...(opts.args ?? []), ...(r.launch.args ?? []), '--disable-lcd-text'] };
}

// What our own runs launched, for a run's record.
export function engineBrowser() {
  const r = resolveBrowser();
  return r.ok ? { browser: r.browser, revision: r.revision, how: r.how, wanted: r.wanted, playwright: r.playwright, label: r.label } : { browser: null, how: 'none', label: r.label };
}
