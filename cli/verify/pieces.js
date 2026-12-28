// A piece of the source, found in the script the browser runs.
//
// What stands in a condition is asked for by the code that runs, not by the code as it was written: a build gives names
// other names, and a value may be handed out by a function of a library (`amount` runs as `$.get(amount)`). Where the build
// left a source map, the piece is the expression that holds everything mapped into it, with what the build put around it:
// that is known from its name, which the source does not have. Without a map the script is the source.
import { grammar, hasError } from '../../engine/graph/parse.mjs';
import { shapeOf, turned } from './forks.js';

const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'function', 'arrow_function', 'method_definition', 'generator_function', 'generator_function_declaration']);
const VALUES = /^(identifier|this|property_identifier|member_expression|subscript_expression|call_expression|new_expression|binary_expression|unary_expression|ternary_expression|parenthesized_expression|template_string|string|number|regex|array|object|true|false|null|undefined|shorthand_property_identifier)$/;

/** Is it made of names and of what stands there as it is, and only put together in ways that run nothing? Then reading it changes nothing, whatever the names hold. */
const STILL = new Set(['identifier', 'this', 'true', 'false', 'null', 'undefined', 'number', 'string', 'parenthesized_expression', 'ternary_expression']), JOINS = new Set(['===', '!==', '&&', '||', '??']), OWN = new Set(['!', 'typeof', 'void']);
const still = (n) => (STILL.has(n.type) || (n.type === 'binary_expression' && JOINS.has(n.childForFieldName('operator')?.text)) || (n.type === 'unary_expression' && OWN.has(n.child(0).text))) && (n.type === 'string' || n.namedChildren.every(still));
/**
 * The same expression, every step of it handed to the page's own reader (held.js, `reader`): reading a name of a thing, calling
 * a method, putting two values together. Each goes on only where nothing of the app can run by it, and breaks off before it
 * would. null: something in it changes, waits or makes, or is of a kind nobody looks into here.
 */
