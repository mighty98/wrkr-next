// Does the reason somebody gave for an earlier finding hold for today's? Asked for every check, in one place, by an AI
// that may look things up (engine/review/src/check/dismissed.js). The same finding in unchanged code (learnings.js
// `isSame`) stays dismissed whether or not anybody can be asked; it is asked about all the same, because its reason may
// rest on something elsewhere that is no longer so.
import { isSame, readLearnings } from './learnings.js';

export const NOBODY = 'there is no AI to ask';

/**
 * @param findings with what each is to the letter (learnings.js `exactly`)
 * @param ask (args, input, env) => { code, stdout, stderr }: the review engine as a program
 * @param who () => { source, env }: who runs the AI
 * @param target { path, base, head } of the report the findings are from
 * @param at the commit whose learnings count: on a pull request in CI its base, never its own copy (ci-base.js)
 * @returns { by: { [finding id]: { id, reason, because?, line? } } the dismissed ones (without `because`: the same one),
 *   again: the same for those shown again as their reason no longer holds, failed: why nobody could say, usd, ai }
 */
export async function heldBefore({ root, findings, target, who, ask, at = process.env.WRKR_CONFIG_REF || null }) {
  const cases = readLearnings(root, at), by = {}, again = {}, same = {};
  for (const f of findings) { const l = cases.find((x) => isSame(f, x)); if (l) { same[f.id] = l.id; by[f.id] = { id: l.id, reason: l.reason }; } }
  if (!cases.length || !findings.length) return { by, again };
  try {
    const ai = await who();
    if (ai.source === 'none') return { by, again, failed: NOBODY };
    const r = await ask(['dismissed', '--path', target?.path ?? root, ...(target?.head ? ['--head', target.head] : []), ...(target?.base ? ['--base', target.base] : [])], JSON.stringify({ findings, cases, same }), ai.env);
    let said = null;
    try { said = JSON.parse(r.stdout); } catch { /* below */ }
    if (!said) return { by, again, failed: `the question could not be asked: ${(r.stderr ?? '').trim().split('\n').at(-1)?.slice(0, 300) || 'no answer'}` };
    for (const h of said.held) {
      const l = cases.find((x) => x.id === h.case), says = l && { id: l.id, reason: l.reason, because: h.because, ...(h.line ? { line: h.line } : {}) };
      if (!says) continue;
      if (h.holds) by[h.id] ??= says;
      else if (same[h.id] === l.id) { delete by[h.id]; again[h.id] = says; }
    }
    return { by, again, failed: said.failed, usd: said.cost?.total_usd ?? 0, ai };
  } catch (e) { return { by, again, failed: `the question could not be asked: ${String(e.message ?? e).split('\n')[0]}` }; }
}
