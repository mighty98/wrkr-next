#!/usr/bin/env node
// A stand-in for the wrkr CLI that speaks the same JSON as cli/wrkr.js (wrkr.check/v1, fix --json),
// so the extension is tested without an AI, a network or a browser. Calls are appended to
// $WRKR_FAKE_LOG (one JSON line each) so tests can see exactly what the extension ran.
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (process.env.WRKR_FAKE_LOG) fs.appendFileSync(process.env.WRKR_FAKE_LOG, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);
const [cmd, ...rest] = args;
const run = (check, findings, extra = {}) => ({ schema: 'wrkr.check/v1.run', id: `r-${check}`, check, summary: { status: findings.length ? 'fail' : 'pass', findings: findings.length, blocking: findings.length, headline: `${findings.length} findings`, ...extra }, findings, ai: { source: 'agent', agent: 'claude', label: 'your coding agent (claude)' }, cost: { usd: 0, paid_by: 'your plan' } });

if (cmd === 'check') {
  if (process.env.WRKR_FAKE_FAIL) { process.stderr.write(`${process.env.WRKR_FAKE_FAIL}\n`); process.exit(2); }
  const ai = rest.includes('--ai') ? rest[rest.indexOf('--ai') + 1] : null;
  if (ai === 'key' && process.env.WRKR_FAKE_POLICY === 'agent-only') { process.stderr.write('ai.allow only allows agent: the key is not allowed here\n'); process.exit(2); }
  const dismissedFile = path.join(process.cwd(), '.wrkr-fake-dismissed');
  const dismissed = fs.existsSync(dismissedFile) ? fs.readFileSync(dismissedFile, 'utf8').split('\n') : [];
  const f = (o) => ({ ...o, dismissed: dismissed.includes(o.id) });
  const review = [
    f({ id: 'review:aaa111', check: 'review', severity: 'high', title: 'An invite can be used twice', message: 'The token is not marked used before the redirect.', how_checked: 'checked', file: 'src/invites.js', line: 3 }),
    f({ id: 'review:bbb222', check: 'review', severity: 'medium', title: 'The retry loop never gives up', message: 'It retries forever on 503.', how_checked: 'suspected', file: 'src/sync.js', line: 2 }),
  ];
  const security = [f({ id: 'security:ccc333', check: 'security', severity: 'critical', title: 'SQL built from user input', message: 'req.query.id reaches db.query.', how_checked: 'verified', file: 'src/invites.js', line: 5, rule: 'sqli' })];
  const a11y = [f({ id: 'accessibility:ddd444', check: 'accessibility', severity: 'medium', title: 'The Settings button has no name', how_checked: 'measured in a browser', url: 'http://localhost:3000/settings' })];
  const want = rest.includes('--checks') ? rest[rest.indexOf('--checks') + 1].split(',') : ['review', 'security'];
  const runs = [];
  if (want.includes('review')) runs.push(run('review', review.filter((x) => !x.dismissed)));
  if (want.includes('security')) runs.push(run('security', security.filter((x) => !x.dismissed)));
  if (want.includes('accessibility')) runs.push(run('accessibility', a11y));
  process.stdout.write(JSON.stringify({ schema: 'wrkr.check/v1', runs, exit: 1 }));
  process.exit(1); // blocking findings: a result, not an error
}
if (cmd === 'fix' && rest.includes('--json')) {
  const id = rest[0];
  const diff = id === 'review:bbb222'
    ? ['diff --git a/src/sync.js b/src/sync.js', '--- a/src/sync.js', '+++ b/src/sync.js', '@@ -1,4 +1,4 @@', ' function sync() {', '-  while (true) retry();', '+  for (let i = 0; i < 5; i++) retry();', ' }', ' module.exports = sync;'].join('\n')
    : '';
  process.stdout.write(JSON.stringify({ ai: { source: 'agent' }, cost: { usd: 0 }, fixes: [diff ? { id, title: 'Stop after five attempts', label: 'proven', why: '', explanation: 'Bounded retries.', diff } : { id, title: 'No patch', label: 'suggestion', why: 'the model proposed no code change', explanation: 'Mark the token used first.', diff: '' }] }));
  process.exit(0);
}
if (cmd === 'fix') { process.stdout.write('Fixed 1 element (aria-label added).\n'); process.exit(0); }
if (cmd === 'explain') { process.stdout.write(`Why ${rest[0]} matters: checked by reading the call path.\n`); process.exit(0); }
if (cmd === 'dismiss') {
  fs.appendFileSync(path.join(process.cwd(), '.wrkr-fake-dismissed'), `${rest[0]}\n`);
  process.stdout.write(`Dismissed ${rest[0]}: ${rest.slice(1).join(' ')}\n`);
  process.exit(0);
}
if (args.includes('--json')) { process.stdout.write(JSON.stringify({ ai: { source: 'agent', agent: 'claude', label: 'your coding agent (claude)' } })); process.exit(0); }
process.stderr.write(`unknown: ${args.join(' ')}\n`); process.exit(2);
