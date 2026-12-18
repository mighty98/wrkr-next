// Context surgeon (a prompt surgeon): for each review unit,
// pack exactly what an expert reviewer would open next to the diff (whole
// changed functions, the old signature, callers, called definitions, related
// tests) inside a token budget, highest value first. Nothing else.
import { langOf, isTest } from '../source/lang.js';

export const tok = (s) => Math.ceil((s || '').length / 3.6);

/** Changed regions: each hunk widened to its enclosing function, numbered on the new side. */
export async function changedRegions(repo, f, { maxExpand = 140 } = {}) {
  if (f.status === 'deleted') {
    return f.hunks.map((h) => ({ start: h.oldStart, text: h.lines.map((l) => `     -${l.text}`).join('\n'), symbols: [] }));
  }
  const src = repo.read(f.path, 'head');
  const headLines = src ? src.split('\n') : [];
  const { symbols } = await repo.symbols(f.path, 'head');
  // ranges to show on the new side
  const ranges = [];
  for (const h of f.hunks) {
    let s = h.newStart;
    let e = h.newStart + Math.max(h.newLines, 1) - 1;
    const touched = h.lines.filter((l) => l.type === '+').map((l) => l.newLine);
    const encs = [];
    for (const ln of touched.length ? touched : [s]) {
      let best = null;
      for (const sym of symbols) if (sym.kind !== 'type' && sym.start <= ln && ln <= sym.end && (!best || sym.end - sym.start < best.end - best.start)) best = sym;
      if (best && !encs.includes(best)) encs.push(best);
    }
    for (const sym of encs) {
      if (sym.end - sym.start <= maxExpand) { s = Math.min(s, sym.start); e = Math.max(e, sym.end); }
    }
    ranges.push({ s: Math.max(1, s), e: Math.min(headLines.length || e, e), hunks: [h], symbols: encs.map((x) => x.name) });
  }
  ranges.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.s <= last.e + 3) { last.e = Math.max(last.e, r.e); last.hunks.push(...r.hunks); last.symbols.push(...r.symbols); }
    else merged.push({ ...r });
  }
  return merged.map((r) => {
    const removedBefore = new Map(); // newLine -> removed lines that sit before it
    const added = new Set();
    for (const h of r.hunks) {
      let pending = [];
      for (const l of h.lines) {
        if (l.type === '-') pending.push(l.text);
        else {
          if (pending.length) { removedBefore.set(l.newLine, (removedBefore.get(l.newLine) || []).concat(pending)); pending = []; }
          if (l.type === '+') added.add(l.newLine);
        }
      }
      if (pending.length) { const k = h.newStart + h.newLines; removedBefore.set(k, (removedBefore.get(k) || []).concat(pending)); }
    }
    const out = [];
    for (let n = r.s; n <= r.e + 1; n++) {
      for (const t of removedBefore.get(n) || []) out.push(`     -${t}`);
      if (n <= r.e && n - 1 < headLines.length) out.push(`${String(n).padStart(5)}${added.has(n) ? '+' : ' '}${headLines[n - 1]}`);
    }
    return { start: r.s, end: r.e, text: out.join('\n'), symbols: [...new Set(r.symbols)] };
  });
}

