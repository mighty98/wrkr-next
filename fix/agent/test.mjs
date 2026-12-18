// Unit tests for the fix agent's pure parts (no browser, no model):
//   node fix/agent/test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { costOf, billing, runBilling, monthBill, PLAN, MARGIN, BYOK_SHARE } from './pricing.js';
import { Ledger, CapReached } from './ledger.js';
import { validateChange, colourProblemOf, dropRepeatedTokens } from './validate.js';
import { FixMemory, anonymise } from './memory.js';
import { FallbackProvider, MockProvider, ProviderError } from './providers.js';
import { readTag, lineOf } from '../source.js';

let n = 0;
const test = async (name, fn) => { try { await fn(); n++; } catch (e) { console.error(`FAIL ${name}\n${e.stack}`); process.exitCode = 1; } };

await test('pricing: cache and batch', () => {
  // 1M of each on Sonnet: 2 + 2.5 (write 1.25x) + 0.2 + 10
  assert.equal(costOf('claude-sonnet-5-5', { input: 1e6, cacheWrite: 1e6, cacheRead: 1e6, output: 1e6 }), 14.7);
  assert.equal(costOf('claude-haiku-5-5', { input: 1e6, output: 1e6 }, { batch: true }), 0.3);
  assert.equal(costOf('no-such-model', { input: 1 }), null);
  // Hosted never costs more than BYOK_SHARE of the same work on the customer's key.
  const b = billing(1);
  assert.equal(b.price, BYOK_SHARE);
  assert.ok(b.margin < 0, 'no cloud saving: we eat the difference, the price stays under BYOK');
  const batched = billing(0.5, { byokCost: 1 });
  assert.equal(batched.price, 0.5 * (1 + MARGIN));
  assert.ok(batched.price < batched.byokCost && batched.margin > 0);
  assert.equal(billing(1, { byok: true }).price, 0);
});

await test('cloud run: cheaper than BYOK and profitable on every measured app (run20)', () => {
  // [first learn s, cached s]: what a fresh CI runner takes, and ours with the learned map kept.
  const apps = { directus: [8042, 266], portainer: [9875, 546], vikunja: [2362, 169], shlink: [1310, 136], vue: [150, 22], ng: [95, 19], ra: [931, 64], actual: [5053, 499], mealie: [2771, 200] };
  for (const [app, [first, cached]] of Object.entries(apps)) {
    const r = runBilling({ seconds: cached + first / 20, byokSeconds: first, tokens: 0.03, byokTokens: 0.06 });
    assert.ok(r.cheaper && r.price <= r.byokCost * BYOK_SHARE + 1e-12, `${app}: cheaper than BYOK`);
    assert.ok(r.profitable && r.margin >= r.cost * MARGIN - 1e-12, `${app}: at least cost + margin`);
  }
  // A first learn on our runner still earns: our minute costs less than a hosted CI minute.
  assert.ok(runBilling({ seconds: 9875, byokSeconds: 9875, tokens: 0.1, byokTokens: 0.1 }).profitable);
});

await test('cloud plan: every month, every measured app, cheaper than BYOK and above cost', () => {
  const apps = { directus: [8042, 266], portainer: [9875, 546], vikunja: [2362, 169], shlink: [1310, 136], vue: [150, 22], ng: [95, 19], ra: [931, 64], actual: [5053, 499], mealie: [2771, 200] };
  for (const n of [1, 30, 300, 1000, 1500]) for (const [app, [first, cached]] of Object.entries(apps)) {
    const r = runBilling({ seconds: cached + first / 20, byokSeconds: first, tokens: 0.03, byokTokens: 0.06 });
    const m = monthBill(Array(n).fill(r));
    assert.ok(m.cheaper && m.profitable, `${app} at ${n} runs: bill ${m.bill}, BYOK ${m.byokCost}, cost ${m.cost}`);
    if (n <= PLAN.RUNS_INCLUDED) assert.ok(m.bill <= PLAN.CAP_MONTH + 1e-9);
  }
});

await test('ledger: hosted batch and shared fixes keep the price under BYOK', () => {
  const l = new Ledger({ byokBatch: false });
  const usage = { input: 100000, output: 20000 };
  l.record({ task: 'a', step: 'write', result: { model: 'claude-sonnet-5-5', provider: 'anthropic', batch: true, usage } });
  l.credit({ task: 'b', byokCost: 0.4 });
  const s = l.summary();
  const list = costOf('claude-sonnet-5-5', usage);
  assert.ok(Math.abs(s.cost - list / 2) < 1e-9, 'we paid the batch price');
  assert.ok(Math.abs(s.byokCost - (list + 0.4)) < 1e-9, 'BYOK pays list price and the call the shared fix saved');
  assert.ok(s.price <= s.byokCost * BYOK_SHARE + 1e-12 && s.margin > 0 && s.sharedFixes === 1);
});

await test('ledger: cap stops before a call that could pass it', () => {
  const l = new Ledger({ cap: 0.01 });
  l.record({ task: 't', step: 'x', result: { model: 'claude-sonnet-5-5', provider: 'anthropic', usage: { input: 2000, output: 500 } } });
  assert.ok(Math.abs(l.spent - 0.009) < 1e-9);
  assert.throws(() => l.reserve(0.002), CapReached);
  l.reserve(0.0005);
  assert.equal(l.summary().calls, 1);
});

