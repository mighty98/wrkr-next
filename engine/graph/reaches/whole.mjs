// The smallest whole function around what is another in two versions of a file, written so that it can be run by itself.
//
// An expression that only reads is worked out as it stands (formula.mjs). Where more than one is another, or something is
// called that is not the language's own, what counts is what the function around it gives back and what it does to the rest
// of the program. For that it is written out once more: every place where the language would look at a value, to compare it,
// to calculate with it, to ask whether it holds, to go through it, goes through a function of whoever runs it
// (cli/verify/whole.js). So a thing of the program that nobody has can stand there as "that thing", be handed on and called,
// and whoever asks it for more than its name is told that nobody knows.
//
// What cannot be written like that (a class, a generator, `eval`) makes no such function: then nothing is said of it.
import { field, kids } from '../parse.mjs';

const FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function', 'function_declaration', 'method_definition']), ALL = new Set([...FUNCTIONS, 'generator_function', 'generator_function_declaration']);
/** What stands for itself only where it was written, or says more than a program by itself can. */
const BOUND_TO_ITS_PLACE = new Set(['class', 'class_declaration', 'abstract_class_declaration', 'enum_declaration', 'yield_expression', 'super', 'import', 'meta_property', 'with_statement', 'debugger_statement', 'private_property_identifier', 'generator_function', 'generator_function_declaration', 'ERROR', 'decorator', 'using_declaration', 'internal_module', 'module', 'import_statement', 'export_statement']);
const TYPE_ONLY = /^(type_annotation|type_parameters|type_arguments|type_predicate_annotation|asserts_annotation|accessibility_modifier|override_modifier|type_alias_declaration|interface_declaration|ambient_declaration|function_signature)$/;
const COMPARES = new Set(['===', '!==', '==', '!=', '<', '<=', '>', '>=', 'in', 'instanceof']), CHAIN = new Set(['member_expression', 'subscript_expression']);
/** The names whoever runs it gives a meaning to. */
export const HELPERS = ['$t', '$k', '$o', '$p', '$c', '$f', '$n', '$s', '$w', '$e', '$h'];
const COMMENT = /comment$/, opOf = (n) => field(n, 'operator')?.text, softly = (n) => n.children.some((c) => c.type === 'optional_chain' || c.text === '?.');
const paramsOf = (f) => field(f, 'parameters') ?? field(f, 'parameter'), waits = (f) => f.children.some((c) => c.type === 'async');
const fits = ([a, b]) => FUNCTIONS.has(a.type) && a.type === b.type && waits(a) === waits(b) && !a.children.some((c) => /^(get|set|\*)$/.test(c.type)) && field(a, 'name')?.text !== 'constructor' && bare(paramsOf(a)) === bare(paramsOf(b));
/** Is what stands here only read, not set, taken away or given a name? */
const readHere = (n) => {
  const p = n.parent, is = (k) => field(p, k)?.id === n.id;
  if (['parenthesized_expression', 'non_null_expression', 'as_expression', 'satisfies_expression'].includes(p.type)) return readHere(p);
  if (/pattern$/.test(p.type) || /parameter/.test(p.type) || p.type === 'update_expression') return false;
  return !(p.type === 'unary_expression' ? p.child(0).text === 'delete' : p.type === 'variable_declarator' || FUNCTIONS.has(p.type) ? is('name') || is('parameter') : p.type === 'catch_clause' ? is('parameter') : ['assignment_expression', 'augmented_assignment_expression', 'for_in_statement'].includes(p.type) && is('left'));
};
/** The text of some parameters without their types. */
const bare = (n) => { if (!n) return ''; if (TYPE_ONLY.test(n.type) || COMMENT.test(n.type)) return ''; return n.childCount ? n.children.map(bare).join(' ') : n.text; };

/**
 * Two trees: the smallest functions in which all of what differs between them lies, [[in a, in b]]. What differs outside of
 * every function is in none of them; whoever holds the rest against each other sees it.
 */
