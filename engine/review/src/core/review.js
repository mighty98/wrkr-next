// Review: the reading of a change (engine/reading), shown to people.
//   1. diff and code graph, no model: what changed, who it reaches, what is certainly wrong
//   2. the reading: every part, the whole, and each suspicion settled
//   3. what breaks goes on its line; of what is less important only the number is told, unless it is asked for
import crypto from 'node:crypto';
import { WIDE, parseDiff, visibleLines, addedLines } from '../source/diff.js';
import { diffText, mergeBase, revParse, commitBodies, commitSubjects, EMPTY_TREE } from '../source/git.js';
import { hide } from '../../../secrets/index.js';
import { Repo } from '../source/repo.js';
import { analyzeChange } from '../graph/analyze.js';
import { analyzeEarly } from '../graph/early.js';
import { minutes } from '../../../graph/whole.mjs';
import { onlyFirst, tellFinding } from '../../../first.js';
import { relevantLearnings, learningsUnitText, dismissedBy } from '../check/learnings.js';
import { Ledger, DEFAULT_MODELS, hasAI, agentMode, aiSource, setAgentCwd } from '../model/llm.js';
import { matchesAny } from '../config/config.js';
import { undecidedCount } from '../report/undecided.js';
import { aboutChange, partsOf } from '../../../reading/parts.js';
import { readChange, tell } from '../../../reading/index.js';

export const SCHEMA_VERSION = 'wrkr-review/1';
export const VERSION = '0.1.0';
const SEV = { critical: 4, high: 3, medium: 2, low: 1 };
const SHOWN = ['breaks', 'less'];
/** How much a person sees: what breaks, or the less important things as well. */
export const SHOW = ['brief', 'all'];

/** Findings that need no model: how each is told. */
const PROVEN = {
  'missing-import': { title: (x) => (/\.py$/.test(x.file) ? `Import of \`${x.symbol}\` will fail` : `\`${x.symbol}\` is not exported where it is taken from`), scenario: (x) => (/\.py$/.test(x.file) ? 'Loading this file raises ImportError.' : 'Type checking reports it. Depending on the bundler the build fails or only warns, and whoever uses the name gets nothing.') },
  'dangling-reference': { title: (x) => `\`${x.symbol}\` is removed but still used`, scenario: 'The places that still use it fail: at the import, at that line, or when it is built.' },
  'missing-file': { title: (x) => `\`${x.symbol}\` is gone but still imported`, scenario: 'The files that import it cannot be loaded: the build fails, or the program ends at that line.' },
  'wrong-call': { title: (x) => `\`${x.symbol}\` is called with the wrong arguments`, scenario: 'The build fails, or the call raises an error the first time this line runs.' },
  'missing-method': { title: (x) => `\`${x.symbol}\` does not exist where it is called`, scenario: 'The build fails, or the call raises an error the first time this line runs.' },
  'other-side': { title: (x) => x.title, scenario: (x) => x.scenario },
  'written-twice': { title: (x) => `\`${x.symbol}\` is defined twice; only the second counts`, scenario: 'Callers written for the first definition get the second, with other arguments or other behaviour.' },
};

/** Found, and not decided (report/undecided.js): what was found with its places, and what is not seen. */
const openly = (x) => ({ title: x.detail.replace(/\.$/, ''), why: x.why, file: x.file, ...(x.line ? { line: x.line } : {}) });

