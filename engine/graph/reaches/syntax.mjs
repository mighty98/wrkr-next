// A file read once more for the lines somebody asks about: what holds where. The facts of the graph say what is called and
// what a name stands for; here is what they leave out, with the place of everything to the column: under which conditions
// a piece of code runs, what a value is written with, where a function or a value is given to, and the elements of the page
// with what they listen for. Plain data: the tree is gone when the file is read.
//
// A place is { path, line, col, endLine, endCol }, counted from 1, as in the file: what markup.mjs makes of a page file is
// put back to where it was written.
import { exprOf } from '../ecma.mjs';
import { differs, isCall, onlyReads, readsOnly, sameProgram } from './changed.mjs';
import { formulas } from './formula.mjs';
import { wholes, written } from './whole.mjs';
import { codeOf, isMarkup } from '../markup.mjs';
import { field, grammar, kids, lineOf } from '../parse.mjs';

const FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function', 'generator_function', 'function_declaration', 'generator_function_declaration', 'method_definition']);
const isFn = (n) => FUNCTIONS.has(bare(n)?.type);
/** Around a value and nothing more: it is the same value. */
const AROUND = new Set(['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression']);
const bare = (n) => { while (n && AROUND.has(n.type)) n = kids(n)[0]; return n; };
const at = (p) => p.row * 1e6 + p.column;
/** `save.bind(this)`, `save.call(self, event)`: what is done with a function by a method of its own. */
const BINDS = new Set(['bind', 'call', 'apply']);
const signOf = (n) => n.children?.find((c) => !(typeof c.isNamed === 'function' ? c.isNamed() : c.isNamed))?.type;

