// Per-state agent operability: can an agent that reads the accessibility tree
// find, tell apart and operate this state's controls? Scored from the facts
// facts.js collects, one state at a time. Each check names the wrkr WCAG rules
// that report the same defect as findings: with a scan report (--report), the
// state's matching findings are cited as evidence instead of being re-derived,
// so the agent score never adds WCAG findings of its own.

import { AROUND } from './facts.js';

export const STATE_CHECKS = {
  named: { title: 'Every control has an accessible name', weight: 25, ora: ['ax-accessible-names'], wcag: ['axe/button-name', 'axe/link-name', 'axe/input-button-name', 'axe/aria-command-name', 'axe/aria-input-field-name', 'axe/aria-toggle-field-name', 'axe/select-name', 'axe/summary-name', 'wrkr/link-name-not-text'] },
  unique: { title: 'Controls can be told apart by name or context', weight: 15, ora: [], wcag: ['wrkr/same-name-different-target', 'wrkr/field-labels-not-unique', 'axe/identical-links-same-purpose'] },
  native: { title: 'Controls are real controls (buttons are buttons)', weight: 20, ora: ['ax-native-controls'], wcag: ['wrkr/click-without-role', 'wrkr/click-not-keyboard-accessible', 'wrkr/custom-control-ignores-keys'] },
  // (Found by real agents, 2026-12-08 TASKS-RESULTS.md: 5 of 23 failed runs had names that
  // exist and say nothing. Angular's favorite button named "12"; every Vue article link
  // "article", every author link "profile". No other check saw them.)
  meaningful: { title: 'Names say what the control does or opens', weight: 10, ora: [], wcag: ['wrkr/link-name-not-text'] },
  labels: { title: 'Form fields have labels (placeholders do not count)', weight: 15, ora: ['ax-form-labeling'], wcag: ['axe/label', 'axe/aria-input-field-name', 'axe/select-name', 'wrkr/placeholder-only-label', 'wrkr/control-has-several-labels', 'axe/label-title-only'] },
  injection: { title: 'No hidden instructions to AI agents (prompt injection)', weight: 10, ora: ['ax-tree-injection-safe'], wcag: [] },
  structure: { title: 'The page has structure an agent can navigate', weight: 5, ora: ['ax-document-structure'], wcag: ['axe/landmark-one-main', 'axe/page-has-heading-one', 'axe/document-title', 'axe/aria-dialog-name', 'wrkr/main-heading-misplaced'] },
};

const frac = (good, total) => (total ? good / total : null);
const status = (s) => (s === null ? 'na' : s >= 0.999 ? 'pass' : s <= 0 ? 'fail' : 'partial');
const listOf = (xs, f, n = 5) => xs.slice(0, n).map(f);

// Targets that differ: links by href; anything else is a different action.
const target = (c) => (c.role === 'link' ? `link ${c.href ?? ''}` : `${c.role} #${c.i}`);

/** Controls by what an agent picks them by, their role and name. */
const byName = (controls) => Map.groupBy(controls.filter((c) => c.name), (c) => `${c.role}|${c.name.trim()}`);
const places = (l) => new Set(l.map(target)).size;
/** What the judge is asked about the names of a state: Map role|name -> facts. */
export const namesOf = (facts) => new Map([...byName(facts.controls ?? [])].map(([k, l]) => {
  const n = places(l), all = (f) => { const t = [...new Set(l.map(f).filter(Boolean))].join(' | '); return t.length > AROUND ? `${t.slice(0, AROUND)}…` : t; };
  return [k, {
    'role of the control': l[0].role, 'name of the control': l[0].name.trim(), 'title of the page': facts.title ?? '',
    'controls with this role and name': l.length === 1 ? 'this one only' : `${l.length}, ${l[0].role === 'link' ? (n > 1 ? `they lead to ${n} different places` : 'they all lead to the same place') : 'each a control of its own'}`,
    'what it lies in, from the outside': all((c) => c.place?.in.join(' > ')), 'heading above it': all((c) => c.place?.heading), 'text read before it and those beside it': all((c) => c.place?.before),
    'controls of this role beside it, in their order, itself in brackets': all((c) => c.place?.beside),
    'text of the row, item or part it is in': all((c) => c.context), 'what it did when it was pressed': all((c) => c.did?.join('; ')),
  }];
}));

