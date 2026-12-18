// Self-test of finding -> source mapping and fix generation (no browser, no
// build): one small repository per template syntax, findings shaped like
// the scanner's (the rendered markup includes what frameworks add, e.g.
// Vue's data-v-*, Angular's _ngcontent-*).
//   node fix/test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { readTag, listSources, OUTPUT_MARK } from './source.js';
import { prBody, commentBody } from './body.js';
import { plan, applyEdits } from './plan.js';
import { parseColor, ratio, nearestPassing, rgbToHsl, formatLike } from './color.js';
import { readRules, cssInJs } from './css.js';
import { evaluate } from './prove.js';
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
  evidence: { page: '/', excerpt, styles: {} }, ...over,
});
const run = (files, findings, probes = {}) => {
  const dir = repo(files);
  const { fixes } = plan({ findings }, dir, { probes });
  const edits = fixes.flatMap((f) => (f.mode === 'auto' ? f.edits : []));
  applyEdits(edits, dir, { join });
  const read = (rel) => readFileSync(join(dir, rel), 'utf8');
  return { fixes, read, done: () => rmSync(dir, { recursive: true, force: true }) };
};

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

// ---- React: icon button, decorative image, orphan label ----
{
  const t = run({
    'src/App.jsx': `export default function App() {\n  return (<div>\n    <button className="close" onClick={close}><XMarkIcon className="h-4" /></button>\n    <img src="/spacer.png" width="1" />\n    <label>Email address</label>\n    <input type="email" name="email" />\n  </div>);\n}\n`,
  }, [
    finding('axe/button-name', '<button class="close"><svg class="h-4"></svg></button>'),
    finding('axe/image-alt', '<img src="/spacer.png" width="1">'),
    finding('axe/label', '<input type="email" name="email">'),
  ]);
  assert.deepEqual(t.fixes.map((f) => f.mode), ['auto', 'auto', 'auto']);
  const src = t.read('src/App.jsx');
  assert.match(src, /<button aria-label="Close" className="close"/);
  assert.match(src, /<img alt="" src="\/spacer.png"/);
  assert.match(src, /<label htmlFor="email">Email address<\/label>/, 'JSX uses htmlFor');
  assert.match(src, /<input id="email" type="email"/);
  t.done();
}

