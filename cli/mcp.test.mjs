// The wrkr MCP server: tool listing, every tool called with fakes, zero-config
// detection and init, and one real end-to-end check_accessibility of a local
// fixture page (skipped only when no browser can be had).
//   node --test cli/mcp.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from './mcp.js';
import { defaultDeps, readLatest } from './mcp-tools.js';
import { detect, init, readConfig } from './start.js';

const FIXTURE = fileURLToPath(new URL('../engine/agent/fixtures/bad/', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'wrkr-mcp-'));

async function connect(deps) {
  const server = createServer(deps);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, close: () => client.close() };
}
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
const textOf = (r) => r.content.map((c) => c.text).join('\n');

// A fake report as cli/scan.js returns it (only the fields the tools read).
const fakeReport = (url) => ({
  summary: { fail: 1, review: 1, components: 1, delta: { previousRuns: 0 } },
  pages: [{ key: '/', url, status: 'ok', fail: 1, review: 1 }],
  findings: [
    { fingerprint: 'abcdef0123456789aa', rule: 'axe/button-name', kind: 'fail', level: 'A', sc: ['4.1.2'], locator: 'button', states: ['/'], occurrences: [{ page: '/' }], explanation: { title: 'Buttons must have discernible text', why: 'Screen readers announce nothing.', fix: 'Give the button a name.', url: 'https://example.test/rule' }, evidence: { excerpt: '<button class="icon">' }, delta: 'new' },
    { fingerprint: '99ffee0123456789bb', rule: 'wrkr/x', kind: 'review', level: 'AA', sc: ['1.4.3'], locator: 'p', states: ['/'], occurrences: [{ page: '/' }], explanation: { title: 'Check contrast' }, evidence: {} },
  ],
});
const fakeAgent = () => ({ app: 'https://site.test', score: 42, grade: 'D', uncapped: 42, caps: [], parts: [{ part: 'site', earned: 10, max: 40 }], site: [{ id: 'llms-txt', status: 'fail', title: 'llms.txt', points: { earned: 0, max: 6 }, evidence: ['GET /llms.txt: 404'], fix: 'Publish /llms.txt.' }], operability: [], next: [{ where: 'site', check: 'llms-txt', gain: 6, fix: 'Publish /llms.txt.' }] });
const codeReport = (schema) => ({ schema, tool: { name: 'wrkr-x', version: '0.1.0' }, target: { path: '.', base: 'main' }, summary: { findings: 1 }, findings: [{ id: `${schema.split('/')[0]}:1`, severity: 'high', title: 'SQL built from input', message: 'User input reaches a query.', file: 'src/db.js', line: 12, rule: 'sql-injection', fix: { description: 'Use a parameter.', patch: '--- a/src/db.js\n+++ b/src/db.js\n@@ -12 +12 @@\n-q(`x ${a}`)\n+q("x ?", [a])\n' } }] });

function fakeDeps(root, over = {}) {
  const calls = { exec: [], scan: [], agent: [], fetch: [] };
  const deps = {
    root, env: {},
    browser: async () => ({ ok: true }),
    scan: async (o) => { calls.scan.push(o); return { report: fakeReport(o.url), written: [] }; },
    agentReadiness: async (o) => { calls.agent.push(o); return fakeAgent(); },
    serveDir: async () => ({ url: 'http://127.0.0.1:9/', close() {} }),
    runFix: async () => { throw new Error('not in this test'); },
    exec: async (bin, args, o) => { calls.exec.push({ bin, args, ...o }); return { code: 0, stdout: JSON.stringify(codeReport(bin.includes('security') || args.includes('security') ? 'wrkr-security/1' : 'wrkr-review/1')), stderr: '' }; },
    findPackageBin: (area) => `/bin/wrkr-${area}`,
    log: () => {},
    ...over,
  };
  return { deps, calls };
}

