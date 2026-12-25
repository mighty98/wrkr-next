// What a change broke between a request and the route that answers it, told as a person would say it.
//
// Only what fitted before the change and certainly does not after it (engine/graph/ports/since.mjs), and only at a line
// this change wrote or took away. A connection that is not certain is not mentioned.
import { RESOLUTION } from './resolution.js';
import { ours, own, together, reworded } from '../../../secrets/index.js';

const KINDS = { string: 'a text', number: 'a number', boolean: 'true or false', list: 'a list', object: 'an object' };
const list = (l) => together(l.map((x) => `\`${x}\``), ', ');

/** What stands where, by which side was changed. `at` is the other side's place; `route` the address both speak of. */
const TELL = {
  'not given': {
    title: (m, r) => ours`${r} does not answer with \`${m.field}\``,
    server: (m, at) => ours`${at} still reads \`${m.field}\` from the answer.${m.instead.length ? ours` The server now sends ${list(m.instead)}.` : own(' The server no longer sends it.')}`,
    client: (m, at) => ours`This now reads \`${m.field}\` from the answer. What the server sends is at ${at}, and that is not in it.`,
    then: ours('Whoever reads it gets nothing.'),
  },
  'not read': {
    title: (m, r) => ours`${r} no longer reads \`${m.field}\``,
    server: (m, at) => ours`${at} still sends \`${m.field}\`.${m.instead.length ? ours` The server now reads ${list(m.instead)}.` : ''}`,
    client: (m, at) => ours`This sends \`${m.field}\`, which the server at ${at} does not read.`,
    then: ours('The server goes on as if it had not been sent, or refuses the request.'),
  },
  'not sent': {
    title: (m, r) => ours`${r} is not sent \`${m.field}\``,
    server: (m, at) => ours`The server now needs \`${m.field}\`, and ${at} does not send it.`,
    client: (m, at) => ours`The server still reads \`${m.field}\` at ${at}.${m.instead.length ? ours` This now sends ${list(m.instead)}, which it does not know.` : own(' This no longer sends it.')}`,
    then: ours('The server refuses the request, or goes on without the value.'),
  },
  'no route': {
    title: (m, r) => ours`Nothing answers ${r}`,
    server: (m, at) => ours`${at} still asks for it.${m.now ? ours` It is ${m.now} now.` : ''}`,
    client: (m, at) => ours`This asked for ${m.was} before, which is still at ${at}.`,
    then: ours('The request fails: not found.'),
  },
  'no method': {
    title: (m, r) => ours`Nothing answers ${r}`,
    server: (m, at) => ours`${at} still asks for it.${m.now ? ours` It is ${m.now} now.` : own(' The address is there, but not for this method.')}`,
    client: (m, at) => ours`This asked with ${m.was} before, which is still at ${at}. The address does not take this method.`,
    then: ours('The request is refused.'),
  },
  'other route': {
    title: (m, r) => ours`${r} goes to another route`,
    server: (m, at) => ours`${at} still asks for it, and ${m.to.title} takes the request now.`,
    client: (m, at) => ours`${m.to.title} takes the request now: ${at}.`,
    then: ours('The request is answered by code that was written for something else.'),
  },
  'other kind': {
    title: (m, r) => ours`\`${m.field}\` is not the same kind of value on both sides of ${r}`,
    server: (m, at) => ours`It is ${own(KINDS[m.is])} at ${at} and ${own(KINDS[m.asked.is])} on the server now.`,
    client: (m, at) => ours`It is ${own(KINDS[m.is])} here now and ${own(KINDS[m.asked.is])} on the server: ${at}.`,
    then: ours('One side works on a value it does not expect.'),
  },
};