// ---- Vue SFC: ligature icon, scoped style contrast, v-model select with label ----
{
  const t = run({
    'src/Cart.vue': `<template>\n  <div>\n    <button class="rm" @click="remove(i)"><span class="material-icons" aria-hidden="true">delete</span></button>\n    <p class="fine">Prices include VAT.</p>\n    <label>Country</label>\n    <select v-model="country"><option value="">Choose…</option></select>\n  </div>\n</template>\n<style scoped>\n.fine { color: #aaa; }\n</style>\n`,
  }, [
    finding('axe/button-name', '<button data-v-7a1b2c3d="" class="rm"><span data-v-7a1b2c3d="" class="material-icons" aria-hidden="true">delete</span></button>'),
    finding('axe/color-contrast', '<p data-v-7a1b2c3d="" class="fine">Prices include VAT.</p>', { evidence: { page: '/', excerpt: '<p data-v-7a1b2c3d="" class="fine">Prices include VAT.</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } }),
    finding('axe/select-name', '<select data-v-7a1b2c3d=""><option data-v-7a1b2c3d="" value="">Choose…</option></select>'),
  ], {});
  // Contrast needs the measured background: given as a probe.
  assert.equal(t.fixes[0].mode, 'auto');
  assert.match(t.read('src/Cart.vue'), /<button aria-label="Delete" class="rm"/);
  assert.equal(t.fixes[1].mode, 'suggest', 'no measured background: suggestion, not a guess');
  assert.equal(t.fixes[2].mode, "auto", JSON.stringify([t.fixes[2].advice, t.fixes[2].mapping?.reason, t.fixes[2].mapping?.candidates]));
  assert.match(t.read('src/Cart.vue'), /<label for="country">Country<\/label>/);
  t.done();
  const fp = `fp${n - 1}`;
  const t2 = run({ 'src/Cart.vue': '<template><p class="fine">Prices include VAT.</p></template>\n<style scoped>\n.fine { color: #aaa; }\n</style>\n' },
    [finding('axe/color-contrast', '<p data-v-1="" class="fine">Prices include VAT.</p>', { fingerprint: 'c1', evidence: { page: '/', excerpt: '<p data-v-1="" class="fine">Prices include VAT.</p>', styles: { color: 'rgb(170, 170, 170)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } })],
    { c1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  assert.equal(t2.fixes[0].mode, 'auto');
  const out = /\.fine \{ color: (#[0-9a-f]+); \}/.exec(t2.read('src/Cart.vue'))[1];
  assert.ok(ratio(parseColor(out), parseColor('#fff')) >= 4.5, `${out} passes`);
  assert.equal(out.length, 7, 'short hex is rewritten as full hex');
  t2.done();
  void fp;
  // A token edit that keeps its scale's order is applied; one that moves past
  // a sibling (base darker than hover) is a suggestion (vue3-realworld's --brand).
  const tok = (css) => run({ 'src/A.vue': '<template><a class="cta">Read more</a></template>\n', 'src/vars.css': css, 'src/a.css': '.cta { color: var(--brand); }\n' },
    [finding('axe/color-contrast', '<a data-v-1="" class="cta">Read more</a>', { fingerprint: 'k1', evidence: { page: '/', excerpt: '<a data-v-1="" class="cta">Read more</a>', styles: { color: 'rgb(51, 170, 68)', 'font-size': '16px', 'font-weight': '400', opacity: '1' } } })],
    { k1: { bg: { r: 255, g: 255, b: 255, a: 1 } } });
  const t3 = tok(':root { --brand: #33aa44; --brand-hover: #2b8e3a; --brand-active: #237630; }\n');
  assert.equal(t3.fixes[0].mode, 'suggest');
  assert.match(t3.fixes[0].advice, /--brand-hover/);
  assert.match(t3.read('src/vars.css'), /--brand: #33aa44/, 'not applied');
  t3.done();
  const t4 = tok(':root { --brand: #33aa44; --brand-hover: #1e6b2a; }\n');
  assert.equal(t4.fixes[0].mode, 'auto', t4.fixes[0].advice);
  t4.done();
}

// ---- generic icon components: the icon is in a prop (chatgpt-web's <Fa icon={faEllipsis}/>) ----
{
  const t = run({ 'src/Bar.svelte': '<button class="x"><span class="icon"><Fa icon={faXmark}/></span></button>\n<button class="m"><Fa icon={faEllipsis}/></button>\n<button class="d"><Fa icon={item.icon}/></button>\n' }, [
    finding('axe/button-name', '<button class="x"><span class="icon"><svg></svg></span></button>'),
    finding('axe/button-name', '<button class="m"><svg></svg></button>'),
    finding('axe/button-name', '<button class="d"><svg></svg></button>'),
  ]);
  assert.equal(t.fixes[0].mode, 'auto');
  assert.match(t.read('src/Bar.svelte'), /<button aria-label="Close" class="x">/);
  assert.equal(t.fixes[1].mode, 'suggest');
  assert.match(t.fixes[1].advice, /"Ellipsis"/);
  assert.equal(t.fixes[2].mode, 'suggest');
  assert.doesNotMatch(t.fixes[2].advice, /"Fa"/);
  t.done();
}

// ---- Svelte: sprite icon; ambiguous identical markup in two components ----
{
  const t = run({
    'src/Header.svelte': '<header><button class="menu" onclick={toggle}><svg aria-hidden="true"><use href="#icon-menu"></use></svg></button>\n<button class="icon"><i class="bi bi-gear"></i></button></header>\n',
    'src/Footer.svelte': '<footer><button class="icon"><i class="bi bi-gear"></i></button></footer>\n',
  }, [
    finding('axe/button-name', '<button class="menu svelte-1x2y3z"><svg aria-hidden="true"><use href="#icon-menu"></use></svg></button>'),
    finding('axe/button-name', '<button class="icon svelte-1x2y3z"><i class="bi bi-gear"></i></button>'),
  ]);
  assert.equal(t.fixes[0].mode, 'auto');
  assert.match(t.read('src/Header.svelte'), /<button aria-label="Menu" class="menu"/);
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
    finding('axe/button-name', '<button _ngcontent-ng-c123="" mat-icon-button="" class="close mdc-icon-button"><mat-icon _ngcontent-ng-c123="" role="img" class="mat-icon" aria-hidden="true">close</mat-icon></button>'),
    finding('axe/label', '<input _ngcontent-ng-c123="" formcontrolname="query" type="text" class="ng-untouched ng-pristine ng-valid">'),
    finding('wrkr/target-too-small', '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>', { evidence: { page: '/', excerpt: '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>', styles: { display: 'inline' } } }),
    finding('wrkr/focus-not-visible', '<a _ngcontent-ng-c123="" routerlink="/help" class="help-link" href="/help">Help</a>'),
    finding('axe/html-has-lang', '<html><head><title>Ops console</title></head><body>…</body></html>'),
  ], {});
  assert.deepEqual(t.fixes.map((f) => f.mode), ["auto", "auto", "auto", "auto", "suggest"], JSON.stringify(t.fixes.map((f) => [f.mode, f.advice, f.mapping?.reason, f.mapping?.candidates])));
  const html = t.read('src/app/toolbar/toolbar.component.html');
  assert.match(html, /<button aria-label="Close" mat-icon-button/);
  assert.match(html, /<label for="search">Search<\/label>/);
  assert.match(html, /<input id="search" formControlName="query"/);
  const css = t.read('src/app/toolbar/toolbar.component.css');
  assert.match(css, /\.help-link \{ font-size: 10px; min-width: 24px; min-height: 24px; display: inline-flex;/);
  assert.match(css, /\.help-link:focus-visible \{ outline: 2px solid currentColor; outline-offset: 2px; \}/);
  assert.match(t.fixes[4].advice, /too little text/, 'language not guessed without enough text');
  t.done();
}

// ---- plain HTML: legacy colour attribute, lang from page text, landmark ----
{
  const text = 'The library is open every day of the week. Borrow books, films and music, join a reading group, or book a quiet study room for the afternoon. Our librarians can help you find what you are looking for.';
  const t = run({
    'index.html': `<!doctype html>\n<html>\n<body>\n<div id="main">\n<p>${text}</p>\n<font color="41545D">Les Garçons</font>\n</div>\n</body>\n</html>\n`,
  }, [
    finding('axe/html-has-lang', `<html><head></head><body><div id="main"><p>${text.slice(0, 40)}…</p></div></body></html>`, { fingerprint: 'lang1' }),
    finding('axe/color-contrast', '<font color="41545D">Les Garçons</font>', { fingerprint: 'c2', evidence: { page: '/', excerpt: '<font color="41545D">Les Garçons</font>', styles: { color: 'rgb(65, 84, 93)', 'font-size': '15px', 'font-weight': '700', opacity: '1' } } }),
    finding('axe/landmark-one-main', '<html><head></head><body>…</body></html>'),
  ], { lang1: { text }, c2: { bg: { r: 0, g: 0, b: 0, a: 1 } } });
  assert.deepEqual(t.fixes.map((f) => f.mode), ['auto', 'auto', 'auto']);
  const src = t.read('index.html');
  assert.match(src, /<html lang="en">/);
  assert.match(src, /<div role="main" id="main">/);
  const legacy = /<font color="([0-9A-F]{6})">/.exec(src)[1];
  assert.ok(ratio(parseColor(legacy), parseColor('#000')) >= 4.5, 'legacy colour attribute fixed, still written without #');
  t.done();
  // One SPA shell serves / (long text) and /login (short): one decision for both (angular-realworld).
  const spa = run({ 'src/index.html': '<!doctype html>\n<html>\n<body><app-root></app-root></body>\n</html>\n' }, [
    finding('axe/html-has-lang', '<html><head></head><body><app-root>…</app-root></body></html>', { fingerprint: 'l1' }),
    finding('axe/html-has-lang', '<html><head></head><body><app-root>…</app-root></body></html>', { fingerprint: 'l2', occurrences: [{ page: '/login', url: 'http://x/login', state: 'initial', details: [] }] }),
  ], { l1: { text }, l2: { text: 'Sign in Need an account? Email Password Sign in' } });
  assert.deepEqual(spa.fixes.map((f) => f.mode), ['auto', 'auto']);
  assert.equal(spa.fixes[0].edits[0].id ?? spa.fixes[0].edits[0], spa.fixes[1].edits[0].id ?? spa.fixes[1].edits[0], 'one shared edit');
  spa.done();
}

// ---- informative content is never invented ----
{
  const t = run({ 'index.html': '<html lang="en"><body><img src="team-photo.jpg"><a href="/cart" class="c"><svg></svg></a><input type="text" name="q2"></body></html>' }, [
    finding('axe/image-alt', '<img src="team-photo.jpg">'),
    finding('axe/link-name', '<a href="/cart" class="c"><svg></svg></a>'),
    finding('axe/label', '<input type="text" name="q2">'),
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
    finding('wrkr/target-too-small', '<button class="chip">a</button>'),
    finding('wrkr/target-too-small', '<button class="chip">b</button>'),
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
  // The patched copy did not build (fix/index.js measures it as no pages): nothing is gone, every page is lost.
  e = evaluate(before, { pages: [], findings: [], buildFailed: 'build failed' }, [a]);
  assert.equal(e.gone.size, 0);
  assert.deepEqual(e.lost, ['/']);
}

// ---- wrkr's own output inside the repository is not source (the Action writes wrkr-fix/ there) ----
{
  const dir = repo({ 'index.html': '<button></button>', 'wrkr-fix/work/before/index.html': '<button></button>', 'out-x/work/before/index.html': '<button></button>', [`out-x/${OUTPUT_MARK}`]: '' });
  assert.deepEqual(listSources(dir).templates.map((p) => p.slice(dir.length + 1).replace(/\\/g, '/')), ['index.html']);
  rmSync(dir, { recursive: true, force: true });
}

// ---- GitHub bodies stay under the limit; a patch is whole or absent ----
{
  const md = '# wrkr fixes\n' + '- a line of explanation\n'.repeat(5000);
  const patch = 'diff --git a/x b/x\n' + '+y\n'.repeat(100);
  const c = commentBody({ fixesMd: md, patch, suggestions: '+s\n'.repeat(40000) });
  assert.ok([...c].length <= 65536, 'comment fits');
  assert.ok(c.includes(patch.trim()), 'the proven patch is whole');
  assert.match(c, /suggestions\.patch` in the `wrkr-fix` workflow artifact/);
  const huge = commentBody({ fixesMd: '# x\n', patch: '+z\n'.repeat(30000) });
  assert.ok(!huge.includes('+z\n+z') && /fixes\.patch` in the `wrkr-fix`/.test(huge), 'a too-long patch is pointed to, never cut');
  assert.ok([...prBody(md)].length <= 65536 && /shortened/.test(prBody(md)));
  assert.equal(prBody('# short\n'), '# short\n');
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
    [finding('axe/color-contrast', '<b>$1.21</b>', { fingerprint: 's1', evidence: { page: '/', excerpt: '<b>$1.21</b>', styles: { color: 'rgb(156, 155, 155)', 'font-size': '16px', 'font-weight': '700', opacity: '1' } } })],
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

console.log('fix: all tests passed');
