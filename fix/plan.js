// Turn a report's findings into a fix plan for a repository: map each
// finding to source, run its fixer, merge edits that several findings share
// (one component, one edit), and settle edits that collide.
import { readFileSync, writeFileSync } from 'node:fs';
import { SourceIndex, lineOf, named, parseRendered } from './source.js';
import { styleSheets } from './css.js';
import { colorsIn, nearestPassing, ratio, formatLike } from './color.js';
import { fixFinding } from './fixers.js';

// places: Map fingerprint -> where its element is written and what gives it its colour (places.js).
// pressed: Map fingerprint -> what the control did when it was pressed in a copy (press.js).
// pages: Map page -> what it holds and where that is written (agent/parts.js).
export function makeContext(root, { probes = {}, places = new Map(), pages = new Map(), pressed = new Map(), reach = new Map() } = {}) {
  const index = new SourceIndex(root);
  const sheets = styleSheets(root, index.styles, [...index.files, ...index.scriptStyles]);
  const located = new Map();
  const locate = (f) => {
    if (!located.has(f.fingerprint)) {
      const o = places.get(f.fingerprint), l = o?.places ?? [];
      located.set(f.fingerprint, !l.length ? { status: 'unmapped', reason: `${o?.why ?? 'it is in explored states only, and in none that was opened with marks'}${o?.inside ? `. It stands inside the <${o.inside.tag}> at ${o.inside.path}:${o.inside.line}` : ''}` }
        : l.length > 1 ? { status: 'ambiguous', reason: `${l.length} places write an element that reads like this one`, candidates: l.map(({ path, line, col }) => ({ rel: path, line, col })) }
          : { status: 'mapped', ...index.at(l[0]), rendered: parseRendered(f), around: o.outer.map((p) => index.at(p)).filter((x) => x.tag), on: o.on ?? [], ...(o.drawn && { drawn: true }) });
      const m = located.get(f.fingerprint);
      if (m.status === 'mapped' && !m.tag) located.set(f.fingerprint, { status: 'unmapped', reason: `the tag at ${m.rel}:${m.line} could not be read` });
    }
    return located.get(f.fingerprint);
  };
  // How many findings (instances on pages) one source tag renders.
  const renderCount = new Map();
  const usedIds = new Set(), idAt = new Map();
  for (const fl of index.files) for (const x of fl.text.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) usedIds.add(x[1]);
  let tokenMap = null;
  return {
    root, index, sheets,
    locate,
    // What gives the element its colour: { sheet, rule, decl, tokens } or { inline }, null when nobody of the project does.
    colour: (f) => places.get(f.fingerprint)?.colour ?? null,
    pressed: (f) => pressed.get(f.fingerprint) ?? null,
    // Whether the keyboard gets to it, or to one that does the same (keys.js); null when nobody walked.
    reach: (f) => reach.get(f.fingerprint) ?? null,
    page: (key) => pages.get(key) ?? null,
    probe: (f) => probes[f.fingerprint] ?? null,
    countRenders(findings) {
      for (const f of findings) {
        const m = locate(f);
        if (m.status !== 'mapped') continue;
        // Per rule: one element can carry findings of several rules.
        const k = `${m.file}:${m.tag.start}`;
        const per = renderCount.get(k) ?? new Map();
        // Per page too: one element is seen on every URL that serves it (/ and /index.html).
        for (const o of f.occurrences) per.set(`${f.rule} ${o.page}`, (per.get(`${f.rule} ${o.page}`) ?? 0) + 1);
        renderCount.set(k, per);
      }
    },
    renders: (m) => Math.max(1, ...(renderCount.get(`${m.file}:${m.tag.start}`)?.values() ?? [])),
    // (One field, one new id, however many findings it has.)
    freshId(seed, m) {
      const at = m && `${m.file}:${m.tag.start}`;
      if (at && idAt.has(at)) return idAt.get(at);
      const base = String(seed).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'field';
      let id = base, n = 2;
      while (usedIds.has(id)) id = `${base}-${n++}`;
      usedIds.add(id);
      if (at) idAt.set(at, id);
      return id;
    },
    // The element as selectors see it.
    element(f, m) {
      const r = m?.rendered ?? { tag: f.tag, attrs: {} };
      return { tag: (r.tag || f.tag || '').toLowerCase(), id: r.attrs?.id ?? null, classes: (r.attrs?.class ?? '').split(/\s+/).filter(Boolean) };
    },
    // The named colours that hold at this element, with their value there: [{ name, color, original }].
    colours(f) {
      return Object.entries(places.get(f.fingerprint)?.colour?.here ?? {}).flatMap(([name, v]) => { const c = colorsIn(v); return c.length === 1 && c[0].text === v ? [{ name, color: c[0].color, original: v }] : []; });
    },
    notRead: () => (index.left.length ? ` Not read: ${named(index.left.map((x) => `${x.at} (${x.why})`))}.` : ''),
    // What the project's styles use a named colour for: the properties it is given to.
    uses(name) {
      const out = new Set(), is = new RegExp(`var\\(\\s*${name}\\s*[,)]`);
      for (const sh of sheets) for (const r of sh.rules) for (const d of r.decls) if (!d.prop.startsWith('--') && is.test(d.value)) out.add(d.prop);
      return [...out].sort();
    },
    // ... and where: `selector { property }`.
    where(name) {
      const out = new Set(), is = new RegExp(`var\\(\\s*${name}\\s*[,)]`);
      for (const sh of sheets) for (const r of sh.rules) for (const d of r.decls) if (is.test(d.value)) out.add(`${r.selector.replace(/\s+/g, ' ')} { ${d.prop} }`);
      return [...out];
    },
    // Custom properties with a single colour value: --name -> [{origin}]
    tokens() {
      if (tokenMap) return tokenMap;
      tokenMap = new Map();
      for (const sh of sheets) for (const r of sh.rules) for (const d of r.decls) {
        if (!d.prop.startsWith('--')) continue;
        const cs = colorsIn(d.value);
        if (cs.length !== 1) continue;
        const list = tokenMap.get(d.prop) ?? [];
        list.push({ file: sh.file, rel: sh.rel, start: d.vStart + cs[0].start, end: d.vStart + cs[0].end, original: cs[0].text, token: d.prop, color: cs[0].color, how: `the token \`${d.prop}\` in ${sh.rel}:${lineOf(sh.text, d.start).line}` });
        tokenMap.set(d.prop, list);
      }
      return tokenMap;
    },
  };
}

