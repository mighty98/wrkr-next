// Renderers: Markdown (PR summary + inline comment bodies), SARIF 2.1.0, terminal text.
import { VERSION } from '../core/review.js';

const ICON = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
const STATUS = {
  verified: 'verified: checked by static analysis or by running code',
  checked: 'checked: survived an independent second review',
  suspected: 'suspected: plausible, depends on code not shown',
};

// flavor: how the host renders things (see githost/hosts.js). The default is GitHub's.
//   suggestion: 'github' (```suggestion over the commented lines), 'gitlab' (```suggestion:-a+b
//               relative to the commented line `anchor`), 'plain' (a code block to copy)
//   html:       false where HTML is shown as text (Bitbucket, Azure DevOps): no <sub>, hidden markers as
//               link-reference definitions
//   replies:    whether `@wrkr explain|dismiss` is wired up on this host
export function commentBody(f, flavor = {}) {
  const { suggestion = 'github', html = true, replies = true, anchor } = flavor;
  const lines = [`**${ICON[f.severity]} · ${f.category}** · ${f.status} · confidence ${Math.round(f.confidence * 100)}%`, '', `**${f.title}**`, '', f.why];
  if (f.scenario) lines.push('', `*Fails when:* ${f.scenario}`);
  if (f.suggestion) {
    const s = f.suggestion;
    if (suggestion === 'gitlab') {
      const at = anchor ?? f.end_line ?? f.line;
      lines.push('', `\`\`\`suggestion:-${Math.max(0, at - s.start_line)}+${Math.max(0, s.end_line - at)}`, s.replacement, '```');
    } else if (suggestion === 'plain') {
      lines.push('', `*Suggested fix* (replaces line${s.end_line > s.start_line ? `s ${s.start_line}–${s.end_line}` : ` ${s.start_line}`}):`, '', '```', s.replacement, '```');
    } else {
      lines.push('', '```suggestion', s.replacement, '```');
    }
  }
  const hint = replies ? ` · reply \`@wrkr explain\` or \`@wrkr dismiss <reason>\`` : '';
  if (html) lines.push('', `<sub>wrkr review · ${f.id}${hint} · <!-- wrkr:fp=${f.fingerprint} --></sub>`);
  else lines.push('', `*wrkr review · ${f.id}${hint}*`, '', `[//]: # (wrkr:fp=${f.fingerprint})`);
  return lines.join('\n');
}