export function wholes(a, b) {
  const out = [];
  const around = (fns) => { const f = fns.findLast(fits); if (f && !out.includes(f)) out.push(f); };
  const go = (x, y, fns) => {
    if (x.type !== y.type) return around(fns);
    const on = ALL.has(x.type) ? [...fns, [x, y]] : fns, [l, m] = [x, y].map((n) => n.children.filter((c) => !COMMENT.test(c.type)));
    if (l.length !== m.length) return around(on);
    if (!l.length) return x.text === y.text ? null : around(on);
    for (const [i, c] of l.entries()) if (c.type !== m[i].type || c.text !== m[i].text) go(c, m[i], on);
    return null;
  };
  go(a, b, []);
  const has = ([o], [i]) => o.id !== i.id && o.startIndex <= i.startIndex && i.endIndex <= o.endIndex;
  return out.filter((f) => !out.some((o) => has(o, f)));
}

const declared = (n) => (!n ? [] : n.type === 'identifier' || n.type === 'shorthand_property_identifier_pattern' ? [n.text]
  : n.type === 'object_assignment_pattern' || n.type === 'assignment_pattern' ? declared(field(n, 'left')) : n.type === 'pair_pattern' ? declared(field(n, 'value'))
    : TYPE_ONLY.test(n.type) ? [] : n.type === 'required_parameter' || n.type === 'optional_parameter' ? declared(field(n, 'pattern')) : kids(n).flatMap(declared));

/**
 * A function, written to be run: { code, names, reads, asks, constants, waits }, or null. code: a function without
 * parameters, as text; names: what has to have a meaning around it, its own parameters among them ('$this' for `this`);
 * reads: Map 'state.tasks' -> the place that reads it first; asks: what it asks on its way, as in formula.mjs, with
 * of: 'runs' for a part that has to run at all, and 'read' for what is read of something and has to give something at least once; waits: may something in it go on later?
 */
