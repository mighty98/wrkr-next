// The question of check/dismissed.js, asked from outside: `wrkr-review dismissed`, for the findings of every check
// (cli/held.js). A process of its own, like every other that asks an AI.
import path from 'node:path';
import { hide } from '../../../secrets/index.js';
import { heldBack } from '../check/dismissed.js';
import { applyAiPolicy } from '../model/ai-policy.js';
import { DEFAULT_MODELS, Ledger, setAgentCwd } from '../model/llm.js';
import { repoRoot, revParse } from '../source/git.js';
import { Repo } from '../source/repo.js';

/**
 * @param base, head the versions the findings are about; without a head, the files as they are
 * @param same { [place in findings]: case id } of those that are a case itself in unchanged code
 */
export async function heldFrom({ path: dir = '.', base = null, head = null, findings, cases, same = {} }) {
  applyAiPolicy(process.env);
  const here = path.resolve(dir), ledger = new Ledger();
  let root = null, repo = null;
  try { root = repoRoot(here); } catch { /* not a git repository: the reader has what the findings say */ }
  if (root) {
    const now = head && head !== 'WORKTREE' ? revParse(root, head) : 'WORKTREE';
    if (!now) throw new Error(`cannot resolve head ${head}`);
    repo = new Repo({ root, base: (base && revParse(root, base)) ?? revParse(root, 'HEAD'), head: now });
    repo.about = [...new Set(findings.map((f) => f.file).filter(Boolean))];
  }
  setAgentCwd(root ?? here);
  const { held, failed } = await heldBack({ findings, cases, same: new Map(findings.flatMap((f, n) => { const c = cases.find((x) => x.id === same[n]); return c ? [[f, c]] : []; })), repo, since: !!base, models: DEFAULT_MODELS, ledger });
  return hide({ held: [...held].map(([f, h]) => ({ n: findings.indexOf(f), case: h.case.id, holds: h.holds, because: h.because, line: h.line, ...(h.page ? { page: h.page } : {}), added: h.added })), failed, cost: ledger.summary() });
}
