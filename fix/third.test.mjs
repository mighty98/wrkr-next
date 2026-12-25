// Three elements begin with the same tag, and the finding is about the third (browser test, one small page):
//   node fix/third.test.mjs
// Whoever is asked about it has to see the third: its surroundings, its picture, its links, its background. And one that
// is not there any more is said to be missing: nothing of another one is shown in its place.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { launchOptions } from '../engine/browser.js';
import { probeTasks } from './agent/context.js';
import { probeFindings, serve, serveDir } from './prove.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-third-'));
const row = (words, back) => `<section style="background: ${back}; padding: 40px"><p>${words}, and <a href="#${words.toLowerCase()}">about ${words.toLowerCase()}</a></p></section>`;
writeFileSync(join(app, 'index.html'), `<!doctype html><html lang="en"><head><title>Timer</title></head><body style="margin: 0">${row('Focus', '#ff0000')}${row('Short', '#00ff00')}${row('Long', '#0000ff')}<p>Under the welcome</p><div style="position: fixed; left: 0; right: 0; bottom: 0; height: 200px; background: #000; color: #fff">Welcome</div></body></html>`);
const finding = (id, i, words) => ({ fingerprint: id, rule: 'axe/color-contrast', tag: 'p', occurrences: [{ page: '/', path: [1, i, 0] }], evidence: { page: '/', excerpt: `<p>${words}, and <a href="#${words.toLowerCase()}">about ${words.toLowerCase()}</a></p>`, styles: { color: 'rgb(0, 0, 0)' }, screenshot: null } });
const task = (f) => ({ id: f.fingerprint, rule: f.rule, family: 'contrast', findings: [f], pages: ['/'] });
const third = finding('third', 2, 'Long'), gone = finding('gone', 1, 'Lunch'), under = { ...third, fingerprint: 'under', occurrences: [{ page: '/', path: [1, 3] }], evidence: { ...third.evidence, excerpt: '<p>Under the welcome</p>' } }, viewport = { width: 800, height: 600 };
const server = await serve(serveDir(app));
try {
  const tasks = [task(third), task(gone), task(under)];
  await probeTasks(tasks, server.url, viewport, app);
  const [it, no, hidden] = tasks.map((t) => t.live);
  assert.match(it.aria, /Long, and/);
  assert.doesNotMatch(it.aria, /Focus|Short/);
  assert.deepEqual(it.links.links.map((l) => l.name), ['about long']);
  assert.ok(it.around.texts.some((t) => /^Long/.test(t.text)));
  // The picture: the third stands on blue.
  const browser = await chromium.launch(launchOptions());
  try {
    const page = await browser.newPage(), [r, , b] = await page.evaluate(async (d) => { const i = new Image(); i.src = `data:image/jpeg;base64,${d}`; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d'); x.drawImage(i, 0, 0); return [...x.getImageData(4, 4, 1, 1).data]; }, it.image.data);
    assert.ok(b > 200 && r < 50, `the picture shows another one (${r}, ${b})`);
  } finally { await browser.close(); }
  assert.deepEqual([hidden.under, hidden.image], [true, undefined], 'no picture of what lies on it');
  assert.match(no.note, /not found on a fresh load/);
  assert.deepEqual([no.aria, no.image, no.links], [undefined, undefined, undefined]);

  const seen = await probeFindings({ run: { viewport } }, [third, gone], { serverUrl: server.url });
  assert.deepEqual(seen.third, { bg: { r: 0, g: 0, b: 255, a: 1 } });
  assert.match(seen.gone.why, /not found on a fresh load/);
} finally { server.close(); rmSync(app, { recursive: true, force: true }); }
console.log('third: of three that begin with the same tag the third is shown, and one that is gone is said to be gone');
