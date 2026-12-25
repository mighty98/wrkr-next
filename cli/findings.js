// Findings model.
//
// Fingerprint: rule + WCAG criteria + a structural locator + the element's
// own signature (+ an occurrence number only for exact duplicates). The locator is the chain of semantic roles (and accessible names)
// from the page root to the element, as Chrome's accessibility tree exposes
// them, ending with the element's own role and name, e.g.
//   navigation "Main" > list > listitem > link "Pricing"
// An element without an accessible name adds what identifies it by HTML
// semantics (img src, link href, field name), or failing that the heading of
// its section:
//   image src="/img/news.jpg"      generic (under heading "Latest news")
// CSS classes, ids, DOM wrappers without semantics and the page URL are not
// part of it, so restyling, re-nesting divs and the same header on every page
// keep one fingerprint.
//
// Signature: what tells apart elements that share rule and locator (two
// unnamed paragraphs under one heading): the element's own text and the
// attributes that say what it is (type, name, href, src, placeholder, value),
// read from its markup. Not its position: numbering same-locator elements in
// document order (wrkr-fp/1) renumbered the second into the first's
// fingerprint when the first was fixed, so the ledger marked the wrong one
// fixed. Only elements identical in locator and signature are numbered, and
// for those which one is "the first" is not observable anyway.
// Fingerprints of the older scheme are kept as `legacy` so a registry written
// with them is carried over (store.js).
//
// Group (component): rule + markup shape (tag tree, role/type and attribute
// names, the tag chain above it; no values, text or classes). Instances that
// share a group are the same markup repeated: usually one fix in one component.
import { createHash } from 'node:crypto';
import { stylesFor, explain } from '../report/rules.js';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const LEVEL_ORDER = { A: 0, AA: 1, AAA: 2 };

const part = ({ role, name }) => (name ? `${role} "${name}"` : role);

export function locatorOf(el) {
  const ax = el.ax && !el.ax.ignored ? el.ax : null;
  const self = ax ? { role: ax.role, name: ax.name } : { role: el.attrRole ?? `<${el.tag}>`, name: el.attrName };
  const path = (el.ax?.path ?? []).map(part);
  let loc = [...path, part(self)].join(' > ');
  // Without a name, identify the element by what it is (its resource,
  // destination or field name), else by the section it is in. (What it is
  // comes first: the same header image on every page keeps one fingerprint,
  // though each page's headings differ.)
  if (!self.name) {
    if (el.key) loc += ` ${el.key.attr}="${el.key.value}"`;
    else if (el.heading) loc += ` (under heading "${el.heading}")`;
  }
  return loc;
}

const SIG_ATTRS = ['type', 'name', 'href', 'src', 'placeholder', 'value', 'action'];
const SIG_TEXT = 80;
export function signatureOf(el) {
  const ex = el.excerpt ?? '';
  const end = ex.indexOf('>');
  const open = end < 0 ? ex : ex.slice(0, end + 1);
  const attrs = [];
  for (const m of open.matchAll(/\s([\w:@.-]+)="([^"]*)"/g)) if (SIG_ATTRS.includes(m[1].toLowerCase())) attrs.push(`${m[1].toLowerCase()}=${m[2]}`);
  const text = (end < 0 ? '' : ex.slice(end + 1)).replace(/<[^>]*>/g, ' ').replace(/…/g, '').replace(/\s+/g, ' ').trim().slice(0, SIG_TEXT);
  return `${el.tag}{${attrs.sort().join(' ')}}${text}`;
}

