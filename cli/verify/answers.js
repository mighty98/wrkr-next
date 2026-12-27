// What became of every changed line. A check that says "nothing found" says nothing about a line it never ran, so each
// line that can run ends in one of five answers:
//   different      it ran in the step in which the two versions parted (the finding says how)
//   same           it ran and gave the same: after these steps, and with these values
//   not compared   it ran, and only where the two versions could not be held against each other
//   not reached    everything there was to try was tried, and it did not run: what it needs, or how near it came
//   not finished   it did not run, and there was more to try when the walk came to its limit

import { unreadText } from './parts.js';
import { WHY, besideFindings } from './seen.js';

/** A case of a condition that never came: `n > 3` was never true. */
const caseText = (u, x = null) => {
  const code = `\`${u.code}\`${x && u.path === x.file && u.line >= x.from && u.line <= x.to ? '' : ` (${u.path}:${u.line})`}`;
  if (u.unknown) return u.of === 'throws' ? `whether ${code} ever failed is not known` : u.of === 'list' ? `whether ${code} was ever empty is not known` : `what ${code} came out as is not known`;
  const never = { list: ['was never empty', 'never had anything in it'], loop: ['was never false from the start', 'was never true'], missing: ['was never there', 'was never missing'] }[u.of]?.[Number(u.is)] ?? `was never ${u.is}`;
  return `${code} ${never}${u.dear ? `, which would take ${u.dear.times.toLocaleString('en')} times "${u.dear.text}"` : u.over ? ' before the check came to its limit' : ''}`;
};
/** What the old and the new code of a line give, for what it met and for what else was tried. What was not worked out is said to be so. */
const likeText = ({ was, now, at, none, with: values, all, stopped, unknown, same }) => {
  if (unknown === 'line') return ' What it gives was not held against the code that stood there before.';
  const two = `\`${was}\` and \`${now}\``;
  if (same) return ` ${two} are the same.`;
  if (unknown === 'whole') return ` ${two} are only a part of what is worked out there; whether all of it comes out different was not worked out.`;
  if (unknown === 'both') return ` Whether ${two} give the same was not worked out.`;
  const further = at ? `. They differ when ${at}, which nobody was seen to reach`
    : none ? `, nor did they in ${none.toLocaleString('en')} tr${none === 1 ? 'y' : 'ies'}: ${values}${all ? ', which is every yes and no there is' : ''}${stopped ? '; the time for it was over before all of these were tried together' : ''}`
      : unknown ? '. With which values they would was not worked out' : '';
  return ` With what it met, the code before the change gives the same as the code now: ${two} were never seen to differ${further}.`;
};
/** An answer in words. Lines side by side that have the same one are said as one: a.js:3-7. */
export const answerText = (x) => {
  const at = `${x.file}:${x.from}${x.to > x.from ? `-${x.to}` : ''}`, values = Object.entries(x.values).slice(0, 4).map(([k, l]) => `\`${k}\` was ${few(l, 6)}`);
  if (x.answer === 'different') return `${at} ran, and what came of it is different now (${x.meant ? `the AI holds that for what the change was made for: ${few(x.meant, 2)}` : 'see above'}).`;
  if (x.answer === 'same') return `${at} ran, and both versions showed the same for what it met. It ran after: ${few(x.after, 3)}.${values.length ? ` Then ${values.join('; ')}.` : ''}${x.alike ? likeText(x.alike) : ''}${x.unmet?.length ? ` Not met: ${few(x.unmet.map((u) => caseText(u, x)), 4)}. What happens then was not checked.` : ''}${x.beside ? ` Not settled: ${few(x.beside, 2)}.` : ''}`;
  if (x.answer === 'not compared') return `${at} ran, but was not compared, because ${x.why}.`;
  return `${at} did not run${x.answer === 'not finished' ? ' before the check came to its limit' : ''}. ${x.why}.`;
};
/** Of the changed lines that can run: how many there are, and how many of them nobody can say anything about. */
const size = (l) => l.reduce((n, x) => n + x.to - x.from + 1, 0);
function tally(answers) {
  return { many: size(answers), missed: size(answers.filter((x) => x.answer !== 'different' && x.answer !== 'same')) };
}
/** The cases that were never met, each once: of the conditions the change itself wrote (own), or of those behind it. */
const cases = (answers, own) => [...new Map(answers.flatMap((x) => x.unmet ?? []).filter((u) => !u.unknown && !!u.own === own).map((u) => [`${u.path}:${u.line} ${u.code} ${u.is}`, u])).values()];
/**
 * What was not checked of them, in words, or null: "3 of 11 changed lines were not checked". A condition the change wrote
 * that came out one way only is a change that was checked in part. A value at which the old and the new code part and that
 * never came is in differsText.
 */
