// Self-test of fix generation (no browser, no build): one small repository
// per template syntax, findings shaped like the scanner's (the rendered
// markup includes what frameworks add, e.g. Vue's data-v-*, Angular's
// _ngcontent-*). Where a finding is written the running page says
// (fix/places.test.mjs); here it is given: `at`, the start of its tag in the
// source, and `sets`, the selector of the rule that gives it its colour.
//   node fix/test.mjs
import { together, verdict } from './keys.js';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readTag, listSources, OUTPUT_MARK } from './source.js';
import { plan, applyEdits, makeContext } from './plan.js';
import { onlyColours, parseColor, ratio, nearestPassing, rgbToHsl, formatLike } from './color.js';
import { readRules, cssInJs } from './css.js';
import { evaluate, unsteadyIn } from './prove.js';
import { snapshotEdits, snapshotOnly, touchedAttributes } from './agent/gates.js';
import { afterFirst, beforeRun, measurements } from './time.js';
import './index.js'; // the pipeline at least loads

let n = 0;
const repo = (files) => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-fix-'));
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); }
  return dir;
};
const finding = (rule, excerpt, over = {}) => ({
  fingerprint: `fp${++n}`, rule, kind: 'fail', sc: [], locator: `loc ${n}`, tag: /^<([\w-]+)/.exec(excerpt)[1], groupSize: 1,
  occurrences: [{ page: '/', url: 'http://x/', state: 'initial', details: [] }],
  evidence: { page: '/', excerpt, styles: {} }, ...(/contrast|target|focus-not|tabindex/.test(rule) ? { measure: { what: 'as the check says it', is: 0, needs: 1 } } : {}), ...over,
});
const run = (files, findings, probes = {}, reach = new Map()) => {
  const dir = repo(files), places = new Map();
  const { sheets } = makeContext(dir), rules = sheets.flatMap((sheet) => sheet.rules.map((rule) => ({ sheet, rule })));
  const place = (needle) => { for (const [path, text] of Object.entries(files)) { const start = text.indexOf(needle); if (start >= 0) { const before = text.slice(0, start).split('\n'); return { path, start, line: before.length, col: before.at(-1).length + 1 }; } } throw new Error(`not in the test's source: ${needle}`); };
  const declared = (prop) => (x) => { const decl = x.rule.decls.find((d) => d.prop === prop); return decl ? [{ ...x, decl }] : []; };
  for (const f of findings) places.set(f.fingerprint, {
    places: [f.at ?? []].flat().map(place), outer: (f.around ?? []).map(place), why: 'a library drew it',
    ...(f.sets && { colour: { here: Object.fromEntries(rules.filter((x) => x.rule.selector === ':root').flatMap((x) => x.rule.decls.map((d) => [d.prop, d.value]))), ...rules.filter((x) => x.rule.selector === f.sets).flatMap(declared('color'))[0], tokens: Object.fromEntries(rules.flatMap((x) => x.rule.decls.filter((d) => d.prop.startsWith('--')).map((d) => [d.prop, { ...x, decl: d }]))) } }),
    ...(f.inline && { colour: { inline: { own: [place(f.inline)] }, tokens: {} } }),
  });
  const { fixes } = plan({ findings }, dir, { probes, places, reach });
  const edits = fixes.flatMap((f) => (f.mode === 'auto' ? f.edits : []));
  applyEdits(edits, dir, { join });
  const read = (rel) => readFileSync(join(dir, rel), 'utf8');
  return { fixes, read, done: () => rmSync(dir, { recursive: true, force: true }) };
};

// ---- snapshots: a rewrite that changes only class names is kept; any other change is not ----
{
  const snap = 'exports[`Product 1`] = `\n<p\n  class="Product__Installment-sc-1 hBZpTG"\n>\n  or 9 x\n</p>\n`;\n';
  const base = repo({ 'src/__snapshots__/Product.test.js.snap': snap });
  const ok = repo({ 'src/__snapshots__/Product.test.js.snap': snap.replace('hBZpTG', 'zCYlZ') });
  const text = repo({ 'src/__snapshots__/Product.test.js.snap': snap.replace('or 9 x', 'or 10 x') });
  const e = snapshotEdits(base, ok);
  assert.equal(e.length, 1);
  assert.equal(e[0].rel, 'src/__snapshots__/Product.test.js.snap');
  assert.match(e[0].text, /zCYlZ/);
  assert.equal(snapshotEdits(base, text), null);
  assert.equal(snapshotEdits(base, base), null);
  // An attribute line the fixes changed (tabindex removed) is theirs; any other attribute is not.
  const tab = repo({ 'src/__snapshots__/Product.test.js.snap': snap.replace('<p\n', '<p\n  tabindex="-1"\n') });
  assert.equal(snapshotEdits(tab, base), null);
  assert.equal(snapshotEdits(tab, base, ['tabindex']).length, 1);
  const src = 'x <S.BuyButton onClick={add} tabIndex={-1}>';
  assert.deepEqual(touchedAttributes([{ file: 'f', start: 28, end: 42, text: '' }], () => src), ['tabindex']);
  assert.deepEqual(touchedAttributes([{ file: 'f', start: 0, end: 0, text: ' :aria-label="x"' }], () => ''), ['aria-label']);
  rmSync(tab, { recursive: true, force: true });
  assert.equal(snapshotOnly({ ok: false, snapshotsFailed: 2, testsFailed: 2 }), true);
  assert.equal(snapshotOnly({ ok: false, snapshotsFailed: 1, testsFailed: 2 }), false);
  for (const d of [base, ok, text]) rmSync(d, { recursive: true, force: true });
}

// ---- an aria-label that hides the visible text: both are shown, neither is taken away ----
{
  const r = run({
    'src/AppLink.vue': '<template>\n  <a\n    :href="href"\n    :aria-label="props.name"\n  ><slot /></a>\n</template>\n',
    'src/Fav.jsx': 'export const Fav = ({ n }) => <button className="fav" aria-label="Favorite article"><i className="ion-heart" /> {n}</button>;\n',
  }, [
    finding('axe/label-content-name-mismatch', '<a href="#/login" aria-label="login">Sign in</a>', { at: '<a\n' }),
    finding('axe/label-content-name-mismatch', '<button class="fav" aria-label="Favorite article"><i class="ion-heart"></i> 12</button>', { at: '<button' }),
  ]);
  assert.deepEqual(r.fixes.map((f) => [f.family, f.mode]), [['mismatch', 'suggest'], ['mismatch', 'suggest']]);
  assert.match(r.read('src/AppLink.vue'), /:aria-label="props.name"/, 'the visible text has three letters in a row: no reason to drop the label');
  assert.match(r.fixes[0].advice, /"Sign in"/);
  assert.equal(r.fixes[0].edits, undefined);
  assert.match(r.read('src/Fav.jsx'), /aria-label="Favorite article"/);
  r.done();
}

