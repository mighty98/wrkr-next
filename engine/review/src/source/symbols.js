// Symbol extraction with tree-sitter (WASM grammars, no native build).
// Every function/method/class with its line range,
// signature and the names it calls. Results are cached by git blob id, so an
// unchanged file is parsed once per repo, ever (content-hash delta).
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import Parser from 'web-tree-sitter';

const require = createRequire(import.meta.url);
let initDone = null;
const languages = new Map();
const CACHE_VERSION = 4;

async function init() {
  if (!initDone) initDone = Parser.init();
  return initDone;
}

async function language(lang) {
  if (languages.has(lang)) return languages.get(lang);
  let l = null;
  try {
    await init();
    l = await Parser.Language.load(require.resolve(`tree-sitter-wasms/out/tree-sitter-${lang}.wasm`));
  } catch { l = null; }
  languages.set(lang, l);
  return l;
}

const DEF_TYPES = new Set([
  'function_definition', 'function_declaration', 'generator_function_declaration', 'method_definition',
  'method_declaration', 'constructor_declaration', 'function_item', 'method', 'singleton_method',
  'class_definition', 'class_declaration', 'abstract_class_declaration', 'interface_declaration',
  'enum_declaration', 'record_declaration', 'struct_item', 'enum_item', 'trait_item', 'impl_item',
  'class', 'module', 'type_spec', 'object_declaration', 'protocol_declaration', 'type_alias_declaration',
  'annotation_type_declaration', 'mod_item',
  // C#
  'struct_declaration', 'local_function_statement', 'delegate_declaration',
  // Objective-C (name is the first identifier child)
  'class_interface', 'class_implementation', 'category_interface', 'category_implementation',
]);
const CALL_TYPES = new Set(['call_expression', 'call', 'method_invocation', 'invocation_expression', 'new_expression', 'object_creation_expression', 'macro_invocation',
  'command', 'message_expression']);
// node types whose name is their first identifier child instead of a 'name' field
const FIRST_IDENT = new Set(['class_interface', 'class_implementation', 'category_interface', 'category_implementation', 'protocol_declaration', 'method_definition', 'method_declaration']);

function kindOf(type) {
  if (/^(constructor_declaration|method_declaration|method_definition)$/.test(type)) return 'method';
  if (/class|struct|record|object|enum|interface|trait|protocol|type_spec|type_alias|module|impl|mod_item|category|delegate/.test(type)) return 'type';
  if (/method|constructor/.test(type)) return 'method';
  return 'function';
}

function nameOf(node) {
  const n = node.childForFieldName('name');
  if (n) return n.text;
  if (node.type === 'impl_item') {
    const t = node.childForFieldName('type');
    return t ? t.text : null;
  }
  if (FIRST_IDENT.has(node.type)) {
    for (let i = 0; i < node.namedChildCount; i++) {
      const c = node.namedChild(i);
      if (c.type === 'identifier' || c.type === 'type_identifier') return c.text;
    }
  }
  // C / C++ / Objective-C functions: name sits inside the declarator
  if (node.type === 'function_definition') {
    let d = node.childForFieldName('declarator');
    for (let i = 0; i < 6 && d; i++) {
      if (/^(identifier|field_identifier|qualified_identifier|destructor_name|operator_name)$/.test(d.type)) return d.text.split('::').pop();
      d = d.childForFieldName('declarator') || null;
    }
  }
  return null;
}

function calleeName(node) {
  if (node.type === 'command') {
    const n = node.childForFieldName('name');
    return n && /^[A-Za-z_][\w-]*$/.test(n.text) ? n.text : null;
  }
  if (node.type === 'message_expression') {
    const sel = node.childForFieldName('method') || node.childForFieldName('selector') || node.namedChild(1);
    return sel && /^[A-Za-z_]\w*$/.test(sel.text) ? sel.text : null;
  }
  let f = node.childForFieldName('function') || node.childForFieldName('name') || node.childForFieldName('method')
    || node.childForFieldName('constructor') || node.childForFieldName('type') || node.childForFieldName('macro');
  if (!f) f = node.namedChild(0);
  if (!f) return null;
  // a.b.c(...) -> c ; pkg.Func -> Func
  for (let i = 0; i < 4 && f; i++) {
    if (/identifier|constant|type_identifier/.test(f.type) && f.namedChildCount === 0) return f.text;
    const prop = f.childForFieldName('property') || f.childForFieldName('field') || f.childForFieldName('name') || f.childForFieldName('attribute');
    if (prop) { f = prop; continue; }
    f = f.namedChild(f.namedChildCount - 1);
  }
  const t = f ? f.text : '';
  return /^[A-Za-z_$][\w$]*$/.test(t) ? t : null;
}

