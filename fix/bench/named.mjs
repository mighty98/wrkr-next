// Did the fixer find the names again that were taken away (real.mjs --unnamed)? Two numbers: the same words as the author's, and
// the same thing said, which a reader judges who is not told which of the two is the author's.
//
//   node fix/bench/named.mjs <out dir of real.mjs> <answers dir> [name...]
//
// First run: the questions are written (answers.mjs). With the answers: the count, and every pair.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Answers, fell } from './answers.mjs';

const [outDir, answers, ...only] = process.argv.slice(2);
if (!outDir || !answers) { console.error('usage: node fix/bench/named.mjs <out dir of real.mjs> <answers dir> [name...]'); process.exit(2); }
const SCHEMA = { type: 'object', additionalProperties: false, required: ['pairs'], properties: { pairs: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['pair', 'same', 'why'], properties: { pair: { type: 'integer' }, same: { type: 'string', enum: ['yes', 'no'] }, why: { type: 'string', description: 'one short sentence' } } } } } };
const ASK = `Somebody who cannot see a web page hears only the name of a control. You get pairs of names, each pair for one control of a page. For each pair: would the person expect the same to happen, whichever of the two they hear?
- "yes": they say the same, in other words perhaps.
- "no": one says something the other does not, or says less, so that the person would expect something else or would not know what happens.`;
const lot = (...x) => parseInt(createHash('sha256').update(x.join('\u0000')).digest('hex').slice(0, 8), 16);
const plain = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const sum = { controls: 0, 'no name written': 0, 'same words': 0, 'says the same': 0, 'says something else': 0, 'proven, and says something else': 0, 'held back, and says the same': 0 }, rows = [];
let open = 0;
for (const name of readdirSync(outDir).filter((n) => existsSync(join(outDir, `${n}.truth.json`)) && existsSync(join(outDir, n, 'fixes.json')) && (!only.length || only.includes(n)))) {
  const truth = JSON.parse(readFileSync(join(outDir, `${name}.truth.json`), 'utf8')), { fixes } = JSON.parse(readFileSync(join(outDir, name, 'fixes.json'), 'utf8')), { findings } = JSON.parse(readFileSync(join(outDir, name, 'reports/before/report.json'), 'utf8'));
  const by = new Map();
  for (const fx of fixes.filter((x) => x.family === 'name')) {
    const o = findings.find((f) => f.fingerprint === fx.fingerprint)?.occurrences.find((x) => truth.pages[x.page] && x.path);
    const was = o && truth.pages[o.page].find((c) => c.path.join() === o.path.join())?.name;
    // (A list of rows with the same control is one name.)
    if (was) by.set(`${o.page} ${was} ${fx.at?.rel}:${fx.at?.line}`, { page: o.page, was, is: /^aria-label="([^"]*)"/.exec(fx.change ?? '')?.[1] ?? null, status: fx.status });
  }
  for (const [page, all] of Map.groupBy(by.values(), (x) => x.page)) {
    const l = all.filter((x) => x.is && plain(x.is) !== plain(x.was));
    const said = !l.length ? { pairs: [] } : await (async () => {
      const [r] = await new Answers(resolve(answers), name).callMany([{ model: 'reader', schema: SCHEMA, system: ASK, user: `Page ${page}.\n${l.map((x, i) => { const [a, b] = lot(x.was, x.is) % 2 ? [x.was, x.is] : [x.is, x.was]; return `${i + 1}. "${a}" / "${b}"`; }).join('\n')}` }]);
      return r.data ?? null;
    })();
    if (!said) { open++; continue; }
    for (const x of all) {
      sum.controls++;
      if (!x.is) { sum['no name written']++; rows.push(`${name} ${page}: "${x.was}": none (${x.status})`); continue; }
      const words = plain(x.is) === plain(x.was), p = said.pairs.find((q) => q.pair === l.indexOf(x) + 1), same = words || p?.same === 'yes';
      if (words) sum['same words']++;
      sum[same ? 'says the same' : 'says something else']++;
      if (x.status === 'proven' && !same) sum['proven, and says something else']++;
      if (x.status !== 'proven' && same) sum['held back, and says the same']++;
      rows.push(`${name} ${page}: "${x.was}": "${x.is}", ${x.status}, ${words ? 'the same words' : `${same ? 'says the same' : 'says something else'}: ${p?.why ?? 'not answered'}`}`);
    }
  }
}
console.log(open ? `${open} question(s) wait for an answer in ${answers}` : `${rows.join('\n')}\n${JSON.stringify(sum, null, 1)}`);
// (What fell over is not in this count.)
if (fell(resolve(outDir), only)) process.exitCode = 1;