// ---- a positive tabindex becomes 0, also where the tag shows no handler; a control out of the tab order is asked about ----
{
  const r = run({
    'src/Product.tsx': 'export const P = () => (\n  <S.Container onKeyUp={add} tabIndex={1}>\n    <S.BuyButton onClick={add} tabIndex={-1}>Add to cart</S.BuyButton>\n  </S.Container>\n);\n',
    'src/style.ts': 'export const BuyButton = styled.button`\n  border: 0;\n`;\nexport const Image = styled.div`\n  height: 270px;\n`;\nexport const Container = styled.div<IContainer>`\n  outline: none;\n`;\n',
    'src/Other.tsx': 'export const O = () => <S.Container tabIndex={1}><S.Title>Other</S.Title></S.Container>;\n',
    'src/other-style.ts': 'export const Title = styled.p``;\nexport const Container = styled.div``;\n',
    'src/Bar.jsx': 'export const Bar = () => <div role="toolbar"><button className="b1" tabIndex={0}>Bold</button><button className="b2" tabIndex={-1}>Italic</button></div>;\n',
    'index.html': '<div class="card" tabindex="2"><p>Free shipping</p></div>\n',
  }, [
    finding('ibm/widget_tabbable_exists', '<button tabindex="-1" class="sc-124al1g-0 jCsgpZ">Add to cart</button>', { at: '<S.BuyButton' }),
    finding('axe/tabindex', '<div tabindex="1" class="sc-124al1g-2 dwOYCh"><div>Free shipping</div></div>', { at: '<S.Container onKeyUp' }),
    finding('ibm/widget_tabbable_exists', '<button class="b2" tabindex="-1">', { at: '<button className="b2"' }),
    finding('axe/tabindex', '<div class="card" tabindex="2">', { at: '<div class="card"' }),
  ]);
  assert.deepEqual(r.fixes.map((f) => [f.family, f.mode]), [['reach', 'suggest'], ['order', 'auto'], ['reach', 'suggest'], ['order', 'auto']]);
  assert.equal(r.read('src/Product.tsx'), 'export const P = () => (\n  <S.Container onKeyUp={add} tabIndex={0}>\n    <S.BuyButton onClick={add} tabIndex={-1}>Add to cart</S.BuyButton>\n  </S.Container>\n);\n');
  assert.equal(r.fixes[0].change, 'remove tabIndex={-1}');
  assert.equal(r.read('index.html'), '<div class="card" tabindex="0"><p>Free shipping</p></div>\n');
  r.done();
}

// ---- walked with the keyboard: a fault is repaired, what is reached another way is no fault, and what nobody saw stays a question ----
{
  const files = { 'src/P.tsx': 'export const P = () => <div><button onClick={add} tabIndex={-1}>Add</button><div role="button" tabIndex={-1} onClick={open}>Open</div><span role="button" onClick={pick}>A</span></div>;\n' };
  const at = [['<button onClick', '<button tabindex="-1">'], ['<div role="button"', '<div role="button" tabindex="-1">'], ['<span role', '<span role="button">']], go = (seen) => run(files, at.map(([at, ex]) => finding('ibm/widget_tabbable_exists', ex, { at })), {}, new Map([1, 2, 3].map((k) => [`fp${n - 3 + k}`, seen])));
  const bad = go({ fault: true, why: 'nothing the keyboard gets to does it', unseen: 0 });
  assert.deepEqual(bad.fixes.map((f) => [f.mode, !!f.walked]), [['auto', true], ['auto', true], ['suggest', false]]);
  assert.equal(bad.read('src/P.tsx'), 'export const P = () => <div><button onClick={add}>Add</button><div role="button" tabIndex={0} onClick={open}>Open</div><span role="button" onClick={pick}>A</span></div>;\n');
  assert.match(bad.fixes[2].advice, /Enter and Space have to do there what a click does/);
  assert.equal(go({ fault: true, why: 'w', unseen: 2 }).fixes[0].review, true, 'one of the two nobody saw may do the same');
  const fine = go({ fault: false, why: 'the arrow keys get to it from "Bold"' });
  assert.deepEqual(fine.fixes.map((f) => [f.mode, f.noFault, f.edits]), [['suggest', true, undefined], ['suggest', true, undefined], ['suggest', true, undefined]]);
  const open = go({ fault: null, why: 'the time for it was over' });
  assert.deepEqual([open.fixes[0].mode, open.fixes[0].noFault], ['suggest', undefined]);
  assert.match(open.fixes[0].advice, /nobody can tell yet: the time for it was over/);
}
{
  const did = (effect, why) => ({ effect, why }), way = { by: new Map([['a', { name: 'Card', from: null }], ['b', { name: 'Bold', from: null }], ['c', { name: 'Italic', from: 'Bold' }]]), cut: null };
  const enter = new Map([['a', did(['shows "1 in the cart"'])], ['b', did([])], ['c', did(null, 'gone')]]);
  const say = (path, mine, w = way) => verdict(path, w, mine, enter);
  assert.deepEqual([say('a').fault, say('c').fault, say('x', did(['shows "1 in the cart"'])).fault], [false, false, false]);
  assert.match(say('c').why, /arrow keys get to it from "Bold"/);
  assert.match(say('x', did(['shows "1 in the cart"'])).why, /gets to "Card", which does the same with Enter/);
  const lost = say('x', did(['opens a menu']));
  assert.deepEqual([lost.fault, lost.unseen], [true, 1]);
  assert.deepEqual([say('x', did([])).fault, say('x', did(null, 'covered')).fault, say('x', did(['opens a menu']), { ...way, cut: 'over' }).fault], [null, null, null], 'what nobody saw is no fault and not fine either');
  assert.equal(together([{ fault: false, why: 'w', page: '/' }, { ...lost, page: '/b' }, { fault: null, why: 'v', page: '/c' }]).fault, true);
  assert.equal(together([{ fault: false, why: 'w', page: '/' }, { fault: null, why: 'v', page: '/c' }]).fault, null);
}

