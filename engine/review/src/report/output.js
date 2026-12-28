// Renderers: Markdown (PR summary + inline comment bodies), SARIF 2.1.0, terminal text.
import { VERSION } from '../core/review.js';
import { UNDECIDED, undecidedLine } from './undecided.js';

const ICON = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const STATUS = {
  verified: 'verified: so it stands in the code, read as the language itself loads it, and nothing was seen that turns it; or a test ran',
  checked: 'checked: followed through the code, line by line',
};

// flavor: how the host renders things. The default is GitHub's.
//   html:       false where HTML is shown as text (Bitbucket, Azure DevOps): no <sub>, hidden markers as
//               link-reference definitions
//   replies:    whether `@wrkr explain|dismiss` is wired up on this host
export function commentBody(f, flavor = {}) {
  const { html = true, replies = true } = flavor;
  const lines = [`**${f.kind === 'less' ? 'Less important' : ICON[f.severity]}** · ${f.status}`, '', `**${f.title}**`, '', f.why];
  if (f.scenario) lines.push('', `*Fails when:* ${f.scenario}`);
  if (f.way) lines.push('', `*How one gets there:* ${f.way}`);
  if (f.change) lines.push('', `*To correct it:* ${f.change}`);
  const hint = replies ? ` · reply \`@wrkr explain\` or \`@wrkr dismiss <reason>\`` : '';
  if (html) lines.push('', `<sub>wrkr review · ${f.id}${hint} · <!-- wrkr:fp=${f.fingerprint} --></sub>`);
  else lines.push('', `*wrkr review · ${f.id}${hint}*`, '', `[//]: # (wrkr:fp=${f.fingerprint})`);
  return lines.join('\n');
}

export function summaryMarkdown(r, { inline = true, marker = '', html = true } = {}) {
  const L = [];
  L.push(`## wrkr review`);
  L.push('', `**${r.summary.headline}**`);
  if (r.undecided?.length) L.push('', `**${UNDECIDED}**`, '', ...r.undecided.map((x) => `- ${esc(undecidedLine(x))}`));
  const b = r.blast_radius;
  if (r.findings.length) {
    L.push('', '| | Issue | Where | Status |', '|---|---|---|---|');
    for (const f of r.findings) L.push(`| ${ICON[f.severity]} | ${esc(f.title)} | \`${f.file}:${f.line}\` | ${f.status} |`);
    if (!inline) for (const f of r.findings) L.push('', `### ${f.id} ${esc(f.title)}`, `\`${f.file}:${f.line}\``, '', commentBody(f, { html }));
  }
  // blast radius: short, and what is not listed is counted
  const br = [], few = (l, n, say = (x) => `\`${x}\``) => l.slice(0, n).map(say).join(', ') + (l.length > n ? ` and ${l.length - n} more` : '');
  const changed = b.changed_symbols.filter((s) => s.change !== 'added');
  if (changed.length) br.push(`- **Changed interfaces/behavior:** ${few(changed, 8, (s) => `\`${s.name}\` (${s.change})`)}`);
  if (b.incomplete) br.push(`- **This may not be all:** ${b.incomplete}`);
  if (b.untouched_callers) br.push(`- **Uses outside this PR:** ${b.untouched_callers} in ${b.affected_files.length} file${b.affected_files.length === 1 ? '' : 's'}: ${few(b.affected_files, 6)}`);
  if (b.routes.length) br.push(`- **Routes/entry points:** ${few([...new Set(b.routes.map((x) => x.route))], 8)}`);
  if (b.tests.length) br.push(`- **Tests to run:** ${few(b.tests, 8)}`);
  if (b.cochange_missing.length) br.push(`- **Usually changes together but not in this PR:** ${few(b.cochange_missing, 4, (c) => `\`${c.with}\` (with \`${c.file}\`, ${c.count}x)`)}`);
  if (br.length) L.push('', '### Blast radius', ...br);
  const left = notChecked(r, (files) => few(files, 6));
  if (left.length) L.push('', '### Not checked', ...left.map((x) => `- ${esc(x)}`));
  if (r.summary.walkthrough.length) {
    L.push('', ...open(html, 'Walkthrough', ''));
    for (const w of r.summary.walkthrough) L.push(`- ${w.files.map((x) => `\`${x}\``).join(', ')}: ${w.summary}`);
    if (html) L.push('', '</details>');
  }
  const c = r.cost;
  const foot = `wrkr-review ${VERSION} · ${r.mode !== 'llm' ? 'static analysis only (no AI)' : r.ai?.mode === 'agent' ? `${c.calls.length} calls on ${r.ai.label} · paid by your plan, $0 to thewrkr` : `${c.calls.length} model calls · ${fmtTok(c.tokens)} · ${c.total_usd.toFixed(3)}`} · statuses: ${Object.values(STATUS).join('; ')}`;
  L.push('', html ? `<sub>${foot}</sub>` : `*${foot}*`);
  if (marker) L.push(marker);
  return L.join('\n');
}

// Collapsible on hosts that render <details>; a plain heading elsewhere.
function open(html, title, note) {
  return html ? [`<details><summary><b>${title}</b>${note}</summary>`, ''] : [`### ${title}${note}`, ''];
}

