// Unit tests for the fix agent's pure parts (no browser, no model):
//   node fix/agent/test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { costOf } from './pricing.js';
import { Ledger, CapReached } from './ledger.js';
import { validateChange, newColour, dropRepeatedTokens } from './validate.js';
import { FixMemory, anonymise } from './memory.js';
import { nameRequest } from './names.js';
import { textWindows, textsOf } from './texts.js';
import { Taken } from './taken.js';
import { conventions, conventionsText } from './conventions.js';
import { FallbackProvider, MockProvider, ProviderError, closed } from './providers.js';
import { readTag, lineOf } from '../source.js';

let n = 0;
const test = async (name, fn) => { try { await fn(); n++; } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };

await test('pricing: cache and batch', () => {
  // 1M of each on Sonnet: 2 + 2.5 (write 1.25x) + 0.2 + 10
  assert.equal(costOf('claude-sonnet-5-5', { input: 1e6, cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 }), 14.7);
  assert.equal(costOf('claude-haiku-5-5', { input: 1e6, output: 1e6 }, { batch: true }), 0.3);
  assert.equal(costOf('no-such-model', { input: 1 }), null);
});

await test('ledger: cap stops before a call that could pass it', () => {
  const l = new Ledger({ cap: 0.01 });
  l.record({ task: 't', step: 'x', result: { model: 'claude-sonnet-5-5', provider: 'anthropic', usage: { input: 2000, output: 500 } } });
  assert.ok(Math.abs(l.spent - 0.009) < 1e-9);
  assert.throws(() => l.reserve(0.002), CapReached);
  l.reserve(0.0005);
  const sum = l.summary();
  assert.deepEqual([sum.calls, sum.paidBy], [1, 'your key']);
  assert.ok(Math.abs(sum.cost - 0.009) < 1e-9);
});

const repo = mkdtempSync(join(tmpdir(), 'wrkr-agent-test-'));
mkdirSync(join(repo, 'src'));
const jsx = `export default function A() {\n  return (\n    <div className="row">\n      <button className="icon-btn" onClick={save}><BookmarkIcon /></button>\n      <span>Filter</span>\n    </div>\n  );\n}\n`;
writeFileSync(join(repo, 'src/A.jsx'), jsx);
const win = [{ rel: 'src/A.jsx', file: join(repo, 'src/A.jsx'), from: 1, to: 8 }];
const site = [{ file: 'src/A.jsx', startLine: 4, endLine: 4, change: 'x' }];
const line4 = jsx.split('\n')[3];
const conv = { srOnly: null, i18n: null };

await test('texts: where they stand is found by the names the components use, in every language, and nothing else is taken for them', async () => {
  const app = mkdtempSync(join(tmpdir(), 'wrkr-texts-')), put = (rel, text) => { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); };
  try {
    const top = "<button onClick={close}><X /></button>\n<h2>{t('cart.title')}</h2>\n<p>{n ? t('cart.full') : t('cart.empty')}</p>", foot = "<p>{t('foot.rights')}</p>", call = /(?<![\w.$])t\(\s*['"`][\w.:-]+['"`]/g;
    put('package.json', '{\n  "name": "shop",\n  "title": "Shop"\n}\n');
    // Everything in one script, a language beside the other.
    put('src/words.ts', "export const words = {\n  en: { translation: {\n    foot: { rights: 'All rights reserved' },\n    cart: {\n      title: 'Your cart',\n      empty: 'Nothing here',\n      full: `Full`,\n    },\n  } },\n  hi: { translation: {\n    cart: { title: 'आपकी टोकरी', empty: 'कुछ नहीं', full: 'भरी' },\n    foot: { rights: 'सर्वाधिकार सुरक्षित' },\n  } },\n};\n");
    const one = await textsOf(app, [top, foot], call);
    assert.deepEqual(one.map((s) => [s.rel, s.prefix, s.at.size]), [['src/words.ts', 'en.translation', 4], ['src/words.ts', 'hi.translation', 4]]);
    const near = textWindows({ sets: one, call }, top, top);
    assert.deepEqual(near.map((w) => [w.from, w.to]), [[4, 8], [10, 12]], 'the cart, in both languages, and not the foot');
    assert.match(near[0].why, /src\/words\.ts, under `en\.translation`: it holds 3 of the 3 this component uses$/);
    assert.match(textWindows({ sets: one, call }, '<img src="a.png">', '<img src="a.png">')[0].why, /uses none/);
    const some = textWindows({ sets: [{ ...one[0], at: new Map([...one[0].at].slice(0, 2)) }, one[1]], call }, foot, top + foot);
    assert.match(some[0].why, /holds 2 of the 4 this component uses, lacks `cart\.full`, `cart\.empty`$/, 'said, and nobody leaves it out for that');
    rmSync(join(app, 'src/words.ts'));
    // A file for each language, in JSON and in YAML, the file's own name before the key.
    put('i/de/cart.json', '{\n  "title": "Dein Korb",\n  "empty": "Leer",\n  "full": "Voll"\n}\n'); put('i/fr/cart.yml', '# les mots\ntitle: Votre panier\nempty: Vide\nfull: Plein\n');
    assert.deepEqual((await textsOf(app, [top], call)).map((s) => [s.rel, s.at.get('cart.title').line]).sort(), [['i/de/cart.json', 2], ['i/fr/cart.yml', 2]]);
    // A key may be added, and what is there stays as it is.
    const file = join(app, 'i/de/cart.json'), w = [{ rel: 'i/de/cart.json', file, from: 1, to: 5, texts: true }], at = [{ file: 'i/de/cart.json', startLine: 1, endLine: 5 }], say = (replacement) => validateChange([{ file: 'i/de/cart.json', startLine: 4, endLine: 4, replacement }], at, w, { family: 'name', conv: { i18n: { fn: 't' } } });
    assert.ok((await say('  "full": "Voll",\n  "close": "Korb schließen"')).ok);
    assert.match((await say('  "full": "Randvoll"')).why, /changes a text that is there/);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

/** A project of these files: { app, taken, conv, agent, task(rel, needle, more) }. */
const project = async (files) => {
  const { Agent } = await import('./index.js'), app = mkdtempSync(join(tmpdir(), 'wrkr-names-'));
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(app, rel)), { recursive: true }); writeFileSync(join(app, rel), text); }
  const taken = await Taken.of(app), ctx = { root: app, index: { files: Object.entries(files).filter(([rel]) => /\.(svelte|tsx|vue)$/.test(rel)).map(([rel, text]) => ({ rel, text, kind: 'x' })), scriptStyles: [] }, sheets: [], tokens: () => new Map() }, conv = await conventions(app, ctx, taken);
  const agent = (...said) => { const asked = [], a = new Agent({ provider: { callMany: async (reqs) => reqs.map((r) => { asked.push(r); return { data: { outcome: 'fixed', altConfidence: 'n/a', explanation: 'e', edits: said.shift() }, usage: {}, model: 'm', provider: 'p' }; }) }, ledger: new Ledger({}), memory: null }); return Object.assign(a, { ctx, taken, conv, system: 's', asked }); };
  const task = async (a, rel, needle, sites, needs) => {
    const text = files[rel], at = lineOf(text, text.indexOf(needle)), t = { id: rel, rule: 'axe/button-name', family: 'name', rel, line: at.line, m: { rel, file: join(app, rel), text, tag: readTag(text, text.indexOf(needle)), ...at }, source: 'agent', instances: 1, pages: ['/'], findings: [{ fingerprint: rel }], pack: { text: 'q', images: [], windows: [{ rel, file: join(app, rel), from: at.line, to: at.line + 1 }] } };
    await a.namesOf(t);
    t.plan = { difficulty: 'easy', risk: 'low', reason: 'r', needs, sites: sites.map(([startLine, endLine]) => ({ file: rel, startLine, endLine, change: 'x' })) };
    a.lack(t, needs ?? []); a.allow(t);
    return t;
  };
  return { app, taken, conv, agent, task };
};

await test('names: a component that has no text function yet is shown where the project has it from, and may take it', async () => {
  const tile = "<script lang=\"ts\">\n  import { onDestroy } from 'svelte'\n  import { letters } from './letters'\n\n  export let tile\n  onDestroy(letters.clear)\n</script>\n\n<div role=\"button\" class=\"tile\">\n  {tile.letter}\n</div>\n";
  const p = await project({ 'package.json': '{ "devDependencies": { "@sveltejs/kit": "2", "sveltekit-i18n": "2", "svelte": "4" } }', 'src/lib/words/index.ts': "import i18n from 'sveltekit-i18n'\nexport const { t, locale } = new i18n({})\n", 'src/lib/words/en.json': '{ "main": { "back": "Back", "end": "Done" } }',
    'src/End.svelte': "<script>\n  import { t } from '$lib/words'\n</script>\n<button>{$t('main.back')}</button>\n", 'src/deep/Top.svelte': "<script>\n  import { t } from '../lib/words'\n</script>\n<h1>{$t('main.end')}</h1>\n", 'src/letters.ts': 'export const letters = { clear() {} }\n', 'src/Tile.svelte': tile });
  try {
    // Which library it is, the import says; the look of `$t(...)` says nothing of it.
    assert.deepEqual([p.conv.i18n.library, p.conv.i18n.fn, p.conv.i18n.uses], ['sveltekit-i18n', '$t', 2]);
    assert.match(conventionsText(p.conv), /i18n: function \$t, 2 uses \(sveltekit-i18n\)\..*\n  `\$t`: 2 files use it\. They have it by `import \{ t \} from '\$lib\/words'` \(1\); or by `import \{ t \} from '\.\/lib\/words'` \(1\)\./);
    const label = { file: 'src/Tile.svelte', startLine: 9, endLine: 9, replacement: "<div role=\"button\" aria-label={$t('main.back')} class=\"tile\">" }, take = { file: 'src/Tile.svelte', startLine: 3, endLine: 3, replacement: "  import { letters } from './letters'\n  import { t } from '$lib/words'" };
    const a = p.agent([label], [label, take]), t = await p.task(a, 'src/Tile.svelte', '<div', [[9, 9]]);
    assert.match(t.pack.text, /--- src\/Tile\.svelte lines 2-3 \(where this file takes its names from; you may add an import: these lines are in every plan already\) ---\n   2\|   import \{ onDestroy \}/);
    assert.match(t.pack.text, /This place does not have `\$t` yet\. `\$t`: 2 other files use it\. They have it by `import \{ t \} from '\$lib\/words'`.* An edit that uses it has to add that here too\./);
    // Without the import the build would fall over; it is said before that, and the second try has it.
    await a.change([t]);
    assert.match(a.asked[1].user, /Result: edit rejected before the build: `t` is used on line 9 of src\/Tile\.svelte, and nothing there gives it\. `t`: 2 other files use it/);
    assert.deepEqual([t.status, t.edits.length], ['review', 2], t.why);
    // An import may come in there, and nothing else may change.
    const say = async (replacement) => (await validateChange([{ ...take, replacement }], t.plan.sites, t.pack.windows, { family: 'name', conv: p.conv })).why;
    assert.match(await say("  import { t } from '$lib/words'"), /takes away the import of `letters`/);
    assert.match(await say(`${take.replacement}\n  let more = 1`), /changes something else/);
  } finally { rmSync(p.app, { recursive: true, force: true }); }
});

await test('names: one that a hook gives is added in the function, and a name every file has without saying so is not asked for', async () => {
  const row = `import React from 'react';\nimport { go } from './go';\n\nexport function Row({ row }) {\n  const at = row.at;\n${Array.from({ length: 20 }, (_, i) => `  go(${i});\n`).join('')}  return (\n    <li>\n      <button onClick={() => go(at)} />\n    </li>\n  );\n}\n`;
  const p = await project({ 'package.json': '{ "dependencies": { "react-i18next": "14" } }', 'src/go.ts': 'export const go = (n) => n;\n', 'src/A.tsx': "import { useTranslation } from 'react-i18next';\nexport function A() {\n  const { t } = useTranslation();\n  return <p title={t('a.b')}>{format(1)}</p>;\n}\n", 'src/Row.tsx': row });
  try {
    const at = row.split('\n').findIndex((l) => l.includes('<button')) + 1, label = { file: 'src/Row.tsx', startLine: at, endLine: at, replacement: "      <button aria-label={t('a.b')} title={format(2)} onClick={() => go(at)} />" };
    const a = p.agent([{ file: 'src/Row.tsx', startLine: 2, endLine: 2, replacement: "import { go } from './go';\nimport { useTranslation } from 'react-i18next';" }, { file: 'src/Row.tsx', startLine: 4, endLine: 4, replacement: 'export function Row({ row }) {\n  const { t } = useTranslation();' }, label]);
    const t = await p.task(a, 'src/Row.tsx', '<button', [[at, at]], ['t', 'useWidth', 'go']);
    assert.match(t.pack.text, /by `import \{ useTranslation \} from 'react-i18next'` and, in the component, `const \{ t \} = useTranslation\(\);` \(1\)\./);
    assert.match(t.pack.text, /--- src\/Row\.tsx lines 4-5 \(where the function this place is in begins/);
    assert.match(t.pack.text, /`useWidth`: no other file of the project uses it\./, 'asked for by the plan, and not there');
    assert.doesNotMatch(t.pack.text, /does not have `go`/);
    await a.change([t]);
    assert.deepEqual([t.status, t.edits?.length], ['review', 3], t.why);
  } finally { rmSync(p.app, { recursive: true, force: true }); }
});

await test('names: two controls of one file bring the import once', async () => {
  const { Agent } = await import('./index.js'), a = new Agent({ provider: null, ledger: new Ledger({}), memory: null }), file = join(repo, 'src/A.jsx');
  const task = (id, start) => ({ id, status: 'planned', source: 'agent', family: 'name', rule: 'axe/button-name', rel: 'src/A.jsx', line: 1, m: { rel: 'src/A.jsx', col: 1, tag: { start, end: start + 3 } }, findings: [{ fingerprint: id }], edits: [{ file, rel: 'src/A.jsx', start: 0, end: 0, text: "import { t } from './t';\n", line: 1 }, { file, rel: 'src/A.jsx', start, end: start, text: ` ${id}`, line: 1 }] });
  Object.assign(a, { ctx: null, tasks: [task('x', 40), task('y', 60)] });
  const [x, y] = a.merge([{ fingerprint: 'x', mode: 'suggest' }, { fingerprint: 'y', mode: 'suggest' }]);
  assert.deepEqual([x.mode, y.mode, new Set([...x.edits, ...y.edits]).size], ['auto', 'auto', 3], JSON.stringify([x.agent, y.agent]));
});

await test('a question for a name says which line is the control', () => {
  const { user } = nameRequest({ page: { title: 'Board', route: '/' }, controls: [{ effect: ['opens a dialog'], tag: 'button', source: '  51| <kbd>K</kbd>\n> 52| <button>', line: 52 }] });
  assert.match(user, /Written at line 52, marked with ">"/);
});

await test('validate: a minimal in-plan edit', async () => {
  const v = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('onClick', 'aria-label="Save recipe" onClick') }], site, win, { family: 'name', conv });
  assert.ok(v.ok, v.why);
  assert.equal(v.edits.length, 1);
  assert.equal(v.edits[0].text, 'aria-label="Save recipe" ');
});