const missedText = (answers) => { const own = cases(answers, true).map((u) => caseText(u)), part = own.length ? `the change was checked only in part: ${few(own, 2)}` : null; return [untold(answers), part].filter(Boolean).join('; ') || null; };
/**
 * A value at which the two versions differ and that nobody was seen to reach, or null. Whether it can come is not known. It is no reason for an
 * alarm, and "nothing found" may not stand without it.
 */
const differsText = (answers) => { const l = [...new Set(answers.flatMap((x) => (x.alike?.at ? [`when ${x.alike.at} (${x.file}:${x.from})`] : [])))]; return l.length ? `the versions differ ${few(l, 2)}, which nobody was seen to reach` : null; };
/** How many of them ran without a difference while nobody can say whether the old and the new code give the same there: "2 of 5 changed lines could not be judged". Which ones and why stands with the lines. */
const unjudgedText = (answers) => { const { many } = tally(answers), n = size(answers.filter((x) => x.alike?.unknown)); return !n ? null : n < many ? `${n} of ${many} changed lines could not be judged` : many === 1 ? 'the changed line could not be judged' : `none of the ${many} changed lines could be judged`; };
/** Of what the changed lines call, when there is something: "2 cases behind the change were not met". */
const behindText = (answers) => { const n = cases(answers, false).length; return n ? `${n} case${n === 1 ? '' : 's'} behind the change ${n === 1 ? 'was' : 'were'} not met` : null; };
/** All that is open, each in its words, and only what there is: what stands in the summary of a run. open, meant: what was seen and is no finding (seen.js). unread: the parts of the pages that were not read (parts.js), `hidden` those that were there when the changed code had run, `aside` the others. */
export const openOf = (answers, unread = [], { open, meant } = {}) => ({ ...besideFindings(open, meant), ...Object.fromEntries([...[['partly', missedText], ['differs', differsText], ['unjudged', unjudgedText], ['behind', behindText]].map(([k, f]) => [k, f(answers)]), ['hidden', unreadText(unread.filter((x) => x.ran), 2)], ['aside', unreadText(unread.filter((x) => !x.ran), 2)]].filter(([, x]) => x)) });
/** The same as what stands where nothing was found: null when nothing is open. Where something was seen it says so first, and never that there was nothing. */
export const openText = ({ seen, meant, beside, partly, differs, unjudged, hidden, aside, behind }) => { const l = [seen, meant, beside, partly, differs, unjudged, hidden, aside, !partly && behind].filter(Boolean).join('; '); return l && `${seen || meant || beside ? '' : `no difference seen${partly ? '; ' : ' in what was tried: '}`}${l}` || null; };
/** What was seen beside the findings, or beside what makes a check worth nothing: for behind them, or ''. */
export const seenText = ({ seen, meant, beside, cut }) => { const l = [seen, meant, beside, cut && `not all was checked: ${cut}`].filter(Boolean); return l.length ? `; ${l.join('; ')}` : ''; };
const untold = (answers) => { const { many, missed } = tally(answers); return !missed ? null : missed < many ? `${missed} of ${many} changed lines ${missed === 1 ? 'was' : 'were'} not checked` : many === 1 ? 'the changed line was not checked' : `none of the ${many} changed lines was checked`; };
const few = (l, n) => `${l.slice(0, n).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;

/**
 * lines: Map path -> Set of the changed lines as they are now. instead: Map path -> Set of those that stand where others stood. runs: Map path -> the lines of the file that can run, or null
 * for one that is no code; the others need no answer. ran: what watched the new version (ran.js). walks: the records of the
 * walks (reach.js): what each line ran after where the versions agreed, why they were not held against each other where it
 * ran otherwise, what stood in the way of it, and whether the walk came to its limit. differences: what was found, each with
 * all changed lines it came through (`lines`), judged as meant or not (`severity`). open: what was seen and is neither (seen.js).
 * Returns [{ file, from, to, answer, after, values, why, unmet, alike }]. unmet: the cases behind it that never came, `own`
 * where the change wrote the condition. alike: { was, now, at, none, with, stopped, unknown, over }, when it only met what makes no difference
 * between the two (`same`: ever); at, none: where they part, or for how many values they were tried and did not, `all` when there are no others (trial.js); unknown: what
 * was not worked out: 'values', with which they would differ, 'both', whether they do, 'whole', what comes of all the line works out, or 'line', anything: no one expression is another there.
 */
export function answers({ lines, instead = new Map(), runs = new Map(), ran, walks, differences, open = [] }) {
  const out = [], limit = walks.some((w) => w.stopped);
  const why = (a, key, file) => (a?.leaving ? `It belongs to what the app does in the moment its page is left (${a.leaving}), and this check cannot see that moment` : a?.needs.length ? `It runs only when ${a.needs.join('; or when ')}`
    : ran.near.has(key) ? 'The code around it ran, and went another way each time' : !ran.seen.has(file) ? 'No page that was opened loads this file' : a && !a.known ? 'What leads to it could not be read from the code'
      : a?.begins ? `It begins with ${a.begins}, ${a.acted ? 'which was done, and did not lead there' : 'and nothing on the page that could be used does that'}` : 'Nothing that was done leads to it');
  /** What became of asking whether old and new give the same on a line: of each expression there that is another the most any walk can say, and of these the least certain. */
  const alikeOf = (file, line) => {
    const l = walks.flatMap((w) => w.lines ?? []).filter((a) => a.there?.path === file && a.there.line <= line && line <= a.there.to), sure = ['at', 'none', 'same', 'unknown'], rank = (a) => sure.findIndex((k) => a.parts?.[k] !== undefined);
    if (!l.length) return instead.get(file)?.has(line) ? { unknown: 'line' } : null;
    const left = Object.values(Object.groupBy(l, (a) => JSON.stringify(a.there))).filter((g) => !g.some((a) => a.apart)).map((g) => g.sort((a, b) => rank(a) - rank(b))[0]), a = left.find((x) => x.parts?.at) ?? left.find((x) => x.parts?.unknown) ?? left[0];
    return a ? { was: a.was, now: a.now, ...a.parts, ...(a.over ? { over: true } : {}) } : null;
  };
  const through = (list, key) => (list ?? []).some((x) => x.lines?.includes(key)), all = (what, key) => [...new Set(walks.flatMap((w) => w[what]?.[key] ?? []))];
  for (const [file, set] of lines) for (const line of [...set].sort((a, b) => a - b)) {
    if (runs.has(file) && !runs.get(file)?.has(line)) continue;
    const key = `${file}:${line}`, aim = walks.flatMap((w) => w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line), did = ran.ran.has(key), after = all('ran_after', key);
    const its = open.filter((x) => x.lines.includes(key)), dropped = its.find((x) => WHY[x.why].many), beside = [...new Set(its.filter((x) => !WHY[x.why].many).map((x) => `${x.after}, ${x.what} (${WHY[x.why].one})`))], found = (differences ?? []).filter((d) => d.lines?.includes(key)), meant = found.length && found.every((d) => d.severity === null) ? found.map((d) => d.name) : null;
    const answer = !did ? (limit || aim?.over ? 'not finished' : 'not reached') : through(differences, key) ? 'different' : dropped ? 'not compared' : after.length ? 'same' : 'not compared';
    const open_ = walks.map((w) => (w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line && a.unmet)?.unmet).filter(Boolean), unmet = (open_[0] ?? []).filter((u) => open_.every((l) => l.some((v) => v.code === u.code && v.line === u.line && v.path === u.path && v.is === u.is)));
    const alike = answer === 'same' ? alikeOf(file, line) : null;
    for (const u of unmet) for (let l = u.line; l <= (u.to ?? u.line); l++) if (lines.get(u.path)?.has(l)) u.own = true;
    const x = { file, from: line, to: line, answer, after: answer === 'same' ? after : [], values: answer === 'same' ? Object.fromEntries([...ran.met.get(key) ?? []].map(([k, l]) => [k, [...l]])) : {}, ...(answer === 'same' && unmet.length ? { unmet } : {}), ...(alike ? { alike } : {}), ...(answer === 'different' && meant ? { meant } : {}), ...(answer === 'same' && beside.length ? { beside } : {}),
      why: !did ? why(aim, key, file) : answer !== 'not compared' ? null : dropped ? `a difference was seen with it and not settled: ${WHY[dropped.why].one}` : all('ran_unseen', key).join(', and ') || 'nothing was compared when it ran' };
    const last = out.at(-1), same = (a, b) => a.file === b.file && a.answer === b.answer && a.why === b.why && JSON.stringify([a.after, a.values, a.unmet, a.alike, a.meant, a.beside]) === JSON.stringify([b.after, b.values, b.unmet, b.alike, b.meant, b.beside]);
    if (last && last.to === line - 1 && same(last, x)) last.to = line; else out.push(x);
  }
  return out;
}