export function written(fn) {
  const names = new Set(), reads = new Map(), asks = [], constants = [], own = paramsOf(fn), body = field(fn, 'body');
  // Which names each function in it gives; one that none around a place gives comes from outside.
  const gives = new Map(), home = (n) => { let p = n.parent; while (p.id !== fn.id && !ALL.has(p.type)) p = p.parent; return p.id; }, give = (id, l) => { const s = gives.get(id) ?? gives.set(id, new Set()).get(id); for (const k of l) s.add(k); };
  for (const n of body?.descendantsOfType(['variable_declarator', 'function_declaration', 'catch_clause', 'for_in_statement', ...ALL]) ?? []) {
    if (ALL.has(n.type)) { give(n.id, [...declared(paramsOf(n)), ...(n.type === 'function_expression' ? declared(field(n, 'name')) : [])]); if (n.type === 'function_declaration') give(home(n), declared(field(n, 'name'))); } else give(home(n), declared(n.type === 'variable_declarator' ? field(n, 'name') : n.type === 'catch_clause' ? field(n, 'parameter') : field(n, 'kind') ? field(n, 'left') : null));
  }
  // (Such a name counts for all of its function here. Where it is one of a block only, and stands outside of that block as well, it is another one there: no function is made of it.)
  const blocks = [];
  for (const n of body?.descendantsOfType(['variable_declarator', 'function_declaration', 'catch_clause', 'for_in_statement']) ?? []) {
    if (n.type === 'variable_declarator' && n.parent.type === 'variable_declaration') continue;
    let at = n.type === 'catch_clause' || n.type === 'for_in_statement' ? n : n.parent; while (!/^(statement_block|for_statement|for_in_statement|switch_body|catch_clause)$/.test(at.type)) at = at.parent;
    blocks.push({ at, home: home(n), of: ALL.has(at.parent.type), names: declared(n.type === 'catch_clause' ? field(n, 'parameter') : n.type === 'for_in_statement' ? (field(n, 'kind') ? field(n, 'left') : null) : field(n, 'name')) });
  }
  const inside = (n, id) => { for (let p = n; p; p = p.parent) if (p.id === id) return true; return false; };
  const elsewhere = (n) => {
    for (let p = n; p; p = p.parent) {
      if (!ALL.has(p.type) && p.id !== fn.id) continue;
      const l = blocks.filter((b) => b.home === p.id && b.names.includes(n.text));
      if (l.some((b) => inside(n, b.at.id))) return false;
      if (l.length) return true;
      if (p.id === fn.id || gives.get(p.id)?.has(n.text)) return false;
    }
    return false;
  };
  if (fn.descendantsOfType(['identifier', 'shorthand_property_identifier', 'shorthand_property_identifier_pattern']).some(elsewhere)) return null;
  const bound = (n) => { for (let p = n; p; p = p.parent) { if ((ALL.has(p.type) || p.id === fn.id) && gives.get(p.id)?.has(n.text)) return true; if (p.id === fn.id) return false; } return false; };
  const stop = () => { throw stop; }, ask = (n, of, text = n.text) => asks.push({ text: text.length > 200 ? `${text.slice(0, 200)}…` : text, of, read: -1 }) - 1;
  if (!body) return null;
  /** As it is written, but for these children. */
  const as = (n, other = new Map()) => {
    if (!n.childCount) return n.text;
    let out = '', from = n.startIndex;
    for (const c of n.children) { out += n.text.slice(from - n.startIndex, c.startIndex - n.startIndex) + (other.has(c.id) ? other.get(c.id) : print(c)); from = c.endIndex; }
    return out + n.text.slice(from - n.startIndex);
  };
  const test = (n) => `$t(${ask(n, 'true')}, $k(${print(n)}))`, name = (k) => { if (HELPERS.includes(k) || ['arguments', 'eval', '$this'].includes(k)) stop(); return k; };
  /** `a.b.c` as its names from the root, when that is something from outside and nothing in between is worked out. */
  const path = (n) => {
    if (n.type === 'non_null_expression' || n.type === 'parenthesized_expression') return path(kids(n)[0]);
    if (n.type === 'this') return outer(n) ? ['$this'] : null;
    if (n.type === 'identifier') return bound(n) ? null : [n.text];
    if (n.type !== 'member_expression' || softly(n) || field(n, 'property').type !== 'property_identifier') return null;
    const on = path(field(n, 'object'));
    return on && [...on, field(n, 'property').text];
  };
  const read = (n) => { const p = path(n); if (p && !reads.has(p.join('.'))) reads.set(p.join('.'), n); };
  /** Is this `this` the one of the function itself? */
  const outer = (n) => { for (let p = n.parent; p && p.id !== fn.id; p = p.parent) if (ALL.has(p.type) && p.type !== 'arrow_function') return false; return true; };
  /** What stands there before something is added to it. */
  const counted = (n) => `$t(${ask(n, 'read')}, ${n.type === 'subscript_expression' ? `$o(${print(field(n, 'object'))}), [$k(${print(field(n, 'index'))})]` : print(n)})`;
  const args = (n) => `[${kids(n).map(print).join(', ')}]`;
  const block = (n, i) => { const t = as(n); return `{ $t(${i}, true); ${t.slice(1)}`; };
  const nested = (n) => {
    const p = paramsOf(n), b = field(n, 'body');
    if (!b || p?.descendantsOfType(['rest_pattern', 'assignment_pattern', 'object_assignment_pattern']).length || (p && kids(p).some((x) => field(x, 'value')))) stop();
    const i = ask(n, 'runs');
    return as(n, new Map([[b.id, b.type === 'statement_block' ? block(b, i) : `($t(${i}, true), ${waits(n) ? `$w(${print(b)})` : print(b)})`]]));
  };
  const element = (n) => {
    const open = field(n, 'open_tag') ?? (n.type === 'jsx_self_closing_element' ? n : null), tag = open && field(open, 'name');
    const attrs = !open ? [] : kids(open).filter((c) => c.id !== tag?.id && !TYPE_ONLY.test(c.type)).map((c) => {
      if (c.type !== 'jsx_attribute') { const s = kids(c)[0]; return s?.type === 'spread_element' ? `...$k(${print(kids(s)[0])})` : stop(); }
      const [k, v] = kids(c); return `${JSON.stringify(k.text)}: ${!v ? 'true' : v.type === 'string' ? JSON.stringify(v.text.slice(1, -1)) : inner(v)}`;
    });
    const parts = n.type === 'jsx_self_closing_element' ? [] : n.children.filter((c) => !/^jsx_(opening|closing)_element$/.test(c.type) && !/^[<>/]+$/.test(c.type) && (c.type !== 'jsx_text' || c.text.trim())).map((c) => (/^(jsx_text|html_character_reference)$/.test(c.type) ? JSON.stringify(c.text) : inner(c)));
    return `$e(${!tag ? 'null' : tag.type === 'identifier' && /^[a-z]/.test(tag.text) ? JSON.stringify(tag.text) : tag.type === 'jsx_namespace_name' ? stop() : print(tag)}, {${attrs.join(', ')}}, [${parts.join(', ')}])`;
  };
  const inner = (n) => (n.type === 'jsx_expression' ? (kids(n).length ? (kids(n)[0].type === 'spread_element' ? stop() : print(kids(n)[0])) : 'undefined') : print(n));
  const print = (n) => {
    if (BOUND_TO_ITS_PLACE.has(n.type)) stop();
    if (COMMENT.test(n.type)) return n.text.includes('\n') ? '\n' : ' ';
    if (TYPE_ONLY.test(n.type)) return n.type.endsWith('declaration') || n.type === 'function_signature' ? ';' : '';
    if (ALL.has(n.type)) return nested(n);
    if (/^jsx_(element|self_closing_element|fragment)$/.test(n.type)) return element(n);
    const [l, r] = [field(n, 'left'), field(n, 'right')];
    switch (n.type) {
      case 'number': { const v = Number(n.text.replaceAll('_', '')); if (!Number.isNaN(v)) constants.push(v); return n.text; }
      case 'string': if (!n.text.includes('\\')) constants.push(n.text.slice(1, -1)); return n.text;
      case 'true': case 'false': constants.push(n.type === 'true'); return n.text;
      case 'identifier': case 'shorthand_property_identifier': if (name(n.text) && !bound(n)) { names.add(n.text); if (n.type === 'identifier') read(n); return n.text; } return !readHere(n) ? n.text : `${n.type === 'identifier' ? '' : `${n.text}: `}$t(${ask(n, 'read')}, ${n.text})`;
      case 'this': if (!outer(n)) return '$h(this)'; names.add('$this'); read(n); return '$this';
      case 'as_expression': case 'satisfies_expression': case 'non_null_expression': return `(${print(kids(n)[0])})`;
      case 'optional_parameter': case 'required_parameter': return field(n, 'pattern').type === 'this' ? stop() : print(field(n, 'pattern'));
      case 'member_expression': case 'subscript_expression': {
        const on = field(n, 'object'), soft = softly(n), at = n.type === 'member_expression' ? field(n, 'property').text : null;
        if (soft && CHAIN.has(n.parent?.type) && field(n.parent, 'object')?.id === n.id) stop();
        read(n);
        const o = soft ? `$t(${ask(on, 'there')}, $k(${print(on)}))` : `$o(${print(on)})`;
        const key = at === null && `$k(${print(field(n, 'index'))})`, it = at === null ? `${o}${soft ? '?.' : ''}[${key}]` : `${o}${soft ? '?.' : '.'}${at}`;
        if (at === null && soft && n.descendantsOfType('await_expression').length) stop();
        return !readHere(n) ? it : at === null ? `$t(${ask(n, 'read')}, ${o}, ${soft ? '() => ' : ''}[${key}])` : `$t(${ask(n, 'read')}, ${it})`;
      }
      case 'call_expression': case 'new_expression': {
        let f = field(n, 'function') ?? field(n, 'constructor'); const l_ = field(n, 'arguments');
        while (f.type === 'parenthesized_expression' && kids(f).length === 1) f = kids(f)[0];
        if (l_ && l_.type !== 'arguments') stop();
        const given = l_ ? args(l_) : '[]', called = () => { if (f.type === 'identifier' && name(f.text) && !bound(f)) names.add(f.text); return f.type === 'identifier' ? f.text : print(f); };
        if (n.type === 'new_expression') return `$n(${called()}, ${given})`;
        if (softly(n) || (softly(f) && CHAIN.has(n.parent?.type) && field(n.parent, 'object')?.id === n.id)) stop();
        if (!CHAIN.has(f.type)) return `$f(${called()}, ${given})`;
        const on = field(f, 'object'), key = f.type === 'member_expression' ? JSON.stringify(field(f, 'property').text) : `$k(${print(field(f, 'index'))})`;
        if (!softly(f)) return `$c(${print(on)}, ${key}, ${given})`;
        if (n.descendantsOfType('await_expression').length) stop();
        return `(($v) => $v === null || $v === undefined ? undefined : $c($v, ${key}, ${given}))($t(${ask(on, 'there')}, $k(${print(on)})))`;
      }
      case 'binary_expression': {
        const op = opOf(n);
        if (COMPARES.has(op)) return `$t(${ask(n, 'true')}, $k(${print(l)}) ${op} $k(${print(r)}))`;
        if (op === '&&' || op === '||') return `${test(l)} ${op} ${print(r)}`;
        if (op === '??') return `$t(${ask(l, 'there')}, $k(${print(l)})) ?? ${print(r)}`;
        return op === '+' ? `$p(${print(l)}, ${print(r)})` : `$k(${print(l)}) ${op} $k(${print(r)})`;
      }
      case 'ternary_expression': return `${test(field(n, 'condition'))} ? ${print(field(n, 'consequence'))} : ${print(field(n, 'alternative'))}`;
      case 'unary_expression': { const op = opOf(n) ?? n.child(0).text, x = field(n, 'argument') ?? kids(n)[0]; return op === '!' ? `!${test(x)}` : op === 'delete' || op === 'void' ? as(n) : `${op} $k(${print(x)})`; }
      case 'augmented_assignment_expression': {
        const op = opOf(n).slice(0, -1);
        if (['&&', '||', '??'].includes(op) || l.descendantsOfType('call_expression').length) stop();
        const was = counted(l);
        return `${print(l)} = ${op === '+' ? `$p(${was}, ${print(r)})` : `$k(${was}) ${op} $k(${print(r)})`}`;
      }
      case 'update_expression': { const x = field(n, 'argument'); if (x.descendantsOfType('call_expression').length) stop(); return `(${counted(x)}, ${as(n)})`; }
      case 'spread_element': return `...${n.parent.type === 'object' ? '$k' : '$s'}(${print(kids(n)[0])})`;
      case 'await_expression': return `await $w(${print(kids(n)[0])})`;
      case 'return_statement': { const x = kids(n)[0]; let f = n.parent; while (f.id !== fn.id && !ALL.has(f.type)) f = f.parent; return !x ? 'return;' : waits(f) ? `return $w(${print(x)});` : `return ${print(x)};`; }
      case 'variable_declarator': { const v = field(n, 'value'), k = field(n, 'name'); if (k.descendantsOfType(['assignment_pattern', 'object_assignment_pattern']).length) stop(); return v ? `${print(k)} = ${print(v)}` : print(k); }
      case 'shorthand_property_identifier_pattern': return name(n.text);
      case 'pair_pattern': if (field(n, 'key').type === 'computed_property_name') stop(); return as(n);   // (by which key it was read could not be told)
      case 'if_statement': case 'while_statement': case 'do_statement': { const c = field(n, 'condition'), x = kids(c)[0]; return as(n, new Map([[c.id, `(${test(x)})`]])); }
      case 'for_statement': { const c = field(n, 'condition'), x = c && kids(c)[0]; return as(n, x ? new Map([[c.id, `${test(x)};`]]) : new Map()); }
      case 'for_in_statement': if (n.children.some((c) => c.type === 'await')) stop(); return as(n, new Map([[r.id, `$s(${print(r)}, (v) => $t(${ask(r, 'list')}, v))`]]));
      case 'switch_statement': {
        // (Asked one after the other, as the language does it.)
        const v = field(n, 'value'), x = kids(v)[0]; if (x.descendantsOfType(['call_expression', 'new_expression', 'await_expression', 'assignment_expression', 'update_expression']).length) stop();
        const on = print(x), out = new Map([[v.id, '(true)']]), b = field(n, 'body');
        out.set(b.id, as(b, new Map(kids(b).map((c) => { const is = c.type === 'switch_case' ? field(c, 'value') : null; return [c.id, is ? as(c, new Map([[is.id, `$t(${ask(is, 'true')}, $k(${on}) === $k(${print(is)}))`]])) : as(c)]; }))));
        return as(n, out);
      }
      case 'catch_clause': { const b = field(n, 'body'); return as(n, new Map([[b.id, block(b, ask(b, 'runs', 'catch'))]])); }
      default: return as(n);
    }
  };
  try {
    const later = waits(fn), code = body.type === 'statement_block' ? as(body) : `{ return ${later ? '$w' : ''}(${print(body)}); }`, mine = declared(own);
    for (const k of mine) if (name(k) && !gives.get(fn.id)?.has(k)) names.add(k);
    return { code: `${later ? 'async ' : ''}() => ${code}`, names: [...names], reads, asks, constants, waits: later || /\basync\b|\bPromise\b/.test(code) };
  } catch (e) { if (e !== stop) throw e; return null; }
}
