// NVDA (Windows) through Guidepup, with the same interface as orca.js:
//   const sr = await Nvda.start();  await sr.open(url);
//   await sr.press('nextHeading');  sr.transcript();  await sr.close();
//
// Not runnable until the user has done the one-time setup themselves (it
// downloads a portable NVDA with Guidepup's add-on and changes two per-user
// registry settings, so wrkr never runs it):
//
//   npm install --save-dev @guidepup/guidepup
//   npx @guidepup/setup
//
// available() reports why NVDA is not usable without changing anything: the
// package must import, and Guidepup's own isNVDAInstalled() must find the
// portable NVDA it installs under %LOCALAPPDATA%\guidepup\nvda\...\nvda.exe
// (or GUIDEPUP_SCREEN_READERS_PATH). NVDA reads the real Windows desktop, so
// the browser is a visible (headed) Chromium window and runs are one at a time.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// wrkr command -> Guidepup NVDA keyboard command name, or a plain key.
const COMMANDS = {
  sayAll: { perform: 'sayAll' },
  top: { key: 'Control+Home' },
  bottom: { key: 'Control+End' },
  nextItem: { method: 'next' },
  prevItem: { method: 'previous' },
  nextHeading: { perform: 'moveToNextHeading' },
  prevHeading: { perform: 'moveToPreviousHeading' },
  nextLink: { perform: 'moveToNextLink' },
  prevLink: { perform: 'moveToPreviousLink' },
  nextFormField: { perform: 'moveToNextFormField' },
  prevFormField: { perform: 'moveToPreviousFormField' },
  nextLandmark: { perform: 'moveToNextLandmark' },
  prevLandmark: { perform: 'moveToPreviousLandmark' },
  nextButton: { perform: 'moveToNextButton' },
  nextTable: { perform: 'moveToNextTable' },
  nextList: { perform: 'moveToNextList' },
  nextGraphic: { perform: 'moveToNextGraphic' },
  tab: { key: 'Tab' },
  shiftTab: { key: 'Shift+Tab' },
  activate: { key: 'Enter' },
  space: { key: 'Space' },
  escape: { key: 'Escape' },
  // NVDA's Elements List (NVDA+F7) is one dialog with a type selector.
  elementsList: { perform: 'browseModeElementsList' },
};

function loadGuidepup() {
  try { return require('@guidepup/guidepup'); } catch { return null; }
}

/** { ok, reason } without side effects. */
export function available() {
  if (process.platform !== 'win32') return { ok: false, reason: 'NVDA runs on Windows only' };
  const gp = loadGuidepup();
  if (!gp) return { ok: false, reason: '@guidepup/guidepup is not installed (npm install --save-dev @guidepup/guidepup)' };
  let installed = false;
  try {
    installed = require('@guidepup/guidepup/lib/windows/NVDA/isNVDAInstalled.js').isNVDAInstalled();
  } catch {}
  if (!installed) return { ok: false, reason: 'Guidepup NVDA is not set up; the user must run: npx @guidepup/setup' };
  return { ok: true };
}

export class Nvda {
  static async start({ headless = false } = {}) {
    const a = available();
    if (!a.ok) throw new Error(a.reason);
    const { nvda } = loadGuidepup();
    const { chromium } = await import('playwright');
    const sr = new Nvda();
    sr.nvda = nvda;
    await nvda.start();
    sr.browser = await chromium.launch({ headless, args: ['--force-renderer-accessibility'] });
    sr.page = await (await sr.browser.newContext()).newPage();
    sr.steps = [];
    return sr;
  }

  async open(url) {
    this.steps = [];
    this.url = url;
    await this.nvda.clearSpokenPhraseLog();
    await this.page.goto(url, { waitUntil: 'load' });
    await this.page.bringToFront();
    await new Promise((r) => setTimeout(r, 1500));
    const speech = (await this.nvda.spokenPhraseLog()).map((text) => ({ text }));
    this.steps.push({ command: 'open', keys: null, speech, where: await this.where() });
  }

  async where() {
    return this.page.evaluate(() => {
      const a = document.activeElement;
      return a && a !== document.body
        ? { focus: { tag: a.localName, role: a.getAttribute('role'), text: (a.innerText || a.value || '').trim().slice(0, 120) } }
        : { focus: null };
    }).catch(() => null);
  }

  async press(command) {
    const c = COMMANDS[command] ?? { key: command };
    const t0 = Date.now();
    await this.nvda.clearSpokenPhraseLog();
    if (c.perform) await this.nvda.perform(this.nvda.keyboardCommands[c.perform]);
    else if (c.method) await this.nvda[c.method]();
    else await this.nvda.press(c.key);
    const speech = (await this.nvda.spokenPhraseLog()).map((text) => ({ text }));
    const step = { command, keys: c.perform ?? c.method ?? c.key, speech, where: await this.where(), ms: Date.now() - t0 };
    this.steps.push(step);
    return step;
  }

  async eval(expr) { return this.page.evaluate(expr); }

  transcript() { return { url: this.url, screenReader: 'NVDA', steps: this.steps }; }

  async close() {
    try { await this.browser?.close(); } finally { await this.nvda.stop(); }
  }
}
