// Where everything ends that the call check has to do with. Each changed function is entered here before anything is tried
// with it, each difference when it is seen, and what the user is told is written from here alone. So nothing can go
// missing without a word: what got no end is told as lost, a fault of ours.
//
// A difference ends as one of three:
//   told    a finding names it
//   meant   the AI judged it as meant, with its reason
//   open    neither, with the reason why
// A function ends as its differences do, the first of these three that one of them has. One without a difference ends as
//   same    called on both versions, and every answer that could be compared was the same; `but` says which could not
//   open    not compared, with the reason why
//   idle    nothing in the change is code: only comments, types or brackets

/** Why something was not compared, for one and for several. */
export const WHY = {
  fails: ['it fails on every input outside the app', 'they fail on every input outside the app'],
  base: ['the base could not be checked out', 'the base could not be checked out'],
  nothing: ['there is nothing to call it with (no literal calls in the repo, and nothing read of its arguments)', 'there is nothing to call them with (no literal calls in the repo, and nothing read of their arguments)'],
  unnamed: ['no export of its file leads to it, and none of another file within 3 calls', 'no export of their file leads to them, and none of another file within 3 calls'],
  unreached: ['no export of its file leads to it', 'no export of their file leads to them'],
  unrun: ['it was called, and no call whose answers were compared ran the change in it', 'they were called, and no call whose answers were compared ran the change in them'],
  unseen: ['it gave nothing back, and nothing it did was seen', 'they gave nothing back, and nothing they did was seen'],
  longer: ['a call of it took longer on one version than it was waited for', 'calls of them took longer on one version than they were waited for'],
  endless: ['no call of it came to an end in the time a call has', 'no call of them came to an end in the time a call has'],
  added: ['it is not there before the change', 'they are not there before the change'],
  gone: ['it is not there any more with the change', 'they are not there any more with the change'],
  neither: ['it was not found in either version once the file was loaded', 'they were not found in either version once their file was loaded'],
  load: ['its file could not be loaded outside the app', 'their files could not be loaded outside the app'],
  unsteady: ['its file loaded in one try and not in another', 'their files loaded in one try and not in another'],
  silent: ['the program stopped before it gave an answer', 'the program stopped before they gave an answer'],
  away: ['the tests do not come to it here', 'the tests do not come to them here'],
  line: ['no call whose answers were compared ran it', 'no call whose answers were compared ran them'],
  said: ['it stands outside every function, and no call whose answers were compared read what it says', 'they stand outside every function, and no call whose answers were compared read what they say'],
  blind: ['whether it ran cannot be told', 'whether they ran cannot be told'],
  constants: ['the change in it reaches no exported function', 'the change in them reaches no exported function'],
  other: ['nothing here compares a file of its kind', 'nothing here compares files of their kind'],
  grammar: ['it could not be read as code', 'they could not be read as code'],
  time: ['the time for it was over', 'the time for them was over'],
  unmade: ['it could not be made', 'they could not be made'],
  once: ['what differs in it is not the same twice on one version either', 'what differs in them is not the same twice on one version either'],
  otherwise: ['it fails on every input outside the app, and not as it did before', 'they fail on every input outside the app, and not as they did before'],
  differs: ['a single call of it already answers differently', 'a single call of them already answers differently'],
};
/** The same for a number of things one check does not go beyond. */
export const beyond = (n, what) => [`it is beyond the ${n} ${what}`, `they are beyond the ${n} ${what}`];

// What is entered: how it is called when there is one or several of it, and what it means that it was not compared.
const KINDS = {
  export: ['changed export', 'changed exports', 'not checked'],
  function: ['changed function', 'changed functions', 'not checked'],
  file: ['changed file', 'changed files', 'not called'],
  line: ['changed line', 'changed lines', 'not compared'],
  names: ['changed file', 'changed files', 'not looked through for names it imports that are not there'],
  probe: ['AI probe', 'AI probes', 'showed nothing'],
  object: ['object', 'objects', 'not used in sequences to the end'],
};
const count = (n, [one, more]) => `${n} ${n === 1 ? one : more}`;
/** The first few, and how many more there are (all of them are in the result). */
const some = (list, n = 4) => `${list.slice(0, n).join('; ')}${list.length > n ? `; and ${list.length - n} more` : ''}`;

