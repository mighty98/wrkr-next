// Does the look at a whole project come through with little memory, and does it say the same? It is started as wrkr starts it,
// on a computer that has so much free: node little.mjs <project> <megabytes that are free> [file for the entries]
//
// Says how it went, how often something that was asked was thrown away because memory ran short meanwhile, how many entries it
// found and a hash of all of them, to be held against one with plenty.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { treeIdOf } from '../project.mjs';
import { read, side } from '../version.mjs';
import { Who } from '../who.mjs';
import { keep, looksOf } from '../whole.mjs';
import { linesOf } from './lines.mjs';

const [project, free, file] = process.argv.slice(2), root = resolve(project), key = treeIdOf(root, 'HEAD'), t = performance.now();
const at = () => { try { return JSON.parse(readFileSync(join(root, '.wrkr', 'graph', 'looking.json'), 'utf8')); } catch { return null; } };
let ended = null, tries = 0, thrown = 0;
// what it was at, and how small the next parts would be
const seen = [], look = setInterval(() => {
  const s = at();
  if (!s) return;
  const w = `${s.stage}${s.next ? ` next ${Math.round(s.next / 1e6)} MB` : ''}`;
  if (seen.at(-1) !== w) seen.push(w);
}, 200);
try { await keep(root, 'HEAD', key, () => { tries++; thrown += at()?.thrown || 0; return +free * 1048576; }); } catch (e) { ended = e.message; }
clearInterval(look);
thrown += at()?.thrown || 0;
const looks = looksOf(root), who = read(looks, `${key} who`), joins = read(looks, key), lines = [];
if (who) for (const l of linesOf(new Who(who), joins || { joins: [], routes: [] })) lines.push(l);
lines.sort();
if (file) writeFileSync(file, `${lines.join('\n')}\n`);
console.log(`${free} MB free: ${ended || 'done'}; ${tries} processes (${seen.join(', ')}), ${thrown} times something was asked again because memory ran short meanwhile, ${Math.round((performance.now() - t) / 1000)} s, ${side(root, 'HEAD').files.size} files, ${lines.length} lines, ${createHash('sha256').update(`${lines.join('\n')}\n`).digest('hex').slice(0, 12)}`);
