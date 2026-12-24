// The changed code of a file, as people read it: whole functions, numbered as they are now.
import { Links } from './links.js';

const NEAR = 20;   // lines on either side of a change where nothing says what it belongs to

const indent = (l) => (l.trim() ? /^[ \t]*/.exec(l)[0].replace(/\t/g, '    ').length : -1);

/** Where a hunk changed something, in lines of the new side: the new ones, and where others were taken out, the neighbour that is set in more. */
export function changedAt(hunk, lines) {
  const out = new Set();
  let next = hunk.newStart;
  for (const l of hunk.lines) {
    if (l.type === '-') { out.add(next > 1 && indent(lines[next - 2] ?? '') > indent(lines[next - 1] ?? '') ? next - 1 : next); continue; }
    if (l.type === '+') out.add(l.newLine);
    next = l.newLine + 1;
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * What a line belongs to in a file no reader knows, by how it is set in: the lines above it that are set in less, from
 * the nearest out, each with the last line below it that is set in more. People write YAML, SQL, shell and JSON this way.
 * @returns [{ line, end }], lines counted from 1
 */
export function standsUnder(lines, at) {
  const out = [];
  let own = indent(lines[at - 1] ?? '');
  for (let i = at - 1; own < 0 && i > 0; i--) own = indent(lines[i - 1]);   // an empty line goes with the one above it
  for (let i = at - 1; i >= 1 && own > 0; i--) {
    const n = indent(lines[i - 1]);
    if (n < 0 || n >= own) continue;
    let end = i;
    while (end < lines.length && (indent(lines[end]) < 0 || indent(lines[end]) > n)) end++;
    while (end > i && indent(lines[end - 1]) < 0) end--;
    // the line that closes it: `}`, `done`, `);`
    if (end < lines.length && indent(lines[end]) === n && /^\s*([}\])]|end\b|done\b|fi\b|esac\b|<\/)/i.test(lines[end])) end++;
    out.push({ line: i, end });
    own = n;
  }
  return out;
}

/** The lines to show around lines s to e of such a file: all of a short one, else the widest block that is not too long. */
function plainRange(lines, s, e, most) {
  if (lines.length <= most) return [1, lines.length];
  const block = standsUnder(lines, s).filter((b) => b.end >= e && b.end - b.line < most).at(-1);
  if (block && block.end - block.line >= NEAR) return [block.line, block.end];
  return [Math.max(1, Math.min(block?.line ?? s, s - NEAR)), Math.max(block?.end ?? e, e + NEAR)];   // little or nothing: its neighbours too
}

/** Changed regions: each hunk widened to its enclosing function, numbered on the new side. */
export async function changedRegions(repo, f, { maxExpand = 140 } = {}) {
  if (f.status === 'deleted') {
    return f.hunks.map((h) => ({ start: h.oldStart, text: h.lines.map((l) => `     -${l.text}`).join('\n') }));
  }
  const src = repo.read(f.path, 'head');
  const headLines = src ? src.split('\n') : [];
  const known = Links.reads(f.path), functions = known ? (await repo.links('head')).defs(f.path).filter((d) => d.kind === 'function') : [];
  // ranges to show on the new side
  const ranges = [];
  for (const h of f.hunks) {
    let s = h.newStart;
    let e = h.newStart + Math.max(h.newLines, 1) - 1;
    const touched = h.lines.filter((l) => l.type === '+').map((l) => l.newLine);
    const encs = [];
    for (const ln of touched.length ? touched : [s]) {
      let best = null;
      for (const sym of functions) if (sym.start <= ln && ln <= sym.end && (!best || sym.end - sym.start < best.end - best.start)) best = sym;
      if (best && !encs.includes(best)) encs.push(best);
    }
    for (const sym of encs) {
      if (sym.end - sym.start <= maxExpand) { s = Math.min(s, sym.start); e = Math.max(e, sym.end); }
    }
    if (!known) { const at = changedAt(h, headLines); [s, e] = plainRange(headLines, at[0] ?? s, at.at(-1) ?? e, maxExpand); }
    ranges.push({ s: Math.max(1, s), e: Math.min(headLines.length || e, e), hunks: [h] });
  }
  ranges.sort((a, b) => a.s - b.s);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r.s <= last.e + 3) { last.e = Math.max(last.e, r.e); last.hunks.push(...r.hunks); }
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
    return { start: r.s, end: r.e, text: out.join('\n') };
  });
}
