// The count of whole.mjs, and beside it: how often a file that changes something only for its own run holds an answer back, and by what.
// node holds.mjs <as whole.mjs> <file for the answer>
import { appendFileSync } from 'node:fs';
const out = process.argv[process.argv.length - 1]; process.argv.pop();
const { Runs } = await import(`file:///${process.argv[2]}/engine/graph/understood/ecma/runs.mjs`);
const by = new Map(), why = new Map(), old = Runs.prototype.meets;
Runs.prototype.reason = function (path) {
  if (path === this.user) return 'itself';
  if (this.run(path)) return 'one run';
  const up = new Set([path]);
  for (const p of up) { const t = this.takers(p); if (!t) return `spoken of in another way: ${p}`; if (!t.length && this.gives(p)) return `gives and nobody takes it in: ${p}`; for (const x of t) up.add(x); }
  return 'open';
};
Runs.prototype.meets = function (path) { const x = old.call(this, path); if (x) { let w = path === this.user ? 'itself' : why.get(path); if (!w) { w = this.reason(path); if (w !== 'one run') why.set(path, w); } const k = `${w} | ${path}`; by.set(k, (by.get(k) || 0) + 1); } return x; };
process.on('exit', () => { const l = [...by].sort((a, b) => b[1] - a[1]), sum = new Map(); for (const [k, n] of l) { const w = k.split(/[:|]/)[0].trim(), s = sum.get(w) || { n: 0, files: 0 }; s.n += n; s.files++; sum.set(w, s); } appendFileSync(out, JSON.stringify({ sum: [...sum], top: l.slice(0, 60) }, null, 1)); });
await import('./whole.mjs');