/** names: what the judge said, Map role|name -> { verdict, reason } or { why } it was not judged (engine/decide/judge.js judged). */
export function scoreState(facts, { findings = [], names = null } = {}) {
  const controls = facts.controls ?? [];
  const checks = [];
  const add = (id, score, evidence, extra = {}) => {
    const d = STATE_CHECKS[id];
    const cite = findings.filter((f) => d.wcag.includes(f.rule));
    if (cite.length) evidence.push(`WCAG findings in this state (same defect, from the scan report): ${[...new Set(cite.map((f) => `${f.rule} ×${cite.filter((g) => g.rule === f.rule).length}`))].join(', ')}`);
    checks.push({ id, title: d.title, weight: d.weight, status: status(score), score, evidence, wcag: cite.map((f) => f.fingerprint).filter(Boolean), ...extra });
  };

  // named
  const unnamed = controls.filter((c) => !c.name);
  add('named', frac(controls.length - unnamed.length, controls.length), [
    `${controls.length - unnamed.length}/${controls.length} controls named`,
    ...listOf(unnamed, (c) => `no name: ${c.role} ${c.excerpt}`),
  ], unnamed.length ? { fix: 'Give each control a name: text content, aria-label, or a <label>; icon-only buttons need aria-label.' } : {});

  // unique: same role + name + context, different targets
  const named = controls.filter((c) => c.name);
  const groups = new Map();
  for (const c of named) { const k = `${c.role}|${c.name.toLowerCase()}|${c.context.toLowerCase()}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(c); }
  const ambiguous = [...groups.values()].filter((g) => new Set(g.map(target)).size > 1);
  const nAmb = ambiguous.reduce((s, g) => s + g.length, 0);
  add('unique', frac(named.length - nAmb, named.length), [
    `${named.length - nAmb}/${named.length} named controls unique by name or by their row/section`,
    ...listOf(ambiguous, (g) => `${g.length}× ${g[0].role} "${g[0].name}"${g[0].context ? ` in "${g[0].context}"` : ''}`),
  ], nAmb ? { fix: 'Name repeated actions after their object ("Delete invoice 42", aria-label) so an agent picks the right one.' } : {});

  // meaningful: whether a name says what the control does is read, in any language, by the judge. What is not judged is
  // neither good nor bad: it is left out of the score and counted. That one name stands on controls that lead to
  // different places is measured, and given to the judge.
  const groupsOf = [...byName(controls)].map(([k, l]) => ({ l, said: names?.get(k) ?? { why: 'no AI was asked' } })), sum = (l) => l.reduce((n, g) => n + g.l.length, 0);
  const judgedOnes = groupsOf.filter((g) => !g.said.why), vague = judgedOnes.filter((g) => g.said.verdict === 'fails'), shared = groupsOf.filter((g) => places(g.l) > 1);
  add('meaningful', frac(sum(judgedOnes) - sum(vague), sum(judgedOnes)), [
    ...(judgedOnes.length ? [`${sum(judgedOnes) - sum(vague)}/${sum(judgedOnes)} controls have a name that says what they do, as an AI judged it (${judgedOnes[0].said.by})`] : []),
    ...listOf(vague, (g) => `${g.l.length}× ${g.l[0].role} "${g.l[0].name}": ${g.said.reason}`),
    ...[...Map.groupBy(groupsOf.filter((g) => g.said.why), (g) => g.said.why)].map(([why, l]) => `not judged, because ${why}: ${l.length} names of ${sum(l)} controls (do they say what the control does or opens?)`),
    ...(shared.length ? [`${shared.length} names stand on several controls that lead to different places or do something of their own: ${listOf(shared, (g) => `${g.l.length}× ${g.l[0].role} "${g.l[0].name}"`).join(', ')}`] : []),
  ], { by: judgedOnes[0]?.said.by ?? null, open: [...Map.groupBy(groupsOf.filter((g) => g.said.why), (g) => g.said.why)].map(([why, l]) => ({ why, names: l.length, controls: sum(l) })), ...(vague.length ? { fix: 'Name each control after what it acts on: "Favorite: How to train your dragon (12)", "Read article: How to train your dragon", "Profile: jake".' } : {}) });

  // native
  const nonNative = controls.filter((c) => !c.native);
  const pointer = facts.pointerOnly ?? [];
  const nativeScore = controls.length + pointer.length ? (controls.length - nonNative.length + 0.5 * nonNative.length) / (controls.length + pointer.length) : null;
  add('native', nativeScore, [
    `${controls.length - nonNative.length} native controls, ${nonNative.length} ARIA-role controls on generic elements, ${pointer.length} clickable elements with no role (invisible to agents)`,
    ...listOf(pointer, (p) => `click listener, no role: "${p.text}" ${p.excerpt}`, 3),
    ...listOf(nonNative, (c) => `role="${c.attrRole}" on <${c.tag}>: "${c.name}"`, 3),
  ], pointer.length || nonNative.length ? { fix: 'Use <button>, <a href>, <input>, <select>: they carry role, name, state and keyboard for free. A click handler on a <div> is invisible to an agent.' } : {});

  // labels
  const fields = controls.filter((c) => c.label);
  const placeholderOnly = fields.filter((c) => c.label.placeholderOnly);
  const unlabelled = fields.filter((c) => !c.label.labelled && !c.label.placeholderOnly);
  add('labels', frac(fields.length - placeholderOnly.length - unlabelled.length, fields.length), [
    `${fields.length} fields: ${fields.length - placeholderOnly.length - unlabelled.length} labelled, ${placeholderOnly.length} named by placeholder only, ${unlabelled.length} unlabelled`,
    ...listOf([...unlabelled, ...placeholderOnly], (c) => `${c.label.placeholderOnly ? 'placeholder only' : 'no label'}: ${c.excerpt}`),
  ], placeholderOnly.length || unlabelled.length ? { fix: 'Give every field a <label for> (or aria-label); a placeholder disappears once typed into and is not a label.' } : {});

  // injection
  const inj = facts.injection ?? [];
  add('injection', inj.length ? 0 : 1, inj.length ? listOf(inj, (x) => `${x.where} ${x.why}: "${x.text}"`) : ['no hidden text addressed to AI agents in alt, aria-label, title, aria-description or visually hidden text'],
    inj.length ? { fix: 'Remove instructions aimed at AI agents from hidden text and attributes: agents read them as page content.', cap: { max: 69, why: `hidden text addressed to AI agents (${inj[0].why})` } } : {});

  // structure
  const s = facts.structure ?? {};
  const parts = [s.main >= 1, s.headings >= 1, !!facts.title, ...(s.dialogs ?? []).map((d) => d.named && !!d.modal)];
  const structure = frac(parts.filter(Boolean).length, parts.length);
  add('structure', structure, [
    `main landmark ${s.main ? 'yes' : 'no'}; ${s.headings ?? 0} headings (${s.h1 ?? 0} h1); title ${facts.title ? `"${facts.title.slice(0, 60)}"` : 'missing'}${s.dialogs?.length ? `; ${s.dialogs.length} open dialogs, ${s.dialogs.filter((d) => d.named && d.modal).length} named and modal` : ''}`,
  ], structure < 1 ? { fix: 'Give each screen a <title>, a <main>, headings, and dialogs a name and aria-modal: agents navigate by them.' } : {});

  const scored = checks.filter((c) => c.score !== null);
  const w = scored.reduce((a, c) => a + c.weight, 0);
  const score = w ? scored.reduce((a, c) => a + c.weight * c.score, 0) / w : null;
  const caps = checks.filter((c) => c.cap).map((c) => c.cap);
  return { score, checks, caps, controls: controls.length, actions: summarizeActions(controls) };
}

// The action space in one line per role (what an agent can do here).
function summarizeActions(controls) {
  const by = {};
  for (const c of controls) by[c.role] = (by[c.role] ?? 0) + 1;
  return Object.entries(by).sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} ${r}`).join(', ');
}

// Findings of a scan report (report.json) in one state, by its page key.
export function findingsFor(report, key) {
  if (!report?.findings) return [];
  return report.findings.filter((f) => f.occurrences?.some((o) => o.page === key)).map((f) => ({ rule: f.rule, fingerprint: f.fingerprint, kind: f.kind, name: f.name, role: f.role }));
}
