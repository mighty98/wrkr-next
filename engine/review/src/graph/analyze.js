// Graph analysis of a change: which definitions changed and how (what others see of them, or only the inside), who
// depends on them (blast radius), which tests and routes sit in that radius, and what can be proven wrong without a
// model. All of it is read from the code graph. Files in a language it has no reader for bring none of this.
import { isTest, isCode } from '../source/lang.js';
import { coChange } from '../source/git.js';
import { RESOLUTION } from './resolution.js';
import { Links } from './links.js';
import { byWeight, changedIn, dangling, misfits, stillThere } from './proven.js';
import { brokenSides } from './sides.js';

export async function analyzeChange(repo, files, { maxCallersPerSymbol = 8, maxSymbols = 40 } = {}) {
  const code = files.filter((f) => !f.binary && isCode(f.path));
  repo.warm(code.filter((f) => f.status !== 'deleted').map((f) => f.path), 'head');
  repo.warm(code.filter((f) => f.status !== 'added').map((f) => f.oldPath || f.path), 'base');
  const read = code.filter((f) => Links.reads(f.path)), covered = (file) => !!links?.covers(file);

  // ---- between two sides: a request here, the route that answers it there
  const facts = [], sides = { ms: performance.now() };
  if (read.length) try {
    facts.push(...brokenSides(await repo.change.broken(), files));
    Object.assign(sides, { first: repo.change.first, opened: repo.change.opened });
  } catch (e) { sides.failed = String(e?.message || e); }
  sides.ms = Math.round(performance.now() - sides.ms);

  const links = read.length ? await repo.links('head') : null;
  const old = read.some((f) => f.status !== 'added') ? await repo.links('base') : null;

  const changedSymbols = changedIn(read, links, old);

  // ---- blast radius: callers of changed symbols, transitive for interface changes
  const callers = [], prFiles = new Set(files.map((f) => f.path));
  const byThem = byWeight(changedSymbols), ranked = byThem.slice(0, maxSymbols);
  // of a very large change not everything is followed to who uses it: that is said
  const unchecked = [...new Set(byThem.slice(maxSymbols).map((s) => s.file))].map((file) => ({ file, reason: `who uses what changed in it was not looked at: ${byThem.length} functions and types changed, the ${maxSymbols} that weigh most were followed` }));
  // a file the graph could not read is read by the reviewer all the same, but nobody knows who uses what is in it
  const mine = new Set(read.map((f) => f.path));
  if (links) for (const x of links.graph.failed) if (mine.has(x.path)) unchecked.push({ file: x.path, reason: `who uses what changed in it is not known: ${x.reason}` });
  for (const s of ranked) {
    if (s.change === 'added') continue;
    const side = s.change === 'removed' ? old : links, def = side.find(s.file, s.change === 'removed' ? { name: s.name, start: s.oldStart, end: s.oldEnd } : s);
    if (!def) continue;
    let users = side.users(def);
    repo.warm(users.slice(0, 40).map((u) => u.file));
    if (s.change === 'removed') {
      users = users.map((u) => stillThere(repo, links, u, s)).filter(Boolean);
      const gone = dangling(files, s, users);
      if (gone) facts.push(gone);
    }
    users.sort((a, b) => a.test - b.test || prFiles.has(a.file) - prFiles.has(b.file) || !!a.via - !!b.via);
    const tested = users.filter((u) => u.test).slice(0, 2), inCode = users.filter((u) => !u.test).slice(0, s.kind === 'type' && s.change === 'body' ? 3 : maxCallersPerSymbol); // a line inside a class: a few of its users are enough
    for (const u of [...inCode, ...tested]) callers.push({ resolution: u.via === 'likely' ? RESOLUTION.lexical : RESOLUTION.exact, symbol: s.name, symbolFile: s.file, change: s.change, file: u.file, line: u.line, text: (repo.slice(u.file, u.line, u.line) || '').trim().slice(0, 200), caller: u.caller, callerStart: u.start, callerEnd: u.end, def: u.def, inPr: prFiles.has(u.file), test: u.test, users: users.length });
  }
  // second hop for signature changes and removals: who calls the callers
  const secondHop = [];
  for (const c of callers.filter((x) => (x.change === 'signature' || x.change === 'removed') && x.def && !x.test).slice(0, 6)) {
    for (const u of links.users(c.def).filter((x) => !x.test).slice(0, 3)) secondHop.push({ resolution: RESOLUTION.exact, symbol: c.caller, via: c.symbol, file: u.file, line: u.line, text: (repo.slice(u.file, u.line, u.line) || '').trim().slice(0, 160) });
  }

  // ---- what the graph proves wrong, with no model: on the new lines, and where changed functions are called
  if (links) facts.push(...misfits(files, links, covered, ranked));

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
  const routes = () => (links ? links.graph.routes().filter((p) => on(p.at.path, p.at.line, p.at.line) || (p.handler && on(p.handler.path, p.handler.start, p.handler.end))).slice(0, 30).map((p) => ({ file: p.at.path, line: p.at.line, route: p.title })) : []);

  if (links && repo.change.unseen) { sides.alone = repo.change.unseen; delete sides.failed; }
  const affectedFiles = [...new Set([...callers.map((c) => c.file), ...secondHop.map((c) => c.file)])].filter((f) => !prFiles.has(f));
  return { changedSymbols, callers, secondHop, facts, tests: [...tests].slice(0, 40), cochange, routes, affectedFiles, sides, unchecked };
}