function signatureOf(node, src) {
  const body = node.childForFieldName('body');
  let text = body ? src.slice(node.startIndex, body.startIndex) : node.text.split('\n')[0];
  text = text.replace(/\s+/g, ' ').trim();
  return text.length > 300 ? text.slice(0, 300) + '…' : text;
}

/** Parse source and return { symbols, imports }. */
export async function extract(src, lang) {
  // component files: parse their <script> blocks as TypeScript, lines kept
  if (lang === 'vue' || lang === 'svelte' || lang === 'html') return extract(scriptView(src), 'typescript');
  if (TEXT_LANGS[lang]) return textExtract(src, TEXT_LANGS[lang]);
  if (lang === 'yaml') return yamlExtract(src);
  const l = lang ? await language(lang) : null;
  if (!l) return fallbackExtract(src);
  const parser = new Parser();
  parser.setLanguage(l);
  let tree;
  try { tree = parser.parse(src); } catch { return fallbackExtract(src); }
  const symbols = [];
  const imports = [];
  const stack = [];
  const walk = (node, parentIdx) => {
    let idx = parentIdx;
    let isDef = DEF_TYPES.has(node.type);
    let name = isDef ? nameOf(node) : null;
    let defNode = node;
    let kind = null;
    // Zig: const Point = struct { ... };
    if (!isDef && node.type === 'variable_declaration' && node.namedChildCount >= 2 && /^(struct|enum|union|opaque)_declaration$/.test(node.namedChild(1).type)) {
      isDef = true; name = node.namedChild(0).text; kind = 'type';
    }
    // const foo = (...) => {...}  /  foo = function() {...}
    if (!isDef && (node.type === 'variable_declarator' || node.type === 'pair' || node.type === 'assignment_expression' || node.type === 'public_field_definition' || node.type === 'field_definition')) {
      const v = node.childForFieldName('value') || node.childForFieldName('right');
      if (v && /arrow_function|function_expression|^function$|generator_function/.test(v.type)) {
        const k = node.childForFieldName('name') || node.childForFieldName('key') || node.childForFieldName('left') || node.childForFieldName('property');
        if (k) { isDef = true; name = k.text.replace(/^this\./, ''); }
      }
    }
    if (isDef && name && /^[\w$.:<>]+$/.test(name)) {
      const sym = {
        name: name.split(/[.:]/).pop(), kind: kind || kindOf(defNode.type),
        start: defNode.startPosition.row + 1, end: defNode.endPosition.row + 1,
        signature: signatureOf(defNode.type === 'variable_declarator' ? node : defNode, src),
        parent: parentIdx >= 0 ? symbols[parentIdx].name : null,
        calls: [],
      };
      symbols.push(sym);
      idx = symbols.length - 1;
    }
    if (CALL_TYPES.has(node.type) && idx >= 0) {
      const c = calleeName(node);
      if (c && !symbols[idx].calls.includes(c) && symbols[idx].calls.length < 200) symbols[idx].calls.push(c);
    }
    if (/^import|^use_declaration|^require|import_from_statement|import_statement|import_declaration/.test(node.type) && node.startPosition.row < 100000) {
      imports.push({ line: node.startPosition.row + 1, text: node.text.replace(/\s+/g, ' ').slice(0, 400) });
    }
    for (let i = 0; i < node.namedChildCount; i++) walk(node.namedChild(i), idx);
  };
  try { walk(tree.rootNode, -1); } finally { tree.delete(); parser.delete(); }
  void stack;
  return { symbols, imports };
}

/** Keep only <script> block contents; everything else becomes spaces, newlines kept. */
export function scriptView(src) {
  let out = '';
  let i = 0;
  const lower = src.toLowerCase();
  const blank = (s) => s.replace(/[^\r\n]/g, ' ');
  for (;;) {
    const open = lower.indexOf('<script', i);
    if (open < 0) break;
    const gt = lower.indexOf('>', open);
    if (gt < 0) break;
    const close = lower.indexOf('</script', gt);
    if (close < 0) break;
    const tag = lower.slice(open, gt);
    const data = /application\/(ld\+)?json|text\/(x-)?template/.test(tag);
    out += blank(src.slice(i, gt + 1)) + (data ? blank(src.slice(gt + 1, close)) : src.slice(gt + 1, close));
    i = close;
  }
  return out + blank(src.slice(i));
}

