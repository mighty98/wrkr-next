// What a change broke between a request and the route that answers it, told as a person would say it.
//
// Only what fitted before the change and certainly does not after it (engine/graph/ports/since.mjs), and only at a line
// this change wrote or took away. A connection that is not certain is not mentioned.
import { isTest } from '../source/lang.js';
import { RESOLUTION } from './resolution.js';

const KINDS = { string: 'a text', number: 'a number', boolean: 'true or false', list: 'a list', object: 'an object' };
const list = (l) => l.map((x) => `\`${x}\``).join(', ');

/** What stands where, by which side was changed. `at` is the other side's place; `route` the address both speak of. */
const TELL = {
  'not given': {
    title: (m, r) => `${r} does not answer with \`${m.field}\``,
    server: (m, at) => `${at} still reads \`${m.field}\` from the answer.${m.instead.length ? ` The server now sends ${list(m.instead)}.` : ' The server no longer sends it.'}`,
    client: (m, at) => `This now reads \`${m.field}\` from the answer. What the server sends is at ${at}, and that is not in it.`,
    then: 'Whoever reads it gets nothing.',
  },
  'not read': {
    title: (m, r) => `${r} no longer reads \`${m.field}\``,
    server: (m, at) => `${at} still sends \`${m.field}\`.${m.instead.length ? ` The server now reads ${list(m.instead)}.` : ''}`,
    client: (m, at) => `This sends \`${m.field}\`, which the server at ${at} does not read.`,
    then: 'The server goes on as if it had not been sent, or refuses the request.',
  },
  'not sent': {
    title: (m, r) => `${r} is not sent \`${m.field}\``,
    server: (m, at) => `The server now needs \`${m.field}\`, and ${at} does not send it.`,
    client: (m, at) => `The server still reads \`${m.field}\` at ${at}.${m.instead.length ? ` This now sends ${list(m.instead)}, which it does not know.` : ' This no longer sends it.'}`,
    then: 'The server refuses the request, or goes on without the value.',
  },
  'no route': {
    title: (m, r) => `Nothing answers ${r}`,
    server: (m, at) => `${at} still asks for it.${m.now ? ` It is ${m.now} now.` : ''}`,
    client: (m, at) => `This asked for ${m.was} before, which is still at ${at}.`,
    then: 'The request fails: not found.',
  },
  'no method': {
    title: (m, r) => `Nothing answers ${r}`,
    server: (m, at) => `${at} still asks for it.${m.now ? ` It is ${m.now} now.` : ' The address is there, but not for this method.'}`,
    client: (m, at) => `This asked with ${m.was} before, which is still at ${at}. The address does not take this method.`,
    then: 'The request is refused.',
  },
  'other route': {
    title: (m, r) => `${r} goes to another route`,
    server: (m, at) => `${at} still asks for it, and ${m.to.title} takes the request now.`,
    client: (m, at) => `${m.to.title} takes the request now: ${at}.`,
    then: 'The request is answered by code that was written for something else.',
  },
  'other kind': {
    title: (m, r) => `\`${m.field}\` is not the same kind of value on both sides of ${r}`,
    server: (m, at) => `It is ${KINDS[m.is]} at ${at} and ${KINDS[m.asked.is]} on the server now.`,
    client: (m, at) => `It is ${KINDS[m.is]} here now and ${KINDS[m.asked.is]} on the server: ${at}.`,
    then: 'One side works on a value it does not expect.',
  },
};

/** @param broken what engine/graph/change.mjs found; @param files the parsed diff */
export function brokenSides(broken, files) {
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
    const where = other.slice(0, 3).map((x) => `${x.file}:${x.line}`).join(', ') + (other.length > 3 ? ` and ${other.length - 3} more` : ''), several = other.length > 1;
    // what is asked for now is named by the request when the request changed, else by the route it used to reach
    const route = m.by === 'client' ? m.from.title : m.was || m.to?.title || m.from.title;
    if (!where) return null;
    let detail = told[m.by](m, where);
    // the line that changed is not the one that asks: say which does
    if (m.by === 'client' && (at.file !== m.path || at.line !== m.line)) detail = detail.replaceAll('This ', `${m.path}:${m.line} `);
    if (routes.size > 1) detail += ` The same goes for ${routes.size - 1} more address${routes.size > 2 ? 'es' : ''}.`;
    if (several) detail = detail.replace(/ still (asks|sends|reads) /, (_, v) => ` still ${v.slice(0, -1)} `).replace(' does not send it', ' do not send it');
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