/** The first part of a first review, told line by line. */
async function tellEarly(repo, files, first, say) {
  say(`${first.running ? 'The first look at this project is on its way' : 'First look at this project'}: ${minutes(first.seconds)}, once. What your change reaches comes first.`);
  const { facts, later } = await analyzeEarly(repo, files).catch(() => ({ facts: [], later: [] }));
  for (const x of facts) tellFinding(say, { file: x.file, line: x.line, title: PROVEN[x.kind].title(x), detail: x.detail });
  const wait = later.length ? ` Who uses ${later.slice(0, 3).map((n) => `\`${n}\``).join(', ')}${later.length > 3 ? ` and ${later.length - 3} more` : ''} is known then: too many files write ${later.length === 1 ? 'that name' : 'those names'}.` : '';
  say(`${onlyFirst('the whole project has been looked at', { none: !facts.length })}${wait}`);
  return { facts };
}
const sameFact = (x, y) => x.kind === y.kind && x.file === y.file && x.line === y.line && x.symbol === y.symbol;

export async function review(opts) {
  const t0 = Date.now();
  const timing = {}; let tl = t0;
  const lap = (k) => { const n = Date.now(); timing[k] = (timing[k] || 0) + n - tl; tl = n; };
  const cfg = opts.config || {};
  const models = { ...DEFAULT_MODELS, ...(opts.models || {}) };
  const ledger = new Ledger();
  const root = opts.root;
  const headSha = opts.head === 'WORKTREE' ? 'WORKTREE' : revParse(root, opts.head || 'HEAD');
  if (!headSha) throw new Error(`cannot resolve head ${opts.head}`);
  const baseRef = revParse(root, opts.base);
  if (!baseRef) throw new Error(`cannot resolve base ${opts.base}`);
  const base = opts.exactBase || baseRef === EMPTY_TREE ? baseRef : (mergeBase(root, baseRef, headSha === 'WORKTREE' ? 'HEAD' : headSha) || baseRef);

  const repo = new Repo({ root, base, head: headSha, say: opts.say });
  // what is not read is said, with the reason
  const apart = [], ignored = cfg.ignore || [], why = (f) => {
    if (f.binary) return 'not a text';
    if (/\.svg$/i.test(f.path)) return 'a picture';
    if (matchesAny(f.path, ignored)) return '`ignore` in the settings leaves it out';
    const side = f.status === 'deleted' ? 'base' : 'head';
    return repo.theirs(f.path, side)?.why ?? repo.says(f.path, side);
  };
  let files = parseDiff(diffText(root, base, headSha)).filter((f) => { const w = why(f); if (w) apart.push({ file: f.path, reason: w }); return !w; });
  if (opts.onlyLines) files = restrictTo(files, opts.onlyLines); // incremental re-review
  if (opts.files?.length) files = files.filter((f) => inPaths(f.path, opts.files)); // a selection: these files or folders

  repo.about = files.map((f) => f.path);

  lap('diff');
  // at a terminal, a first look at a project is not waited for in silence: what the change reaches comes first
  const first = opts.early ? repo.change.begin() : null, early = first && await tellEarly(repo, files, first, opts.say);
  const analysis = await analyzeChange(repo, files);
  // what was told is part of the whole, also where that stops counting (a function with a hundred callers)
  for (const x of early?.facts || []) if (!analysis.facts.some((y) => sameFact(x, y))) analysis.facts.push(x);
  lap('analyze');

  // ---- verified facts become findings with no model involved
  const findings = analysis.facts.map((x) => ({
    file: x.file, line: x.line, severity: 'high', kind: 'breaks',
    title: PROVEN[x.kind].title(x), why: x.detail, scenario: typeof PROVEN[x.kind].scenario === 'function' ? PROVEN[x.kind].scenario(x) : PROVEN[x.kind].scenario,
    evidence: [`${x.file}:${x.line}`], status: 'verified', source: 'graph',
  }));

  const pr = { title: opts.title || '', body: (opts.body || commitBodies(root, base, headSha)).slice(0, 4000), commits: commitSubjects(root, base, headSha) };
  const llm = opts.noLlm ? false : hasAI();
  if (llm && agentMode()) setAgentCwd(root);
  let routes = null, learnedOut = 0, about = '', under = '', parts = [], trace = null, told = null;
  if (files.length && (llm || opts.includePacks)) {
    about = aboutChange(pr, files, analysis.changedSymbols) + rulesText(cfg) + (cfg.learningsMode === 'retrieve' ? '' : learningsText(cfg));
    // an earlier answer still counts when the rest is the same and only other files and commits have come or gone since
    under = [opts.title, opts.body, rulesText(cfg), cfg.learningsMode === 'retrieve' ? '' : learningsText(cfg)].join('\n');
    parts = await partsOf(repo, files, analysis);
    lap('parts');
  }
  if (llm && parts.length) {
    if (cfg.learningsMode === 'retrieve') { const known = new Map(files.map((f) => [f.path, learningsUnitText(relevantLearnings(cfg, [f]))])); for (const p of parts) p.text += known.get(p.file) || ''; }
    let telling = null;   // what the change does is told while its suspicions are settled, and the routes are looked for
    const r = await readChange({ repo, parts, about, under, models, ledger, effort: cfg.effort, concurrency: agentMode() ? Math.min(cfg.concurrency || 4, 4) : cfg.concurrency, prove: opts.prove, onRead: (readings) => { telling = tell({ repo, parts, readings, about, models, ledger }); telling.catch(() => {}); setTimeout(() => { routes ??= analysis.routes(); }, 300); } });   // (a failure is heard below)
    lap('read');
    // what was looked into and is not shown keeps its reason, so that a missed bug can be traced
    trace = { ...r.trace, held: r.suspicions.filter((x) => !SHOWN.includes(x.says)).map((x) => ({ file: x.file, line: x.line, title: x.title, says: x.says, why: x.why })) };
    findings.push(...r.suspicions.filter((x) => SHOWN.includes(x.says)).map((x) => ({ ...x, kind: x.says, evidence: x.walk, status: x.proof ? 'verified' : 'checked', source: 'review' })));
    told = await telling;
    lap('tell');
  }

  // ---- anchor, filter, dedupe, rank
  const byPath = new Map(files.map((f) => [f.path, f]));
  let final = [];
  for (const x of findings) {
    const f = byPath.get(x.file) || [...byPath.values()].find((ff) => ff.path.endsWith(x.file) || x.file.endsWith(ff.path));
    if (!f) continue;
    x.file = f.path;
    if (cfg.learningsFilter && x.source !== 'graph' && dismissedBy(x, cfg, cfg.learningsSimilarity ?? 0.6)) { learnedOut++; continue; }
    if (SEV[x.severity] < SEV[cfg.minSeverity || 'low']) continue;
    anchor(x, f);
    final.push(x);
  }
  final = dedupe(final);
  final.sort((a, b) => (SEV[b.severity] - SEV[a.severity]) || (statusRank(b) - statusRank(a)));
  const usedIds = new Set();
  final = final.map((x, i) => {
    const fp = fingerprint(x, repo);
    let id = `review:${fp.slice(0, 8)}`;
    for (let k = 2; usedIds.has(id); k++) id = `review:${fp.slice(0, 8)}-${k}`;
    usedIds.add(id);
    return {
    id, ref: `F${i + 1}`, file: x.file, line: x.line, endLine: null,
    message: [x.why, x.change && `To correct it: ${x.change}`, x.scenario && `Scenario: ${x.scenario}`, x.way && `How one gets there: ${x.way}`].filter(Boolean).join('\n'),
    in_diff: x.in_diff, kind: x.kind, severity: x.severity, title: x.title, why: x.why, ...(x.change ? { change: x.change } : {}), scenario: x.scenario,
    status: x.status, source: x.source, evidence: x.evidence || [], fingerprint: fp,
    ...(x.who ? { who: x.who, when: x.when, way: x.way, reached: x.reached } : {}), ...(x.also ? { also: x.also } : {}),
    ...(x.source === 'review' ? { test: x.test, untested: x.untested } : {}), ...(x.proof ? { proof: x.proof } : {}),
  };
  });

  const show = SHOW.includes(cfg.show) ? cfg.show : 'brief', breaks = final.filter((x) => x.kind === 'breaks'), less = final.length - breaks.length;
  if (show !== 'all') final = breaks;
  if (cfg.maxFindings) final = final.slice(0, cfg.maxFindings);
  const undecided = analysis.undecided.filter((x) => files.some((f) => f.path === x.file)).map(openly);
  const blast = blastRadius({ ...analysis, routes: routes ?? analysis.routes() }, files);
  lap('finish');
  // a report is posted and kept: no secret of the code in it either
  return hide({
    schema: SCHEMA_VERSION,
    tool: { name: 'wrkr-review', version: VERSION },
    repo: root, base, head: headSha,
    target: { path: root, base, head: headSha, pr: opts.prNumber ?? null },
    pr: { title: pr.title || null },
    mode: llm ? 'llm' : 'static',
    ai: llm ? aiSource() : { mode: 'none', text: 'static checks only' },
    summary: {
      headline: headline(breaks, less, show, blast, undecided.length),
      findings: final.length, less_important: less,
      bySeverity: final.reduce((m, f) => ({ ...m, [f.severity]: (m[f.severity] || 0) + 1 }), {}),
      walkthrough: told ? [{ files: files.map((f) => f.path), summary: told.summary, changes: told.files }] : [],
      files: files.map((f) => ({ path: f.path, status: f.status, added: f.added, removed: f.removed, tier: 'deep' })),
      learnings_applied: (cfg.learnings || []).length, learnings_filtered: learnedOut,
      assessment: told?.assessment ?? null,
      files_reviewed: files.length,
      ...(trace ? { reading: trace } : {}),
    },
    findings: final,
    undecided,
    show,
    unchecked: [...apart, ...analysis.unchecked, ...files.flatMap((f) => { const l = f.hunks.flatMap((h) => h.lines.filter((x) => x.type === '+' && x.text.length > WIDE).map((x) => x.newLine)); return l.length ? [{ file: f.path, reason: `line ${l.join(', ')} ${l.length === 1 ? 'is' : 'are'} longer than ${WIDE.toLocaleString('en')} letters: an AI reads only the beginning` }] : []; })],
    noted: analysis.noted,
    blast_radius: blast,
    cost: ledger.summary(),
    stats: { ms: Date.now() - t0, files: files.length, timing, sides: analysis.sides, ...(early ? { early: { shown: early.facts.length } } : {}) },
    ...(opts.includePacks ? { _packs: parts.map((p) => ({ tier: 'deep', files: [p.file], context: p.text })), _overview: about } : {}),
  });
}

// What this repository's team dismissed before (`@wrkr dismiss`, "Not a problem", .wrkr/learnings.json).
function learningsText(cfg) {
  const l = (cfg.learnings || []).filter((x) => x && (x.check || 'review') === 'review' && (x.pattern?.title || x.title)).slice(0, 40);
  if (!l.length) return '';
  return '\n\nTHIS TEAM DISMISSED THESE BEFORE (known and accepted here; do not report a finding that matches one):\n'
    + l.map((x) => `- "${String(x.pattern?.title || x.title).slice(0, 160)}"${x.pattern?.path && x.pattern.path !== '**' ? ` in ${x.pattern.path}` : ''}: ${String(x.reason || '').slice(0, 200)}`).join('\n');
}

function rulesText(cfg) {
  const r = (cfg.rules || []).filter(Boolean);
  return r.length ? '\n\nTEAM RULES (treat violations as findings):\n' + r.map((x) => `- ${x}`).join('\n') : '';
}

/** Nothing in it for a reader: made by a tool, or a picture. */

function anchor(x, f) {
  const vis = visibleLines(f);
  const add = addedLines(f);
  x.in_diff = vis.has(x.line);
  if (!x.in_diff) {
    // snap to the nearest visible line so GitHub accepts the comment; keep the claim's line in the text
    let best = null;
    for (const n of add.size ? add : vis) if (best === null || Math.abs(n - x.line) < Math.abs(best - x.line)) best = n;
    if (best !== null && Math.abs(best - x.line) <= 40) { x.orig_line = x.line; x.line = best; x.in_diff = true; }
  }
}

/** What the graph proves is told once: a reader's word on the same line says it again. */
function dedupe(list) {
  const proven = new Set(list.filter((x) => x.source === 'graph').map((x) => `${x.file}:${x.line}`));
  return list.filter((x) => x.source === 'graph' || !proven.has(`${x.file}:${x.line}`));
}
function statusRank(x) { return x.status === 'verified' ? 1 : 0; }

function fingerprint(x, repo) {
  const code = (repo.slice(x.file, x.orig_line || x.line, x.orig_line || x.line) || '').trim();
  return crypto.createHash('sha1').update(`${x.file}|${x.kind}|${code}|${x.title.toLowerCase().replace(/[^a-z]/g, '').slice(0, 40)}`).digest('hex').slice(0, 16);
}

function blastRadius(a, files) {
  const prFiles = new Set(files.map((f) => f.path));
  const sym = a.changedSymbols.filter((s) => s.change !== 'added' || s.kind !== 'type');
  const outside = a.callers.filter((c) => !c.inPr);
  return {
    changed_symbols: sym.map((s) => ({ name: s.parent ? `${s.parent}.${s.name}` : s.name, file: s.file, line: s.start, kind: s.kind, change: s.change })),
    callers: a.callers.map((c) => ({ symbol: c.symbol, file: c.file, line: c.line, caller: c.caller, in_pr: c.inPr, test: c.test })),
    affected_files: a.affectedFiles,
    untouched_callers: outside.length,
    ...(a.partly ? { incomplete: a.partly } : {}),
    tests: a.tests,
    routes: a.routes,
    cochange_missing: a.cochange.filter((c) => !prFiles.has(c.with)),
  };
}
/** The same for an AI, whose room is short: the first so many of each list, and how many there are besides. */
const ROOM = 30;
export function briefBlast(b) {
  if (!b) return null;
  const lists = Object.entries(b).filter(([, v]) => Array.isArray(v)), more = Object.fromEntries(lists.filter(([, v]) => v.length > ROOM).map(([k, v]) => [k, v.length - ROOM]));
  return { ...b, ...Object.fromEntries(lists.map(([k, v]) => [k, v.slice(0, ROOM)])), ...(Object.keys(more).length ? { not_listed_here: more } : {}) };
}

function headline(findings, less, show, blast, open) {
  const n = findings.length;
  const hi = findings.filter((f) => SEV[f.severity] >= 3).length;
  const parts = [n ? `${n} issue${n > 1 ? 's' : ''}${hi ? ` (${hi} high or critical)` : ''}` : open ? undecidedCount(open) : 'No blocking issues found'];
  if (n && open) parts.push(undecidedCount(open));
  if (less) parts.push(`${less} less important${show === 'all' ? '' : ' (shown with `show: all`)'}`);
  if (blast.incomplete && !blast.untouched_callers) parts.push('blast radius: not known, because not everything could be looked at');
  else parts.push(`blast radius: ${blast.incomplete ? 'at least ' : ''}${blast.untouched_callers} place${blast.untouched_callers === 1 ? '' : 's'} that use${blast.untouched_callers === 1 ? 's' : ''} it in ${blast.affected_files.length} other file${blast.affected_files.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

export function inPaths(file, paths) {
  return paths.some((p) => { const q = p.replace(/^\.\//, '').replace(/\/+$/, ''); return !q || q === '.' || file === q || file.startsWith(`${q}/`); });
}

function restrictTo(files, only) {
  // only: Map(path -> Set(newLine)), keep hunks that touch those lines
  return files.filter((f) => only.has(f.path)).map((f) => ({ ...f, hunks: f.hunks.filter((h) => h.lines.some((l) => l.type === '+' && only.get(f.path).has(l.newLine))) })).filter((f) => f.hunks.length);
}