// Languages without a WASM grammar: definitions by pattern, end of block by
// braces, indentation or the next definition.
const TEXT_LANGS = {
  hcl: {
    defs: [
      { re: /^\s*(resource|data)\s+"([\w-]+)"\s+"([\w-]+)"/, kind: 'type', name: (m) => m[3], parent: (m) => m[2] },
      { re: /^\s*(module|variable|output|provider)\s+"([\w-]+)"/, kind: 'type', name: (m) => m[2] },
      { re: /^\s*(locals|terraform)\s*\{/, kind: 'type', name: (m) => m[1] },
    ],
    end: 'brace',
    calls: /\b(?:var|local|module|data\.[\w-]+|aws_\w+|google_\w+|azurerm_\w+|[a-z]+_[a-z_]+)\.([\w-]+)/g,
  },
  dockerfile: {
    defs: [{ re: /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+([\w.-]+))?/i, kind: 'type', name: (m) => m[2] || m[1].split('/').pop().split(/[:@]/)[0] }],
    end: 'next',
    calls: /--from=([\w.-]+)/g,
  },
  sql: {
    defs: [{ re: /^\s*(?:CREATE|ALTER)\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?(?:TEMP(?:ORARY)?\s+)?(FUNCTION|PROCEDURE|PROC|VIEW|MATERIALIZED\s+VIEW|TABLE|TRIGGER|TYPE|INDEX|SCHEMA)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."\[\]`]+)/i, kind: (m) => (/TABLE|VIEW|TYPE|SCHEMA/i.test(m[1]) ? 'type' : 'function'), name: (m) => m[2].replace(/["\[\]`]/g, '').split('.').pop() }],
    end: 'next',
    calls: /\b(?:FROM|JOIN|INTO|UPDATE|EXEC(?:UTE)?|CALL|REFERENCES)\s+([\w."\[\]]+)/gi,
  },
  fsharp: {
    defs: [
      { re: /^\s*(?:let|and)\s+(?:rec\s+|inline\s+|private\s+|internal\s+|mutable\s+)*([A-Za-z_][\w']*)\b/, kind: 'function' },
      { re: /^\s*(?:(?:static\s+)?member|override|abstract|default)\s+(?:\w+\.)?([A-Za-z_]\w*)/, kind: 'method' },
      { re: /^\s*(?:type|module|exception)\s+(?:private\s+|internal\s+)?([A-Za-z_]\w*)/, kind: 'type' },
    ],
    end: 'indent',
    calls: /\b([A-Za-z_][\w.]*\w)\s+(?=[\w"(\[])/g,
  },
  haskell: {
    defs: [
      { re: /^(data|newtype|type|class|instance)\s+(?:\([^)]*\)\s*=>\s*)?([A-Z]\w*)/, kind: 'type', name: (m) => m[2] },
      { re: /^([a-z_][\w']*)\s*::/, kind: 'function' },
      { re: /^([a-z_][\w']*)\b[^=\n]*=(?!=)/, kind: 'function' },
    ],
    end: 'indent0',
    calls: /\b([a-z_][\w']*)\b/g,
  },
  r: {
    defs: [
      { re: /^\s*([A-Za-z.][\w.]*)\s*(?:<-|=|<<-)\s*function\s*\(/, kind: 'function' },
      { re: /^\s*setClass\s*\(\s*["']([\w.]+)/, kind: 'type' },
    ],
    end: 'brace',
    calls: /\b([A-Za-z.][\w.]*)\s*\(/g,
  },
  perl: {
    defs: [
      { re: /^\s*sub\s+([A-Za-z_]\w*)/, kind: 'function' },
      { re: /^\s*package\s+([\w:]+)/, kind: 'type', name: (m) => m[1].split('::').pop() },
    ],
    end: 'brace',
    calls: /(?:&|->|\b)([A-Za-z_]\w*)\s*\(/g,
  },
};

const CALL_STOP = new Set(['if', 'then', 'else', 'let', 'in', 'do', 'of', 'where', 'case', 'return', 'function', 'not', 'and', 'or', 'with', 'match', 'select', 'from', 'set', 'values', 'true', 'false', 'null', 'my', 'our', 'local', 'print', 'list',
  'use', 'new', 'open', 'module', 'type', 'fun', 'yield', 'mutable', 'rec', 'member', 'data', 'newtype', 'class', 'instance', 'deriving', 'import', 'qualified', 'as', 'hiding', 'forall', 'infixl', 'infixr', 'sub', 'package', 'shift', 'scalar', 'defined', 'ref']);

function blockEnd(lines, i, how, defAt) {
  if (how === 'brace') {
    let depth = 0; let seen = false;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j].replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|#.*$/g, '')) {
        if (ch === '{') { depth++; seen = true; } else if (ch === '}') depth--;
      }
      if (seen && depth <= 0) return j;
      if (!seen && j > i + 2) return i;
    }
    return lines.length - 1;
  }
  if (how === 'next') {
    for (let j = i + 1; j < lines.length; j++) if (defAt(j)) return Math.max(i, lastNonBlank(lines, i, j - 1));
    return lastNonBlank(lines, i, lines.length - 1);
  }
  const indent = lines[i].match(/^\s*/)[0].length;
  let end = i;
  for (let j = i + 1; j < lines.length; j++) {
    const t = lines[j];
    if (!t.trim()) continue;
    const ind = t.match(/^\s*/)[0].length;
    if (how === 'indent0' ? (ind === 0 && !t.startsWith(lines[i].split(/[\s:]/)[0] + ' ')) : ind <= indent) break;
    end = j;
  }
  return end;
}

function lastNonBlank(lines, from, to) {
  for (let j = to; j > from; j--) if (lines[j].trim() && !/^\s*(GO|--.*)\s*$/i.test(lines[j])) return j;
  return from;
}

function textExtract(src, spec) {
  const lines = src.split('\n');
  const symbols = [];
  const match = (j) => { for (const d of spec.defs) { const m = d.re.exec(lines[j]); if (m) return [d, m]; } return null; };
  const seen = new Set();
  for (let i = 0; i < lines.length; i++) {
    const hit = match(i);
    if (!hit) continue;
    const [d, m] = hit;
    const name = d.name ? d.name(m) : m[1];
    if (!name || !/^[\w$.:<>'-]+$/.test(name)) continue;
    // Haskell: signature and equations of one function are one symbol
    if (spec.end === 'indent0' && seen.has(name)) continue;
    seen.add(name);
    let end = blockEnd(lines, i, spec.end, (j) => !!match(j));
    if (spec.end === 'indent0') {
      for (let j = end + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (lines[j].startsWith(name + ' ') || lines[j].startsWith(name + '\t')) end = blockEnd(lines, j, 'indent0', () => false);
        else break;
      }
    }
    const body = lines.slice(i, end + 1).join('\n');
    const calls = [];
    if (spec.calls) {
      spec.calls.lastIndex = 0;
      let c;
      while ((c = spec.calls.exec(body)) && calls.length < 200) {
        const n = c[1].replace(/["\[\]]/g, '').split('.').pop();
        if (n && n.length >= 3 && n !== name && !CALL_STOP.has(n.toLowerCase()) && /^[A-Za-z_][\w'-]*$/.test(n) && !calls.includes(n)) calls.push(n);
      }
    }
    const kind = typeof d.kind === 'function' ? d.kind(m) : d.kind;
    symbols.push({ name, kind, start: i + 1, end: end + 1, signature: lines[i].trim().slice(0, 300), parent: d.parent ? d.parent(m) : null, calls });
  }
  return { symbols, imports: [] };
}

/** YAML: GitHub Actions jobs, Kubernetes objects (kind/name), else top-level keys. */
function yamlExtract(src) {
  const lines = src.split('\n');
  const symbols = [];
  const isWorkflow = lines.some((l) => /^jobs:\s*$/.test(l)) && lines.some((l) => /^on:|^"on":|^true:/.test(l));
  if (isWorkflow) {
    const j0 = lines.findIndex((l) => /^jobs:\s*$/.test(l));
    let ind = -1;
    for (let i = j0 + 1; i < lines.length; i++) {
      const t = lines[i];
      if (!t.trim() || /^\s*#/.test(t)) continue;
      const cur = t.match(/^\s*/)[0].length;
      if (cur === 0) break;
      if (ind < 0) ind = cur;
      const m = cur === ind && /^\s*([\w-]+):\s*$/.exec(t);
      if (!m) continue;
      let end = i;
      for (let k = i + 1; k < lines.length; k++) { const u = lines[k]; if (!u.trim()) continue; if (u.match(/^\s*/)[0].length <= ind) break; end = k; }
      const body = lines.slice(i, end + 1).join('\n');
      const calls = [...body.matchAll(/^\s*(?:-\s+)?uses:\s*['"]?([^'"\s@#]+)/gm)].map((x) => x[1].split('/').pop()).concat([...body.matchAll(/needs:\s*\[?([\w\s,-]+)\]?/g)].flatMap((x) => x[1].split(',').map((s) => s.trim()).filter(Boolean)));
      symbols.push({ name: m[1], kind: 'function', start: i + 1, end: end + 1, signature: `job ${m[1]}`, parent: null, calls: [...new Set(calls)].filter((c) => /^[\w-]+$/.test(c)) });
    }
    return { symbols, imports: [] };
  }
  // documents separated by ---
  let start = 0;
  const docs = [];
  for (let i = 0; i <= lines.length; i++) {
    if (i === lines.length || /^---/.test(lines[i])) { if (i > start) docs.push([start, i - 1]); start = i + 1; }
  }
  for (const [s, e] of docs) {
    const doc = lines.slice(s, e + 1);
    const kind = doc.map((l) => /^kind:\s*([\w-]+)/.exec(l)).find(Boolean);
    const mi = doc.findIndex((l) => /^metadata:\s*$/.test(l));
    const name = mi >= 0 ? doc.slice(mi + 1).map((l) => /^\s+name:\s*['"]?([\w.-]+)/.exec(l)).find(Boolean) : null;
    if (kind && name) {
      const calls = [...new Set(doc.join('\n').match(/(?<=\b(?:configMapRef|secretRef|configMap|secret|serviceAccountName|claimName|secretName)\b[\s\S]{0,40}?name:\s*)[\w.-]+/g) || [])];
      symbols.push({ name: name[1], kind: 'type', start: s + 1, end: lastNonBlank(lines, s, e) + 1, signature: `${kind[1]} ${name[1]}`, parent: null, calls });
      continue;
    }
    for (let i = s; i <= e; i++) {
      const m = /^([A-Za-z_][\w.-]*):/.exec(lines[i]);
      if (!m) continue;
      let end = i;
      for (let k = i + 1; k <= e; k++) { const u = lines[k]; if (!u.trim() || /^\s*#/.test(u)) continue; if (!/^\s/.test(u) && !/^-/.test(u)) break; end = k; }
      symbols.push({ name: m[1], kind: 'type', start: i + 1, end: end + 1, signature: lines[i].trim().slice(0, 300), parent: null, calls: [] });
    }
  }
  return { symbols, imports: [] };
}

/** Indentation/brace heuristic for languages without a grammar. */
function fallbackExtract(src) {
  const lines = src.split('\n');
  const symbols = [];
  const re = /^\s*(?:export\s+)?(?:public|private|protected|static|async|def|func|function|fn|sub|class|module)\b[^=;]*?\b([A-Za-z_]\w*)\s*[(<{:]/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const indent = lines[i].match(/^\s*/)[0].length;
    let end = i;
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j];
      if (!t.trim()) continue;
      if (t.match(/^\s*/)[0].length <= indent && !/^\s*[)}\]]/.test(t)) break;
      end = j;
    }
    symbols.push({ name: m[1], kind: /class|module/.test(lines[i]) ? 'type' : 'function', start: i + 1, end: end + 1, signature: lines[i].trim().slice(0, 300), parent: null, calls: [] });
  }
  return { symbols, imports: [] };
}

/** Content-addressed cache wrapper: key = git blob id (or a hash of the content). */
export class SymbolCache {
  constructor(dir) {
    this.dir = dir;
    this.mem = new Map();
    this.hits = 0; this.misses = 0;
    if (dir) fs.mkdirSync(dir, { recursive: true });
  }
  async get(key, src, lang) {
    const k = `${key}-${lang || 'none'}`;
    if (this.mem.has(k)) { this.hits++; return this.mem.get(k); }
    const file = this.dir && key ? path.join(this.dir, `${k}.json`) : null;
    if (file && fs.existsSync(file)) {
      try {
        const v = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (v.v === CACHE_VERSION) { this.mem.set(k, v); this.hits++; return v; }
      } catch { /* re-parse */ }
    }
    this.misses++;
    const v = { v: CACHE_VERSION, ...(await extract(src, lang)) };
    this.mem.set(k, v);
    if (file) { try { fs.writeFileSync(file, JSON.stringify(v)); } catch { /* cache is best effort */ } }
    return v;
  }
}

/** Innermost symbol containing a line. */
export function enclosing(symbols, line, { kinds } = {}) {
  let best = null;
  for (const s of symbols) {
    if (s.start <= line && line <= s.end && (!kinds || kinds.includes(s.kind))) {
      if (!best || (s.end - s.start) <= (best.end - best.start)) best = s;
    }
  }
  return best;
}