/** { sheetOf(path): Sheet or null, changed }, for files whose text `textOf(path)` gives. @param fnsOf (path) => functions of the facts of a file */
export async function reader(textOf, fnsOf) {
  const parsers = { ts: await grammar('typescript'), tsx: await grammar('tsx') }, had = new Map();
  const open = (path, source) => { const els = isMarkup(path) ? [] : null, part = els && codeOf(path, source, els), code = part ? part.text : source; return { els, code, sheet: new Sheet(path, source, code, els, []), parse: parsers[(part && !part.jsx) || /\.[mc]?ts$/.test(path) ? 'ts' : 'tsx'] }; };
  const sheetOf = (path) => {
    if (!had.has(path)) {
      const text = textOf(path);
      had.set(path, null);
      if (text !== undefined) { const { sheet, code, parse } = open(path, plainRows(text)); sheet.facts = fnsOf(path); had.set(path, parse(code, (root) => sheet.read(root))); }
    }
    return had.get(path);
  };
  /**
   * What is another in a new text of the file, seen from a line. { was, now, around, formula }: the one expression there, values as they are written, `around` those it is in:
   * [was, now, is it a test?, is it a part of something that may come out the same all the same?]. whole: { was, now, span }, the smallest function around it, written to be run by itself (whole.mjs). Null when there is neither.
   */
  const changed = (path, line, text, as = path) => {
    const before = textOf(path);
    if (before === undefined) return null;
    const a = open(path, plainRows(before)), b = open(as, plainRows(text));
    const only = (n) => plain(n) && readsOnly(n), worked = (n) => plain(n, true) && readsOnly(n), said = (x, n) => ({ ...x.sheet.value(n), plain: only(n) });
    return a.parse(a.code, (m) => b.parse(b.code, (n) => {
      const l = differs(m, n, line - 1), own = (name) => ![m, n].some((x) => declares(x, name)), entire = (i) => i === 0 || handed(l[i - 1][0], l[i][0]);
      const of = (s, { text, code, reads, on, constants, asks }) => ({ text, code, asks, on: on.filter((i) => own(reads[i].text)), constants, reads: reads.map((r) => s.sheet.value(r)) });
      /** The widest of these that whoever has values for what it reads can work out. */
      const formulaOf = () => { for (const [i, [x, y, test]] of l.entries()) if (worked(x) && worked(y)) { const [f, g] = formulas(x, y); if (f && g && [...f.calls, ...g.calls].every(own)) return { was: of(a, f), now: of(b, g), calls: [...new Set([...f.calls, ...g.calls])], test, span: [spanOf(x), spanOf(y)], ...(entire(i) ? {} : { part: true }) }; } return null; };
      const f = wholes(m, n).find(([x]) => x.startPosition.row < line && line - 1 <= x.endPosition.row), fns = f?.map(written), whole = fns?.every(Boolean) ? { ...Object.fromEntries([['was', a], ['now', b]].map(([k, s], i) => [k, { ...fns[i], reads: [...fns[i].reads].map(([root, r]) => ({ root, ...s.sheet.value(r) })), at: { code: f[i].text, ...s.sheet.place(f[i]) } }])), given: [...new Set(fns.flatMap((x) => x.names))].filter((k) => !own(k)), span: f.map(spanOf) } : null;
      return (l || whole) && { whole, ...(!l ? {} : { span: l.at(-1).slice(0, 2).map(spanOf), was: said(a, l.at(-1)[0]), now: said(b, l.at(-1)[1]), around: l.map(([x, y, test], i) => [said(a, x), said(b, y), test, !entire(i)]), formula: formulaOf() }) };
    }));
  };
  /**
   * Is a new text of the file the same program, but for these places: [[from, to] in the old one, [from, to] in the new], as
   * `changed` gives them (span)? Of a page file what is not code has to be the same as well, but for its comments.
   */
  const same = (path, text, places = [], as = path) => {
    const before = textOf(path);
    if (before === undefined || isMarkup(path) !== isMarkup(as)) return false;
    const [x, y] = [before, text].map(plainRows), rest = (s) => s.replace(/(<script\b[^>]*>)[^]*?(<\/script\s*>)/gi, '$1$2').replace(/<!--(?!\[if)[^]*?-->/g, '');
    if (isMarkup(path) && rest(x) !== rest(y)) return false;
    const a = open(path, x), b = open(as, y);
    return a.parse === b.parse && a.parse(a.code, (m) => b.parse(b.code, (n) => sameProgram(m, n, places)));
  };
  /** Every `try` with a catch in a text of a file: { place of what it tries, calls: what can fail in it, after: its catch and finally as text }. */
  const triesOf = (path, text) => { const { sheet, code, parse } = open(path, plainRows(text)); return parse(code, (root) => sheet.read(root)).guards.flatMap((g) => g.tries ?? []); };
  return { sheetOf, changed, same, triesOf };
}
const spanOf = (n) => [n.startIndex, n.endIndex];
/** Is a name given anywhere in a file: declared, imported, a parameter? Then it need not be the language's. */
const declares = (root, name) => root.descendantsOfType(['import_statement', 'variable_declarator', 'function_declaration', 'generator_function_declaration', 'class_declaration', 'enum_declaration', 'formal_parameters', 'arrow_function', 'catch_clause']).some((x) => {
  const at = x.type === 'import_statement' || x.type === 'formal_parameters' ? x : field(x, 'name') ?? field(x, 'parameter');
  return !!at && [at, ...at.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern', 'type_identifier'])].some((y) => y.text === name);
});
/** Is an expression handed as it is to a call that does something with it, or put somewhere? Then what it gives is what counts. Within anything else the whole may come out the same all the same. */
const handed = (call, n) => (call.type === 'assignment_expression' && field(call, 'right')?.id === n.id) || isCall(call) && !onlyReads(call) && !!field(call, 'arguments') && kids(field(call, 'arguments')).some((x) => x.id === n.id);
const plainRows = (text) => text.replace(/\r\n/g, '\n');

export class Sheet {
  constructor(path, source, code, els, facts) {
    Object.assign(this, { path, facts, rows: source.split('\n'), made: els ? code.split('\n') : null, svelte: path.endsWith('.svelte') });
    const said = (e) => source.slice(e.open, e.end).replace(/<!--[^]*?-->|<(?:"[^"]*"|'[^']*'|[^>"'])*>/g, ' ').replace(/\s+/g, ' ').trim();
    const spot = els?.length ? spots(source) : null;
    this.els = (els || []).map((e) => { const from = spot(e.offset); return { tag: e.tag, attrs: e.attrs, ...(e.text ? { text: e.text } : {}), says: said(e), span: [from, spot(e.end)], is: {}, path, line: Math.floor(from / 1e6), col: from % 1e6 }; });
    this.fns = [];      // functions, the file itself first: { id, up, name, from, to, given, params, place }
    this.calls = [];    // { id, name, e, args, fn, at, to, place }
    this.guards = [];   // { from, to, fn, test, is, of, block }, `block` for statements
    this.writes = [];   // { to, op, value, fn, at, place }
    this.returns = [];  // { fn, value }, value null for a function
    this.gives = [];    // names and fields given somewhere as they are: { code, e, fn, at, to, place }
  }

  read(root) {
    this.fns.push({ id: 0, up: -1, name: '', from: 0, to: Infinity, line: 1, endLine: this.rows.length, params: [], given: null });
    this.all(kids(root), { fn: 0 });
    this.rest(kids(root), root, 0);
    return this;
  }

  // ---- places
  place(n) {
    const a = n.startPosition, b = n.endPosition, out = { path: this.path, line: a.row + 1, col: a.column + 1, endLine: b.row + 1, endCol: b.column + 1 };
    if (!this.made || this.made[a.row] === this.rows[a.row]) return out;
    // written out from the page part: the same text on the same row, or on a later row of the same element
    const first = n.text.split('\n')[0], before = this.made[a.row].slice(0, a.column).split(first).length - 1;
    for (let r = a.row; r < this.rows.length && (r === a.row || !/^\s*</.test(this.rows[r])); r++) {
      let c = -1;
      for (let k = 0; k <= (r === a.row ? before : 0); k++) { const x = this.rows[r].indexOf(first, c + 1); if (x < 0) break; c = x; }
      if (c >= 0) return { ...out, line: r + 1, col: c + 1, endLine: r + 1 + b.row - a.row, endCol: b.row === a.row ? c + 1 + b.column - a.column : b.column + 1 };
    }
    return { ...out, col: null, endCol: null };
  }
  expr(n) { if (n?.type === 'shorthand_property_identifier') return { k: 'name', n: n.text, line: lineOf(n) }; return n ? exprOf(n, { fnOf: (x) => this.factAt(x), nameOf: this.svelte ? (t) => (/^\$[a-zA-Z_]/.test(t) ? t.slice(1) : t) : undefined }) : null; }
  /** The function of the facts that a function written here is. */
  factAt(n) { return this.fact(this.fns.find((x) => x.from === at(n.startPosition) && x.to === at(n.endPosition)) || { name: '', line: lineOf(n), endLine: n.endPosition.row + 1 }); }
  fact(f) {
    if (f.fact === undefined) {
      const l = this.facts.filter((x) => x.end === f.endLine && x.start <= f.line).sort((a, b) => b.start - a.start), near = l.filter((x) => x.start === l[0].start);
      // several on the same lines: by their names, by what they take, by their order
      const alike = (x) => x.params.length === f.params?.length && x.params.every((p, i) => typeof p.n !== 'string' || p.n === f.params[i].replace(/^\.\.\./, '').split('=')[0].trim()), by = f.name && near.filter((x) => x.name === f.name), which = by?.length ? by : near.some(alike) ? near.filter(alike) : near;
      f.fact = which[Math.max(0, this.fns.filter((x) => x.id && x.line === f.line && x.endLine === f.endLine && x.name === f.name && x.params.length === f.params?.length).indexOf(f))] || which[0] || null;
    }
    return f.fact;
  }
  /** A line, or a column of it, as a place in what was read. */
  posAt(line, col = null) { return (line - 1) * 1e6 + (col === null ? /^[\s})\];,]*(else\b\s*)?/.exec((this.made || this.rows)[line - 1] ?? '')[0].length : col - 1); }
  /** The innermost function around a place. */
  fnAt(pos) { return this.fns.reduce((b, f) => (f.from <= pos && pos < f.to && (f.from > b.from || f.id === 0) ? f : b), this.fns[0]); }

  /** A value or a condition as it is written: { code, place, plain, op, of, e }. */
  value(n) {
    const x = bare(n), out = { code: x.text, ...this.place(x), e: this.expr(x) }, of = (l) => l.filter(Boolean).map((y) => this.value(bare(y)));
    if (x.type === 'binary_expression') Object.assign(out, { op: field(x, 'operator')?.text || signOf(x), of: of([field(x, 'left'), field(x, 'right')]) });
    else if (x.type === 'unary_expression') Object.assign(out, { op: x.child(0).text, of: of(kids(x)) });
    else if (x.type === 'ternary_expression') Object.assign(out, { op: '?', of: of([field(x, 'condition'), field(x, 'consequence'), field(x, 'alternative')]) });
    else if (x.type === 'await_expression') Object.assign(out, { op: 'await', of: of(kids(x)) });
    else if (x.type === 'call_expression' || x.type === 'new_expression') {
      const f = field(x, 'function') || field(x, 'constructor'), on = f?.type === 'member_expression' ? field(f, 'object') : null, args = field(x, 'arguments');
      Object.assign(out, { op: 'call', name: on ? field(f, 'property').text : f?.text, of: of([on, ...(args?.type === 'arguments' ? kids(args).filter((a) => !isFn(a) && a.type !== 'spread_element') : [])]) });
    } else if (x.type === 'subscript_expression' || x.type === 'member_expression') {
      const by = chosen(x), root = startOf(x);
      if (by.length) out.by = of(by);
      if (!/^(identifier|this|super|import)$/.test(root.type)) out.root = this.value(root);   // `find('a').value`
    }
    else if (x.type === 'object') this.object(x, out);
    else if (x.type === 'array') out.items = kids(x).map((c) => (isFn(c) ? null : c.type === 'spread_element' ? { ...this.value(kids(c)[0]), spreads: true } : this.value(c)));
    else if (x.type === 'template_string') { const l = kids(x).filter((c) => c.type === 'template_substitution'); if (l.length) Object.assign(out, { op: 'text', of: of(l.map((c) => kids(c)[0])) }); }
    const made = [];
    out.plain = plain(x, false, made);
    // (All that is called in it, also in a function written there, and what each call is given by name: that may be called as well.)
    if (out.plain && made.length) out.runs = made.map((c) => { const args = field(c, 'arguments'); return { e: this.expr(c), at: at(c.startPosition), gives: (args?.type === 'arguments' ? kids(args) : []).map(bare).filter((a) => a.type === 'identifier' || a.type === 'member_expression').map((a) => this.expr(a)) }; });
    return out;
  }

  object(x, out) {
    out.fields = {};
    for (const c of kids(x)) {
      if (c.type === 'pair') out.fields[field(c, 'key').text.replace(/^['"]|['"]$/g, '')] = isFn(field(c, 'value')) ? null : this.value(field(c, 'value'));
      else if (c.type === 'shorthand_property_identifier') out.fields[c.text] = this.value(c);
      else if (c.type === 'method_definition') out.fields[field(c, 'name').text] = null;
      else if (c.type === 'spread_element') (out.spread ||= []).push(this.value(kids(c)[0]));
    }
  }

  // ---- conditions
  /** From here to there only when this comes out so. */
  guard(from, to, fn, test, is, more = {}) { this.guards.push({ from, to, fn, test, is, ...more }); }
  within(n, fn, test, is, more) { if (n) this.guard(at(n.startPosition), at(n.endPosition), fn, test, is, more); }
  /** Statements one after the other: what runs behind one that may leave runs when it has not left. */
  rest(list, around, fn) {
    list.forEach((s, i) => {
      if (!list[i + 1]) return;
      const from = at(list[i + 1].startPosition), to = at(around.endPosition);
      for (const l of exits(s)) {
        if (l.length === 1) this.guard(from, to, fn, this.value(l[0][0]), !l[0][1]);
        else if (l.length) {
          const of = l.map(([n, is]) => { const v = this.value(n); return is ? v : { ...v, op: '!', of: [v], code: `!(${v.code})` }; });
          this.guard(from, to, fn, { ...of[0], code: of.map((v) => v.code).join(' && '), op: '&&', of, made: true, plain: of.every((v) => v.plain), runs: of.flatMap((v) => v.runs ?? []) }, false);
        }
      }
    });
  }

  // ---- everything
  all(list, cx) { for (const n of list) this.visit(n, cx); }

  /** `cx`: { fn, to }, the function it is in and where its value goes. */
  visit(n, cx) {
    if (!n) return;
    if (FUNCTIONS.has(n.type)) { this.func(n, cx); return; }
    const { fn } = cx, idle = { fn };
    this.chained(n, fn);
    switch (n.type) {
      case 'if_statement': {
        const c = bare(field(n, 'condition')), test = this.value(c), a = field(n, 'consequence'), b = field(n, 'alternative');
        this.within(a, fn, test, true, { block: true }); this.within(b, fn, test, false, { block: true });
        this.all([c, a, b], idle);
        return;
      }
      case 'statement_block': case 'switch_case': case 'switch_default':
        this.rest(kids(n).filter((x) => x.id !== field(n, 'value')?.id), n, fn);
        this.all(kids(n), idle);
        return;
      case 'switch_statement': this.cases(n, fn); this.all([field(n, 'value'), ...kids(field(n, 'body'))], idle); return;
      case 'while_statement': case 'for_statement': {
        const c = field(n, 'condition'), test = bare(c?.type === 'expression_statement' ? kids(c)[0] : c);
        if (test && test.type !== 'empty_statement') { const v = this.value(test); this.within(field(n, 'body'), fn, v, true, { of: 'loop', block: true }); this.within(field(n, 'increment'), fn, v, true, { of: 'loop' }); }
        this.all(kids(n), idle);
        return;
      }
      case 'for_in_statement': {
        const l = field(n, 'right');
        this.within(field(n, 'body'), fn, this.value(l), true, { of: 'list', block: true });
        this.names(field(n, 'left'), l, fn, true);
        this.all([l, field(n, 'body')], idle);
        return;
      }
      case 'try_statement': {
        const h = field(n, 'handler'), own = (t) => field(n, 'body').descendantsOfType(t).filter((x) => sameFunction(x, n)), risky = [...own('await_expression'), ...own('call_expression')];
        if (h && risky.length) this.within(h, fn, { ...this.value(risky[0]), others: risky.slice(1).map((x) => ({ code: x.text, ...this.place(x) })) }, true, { of: 'throws', block: true, tries: { ...this.place(field(n, 'body')), calls: risky.map((x) => ({ code: x.text, ...this.place(x) })), after: [h, field(n, 'finalizer')].map((x) => x?.text) } });
        this.all(kids(n), idle);
        return;
      }
      case 'ternary_expression': {
        const c = field(n, 'condition'), test = this.value(bare(c)), a = field(n, 'consequence'), b = field(n, 'alternative');
        this.within(a, fn, test, true); this.within(b, fn, test, false);
        this.visit(c, idle); this.all([a, b], cx);
        return;
      }
      case 'binary_expression': {
        const op = field(n, 'operator')?.text, l = field(n, 'left'), r = field(n, 'right'), chosen = op === '||' || op === '??';
        if (chosen || op === '&&') this.within(r, fn, this.value(bare(l)), !chosen, op === '??' ? { of: 'missing' } : {});
        this.visit(l, chosen ? cx : idle); this.visit(r, chosen || op === '&&' ? cx : idle);
        return;
      }
      // `(n = 1)`, `{ size = 'm' }`: what stands there is worked out when nothing is given
      case 'assignment_pattern': case 'object_assignment_pattern': case 'required_parameter': case 'optional_parameter': {
        const [a, b] = n.type.endsWith('parameter') ? [field(n, 'pattern'), field(n, 'value')] : [field(n, 'left'), field(n, 'right')];
        if (b) this.within(b, fn, this.value(a), true, { of: 'missing' });
        this.all([a, b], idle);
        return;
      }
      case 'export_statement': { const v = field(n, 'value'); if (v) this.visit(v, { fn, to: { in: 'default', names: [] } }); else this.all(kids(n), idle); return; }
      case 'return_statement': this.back(kids(n)[0], fn); this.visit(kids(n)[0], { fn, to: { in: 'return', names: [] } }); return;
      case 'variable_declarator': case 'public_field_definition': case 'field_definition': {
        const name = field(n, 'name') || field(n, 'property'), v = field(n, 'value');
        if (name?.type.endsWith('_pattern')) this.visit(name, idle);
        if (n.type === 'variable_declarator') this.names(name, v, fn);
        // `state = { open: false }` in a class is a field of what it makes
        else if (v && !isFn(v) && name.type.includes('property')) this.writes.push({ to: { code: `this.${name.text}`, ...this.place(name), e: { k: 'attr', o: { k: 'this' }, n: name.text } }, op: '=', field: true, value: this.value(v), fn, at: at(n.startPosition), code: n.text, ...this.place(n) });
        if (v) this.visit(v, { fn, to: { in: 'name', name: name.type === 'identifier' || name.type.includes('property') ? name.text : null, names: [] } });
        return;
      }
      case 'assignment_expression': case 'augmented_assignment_expression': case 'update_expression': {
        const to = field(n, 'left') || field(n, 'argument'), v = field(n, 'right'), on = this.value(to);
        const only = { '??=': [true, { of: 'missing' }], '||=': [false], '&&=': [true] }[signOf(n)]; if (only) this.within(v, fn, on, ...only);
        this.writes.push({ to: on, op: signOf(n) || '=', value: v && !isFn(v) ? this.value(v) : null, fn, at: at(n.startPosition), code: n.text, ...this.place(n) });
        this.visit(to, idle);
        this.visit(v, { fn, to: { in: 'store', on, names: [] } });
        return;
      }
      case 'call_expression': case 'new_expression': this.call(n, cx); return;
      case 'object':
        for (const c of kids(n)) {
          if (c.type === 'pair') this.visit(field(c, 'value'), inside(cx, field(c, 'key').text.replace(/^['"]|['"]$/g, '')));
          else if (c.type === 'method_definition') this.func(c, inside(cx, field(c, 'name').text));
          else if (c.type === 'shorthand_property_identifier') this.given(c, inside(cx, c.text)); else if (c.type === 'spread_element' && /^(identifier|member_expression)$/.test(kids(c)[0]?.type)) this.given(kids(c)[0], cx); else this.visit(kids(c)[0], idle);
        }
        return;
      case 'array': kids(n).forEach((c, i) => this.visit(c, inside(cx, i))); return;
      case 'jsx_element': { const open = field(n, 'open_tag') || kids(n)[0]; this.element(open, fn, n); const el = this.els.length - 1, { line, col } = this.place(open); for (const c of kids(n).slice(1)) this.visit(c, c.type === 'jsx_expression' ? { fn, to: { in: 'is', el, name: 'children', line, col, names: [] } } : idle); return; }
      case 'jsx_self_closing_element': this.element(n, fn, n); return;
      case 'subscript_expression': if (cx.to) this.given(n, cx); this.all(kids(n), idle); return;
      case 'identifier': case 'member_expression': if (cx.to) this.given(n, cx); if (n.type === 'member_expression') this.visit(field(n, 'object'), idle); return;
      default: this.all(kids(n), AROUND.has(n.type) || n.type === 'jsx_expression' || n.type === 'await_expression' ? cx : idle);
    }
  }

  /** `order?.total.toFixed(2)`: from the question mark on it goes on only when there is an order. */
  chained(n, fn) {
    const on = field(n, 'object') || field(n, 'function'); let end = n;
    if (!on || !n.children.some((c) => c.type === 'optional_chain' || c.type === '?.')) return;
    for (let p = n.parent; p && (field(p, 'object') || field(p, 'function'))?.id === end.id; p = p.parent) end = p;
    this.guard(at(on.endPosition), at(end.endPosition), fn, this.value(bare(on)), false, { of: 'missing' });
  }
  cases(n, fn) {
    const v = field(n, 'value'), cases = kids(field(n, 'body'));
    const one = (x) => { const to = this.value(field(x, 'value')); return { ...to, code: `${bare(v).text} === ${to.code}`, op: '===', of: [this.value(bare(v)), to], e: null, made: true }; };
    cases.forEach((c, i) => {
      // one that falls through into the next stands for both
      const own = [c];
      for (let j = i - 1; j >= 0 && !kids(cases[j]).some(leaves); j--) own.unshift(cases[j]);
      if (own.some((x) => x.type === 'switch_default')) { for (const x of cases) if (x.type === 'switch_case' && !own.includes(x)) this.within(c, fn, one(x), false); return; }
      const l = own.map(one);
      this.within(c, fn, l.length === 1 ? l[0] : { ...l.at(-1), code: l.map((x) => x.code).join(' || '), op: '||', of: l }, true);
    });
  }

  func(n, cx) {
    const ps = field(n, 'parameters') || field(n, 'parameter'), { to } = cx, name = field(n, 'name')?.text || to?.names?.at(-1) || (to?.in === 'name' && to.name) || '';
    const f = { id: this.fns.length, up: cx.fn, name: String(name), from: at(n.startPosition), to: at(n.endPosition), line: lineOf(n), endLine: n.endPosition.row + 1, place: this.place(n), given: to || null, method: n.type === 'method_definition' && !to, names: ps ? (ps.type === 'formal_parameters' ? kids(ps) : [ps]).map((p) => named(field(p, 'pattern') || p)) : [], params: ps ? (ps.type === 'formal_parameters' ? kids(ps) : [ps]).map((p) => (field(p, 'pattern') || p).text) : [] };
    if (n.type === 'method_definition' && n.children.some((x) => x.type === 'set')) f.sets = true;   // `set size(value) { ... }`
    this.fns.push(f);
    const body = field(n, 'body');
    if (ps) this.all(kids(ps), { fn: f.id });
    if (body && body.type !== 'statement_block') this.back(body, f.id);
    this.visit(body, body?.type === 'statement_block' ? { fn: f.id } : { fn: f.id, to: { in: 'return', names: [] } });
  }

  back(n, fn) { if (n) this.returns.push({ fn, value: isFn(n) ? null : this.value(n) }); }

  /** A name, or a field of something, that is given somewhere as it is. */
  given(n, cx) { if (cx.to) this.gives.push({ code: n.text, e: this.expr(n), fn: cx.fn, at: at(n.startPosition), to: cx.to, ...this.place(n) }); }

  /** What a declaration gives each name. */
  names(n, from, fn, each = false) {
    const whole = n.parent?.type === 'variable_declarator' ? n.parent : n;
    this.writes.push({ to: { code: n.text, ...this.place(n) }, op: 'is', names: named(n), value: !from || isFn(from) ? null : this.value(from), each, fn, at: at(n.startPosition), code: whole.text, ...(whole.parent?.parent?.type === 'export_statement' ? { out: true } : {}), ...this.place(whole) });
  }

  call(n, cx) {
    const f = field(n, 'function') || field(n, 'constructor'), args = field(n, 'arguments'); if (f?.type === 'member_expression') this.chained(f, cx.fn);
    const l = args?.type === 'arguments' ? kids(args) : [], { fn } = cx, own = f?.type === 'member_expression' ? field(f, 'property') : f;
    if (this.made && /^wrkr(El|On|Is|Bind)$/.test(f?.text)) { this.written(f.text, l, n, fn); return; }
    const c = { id: this.calls.length, name: own?.text || '', row: lineOf(own || n), fn, at: at(n.startPosition), to: cx.to || null, made: n.type === 'new_expression', e: this.expr(n), on: f?.type === 'member_expression' ? this.value(field(f, 'object')) : null, callee: f?.type === 'identifier' ? this.value(f) : null, args: l.map((a) => (isFn(a) || a.type === 'spread_element' ? null : this.value(a))), code: n.text.split('\n')[0], ...this.place(n) };
    this.calls.push(c);
    // a function that is called right where it is written
    if (isFn(f)) this.func(bare(f), { fn, to: { in: 'called', call: c.id } }); else if (f?.type === 'member_expression') this.visit(field(f, 'object'), BINDS.has(c.name) ? { fn, to: { in: 'bound', call: c.id, names: [] } } : { fn }); else if (f && f.type !== 'identifier') this.visit(f, { fn });
    l.forEach((a, i) => this.visit(a.type === 'spread_element' ? kids(a)[0] : a, { fn, to: { in: 'arg', call: c.id, i, names: [] } }));
  }

  // ---- elements
  element(open, fn, whole) {
    const text = whole === open ? '' : kids(whole).filter((x) => x.type === 'jsx_text').map((x) => x.text.trim()).filter(Boolean).join(' ');
    const el = { tag: (field(open, 'name') || kids(open)[0])?.text || '', attrs: {}, ...(text ? { text } : {}), says: whole === open ? '' : whole.descendantsOfType('jsx_text').map((x) => x.text.trim()).filter(Boolean).join(' '), span: [spotAt(whole.startPosition), spotAt(whole.endPosition)], is: {}, fn, at: at(whole.startPosition), ...this.place(open) };
    this.els.push(el);
    for (const a of kids(open).slice(1)) {
      if (a.type !== 'jsx_attribute') { const s = kids(a)[0]; if (s?.type === 'spread_element') (el.spread ||= []).push(this.value(kids(s)[0])); this.visit(a, { fn }); continue; }
      const [as, v] = kids(a), value = v?.type === 'jsx_expression' ? kids(v)[0] : null;
      if (value) this.is(this.els.indexOf(el), as.text, value, a, fn); else el.attrs[as.text] = v ? v.text.replace(/^['"]|['"]$/g, '') : '';
    }
    if (whole !== open && /^[A-Z]|\./.test(el.tag)) this.within(whole, fn, { ...this.place(open), code: el.tag, el: this.els.indexOf(el) }, true, { of: 'part' });
  }
  /** What an element is given under a name; a function there is what it calls. */
  is(el, name, value, whole, fn) {
    if (!isFn(value)) this.els[el].is[name] = this.value(value);
    const { line, col } = this.place(whole);
    this.visit(value, { fn, to: { in: 'is', el, name, line, col, names: [] } });
  }
  /** The calls markup.mjs writes for the elements of a page file. */
  written(what, [id, name, value], n, fn) {
    const i = Number(id.text), el = this.els[i];
    if (what === 'wrkrEl') { Object.assign(el, { fn, at: at(n.startPosition) }); return; }
    const as = name.text.slice(1, -1);
    if (what === 'wrkrIs') { if (as.startsWith('...')) (el.spread ||= []).push(this.value(value)); else this.is(i, as, value, value, fn); return; }
    // `<button on:click>`: whoever shows this part of the page listens there
    if (what === 'wrkrOn' && value.type === 'string') { (el.given ||= []).push(as.split('|')[0]); return; }
    if (what === 'wrkrBind') { this.writes.push({ to: this.value(value), op: 'bind', el: i, reads: as, value: null, fn, at: at(n.startPosition), code: value.text, ...this.place(value) }); return; }
    const { line, col } = this.place(value);
    this.visit(value, { fn, to: { in: 'on', el: i, name: as, line, col, names: [] } });
  }
}

/** Where something stands in the file, to compare which is in which. */
function spots(source) {
  const starts = [0];
  for (let i = source.indexOf('\n'); i >= 0; i = source.indexOf('\n', i + 1)) starts.push(i + 1);
  return (o) => { let a = 0, b = starts.length - 1; while (a < b) { const m = (a + b + 1) >> 1; if (starts[m] <= o) a = m; else b = m - 1; } return (a + 1) * 1e6 + o - starts[a] + 1; };
}
const spotAt = (p) => (p.row + 1) * 1e6 + p.column + 1;
/** What the fields are taken out of, one after the other. */
const startOf = (n) => { let x = n; while (x.type === 'member_expression' || x.type === 'subscript_expression') x = bare(field(x, 'object')); return x; };
/** What says which one is taken: `key` in `map[key].name`. */
const chosen = (n) => { const o = field(n, 'object'), i = n.type === 'subscript_expression' ? bare(field(n, 'index')) : null; return [...(o && (o.type === 'subscript_expression' || o.type === 'member_expression') ? chosen(o) : []), ...(i && i.type !== 'number' && i.type !== 'string' ? [i] : [])]; };
const inside = (cx, name) => ({ fn: cx.fn, to: cx.to && { ...cx.to, names: [...cx.to.names || [], name] } });
/** Names a pattern gives, with the way to each: `{ order: { id } }` gives id at order, id. */
function named(n, way = []) {
  switch (n?.type) {
    case 'identifier': case 'shorthand_property_identifier_pattern': return [{ name: n.text, way }];
    case 'object_pattern': return kids(n).flatMap((c) => (c.type === 'pair_pattern' ? named(field(c, 'value'), [...way, field(c, 'key').text]) : c.type === 'object_assignment_pattern' ? named(field(c, 'left'), [...way, field(c, 'left').text]) : c.type === 'rest_pattern' ? named(kids(c)[0], way).map((x) => ({ ...x, rest: true })) : named(c, [...way, c.text])));
    case 'array_pattern': return kids(n).flatMap((c, i) => named(c, [...way, i]));
    case 'assignment_pattern': return named(field(n, 'left'), way);
    default: return [];
  }
}
/** Is this in the same function as that? */
const sameFunction = (x, top) => { for (let p = x.parent; p && p.id !== top.id; p = p.parent) if (FUNCTIONS.has(p.type)) return false; return true; };

const LEAVES = new Set(['return_statement', 'throw_statement', 'break_statement', 'continue_statement']);
/** Does what comes behind this statement never run after it? */
function leaves(n) {
  if (!n) return false;
  if (LEAVES.has(n.type)) return true;
  if (n.type === 'statement_block' || n.type === 'else_clause') return kids(n).some(leaves);
  return n.type === 'if_statement' && leaves(field(n, 'consequence')) && leaves(field(n, 'alternative'));
}
/** The ways a statement leaves on some conditions: [[[condition, outcome], ...]]. */
function exits(n) {
  if (!n) return [];
  if (LEAVES.has(n.type)) return [[]];
  if (n.type === 'statement_block' || n.type === 'else_clause') return kids(n).flatMap(exits);
  if (n.type !== 'if_statement' || leaves(n)) return [];
  const c = bare(field(n, 'condition')), of = (x, is) => exits(x).map((l) => [[c, is], ...l]);
  return [...of(field(n, 'consequence'), true), ...of(field(n, 'alternative'), false)];
}

const READS = new Set(['identifier', 'member_expression', 'property_identifier', 'private_property_identifier', 'subscript_expression', 'string', 'string_fragment', 'escape_sequence', 'template_string', 'template_substitution', 'number', 'true', 'false', 'null', 'undefined', 'regex', 'regex_pattern', 'regex_flags', 'binary_expression', 'unary_expression', 'ternary_expression', 'parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'this', 'array', 'object', 'pair', 'shorthand_property_identifier', 'call_expression', 'arguments', 'optional_chain', 'spread_element', 'arrow_function', 'formal_parameters', 'required_parameter']);
/** Only reads, compares and calculates, as far as its own words say; what it calls is put in `calls`. made: something new may be made in it, which a formula may and a question to the page may not. */
function plain(n, made = false, calls = null) {
  if (n.type === 'call_expression') calls?.push(n);
  return /type|annotation/.test(n.type) || ((READS.has(n.type) || (made && n.type === 'new_expression')) && !(n.type === 'unary_expression' && n.child(0).text === 'delete') && kids(n).every((x) => plain(x, made, calls)));
}
