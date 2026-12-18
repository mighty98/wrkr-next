#!/usr/bin/env node
// Component coverage from a run (run.mjs): one row per component.
//   node engine/components/report.mjs DIR/components.json [MORE/components.json ...] [--md]
// -> DIR/coverage.json (the first run's folder), and with --md the table as Markdown on stdout.
// Several runs of one app (another viewport, signed out) count as one: their
// routes are added, those of a run at another viewport labelled with its width.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RISKS, ENDPOINT_RISKS } from './risks.js';

export function combine(runs) {
  const [first] = runs;
  const w = (r) => r.viewport?.width;
  return {
    ...first,
    routes: runs.flatMap((r) => r.routes.map((R) => (w(r) === w(first) ? R : { ...R, route: `${R.route} @${w(r)}px` }))),
    sourceInventory: first.sourceInventory ?? runs.find((r) => r.sourceInventory)?.sourceInventory,
    notRun: runs.flatMap((r) => (r.notRun ?? []).map((route) => (w(r) === w(first) ? route : `${route} @${w(r)}px`))),
  };
}

export function coverage(run) {
  const C = new Map();
  const get = (key) => C.get(key) ?? C.set(key, {
    key, file: null, routes: new Set(), instances: 0, items: 0, fields: new Set(),
    applicable: new Map(), tried: new Map(), gone: new Set(), controls: new Map(), findings: new Map(),
  }).get(key);
  const owned = (k) => k && !k.startsWith('lib:') && !k.startsWith('unattributed') && k !== 'page';
  const variance = [];
  for (const R of run.routes) {
    if (!R.instances) continue;
    for (const [k, n] of Object.entries(R.instances)) {
      if (!owned(k)) continue;
      const c = get(k);
      c.routes.add(R.route);
      c.instances = Math.max(c.instances, n);
      c.file ??= R.files?.[k]?.file ?? k.split('#')[0];
    }
    for (const u of R.uses ?? []) if (owned(u.cmp)) get(u.cmp).fields.add(`${u.endpoint} ${u.path} (${u.use})`);
    for (const p of R.pairs ?? []) if (owned(p.cmp)) get(p.cmp).applicable.set(`${p.risk}|${p.field}`, p);
    // A finding comes from a risky value when its rule never fired in that
    // component in the base or control render (conservative: a markup shape
    // also changes when a value only removes an attribute).
    const baseGroups = new Set(R.renders.filter((r) => r.risk === 'base' || r.risk === 'control').flatMap((r) => r.findings).map((f) => `${f.cmp}|${f.rule}`));
    // A field risk changes the components it was applied to; a finding elsewhere
    // that was not in the base render is variance between renders, counted apart.
    const appliedTo = new Set((R.pairs ?? []).map((p) => `${p.risk}|${p.cmp}`));
    for (const r of R.renders) {
      for (const t of r.tried ?? []) {
        const [cmp, ...field] = t.split('|');
        if (owned(cmp)) get(cmp).tried.set(`${r.risk}|${field.join('|')}`, R.route);
      }
      for (const g of r.gone ?? []) if (owned(g)) get(g).gone.add(r.risk);
      for (const f of r.findings) {
        if (!owned(f.cmp)) continue;
        // (One defect per component, rule and markup shape: the same defect with other text is not another.)
        const id = f.group ?? `${f.rule}|${f.field}`;
        const c = get(f.cmp);
        if (c.findings.has(id)) { const prev = c.findings.get(id); prev.site ??= f.site ?? null; continue; }
        const isNew = r.risk !== 'base' && r.risk !== 'control' && !baseGroups.has(`${f.cmp}|${f.rule}`);
        if (isNew && !RISKS[r.risk]?.endpoint && !appliedTo.has(`${r.risk}|${f.cmp}`)) { if (!variance.some((v) => v.id === `${f.cmp}|${id}`)) variance.push({ id: `${f.cmp}|${id}`, cmp: f.cmp, risk: r.risk, rule: f.rule, route: R.route }); continue; }
        c.findings.set(id, { rule: f.rule, kind: f.kind, sc: f.sc, risk: isNew ? r.risk : null, route: R.route, source: f.source ?? null, site: f.site ?? null, detail: f.detail ?? null });
      }
    }
    for (const x of R.controls ?? []) {
      if (!owned(x.cmp) || x.otherPage) continue;
      // (Kinds are per route: item group ids are numbered per page.)
      const id = x.kind ? `${R.route}|${x.kind}` : `${x.action}|${x.text}|${x.depth}`;
      const c = get(x.cmp);
      const prev = c.controls.get(id);
      if (!prev || prev.result === 'not acted') c.controls.set(id, x);
    }
  }
  // Repeated items: structural groups owned by the component (largest on any route).
  for (const R of run.routes) {
    const byCmp = {};
    for (const g of R.structural ?? []) {
      const k = R.cmpKeys?.[g.cmp] ?? null;
      if (k) byCmp[k] = Math.max(byCmp[k] ?? 0, g.n);
    }
    for (const [k, n] of Object.entries(byCmp)) if (C.has(k)) C.get(k).items = Math.max(C.get(k).items, n);
  }
  const rows = [...C.values()].map((c) => {
    const app = [...c.applicable.keys()];
    const field = app.filter((k) => !ENDPOINT_RISKS.includes(k.split('|')[0]));
    const data = app.filter((k) => ENDPOINT_RISKS.includes(k.split('|')[0]));
    const controls = [...c.controls.values()];
    const findings = [...c.findings.values()];
    const row = {
      component: c.key, file: c.file, routes: [...c.routes], instances: c.instances,
      fields: [...c.fields].sort(),
      risky: { tried: field.filter((k) => c.tried.has(k)).length, applicable: field.length, byRisk: Object.fromEntries(Object.keys(RISKS).map((r) => [r, [field.concat(data).filter((k) => k.startsWith(`${r}|`) && c.tried.has(k)).length, field.concat(data).filter((k) => k.startsWith(`${r}|`)).length]]).filter(([, [, a]]) => a)) },
      dataStates: { tried: data.filter((k) => c.tried.has(k)).length, applicable: data.length },
      interactions: { acted: controls.filter((x) => x.result !== 'not acted').length, found: controls.length },
      gone: [...c.gone],
      findings: { total: findings.length, fail: findings.filter((f) => f.kind === 'fail').length, fromRiskyValues: findings.filter((f) => f.risk).length, mapped: findings.filter((f) => f.source?.status === 'mapped').length, ambiguous: findings.filter((f) => f.source?.status === 'ambiguous').length, inOwnerFile: findings.filter((f) => f.source?.status === 'mapped' && f.source.rel === c.file).length,
        // site.js: the line of the owner's JSX that wrote the element; else only the component's declaration.
        line: findings.filter((f) => f.site?.how === 'jsx' && !f.site.candidates).length, lineAmbiguous: findings.filter((f) => f.site?.candidates).length, componentOnly: findings.filter((f) => f.site?.how === 'component').length,
        list: findings },
    };
    row.covered = row.risky.tried === row.risky.applicable && row.dataStates.tried === row.dataStates.applicable && row.interactions.acted === row.interactions.found;
    return row;
  }).sort((a, b) => a.component.localeCompare(b.component));
  // Reached: rendered on a route. A component that renders only other components
  // (GridList -> LoadedGridList, PendingReviews -> CardWithIcon with its list as
  // children) owns no element, so it has no row, but its fibers were on the page
  // (R.files: every app component in the elements' fiber chains).
  const owning = new Set(rows.map((r) => r.component));
  const reached = new Set([...owning, ...run.routes.flatMap((R) => Object.keys(R.files ?? {}))]);
  const inventory = run.sourceInventory ?? [];
  const sum = (f) => rows.reduce((n, r) => n + f(r), 0);
  return {
    app: run.app, routes: run.routes.map((R) => ({ route: R.route, seconds: R.seconds, error: R.error ?? null, narrowed: R.narrowed ?? [] })),
    totals: {
      components: rows.length, covered: rows.filter((r) => r.covered).length,
      risky: [sum((r) => r.risky.tried), sum((r) => r.risky.applicable)],
      dataStates: [sum((r) => r.dataStates.tried), sum((r) => r.dataStates.applicable)],
      interactions: [sum((r) => r.interactions.acted), sum((r) => r.interactions.found)],
      findings: sum((r) => r.findings.total), fromRiskyValues: sum((r) => r.findings.fromRiskyValues),
      sourceLines: { exact: sum((r) => r.findings.line), ambiguous: sum((r) => r.findings.lineAmbiguous), componentOnly: sum((r) => r.findings.componentOnly), none: sum((r) => r.findings.total - r.findings.line - r.findings.lineAmbiguous - r.findings.componentOnly) },
      // One line, many instances: finding instances (every render, every instance) per source line and rule.
      lineGroups: lineGroups(run),
      sourceComponents: inventory.length, sourceReached: inventory.filter((c) => reached.has(c.key)).length, sourceOwning: inventory.filter((c) => owning.has(c.key)).length,
      structuralComponents: new Set(run.routes.flatMap((R) => (R.structural ?? []).map((g) => g.key))).size,
      varianceFindings: variance.length,
      pageFindings: run.routes.flatMap((R) => R.renders ?? []).flatMap((r) => r.findings).filter((f) => f.cmp === 'page').length,
      libraryFindings: run.routes.flatMap((R) => R.renders ?? []).flatMap((r) => r.findings).filter((f) => f.cmp?.startsWith('lib:')).length,
      unattributedFindings: run.routes.flatMap((R) => R.renders ?? []).flatMap((r) => r.findings).filter((f) => f.cmp?.startsWith('unattributed')).length,
      findingInstances: run.routes.flatMap((R) => R.renders ?? []).flatMap((r) => r.findings).length,
    },
    rows,
    variance,
    notReached: inventory.filter((c) => !reached.has(c.key)).map((c) => c.key),
    // Routes a run's deadline left (run.mjs --deadline).
    notRun: run.notRun ?? [],
  };
}

