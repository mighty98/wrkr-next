// A profile of the count over a whole project, as one page of text: what takes the time by itself, and what with all it calls.
// node --max-old-space-size=8000 profile.mjs <as whole.mjs> <folder for the raw profile>     (the text goes to the error output, the count itself to the output)
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2), dir = args.pop(); mkdirSync(dir, { recursive: true });
const run = spawnSync(process.execPath, [...process.execArgv, '--cpu-prof', '--cpu-prof-interval', '10000', '--cpu-prof-dir', dir, join(dirname(fileURLToPath(import.meta.url)), 'whole.mjs'), ...args], { stdio: 'inherit' });
const file = readdirSync(dir).filter((f) => f.endsWith('.cpuprofile')).map((f) => join(dir, f)).sort((a, b) => statSync(b).size - statSync(a).size)[0];
const p = JSON.parse(readFileSync(file)), by = new Map(p.nodes.map((n) => [n.id, n])), up = new Map();
for (const n of p.nodes) for (const c of n.children || []) up.set(c, n.id);
const self = new Map(), total = new Map(), time = new Map(), key = (n) => `${n.callFrame.functionName || '(no name)'} ${n.callFrame.url.split('/').slice(-3).join('/')}:${n.callFrame.lineNumber + 1}`;
p.samples.forEach((s, i) => time.set(s, (time.get(s) || 0) + p.timeDeltas[i]));
for (const [s, t] of time) {
  const seen = new Set(), k = key(by.get(s));
  self.set(k, (self.get(k) || 0) + t);
  for (let x = s; x; x = up.get(x)) { const q = key(by.get(x)); if (!seen.has(q)) { seen.add(q); total.set(q, (total.get(q) || 0) + t); } }
}
const top = (m, n) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, t]) => `${(t / 1e6).toFixed(1).padStart(8)} ${k}`).join('\n');
console.error(`seconds by itself\n${top(self, 40)}\n\nseconds with all it calls\n${top(total, 90)}`);
process.exitCode = run.status ?? 1;
