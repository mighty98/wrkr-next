// Preview URLs found with no config (cli/preview.js), against a fake GitHub API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findPreviews, prContext } from './preview.js';

// A GitHub API with what a host posts: { deployments: { sha: [...] }, statuses: { id: [...] }, commitStatus, checkRuns, comments }.
function fakeGitHub(world) {
  const seen = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push({ path: u.pathname + u.search, auth: req.headers.authorization ?? null });
    const send = (v, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
    let m;
    if ((m = /^\/repos\/o\/r\/deployments$/.exec(u.pathname))) return send(world.deployments?.[u.searchParams.get('sha')] ?? []);
    if ((m = /^\/repos\/o\/r\/deployments\/(\d+)\/statuses$/.exec(u.pathname))) { const st = world.statuses?.[m[1]]; return send(typeof st === 'function' ? st() : st ?? []); }
    if ((m = /^\/repos\/o\/r\/commits\/(\w+)\/status$/.exec(u.pathname))) return send({ statuses: world.commitStatus?.[m[1]] ?? [] });
    if ((m = /^\/repos\/o\/r\/commits\/(\w+)\/check-runs$/.exec(u.pathname))) return send({ check_runs: world.checkRuns?.[m[1]] ?? [] });
    if (/^\/repos\/o\/r\/issues\/7\/comments$/.test(u.pathname)) return send(world.comments ?? []);
    send({ message: 'Not Found' }, 404);
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ api: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() })));
}

function ciEnv(api, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-prev-'));
  const ev = join(dir, 'event.json');
  writeFileSync(ev, JSON.stringify({ pull_request: { number: 7, head: { sha: 'head1' }, base: { sha: 'base1' } } }));
  return { env: { CI: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: ev, GITHUB_SHA: 'merge1', GITHUB_API_URL: api, GITHUB_TOKEN: 'test-token', ...extra }, dir };
}

test('the PR head and base come from the event, not the merge commit', () => {
  const ctx = prContext({ GITHUB_REPOSITORY: 'o/r', GITHUB_EVENT_PATH: 'x', GITHUB_SHA: 'm' }, () => ({ pull_request: { number: 3, head: { sha: 'h' }, base: { sha: 'b' } } }));
  assert.equal(ctx.head, 'h');
  assert.equal(ctx.base, 'b');
});

test('Vercel-style: a pending preview deployment is waited for; production is the base', async () => {
  let calls = 0;
  const gh = await fakeGitHub({
    deployments: {
      head1: [{ id: 1, environment: 'Preview', created_at: '2026-12-11T10:00:00Z', creator: { login: 'vercel[bot]' } }],
      base1: [{ id: 2, environment: 'Production', production_environment: true, created_at: '2026-12-10T10:00:00Z' }],
    },
    statuses: { 1: () => (++calls < 2 ? [{ state: 'in_progress' }] : [{ state: 'success', environment_url: 'https://shop-git-fix-acme.vercel.app' }]), 2: [{ state: 'success', environment_url: 'https://shop.example.com' }] },
  });
  const { env, dir } = ciEnv(gh.api);
  try {
    const slept = [];
    const p = await findPreviews({ env, wait: 60, sleep: async (ms) => { slept.push(ms); } });
    assert.equal(p.head, 'https://shop-git-fix-acme.vercel.app');
    assert.equal(p.base, 'https://shop.example.com');
    assert.equal(slept.length, 1, 'waited once for the build');
    assert.ok(gh.seen.every((s) => s.auth === 'Bearer test-token'));
    assert.match(p.notes.join('\n'), /GitHub deployment "Preview" by vercel\[bot\]/);
  } finally { gh.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('production deployments are never the preview; a pending one that never finishes gives none', async () => {
  const gh = await fakeGitHub({ deployments: { head1: [{ id: 3, environment: 'production', created_at: 'x' }, { id: 4, environment: 'Preview', created_at: 'y' }] }, statuses: { 3: [{ state: 'success', environment_url: 'https://prod.example.com' }], 4: [{ state: 'pending' }] } });
  const { env, dir } = ciEnv(gh.api);
  try {
    const p = await findPreviews({ env, wait: 0, sleep: async () => {} });
    assert.equal(p.head, null);
    assert.match(p.notes.join('\n'), /still being built/);
  } finally { gh.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('Netlify-style commit status, a check run, and a bot comment', async () => {
  const net = await fakeGitHub({ commitStatus: { head1: [{ context: 'netlify/shop/deploy-preview', state: 'success', target_url: 'https://deploy-preview-7--shop.netlify.app' }] } });
  const cr = await fakeGitHub({ checkRuns: { head1: [{ name: 'Cloudflare Pages', status: 'completed', conclusion: 'success', details_url: 'https://dash.cloudflare.com/x', output: { summary: 'Preview URL: https://abc123.shop.pages.dev.' } }] } });
  const bot = await fakeGitHub({ comments: [{ user: { login: 'vercel[bot]', type: 'Bot' }, body: '| Name | Preview |\n| shop | [Visit Preview](https://shop-abc.vercel.app) · [Inspect](https://vercel.com/acme/shop/xyz) |' }] });
  const dirs = [];
  try {
    for (const [gh, want] of [[net, 'https://deploy-preview-7--shop.netlify.app'], [cr, 'https://abc123.shop.pages.dev'], [bot, 'https://shop-abc.vercel.app']]) {
      const { env, dir } = ciEnv(gh.api);
      dirs.push(dir);
      const p = await findPreviews({ env, wait: 0, sleep: async () => {} });
      assert.equal(p.head, want);
    }
  } finally { for (const g of [net, cr, bot]) g.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); }
});

test('a given URL wins; GitLab review apps; nothing outside CI', async () => {
  assert.equal((await findPreviews({ env: { WRKR_PREVIEW_URL: 'https://given.example', GITHUB_REPOSITORY: 'o/r' } })).head, 'https://given.example');
  assert.equal((await findPreviews({ env: { GITLAB_CI: 'true', CI_PROJECT_PATH: 'g/p', CI_COMMIT_SHA: 'h', CI_ENVIRONMENT_URL: 'https://review-7.example.com', CI_ENVIRONMENT_NAME: 'review/7' } })).head, 'https://review-7.example.com');
  assert.equal((await findPreviews({ env: {} })).head, null);
});
