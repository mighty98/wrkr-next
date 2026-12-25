// Fixes proven in an explored state: fix/test-data/states/signed-in has two
// low-contrast texts in the account panel, which shows only signed in (a
// stored token, and /api/me answering who). Darkening the first (the sync
// hint) makes its link indistinguishable from it: a regression the proof must
// catch, pin on that fix by isolation, and reject; the second (the plan note)
// is proven. Its exploration
// (signed-in.states.json, explored on another host) has the signed-out and
// the signed-in state. Browser test (take the heavy lock):
//   node fix/states.test.mjs
// - as loaded and signed out the finding is not there: without the states
//   no scan can find it, so no fix can be proven;
// - with them, the finding is measured in the signed-in state, opened in its
//   world on the copy's own server (the API's key moved to its host), and
//   the rule-based contrast fix is proven by replaying that state on the
//   rebuilt copy: gone there, nothing new anywhere.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFix } from './index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = join(HERE, 'test-data', 'states', 'signed-in');
const STATES = `${APP}.states.json`;
const contrast = (r) => r.findings.filter((f) => f.rule === 'axe/color-contrast');

// 1. As loaded only: nothing to fix.
const plain = mkdtempSync(join(tmpdir(), 'wrkr-fix-states-'));
try {
  const r = await runFix({ repo: APP, out: plain, test: null, visual: false });
  const before = JSON.parse(readFileSync(join(plain, 'reports', 'before', 'report.json'), 'utf8'));
  assert.equal(contrast(before).length, 0, 'as loaded, the signed-in panel is hidden');
  assert.equal(r.summary.proven, 0);
} finally { rmSync(plain, { recursive: true, force: true }); }

