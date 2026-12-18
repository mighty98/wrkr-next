// Visual structure from the collected runs (collect.js) and its comparison with
// the accessibility tree (ax.js). Pure functions over data: no browser.
//
// No fixed pixel thresholds and no keyword lists: every comparison is against
// the page's own rendering (its dominant body style, the spacing around the
// element, the alignment of its neighbours) or a structural rule (Unicode
// character classes, number sequences, equal sizes).
import { HEADING_ROLES, LIST_ROLES, TABLE_ROLES, INTERACTIVE } from './ax.js';

const box = (rs) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y, w, h] of rs) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + h); }
  return { x0, y0, x1, y1 };
};
const overlapX = (a, b) => Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
const overlapY = (a, b) => Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
const mid = (lo, hi) => (lo + hi) / 2;
const letters = /\p{L}/u;
const roles = (chain) => (chain ?? []).map((c) => c.role);
const hasRole = (chain, set) => (chain ?? []).some((c) => set.has(c.role));
// Text styles compared by visual prominence: size first, then weight.
// Returns 1 (a more prominent), -1 (less), 0 (same), null (mixed: larger but lighter, or the reverse).
export function prominence(a, b) {
  const ds = Math.sign(a.size - b.size), dw = Math.sign(a.weight - b.weight);
  if (ds === 0) return dw;
  if (dw === 0 || dw === ds) return ds;
  return null;
}

// ---------- page typographic scale ----------
// Body text is running text: the dominant tier (by characters) of text that is neither marked as a
// heading nor part of a control (links, buttons, menus). If a page has no such text, all text counts.
export function typeScale(vis) {
  const running = vis.runs.filter((r) => !hasRole(r.chain, HEADING_ROLES) && !hasRole(r.chain, INTERACTIVE));
  const nonHeading = vis.runs.filter((r) => !hasRole(r.chain, HEADING_ROLES));
  const source = running.length ? 'running' : nonHeading.length ? 'non-heading' : 'all';
  const chars = new Map(); // style index -> visible characters
  for (const r of running.length ? running : nonHeading.length ? nonHeading : vis.runs) chars.set(r.s, (chars.get(r.s) ?? 0) + r.text.trim().length);
  // Clusters: styles with the same size and weight (colour/family variations of one tier).
  const tiers = new Map();
  for (const [s, n] of chars) {
    const st = vis.styles[s];
    const k = `${st.size}/${st.weight}`;
    const t = tiers.get(k) ?? { size: st.size, weight: st.weight, chars: 0, styles: [] };
    t.chars += n; t.styles.push(s); tiers.set(k, t);
  }
  const list = [...tiers.values()].sort((a, b) => b.chars - a.chars);
  const body = list[0] ?? { size: 16, weight: 400, chars: 0 };
  // The body's own line pitch: median height of its line fragments.
  const hs = vis.runs.filter((r) => { const st = vis.styles[r.s]; return st.size === body.size && st.weight === body.weight; })
    .flatMap((r) => r.rects.map((q) => q[3])).sort((a, b) => a - b);
  body.lineHeight = hs.length ? hs[hs.length >> 1] : body.size;
  body.source = source;
  const total = list.reduce((n, t) => n + t.chars, 0);
  return { body, tiers: list.map((t) => ({ size: t.size, weight: t.weight, share: Math.round((t.chars / (total || 1)) * 1000) / 1000 })) };
}

