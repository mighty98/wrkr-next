// Visual vs semantic structure (WCAG 1.3.1 Info and Relationships, 1.3.2 Meaningful Sequence).
//
//   import { visualStructure } from './engine/visual/index.js';
//   const { findings, metrics } = await visualStructure(page, { evidenceDir });
//
// Measures what a sighted user sees (collect.js: text runs, styles, line boxes, images; analyze.js:
// the page's own type scale, visual headings, lists, grids, reading order) and what assistive
// technology gets (ax.js: Chromium's accessibility tree), and reports the gaps:
//   visual-heading-not-marked   text that looks like a heading, no heading semantics       1.3.1
//   visual-list-not-marked      lines that look like a list, no list semantics            1.3.1
//   visual-table-not-marked     a grid of text cells, no table semantics                  1.3.1
//   table-header-not-marked     a table whose first row/column is styled as headers,
//                               without header cells                                      1.3.1
//   reading-order-mismatch      AT order inverts or interleaves the visual order          1.3.2
//   heading-looks-like-body     a semantic heading rendered as body text                  1.3.1 (review)
// Each finding: { rule, kind, claim, sc, el, els, message, evidence }; `el`/`els` are indexes into
// window.__wrkrVisual (the page's elements) until cleanup() runs.
import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collect, cleanup } from './collect.js';
import { axJoin } from './ax.js';
import {
  typeScale, buildBlocks, visualHeadings, visualLists, visualTables, compareOrder, prominence,
  hasRole, roles, HEADING_ROLES, LIST_ROLES, TABLE_ROLES, INTERACTIVE,
} from './analyze.js';
import { capture } from './evidence.js';

// Which rules may report fail: generated from measured real-site precision (RESULTS.md); a rule
// not listed reports review, keeping its raw verdict in `claim`.
const POLICY_FILE = new URL('./policy.json', import.meta.url);
const POLICY = existsSync(POLICY_FILE) ? JSON.parse(readFileSync(POLICY_FILE, 'utf8')) : { rules: {} };

// Roles that already convey the relationship a visual heading would (a label of a table/row,
// a term, a caption, a form label, a menu or tab) or make the text a control.
const HEADING_LIKE = new Set(['columnheader', 'rowheader', 'DescriptionListTerm', 'term', 'caption', 'LabelText', 'legend',
  'Legend', 'figcaption', 'Figcaption', 'tab', 'menuitem', 'option', 'ListMarker']);