function fmtTok(t) {
  const n = t.input + t.output + t.cache_read + t.cache_write;
  return `${(n / 1000).toFixed(1)}k tokens`;
}
function esc(s) { return String(s).replace(/\|/g, '\\|').replace(/\n/g, ' '); }

export function toSarif(r) {
  const rules = new Map();
  const results = [];
  const level = { critical: 'error', high: 'error', medium: 'warning', low: 'note' };
  for (const f of r.findings) {
    const id = `wrkr/${f.kind}`;
    if (!rules.has(id)) rules.set(id, { id, name: f.kind, shortDescription: { text: f.kind === 'less' ? 'Less important' : 'Something breaks' }, properties: { tags: ['wrkr-review', f.kind] } });
    results.push({
      ruleId: id, level: level[f.severity],
      message: { text: `${f.title}\n${f.why}${f.scenario ? `\nFails when: ${f.scenario}` : ''}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }],
      partialFingerprints: { wrkrFingerprint: f.fingerprint },
      properties: { severity: f.severity, status: f.status },
    });
  }
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'wrkr-review', version: VERSION, informationUri: 'https://thewrkr.com', rules: [...rules.values()] } }, results,
      // a file of results with nothing in it is no "all is well": what could not be decided and what was not checked goes along
      invocations: [{ executionSuccessful: true, toolExecutionNotifications: [...(r.undecided || []).map(undecidedLine), ...notChecked(r)].map((text) => ({ level: 'note', message: { text } })) }] }],
  };
}

/** What was not looked at, together by the reason. */
function byReason(list) { const out = new Map(); for (const { file, reason } of list || []) { if (!out.has(reason)) out.set(reason, []); out.get(reason).push(file); } return out; }
/** What was not checked, one line for each reason: it stands wherever "nothing found" can stand. */
function notChecked(r, say = (files) => files.join(', ')) {
  return [...[...byReason(r.unchecked)].map(([why, files]) => `Not looked at, or not to the end: ${say(files)} (${why})`), ...[...byReason(r.noted)].map(([why, files]) => `${say(files)}: ${why}`)];
}

export function toText(r) {
  const L = [r.summary.headline, ''];
  if (r.undecided?.length) L.push(`${UNDECIDED}:`, ...r.undecided.map((x) => `- ${undecidedLine(x)}`), '');
  for (const f of r.findings) {
    L.push(`${f.id} [${f.severity}] ${f.file}:${f.line} ${f.title} (${f.status})`);
    L.push(`   ${f.why}`);
    if (f.scenario) L.push(`   fails when: ${f.scenario}`);
    if (f.change) L.push(`   to correct it: ${f.change}`);
  }
  const b = r.blast_radius;
  L.push('', `Blast radius${b.incomplete ? `, at least (${b.incomplete})` : ''}: ${b.changed_symbols.length} changed symbols, ${b.untouched_callers} use${b.untouched_callers === 1 ? '' : 's'} outside the change, ${b.affected_files.length} other file${b.affected_files.length === 1 ? '' : 's'}, ${b.tests.length} related tests, ${b.routes.length} routes`);
  L.push(...notChecked(r));
  L.push(r.ai?.mode === 'agent' ? `AI: ${r.ai.text}; ${r.cost.calls.length} calls` : `Cost: $${r.cost.total_usd.toFixed(4)} over ${r.cost.calls.length} calls (${r.mode})`);
  return L.join('\n');
}