export function plan(report, root, opts = {}) {
  const ctx = makeContext(root, opts);
  ctx.findings = report.findings;
  const findings = report.findings;
  ctx.countRenders(findings);
  const fixes = findings.map((f) => fixFinding(f, ctx));
  settle(fixes);
  return { fixes, ctx };
}

// One edit shared by several findings (the same component) is kept once and
// linked to all of them. Overlapping edits that differ: two contrast edits of
// the same colour are merged when one colour passes for every background;
// anything else keeps the first and turns the later fix into a suggestion.
function settle(fixes) {
  const taken = [];
  for (const fx of fixes) {
    if (fx.mode !== 'auto') continue;
    const kept = [];
    let conflict = null;
    for (const e of fx.edits) {
      const same = taken.find((t) => t.file === e.file && t.start === e.start && t.end === e.end && t.text === e.text);
      if (same) { same.fixes.push(fx.fingerprint); e.shared = same.id; kept.push(e); continue; }
      const clash = taken.find((t) => overlaps(t, e));
      if (clash && clash.contrast && e.contrast && clash.start === e.start) {
        const merged = mergeContrast([...clash.contrast.all, e.contrast]);
        if (merged) {
          clash.text = formatLike(clash.contrast.original, merged);
          clash.contrast.all.push(e.contrast);
          clash.fixes.push(fx.fingerprint);
          e.text = clash.text; e.shared = clash.id;
          kept.push(e);
          continue;
        }
      }
      if (clash) { conflict = clash; break; }
      kept.push(e);
    }
    if (conflict) {
      fx.mode = 'suggest';
      fx.advice = `Its edit overlaps the edit for finding ${conflict.fixes[0]} (${conflict.rel}); apply that one first and re-run.`;
      fx.suggestedChange = fx.change;
      continue;
    }
    for (const e of kept) {
      if (e.shared) continue;
      e.id = taken.length + 1;
      e.fixes = [fx.fingerprint];
      if (e.contrast) e.contrast.all = [e.contrast];
      taken.push(e);
      e.shared = e.id;
    }
    fx.edits = kept.map((e) => taken.find((t) => t.id === e.shared));
  }
}