export function summaryMarkdown(r, { inline = true, marker = '', html = true } = {}) {
  const L = [];
  L.push(`## wrkr review`);
  L.push('', `**${r.summary.headline}**`);
  const b = r.blast_radius;
  if (r.findings.length) {
    L.push('', '| | Issue | Where | Status |', '|---|---|---|---|');
    for (const f of r.findings) L.push(`| ${ICON[f.severity]} | ${esc(f.title)} | \`${f.file}:${f.line}\` | ${f.status} |`);
    if (!inline) for (const f of r.findings) L.push('', `### ${f.id} ${esc(f.title)}`, `\`${f.file}:${f.line}\``, '', commentBody(f, html ? {} : { suggestion: 'plain', html }));
  }
  // craft suggestions sit under the bugs: not defects, each with evidence and a rewrite
  const sug = r.suggestions || [];
  if (sug.length) {
    L.push('', ...open(html, `Suggestions (${sug.length})`, ' — not bugs; how a senior engineer would tighten this change'));
    for (const s of sug) L.push('', `- **${s.kind}** \`${s.file}:${s.line}\`: ${esc(s.title)}. ${s.why}`, `  Evidence: ${s.evidence.map((e) => `\`${e}\``).join(', ')}`, '', '  ```', ...s.rewrite.split('\n').map((x) => `  ${x}`), '  ```');
    if (html) L.push('', '</details>');
  }
  // blast radius: short by design
  const br = [];
  const changed = b.changed_symbols.filter((s) => s.change !== 'added');
  if (changed.length) br.push(`- **Changed interfaces/behavior:** ${changed.slice(0, 8).map((s) => `\`${s.name}\` (${s.change})`).join(', ')}${changed.length > 8 ? ` +${changed.length - 8} more` : ''}`);
  if (b.untouched_callers) br.push(`- **Call sites outside this PR:** ${b.untouched_callers} in ${b.affected_files.length} files: ${b.affected_files.slice(0, 6).map((x) => `\`${x}\``).join(', ')}${b.affected_files.length > 6 ? ' …' : ''}`);
  if (b.routes.length) br.push(`- **Routes/entry points:** ${[...new Set(b.routes.map((x) => x.route))].slice(0, 8).map((x) => `\`${x}\``).join(', ')}`);
  if (b.tests.length) br.push(`- **Tests to run:** ${b.tests.slice(0, 8).map((x) => `\`${x}\``).join(', ')}${b.tests.length > 8 ? ' …' : ''}`);
  if (b.cochange_missing.length) br.push(`- **Usually changes together but not in this PR:** ${b.cochange_missing.slice(0, 4).map((c) => `\`${c.with}\` (with \`${c.file}\`, ${c.count}x)`).join(', ')}`);
  if (br.length) L.push('', '### Blast radius', ...br);
  if (r.bloat.length) {
    L.push('', ...open(html, `Bloat (${r.bloat.length})`, ' — not bugs; code that adds weight without adding value'));
    for (const x of r.bloat.slice(0, 30)) L.push(`- \`${x.file}:${x.line}\` **${x.kind}**: ${x.message} ${x.why}`);
    if (html) L.push('', '</details>');
  }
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
    const id = `wrkr/${f.category}`;
    if (!rules.has(id)) rules.set(id, { id, name: f.category, shortDescription: { text: `wrkr review: ${f.category}` }, properties: { tags: ['wrkr-review', f.category] } });
    results.push({
      ruleId: id, level: level[f.severity],
      message: { text: `${f.title}\n${f.why}${f.scenario ? `\nFails when: ${f.scenario}` : ''}` },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line, ...(f.end_line ? { endLine: f.end_line } : {}) } } }],
      partialFingerprints: { wrkrFingerprint: f.fingerprint },
      properties: { severity: f.severity, status: f.status, confidence: f.confidence },
      ...(f.suggestion ? { fixes: [{ description: { text: 'Suggested fix' }, artifactChanges: [{ artifactLocation: { uri: f.file }, replacements: [{ deletedRegion: { startLine: f.suggestion.start_line, endLine: f.suggestion.end_line }, insertedContent: { text: f.suggestion.replacement + '\n' } }] }] }] } : {}),
    });
  }
  for (const b of r.bloat) {
    const id = `wrkr/bloat/${b.kind}`;
    if (!rules.has(id)) rules.set(id, { id, name: `bloat-${b.kind}`, shortDescription: { text: `wrkr bloat: ${b.kind}` }, properties: { tags: ['wrkr-review', 'bloat'] } });
    results.push({ ruleId: id, level: 'note', message: { text: `${b.message} ${b.why}` }, locations: [{ physicalLocation: { artifactLocation: { uri: b.file }, region: { startLine: b.line } } }] });
  }
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'wrkr-review', version: VERSION, informationUri: 'https://thewrkr.com', rules: [...rules.values()] } }, results }],
  };
}

export function toText(r) {
  const L = [r.summary.headline, ''];
  for (const f of r.findings) {
    L.push(`${f.id} [${f.severity}] ${f.file}:${f.line} ${f.title} (${f.status}, ${Math.round(f.confidence * 100)}%)`);
    L.push(`   ${f.why}`);
    if (f.scenario) L.push(`   fails when: ${f.scenario}`);
    if (f.suggestion) L.push(`   fix: lines ${f.suggestion.start_line}-${f.suggestion.end_line} ->\n${f.suggestion.replacement.split('\n').map((x) => '     | ' + x).join('\n')}`);
  }
  if ((r.suggestions || []).length) {
    L.push('', 'Suggestions (not bugs):');
    for (const s of r.suggestions) {
      L.push(`  ${s.ref} ${s.kind} ${s.file}:${s.line} ${s.title}`, `     ${s.why}`, `     evidence: ${s.evidence.join(', ')}`);
      L.push(`     rewrite:\n${s.rewrite.split('\n').map((x) => '     | ' + x).join('\n')}`);
    }
  }
  if (r.bloat.length) { L.push('', 'Bloat:'); for (const b of r.bloat) L.push(`  ${b.file}:${b.line} ${b.kind}: ${b.message}`); }
  const b = r.blast_radius;
  L.push('', `Blast radius: ${b.changed_symbols.length} changed symbols, ${b.untouched_callers} outside call sites in ${b.affected_files.length} files, ${b.tests.length} related tests, ${b.routes.length} routes`);
  L.push(r.ai?.mode === 'agent' ? `AI: ${r.ai.text}; ${r.cost.calls.length} calls` : `Cost: $${r.cost.total_usd.toFixed(4)} over ${r.cost.calls.length} calls (${r.mode})`);
  return L.join('\n');
}
