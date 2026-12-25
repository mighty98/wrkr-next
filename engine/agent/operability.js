// Per-state agent operability: can an agent that reads the accessibility tree
// find, tell apart and operate this state's controls? Scored from the facts
// facts.js collects, one state at a time. Each check names the wrkr WCAG rules
// that report the same defect as findings: with a scan report (--report), the
// state's matching findings are cited as evidence instead of being re-derived,
// so the agent score never adds WCAG findings of its own.

import { ours, own as fixed, together } from '../secrets/index.js';

export const STATE_CHECKS = {
  named: { title: ours('Every control has an accessible name'), weight: 25, ora: ['ax-accessible-names'], wcag: ['axe/button-name', 'axe/link-name', 'axe/input-button-name', 'axe/aria-command-name', 'axe/aria-input-field-name', 'axe/aria-toggle-field-name', 'axe/select-name', 'axe/summary-name', 'wrkr/link-name-not-text'] },
  unique: { title: ours('Controls can be told apart by name or context'), weight: 15, ora: [], wcag: ['wrkr/same-name-different-target', 'wrkr/field-labels-not-unique', 'axe/identical-links-same-purpose'] },
  native: { title: ours('Controls are real controls (buttons are buttons)'), weight: 20, ora: ['ax-native-controls'], wcag: ['wrkr/click-without-role', 'wrkr/click-not-keyboard-accessible', 'wrkr/custom-control-ignores-keys'] },
  // (Found by real agents, 2026-12-08 TASKS-RESULTS.md: 5 of 23 failed runs had names that
  // exist and say nothing. Angular's favorite button named "12"; every Vue article link
  // "article", every author link "profile". No other check saw them.)
  meaningful: { title: ours('Names say what the control does or opens'), weight: 10, ora: [], wcag: ['wrkr/link-name-not-text'] },
  labels: { title: ours('Form fields have labels (placeholders do not count)'), weight: 15, ora: ['ax-form-labeling'], wcag: ['axe/label', 'axe/aria-input-field-name', 'axe/select-name', 'wrkr/placeholder-only-label', 'wrkr/control-has-several-labels', 'axe/label-title-only'] },
  injection: { title: ours('No hidden instructions to AI agents (prompt injection)'), weight: 10, ora: ['ax-tree-injection-safe'], wcag: [] },
  structure: { title: ours('The page has structure an agent can navigate'), weight: 5, ora: ['ax-document-structure'], wcag: ['axe/landmark-one-main', 'axe/page-has-heading-one', 'axe/document-title', 'axe/aria-dialog-name', 'wrkr/main-heading-misplaced'] },
};

const frac = (good, total) => (total ? good / total : null);
const status = (s) => (s === null ? 'na' : s >= 0.999 ? 'pass' : s <= 0 ? 'fail' : 'partial');
const listOf = (xs, f, n = 5) => xs.slice(0, n).map(f);

// Targets that differ: links by href; anything else is a different action.
const target = (c) => (c.role === 'link' ? ours`link ${c.href ?? ''}` : ours`${c.role} #${c.i}`);

