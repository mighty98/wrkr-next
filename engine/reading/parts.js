// A change in parts: one changed function (or a few short neighbours) at a time, each with what decides whether it is
// right: the class around it, what it calls, and who calls it, from the code graph.
//
// A reader that gets a whole change skims it. Given one function with its own surroundings, a small model sees more
// than a large one does in one pass, for a fraction of the cost.
import { addedLines, short } from '../review/src/source/diff.js';
import { posix } from 'node:path';
import { changedAt, changedRegions, standsUnder } from '../review/src/graph/context.js';
import { Links, bare } from '../review/src/graph/links.js';
import { ours, own, together } from '../secrets/said.js';

const TOGETHER = 90;     // lines: neighbours in one file share a part up to this size
const DEFINITIONS = 16;  // shown per part
const ROOM = 460;        // lines of definitions per part
const CALLERS = 8;
const READS = 24;        // lines further down that read what the change sets
const MEMBERS = 30;      // of the class around it, one line each
const NAMED = 4;         // files that a line of settings names, shown from the top
const TOUCHED = 14;      // changed definitions of a file, by name
const WAYS = 12;         // calls through an interface
const TAKEN = 40;        // names from other files
const METHODS = 5;       // changed methods of a long class
const HEAD = 40;         // lines from the top of a file that is named

const numbered = (text, from) => text.split('\n').map((l, i) => `${String(from + i).padStart(5)} ${short(l)}`).join('\n');
const escaped = (s) => s.replace(/[^\w]/g, '\\$&');