export function calmly(n) {
  const kids = (x) => x.namedChildren.filter((c) => c.type !== 'comment'), field = (x, k) => x.childForFieldName(k), soft = (x) => x.children.some((c) => c.type === 'optional_chain' || c.type === '?.'), W = '__wrkrHold.r';
  const no = (why) => { throw new Error(why); }, all = (l) => l.map((x) => (x.type === 'arrow_function' ? closure(x) : x.type === 'spread_element' ? `...${W}.each(${of(x.namedChildren[0])})` : of(x))).join(',');
  const closure = (x) => {
    const p = field(x, 'parameters') ?? field(x, 'parameter'), l = p.type === 'identifier' ? [p] : kids(p), body = field(x, 'body');
    if (x.child(0).type === 'async' || body.type === 'statement_block' || !l.every((y) => y.type === 'identifier')) no('a function of more than one expression');
    return `${W}.own((${l.map((y) => y.text).join(',')})=>(${of(body)}))`;
  };
  // (`a?.b.c`: where `a` is nothing, all of it is.)
  const chain = (x) => { let s = false; for (let y = x; ['member_expression', 'subscript_expression', 'call_expression'].includes(y.type); y = field(y, 'object') ?? field(y, 'function')) s ||= soft(y); return s; };
  const held = (x, y) => (soft(y) ? `${W}.there(${link(x)})` : link(x));
  const link = (x) => {
    if (x.type === 'member_expression') { const k = field(x, 'property'); if (k.type !== 'property_identifier' || field(x, 'object').type === 'super') no('a name of its own'); return `${W}.get(${held(field(x, 'object'), x)},${JSON.stringify(k.text)})`; }
    if (x.type === 'subscript_expression') return `${W}.get(${held(field(x, 'object'), x)},${W}.flat(${of(field(x, 'index'))}))`;
    if (x.type === 'call_expression') {
      const f = field(x, 'function'), a = field(x, 'arguments'); if (a?.type !== 'arguments' || soft(x)) no('no plain call');
      if (f.type === 'member_expression') return `${W}.call(${held(field(f, 'object'), f)},${JSON.stringify(field(f, 'property').text)},[${all(kids(a))}])`;
      return f.type === 'identifier' ? `${W}.call(null,${f.text},[${all(kids(a))}])` : no('a function that is made there');
    }
    return of(x);
  };
  const of = (x) => {
    const { type } = x, op = field(x, 'operator')?.text;
    if (type === 'string' || type === 'regex') return x.text;
    if (type === 'parenthesized_expression' && kids(x).length === 1) return `(${of(kids(x)[0])})`;
    if (type === 'ternary_expression') return `(${of(field(x, 'condition'))}?${of(field(x, 'consequence'))}:${of(field(x, 'alternative'))})`;
    if (type === 'unary_expression') { const o = x.child(0).text, y = field(x, 'argument'); return OWN.has(o) ? `(${o} ${of(y)})` : ['-', '+', '~'].includes(o) ? `(${o} ${W}.flat(${of(y)}))` : no(o); }
    if (type === 'binary_expression') {
      const [a, b] = [field(x, 'left'), field(x, 'right')], none = (y) => y.type === 'null' || y.type === 'undefined';
      if (op === 'in') no(op);
      if (op === 'instanceof') return `${W}.kind(${of(a)},${of(b)})`;
      return JOINS.has(op) || (/^[!=]=$/.test(op) && (none(a) || none(b))) ? `(${of(a)} ${op} ${of(b)})` : `(${W}.flat(${of(a)}) ${op} ${W}.flat(${of(b)}))`;
    }
    if (['member_expression', 'subscript_expression', 'call_expression'].includes(type)) return chain(x) ? `${W}.maybe(()=>${link(x)})` : link(x);
    if (type === 'template_string') { let out = '', from = x.startIndex; for (const c of kids(x).filter((y) => y.type === 'template_substitution')) { out += `${x.text.slice(from - x.startIndex, c.startIndex - x.startIndex)}\${${W}.flat(${of(kids(c)[0])})}`; from = c.endIndex; } return out + x.text.slice(from - x.startIndex); }
    if (type === 'array') return `[${all(kids(x))}]`;
    if (type === 'object') return `{${kids(x).map((p) => (p.type === 'pair' && ['property_identifier', 'string', 'number'].includes(field(p, 'key').type) ? `${field(p, 'key').text}:${of(field(p, 'value'))}` : p.type === 'shorthand_property_identifier' ? p.text : no(p.type))).join(',')}}`;
    return STILL.has(type) && !x.namedChildCount ? x.text : no(type);
  };
  try { return of(n); } catch { return null; }
}
/** Does this text read as one expression? */
const reads = (code) => { try { new Function(`return (${code}\n)`); return true; } catch { return false; } };   // eslint-disable-line no-new-func

/**
 * Where pieces of one source file run in a script: Map key -> [{ code, at, fns: [[from, to]], still, calm }], the functions around it
 * from the inside out; still: reading it runs nothing; calm: the same as `calmly` has it, or null. text: the script; source: the file as it is written.
 * pieces: [{ key, line, col, endLine, endCol, op }], counted from 1, the end not in it; op: which test it is, if it is one. One
 * with a `fork` is not to be asked but to be counted: of it there is [{ shape }], how the count says which way it went (forks.js).
 * marks: [{ at, line, col, mine }] of its source map, by `at`: where in the script something of a source begins, and whether
 * that is this file; null when the script is the file, or stands in it from line `row` and column `col0` on.
 */
