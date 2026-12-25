// How hard is the test a name has to pass? Wrong names are planted by lot: a control gets the name of another one of its page
// that does something else. A reader who gets names, right and wrong mixed, and what the controls of the page do, picks as in
// the product (../agent/names.js); a wrong name that is still picked right is one the product would have called proven.
//
//   node fix/bench/planted.mjs <out dir of real.mjs> <answers dir> [name...]
//
// First run: the questions are written (answers.mjs). With the answers: the count.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pickRequest } from '../agent/names.js';
import { Answers, fell } from './answers.mjs';

const [outDir, answers, ...only] = process.argv.slice(2);
if (!outDir || !answers) { console.error('usage: node fix/bench/planted.mjs <out dir of real.mjs> <answers dir> [name...]'); process.exit(2); }
const lot = (...x) => parseInt(createHash('sha256').update(x.join('\u0000')).digest('hex').slice(0, 8), 16);
const sum = { right: 0, 'right, refused': 0, wrong: 0, 'wrong, let through': 0 }, let_ = [];
let open = 0;
for (const name of readdirSync(outDir).filter((n) => existsSync(join(outDir, n, 'pressed.json')) && (!only.length || only.includes(n)))) {
  const { pages, controls } = JSON.parse(readFileSync(join(outDir, name, 'pressed.json'), 'utf8')), fixes = JSON.parse(readFileSync(join(outDir, name, 'fixes.json'), 'utf8')).fixes, model = new Answers(resolve(answers), name);
  for (const page of pages) {
    const written = controls.filter((c) => c.page === page.route && c.effect?.length).flatMap((c) => { const n = /^aria-label="([^"]*)"/.exec(fixes.find((f) => f.fingerprint === c.fingerprint)?.change ?? '')?.[1]; return n ? [{ name: n, effect: c.effect }] : []; });
    const same = (a, b) => a.effect.join() === b.effect.join();
    // Each control once with its own name and once with another's; the two in different questions.
    const both = written.flatMap((c) => { const others = written.filter((o) => !same(o, c) && o.name !== c.name); return [{ ...c, wrong: false }, ...(others.length ? [{ name: others[lot(page.route, c.name) % others.length].name, effect: c.effect, wrong: true }] : [])]; });
    for (const half of [0, 1]) {
      const names = both.filter((n, i) => (lot(page.route, n.effect.join()) + (n.wrong ? 1 : 0)) % 2 === half);
      if (!names.length) continue;
      const q = pickRequest({ page, names, all: page.all, seed: `planted ${half}` }), [r] = await model.callMany([{ model: 'reader', ...q.request }]);
      if (r.error) { open++; continue; }
      for (const [i, p] of q.right(r.data).entries()) { const n = names[i]; sum[n.wrong ? 'wrong' : 'right']++; if (n.wrong && p.ok) { sum['wrong, let through']++; let_.push(`${name} ${page.route}: "${n.name}" for: ${n.effect.join('; ')}`); } if (!n.wrong && !p.ok) sum['right, refused']++; }
    }
  }
}
console.log(open ? `${open} question(s) wait for an answer in ${answers}` : JSON.stringify(sum));
for (const l of let_) console.log(`let through: ${l}`);
// (What fell over is not in this count.)
if (fell(resolve(outDir), only)) process.exitCode = 1;
