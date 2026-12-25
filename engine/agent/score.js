// The agent-readiness score: 0-100 and a grade, from site checks (the front
// door) and per-state operability (every reached state, signed in included).
//
// Points: the site part is worth SITE_POINTS, operability STATE_POINTS. Inside
// each part a check earns weight x score / (sum of weights of the checks that
// apply): a check that does not apply ("na") hands its weight to the others,
// and informational checks carry none. Operability is the mean over states,
// each state weighted equally. With no states (nothing rendered), the site
// part is the whole score. Caps (a bot wall, an empty no-JS shell, hidden
// prompt injection) bound the total and say why.
//
// Grade bands are Ora's (ora.ai methodology), so the two read the same way.

export const SITE_POINTS = 40;
export const STATE_POINTS = 60;
export const GRADES = [['A+', 95], ['A', 86], ['B', 70], ['C', 48], ['D', 28], ['F', 0]];
export const gradeOf = (n) => GRADES.find(([, min]) => n >= min)[0];

const applies = (c) => c.weight > 0 && c.score !== null && c.score !== undefined && (c.status === 'pass' || c.status === 'partial' || c.status === 'fail');

export function scoreAll({ site = [], states = [] }) {
  const siteScored = site.filter(applies);
  const sw = siteScored.reduce((a, c) => a + c.weight, 0);
  const statesScored = states.filter((s) => s.score !== null && s.score !== undefined);
  const parts = [];
  const siteFrac = sw ? siteScored.reduce((a, c) => a + c.weight * c.score, 0) / sw : null;
  const stateFrac = statesScored.length ? statesScored.reduce((a, s) => a + s.score, 0) / statesScored.length : null;
  const sitePts = siteFrac === null ? 0 : stateFrac === null ? SITE_POINTS + STATE_POINTS : SITE_POINTS;
  const statePts = stateFrac === null ? 0 : siteFrac === null ? SITE_POINTS + STATE_POINTS : STATE_POINTS;
  // Per-check points, so the report can show where every point went.
  for (const c of site) {
    const max = applies(c) ? (sitePts * c.weight) / sw : 0;
    c.points = { max: round(max), earned: round(applies(c) ? max * c.score : 0) };
  }
  if (siteFrac !== null) parts.push({ part: 'site', max: sitePts, earned: round(sitePts * siteFrac) });
  if (stateFrac !== null) parts.push({ part: 'states', max: statePts, earned: round(statePts * stateFrac), states: statesScored.length });
  let total = parts.reduce((a, p) => a + p.earned, 0);
  const caps = [...site.filter((c) => c.cap).map((c) => ({ ...c.cap, check: c.id })), ...states.flatMap((s) => (s.caps ?? []).map((cap) => ({ ...cap, state: s.key })))];
  const raw = Math.round(total);
  for (const cap of caps) total = Math.min(total, cap.max);
  const score = Math.round(total);
  return { score, grade: gradeOf(score), uncapped: raw, caps, parts };
}

/**
 * How much of a score was judged: { of, judged, by, note }. of: the checks of a screen. by: who read the ones that need reading
 * (null: nobody). note: in words, null when all were judged. The checks that nobody judged are in no score, so a score says so
 * wherever it is shown.
 */
export function judgedOf(states, ids) {
  const all = states.flatMap((s) => s.checks ?? []), open = [...new Set(all.filter((c) => c.open?.length).map((c) => c.id))], none = open.filter((id) => !all.some((c) => c.id === id && c.score !== null)), part = open.filter((id) => !none.includes(id));
  if (!all.length) return { of: ids.length, judged: 0, by: null, note: null };
  const say = (l, w) => `${l.length} of ${ids.length} checks of its screens ${w} (${l.map((id) => all.find((c) => c.id === id).title.toLowerCase()).join('; ')})`;
  return { of: ids.length, judged: ids.length - none.length, by: all.find((c) => c.by)?.by ?? null, note: [none.length ? say(none, 'not judged') : '', part.length ? say(part, 'judged in part') : ''].filter(Boolean).join(', ') || null };
}
/** The score in words, never without what is not in it. */
export const scoreText = (r) => `${r.score}/100, grade ${r.grade}${r.uncapped !== undefined && r.uncapped !== r.score ? ` (capped from ${r.uncapped})` : ''}${r.judged?.note ? `, ${r.judged.note}` : ''}`;
/**
 * Two results of one app beside each other: { was, is, why } where why says what was counted in one and not in the other. Then
 * nothing is said of better or worse. Before 25 December 2026 names were judged by a list of 50 English words (no `judged` in it).
 */
export function compared(before, now) {
  const how = (r) => (!r.judged ? 'by a list of English words' : r.judged.by ? `by ${r.judged.by}` : null), read = 'whether the names of controls say what they do', [a, b] = [how(before), how(now)];
  const why = a === b ? null : `${read} was ${a ? `judged ${a}` : 'not judged'} then and is ${b ? `judged ${b}` : 'not judged'} now`;
  return { was: before.score, is: now.score, why };
}

const round = (n) => Math.round(n * 10) / 10;

// Operability check averages over states (for the summary table).
export function stateCheckSummary(states) {
  const by = new Map();
  for (const s of states) for (const c of s.checks ?? []) {
    if (c.score === null) continue;
    const m = by.get(c.id) ?? { id: c.id, title: c.title, weight: c.weight, n: 0, sum: 0, failing: [] };
    m.n++; m.sum += c.score;
    if (c.score < 0.999) m.failing.push(s.key);
    by.set(c.id, m);
  }
  return [...by.values()].map((m) => ({ ...m, mean: m.sum / m.n }));
}