// ---- through a component: <AppLink> renders a RouterLink (an <a>) whose aria-label hides the text ----
{
  const r = run({
    'src/components/AppLink.vue': '<template>\n  <RouterLink\n    :aria-label="props.name"\n    :to="props"\n  >\n    <slot />\n  </RouterLink>\n</template>\n',
    'src/components/Preview.vue': '<template>\n  <AppLink name="profile" class="author">{{ a.author }}</AppLink>\n  <AppLink name="article" class="preview-link"><h1>{{ a.title }}</h1></AppLink>\n</template>\n',
  }, [
    finding('axe/label-content-name-mismatch', '<a href="#/article/intro" class="preview-link" aria-label="article"><h1>Introduction to Machine Learning</h1></a>', { at: '<RouterLink', around: ['<AppLink name="article"'] }),
  ]);
  assert.deepEqual(r.fixes.map((f) => [f.family, f.mode, f.at?.rel]), [['mismatch', 'suggest', 'src/components/AppLink.vue']]);
  assert.match(r.fixes[0].advice, /:aria-label="props.name"/, 'the label written inside the component is the one shown');
  r.done();
}

// ---- a positive tabindex goes to 0, in each syntax; a bound expression stays a suggestion ----
{
  const r = run({
    'index.html': '<div class="menu" onclick="open()" tabindex="3">Menu</div>\n',
    'src/Card.jsx': 'export const Card = () => <div className="card" onClick={open} tabIndex={2}>Card</div>;\n',
    'src/Row.vue': '<template>\n  <div class="row" @click="open" :tabindex="5">Row</div>\n  <div class="cell" @click="open" :tabindex="order">Cell</div>\n</template>\n',
  }, [
    finding('axe/tabindex', '<div class="menu" onclick="open()" tabindex="3">', { at: '<div class="menu"' }),
    finding('wrkr/positive-tabindex', '<div class="card" tabindex="2">', { at: '<div className="card"' }),
    finding('axe/tabindex', '<div class="row" tabindex="5">', { at: '<div class="row"' }),
    finding('axe/tabindex', '<div class="cell" tabindex="4">', { at: '<div class="cell"' }),
  ]);
  assert.deepEqual(r.fixes.map((f) => [f.family, f.mode]), [['order', 'auto'], ['order', 'auto'], ['order', 'auto'], ['order', 'suggest']]);
  assert.equal(r.read('index.html'), '<div class="menu" onclick="open()" tabindex="0">Menu</div>\n');
  assert.equal(r.read('src/Card.jsx'), 'export const Card = () => <div className="card" onClick={open} tabIndex={0}>Card</div>;\n');
  assert.match(r.read('src/Row.vue'), /:tabindex="0">Row/);
  assert.match(r.read('src/Row.vue'), /:tabindex="order">Cell/);
  r.done();
}

// ---- the tag reader on each syntax ----
{
  const jsx = readTag('<input className="a" htmlFor={id} {...rest} onChange={(e) => set(e.target.value)} disabled />', 0);
  assert.deepEqual(jsx.attrs.filter((a) => a.name).map((a) => [a.name, a.bound]), [['class', false], ['for', true], ['onChange', true], ['disabled', false]]);
  assert.equal(jsx.selfClosing, true);
  const vue = readTag('<a :href="url" v-if="ok" @click="go" class="x">', 0);
  assert.deepEqual(vue.attrs.map((a) => [a.name, a.bound]), [['href', true], ['v-if', true], ['@click', true], ['class', false]]);
  const ng = readTag('<button [disabled]="busy" (click)="save()" [attr.aria-label]="lbl" *ngIf="x" class="b">', 0);
  assert.deepEqual(ng.attrs.map((a) => [a.name, a.bound]), [['disabled', true], ['(click)', true], ['aria-label', true], ['*ngIf', true], ['class', false]]);
  const sv = readTag('<input bind:value={q} type="search" class="s {extra}">', 0);
  assert.deepEqual(sv.attrs.map((a) => [a.name, a.bound]), [['value', true], ['type', false], ['class', true]]);
  assert.equal(readTag('< 3 && x', 0), null, 'a comparison is not a tag');
}

// ---- React: an icon, a file name and a label standing near are shown, not applied ----
{
  const t = run({
    'src/App.jsx': `export default function App() {\n  return (<div>\n    <button className="close" onClick={close}><XMarkIcon className="h-4" /></button>\n    <img src="/spacer.png" width="1" />\n    <label>Email address</label>\n    <input type="email" name="email" />\n  </div>);\n}\n`,
  }, [
    finding('axe/button-name', '<button class="close"><svg class="h-4"></svg></button>', { at: '<button' }),
    finding('axe/image-alt', '<img src="/spacer.png" width="1">', { at: '<img' }),
    finding('axe/label', '<input type="email" name="email">', { at: '<input' }),
  ]);
  assert.deepEqual(t.fixes.map((f) => f.mode), ['suggest', 'suggest', 'suggest']);
  assert.doesNotMatch(t.read('src/App.jsx'), /aria-label|alt=|htmlFor/);
  assert.match(t.fixes[0].advice, /a click runs `onClick=\{close\}`/);
  assert.match(t.fixes[2].advice, /only on where the label stands/);
  assert.deepEqual(t.fixes[2].edits.map((e) => e.text), [' htmlFor="email"', ' id="email"'], 'JSX uses htmlFor');
  t.done();
}

