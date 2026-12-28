// What became of every changed line. A check that says "nothing found" says nothing about a line it never ran, so each
// line that can run ends in one of five answers:
//   different      it ran in the step in which the two versions parted (the finding says how)
//   same           it ran and gave the same: after these steps, and with these values
//   not compared   it ran, and only where the two versions could not be held against each other
//   not reached    everything there was to try was tried, and it did not run: what it needs, or how near it came
//   not finished   it did not run, and there was more to try when the walk came to its limit
import { DARK } from './forks.js';


/** Of a condition of which neither way is known, one entry for both. */
const joined = (l) => { const at = (u) => `${u.path}:${u.line} ${u.code} ${u.of}`, both = (u) => u.unknown && l.some((v) => v.unknown && at(v) === at(u) && v.is !== u.is); return l.filter((u) => !both(u) || u.is).map((u) => { if (!both(u)) return u; const { is: _, ...x } = u; return x; }); };
/** A case of a condition that never came: `n > 3` was never true. */
const caseText = (u, x = null) => {
  const code = `\`${u.code}\`${x && u.path === x.file && u.line >= x.from && u.line <= x.to ? '' : ` (${u.path}:${u.line})`}`;
  if (u.unknown && u.is === undefined) return `what ${code} came out as is not known`;
  const ever = { list: ['was ever empty', 'ever had anything in it'], loop: ['was ever false from the start', 'was ever true'], missing: ['was ever there', 'was ever missing'], throws: ['ever went well', 'ever failed'] }[u.of]?.[Number(u.is)] ?? `was ever ${u.is}`, never = ever.replace('ever', 'never');
  if (u.unknown) return `whether ${code} ${ever} is not known`;
  return `${code} ${never}${u.dear ? `, which would take ${u.dear.times.toLocaleString('en')} times "${u.dear.text}"` : u.over ? ' before the check came to its limit' : ''}`;
};
/** What the old and the new code of a line give, for what it met and for what else was tried. What was not worked out is said to be so. */
const likeText = ({ was, now, at, none, with: values, all, stopped, unknown, same, lacks, whole }) => {
  if (whole && at) return ` The whole function around it, old and new, was run by itself: they do another thing when ${at}. No page was seen to differ by it.`;
  if (whole) return ` The whole function around it, old and new, was run by itself, and both did the same in ${none.toLocaleString('en')} tr${none === 1 ? 'y' : 'ies'}: ${values}${stopped ? '; the time for it was over before all of these were tried together' : ''}.${lacks ? ` That is not enough to go by: ${lacks}.` : ''}`;
  if (unknown === 'line') return ' What it gives was not held against the code that stood there before.';
  const two = `\`${was}\` and \`${now}\``;
  if (same) return ` ${two} are the same.`;
  if (unknown === 'whole') return ` ${two} are only a part of what is worked out there; whether all of it comes out different was not worked out.`;
  if (unknown === 'both') return ` Whether ${two} give the same was not worked out.`;
  const further = at ? `. They differ when ${at}, which nobody was seen to reach`
    : none ? `, nor did they in ${none.toLocaleString('en')} tr${none === 1 ? 'y' : 'ies'}: ${values}${all ? ', which is every yes and no there is' : ''}${stopped ? '; the time for it was over before all of these were tried together' : ''}${lacks ? `. That is not enough to go by: ${lacks}` : ''}`
      : unknown ? '. With which values they would was not worked out' : '';
  return ` With what it met, the code before the change gives the same as the code now: ${two} were never seen to differ${further}.`;
};
/** An answer in words. Lines side by side that have the same one are said as one: a.js:3-7. */
export const answerText = (x) => {
  const at = `${x.file}:${x.from}${x.to > x.from ? `-${x.to}` : ''}`, values = Object.entries(x.values).slice(0, 4).map(([k, l]) => `\`${k}\` was ${few(l, 6)}`);
  if (x.answer === 'different') return `${at} ran, and what came of it is different now (${x.meant ? `the AI holds that for what the change was made for: ${few(x.meant, 2)}` : 'see above'}).`;
  if (x.answer === 'same') return `${at} ran, and both versions showed the same for what it met. It ran after: ${few(x.after, 3)}.${values.length ? ` Then ${values.join('; ')}.` : ''}${x.alike ? likeText(x.alike) : ''}${x.unmet?.length ? ` Not met: ${few(joined(x.unmet).map((u) => caseText(u, x)), 4)}. What happens then was not checked.` : ''}${x.beside ? ` Not settled: ${few(x.beside, 2)}.` : ''}`;
  if (x.answer === 'not compared') return `${at} ran, but was not compared, because ${x.why}.`;
  return `${at} did not run${x.answer === 'not finished' ? ' before the check came to its limit' : ''}. ${x.why}.`;
};
/** Of the changed lines that can run: how many there are, and how many of them nobody can say anything about. */
const size = (l) => l.reduce((n, x) => n + x.to - x.from + 1, 0);
const told = (x) => x.answer === 'different' || x.answer === 'same';
function tally(answers) {
  return { many: size(answers), missed: size(answers.filter((x) => !told(x))) };
}
/** The cases that were never met, or of which nobody knows it, each once: of the conditions the change itself wrote (own), or of those behind it. */
const cases = (answers, own) => joined([...new Map(answers.flatMap((x) => x.unmet ?? []).filter((u) => !!u.own === own).map((u) => [`${u.path}:${u.line} ${u.code} ${u.of} ${u.is}`, u])).values()]);
/** What the tries say of a line: 'apart', they part somewhere; 'same', there is nothing to try; 'tried', they did the same, and that is enough to go by; else 'unjudged'. null: it was not asked. */
const verdict = (a) => (!a ? null : a.at ? 'apart' : a.unknown || a.lacks ? 'unjudged' : a.same ? 'same' : a.none ? 'tried' : 'unjudged');
/**
 * What is open about the changed lines, as entries for the list (open.js): those nobody can say anything about; the
 * conditions the change wrote that came out one way only; the values at which the old and the new code part and that never
 * came (whether they can come is not known: no reason for an alarm, and none for a pass); the lines that ran without a
 * difference while nobody can say whether the old and the new code give the same there; and the cases behind the change
 * that were never met, or of which it is not known whether they were; and what was not done again on the way to any of these. Which ones and why stands with the lines.
 */
