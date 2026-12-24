// The accessibility conformance report (ACR, VPAT 2.5 WCAG layout) for `wrkr report`, from the
// findings of the latest accessibility run. Automated checks show failures and
// cannot prove criteria that need a person, so those rows say "Not Evaluated", and "Supports" is only given for criteria every proof method of which is automatable.
import { readFileSync } from 'node:fs';

const LEDGER = JSON.parse(readFileSync(new URL('./wcag22.json', import.meta.url), 'utf8'));
const AXE = {
  "image-alt": "1.1.1", "input-image-alt": "1.1.1", "role-img-alt": "1.1.1", "svg-img-alt": "1.1.1", "object-alt": "1.1.1", "area-alt": "1.1.1",
  "video-caption": "1.2.2", "audio-caption": "1.2.1", "td-headers-attr": "1.3.1", "th-has-data-cells": "1.3.1", "definition-list": "1.3.1", dlitem: "1.3.1", list: "1.3.1", listitem: "1.3.1",
  "label": "1.3.1", "form-field-multiple-labels": "1.3.1", "aria-required-children": "1.3.1", "aria-required-parent": "1.3.1", "scope-attr-valid": "1.3.1", "table-duplicate-name": "1.3.1", "heading-order": "1.3.1",
  "autocomplete-valid": "1.3.5", "color-contrast": "1.4.3", "color-contrast-enhanced": "1.4.6", "link-in-text-block": "1.4.1", "meta-viewport": "1.4.4", "meta-viewport-large": "1.4.4",
  "scrollable-region-focusable": "2.1.1", "frame-focusable-content": "2.1.1", bypass: "2.4.1", "skip-link": "2.4.1", "document-title": "2.4.2", tabindex: "2.4.3", "focus-order-semantics": "2.4.3",
  "link-name": "2.4.4", "page-has-heading-one": "2.4.6", "empty-heading": "2.4.6", "target-size": "2.5.8", "label-content-name-mismatch": "2.5.3", "html-has-lang": "3.1.1", "html-lang-valid": "3.1.1",
  "valid-lang": "3.1.2", "select-name": "4.1.2", "button-name": "4.1.2", "input-button-name": "4.1.2", "aria-input-field-name": "4.1.2", "aria-command-name": "4.1.2", "aria-toggle-field-name": "4.1.2",
  "aria-allowed-attr": "4.1.2", "aria-hidden-focus": "4.1.2", "aria-valid-attr": "4.1.2", "aria-valid-attr-value": "4.1.2", "aria-roles": "4.1.2", "aria-dialog-name": "4.1.2", "frame-title": "4.1.2", "duplicate-id-aria": "4.1.2", "nested-interactive": "4.1.2",
  "aria-allowed-role": "4.1.2", "aria-progressbar-name": "4.1.2", "aria-meter-name": "4.1.2", "aria-tooltip-name": "4.1.2", "aria-treeitem-name": "4.1.2", "aria-text": "4.1.2", "presentation-role-conflict": "4.1.2",
  "aria-live": "4.1.3", "meta-refresh": "2.2.1", "blink": "2.2.2", marquee: "2.2.2", accesskeys: "2.4.1", "focus-visible": "2.4.7", "no-autoplay-audio": "1.4.2",
};
const CRITERION = /\b([1-4]\.\d{1,2}\.\d{1,2})\b/;
const FAILING = new Set(['critical', 'high', 'medium']);

/** The success criterion a finding fails: written in its message, rule or title, or from the axe table. */
export function criterionOf(f) {
  const direct = CRITERION.exec(`${f.rule ?? ''} ${f.title ?? ''}`)?.[1] ?? CRITERION.exec(f.message ?? '')?.[1];
  if (direct && LEDGER.some((c) => c.id === direct)) return direct;
  const rule = String(f.rule ?? '').toLowerCase().replace(/^(?:axe|axe-core|accessibility)[/:.-]/, '').replace(/^.*[/:]/, '');
  return AXE[rule] ?? null;
}