test('lists every tool and resource', async () => {
  const root = tmp();
  try {
    const { client, close } = await connect(fakeDeps(root).deps);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['background_runs', 'check_accessibility', 'check_agent_readiness', 'check_change', 'dismiss_finding', 'explain_finding', 'fix', 'fix_finding', 'list_findings', 'review_change', 'scan_security', 'verify_change']);
    for (const t of tools) { assert.ok(t.description.length > 40, t.name); assert.equal(t.inputSchema.type, 'object'); }
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((r) => r.uri).sort(), ['wrkr://config', 'wrkr://report/accessibility', 'wrkr://report/agent-readiness', 'wrkr://report/review', 'wrkr://report/security', 'wrkr://report/verify', 'wrkr://runs/latest']);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('check_accessibility, explain_finding and the resource', async () => {
  const root = tmp();
  try {
    const { deps, calls } = fakeDeps(root);
    const { client, close } = await connect(deps);
    const r = await call(client, 'check_accessibility', { url: 'http://localhost:3000' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /1 failures, 1 to review, on 1\/1 pages/);
    assert.match(textOf(r), /id: abcdef012345/);
    assert.equal(calls.scan[0].url, 'http://localhost:3000');
    assert.equal(calls.scan[0].outDir, join(root, '.wrkr', 'accessibility'));
    const e = await call(client, 'explain_finding', { id: 'abcdef012345' });
    assert.match(textOf(e), /Fails WCAG 4\.1\.2 \(level A\): Buttons must have discernible text/);
    assert.match(textOf(e), /How to fix: Give the button a name/);
    const res = await client.readResource({ uri: 'wrkr://report/accessibility' });
    assert.equal(JSON.parse(res.contents[0].text).report.summary.fail, 1);
    // No target at all: told what to give.
    assert.ok((await call(client, 'check_accessibility', {})).isError);
    // .wrkr.yml gives the default URL and page count.
    writeFileSync(join(root, '.wrkr.yml'), 'url: http://localhost:4000  # dev server\npages: 3\n');
    await call(client, 'check_accessibility', {});
    assert.equal(calls.scan[1].url, 'http://localhost:4000');
    assert.equal(calls.scan[1].pages, 3);
    // An app folder is served, then checked.
    mkdirSync(join(root, 'site'));
    await call(client, 'check_accessibility', { app: 'site' });
    assert.equal(calls.scan[2].url, 'http://127.0.0.1:9/');
    // No browser: says how to get one.
    deps.browser = async () => ({ ok: false, reason: 'none found' });
    assert.match(textOf(await call(client, 'check_accessibility', { url: 'http://localhost:1' })), /install-browser/);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('check_agent_readiness and fix_finding on its check', async () => {
  const root = tmp();
  try {
    const { deps, calls } = fakeDeps(root);
    const { client, close } = await connect(deps);
    const r = await call(client, 'check_agent_readiness', { url: 'https://site.test' });
    assert.match(textOf(r), /42\/100, grade D/);
    assert.match(textOf(r), /\+6 points: Publish \/llms.txt/);
    assert.deepEqual(calls.agent[0].urls, ['https://site.test']);
    const f = await call(client, 'fix_finding', { id: 'agent:llms-txt' });
    assert.match(textOf(f), /--generate-files/);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('review_change and scan_security shell out to the binaries', async () => {
  const root = tmp();
  try {
    const { deps, calls } = fakeDeps(root);
    const { client, close } = await connect(deps);
    const r = await call(client, 'review_change', { base: 'main' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Code review: 1 findings \(1 high\)/);
    assert.deepEqual(calls.exec[0].args, ['--json', '--path', root, '--base', 'main']);
    assert.match(calls.exec[0].bin, /wrkr-review$/);
    const s = await call(client, 'scan_security', { diff: 'diff --git a/x b/x' });
    assert.match(textOf(s), /Security: 1 findings/);
    assert.deepEqual(calls.exec[1].args.slice(-2), ['--diff', '-']);
    assert.equal(calls.exec[1].input, 'diff --git a/x b/x');
    assert.match(textOf(await call(client, 'explain_finding', { id: 'wrkr-review:1' })), /\[high\] SQL built from input in src\/db\.js:12/);
    // The engine's own file is JavaScript: run on this Node.
    deps.findPackageBin = () => '/lib/engine/review/bin/wrkr-review.js';
    await call(client, 'review_change', {});
    assert.equal(calls.exec[2].bin, process.execPath);
    assert.deepEqual(calls.exec[2].args.slice(0, 2), ['/lib/engine/review/bin/wrkr-review.js', '--json']);
    // Missing from the install: says how to get it, as an error.
    deps.findPackageBin = () => null;
    const m = await call(client, 'review_change', {});
    assert.ok(m.isError);
    assert.match(textOf(m), /missing from this install.*npm i -g thewrkr/s);
    // A binary that prints no JSON report.
    deps.findPackageBin = (area) => `/bin/wrkr-${area}`;
    deps.exec = async () => ({ code: 2, stdout: 'oops', stderr: 'bad flag' });
    const bad = await call(client, 'review_change', {});
    assert.ok(bad.isError);
    assert.match(textOf(bad), /exited 2 without a JSON report.*bad flag/s);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('review_change: what an earlier reason holds for is no finding for the caller; it is named with that reason', async () => {
  const root = tmp(), asked = [];
  try {
    mkdirSync(join(root, '.wrkr'));
    writeFileSync(join(root, '.wrkr', 'learnings.json'), JSON.stringify({ version: 2, learnings: [{ id: 'abcd1234', check: 'review', title: 'Total is off', file: 'a.js', reason: 'an empty cart is refused before', fingerprint: 'review:other' }] }));
    const answer = { ...codeReport('wrkr-review/1'), findings: [{ id: 'review:a1', file: 'shop.js', line: 2, severity: 'high', title: 'Total is off', message: 'It breaks.' }, { id: 'review:b2', file: 'shop.js', line: 9, severity: 'high', title: 'The cart is lost', message: 'It breaks.' }] };
    const deps = Object.assign(defaultDeps({ root, env: {} }), { log: () => {}, lint: async () => ({ ran: [], skipped: [], findings: [] }), resolveAi: async () => ({ source: 'agent', agent: 'claude', label: 'Claude Code', env: { WRKR_AGENT: 'claude' } }),
      exec: async (bin, args, o) => { if (!args.includes('dismissed')) return { code: 0, stdout: JSON.stringify(/security/.test(`${bin} ${args}`) ? { ...codeReport('wrkr.security/v1'), findings: [] } : answer), stderr: '' }; asked.push([JSON.parse(o.input).findings.map((f) => f.id), o.env]); return { code: 0, stdout: JSON.stringify({ held: [{ n: 0, case: 'abcd1234', holds: true, because: 'Line 1 refuses it.', line: 'shop.js:1', added: true }], failed: null, cost: { total_usd: 0 } }), stderr: '' }; } });
    const { client, close } = await connect(deps), r = await call(client, 'review_change', { base: 'main' }), data = JSON.parse(r.content[1].text);
    assert.deepEqual(asked, [[['review:a1', 'review:b2'], { WRKR_AGENT: 'claude' }]]);
    assert.deepEqual([data.findings.map((f) => f.id), data.held_back.map((f) => [f.id, f.learning, f.because])], [['review:b2'], [['review:a1', 'abcd1234', 'Line 1 refuses it.']]]);
    assert.match(r.content[0].text, /1 findings[^]*Held back[^]*Total is off \(shop\.js:2\): "an empty cart is refused before" holds here too\. Line 1 refuses it\. Shown by shop\.js:1, a line that this change itself brings\./);
    const c = await call(client, 'check_change', { base: 'main' }), all = JSON.parse(c.content[1].text);
    assert.deepEqual([all.clean, all.held_back.map((f) => f.id)], [false, ['review:a1']]);
    answer.findings.pop();
    assert.match((await call(client, 'review_change', { base: 'main' })).content[0].text, /^Code review: nothing new found; 1 finding your team already answered/);
    const settled = await call(client, 'check_change', { base: 'main' });
    assert.equal(JSON.parse(settled.content[1].text).clean, true);
    assert.match(settled.content[0].text, /^Nothing left to fix in this change: 1 finding\(s\), and your team already answered all of them[^]*Total is off \(shop\.js:2\): "an empty cart is refused before"/);
    assert.doesNotMatch(settled.content[0].text, /found nothing/);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('review_change: agent runs the AI on a coding agent; with no AI at all the caller gets the context pack', async () => {
  const root = tmp();
  try {
    let source = 'none';
    const pack = { schema: 'wrkr.context/v1', instructions: 'Review this.', output_schema: { type: 'object' }, prompt: 'the packed diff', units: [], static: { findings: [] } };
    const { deps, calls } = fakeDeps(root, {
      handToCaller: true,
      resolveAi: async ({ flag }) => (flag || source !== 'none' ? { source: 'agent', agent: 'claude', label: 'Claude Code', env: { WRKR_AI: 'agent', WRKR_AGENT: 'claude' } } : { source: 'none', label: 'no AI', env: { WRKR_AI: 'none' } }),
      exec: async (bin, args, o) => {
        calls.exec.push({ bin, args, ...o });
        if (args[0] === 'context') return { code: 0, stdout: JSON.stringify(pack), stderr: '' };
        return { code: 0, stdout: JSON.stringify(codeReport('wrkr-review/1')), stderr: '' };
      },
    });
    const { client, close } = await connect(deps);
    // Named agent: goes straight to the review with --agent.
    const a = await call(client, 'review_change', { agent: 'claude', base: 'main' });
    assert.ok(!a.isError, textOf(a));
    assert.deepEqual(calls.exec.at(-1).args, ['--json', '--path', root, '--base', 'main']);
    assert.equal(calls.exec.at(-1).env.WRKR_AGENT, 'claude');
    assert.match(textOf(a), /AI: Claude Code/);
    // No AI anywhere: the calling agent is handed the pack to do the review itself.
    const p = await call(client, 'review_change', { base: 'main' });
    assert.ok(!p.isError, textOf(p));
    assert.match(textOf(p), /please do the review yourself/);
    assert.match(p.content.map((c) => c.text).join('\n'), /the packed diff/);
    assert.deepEqual(calls.exec.at(-1).args, ['context', '--json', '--path', root, '--base', 'main']);
    // AI set up (agent saved, or a key): the tool runs the review as usual.
    source = 'agent';
    const r = await call(client, 'review_change', { base: 'main' });
    assert.match(textOf(r), /Code review: 1 findings/);
    assert.deepEqual(calls.exec.at(-1).args, ['--json', '--path', root, '--base', 'main']);
    // Security uses the same AI (false findings, who may call each handler), and scans without one.
    await call(client, 'scan_security', { base: 'main' });
    assert.deepEqual([calls.exec.at(-1).args, calls.exec.at(-1).env.WRKR_AGENT], [['--json', '--path', root, '--base', 'main', '--ai'], 'claude']);
    source = 'none';
    await call(client, 'scan_security', { base: 'main' });
    assert.deepEqual(calls.exec.at(-1).args, ['--json', '--path', root, '--base', 'main']);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('zero-config: detect and init', () => {
  const root = tmp();
  try {
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'shop', scripts: { dev: 'vite', build: 'vite build' }, devDependencies: { vite: '^6' } }));
    const f = detect(root);
    assert.equal(f.app.framework, 'Vite');
    assert.equal(f.app.devPort, 5173);
    const r = init(root, { facts: f });
    assert.deepEqual(r.written, [join(root, '.wrkr.yml'), join(root, '.wrkr', '.gitignore')]);
    assert.equal(readConfig(root).url, undefined, 'no localhost address is written: CI and teammates cannot reach it');
    assert.match(readFileSync(join(root, '.wrkr.yml'), 'utf8'), /urls: \["\/"\]/);
    assert.equal(existsSync(join(root, '.github')), false, 'no CI file');
    assert.equal(init(root, { facts: f }).skipped.length, 2, 'kept unless --force');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an OpenAI key alone: code review says it needs another AI, and does not claim one ran', async () => {
  const root = tmp();
  try {
    const { deps, calls } = fakeDeps(root, { env: { OPENAI_API_KEY: 'x' }, resolveAi: async () => ({ source: 'key', label: 'your OpenAI key', env: { WRKR_AI: 'key' } }) });
    const { client, close } = await connect(deps);
    const r = await call(client, 'review_change', { base: 'main' });
    assert.ok(calls.exec[0].args.includes('--no-llm'));
    assert.match(textOf(r), /AI: no AI: OPENAI_API_KEY is used by test & verify only/);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an AI that answered nothing is not a review; a part of its calls failing is said', async () => {
  const root = tmp();
  try {
    let failed = 3;
    const { deps } = fakeDeps(root, {
      resolveAi: async () => ({ source: 'key', label: 'your Anthropic key', env: {} }), env: { ANTHROPIC_API_KEY: 'x' },
      exec: async () => ({ code: 0, stdout: JSON.stringify({ schema: 'wrkr.report/v1', check: 'review', findings: [], details: { ai_failed: { failed, calls: 3, error: '401 invalid x-api-key' } } }), stderr: '' }),
    });
    const { client, close } = await connect(deps);
    const r = await call(client, 'review_change', { base: 'main' });
    assert.ok(r.isError);
    assert.match(textOf(r), /the AI did not answer \(your Anthropic key\): 401 invalid x-api-key\. The change was not reviewed\./);
    failed = 1;
    const part = await call(client, 'review_change', { base: 'main' });
    assert.ok(!part.isError);
    assert.match(textOf(part), /1 of 3 AI calls failed .* may not have been reviewed/);
    await close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The real engine, end to end: a fixture page with known defects (an unnamed icon button, an
// empty title), served from its folder by the wrkr, checked by the real scan through MCP.
test('end to end: check_accessibility on a local fixture page', { timeout: 300_000 }, async (t) => {
  const deps = defaultDeps({ root: tmp(), env: {} });
  cpSync(FIXTURE, join(deps.root, 'site'), { recursive: true });
  const b = await deps.browser();
  if (!b.ok) { t.skip(`no browser: ${b.reason}`); return; }
  try {
    const { client, close } = await connect({ ...deps, log: () => {} });
    const r = await call(client, 'check_accessibility', { app: 'site' });
    const out = textOf(r);
    assert.ok(!r.isError, out);
    assert.match(out, /on 1\/1 pages checked/);
    const latest = readLatest(deps.root, 'accessibility');
    const rules = latest.report.findings.map((f) => f.rule);
    assert.ok(rules.includes('axe/button-name'), `button-name expected, got ${rules.join(', ')}`);
    assert.ok(existsSync(join(deps.root, '.wrkr', 'accessibility', 'report.html')));
    const id = latest.report.findings.find((f) => f.rule === 'axe/button-name').fingerprint.slice(0, 12);
    assert.match(textOf(await call(client, 'explain_finding', { id })), /WCAG 4\.1\.2/);
    await close();
  } finally { rmSync(deps.root, { recursive: true, force: true }); }
});
