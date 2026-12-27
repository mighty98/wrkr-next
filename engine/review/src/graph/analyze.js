// Graph analysis of a change: which definitions changed and how (what others see of them, or only the inside), who
// depends on them (blast radius), which tests and routes sit in that radius, and what can be proven wrong without a
// model. All of it is read from the code graph. Files in a language it has no reader for bring none of this.
import { isCode } from '../source/lang.js';
import { languageOf } from '../../../graph/load.mjs';
import { asked } from '../../../graph/proofs.mjs';
import { said } from '../../../graph/understood/index.mjs';
import { coChange } from '../source/git.js';
import { RESOLUTION } from './resolution.js';
import { Links } from './links.js';
import { closedOf, open } from './closed.js';
import { changedIn, dangling, maybeDangling, misfits, stillThere, takenAway, told } from './proven.js';
import { brokenSides } from './sides.js';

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
  const sides = { ms: performance.now() };
  let broken = [];
  if (read.length) try {
    broken = await repo.change.broken();
    Object.assign(sides, { first: repo.change.first, opened: repo.change.opened });
  } catch (e) { sides.failed = String(e?.message || e); }
  sides.ms = Math.round(performance.now() - sides.ms);

  const links = read.length ? await repo.links('head') : null;
  const old = read.some((f) => f.status !== 'added') ? await repo.links('base') : null;

  // what changed in a file that could not be opened is not known, and what seems to be gone elsewhere can be in it: also the
  // route that answers an address, whose parts can stand in several files
  const closed = closedOf(repo, read, links, old), all = read;
  read = read.filter((f) => !closed.has(f));
  const facts = brokenSides(broken.filter((m) => m.field || !closed.size), files, isTest), held = closed.size ? brokenSides(broken.filter((m) => !m.field), files, isTest) : [];
  const changedSymbols = changedIn(read, links, old);

  // ---- blast radius: every place that uses something that changed
  const callers = [], prFiles = new Set(files.map((f) => f.path));
  const until = performance.now() + long, followed = [];
  const unchecked = (repo.change.short || []).map((file) => ({ file, reason: 'a value in it goes through more than was followed: what a request sends or a route answers with it was not compared' }));
  // (the reviewer reads such a file all the same)
  for (const [f, why] of closed) unchecked.push({ file: f.path, reason: `who uses what changed in it is not known: ${why}` });
  const unknown = (file, reason) => unchecked.push({ file, reason });
  // names other files take from a changed one that are not there any more
  const away = links && old ? takenAway(read, links, old, covered) : { names: new Map(), facts: [] }, moved = new Set(away.facts.filter((x) => !x.stops).map((x) => x.symbol));
  facts.push(...away.facts);
  for (const x of away.facts) if (!x.stops) for (const u of x.elsewhere) callers.push({ resolution: RESOLUTION.exact, symbol: x.symbol, symbolFile: x.symbol, change: 'removed', file: u.file, line: u.line, caller: null, inPr: prFiles.has(u.file), test: isTest(u.file) });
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
      users = users.map((u) => stillThere(repo, links, u, s, files)).filter(Boolean);
      const key = `${s.file} ${s.name}`, imports = s.parent ? [] : away.names.get(key) || [];
      away.names.delete(key);
      const gone = moved.has(s.file) ? null : dangling(files, s, [...imports, ...users]);
      if (gone) facts.push(gone);
      const maybe = moved.has(s.file) ? null : maybeDangling(files, s, [...imports, ...users]);
      if (maybe) facts.push(maybe);
    }
    users.sort((a, b) => a.test - b.test || prFiles.has(a.file) - prFiles.has(b.file) || !!a.via - !!b.via);
    for (const u of users) callers.push({ resolution: u.via === 'likely' ? RESOLUTION.lexical : RESOLUTION.exact, symbol: s.name, symbolFile: s.file, change: s.change, file: u.file, line: u.line, caller: u.caller, callerStart: u.start, callerEnd: u.end, inPr: prFiles.has(u.file), test: u.test });
  }
  const left = changedSymbols.slice(followed.length);
  for (const file of new Set(left.map((s) => s.file))) unchecked.push({ file, reason: `who uses ${left.filter((s) => s.file === file).map((s) => `\`${s.name}\``).join(', ')} was not looked at: the time for it (${Math.round(long / 1000)} s) was used up` });
  // a name that was only passed on, or whose definition stands: it is not given out any more
  for (const [key, places] of away.names) { const at = key.lastIndexOf(' '), f = files.find((x) => x.path === key.slice(0, at)), fresh = places.filter((p) => !f || !added(files, p)); if (!f || !fresh.length) continue; const s = { file: f.path, name: key.slice(at + 1) }, gone = dangling(files, s, fresh), maybe = maybeDangling(files, s, fresh); if (gone) facts.push(gone); if (maybe) facts.push(maybe); }
  // ---- what the graph proves wrong, with no model: on the new lines, and where changed functions are called
  if (links) facts.push(...misfits(files, links, covered, followed, unknown));

  // found, and not decided: something that is not seen may explain it. That is told as what it is, and never left out: `stops` are
  // the places, for whoever looks there, and `why` says the same to a person
  const may = open(repo, closed, facts, links), shut = (paths) => paths.map((file) => ({ file, line: 0, what: 'it could not be opened, and it can have what is missing here' })), undecidedBy = (f, stops) => ({ ...f, stops, why: said(stops) });
  const certain = facts.filter((f) => !f.stops && !may.has(f)).map(told);
  const undecided = [...held.map((f) => undecidedBy(f, shut([...closed.keys()].map((x) => x.path)))), ...facts.filter((f) => f.stops || may.has(f)).map((f) => undecidedBy(told(f), may.has(f) ? shut([may.get(f)]) : f.stops))];

  // ---- tests and co-change
  const cochange = coChange(repo.root, repo.head, [...prFiles]);
  const tests = new Set();
  for (const c of callers) if (c.test) tests.add(c.file);
  for (const cc of cochange) if (isTest(cc.with)) tests.add(cc.with);
  for (const f of files) if (isTest(f.path)) tests.add(f.path);
  // tests that take something from a changed file
  if (links) for (const p of links.takers(all.map((f) => f.path))) if (isTest(p)) tests.add(p);

  // ---- routes and entry points touched (direct or through a caller)
  const reached = [...changedSymbols.filter((c) => c.start), ...callers.map((c) => ({ file: c.file, start: c.callerStart ?? c.line, end: c.callerEnd ?? c.line }))];
  const on = (path, from, to) => reached.some((x) => x.file === path && x.start <= to && x.end >= from) || files.some((f) => f.path === path && f.hunks.some((h) => h.lines.some((l) => l.type === '+' && l.newLine >= from && l.newLine <= to)));
  // finding what a project answers takes seconds on a large one: done when somebody asks
  const routes = () => (links ? links.graph.routes().filter((p) => on(p.at.path, p.at.line, p.at.line) || (p.handler && on(p.handler.path, p.handler.start, p.handler.end))).map((p) => ({ file: p.at.path, line: p.at.line, route: p.title })) : []);

  // who uses what changed was not looked for everywhere: then what was found is only the least there is
  const partly = !all.length ? null : repo.change.unseen || (closed.size || left.length ? 'not every changed file could be followed' : null);
  if (links && repo.change.unseen) { sides.alone = repo.change.unseen; if (repo.change.alone) delete sides.failed; }
  // a helper of the tests that no test tool starts is read like any code: that is said, so that nobody wonders
  const noted = !links ? [] : read.filter((f) => f.status !== 'deleted' && !isTest(f.path)).flatMap((f) => { const by = links.takers([f.path]); return by.length && by.every(isTest) ? [{ file: f.path, reason: 'only tests take it in, but no test tool that we know of picks it up: it was read like any other code' }] : []; });
  // (what is not asked in a language is said too: that nothing is told there means nothing)
  if (links) for (const f of read) if (f.status !== 'deleted' && languageOf(f.path) && !asked(f.path)) noted.push({ file: f.path, reason: 'whether a method that is called here exists was not checked: that is done for Go, Java, Python and TypeScript' });
  const affectedFiles = [...new Set(callers.map((c) => c.file))].filter((f) => !prFiles.has(f));
  return { changedSymbols, callers, facts: certain, undecided, tests: [...tests], cochange, routes, affectedFiles, partly, sides, unchecked, noted };
}