// The page's findings as instances (one per rule and element).
export function pageInstances(raw, pageRef) {
  const merged = new Map();
  for (const f of raw.findings) {
    const key = `${f.rule}|${f.e}`;
    const m = merged.get(key);
    if (!m) { merged.set(key, { ...f, sc: [...f.sc], details: f.detail ? [f.detail] : [] }); continue; }
    if (f.kind === 'fail') m.kind = 'fail';
    for (const c of f.sc) if (!m.sc.includes(c)) m.sc.push(c);
    if (f.detail && !m.details.includes(f.detail)) m.details.push(f.detail);
  }
  const list = [...merged.values()].map((f) => ({ ...f, el: raw.elements[f.e], locator: locatorOf(raw.elements[f.e]) }))
    .sort((a, b) => a.el.order - b.el.order);
  const seen = new Map(), seenLegacy = new Map();
  return list.map((f) => {
    const sc = [...f.sc].sort();
    const base = `${f.rule}|${sc.join(',')}|${f.locator}`;
    const id = `${base}|${signatureOf(f.el)}`;
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    const n1 = seenLegacy.get(base) ?? 0;
    seenLegacy.set(base, n1 + 1);
    const el = f.el;
    const ax = el.ax && !el.ax.ignored ? el.ax : null;
    return {
      fingerprint: sha(`wrkr-fp/2|${id}|${n}`).slice(0, 20),
      legacy: [sha(`wrkr-fp/1|${base}|${n1}`).slice(0, 20)],
      group: sha(`wrkr-group/1|${f.rule}|${el.shape}`).slice(0, 12),
      rule: f.rule, kind: f.kind, sc, locator: f.locator, occurrence: n, ...(f.measure ? { measure: f.measure } : {}),
      role: ax?.role ?? el.attrRole ?? null, name: ax ? ax.name : (el.attrName || null), tag: el.tag,
      // `path`: the element's child indices from <html> when the finding was made (lets a
      // benchmark find the element again on the same page; null if it was already detached).
      // `nth`: which of all elements with its tag it is, and of how many.
      occurrences: [{ page: pageRef.key, url: pageRef.url, state: pageRef.state.id, ...(pageRef.state.via ? { via: pageRef.state.label } : {}), kind: f.kind, details: f.details, path: el.path ?? null, ...(el.nth && { nth: el.nth }) }],
      evidence: {
        page: pageRef.key, state: pageRef.state.id, ...(pageRef.state.via ? { via: pageRef.state.label } : {}), excerpt: el.excerpt, connected: el.connected, freshLoad: !!el.freshLoad,
        styles: Object.fromEntries(stylesFor(f.rule).map((p) => [p, el.styles[p]]).filter(([, v]) => v !== undefined && v !== '')),
        shot: el.shot ?? null,
      },
    };
  });
}

// Merge instances from every page and state: one finding per fingerprint.
export function mergeInstances(lists) {
  const byFp = new Map();
  for (const list of lists) {
    for (const i of list) {
      const m = byFp.get(i.fingerprint);
      for (const o of i.occurrences) o.excerpt ??= i.evidence.excerpt;
      if (!m) { byFp.set(i.fingerprint, i); continue; }
      if (i.kind === 'fail') m.kind = 'fail';
      m.occurrences.push(...i.occurrences);
      for (const l of i.legacy ?? []) if (!m.legacy.includes(l)) m.legacy.push(l);
      if (!m.evidence.shot && i.evidence.shot) m.evidence = i.evidence;
    }
  }
  // (An occurrence keeps its own markup only where it is not that of the finding: another page may show it with other attributes.)
  for (const m of byFp.values()) for (const o of m.occurrences) if (o.excerpt === m.evidence.excerpt) delete o.excerpt;
  return [...byFp.values()];
}

// The conformance target (.wrkr.yml accessibility.standard, --standard): findings of a level
// above it are reported, labelled with their level, and never counted by --fail-on or as
// blocking. Best practice and findings of no level count as before.
export const STANDARDS = ['wcag22-a', 'wcag22-aa', 'wcag22-aaa', 'wcag21-aa'];
export function inStandard(level, standard = 'wcag22-aa') {
  const max = /-aaa$/.test(standard) ? 2 : /-aa$/.test(standard) ? 1 : 0;
  return !(level in LEVEL_ORDER) || LEVEL_ORDER[level] <= max;
}

export function levelOf(sc, wcag) {
  const levels = sc.map((c) => wcag[c]?.level).filter(Boolean).sort((a, b) => LEVEL_ORDER[a] - LEVEL_ORDER[b]);
  return levels[0] ?? 'best-practice';
}

// Attach explanations, levels and group sizes; order for the report.
export function finalize(findings, { wcag, axeMeta }) {
  const groupSize = new Map();
  for (const f of findings) groupSize.set(f.group, (groupSize.get(f.group) ?? 0) + 1);
  const out = findings.map((f) => ({
    ...f,
    level: levelOf(f.sc, wcag),
    groupSize: groupSize.get(f.group),
    explanation: explain(f.rule, axeMeta),
  }));
  const rank = (f) => [f.kind === 'fail' ? 0 : 1, LEVEL_ORDER[f.level] ?? 3];
  return out.sort((a, b) => {
    const [ka, la] = rank(a), [kb, lb] = rank(b);
    return ka - kb || la - lb || a.rule.localeCompare(b.rule) || a.group.localeCompare(b.group) || a.locator.localeCompare(b.locator);
  });
}

// Digest of a run's findings (for the ledger): fingerprint and kind, sorted.
export const FINGERPRINT_SCHEME = 'wrkr-fp/2';
export const findingsDigest = (findings) => sha(findings.map((f) => `${f.fingerprint} ${f.kind}`).sort().join('\n'));
export { sha };