/** Names called or constructed on added lines. */
export function calledNames(f) {
  const names = new Map();
  for (const h of f.hunks) for (const l of h.lines) {
    if (l.type !== '+') continue;
    for (const m of l.text.matchAll(/([A-Za-z_][\w]*)\s*(?:\(|<[^>]{0,40}>\s*\()/g)) {
      const n = m[1];
      if (n.length < 3 || /^(if|for|while|switch|return|function|catch|elif|print|len|str|int|dict|list|set|tuple|super|range|isinstance|require|typeof|new|await|async|lambda|assert|not|and|or|in|is|def|class|self|this|map|filter|sorted|enumerate|zip|format|append|get|push|join|split|replace|keys|values|items|log|error|warn|info|debug|then|resolve|reject|String|Number|Boolean|Array|Object|Promise|Error)$/.test(n)) continue;
      names.set(n, (names.get(n) || 0) + 1);
    }
    for (const m of l.text.matchAll(/\b([A-Z][A-Za-z0-9]{3,})\b/g)) if (!names.has(m[1])) names.set(m[1], 0.5);
  }
  return [...names.entries()].sort((a, b) => b[1] - a[1]).map(([n]) => n);
}

/**
 * Build the context pack for a unit of files. Returns { text, tokens, sections }.
 */
export async function buildPack(repo, unitFiles, analysis, { budget = 30000, prFiles = [] } = {}) {
  const sections = [];
  const push = (priority, title, body) => { if (body && body.trim()) sections.push({ priority, title, body, tokens: tok(body) }); };

  const unitPaths = new Set(unitFiles.map((f) => f.path));
  const regionSyms = new Set();
  for (const f of unitFiles) {
    const regions = await changedRegions(repo, f);
    regions.forEach((r) => r.symbols.forEach((s) => regionSyms.add(`${f.path}:${s}`)));
    const body = regions.map((r) => r.text).join('\n   ...\n');
    push(0, `FILE ${f.path} (${f.status}, +${f.added}/-${f.removed}) — changed regions, new-side line numbers, '+' added, '-' removed`, body);
  }

  // Interface changes: old vs new signature
  const sigs = analysis.changedSymbols.filter((s) => unitPaths.has(s.file) && (s.change === 'signature' || s.change === 'removed'));
  if (sigs.length) push(1, 'INTERFACE CHANGES', sigs.slice(0, 20).map((s) => `${s.file}: ${s.change === 'removed' ? 'REMOVED' : 'CHANGED'} ${s.oldSignature || s.name}${s.signature && s.change !== 'removed' ? `\n   now: ${s.signature}` : ''}`).join('\n'));

  // Graph facts already checked deterministically
  const facts = analysis.facts.filter((x) => unitPaths.has(x.file));
  if (facts.length) push(1, 'CHECKED FACTS (verified by static analysis)', facts.map((x) => `${x.file}:${x.line} ${x.detail}`).join('\n'));

  // Callers of changed symbols (outside the changed regions)
  const cs = analysis.callers.filter((c) => unitPaths.has(c.symbolFile) && !c.test);
  if (cs.length) {
    const blocks = [];
    for (const c of cs.slice(0, 14)) {
      const s = Math.max(1, c.line - 3);
      const snippet = numbered(repo.slice(c.file, s, c.line + 3), s);
      blocks.push(`-- ${c.file}:${c.line} calls ${c.symbol} (${c.change} change)${c.caller ? ` inside ${c.caller}` : ''}\n${snippet}`);
    }
    push(2, 'CALLERS OF CHANGED CODE (blast radius)', blocks.join('\n'));
  }

  // Definitions of things the new code calls or constructs
  const defs = [];
  let n = 0;
  for (const f of unitFiles) {
    const lang = langOf(f.path);
    if (!lang) continue;
    for (const name of calledNames(f).slice(0, 14)) {
      if (n >= 12) break;
      const found = await repo.definitions(name, lang, { limit: 1, preferFiles: [...unitPaths, ...prFiles] });
      const d = found[0];
      if (!d || regionSyms.has(`${d.file}:${d.name}`)) continue;
      const len = d.end - d.start + 1;
      const end = d.kind === 'type' ? Math.min(d.end, d.start + 40) : Math.min(d.end, d.start + 45);
      defs.push(`-- ${d.file}:${d.start} ${d.kind} ${d.name}${len > end - d.start + 1 ? ` (first ${end - d.start + 1} of ${len} lines)` : ''}\n${numbered(repo.slice(d.file, d.start, end), d.start)}`);
      n++;
    }
  }
  if (defs.length) push(3, 'DEFINITIONS USED BY THE NEW CODE', defs.join('\n'));

  // Old version of functions whose body changed a lot (helps spot dropped behavior)
  const olds = [];
  for (const s of analysis.changedSymbols.filter((x) => unitPaths.has(x.file) && (x.change === 'body' || x.change === 'signature' || x.change === 'removed') && x.oldStart)) {
    const len = s.oldEnd - s.oldStart + 1;
    if (len > 80 || olds.length >= 4) continue;
    if (s.change !== 'removed') continue; // regions already show '-' lines for edits
    olds.push(`-- ${s.file} (before) ${s.name}\n${numberedOld(repo.slice(s.file, s.oldStart, s.oldEnd, 'base'), s.oldStart)}`);
  }
  if (olds.length) push(4, 'REMOVED CODE (base version)', olds.join('\n'));

  const tests = analysis.tests.filter((t) => !unitPaths.has(t)).slice(0, 12);
  if (tests.length) push(5, 'RELATED TESTS (not in this unit)', tests.join('\n'));
  const cc = analysis.cochange.filter((c) => unitPaths.has(c.file)).slice(0, 6);
  if (cc.length) push(6, 'FILES THAT USUALLY CHANGE WITH THESE (git history)', cc.map((c) => `${c.file} <-> ${c.with} (${c.count} commits)${prFiles.includes(c.with) ? '' : ' — NOT changed in this PR'}`).join('\n'));

  // pack by priority within budget; the unit's own code always goes in
  sections.sort((a, b) => a.priority - b.priority);
  let used = 0;
  const kept = [];
  for (const s of sections) {
    if (s.priority === 0 || used + s.tokens <= budget) { kept.push(s); used += s.tokens; }
    else if (s.priority <= 3 && budget - used > 800) {
      const room = (budget - used) * 3.6;
      kept.push({ ...s, body: s.body.slice(0, room) + '\n[...truncated]' });
      used = budget;
    }
  }
  const text = kept.map((s) => `### ${s.title}\n${s.body}`).join('\n\n');
  return { text, tokens: tok(text), sections: kept.map((s) => ({ title: s.title.split(' ')[0] === 'FILE' ? s.title.split(' ').slice(0, 2).join(' ') : s.title, tokens: s.tokens })) };
}

function numbered(text, start) {
  return text.split('\n').map((l, i) => `${String(start + i).padStart(5)} ${l}`).join('\n');
}
function numberedOld(text, start) {
  return text.split('\n').map((l, i) => `${String(start + i).padStart(5)}-${l}`).join('\n');
}

/** Split PR files into review units of bounded size; tests ride with their subject when possible. */
export function planUnits(files, { maxTokens = 18000 } = {}) {
  const units = [];
  let cur = { files: [], tokens: 0 };
  const size = (f) => tok(f.hunks.map((h) => h.lines.map((l) => l.text).join('\n')).join('\n')) + 200;
  const ordered = [...files].sort((a, b) => (isTest(a.path) - isTest(b.path)) || a.path.localeCompare(b.path));
  for (const f of ordered) {
    const s = size(f);
    if (cur.files.length && cur.tokens + s > maxTokens) { units.push(cur); cur = { files: [], tokens: 0 }; }
    cur.files.push(f); cur.tokens += s;
  }
  if (cur.files.length) units.push(cur);
  return units;
}
