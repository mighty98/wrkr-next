// What became of every changed line. A check that says "nothing found" says nothing about a line it never ran, so each
// line that can run ends in one of five answers:
//   different      it ran in the step in which the two versions parted (the finding says how)
//   same           it ran and gave the same: after these steps, and with these values
//   not compared   it ran, and only where the two versions could not be held against each other
//   not reached    everything there was to try was tried, and it did not run: what it needs, or how near it came
//   not finished   it did not run, and there was more to try when the walk came to its limit

/** A case of a condition that never came: `n > 3` was never true. */
const caseText = (u, x = null) => `\`${u.code}\`${x && u.path === x.file && u.line >= x.from && u.line <= x.to ? '' : ` (${u.path}:${u.line})`} was never ${u.is}${u.dear ? `, which would take ${u.dear.times.toLocaleString('en')} times "${u.dear.text}"` : u.over ? ' before the check came to its limit' : ''}`;
/** An answer in words. Lines side by side that have the same one are said as one: a.js:3-7. */
export const answerText = (x) => {
  const at = `${x.file}:${x.from}${x.to > x.from ? `-${x.to}` : ''}`, values = Object.entries(x.values).slice(0, 4).map(([k, l]) => `\`${k}\` was ${few(l, 6)}`);
  if (x.answer === 'different') return `${at} ran, and what came of it is different now (see above).`;
  if (x.answer === 'same') return `${at} ran, and both versions showed the same for what it met. It ran after: ${few(x.after, 3)}.${values.length ? ` Then ${values.join('; ')}.` : ''}${x.alike ? ` With what it met, the code before the change gives the same as the code now: \`${x.alike.was}\` and \`${x.alike.now}\` were never seen to differ${x.alike.at ? `. They differ when ${x.alike.at}, and that never came${x.alike.over ? ' before the check came to its limit' : ''}` : x.alike.none ? `, nor did they for any of the ${x.alike.none} other values tried on them` : ''}.` : ''}${x.unmet?.length ? ` Not met: ${few(x.unmet.map((u) => caseText(u, x)), 4)}. What happens then was not checked.` : ''}`;
  if (x.answer === 'not compared') return `${at} ran, but was not compared, because ${x.why}.`;
  return `${at} did not run${x.answer === 'not finished' ? ' before the check came to its limit' : ''}. ${x.why}.`;
};
/** Of the changed lines that can run: how many there are, and how many of them nobody can say anything about. */
export function tally(answers) {
  const size = (l) => l.reduce((n, x) => n + x.to - x.from + 1, 0);
  return { many: size(answers), missed: size(answers.filter((x) => x.answer !== 'different' && x.answer !== 'same')) };
}
/** The cases that were never met, each once: of the conditions the change itself wrote (own), or of those behind it. */
const cases = (answers, own) => [...new Map(answers.flatMap((x) => x.unmet ?? []).filter((u) => !!u.own === own).map((u) => [`${u.path}:${u.line} ${u.code} ${u.is}`, u])).values()];
/**
 * What was not checked of them, in words, or null: "3 of 11 changed lines were not checked". A condition the change wrote
 * that came out one way only is a change that was checked in part, and so is one that never met the value at which the old
 * and the new code are known to part.
 */
export const missedText = (answers) => { const own = [...new Set(answers.flatMap((x) => (x.alike?.at ? [`it differs from before when ${x.alike.at} (${x.file}:${x.from}), and that never came`] : [])))].concat(cases(answers, true).map((u) => caseText(u))), part = own.length ? `the change was checked only in part: ${few(own, 2)}` : null; return [untold(answers), part].filter(Boolean).join('; ') || null; };
/** Of what the changed lines call, when there is something: "the same for what it met, 2 cases behind it not met". */
export const behindText = (answers) => { const n = cases(answers, false).length; return n ? `the same for what it met, ${n} case${n === 1 ? '' : 's'} behind it not met` : null; };
const untold = (answers) => { const { many, missed } = tally(answers); return !missed ? null : missed < many ? `${missed} of ${many} changed lines ${missed === 1 ? 'was' : 'were'} not checked` : many === 1 ? 'the changed line was not checked' : `none of the ${many} changed lines was checked`; };
const few = (l, n) => `${l.slice(0, n).join(', ')}${l.length > n ? ` and ${l.length - n} more` : ''}`;

/**
 * lines: Map path -> Set of the changed lines as they are now. runs: Map path -> the lines of the file that can run, or null
 * for one that is no code; the others need no answer. ran: what watched the new version (ran.js). walks: the records of the
 * walks (reach.js): what each line ran after where the versions agreed, why they were not held against each other where it
 * ran otherwise, what stood in the way of it, and whether the walk came to its limit. differences: what was found, each with
 * all changed lines it came through (`lines`), judged as meant or not. open: what was seen and not found again (`unsure`),
 * and what there was no time left for (`untried`), as settle gives them (walk.js).
 * Returns [{ file, from, to, answer, after, values, why, unmet, alike }]. unmet: the cases behind it that never came, `own`
 * where the change wrote the condition. alike: { was, now, at, none, over }, when it only met what makes no difference
 * between the two; at, none: where they part, or for how many values they were tried and did not (`parts` in wish.js).
 */
export function answers({ lines, runs = new Map(), ran, walks, differences, open = {} }) {
  const out = [], limit = walks.some((w) => w.stopped);
  const why = (a, key, file) => (a?.leaving ? `It belongs to what the app does in the moment its page is left (${a.leaving}), and this check cannot see that moment` : a?.needs.length ? `It runs only when ${a.needs.join(', and ')}, ${a.over ? 'and nothing had made that so yet' : 'and nothing on the page made that so'}`
    : ran.near.has(key) ? 'The code around it ran, and went another way each time' : !ran.seen.has(file) ? 'No page that was opened loads this file' : a && !a.known ? 'What leads to it could not be read from the code'
      : a?.begins ? `It begins with ${a.begins}, ${a.acted ? 'which was done, and did not lead there' : 'and nothing on the page that could be used does that'}` : 'Nothing that was done leads to it');
  const through = (list, key) => (list ?? []).some((x) => x.lines?.includes(key)), all = (what, key) => [...new Set(walks.flatMap((w) => w[what]?.[key] ?? []))];
  for (const [file, set] of lines) for (const line of [...set].sort((a, b) => a - b)) {
    if (runs.has(file) && !runs.get(file)?.has(line)) continue;
    const key = `${file}:${line}`, aim = walks.flatMap((w) => w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line), did = ran.ran.has(key), after = all('ran_after', key);
    const answer = !did ? (limit || aim?.over ? 'not finished' : 'not reached') : through(differences, key) ? 'different' : after.length && !through(open.untried, key) ? 'same' : 'not compared';
    const open_ = walks.map((w) => (w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line && a.unmet)?.unmet).filter(Boolean), unmet = (open_[0] ?? []).filter((u) => open_.every((l) => l.some((v) => v.code === u.code && v.line === u.line && v.path === u.path && v.is === u.is)));
    const alike = walks.map((w) => (w.lines ?? []).find((a) => a.of === 'the change' && a.path === file && a.line === line && a.apart !== undefined)).filter(Boolean);
    for (const u of unmet) for (let l = u.line; l <= (u.to ?? u.line); l++) if (lines.get(u.path)?.has(l)) u.own = true;
    const x = { file, from: line, to: line, answer, after: answer === 'same' ? after : [], values: answer === 'same' ? Object.fromEntries([...ran.met.get(key) ?? []].map(([k, l]) => [k, [...l]])) : {}, ...(answer === 'same' && unmet.length ? { unmet } : {}), ...(answer === 'same' && alike.length && alike.every((a) => !a.apart) ? { alike: { was: alike[0].was, now: alike[0].now, ...alike[0].parts, ...(alike[0].over ? { over: true } : {}) } } : {}),
      why: !did ? why(aim, key, file) : answer !== 'not compared' ? null : through(open.untried, key) ? 'a difference was seen with it, and there was no time left to do the same once more'
        : through(open.unsure, key) ? 'a difference was seen with it that did not show again' : all('ran_unseen', key).join(', and ') || 'nothing was compared when it ran' };
    const last = out.at(-1), same = (a, b) => a.file === b.file && a.answer === b.answer && a.why === b.why && JSON.stringify([a.after, a.values, a.unmet, a.alike]) === JSON.stringify([b.after, b.values, b.unmet, b.alike]);
    if (last && last.to === line - 1 && same(last, x)) last.to = line; else out.push(x);
  }
  return out;
}