/** The line that names a definition, below its annotations and comments: [line, text]. */
function headline(repo, d) {
  const names = new RegExp(`(^|[^\\w$])${escaped(bare(d.name))}(?![\\w$])`);
  const lines = repo.slice(d.path, d.start, Math.min(d.end, d.start + 14)).split('\n');
  const i = lines.findIndex((x) => names.test(x) && !/^\s*(@|\/\/|\*|\/\*|#)/.test(x));
  return i < 0 ? [d.start, lines[0]] : [d.start + i, lines[i]];
}

/** What the change is, told to every reader. */
export function aboutChange({ title, body, commits }, files, changedSymbols) {
  const of = (f) => { const all = changedSymbols.filter((s) => s.file === f.path).map((s) => ours`${s.name} (${own(s.change)})`); return ours`${together(all.slice(0, TOUCHED), ', ')}${all.length > TOUCHED ? ours` and ${own(all.length - TOUCHED)} more` : ''}`; };
  return [
    ours`Title: ${title || ''}`, ...(body ? [ours`Description:\n${body}`] : []), ours`Commits: ${commits.join('; ')}`, ours('Everything this pull request changes:'),
    ...files.map((f) => ours`- ${f.path} (${own(f.status)}, +${own(f.added)}/-${own(f.removed)})${of(f) ? ours`: ${of(f)}` : ''}`),
  ].join('\n');
}

/** Every part of a change: [{ file, lines, added, changed, text }]: the lines shown, the new ones among them, the changed code alone, and with everything around it. */
export async function partsOf(repo, files, analysis) {
  const links = files.some((f) => Links.reads(f.path)) ? await repo.links('head') : null, out = [];
  // everything the parts will quote, read in one go
  repo.warm(files.filter((f) => Links.reads(f.path) && f.status !== 'deleted').flatMap((f) => links.used(f.path, [1, Infinity]).map((d) => d.path)));
  const touched = (d) => analysis.changedSymbols.some((c) => c.file === d.path && c.start && c.start <= d.end && c.end >= d.start);
  for (const f of files) {
    const groups = [], fresh = addedLines(f);
    for (const r of await changedRegions(repo, f, { maxExpand: 120 })) {
      const size = r.text.split('\n').length, last = groups.at(-1);
      if (last && last.size + size <= TOGETHER) { last.regions.push(r); last.size += size; } else groups.push({ regions: [r], size });
    }
    for (const { regions } of groups) {
      const lines = new Set(regions.flatMap((r) => Array.from({ length: Math.max(1, (r.end || r.start) - r.start + 1) }, (_, i) => r.start + i)));
      const parts = [ours`FILE ${f.path} (${own(f.status)}) changed code, new-side line numbers, '+' added, '-' removed\n${regions.map((r) => r.text).join('\n   ...\n')}`];
      if (Links.reads(f.path) && f.status !== 'deleted') parts.push(...around(repo, links, f.path, lines, touched));
      else parts.push(...await aroundPlain(repo, f, lines, fresh));
      out.push({ file: f.path, lines, added: new Set([...lines].filter((l) => fresh.has(l))), changed: parts[0], text: parts.join('\n\n') });
    }
  }
  return out;
}

/** Said wherever something is left out. No lookup is named: a coding agent has ways of its own, and a lookup has its limits too. */
const more = (shown, all, rest = own('the others you would have to look up')) => (all > shown ? ours`(${own(shown)} of ${own(all)} are shown here; ${rest})\n` : '');

/** The places that use these definitions, each with the lines around it. */
function callers(repo, links, defs, skip) {
  const places = new Map(), who = [];
  for (const d of defs) for (const u of links.users(d)) if (!skip(u) && !places.has(ours`${u.file}:${own(u.line)}`)) places.set(ours`${u.file}:${own(u.line)}`, [d, u]);
  for (const [k, [d, u]] of [...places].sort(([, x], [, y]) => x[1].test - y[1].test).slice(0, CALLERS)) {
    const from = Math.max(1, u.line - 6);
    who.push(ours`-- ${k} uses ${bare(d.name)}${u.caller ? ours` inside ${u.caller}` : ''}${u.test ? own(' [test]') : ''}\n${numbered(repo.slice(u.file, from, u.line + 7), from)}`);
  }
  return who.length ? [ours`WHO CALLS IT\n${more(who.length, places.size)}${who.join('\n')}`] : [];
}

/** How many folders lie between two files. */
export const apart = (a, b) => { const x = a.split('/'), y = b.split('/'); let i = 0; while (i < x.length && x[i] === y[i]) i++; return x.length + y.length - 2 * i; };

/**
 * What is known around some lines of a file the graph does not read (YAML, SQL, shell, JSON): what they stand under, the
 * files of the project that the new lines name, and where this file is named itself. By name: the text says so.
 */
async function aroundPlain(repo, f, lines, fresh) {
  const parts = [], src = f.status === 'deleted' ? '' : repo.read(f.path) || '', all = src.split('\n'), first = Math.min(...lines), at = f.hunks.flatMap((h) => changedAt(h, all)).filter((l) => lines.has(l));
  const above = src ? standsUnder(all, at.length ? Math.min(...at) : first).filter((b) => b.line < first).reverse() : [];
  if (above.length) parts.push(ours`IT STANDS UNDER\n${above.map((b) => numbered(all[b.line - 1].slice(0, 200), b.line)).join('\n')}`);

  const tree = repo.paths(), here = posix.dirname(f.path), named = new Set();
  for (const l of lines) if (fresh.has(l)) for (const [w] of (all[l - 1] || '').matchAll(/[\w@.~-]*(?:\/[\w@.~-]+)+|[\w-]+(?:\.[\w-]+)+/g)) {
    for (const p of [posix.normalize(posix.join(here, w)), posix.normalize(w.replace(/^\/+/, ''))]) if (p !== f.path && tree.has(p)) { named.add(p); break; }
  }
  const files = [...named].slice(0, NAMED);
  repo.warm(files);
  if (files.length) parts.push(ours`FILES OF THE PROJECT IT NAMES\n${more(files.length, named.size, ours`the others are ${[...named].slice(NAMED).join(', ')}`)}${files.map((p) => { const t = repo.read(p) || '', n = t.split('\n').length; return ours`-- ${p}\n${numbered(repo.slice(p, 1, HEAD), 1)}${n > HEAD ? '\n      ...' : ''}`; }).join('\n')}`);

  // a name that several files have says nothing without the folder in front of it
  const base = posix.basename(f.path), alone = [...tree].filter((p) => p === base || p.endsWith(`/${base}`)).length < 2, name = alone ? base : f.path.split('/').slice(-2).join('/');
  let found;
  try { found = await repo.find(name); } catch (e) { return [...parts, ours`WHERE ${name} IS NAMED\n(${e.message})`]; }
  const users = found.hits.filter((h) => h.file !== f.path).sort((a, b) => b.text.includes(f.path) - a.text.includes(f.path) || apart(f.path, a.file) - apart(f.path, b.file)), near = users.slice(0, CALLERS);
  if (near.length || found.broke) parts.push(ours`WHERE ${name} IS NAMED\n${found.broke ? ours`(${own(near.length)} of at least ${own(users.length)} are shown here; the search broke off, so there may be more: ${found.broke})\n` : more(near.length, users.length)}${near.map((h) => ours`${h.file}:${own(h.line)} ${h.text.trim().slice(0, 200)}`).join('\n')}`);
  return parts;
}

/** What the graph knows around some lines of a file, as sections of text. */
function around(repo, links, file, lines, touched) {
  const first = Math.min(...lines), last = Math.max(...lines), here = links.defs(file), parts = [];
  const inside = (d) => d.path === file && [...lines].some((l) => l >= d.start && l <= d.end);

  const cls = here.filter((d) => d.kind === 'type' && d.start <= first && d.end >= last).sort((x, y) => (x.end - x.start) - (y.end - y.start))[0];
  if (cls) {
    const members = here.filter((d) => d.start > cls.start && d.end <= cls.end && !inside(d)), listed = members.slice(0, MEMBERS).map((d) => { const [l, t] = headline(repo, d); return ours`${own(String(l).padStart(5))} ${t.trim().slice(0, 150)}`; });
    parts.push(ours`THE CLASS AROUND IT, ${bare(cls.name)}\n${numbered(repo.slice(file, cls.start, Math.min(cls.start + 14, first - 1)), cls.start)}\n${more(listed.length, members.length)}${listed.join('\n')}`);
  }

  // a call through an interface: which classes really answer, above all when it is this one
  const goes = new Map();
  for (const u of links.written(file)) if (u.via === 'override' && lines.has(u.line)) { const k = ours`${own(u.line)} ${bare(u.to.name)}`; if (!goes.has(k)) goes.set(k, []); goes.get(k).push(u.to); }
  const ways = [...goes].slice(0, WAYS).map(([k, l]) => {
    const same = l.filter((d) => cls && d.path === file && d.start >= cls.start && d.end <= cls.end), rest = l.filter((d) => !same.includes(d)).sort((x, y) => repo.isTest(x.path) - repo.isTest(y.path));
    const names = [...same.map((d) => ours`${d.name} (line ${own(headline(repo, d)[0])}): THIS SAME CLASS`), ...rest.slice(0, 3).map((d) => ours`${d.name} (${d.path}:${own(headline(repo, d)[0])})`)];
    return ours`line ${k}() may run ${together(names, ', ')}${rest.length > 3 ? ours` and ${own(rest.length - 3)} more` : ''}`;
  });
  if (ways.length) parts.push(ours`WHERE ITS CALLS THROUGH AN INTERFACE REALLY GO\n${more(ways.length, goes.size)}${ways.join('\n')}`);

  // a long function is not shown whole: what these lines set may be read further down
  const later = [...new Set(links.graph.readsAfter(file, lines).map((x) => x.line))], reads = later.slice(0, READS);
  if (reads.length) parts.push(ours`FURTHER DOWN IN THE SAME FUNCTION, WHERE WHAT IT SETS IS READ\n${more(reads.length, later.length)}${reads.map((l) => numbered(repo.slice(file, l, l).slice(0, 220), l)).join('\n')}`);

  // names taken from other files, on lines outside any function
  const loose = [...lines].filter((l) => !here.some((d) => l >= d.start && l <= d.end)), words = new Set(loose.flatMap((l) => repo.slice(file, l, l).match(/[\p{L}_$][\p{L}\p{N}_$]*/gu) || []));
  const from = words.size ? links.graph.broughtIn(file, words) : [];
  if (from.length) parts.push(ours`WHERE THE NAMES IT TAKES FROM OTHER FILES ARE DEFINED\n${more(Math.min(from.length, TAKEN), from.length)}${from.slice(0, TAKEN).map((x) => { const [l, t] = headline(repo, x.to); return ours`${x.name}: ${x.to.path}:${own(l)} ${t.trim().slice(0, 150)}`; }).join('\n')}`);

  // what this change touches as well comes first, then in the order used
  const shown = [], used = links.used(file, lines).filter((x) => !inside(x)).sort((x, y) => touched(y) - touched(x));
  let room = ROOM;
  for (const d of used.slice(0, DEFINITIONS)) {
    const type = links.kind(d) === 'type', size = d.end - d.start + 1, len = Math.min(size, type ? 40 : 60, room);
    if (len < 2) break;
    room -= len;
    let body = ours`${numbered(repo.slice(d.path, d.start, d.start + len - 1), d.start)}${size > len ? '\n      ...' : ''}`;
    // a long class: the methods this change touches, too
    const methods = type ? links.defs(d.path).filter((x) => x.kind === 'function' && x.start > d.start + len - 1 && x.end <= d.end && touched(x)) : [];
    let whole = 0;
    for (const m of methods.slice(0, METHODS)) {
      const l = Math.min(m.end - m.start + 1, 45, room);
      if (l < 2) break;
      room -= l;
      whole++;
      body += ours`\n${numbered(repo.slice(m.path, m.start, m.start + l - 1), m.start)}\n      ...`;
    }
    if (methods.length > whole) body += ours`\n      (not shown, and changed too: ${methods.slice(whole).map((x) => bare(x.name)).join(', ')})`;
    shown.push(ours`-- ${d.path}:${d.start} ${d.name}\n${body}`);
  }
  if (shown.length) parts.push(ours`WHAT IT CALLS\n${more(shown.length, used.length)}${shown.join('\n')}`);

  parts.push(...callers(repo, links, here.filter((x) => x.kind === 'function' && x.start >= first - 1 && x.end <= last + 1), (u) => u.file === file && lines.has(u.line)));
  return parts;
}
