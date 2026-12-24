// Vue and Svelte files as one piece of TypeScript, line for line: the script as it is, and every expression of the page
// part as a statement on its own line, inside the loops and slots that give it names. A button's `@click="close(tab)"`
// is then a call like any other, and the graph needs to know nothing about either.
//
// Whoever asks for the elements (`els`, a list that is filled) gets what they say written out too: a condition of the page
// part is an `if` around what it holds, and `wrkrOn(3, 'click', save)`, `wrkrIs(3, 'disabled', !valid)` and
// `wrkrBind(3, 'value', name)` are what element 3 listens for, what it is given and what it writes to.
import { HTML, scriptsInto } from './html.mjs';

/** The end of a JavaScript expression that starts at `i` and is closed by `close`, strings, templates and comments skipped. */
function until(s, i, close) {
  const open = [];
  for (; i < s.length; i++) {
    const c = s[i];
    if (!open.length && c === close) return i;
    if (c === '"' || c === "'") { for (i++; i < s.length && s[i] !== c; i++) if (s[i] === '\\') i++; continue; }
    if (c === '`') { for (i++; i < s.length && s[i] !== '`'; i++) { if (s[i] === '\\') i++; else if (s[i] === '$' && s[i + 1] === '{') i = until(s, i + 2, '}'); } continue; }
    if (c === '/' && s[i + 1] === '*') { i = s.indexOf('*/', i + 2); if (i < 0) return s.length; i++; continue; }
    if (c === '/' && s[i + 1] === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '(' || c === '[' || c === '{') open.push(c);
    else if (c === ')' || c === ']' || c === '}') open.pop();
  }
  return s.length;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const pascal = (tag) => tag.replace(/(^|-)([a-z])/g, (_, d, c) => c.toUpperCase());

/** What the page part says in code. `say(offset, code)` puts code on the line of an offset. */
function page(s, from, to, say, svelte, els) {
  const up = [], blocks = [];   // elements that are open: { tag, ends }, `ends` how many blocks to close after it
  const brace = (i) => { const end = until(s, i + 1, '}'); return [s.slice(i + 1, end), end + 1]; };
  /** What an element listens for, is bound to and is switched off by. */
  const told = (attrs, n) => {
    for (const a of attrs) {
      const code = a.v?.code ?? (svelte ? undefined : a.v?.text), on = svelte ? /^on:?([a-zA-Z][\w|]*)/.exec(a.n)?.[1] : /^(?:@|v-on:)([\w:.-]+)/.exec(a.n)?.[1];
      if (on && code === undefined) { if (svelte) say(a.at, `;wrkrOn(${n}, '${on}', 'given on');`); continue; }
      if (on) { say(a.v.at, `;wrkrOn(${n}, '${on}', ${svelte || /^\s*(async\s*)?(function\b|\(|[\w$]+\s*=>)/.test(code) || /^\s*[\w$.]+\s*$/.test(code) ? code : `($event) => {${code}\n}`.replace('\n}', '}')});`); continue; }
      const bind = svelte ? /^bind:(\w+)/.exec(a.n)?.[1] : /^v-model/.test(a.n) ? 'value' : null;
      if (bind) say(a.v?.at ?? a.at, `;wrkrBind(${n}, '${bind}', ${code ?? bind});`);
      else if (code !== undefined && (svelte || /^(:|v-bind:|v-show$)/.test(a.n)) && /\S/.test(code)) say(a.v.at, `;wrkrIs(${n}, '${a.n.replace(/^(:|v-bind:)/, '')}', ${code});`);
      else if (svelte && !a.n) say(a.at, `;wrkrIs(${n}, '${a.v.trim().replace(/'/g, '')}', ${a.v.trim().replace(/^\.\.\./, '')});`);
    }
  };
  let i = from;
  while (i < to) {
    if (s.startsWith('<!--', i)) { const e = s.indexOf('-->', i); i = e < 0 ? to : e + 3; continue; }
    if (s[i] === '<' && s[i + 1] === '/') {
      const e = s.indexOf('>', i), tag = s.slice(i + 2, e).trim(), k = up.findLastIndex((x) => x.tag === tag);
      if (k >= 0) for (const x of up.splice(k)) { if (x.mine >= 0) els[x.mine].end = e < 0 ? to : e + 1; if (x.ends) say(i, '}'.repeat(x.ends)); }
      i = e < 0 ? to : e + 1; continue;
    }
    const m = s[i] === '<' && /^<([A-Za-z][\w.:-]*)/.exec(s.slice(i, i + 80));
    if (m) {
      const tag = m[1], at = i, attrs = [];
      let closed = false;
      for (i += m[0].length; i < to;) {
        if (/\s/.test(s[i])) { i++; continue; }
        if (s[i] === '>') { i++; break; }
        if (s[i] === '/' && s[i + 1] === '>') { closed = true; i += 2; break; }
        if (svelte && s[i] === '{') { const p = i, [code, e] = brace(i); attrs.push({ n: '', v: code, at: p }); i = e; continue; }
        const p = i;
        while (i < to && !/[\s=>]/.test(s[i]) && !(s[i] === '/' && s[i + 1] === '>')) { if (s[i] === '[') i = until(s, i + 1, ']'); i++; }
        const n = s.slice(p, i);
        let v = null, w = i;
        while (/\s/.test(s[w] ?? '')) w++;
        if (s[w] === '=') {
          i = w + 1;
          while (/\s/.test(s[i] ?? '')) i++;
          const q = s[i], start = i;
          if (svelte && q === '{') { const [code, e] = brace(i); v = { code, at: start }; i = e; }
          else if (q === '"' || q === "'") {
            const e = svelte ? endQuote(s, i + 1, q) : s.indexOf(q, i + 1);
            v = { text: s.slice(i + 1, e < 0 ? to : e), at: i + 1 }; i = e < 0 ? to : e + 1;
          } else { while (i < to && !/[\s>]/.test(s[i])) i++; v = { text: s.slice(start, i), at: start }; }
        } else if (i === p) i++;
        attrs.push({ n, v, at: p });
      }
      let ends = 0;
      const block = (o, code) => { say(o, code); ends++; };
      const overEach = (text, o) => { const f = /^\s*(\([\s\S]*?\)|[\s\S]*?)\s+(?:in|of)\s+([\s\S]*)$/.exec(text); if (f) block(o, `;for (const [${f[1].replace(/^\(([\s\S]*)\)$/, '$1')}] of (${f[2]})) {`); };
      const mine = els ? els.push({ tag, attrs: Object.fromEntries(attrs.filter((a) => a.n && !/^[@:#]|^v-|^on:|^bind:/.test(a.n) && a.v?.text !== undefined && !(svelte && a.v.text.includes('{'))).map((a) => [a.n, a.v.text])), text: (/^[^<{]*/.exec(s.slice(i, i + 200))?.[0] || '').trim(), offset: at, open: i, end: i }) - 1 : -1;
      const itself = () => { if (/^[A-Z]/.test(tag) || tag.includes('.')) say(at, `;${tag};`); else if (!svelte && tag.includes('-')) say(at, `;${pascal(tag)};`); };
      if (els && !svelte) {
        for (const a of attrs) if (a.n === 'v-if' && a.v) block(at, `;if (${a.v.text}) {`); else if (a.n === 'v-else-if' && a.v) block(at, `else if (${a.v.text}) {`); else if (a.n === 'v-else') block(at, 'else {');
        for (const a of attrs) if (a.n === 'v-for' && a.v) overEach(a.v.text, at);
      }
      itself();
      if (els) { say(at, `;wrkrEl(${mine});`); told(attrs, mine); }
      if (svelte) for (const a of attrs) {
        if (!a.n && els) continue;
        if (!a.n) { const e = a.v.trim(); say(a.at, `;(${e.startsWith('...') ? e.slice(3) : e});`); continue; }
        if (els && a.v?.code !== undefined && !/^(use|transition|in|out|animate|class|style):/.test(a.n)) continue;
        if (a.v?.code !== undefined) say(a.v.at, `;(${a.v.code});`);
        else if (a.v?.text) for (let k = a.v.text.indexOf('{'); k >= 0; k = a.v.text.indexOf('{', k + 1)) { const e = until(a.v.text, k + 1, '}'); say(a.v.at + k, `;(${a.v.text.slice(k + 1, e)});`); k = e; }
        else if (/^(bind|class|on|use|transition|in|out|animate):/.test(a.n) && !a.v) say(a.at, `;${a.n.split(':')[1].split('|')[0]};`);
        if (/^(use|transition|in|out|animate):/.test(a.n) && a.v) say(a.at, `;${a.n.split(':')[1].split('|')[0]};`);
      } else {
        // names given by the element itself come first: they hold for its other attributes
        for (const a of attrs) if (!els && a.n === 'v-for' && a.v) overEach(a.v.text, a.v.at);
        for (const a of attrs) if (/^(#|v-slot\b|slot-scope$)/.test(a.n) && a.v?.text.trim()) block(a.v.at, `;for (const ${/^[\s\S]*[{[]/.test(a.v.text) ? a.v.text : `[${a.v.text}]`} of []) {`);
        for (const a of attrs) {
          if (!a.v || !/^(@|:|\.|v-)/.test(a.n) || /^(v-for|v-slot|v-pre)\b/.test(a.n) || (els && /^(@|:|v-on:|v-bind:|v-if$|v-else-if$|v-model|v-show$)/.test(a.n))) continue;
          // a handler may be statements; everything else is one expression
          say(a.v.at, /^(@|v-on:)/.test(a.n) ? `;{${/^\s*(async\s*)?(function\b|\(|[\w$]+\s*=>)/.test(a.v.text) ? `;(${a.v.text})` : a.v.text};}` : `;(${a.v.text});`);
        }
      }
      if (tag === 'script' || tag === 'style') { const e = s.indexOf(`</${tag}`, i); i = e < 0 ? to : e; }
      if (closed || VOID.has(tag)) { if (ends) say(i, '}'.repeat(ends)); } else up.push({ tag, ends, mine });
      continue;
    }
    if (!svelte && s.startsWith('{{', i)) { const e = s.indexOf('}}', i); if (e < 0) break; say(i, `;(${s.slice(i + 2, e)});`); i = e + 2; continue; }
    if (svelte && s[i] === '{') {
      const at = i, [code, e] = brace(i), b = /^([#:/@])(\w+)\s*([\s\S]*)$/.exec(code);
      i = e;
      if (!b) { say(at, `;(${code});`); continue; }
      const [, mark, word, rest] = b;
      if (mark === '/') { blocks.pop(); say(at, '}'); continue; }
      if (mark === '@') { say(at, word === 'const' ? `;const ${rest};` : `;(${rest});`); continue; }
      if (mark === ':' && els && blocks.at(-1) === 'if') { say(at, /^if\b/.test(rest) ? `} else if (${rest.slice(2)}) {` : '} else {'); continue; }
      if (mark === ':') { const f = /^(?:if\s+)?([\s\S]*)$/.exec(rest)[1]; say(at, word === 'then' || word === 'catch' ? `}{${f ? `let ${f} = null;` : ''}` : `}{${f ? `;(${f});` : ''}`); continue; }
      blocks.push(word);
      if (els && word === 'if') { say(at, `;if (${rest}) {`); continue; }
      const each = word === 'each' && /^([\s\S]*?)\s+as\s+([\s\S]*)$/.exec(rest);
      if (each) {
        const key = /^([\s\S]*?)\s*(\(([\s\S]*)\))?\s*$/.exec(each[2]);
        say(at, `;for (const [${key[1]}] of (${each[1]})) {${key[3] ? `;(${key[3]});` : ''}`);
      } else if (word === 'snippet') say(at, `;function ${rest} {`);
      else if (word === 'await') { const t = /^([\s\S]*?)(?:\s+(?:then|catch)\s+([\s\S]*))?$/.exec(rest); say(at, `;{;(${t[1]});${t[2] ? `let ${t[2]} = null;` : ''}`); }
      else say(at, `;{;(${rest});`);
      continue;
    }
    i++;
  }
  for (const x of up.reverse()) if (x.ends) say(to - 1, '}'.repeat(x.ends));
}

/** The closing quote of a Svelte attribute, whose text may hold `{code with "quotes"}`. */
function endQuote(s, i, q) { for (; i < s.length && s[i] !== q; i++) if (s[i] === '{') i = until(s, i + 1, '}'); return i; }

/** Files that hold a page and its code in one: components, and pages of html with scripts in them. */
export const isMarkup = (path) => /\.(vue|svelte)$/.test(path) || HTML.test(path);

/** { text, typed, jsx }: the file as TypeScript (`jsx`: as JavaScript), each piece on the line it was written on. @param els filled with the elements of the page part, when it is given */
export function codeOf(path, source, els = null) {
  const s = source.replace(/\r\n/g, '\n'), svelte = path.endsWith('.svelte'), starts = [0];
  for (let i = s.indexOf('\n'); i >= 0; i = s.indexOf('\n', i + 1)) starts.push(i + 1);
  const rows = starts.map(() => '');
  const rowAt = (o) => { let a = 0, b = starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (starts[m] <= o) a = m; else b = m - 1; } return a; };
  const say = (o, code) => { const r = rowAt(o); code.split('\n').forEach((l, k) => { rows[Math.min(r + k, rows.length - 1)] += l; }); };
  if (HTML.test(path)) { scriptsInto(s, say, els); return { text: rows.join('\n'), typed: false, jsx: true }; }
  let typed = false, last = 0;
  const parts = [];
  for (const m of s.matchAll(/<(script|style)(\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g)) {
    parts.push([last, m.index]); last = m.index + m[0].length;
    if (m[1] === 'style') continue;
    if (/\blang\s*=\s*["']?(ts|typescript|tsx)\b/.test(m[2] ?? '')) typed = true;
    say(m.index + m[0].indexOf('>') + 1, m[3]);
    // the end of a script is the end of its last statement
    say(m.index + m[0].length - 1, ';');
  }
  parts.push([last, s.length]);
  if (svelte) { for (const [a, b] of parts) page(s, a, b, say, true, els); }
  else { const a = /<template(\s[^>]*)?>/.exec(s), b = s.lastIndexOf('</template'); if (a && b > a.index && !/\blang\s*=\s*["']?pug/.test(a[1] ?? '')) page(s, a.index + a[0].length, b, say, false, els); }
  let text = rows.join('\n');
  // `$count` is the value of the store `count`; the runes of Svelte 5 are functions of the language, and
  // `'$lib/game'` is the name of a folder
  if (svelte && !els) text = text.replace(/(?<![\w$.'"`])\$(?!(?:state|derived|effect|props|bindable|inspect|host)\b)([A-Za-z_]\w*)/g, '$1');
  return { text, typed };
}

/** The elements of a file's page part, or of a page that is nothing else (HTML, an Angular template), where they are in this very text: [{ tag, offset }]. */
export function tagsOf(path, s, from = 0, to = s.length) {
  const els = [], nothing = () => {}, svelte = path.endsWith('.svelte');
  let last = from;
  if (path.endsWith('.vue')) { const a = /<template(\s[^>]*)?>/.exec(s), b = s.lastIndexOf('</template'); if (a && b > a.index && !/\blang\s*=\s*["']?pug/.test(a[1] ?? '')) page(s, a.index + a[0].length, b, nothing, false, els); return els; }
  for (const m of s.slice(from, to).matchAll(/<(script|style)(\s[^>]*)?>[\s\S]*?<\/\1\s*>/g)) { page(s, last, from + m.index, nothing, svelte, els); last = from + m.index + m[0].length; }
  page(s, last, to, nothing, svelte, els);
  return els;
}