// ---- Vue SFC: ligature icon, scoped style contrast, v-model select with label ----
{
  const t = run({
    'src/Cart.vue': `<template>\n  <div>\n    <button class="rm" @click="remove(i)"><span class="material-icons" aria-hidden="true">delete</span></button>\n    <p class="fine">Prices include VAT.</p>\n    <label>Country</label>\n    <select v-model="country"><option value="">Choose…</option></select>\n  </div>\n</template>\n<style scoped>\n.fine { color: #aaa; }\n</style>\n`,
  }, [
    finding('axe/button-name', '<button data-v-7a1b2c3d="" class="rm"><span data-v-7a1b2c3d="" class="material-icons" aria-hidden="true">delete</span></button>', { at: '<button' }),
    finding('axe/color-contrast', '<p data-v-7a1b2c3d="" class="fine">Prices include VAT.</p>', { at: '<p', sets: '.fine', evidence: { page: '/', excerpt: '<p data-v-7a1b2c3d="" class="fine">Prices include VAT.</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } }),
    finding('axe/select-name', '<select data-v-7a1b2c3d=""><option data-v-7a1b2c3d="" value="">Choose…</option></select>', { at: '<select' }),
  ], {});
  // Contrast needs the measured background: given as a probe.
  assert.equal(t.fixes[0].mode, 'suggest');
  assert.match(t.fixes[0].advice, /a click runs `@click="remove\(i\)"`.*ligature `delete`/);
  assert.equal(t.fixes[1].mode, 'suggest', 'no measured background: suggestion, not a guess');
  assert.equal(t.fixes[2].mode, 'suggest');
  assert.equal(t.fixes[2].change, '<label for="country"> ↔ id="country"');
  t.done();
  const fp = `fp${n - 1}`;
  const t2 = run({ 'src/Cart.vue': '<template><p class="fine">Prices include VAT.</p></template>\n<style scoped>\n.fine { color: #aaa; }\n</style>\n' },
    [finding('axe/color-contrast', '<p data-v-1="" class="fine">Prices include VAT.</p>', { fingerprint: 'c1', at: '<p', sets: '.fine', evidence: { page: '/', excerpt: '<p data-v-1="" class="fine">Prices include VAT.</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } })],
    { c1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  assert.equal(t2.fixes[0].mode, 'auto');
  const out = /\.fine \{ color: (#[0-9a-f]+); \}/.exec(t2.read('src/Cart.vue'))[1];
  assert.ok(ratio(parseColor(out), parseColor('#fff')) >= 4.5, `${out} passes`);
  assert.equal(out.length, 7, 'short hex is rewritten as full hex');
  t2.done();
  void fp;
  // A translucent colour becomes the opaque one it looks like, as far darker as it has to be.
  const tr = run({ 'src/N.vue': '<template><a class="nav">Home</a></template>\n<style>\n.nav { color: rgba(0, 0, 0, 0.3); }\n</style>\n' },
    [finding('axe/color-contrast', '<a class="nav">Home</a>', { fingerprint: 'n1', at: '<a', sets: '.nav', evidence: { page: '/', excerpt: '<a class="nav">Home</a>', styles: { color: 'rgba(0, 0, 0, 0.3)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } })],
    { n1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  const nav = parseColor(/\.nav \{ color: (rgb\(\d+, \d+, \d+\)); \}/.exec(tr.read('src/N.vue'))?.[1]);
  assert.ok(nav && ratio(nav, parseColor('#fff')) >= 4.5 && ratio(nav, parseColor('#fff')) < 4.6, tr.fixes[0].advice);
  tr.done();
  // A named colour is never given another value: that changes every place that uses it.
  const tok = (css) => run({ 'src/A.vue': '<template><a class="cta">Read more</a></template>\n', 'src/vars.css': css, 'src/a.css': '.cta { color: var(--brand); }\n' },
    [finding('axe/color-contrast', '<a data-v-1="" class="cta">Read more</a>', { fingerprint: 'k1', at: '<a', sets: '.cta', evidence: { page: '/', excerpt: '<a data-v-1="" class="cta">Read more</a>', styles: { color: 'rgb(51, 170, 68)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } })],
    { k1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  const t3 = tok(':root { --brand: #33aa44; --brand-hover: #2b8e3a; --brand-light: #44bb55; }\n');
  assert.equal(t3.fixes[0].mode, 'suggest');
  assert.match(t3.fixes[0].advice, /would change everything that uses it/);
  assert.match(t3.read('src/vars.css'), /--brand: #33aa44/, 'not applied');
  t3.done();
  // Another name for the same colour that can be read is said with its uses, not taken: it may be the main text's, or a border's.
  const one = ':root { --brand: #33aa44; --brand-hover: #2b8e3a; --strong: #237630; }\n';
  const t5 = tok(`${one}.x { color: var(--strong); }\n`);
  assert.equal(t5.fixes[0].mode, 'suggest');
  assert.match(t5.fixes[0].advice, /`--strong` \(#237630, 5\.67:1, used for color\)/);
  t5.done();
  // One that is given under another part of the page has no value here.
  const t8 = tok(':root { --brand: #33aa44; --brand-hover: #2b8e3a; }\n.dark { --strong: #237630; }\n.x { color: var(--strong); }\n');
  assert.equal(t8.fixes[0].mode, 'suggest');
  assert.doesNotMatch(t8.fixes[0].advice, /--strong/);
  t8.done();
}

// ---- generic icon components: the icon is in a prop (chatgpt-web's <Fa icon={faEllipsis}/>) ----
{
  const t = run({ 'src/Bar.svelte': '<button class="x"><span class="icon"><Fa icon={faXmark}/></span></button>\n<button class="m"><Fa icon={faEllipsis}/></button>\n<button class="d"><Fa icon={item.icon}/></button>\n' }, [
    finding('axe/button-name', '<button class="x"><span class="icon"><svg></svg></span></button>', { at: '<button class="x"' }),
    finding('axe/button-name', '<button class="m"><svg></svg></button>', { at: '<button class="m"' }),
    finding('axe/button-name', '<button class="d"><svg></svg></button>', { at: '<button class="d"' }),
  ]);
  assert.equal(t.fixes[0].mode, 'suggest');
  assert.match(t.fixes[0].advice, /icon `faXmark` of `<Fa>`, which says what is drawn/);
  assert.equal(t.fixes[1].mode, 'suggest');
  assert.match(t.fixes[1].advice, /`faEllipsis`/);
  assert.equal(t.fixes[2].mode, 'suggest');
  assert.match(t.fixes[2].advice, /Nothing written at this place says/);
  t.done();
}

// ---- Svelte: sprite icon; markup that reads alike and is written in two components ----
{
  const t = run({
    'src/Header.svelte': '<header><button class="menu" onclick={toggle}><svg aria-hidden="true"><use href="#icon-menu"></use></svg></button>\n<button class="icon"><i class="bi bi-gear"></i></button></header>\n',
    'src/Footer.svelte': '<footer><button class="icon"><i class="bi bi-gear"></i></button></footer>\n',
  }, [
    finding('axe/button-name', '<button class="menu svelte-1x2y3z"><svg aria-hidden="true"><use href="#icon-menu"></use></svg></button>', { at: '<button class="menu"' }),
    finding('axe/button-name', '<button class="icon svelte-1x2y3z"><i class="bi bi-gear"></i></button>', { at: ['<button class="icon"', '<footer><button'] }),
  ]);
  assert.equal(t.fixes[0].mode, 'suggest');
  assert.match(t.fixes[0].advice, /onclick=\{toggle\}/);
  assert.equal(t.fixes[1].mode, 'suggest');
  assert.equal(t.fixes[1].mapping.status, 'ambiguous');
  assert.deepEqual(t.fixes[1].mapping.candidates.map((c) => c.rel).sort(), ['src/Footer.svelte', 'src/Header.svelte']);
  assert.doesNotMatch(t.read('src/Footer.svelte'), /aria-label/, 'ambiguous: nothing applied');
  t.done();
}

// ---- Angular: component template + stylesheet ----
{
  const t = run({
    'src/app/toolbar/toolbar.component.html': '<mat-toolbar>\n  <button mat-icon-button class="close" (click)="close()" [disabled]="busy"><mat-icon>close</mat-icon></button>\n  <label>Search</label>\n  <input formControlName="query" type="text">\n  <a routerLink="/help" class="help-link">Help</a>\n</mat-toolbar>\n',
    'src/app/toolbar/toolbar.component.css': '.help-link { font-size: 10px; }\n.help-link:focus { outline: none; }\n',
    'src/index.html': '<!doctype html>\n<html>\n<head><title>Ops console</title></head>\n<body><app-root></app-root></body>\n</html>\n',
  }, [
    finding('axe/button-name', '<button _ngcontent-ng-c123="" mat-icon-button="" class="close mdc-icon-button"><mat-icon _ngcontent-ng-c123="" role="img" class="mat-icon" aria-hidden="true">close</mat-icon></button>', { at: '<button' }),
    finding('axe/label', '<input _ngcontent-ng-c123="" formcontrolname="query" type="text" class="ng-untouched ng-pristine ng-valid">', { at: '<input' }),
    finding('wrkr/target-too-small', '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>', { at: '<a', evidence: { page: '/', excerpt: '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>', styles: { display: 'inline' } } }),
    finding('wrkr/focus-not-visible', '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>', { at: '<a' }),
    finding('axe/html-has-lang', '<html><head><title>Ops console</title></head><body>…</body></html>', { at: '<html' }),
  ], {});
  assert.deepEqual(t.fixes.map((f) => f.mode), ['suggest', 'suggest', 'auto', 'auto', 'suggest'], JSON.stringify(t.fixes.map((f) => [f.mode, f.advice, f.mapping?.reason, f.mapping?.candidates])));
  const html = t.read('src/app/toolbar/toolbar.component.html');
  assert.doesNotMatch(html, /aria-label|<label for/);
  const css = t.read('src/app/toolbar/toolbar.component.css');
  assert.match(css, /\.help-link \{ font-size: 10px; min-width: 24px; min-height: 24px; display: inline-flex;/);
  assert.match(css, /\.help-link:focus-visible \{ outline: 2px solid currentColor; outline-offset: 2px; \}/);
  assert.match(t.fixes[4].advice, /too little text/, 'language not guessed without enough text');
  t.done();
}

// ---- plain HTML: a legacy colour attribute is measured; the language and the main part are suggestions ----
{
  const text = 'The library is open every day of the week. Borrow books, films and music, join a reading group, or book a quiet study room for the afternoon. Our librarians can help you find what you are looking for.';
  const t = run({
    'index.html': `<!doctype html>\n<html>\n<body>\n<div id="main">\n<p>${text}</p>\n<font color="41545D">Les Garçons</font>\n</div>\n</body>\n</html>\n`,
  }, [
    finding('axe/html-has-lang', `<html><head></head><body><div id="main"><p>${text.slice(0, 40)}…</p></div></body></html>`, { fingerprint: 'lang1', at: '<html' }),
    finding('axe/color-contrast', '<font color="41545D">Les Garçons</font>', { fingerprint: 'c2', at: '<font', inline: '<font', evidence: { page: '/', excerpt: '<font color="41545D">Les Garçons</font>', styles: { color: 'rgb(65, 84, 93)', 'font-size': '15px', 'font-weight': '700', opacity: '1' } } }),
    finding('axe/landmark-one-main', '<html><head></head><body>…</body></html>'),
  ], { lang1: { text }, c2: { bg: { r: 0, g: 0, b: 0, a: 1 } } });
  assert.deepEqual(t.fixes.map((f) => f.mode), ['suggest', 'auto', 'suggest']);
  const src = t.read('index.html');
  assert.doesNotMatch(src, /lang=|role=/);
  assert.match(t.fixes[0].advice, /letter statistics \(franc\) over 1\d\d characters|letter statistics \(franc\) over 2\d\d characters/);
  assert.match(t.fixes[2].advice, /nobody judged/);
  const legacy = /<font color="([0-9A-F]{6})">/.exec(src)[1];
  assert.ok(ratio(parseColor(legacy), parseColor('#000')) >= 4.5, 'legacy colour attribute fixed, still written without #');
  t.done();
  // One SPA shell serves / (long text) and /login (short): one decision for both (angular-realworld).
  const spa = run({ 'src/index.html': '<!doctype html>\n<html>\n<body><app-root></app-root></body>\n</html>\n' }, [
    finding('axe/html-has-lang', '<html><head></head><body><app-root>…</app-root></body></html>', { fingerprint: 'l1', at: '<html' }),
    finding('axe/html-has-lang', '<html><head></head><body><app-root>…</app-root></body></html>', { fingerprint: 'l2', at: '<html', occurrences: [{ page: '/login', url: 'http://x/login', state: 'initial', details: [] }] }),
  ], { l1: { text }, l2: { text: 'Sign in Need an account? Email Password Sign in' } });
  assert.deepEqual(spa.fixes.map((f) => [f.mode, f.change]), [['suggest', '<html lang="en">'], ['suggest', '<html lang="en">']]);
  // A form error, not a guess: the same tag written the way browsers read it.
  const norm = run({ 'index.html': '<!doctype html>\n<html lang="en_us">\n<body></body>\n</html>\n' }, [finding('axe/html-lang-valid', '<html lang="en_us"><head></head><body></body></html>', { at: '<html' })]);
  assert.match(norm.read('index.html'), /<html lang="en-US">/);
  norm.done();
  spa.done();
}

// ---- what rests on a guess is never applied: the cases a re-scan would have called proven ----
{
  const { measured } = await import('./fixers.js');
  const counter = `export const Row = ({ n, set, drop }) => (<li>\n  <button className="less" onClick={() => set(n - 1)}><i className="bi bi-dash-lg" /><MinusIcon /></button>\n  <button className="more" onClick={() => set(n + 1)}><PlusIcon /></button>\n  <button className="times" onClick={() => set(n * 2)}><XIcon /></button>\n</li>);\n`;
  const files = ['production-line.png', 'border-crossing.jpg', 'street-corner.jpg'];
  const html = `<body>\n${files.map((f) => `<img src="img/${f}">`).join('\n')}\n<input type="checkbox" class="keep"> <label>Remember me</label>\n<input type="email" class="mail">\n</body>\n`;
  const t = run({ 'src/Row.jsx': counter, 'page.html': html }, [
    finding('axe/button-name', '<button class="less"><i class="bi bi-dash-lg"></i><svg></svg></button>', { at: '<button className="less"' }),
    finding('axe/button-name', '<button class="more"><svg></svg></button>', { at: '<button className="more"' }),
    finding('axe/button-name', '<button class="times"><svg></svg></button>', { at: '<button className="times"' }),
    ...files.map((f) => finding('axe/image-alt', `<img src="img/${f}">`, { at: `<img src="img/${f}"` })),
    finding('axe/label', '<input type="email" class="mail">', { at: '<input type="email"' }),
  ]);
  assert.deepEqual(t.fixes.map((f) => f.mode), Array(7).fill('suggest'));
  assert.equal(t.read('src/Row.jsx'), counter);
  assert.equal(t.read('page.html'), html);
  const [less, more, times, ...rest] = t.fixes;
  for (const f of [less, more, times]) assert.doesNotMatch(f.advice, /Remove|\bAdd\b|Close/, 'no name from an icon');
  assert.match(less.advice, /a click runs `onClick=\{\(\) => set\(n - 1\)\}`/, 'what the click does is shown instead');
  for (const f of rest.slice(0, 3)) { assert.equal(f.edits, undefined, 'no empty text on offer from a file name'); assert.match(f.advice, /Look at the picture/); }
  assert.match(rest[3].advice, /if it is this field's/, 'the label before the field is the checkbox\'s');
  t.done();
  // "The finding is gone" counts as proof only of a check that says what it measured.
  const pale = (over) => run({ 'src/P.vue': '<template><p class="p">Hi</p></template>\n<style>\n.p { color: #aaa; }\n</style>\n' }, [finding('axe/color-contrast', '<p class="p">Hi</p>', { fingerprint: 'm1', at: '<p', sets: '.p', evidence: { page: '/', excerpt: '<p class="p">Hi</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } }, ...over })], { m1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  for (const [over, mode] of [[{}, 'auto'], [{ measure: undefined }, 'suggest']]) { const p = pale(over); assert.equal(p.fixes[0].mode, mode, p.fixes[0].advice); p.done(); }
  assert.deepEqual([{ measure: { what: 'contrast', is: 2.85, needs: 4.5 } }, {}].map(measured), [true, false]);
}

// ---- informative content is never invented ----
{
  const t = run({ 'index.html': '<html lang="en"><body><img src="team-photo.jpg"><a href="/cart" class="c"><svg></svg></a><input type="text" name="q2"></body></html>' }, [
    finding('axe/image-alt', '<img src="team-photo.jpg">', { at: '<img' }),
    finding('axe/link-name', '<a href="/cart" class="c"><svg></svg></a>', { at: '<a' }),
    finding('axe/label', '<input type="text" name="q2">', { at: '<input' }),
  ]);
  assert.deepEqual(t.fixes.map((f) => f.mode), ['suggest', 'suggest', 'suggest']);
  assert.doesNotMatch(t.read('index.html'), /alt=|aria-label=/);
  t.done();
}

// ---- colour math ----
{
  for (const [fg, bg, target] of [['#aaaaaa', '#ffffff', 4.5], ['#3366cc', '#000000', 4.5], ['#e07000', '#ffffff', 3], ['#777', '#222', 4.5]]) {
    const r = nearestPassing(parseColor(fg), parseColor(bg), target);
    assert.ok(r && r.ratio >= target, `${fg} on ${bg} reaches ${target}`);
    const h0 = rgbToHsl(parseColor(fg)), h1 = rgbToHsl(r.color);
    if (h0.s > 0.05) assert.ok(Math.abs(h0.h - h1.h) < 3, `${fg}: hue kept (${h0.h.toFixed(0)} -> ${h1.h.toFixed(0)})`);
  }
  assert.equal(formatLike('hsl(210, 10%, 70%)', { ...parseColor('#757575'), hsl: { h: 210, s: 0.1, l: 0.46 } }), 'hsl(210, 10%, 46%)');
  const rules = readRules('a { color: red; }\n@media (x) { .b:focus { outline: none } }');
  assert.deepEqual(rules.map((r) => r.selector), ['a', '.b:focus']);
  assert.equal(rules[1].decls[0].value, 'none');
}

// ---- edits shared by one component are one edit; colliding edits are not both applied ----
{
  const t = run({ 'src/Chip.jsx': 'export const Chip = ({ t }) => <button className="chip">{t}</button>;\n', 'src/chip.css': '.chip { font-size: 10px; }\n' }, [
    finding('wrkr/target-too-small', '<button class="chip">a</button>', { at: '<button' }),
    finding('wrkr/target-too-small', '<button class="chip">b</button>', { at: '<button' }),
  ]);
  assert.deepEqual(t.fixes.map((f) => f.mode), ['auto', 'auto']);
  assert.equal(t.fixes[0].edits[0], t.fixes[1].edits[0], 'one edit, linked to both findings');
  assert.equal((t.read('src/chip.css').match(/min-width/g) ?? []).length, 1);
  t.done();
}

// ---- proof: gone, regressed, and a patched copy that no longer builds ----
{
  const pg = (key) => ({ key, status: 'ok', checkErrors: [] });
  const a = finding('axe/button-name', '<button class="i"><svg></svg></button>');
  const b = finding('axe/button-name', '<button class="j"><svg></svg></button>');
  const before = { pages: [pg('/')], findings: [a, b] };
  let e = evaluate(before, { pages: [pg('/')], findings: [b] }, [a]);
  assert.deepEqual([...e.gone], [a.fingerprint]);
  assert.equal(e.regressions.length + e.lost.length, 0);
  // Fixed one, but a new finding of the same rule appeared on the page.
  e = evaluate(before, { pages: [pg('/')], findings: [b, finding('axe/button-name', '<button class="k"></button>')] }, [a]);
  assert.equal(e.regressions[0]?.excess, 1);
  // A check that got to nothing it had to try speaks for its own rules: what it does not find is not gone, and the page is not lost for the others.
  {
    const rule = 'wrkr/layer-opens-without-focus', layer = finding(rule, '<button id="q">?</button>'), blind = { ...pg('/'), tried: [{ check: 'layers', tried: 0, of: 8, why: 'x', rules: [rule] }], checkErrors: [{ check: 'layers', error: 'tried 0 of 8: x', rules: [rule] }] }, part = { ...pg('/'), tried: [{ check: 'layers', tried: 7, of: 8, why: 'x', rules: [rule] }] };
    const was2 = { pages: [pg('/')], findings: [a, layer] }, on = (page) => evaluate(was2, { pages: [page], findings: [] }, [a, layer]);
    assert.deepEqual([[...on(pg('/')).gone], [...on(blind).gone], [...on(part).gone]], [[a.fingerprint, layer.fingerprint], [a.fingerprint], [a.fingerprint]]);
    assert.deepEqual(on(blind).lost, []);
    // Nor is what it finds once it runs held against a repair.
    assert.equal(evaluate({ pages: [blind], findings: [a] }, { pages: [pg('/')], findings: [layer] }, [a]).regressions.length, 0);
    assert.equal(evaluate({ pages: [pg('/')], findings: [a] }, { pages: [pg('/')], findings: [layer] }, [a]).regressions.length, 1);
  }
  // The patched copy did not build (fix/index.js measures it as no pages): nothing is gone, every page is lost.
  e = evaluate(before, { pages: [], findings: [], buildFailed: 'build failed' }, [a]);
  assert.equal(e.gone.size, 0);
  assert.deepEqual(e.lost, ['/']);
  // A control made reachable (tabindex="-1" removed) meets a focus review: on that element it is
  // not a regression; the same review elsewhere, or a failure on it, still is.
  const r0 = finding('ibm/widget_tabbable_exists', '<button tabindex="-1" class="buy">Add to cart</button>', { kind: 'review' });
  const was = { pages: [pg('/')], findings: [r0] };
  const look = (ex, kind) => ({ ...finding('ibm/style_focus_visible', ex), kind });
  e = evaluate(was, { pages: [pg('/')], findings: [look('<button class="buy">Add to cart</button>', 'review')] }, [r0]);
  assert.equal(e.regressions.length, 0, 'a review on the element the fix made reachable');
  e = evaluate(was, { pages: [pg('/')], findings: [look('<button class="other">Remove</button>', 'review')] }, [r0]);
  assert.equal(e.regressions.length, 1, 'the same review on another element');
  e = evaluate(was, { pages: [pg('/')], findings: [look('<button class="buy">Add to cart</button>', 'fail')] }, [r0]);
  assert.equal(e.regressions.length, 1, 'a failure on it');
  // Seen in one measurement of the unchanged page and not in the next: neither a regression nor something a fix made go away.
  const flicker = finding('ibm/style_focus_visible', '<select id="s"></select>', { kind: 'review' });
  const without = { pages: [pg('/')], findings: [] }, shown = { pages: [pg('/')], findings: [flicker] };
  const bad = evaluate(without, shown, []).regressions;
  assert.equal(bad.length, 1);
  const unsteady = unsteadyIn(without, shown, bad);
  assert.equal(evaluate(without, shown, [], { unsteady }).regressions.length, 0);
  assert.equal(evaluate(shown, without, [flicker]).gone.size, 1);
  assert.equal(evaluate(shown, without, [flicker], { unsteady }).gone.size, 0, 'not proven by a check that sees it only sometimes');
  assert.equal(unsteadyIn(shown, shown, bad).size, 0);
  // Two buttons that look the same, and one of them is not seen each time: counted, or it would be held against the fixes.
  const twin = () => finding('wrkr/contrast-on-pixels', '<button class="like"> 2</button>'), one = { pages: [pg('/')], findings: [twin()] }, two = { pages: [pg('/')], findings: [twin(), twin()] };
  const more = evaluate(one, two, []).regressions;
  assert.equal(more[0].excess, 1);
  assert.equal(evaluate(one, two, [], { unsteady: unsteadyIn(one, two, more) }).regressions.length, 0);
  assert.equal(unsteadyIn(two, two, more).size, 0, 'and one that is there every time is a regression still');
  // A new finding above the project's conformance target (AAA for AA) is reported, never a regression.
  const aaa = { ...finding('axe/color-contrast-enhanced', '<p class="note">x</p>'), level: 'AAA' };
  e = evaluate(before, { pages: [pg('/')], findings: [b, aaa] }, [a]);
  assert.equal(e.regressions.length, 0, 'AAA under an AA target');
  e = evaluate(before, { pages: [pg('/')], findings: [b, aaa] }, [a], { standard: 'wcag22-aaa' });
  assert.equal(e.regressions[0]?.rule, 'axe/color-contrast-enhanced', 'AAA under an AAA target');
}

// ---- wrkr's own output inside the repository is not source (older versions wrote wrkr-fix/ there) ----
{
  const dir = repo({ 'index.html': '<button></button>', 'wrkr-fix/work/before/index.html': '<button></button>', 'out-x/work/before/index.html': '<button></button>', [`out-x/${OUTPUT_MARK}`]: '' });
  assert.deepEqual(listSources(dir).templates.map((p) => p.slice(dir.length + 1).replace(/\\/g, '/')), ['index.html']);
  rmSync(dir, { recursive: true, force: true });
}

// ---- CSS-in-JS: styled-components templates are stylesheets (react-shopping-cart) ----
{
  const src = "import styled from 'styled-components';\nexport const Price = styled.p`\n  margin: 0;\n  color: #9c9b9b;\n  background: ${({ theme }) => theme.colors.primary};\n  &:hover { color: #777; }\n  b { font-size: 1.2em; }\n`;\nexport const Box = styled(Link).attrs({ x: 1 })`color: ${(p) => p.c};`;\n";
  const rules = cssInJs(src).flatMap((b) => b.rules);
  const own = rules.filter((r) => r.selector === '&');
  assert.deepEqual(own[0].decls.map((d) => [d.prop, src.slice(d.vStart, d.vEnd)]), [['margin', '0'], ['color', '#9c9b9b'], ['background', '']]);
  assert.ok(rules.some((r) => r.selector === '&:hover' && src.slice(r.decls[0].vStart, r.decls[0].vEnd) === '#777'));
  assert.equal(src.slice(own[1].decls[0].vStart, own[1].decls[0].vEnd), '', 'an interpolated colour is not a written one');
  const t = run({ 'src/Price.tsx': 'export const P = ({ v }) => <Price><b>{v}</b></Price>;\n', 'src/style.ts': src },
    [finding('axe/color-contrast', '<b>$1.21</b>', { fingerprint: 's1', at: '<b>', sets: '&', evidence: { page: '/', excerpt: '<b>$1.21</b>', styles: { color: 'rgb(156, 155, 155)', 'font-size': '16px', 'font-weight': '700', opacity: '1' } } })],
    { s1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  assert.equal(t.fixes[0].mode, 'auto', t.fixes[0].advice);
  assert.match(t.read('src/style.ts'), /color: #[0-9a-f]{6};\n  background: \$\{/);
  t.done();
}

// ---- an attribute alone on its line, removed: the line goes too (no blank line in the diff) ----
{
  const vue = '<template>\r\n  <fieldset\r\n    class="form-group"\r\n    aria-required="true"\r\n  >\r\n  </fieldset>\r\n</template>\r\n';
  const dir = repo({ 'src/Login.vue': vue });
  const s = vue.indexOf('aria-required');
  applyEdits([{ rel: 'src/Login.vue', start: s, end: s + 'aria-required="true"'.length, text: '' }], dir, { join });
  assert.equal(readFileSync(join(dir, 'src/Login.vue'), 'utf8'), '<template>\r\n  <fieldset\r\n    class="form-group"\r\n  >\r\n  </fieldset>\r\n</template>\r\n');
  // (An attribute removed from a line that keeps others: only the attribute.)
  const one = '<input id="a" aria-required="true" />\n';
  const d2 = repo({ 'a.html': one });
  const t2 = one.indexOf(' aria-required');
  applyEdits([{ rel: 'a.html', start: t2, end: t2 + ' aria-required="true"'.length, text: '' }], d2, { join });
  assert.equal(readFileSync(join(d2, 'a.html'), 'utf8'), '<input id="a" />\n');
  rmSync(dir, { recursive: true, force: true }); rmSync(d2, { recursive: true, force: true });
  // An attribute added to a tag that puts one attribute per line: on its own line, at their indent.
  const reg = '<template>\r\n  <input\r\n    type="text"\r\n    aria-label="Username"\r\n  >\r\n</template>\r\n';
  const d3 = repo({ 'src/Register.vue': reg });
  const at = reg.indexOf('<input') + '<input'.length;
  applyEdits([{ rel: 'src/Register.vue', start: at, end: at, text: ' autocomplete="username"' }], d3, { join });
  assert.equal(readFileSync(join(d3, 'src/Register.vue'), 'utf8'), '<template>\r\n  <input\r\n    autocomplete="username"\r\n    type="text"\r\n    aria-label="Username"\r\n  >\r\n</template>\r\n');
  // (On a one-line tag it stays where it was put.)
  const d4 = repo({ 'b.html': '<input type="text">\n' });
  applyEdits([{ rel: 'b.html', start: 6, end: 6, text: ' autocomplete="username"' }], d4, { join });
  assert.equal(readFileSync(join(d4, 'b.html'), 'utf8'), '<input autocomplete="username" type="text">\n');
  rmSync(d3, { recursive: true, force: true }); rmSync(d4, { recursive: true, force: true });
}

// ---- a look that tells a state apart: gone is that both are the same, or the other way round and closer ----
{
  const { switchedOn, toldNoMore } = await import('./looks.js'), look = (c, o = '1') => ({ '0 color': 'rgb(64, 70, 84)', '0 background': c, ...(o !== '1' && { '0 opacity': o }) });
  const brand = 'rgb(51, 170, 68)', hover = 'rgb(43, 142, 58)', dark = 'rgb(41, 135, 54)', darker = 'rgb(33, 110, 45)', no = toldNoMore([look(brand), look(hover)], [look(dark), look(hover)]);
  assert.deepEqual(no, [{ what: 'background', was: ['#33aa44', '#2b8e3a'], is: ['#298736', '#2b8e3a'] }], 'a button that was darker under the pointer is a little lighter now');
  assert.ok(toldNoMore([look(brand), look(hover)], [look(hover), look(hover)]));
  assert.equal(toldNoMore([look(brand), look(hover)], [look(dark), look(darker)]), null, 'the step was kept');
  assert.equal(toldNoMore([look(brand), look(hover)], [look(darker), look(brand)]), null, 'the other way round, and further apart');
  assert.equal(toldNoMore([look(brand), look(hover)], [look(dark), { ...look(hover), '0 line': 'underline' }]), null, 'something else tells it');
  assert.equal(toldNoMore([look(brand), look(brand)], [look(dark), look(dark)]), null, 'it never did');
  assert.deepEqual(toldNoMore([look(brand), look(brand, '0.5')], [look(brand), look(brand)]), [{ what: 'opacity', was: ['none', '0.5'], is: ['none', 'none'] }]);
  const tag = (t) => switchedOn(t, '<a href="#/" class="panel is-off">');
  assert.deepEqual(tag('<a href="#/" class="panel" class:is-off={!key}'), ['is-off']);
  assert.deepEqual(tag('<a href="#/" class="panel {key ? \'\' : \'is-off\'}">'), ['is-off']);
  assert.deepEqual(tag('<a href="#/" class="panel" [class.is-off]="!key">'), ['is-off']);
  assert.deepEqual(tag(`<a href="#/" className={key ? 'panel' : 'panel is-off'}>`), ['panel', 'is-off']);
  assert.deepEqual(tag('<a href="#/" class="panel is-off">'), [], 'always there: no state');
  assert.deepEqual(tag('<a href="#/" class={styles}>'), [], 'a name made elsewhere is not known');
}

// ---- how long a run may take is said before it, and in time once a page was measured ----
{
  assert.deepEqual(measurements({ rounds: 4, isolation: 15 }), { usual: 2, full: 6, part: 57 });
  assert.equal(measurements({ rounds: 4, isolation: 15, agent: true }).full, 11);
  const free = beforeRun({ pages: 10, minutes: null, rounds: 4, isolation: 0 }).join('\n'), set = beforeRun({ pages: 10, minutes: 30, rounds: 4, isolation: 0 }).join('\n');
  assert.match(free, /^time: no limit is set \(--max-minutes N sets one\)\n  at worst: 7 measurements of up to 10 pages/);
  assert.match(set, /^time: no measurement of a change and no press starts after 30 minutes/);
  const then = afterFirst({ first: 60, press: 1, rounds: 4, isolation: 0 });
  assert.match(then, /took 60 seconds\. When every change holds, 2 more follow: about 2 minutes\. At worst 6 more and 12 of some pages: 18 minutes; presses on 1 page: at most about 12 minutes\./);
}

// Nothing but colours: then what the browser gives another colour is what the edit does, and no more has to be compared.
{
  const css = ':root {\n  --ink: #222;\n  --soft: #999\n}\n.date { color: var(--soft); margin: 0 }\n', to = (a, b) => onlyColours(css, css.replace(a, b), css);
  assert.equal(to('#999', '#666'), true, 'a name gets another colour');
  assert.equal(to('--soft: #999', '--soft: #999;\n  --soft-strong: #666') && to('var(--soft)', 'var(--ink)'), true, 'a new name for a colour, and the name of another one');
  assert.equal(to('var(--soft)', '#666'), true);
  assert.equal(to('margin: 0', 'margin: 1px'), false);
  assert.equal(to('#999', '4px'), false);
  assert.equal(to('.date', '.day'), false);
  assert.equal(to('var(--soft); margin: 0', 'var(--soft); margin: 0; text-decoration: underline'), false);
  assert.equal(to('--soft: #999', '--soft: #999;\n  --gap: 4px'), false, 'a new name for something else');
  assert.equal(to('var(--soft)', 'var(--gone)'), false, 'a name nobody gave a colour');
}

console.log('fix: all tests passed');