// Two edits of one file collide when their ranges intersect, an insertion
// falls inside a replaced range, or two insertions at one point add the same
// attribute.
export function overlaps(a, b) {
  if (a.file !== b.file) return false;
  const ins = (x) => x.start === x.end;
  const attr = (x) => /^\s*([\w:-]+)=/.exec(x.text)?.[1];
  if (ins(a) && ins(b)) return a.start === b.start && attr(a) && attr(a) === attr(b);
  if (ins(a)) return a.start > b.start && a.start < b.end;
  if (ins(b)) return b.start > a.start && b.start < a.end;
  return a.start < b.end && b.start < a.end;
}

// One colour (same hue as the first) that passes on every background, or null.
function mergeContrast(list) {
  const { fg } = list[0];
  let best = null;
  for (const c of list) {
    const p = nearestPassing(fg, c.bg, c.target);
    if (!p) return null;
    if (!best || p.delta > best.delta) best = p;
  }
  return list.every((c) => ratio(best.color, c.bg) >= c.target) ? best.color : null;
}

// Apply edits (each { file, start, end, text }) to files under `root` (a copy
// of the repository: paths are re-rooted by their `rel`).
// An edit that empties the line it is on (an attribute alone on its line,
// removed: aria-required on vue3's Login fieldset) removes the line, so the
// diff has no blank line left in its place. Not when another edit is on it.
function wholeLine(text, e, list) {
  const a = text.lastIndexOf('\n', e.start - 1) + 1;
  let b = text.indexOf('\n', e.end);
  if (b < 0) b = text.length;
  if (!text.slice(a, b).trim() || (text.slice(a, e.start) + e.text + text.slice(e.end, b)).trim()) return e;
  if (list.some((x) => x !== e && x.start <= b && x.end >= a)) return e;
  return { ...e, start: a, end: Math.min(text.length, b + 1), text: '' };
}

// An attribute inserted at the end of a tag's first line, where the tag puts
// its attributes one per line, goes on a line of its own at their indent
// (vue3's Register: `<input autocomplete="username"` above `type="text"`).
function attributeLine(text, e) {
  if (e.start !== e.end || !/^\s+[\w:@.#-]+(=("[^"]*"|'[^']*'|\{[^}]*\}))?$/.test(e.text)) return e;
  const a = text.lastIndexOf('\n', e.start - 1) + 1;
  let b = text.indexOf('\n', e.start);
  if (b < 0) return e;
  if (!/<[\w.:-]+$/.test(text.slice(a, e.start).trimEnd()) || text.slice(e.start, b).trim()) return e;
  const next = /^([ \t]+)[\w:@.#-]+(=|\s*$)/.exec(text.slice(b + 1, text.indexOf('\n', b + 1) < 0 ? text.length : text.indexOf('\n', b + 1)));
  if (!next) return e;
  const eol = text[b - 1] === '\r' ? '\r\n' : '\n';
  const at = text[b - 1] === '\r' ? b - 1 : b;
  return { ...e, start: at, end: at, text: `${eol}${next[1]}${e.text.trim()}` };
}

export function applyEdits(edits, root, { join }) {
  const byFile = new Map();
  for (const e of edits) {
    const list = byFile.get(e.rel) ?? [];
    if (!list.some((x) => x.start === e.start && x.end === e.end && x.text === e.text)) list.push(e);
    byFile.set(e.rel, list);
  }
  const changed = [];
  for (const [rel, list] of byFile) {
    const file = join(root, rel);
    let text = readFileSync(file, 'utf8');
    for (const e of [...list].map((x) => attributeLine(text, wholeLine(text, x, list))).sort((a, b) => b.start - a.start || b.end - a.end)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    writeFileSync(file, text);
    changed.push(rel);
  }
  return changed;
}
