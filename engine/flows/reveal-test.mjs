// Revealed states (reveal.js, cli/interactions.js) on the seeded fixtures:
// each page scanned as loaded, then with every state an interaction opens.
//   node engine/flows/reveal-test.mjs [fixture]
// Prints a before/after table (RESULTS.md "Revealed states") and asserts on
// fixtures/app/: the page as loaded is clean; each seeded defect sits in a
// state only an interaction opens and is found there, with its path.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from '../../cli/scan.js';
import { asLoaded } from '../../cli/states.js';
import { withInteractions } from '../../cli/interactions.js';
import { chromium } from 'playwright';
import { reveal } from './reveal.js';
import { observe } from './observe.js';

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = ['app/index.html', 'hover-menu.html', 'toast.html', 'div-button.html', 'button-ok.html', 'form-colour.html', 'form-ok.html', 'form-silent.html', 'trap.html'];

// fixtures/app/: what each interaction opens, and the defect seeded in it.
const APP_STATES = [
  'click "Export" › menu',
  'click "History" › tab panel',
  'hover "Dana Lee" › hover content',
  'click "New order" › dialog',
  'click "New order" › dialog › submit "Save" empty › validation errors',
  'click "New order" › dialog › submit "Save" filled › result page',
];
const APP_SEEDED = [
  ['axe/aria-command-name', 'click "Export" › menu'],
  ['axe/link-name', 'click "History" › tab panel'],
  ['axe/image-alt', 'hover "Dana Lee" › hover content'],
  ['axe/label', 'click "New order" › dialog'],
  ['axe/color-contrast', 'submit "Save" empty › validation errors'],
  ['axe/image-alt', 'submit "Save" filled › result page'],
];

// fixtures/reach/: the states only an unmarked clickable, an option, a
// checkbox or radio, or a key opens.
const REACH = {
  // Thirty labelled menu buttons (one menu structure) and thirty that do
  // nothing come first in the page; the unmarked span is last.
  'starve.html': ['click "Settings" › dialog'],
  'options.html': ['choose "Phone" in "Contact by" › revealed content', 'choose "Post" in "Contact by" › form', 'toggle "This is a gift" › form', 'toggle "Business" › form'],
  'keys.html': ['press ArrowDown on "City" › list box', 'press Tab on "Email" › revealed content', 'press Enter on "More filters" › region'],
  // A menu's keys are pressed on its first item of a template; "Shortcuts", clicked
  // only, opens a dialog, so its keys are pressed too (its ArrowRight submenu);
  // tags whose clicks each show filtered results (the first tag's kind) are clicked only.
  'widget.html': ['click "Account" › menu › press ArrowDown on "Profile" › status message', 'click "Account" › menu › press ArrowRight on "Shortcuts" › menu', 'click "Account" › menu › click "Shortcuts" › dialog'],
};

