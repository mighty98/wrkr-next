// wrkr Cloud client. Same pipeline, but the model calls run on wrkr Cloud
// (pooled caching + batch pricing make it cheaper than BYOK). The graph work
// and the context surgery still run locally: only the packed context leaves
// the machine, never the whole repo.
//
// Endpoints (WRKR_API_URL, default https://api.thewrkr.com):
//   POST /v1/review   body: wrkr.context/v1   -> { findings: [...wrkr findings], cost: { total_usd, ... } }
//   POST /v1/reviews  body: wrkr-review/1    -> stores a result for history / the dashboard
// NOTE: the server side of these endpoints is not part of this package.
import { requireAllowed } from './ai-policy.js';
import { review } from '../core/review.js';
import { REVIEWER_SYSTEM, FINDINGS_SCHEMA } from './prompts.js';

const API = () => (process.env.WRKR_API_URL || 'https://api.thewrkr.com').replace(/\/$/, '');

async function post(pathname, body) {
  const key = process.env.WRKR_API_KEY;
  if (!key) throw new Error('WRKR_API_KEY is not set');
  const res = await fetch(`${API()}${pathname}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'user-agent': 'wrkr-review' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`wrkr Cloud ${pathname} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

export async function cloudReview({ root, base, head, title, body, cfg, log }) {
  requireAllowed('credits');
  const local = await review({ root, base, head, title, body, config: cfg, noLlm: true, includePacks: true });
  log(`wrkr Cloud: sending ${local._packs.length} context unit(s)`);
  const res = await post('/v1/review', {
    schema: 'wrkr.context/v1', instructions: REVIEWER_SYSTEM, output_schema: FINDINGS_SCHEMA,
    overview: local._overview, units: local._packs, config: { minConfidence: cfg.minConfidence, effort: cfg.effort, skeptic: cfg.skeptic },
  });
  const { _packs, _overview, ...rest } = local;
  void _packs; void _overview;
  return { ...rest, mode: 'cloud', findings: [...local.findings, ...(res.findings || [])], cost: res.cost || local.cost };
}

export async function uploadResult(result, meta) {
  return post('/v1/reviews', { ...result, meta });
}