const endOf = (d) => d.end ?? { is: 'open', why: 'as nobody looked at it, a fault of ours' };

// What is compared of a call: value, printed and effects in calls.js `kindOf`.
const ALIKE = 'what they returned, printed, wrote, sent and left behind was alike on base and head', PARTLY = 'alike as far as they were compared';

export class Ends {
  things = [];
  #tried = new Map();   // what a check stopped at -> [names]

  /** Something that has to come to an end: { kind (see KINDS), name, file, lines: the changed lines it hangs on, `file:line` }. Its `differences` are added with `differ`. */
  enter(kind, name, file, lines = []) { const it = { kind, name, file, lines, end: null, inputs: 0, but: [], also: [], differences: [] }; this.things.push(it); return it; }

  /** `why`: one of WHY; `detail`: what is known of this one. The first end that is given stays. */
  open(it, why, detail = '') { it.end ??= { is: 'open', why, detail }; }

  /** Called with `inputs`, all the same but for what `but` says; `also`: what is no answer, and nothing open either. */
  same(it, inputs = 0, but = [], also = []) { it.end ??= { is: 'same' }; it.inputs += inputs; it.but.push(...but); it.also.push(...also); }

  /** Its answers were the same, and that says nothing about the change. What of them was not compared may be why. */
  unrun(it) { if (it.end?.is === 'same') it.end = { is: 'open', why: WHY.unrun, detail: it.but.join(', ') }; }