let posts = 0;
const server = createServer((req, res) => {
  if (req.method === 'POST') posts++;
  const p = join(here, 'fixtures', decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!existsSync(p)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': extname(p) === '.html' ? 'text/html' : 'application/octet-stream' });
  res.end(readFileSync(p));
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const origin = `http://127.0.0.1:${server.address().port}`;

const work = mkdtempSync(join(tmpdir(), 'wrkr-reveal-'));
const run = async (url, name, interactions) => {
  const outDir = join(work, name);
  const provider = interactions ? withInteractions(asLoaded, { file: join(work, `${name}.json`), submit: 'all' }) : asLoaded; // (local fixtures: their form posts may be sent)
  const { report } = await scan({ url, urls: [url], pages: 1, outDir, formats: [], storeDir: join(outDir, '.wrkr'), provider });
  return report;
};
const count = (r) => ({ fail: r.summary.fail, review: r.summary.review });

const only = process.argv[2];
const rows = [];
let failed = 0;
try {
  for (const file of FIXTURES) {
    if (only && !file.includes(only)) continue;
    const url = `${origin}/${file}`;
    const tag = file.replace(/\W+/g, '-');
    const before = await run(url, `${tag}-before`, false);
    const after = await run(url, `${tag}-after`, true);
    const x = after.interactions;
    const revealedOnly = after.findings.filter((f) => f.occurrences.every((o) => o.via));
    const errors = after.pages.filter((p) => p.status !== 'ok');
    const notReplayed = after.pages.filter((p) => p.replay && !p.replay.sameStructure);
    rows.push({ file, before: count(before), after: count(after), states: after.pages.length - 1, x, revealedOnly, errors, notReplayed, held: after.pages.filter((p) => p.replay?.held === false).map((p) => `${p.state.label} (second pass of the checks that keep it: ${p.replay.heldStill ? 'kept' : 'not kept'})`) });
    try {
      assert.equal(errors.length, 0, `states not checked: ${errors.map((p) => `${p.state.label}: ${p.error}`).join('; ')}`);
      assert.equal(notReplayed.length, 0, `states whose replay did not reach the recorded structure: ${notReplayed.map((p) => p.state.label).join('; ')}`);
      // Nothing found as loaded is lost: every finding of the page as loaded is still found.
      const fps = new Set(after.findings.map((f) => f.fingerprint));
      assert.deepEqual(before.findings.filter((f) => !fps.has(f.fingerprint)).map((f) => f.rule), [], 'findings of the page as loaded lost');
      if (file === 'app/index.html') {
        assert.equal(before.summary.fail, 0, 'the app as loaded has no failures');
        const vias = after.pages.filter((p) => p.state.via).map((p) => p.state.via);
        assert.deepEqual([...vias].sort(), [...APP_STATES].sort());
        for (const [rule, path] of APP_SEEDED) {
          const f = revealedOnly.find((g) => g.rule === rule && g.kind === 'fail' && g.occurrences.some((o) => o.via.endsWith(path)));
          assert.ok(f, `${rule} in "${path}" not found in a revealed state`);
          assert.ok(f.occurrences[0].via.startsWith('/app/index.html › '), 'the location names the interaction path');
        }
        assert.equal(x.found, x.acted, 'every control of the app is acted on');
        assert.equal(x.revealing, APP_STATES.length);
      }
      console.log(`ok   ${file}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${file}: ${e.message}`);
    }
  }
  // Interaction reach (fixtures/reach/): what each fixture must reveal, by
  // reveal() alone (no checks), with the default budgets.
  if (!only || 'reach'.includes(only)) {
    const browser = await chromium.launch();
    try {
      for (const [file, want] of Object.entries(REACH)) {
        const open = async () => { const c = await browser.newContext(); await observe(c); const page = await c.newPage(); await page.goto(`${origin}/reach/${file}`); page.once('close', () => c.close().catch(() => {})); return { page }; };
        const r = await reveal(open, { submit: 'empty' });
        try {
          const vias = r.states.map((s) => s.via);
          for (const v of want) assert.ok(vias.includes(v), `"${v}" not revealed; revealed: ${vias.join('; ')}`);
          if (file === 'widget.html') {
            // Tags each revealing filtered results (one kind): keys on the first tag only.
            const tagKeys = new Set(r.controls.filter((c) => c.kind.startsWith('press') && /^Tag /.test(c.text)).map((c) => c.text));
            assert.deepEqual([...tagKeys], ['Tag 1'], `keys pressed on ${[...tagKeys].join(', ')}`);
            assert.ok(r.states.some((s) => s.via === 'click "Tag 6" › revealed content'), 'Tag 6 filters the results');
          }
          if (file === 'starve.html') {
            // The stop still bounds the thirty buttons that reveal nothing.
            assert.ok(r.controls.some((c) => c.kind === 'click' && /coverage stop/.test(c.reason ?? '')), 'the coverage stop no longer applies');
            // A hash route (#/orders) is a route, the crawler's; a fragment link (#top) is a control.
            assert.ok(!r.controls.some((c) => c.text === 'Orders') && r.controls.some((c) => c.text === 'Top'), 'hash route vs fragment link');
          }
          console.log(`ok   reach/${file}: ${r.reach.found} found, ${r.reach.acted} acted, ${r.reach.revealing} revealing (${r.seconds.toFixed(0)} s)`);
        } catch (e) {
          failed++;
          console.log(`FAIL reach/${file}: ${e.message}`);
        }
      }
    } finally {
      await browser.close();
    }
  }
  // A shared layout (fixtures/reach/layout-a, layout-b: the same header menu, their
  // own content): the page's own content is acted on first, and the header's
  // controls are acted on from the first page only (covered on it after).
  if (!only || 'layout'.includes(only)) {
    const browser = await chromium.launch();
    try {
      const seen = new Set(), covered = new Map();
      const runs = [];
      for (const file of ['layout-a.html', 'layout-b.html']) {
        const open = async () => { const c = await browser.newContext(); await observe(c); const page = await c.newPage(); await page.goto(`${origin}/reach/${file}`); page.once('close', () => c.close().catch(() => {})); return { page }; };
        runs.push(await reveal(open, { seen, covered, submit: 'empty' }));
      }
      const [a, b] = runs;
      assert.deepEqual(a.states.map((s) => s.via), ['click "Details" › region', 'click "Account" › menu', 'click "Account" › menu › click "Log out" › dialog']);
      assert.deepEqual(b.states.map((s) => s.via), ['click "Filters" › dialog']);
      assert.ok(b.controls.some((c) => c.text === 'Account' && c.result === 'covered' && /^covered on \/reach\/layout-a\.html/.test(c.reason)), 'the header menu is covered on the first page');
      assert.equal(b.reach.acted, 7);
      console.log(`ok   reach/layout-a, layout-b: own content first; the shared header acted on once (${a.reach.acted} + ${b.reach.acted} actions, ${b.reach.covered} covered)`);
    } catch (e) {
      failed++;
      console.log(`FAIL reach/layout: ${e.message}`);
    } finally {
      await browser.close();
    }
  }
  // A classic form post (fixtures/app/post.html) reaches the server only when asked to.
  if (!only || 'post'.includes(only)) {
    const browser = await chromium.launch();
    try {
      const sent = {};
      for (const submit of ['world', 'all']) {
        posts = 0;
        const open = async () => { const c = await browser.newContext(); await observe(c); const page = await c.newPage(); await page.goto(`${origin}/app/post.html`); page.once('close', () => c.close().catch(() => {})); return { page }; };
        const r = await reveal(open, { submit });
        sent[submit] = { posts, valid: r.controls.find((c) => c.action === 'submit valid') };
      }
      assert.equal(sent.world.posts, 0, 'submit "world": no form post reaches the server');
      assert.match(sent.world.valid.reason, /not sent/);
      assert.equal(sent.all.posts, 1, 'submit "all": the filled form is posted');
      assert.equal(sent.all.valid.result, 'revealed');
      console.log('ok   app/post.html: a form post is not sent unless asked (--submit-forms)');
    } catch (e) {
      failed++;
      console.log(`FAIL app/post.html: ${e.message}`);
    } finally {
      await browser.close();
    }
  }
} finally {
  server.close();
  rmSync(work, { recursive: true, force: true });
}

console.log('\n| Fixture | As loaded: fail / review | With revealed states: fail / review | States revealed | Controls found / acted on / revealing | Findings only in revealed states | Not kept through the full check |');
console.log('|---|---|---|---|---|---|---|');
for (const r of rows) {
  console.log(`| ${r.file} | ${r.before.fail} / ${r.before.review} | ${r.after.fail} / ${r.after.review} | ${r.states} | ${r.x.found} / ${r.x.acted} / ${r.x.revealing} | ${r.revealedOnly.length}${r.revealedOnly.length ? ` (${[...new Set(r.revealedOnly.map((f) => `${f.rule} ${f.kind}`))].join(', ')})` : ''} | ${r.held.length ? r.held.map((l) => l.split(' › ').slice(1).join(' › ')).join('; ') : '-'} |`);
}
const tot = rows.reduce((a, r) => ({ bf: a.bf + r.before.fail, br: a.br + r.before.review, af: a.af + r.after.fail, ar: a.ar + r.after.review, s: a.s + r.states, f: a.f + r.x.found, a: a.a + r.x.acted, v: a.v + r.x.revealing, o: a.o + r.revealedOnly.length }), { bf: 0, br: 0, af: 0, ar: 0, s: 0, f: 0, a: 0, v: 0, o: 0 });
console.log(`| **total** | ${tot.bf} / ${tot.br} | ${tot.af} / ${tot.ar} | ${tot.s} | ${tot.f} / ${tot.a} / ${tot.v} | ${tot.o} | |`);
for (const r of rows) for (const c of r.x.unreached) console.log(`  unreached ${r.file}: ${c.via ? `${c.via} › ` : ''}${c.action} "${c.text}": ${c.reason}`);
console.log(failed ? `${failed} fixture(s) failed` : 'all fixtures pass');
process.exitCode = failed ? 1 : 0;