await test('validate: outside the plan / the window', async () => {
  const v = await validateChange([{ file: 'src/A.jsx', startLine: 5, endLine: 5, replacement: '      <span>x</span>' }], site, win, { family: 'name', conv });
  assert.match(v.why, /outside its plan/);
  const w = await validateChange([{ file: 'src/B.jsx', startLine: 1, endLine: 1, replacement: 'x' }], site, win, { family: 'name', conv });
  assert.match(w.why, /outside the source/);
});

await test('validate: visible text, attributes, parse', async () => {
  const s5 = [{ file: 'src/A.jsx', startLine: 4, endLine: 5, change: 'x' }];
  const t = await validateChange([{ file: 'src/A.jsx', startLine: 5, endLine: 5, replacement: '      <span>Filter recipes</span>' }], s5, win, { family: 'label', conv });
  assert.match(t.why, /visible text/);
  const c = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('icon-btn', 'icon-button') }], site, win, { family: 'name', conv });
  assert.match(c.why, /changes `className/);
  const p = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('</button>', '</button') }], site, win, { family: 'name', conv });
  assert.ok(!p.ok);
  // style rules may change class/style
  const s = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('icon-btn"', 'icon-btn" style={{ minWidth: 24 }}') }], site, win, { family: 'target', conv });
  assert.ok(s.ok, s.why);
});

await test('validate: a colour written plainly, by name, and a name given a new value', async () => {
  const css = `:root {\n  --text: #333;\n  --text-light: #bbb;\n}\n.date {\n  color: var(--text-light);\n}\n`;
  writeFileSync(join(repo, 'src/a.css'), css);
  const cw = [{ rel: 'src/a.css', file: join(repo, 'src/a.css'), from: 1, to: 7 }];
  const all = [{ file: 'src/a.css', startLine: 1, endLine: 7, change: 'x' }];
  const ok = await validateChange([{ file: 'src/a.css', startLine: 6, endLine: 6, replacement: '  color: var(--text);' }], all, cw, { family: 'contrast', conv });
  assert.ok(ok.ok, ok.why);
  const lit = await validateChange([{ file: 'src/a.css', startLine: 6, endLine: 6, replacement: '  color: #757575;' }], all, cw, { family: 'contrast', conv });
  assert.deepEqual([lit.ok, newColour(lit.edits, '#bbb')], [true, { was: '#bbb', now: '#757575', plain: true, renewed: [] }], 'not refused: said, and decided by a person');
  const tok = await validateChange([{ file: 'src/a.css', startLine: 3, endLine: 3, replacement: '  --text-light: #757575;' }], all, cw, { family: 'contrast', conv });
  assert.deepEqual([tok.ok, newColour(tok.edits, '#bbb').renewed], [true, ['--text-light']]);
  const add = await validateChange([{ file: 'src/a.css', startLine: 3, endLine: 6, replacement: '  --text-light: #bbb;\n  --text-light-strong: #757575;\n}\n.date {\n  color: var(--text-light-strong);' }], all, cw, { family: 'contrast', conv });
  assert.ok(add.ok, add.why);
  assert.deepEqual(newColour(add.edits, '#bbb'), { was: '#bbb', now: '#757575', plain: false, renewed: [] });
  const inline = await validateChange([{ file: 'src/A.jsx', startLine: 5, endLine: 5, replacement: '      <span style={{ color: \'#757575\' }}>Filter</span>' }], [{ file: 'src/A.jsx', startLine: 5, endLine: 5 }], win, { family: 'contrast', conv });
  assert.ok(inline.ok, inline.why);
  // An edit given as offsets (a fix memory template) is read by its whole lines.
  const d = css.indexOf('var(--text-light)', css.indexOf('.date')), at = { file: join(repo, 'src/a.css'), start: d, end: d + 'var(--text-light)'.length };
  assert.deepEqual([newColour([{ ...at, text: '#757575' }], '#bbb').plain, newColour([{ ...at, text: 'var(--text)' }], '#bbb', new Map([['--text', '#333']])).now], [true, '#333']);
  // vue3 run 3: a rule dropped into :root by closing and reopening it.
  const split = await validateChange([{ file: 'src/a.css', startLine: 2, endLine: 2, replacement: '  --text: #333;\n  --text-strong: #757575;\n}\n.date { color: var(--text-strong); }\n:root {' }], all, cw, { family: 'contrast', conv });
  assert.match(split.why, /closes the block/);
});

await test('merge: a token two fixes define is defined once', () => {
  const a = { rel: 'a.css', start: 10, end: 10, text: '\n  --muted-strong: #757575;', id: 1 };
  const b = { rel: 'a.css', start: 30, end: 30, text: '\n  --muted-strong: #757575;\n  --other: #123456;' };
  const c = { rel: 'a.css', start: 50, end: 60, text: 'var(--muted-strong)' };
  const r = dropRepeatedTokens([b, c], [a]);
  assert.deepEqual(r.edits.map((e) => e.text), ['\n  --other: #123456;', 'var(--muted-strong)']);
  assert.deepEqual(r.uses, [a]); // proved and delivered with the definition it relies on
  assert.equal(dropRepeatedTokens([{ ...a, text: '\n  --muted-strong: #767676;' }], [a]).conflict, 'it defines --muted-strong as #767676, another fix as #757575');
  assert.deepEqual(dropRepeatedTokens([{ ...a, id: 2 }], [a]).edits, []);
  // A new token with the value of one another fix added is that token (slot 77: two at #757575);
  // its uses become whole lines, renamed.
  const f = join(repo, 'src/t.css');
  const css = ':root {\n  --text-light: #bbb;\n}\nfooter .attribution {\n  color: var(--text-light);\n}\n';
  writeFileSync(f, css);
  const first = { file: f, rel: 'src/t.css', start: css.indexOf('}'), end: css.indexOf('}'), text: '  --text-muted-strong: #757575;\n', id: 7 };
  const at = css.indexOf('light);') + 'light'.length;
  const def2 = { file: f, rel: 'src/t.css', start: css.indexOf('}'), end: css.indexOf('}'), text: '  --text-light-strong: #757575;\n' };
  const use2 = { file: f, rel: 'src/t.css', start: at, end: at, text: '-strong' };
  const t2 = dropRepeatedTokens([def2, use2], [first]);
  assert.deepEqual(t2.edits.map((e) => e.text), ['  color: var(--text-muted-strong);']);
  assert.deepEqual(t2.uses, [first]);
});

await test('validate: i18n repos route new text through their function', async () => {
  const ci = { srOnly: null, i18n: { fn: 't', name: 'i18next' } };
  const lit = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('onClick', 'aria-label="Save" onClick') }], site, win, { family: 'name', conv: ci });
  assert.match(lit.why, /through t/);
  const ok = await validateChange([{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('onClick', "aria-label={t('recipe.save')} onClick") }], site, win, { family: 'name', conv: ci });
  assert.ok(ok.ok, ok.why);
});

