// Graph analysis of a change: which definitions changed and how (what others see of them, or only the inside), who
// depends on them (blast radius), which tests and routes sit in that radius, and what can be proven wrong without a
// model. All of it is read from the code graph. Files in a language it has no reader for bring none of this.
import { isCode } from '../source/lang.js';
import { coChange } from '../source/git.js';
import { RESOLUTION } from './resolution.js';
import { Links } from './links.js';
import { changedIn, dangling, maybeDangling, misfits, stillThere, takenAway } from './proven.js';
import { brokenSides } from './sides.js';
import { ours, own, together } from '../../../secrets/index.js';

/** Is this place on a line the change writes? What is wrong there is told there. */
const added = (files, p) => files.some((f) => f.path === p.file && f.hunks.some((h) => h.lines.some((l) => l.type === '+' && l.newLine === p.line)));

/** How long the users of what changed are looked for, in milliseconds; what is not reached by then is named. */
const LONG = 120_000;

export async function analyzeChange(repo, files, { long = LONG } = {}) {
  const isTest = (p) => repo.isTest(p), code = files.filter((f) => !f.binary && isCode(f.path));
  repo.warm(code.filter((f) => f.status !== 'deleted').map((f) => f.path), 'head');
  repo.warm(code.filter((f) => f.status !== 'added').map((f) => f.oldPath || f.path), 'base');
  let read = code.filter((f) => Links.reads(f.path));
  const covered = (file) => !!links?.covers(file);

  // ---- between two sides: a request here, the route that answers it there
  const facts = [], sides = { ms: performance.now() };
  if (read.length) try {
    facts.push(...brokenSides(await repo.change.broken(), files, isTest));
    Object.assign(sides, { first: repo.change.first, opened: repo.change.opened });
  } catch (e) { sides.failed = String(e?.message || e); }
  sides.ms = Math.round(performance.now() - sides.ms);

  const links = read.length ? await repo.links('head') : null;
  const old = read.some((f) => f.status !== 'added') ? await repo.links('base') : null;

  // a changed file there was no memory for is in neither version of the graph: what changed in it is not known, and what is
  // missing elsewhere can be in it. So nothing is proven then.
  const out = read.filter((f) => repo.change.out.has(f.path) || repo.change.out.has(f.oldPath));
  read = read.filter((f) => !out.includes(f));
  const changedSymbols = changedIn(read, links, old);

  // ---- blast radius: every place that uses something that changed
  const callers = [], prFiles = new Set(files.map((f) => f.path));
  const until = performance.now() + long, followed = [];
  const unchecked = (repo.change.short || []).map((file) => ({ file, reason: ours('a value in it goes through more than was followed: what a request sends or a route answers with it was not compared') }));
  for (const f of out) unchecked.push({ file: f.path, reason: read.length ? ours('there was not enough memory to open it: who uses what changed in it is not known, and whether the other changed files still fit together was not checked') : ours('there was not enough memory to open it: who uses what changed in it is not known') });
  // a file the graph could not read is read by the reviewer all the same, but nobody knows who uses what is in it
  const mine = new Set(read.map((f) => f.path));
  if (links) for (const x of links.graph.failed) if (mine.has(x.path)) unchecked.push({ file: x.path, reason: ours`who uses what changed in it is not known: ${x.reason}` });
  // names other files take from a changed one that are not there any more
  const away = links && old ? takenAway(read, links, old, covered) : { names: new Map(), facts: [] }, moved = new Set(away.facts.map((x) => x.symbol));
  facts.push(...away.facts);
  for (const x of away.facts) for (const u of x.elsewhere) callers.push({ resolution: RESOLUTION.exact, symbol: x.symbol, symbolFile: x.symbol, change: 'removed', file: u.file, line: u.line, caller: null, inPr: prFiles.has(u.file), test: isTest(u.file) });
  for (const s of changedSymbols) {
    // in the order of the change: none of them is thought to matter more than another
    if (performance.now() > until) break;
    followed.push(s);
    if (s.change === 'added') continue;
    const side = s.change === 'removed' ? old : links, def = side.find(s.file, s.change === 'removed' ? { name: s.name, start: s.oldStart, end: s.oldEnd } : s);
    if (!def) continue;
    let users = side.places(def);
    if (s.change === 'removed') {
      repo.warm(users.map((u) => u.file));
      users = users.map((u) => stillThere(repo, links, u, s)).filter(Boolean);
      const key = `${s.file} ${s.name}`, imports = s.parent ? [] : away.names.get(key) || [];
      away.names.delete(key);
      const gone = moved.has(s.file) ? null : dangling(files, s, [...imports, ...users]);
      if (gone) facts.push(gone);
      const maybe = moved.has(s.file) ? null : maybeDangling(s, [...imports, ...users]);
      if (maybe) unchecked.push(maybe);
    }
    users.sort((a, b) => a.test - b.test || prFiles.has(a.file) - prFiles.has(b.file) || !!a.via - !!b.via);
    for (const u of users) callers.push({ resolution: u.via === 'likely' ? RESOLUTION.lexical : RESOLUTION.exact, symbol: s.name, symbolFile: s.file, change: s.change, file: u.file, line: u.line, caller: u.caller, callerStart: u.start, callerEnd: u.end, inPr: prFiles.has(u.file), test: u.test });
  }
  const left = changedSymbols.slice(followed.length);
  for (const file of new Set(left.map((s) => s.file))) unchecked.push({ file, reason: ours`who uses ${together(left.filter((s) => s.file === file).map((s) => ours`\`${s.name}\``), ', ')} was not looked at: the time for it (${own(Math.round(long / 1000))} s) was used up` });
  // a name that was only passed on, or whose definition stands: it is not given out any more
  for (const [key, places] of away.names) { const at = key.lastIndexOf(' '), f = files.find((x) => x.path === key.slice(0, at)), fresh = places.filter((p) => !f || !added(files, p)); if (!f || !fresh.length) continue; const s = { file: f.path, name: key.slice(at + 1) }, gone = dangling(files, s, fresh), maybe = maybeDangling(s, fresh); if (gone) facts.push(gone); if (maybe) unchecked.push(maybe); }
  // ---- what the graph proves wrong, with no model: on the new lines, and where changed functions are called
  if (links) facts.push(...misfits(files, links, covered, followed, (file, reason) => unchecked.push({ file, reason })));

  if (out.length) facts.length = 0;

  // ---- tests and co-change
  const cochange = coChange(repo.root, repo.head, [...prFiles]);
  const tests = new Set();
  for (const c of callers) if (c.test) tests.add(c.file);
  for (const cc of cochange) if (isTest(cc.with)) tests.add(cc.with);
  for (const f of files) if (isTest(f.path)) tests.add(f.path);
  // tests that take something from a changed file
  if (links) for (const p of links.takers(read.map((f) => f.path))) if (isTest(p)) tests.add(p);

  // ---- routes and entry points touched (direct or through a caller)
  const reached = [...changedSymbols.filter((c) => c.start), ...callers.map((c) => ({ file: c.file, start: c.callerStart ?? c.line, end: c.callerEnd ?? c.line }))];
  const on = (path, from, to) => reached.some((x) => x.file === path && x.start <= to && x.end >= from) || files.some((f) => f.path === path && f.hunks.some((h) => h.lines.some((l) => l.type === '+' && l.newLine >= from && l.newLine <= to)));
  // finding what a project answers takes seconds on a large one: done when somebody asks
  const routes = () => (links ? links.graph.routes().filter((p) => on(p.at.path, p.at.line, p.at.line) || (p.handler && on(p.handler.path, p.handler.start, p.handler.end))).map((p) => ({ file: p.at.path, line: p.at.line, route: p.title })) : []);

  if (links && repo.change.unseen) { sides.alone = repo.change.unseen; if (repo.change.alone) delete sides.failed; }
  // a helper of the tests that no test tool starts is read like any code: that is said, so that nobody wonders
  const noted = !links ? [] : read.filter((f) => f.status !== 'deleted' && !isTest(f.path)).flatMap((f) => { const by = links.takers([f.path]); return by.length && by.every(isTest) ? [{ file: f.path, reason: ours('only tests take it in, but no test tool that we know of picks it up: it was read like any other code') }] : []; });
  const affectedFiles = [...new Set(callers.map((c) => c.file))].filter((f) => !prFiles.has(f));
  return { changedSymbols, callers, facts, tests: [...tests], cochange, routes, affectedFiles, sides, unchecked, noted };
}
