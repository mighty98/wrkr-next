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
 * @returns { by: Map finding -> { id, reason, because?, line?, page?, added? } the dismissed ones (without `because`: the same one; `page`: where the line was seen, when it is not a file's;
 *   `added`: the line is one this change brings, or 'not known'),
 *   again: the same, with when it was said, for those shown again as their reason no longer holds, failed: why nobody could say, usd, ai }
 */
export async function heldBefore({ root, findings, target, who, ask, at = process.env.WRKR_CONFIG_REF || null }) {
  const cases = readLearnings(root, at), by = new Map(), again = new Map(), same = {};
  findings.forEach((f, n) => { const l = cases.find((x) => isSame(f, x)); if (l) { same[n] = l.id; by.set(f, { id: l.id, reason: l.reason }); } });
  if (!cases.length || !findings.length) return { by, again };
  try {
    const ai = await who();
    if (ai.source === 'none') return { by, again, failed: NOBODY };
    const r = await ask(['dismissed', '--path', target?.path ?? root, ...(target?.head ? ['--head', target.head] : []), ...(target?.base ? ['--base', target.base] : [])], JSON.stringify({ findings, cases, same }), ai.env);
    let said = null;
    try { said = JSON.parse(r.stdout); } catch { /* below */ }
    if (!said) return { by, again, failed: `the question could not be asked: ${(r.stderr ?? '').trim().split('\n').at(-1)?.slice(0, 300) || 'no answer'}` };
    for (const h of said.held) {
      const f = findings[h.n], l = cases.find((x) => x.id === h.case), says = l && { id: l.id, reason: l.reason, because: h.because, ...(h.line ? { line: h.line } : {}), ...(h.page ? { page: h.page } : {}), ...(h.added ? { added: h.added } : {}) };
      if (!says || !f) continue;
      if (h.holds) { if (!by.has(f)) by.set(f, says); } else if (same[h.n] === l.id) { by.delete(f); again.set(f, { ...says, at: l.at ?? null }); }
    }
    return { by, again, failed: said.failed, usd: said.cost?.total_usd ?? 0, ai };
  } catch (e) { return { by, again, failed: `the question could not be asked: ${String(e.message ?? e).split('\n')[0]}` }; }
}
