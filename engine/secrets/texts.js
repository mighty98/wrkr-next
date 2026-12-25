// The texts in some code: everything somebody wrote that is no code itself, so that it can be hidden before anything is
// known about it. What stands in quotes, what a file of settings gives to a name, and in what is written for people
// (comments, sentences, pages, a README) and in command lines every word that is no name of the project.
//
//   pieces(text, path, known)   [{ line, from, to, word? }]: line counted from 0, places in the line; `word`: one word, of 'prose' (a comment, a message, a page), a 'command' or a 'text' in quotes
//   states(lines, path)         what each line is in: a comment, a text over several lines; piecesOf(line, state, n, path, known) the pieces of one of them
//   more(text, path, told)      what the lines alone do not say, for each of them { quotes, words } or undefined: a text in quotes over several
//                               lines, a pattern, a list of words, text between tags. `told`: what the grammar says (statement.js),
//                               null for a language nobody has a grammar for: then what goes on over lines is found by its signs
//   code(text, path, read)      the lines without their texts and comments
//
// This says where a text stands, never whether it is a secret.

const SETTINGS = /\.(ya?ml|properties|ini|conf|cfg|toml|tfvars|json5?)$|(^|\/)\.[\w-]*(env|rc)(\.[\w-]+)?$/i;
const PROSE = /\.(md|mdx|rst|adoc|txt|html?|xml|svg|csv)$|(^|\/)(README|CHANGELOG|LICENSE|NOTES?)$/i, COMMANDS = /\.(sh|bash|zsh|fish|ps1|bat|cmd|dockerfile)$|(^|\/)(Dockerfile|Makefile|Procfile)[\w.-]*$/i;
/** Languages that have their texts in quotes and signs for a comment. Of a file that is none of all these nobody knows where its texts are: every word counts. */
const CODE = /\.(m?[jt]sx?|cjs|cts|mts|vue|svelte|astro|pyi?|go|rb|erb|java|kts?|cs|fs|php|rs|swift|c|h|cc|cpp|hpp|mm?|scala|groovy|gradle|dart|exs?|lua|hs|elm|r|pl|sql|css|s[ac]ss|less|graphql|gql|proto|prisma|tf|hcl)$/i;
export const isProse = (path) => PROSE.test(path) || !(CODE.test(path) || SETTINGS.test(path) || COMMANDS.test(path));
/** How a comment begins, by what the file is written in. */
const HASH = /\.(py|rb|ya?ml|toml|properties|ini|conf|cfg|tf|tfvars|r|pl|ex|exs)$|(^|\/)\.[\w-]*env/i, DASHES = /\.(sql|lua|hs|elm)$/i;
/** A number of a line as our texts write it, before the line itself: `  12+`, `     -`, `+`. */
export const NUMBER = /^(?:\s*\d{1,7}[+ ]|\s{5}-|[+-](?![+-]))/;

/** The texts in quotes on a line, and the quote that is still open at its end. Three of them, and a backtick, go on over lines. */
function quoted(line, open) {
  const out = [];
  let from = 0, q = open;
  for (; ;) {
    if (!q) {
      while (from < line.length && line[from] !== '"' && line[from] !== "'" && line[from] !== '`') from++;
      if (from >= line.length) return [out, null];
      q = line[from] !== '`' && line.startsWith(line[from].repeat(3), from) ? line[from].repeat(3) : line[from];
      from += q.length;
    }
    let k = from;
    while (k < line.length && !line.startsWith(q, k)) {
      if (line[k] === '\\') { k += 2; continue; }
      // what is put into a text is code again
      if (q === '`' && line[k] === '$' && line[k + 1] === '{') { let deep = 1, e = k + 2; while (e < line.length && deep) { if (line[e] === '{') deep++; if (line[e] === '}') deep--; e++; } if (k > from) out.push([from, k]); k = from = e; continue; }
      k++;
    }
    if (k >= line.length) {
      if (q === '`' || q.length === 3) { if (line.length > from) out.push([from, line.length]); return [out, q]; }
      q = null; continue;   // one that is not closed on its line is an apostrophe
    }
    if (k > from) out.push([from, k]);
    from = k + q.length; q = null;
  }
}

