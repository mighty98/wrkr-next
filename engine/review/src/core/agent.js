// The context pack for a caller that brings its own model.
import { runReview } from '../surface/cli.js';
import { briefBlast } from './review.js';
import { READ, READ_SCHEMA } from '../../../reading/prompts.js';
import { ours } from '../../../secrets/index.js';

/** Everything a model needs to do the review itself; no AI key needed. */
export async function contextOnly(args) {
  const r = await runReview({ ...args, noLlm: true, includePacks: true }, { log: () => {} });
  const units = r._packs || [];
  const prompt = [
    READ, '', r._overview || '', '',
    ...units.map((u) => ours`=== PART: ${u.files.join(', ')}\n${u.context}`),
    '', ours('Answer with JSON matching this schema:'), ours(JSON.stringify(READ_SCHEMA)),
  ].join('\n');
  delete r._packs; delete r._overview;
  return { schema: 'wrkr.context/v1', instructions: READ, output_schema: READ_SCHEMA, prompt, units, static: { findings: r.findings, blast_radius: briefBlast(r.blast_radius) }, base: r.base, head: r.head };
}
