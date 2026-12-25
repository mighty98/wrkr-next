// To measure names: take away those their authors gave to controls that show no words, and see whether they are found again.
// The names that go are the truth to compare with; nobody who writes or judges a name sees them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { elementsOf, writesElements } from '../../engine/graph/elements.mjs';
import { filesOf } from '../copy.js';
import { readTag } from '../source.js';

/** Are there words in the element as it is written? (What an expression puts in only the running app knows: if it is words, no name will be missing.) */
function words(text, tag) {
  if (tag.selfClosing) return false;
  const end = text.indexOf(`</${tag.name}`, tag.end);
  return /[\p{L}\p{N}]{2}/u.test(text.slice(tag.end, end < 0 ? tag.end : end).replace(/<[^>]*>/g, ' ').replace(/\{[^}]*\}/g, ' '));
}
/** Something to press: a button, a link, or a part of the project that is given what happens then. */
const pressable = (tag) => /^(button|a)$/.test(tag.name) || tag.attrs.some((a) => /^(on:?click|@click|v-on:click|\(click\)|href|to)\b/i.test(a.raw ?? ''));

/** Changes the files of a project in place. Returns [{ path, line, tag, name }], what was taken away. */
export async function unname(dir) {
  const gone = [];
  for (const path of filesOf(dir).files.filter(writesElements)) {
    if (/\.(test|spec|stories)\./.test(path)) continue;
    let text = readFileSync(join(dir, path), 'utf8');
    for (const e of (await elementsOf(path, text)).sort((a, b) => b.start - a.start)) {
      const tag = readTag(text, e.start);
      if (!tag || !pressable(tag) || words(text, tag)) continue;
      const names = tag.attrs.filter((a) => ['aria-label', 'title'].includes(a.name));
      if (!names.length) continue;
      gone.push({ path, line: text.slice(0, e.start).split('\n').length, tag: e.tag, name: names.map((a) => a.raw).join(' ') });
      for (const a of [...names].sort((x, y) => y.start - x.start)) text = `${text.slice(0, a.start).replace(/\s$/, '')}${text.slice(a.end)}`;
    }
    if (gone.some((g) => g.path === path)) writeFileSync(join(dir, path), text);
  }
  return gone.reverse();
}
if (process.argv[1]?.endsWith('unname.mjs')) console.log(JSON.stringify(await unname(process.argv[2]), null, 1));
