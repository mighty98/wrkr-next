// GUI driver, multi-surface phase 2b. Drives a desktop app's window on base vs head and
// reports only HARD regressions, so a repo with a desktop GUI (Bruno's ~20% of regressions
// live here) is no longer a surface verify cannot boot.
//
// Universal, not per-app and not per-framework-forever: a GUI framework is one entry in the
// LAUNCHERS registry below, the one place a desktop framework lives, exactly as
// ecosystems.js is the one place a language lives. A launcher's only job is to boot an app
// and return the generic observation shape { launched, windows, title, text, controls,
// pageErrors }. The diff (guiDifferences) is framework-agnostic and reads only that shape,
// so every framework shares one regression definition. Electron is the first launcher
// (a Chromium renderer Playwright's `_electron` drives on any machine with a display; xvfb
// is only for headless Linux CI). Adding Tauri/Qt/etc. is one registry entry, no diff change.

const SCRUB = [
  [/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, '<ts>'],
  [/\b\d+(?:\.\d+)?\s?ms\b/g, '<ms>'],
  [/(?:[A-Za-z]:\\|\/)[^\s"'`]+\.(?:js|mjs|cjs|ts|html|asar)/g, '<path>'],
  [/\b0x[0-9a-f]+\b/gi, '<addr>'],
];

/** Mask volatile bits (timestamps, timings, paths, addresses) so only real changes differ. */
export function normalize(s) {
  let t = String(s ?? '');
  for (const [re, r] of SCRUB) t = t.replace(re, r);
  return t.trim();
}

// ---- GUI framework registry: framework id → launcher. One entry per framework. ----
const LAUNCHERS = {
  electron: electronLaunch,
  // tauri: tauriLaunch,  // detected today, driven once the native-build step lands
};

/** Frameworks this engine can drive (those with a launcher). */
export function drivableGuiFrameworks() { return Object.keys(LAUNCHERS); }

/** Drive one desktop app → a generic observation. Two tiers, both producing the same shape:
 *   rich, a framework launcher (Electron now): window, DOM text, controls, renderer errors.
 *   generic, any framework with a `run` command: a process crash-smoke (no render diff).
 * `launch`/`spawn` are injectable for tests. Never throws: a failure becomes { launched:false }. */
export async function driveGui(appDir, entry, { framework = 'electron', run = null, launch, spawn, settleMs = 1500, timeout = 30_000 } = {}) {
  const rich = launch || LAUNCHERS[framework];
  const exec = rich || (run ? (d, e, o) => processLaunch(d, e, { ...o, run, spawn }) : null);
  if (!exec) return { launched: false, unsupported: true, error: `no launcher for GUI framework "${framework}" and no run command`, windows: 0, title: '', text: '', controls: 0, pageErrors: [] };
  try {
    return await exec(appDir, entry, { settleMs, timeout });
  } catch (e) {
    return { launched: false, error: e.message, windows: 0, title: '', text: '', controls: 0, pageErrors: [] };
  }
}

// Electron launcher, any Electron app, nothing app-specific. Playwright drives the renderer.
async function electronLaunch(appDir, entry, { settleMs, timeout }) {
  const { _electron } = await import('playwright');
  const app = await _electron.launch({ args: [entry], cwd: appDir, timeout });
  const pageErrors = [];
  try {
    let win = null;
    try { win = await app.firstWindow({ timeout }); } catch { /* launched, no window */ }
    if (!win) return { launched: true, windows: 0, title: '', text: '', controls: 0, pageErrors };
    win.on('pageerror', (e) => pageErrors.push(e.message));
    await win.waitForLoadState('domcontentloaded', { timeout }).catch(() => {});
    await new Promise((r) => setTimeout(r, settleMs));
    const title = await win.title().catch(() => '');
    const text = await win.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    const controls = await win.evaluate(() => document.querySelectorAll('button,a,input,select,textarea,[role="button"]').length).catch(() => 0);
    return { launched: true, windows: app.windows().length, title, text, controls, pageErrors };
  } finally {
    await app.close().catch(() => {});
  }
}

// Generic launcher: any framework with a run command (Tauri, native, Flutter, …). We can't
// read a non-Chromium UI, so this is a crash-smoke, spawn the app and watch for a startup
// crash (non-zero exit within the window). Framework-agnostic and the one universal GUI signal.
// A crash is confirmed across TWO runs before it counts, so an environmental flake on one side
// never becomes a false alarm (the engine's own "two runs must agree" rule, applied here).
async function processLaunch(appDir, entry, { run, timeout = 10_000, spawn } = {}) {
  const exec = spawn || defaultSpawn;
  const live = () => ({ launched: true, windows: 0, title: '', text: '', controls: 0, pageErrors: [], tier: 'process' });
  const a = await exec(appDir, run, { timeout });
  if (!(a.exited && a.exitCode > 0)) return live();       // stayed up to the window, or exited cleanly
  const b = await exec(appDir, run, { timeout });          // a non-zero exit, confirm it before flagging
  if (!(b.exited && b.exitCode > 0)) return live();
  return { launched: false, error: lastLine(a.stderr || ''), windows: 0, title: '', text: '', controls: 0, pageErrors: [], tier: 'process' };
}

async function defaultSpawn(appDir, run, { timeout }) {
  const { spawn: cpSpawn } = await import('node:child_process'), { killTree } = await import('../apps.js');
  return new Promise((resolve) => {
    const child = cpSpawn(run, { cwd: appDir, shell: true, windowsHide: true, detached: process.platform !== 'win32' });
    let stderr = '';
    let done = false;
    const finish = (exited, code) => { if (done) return; done = true; killTree(child); /* and what the shell started: a dev server would stay behind */ resolve({ exited, exitCode: code, stderr }); };
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => finish(true, code ?? 0));
    child.on('error', () => finish(true, 1));
    setTimeout(() => finish(false, null), timeout); // still alive at the window end = launched, not crashed
  });
}

const lastLine = (s) => String(s).trim().split('\n').filter(Boolean).pop() || '';
const hasRender = (o) => (String(o.text || '').trim().length > 0) || (o.controls || 0) > 0;

/** Diff two GUI observations → findings. HARD regressions only (0 false alarms). Framework-agnostic. */
export function guiDifferences(base, head, { workspace, idOf = (...p) => p.join(':'), file = null } = {}) {
  const out = [];
  const add = (slug, title, message) => out.push({ id: idOf(workspace, slug), severity: 'high', title, message, file });

  // The app opened on the base but not on this change, the sharpest regression.
  if (base.launched && !head.launched) {
    if (head.unsupported) return out; // no launcher on either side is not a regression
    add('gui-launch', `GUI fails to launch: ${workspace}`, `The desktop app opened on the base but failed to launch on this change${head.error ? ` (${normalize(head.error)})` : ''}.`);
    return out;
  }
  if (!base.launched) return out; // base never worked, can't attribute a regression to the change

  // Launched, but no window where the base opened one.
  if (base.windows >= 1 && head.windows === 0) {
    add('gui-nowindow', `GUI opens no window: ${workspace}`, `The app launched but opened no window on this change (the base opened ${base.windows}).`);
  } else if (hasRender(base) && !hasRender(head)) {
    // A window, but it rendered nothing (no text, no controls) where the base rendered.
    add('gui-blank', `GUI renders blank: ${workspace}`, `The window rendered content on the base but is empty on this change: no visible text and no controls.`);
  }

  // A renderer error that is new on this change.
  const baseErr = new Set((base.pageErrors || []).map(normalize));
  const newErr = (head.pageErrors || []).map(normalize).find((e) => e && !baseErr.has(e));
  if (newErr) add('gui-error', `New GUI runtime error: ${workspace}`, `The renderer threw an error on this change that the base did not: ${newErr}`);

  return out;
}