await test('validate: an attribute on a line of its own is an attribute', async () => {
  const text = '<template>\n  <input\n    placeholder="Name"\n    @keyup="go"\n  >\n  <p>Hi</p>\n</template>\n', file = join(repo, 'src/F.vue');
  writeFileSync(file, text);
  const w = [{ rel: 'src/F.vue', file, from: 1, to: 7 }], at = (n) => [{ file: 'src/F.vue', startLine: n, endLine: n, change: 'x' }], edit = (n, replacement) => validateChange([{ file: 'src/F.vue', startLine: n, endLine: n, replacement }], at(n), w, { family: 'label', conv });
  const ok = await edit(3, '    placeholder="Name"\n    aria-label="Name"');
  assert.ok(ok.ok, ok.why);
  assert.match((await edit(4, '    @keyup="stop"')).why, /it changes `@keyup="go"`/);
  assert.match((await edit(6, '  <p>Hello</p>')).why, /visible text/);
});

await test('fields: a second reader says what a field asks for, and what was written is compared', async () => {
  const { fieldRequests, written } = await import('./fields.js');
  const edit = (oldLines, newLines) => [{ oldLines, newLines }];
  assert.deepEqual(written(edit('<input\n  type="text">', '<input\n  type="text"\n  autocomplete="email"\n  aria-label="Email">')), { autocomplete: 'email', 'aria-label': 'Email' });
  assert.deepEqual(written(edit('<input type="text" />', '<input type="text" autoComplete="username" />')), { autocomplete: 'username' });
  assert.equal(written(edit('<input type="text">', '<input type="email" autocomplete="email">')), null, 'something else changed too');
  assert.equal(written(edit('<input>', '<input :aria-label="t(1)">')), null, 'only the running app knows it');
  const seen = { title: 'Sign up', address: '/register', headings: ['Sign up'], form: 'Sign up', it: 0, fields: [{ kind: 'text', placeholder: 'Your Name' }, { kind: 'email', placeholder: 'Email' }] };
  const [token, name] = fieldRequests({ autocomplete: 'username', 'aria-label': 'Your name' }, seen, 'x');
  assert.doesNotMatch(token.request.user, /username/, 'it is not told what was written');
  assert.deepEqual([token.right({ answer: 'name', why: 'a display name' }).ok, token.right({ answer: 'Username' }).ok], [false, true]);
  const at = /^([A-Z])\. .*Your Name/m.exec(name.request.user)[1];
  assert.deepEqual([name.right({ answer: at }).ok, name.right({ answer: at === 'A' ? 'B' : 'A' }).ok, name.right({ answer: 'none' }).ok], [true, false, false]);
  assert.match(fieldRequests({ 'aria-label': 'Search' }, { ...seen, fields: seen.fields.slice(0, 1) }, 'x'), /only field/);
  const [lang] = fieldRequests({ lang: 'en' }, { title: 'Hi', address: '/', text: 'Some words' }, 'x');
  assert.deepEqual([lang.right({ answer: 'en-GB' }).ok, lang.right({ answer: 'de' }).ok, lang.right(null).ok], [true, false, false]);
});

await test('mismatch: the other name goes only when a reader finds what the control does from its text', async () => {
  const { Agent } = await import('./index.js');
  const effectText = ['opened the page /login'], all = [effectText, ['added one to a number'], ['opened a menu']];
  // The answer is found by what the thing is, as a reader would: the letters are drawn by lot.
  const run = async (excerpt, picks, effect = effectText) => {
    const asked = [], a = new Agent({ ledger: { reserve() {}, record() {} }, provider: { callMany: async (reqs) => reqs.map((q) => { asked.push(q.user); return { data: { picks: [{ name: 1, does: picks && new RegExp(`^([A-Z])\\. ${picks}`, 'm').exec(q.user)[1] || 'none' }] } }; }) } });
    const drop = { rel: 'a.html', start: 1, end: 2, text: '' }, t = { id: 'x', findings: [{ evidence: { excerpt } }], det: [{ drop }] };
    a.ctx = { pressed: () => effect && { page: '/', effect } };
    await a.shown([t], new Map([['/', { route: '/', title: 'Shop', all }]]));
    return { t, asked, drop };
  };
  const yes = await run('<a href="#/login" aria-label="login page">Sign in</a>', 'opened the page');
  assert.deepEqual([yes.t.status, yes.t.edits], ['planned', [yes.drop]]);
  assert.match(yes.asked[0], /"Sign in"/);
  assert.doesNotMatch(yes.asked[0], /login page/, 'the reader is not told the other name');
  const count = await run('<button aria-label="Favorite article"><i></i> 2</button>', null);
  assert.deepEqual([count.t.status, count.t.edits], ['needs-human', undefined]);
  assert.match(count.t.why, /only the text "2" could not say what it does/);
  assert.match((await run('<a aria-label="login">Sign in</a>', 'opened a menu')).t.why, /expected something else: opened a menu/);
  // Nothing seen, or nothing shown: nobody is asked, and it stays as it is.
  for (const r of [await run('<a aria-label="login">Sign in</a>', 'x', null), await run('<a aria-label="login"><i></i></a>', 'x')]) assert.deepEqual([r.t.status, r.asked.length], ['needs-human', 0]);
});