export function buildAcr({ product, findings, runs, now = new Date() }) {
  const by = new Map(); const unmapped = [];
  for (const f of findings) { const id = criterionOf(f); if (id) by.set(id, [...(by.get(id) ?? []), f]); else unmapped.push(f); }
  const ran = runs.length > 0;
  const rows = LEDGER.map((c) => {
    const found = by.get(c.id) ?? [];
    const open = found.filter((f) => f.state !== 'dismissed'); const dismissed = found.filter((f) => f.state === 'dismissed');
    const failing = open.filter((f) => FAILING.has(f.severity)); const review = open.filter((f) => !FAILING.has(f.severity));
    const note = dismissed.length ? ` ${dismissed.length} reported ${dismissed.length === 1 ? 'item was' : 'items were'} reviewed and judged not a problem.` : '';
    let conformance; let remarks;
    if (failing.length) {
      conformance = 'Does Not Support';
      const pages = [...new Set(failing.map((f) => f.url).filter(Boolean))];
      remarks = `${failing.length} open ${failing.length === 1 ? 'failure' : 'failures'}${pages.length ? ` on ${pages.slice(0, 3).join(', ')}${pages.length > 3 ? ` and ${pages.length - 3} more` : ''}` : ''}: ${failing[0].title}.${review.length ? ` ${review.length} more need a person's look.` : ''}${note}`;
    } else if (!ran) { conformance = 'Not Evaluated'; remarks = 'No accessibility check has run yet.'; }
    else if (review.length) { conformance = 'Not Evaluated'; remarks = `${review.length} ${review.length === 1 ? 'item needs' : 'items need'} a person's look before this can be called met: ${review[0].title}.${note}`; }
    else if (c.auto) { conformance = 'Supports'; remarks = `Automated checks found no failure.${note}`; }
    else { conformance = 'Not Evaluated'; remarks = `Automated checks found no failure, but this criterion needs ${c.needs.join(' and ').replace(/-/g, ' ')} to confirm it is met.${note}`; }
    return { criterion: c.id, title: c.title, level: c.level, conformance, remarks, evidence: open.map((f) => ({ finding: f.id, title: f.title, page: f.url ?? null, severity: f.severity })) };
  });
  const summary = { Supports: 0, 'Partially Supports': 0, 'Does Not Support': 0, 'Not Evaluated': 0, total: rows.length };
  for (const r of rows) summary[r.conformance] += 1;
  const notes = ['Automated checks show failures; they cannot prove that criteria needing human judgment are met. Those rows are Not Evaluated until a person reviews them.', "A person who owns the product's accessibility must review and sign this report before it is given to a customer."];
  const open = unmapped.filter((f) => f.state !== 'dismissed');
  if (open.length) notes.push(`${open.length} open ${open.length === 1 ? 'finding does' : 'findings do'} not map to one WCAG success criterion and ${open.length === 1 ? 'is' : 'are'} not in the table: ${open.slice(0, 5).map((f) => f.title).join('; ')}.`);
  return { schema: 'wrkr.acr/1', standard: 'WCAG 2.2', product, generatedAt: now.toISOString(), basis: ran ? `Built from the latest accessibility run, ${runs[0].created_at?.slice(0, 10) ?? 'undated'}.` : 'No accessibility run yet.', summary, rows, notes };
}

const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
export function acrMarkdown(a) {
  const L = [`# Accessibility Conformance Report: ${a.product}`, '', `Standard: ${a.standard}, levels A and AA (VPAT 2.5 WCAG edition layout)`, `Generated: ${a.generatedAt.slice(0, 10)}`, '', a.basis, '',
    `**Supports** ${a.summary.Supports} · **Does Not Support** ${a.summary['Does Not Support']} · **Not Evaluated** ${a.summary['Not Evaluated']} (of ${a.summary.total})`, ''];
  for (const level of ['A', 'AA']) {
    L.push(`## Level ${level}`, '', '| Criterion | Conformance level | Remarks and explanations |', '|---|---|---|');
    for (const r of a.rows.filter((x) => x.level === level)) L.push(`| ${r.criterion} ${cell(r.title)} | ${r.conformance} | ${cell(r.remarks)} |`);
    L.push('');
  }
  return [...L, '## Notes', '', ...a.notes.map((n) => `- ${n}`), ''].join('\n');
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export function acrHtml(a) {
  const table = (level) => `<h2>Level ${level}</h2><table><thead><tr><th scope="col">Criterion</th><th scope="col">Conformance level</th><th scope="col">Remarks and explanations</th></tr></thead><tbody>${a.rows.filter((r) => r.level === level).map((r) => `<tr><th scope="row">${esc(r.criterion)} ${esc(r.title)}</th><td><strong>${r.conformance}</strong></td><td>${esc(r.remarks)}</td></tr>`).join('')}</tbody></table>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Accessibility Conformance Report: ${esc(a.product)}</title><style>body{font:15px/1.5 system-ui,sans-serif;color:#1c1b19;max-width:60rem;margin:2rem auto;padding:0 1rem}table{border-collapse:collapse;width:100%}th,td{border:1px solid #cfc9bd;padding:.45rem .6rem;text-align:left;vertical-align:top}thead th{background:#eeebe4}tbody th{font-weight:500;width:28%}</style></head><body><h1>Accessibility Conformance Report</h1><p><strong>${esc(a.product)}</strong><br>${esc(a.standard)}, levels A and AA · generated ${esc(a.generatedAt.slice(0, 10))}</p><p>${esc(a.basis)}</p>${table('A')}${table('AA')}<h2>Notes</h2><ul>${a.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></body></html>`;
}