  /** There was more to try than was tried: `what` in words, for one thing by its name or for the check as a whole. */
  more(what, name) { const l = this.#tried.get(what) ?? this.#tried.set(what, []).get(what); if (name && !l.includes(name)) l.push(name); }

  idle(it) { it.end ??= { is: 'idle' }; }

  differ(it, d) { it.differences.push(d); }

  /** Where one thing ended: { is, why?, detail? }. */
  endOf(it) {
    const of = it.differences.map(endOf);
    return ['told', 'open', 'meant'].map((is) => of.find((e) => e.is === is)).find(Boolean) ?? it.end ?? { is: 'lost' };
  }

  /** All of it, as it is told: [text]. */
  notes() {
    const out = [], by = Map.groupBy(this.things, (x) => { const { is } = this.endOf(x); return x.differences.length ? `differs ${is}` : is; }), of = (k) => by.get(k) ?? [];
    const named = (list) => [...Map.groupBy(list, (x) => x.kind)].map(([kind, l]) => count(l.length, KINDS[kind])).join(' and ');
    const called = (list) => `${named(list)} called with ${list.reduce((n, x) => n + x.inputs, 0)} inputs`, asked = (list) => list.filter((x) => x.kind !== 'object');
    // (What an object showed in a sequence is told of the changed function in it.)
    const [told, meant, open] = ['told', 'meant', 'open'].map((is) => of(`differs ${is}`).filter((x) => x.kind !== 'object')), differ = [...told, ...meant, ...open];
    if (differ.length) out.push(`${named(differ)} answer${differ.length === 1 ? 's' : ''} differently on head: ${told.length} told, ${meant.length} judged as meant, ${open.length} open`);
    if (meant.length) out.push(`judged as meant by the AI: ${some(meant.map((x) => `${x.name} (${some(x.differences.map((d) => `${d.text}${d.end.why ? `. Its reason: ${d.end.why}` : ''}`), 2)})`))}`);
    const left = (x) => {
      const l = x.differences.filter((d) => endOf(d).is === 'open'), n = x.differences.length - l.length;
      return `${x.name} (${[...(n ? [`${n} of ${x.differences.length} differences judged as meant`] : []), ...[...Map.groupBy(l, (d) => endOf(d).why)].map(([why, m]) => `${m.length} not, ${why}: ${m[0].text}${m.length > 1 ? ` And ${m.length - 1} more.` : ''}`)].join('; ')})`;
    };
    if (open.length) out.push(`answers differently, and not all of it was judged: ${some(open.map(left))}`);
    const same = asked(of('same')), clean = same.filter((x) => !x.but.length), partly = same.filter((x) => x.but.length), objects = of('same').filter((x) => x.kind === 'object');
    if (clean.length) out.push(`${called(clean)}: ${ALIKE}`);
    if (partly.length) out.push(`${called(partly)}: ${PARTLY}: ${some(partly.map((x) => `${x.name} (${x.but.join(', ')})`))}`);
    const more = differ.filter((x) => x.but.length), none = asked(this.things).filter((x) => x.also.length);
    if (more.length) out.push(`also not compared: ${some(more.map((x) => `${x.name} (${x.but.join(', ')})`))}`);
    if (none.length) out.push(`not every input is a call: ${some(none.map((x) => `${x.name} (${x.also.join(', ')})`))}`);
    if (of('idle').length) out.push(`${named(of('idle'))} with nothing to run in the change, only comments, types or brackets (${some(of('idle').map((x) => x.name))})`);
    if (objects.length) out.push(`${count(objects.length, KINDS.object)} used in sequences of up to 3 calls: what these returned, printed and asked for was alike on base and head${objects.some((x) => x.but.length) ? ` as far as they were compared: ${some(objects.filter((x) => x.but.length).map((x) => `${x.name} (${x.but.join(', ')})`))}` : ''}`);
    // (An object whose function has a finding: that says it already.)
    for (const l of Map.groupBy(of('open').filter((x) => !x.told || this.endOf(x.told).is !== 'told'), (x) => `${x.kind} ${this.endOf(x).why[1]}`).values()) {
      const { why } = this.endOf(l[0]), kind = KINDS[l[0].kind];
      out.push(`${count(l.length, kind)} ${kind[2]}, ${why[Number(l.length > 1)]} (${some(l.map((x) => { const { detail } = this.endOf(x); return detail ? `${x.name}: ${detail}` : x.name; }))})`);
    }
    if (of('lost').length) out.push(`${named(of('lost'))} lost by this check, a fault of ours: ${some(of('lost').map((x) => x.name))}. Nothing is said about whether ${of('lost').length === 1 ? 'it still works' : 'they still work'}`);
    for (const [what, names] of this.#tried) out.push(`${what}${names.length ? ` (${some(names)})` : ''}`);
    return out.map((x) => `calls: ${x}`);
  }

  /** What is of the change. (A probe the AI wrote is one more try, and an object whose function has a finding is told with it.) */
  #mine() { return this.things.filter((x) => x.kind !== 'probe' && !(x.told && this.endOf(x.told).is === 'told')); }

  /** Each thing that was not compared, or only in part, or that differs and was not judged: [{ what, why, lines (where they are known) }]. */
  unsettled() {
    return this.#mine().flatMap((x) => {
      const { is, why, detail } = this.endOf(x), at = x.lines.length ? { lines: x.lines } : {}, name = x.kind === 'line' || x.name === x.file ? x.name : `${x.name} in ${x.file}`;
      const of = x.differences.map((d) => ({ d, end: endOf(d) })).filter(({ end }) => end.is === 'open').map(({ d, end }) => ({ what: d.text, why: end.why, ...at }));
      if (is === 'lost') return [{ what: name, why: 'lost by this check, a fault of ours', ...at }];
      if (is === 'open' && !of.length) return [{ what: detail ? `${name} (${detail})` : name, why: Array.isArray(why) ? why[0] : why, ...at }];
      return [...of, ...(x.but.length ? [{ what: `${name} (${x.but.join(', ')})`, why: 'compared only in part', ...at }] : [])];
    });
  }

  /** What was compared, in one line for a person; null when no call answered. */
  compared() {
    const same = this.#mine().filter((x) => this.endOf(x).is === 'same'), n = same.reduce((sum, x) => sum + x.inputs, 0);
    return n ? `${count(n, ['call', 'calls'])}: ${same.some((x) => x.but.length) ? PARTLY : ALIKE}` : null;
  }

