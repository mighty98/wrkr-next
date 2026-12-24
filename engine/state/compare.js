// What the app compares a field with, where it reads it.
//
// The client's own checks decide what a session must look like: a claim
// compared with a constant (`payload.type === AUTH_TYPES.USER`), an expiry
// compared with the clock (`exp <= Date.now() / 1000`), a flag compared with
// a literal (`token === "true"`). A comparison with a constant can't be
// observed (=== calls no trap), but where it happens can: the probe records
// the script location of every read. At that location in the served
// (generated) code, the expression the read is compared with is found by a
// small scanner, and its value is read either directly (a literal) or by
// the browser's debugger, paused at the read, evaluating the expression in
// that call frame without side effects. These values become candidates
// for the field; which of them the app accepts is still decided by
// rendering (explore.js).

const LITERAL = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`$]*`|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|true|false|null|void 0|!0|!1)$/;
export function literal(text) {
  const t = text.trim();
  if (!LITERAL.test(t)) return { ok: false };
  if (t === 'void 0') return { ok: true, value: undefined };
  if (t === '!0') return { ok: true, value: true };
  if (t === '!1') return { ok: true, value: false };
  if (t[0] === "'" || t[0] === '`') return { ok: true, value: t.slice(1, -1).replace(/\\(.)/g, '$1') };
  return { ok: true, value: JSON.parse(t) };
}

const COMPARE = /^(===|!==|==|!=|<=|>=|<(?!<)|>(?!>))/;
const ARITH = /^([-+*/%](?![-+=]))/;
const FLIP = { '<': '>', '>': '<', '<=': '>=', '>=': '<=' };
const OPEN = '([{', CLOSE = ')]}';

// The end of one operand starting at i: balanced brackets and strings,
// up to an operator or delimiter at depth 0.
function operandEnd(src, i) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '"' || c === "'" || c === '`') { j = stringEnd(src, j); continue; }
    if (OPEN.includes(c)) { depth++; continue; }
    if (CLOSE.includes(c)) { if (!depth) return j; depth--; continue; }
    if (depth) continue;
    if (j > i && (',;?:'.includes(c) || /^(&&|\|\||\?\?|===|!==|==|!=|<=|>=|[<>]|[-+*/%])/.test(src.slice(j, j + 3)))) return j;
  }
  return src.length;
}
function stringEnd(src, j) {
  const q = src[j];
  for (let k = j + 1; k < src.length; k++) { if (src[k] === '\\') k++; else if (src[k] === q) return k; }
  return src.length;
}