await test('an answer that contradicts what is known goes back once with that shown, and is somebody\'s after it', async () => {
  const { Agent } = await import('./index.js'), { misquoted, offList, unshown } = await import('./facts.js');
  const effect = ['goes to /register'], all = [effect, ['leads to https://example.test/'], ['opens a menu']];
  const run = async (say) => {
    const asked = [], a = new Agent({ ledger: { reserve() {}, record() {} }, provider: { callMany: async (reqs) => reqs.map((q) => { asked.push(q.user); const x = say[asked.length - 1]; return x ? { data: { picks: [{ name: 1, does: new RegExp(`^([A-Z])\\. ${x}`, 'm').exec(q.user)[1] }] } } : { error: new Error('nobody answered') }; }) } });
    const t = { id: 'x', findings: [{ evidence: { excerpt: '<a aria-label="article">Need an account?</a>' } }], det: [{ drop: { rel: 'a', start: 1, end: 2, text: '' } }] };
    a.ctx = { pressed: () => ({ page: '/', effect }) };
    await a.shown([t], new Map([['/', { route: '/', title: 'Conduit', all }]]));
    return { t, asked };
  };
  // Taken for something else is an answer, and no slip: nobody is told so and asked again, for a name is heard once.
  const no = await run(['leads to', 'goes to']);
  assert.deepEqual([no.asked.length, no.t.status], [1, 'needs-human']);
  assert.match(no.t.why, /expected something else: leads to https:\/\/example\.test\//);
  assert.deepEqual(await run(['goes to']).then((r) => [r.asked.length, r.t.status]), [1, 'planned']);

  assert.equal(misquoted({ user: 'The label says \'E-mail  address\'.' }, 'It says "e-mail address".'), null);
  assert.match(misquoted({ user: 'The label says "Email".' }, 'It says "Phone number".'), /"Phone number"/);
  assert.equal(misquoted({ user: 'Look.', images: [{}] }, 'It says "Phone number".'), null, 'it may stand in the picture');
  assert.deepEqual([offList('b.', 2), offList('none', 2), offList('C', 2)], [null, null, '"C" is no letter of the list']);
  const windows = [{ rel: 'a.css', from: 10, to: 20 }], plan = (startLine, file = 'a.css') => ({ difficulty: 'easy', sites: [{ file, startLine, endLine: startLine }] });
  assert.equal(unshown(plan(12), windows), null);
  assert.match(unshown(plan(40), windows), /line 40 to 40 of a\.css was not shown/);
  assert.match(unshown(plan(12, 'b.css'), windows), /b\.css/);
});

await test('signs: one that tells nothing is no fault, one that tells something is a fault, and nobody guesses', async () => {
  const { Agent } = await import('./index.js');
  const f = { evidence: { excerpt: '<i>●</i>', styles: { color: 'rgb(200, 200, 200)' } }, measure: { is: 1.6, needs: 4.5 } }, image = { data: '', width: 10, height: 10 };
  const run = async (tells, live = { image }) => { const asked = [], t = { id: 's', sign: true, findings: [f], live, pack: { text: 'P', images: [] } }, a = new Agent({ ledger: { reserve() {}, record() {} }, provider: { name: 'x', callMany: async (reqs) => reqs.map((q) => { asked.push(q.user); return { data: { tells, why: 'the word says it' } }; }) } }); await a.signs([t]); return { t, asked }; };
  const no = await run('no'), yes = await run('yes');
  assert.match(no.asked[0], /contrast 1\.6:1, where a text needs 4\.5:1/);
  assert.deepEqual([no.t.status, yes.t.status, (await run('cannot tell')).t.status], ['no-fault', undefined, 'needs-human']);
  assert.match(yes.t.pack.text, /what is missed by those who cannot see it: the word says it/);
  const blind = await run('no', {});
  assert.deepEqual([blind.t.status, blind.asked.length], ['needs-human', 0]);
});

await test('names: every place a name goes to counts, and what was not the same or not seen at one is handed over', async () => {
  const { Agent } = await import('./index.js');
  const page = { route: '/', title: 'Shop', names: [], unseen: 1, all: [['opens a menu'], ['adds one'], ['goes to /; shows "Home"']] }, pages = new Map([['/', page], ['/b', { ...page, route: '/b', unseen: 0 }]]);
  const text = '<button class="x"><i></i></button>', m = { rel: 'a.html', file: 'a.html', text, tag: readTag(text, 0), ...lineOf(text, 0) };
  const at = (page, ...effect) => ({ page, effect }), run = async (l, does = 'opens a menu') => {
    const asked = [], provider = { callMany: async (reqs) => reqs.map((q) => { asked.push(q.user); return { model: 'm', provider: 'p', data: /Give every control/.test(q.user) ? { names: [...q.user.matchAll(/^Control (\d+)/gm)].map((x) => ({ control: Number(x[1]), name: 'Open menu' })) } : { picks: [...q.user.matchAll(/^(\d+)\. "/gm)].map((x) => ({ name: Number(x[1]), does: new RegExp(`^([A-Z])\\. ${does}`, 'm').exec(q.user)?.[1] ?? 'none' })) } }; }) };
    const a = new Agent({ provider, ledger: new Ledger({}) }), t = { id: 'n', rule: 'axe/button-name', family: 'name', rel: 'a.html', line: 1, m, findings: [{ fingerprint: 'f', tag: 'button' }], pack: { images: [], windows: [{ from: 1, to: 1 }] } };
    a.ctx = { pressed: () => ({ ...l[0], places: l }) };
    await a.names([t], pages);
    return { t, asked };
  };
  const same = await run([at('/', 'opens a menu'), at('/b', 'opens a menu')]);
  assert.deepEqual([same.t.status, same.asked.length], ['planned', 3], 'asked for once, and tested on both pages');
  assert.match(same.t.explanation, /the same at each of its 2 places.*among 3 things the controls of this page do, on each of the 2 pages/);
  assert.match(same.t.judged, /among 3 things; what 1 other control there do was not seen/);
  // It opens the menu here and removes something there: "Open menu" would be right in one place only.
  const other = await run([at('/', 'opens a menu'), at('/b', 'takes away "Milk"')]);
  assert.deepEqual([other.t.status, other.t.review, other.t.judged, other.asked.length, other.t.edits.length], ['review', true, null, 1, 1], 'nobody is asked whether it is right');
  assert.match(other.asked[0], /also draws it on \/b; there it takes away "Milk"/);
  assert.match(other.t.explanation, /at 1 of them that is not so, or not known: \/b: takes away "Milk"/);
  const unseen = await run([at('/', 'opens a menu'), { page: '/c', effect: null, why: 'something lies on it' }]);
  assert.deepEqual([unseen.t.status, /\/c: something lies on it/.test(unseen.t.explanation)], ['review', true]);
  const idle = await run([at('/', 'opens a menu'), at('/c')]);
  assert.deepEqual([idle.t.status, /\/c: nothing was seen to happen/.test(idle.t.explanation)], ['review', true]);
  // Two pages word the same way out differently: it leads to the same place.
  const { kindOf } = await import('../press.js');
  assert.equal(kindOf(['goes to /', 'shows "Home"']), kindOf(['goes to /']));
  // A name taken for something else goes back once.
  const wrong = await run([at('/', 'opens a menu')], 'adds one');
  assert.deepEqual([wrong.t.status, wrong.asked.length], ['review', 4]);
  assert.match(wrong.t.explanation, /expected something else: adds one/);
});

await test('fields and pictures: asked for every place, and one that was not seen is handed over', async () => {
  const { Agent } = await import('./index.js'), { pictureRequests } = await import('./pictures.js'), { answer } = await import('./fields.js');
  const form = (label) => ({ title: 'x', address: '/', headings: [], form: null, it: 0, fields: [{ kind: 'text', label }, { kind: 'text', label: 'Town' }] });
  const run = async (places) => {
    const asked = [], a = new Agent({ provider: { callMany: async (reqs) => reqs.map((q) => { asked.push(q.user); return { model: 'm', provider: 'p', data: { answer: /"Email"/.test(q.user) ? 'email' : 'name', why: 'w' } }; }) }, ledger: new Ledger({}) });
    const t = { id: 'f', rule: 'wrkr/autocomplete-missing', family: 'autocomplete', source: 'agent', status: 'review', review: true, findings: [], edits: [{ oldLines: '<input>', newLines: '<input autocomplete="email">' }], live: { places } };
    await a.fields([t]);
    return { t, asked };
  };
  const both = await run([{ page: '/', seen: form('Email') }, { page: '/b', seen: form('Email') }]);
  assert.deepEqual([both.t.status, both.asked.length], ['planned', 1], 'the same question is asked once');
  assert.match(both.t.judged, /at each of its 2 places/);
  const other = await run([{ page: '/', seen: form('Email') }, { page: '/b', seen: form('Name') }]);
  assert.deepEqual([other.t.status, other.asked.length], ['review', 2]);
  assert.match(other.t.second, /said name/);
  assert.match((await run([{ page: '/', seen: form('Email') }, { page: '/b', seen: null }])).t.second, /could not be found again on the page \(\/b\)/);
  // One picture on three pages: the readers saw the first, and that is said.
  const one = new Agent({ provider: { callMany: async (reqs) => reqs.map(() => ({ model: 'm', provider: 'p', data: { lost: false, what: '', why: 'w' } })) }, ledger: new Ledger({}) });
  const logo = { id: 'p', rule: 'axe/image-alt', family: 'alt', source: 'agent', status: 'review', review: true, findings: [], edits: [{ oldLines: '<img>', newLines: '<img alt="">' }], live: { places: [{}, {}, {}], picture: { title: 'x', address: '/', nth: 1, of: 2, looks: 1, places: 3, unseen: 0, with: { width: 10, height: 10 }, without: { width: 10, height: 10 } } } };
  await one.fields([logo]);
  assert.deepEqual([logo.status, logo.judged], ['planned', 'a second AI, shown the page with and without the picture, missed nothing, asked at the first of its 3 places']);
  const pic = { title: 'x', address: '/', nth: 1, of: 2, looks: 1, places: 3, unseen: 0, sheet: {}, which: 1, pictures: 2 };
  assert.match(pictureRequests({ alt: '' }, { ...pic, looks: 2 }, answer), /2 different pictures/);
  assert.match(pictureRequests({ alt: 'x' }, { ...pic, unseen: 1 }, answer), /at 1 of its 3 places/);
});

await test('one task our own code falls over is told as that, and the others keep what they have', async () => {
  const { Agent } = await import('./index.js');
  const tag = (needle) => ({ rel: 'src/A.jsx', file: join(repo, 'src/A.jsx'), text: jsx, tag: readTag(jsx, jsx.indexOf(needle)), ...lineOf(jsx, jsx.indexOf(needle)) });
  const make = (id, more) => ({ id, rule: 'wrkr/target-too-small', family: 'target', rel: 'src/A.jsx', line: 4, m: tag('<button'), source: 'agent', instances: 1, pages: ['/'], findings: [{ fingerprint: id, measure: { needs: 24 } }], pack: { text: 't', windows: win, images: [] }, ...more });
  const edit = { data: { outcome: 'fixed', altConfidence: 'high', explanation: 'e', edits: [{ file: 'src/A.jsx', startLine: 4, endLine: 4, replacement: line4.replace('icon-btn"', 'icon-btn" style={{ minWidth: 24 }}') }] }, model: 'm', provider: 'p' };
  const a = new Agent({ provider: { callMany: async (reqs) => reqs.map(() => edit) }, ledger: new Ledger({}) });
  a.conv = conv; a.system = 's'; a.taken = await Taken.of(repo);
  // A name that was written from what its control does has no plan: when its proof fails there is no other to try.
  const name = make('n', { status: 'failed', edits: [{}] }), size = make('s', { status: 'failed', edits: [{}], plan: { sites: site } });
  a.tasks = [name, size];
  const again = await a.retry(new Map([['n', 'a test failed'], ['s', 'too small still']]), null);
  assert.deepEqual([again.map((t) => t.id), name.status, size.status], [['s'], 'failed', 'planned']);
  // One whose lines cannot be read any more, before its question is written and after the answer has come.
  const good = make('g', { plan: { sites: site } }), before = make('b', { plan: null, pack: null }), after = Object.defineProperty(make('a', { plan: { sites: site } }), 'lastEdit', { set() { throw new Error('no such line'); } });
  await a.change([before, after, good]);
  assert.deepEqual([before, after, good].map((t) => t.status), ['failed', 'failed', 'planned']);
  assert.match(after.why, /^the fixer itself failed here: no such line/);
  assert.match(before.why, /^the fixer itself failed here: /);
  // The same while the set is put together.
  const bad = make('x', { status: 'planned', edits: null });
  a.tasks = [bad, good];
  const merged = a.merge(['x', 'g'].map((fingerprint) => ({ fingerprint, mode: 'suggest', advice: 'a' })));
  assert.deepEqual(merged.map((f) => [f.mode, f.agent?.status ?? null]), [['suggest', 'failed'], ['auto', null]]);
  assert.match(merged[0].agent.why, /^the fixer itself failed here/);
  // And when it falls before any task was looked at: the repairs that need no model are kept.
  const given = [{ fingerprint: 'q', mode: 'auto', edits: [] }];
  const none = new Agent({ provider: null, ledger: new Ledger({}) });
  assert.deepEqual(await none.propose({ report: null, ctx: null, fixes: given }), given);
  assert.match(none.summary(() => null).failed, /^the fixer itself failed here/);
});

await test('a report our own code falls over loses no change, and a bench says which project fell', async () => {
  const { inWords } = await import('../index.js'), { fell } = await import('../bench/answers.mjs');
  const [text, why] = inWords({ summary: {}, fixes: [] }, {}, '/p/.wrkr/fix');
  assert.match(why, /undefined/);
  assert.match(text, /Nothing is lost\. In \/p\/\.wrkr\/fix: the proven changes are in fixes\.patch/);
  const said = [], was = console.error; console.error = (s) => said.push(s);
  try { assert.equal(fell([{ name: 'a' }, { name: 'b', error: 'x is undefined\nat y' }]), 1); } finally { console.error = was; }
  assert.deepEqual(said, ['FELL OVER: b: x is undefined']);
});

await test('a bench answer belongs to the whole question: another word, form or picture is another question', async () => {
  const { Answers } = await import('../bench/answers.mjs'), dir = mkdtempSync(join(tmpdir(), 'wrkr-answers-'));
  try {
    const a = new Answers(dir, 'app'), q = { system: 's', user: 'Finding: r\nWritten at a.css:3\ntext', schema: { required: ['edits'] }, images: [{ data: 'AAAA' }] }, id = a.id(q);
    for (const [what, more] of [['the rules', { system: 's2' }], ['the text', { user: `${q.user} more` }], ['the form', { schema: { required: ['edits'], more: 1 } }], ['the picture', { images: [{ data: 'AAAB' }] }], ['no picture', { images: [] }]]) assert.notEqual(a.id({ ...q, ...more }), id, what);
    writeFileSync(join(dir, 'app', `${id}.json`), '{"edits":[]}');
    const [same, other] = await a.callMany([{ ...q }, { ...q, user: `${q.user} more` }]);
    assert.deepEqual(same.data, { edits: [] });
    assert.match(other.error.message, /^nobody answered edit-/);
    assert.deepEqual([a.open, a.unasked()], [1, []]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

await test('press: when the time is over no page is opened any more', async () => {
  const { press } = await import('../press.js');
  assert.deepEqual(await press({ browser: null, url: 'http://a', controls: ['#x'], until: 1, over: '120 seconds for further places were over' }), [{ path: '#x', effect: null, why: 'not pressed: 120 seconds for further places were over' }]);
});

await test('press: what is seen is told as it looks, and an emptied page as that', async () => {
  const { effectOf, mostOf } = await import('../press.js'), { PNG } = await import('pngjs');
  const p = new PNG({ width: 4, height: 1 });
  p.data.set([0, 0, 0, 255, 242, 242, 242, 255, 242, 242, 242, 255, 9, 9, 9, 255]);
  assert.equal(mostOf(PNG.sync.write(p)), '#f2f2f2');
  const side = (lines, more = {}) => ({ snap: { path: '/', lines, controls: [], asked: [] }, problems: {}, set: [], away: [], opened: [], sent: [], asked: [], more: { dialogs: [], colour: '#ffffff', empty: false, leads: null, focus: null, ...more } }), effect = (a, b) => effectOf({ before: a, after: b }, { before: a, after: b });
  assert.deepEqual(effect(side(['3', 'Send']), side([], { empty: true, colour: null })), ['takes away everything: the page is empty']);
  assert.deepEqual(effect(side(['3']), side(['3'], { colour: '#f2f2f2' })), ['changes the colour that most of the screen has from #ffffff to #f2f2f2']);
  assert.deepEqual([effect(side(['3']), side(['3'])), effect(side(['3'], { leads: '/' }), side(['3']))], [[], ['goes to /']]);
  // What the page does with nothing pressed is not what the control does; the one time it did not do it says nothing.
  const press = { before: side(['3']), after: side(['3', 'S', 'Cart'], { colour: '#f2f2f2' }) }, quiet = { before: side(['3']), after: side(['3']) }, dances = { before: side(['3']), after: side(['3', 'S'], { colour: '#f2f2f2' }) };
  assert.deepEqual(effectOf(press, press, new Set(), [quiet, dances]), ['shows "Cart"']);
  assert.deepEqual(effectOf(dances, dances, new Set(), [dances, quiet]), [], 'a control that does nothing does nothing, whatever dances');
  assert.equal(effectOf(press, press, new Set(), [quiet, quiet]).length, 2);
});

await test('contrast: which colour belongs to a text, a second reader says who was not told which one was written', async () => {
  const { newColour } = await import('./validate.js'), { belongsRequest, choices } = await import('./colours.js');
  const known = new Map([['--muted', '#767676'], ['--soft', 'var(--muted)']]), now = (line) => newColour([{ newLines: line }], 'rgb(187, 187, 187)', known).now;
  assert.deepEqual([now('  color: var(--soft);'), now('  color: #288636;'), now('  text-decoration: underline;')], ['#767676', '#288636', null]);
  const rgb = (n) => ({ r: n, g: n, b: n, a: 1 }), f = { evidence: { excerpt: '<p class="date">24 December</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400' } } };
  const at = { probe: () => ({ bg: rgb(255) }), colours: () => [{ name: '--pale', color: rgb(170) }, { name: '--ink', color: rgb(51) }, { name: '--ink-too', color: rgb(51) }, { name: '--meta', color: rgb(110) }], where: (n) => ({ '--ink': ['body { color }'], '--meta': ['.by { color }'] })[n] ?? [] };
  // Every colour that can be read, those that look the same as one, and one of its own.
  assert.deepEqual(choices(f, at, rgb(51)).map((o) => [o.color.r, o.names.map((n) => n.name).join()]), [[51, '--ink,--ink-too'], [110, '--meta'], [118, '']]);
  assert.deepEqual(choices(f, at, rgb(115)).map((o) => o.color.r), [51, 110, 115], 'the one that was written, when the project has no name for it');
  const q = belongsRequest({ task: { id: 'x', findings: [f] }, options: choices(f, at, rgb(51)), now: rgb(51), picture: null }), of = (hex) => new RegExp(`^([A-Z])\\. ${hex}`, 'm').exec(q.request.user)[1];
  assert.match(q.request.user, /`--meta`, used for \.by \{ color \}/);
  assert.doesNotMatch(q.request.user, /written/, 'it is not told that one was');
  assert.equal(q.right({ belongs: of('#333333') }).ok, true);
  const no = q.right({ belongs: of('#6e6e6e'), why: 'a date steps back' });
  assert.deepEqual([no.ok, no.chose], [false, '#6e6e6e (`--meta`)']);
  assert.deepEqual([q.right({ belongs: 'none' }).ok, q.right(null).ok], [false, false]);
});

await test('contrast: a colour with a name is one decision about every line that takes it, in every theme', async () => {
  const { linesOf, sharedRequest, sharedEdits, valueFor } = await import('./shared.js'), { styleSheets } = await import('../css.js'), { applyEdits } = await import('../plan.js'), { parseColor } = await import('../color.js'), { Agent } = await import('./index.js');
  const app = mkdtempSync(join(tmpdir(), 'wrkr-shared-')), css = join(app, 'a.css');
  writeFileSync(css, ':root {\n  --ink: #222;\n  --soft: #999;\n  --pale: #aaa\n}\n.night {\n  --soft: #bbb;\n  --pale: #ccc;\n}\n.date { color: var(--soft); }\n.card small { color: var(--soft); }\n.foot { color: var(--pale); }\n.own { color: #999; }\n');
  try {
    const sheets = styleSheets(app, [css], []), rule = (s) => sheets[0].rules.find((r) => r.selector === s), at = (s, prop) => ({ sheet: sheets[0], rule: rule(s), decl: rule(s).decls.find((d) => d.prop === prop) });
    const f = (id, s, name, own, bg, root = ':root') => ({ fingerprint: id, evidence: { excerpt: `<i>${id}</i>`, styles: { color: own, 'font-size': '14px', 'font-weight': '400' } }, bg: parseColor(bg), root, colour: { ...at(s, 'color'), tokens: name ? { [name]: at(root, name) } : {} } });
    const ctx = { sheets, colour: (x) => x.colour, probe: (x) => ({ bg: x.bg }), where: () => [], colours: (x) => rule(x.root).decls.map((d) => ({ name: d.prop, color: parseColor(d.value), original: d.value })) };
    const task = (...l) => ({ id: l[0].fingerprint, family: 'contrast', pages: ['/'], findings: l });
    const tasks = [task(f('date', '.date', '--soft', '#999', '#fff')), task(f('small', '.card small', '--soft', '#999', '#e7eae3')), task(f('foot', '.foot', '--pale', '#aaa', '#fff')), task(f('own', '.own', null, '#999', '#fff'))];
    const lines = linesOf(tasks, ctx), q = sharedRequest(lines, ctx), one = (name, ...n) => ({ name, value: /^--(ink|soft|pale)$/.test(name) ? 'as it is' : 'new name', lines: n, why: 'they step back' });
    assert.deepEqual(lines.map((l) => l.name), ['--soft', '--soft', '--pale'], 'not the one that is written as it is');
    assert.match(q.request.user, /`--soft`: #999 in `:root` \(a\.css:3\); #bbb in `\.night` \(a\.css:7\)/);
    assert.match(q.request.user, /`--ink`: #222, at every line/);
    // One name, one value: the one that can be read on the darkest of the grounds.
    const got = q.right({ names: [one('--soft-strong', 1, 2)], apart: [{ line: 3, why: 'the foot is a link' }] }), hard = valueFor(lines[1].places), edits = sharedEdits(got);
    assert.deepEqual(lines.map((l) => got.of.get(l).name ?? 'apart'), ['--soft-strong', '--soft-strong', 'apart']);
    assert.equal(edits.get(lines[0])[0], edits.get(lines[1])[0], 'the name is written once');
    assert.equal(edits.has(lines[2]), false);
    applyEdits([...edits.values()].flat(), app, { join });
    const { toHex } = await import('../color.js'), now = readFileSync(css, 'utf8');
    assert.ok(now.includes(`  --soft: #999;\n  --soft-strong: ${toHex(hard)};\n  --pale: #aaa\n}`), now);
    assert.ok(now.includes('  --soft: #bbb;\n  --soft-strong: #bbb;\n'), 'where nothing was found nothing changes');
    assert.ok(now.includes('.date { color: var(--soft-strong); }\n.card small { color: var(--soft-strong); }\n.foot { color: var(--pale); }'), now);
    // From the answer to the fixes: the name with its two values is one edit in each theme for both lines, and what is set apart goes on alone.
    writeFileSync(css, sheets[0].text);
    const said = [{ names: [one('--ink', 1, 2)], apart: [] }, { names: [one('--soft-strong', 1, 2)], apart: [{ line: 3, why: 'the foot is a link' }] }], asked = [];
    const agent = new Agent({ provider: { name: 'x', callMany: async (reqs) => reqs.map((r) => { asked.push(r.user); return { data: said[asked.length - 1], usage: {}, model: 'm', provider: 'x' }; }) }, ledger: new Ledger({}), memory: null });
    Object.assign(agent, { ctx, tasks: tasks.slice(0, 3) });
    for (const t of agent.tasks) Object.assign(t, { rule: 'axe/color-contrast', source: 'agent', rel: 'a.css', line: 1, m: { tag: { start: 0 } }, pack: { text: '', images: [], windows: [{ rel: 'a.css', file: css, from: 1, to: 14 }] } });
    await agent.together(lines);
    assert.match(asked[1], /What the program knows contradicts it: line 3 does not stand in exactly one place\. Answer again\.$/);
    assert.deepEqual(agent.tasks.map((t) => [t.status, !!t.together]), [['planned', true], ['planned', true], [undefined, false]], 'two lines that had one name keep it together: nobody has to say whether the colour belongs to them');
    assert.match(tasks[2].pack.text, /the foot is a link/);
    const fixes = agent.merge(agent.tasks.map((t) => ({ fingerprint: t.id, mode: 'suggest', advice: 'a' })));
    assert.deepEqual(fixes.map((x) => [x.mode, x.edits?.length ?? 0, x.agent?.status ?? null]), [['auto', 3, null], ['auto', 3, null], ['suggest', 0, 'not-run']], JSON.stringify(fixes));
    assert.deepEqual([new Set(fixes.slice(0, 2).flatMap((x) => x.edits)).size, fixes[0].edits.filter((e) => fixes[1].edits.includes(e)).length, fixes[0].edits.find((e) => fixes[1].edits.includes(e)).fixes], [4, 2, ['date', 'small']]);
    assert.deepEqual([toHex(fixes[0].promise), toHex(fixes[1].promise)], [toHex(hard), toHex(hard)]);
    assert.match(fixes[0].kept, /it keeps the colour its author gave it, `--soft`, only as much darker as it takes to be read/);
    assert.equal(fixes[0].judged, undefined, 'and nobody is said to have judged it');
    // A line that gets the name of another colour is asked about like before: whether that one belongs to it is a question.
    writeFileSync(css, sheets[0].text);
    const joined = tasks.slice(0, 3).map((t) => ({ ...t, pack: { ...t.pack, text: '' }, edits: undefined, status: undefined })), moves = linesOf(joined, ctx);
    await Object.assign(new Agent({ provider: { name: 'x', callMany: async (reqs) => reqs.map(() => ({ data: { names: [{ ...one('--soft', 1, 2, 3), value: 'new value' }], apart: [] }, usage: {}, model: 'm', provider: 'x' })) }, ledger: new Ledger({}), memory: null }), { ctx, tasks: joined }).together(moves);
    assert.deepEqual(joined.map((t) => [t.status, !!t.kept]), [['planned', true], ['planned', true], ['review', false]]);
    // One of the two fails when it is measured and is written again, with the same name in an edit of its own. The other had held: it stays as
    // it was, whichever comes first, and the new one stands on the same definition, in every theme.
    const [held, again] = [tasks[0], tasks[1]], before = [...held.edits];
    Object.assign(agent, { system: 's', conv: { i18n: null, styles: [] }, taken: await Taken.of(app), tasks: [again, held], provider: { name: 'x', callMany: async () => [{ usage: {}, model: 'm', provider: 'x', data: { outcome: 'fixed', altConfidence: 'n/a', explanation: 'the same once more', edits: [
      { file: 'a.css', startLine: 3, endLine: 3, replacement: `  --soft: #999;\n  --soft-strong: ${toHex(hard)};` }, { file: 'a.css', startLine: 11, endLine: 11, replacement: '.card small { color: var(--soft-strong); }' }] } }] } });
    agent.readAgain = async () => {};
    assert.deepEqual((await agent.retry(new Map([['small', 'a link beside it cannot be told apart']]), null)).map((t) => t.id), ['small'], again.why);
    assert.deepEqual([again.tried.length, again.tried[0].why, /--soft-strong/.test(again.tried[0].edit), again.kept], [1, 'a link beside it cannot be told apart', true, null], 'what was taken back, and why, is kept for the report');
    const twice = agent.merge(agent.tasks.map((t) => ({ fingerprint: t.id, mode: 'suggest', advice: 'a' }))), [second, first] = twice;
    assert.deepEqual([first.mode, first.edits.length, new Set([...first.edits, ...before]).size], ['auto', 3, 3], `${held.status} ${held.why}`);
    assert.deepEqual([second.mode, second.edits.length, second.edits.filter((e) => first.edits.includes(e)).length], ['auto', 3, 2], `${again.status} ${again.why}`);
    // What cannot be is said, for a second try.
    const no = (...names) => q.right({ names, apart: [] }).why;
    assert.match(no(one('--quiet', 1, 2, 3)), /in `\.night` .* are not the same colour, so one new name cannot stand for both/);
    assert.match(no(one('--pale', 1, 2), one('--x', 3)), /`--pale` is #aaaaaa at line 1, which cannot be read on #ffffff/);
    assert.match(no({ ...one('--ink', 1, 2, 3), value: 'new name' }), /the project has `--ink` already \(#222 in/);
    assert.match(no({ ...one('--quiet', 1, 2, 3), value: 'new value' }), /the project has no `--quiet`/);
    assert.match(no(one('--ink', 1), { ...one('--ink', 2, 3), value: 'new value' }), /only one of them/);
    assert.match(no(one('--ink', 1, 2)), /line 3 does not stand in exactly one place/);
    assert.match(no(one('--ink', 1, 2, 3), one('--x', 9)), /no line 9/);
    assert.match(no(one('muted', 1, 2, 3)), /not a name/);
    assert.equal(q.right({ names: [one('--ink', 1, 2, 3)], apart: [] }).of.get(lines[2]).how, 'as it is');
    // A name may get another value instead: written once, for all that takes it, in the theme these texts have it from. What else takes it was told.
    writeFileSync(css, `${sheets[0].text}.line { border: 1px solid var(--soft); }\n`);
    const wide = styleSheets(app, [css], []), all = { ...ctx, sheets: wide }, where = linesOf(tasks.map((t) => ({ ...t, findings: t.findings.map((x) => ({ ...x, colour: { ...x.colour, sheet: wide[0], rule: wide[0].rules.find((r) => r.selector === x.colour.rule.selector), decl: wide[0].rules.find((r) => r.selector === x.colour.rule.selector).decls.find((d) => d.prop === 'color'), tokens: Object.fromEntries(Object.keys(x.colour.tokens).map((n) => [n, { sheet: wide[0], rule: wide[0].rules.find((r) => r.selector === x.root), decl: wide[0].rules.find((r) => r.selector === x.root).decls.find((d) => d.prop === n) }])) } })) })), all), wq = sharedRequest(where, all);
    assert.match(wq.request.user, /`--soft`: .* Taken by line 1, 2 below, and besides them in the styles by \.line \{ border \}\. A new value that can be read at all its lines: #/);
    assert.match(wq.request.user, /`--pale`: .* besides them in the styles by nothing\./);
    const changed = wq.right({ names: [{ ...one('--soft', 1, 2, 3), value: 'new value' }], apart: [] }), put = sharedEdits(changed);
    assert.deepEqual(changed.of.get(where[0]).besides, ['.line { border }']);
    assert.equal(put.get(where[0]).length, 1, 'the line itself stays as it is');
    applyEdits([...put.values()].flat(), app, { join });
    assert.ok(readFileSync(css, 'utf8').includes(`  --soft: ${toHex(hard)};\n  --pale: #aaa\n}\n.night {\n  --soft: #bbb;`) && readFileSync(css, 'utf8').includes('.date { color: var(--soft); }\n.card small { color: var(--soft); }\n.foot { color: var(--soft); }'), readFileSync(css, 'utf8'));
    // A name for a text on white and one on black: no value does for both.
    const two = linesOf([task(f('a', '.date', '--soft', '#999', '#fff')), task(f('b', '.card small', '--soft', '#999', '#777'))], ctx);
    assert.match(sharedRequest(two, ctx).right({ names: [one('--x', 1, 2)], apart: [] }).why ?? '', /no one value|^$/);
    // (Two new names are two edits, unless they are made after the same old one.)
    // The last declaration of a block may have no semicolon, and a finding in the other theme gets that theme's value.
    const night = linesOf([task(f('n', '.foot', '--pale', '#ccc', '#fff', '.night')), task(f('d', '.date', '--soft', '#999', '#fff'))], ctx), r = sharedRequest(night, ctx).right({ names: [one('--pale-strong', 1), one('--soft-strong', 2)], apart: [] });
    assert.deepEqual(r.gives.get('--pale-strong').map((x) => x.value), ['#aaa', '#767676']);
    writeFileSync(css, sheets[0].text); applyEdits([...sharedEdits(r).values()].flat(), app, { join });
    assert.ok(readFileSync(css, 'utf8').includes('  --pale: #aaa;\n  --pale-strong: #aaa;\n}'), readFileSync(css, 'utf8'));
  } finally { rmSync(app, { recursive: true, force: true }); }
});

await test('contrast: names that are steps of one another stay so when they get new values, and the reader is told what would be lost', async () => {
  const { linesOf, sharedRequest, sharedEdits } = await import('./shared.js'), { styleSheets } = await import('../css.js'), { applyEdits } = await import('../plan.js'), { luminance, parseColor, ratio, stepLost } = await import('../color.js'), { Agent } = await import('./index.js');
  const app = mkdtempSync(join(tmpdir(), 'wrkr-steps-')), css = join(app, 'a.css'), text = ':root {\n  --muted: #999;\n  --light: #bbb;\n  --brand: #3a4;\n  --brand-hover: #2b8e3a;\n  --ink: #222;\n}\n.by { color: var(--muted); }\n.date { color: var(--light); }\na { color: var(--brand); }\na:hover { color: var(--ink); }\n.go, .send { background: var(--brand); }\n.send:hover, .send:focus { background: var(--brand-hover); }\n';
  writeFileSync(css, text);
  try {
    const sheets = styleSheets(app, [css], []), rule = (s) => sheets[0].rules.find((r) => r.selector === s), at = (s, prop) => ({ sheet: sheets[0], rule: rule(s), decl: rule(s).decls.find((d) => d.prop === prop) });
    const task = (s, name, own) => ({ id: s, family: 'contrast', rule: 'axe/color-contrast', source: 'agent', rel: 'a.css', line: 1, m: { tag: { start: 0 } }, pack: { text: '', images: [], windows: [{ rel: 'a.css', file: css, from: 1, to: 14 }] }, pages: ['/'], findings: [{ fingerprint: s, evidence: { excerpt: `<i>${s}</i>`, styles: { color: own, 'font-size': '14px', 'font-weight': '400' } }, colour: { ...at(s, 'color'), tokens: { [name]: at(':root', name) } } }] });
    const ctx = { sheets, colour: (x) => x.colour, probe: () => ({ bg: parseColor('#fff') }), where: () => [], colours: () => rule(':root').decls.map((d) => ({ name: d.prop, color: parseColor(d.value), original: d.value })) };
    const tasks = [task('.by', '--muted', '#999'), task('.date', '--light', '#bbb'), task('a', '--brand', '#3a4')], lines = linesOf(tasks, ctx), q = sharedRequest(lines, ctx);
    // Told: which come to the same colour, what each would be with its step kept, and that the button would be lighter under the pointer.
    assert.match(q.request.user, /- `--muted` \(#999999\) and `--light` \(#bbbbbb\) are different today and would all become #767676\. With the steps between them kept: `--muted` #5[0-9a-f]{5}, `--light` #767676\./);
    assert.match(q.request.user, /- `--brand-hover` \(#2b8e3a\) is what `--brand` \(#33aa44\) becomes in `\.send:hover \{ background \}`\. With `--brand` at #298736 it would be lighter than it instead of darker, and by less\. With the steps between them kept: `--brand` #298736, `--brand-hover` #/);
    assert.doesNotMatch(q.request.user, /`--ink` \(#222222\) is what/, 'a link that gets dark under the pointer still does');
    const news = [['--muted', 1], ['--light', 2], ['--brand', 3]].map(([name, n]) => ({ name, value: 'new value', lines: [n], why: 'w' })), flat = { names: news, steps: [], apart: [] }, kept = { ...flat, steps: [{ names: ['--muted', '--light'], why: 's' }, { names: ['--brand', '--brand-hover'], why: 's' }] };
    assert.match(q.lost(flat), /`--muted` and `--light` all become #767676; `--brand-hover`, which `--brand` becomes in `\.send:hover`, is no step/);
    assert.equal(q.lost(kept), null);
    const got = q.right(kept);
    assert.equal(got.why, undefined);
    applyEdits([...new Set([...sharedEdits(got).values()].flat())], app, { join });
    const now = Object.fromEntries([...readFileSync(css, 'utf8').matchAll(/(--[\w-]+): (#\w+);/g)].map((m) => [m[1], parseColor(m[2])])), white = parseColor('#fff'), was = Object.fromEntries(rule(':root').decls.map((d) => [d.prop, parseColor(d.value)]));
    for (const n of ['--muted', '--light', '--brand']) assert.ok(ratio(now[n], white) >= 4.5, n);
    for (const [a, b] of [['--muted', '--light'], ['--brand-hover', '--brand']]) { assert.ok(luminance(now[a]) < luminance(now[b])); assert.ok(Math.abs(ratio(now[a], now[b]) - ratio(was[a], was[b])) < 0.03, `${a} ${b}: ${ratio(now[a], now[b])}, before ${ratio(was[a], was[b])}`); }
    assert.equal(now['--ink'].r, 0x22);
    assert.ok(stepLost([was['--brand'], was['--brand-hover']], [now['--brand'], was['--brand-hover']]) && !stepLost([was['--brand'], was['--brand-hover']], [now['--brand'], now['--brand-hover']]));
    // What cannot be is said, and who says twice that no step is missed has decided it.
    for (const [steps, why] of [[[['--muted', '--ink', '--light'], ['--light', '--brand']], /two steps/], [[['--muted', '--none']], /has no `--none`/], [[['--ink', '--brand-hover']], /nothing to keep it to/]]) assert.match(q.right({ ...flat, steps: steps.map((names) => ({ names, why: 's' })) }).why, why);
    const asked = [], agent = new Agent({ provider: { name: 'x', callMany: async (reqs) => reqs.map((r) => { asked.push(r.user); return { data: flat, usage: {}, model: 'm', provider: 'x' }; }) }, ledger: new Ledger({}), memory: null });
    Object.assign(agent, { ctx, tasks });
    await agent.together(lines);
    assert.equal(asked.length, 2);
    assert.match(asked[1], /Name them under "steps" to keep them apart/);
    assert.match(tasks[0].explanation, /Asked twice, the reader let this go: `--muted` and `--light` all become #767676/);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

await test('a rule in the style block of a component is no text somebody reads', async () => {
  const at = join(repo, 'src/F.svelte'); writeFileSync(at, '<a href="/x">x</a>\n<style>\n  a {\n    color: #999;\n  }\n</style>\n');
  const w = [{ rel: 'src/F.svelte', file: at, from: 1, to: 6 }], put = (startLine, replacement) => validateChange([{ file: 'src/F.svelte', startLine, endLine: startLine, replacement }], [{ file: 'src/F.svelte', startLine: 1, endLine: 6 }], w, { family: 'contrast', conv });
  assert.equal((await put(5, '  }\n\n  .foot-link {\n    color: #333;\n  }')).why, undefined);
  assert.match((await put(1, '<a href="/x">y</a>')).why, /changes visible text/);
});

await test('memory: attr template matches the same element elsewhere, literal matches exact lines', () => {
  const tagAt = (text, needle) => readTag(text, text.indexOf(needle));
  const m = { rel: 'src/A.jsx', file: join(repo, 'src/A.jsx'), text: jsx, tag: tagAt(jsx, '<button'), ...lineOf(jsx, jsx.indexOf('<button')) };
  const mem = new FixMemory(join(repo, 'mem.json'));
  const start = jsx.indexOf('onClick');
  const t = mem.learn({ rule: 'axe/button-name', family: 'name', m }, [{ rel: 'src/A.jsx', start, end: start, text: "aria-label={t('recipe.save')} " }], { model: 'claude-sonnet-5-5' });
  assert.equal(t.kind, 'attr');
  assert.deepEqual(t.ops, [{ op: 'set', key: 'aria-label', raw: "aria-label={t('recipe.save')}" }]);
  // Another file with the same button.
  const other = `const B = () => <div>\n  <button className="icon-btn" onClick={save}><BookmarkIcon /></button>\n</div>;\n`;
  const m2 = { rel: 'src/B.jsx', file: 'B', text: other, tag: tagAt(other, '<button') };
  const hit = mem.match({ rule: 'axe/button-name', m: m2 }, { sheets: [] });
  assert.ok(hit);
  assert.equal(hit.edits[0].text, " aria-label={t('recipe.save')}");
  // A different icon inside: no match.
  const diff = other.replace('BookmarkIcon', 'HeartIcon');
  assert.equal(mem.match({ rule: 'axe/button-name', m: { ...m2, text: diff, tag: tagAt(diff, '<button') } }, { sheets: [] }), null);
  // Literal (CSS) template.
  const css = { file: 'c', rel: 'a.css', text: '.hint { color: #999; }\n' };
  const lt = mem.learn({ rule: 'axe/color-contrast', family: 'contrast', m }, [{ rel: 'a.css', start: 0, end: 0, text: '', oldLines: '.hint { color: #999; }', newLines: '.hint { color: #767676; }' }], { model: 'm' });
  assert.equal(lt.kind, 'literal');
  const lh = mem.match({ rule: 'axe/color-contrast', m }, { sheets: [css] });
  assert.equal(lh.edits[0].text, '.hint { color: #767676; }');
  mem.save();
  assert.equal(JSON.parse(readFileSync(join(repo, 'mem.json'), 'utf8')).templates.length, 2);
  // Shared form: no app strings.
  assert.equal(anonymise(t).ops[0].raw, "aria-label={t('…')}");
  // Verdicts.
  mem.remember('k', { status: 'needs-human', why: 'w', model: 'm' });
  assert.equal(mem.verdict('k').status, 'needs-human');
  // Two failures without proofs beyond them disable a template.
  mem.outcome(t.id, false); mem.outcome(t.id, false);
  assert.equal(mem.templates.length, 1);
});

await test('words a model wrote are handed over to be read; a measured fix is delivered and remembered', async () => {
  const { Agent } = await import('./index.js');
  const at = (needle) => ({ rel: 'src/A.jsx', file: join(repo, 'src/A.jsx'), text: jsx, tag: readTag(jsx, jsx.indexOf(needle)), ...lineOf(jsx, jsx.indexOf(needle)) });
  const css = join(repo, 'src/a.css');
  writeFileSync(css, '.row {\n  min-width: 4px;\n}\n');
  const mem = new FixMemory(null);
  const agent = new Agent({ provider: null, ledger: new Ledger({}), memory: mem });
  agent.conv = conv; agent.system = 's'; agent.taken = await Taken.of(repo);
  const name = { id: 'n', rule: 'axe/button-name', family: 'name', rel: 'src/A.jsx', line: 4, m: at('<button'), source: 'agent', plan: { sites: site }, pack: { windows: win, images: [{}] }, findings: [{ fingerprint: 'f1' }] };
  const size = { id: 's', rule: 'wrkr/target-too-small', family: 'target', rel: 'src/A.jsx', line: 3, m: at('<div'), source: 'agent', plan: { sites: [{ file: 'src/a.css', startLine: 2, endLine: 2 }] }, pack: { windows: [{ rel: 'src/a.css', file: css, from: 1, to: 3 }], images: [] }, findings: [{ fingerprint: 'f2', measure: { what: 'size in px', is: '4 x 4', needs: 24 } }] };
  const answer = (file, line, replacement) => ({ data: { outcome: 'fixed', altConfidence: 'high', explanation: 'e', edits: [{ file, startLine: line, endLine: line, replacement }] }, model: 'm', provider: 'p' });
  assert.ok(await agent.accept(name, answer('src/A.jsx', 4, line4.replace('onClick', 'aria-label="Save recipe" onClick')), 'm'));
  assert.ok(await agent.accept(size, answer('src/a.css', 2, '  min-width: 24px;'), 'm'), size.why);
  assert.deepEqual([name.status, size.status], ['review', 'planned']);
  agent.tasks = [name, size];
  const merged = agent.merge(['f1', 'f2'].map((fingerprint) => ({ fingerprint, mode: 'suggest', advice: 'a' })));
  assert.deepEqual(merged.map((f) => f.review), [true, false]);
  assert.match(merged[0].advice, /nobody checked/);
  agent.learn(new Set(['f1', 'f2'])); // (both findings gone after the edits)
  assert.deepEqual([name.proven, size.proven], [false, true]);
  assert.deepEqual(mem.templates.map((t) => t.rule), ['wrkr/target-too-small'], 'a name is not reused for the next button that looks the same');
});

await test('providers: outage and refusal fall back to the backup, invalid answers do not', async () => {
  const req = { model: 'claude-sonnet-5-5', system: 's'.repeat(100), user: 'u', schema: {}, maxTokens: 10 };
  const down = new MockProvider(() => new ProviderError('down', { kind: 'outage', provider: 'anthropic' }));
  const backup = new MockProvider(() => ({ ok: 1 }), { name: 'openai' });
  const r = await new FallbackProvider(down, backup).call(req);
  assert.equal(r.provider, 'openai');
  assert.match(r.fellBack, /outage/);
  const bad = new MockProvider(() => new ProviderError('bad', { kind: 'invalid', provider: 'anthropic' }));
  await assert.rejects(new FallbackProvider(bad, backup).call(req), /bad/);
  // Mock usage: the system prompt is written to cache once, then read.
  const m = new MockProvider(() => ({ ok: 1 }));
  const a = await m.call(req), b = await m.call(req);
  assert.ok(a.usage.cacheWrite > 0 && a.usage.cacheRead === 0);
  assert.ok(b.usage.cacheRead > 0 && b.usage.cacheWrite === 0);
});

await test('visual diff: changes outside the fixed element count, noise does not', async () => {
  const { PNG } = await import('pngjs');
  const { visualDiff, visualRegressed } = await import('./gates.js');
  const img = (paint) => { const p = new PNG({ width: 100, height: 100 }); p.data.fill(255); paint?.(p); return p; };
  const px = (p, x, y, v) => { const i = (y * 100 + x) * 4; p.data[i] = p.data[i + 1] = p.data[i + 2] = v; };
  // The element paints a line, one pixel of it outside of its box.
  const line = (v) => (p) => { for (let x = 12; x < 28; x++) px(p, x, 15, v); px(p, 28, 9, v); }, block = (v) => (p) => { for (let y = 60; y < 80; y++) for (let x = 60; x < 80; x++) px(p, x, y, v); };
  const shot = (...paint) => ({ '/': { png: img((p) => paint.forEach((f) => f(p))), without: img((p) => paint.slice(1).forEach((f) => f(p))) } });
  const a = shot(line(150));
  // Only what the fixed element paints changed: no regression, wherever its pixels are.
  assert.equal(visualRegressed(visualDiff(a, shot(line(0)), null)).length, 0);
  // Painted nowhere before (white on white), and now: its own as well.
  assert.equal(visualRegressed(visualDiff(shot(line(255)), shot(line(0)), null)).length, 0);
  // A block far from it changed: regression.
  assert.equal(visualRegressed(visualDiff(a, shot(line(150), block(0)), null)).length, 1);
  // One pixel of it is enough, right beside it too: how much changed says nothing about whether it matters.
  assert.deepEqual(visualRegressed(visualDiff(a, shot(line(150), (p) => px(p, 28, 15, 250)), null)).map((x) => x.outside), [1]);
  // The same block also differs between two captures of the unmodified app: noise.
  assert.equal(visualRegressed(visualDiff(a, shot(line(150), block(0)), shot(line(150), block(128)))).length, 0);
  // Where something is known to take the colour that was changed, it is no surprise; one pixel beside that is.
  const known = new Map([['/', [{ x0: 60, y0: 60, x1: 80, y1: 80 }]]]), all = (...paint) => visualDiff(a, shot(line(150), ...paint), null, null, known);
  assert.deepEqual([all(block(0))['/'].announced, visualRegressed(all(block(0))).length], [400, 0]);
  assert.deepEqual(visualRegressed(all(block(0), (p) => px(p, 80, 60, 0))).map((x) => x.outside), [1]);
});

await test('planned set: composed tokens and links checked before any scan', async () => {
  const { plannedProblem, blockProblemOf } = await import('./validate.js');
  const f = join(repo, 'src/p.css');
  const css = ':root {\n  --text-light: #bbb;\n  --link: #444;\n}\nfooter .attribution {\n  color: var(--text-light);\n}\n';
  writeFileSync(f, css);
  const s = css.indexOf('light);') ;
  // vue3 slot 71: "light" -> "muted-strong" (with --text-muted-strong defined) and "-strong" inserted after "light".
  const def = { file: f, rel: 'src/p.css', start: css.indexOf('}'), end: css.indexOf('}'), text: '  --text-muted-strong: #757575;\n' };
  const a = { file: f, rel: 'src/p.css', start: s, end: s + 5, text: 'muted-strong' };
  const b = { file: f, rel: 'src/p.css', start: s + 5, end: s + 5, text: '-strong' };
  assert.equal(plannedProblem([def, a], [a]), null);
  assert.match(plannedProblem([def, a, b], [b]), /--text-muted-strong-strong, defined nowhere/);
  // A darker text that brings a link within 3:1, the link not underlined: refused; underlined: fine.
  const links = { text: 'rgb(187, 187, 187)', links: [{ name: 'Thinkster', color: 'rgb(68, 68, 68)', underline: false }] };
  assert.match(plannedProblem([def, a], [a], { links }), /link "Thinkster" is apart from its text by 2\.\d+:1/);
  assert.equal(plannedProblem([def, a], [a], { links: { ...links, links: [{ ...links.links[0], underline: true }] } }), null);
  // A memory template that closes :root to insert a rule.
  const split = { file: f, start: css.indexOf('  --link'), end: css.indexOf('  --link'), text: '}\n.x { color: red; }\n:root {\n' };
  assert.match(blockProblemOf(split), /closes the block/);
});

await test('tests: a script in its parts, with every spec', async () => {
  const { testSuites } = await import('./gates.js');
  const r = mkdtempSync(join(tmpdir(), 'wrkr-suites-'));
  const put = (rel, text) => { mkdirSync(join(r, rel, '..'), { recursive: true }); writeFileSync(join(r, rel), text); };
  // vue3-realworld's layout: unit and e2e scripts, specs importing page objects and shared route constants.
  put('package.json', JSON.stringify({ scripts: { test: 'pnpm test:unit && pnpm test:e2e && tsx scripts/merge-coverage.ts', 'test:unit': 'vitest run', 'test:e2e': 'pnpm build && cross-env CI=true playwright test' } }));
  put('playwright.config.ts', "export default defineConfig({ testDir: './playwright' })");
  put('playwright/constant.ts', "export enum Route { Home = '/', Login = '/#/login', Register = '/#/register', Settings = '/#/settings' }");
  put('playwright/page-objects/login.page-object.ts', 'export class LoginPageObject {}');
  put('playwright/specs/auth.spec.ts', "import { Route } from '../constant'\nimport { LoginPageObject } from 'page-objects/login.page-object'\ntest('register', () => goto(Route.Register))");
  put('playwright/specs/home.spec.ts', "import { Route } from '../constant'\ntest('feed', () => goto(Route.Home))");
  put('playwright/specs/article.spec.ts', "import { Route } from '../constant'\ntest('post', () => goto(Route.ArticleCreate))");
  const s = testSuites(r);
  assert.deepEqual(s.unit, ['npm run test:unit']);
  assert.equal(s.e2e.script, 'npm run test:e2e');
  assert.deepEqual(s.e2e.specs, ['playwright/specs/article.spec.ts', 'playwright/specs/auth.spec.ts', 'playwright/specs/home.spec.ts']);
  // A test script the gate cannot split runs whole.
  put('package.json', JSON.stringify({ scripts: { test: 'vitest run && playwright test --project=x' } }));
  assert.equal(testSuites(r), null);
});

await test('tests: what was not tested is never called tested, a gate or passed', async () => {
  const { runSuites, runTests, leaveOut, partsWorse, testsSaid, testsText } = await import('./gates.js');
  const r = mkdtempSync(join(tmpdir(), 'wrkr-parts-')), node = JSON.stringify(process.execPath);
  const script = (name, text) => { writeFileSync(join(r, `${name}.mjs`), text); return `${node} ${name}.mjs`; };
  const good = script('good', 'console.log("# pass 3\\n# fail 0")'), echo = script('echo', 'console.log("all fine")'), empty = script('empty', 'console.log("# pass 0\\n# fail 0")');
  const mute = script('mute', 'console.log("# pass 2\\n# fail 1"); process.exit(1)'), red = script('red', 'console.log("not ok 1 - a page\\n# pass 2\\n# fail 1"); process.exit(1)'), dead = script('dead', 'console.log("FAIL  a.spec.ts\\n Test Files  1 failed (1)\\n      Tests  no tests"); process.exit(1)');
  const states = Object.fromEntries(Object.entries({ good, echo, empty, mute, red, dead }).map(([k, cmd]) => [k, runTests(r, cmd).state]));
  assert.deepEqual(states, { good: 'passed', echo: 'no test', empty: 'no test', mute: 'unreadable', red: 'failed', dead: 'failed' });

  // An end-to-end command that is not there, beside unit tests that are.
  const e2e = 'no-such-tool-of-ours', suites = { unit: [good], e2e: { script: e2e, specs: ['a.spec.ts', 'b.spec.ts'] }, left: [] };
  const first = runSuites(r, suites, suites.e2e.specs), held = leaveOut(suites, first);
  assert.match(first.parts[1].state, process.platform === 'win32' ? /^no test$/ : /^not started$/);
  assert.deepEqual(held.map((p) => p.cmd), [good], 'the readable tests stay');
  const then = runSuites(r, suites, suites.e2e.specs);
  assert.deepEqual(then.parts.map((p) => p.cmd), [good], 'and the other is not started again');
  // (As a run writes it down: without what is empty.)
  const { kept } = await import('../suite.js'), cut = (l) => l.map(kept);
  const text = (parts, runs) => testsText({ before: cut(parts), held: parts.filter((p) => p.code === 0 || p.state === 'failed').map((p) => p.cmd), runs: runs.map((x) => ({ parts: cut(x) })) }).join('\n');
  const said = text(first.parts, [then.parts]);
  assert.match(said, /good\.mjs`: on the unchanged project: 3 passed\. A gate/);
  assert.match(said, /no-such-tool-of-ours` \(end-to-end, 2 spec files\): on the unchanged project: (did not start|ended with exit code \d+, and no test)[^\n]*says nothing about these fixes/);
  assert.doesNotMatch(said, /The end-to-end tests ran/);

  const short = (parts, runs) => testsSaid({ before: cut(parts), held: parts.map((p) => p.cmd), runs: runs.map((x) => ({ parts: cut(x) })) });
  assert.deepEqual([testsSaid(null), short(first.parts, [then.parts]), short([then.parts[0]], [then.parts]), short([then.parts[0]], [])].map((x) => x.replace(/`"[^`]*good\.mjs`/, 'the good ones')), ['no tests in this project', 'the 3 tests of the project that passed before still pass (not run or not readable: `no-such-tool-of-ours`)', 'the 3 tests of the project that passed before still pass', 'no test of the project stands behind it (not run or not readable: the good ones)']);
  const { stood } = await import('../suite.js');
  assert.equal(stood([{ passed: 1, failed: 2, other: 3 }], ['`npm run e2e`']), 'the one test of the project that passed before still passes (2 failed without the fix as well; 3 the project skips; not run or not readable: `npm run e2e`)');
  // Green and nothing read, and files that fail before one test in them runs: neither is a gate.
  for (const cmd of [echo, empty, dead]) { const p = runTests(r, cmd); assert.doesNotMatch(text([p], [[p]]), /A gate/, cmd); }
  // Tests that were read before and are not any more: worse, also when the command ends with 0.
  const was = runTests(r, good);
  assert.equal(partsWorse([was], { parts: [was] }).length, 0);
  for (const cmd of [echo, empty, mute]) assert.match(partsWorse([was], { parts: [{ ...runTests(r, cmd), cmd: was.cmd }] })[0], /tests were read before, and now/, cmd);
  assert.match(partsWorse([was], { parts: [{ ...runTests(r, red), cmd: was.cmd }] })[0], /a page/);
  // Some of the specs: fewer tests pass, and that is no loss.
  assert.deepEqual(partsWorse([{ ...was, specs: 2, of: 2, passed: 9 }], { parts: [{ ...was, specs: 1, of: 2 }] }), []);
});

await test('tests: the e2e wrapper config launches the resolved browser', async () => {
  const { withBrowserConfig } = await import('./gates.js');
  const r = mkdtempSync(join(tmpdir(), 'wrkr-e2e-'));
  writeFileSync(join(r, 'playwright.config.mjs'), `export default { testDir: './e2e', use: { baseURL: 'http://x' }, projects: [{ name: 'chromium', use: { defaultBrowserType: 'chromium', launchOptions: { slowMo: 1 } } }, { name: 'firefox', use: { defaultBrowserType: 'firefox' } }] };`);
  const b = { executablePath: 'C:/cache/chromium_headless_shell-1234/x/chrome-headless-shell.exe' };
  // The wrapper extends the repository's config: chromium projects launch the
  // installed build, others are left out and named; the file is removed after.
  const res = await withBrowserConfig(r, b, async (config) => {
    const { default: c } = await import(`file:///${join(r, config).replace(/\\/g, '/')}`);
    return { c, config };
  });
  assert.equal(res.c.testDir, './e2e');
  assert.equal(res.c.use.baseURL, 'http://x');
  assert.deepEqual(res.c.projects.map((p) => p.name), ['chromium']);
  assert.deepEqual(res.c.projects[0].use.launchOptions, { slowMo: 1, executablePath: b.executablePath });
  assert.ok(!existsSync(join(r, res.config)), 'removed after the run');
});

await test('states: a world explored on one host, replayed on another', async () => {
  const { rebaseWorld } = await import('../../cli/states.js');
  const w = { bodies: { 'GET localhost:5173/api/me': { name: 'a' }, 'POST localhost:5173/graphql #q1': {}, 'GET api.example.com/x': 1, 'storage:localStorage:token': 't' }, storage: ['localStorage:token'], override: { endpoint: 'GET localhost:5173/api/me', status: 500 } };
  const r = rebaseWorld(w, 'localhost:5173', '127.0.0.1:61234');
  assert.deepEqual(Object.keys(r.bodies), ['GET 127.0.0.1:61234/api/me', 'POST 127.0.0.1:61234/graphql #q1', 'GET api.example.com/x', 'storage:localStorage:token']);
  assert.equal(r.override.endpoint, 'GET 127.0.0.1:61234/api/me');
  assert.equal(r.override.status, 500);
  assert.equal(rebaseWorld(w, 'a:1', 'a:1'), w);
});

await test('providers: schemas go out closed (structured output refuses open objects)', async () => {
  const { JUDGE_SCHEMA, PLAN_SCHEMA } = await import('../../cli/verify/ai.js');
  const open = [];
  const walk = (x, at) => { if (Array.isArray(x)) x.forEach((y, i) => walk(y, `${at}[${i}]`)); else if (x && typeof x === 'object') { if (x.type === 'object' && x.additionalProperties !== false) open.push(at); for (const [k, v] of Object.entries(x)) walk(v, `${at}.${k}`); } };
  for (const [name, s] of Object.entries({ JUDGE_SCHEMA, PLAN_SCHEMA })) walk(closed(s), name);
  assert.deepEqual(open, []);
  // A map left open on purpose stays open; the caller's schema is not changed.
  const map = { type: 'object', additionalProperties: { type: 'string' } };
  assert.deepEqual(closed(map), map);
  assert.equal('additionalProperties' in JUDGE_SCHEMA, false);
});

console.log(`${n} fix agent tests passed${process.exitCode ? ' (some failed)' : ''}`);