function openLines(answers) {
  const { many, missed } = tally(answers), of = (n) => (n < many ? `${n} of ${many} changed lines` : many === 1 ? 'the changed line' : `all ${many} changed lines`), at = (l) => ({ lines: l.flatMap((x) => Array.from({ length: x.to - x.from + 1 }, (_, i) => `${x.file}:${x.from + i}`)) });
  const untold = answers.filter((x) => !told(x)), unjudged = answers.filter((x) => verdict(x.alike) === 'unjudged'), apart = answers.filter((x) => verdict(x.alike) === 'apart'), both = (own) => cases(answers, own).map((u) => ({ what: caseText(u), ...(u.unknown ? { shape: u.unknown } : {}), why: u.unknown ? DARK[u.unknown] : own ? 'the change was checked only in part' : 'cases behind the change that were not met' }));
  // (That a step would give the same once more is taken from its having done so twice: evidence, and no proof.)
  const spared = [...new Set([...untold, ...unjudged, ...apart, ...answers.filter((x) => x.unmet)].flatMap((x) => x.spared ?? []))].map((what) => ({ what, why: 'on the way to a changed line this gave the same twice, and was not done again while the page stood as it did then' }));
  return [...(missed ? [{ what: of(missed), why: 'not checked', ...at(untold) }] : []), ...both(true),
    ...apart.map((x) => ({ what: `when ${x.alike.at} (${x.file}:${x.from})`, why: x.alike.whole ? 'the function around the change, run by itself, does another thing there, and no page was seen to differ by it' : 'the versions differ, and nobody was seen to reach it', ...at([x]) })),
    ...(unjudged.length ? [{ what: of(size(unjudged)), why: 'whether the old and the new code give the same was not worked out', ...at(unjudged) }] : []), ...both(false), ...spared];
}
const few = (l, n) => `${l.slice(0, n).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;

/**
 * lines: Map path -> Set of the changed lines as they are now. instead: Map path -> Set of those that stand where others stood. runs: Map path -> the lines of the file that can run, or null
 * for one that is no code; the others need no answer. ran: what watched the new version (ran.js). walks: the records of the
 * walks (reach.js): what each line ran after where the versions agreed, why they were not held against each other where it
 * ran otherwise, what stood in the way of it, and whether the walk came to its limit. differences: what was found, each with
 * all changed lines it came through (`lines`), judged as meant or not (`severity`). open: what was seen and is neither (seen.js).
 * Returns [{ file, from, to, answer, after, values, why, unmet, alike }]. unmet: the cases behind it that never came, `own`
 * where the change wrote the condition. alike: { was, now, at, none, with, stopped, unknown, over }, when it only met what makes no difference
 * between the two (`same`: ever); settled, lacks: is what was tried enough to go by, or what is missing (goals.js, found); at, none: where they part, or for how many values they were tried and did not, `all` when there are no others (trial.js); unknown: what
 * was not worked out: 'values', with which they would differ, 'both', whether they do, 'whole', what comes of all the line works out, or 'line', anything: no one expression is another there. whole: tried was the function around it (whole.js), and it did the same.
 */
export function answers({ lines, instead = new Map(), runs = new Map(), ran, walks, differences, open = [] }) {
  const out = [], limit = walks.some((w) => w.stopped);
  const why = (a, key, file) => (a?.leaving ? `It belongs to what the app does in the moment its page is left (${a.leaving}), and this check cannot see that moment` : a?.needs.length ? `It runs only when ${a.needs.join('; or when ')}`
    : ran.near.has(key) ? 'The code around it ran, and went another way each time' : !ran.seen.has(file) ? 'No page that was opened loads this file' : a && !a.known ? 'What leads to it could not be read from the code'
      : a?.begins ? `It begins with ${a.begins}, ${a.acted ? 'which was done, and did not lead there' : 'and nothing on the page that could be used does that'}` : 'Nothing that was done leads to it');
  /** What became of asking whether old and new give the same on a line: of each expression there that is another the most any walk can say, and of these the least certain. */
  const alikeOf = (file, line) => {
    const l = walks.flatMap((w) => w.lines ?? []).filter((a) => a.there?.path === file && a.there.line <= line && line <= a.there.to), says = (a) => verdict({ ...a.parts }), sure = ['apart', 'tried', 'same', 'unjudged'], rank = (a) => sure.indexOf(says(a)) + (a.parts?.lacks ? 0 : says(a) === 'unjudged' ? (a.parts?.unknown ? 1 : 2) : 0);
    if (!l.length) return instead.get(file)?.has(line) ? { unknown: 'line' } : null;
    const left = Object.values(Object.groupBy(l, (a) => JSON.stringify([a.there, a.was, a.now]))).filter((g) => !g.some((a) => a.apart)).map((g) => g.sort((a, b) => rank(a) - rank(b))[0]), a = ['apart', 'unjudged', 'tried', 'same'].map((v) => left.find((x) => says(x) === v)).find(Boolean);
    return a ? { was: a.was, now: a.now, ...a.parts, ...(a.over ? { over: true } : {}) } : null;
  };
  const through = (list, key) => (list ?? []).some((x) => x.lines?.includes(key)), all = (what, key) => [...new Set(walks.flatMap((w) => w[what]?.[key] ?? []))];
  for (const [file, set] of lines) for (const line of [...set].sort((a, b) => a - b)) {
    if (runs.has(file) && !runs.get(file)?.has(line)) continue;
    const key = `${file}:${line}`, aim = walks.flatMap((w) => w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line), did = ran.ran.has(key), after = all('ran_after', key);
    const its = open.filter((x) => x.lines.includes(key)), dropped = its.find((x) => x.apart), beside = [...new Set(its.filter((x) => !x.apart).map((x) => `${x.after}, ${x.what} (${x.why})`))], found = (differences ?? []).filter((d) => d.lines?.includes(key)), meant = found.length && found.every((d) => d.severity === null) ? found.map((d) => d.name) : null;
    const answer = !did ? (limit || aim?.over ? 'not finished' : 'not reached') : through(differences, key) ? 'different' : dropped ? 'not compared' : after.length ? 'same' : 'not compared';
    const open_ = walks.map((w) => (w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line && a.unmet)?.unmet).filter(Boolean), unmet = (open_[0] ?? []).map((u) => { const l = open_.map((w) => w.find((v) => v.code === u.code && v.line === u.line && v.path === u.path && v.of === u.of && v.is === u.is)); return l.every(Boolean) ? { ...(l.find((v) => v.unknown) ?? u) } : null; }).filter(Boolean);
    const alike = answer === 'same' ? alikeOf(file, line) : null, spared = [...new Set(walks.flatMap((w) => w.lines ?? []).filter((a) => (a.of === 'the change' && a.path === file && a.line === line) || (a.there?.path === file && a.there.line <= line && line <= a.there.to)).flatMap((a) => a.spared ?? []))];
    for (const u of unmet) for (let l = u.line; l <= (u.to ?? u.line); l++) if (lines.get(u.path)?.has(l)) u.own = true;
    const x = { file, from: line, to: line, answer, after: answer === 'same' ? after : [], values: answer === 'same' ? Object.fromEntries([...ran.met.get(key) ?? []].map(([k, l]) => [k, [...l]])) : {}, ...(answer === 'same' && unmet.length ? { unmet } : {}), ...(alike ? { alike } : {}), ...(answer === 'different' && meant ? { meant } : {}), ...(answer === 'same' && beside.length ? { beside } : {}), ...(spared.length ? { spared } : {}),
      why: !did ? why(aim, key, file) : answer !== 'not compared' ? null : dropped ? `a difference was seen with it and not settled: ${dropped.why}` : all('ran_unseen', key).join(', and ') || 'nothing was compared when it ran' };
    const last = out.at(-1), same = (a, b) => a.file === b.file && a.answer === b.answer && a.why === b.why && JSON.stringify([a.after, a.values, a.unmet, a.alike, a.meant, a.beside, a.spared]) === JSON.stringify([b.after, b.values, b.unmet, b.alike, b.meant, b.beside, b.spared]);
    if (last && last.to === line - 1 && same(last, x)) last.to = line; else out.push(x);
  }
  return out;
}

/** What was tried, in words. l: [{ none, with, whole }]; at: where, when it is not all of the change. */
const triedText = (l, at = '') => { const tries = l.reduce((n, a) => n + a.none, 0); return `${at}the old and the new code${l[0].whole ? ' of the function around the change' : ''} gave the same in ${tries.toLocaleString('en')} tr${tries === 1 ? 'y' : 'ies'}, with the values this app had and those next to them, and everything read there, of a list at least one place, was seen with a value: ${l[0].with}${l.length > 1 ? `, and so on in ${l.length - 1} more place${l.length > 2 ? 's' : ''}` : ''}`; };

/** Of what the walks say, the places where the old and the new code were found to give the same and nowhere another, each once. */
const agreed = (l) => [...new Map(Object.values(Object.groupBy(l, (a) => JSON.stringify([a.there, a.was, a.now]))).flatMap((g) => {
  const good = g.filter((a) => ['tried', 'same'].includes(verdict(a.parts))), done = good.find((a) => a.span) ?? good[0];
  return done && !g.some((a) => a.apart || verdict(a.parts) === 'apart') ? [[JSON.stringify([done.there.path, done.span ?? [done.there, done.was, done.now]]), done]] : [];
})).values()];

/**
 * Where the change stands, and the one place that decides it: { open, rests }. open: what is open about the changed lines
 * (openLines). rests: { text, whole }, what a pass would rest on. whole: the change as a whole is settled, and whatever nobody
 * tried stands apart. Without it, a line that is not open because its tries gave the same is named here with the tries of every place on it, so that
 * none leaves the list without being told. null when nothing rests on tries. answers: what became of the lines; the others as below.
 */
export function standing({ answers, seen = [], ...change }) {
  const all = settled({ ...change, open: seen }), tried = answers.filter((x) => verdict(x.alike) === 'tried');
  const its = agreed((change.walks ?? []).flatMap((w) => w.lines ?? []).filter((a) => a.there && tried.some((x) => x.file === a.there.path && a.there.line <= x.to && x.from <= a.there.to))).filter((a) => verdict(a.parts) === 'tried');
  return { open: openLines(answers), rests: all ? { ...all, whole: true } : its.length ? { text: triedText(its.map((a) => a.parts), `at ${few(tried.map((x) => `${x.file}:${x.from}${x.to > x.from ? `-${x.to}` : ''}`), 4)}, `) } : null };
}
/**
 * Can the old and the new code of this change give something different at all? Whatever nobody tried matters only if they
 * can. Where every place that is another was seen running, was worked out in both versions for more than what was met and
 * gave the same (goals.js, found), and what is around these places is one and the same program, no step is left that could
 * make a difference as far as that was tried. Then { text }, what was tried and how; else null, and all stays open.
 *
 * What it promises, and no more: the same in N tries, with the values this app had and those next to them, and everything
 * the code reads there, of a list at least one place, was given to it and seen with a value. Trying is no proof: a value nobody had may part the two. So
 * the text always says how many tries, and with what. (Only of the same program there is nothing to try.)
 *
 * files: the changed files as [{ path, was, now }], their paths in both versions, without those that say nothing to an app.
 * walks: as above. open: what was seen to differ and is not settled: with one of these nothing is settled. same(path, places, was): is
 * the file the same program but for these places, [[from, to] before, [from, to] now]?
 */
function settled({ files, walks, open, same }) {
  if (!walks.length || open.some((x) => x.led !== false)) return null;
  const all = walks.flatMap((w) => w.lines ?? []).filter((a) => a.there), told = [];
  for (const { now, was } of files) {
    if (!now || !was) return null;
    const mine = agreed(all.filter((a) => a.there.path === now)).filter((a) => a.span);
    if (!same(now, mine.map((a) => a.span), was)) return null;
    told.push(...mine.filter((a) => verdict(a.parts) === 'tried'));
  }
  return { text: told.length ? triedText(told.map((a) => a.parts)) : 'the old and the new code are the same program' };
}