// ---------- lines and blocks ----------
// Visual lines inside each block: line fragments whose vertical centres fall inside each other's extent.
export function buildBlocks(vis) {
  const byBlock = new Map();
  const get = (id) => {
    let b = byBlock.get(id);
    if (!b) { b = { id, runs: [], images: [], info: vis.blocks.find((x) => x.el === id) }; byBlock.set(id, b); }
    return b;
  };
  for (const r of vis.runs) get(r.blk).runs.push(r);
  for (const im of vis.images) get(im.blk).images.push(im);
  const blocks = [];
  for (const b of byBlock.values()) {
    const items = [];
    for (const r of b.runs) {
      // Glyph boxes (font content area) can exceed the line box; CSS centres the content area in the
      // line box (half-leading), so the line box is the content area trimmed equally on both sides.
      const lh = vis.styles[r.s].lh;
      r.lines = r.rects.map((q) => (lh && lh < q[3] ? [q[0], q[1] + (q[3] - lh) / 2, q[2], lh] : q));
      for (const q of r.lines) items.push({ kind: 'text', run: r, x0: q[0], y0: q[1], x1: q[0] + q[2], y1: q[1] + q[3] });
    }
    for (const im of b.images) if (!im.key.startsWith('ctl:')) items.push({ kind: 'img', img: im, x0: im.x, y0: im.y, x1: im.x + im.w, y1: im.y + im.h });
    if (!b.runs.length) continue; // image-only blocks become image units below
    items.sort((a, c) => a.y0 - c.y0 || a.x0 - c.x0);
    const lines = [];
    for (const it of items) {
      const cy = mid(it.y0, it.y1);
      const line = lines.find((l) => (cy >= l.y0 && cy <= l.y1) || (mid(l.y0, l.y1) >= it.y0 && mid(l.y0, l.y1) <= it.y1));
      if (line) { line.items.push(it); line.y0 = Math.min(line.y0, it.y0); line.y1 = Math.max(line.y1, it.y1); line.x0 = Math.min(line.x0, it.x0); line.x1 = Math.max(line.x1, it.x1); }
      else lines.push({ block: b.id, items: [it], x0: it.x0, y0: it.y0, x1: it.x1, y1: it.y1 });
    }
    for (const l of lines) l.items.sort((a, c) => a.x0 - c.x0);
    lines.sort((a, c) => a.y0 - c.y0);
    const textRects = b.runs.flatMap((r) => r.lines);
    const bx = box(textRects);
    const text = b.runs.map((r) => r.text).join('').replace(/\s+/g, ' ').trim();
    // Dominant style by characters.
    const n = new Map();
    for (const r of b.runs) n.set(r.s, (n.get(r.s) ?? 0) + r.text.trim().length);
    const dom = [...n].sort((a, c) => c[1] - a[1])[0][0];
    const ats = b.runs.map((r) => r.at).filter((a) => a >= 0);
    blocks.push({
      id: b.id, kind: 'text', ...bx, lines, runs: b.runs, images: b.images, text, style: dom,
      styles: [...n.keys()], at: ats.length ? Math.min(...ats) : -1, atMax: ats.length ? Math.max(...ats) : -1,
      floating: b.info?.floating, info: b.info, chain: b.runs[0].chain,
    });
  }
  // Images not inside a text block, and every form control, are their own units.
  const imageUnits = [];
  for (const b of byBlock.values()) {
    for (const im of b.images) {
      const ctl = im.key.startsWith('ctl:');
      if (b.runs.length && !ctl) continue;
      imageUnits.push({ id: im.el, kind: ctl ? 'ctl' : 'img', x0: im.x, y0: im.y, x1: im.x + im.w, y1: im.y + im.h, img: im, at: im.at, floating: b.info?.floating, text: im.ax?.name ?? '', chain: im.chain });
    }
  }
  return { blocks, imageUnits };
}

