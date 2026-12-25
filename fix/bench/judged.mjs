// Would somebody who did not build this merge it? Readers get what a reviewer has: the pages before and after and the change.
// They are not told what the fixer said about it, nor whether it called it proven.
//
//   node fix/bench/judged.mjs <projects dir> <out dir of real.mjs> <answers dir> [name...]
//
// First run: one question for every changed place in fixes.patch and suggestions.patch, twice, for two readers. With the
// answers: how many each of the two patches has that both would merge. For a name also the page with a line around the
// control, and after it was pressed; for a colour the text under the pointer, with the keyboard on it and pressed. And they
// may read the project.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fell } from './answers.mjs';

const [appsDir, outDir, answers, ...only] = process.argv.slice(2);
if (!appsDir || !outDir || !answers) { console.error('usage: node fix/bench/judged.mjs <projects dir> <out dir of real.mjs> <answers dir> [name...]'); process.exit(2); }
const SCHEMA = { type: 'object', additionalProperties: false, required: ['merge', 'why'], properties: { merge: { type: 'string', enum: ['yes', 'no', 'cannot tell'] }, why: { type: 'string', description: 'one or two sentences' } } };
const ASK = `You review a small change to a web app before it is merged. It is meant to make the app usable for people with a disability (who hear the page, use only a keyboard, or see little), without making it worse for anybody else.

You get the pages as they were and as they are with the change, and the change itself. The pages show more than this one change: look for what this one does. Would you merge it as it is?
- "yes": it is right for this app, and you would not ask for anything first.
- "no": it says something that is not true here, changes how something looks in a way its designers would not want, or makes something worse; or you would ask for another way first.
- "cannot tell": neither the pictures nor the project show it.

Read in the project what the change depends on: what else is around it, what listens to the same keys and clicks, where else the same rule or name is used, whether the same thing is there already.`;
const hunksOf = (patch) => { const out = []; let file = null; for (const l of patch.split('\n')) { const f = /^\+\+\+ b\/(.*)$/.exec(l); if (f) file = f[1]; else if (/^(diff|index|---) /.test(l)) continue; else if (l.startsWith('@@')) out.push({ file, lines: [l] }); else if (out.length && file === out.at(-1).file) out.at(-1).lines.push(l); } return out; };

const sum = {}, rows = [];
let open = 0;
for (const name of readdirSync(outDir).filter((n) => existsSync(join(outDir, n, 'fixes.json')) && (!only.length || only.includes(n)))) {
  const dir = join(outDir, name), to = join(resolve(answers), name);
  mkdirSync(to, { recursive: true });
  const pictures = existsSync(join(dir, 'visual')) ? readdirSync(join(dir, 'visual')).filter((f) => /^(before|confirm-1)-(?!twice|again)[\w]+\.png$/.test(f)) : [];
  const { fixes } = JSON.parse(readFileSync(join(dir, 'fixes.json'), 'utf8'));
  for (const [kind, patch] of [['delivered', 'fixes.patch'], ['handed over', 'suggestions.patch']]) for (const [n, h] of hunksOf(readFileSync(join(dir, patch), 'utf8')).entries()) {
    if (/\.snap$/.test(h.file)) continue;
    const id = `${kind === 'delivered' ? 'd' : 'h'}${n}`, change = h.lines.join('\n');
    const pressed = fixes.filter((f) => f.change?.startsWith('aria-label="') && change.includes(f.change) && existsSync(join(dir, 'pressed', `${f.fingerprint}-before.jpg`))).slice(0, 1).flatMap((f) => ['before', 'after'].map((x) => [join(dir, 'pressed', `${f.fingerprint}-${x}.jpg`), `${id}-press-${x}.jpg`, x === 'before' ? 'the control the change is about, with a red line around it' : 'the page after somebody pressed it']));
    // (A change of colour: the elements it is for, as they look when somebody touches them.)
    const touched = existsSync(join(dir, 'visual', 'touched')) ? fixes.filter((f) => f.at && f.family === 'contrast' && f.change && h.lines.some((l) => l.startsWith('+') && f.change.split(' ; ').some((x) => l.includes(x.split(' → ').at(-1).trim())))).slice(0, 1).flatMap((f) => readdirSync(join(dir, 'visual', 'touched')).filter((n) => n.startsWith(f.fingerprint)).map((n) => [join(dir, 'visual', 'touched', n), `${id}-${n.slice(f.fingerprint.length + 1)}`, `the text ${n.slice(f.fingerprint.length + 1, -4).replace(/-/g, ' ')}, with the change`])) : [];
    pressed.push(...touched);
    for (const [from, as] of [...pictures.map((p) => [join(dir, 'visual', p), p]), ...pressed]) if (!existsSync(join(to, as))) copyFileSync(from, join(to, as));
    const said = [1, 2].map((reader) => {
      const at = join(to, `judge-${id}-${reader}`);
      if (existsSync(`${at}.json`)) return JSON.parse(readFileSync(`${at}.json`, 'utf8'));
      open++;
      writeFileSync(`${at}.md`, `${ASK}\n\nPictures in this folder, look at each: ${pictures.map((p) => `${p} (${p.startsWith('before') ? 'before' : 'with all changes'})`).join(', ') || 'none of the pages'}${pressed.map(([, as, what]) => `, ${as} (${what})`).join('')}.\n\nThe project as it was, without the change: ${resolve(appsDir, name)} (read what you need, change nothing).\n\nThe change, in ${h.file}:\n${change}\n\nAnswer with one JSON object of this schema in judge-${id}-${reader}.json:\n${JSON.stringify(SCHEMA)}\n`);
      return null;
    });
    if (said.some((x) => !x)) continue;
    const both = said.every((x) => x.merge === 'yes') ? 'both merge it' : said.every((x) => x.merge !== 'yes') ? 'neither merges it' : 'they differ';
    (sum[kind] ??= {})[both] = (sum[kind][both] ?? 0) + 1;
    rows.push(`${name} ${id} ${both}: ${h.file} ${h.lines.filter((l) => /^[+-]/.test(l)).map((l) => l.slice(0, 110)).join(' | ')}\n    ${said.map((x) => `${x.merge}: ${x.why}`).join('\n    ')}`);
  }
}
console.log(open ? `${open} question(s) wait for an answer in ${answers}` : `${rows.join('\n')}\n${JSON.stringify(sum)}`);
// (What fell over is not in this count.)
if (fell(resolve(outDir), only)) process.exitCode = 1;