/**
 * Line by line: [texts in quotes, where a comment begins or -1, where it ends, where the line begins, is it inside something
 * that goes on over lines, is it inside a text of a YAML file].
 */
function* told(lines, path) {
  const sign = DASHES.test(path) ? /--|\/\*/g : HASH.test(path) || COMMANDS.test(path) ? /(?<=^|\s)#/g : /(?<![:\w])\/\/|\/\*|<!--/g, people = isProse(path);
  const yaml = YAML.test(path);
  let open = null, inside = false, block = -1;   // (of a YAML text over several lines, `key: |`, how far its key is indented: there a line is no setting)
  for (const l of lines) {
    const at = NUMBER.exec(l)?.[0].length ?? 0, was = inside || open !== null;
    let from = inside || (!open && /^\s*\*(?:[\s/]|$)/.test(l.slice(at))) ? at : -1;
    const [list, still] = from >= 0 ? [[], null] : quoted(l, open);
    open = people ? null : still;
    if (from < 0 && (l.includes('/') || l.includes('#') || l.includes('-'))) for (const m of l.matchAll(sign)) if (!list.some(([a, b]) => m.index >= a && m.index < b)) { from = m.index; break; }
    let end = -1;
    if (from >= 0) { end = l.indexOf('*/', from); if (end < 0) end = l.indexOf('-->', from); inside = (inside || l.startsWith('/*', from) || l.startsWith('<!--', from)) && end < 0; }
    const bare = l.slice(at), deep = bare.length - bare.trimStart().length, still_in = yaml && block >= 0 && (!bare.trim() || deep > block);
    if (yaml && !still_in) block = /(?:^|[:\-]\s+)(?:[|>][+-]?\d*|[|>]\d*[+-]?)\s*(?:#.*)?$/.test(bare) ? deep : -1;
    yield [list.filter(([, b]) => b > at), from, end < 0 ? l.length : end, at, was, still_in];
  }
}

/** Texts that go on over lines or have no quotes, as the languages write them: found by their signs, where no grammar is at hand. */
const OVER = [/<<[~-]?\s*(["'`]?)([A-Za-z_]\w*)\1[^\n]*\n([\s\S]*?)\n[ \t]*\2\b/dg, /^=begin\b([\s\S]*?)^=end\b/dgm, /%[wWiIqQ]?([[({<|!])([\s\S]*?)[\])}>|!]/dg, /(?<=(?:^|[=(,:[!&|?{;]|return)\s*)\/((?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])*)\/[a-z]*/dgm, /\b[bcr]*r(#+)"([\s\S]*?)"\1/dg];
const over = (text) => OVER.flatMap((re) => [...text.matchAll(re)].map((m) => m.indices.at(-1)));
/** @param read { quotes, words } as the grammar says it (statement.js) */
export function code(text, path, read = null) {
  let bare = '', done = 0;
  for (const [a, b] of [...(read ? [...read.quotes, ...read.words] : over(text)), ...page(text, path)].sort((x, y) => x[0] - y[0])) if (b > done) { const from = Math.max(a, done); bare += text.slice(done, from) + text.slice(from, b).replace(/[^\n]/g, ' '); done = b; }
  const lines = (bare + text.slice(done)).split('\n'), out = [];
  for (const [list, from, end] of told(lines, path)) {
    const l = lines[out.length];
    let kept = '', at = 0;
    for (const [a, b] of from < 0 ? list : [...list, [from, end]].sort((x, y) => x[0] - y[0])) { if (a > at) kept += `${l.slice(at, a)} `; at = Math.max(at, b); }
    out.push(kept + l.slice(at));
  }
  return out;
}

/** What stands before the name of a module, in the languages that load one so: there it is a file or a package, and no other text can stand there. */
const LOADS = [[/\.(m?[jt]sx?|cjs|cts|mts|vue|svelte|astro)$/i, /(?:^|[\s;}*])(?:from|import)\s*$|\b(?:import|require)\(\s*$/], [/\.(go|dart|proto|s?css|less)$/i, /^\s*@?import\s*$/], [/\.(lua|php)$/i, /\brequire(?:_once)?\s*\(?\s*$/]];
const loads = (path) => LOADS.find(([files]) => files.test(path))?.[1] ?? null;
/** Files made of tags. `<name attribute="...">`: their grammar says which words are names: [[from, to]]. */
const TAGS = /\.(html?|xml|svg)$/i;
function tagNames(l) {
  const out = [];
  for (const m of l.matchAll(/<\/?([A-Za-z][\w:.-]*)((?:\s+[\w:@.-]+(?:=(?:"[^"]*"|'[^']*'|[^\s"'>=]+(?=[\s>])))?)*)(?=\s*\/?>)/gd)) {
    out.push(m.indices[1]);
    for (const a of m[2].matchAll(/\s+([\w:@.-]+)(?:="[^"]*"|='[^']*'|=[^\s"'>=]+)?/gd)) out.push(a.indices[1].map((x) => x + m.indices[2][0]));
  }
  return out;
}
/** `${NAME}` and `${NAME:-text}` in a value are names of settings, with a text for when there is none: only that is a text. */
function given(l, a, b) {
  const out = [];
  let at = a;
  for (const m of l.slice(a, b).matchAll(/\$\{[\w.-]+?(?::[-=?+]?((?:[^{}]|\$\{[^{}]*\})*))?\}/g)) {
    if (a + m.index > at) out.push([at, a + m.index]);
    at = a + m.index + m[0].length;
    if (m[1]) out.push([at - 1 - m[1].length, at - 1]);
  }
  if (at < b) out.push([at, b]);
  return out;
}
/** A line that gives something to a name, and one of a list. */
const SETTING = /^(\s*(?:-\s+)?(?:(?:export|set|ENV)\s+)?["']?[A-Za-z_][\w./-]*["']?\s*[:=]\s*|\s*-\s+)(\S.*?)\s*,?\s*$/, YAML = /\.ya?ml$/i;
/** A number as programs write it, with what is said of its kind: `0x1f`, `1_000`, `2.5e3`, `10px`, `7n`. */
const FIGURE = /(?<![\p{L}\p{N}_$])(?:0[xXbBoO][\da-fA-F_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[\p{L}%]*/gu;
const WORD = /[^\s"'`<>()[\]{},;=:/@]+/g, INNER = /[\p{L}\p{N}](?:.*[\p{L}\p{N}])?/u;
export const states = (lines, path) => [...told(lines, path)];
/** Files with a page in them: of `.vue` and `.svelte` the grammar reads the script alone, of the others there is none for the page. */
const PAGE = /\.(vue|svelte|astro|erb)$/i;
/** What a page says between its tags. Not what is put into it by code, `{name}`, `<%= name %>`, and not its script and styles. */
function* between(text, from = 0, to = text.length) {
  const re = /<(script|style)\b[\s\S]*?<\/\1\s*>|<!--[\s\S]*?(?:-->|$)|<%[\s\S]*?%>|<\?[\s\S]*?(?:\?>|$)|\{\{[\s\S]*?\}\}|<\/?[A-Za-z](?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^>"'{])*>|\{(?:[^{}]|\{[^{}]*\})*\}/gi, s = text.slice(from, to);
  let at = 0;
  for (const m of s.matchAll(re)) { if (m.index > at) yield [from + at, from + m.index]; at = m.index + m[0].length; }
  if (at < s.length) yield [from + at, to];
}
/** Stretches that lie in each other or overlap, as one. */
const once = (list) => { const out = []; for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) if (out.length && a < out.at(-1)[1]) out.at(-1)[1] = Math.max(out.at(-1)[1], b); else out.push([a, b]); return out; };
const page = (text, path) => (PAGE.test(path) ? [...between(text, /\.astro$/i.test(path) ? /^---\n[\s\S]*?\n---/.exec(text)?.[0].length ?? 0 : 0)] : []);
export function more(text, path, told) {
  const quotes = [...(told?.quotes ?? [])], words = [...(told?.words ?? [])], starts = [0], out = [];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  words.push(...page(text, path));
  // (a sign that is not closed on its line is an apostrophe or begins a text that goes on: both count, so nothing of it is overlooked)
  if (!told && CODE.test(path) && !PAGE.test(path)) {
    quotes.push(...over(text));
    const list = [...states(text.split('\n'), path)];
    list.forEach(([found, from, , , was], i) => {
      if (was) return;
      const l = text.slice(starts[i], (starts[i + 1] ?? text.length + 1) - 1), end = from < 0 ? l.length : from;
      for (let k = 0; k < end; k++) if ((l[k] === '"' || l[k] === "'") && !found.some(([a, b]) => k >= a - 1 && k <= b)) { const close = text.indexOf(l[k], starts[i] + k + 1); if (close > starts[i] + l.length) quotes.push([starts[i] + k + 1, close]); break; }
    });
  }
  const put = (kind, [a, b]) => { let i = starts.findLastIndex((s) => s <= a); for (; i < starts.length && starts[i] < b; i++) { const end = (starts[i + 1] ?? text.length + 1) - 1, x = Math.max(a, starts[i]), y = Math.min(b, end); if (x < y && /\S/.test(text.slice(x, y))) (out[i] ??= { quotes: [], words: [] })[kind].push([x - starts[i], y - starts[i]]); } };
  once(quotes).forEach((r) => put('quotes', r)); once(words).forEach((r) => put('words', r));
  return out;
}
/** What of some stretches lies in none of the others. */
const without = (list, others) => { let out = list; for (const [x, y] of others) out = out.flatMap(([a, b]) => (x < b && a < y ? [[a, x], [y, b]].filter(([p, q]) => p < q) : [[a, b]])); return out; };
/** Signs that begin, go on with or end a comment, by the grammar of the languages: `#` or `/**` where it begins, a star before the next of its lines, what closes it. */
const marks = (l, at, signs, from) => (at === from || (/^[<\/]/.test(l[from] ?? '') && at <= from + 2) || !l.slice(0, at).trim() ? /^(?:\*+|#+!?|--+|!--)$/.test(signs) : false) || (/^\*+$/.test(signs) && l[at + signs.length] === '/') || (signs === '--' && l[at + 2] === '>')
  // (what ends a sentence, behind a word in quotes or in brackets)
  || (/^[.!?]+$/.test(signs) && /\S/.test(l[at - 1] ?? ' ') && !/\S/.test(l[at + signs.length] ?? ' '));
/** The pieces of one line. @param more what more() says of it @param known (word, the line, from, to) => whether it says nothing new: a name of the project has it @param strange nobody knows whether it stands in the middle of a comment: what is in quotes, and every other word */
export function piecesOf(l, [list, from, end, at, , block = false], n, path = '', known = () => false, strange = false, more = null) {
  const out = [], settings = SETTINGS.test(path), people = isProse(path), commands = COMMANDS.test(path), module = loads(path), names = !strange && from !== 0 && TAGS.test(path) ? tagNames(l) : [];
  // Each word by itself, so that what stands around it can be read: `-[1: 8]`, `[2: 3]:[3: 8]@host`.
  const words = (from, to, taken, word) => {
    for (const m of l.slice(from, to).matchAll(WORD)) {
      // (signs that belong to a word are its punctuation. Signs that stand alone are a word like any other: `-`, or `!!**??`)
      const inner = INNER.exec(m[0]) ?? { index: 0, 0: m[0] };
      if (!/[\p{L}\p{N}]/u.test(m[0]) && marks(l, from + m.index, m[0], word === 'prose' ? from : -1)) continue;
      const a = from + m.index + inner.index, b = a + inner[0].length, end = from + m.index + m[0].length;
      if (taken.some(([x, y]) => x < b && a < y)) continue;
      // (one word of several names is no name: a passphrase looks the same)
      const name = known(inner[0], l, a, b, word);
      if (name && (word !== 'command' || known(inner[0], l, a, b, 'text'))) continue;
      // (what is a name of the project somewhere is asked about by its place in a command: nobody has to guess it)
      out.push({ line: n, word: name ? 'text' : word, from: a, to: b === end || /[.!?]/.test(l[b]) ? b : end });
    }
  };
  const taken = people ? [] : [...list];   // (in a sentence quotes and apostrophes say nothing)
  const comment = from >= 0 ? [[from, end]] : [], written = more && !people ? without(more.words, comment) : [];
  if (more && !people) taken.push(...without(more.quotes, [...taken, ...comment]).filter(([a, b]) => /\S/.test(l.slice(a, b))));
  if (settings && from !== 0) {
    // (what a setting is called the grammar of the file says: YAML by a colon, not in a text of several lines, the others by `=` as well)
    const yaml = YAML.test(path), said = l.slice(at, from > 0 ? from : undefined), m = SETTING.exec(said), sets = m && !(yaml && /=\s*$/.test(m[1])) && !(block && !m[1].includes(':'));
    if (sets && !/^[[{|>&*!]/.test(m[2]) && !taken.some(([a]) => a >= at + m[1].length)) taken.push([at + m[1].length, at + m[1].length + m[2].length]);
    if (!strange && !block) { const k = sets ? m[1] : yaml ? /^\s*(?:-\s+)?[\w./-]+:\s*$/.exec(said)?.[0] : /^\s*\[[^\]"']*\]\s*$/.exec(said)?.[0]; if (k) names.push([at, at + k.length]); }
  }
  // several words are a sentence or a command, and an address or `a:b` has its parts: what stands in it is hidden, not
  // that it is one. Where every word is known it is hidden as a whole, or nobody would be asked about it.
  for (const [a, b] of taken.flatMap(([a, b]) => given(l, a, b))) {
    if (!strange && module?.test(l.slice(0, a - 1))) continue;
    const before = out.length;
    if (/\S\s+\S|:\/\/|[^\s:=@][:=@][^\s:=@]/.test(l.slice(a, b))) words(a, b, [], 'text');
    if (out.length === before) out.push({ line: n, from: a, to: b });
  }
  if (strange) { words(at, l.length, taken, 'prose'); return out.sort((a, b) => a.from - b.from); }
  // (what a file of settings holds over several lines is mostly a script)
  if ((commands || settings) && from !== 0) words(at, from > 0 ? from : l.length, [...taken, ...names], 'command');
  if (people) words(at, l.length, [...taken, ...names], 'prose'); else { if (from >= 0) words(from, end, taken, 'prose'); for (const [a, b] of written) words(a, b, taken, 'prose'); }
  // a number in the code is a value like one in quotes: the line it stands on says what it is for
  if (!people && !commands && !settings) for (const m of l.slice(at).matchAll(FIGURE)) { const a = at + m.index, b = a + m[0].length; if (!(from >= 0 && a >= from && a < end) && !written.some(([x, y]) => x < b && a < y) && !taken.some(([x, y]) => x < b && a < y)) out.push({ line: n, from: a, to: b }); }
  return out.sort((a, b) => a.from - b.from);
}
/** @param path what the text is a piece of; '' for a message */
export const pieces = (text, path = '', known, strange = false) => { const lines = text.split('\n'); return (strange ? lines.flatMap((l) => states([l], path)) : states(lines, path)).flatMap((s, n) => piecesOf(lines[n], s, n, path, known, strange)); };