// ---------- visual headings ----------
// A short standalone block in a more prominent style than body text, followed (below, same column)
// by content in body style, closer to that content than to what precedes it (proximity binds it).
export function visualHeadings(vis, scale, blocks, units) {
  const out = [];
  const body = scale.body;
  const st = (s) => vis.styles[s];
  const text = blocks.filter((b) => !b.floating);
  const all = units.filter((u) => !u.floating);
  for (const c of text) {
    if (!letters.test(c.text)) continue;
    // Every run of the block in one tier more prominent than body text.
    if (!c.runs.every((r) => prominence(st(r.s), body) === 1)) continue;
    if (!c.runs.every((r) => prominence(st(r.s), st(c.style)) === 0)) continue;
    // Next unit below in the same column, and the one above.
    const below = all.filter((u) => u !== c && u.y0 >= c.y1 && overlapX(u, c) > 0).sort((a, b) => a.y0 - b.y0);
    const above = all.filter((u) => u !== c && u.y1 <= c.y0 && overlapX(u, c) > 0).sort((a, b) => b.y1 - a.y1);
    const f = below.find((u) => u.kind === 'text');
    if (!f) continue;
    // Nothing else between the candidate and its content except images.
    if (below.some((u) => u.kind === 'text' && u !== f && u.y0 < f.y0)) continue;
    const fs = st(f.style);
    if (prominence(st(c.style), fs) !== 1) continue;
    // What follows is body text (or less), and longer than the candidate; or it is a marked-up
    // heading of a lower tier, so the one-line candidate is the heading above it.
    const subHeading = f.runs.every((r) => hasRole(r.chain, HEADING_ROLES)) && c.lines.length === 1;
    if (!subHeading) {
      // Body style: nearer to the page's body tier than to the candidate's, in size and in weight.
      const cs = st(c.style);
      const bodyLike = Math.abs(fs.size - body.size) < Math.abs(fs.size - cs.size) && Math.abs(fs.weight - body.weight) <= Math.abs(fs.weight - cs.weight);
      if (!bodyLike) continue;
      if (c.text.length >= f.text.length) continue;
    }
    const gapAfter = f.y0 - c.y1;
    const p = above[0];
    const gapBefore = p ? c.y0 - p.y1 : Infinity;
    if (gapAfter > gapBefore) continue;
    out.push({ block: c, next: f, prev: p ?? null, gapAfter, gapBefore, subHeading });
  }
  return out;
}

// ---------- visual lists ----------
// Lines stacked in one column, each starting with the same marker at the same x:
// a glyph (Unicode punctuation, symbol or private-use icon character), a counter
// that increases by one, an image of identical size, or a CSS marker.
const NUM = /^\s*\(?(\d+|[a-z]|[A-Z])([\p{P}])\s/u;
const GLYPH = /^\s*([\p{P}\p{S}\p{Co}])(?:\s|$)/u;
function markerOf(line, block, vis) {
  const first = line.items[0];
  const textItems = line.items.filter((i) => i.kind === 'text');
  if (!textItems.length) return null;
  const isFirstLine = block.lines[0] === line;
  if (first.kind === 'img') {
    const t = textItems[0];
    if (first.x1 > t.x0) return null;
    if (!letters.test(textItems.map((i) => i.run.text).join(''))) return null;
    return { key: `img:${Math.round(first.img.w)}x${Math.round(first.img.h)}`, x: first.x0, el: first.img.el, kind: 'image' };
  }
  // Text of the line from its first fragment on (a run may span several lines; use the run text only
  // when this fragment is the run's first).
  const r = first.run;
  if (r.lines[0][1] !== first.y0 || r.lines[0][0] !== first.x0) {
    // Fragment starts mid-run (a wrapped line): only a forced break could start a marker here.
    return null;
  }
  const lineText = textItems.map((i) => i.run.text).join('');
  if (isFirstLine && block.info?.pseudo && GLYPH.test(block.info.pseudo + ' ')) return { key: `css:${block.info.pseudo}`, x: block.x0, kind: 'css', rest: lineText };
  if (isFirstLine && block.info?.listStyle) return { key: `list-style:${block.info.listStyle}`, x: block.x0, kind: 'css', rest: lineText };
  let m = lineText.match(NUM);
  if (m && letters.test(lineText.slice(m[0].length))) {
    const v = /\d/.test(m[1]) ? Number(m[1]) : m[1].toLowerCase().charCodeAt(0) - 96;
    return { key: `num:${/\d/.test(m[1]) ? 'd' : m[1] === m[1].toLowerCase() ? 'a' : 'A'}${m[2]}`, value: v, x: first.x0, kind: 'number' };
  }
  m = lineText.match(GLYPH);
  if (m && letters.test(lineText.slice(m[0].length))) return { key: `glyph:${m[1]}`, x: first.x0, kind: 'glyph' };
  return null;
}

export function visualLists(vis, blocks) {
  const lines = [];
  for (const b of blocks) if (!b.floating) for (const l of b.lines) lines.push({ ...l, blockRef: b, marker: markerOf(l, b, vis) });
  lines.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const used = new Set();
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    if (!a.marker || used.has(a)) continue;
    const group = [a];
    let last = a;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (l.x1 <= last.marker.x || l.x0 >= last.x1) continue; // a different column
      if (l.marker && l.marker.key === a.marker.key && Math.abs(l.marker.x - a.marker.x) < 1 &&
        (a.marker.kind !== 'number' || l.marker.value === last.marker.value + 1)) {
        group.push(l); last = l; continue;
      }
      // Continuation of the current item: same block, or indented past the marker.
      if (l.block === last.block || l.x0 > a.marker.x + 0.5) continue;
      break;
    }
    if (group.length < 2) continue;
    for (const g of group) used.add(g);
    out.push({ lines: group, marker: a.marker });
  }
  return out;
}