// 2. With the exploration: found signed in, and proven there.
const out = mkdtempSync(join(tmpdir(), 'wrkr-fix-states-'));
try {
  const r = await runFix({ repo: APP, out, states: STATES, test: null, visual: true, keepWork: true, log: (s) => console.error(`  ${s}`) });
  assert.equal(r.summary.baseline.reused, false);
  const before = JSON.parse(readFileSync(join(out, 'reports', 'before', 'report.json'), 'utf8'));
  const keys = before.pages.map((p) => p.key);
  // (The signed-in state is kept twice in the exploration, under one id: checked once, counted twice.)
  assert.equal(new Set(keys).size, 4, `as loaded, signed out, signed in, signed in with /api/me failing: ${keys.join(', ')}`);
  assert.equal(keys.length, 5);
  assert.equal(before.statesCheckedOnce, 1);
  const signedIn = before.pages.find((p) => p.state.id !== 'initial' && /signed in/.test(p.state.label));
  assert.ok(signedIn, 'the signed-in state was checked');
  assert.ok(!signedIn.replay?.mismatch, `the signed-in state replayed: ${JSON.stringify(signedIn.replay)}`);
  const found = contrast(before);
  assert.equal(found.length, 2, 'the hint and the plan note fail contrast');
  for (const f of found) assert.deepEqual(f.occurrences.map((o) => o.page), [signedIn.key, signedIn.key], 'only signed in (counted once per state)');
  const byClass = (c) => r.fixes.find((f) => found.some((g) => g.fingerprint === f.fingerprint && g.evidence.excerpt.includes(c)));
  const hint = byClass('sync-hint'), note = byClass('plan-note');
  // The hint's darker text leaves its link apart by colour alone: caught, isolated, rejected.
  assert.equal(hint.status, 'rejected', `${hint.status}: ${hint.why ?? ''}`);
  assert.match(hint.why, /regressed when applied alone/);
  assert.ok(hint.regressions.some((x) => /link/.test(x.rule) && x.page === signedIn.key), JSON.stringify(hint.regressions));
  assert.equal(note.status, 'proven', `${note.status}: ${note.why ?? ''}`);
  assert.equal(note.by, 'rules');
  assert.deepEqual(note.pages, [signedIn.key]);
  const fix = note;
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.match(patch, /^-\s+color: #999;/m);
  assert.doesNotMatch(patch, /^-\s+color: #aaa;/m);
  // Isolation measured only the page that regressed, the suspects first.
  const iso = r.summary.measurements.filter((x) => /suspect|rest/.test(x.label));
  // (What regressed was measured once more, unchanged and with the edits, on its page.)
  const twice = r.summary.measurements.filter((x) => /again/.test(x.label));
  assert.ok(twice.length >= 2, 'nothing is held against a fix after one look');
  assert.ok(iso.length >= 1 && iso.length <= 3, JSON.stringify(r.summary.measurements.map((x) => x.label)));
  for (const x of iso) assert.equal(x.pages, 2, `${x.label} measured the regressed page only (one state counted twice)`);
  // The proof's scope: as loaded, the targeted state and the base states; not
  // the error variant (no fix target there, not a base state).
  const variant = before.pages.find((p) => /error 500$/.test(p.state.label));
  assert.ok(variant, 'the error variant was checked before');
  assert.deepEqual([...r.proofPages].sort(), keys.filter((k) => k !== variant.key).sort());
  for (const label of r.summary.measurements.filter((x) => x.label !== 'before' && !iso.includes(x) && !twice.includes(x)).map((x) => x.label)) {
    const after = JSON.parse(readFileSync(join(out, 'reports', label, 'report.json'), 'utf8'));
    assert.deepEqual(after.pages.map((p) => p.key).sort(), [...r.proofPages].sort(), `${label} checked the scope only`);
  }
  // (Counted apart: both are findings of the explored states only.)
  assert.deepEqual(r.summary.byScope.explored, { findings: r.summary.byScope.explored.findings, auto: 2, proven: 1, notProven: 1, unreadable: 0, deferred: 0 }, JSON.stringify(r.summary.byScope));
  console.log(`byScope ${JSON.stringify(r.summary.byScope)}`);
  // The screenshot gate and the after evidence opened the state too.
  assert.ok(r.summary.visual === null || r.summary.visual.every((v) => !v.regressed.length));
  assert.ok(fix.evidence.after.excerpt?.includes('plan-note'), 'after: the element found in the signed-in state');
  console.log(`fix states: proven in ${signedIn.key} (${signedIn.state.label}); the hint fix rejected for its link`);

  // 3. The baseline reused from that run: same files, same explored states;
  // the same fix proven, and the summary says the baseline was reused.
  const again = mkdtempSync(join(tmpdir(), 'wrkr-fix-states-'));
  try {
    const r2 = await runFix({ repo: APP, out: again, states: STATES, test: null, visual: false, reuseBefore: out });
    assert.equal(r2.summary.baseline.reused, true, JSON.stringify(r2.summary.baseline));
    assert.equal(r2.summary.measurements[0].reused, out);
    assert.equal(r2.fixes.find((f) => f.fingerprint === note.fingerprint).status, 'proven');
    assert.equal(r2.fixes.find((f) => f.fingerprint === hint.fingerprint).status, 'rejected');
    // A different list of states: measured fresh, and said so.
    const other = join(again, 'other.states.json');
    const s = JSON.parse(readFileSync(STATES, 'utf8'));
    writeFileSync(other, JSON.stringify({ ...s, states: s.states.slice(0, 2) }));
    const r3 = await runFix({ repo: APP, out: join(again, 'r3'), states: other, test: null, visual: false, reuseBefore: out });
    assert.equal(r3.summary.baseline.reused, false);
    assert.match(r3.summary.baseline.notReused, /explored states differ/);
  } finally { rmSync(again, { recursive: true, force: true }); }
} finally { rmSync(out, { recursive: true, force: true }); }

// 4. The cascade (fix/test-data/states/cascade): the tagline takes its colour
// from ".home .banner p", which beats ".banner p" (vue3's tagline in slot 77).
// Both texts' colours are tokens the rule-based fixer may not move (they would
// cross their scale), so the fix agent gets them; a scripted model answers:
// both define --text-muted-strong, the date uses it in ".date", the tagline
// in the losing ".banner p" (a dead edit). The model must be shown the rule
// the browser applies; the date is proven, the tagline not, and the patch
// keeps the shared token but not the dead edit, measured again as delivered.
{
  const { MockProvider } = await import('./agent/providers.js');
  const CASCADE = join(HERE, 'test-data', 'states', 'cascade');
  const css = readFileSync(join(CASCADE, 'styles.css'), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const ln = (s) => css.findIndex((l) => l.includes(s)) + 1;
  const site = (a, b = a) => ({ file: 'styles.css', startLine: a, endLine: b, change: 'the colour' });
  const edit = (a, replacement) => ({ file: 'styles.css', startLine: a, endLine: a, replacement });
  const def = edit(ln('--text-light'), '  --text-light: #bbb;\n  --text-muted-strong: #757575;');
  const provider = new MockProvider((req) => {
    // (Asked for all named colours at once, it sets every line apart: this is about an edit that does nothing.)
    if (req.schema.required.includes('apart')) return { names: [], apart: [...req.user.matchAll(/^(\d+)\. `/gm)].map((m) => ({ line: Number(m[1]), why: 'on its own' })) };
    // (The second reader: it is shown every colour, and takes the new one.)
    if (req.schema.required.includes('belongs')) return { belongs: /^([A-Z])\. .*a new colour/m.exec(req.user)[1], why: 'it steps back' };
    const triage = req.schema.required.includes('difficulty');
    const tagline = /share your notes/.test(/^Rendered element: (.*)$/m.exec(req.user)?.[1] ?? '');
    if (triage) return { difficulty: 'hard', reason: 'CSS', risk: 'low', sites: [site(ln('--text-light')), tagline ? site(ln('margin: 0')) : site(ln('color: var(--text-light)'))] };
    return { outcome: 'fixed', altConfidence: 'n/a', explanation: 'a darker token', edits: [def, tagline ? edit(ln('margin: 0'), '  margin: 0;\n  color: var(--text-muted-strong);') : edit(ln('color: var(--text-light)'), '  color: var(--text-muted-strong);')] };
  });
  const out4 = mkdtempSync(join(tmpdir(), 'wrkr-fix-cascade-'));
  try {
    const r = await runFix({ repo: CASCADE, out: out4, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
    // The rule probe: the tagline's pack shows ".home .banner p" as the rule that sets the colour.
    const taglinePack = provider.calls.map((c) => c.req.user).find((u) => /^Rendered element: .*share your notes/m.test(u));
    assert.ok(taglinePack, 'the tagline went to the model');
    assert.match(taglinePack, /\(the rule that sets it, as the browser applies it\) ---\n\s*\d+\| \.home \.banner p \{/);
    const html = readFileSync(join(CASCADE, 'index.html'), 'utf8').split(/\r?\n/);
    const at = (s) => html.findIndex((l) => l.includes(s)) + 1;
    const date = r.fixes.find((f) => f.rule === 'axe/color-contrast' && f.at?.line === at('class="date"'));
    const tag = r.fixes.find((f) => f.rule === 'axe/color-contrast' && f.at?.line === at('share your notes'));
    assert.equal(date?.status, 'proven', JSON.stringify(date));
    assert.notEqual(tag?.status, 'proven', JSON.stringify(tag));
    // The trimming: the delivered patch has the shared token and the date's rule, not the tagline's dead line.
    const patch = readFileSync(join(out4, 'fixes.patch'), 'utf8');
    assert.match(patch, /^\+\s+--text-muted-strong: #757575;/m);
    assert.match(patch, /^-\s+color: var\(--text-light\);\n\+\s+color: var\(--text-muted-strong\);/m);
    assert.doesNotMatch(patch, /margin: 0;\n\+\s+color/);
    assert.match(tag.why, /its own edits are left out of the patch/);
    // ... and the trimmed set was measured again (a second confirm round).
    assert.ok(r.summary.measurements.some((m) => m.label === 'confirm-2'), JSON.stringify(r.summary.measurements.map((m) => m.label)));
    console.log(`cascade: date proven, tagline not, dead edit trimmed (${r.summary.repairs.proven} changes)`);
  } finally { rmSync(out4, { recursive: true, force: true }); }
}
