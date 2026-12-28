// What the code graph knows about a changed file, in any language it reads and a guest speaks: which functions the
// change reaches, how each is reached from its module, and with what the repository itself calls it. JavaScript and
// TypeScript are read by calls.js (the compiler that loads them also parses them).

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { isConfig, languageOf, openGraph } from '../../../engine/graph/index.mjs';
import { field, grammar, kids, lineOf } from '../../../engine/graph/parse.mjs';
import { changedEntries, NO } from './calls.js';
import { SPOKEN } from './guests.js';

/** Per language: what others may use, and how a value is written (the grammar's own node names). */
const FAR = 3, HEIRS = 2;   // how many calls away, and through how many classes, a function that others may not use is followed
const LANGUAGES = {
  python: {
    open: (name) => !name.startsWith('_') || /^__\w+__$/.test(name),
    // (A module's path is the file; making an object is calling the class.)
    ctor: '__init__',
    call: 'call', name: 'function', args: 'arguments', named: 'keyword_argument',
    assign: ['assignment', 'left', 'right'],
    field: ['assignment', 'left'], within: ['class_definition'], apart: ['function_definition', 'lambda'],
    value: (n, of) => {
      switch (n.type) {
        case 'string': return pythonText(n.text);
        case 'concatenated_string': { const all = kids(n).map(of); return all.every((x) => typeof x === 'string') ? all.join('') : NO; }
        case 'integer': { const v = Number(n.text.replace(/_/g, '')); return Number.isSafeInteger(v) ? v : NO; }
        case 'float': { const v = Number(n.text.replace(/_/g, '')); return Number.isFinite(v) ? v : NO; }
        case 'true': return true;
        case 'false': return false;
        case 'none': return null;
        case 'unary_operator': { const v = of(kids(n)[0]); return typeof v === 'number' && n.text[0] === '-' ? -v : NO; }
        case 'parenthesized_expression': return of(kids(n)[0]);
        case 'list': return listOf(kids(n), of);
        case 'tuple': { const l = listOf(kids(n), of); return l === NO ? NO : { $t: l }; }
        case 'set': { const l = listOf(kids(n), of); return l === NO ? NO : { $s: l }; }
        case 'dictionary': {
          const pairs = kids(n).map((p) => (p.type === 'pair' ? [of(field(p, 'key')), of(field(p, 'value'))] : [NO]));
          return pairs.some((p) => p.includes(NO)) ? NO : pairs.every(([k]) => typeof k === 'string' && k[0] !== '$') ? Object.fromEntries(pairs) : { $m: pairs };
        }
        default: return NO;
      }
    },
  },
  go: {
    // (What a program's own package holds is used by the program: all of it counts.)
    open: (name, mod) => mod.pkg === 'main' ? name !== 'main' && name !== 'init' : /^\p{Lu}/u.test(name),
    call: 'call_expression', name: 'function', args: 'arguments',
    assign: ['short_var_declaration', 'left', 'right'],
    value: (n, of) => {
      switch (n.type) {
        case 'interpreted_string_literal': try { return JSON.parse(n.text.replace(/\\x([0-9a-fA-F]{2})/g, '\\u00$1')); } catch { return NO; }
        case 'raw_string_literal': return n.text.slice(1, -1);
        case 'rune_literal': return n.text.length === 3 ? n.text.codePointAt(1) : NO;
        case 'int_literal': { const v = Number(n.text.replace(/_/g, '')); return Number.isSafeInteger(v) ? v : NO; }
        case 'float_literal': { const v = Number(n.text.replace(/_/g, '')); return Number.isFinite(v) ? v : NO; }
        case 'true': return true;
        case 'false': return false;
        case 'nil': return null;
        case 'expression_list': case 'literal_element': return kids(n).length === 1 ? of(kids(n)[0]) : NO;
        case 'parenthesized_expression': return of(kids(n)[0]);
        case 'unary_expression': { const v = of(field(n, 'operand')); return n.text[0] === '&' ? v : n.text[0] === '-' && typeof v === 'number' ? -v : NO; }
        case 'composite_literal': return of(field(n, 'body'));
        case 'literal_value': {
          const parts = kids(n);
          if (!parts.length) return {};
          if (!parts.every((p) => p.type === 'keyed_element')) return parts.some((p) => p.type === 'keyed_element') ? NO : listOf(parts, of);
          // Fields of a struct are names, keys of a map are values; which it is, the type decides.
          const pairs = parts.map((p) => { const [k, v] = kids(p), key = kids(k)[0] ?? k; return [key.type === 'identifier' || key.type === 'field_identifier' ? key.text : of(k), of(v)]; });
          return pairs.some((p) => p.includes(NO)) ? NO : pairs.every(([k]) => typeof k === 'string' && k[0] !== '$') ? Object.fromEntries(pairs) : { $m: pairs };
        }
        default: return NO;
      }
    },
  },
  java: {
    open: (name, mod, header) => !/\bprivate\b/.test(header),
    ctor: '<init>', overloads: true,
    call: ['method_invocation', 'object_creation_expression'], name: ['name', 'type'], args: 'arguments',
    assign: ['variable_declarator', 'name', 'value'],
    field: ['variable_declarator', 'name'], within: ['class_declaration', 'enum_declaration', 'record_declaration', 'interface_declaration'], apart: ['method_declaration', 'constructor_declaration', 'lambda_expression'],
    value: (n, of) => {
      switch (n.type) {
        case 'string_literal': if (n.text.startsWith('"""')) return NO; try { return JSON.parse(n.text.replace(/\\([0-7]{1,3})/g, (m, o) => `\\u${parseInt(o, 8).toString(16).padStart(4, '0')}`).replace(/\\'/g, "'")); } catch { return NO; }
        case 'character_literal': return n.text.length === 3 ? n.text[1] : NO;
        case 'decimal_integer_literal': case 'decimal_floating_point_literal': { const v = Number(n.text.replace(/_/g, '').replace(/[lLfFdD]$/, '')); return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? v : NO; }
        case 'true': return true;
        case 'false': return false;
        case 'null_literal': return null;
        case 'parenthesized_expression': return of(kids(n)[0]);
        case 'unary_expression': { const v = of(field(n, 'operand')); return typeof v === 'number' && n.text[0] === '-' ? -v : NO; }
        case 'array_creation_expression': { const v = field(n, 'value'); return v ? of(v) : NO; }
        case 'array_initializer': return listOf(kids(n), of);
        // (Lists and sets written out.)
        case 'method_invocation': return /^(?:List|Set|Arrays|Stream)\.(?:of|asList)$/.test(`${field(n, 'object')?.text}.${field(n, 'name').text}`) ? listOf(kids(field(n, 'arguments')), of) : NO;
        case 'field_access': return { $name: field(n, 'field').text };   // (the constant of an enum: the guest has it, or it is no input)
        default: return NO;
      }
    },
  },
  ruby: {
    open: (name, mod, header, above) => !/^\s*(?:private|protected)\b/.test(header) && !above(/^\s*(?:private|protected)\s*$/, /^\s*public\s*$/),
    ctor: 'initialize', make: 'new',
    call: 'call', name: 'method', args: 'arguments', named: 'pair',
    assign: ['assignment', 'left', 'right'],
    field: ['assignment', 'left'], within: ['class', 'module'], apart: ['method', 'singleton_method', 'lambda', 'block', 'do_block'],
    value: (n, of) => {
      switch (n.type) {
        case 'string': { let out = ''; for (const c of kids(n)) { if (c.type === 'string_content') out += c.text; else if (c.type === 'escape_sequence') out += ESCAPE[c.text.slice(1)] ?? c.text.slice(1); else return NO; } return out; }
        case 'simple_symbol': return n.text;
        case 'hash_key_symbol': return `:${n.text}`;
        case 'integer': case 'float': { const v = Number(n.text.replace(/_/g, '')); return Number.isFinite(v) ? v : NO; }
        case 'true': return true;
        case 'false': return false;
        case 'nil': return null;
        case 'unary': { const v = of(kids(n)[0]); return typeof v === 'number' && n.text[0] === '-' ? -v : NO; }
        case 'parenthesized_statements': return kids(n).length === 1 ? of(kids(n)[0]) : NO;
        case 'array': return listOf(kids(n), of);
        case 'string_array': return kids(n).map((x) => x.text);
        case 'symbol_array': return kids(n).map((x) => `:${x.text}`);
        case 'hash': {
          const pairs = kids(n).map((p) => (p.type === 'pair' ? [of(field(p, 'key')), of(field(p, 'value'))] : [NO]));
          return pairs.some((p) => p.includes(NO)) ? NO : pairs.every(([k]) => typeof k === 'string' && k[0] !== '$') ? Object.fromEntries(pairs) : { $m: pairs };
        }
        default: return NO;
      }
    },
  },
  php: {
    open: (name, mod, header) => !/\b(?:private|protected)\b/.test(header),
    ctor: '__construct',
    call: ['function_call_expression', 'member_call_expression', 'nullsafe_member_call_expression', 'scoped_call_expression', 'object_creation_expression'], name: ['name', 'function'], args: 'arguments',
    assign: ['assignment_expression', 'left', 'right'], variable: 'variable_name',
    field: ['property_element', null], within: ['class_declaration', 'trait_declaration', 'enum_declaration'], apart: ['method_declaration', 'anonymous_function_creation_expression', 'arrow_function'],
    value: (n, of) => {
      switch (n.type) {
        case 'argument': return kids(n).length === 1 ? of(kids(n)[0]) : NO;
        case 'string': return n.text.slice(1, -1).replace(/\\(['\\])/g, '$1');
        case 'encapsed_string': return kids(n).every((c) => c.type === 'string_value' || c.type === 'string_content' || c.type === 'escape_sequence') ? n.text.slice(1, -1).replace(/\\([^])/g, (all, c) => ESCAPE[c] ?? (c === '$' ? '$' : all)) : NO;
        case 'integer': case 'float': { const v = Number(n.text.replace(/_/g, '')); return Number.isFinite(v) ? v : NO; }
        case 'boolean': return /^true$/i.test(n.text);
        case 'null': return null;
        case 'unary_op_expression': { const v = of(kids(n)[0]); return typeof v === 'number' && n.text[0] === '-' ? -v : NO; }
        case 'parenthesized_expression': return of(kids(n)[0]);
        case 'array_creation_expression': {
          const items = kids(n).map((x) => kids(x).map(of));
          if (items.some((x) => x.includes(NO) || !x.length)) return NO;
          if (items.every((x) => x.length === 1)) return items.map(([x]) => x);
          return items.every(([k]) => typeof k === 'string' && k[0] !== '$') && items.every((x) => x.length === 2) ? Object.fromEntries(items) : items.every((x) => x.length === 2) ? { $m: items } : NO;
        }
        default: return NO;
      }
    },
  },
};

const listOf = (nodes, of) => { const l = nodes.map(of); return l.includes(NO) ? NO : l; };
const ESCAPE = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07', 0: '\0', '\\': '\\', "'": "'", '"': '"', '\n': '' };
/** What a Python string literal says, or NO (one with values in it). */
function pythonText(text) {
  const m = /^([a-zA-Z]*)("""|'''|"|')([^]*)\2$/.exec(text);
  if (!m || /f/i.test(m[1])) return NO;
  const said = /r/i.test(m[1]) ? m[3] : m[3].replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([^]))/g, (all, x, u, U, c) => (c === undefined ? String.fromCodePoint(parseInt(x ?? u ?? U, 16)) : ESCAPE[c] ?? all));
  return /b/i.test(m[1]) ? { $b: said } : said;
}

/** A source file in one of these languages whose functions can be called. */
export const isWritten = (p) => { const lang = languageOf(p); return lang !== 'ecma' && SPOKEN.includes(lang); };

const git = (root, args) => { const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 }); return r.status === 0 ? r.stdout : ''; };
const text = (root, p) => { try { return readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n'); } catch { return undefined; } };

/** A full name taken apart: `Shop::Till#pay`, `shop.Till.pay`. */
const parts = (q) => q.split(/::|[.#\\]/).filter(Boolean), last = (q) => parts(q).pop();

/** The callables of one file's facts, as calls.js scanModule gives them for JavaScript. */
function scanFacts(mod, owners, src) {
  const { open, ctor } = LANGUAGES[mod.lang], callables = new Map(), exported = [], hidden = [], classes = new Map(), named = new Map(), topNames = new Map();
  const refsOf = (x, out = new Set()) => {
    for (const e of x.refs ?? []) { out.add(e.n); if (e.k === 'attr' && e.o?.k === 'name') out.add(`${e.o.n}.${e.n}`); }
    for (const y of [...(x.fns ?? []), ...(x.lambdas ?? []), ...(x.classes ?? [])]) refsOf(y, out);
    return out;
  };
  // (A Go method is written beside its type, in any file of the package: only this file's are its own.)
  const here = mod.methods && new Set(mod.methods.map((m) => m.f)), beside = here ? [...here].map((f) => owners.get(f)?.cls).filter((c) => c && !mod.classes.includes(c)) : [];
  const add = (id, f) => { const params = (f.params ?? []).filter((p) => !p.self); callables.set(id, { id, range: [f.start, f.end], refs: refsOf(f), line: f.line ?? f.start, arity: params.length, params, q: f.q }); return id; };
  // Where a language lets several methods share a name, the types of the parameters are part of it.
  const lines = src.split('\n'), header = (x) => lines.slice(x.start - 1, x.line ?? x.start).join(' ');
  // Is there a line above this one, in the same class, that says `is`, and none after it that takes it back?
  const above = (x, c) => (is, back) => { for (let l = x.start - 2; l >= c.start; l--) { if (back.test(lines[l])) return false; if (is.test(lines[l])) return true; } return false; };
  const several = LANGUAGES[mod.lang].overloads, called = (f, all) => (several && all.filter((g) => g.name === f.name).length > 1 ? `${f.name}(${(f.params ?? []).filter((p) => !p.self).map((p) => typeName(p.t, p.rest)).join(',')})` : f.name);
  const inside = (x, path, shown) => {
    for (const f of x.fns ?? []) { const id = add([...path, f.name].join('.'), f); (shown && open(f.name, mod, header(f), () => false) ? exported : hidden).push({ path: [...path, f.name], id }); }
    for (const c of x.classes ?? []) {
      const at = [...path, ...c.name.split('::')], cls = at.join('.'), seen = shown && open(c.name, mod, header(c), () => false), found = new Map();
      for (const f of c.fns ?? []) {
        if (f.is?.implied) continue;
        if (here && !here.has(f)) { if (open(f.name, mod)) found.set(f.name, null); continue; }
        const name = called(f, c.fns), maker = (ctor && f.name === ctor) || f.is?.ctor, own = f.is?.static || f.is?.classm;
        const id = add(own || maker ? `${cls}.${name}` : `${cls}#${name}`, f);
        if (f.is?.abstract) continue;
        const given = seen && open(f.name, mod, header(f), above(f, c));
        if (given && !maker && !own) found.set(name, id);
        (given ? exported : hidden).push({ path: own ? [...at, name] : at, id, owner: c.q, ...(maker || own ? {} : { method: name, cls }) });
      }
      classes.set(cls, found);
      named.set(cls, c.q);
      inside({ classes: c.classes }, at, seen);
    }
  };
  inside(beside.length ? { fns: mod.fns, classes: [...mod.classes, ...new Set(beside)] } : mod, [], true);
  for (const n of mod.names ?? []) topNames.set(n.name, [n.start, n.end]);
  return { callables, exported, hidden, topNames, classes, owners: named };
}

/** A type as it is written without its package and what is in its brackets. */
const typeName = (t, rest) => `${t?.as ? t.as.n.split('.').pop() : t?.k === 'seq' ? `${typeName(t.t)}[]` : t?.n ? t.n.split('.').pop() : '?'}${rest ? '[]' : ''}`;

/** The graph of a project's files in some languages, as they are in the working tree. ours, tests: which of them its people wrote, and which are tests (`oursOf`, `testsOf`). `cut(what, name)` is told of each limit that cuts. */
export async function openWritten(root, langs, ours, tests, cut = () => {}) {
  const files = git(root, ['ls-files', '-co', '--exclude-standard']).split('\n').filter((p) => p && (isConfig(p) || (langs.has(languageOf(p)) && !ours.not(p))));
  const graph = await openGraph(files.map((path) => ({ path })), { read: (paths) => new Map(paths.map((p) => [p, text(root, p)])), limit: 1_000_000, tests });
  const isTest = (p) => tests.is(p);
  const defs = new Map(graph.defs.map((d) => [`${d.path} ${d.name}`, d]));
  const scans = new Map(), calls = new Map();
  const scanOf = (path) => { if (!scans.has(path)) { const mod = graph.resolver.mods.get(path); scans.set(path, mod ? scanFacts(mod, graph.resolver.owners, text(root, path) ?? '') : null); } return scans.get(path); };

  /** What uses a function, as far as `ms` go. */
  const usersOf = (def, ms) => { const r = graph.users(def, { ms }); if (r.left) cut('not every place that may use it was looked at, the time for that was over', def.name); return r; };

  /** The calls written in a file, by line: [{ line, name, args }], args an array of nodes' values or NO, named ones apart. */
  const callsIn = async (path) => {
    if (calls.has(path)) return calls.get(path);
    const lang = languageOf(path), L = LANGUAGES[lang], src = text(root, path), out = [];
    calls.set(path, out);
    if (!L || src === undefined) return out;
    (await grammar(lang))(src, (top) => {
      // A name stands for the value it was given before, in the nearest block around.
      const before = (n) => {
        for (let up = n.parent, at = n; up; at = up, up = up.parent) {
          let found = null;
          for (const st of up.namedChildren) {
            if (st.startIndex >= at.startIndex) break;
            const a = st.type === L.assign[0] ? st : st.namedChildren.find((x) => x.type === L.assign[0]);
            if (a && field(a, L.assign[1])?.text === n.text) found = field(a, L.assign[2]);
          }
          if (found) return found;
        }
        return null;
      };
      let depth = 0;
      const of = (n) => {
        if (!n || depth > 8) return NO;
        depth++;
        try { return n.type === (L.variable ?? 'identifier') ? of(before(n)) : L.value(n, of); } finally { depth--; }
      };
      for (const c of top.descendantsOfType(L.call)) {
        const callee = [L.name].flat().map((x) => field(c, x)).find(Boolean) ?? kids(c)[0], given = field(c, L.args) ?? kids(c).find((x) => x.type === L.args);
        if (!callee || !given) continue;
        const name = callee.text.replace(/<.*/s, '').split(/[^\w]/).pop();
        // (Read only when it is asked for: most calls never are. The tree is gone by then, so the text is kept as values.)
        const args = [], named = {};
        for (const a of kids(given)) if (a.type === L.named) named[(field(a, 'name') ?? field(a, 'key')).text.replace(/^:|:$/g, '')] = of(field(a, 'value')); else args.push(of(a));
        out.push({ line: lineOf(callee), end: callee.endPosition.row + 1, name, args, named });
      }
    });
    return out;
  };

  /** What a class keeps for all its objects (a table, a pattern, a default), where some lines say it: [{ cls, name, range }]. */
  const fieldsAt = async (path, ranges) => {
    const lang = languageOf(path), L = LANGUAGES[lang], src = text(root, path), out = [];
    if (L.field && src !== undefined) (await grammar(lang))(src, (top) => {
      for (const n of top.descendantsOfType(L.field[0])) {
        if (!ranges.some(([a, b]) => lineOf(n) <= b && a <= n.endPosition.row + 1)) continue;
        const cls = [], name = (L.field[1] ? field(n, L.field[1]) : kids(n)[0]).text.replace(/^\$/, '');
        let up = n.parent;
        for (; up && !L.apart.includes(up.type); up = up.parent) if (L.within.includes(up.type)) cls.unshift(field(up, 'name').text);
        if (!up && cls.length) out.push({ cls: cls.join('.'), name: name.replace(/^@+/, ''), range: [lineOf(n), n.endPosition.row + 1] });
      }
    });
    return out;
  };

  /** One value per parameter, in the order they are written; null when a value is not a literal. */
  const inOrder = (params, { args, named }) => {
    const out = [], rest = params.findIndex((p) => p.rest === 'seq'), more = params.findIndex((p) => p.rest === 'map');
    for (const [i, v] of args.entries()) { if (v === NO) return null; if (rest >= 0 && i >= rest) (out[rest] ??= []).push(v); else out[i] = v; }
    for (const [k, v] of Object.entries(named)) {
      if (v === NO) return null;
      const i = params.findIndex((p) => (p.key ?? p.n) === k && !p.rest);
      if (i >= 0) out[i] = v; else if (more >= 0) (out[more] ??= {})[k] = v; else return null;
    }
    return Array.from(out, (v) => v);
  };

  /** The literal arguments the repository calls a callable with, its tests first. */
  const mined = async (path, entry, { construct = false } = {}) => {
    if (entry.of && !construct) return mined(entry.of.path, { ...entry, id: entry.of.id, of: null });
    const scan = scanOf(path), L = LANGUAGES[languageOf(path)];
    if (construct && !L.ctor) return [];
    const id = construct ? `${entry.cls}.${L.ctor}` : entry.id, callable = scan?.callables.get(id);
    const cls = L.ctor && id.endsWith(`.${L.ctor}`) ? entry.owner : null, at = callable?.q ?? cls;
    const name = last(cls ?? at), sites = new Map();
    for (const q of new Set([at, cls].filter(Boolean))) {
      const def = defs.get(`${path} ${q}`);
      if (!def) continue;
      const { refs, unseen } = usersOf(def, 5000);
      for (const r of [...refs, ...unseen]) sites.set(`${r.from.path}:${r.line}`, [r.from.path, r.line]);
    }
    const out = [];
    for (const [p, line] of [...sites.values()].sort((a, b) => Number(isTest(b[0])) - Number(isTest(a[0])) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))) {
      for (const c of await callsIn(p)) if ((c.name === name || (cls && c.name === L.make)) && c.line <= line && line <= c.end) { const args = inOrder(callable?.params ?? [], c); if (args) out.push(args); }
    }
    return out;
  };

  /**
   * The project's tests that lead to these entries of a file, the nearest first: { tests: [{ path, name }], more: how many beyond
   * `max` }. When there are no more than that in all, each of them. Which come to a function, running them says.
   */
  const testsTo = (path, entries, max) => {
    // (pytest runs the functions whose names begin so.)
    const all = graph.defs.filter((d) => d.kind === 'function' && isTest(d.path) && /^test/.test(last(d.name))), given = (l) => ({ tests: l.slice(0, max).map((d) => ({ path: d.path, name: d.name })), more: Math.max(0, l.length - max) });
    if (all.length <= max) return given(all);
    const scan = scanOf(path), found = new Set(), of = new Set(all), seen = new Set(entries.flatMap((e) => [scan?.callables.get(e.id)?.q, e.owner]).filter(Boolean).map((q) => defs.get(`${path} ${q}`)).filter(Boolean));
    for (const def of seen) {
      if (of.has(def)) { found.add(def); continue; }
      const { refs, unseen } = usersOf(def, 2000);
      for (const r of [...refs, ...unseen]) { const from = r.from.name && defs.get(`${r.from.path} ${r.from.name}`); if (from) seen.add(from); }
    }
    return given([...found]);
  };

  /** A method of a class that others are made from is used through them: the nearest ones that do not say it anew. */
  const through = (path, entry) => {
    const c = graph.facts.get(defs.get(`${path} ${entry.owner}`)), out = [];
    for (const s of c ? graph.resolver.subs.get(c) ?? [] : []) {
      const home = graph.resolver.owners.get(s).mod.path;
      if (isTest(home) || s.fns.some((f) => f.name === entry.method.replace(/\(.*/, '')) || !LANGUAGES[languageOf(home)].open(s.name, {}, '', () => false)) continue;
      out.push({ file: home, entry: { ...entry, path: parts(s.q), cls: parts(s.q).join('.'), owner: s.q, of: { path, id: entry.id } } });
    }
    if (out.length > HEIRS) cut(`used through ${HEIRS} of the classes made from its own, and there are more`, entry.id);
    return out.sort((a, b) => Number(b.file === path) - Number(a.file === path)).slice(0, HEIRS);
  };

  /**
   * What changed lines reach (`brought`: names of other files that they bring): [{ path (of the file), entries, hidden: [{ name, range }] }]. A function others may not use is checked through
   * the ones that use it, also in other files; `hidden` names those nothing was found to lead to. The changed file is
   * always among them, without `scan` when it could not be read.
   */
  const reached = async (path, ranges, brought = []) => {
    const scan = scanOf(path);
    if (!scan) return [{ path, entries: [], hidden: [], scan }];
    const entries = changedEntries(scan, ranges, { other: new Set(brought) }), out = new Map([[path, entries]]);
    // A class's own value is read by its methods, also by the ones it has from the classes above it.
    for (const f of await fieldsAt(path, ranges)) {
      const c = graph.facts.get(defs.get(`${path} ${scan.owners.get(f.cls)}`)), named = new Set();
      for (const { c: b } of c ? graph.resolver.line(graph.resolver.inst(c)) : []) for (const m of b.fns ?? []) {
        const home = graph.resolver.owners.get(m)?.mod.path, there = home && scanOf(home);
        if (!there || named.has(m.name) || !m.refs.some((x) => x.n?.replace(/^[$@]+/, '') === f.name)) continue;
        named.add(m.name);
        const e = there.exported.find((x) => there.callables.get(x.id)?.q === m.q), callable = e && there.callables.get(e.id);
        if (!e || entries.some((x) => x.cls === f.cls && x.method === e.method)) continue;
        entries.push({ ...e, path: e.method ? f.cls.split('.') : e.path, cls: f.cls, owner: c.q, line: callable.line, range: home === path ? callable.range : null, arity: callable.arity, via: [f.name], covers: home === path ? [{ range: callable.range }] : [], ...(b === c ? {} : { of: { path: home, id: e.id } }) });
      }
    }
    const covered = new Set(entries.flatMap((e) => e.reaches ?? e.via));
    const hidden = [...scan.callables.values()].filter((c) => !covered.has(c.id) && ranges.some(([a, b]) => c.range[0] <= b && a <= c.range[1]));
    let now = hidden.map((c) => [path, c.q]);
    // (`uses`: who was come from. When an export is found, all that led there has one.)
    const seen = new Set(now.map((x) => x.join(' '))), uses = new Map(), led = new Set();
    const leads = (key) => { if (led.has(key)) return; led.add(key); for (const k of uses.get(key) ?? []) leads(k); };
    for (let far = 0; far < FAR && now.length; far++) {
      const next = [];
      for (const [p, q] of now) {
        const def = defs.get(`${p} ${q}`);
        if (!def) continue;
        for (const r of usersOf(def, 5000).refs) {
          const key = `${r.from.path} ${r.from.name}`;
          if (!r.from.name || isTest(r.from.path)) continue;
          uses.set(key, [...uses.get(key) ?? [], `${p} ${q}`]);
          if (led.has(key)) leads(`${p} ${q}`);
          if (seen.has(key)) continue;
          seen.add(key);
          const there = scanOf(r.from.path), callable = [...(there?.callables.values() ?? [])].find((c) => c.q === r.from.name);
          const e = callable && there.exported.find((x) => x.id === callable.id);
          if (!e) { next.push([r.from.path, r.from.name]); continue; }
          leads(key);
          if (!out.has(r.from.path)) out.set(r.from.path, []);
          if (!out.get(r.from.path).some((x) => x.id === e.id)) out.get(r.from.path).push({ ...e, line: callable.line, range: callable.range, arity: callable.arity, via: [q] });
        }
      }
      now = next;
    }
    if (now.length) for (const c of hidden) cut(`what uses it was followed over ${FAR} calls, and no further`, c.q);
    // One that others may not use, but that the project's tests call themselves: what they give it says enough.
    for (const e of scan.hidden) {
      const callable = scan.callables.get(e.id), def = defs.get(`${path} ${callable.q}`);
      if (def && ranges.some(([a, b]) => callable.range[0] <= b && a <= callable.range[1]) && usersOf(def, 2000).refs.some((r) => isTest(r.from.path))) { entries.push({ ...e, line: callable.line, range: callable.range, arity: callable.arity, via: [e.id], covers: [{ range: callable.range }], byTests: true }); leads(`${path} ${callable.q}`); }
    }
    for (const [p, es] of [...out]) for (const e of es.filter((x) => x.method && !x.byTests)) for (const t of through(p, e)) { if (!out.has(t.file)) out.set(t.file, []); out.get(t.file).push(t.entry); }
    return [...out].map(([p, es]) => ({ path: p, entries: es, hidden: p === path ? hidden.filter((c) => !led.has(`${path} ${c.q}`)).map((c) => ({ name: c.q, range: c.range })) : [], scan: scanOf(p) })).filter((x) => x.entries.length || x.path === path);
  };
  /** The names a callable's code reads, with those of the functions of its folder that it calls. */
  const reads = (path, entry) => {
    const near = [...graph.resolver.mods.keys()].filter((p) => dirname(p) === dirname(path) && !isTest(p)).map(scanOf).filter(Boolean), names = new Set(), seen = new Set();
    const take = (c) => { if (seen.has(c)) return; seen.add(c); for (const n of c.refs) names.add(n); for (const s of near) for (const d of s.callables.values()) if (c.refs.has(last(d.q))) take(d); };
    take(scanOf(entry.of?.path ?? path).callables.get(entry.of?.id ?? entry.id));
    return names;
  };
  return { reached, mined, reads, testsTo };
}
