// The piece of a file by which one text in it is judged: the whole statement it stands in, and every place where the name
// that this statement gives it is used. `const tail = '...'` says nothing, `createHmac('sha256', tail)` further down does.
//
//   prepare(path)            loads the grammar of a file, before anything is asked about it; waits(path): it is not loaded yet
//   statements(text, path)   null where there is no grammar for it or it was not loaded; else { of(from, to) }: for the text
//                            at these characters its piece, null where it stands in no statement:
//                            { heads, parts, uses, quote, gives, open }, of one in a comment { comment: [from, to] }, all of it
//     heads    [parts]                what it stands in, from the file down: the head of each function, class, condition or
//                                     tag around it, and the comments above it and above those
//     parts    [[from, to] | null]    what is shown of the statement; null where something is left out, `...`
//     uses     [{ name, parts }]      each use of the name in this file, as its smallest call, comparison or declaration, in a condition with what hangs on it
//     quote    [from, to]             the whole text in quotes that it is a part of
//     gives    [{ name, member }]     the names the statement gives it
//     open     [{ name, how, at }]    those that other files can use, 'name' of the file or 'field' of a thing; `at` where the statement begins
//   usesIn(text, path, name, lines)   the uses of a name from another file on these lines: [{ name, parts }]
//
//   told(text, path)         { quotes, words }: [[from, to]] of everything in it that is no code by the grammar, a text in quotes over
//                            however many lines, a pattern, a list of words, and what is written for people: comments,
//                            text between tags, and what the grammar cannot read
//
// Left out is what does not lead to the text: the bodies of functions, classes and blocks, and objects beside the way. Of
// an object on the way every field stays, with what it holds when that is no object. What the parts of a syntax tree are called is in the
// grammar of each language: the tables below are taken from those, there is no word of a project in them.
import { grammar } from '../graph/parse.mjs';

const BY = [[/\.[mc]?ts$/i, 'typescript'], [/\.([mc]?js|jsx|tsx|vue|svelte)$/i, 'tsx'], [/\.py$/i, 'python'], [/\.rs$/i, 'rust'], [/\.go$/i, 'go'], [/\.java$/i, 'java'], [/\.(rb|rake)$/i, 'ruby'], [/\.php$/i, 'php'], [/\.cs$/i, 'c_sharp'], [/\.kts?$/i, 'kotlin'], [/\.swift$/i, 'swift'], [/\.(c|h)$/i, 'c'], [/\.(cc|cpp|cxx|hpp|hh)$/i, 'cpp']];
export const languageOf = (path) => BY.find(([re]) => re.test(path))?.[1] ?? null;
const loaded = new Map();   // a language -> its parser
export async function prepare(path) {
  const l = languageOf(path);
  if (l && !loaded.has(l)) { let parse = null; try { parse = await grammar(l); } catch { /* then its files are read by their lines */ } loaded.set(l, parse); }
}
/** Is there a grammar for this file that nobody loaded yet? */
export const waits = (path) => { const l = languageOf(path); return l !== null && !loaded.has(l); };

const set = (s) => new Set(s.trim().split(/\s+/));
/** What holds statements, or the members of a class: each child is one. */
const HOLDS = set(`program module source_file translation_unit compilation_unit statement_block class_body interface_body enum_body object_type block body_statement then else begin do_block
  declaration_list compound_statement constructor_body field_declaration_list enum_declaration_list enum_class_body enumerator_list enum_variant_list statements class_static_block annotation_type_body`);