export async function piecesIn(text, source, pieces, marks, row = 0, col0 = 0) {
  const read = await grammar('javascript'), out = new Map();
  let starts = null;
  const offset = (line, col) => { if (!starts) { starts = [0]; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1); } return (starts[line - 1 - row] ?? NaN) + col - 1 - (line - 1 === row ? col0 : 0); };
  const rows = [0]; for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) rows.push(i + 1);
  const inSource = (line, col) => rows[line - 1] + col - 1;
  const words = (t) => t.replace(/\s+/g, ' ').trim();
  const names = new Set(source.match(/[\w$]+/g)), ours = (n) => (n.text.length < 200 ? n.text.match(/[\w$]+/g) ?? [] : ['']).every((w) => names.has(w));
  const by = new Map();   // the marks of each line of the source
  for (const [i, m] of (marks ?? []).entries()) if (m.mine) (by.get(m.line) ?? by.set(m.line, []).get(m.line)).push(i);
  read(text, (root) => {
    for (const p of pieces) {
      const runs = [];
      if (!marks) { const a = offset(p.line, p.col), b = offset(p.endLine, p.endCol); if (a >= 0 && b <= text.length) runs.push([a, b - 1]); }
      else {
        const within = ({ line, col }) => (line > p.line || (line === p.line && col >= p.col)) && (line < p.endLine || (line === p.endLine && col < p.endCol)), all = [];
        for (let l = p.line; l <= p.endLine; l++) for (const i of by.get(l) ?? []) if (within(marks[i])) all.push(i);
        all.sort((a, b) => a - b);
        const place = (i) => `${marks[i].line}:${marks[i].col}`, whole = new Set(all.map(place)).size, now = [];
        for (const [n, i] of all.entries()) { now.push(i); if (all[n + 1] !== i + 1) { if (new Set(now.map(place)).size === whole) runs.push([marks[now[0]].at, marks[now.at(-1)].at]); now.length = 0; } }
        // A build may note only where lines begin. Where the script has the same text from there on, up to the end of the piece, the piece is where it stands in it.
        if (!all.length) for (const i of by.get(p.line) ?? []) {
          const m = marks[i], from = inSource(p.line, m.col), a = inSource(p.line, p.col), b = inSource(p.endLine, p.endCol);
          if (m.col <= p.col && text.slice(m.at, m.at + b - from) === source.slice(from, b)) runs.push([m.at + a - from, m.at + b - from - 1]);
        }
      }
      for (const [a, b] of runs) {
        let n = root.descendantForIndex(a, b);
        while (n && !VALUES.test(n.type)) n = n.parent && !/statement|declaration|declarator|body/.test(n.parent.type) ? n.parent : null;
        if (!n) continue;
        for (let up = n.parent; up; up = n.parent) {
          if (up.type === 'member_expression' && !(ours(up.childForFieldName('object')) && n.type !== 'property_identifier')) n = up;
          else if (up.type === 'arguments' && up.namedChildren.length === 1 && up.parent?.type === 'call_expression' && !ours(up.parent.childForFieldName('function'))) n = up.parent;
          else break;
        }
        if (p.fork) { if (!hasError(n)) (out.get(p.key) ?? out.set(p.key, []).get(p.key)).push({ shape: shapeOf(n, { op: p.op, of: p.of, kind: p.kind, joined: words(p.code) !== words(source.slice(inSource(p.line, p.col), inSource(p.endLine, p.endCol))) }) }); continue; }
        if (n.type === 'property_identifier' || hasError(n) || !reads(n.text)) continue;
        if (n.parent?.type === 'assignment_expression' &&   // (what is only put there is not read; `+=` reads it first)
          n.parent.childForFieldName('left')?.startIndex === n.startIndex) continue;
        const fns = [];
        for (let f = n.parent; f; f = f.parent) if (FUNCTIONS.has(f.type) && f.childForFieldName('body')?.startIndex <= n.startIndex) fns.push([f.childForFieldName('body').startIndex, f.endIndex]);
        if (fns.length) (out.get(p.key) ?? out.set(p.key, []).get(p.key)).push({ code: turned(p, n) ? `!(${n.text})` : n.text, at: n.startIndex, fns, still: still(n), calm: still(n) ? null : ((c) => c && (turned(p, n) ? `!(${c})` : c))(calmly(n)) });
      }
    }
  });
  return out;
}