const repo = mkdtempSync(join(tmpdir(), 'wrkr-agent-test-'));
mkdirSync(join(repo, 'src'));
const jsx = `export default function A() {\n  return (\n    <div className="row">\n      <button className="icon-btn" onClick={save}><BookmarkIcon /></button>\n      <span>Filter</span>\n    </div>\n  );\n}\n`;
writeFileSync(join(repo, 'src/A.jsx'), jsx);
const win = [{ rel: 'src/A.jsx', file: join(repo, 'src/A.jsx'), from: 1, to: 8 }];
const site = [{ file: 'src/A.jsx', startLine: 4, endLine: 4, change: 'x' }];
const line4 = jsx.split('\n')[3];
const conv = { srOnly: null, i18n: null };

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

await test('validate: contrast fixes use the app\'s tokens', async () => {
  const css = `:root {\n  --text: #333;\n  --text-light: #bbb;\n}\n.date {\n  color: var(--text-light);\n}\n`;
  writeFileSync(join(repo, 'src/a.css'), css);
  const cw = [{ rel: 'src/a.css', file: join(repo, 'src/a.css'), from: 1, to: 7 }];
  const all = [{ file: 'src/a.css', startLine: 1, endLine: 7, change: 'x' }];
  const ok = await validateChange([{ file: 'src/a.css', startLine: 6, endLine: 6, replacement: '  color: var(--text);' }], all, cw, { family: 'contrast', conv });
  assert.ok(ok.ok, ok.why);
  const lit = await validateChange([{ file: 'src/a.css', startLine: 6, endLine: 6, replacement: '  color: #757575;' }], all, cw, { family: 'contrast', conv });
  assert.match(lit.why, /colour literal/);
  const tok = await validateChange([{ file: 'src/a.css', startLine: 3, endLine: 3, replacement: '  --text-light: #757575;' }], all, cw, { family: 'contrast', conv });
  assert.match(tok.why, /existing token --text-light/);
  const add = await validateChange([{ file: 'src/a.css', startLine: 3, endLine: 6, replacement: '  --text-light: #bbb;\n  --text-light-strong: #757575;\n}\n.date {\n  color: var(--text-light-strong);' }], all, cw, { family: 'contrast', conv });
  assert.ok(add.ok, add.why);
  const inline = await validateChange([{ file: 'src/A.jsx', startLine: 5, endLine: 5, replacement: '      <span style={{ color: \'#757575\' }}>Filter</span>' }], [{ file: 'src/A.jsx', startLine: 5, endLine: 5 }], win, { family: 'contrast', conv });
  assert.match(inline.why, /inline style/);
  // A fix memory template learned before this rule is held to it too.
  const d = css.indexOf('var(--text-light)', css.indexOf('.date'));
  assert.match(colourProblemOf({ file: join(repo, 'src/a.css'), start: d, end: d + 'var(--text-light)'.length, text: '#757575' }), /colour literal/);
  assert.equal(colourProblemOf({ file: join(repo, 'src/a.css'), start: d, end: d + 'var(--text-light)'.length, text: 'var(--text)' }), null);
  const p = jsx.indexOf('<span>') + 5;
  assert.match(colourProblemOf({ file: join(repo, 'src/A.jsx'), start: p, end: p, text: ' style="color: #757575"' }), /inline style/);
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
  const box = { x: 10, y: 10, w: 20, h: 20 };
  const a = { '/': { png: img(), boxes: [box] } };
  // Only the fixed element changed: no regression.
  const inside = { '/': { png: img((p) => { for (let x = 12; x < 28; x++) px(p, x, 15, 0); }), boxes: [box] } };
  assert.equal(visualRegressed(visualDiff(a, inside, null)).length, 0);
  // A block far from it changed: regression.
  const outside = { '/': { png: img((p) => { for (let y = 60; y < 80; y++) for (let x = 60; x < 80; x++) px(p, x, y, 0); }), boxes: [box] } };
  assert.equal(visualRegressed(visualDiff(a, outside, null)).length, 1);
  // The same block also differs between two captures of the unmodified app: noise.
  const noise = { '/': { png: img((p) => { for (let y = 60; y < 80; y++) for (let x = 60; x < 80; x++) px(p, x, y, 128); }), boxes: [] } };
  assert.equal(visualRegressed(visualDiff(a, outside, noise)).length, 0);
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

await test('tests: the end-to-end specs a change reaches', async () => {
  const { testSuites, specsFor } = await import('./gates.js');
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
  const all = ['/', '/#/login', '/#/register', '/#/settings @s1a2'];
  const pick = (files, pages) => specsFor(r, s.e2e.specs, { files, pages, allPages: all });
  // Login.vue: the spec importing the login page object (not every spec, through the shared constants).
  assert.deepEqual(pick(['src/pages/Login.vue'], ['/#/login']).specs, ['playwright/specs/auth.spec.ts']);
  assert.deepEqual(pick(['src/pages/Home.vue'], ['/']).specs, ['playwright/specs/home.spec.ts']);
  // A state's key still names its route.
  assert.deepEqual(pick(['src/pages/Settings.vue'], ['/#/settings @s1a2']).specs, []);
  // What every page loads, or a change on every page: all specs.
  assert.equal(pick(['public/main.css'], ['/']).all, true);
  assert.equal(pick(['src/components/AppFooter.vue'], all).all, true);
  // A test script the gate cannot split runs whole.
  put('package.json', JSON.stringify({ scripts: { test: 'vitest run && playwright test --project=x' } }));
  assert.equal(testSuites(r), null);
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

console.log(`${n} fix agent tests passed${process.exitCode ? ' (some failed)' : ''}`);