/** One case of a switch: its statements come after a sign, what it is compared with before that. */
const CASE = set('switch_case switch_default switch_block_statement_group expression_case default_case type_case communication_case case_statement default_statement switch_section switch_entry');
/** Objects and maps, and a field of one. */
const OBJECT = set('object dictionary hash field_initializer_list literal_value array_creation_expression initializer_list'), FIELD = set('pair keyed_element field_initializer initializer_pair array_element_initializer method_definition');
/** An element of a page in code: beside the way all of it is left out, on the way its first tag is one piece. */
const ELEMENT = set('jsx_element jsx_self_closing_element jsx_fragment'), TAG = set('jsx_opening_element jsx_self_closing_element');
/** What gives a name to something, and under which field of the grammar the name is ('' for the first child). */
const GIVES = { variable_declarator: 'name', assignment_expression: 'left', assignment: 'left', const_item: 'name', static_item: 'name', let_declaration: 'pattern', const_spec: 'name', var_spec: 'name', short_var_declaration: 'left', assignment_statement: 'left',
  init_declarator: 'declarator', public_field_definition: 'name', field_definition: 'property', field_declaration: 'declarator', const_element: '', property_element: '', property_declaration: 'name', variable_declaration: '', default_parameter: 'name', typed_default_parameter: 'name',
  optional_parameter: 'name', required_parameter: 'pattern', simple_parameter: 'name', assignment_pattern: 'left', object_assignment_pattern: 'left' };
/** Fields of these that hold what is given. */
const VALUE = set('value right default_value result');
const NAME = set('identifier constant simple_identifier name instance_variable class_variable global_variable shorthand_property_identifier shorthand_property_identifier_pattern field_identifier property_identifier private_property_identifier');
/** `a.b`: the last name in it is one of `a`. */
const MEMBER = set('member_expression attribute field_expression selector_expression field_access member_access_expression navigation_expression navigation_suffix scoped_identifier class_constant_access_expression scoped_property_access_expression scope_resolution directly_assignable_expression');
/** The least that says what is done with a name. */
const DOES = set(`call_expression new_expression binary_expression variable_declarator template_string method_invocation call function_call_expression member_call_expression scoped_call_expression invocation_expression object_creation_expression
  macro_invocation comparison_operator boolean_operator binary_operator binary assignment assignment_expression augmented_assignment augmented_assignment_expression infix_expression equality_expression comparison_expression additive_expression let_declaration
  const_spec var_spec short_var_declaration assignment_statement init_declarator property_declaration interpolated_string_expression string_interpolation return_statement return_expression`);
const FUNCTION = /(?:function|method|lambda|closure|arrow|constructor|func_literal|init_declaration|function_item)/, STRING = /string|char_literal|heredoc/, COMMENT = /comment/;

/** The tree as a list: { type, from, to, up, field, kids }. */
function read(root) {
  const out = [], c = root.walk();
  let up = -1;
  for (;;) {
    const i = out.length;
    out.push({ i, type: c.nodeType, from: c.startIndex, to: c.endIndex, up, field: typeof c.currentFieldName === 'function' ? c.currentFieldName() : c.currentFieldName, named: c.nodeIsNamed, kids: [] });
    if (up >= 0) out[up].kids.push(i);
    if (c.gotoFirstChild()) { up = i; continue; }
    while (!c.gotoNextSibling()) { if (!c.gotoParent() || up < 0) { c.delete(); return out; } up = out[up].up; }
  }
}
/** Of a component the script alone, everything where it was. */
const scripts = (text, path) => { if (!/\.(vue|svelte)$/i.test(path)) return text; let out = '', at = 0; for (const m of text.matchAll(/(<script(?:\s[^>]*)?>)([\s\S]*?)<\/script\s*>/gi)) { const a = m.index + m[1].length; out += text.slice(at, a).replace(/[^\n]/g, ' ') + m[2]; at = a + m[2].length; } return out + text.slice(at).replace(/[^\n]/g, ' '); };

function tree(text, path) {
  const parse = loaded.get(languageOf(path));
  if (!parse) return null;
  const s = scripts(text, path);
  let all = null;
  parse(s, (root) => { all = read(root); return null; });
  return new Tree(s, all, path);
}

