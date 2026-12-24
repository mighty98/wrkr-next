// Keyboard traps (2.1.2): a control that takes focus back, and controls whose blur hands focus
// to each other (a cycle Tab never leaves). Pages are written here; the W3C ACT suite
// (bench/act, rule 80af7b) measures the same shapes on its own cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { check } from './check.js';

const page = (body) => `<!doctype html><html lang="en"><head><title>Trap</title></head><body>${body}</body></html>`;
// Two buttons that hand focus to each other on blur, between two links.
const CYCLE = `<script>let on = false; const to = (id) => { if (on) document.getElementById(id).focus(); };
  const out = (e) => { if (e.key === 'q' && e.altKey) { on = false; document.getElementById('after').focus(); } };</script>`;
const pair = (extra = '', keys = '') => `${CYCLE}<a href="#" id="before">Before</a>${extra}
  <button id="one" onfocus="on = true" onblur="to('two')" ${keys}>One</button>
  <button id="two" onfocus="on = true" onblur="to('one')" ${keys}>Two</button>
  <a href="#" id="after">After</a>`;

const CASES = [
  ['a control that takes focus back from a timer', page(`<a href="#">A</a><button onblur="setTimeout(() => this.focus(), 10)">Back</button><a href="#">B</a>`), 'fail'],
  ['two controls that hand focus to each other', page(pair()), 'fail'],
  ['a cycle with an escape key the page never mentions', page(pair('', 'onkeydown="out(event)"')), 'fail'],
  ['a cycle whose advised key works', page(pair('<p>Press Alt+Q to leave the buttons.</p>', 'onkeydown="out(event)"')), null],
  ['a cycle whose advised key does nothing', page(pair('<p>Press Alt+Q to leave the buttons.</p>')), 'fail'],
  ['a loop Shift+Tab leaves for the browser', page(`<button onblur="setTimeout(() => this.nextElementSibling.focus(), 10)">1</button><button onblur="setTimeout(() => this.previousElementSibling.focus(), 10)">2</button><button>3</button>`), null],
  ['a modal dialog that contains focus', page(`<a href="#">Behind</a><div role="dialog" aria-modal="true" aria-label="Choose">
    <button id="x" onblur="setTimeout(() => { if (!this.parentNode.contains(document.activeElement)) document.getElementById('y').focus(); })">Yes</button>
    <button id="y" onblur="setTimeout(() => { if (!this.parentNode.contains(document.activeElement)) document.getElementById('x').focus(); })">No</button></div><a href="#">Also behind</a>`), null],
  ['a plain tab order', page(`<a href="#">A</a><button>B</button><input aria-label="C">`), null],
];

test('keyboard traps: cycles Tab never leaves fail; advised keys, Shift+Tab out and modal dialogs do not', async () => {
  const browser = await chromium.launch();
  const wrong = [];
  try {
    for (const [name, html, want] of CASES) {
      const p = await browser.newPage();
      await p.setContent(html);
      await check(p, { only: ['keyboard'] });
      const got = await p.evaluate(() => window.__wrkr.findings.filter((f) => /^wrkr\/keyboard-trap/.test(f.rule)).map((f) => f.claim ?? f.kind));
      const kind = got.includes('fail') ? 'fail' : got.length ? 'review' : null;
      if (kind !== want) wrong.push(`${name}: ${kind} (want ${want})`);
      await p.close();
    }
  } finally { await browser.close(); }
  assert.deepEqual(wrong, []);
});