/** @param broken what engine/graph/change.mjs found; @param files the parsed diff; @param isTest (path) => is it one of the project's tests */
export function brokenSides(broken, files, isTest = () => false) {
  const change = new Changed(files), by = new Map();
  for (const m of broken) {
    const at = change.placeOf(m);
    if (!at || isTest(m.path) || isTest(at.file)) continue;
    // one change, many who ask, or many addresses with one start: one finding
    const key = [m.kind, m.field, m.by, at.file, at.line].join('\0');
    if (!by.has(key)) by.set(key, { m, at, asks: [], routes: new Set() });
    by.get(key).routes.add(m.was || m.to?.title);
    const ask = { file: m.path, line: m.line }, l = by.get(key).asks;
    if (!l.some((x) => x.file === ask.file && x.line === ask.line)) l.push(ask);
  }
  return [...by.values()].map(({ m, at, asks, routes }) => {
    const told = TELL[m.kind], other = m.by === 'server' ? asks : m.asked ? [{ file: m.asked.path, line: m.asked.line }] : [];
    const where = together(other.slice(0, 3).map((x) => ours`${x.file}:${own(x.line)}`), ', ', other.length > 3 ? ours` and ${own(other.length - 3)} more` : ''), several = other.length > 1;
    // what is asked for now is named by the request when the request changed, else by the route it used to reach
    const route = m.by === 'client' ? m.from.title : m.was || m.to?.title || m.from.title;
    if (!where) return null;
    let detail = told[m.by](m, where);
    // the line that changed is not the one that asks: say which does
    if (m.by === 'client' && (at.file !== m.path || at.line !== m.line)) detail = reworded(detail, 'This ', ours`${m.path}:${own(m.line)} `);
    if (routes.size > 1) detail = ours`${detail} The same goes for ${own(routes.size - 1)} more address${routes.size > 2 ? own('es') : ''}.`;
    if (several) for (const [one, more] of [[' still asks ', ' still ask '], [' still sends ', ' still send '], [' still reads ', ' still read '], [' does not send it', ' do not send it']]) detail = reworded(detail, one, own(more));
    return { kind: 'other-side', resolution: RESOLUTION.exact, file: at.file, line: at.line, symbol: m.field || route, elsewhere: other.slice(0, 3), title: told.title(m, route), scenario: told.then, detail };
  }).filter(Boolean);
}

/** The lines a change wrote and took away. */
class Changed {
  constructor(files) {
    this.added = new Map(); this.removed = new Map();   // path -> [{ line, text }], a removed one at the line that took its place
    for (const f of files) {
      const plus = [], minus = [];
      for (const h of f.hunks) {
        let next = h.newStart;
        for (const l of h.lines) {
          if (l.type === '-') { minus.push({ old: l.oldLine, line: Math.max(1, next), text: l.text }); continue; }
          next = l.newLine + 1;
          if (l.type === '+') plus.push({ line: l.newLine, text: l.text });
        }
      }
      if (f.status !== 'deleted') this.added.set(f.path, plus);
      // what is gone is told at the line that was written for it, when there is one
      const near = (x) => plus.find((p) => p.line >= x.line)?.line ?? x.line;
      this.removed.set(f.oldPath || f.path, minus.map((x) => ({ ...x, file: f.path, line: Math.abs(near(x) - x.line) <= minus.length + plus.length && plus.length ? near(x) : x.line })));
    }
  }

  /** Where this change did it: { file, line }, or null when no changed line has to do with it. */
  placeOf(m) {
    const has = (p) => this.added.get(p.path)?.some((x) => x.line === p.line) && { file: p.path, line: p.line };
    const had = (p) => { const x = this.removed.get(p.path)?.find((y) => y.old === p.line); return x && { file: x.file, line: x.line }; };
    const exact = m.by === 'client' ? has(m) : m.asked && (m.asked.old ? had(m.asked) : has(m.asked));
    if (exact) return exact;
    // else the line, in a file this side goes through, that has the name; or the part of the address that went
    const pieces = (t) => (t || '').toLowerCase().split(/[\s/]+/).filter((w) => /^\w[\w-]*$/.test(w)), kept = pieces(m.now), words = m.field ? [m.field] : pieces(m.was).filter((w) => !kept.includes(w));
    // the start of an address can be given in a file that neither side names: `app.use('/api', orders)`
    const elsewhere = m.field ? [] : [...this.added.keys(), ...this.removed.keys()];
    for (const path of new Set([...m.through[m.by], ...elsewhere])) {
      const names = (x) => words.some((w) => new RegExp(`(?<![\\w-])${w}(?![\\w-])`, m.field ? '' : 'i').test(x.text));
      const x = (this.removed.get(path) || []).find(names) || (this.added.get(path) || []).find(names);
      if (x) return { file: x.file || path, line: x.line };
    }
    return null;
  }
}