// ---------- visual tables ----------
// Cells: single-line text units. Rows: cells whose vertical centres fall inside each other's extent
// (a unit spanning two or more rows is a spanning cell and left out). A grid is a run of adjacent
// rows of two or more cells in which every row lines up (centre inside the other's horizontal
// extent) with two or more columns already in the grid, never puts two cells in one column, and
// may leave columns empty or add new ones (row headers, empty cells).
export function visualTables(vis, units) {
  const cand = units.filter((u) => !u.floating && u.kind === 'text' && u.lines.length === 1).sort((a, b) => (a.y1 - a.y0) - (b.y1 - b.y0));
  const rows = [];
  for (const u of cand) {
    const cy = mid(u.y0, u.y1);
    const spanned = rows.filter((r) => mid(r.y0, r.y1) >= u.y0 && mid(r.y0, r.y1) <= u.y1);
    if (spanned.length > 1) continue;
    const row = rows.find((r) => cy >= r.y0 && cy <= r.y1 && r.cells.every((c) => mid(c.y0, c.y1) >= u.y0 && mid(c.y0, c.y1) <= u.y1));
    if (row) { row.cells.push(u); row.y0 = Math.min(row.y0, u.y0); row.y1 = Math.max(row.y1, u.y1); }
    else rows.push({ cells: [u], y0: u.y0, y1: u.y1 });
  }
  for (const r of rows) r.cells.sort((a, b) => a.x0 - b.x0);
  rows.sort((a, b) => a.y0 - b.y0);
  const out = [];
  let cur = null;
  const close = () => { if (cur && cur.rows.length >= 2) out.push({ rows: cur.rows, columns: cur.cols.length, cols: cur.cols }); cur = null; };
  for (const r of rows) {
    if (r.cells.length < 2) { close(); continue; }
    if (cur) {
      const hit = r.cells.map((c) => cur.cols.findIndex((k) => sameCol(c, k)));
      const used = hit.filter((h) => h >= 0);
      if (used.length >= 2 && new Set(used).size === used.length) {
        r.cells.forEach((c, i) => { if (hit[i] < 0) cur.cols.push({ x0: c.x0, x1: c.x1 }); });
        cur.rows.push(r);
        continue;
      }
      close();
    }
    cur = { rows: [r], cols: r.cells.map((c) => ({ x0: c.x0, x1: c.x1 })) };
  }
  close();
  return out;
}

