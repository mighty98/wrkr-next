// Markdown for flows results: per-persona parity and findings.
const PERSONA_NAMES = { baseline: 'Baseline (pointer)', keyboard: 'Keyboard', lowVision: 'Low vision 400%', screenReader: 'Screen reader (Orca)' };

const cellText = (c) => (!c ? '–' : c.na ? 'n/a' : c.success ? `ok (${c.actions})` : `**broke**: ${c.broke?.reason ?? c.error ?? '?'}`);
const esc = (s) => String(s ?? '').replace(/\|/g, '\|').replace(/\n/g, ' ');

export function parityTable(r) {
  const personas = [...new Set(r.parity.flatMap((p) => Object.keys(p.personas)))];
  if (r.timedOut) return [`### ${r.where}`, '', `**Timed out** after ${r.seconds.toFixed(0)} s: no flows results for this page.`].join('\n');
  const lines = [`### ${r.where}`, '', `${r.tasks.length} tasks, ${r.seconds.toFixed(0)} s. Cells: ok (actions) or where it broke.`, ''];
  if (r.parity.length) {
    lines.push(`| Task | Kind | ${personas.map((p) => PERSONA_NAMES[p] ?? p).join(' | ')} |`, `|---|---|${personas.map(() => '---').join('|')}|`);
    for (const p of r.parity) lines.push(`| ${esc(p.target || p.task).slice(0, 60)} | ${p.kind} | ${personas.map((x) => cellText(p.personas[x])).join(' | ')} |`);
  }
  if (r.findings.length) {
    lines.push('', '| Rule | SC | Claim | Reported | Persona | Message |', '|---|---|---|---|---|---|');
    for (const f of r.findings) lines.push(`| ${f.rule} | ${f.sc.join(', ')} | ${f.claim} | ${f.kind} | ${f.persona ?? ''} | ${esc(f.message).slice(0, 300)} |`);
  }
  return lines.join('\n');
}
