import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressRecords, addressMarkdown, changedRanges, commentOf, touched, weekly } from './address-rate.js';
import { inlineBody } from './pr-surface.js';

const sha = (n) => String(n).repeat(40);
const body = (check, severity, title, id) => inlineBody({ check, severity, title, id, message: 'Why.', how_checked: 'AI review' });

test('address rate: an inline comment the wrkr posted parses back to check, severity, title, lines and commit', () => {
  const c = commentOf({ body: body('review', 'high', 'Loop never ends', 'review:abc'), path: 'src/a.js', original_line: 7, original_start_line: 5, original_commit_id: sha(1), created_at: '2026-12-01T00:00:00Z' });
  assert.deepEqual(c, { id: 'review:abc', check: 'review', severity: 'high', title: 'Loop never ends', file: 'src/a.js', line: 7, start: 5, sha: sha(1), at: '2026-12-01T00:00:00Z' });
  assert.equal(commentOf({ body: 'nice work', path: 'a', original_line: 1, original_commit_id: sha(1) }), null, 'not ours');
  assert.equal(commentOf({ body: body('review', 'high', 't', 'x'), in_reply_to_id: 3, path: 'a', original_line: 1, original_commit_id: sha(1) }), null, 'a reply is not a comment of ours');
});

test('address rate: touched means the commits after the comment changed its lines or removed its file', () => {
  assert.deepEqual(changedRanges('@@ -5,2 +5,1 @@\n-a\n-b\n+c\n@@ -20,0 +21,3 @@\n+x'), [[5, 6]], 'pure insertions change no old line');
  const c = { file: 'a.js', line: 6, start: 6 };
  assert.equal(touched(c, { files: [{ filename: 'a.js', patch: '@@ -5,2 +5,1 @@' }] }), true);
  assert.equal(touched(c, { files: [{ filename: 'a.js', patch: '@@ -30,1 +30,1 @@' }] }), false);
  assert.equal(touched(c, { files: [{ filename: 'b.js', patch: '@@ -6,1 +6,1 @@' }] }), false);
  assert.equal(touched(c, { files: [{ filename: 'a.js', status: 'removed' }] }), true);
  assert.equal(touched(c, { files: [{ filename: 'a.js', changes: 9000 }] }), null, 'no patch: not measurable');
  assert.equal(touched(c, null), null);
});

test('address rate: from GitHub, per merged PR, one compare per commit; force-pushed comments left out; weekly by check and severity', async () => {
  const calls = [];
  const pulls = [
    { number: 1, merged_at: '2026-12-08T10:00:00Z', updated_at: '2026-12-08T10:00:00Z', head: { sha: sha(2) } },
    { number: 2, merged_at: null, updated_at: '2026-12-07T10:00:00Z', head: { sha: sha(3) } },
    { number: 3, merged_at: '2026-11-25T10:00:00Z', updated_at: '2026-11-25T10:00:00Z', head: { sha: sha(5) } },
  ];
  const comments = {
    1: [
      { body: body('review', 'high', 'Loop never ends', 'r:1'), path: 'a.js', original_line: 6, original_commit_id: sha(1), created_at: '2026-12-02T00:00:00Z' },
      { body: body('security', 'medium', 'SQL built from input', 's:1'), path: 'db.js', original_line: 40, original_commit_id: sha(1), created_at: '2026-12-02T00:00:00Z' },
      { body: body('review', 'high', 'Loop never ends', 'r:1'), path: 'a.js', original_line: 6, original_commit_id: sha(2), created_at: '2026-12-03T00:00:00Z' },
      { body: 'thanks!', path: 'a.js', original_line: 6, original_commit_id: sha(1), in_reply_to_id: 9 },
    ],
    3: [{ body: body('review', 'low', 'Name is unclear', 'r:9'), path: 'x.js', original_line: 2, original_commit_id: sha(4), created_at: '2026-11-20T00:00:00Z' }],
  };
  const fetch = async (url) => {
    const u = new URL(url); calls.push(u.pathname);
    const json = (x) => ({ ok: true, status: 200, json: async () => x });
    if (u.pathname.endsWith('/pulls')) return json(u.searchParams.get('page') === '1' ? pulls : []);
    const m = /\/pulls\/(\d+)\/comments$/.exec(u.pathname);
    if (m) return json(u.searchParams.get('page') === '1' ? comments[m[1]] ?? [] : []);
    if (u.pathname.endsWith(`/compare/${sha(1)}...${sha(2)}`)) return json({ merge_base_commit: { sha: sha(1) }, files: [{ filename: 'a.js', patch: '@@ -6,1 +6,1 @@' }] });
    if (u.pathname.endsWith(`/compare/${sha(4)}...${sha(5)}`)) return json({ merge_base_commit: { sha: sha(7) }, files: [] }); // force-pushed away
    return { ok: false, status: 500, json: async () => ({}) };
  };
  const { records, pulls: merged, skipped } = await addressRecords({ token: 't', repo: 'o/r', api: 'https://api.test', weeks: 4, now: '2026-12-10T00:00:00Z', fetch });
  assert.equal(merged, 2);
  assert.equal(skipped, 1, 'the force-pushed comment is not measurable');
  assert.deepEqual(records.map((r) => [r.pr, r.check, r.severity, r.addressed]), [[1, 'review', 'high', true], [1, 'security', 'medium', false]], 'the repost of r:1 is the same comment; PR 3 was force-pushed: not counted');
  assert.equal(calls.filter((p) => p.includes('/compare/')).length, 2, 'one compare per (PR, commit)');
  const result = weekly(records, 4, '2026-12-10T00:00:00Z');
  assert.deepEqual(result.total, { comments: 2, addressed: 1, rate: 0.5, by_check: { review: { comments: 1, addressed: 1, rate: 1 }, security: { comments: 1, addressed: 0, rate: 0 } }, by_severity: { high: { comments: 1, addressed: 1, rate: 1 }, medium: { comments: 1, addressed: 0, rate: 0 } } });
  assert.deepEqual(result.weeks.map((w) => [w.week, w.comments, w.rate]), [['2026-11-16', 0, null], ['2026-11-23', 0, null], ['2026-11-30', 0, null], ['2026-12-07', 2, 0.5]]);
  const md = addressMarkdown(result);
  assert.match(md, /\*\*50%\*\* of 2 comments on merged pull requests were addressed before merge/);
  assert.match(md, /By severity: high 100% \(1\/1\) · medium 0% \(0\/1\)/);
  assert.match(md, /Martian's online benchmark/);
});