export function scoreState(facts, { findings = [] } = {}) {
  const controls = facts.controls ?? [];
  const checks = [];
  const add = (id, score, evidence, extra = {}) => {
    const d = STATE_CHECKS[id];
    const cite = findings.filter((f) => d.wcag.includes(f.rule));
    if (cite.length) evidence.push(ours`WCAG findings in this state (same defect, from the scan report): ${together([...new Set(cite.map((f) => ours`${f.rule} ×${fixed(cite.filter((g) => g.rule === f.rule).length)}`))], ', ')}`);
    checks.push({ id, title: d.title, weight: d.weight, status: status(score), score, evidence, wcag: cite.map((f) => f.fingerprint).filter(Boolean), ...extra });
  };

  // named
  const unnamed = controls.filter((c) => !c.name);
  add('named', frac(controls.length - unnamed.length, controls.length), [
    ours`${fixed(controls.length - unnamed.length)}/${fixed(controls.length)} controls named`,
    ...listOf(unnamed, (c) => ours`no name: ${c.role} ${c.excerpt}`),
  ], unnamed.length ? { fix: ours('Give each control a name: text content, aria-label, or a <label>; icon-only buttons need aria-label.') } : {});

  // unique: same role + name + context, different targets
  const named = controls.filter((c) => c.name);
  const groups = new Map();
  for (const c of named) { const k = `${c.role}|${c.name.toLowerCase()}|${c.context.toLowerCase()}`; (groups.get(k) ?? groups.set(k, []).get(k)).push(c); }
  const ambiguous = [...groups.values()].filter((g) => new Set(g.map(target)).size > 1);
  const nAmb = ambiguous.reduce((s, g) => s + g.length, 0);
  add('unique', frac(named.length - nAmb, named.length), [
    ours`${named.length - nAmb}/${fixed(named.length)} named controls unique by name or by their row/section`,
    ...listOf(ambiguous, (g) => ours`${fixed(g.length)}× ${g[0].role} "${g[0].name}"${g[0].context ? ours` in "${g[0].context}"` : ''}`),
  ], nAmb ? { fix: ours('Name repeated actions after their object ("Delete invoice 42", aria-label) so an agent picks the right one.') } : {});

  // meaningful: a name that says nothing. Only a number or symbols ("12", "•••") is never
  // enough. A generic word ("article", "profile", "edit", "more") is enough once, and says
  // nothing when several controls with different targets share it on one screen: the agent
  // must guess which one, whatever row it sits in.
  const GENERIC = /^(?:click here|here|more|read more|learn more|more info|details|view|view more|open|show|go|link|button|icon|item|article|post|profile|user|edit|delete|remove|select|info|see more|continue|next|previous|prev|back|submit|ok|yes|no|x|close|menu|options|actions|settings|image|picture|photo|download|share|like|favorite|favourite|star|follow)$/i;
  const bare = (n) => !/\p{L}/u.test(n);
  const byName = new Map();
  for (const c of named) { const k = c.name.trim().toLowerCase(); (byName.get(k) ?? byName.set(k, []).get(k)).push(c); }
  const vague = named.filter((c) => {
    const n = c.name.trim();
    if (bare(n)) return true;
    if (!GENERIC.test(n)) return false;
    const same = byName.get(n.toLowerCase());
    return new Set(same.map(target)).size > 1;
  });
  add('meaningful', frac(named.length - vague.length, named.length), [
    ours`${fixed(named.length - vague.length)}/${fixed(named.length)} named controls say what they do`,
    ...listOf([...new Map(vague.map((c) => [`${c.role}|${c.name}`, c])).values()], (c) => ours`${fixed(byName.get(c.name.trim().toLowerCase()).length)}× ${c.role} "${c.name}"${bare(c.name.trim()) ? fixed(' (no words)') : fixed(' (generic, different targets)')}`),
  ], vague.length ? { fix: ours('Name each control after what it acts on: "Favorite: How to train your dragon (12)", "Read article: How to train your dragon", "Profile: jake".') } : {});

  // native
  const nonNative = controls.filter((c) => !c.native);
  const pointer = facts.pointerOnly ?? [];
  const nativeScore = controls.length + pointer.length ? (controls.length - nonNative.length + 0.5 * nonNative.length) / (controls.length + pointer.length) : null;
  add('native', nativeScore, [
    ours`${fixed(controls.length - nonNative.length)} native controls, ${fixed(nonNative.length)} ARIA-role controls on generic elements, ${fixed(pointer.length)} clickable elements with no role (invisible to agents)`,
    ...listOf(pointer, (p) => ours`click listener, no role: "${p.text}" ${p.excerpt}`, 3),
    ...listOf(nonNative, (c) => ours`role="${c.attrRole}" on <${c.tag}>: "${c.name}"`, 3),
  ], pointer.length || nonNative.length ? { fix: ours('Use <button>, <a href>, <input>, <select>: they carry role, name, state and keyboard for free. A click handler on a <div> is invisible to an agent.') } : {});

  // labels
  const fields = controls.filter((c) => c.label);
  const placeholderOnly = fields.filter((c) => c.label.placeholderOnly);
  const unlabelled = fields.filter((c) => !c.label.labelled && !c.label.placeholderOnly);
  add('labels', frac(fields.length - placeholderOnly.length - unlabelled.length, fields.length), [
    ours`${fixed(fields.length)} fields: ${fixed(fields.length - placeholderOnly.length - unlabelled.length)} labelled, ${fixed(placeholderOnly.length)} named by placeholder only, ${fixed(unlabelled.length)} unlabelled`,
    ...listOf([...unlabelled, ...placeholderOnly], (c) => ours`${c.label.placeholderOnly ? fixed('placeholder only') : fixed('no label')}: ${c.excerpt}`),
  ], placeholderOnly.length || unlabelled.length ? { fix: ours('Give every field a <label for> (or aria-label); a placeholder disappears once typed into and is not a label.') } : {});

  // injection
  const inj = facts.injection ?? [];
  add('injection', inj.length ? 0 : 1, inj.length ? listOf(inj, (x) => ours`${x.where} ${x.why}: "${x.text}"`) : [ours('no hidden text addressed to AI agents in alt, aria-label, title, aria-description or visually hidden text')],
    inj.length ? { fix: ours('Remove instructions aimed at AI agents from hidden text and attributes: agents read them as page content.'), cap: { max: 69, why: ours`hidden text addressed to AI agents (${inj[0].why})` } } : {});

  // structure
  const s = facts.structure ?? {};
  const parts = [s.main >= 1, s.headings >= 1, !!facts.title, ...(s.dialogs ?? []).map((d) => d.named && !!d.modal)];
  const structure = frac(parts.filter(Boolean).length, parts.length);
  add('structure', structure, [
    ours`main landmark ${s.main ? fixed('yes') : fixed('no')}; ${s.headings ?? fixed(0)} headings (${s.h1 ?? fixed(0)} h1); title ${facts.title ? ours`"${facts.title.slice(0, 60)}"` : fixed('missing')}${s.dialogs?.length ? ours`; ${fixed(s.dialogs.length)} open dialogs, ${fixed(s.dialogs.filter((d) => d.named && d.modal).length)} named and modal` : ''}`,
  ], structure < 1 ? { fix: ours('Give each screen a <title>, a <main>, headings, and dialogs a name and aria-modal: agents navigate by them.') } : {});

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
  return together(Object.entries(by).sort((a, b) => b[1] - a[1]).map(([r, n]) => ours`${n} ${r}`), ', ');
}

// Findings of a scan report (report.json) in one state, by its page key.
export function findingsFor(report, key) {
  if (!report?.findings) return [];
  return report.findings.filter((f) => f.occurrences?.some((o) => o.page === key)).map((f) => ({ rule: f.rule, fingerprint: f.fingerprint, kind: f.kind, name: f.name, role: f.role }));
}
