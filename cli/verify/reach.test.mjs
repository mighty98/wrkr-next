// What a person does to an app and a click on what is visible does not reach: things added and added up, looked for,
// deleted by a button that shows on its row only and asks first, keys, and an answer from a worker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyLocal } from './index.js';

// (All of the walk is kept, and stands with a test that fails.)
process.env.WRKR_DEBUG = '1';
const checked = async (root, o = {}) => { const said = [], r = await verifyLocal({ root, base: 'base0', start: 'node server.js', world: false, ...o, log: (x) => said.push(x) }); return { ...r, log: said.join('\n') }; };

const SERVER = `const fs = require('fs'), path = require('path');
require('http').createServer((q, s) => { q.resume(); if (q.method === 'POST') return s.end('ok'); const f = path.join('public', q.url === '/' ? 'index.html' : q.url); if (!fs.existsSync(f)) return s.writeHead(404).end(); s.writeHead(200, { 'content-type': f.endsWith('.js') ? 'text/javascript' : 'text/html' }).end(fs.readFileSync(f)); }).listen(process.env.PORT, () => console.log('http://localhost:' + process.env.PORT));
`;
const PAGE = `<!doctype html><title>Costs</title><style>li button { opacity: 0 } li:hover button { opacity: 1 }</style>
<h1>Costs</h1><input type="search" placeholder="Search" id="q">
<form id="f"><label>Amount <input type="number" min="1" required id="a"></label><label>Note <input id="n"></label><button>Add</button></form>
<p id="sum"></p><ul id="list"></ul><p id="at"></p><button id="count">Count words</button><p id="words"></p>
<script src="/app.js"></script><script>
const $ = (id) => document.getElementById(id);
let items = JSON.parse(localStorage.items || '[]'), pos = 0;
fetch('/log', { method: 'POST', body: 'opened' });
const draw = () => {
  localStorage.items = JSON.stringify(items);
  $('sum').textContent = 'Total ' + total(items);
  $('list').replaceChildren(...items.filter((i) => found(i, $('q').value)).map((i) => {
    const li = document.createElement('li'), b = document.createElement('button');
    li.textContent = i.n + ' ' + i.a + ' '; b.textContent = 'Remove'; b.onclick = () => { if (confirm('Remove it?')) { items = without(items, i); draw(); } };
    li.append(b); return li;
  }));
};
$('q').oninput = draw;
$('f').onsubmit = (e) => { e.preventDefault(); items = [...items, { a: Number($('a').value), n: $('n').value }]; $('f').reset(); draw(); };
addEventListener('keydown', (e) => { pos = moved(pos, e.key); $('at').textContent = pos ? 'At ' + pos : ''; });
const w = new Worker('/worker.js');
w.onmessage = (e) => { $('words').textContent = told(e.data); };
$('count').onclick = () => w.postMessage('one two three');
draw();
</script>`;
const APP = {
  total: ['items.reduce((s, i) => s + i.a, 0)', 'items.reduce((s, i) => s + 1, 0)', '(items)'],
  found: ["!q || i.n.toLowerCase().includes(q.toLowerCase())", 'true || !q', '(i, q)'],
  without: ['items.filter((x) => x !== i)', 'items.filter((x) => x === i)', '(items, i)'],
  moved: ["key === 'ArrowRight' ? pos + 1 : pos", "key === 'ArrowRight' ? pos + 2 : pos", '(pos, key)'],
  told: ["n + ' words'", "n + 1 + ' words'", '(n)'],
};
const source = (broken) => Object.entries(APP).map(([name, [good, bad, args]]) => `function ${name}${args} {\n  return ${name === broken ? bad : good};\n}\n`).join('');

test('verify reaches sums, searches, hidden delete buttons, keys and workers', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 600_000 }, async (t) => {
  for (const name of Object.keys(APP)) await t.test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-reach-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir }).status, 0, a.join(' '));
    try {
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'server.js'), SERVER);
      writeFileSync(join(dir, 'public/index.html'), PAGE);
      writeFileSync(join(dir, 'public/worker.js'), "onmessage = (e) => setTimeout(() => postMessage(e.data.split(' ').length), 900);\n");
      writeFileSync(join(dir, 'public/app.js'), source(null));
      git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
      writeFileSync(join(dir, 'public/app.js'), source(name));
      git('commit', '-qam', 'two');
      const r = await checked(dir);
      assert.ok(r.findings.length > 0, `a broken "${name}" is seen; notes: ${r.notes.join(' | ')}\n${r.log}`);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  });
});

// Two pages that look alike and hold different memory. What is wrong shows only when something was left from before, and
// then another choice is made: no single action, and no order of two, shows it.
const RADIO = `<!doctype html><title>Radio</title><h1>Messages</h1><fieldset><legend>Line</legend><label><input type="radio" name="line" value="up" checked> Up</label><label><input type="radio" name="line" value="down"> Down</label></fieldset>
<button id="louder">Louder</button><button id="send">Send</button><p id="told"></p><p id="heard">Heard nothing</p><script type="module">
import { send } from '/send.js';
const $ = (id) => document.getElementById(id), radio = { volume: 1, waiting: [] }, heard = [];
$('louder').onclick = () => { radio.volume++; };
$('send').onclick = () => {
  const up = document.querySelector('[name=line]:checked').value === 'up';
  $('told').textContent = send(radio, (m) => up && heard.push(m) > 0) ? 'Sent' : 'No line';
  $('heard').textContent = heard.length ? 'Heard ' + heard.join(', ') : 'Heard nothing';
};
</script>`;
const SEND = (line) => `export function send(radio, say) {\n  ${line}\n  const all = radio.waiting.every(say);\n  if (all) radio.waiting = [];\n  return all;\n}\n`;

test('verify goes on where the page looks the same and the code holds something else, and stays quiet when nothing broke', { skip: !!process.env.WRKR_SKIP_BROWSER, timeout: 300_000 }, async (t) => {
  for (const [name, line, found] of [['kept from before', "radio.waiting.push('beep ' + radio.volume);", 1], ['the same in other words', "const next = 'beep ' + radio.volume; radio.waiting = [next];", 0]]) await t.test(name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wrkr-held-')), git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir }).status, 0, a.join(' '));
    try {
      mkdirSync(join(dir, 'public'));
      writeFileSync(join(dir, 'server.js'), SERVER);
      writeFileSync(join(dir, 'public/index.html'), RADIO);
      writeFileSync(join(dir, 'public/send.js'), SEND("radio.waiting = ['beep ' + radio.volume];"));
      git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
      writeFileSync(join(dir, 'public/send.js'), SEND(line));
      git('commit', '-qam', 'two');
      const r = await checked(dir, { calls: false });
      assert.equal(r.findings.length, found, [...r.findings.map((f) => f.title), ...(r.open ?? []).map((x) => `open: ${JSON.stringify(x)}`), r.log].join('\n'));
      if (found) assert.match(r.findings[0].title, /click "Down", then click "Send", then click "Up", then click "Send"/, 'told by the fewest steps that show it');
      assert.equal(r.exercised.state, 'ran');
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); }
  });
});
