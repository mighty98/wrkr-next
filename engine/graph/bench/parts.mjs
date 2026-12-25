// Is the look at a whole project the same when it is taken in parts? Both are taken, each in a process of its own, and
// compared entry by entry: node parts.mjs <project> <folder for the result> [megabytes of facts a part may have, 60]
//
// Leaves `parts-<project>.txt` in the folder: how much each took, how many entries there are, and every one that only one
// of them has. Ends with 1 when there is any, and when the project was not parted at all, since nothing was compared then.
import { spawnSync } from 'node:child_process';
import { createReadStream, createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { prepare } from '../load.mjs';
import { LONG } from '../project.mjs';
import { side } from '../version.mjs';
import { Whole, startsIn } from '../whole.mjs';
import { linesOf } from './lines.mjs';

const MB = 1048576, [project, folder, room = '60', as] = process.argv.slice(2);
if (as) await one(resolve(project), +room, as); else await both();

async function one(root, room, file) {
  const v = side(root, 'HEAD'), started = performance.now();
  let most = 0;
  const watch = setInterval(() => { most = Math.max(most, process.memoryUsage().rss); }, 200);
  await prepare([...v.files.values()], { store: v.store, read: v.readAnew, limit: LONG, lot: 1000 });
  most = 0;   // reading is the same for both
  const whole = new Whole(v, room * MB), who = await whole.who(null, () => {}), joins = await whole.joins(who, startsIn(root, 'HEAD', [...v.files.keys()]));
  const out = createWriteStream(file);
  for (const l of linesOf(who, joins)) if (!out.write(`${l}\n`)) await new Promise((r) => out.once('drain', r));
  await new Promise((r) => out.end(r));
  clearInterval(watch);
  writeFileSync(`${file}.took`, JSON.stringify({ parts: whole.parts.length, files: v.files.size, seconds: Math.round((performance.now() - started) / 1000), megabytes: Math.round(most / MB) }));
}

async function both() {
  mkdirSync(folder, { recursive: true });
  const name = basename(resolve(project)), files = ['whole', 'parts'].map((x) => join(resolve(folder), `${name}-${x}.lines`)), said = [], took = [];
  for (const [i, much] of [[0, 1e6], [1, +room]]) {
    // the parts get little memory for real: a look that is parted and still needs all of it would say so here
    const heap = i ? ['--max-old-space-size=' + Math.max(1000, much * 20)] : ['--max-old-space-size=9000'];
    const got = spawnSync(process.execPath, [...heap, fileURLToPath(import.meta.url), project, folder, String(much), files[i]], { stdio: 'inherit' });
    if (got.status) { writeFileSync(join(folder, `parts-${name}.txt`), `the look ${i ? 'in parts' : 'in one piece'} ended with ${got.status ?? got.signal}\n`); process.exit(1); }
    const t = JSON.parse(await readAll(`${files[i]}.took`));
    took.push(t); said.push(`${i ? 'in parts' : 'in one piece'}: ${t.parts} parts, ${t.files} files, ${t.seconds} s, ${t.megabytes} MB at most`);
  }
  // each line counts as often as it is there
  const count = new Map(), kinds = new Map();
  for (const i of [0, 1]) for await (const l of createInterface({ input: createReadStream(files[i]) })) { count.set(l, (count.get(l) || 0) + (i ? -1 : 1)); if (!i) { const k = l.split(' ')[0]; kinds.set(k, (kinds.get(k) || 0) + 1); } }
  const lost = [], more = [];
  for (const [l, n] of count) if (n > 0) lost.push(l); else if (n < 0) more.push(l);
  said.push(`entries in one piece: ${[...kinds].map(([k, n]) => `${n} ${k}`).join(', ')}`, `only in one piece: ${lost.length}`, `only in parts: ${more.length}`);
  if (took[1].parts < 2) said.push('NOT COMPARED: the project was not parted, give less room');
  writeFileSync(join(folder, `parts-${name}.txt`), [...said, '', ...lost.map((l) => `- ${l}`), ...more.map((l) => `+ ${l}`), ''].join('\n'));
  console.log(said.join('\n'));
  for (const f of files) { rmSync(f, { force: true }); rmSync(`${f}.took`, { force: true }); }
  process.exit(lost.length || more.length || took[1].parts < 2 ? 1 : 0);
}
async function readAll(file) { let s = ''; for await (const c of createReadStream(file, 'utf8')) s += c; return s; }
