// The agent-readiness result as terminal text (the JSON is the result itself).

import { scoreText } from './score.js';

const pct = (s) => (s === null || s === undefined ? '  - ' : `${String(Math.round(s * 100)).padStart(3)}%`);
const pad = (s, n) => String(s).padEnd(n);

export function renderText(r, { verbose = false } = {}) {
  const L = [];
  const signedIn = r.states.filter((s) => s.signedIn && s.score !== null).length;
  L.push(`wrkr agent readiness: ${r.app}  (${r.source}${r.partial ? ', a statemap cut short: the states it reached' : ''}, ${r.seconds} s)`);
  L.push(`score ${scoreText(r)}`);
  L.push(`  ${r.parts.map((p) => `${p.part} ${p.earned}/${p.max}${p.states ? ` over ${p.states} states${signedIn ? `, ${signedIn} signed in` : ''}` : ''}`).join('  ·  ')}`);
  for (const c of r.caps) L.push(`  cap ${c.max}: ${c.why}${c.state ? ` (${c.state})` : ''}`);
  if (r.site.length) {
    L.push('', 'Site (front door)');
    for (const c of r.site) {
      const pts = c.points && c.points.max ? `${c.points.earned.toFixed(1).padStart(4)}/${c.points.max.toFixed(1).padEnd(4)}` : '   -     ';
      L.push(`  ${pad(c.status, 7)} ${pts} ${pad(c.id, 16)} ${c.title}`);
      if (verbose || c.status === 'fail' || c.status === 'partial') for (const e of c.evidence.slice(0, verbose ? 20 : 3)) L.push(`            ${e}`);
    }
  }
  const scored = r.states.filter((s) => s.score !== null);
  if (r.states.length) {
    const inN = scored.filter((s) => s.signedIn).length;
    L.push('', `States (${scored.length} scored of ${r.states.length}: ${inN} signed in, ${scored.length - inN} signed out; worst first)`);
    const ids = r.operability.map((m) => m.id);
    L.push(`  score  ${ids.map((i) => pad(i, 9)).join(' ')} ${pad('who', 10)} state`);
    for (const s of [...r.states].sort((a, b) => (a.score ?? 101) - (b.score ?? 101))) {
      if (s.score === null) { L.push(`    -    ${ids.map(() => pad('', 9)).join(' ')} ${pad(s.signedIn ? 'signed in' : 'signed out', 10)} ${s.key}: not scored, ${s.error ?? 'no facts'}`); continue; }
      const by = Object.fromEntries(s.checks.map((c) => [c.id, c.score]));
      L.push(`  ${String(s.score).padStart(4)}   ${ids.map((i) => pad(pct(by[i]), 9)).join(' ')} ${pad(s.signedIn ? 'signed in' : 'signed out', 10)} ${s.label}  [${s.controls} controls]`);
    }
    L.push('', 'Operability across states');
    for (const m of r.operability) L.push(`  ${String(m.mean).padStart(3)}%  ${pad(m.id, 10)} ${m.title}${m.failingIn ? `  (short in ${m.failingIn}/${m.states} states)` : ''}`);
    for (const n of r.notJudged ?? []) L.push(`     -  ${pad('meaningful', 10)} not judged, because ${n.why}: ${n.names} names of ${n.controls} controls in ${n.states} states (do they say what the control does or opens?)`);
    if (verbose) for (const s of scored) {
      L.push('', `  ${s.label}  (${s.key})`, `    actions: ${s.actions}`);
      for (const c of s.checks) { L.push(`    ${pad(c.status, 7)} ${c.id}`); for (const e of c.evidence) L.push(`        ${e}`); }
    }
  }
  const tasks = r.states.flatMap((s) => (s.tasks ?? []).map((t) => ({ ...t, state: s.label })));
  if (tasks.length) {
    L.push('', 'Agent tasks');
    for (const t of tasks) {
      L.push(`  ${pad(t.verdict, 12)} ${t.id} (${t.backend ?? '-'}) on ${t.state}: ${t.goal}`);
      if (t.why) L.push(`               ${t.why}`);
      for (const s of t.steps ?? []) L.push(`               ${s.did ?? `error: ${s.error}`}`);
      const ch = t.change;
      if (ch) L.push(`               changed: ${[ch.url && `address -> ${ch.url.to}`, ch.textAdded.length && `+${ch.textAdded.length} text lines`, ch.textRemoved.length && `-${ch.textRemoved.length} text lines`, ch.controlsAdded.length && `+controls ${ch.controlsAdded.slice(0, 3).join(', ')}`].filter(Boolean).join('; ') || 'nothing'}`);
    }
  }
  if (r.next.length) {
    L.push('', 'Next (ranked by points won back)');
    for (const n of r.next.slice(0, 5)) L.push(`  +${String(n.gain).padEnd(4)} ${n.check}${n.states ? ` (${n.states} states)` : ''}: ${n.fix}`);
  }
  return L.join('\n');
}
