// The first thing a comparison has to get right: a version against itself is quiet, whichever of the two is on the slower
// computer, and each run takes the same steps. The change is a space at the end of a line, so both do the same.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { launchOptions } from '../../engine/browser.js';
import { verifyLocal } from './index.js';

const SMALL = fileURLToPath(new URL('./fixtures/small/', import.meta.url)), SLOWER = 6;

/** A browser in which every page of one side has a slower processor. A side is known by its address; `whose` says which that is. */
async function slowed(side, whose) {
  const browser = await chromium.launch(launchOptions({ headless: true })), open = browser.newContext.bind(browser);
  browser.newContext = async (...a) => {
    const c = await open(...a), page = c.newPage.bind(c);
    c.newPage = async () => {
      const p = await page(), goto = p.goto.bind(p); let done = false;
      p.goto = async (url, ...more) => { if (!done && side && whose(url) === side) { done = true; await (await c.newCDPSession(p)).send('Emulation.setCPUThrottlingRate', { rate: SLOWER }); } return goto(url, ...more); };
      return p;
    };
    return c;
  };
  return browser;
}

async function itself(app, file, line, side) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-itself-')), dir = join(top, app), at = {};
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.autocrlf=false', ...a], { cwd: dir }).status, 0, a.join(' '));
  try {
    cpSync(join(SMALL, app), dir, { recursive: true }); cpSync(join(SMALL, 'server.js'), join(dir, 'server.js'));
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    const l = readFileSync(join(dir, file), 'utf8').replaceAll('\r\n', '\n').split('\n'), i = l.findIndex((x) => x.includes(line));
    assert.ok(i >= 0, `${file} says ${line}`); l[i] += ' '; writeFileSync(join(dir, file), l.join('\n')); git('commit', '-qam', 'two');
    const log = (t) => { if (process.env.WRKR_DEBUG) console.log(t); const m = /^\s*(head|base): serving at (\S+)/.exec(t); if (m) at[m[1]] = new URL(m[2]).origin; };
    const r = await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, log, launch: () => slowed(side, (url) => Object.keys(at).find((k) => url.startsWith(`${at[k]}/`))) });
    assert.deepEqual(r.findings.map((f) => `${f.title} | ${f.message}`), [], `${app}, slower: ${side ?? 'none'}`);
    return r.walks.map((w) => w.trace);
  } finally { rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}

for (const [app, file, line] of [['chart', 'days.js', 'shown.map((mm) => mm / most)'], ['timer', 'session.js', 'tasks.filter((t) => !t.done).length'], ['cards', 'deck.js', 'pile.slice(Math.max(0, pile.length - n))'], ['words', 'game.js', 'if (!(guess.length < LENGTH)) return true;'], ['dance', 'steps.js', 'export const told'], ['session', 'session.js', 'const until'], ['links', 'words.js', 'export const words'], ['gallery', 'shelf.js', 'export const next']]) {
  test(`${app} against itself: nothing found, and the same steps, whoever is slower`, { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 900_000 }, async () => {
    const rounds = []; for (const side of [null, 'base', 'head']) rounds.push(await itself(app, file, line, side));
    for (const t of rounds.flat(2)) { assert.equal(t.apart, null, JSON.stringify(t)); assert.equal(t.clocks[0], t.clocks[1], JSON.stringify(t)); assert.equal(t.dice[0], t.dice[1], JSON.stringify(t)); }
    // (How far a walk gets in its time is the computer's; what it does on the way is not.)
    const [a, ...more] = rounds.map((r) => r.flat());
    assert.ok(a.length > 1);
    for (const b of more) { const n = Math.min(a.length, b.length); assert.deepEqual(b.slice(0, n), a.slice(0, n)); }
  });
}
