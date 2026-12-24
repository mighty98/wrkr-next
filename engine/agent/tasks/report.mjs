// Tables for engine/agent/TASKS-RESULTS.md from out/agent-tasks/results.json.
//   node engine/agent/tasks/report.mjs [results.json]  > tables.md
import { readFileSync } from 'node:fs';

const R = JSON.parse(readFileSync(process.argv[2] ?? 'out/agent-tasks/results.json', 'utf8'));
const V = ['satisfied', 'unsatisfied', 'blocked', 'not_gradable'];
const count = (runs) => V.map((v) => runs.filter((r) => r.verdict === v).length).join('/');
const sum = (xs) => xs.reduce((a, b) => a + (b ?? 0), 0);
const tok = (runs) => { const u = runs.map((r) => r.usage ?? {}); return `${sum(u.map((x) => x.input + (x.cacheWrite ?? 0) + (x.cacheRead ?? 0)))}/${sum(u.map((x) => x.output))}`; };
const avg = (xs) => (xs.length ? (sum(xs) / xs.length).toFixed(1) : '-');
const out = [];
const totals = [];
out.push('| App | Task | Start | script | claude s/u/b/n | claude steps (avg) | claude tokens in/out | claude USD |', '|---|---|---|---|---|---|---|---|');
const fails = [];
for (const a of Object.values(R.apps)) {
  let s = 0; let sn = 0; let c = 0; let cn = 0;
  for (const t of a.tasks) {
    const sc = t.runs.filter((r) => r.backend === 'script' && r.verdict !== 'not_run');
    const cl = t.runs.filter((r) => r.backend === 'claude');
    s += sc.filter((r) => r.verdict === 'satisfied').length; sn += sc.length;
    c += cl.filter((r) => r.verdict === 'satisfied').length; cn += cl.length;
    out.push(`| ${a.app} | ${t.id} | ${t.state}${t.signedIn === false ? ' (signed out)' : ''} | ${sc.map((r) => r.verdict).join(',') || '-'} | ${count(cl)} | ${avg(cl.map((r) => r.nSteps))} | ${tok(cl)} | ${sum(cl.map((r) => r.costUsd)).toFixed(4)} |`);
    for (const r of t.runs) if (r.verdict !== 'satisfied' && r.verdict !== 'not_run') fails.push({ app: a.app, task: t.id, backend: `${r.backend}#${r.n ?? 1}`, verdict: r.verdict, why: r.why, explained: r.explained, ready: t.readiness });
  }
  totals.push({ app: a.app, heldOut: a.heldOut, tasks: a.tasks.length, script: `${s}/${sn}`, claude: `${c}/${cn}`, usd: sum(a.tasks.flatMap((t) => t.runs.map((r) => r.costUsd))) });
}
console.log('## Per app\n\n| App | Set | Tasks | script satisfied | claude satisfied (3 runs each) | claude USD |\n|---|---|---|---|---|---|');
for (const t of totals) console.log(`| ${t.app} | ${t.heldOut ? 'held-out' : 'scoreboard'} | ${t.tasks} | ${t.script} | ${t.claude} | ${t.usd.toFixed(4)} |`);
console.log(`\nTotal API spend: USD ${R.spentUsd?.toFixed(4)} (model ${R.model}, effort ${R.effort}).\n\n## Per task\n\nVerdicts are satisfied/unsatisfied/blocked/not_gradable.\n`);
console.log(out.join('\n'));
console.log('\n## Every failure\n\n| App | Task | Run | Verdict | Reason | wrkr check |\n|---|---|---|---|---|---|');
for (const f of fails) {
  const ex = (f.explained ?? []).map((e) => (e.check ? `${e.check}${e.flagged ? ' (flagged)' : ' (not flagged)'}${e.weak ? ', weak' : ''}` : 'not detected')).filter((x, i, xs) => xs.indexOf(x) === i).join('; ') || 'not detected';
  const why = [f.why, ...(f.explained ?? []).map((e) => e.why)].filter((x, i, xs) => x && xs.indexOf(x) === i).join('; ').replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 300);
  console.log(`| ${f.app} | ${f.task} | ${f.backend} | ${f.verdict} | ${why} | ${ex} |`);
}