function lineGroups(run) {
  const g = new Map();
  for (const f of run.routes.flatMap((R) => R.renders ?? []).flatMap((r) => r.findings)) {
    if (f.site?.how !== 'jsx' || f.site.candidates) continue;
    const k = `${f.site.file}:${f.site.line}|${f.rule}`;
    g.set(k, (g.get(k) ?? 0) + 1);
  }
  const n = [...g.values()];
  return { lines: g.size, instances: n.reduce((a, b) => a + b, 0), top: [...g].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, v]) => ({ at: k, instances: v })) };
}

export function markdown(cov) {
  const frac = ([a, b]) => `${a}/${b}`;
  const lines = [
    '| component | instances (most on a route) | routes | risky values tried / applicable | data states | interactions acted / found | findings (from risky values) | source line: exact / ambiguous / component only | covered |',
    '|---|---|---|---|---|---|---|---|---|',
  ];
  for (const r of cov.rows) {
    lines.push(`| \`${r.component.replace(/^src\//, '')}\` | ${r.instances} | ${r.routes.length} | ${r.risky.tried}/${r.risky.applicable} | ${r.dataStates.tried}/${r.dataStates.applicable} | ${r.interactions.acted}/${r.interactions.found} | ${r.findings.total} (${r.findings.fromRiskyValues}) | ${r.findings.line} / ${r.findings.lineAmbiguous} / ${r.findings.componentOnly} | ${r.covered ? 'yes' : 'no'} |`);
  }
  const t = cov.totals;
  lines.push(`| **all ${t.components}** | | | **${frac(t.risky)}** | **${frac(t.dataStates)}** | **${frac(t.interactions)}** | **${t.findings} (${t.fromRiskyValues})** | **${t.sourceLines.exact} / ${t.sourceLines.ambiguous} / ${t.sourceLines.componentOnly}** | **${t.covered}/${t.components}** |`);
  return lines.join('\n');
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/').replace(/^\//, '')}`) {
  const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const file = files[0];
  const cov = coverage(combine(files.map((f) => JSON.parse(readFileSync(f, 'utf8')))));
  writeFileSync(join(dirname(file), 'coverage.json'), JSON.stringify(cov, null, 1));
  if (process.argv.includes('--md')) console.log(markdown(cov));
  else console.log(JSON.stringify(cov.totals, null, 1));
}