class Tree {
  constructor(text, all, path) { this.path = path; this.text = text; this.all = all; this.pieces = new Map(); this.usesOf = new Map(); }
  up(n) { return n.up < 0 ? null : this.all[n.up]; }
  /** The nodes around some characters, from the file down. */
  way(from, to) {
    const out = [this.all[0]];
    for (;;) { const next = out.at(-1).kids.map((k) => this.all[k]).find((k) => k.from <= from && to <= k.to && k.to > k.from); if (!next) return out; out.push(next); }
  }
  /** Is this child of a case one of its statements? */
  after(holder, child) { const sign = holder.kids.find((k) => /^(?::|=>|->)$/.test(this.all[k].type)); return sign !== undefined && child.i > sign; }
  /** Is this node a statement, a member of a class, or an element of a page? */
  whole(n) {
    const p = this.up(n);
    return !!p && ((HOLDS.has(p.type) && !HOLDS.has(n.type)) || (CASE.has(p.type) && this.after(p, n)) || TAG.has(n.type) || (n.type === 'jsx_expression' && ELEMENT.has(p.type) && !TAG.has(p.type)));
  }
  /** The statement around a node, null where there is none or the grammar lost its way in it. */
  statement(way) {
    let s = null;
    for (const n of way) if (n.up >= 0 && this.whole(n)) s = n;
    if (!s || way.some((n) => n.type === 'ERROR')) return null;
    for (let i = s.i; i < this.all.length && this.all[i].from < s.to; i++) if (this.all[i].type === 'ERROR') return null;
    return s;
  }
  /** A node with what does not lead to these characters left out. @param bare of an object on the way the other fields too */
  piece(s, from, to, bare = false) {
    const parts = [];
    let at = s.from;
    const out = (a, b) => { if (parts.length && parts.at(-1) === null && !/[^\s,;]/.test(this.text.slice(at, a))) { at = b; return; } if (a > at) parts.push([at, a]); parts.push(null); at = b; };
    const go = (n) => {
      for (const k of n.kids) {
        const c = this.all[k], on = c.from <= from && to <= c.to;
        const aside = !on && (HOLDS.has(c.type) || (OBJECT.has(c.type) && c.kids.some((x) => FIELD.has(this.all[x].type))) || (bare && OBJECT.has(n.type) && FIELD.has(c.type)) || ELEMENT.has(c.type) || (CASE.has(n.type) && c.named && this.after(n, c)));
        // (what hangs on a condition says what the condition is for: `if (word === given) openAdmin()`. Of a block the first statement)
        const then = aside && HOLDS.has(c.type) && (n.type === 'control_structure_body' ? this.up(n) : n).kids.some((x) => { const w = this.all[x]; return this.condition(w) && w.from <= from && to <= w.to; }) ? c.kids.map((x) => this.all[x]).find((x) => x.named && !COMMENT.test(x.type)) : null;
        if (then) { if (/[^\s{]/.test(this.text.slice(c.from, then.from))) out(c.from, then.from); go(then); const next = c.kids.map((x) => this.all[x]).find((x) => x.from >= then.to && (x.named || /\w/.test(x.type))); if (next) out(next.from, c.kids.map((x) => this.all[x]).findLast((x) => x.type !== '}').to); }
        else if (aside) { if (c.to > c.from) out(c.from, c.to); } else if (c.to > c.from) go(c);
      }
    };
    go(s);
    if (s.to > at) parts.push([at, s.to]);
    return parts;
  }
  /** What a statement stands in: of each thing around it what comes before its body, and of the tags around a tag but the nearest the name. */
  heads(s) {
    const out = [];
    let inner = s, node = s, tags = 0;
    const above = (n) => { const c = this.above(n); if (c) out.unshift([c]); };
    above(s);
    for (let p = this.up(s); p && p.up >= 0; p = this.up(p)) {
      if (p.type === 'jsx_element') { const tag = this.all[p.kids[0]]; if (tag !== node) { const name = tag.kids.map((k) => this.all[k]).find((k) => k.named); out.unshift([[tag.from, tags++ && name ? name.to : tag.to], null]); } inner = node = p; continue; }
      if (HOLDS.has(p.type) || CASE.has(p.type)) inner = p;
      if (CASE.has(p.type)) { const sign = p.kids.find((k) => this.after(p, this.all[k])); if (sign !== undefined) out.unshift([[p.from, this.all[sign].from], null]); continue; }
      if (!this.whole(p)) continue;
      const end = inner.from, parts = this.piece(p, inner.from, inner.to, true).flatMap((x) => (x && x[1] > end ? (x[0] < end ? [[x[0], end]] : []) : x && x[0] >= end ? [] : [x])), last = parts.findLastIndex((x) => x);
      if (last >= 0) { out.unshift([...parts.slice(0, last + 1), null]); above(p); }
      inner = node = p;
    }
    return out;
  }
  /** The comment right above a node. */
  above(n) {
    const i = this.comments().findLastIndex((x) => x.to <= n.from);
    if (i < 0 || /\S/.test(this.text.slice(this.notes[i].to, n.from)) || /\n\s*\n/.test(this.text.slice(this.notes[i].to, n.from))) return null;
    // (one behind something else on its line speaks of that)
    const [from, to] = this.comment(this.notes[i]);
    return /^\s*$/.test(this.text.slice(this.text.lastIndexOf('\n', from - 1) + 1, from)) ? [from, to] : null;
  }
  /** Everything that is no code, see the top. */
  told() {
    const quotes = [], words = [], text = this.text;
    // (without the signs it begins and ends with, and the code that is put into it)
    const rest = (n) => {
      const out = []; let at = n.from;
      for (const k of n.kids.map((x) => this.all[x])) { if (k.named && !DOES_CODE.has(k.type) && !SIGNS.test(k.type)) continue; if (k.from > at) out.push([at, k.from]); at = Math.max(at, k.to); if (k.named && !SIGNS.test(k.type)) go(k); }
      if (n.to > at) out.push([at, n.to]);
      if (out[0]?.[0] === n.from) out[0][0] += /^(?:[A-Za-z@$#]{0,3}["'`]+)?/.exec(text.slice(...out[0]))[0].length;
      if (out.length && out.at(-1)[1] === n.to) out.at(-1)[1] -= /["'`]*$/.exec(text.slice(...out.at(-1)))[0].length;
      quotes.push(...out);
    };
    const go = (n) => {
      if (COMMENT.test(n.type) || n.type === 'ERROR' || (n.named && WRITTEN.test(n.type))) { words.push([n.from, n.to]); if (n.type === 'ERROR') for (const k of n.kids) go(this.all[k]); return; }
      if (n.named && (STRING.test(n.type) || PATTERN.test(n.type)) && !/type/.test(n.type) && !SIGNS.test(n.type) && !/^(?:concatenated|chained)|_array$/.test(n.type)) {
        if (n.kids.length) return rest(n);
        const m = /^[A-Za-z@$#]*(["'`/|]+)([\s\S]*?)\1[a-z]*$/.exec(text.slice(n.from, n.to)), a = m ? n.from + m[0].indexOf(m[1]) + m[1].length : n.from;
        quotes.push([a, m ? a + m[2].length : n.to]); return;
      }
      for (const k of n.kids) go(this.all[k]);
    };
    go(this.all[0]);
    return { quotes, words };
  }
  names() {
    if (!this.ids) { this.ids = new Map(); for (const n of this.all) if (NAME.has(n.type) && !n.kids.length) { const t = this.text.slice(n.from, n.to); (this.ids.get(t) ?? this.ids.set(t, []).get(t)).push(n); } }
    return this.ids;
  }
  /** Is this name one of something else, `.name`? */
  member(n) {
    let c = n, p = this.up(c);
    if (/^(?:instance|class)_variable$/.test(n.type)) return true;
    while (p && MEMBER.has(p.type)) { if (p.kids.length > 1 && p.kids[0] !== c.i) return true; c = p; p = this.up(c); }
    return false;
  }
  /** Is it only what a field is called, `{ name: ... }`, `f(name=...)`? */
  label(n) { const p = this.up(n); return !!p && (((FIELD.has(p.type) || p.type === 'keyword_argument' || p.type === 'value_argument_label' || p.type === 'name_equals') && p.kids[0] === n.i && p.kids.length > 1) || p.type === 'hash_key_symbol'); }
  /** The field of an object that a way goes through right here: `const a = { key: '...' }` is used as `a.key`. */
  key(way, i) {
    while (way[i] && !OBJECT.has(way[i].type) && way[i].kids.filter((k) => this.all[k].named).length === 1) i++;
    const f = way[i] && OBJECT.has(way[i].type) ? way[i + 1] : null, k = f && FIELD.has(f.type) ? this.all[f.kids[0]] : null;
    return k ? this.text.slice(k.from, k.to).replace(/^["']|["']$/g, '') : null;
  }
  /** Is this use one of another field, `a.other`? (A function called on it, `a.map(...)`, takes all of it.) */
  aside(n, under) {
    const p = this.up(n);
    if (under === null || !p || !MEMBER.has(p.type) || p.kids[0] !== n.i || p.kids.length < 2) return false;
    const last = this.all[p.kids.at(-1)], call = this.up(p);
    return NAME.has(last.type) && this.text.slice(last.from, last.to) !== under && !(call && /call|invocation/.test(call.type) && call.kids[0] === p.i);
  }
  /** The names a statement gives to what stands at the end of a way. */
  gives(way, s) {
    const out = [];
    for (let i = way.indexOf(s); i < way.length - 1; i++) {
      const n = way[i], next = way[i + 1], key = GIVES[n.type];
      if (key === undefined) continue;
      const kids = n.kids.map((k) => this.all[k]), at = (key && kids.find((k) => k.field === key)) || kids.find((k) => k.type === 'variable_declaration') || kids.find((k) => k.named);
      if (!at || at === next || (next.field && !VALUE.has(next.field) && next.field !== 'body')) continue;
      const field = this.members(this.up(s)) && !way.slice(way.indexOf(s), i).some((x) => HOLDS.has(x.type) || FUNCTION.test(x.type)), under = this.key(way, i + 1);
      const go = (x) => { if (NAME.has(x.type) && !x.kids.length) { const m = this.member(x); if (!MEMBER.has(this.up(x)?.type) || m || this.up(x).type === 'directly_assignable_expression') out.push({ name: this.text.slice(x.from, x.to), member: m, field, under, node: x }); } else for (const k of x.kids) go(this.all[k]); };
      go(at);
    }
    // (a parameter with a value for when none is given, where the grammar has the two beside each other)
    for (let i = way.indexOf(s); i < way.length - 1; i++) { const kids = way[i].kids.map((k) => this.all[k]).filter((k) => k.named), p = kids[kids.indexOf(way[i + 1]) - 1], n = p?.type === 'parameter' && p.kids.map((k) => this.all[k]).find((k) => NAME.has(k.type)); if (n) out.push({ name: this.text.slice(n.from, n.to), member: false, field: false, under: null, node: n }); }
    return out;
  }
  /** Is this the inside of a class, whose names are used as `a.name` too? */
  members(n) { return !!n && (/^(?:class_body|field_declaration_list|enum_body|interface_body)$/.test(n.type) || (HOLDS.has(n.type) && /class|struct|trait|interface|object_declaration/.test(this.up(n)?.type ?? ''))); }
  /** Where a name is made: the function or block around that. */
  home(n) {
    let p = this.up(n);
    while (p && p.up >= 0 && !HOLDS.has(p.type) && !FUNCTION.test(p.type)) p = this.up(p);
    return p;
  }
  /** Every place where a name is made, by the grammar. */
  made(name) {
    this.homes ??= new Map();
    if (!this.homes.has(name)) this.homes.set(name, new Set((this.names().get(name) ?? []).filter((n) => !this.member(n) && this.makes(n)).map((n) => this.home(n))));
    return this.homes.get(name);
  }
  makes(n) {
    let c = n, p = this.up(n);
    while (p && /pattern|parameter|declarator$|expression_list|_specifier$|clause$/.test(p.type) && !DOES.has(p.type) && !(GIVES[p.type] !== undefined && c.field && VALUE.has(c.field))) { c = p; p = this.up(c); }
    if (c !== n && p && /param|import|declaration|function|catch|lambda|closure|method/.test(p.type)) return true;
    const key = p && GIVES[p.type];
    return key !== undefined && key !== null && !!p && !/^(?:assignment_expression|assignment_statement)$/.test(p.type) && (key ? c.field === key : p.kids.find((k) => this.all[k].named) === c.i);
  }
  bound(n, name) { const made = this.made(name); let p = this.home(n); while (p && !made.has(p)) p = this.home(p); return p ?? null; }
  /** Does something hang on this? (The grammar of Kotlin has no name for it: there it is what stands between the brackets.) */
  condition(n) { const p = this.up(n); return n.field === 'condition' || (!!p && /^(?:if_expression|while_statement)$/.test(p.type) && !n.field && this.all[p.kids[p.kids.indexOf(n.i) - 1]]?.type === '('); }
  /** What is done with a name: its smallest call, comparison or declaration. */
  does(n) {
    let c = n, p = this.up(c);
    while (p && !this.whole(c) && !HOLDS.has(p.type)) { c = p; if (DOES.has(c.type) && !MEMBER.has(c.type)) break; p = this.up(c); }
    // (asked in a condition: with what hangs on it)
    for (let x = c; (p = this.up(x)) && !this.whole(x) && !HOLDS.has(p.type) && !FUNCTION.test(p.type); x = p) if (this.condition(x)) return p;
    return c;
  }
  /** The uses in this file of a name that a statement gives. */
  uses(s, { name, member, field, under, node }) {
    const key = `${s.i} ${name} ${member} ${under}`;
    if (!this.usesOf.has(key)) {
      const home = member ? null : this.bound(node, name), out = new Map();
      for (const n of this.names().get(name) ?? []) {
        if (n === node || (n.from >= s.from && n.to <= s.to) || this.label(n) || this.aside(n, under)) continue;
        if (this.member(n) ? !member && !field : member || this.bound(n, name) !== home) continue;
        const parts = this.piece(this.does(n), n.from, n.to), said = parts.map((p) => (p ? this.text.slice(...p) : '...')).join('');
        if (!out.has(said)) out.set(said, { name, parts, line: n.from });
      }
      this.usesOf.set(key, [...out.values()]);
    }
    return this.usesOf.get(key);
  }
  of(from, to) {
    const way = this.way(from, to), last = way.at(-1), note = way.find((n) => COMMENT.test(n.type));
    if (note) return { comment: this.comment(note) };
    const s = this.statement(way);
    if (!s) return null;
    // (a text with something put into it, `a ${b} c`, is one)
    let q = null;
    for (let i = way.length - 1; i > 0 && (STRING.test(way[i].type) || way[i] === last) && !DOES_CODE.has(way[i].type); i--) if (STRING.test(way[i].type)) q = way[i];
    const gives = this.gives(way, s), open = gives.map((g) => ({ name: g.name, how: this.reached(s, g), at: s.from })).filter((g) => g.how);
    // (what a heredoc holds stands behind the statement that it is a part of)
    const before = /^heredoc_body$/.test(s.type) ? this.up(s).kids.map((k) => this.all[k]).findLast((k) => k.named && k.to <= s.from) : null;
    return { statement: s.i, heads: [...this.heads(before ?? s), ...(before ? [[[before.from, before.to]]] : [])], parts: this.piece(s, from, to), uses: gives.flatMap((g) => this.uses(s, g)), quote: q ? [q.from, q.to] : [from, to], gives: gives.map(({ name, member, field, under }) => ({ name, member: member || field, under })), open };
  }
  comments() { return (this.notes ??= this.all.filter((x) => COMMENT.test(x.type) && !COMMENT.test(this.up(x)?.type ?? ''))); }
  /** All of a comment, also where each of its lines is one to the grammar. */
  comment(n) {
    this.comments();
    let a = this.notes.findIndex((x) => x.from <= n.from && n.to <= x.to), b = a;
    while (a > 0 && !/\S/.test(this.text.slice(this.notes[a - 1].to, this.notes[a].from))) a--;
    while (b < this.notes.length - 1 && !/\S/.test(this.text.slice(this.notes[b].to, this.notes[b + 1].from))) b++;
    return [this.notes[a].from, this.notes[b].to];
  }
  /** How another file can use a name: 'name', it takes it from this file under this name; 'other', under another one; 'field', it takes it from something that has it; null not at all. */
  reached(s, { name, member, field, node }) {
    if (/^(?:#|@)/.test(name)) return null;
    if (member || field) return this.kept(s, name) ? null : member && /^(?:module\.)?exports\./.test(this.text.slice(this.up(node).from, node.to)) ? 'name' : 'field';
    for (let p = this.up(node); p; p = this.up(p)) if (FUNCTION.test(p.type)) return null;
    return !SCRIPT.test(this.path) ? 'name' : this.given().get(name) ?? null;
  }
  /** Did somebody write that nobody else may use it? */
  kept(s, name) { return s.kids.some((k) => /modifier/.test(this.all[k].type) && /\bprivate\b/.test(this.text.slice(this.all[k].from, this.all[k].to))); }
  /** The names a script gives to others, each with how. */
  given() {
    if (this.gave) return this.gave;
    this.gave = new Map();
    // (`export const tail`, `export { tail }`: under its own name. `as t`, `default`, `module.exports = tail`: nobody has to write it)
    const add = (n, how) => { if (NAME.has(n.type) && !n.kids.length && !this.label(n)) { const t = this.text.slice(n.from, n.to); this.gave.set(t, this.gave.get(t) === 'other' ? 'other' : how); } else for (const k of n.kids) if (!HOLDS.has(this.all[k].type) && !FUNCTION.test(this.all[k].type)) add(this.all[k], n.type === 'export_specifier' ? (n.kids.length > 1 ? 'other' : 'name') : GIVES[n.type] !== undefined && this.all[k].field !== 'name' ? 'other' : how); };
    for (const n of this.all) if (n.type === 'export_statement') add(n, n.kids.some((k) => /^(?:default|=)$/.test(this.all[k].type)) ? 'other' : 'name'); else if (n.type === 'assignment_expression' && /^(?:module\.)?exports\b/.test(this.text.slice(n.from, n.to))) add(n, 'other');
    return this.gave;
  }
}
const SCRIPT = /\.(?:[mc]?[jt]sx?|vue|svelte)$/i;
const DOES_CODE = set('template_substitution interpolation string_interpolation interpolated_expression interpolated_identifier'), SIGNS = /(?:_start|_end|_beginning|_flags)$/;
/** A pattern is a text too, and so is what a page says between its tags. */
const PATTERN = /regex/, WRITTEN = /^(?:jsx_text|text|raw_text|text_interpolation)$/;

export function statements(text, path) { return tree(text, path); }
/** null where there is no grammar for it or it was not loaded. @param read what statements() gave */
export const told = (read) => read?.told() ?? null;
/** The uses of a name of another file on some lines (from 1). A name can be called otherwise here: then it is the statement that begins there. */
export function usesIn(text, path, name, lines) {
  const t = tree(text, path), starts = [0], out = new Map();
  if (!t) return null;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const put = (n) => { const parts = t.piece(t.does(n), n.from, n.to); out.set(parts.map((p) => (p ? text.slice(...p) : '...')).join(''), { name, parts }); };
  for (const line of lines) {
    const from = starts[line - 1], to = starts[line] ?? text.length + 1, here = (t.names().get(name) ?? []).filter((n) => n.from >= from && n.to < to && !t.label(n));
    if (here.length) here.forEach(put); else { const n = t.all.find((n) => n.from >= from && n.from < to && t.whole(n)); if (n) put(t.all[n.kids[0] ?? n.i]); }
  }
  return [...out.values()];
}
