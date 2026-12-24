// Where things stand in their files moves with every line that is added above them, and that alone changes nothing about
// them. Here a text for a reader is taken apart into what it says and the lines it says it of, so that an answer about
// the same code further down is still the answer, with its line numbers moved along.
const NAMED = /([\w@$.()[\]-]+(?:\/[\w@$.()[\]-]+)*\.\w+):(\d+)/g;   // src/a.ts:12
const SPOKEN = /\b(lines? )(\d+)(?:( ?(?:-|to|and) ?)(\d+))?/gi;      // line 12, lines 12 to 14

/** @returns { says: the text with # for every line number, at: [[file, line], ...] in the order they come } */
export function placed(text) {
  const at = [];
  let main = '', file = '';
  const put = (path, line) => { at.push([path, +line]); return '#'; };
  const named = (t) => t.replace(NAMED, (_, path, line) => `${path}:${put(path, line)}`);
  const says = text.split('\n').map((l) => {
    const code = /^( *)(\d+)([ +])([^]*)$/.exec(l);
    if (code && code[1].length + code[2].length >= 5 && file) return `${put(file, code[2])}${code[3]}${code[4]}`;
    const head = /^FILE (\S+) \(/.exec(l);
    if (head) { main = file = head[1]; return l; }
    if (/^[A-Z][A-Z ,]+(?:, \S+)?$/.test(l)) { file = main; return l; }            // a new section is about the file again
    const other = /^-- (\S+):(\d+) /.exec(l);
    if (other) { file = other[1]; return l.replace(/:(\d+)/, () => `:${put(file, other[2])}`); }
    const from = /^([\w$]+: )(\S+):(\d+) ([^]*)$/.exec(l);
    if (from) return `${from[1]}${from[2]}:${put(from[2], from[3])} ${from[4]}`;     // what follows is code
    const about = /^\d+\. (\S+):\d+ /.exec(l);
    if (about) main = file = about[1];
    return named(l).replace(SPOKEN, (_, word, a, and, b) => `${word}${put(main, a)}${and ? `${and}${put(main, b)}` : ''}`);
  }).join('\n');
  return { says, at };
}

/** The same answer for the same code where it stands now; null when it speaks of a line nobody can place. */
export function moved(json, was, now) {
  const to = new Map(), shifted = new Set();
  for (const [i, [file, line]] of was.entries()) {
    const next = now[i][1], key = `${file}\0${line}`;
    if (now[i][0] !== file || (to.has(key) && to.get(key) !== next)) return null;
    to.set(key, next);
    if (next !== line) shifted.add(file);
  }
  if (!shifted.size) return json;
  const files = new Set(was.map(([file]) => file)), main = was[0][0];
  let lost = false;
  const go = (file, line) => { if (!files.has(file) || !shifted.has(file)) return line; const next = to.get(`${file}\0${line}`); if (next === undefined) lost = true; return next ?? line; };
  const walk = (v, file) => {
    if (typeof v === 'string') return v.replace(NAMED, (_, path, line) => `${path}:${go(path, +line)}`).replace(SPOKEN, (_, word, a, and, b) => `${word}${go(file, +a)}${and ? `${and}${go(file, +b)}` : ''}`);
    if (Array.isArray(v)) return v.map((x) => walk(x, file));
    if (!v || typeof v !== 'object') return v;
    const here = typeof v.file === 'string' && v.file ? v.file : file;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'line' && Number.isInteger(x) ? go(here, x) : walk(x, here)]));
  };
  const out = walk(json, main);
  return lost ? null : out;
}
