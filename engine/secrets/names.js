// The names a project gives to its things. In a comment, a sentence or a command a word that is one of them is shown:
// the code says it anyway. Any other word is hidden and asked about (judge.js).
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { source } from './piece.js';
import { code } from './texts.js';

const CODE = /\.(m?[jt]sx?|cjs|cts|mts|vue|svelte|py|go|rb|java|kt|kts|cs|php|rs|swift|c|h|cc|cpp|hpp|scala|dart|ex|exs)$/i;
const SHELL = /\.(sh|bash|zsh)$|(^|\/)(Dockerfile|Makefile)[\w.-]*$/i;
const FILES = 1500, LONG = 200_000;   // what is read of a large project (docs/HEURISTICS.md): more names shown, never fewer secrets hidden

/** The words of the names in some code: `retainerGatewayKey` has three, and is one itself. Nothing out of its texts and comments. @param told what of it is text by its grammar (statement.js): without it a word between tags counts as a name */
export function namesIn(text, path, told = null) {
  const out = new Set();
  // (of a script: what it reads as `$NAME`, and the functions it has)
  if (SHELL.test(path)) for (const m of text.matchAll(/\$\{?([A-Za-z_]\w*)|^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)/gm)) out.add((m[1] ?? m[2]).toLowerCase());
  if (!CODE.test(path)) return out;
  const names = code(text, path, told).join('\n');
  for (const m of names.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+/gu)) out.add(m[0].toLowerCase());   // `user.name`
  for (const m of names.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) { out.add(m[0].toLowerCase()); for (const w of m[0].replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').toLowerCase().split(/[^\p{L}\p{N}]+/u)) if (w) out.add(w); }
  return out;
}

/** The names of a project, each with the file it is from as long as that is the only one. */
export class Names {
  constructor() { this.from = new Map(); this.no = 0; }
  has(w) { return this.from.has(w); }
  add(w, path = null) { const is = this.from.get(w); if (is === undefined) { this.from.set(w, path); this.no++; } else if (is !== path) this.from.set(w, null); }
  /** The file was read with its grammar: what counted as a name for this file alone and is none goes. */
  right(path, names) { for (const [w, p] of this.from) if (p === path && !names.has(w)) { this.from.delete(w); this.no++; } for (const w of names) this.add(w, path); }
}

/** The files git knows in a folder, and the names in them: { files, names }. */
export async function namesOf(root) {
  const listed = await new Promise((done) => execFile('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 1 << 28, windowsHide: true }, (e, out) => done(e ? '' : out)));
  const all = listed.split('\0').filter(Boolean), files = all.filter((f) => CODE.test(f) || SHELL.test(f)), names = new Names();
  // (of more than that a part, and always the same one)
  const some = files.length > FILES ? files.map((f) => [createHash('md5').update(f).digest('hex'), f]).sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, FILES).map((x) => x[1]) : files;
  for (let i = 0; i < some.length; i += 32) await Promise.all(some.slice(i, i + 32).map(async (f) => {
    try { const p = join(root, f); if ((await stat(p)).size <= LONG) for (const n of namesIn(await readFile(p, 'utf8'), f)) names.add(n, f); } catch { /* gone, or no text */ }
  }));
  return { files: all, names };
}

/** Where the code uses names of settings: Map name -> [{ of, top, end }], a few lines of a file (piece.js) around the first places. A name that stands nowhere is not in it. */
export async function usesOf(root, names) {
  const AROUND = 3, PLACES = 3;   // lines, places of one name: enough to say what it is used for
  const found = await new Promise((done) => execFile('git', ['grep', '-n', '-z', '-w', '-F', '-I', '--untracked', ...[...new Set(names)].flatMap((n) => ['-e', n]), '--', '.', ':!.env*', ':!**/.env*'], { cwd: root, maxBuffer: 1 << 28, windowsHide: true }, (e, out) => done(out ?? '')));
  const out = new Map(), texts = new Map();
  for (const l of found.split('\n')) {
    const [path, line, text] = l.split('\0');
    if (text === undefined) continue;
    for (const name of names) {
      if (!new RegExp(`(?<![\\w])${name}(?![\\w])`).test(text) || (out.get(name)?.length ?? 0) >= PLACES) continue;
      if (!texts.has(path)) texts.set(path, await readFile(join(root, path), 'utf8').then((t) => source({ path, text: t.replaceAll('\r\n', '\n') }), () => null));
      const of = texts.get(path), at = Number(line) - 1;
      if (of) out.set(name, [...(out.get(name) ?? []), { of, top: Math.max(0, at - AROUND), end: at + AROUND + 1 }]);
    }
  }
  return out;
}