// ---------- visual reading order ----------
// Local, unambiguous precedence only. Two units are adjacent in a column when each is the other's
// nearest neighbour (below / above) among units sharing horizontal extent, with each one's centre
// inside the other's extent; adjacent in a row likewise, side by side. Reading order is certain
// for column neighbours (top before bottom) and for row neighbours of the same structure (a series:
// left before right in LTR); unlike side-by-side neighbours (a title and a logo, main and sidebar)
// have no fixed order and are not compared.
const ITEM = new Set(['listitem', 'treeitem', 'menuitem', 'row', 'tab', 'option']);
const itemIds = (u) => (u.chain ?? []).filter((c) => ITEM.has(c.role)).map((c) => c.id);
const centreIn = (a, b, lo, hi) => { const c = mid(a[lo], a[hi]); return c >= b[lo] && c <= b[hi]; };
const sameCol = (a, b) => centreIn(a, b, 'x0', 'x1') || centreIn(b, a, 'x0', 'x1');
const sameRow = (a, b) => centreIn(a, b, 'y0', 'y1') || centreIn(b, a, 'y0', 'y1');

export function adjacency(units, rtl = false) {
  const below = new Map(), above = new Map(), right = new Map(), left = new Map();
  const nearest = (map, a, b, d) => { const cur = map.get(a); if (!cur || d < cur.d) map.set(a, { u: b, d }); };
  for (const a of units) for (const b of units) {
    if (a === b) continue;
    if (overlapX(a, b) > 0 && b.y0 >= a.y1) { nearest(below, a, b, b.y0 - a.y1); nearest(above, b, a, b.y0 - a.y1); }
    if (sameRow(a, b) && overlapX(a, b) <= 0) {
      const after = rtl ? b.x1 <= a.x0 : b.x0 >= a.x1;
      if (after) { const d = rtl ? a.x0 - b.x1 : b.x0 - a.x1; nearest(right, a, b, d); nearest(left, b, a, d); }
    }
  }
  const col = [], row = [];
  for (const [a, { u: b, d }] of below) if (above.get(b)?.u === a && sameCol(a, b)) col.push({ a, b, gap: d });
  for (const [a, { u: b, d }] of right) if (left.get(b)?.u === a) row.push({ a, b, gap: d });
  return { col, row, below, right, left };
}

