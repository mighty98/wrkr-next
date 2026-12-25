// Where a project keeps its texts, when it puts them through a function: `t('cart.close')` in a component, "close" under "cart"
// in one file for each language, or in one file for all of them. Nothing is known of names of files or folders. A set of texts
// is where the names that the components give this function stand with a text each, and there is one for each language.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LineCounter, isMap, isScalar, parseAllDocuments } from 'yaml';
import { grammar } from '../../engine/graph/parse.mjs';
import { filesOf } from '../copy.js';

const SCRIPT = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx' };
/** The names of texts in some lines of source: everything quoted in what the function (`call`, a pattern that finds its use) is given, up to its closing bracket. */
function asked(source, call) {
  const out = new Set();
  for (const m of source.matchAll(call)) {
    const tag = m[0].startsWith('<'), from = m.index + m[0].length;
    let depth = 0, to = from;
    if (tag || m[0].includes('(')) for (; to < source.length; to++) { const c = source[to]; if (tag ? c === '>' : c === ')' && !depth--) break; if (!tag && c === '(') depth++; }
    for (const q of (m[0] + source.slice(from, to)).matchAll(/(["'`])((?:\\.|(?!\1)[^\\\n])+)\1/g)) out.add(q[2]);
  }
  return out;
}
const plain = (n) => (n.type === 'string' ? n.text.slice(1, -1) : n.type === 'template_string' && !n.namedChildren.some((c) => c.type === 'template_substitution') ? n.text.slice(1, -1) : /identifier$|^number$/.test(n.type) ? n.text : null);

/** In a tree of JSON or a script: every name with a text, [{ of: where the outermost object begins, path: [name], line, end }]. */
function inTree(root) {
  const out = [], walk = (n, of, path) => {
    if (n.type === 'object') { for (const c of n.namedChildren) if (c.type === 'pair') walk(c, of ?? n.startIndex, path); else walk(c, of, path); return; }
    if (n.type === 'pair' && of !== null) {
      const key = plain(n.childForFieldName('key')), value = n.childForFieldName('value');
      if (key === null || !value) return;
      if (/^(string|template_string)$/.test(value.type)) out.push({ of, path: [...path, key], line: n.startPosition.row + 1, end: n.endPosition.row + 1 });
      else walk(value, of, [...path, key]);
      return;
    }
    // (Inside a call or a list the names begin anew.)
    for (const c of n.namedChildren) walk(c, null, []);
  };
  walk(root, null, []);
  return out;
}
function inYaml(text) {
  const lines = new LineCounter(), out = [];
  const walk = (n, of, path) => { if (isMap(n)) for (const { key, value } of n.items) { if (!isScalar(key)) continue; const p = [...path, String(key.value)]; if (isScalar(value) && typeof value.value === 'string') out.push({ of, path: p, line: lines.linePos(key.range[0]).line, end: lines.linePos(Math.max(key.range[0], value.range[1] - 1)).line }); else walk(value, of, p); } };
  for (const [i, d] of parseAllDocuments(text, { lineCounter: lines }).entries()) walk(d.contents, i, []);
  return out;
}

/**
 * [{ rel, file, prefix, at: Map key -> { line, end } }]: every place that holds names the components use, with the texts they stand for.
 * sources: the text of every component, call: the pattern that finds a use of the function. A place inside another one that holds
 * the same names is not one of its own ("title" under en.cart, where cart.title stands under en).
 */
export async function textsOf(root, sources, call) {
  const words = new Set(sources.flatMap((s) => [...asked(s, call)])), sets = new Map();
  for (const rel of filesOf(root).files) {
    const ext = /\.(\w+)$/.exec(rel)?.[1];
    if (!(ext in SCRIPT) && !/^(json|ya?ml)$/.test(ext ?? '')) continue;
    const file = join(root, rel);
    let all = [];
    try { const text = readFileSync(file, 'utf8'); all = /^ya?ml$/.test(ext) ? inYaml(text) : (await grammar(SCRIPT[ext] ?? 'json'))(text, inTree); } catch { continue; /* it cannot be read as what its name says: no texts are known of it */ }
    const parts = new Set(rel.replace(/\.\w+$/, '').split('/'));
    for (const x of all) {
      // A name of a text can be written in one piece ("cart.close") or in steps, with the file's own name before it, or after a colon.
      const l = x.path.join('.').split('.');
      for (let i = 0; i < l.length; i++) {
        const rest = l.slice(i).join('.'), prefix = l.slice(0, i).join('.');
        for (const key of [rest, ...[...parts].flatMap((p) => [`${p}.${rest}`, `${p}:${rest}`])]) if (words.has(key)) {
          const id = `${rel}\0${x.of}\0${prefix}`, s = sets.get(id) ?? { rel, file, of: x.of, prefix, at: new Map() };
          s.at.set(key, { line: x.line, end: x.end }); sets.set(id, s);
        }
      }
    }
  }
  const all = [...sets.values()], inside = (s, o) => o !== s && o.rel === s.rel && o.of === s.of && (o.prefix === '' ? s.prefix !== '' : s.prefix.startsWith(`${o.prefix}.`));
  return all.filter((s) => !all.some((o) => inside(s, o) && [...s.at.keys()].every((k) => o.at.has(k))));
}

/** A place in the project's own words: the file, and under which names. */
const called = (s) => `${s.rel}${s.prefix ? `, under \`${s.prefix}\`` : ''}`;
/** Where the texts of a project are, for its conventions. */
export const textPlaces = (sets) => sets.map((s) => `${called(s)} (${s.at.size})`);

/**
 * What belongs to some lines of a component: { windows: [{ rel, file, from, to, why }] }, in every place that holds a name this component
 * uses the texts of these lines, with a line around them, or of the whole component when that place has none of theirs; and what the place
 * lacks. Whether it is one that is kept up is for the reader to say. A component that uses none: where the texts of each place end.
 */
export function textWindows({ sets, call }, shown, whole) {
  const near = asked(shown, call), all = asked(whole, call), known = new Set([...all].filter((k) => sets.some((s) => s.at.has(k)))), out = [];
  for (const s of sets) {
    const held = [...known].filter((k) => s.at.has(k)), here = held.filter((k) => near.has(k)), lacks = [...known].filter((k) => !s.at.has(k));
    if (known.size && !held.length) continue;
    const end = [...s.at].sort(([, a], [, b]) => a.line - b.line).at(-1);
    const why = !known.size ? `texts of ${called(s)}: this component uses none, this is where they end; the text of line ${end[1].line} is read as \`${end[0]}\`, so one written beside it is read by the same name with its own last part`
      : `texts of ${called(s)}: it holds ${held.length} of the ${known.size} this component uses${lacks.length ? `, lacks ${lacks.map((k) => `\`${k}\``).join(', ')}` : ''}`;
    const places = [...s.at].filter(([k]) => !known.size || (here.length ? here : held).includes(k)).map(([, p]) => p).sort((a, b) => a.line - b.line), last = readFileSync(s.file, 'utf8').split('\n').length, mine = [];
    for (const p of known.size ? places : places.slice(-1)) {
      const from = Math.max(1, p.line - 1), to = Math.min(last, p.end + 1), had = mine.at(-1);
      if (had && from <= had.to + 1) had.to = Math.max(had.to, to); else mine.push({ rel: s.rel, file: s.file, from, to, texts: true, why });
    }
    out.push(...mine);
  }
  return out;
}