  /** How much of the change was not compared, as it stands behind "nothing found, but", or null when all of it was. */
  left() {
    const mine = this.#mine(), is = (x) => this.endOf(x).is;
    const of = (list, says) => [...Map.groupBy(list, (x) => x.kind)].map(([kind, l]) => `${count(l.length, KINDS[kind])} ${l.length === 1 ? 'was' : 'were'} ${says(KINDS[kind])}`);
    const parts = [...of(mine.filter((x) => ['open', 'lost'].includes(is(x))), (kind) => kind[2]), ...of(mine.filter((x) => ['same', 'meant'].includes(is(x)) && x.but.length), () => 'compared only in part')];
    return parts.length ? parts.join(', ') : null;
  }

  /** How many changed exports and probes that answer differently ended how, and the end of everything: { told, meant, open, all }. */
  result() {
    const all = this.things.map((x) => { const { is, why, detail } = this.endOf(x); return { kind: x.kind, name: x.name, file: x.file, end: is, ...(why ? { why: Array.isArray(why) ? why[0] : why } : {}), ...(detail ? { detail } : {}), inputs: x.inputs, ...(x.handed ? { handed: x.handed } : {}), ...(x.but.length ? { but: x.but } : {}), differences: x.differences.length }; });
    const differ = all.filter((x) => x.differences && x.kind !== 'object');
    return { ...Object.fromEntries(['told', 'meant', 'open'].map((is) => [is, differ.filter((x) => x.end === is).length])), all };
  }
}

const s = (n) => (n === 1 ? 's' : '');
const REST = {
  unread: (n, all, list) => `${n} of ${all} answers hold${s(n)} what cannot be read (${[...new Set(list.flatMap((r) => r.what))].slice(0, 4).join(', ')})`,
  beside: (n, all, list) => `${n} of ${all} answers ${n === 1 ? 'is' : 'are'} the same but for ${[...new Set(list.flatMap((r) => r.what))].join(' and ')}`,
  chance: (n, all) => `${n} of ${all} answers hold${s(n)} what is not the same twice on one version`,
  unsteady: (n, all) => `${n} of ${all} inputs do not end the same way twice on one version`,
  later: (n, all) => `${n} of ${all} calls left something for later that fails on both versions`,
  otherwise: (n, all) => `${n} of ${all} inputs fail${s(n)} on both versions, not in the same way`,
  unanswered: (n, all) => `${n} of ${all} inputs got no answer, the program had stopped`,
  endless: (n, all) => `${n} of ${all} calls did not come to an end in the time a call has`,
  longer: (n, all, [{ what }]) => `${n} of ${all} calls took longer on one version than ${n === 1 ? 'it was' : 'they were'} waited for (${what})`,
  goesOn: (n, all) => `${n} of ${all} calls began something that still went on when it was no longer waited for`,
  once: (n, all) => `${n} of ${all} inputs are a call from a test that comes to it in one version only`,
  apart: (n, all) => `${n} of ${all} inputs gave the two versions different things to begin with`,
  forbidden: (n, all) => `${n} of ${all} inputs answer${s(n)} differently, and the types do not allow ${n === 1 ? 'it' : 'them'}`,
};
/** What of the answers to one function's inputs (calls.js compareRuns) was not compared, in words: [text]. */
export const restOf = (rows) => [
  ...Object.entries(REST).flatMap(([end, says]) => { const l = rows.filter((r) => (r.once ? 'once' : r.end) === end); return l.length ? [says(l.length, rows.length, l)] : []; }),
  // (What came of that is out of sight here: it is no difference of the answers, and they are not all there is.)
  ...[['handed', (n, all, [{ handed }]) => `${n} of ${all} calls handed something else to code outside the project, and what came of that was not seen: ${handed}`],
    ['vague', (n, all) => `what ${n} of ${all} calls handed to code outside the project is not the same twice on one version`],
    ['unwatched', (n, all) => `what ${n} of ${all} calls handed to code outside the project is not known`],
    ['much', (n, all) => `${n} of ${all} calls handed more to code outside the project than was looked at`]].flatMap(([key, says]) => { const l = rows.filter((r) => r[key]); return l.length ? [says(l.length, rows.length, l)] : []; }),
];
/** Which of the inputs were no call at all: [text]. */
export const noneOf = (rows) => { const n = rows.filter((r) => r.end === 'away' && !r.once).length; return n ? [`${n} of ${rows.length} inputs are a call from a test that does not come to it, or gives it nothing new`] : []; };