// Reading-order comparison over adjacent pairs.
//   inversion: column neighbours, or row neighbours of the same structure, read by AT in reverse
//     (unless the later-read one is nested inside the other's list/menu/tree item or row);
//   interleaving: column neighbours of different structure (fields of one record) that are closer
//     to each other than to their row neighbours, read by AT with units from beside them in between.
export function compareOrder(units, signature, rtl = false, { inGrid = () => false, layout = null } = {}) {
  const read = units.filter((u) => u.at >= 0);
  const { col, row } = adjacency(read, rtl);
  const gapOf = (m, u) => m.get(u)?.d ?? Infinity;
  // b sits inside a list/menu/tree item or row that a is not part of, and AT has already started
  // reading that item before a: b is read as part of the item, not out of order.
  const itemsOf = new Map();
  for (const u of read) for (const id of itemIds(u)) (itemsOf.get(id) ?? itemsOf.set(id, []).get(id)).push(u);
  const partOfEarlierItem = (a, b) => {
    const ia = itemIds(a);
    return itemIds(b).some((id) => !ia.includes(id) && itemsOf.get(id).some((h) => h.at < a.at));
  };
  // b is a heading and a is read inside b's section (no other heading read between them): AT starts
  // the section at its heading, and content shown above the heading is still read within it.
  const isHeading = (u) => hasRole(u.chain, HEADING_ROLES);
  const headingAts = read.filter(isHeading).map((u) => u.at).sort((x, y) => x - y);
  const withinSection = (a, b) => isHeading(b) && !isHeading(a) && !headingAts.some((h) => h > b.at && h < a.at);
  let C = 0, D = 0;
  const inversions = [], interleavings = [];
  const pairs = [...col.map((p) => ({ ...p, dir: 'col' })), ...row.filter((p) => signature([p.a]) === signature([p.b])).map((p) => ({ ...p, dir: 'row' }))];
  for (const p of pairs) {
    // Sequence is a property of text (and the controls read with it); a picture's place next to
    // a caption or tag is not a reading sequence.
    if (p.a.kind === 'img' || p.b.kind === 'img') continue;
    if (p.a.at < p.b.at) C++;
    else if (partOfEarlierItem(p.a, p.b) || withinSection(p.a, p.b)) C++;
    else { D++; inversions.push(p); }
  }
  // Records: chains of column neighbours of different structure, bound by proximity, over all
  // layout units (pictures without a text alternative still bind a caption to its story visually).
  const lay = layout ?? read;
  const L = adjacency(lay, rtl);
  const aboveL = new Map();
  for (const [a, { u: b, d }] of L.below) { const cur = aboveL.get(b); if (!cur || d < cur.d) aboveL.set(b, { u: a, d }); }
  // Single linkage on gaps, smallest first: a pair joins one record when its gap is smaller than
  // the gaps separating it from anything beside it, and from what is above / below it unless that
  // neighbour has already joined the same record.
  const parent = new Map(lay.map((u) => [u, u]));
  const find = (u) => { while (parent.get(u) !== u) u = parent.get(u); return u; };
  for (const p of [...L.col].sort((x, y) => x.gap - y.gap)) {
    if (signature([p.a]) === signature([p.b])) continue; // same structure: two records, not one
    if (inGrid(p.a) || inGrid(p.b)) continue; // a table reads row by row
    const side = Math.min(gapOf(L.left, p.a), gapOf(L.right, p.a), gapOf(L.left, p.b), gapOf(L.right, p.b));
    const up = aboveL.get(p.a), down = L.below.get(p.b);
    const upGap = up && find(up.u) !== find(p.a) ? up.d : Infinity;
    const downGap = down && find(down.u) !== find(p.b) ? down.d : Infinity;
    if (p.gap < Math.min(side, upGap, downGap)) parent.set(find(p.b), find(p.a));
  }
  const recs = new Map();
  for (const u of lay) { const r = find(u); (recs.get(r) ?? recs.set(r, []).get(r)).push(u); }
  const records = [...recs.values()].filter((r) => r.length > 1).map((us) => {
    us.sort((a, b) => a.y0 - b.y0);
    return { units: us, sig: us.map((u) => signature([u])).join(' | '), ...box(us.map((u) => [u.x0, u.y0, u.x1 - u.x0, u.y1 - u.y0])) };
  });
  // Side-by-side records: records whose first units share a row and which don't overlap horizontally.
  // `alike`: all of identical structure (a series of the same kind of item).
  const rp = new Map(records.map((r) => [r, r]));
  const rfind = (r) => { while (rp.get(r) !== r) r = rp.get(r); return r; };
  for (const a of records) for (const b of records) {
    if (a !== b && sameRow(a.units[0], b.units[0]) && overlapX(a, b) <= 0) rp.set(rfind(b), rfind(a));
  }
  const sets = new Map();
  for (const r of records) (sets.get(rfind(r)) ?? sets.set(rfind(r), []).get(rfind(r))).push(r);
  for (const series of sets.values()) {
    if (series.length < 2) continue;
    series.sort((a, b) => (rtl ? b.x1 - a.x1 : a.x0 - b.x0));
    const owner = new Map(series.flatMap((r, i) => r.units.map((u) => [u, i])));
    const out = [];
    for (const [i, r] of series.entries()) {
      // Sequence is a property of text: the record's text parts, and text read between them.
      const ats = r.units.filter((u) => u.at >= 0 && u.kind === 'text').map((u) => u.at);
      if (ats.length < 2) continue;
      const lo = Math.min(...ats), hi = Math.max(...ats);
      const between = read.filter((u) => u.kind === 'text' && u.at > lo && u.at < hi && owner.has(u) && owner.get(u) !== i);
      if (between.length) out.push({ record: r, between });
    }
    if (out.length) interleavings.push({ series, interleaved: out, alike: series.every((r) => r.sig === series[0].sig) });
  }
  return { tau: C + D ? (C - D) / (C + D) : 1, pairs: C + D, concordant: C, discordant: D, inversions, interleavings };
}

export { box, overlapX, overlapY, roles, hasRole, letters, HEADING_ROLES, LIST_ROLES, TABLE_ROLES, INTERACTIVE };