// Comparisons of the property `prop` read at offset `at` of `src`:
// [{ op, expr, typeof }] where op is how the field relates to expr
// (field <op> expr), and typeof marks `typeof field === expr`. A read
// assigned to a local (`const exp = payload?.exp`) is followed to the uses
// of that local just after it.
export function comparisonsAt(src, at, prop) {
  const from = Math.max(0, at - 2);
  const name = esc(prop);
  const hit = src.slice(from, at + 400).match(new RegExp(String.raw`(\?\.|\.)\s*${name}(?![\w$])|\[\s*(["'])${name}\2\s*\]`));
  if (!hit) return [];
  let start = from + hit.index;
  const end = start + hit[0].length;
  start = chainStart(src, start);
  const out = analyse(src, start, end);
  const alias = src.slice(Math.max(0, start - 80), start).match(/(?:^|[,;{(\s])(?:const |let |var )?([A-Za-z_$][\w$]*)\s*=$/);
  if (alias) {
    const re = new RegExp(String.raw`(?<![\w$.])${esc(alias[1])}(?![\w$])`, 'g');
    re.lastIndex = end;
    const limit = end + ALIAS_REACH;
    for (let m = re.exec(src); m && m.index < limit; m = re.exec(src)) out.push(...analyse(src, m.index, m.index + m[0].length));
  }
  return out.filter((c) => c.expr && c.expr.length < 200);
}
// How far after a read its local alias is followed (characters of generated code).
const ALIAS_REACH = 600;
const esc = (s) => s.replace(/[$]/g, '\\$');
// Where the member chain ending before `i` starts: identifiers, dots,
// optional chaining, and balanced calls or indexes (`f(x)?.a`, `a[0].b`).
function chainStart(src, i) {
  let s = i;
  for (;;) {
    while (s > 0 && /[\w$.?]/.test(src[s - 1])) s--;
    const c = src[s - 1];
    if (c !== ')' && c !== ']') return s;
    let depth = 0, k = s - 1;
    for (; k >= 0; k--) {
      if (src[k] === ')' || src[k] === ']') depth++;
      else if (src[k] === '(' || src[k] === '[') { depth--; if (!depth) break; }
    }
    if (k < 0) return s;
    s = k;
  }
}

function analyse(src, start, end) {
  const after = src.slice(end).match(/^\s*/)[0].length + end;
  // Reading deeper (a.b.c), calling it, or assigning it: not a comparison of this value.
  if (/^(\??\.[\w$]|\[|\(|=(?!=))/.test(src.slice(after))) return [];
  const out = [];
  const before = src.slice(0, start).trimEnd();
  const isTypeof = /(^|[^\w$])typeof$/.test(before);
  // value [arith ...] <op> expr
  let j = after;
  for (let n = 0; n < 4; n++) {
    const a = src.slice(j).match(ARITH);
    if (!a) break;
    j = operandEnd(src, j + a[0].length);
    j += src.slice(j).match(/^\s*/)[0].length;
  }
  const op = src.slice(j).match(COMPARE);
  if (op) {
    const k = j + op[0].length;
    // (The other side with its arithmetic: `serverNow() + margin`, `Date.now() / 1e3`.)
    let e = operandEnd(src, k);
    for (let n = 0; n < 4; n++) {
      const rest = src.slice(e).match(/^\s*/)[0].length + e;
      const a = src.slice(rest).match(ARITH);
      if (!a) break;
      e = operandEnd(src, rest + a[0].length);
    }
    out.push({ op: op[0], expr: src.slice(k, e).trim(), typeof: isTypeof });
  }
  // expr <op> value
  const lhs = before.match(/((?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[\w$.]+|!0|!1|void 0))\s*(===|!==|==|!=|<=|>=|<|>)$/);
  if (!op && lhs && !isTypeof) out.push({ op: FLIP[lhs[2]] ?? lhs[2], expr: lhs[1] });
  // switch (value) { case a: ... }
  if (/switch\s*\($/.test(before) && /^\s*\)\s*\{/.test(src.slice(end))) {
    for (const c of src.slice(end, end + 4000).matchAll(/case\s+([^:]+?):/g)) out.push({ op: '===', expr: c[1].trim() });
  }
  return out;
}

// How the app uses the property `prop` read at offset `at` of `src`: the
// kinds of value its code takes it for, from the operator or call at the
// read (or at the uses of a local it is assigned to). Code states the type a
// marker would only guess at, and a marker at such a site breaks it: text
// compared as a number (n >= total_pages) is never true, and a loop on it
// never ends.
//   number:  an ordering (<, <=, >, >=) or arithmetic (- * / %; + also
//            joins text), .toFixed
//   list:    an array method (.map, .filter, .forEach, ...), spread, for...of
//   text:    a string method (.split, .toLowerCase, .trim, .startsWith, ...),
//            a template's ${}
//   date:    the argument of new Date(), Date.parse(), dayjs(), moment(),
//            parseISO(), format()
//   encoded: the argument of JSON.parse()
//   flag:    a condition (if (x), x ?, !x, x &&, x ||): present or absent
//   present: a default for when it is absent (x ?? d, x || d): any value
// (.length and .includes are both a list's and a string's: no kind.)
const LIST_METHOD = /^\??\.(map|filter|forEach|reduce|reduceRight|some|every|find|findIndex|findLast|flatMap|flat|join|sort|reverse|push)\s*\(/;
const TEXT_METHOD = /^\??\.(split|toLowerCase|toUpperCase|toLocaleLowerCase|toLocaleUpperCase|trim|trimStart|trimEnd|startsWith|endsWith|replace|replaceAll|padStart|padEnd|charAt|charCodeAt|localeCompare|normalize|match|matchAll|substring)\s*\(/;
const NUMBER_METHOD = /^\??\.(toFixed|toPrecision)\s*\(/;
const DATE_CALL = /(?:new\s+Date|Date\.parse|dayjs|moment|parseISO|format|formatDistance\w*|differenceIn\w+)\s*\(\s*$/;
const ORDER_AFTER = /^(<=|>=|<(?![<=])|>(?![>=])|[-*/%](?![-=*/]))/;
const ORDER_BEFORE = /(?:<=|>=|[^=<]<|[^=>-]>|[^-]-|[^*]\*|[^/]\/|%)$/;
export function usageAt(src, at, prop) {
  const from = Math.max(0, at - 2);
  const hit = src.slice(from, at + 400).match(new RegExp(String.raw`(\?\.|\.)\s*${esc(prop)}(?![\w$])|\[\s*(["'])${esc(prop)}\2\s*\]`));
  if (!hit) return [];
  const start = chainStart(src, from + hit.index);
  const end = from + hit.index + hit[0].length;
  const out = new Set(kindsAt(src, start, end));
  const alias = src.slice(Math.max(0, start - 80), start).match(/(?:^|[,;{(\s])(?:const |let |var )?([A-Za-z_$][\w$]*)\s*=$/);
  if (alias) {
    const re = new RegExp(String.raw`(?<![\w$.])${esc(alias[1])}(?![\w$])`, 'g');
    re.lastIndex = end;
    for (let m = re.exec(src); m && m.index < end + ALIAS_REACH; m = re.exec(src)) for (const k of kindsAt(src, m.index, m.index + m[0].length)) out.add(k);
  }
  return [...out];
}
function kindsAt(src, start, end) {
  const out = [];
  // (A spread: the chain's start took its dots.)
  if (src.startsWith('...', start)) { out.push('list'); start += 3; }
  const after = src.slice(end).replace(/^\s*/, '');
  if (LIST_METHOD.test(after)) out.push('list');
  if (TEXT_METHOD.test(after)) out.push('text');
  if (NUMBER_METHOD.test(after)) out.push('number');
  if (/^(\??\.[\w$]|\[|\(|=(?!=))/.test(after)) return out;
  const before = src.slice(Math.max(0, start - 200), start).replace(/\s*$/, '');
  if (DATE_CALL.test(before)) out.push('date');
  if (/JSON\.parse\s*\(\s*$/.test(before)) out.push('encoded');
  if (/\.\.\.$/.test(before) || /for\s*\(\s*(?:const|let|var)\s+[^;()]*?\sof$/.test(before)) out.push('list');
  if (/\$\{$/.test(before)) out.push('text');
  // (An ordering or arithmetic on it, through a default and brackets: n >= (r.total_pages ?? 1).)
  let rest = after;
  if (rest.startsWith('??')) rest = src.slice(operandEnd(src, end + src.slice(end).indexOf('??') + 2)).replace(/^\s*/, '');
  // (A grouping bracket, not a call's: `>=(`, not `parse(`.)
  const grouped = /(?:^|[^\w$\])])\($/.test(before);
  if (grouped) rest = rest.replace(/^\)\s*/, '');
  const lead = grouped ? before.slice(0, -1).replace(/\s*$/, '') : before;
  if (ORDER_AFTER.test(rest) || ORDER_BEFORE.test(lead)) out.push('number');
  // (The whole condition: `if (x)`, `!x`, `x && ...`, `x ? a : b`; not `if (x > 1)`.)
  const whole = /^(\)|&&|\|\||\?(?![.?])|;|,|$)/.test(after);
  if (/!$/.test(before) || (whole && /(?:(?:^|[^\w$.])if\s*\(|&&|\|\|)$/.test(before)) || /^(\?(?![.?])|&&|\|\|)/.test(after)) out.push('flag');
  // (With a default for when it is absent, `x ?? null`, `x || ''`: read for presence.)
  if (/^(\?\?|\|\|)/.test(after)) out.push('present');
  return out;
}

// Candidate values for a field from what it was compared with: the value
// itself for (in)equality, a value on each side of it for an ordering, a
// value of the type for a typeof check.
export function candidatesFrom(comparisons, values) {
  const out = [];
  const add = (v) => { if (v !== undefined && !out.some((x) => Object.is(x, v))) out.push(v); };
  for (const c of comparisons) {
    const v = values(c);
    if (v === undefined || (v !== null && typeof v === 'object')) continue;
    if (c.typeof) { const t = { number: 3, string: 'Lorem ipsum dolor 1', boolean: true }[v]; if (t !== undefined) add(t); continue; }
    if (['===', '!==', '==', '!='].includes(c.op)) add(v);
    else if (typeof v === 'number' && Number.isFinite(v)) { add(v + Math.abs(v) + 1); add(v - Math.abs(v) - 1); }
  }
  return out;
}