const styleText = (st) => `${st.size}px/${st.weight}${st.italic ? ' italic' : ''}${st.upper ? ' uppercase' : ''} ${st.family}`;
const mid = (a, b) => (a + b) / 2;
const short = (t, n = 80) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
const boxOf = (u) => ({ x: Math.round(u.x0), y: Math.round(u.y0), w: Math.round(u.x1 - u.x0), h: Math.round(u.y1 - u.y0) });
const axSummary = (chain) => (chain ?? []).filter((c) => !['RootWebArea', 'generic', 'none', 'paragraph', 'StaticText', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell', 'Section', 'group'].includes(c.role))
  .map((c) => c.role + (c.level ? c.level : '')).join(' > ') || '(no structural role)';

export async function visualStructure(page, { evidenceDir = null, signature = 'style' } = {}) {
  const t0 = Date.now();
  const vis = await page.evaluate(collect);
  const tCollect = Date.now() - t0;
  await axJoin(page, vis);
  const tAx = Date.now() - t0 - tCollect;

  const scale = typeScale(vis);
  const body = scale.body;
  const st = (s) => vis.styles[s];
  const { blocks, imageUnits } = buildBlocks(vis);
  const units = [...blocks, ...imageUnits];
  const findings = [];
  const add = (f) => {
    const allowed = POLICY.rules[f.rule]?.fail === true;
    findings.push({ ...f, claim: f.kind, kind: f.kind === 'fail' && !allowed ? 'review' : f.kind });
  };
  const bodyStyle = { size: body.size, weight: body.weight, lineHeight: body.lineHeight };

  // 1. Visual headings without heading semantics.
  const labelNames = new Set(vis.labelNames ?? []);
  for (const h of visualHeadings(vis, scale, blocks, units)) {
    const c = h.block;
    const chains = c.runs.map((r) => r.chain);
    if (c.runs.some((r) => r.at < 0)) continue; // not exposed to AT at all: a different problem
    if (chains.some((ch) => hasRole(ch, HEADING_ROLES))) continue;
    if (chains.some((ch) => hasRole(ch, INTERACTIVE) || hasRole(ch, HEADING_LIKE))) continue;
    if (labelNames.has(c.text)) continue; // names a group/region/table: AT gets it as that label
    const cs = st(c.style), fs = st(h.next.style);
    add({
      rule: 'visual-heading-not-marked', kind: 'fail', sc: ['1.3.1'], el: c.id, els: [c.id],
      marks: [{ el: c.id, label: 'looks like heading', color: '#e0007a' }, { el: h.next.id, label: 'content below', color: '#0077cc' }],
      message: `"${short(c.text)}" is styled as a heading (${styleText(cs)}; body text ${body.size}px/${body.weight}) and labels the content below it, but has no heading role (${axSummary(chains[0])}).`,
      evidence: {
        text: c.text, style: cs, bodyStyle, nextStyle: fs, nextText: short(h.next.text, 120),
        gapAfter: Math.round(h.gapAfter), gapBefore: h.gapBefore === Infinity ? null : Math.round(h.gapBefore),
        ax: axSummary(chains[0]), box: boxOf(c), next: boxOf(h.next),
      },
    });
  }

  // 2. Visual lists without list semantics.
  for (const l of visualLists(vis, blocks)) {
    const chains = l.lines.map((ln) => ln.items.find((i) => i.kind === 'text').run.chain);
    if (chains.some((ch) => hasRole(ch, LIST_ROLES) || (ch ?? []).some((c) => c.role === 'row'))) continue;
    if (chains.every((ch) => ch === null)) continue;
    const ids = [...new Set(l.lines.map((ln) => ln.block))];
    const bx = { x0: Math.min(...l.lines.map((x) => x.x0)), y0: Math.min(...l.lines.map((x) => x.y0)), x1: Math.max(...l.lines.map((x) => x.x1)), y1: Math.max(...l.lines.map((x) => x.y1)) };
    add({
      rule: 'visual-list-not-marked', kind: 'fail', sc: ['1.3.1'], el: ids[0], els: ids,
      message: `${l.lines.length} lines start with the same ${l.marker.kind} marker (${l.marker.key}) at the same x, but are not exposed as a list (${axSummary(chains[0])}).`,
      evidence: { marker: l.marker.key, markerKind: l.marker.kind, items: l.lines.map((ln) => short(ln.items.filter((i) => i.kind === 'text').map((i) => i.run.text).join('').trim(), 60)), ax: chains.map(axSummary), box: boxOf(bx) },
    });
  }

  // 3. Visual tables without table semantics, and header rows/columns without header cells.
  const grids = visualTables(vis, blocks);
  for (const g of grids) {
    const cells = g.rows.flatMap((r) => r.cells);
    const chains = cells.map((c) => c.chain);
    const bx = { x0: Math.min(...cells.map((c) => c.x0)), y0: Math.min(...cells.map((c) => c.y0)), x1: Math.max(...cells.map((c) => c.x1)), y1: Math.max(...cells.map((c) => c.y1)) };
    const ids = cells.map((c) => c.id);
    const inTable = chains.every((ch) => hasRole(ch, TABLE_ROLES));
    const interactive = cells.some((c) => c.runs.every((r) => hasRole(r.chain, INTERACTIVE)));
    const listed = chains.some((ch) => hasRole(ch, LIST_ROLES));
    // A form laid out in columns: its text labels controls (Chromium role LabelText).
    if (chains.some((ch) => (ch ?? []).some((c) => c.role === 'LabelText'))) continue;
    // Header row / column: styled more prominently than every other cell of the grid.
    const leftCol = g.cols.reduce((m, k) => (k.x0 < m.x0 ? k : m), g.cols[0]);
    const colCells = cells.filter((c) => (mid(c.x0, c.x1) >= leftCol.x0 && mid(c.x0, c.x1) <= leftCol.x1) || (mid(leftCol.x0, leftCol.x1) >= c.x0 && mid(leftCol.x0, leftCol.x1) <= c.x1));
    const above = (hs, rest) => hs.length > 0 && rest.length > 0 && hs.every((h) => rest.every((c) => prominence(st(h.style), st(c.style)) === 1));
    const headRowCells = g.rows[0].cells;
    const headRow = above(headRowCells, cells.filter((c) => !headRowCells.includes(c) && !colCells.includes(c)));
    const headColCells = colCells.filter((c) => !headRowCells.includes(c));
    const headCol = headColCells.length > 1 && above(headColCells, cells.filter((c) => !headRowCells.includes(c) && !colCells.includes(c)));
    // A table repeats rows: at least two rows below any header row must be styled alike column by
    // column (same tier in every column they share, two or more shared columns).
    const colOf = (c) => g.cols.findIndex((k) => (mid(c.x0, c.x1) >= k.x0 && mid(c.x0, c.x1) <= k.x1) || (mid(k.x0, k.x1) >= c.x0 && mid(k.x0, k.x1) <= c.x1));
    const rowSig = (r) => new Map(r.cells.map((c) => [colOf(c), `${st(c.style).size}/${st(c.style).weight}`]));
    const bodyRows = (headRow ? g.rows.slice(1) : g.rows).map(rowSig);
    const alikeRows = (a, b) => { const shared = [...a.keys()].filter((k) => b.has(k)); return shared.length >= 2 && shared.every((k) => a.get(k) === b.get(k)); };
    // ...or a header row styled above every other cell, over the data rows.
    if (!headRow && !bodyRows.some((a, i) => bodyRows.some((b, j) => j > i && alikeRows(a, b)))) continue;
    const grid = `${g.rows.length} rows x ${g.columns} columns`;
    if (!inTable && !interactive && !listed && chains.every((ch) => !hasRole(ch, TABLE_ROLES))) {
      add({
        rule: 'visual-table-not-marked', kind: 'fail', sc: ['1.3.1'], el: ids[0], els: ids,
        message: `Text is laid out as a grid (${grid}: single-line cells in rows that line up on shared columns) but has no table semantics (${axSummary(chains[0])}).`,
        evidence: { grid, rows: g.rows.map((r) => r.cells.map((c) => short(c.text, 30))), headerRow: headRow, headerColumn: headCol, ax: axSummary(chains[0]), box: boxOf(bx) },
      });
    }
    const headCells = [...(headRow ? headRowCells : []), ...(headCol ? headColCells : [])];
    if (headCells.length && !interactive) {
      const marked = headCells.filter((c) => c.runs.some((r) => (r.chain ?? []).some((x) => x.role === 'columnheader' || x.role === 'rowheader')));
      if (!marked.length) {
        const body = cells.find((c) => !headCells.includes(c));
        add({
          rule: 'table-header-not-marked', kind: 'fail', sc: ['1.3.1'], el: headCells[0].id, els: headCells.map((c) => c.id),
          message: `The ${[headRow && 'first row', headCol && 'first column'].filter(Boolean).join(' and ')} of a ${grid} grid ${inTable ? '(a table) ' : ''}is styled as headers (${styleText(st(headCells[0].style))} vs ${styleText(st(body.style))}) but has no header cells (${axSummary(headCells[0].chain)}).`,
          evidence: { grid, header: [headRow && 'row', headCol && 'column'].filter(Boolean), headers: headCells.map((c) => short(c.text, 30)), ax: axSummary(headCells[0].chain), inTable, box: boxOf(bx) },
        });
      }
    }
  }

  // 4. Reading order: visual (XY-cut) vs AT.
  const tierKey = (s) => `${st(s).size}/${st(s).weight}`;
  const sig = (us) => {
    const toks = [...us].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0)
      .map((u) => (u.kind === 'text' ? `t${tierKey(u.style)}` : `${u.kind}${Math.round(u.x1 - u.x0)}x${Math.round(u.y1 - u.y0)}`));
    return toks.filter((t, i) => t !== toks[i - 1]).join(' ');
  };
  // Reading content: text, form controls, and images AT can read (named, not ignored). Decorative
  // images (spacers, borders, CSS backgrounds without a name) are not read and don't shape the order.
  const orderUnits = units.filter((u) => !u.floating && (u.kind !== 'img' || (u.img.ax && !u.img.ax.ignored && u.img.ax.name)));
  const rtl = (vis.blocks[0]?.dir ?? 'ltr') === 'rtl';
  const gridOf = new Set(grids.flatMap((g) => g.rows.flatMap((r) => r.cells)));
  // Layout units: reading content plus pictures at least one body line in size (a picture without a
  // text alternative still groups what is around it).
  const layoutUnits = units.filter((u) => !u.floating && (u.kind !== 'img' || orderUnits.includes(u) || Math.min(u.x1 - u.x0, u.y1 - u.y0) >= body.lineHeight));
  const order = compareOrder(orderUnits, sig, rtl, { inGrid: (u) => gridOf.has(u) || hasRole(u.chain, TABLE_ROLES), layout: layoutUnits });
  // Group related pairs (sharing a unit) into one finding each.
  const components = (pairs, unitsOf) => {
    const parent = new Map();
    const find = (u) => { while (parent.get(u) !== u) u = parent.get(u); return u; };
    for (const p of pairs) for (const u of unitsOf(p)) if (!parent.has(u)) parent.set(u, u);
    for (const p of pairs) { const us = unitsOf(p); for (const u of us.slice(1)) parent.set(find(u), find(us[0])); }
    const groups = new Map();
    for (const p of pairs) { const r = find(unitsOf(p)[0]); (groups.get(r) ?? groups.set(r, []).get(r)).push(p); }
    return [...groups.values()];
  };
  const unitBox = (us) => boxOf({ x0: Math.min(...us.map((u) => u.x0)), y0: Math.min(...us.map((u) => u.y0)), x1: Math.max(...us.map((u) => u.x1)), y1: Math.max(...us.map((u) => u.y1)) });
  const desc = (u) => ({ text: short(u.text || `(${u.kind})`, 60), at: u.at, box: boxOf(u), ax: axSummary(u.chain) });
  for (const g of components(order.inversions, (p) => [p.a, p.b])) {
    const us = [...new Set(g.flatMap((p) => [p.a, p.b]))];
    const rows = g.filter((p) => p.dir === 'row').length;
    add({
      rule: 'reading-order-inversion', kind: 'fail', sc: ['1.3.2'], el: us[0].id, els: us.map((u) => u.id),
      marks: us.map((u) => ({ el: u.id, label: `AT #${u.at}`, color: g.some((p) => p.a === u) ? '#e0007a' : '#0077cc' })),
      message: `AT reads ${g.length} pair${g.length > 1 ? 's' : ''} of adjacent content in reverse of the visual order (${g.length - rows} top-before-bottom in a column, ${rows} left-to-right in a series of alike items): ${g.slice(0, 3).map((p) => `"${short(p.a.text || p.a.kind, 30)}" is ${p.dir === 'col' ? 'above' : 'before'} "${short(p.b.text || p.b.kind, 30)}" but read after it`).join('; ')}.`,
      evidence: {
        pairs: g.map((p) => ({ dir: p.dir, visualFirst: desc(p.a), visualSecond: desc(p.b), gap: Math.round(p.gap) })),
        box: unitBox(us), tauPage: order.tau,
      },
    });
  }
  for (const { series, interleaved, alike } of order.interleavings) {
    const us = series.flatMap((r) => r.units);
    const readable = us.filter((u) => u.at >= 0);
    add({
      rule: 'reading-order-interleaved', kind: 'fail', sc: ['1.3.2'], el: readable[0].id, els: readable.map((u) => u.id),
      marks: series.flatMap((r, i) => r.units.map((u) => ({ el: u.id, label: `group ${i + 1}${u.at >= 0 ? ` · AT #${u.at}` : ''}`, color: i % 2 ? '#0077cc' : '#e0007a' }))),
      message: `${series.length} side-by-side groups${alike ? ` of the same structure (${short(series[0].sig, 60)})` : ''} (each group's parts closer to each other than to anything around them) are read by AT across the groups instead of group by group: ${interleaved.slice(0, 2).map((x) => `between the parts of "${short(x.record.units.find((u) => u.at >= 0).text, 30)}" AT reads "${short(x.between[0].text || x.between[0].kind, 30)}"`).join('; ')}.`,
      evidence: {
        alike, groups: series.map((r) => ({ box: boxOf(r), parts: r.units.map(desc) })),
        interleaved: interleaved.map((x) => ({ group: desc(x.record.units.find((u) => u.at >= 0)), readBetween: x.between.map(desc) })),
        box: unitBox(us), tauPage: order.tau,
      },
    });
  }

  // 5. Semantic headings rendered as body text (review: a heading may be deliberately plain).
  const headingRuns = new Map();
  for (const r of vis.runs) {
    const h = (r.chain ?? []).find((c) => c.role === 'heading');
    if (h) { const a = headingRuns.get(h.id) ?? { h, runs: [] }; a.runs.push(r); headingRuns.set(h.id, a); }
  }
  for (const { h, runs } of body.source === 'running' ? headingRuns.values() : []) {
    if (!runs.every((r) => { const p = prominence(st(r.s), body); return p !== null && p <= 0; })) continue;
    const b = blocks.find((x) => x.id === runs[0].blk);
    add({
      rule: 'heading-looks-like-body', kind: 'review', sc: ['1.3.1'], el: runs[0].el, els: [runs[0].el],
      message: `Heading level ${h.level ?? '?'} "${short(h.name)}" is rendered no more prominently than body text (${styleText(st(runs[0].s))}; body ${body.size}px/${body.weight}).`,
      evidence: { text: h.name, level: h.level, style: st(runs[0].s), bodyStyle, box: b ? boxOf(b) : null },
    });
  }

  const tAnalyze = Date.now() - t0 - tCollect - tAx;
  if (evidenceDir) await capture(page, findings, evidenceDir).catch((e) => { for (const f of findings) f.evidenceError = String(e.message ?? e); });
  const metrics = {
    ms: { collect: tCollect, ax: tAx, analyze: tAnalyze, total: Date.now() - t0 },
    runs: vis.runs.length, images: vis.images.length, blocks: blocks.length, axNodes: vis.axNodes,
    notExposed: vis.runs.filter((r) => r.at < 0).length,
    scale, order: { tau: order.tau, pairs: order.pairs, discordant: order.discordant, interleaved: order.interleavings.length },
  };
  return { findings, metrics, vis };
}

export { cleanup };
