// Graph analysis of a change: which symbols changed and how (the old
// signature-vs-body delta), who depends on them (blast radius), which tests
// and routes sit in that radius, and graph facts that can be checked without
// a model (imports of names that do not exist, references to removed symbols).
import path from 'node:path';
import { langOf, isTest, isCode, isGenerated } from '../source/lang.js';
import { coChange } from '../source/git.js';
import { calledNames } from './context.js';
import { RESOLUTION } from './resolution.js';

const COMMON = new Set(['get', 'set', 'run', 'main', 'init', 'call', 'apply', 'test', 'setup', 'update', 'create', 'delete', 'list', 'value', 'data', 'name', 'type', 'id', 'key', 'self', 'this', 'new', 'render', 'handle', 'process', 'execute', 'build', 'load', 'save', 'close', 'open', 'start', 'stop', 'toString', 'equals', 'hashCode', '__init__', 'constructor', 'index', 'default', 'config', 'options', 'props', 'state', 'error', 'result', 'response', 'request', 'string', 'number', 'object', 'map', 'filter', 'reduce', 'push', 'format', 'parse', 'validate', 'check']);
const KEYWORDS = new Set(['import', 'func', 'function', 'return', 'class', 'def', 'async', 'await', 'public', 'private', 'static', 'final', 'const', 'var', 'let', 'None', 'null', 'true', 'false', 'This', 'Copyright', 'Licensed', 'License', 'Apache', 'Version', 'Override']);

export async function analyzeChange(repo, files, { maxCallersPerSymbol = 8, maxSymbols = 40 } = {}) {
  const changed = [];
  for (const f of files) {
    if (f.binary || isGenerated(f.path) || !isCode(f.path)) continue;
    const headSyms = f.status === 'deleted' ? [] : (await repo.symbols(f.path, 'head')).symbols;
    const baseSyms = f.status === 'added' ? [] : (await repo.symbols(f.oldPath || f.path, 'base')).symbols;
    const touchedHead = new Map();
    const touchedBase = new Map();
    for (const h of f.hunks) for (const l of h.lines) {
      if (l.type === '+') { const s = innermost(headSyms, l.newLine); if (s) touchedHead.set(key(s), s); }
      if (l.type === '-') { const s = innermost(baseSyms, l.oldLine); if (s) touchedBase.set(key(s), s); }
    }
    const baseByName = new Map(baseSyms.map((s) => [key(s), s]));
    const headByName = new Map(headSyms.map((s) => [key(s), s]));
    for (const [k, s] of touchedHead) {
      const old = baseByName.get(k);
      let change = 'added';
      if (old) change = norm(old.signature) !== norm(s.signature) ? 'signature' : 'body';
      changed.push({ file: f.path, name: s.name, parent: s.parent, kind: s.kind, start: s.start, end: s.end, signature: s.signature, oldSignature: old ? old.signature : null, change, calls: s.calls, oldStart: old?.start, oldEnd: old?.end });
    }
    for (const [k, s] of touchedBase) {
      if (touchedHead.has(k)) continue;
      if (headByName.has(k)) {
        const h = headByName.get(k);
        changed.push({ file: f.path, name: s.name, parent: s.parent, kind: s.kind, start: h.start, end: h.end, signature: h.signature, oldSignature: s.signature, change: norm(s.signature) !== norm(h.signature) ? 'signature' : 'body', calls: h.calls, oldStart: s.start, oldEnd: s.end });
      } else {
        changed.push({ file: f.oldPath || f.path, name: s.name, parent: s.parent, kind: s.kind, start: null, end: null, signature: null, oldSignature: s.signature, change: 'removed', calls: [], oldStart: s.start, oldEnd: s.end });
      }
    }
  }
  // Collapse class-level entries when a method inside is what changed.
  const changedSymbols = dedupeNested(changed).slice(0, 400);

  // one batched reference search per language for every name we will ask about
  const byLang = new Map();
  const want = (lang, n) => { if (!lang) return; if (!byLang.has(lang)) byLang.set(lang, new Set()); byLang.get(lang).add(n); };
  for (const s of changedSymbols) want(langOf(s.file), s.name);
  for (const f of files) {
    if (!isCode(f.path) || f.status === 'deleted') continue;
    for (const n of calledNames(f).slice(0, 14)) if (usefulName(n) && !KEYWORDS.has(n)) want(langOf(f.path), n);
    want(langOf(f.path), path.basename(f.path).replace(/\.[^.]+$/, ''));
  }
  await Promise.all([...byLang.entries()].map(([lang, names]) => repo.prefetch([...names], lang)));

  // ---- blast radius: callers of changed symbols, transitive for interface changes
  const callers = [];
  const facts = [];
  const prFiles = new Set(files.map((f) => f.path));
  const ranked = [...changedSymbols].sort((a, b) => rank(b) - rank(a)).slice(0, maxSymbols);
  for (const s of ranked) {
    if (s.change === 'added' || !usefulName(s.name)) continue;
    const lang = langOf(s.file);
    const hits = repo.refs(s.name, lang).filter((h) => !(h.file === s.file && s.start && h.line >= s.start && h.line <= s.end));
    if (hits.length > 250) continue;
    const seen = new Set();
    for (const h of hits) {
      if (callers.filter((c) => c.symbol === s.name).length >= maxCallersPerSymbol) break;
      if (isDefinitionLine(h.text, s.name)) continue;
      const enc = await repo.enclosing(h.file, h.line, 'head');
      const id = `${h.file}:${enc ? enc.name : h.line}`;
      if (seen.has(id)) continue;
      seen.add(id);
      callers.push({ resolution: RESOLUTION.lexical, symbol: s.name, symbolFile: s.file, change: s.change, file: h.file, line: h.line, text: h.text.trim().slice(0, 200), caller: enc ? enc.name : null, callerStart: enc?.start, callerEnd: enc?.end, inPr: prFiles.has(h.file), test: isTest(h.file) });
    }
    if (s.change === 'removed') {
      const live = hits.filter((h) => !isDefinitionLine(h.text, s.name) && !h.text.trim().startsWith('#') && !h.text.trim().startsWith('//'));
      if (live.length && !(await repo.definitions(s.name, lang, { limit: 1 })).length) {
        facts.push({ kind: 'dangling-reference', resolution: RESOLUTION.checked, file: s.file, line: removalLine(files, s), elsewhere: live.slice(0, 3), symbol: s.name, detail: `\`${s.name}\` was removed from ${s.file} but is still referenced at ${live.slice(0, 3).map((h) => `${h.file}:${h.line}`).join(', ')} and is not defined anywhere else.` });
      }
    }
  }
  // second hop for signature changes and removals: who calls the callers
  const hop = new Map();
  for (const c of callers) if (c.caller) { const l = langOf(c.file); if (!hop.has(l)) hop.set(l, []); hop.get(l).push(c.caller); }
  await Promise.all([...hop.entries()].map(([l, n]) => repo.prefetch(n, l)));
  const secondHop = [];
  for (const c of callers.filter((c) => (c.change === 'signature' || c.change === 'removed') && c.caller && !c.test).slice(0, 6)) {
    if (!usefulName(c.caller)) continue;
    const hits = repo.refs(c.caller, langOf(c.file)).filter((h) => h.file !== c.file && !isDefinitionLine(h.text, c.caller)).slice(0, 3);
    for (const h of hits) secondHop.push({ resolution: RESOLUTION.lexical, symbol: c.caller, via: c.symbol, file: h.file, line: h.line, text: h.text.trim().slice(0, 160) });
  }

  // ---- imports that point at names that do not exist (checkable, no model needed)
  for (const f of files) {
    if (f.status === 'deleted' || !isCode(f.path)) continue;
    for (const h of f.hunks) for (const l of h.lines) {
      if (l.type !== '+') continue;
      const miss = await checkImport(repo, f.path, l.text);
      if (miss) facts.push({ kind: 'missing-import', resolution: RESOLUTION.checked, file: f.path, line: l.newLine, symbol: miss.name, detail: miss.detail });
    }
  }

  // ---- tests and co-change
  const cochange = coChange(repo.root, repo.head, [...prFiles]);
  const tests = new Set();
  for (const c of callers) if (c.test) tests.add(c.file);
  for (const cc of cochange) if (isTest(cc.with)) tests.add(cc.with);
  for (const f of files) if (isTest(f.path)) tests.add(f.path);
  for (const f of files) {
    const stem = path.basename(f.path).replace(/\.[^.]+$/, '');
    if (stem.length < 4) continue;
    for (const h of repo.refs(stem, langOf(f.path), { maxHits: 60 }).slice(0, 60)) if (isTest(h.file)) tests.add(h.file);
  }

  // ---- routes and entry points touched (direct or through a caller)
  const routes = [];
  const routeFiles = new Set([...files.filter((f) => f.status !== 'deleted').map((f) => f.path), ...callers.map((c) => c.file)]);
  for (const file of [...routeFiles].slice(0, 60)) {
    const src = repo.read(file, 'head');
    if (!src) continue;
    const lines = src.split('\n');
    for (let i = 0; i < lines.length && routes.length < 30; i++) {
      const r = routeOf(lines[i]);
      if (r) routes.push({ file, line: i + 1, route: r });
    }
  }

  const affectedFiles = [...new Set([...callers.map((c) => c.file), ...secondHop.map((c) => c.file)])].filter((f) => !prFiles.has(f));
  return { changedSymbols, callers, secondHop, facts, tests: [...tests].slice(0, 40), cochange, routes, affectedFiles };
}

function removalLine(files, s) {
  const f = files.find((x) => (x.oldPath || x.path) === s.file || x.path === s.file);
  if (!f) return 1;
  for (const h of f.hunks) {
    let lastNew = h.newStart;
    for (const l of h.lines) {
      if (l.newLine) lastNew = l.newLine;
      if (l.type === '-' && l.oldLine >= s.oldStart && l.oldLine <= s.oldEnd) return Math.max(1, lastNew);
    }
  }
  return 1;
}
function key(s) { return `${s.parent || ''}.${s.name}.${s.kind}`; }
function norm(sig) { return (sig || '').replace(/\s+/g, ''); }
function innermost(symbols, line) {
  let best = null;
  for (const s of symbols) if (s.start <= line && line <= s.end && (!best || s.end - s.start < best.end - best.start)) best = s;
  return best;
}
function dedupeNested(list) {
  const seen = new Set();
  return list.filter((s) => { const k = `${s.file}|${s.parent}|${s.name}|${s.change}`; if (seen.has(k)) return false; seen.add(k); return true; });
}
function rank(s) { return { removed: 4, signature: 3, body: 2, added: 1 }[s.change] + (s.kind === 'type' ? 0.5 : 0); }
function usefulName(n) { return n && n.length >= 4 && !COMMON.has(n) && !/^_+$/.test(n); }
function isDefinitionLine(text, name) {
  const t = text.trim();
  return new RegExp(`^(export\\s+)?(default\\s+)?(async\\s+)?(def|function|func|fn|class|interface|type|struct|enum|module|public|private|protected|static|const|let|var)\\b[^=(]*\\b${escapeRe(name)}\\b`).test(t)
    && !new RegExp(`=\\s*[^=]*\\b${escapeRe(name)}\\s*\\(`).test(t);
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function routeOf(line) {
  let m;
  if ((m = /@(?:app|router|bp|blueprint|api)\.(?:route|get|post|put|patch|delete)\(\s*['"]([^'"]+)/.exec(line))) return m[1];
  if ((m = /\b(?:router|app|r|mux|e|g|api)\.(?:get|post|put|patch|delete|Get|Post|Put|Patch|Delete|HandleFunc|Handle)\(\s*['"`]([^'"`]+)/.exec(line))) return m[1];
  if ((m = /@(?:Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*)?['"]([^'"]+)/.exec(line))) return m[1];
  if ((m = /@Path\(\s*['"]([^'"]+)/.exec(line))) return m[1];
  if ((m = /^\s*(?:get|post|put|patch|delete)\s+['"](\/[^'"]*)/.exec(line))) return m[1];
  if ((m = /\b(?:re_)?path\(\s*r?['"]([^'"]+)['"]\s*,/.exec(line))) return m[1];
  return null;
}

// ---------------------------------------------------------------------------
// Import checks. Only resolvable, in-repo modules are judged; anything
// external or dynamic is left alone, so these facts have no false alarms by
// construction other than re-exports we fail to follow (we follow one level).
async function checkImport(repo, file, text) {
  const lang = langOf(file);
  if (lang === 'python') {
    const m = /^\s*from\s+([\w.]+)\s+import\s+\(?([\w\s,]+?)\)?\s*(?:#.*)?$/.exec(text);
    if (!m || m[1].startsWith('.')) return null;
    const mod = resolvePy(repo, m[1]);
    if (!mod) return null;
    const src = repo.read(mod, 'head');
    if (!src) return null;
    for (const raw of m[2].split(',')) {
      const name = raw.trim().split(/\s+as\s+/)[0].trim();
      if (!name || name === '*') continue;
      if (resolvePy(repo, `${m[1]}.${name}`)) continue; // submodule
      if (!pyDefines(src, name)) return { name, detail: `\`${name}\` is imported from \`${m[1]}\` (${mod}), but that module does not define or import it.` };
    }
  }
  if (lang === 'javascript' || lang === 'typescript' || lang === 'tsx') {
    const m = /^\s*import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](\.{1,2}\/[^'"]+)['"]/.exec(text);
    if (!m) return null;
    const target = resolveJs(repo, file, m[2]);
    if (!target) return null;
    const src = repo.read(target, 'head');
    if (!src || /export\s*\*\s*from/.test(src)) return null;
    for (const raw of m[1].split(',')) {
      const name = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0].trim();
      if (!name) continue;
      const re = new RegExp(`export\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:const|let|var|function\\*?|class|interface|type|enum|abstract\\s+class)\\s+${escapeRe(name)}\\b|export\\s*\\{[^}]*\\b${escapeRe(name)}\\b[^}]*\\}`);
      if (!re.test(src)) return { name, detail: `\`${name}\` is imported from '${m[2]}' (${target}), which does not export it.` };
    }
  }
  return null;
}

function resolvePy(repo, dotted) {
  const p = dotted.replace(/\./g, '/');
  for (const prefix of ['', 'src/']) {
    for (const cand of [`${prefix}${p}.py`, `${prefix}${p}/__init__.py`]) if (repo.read(cand, 'head') != null) return cand;
  }
  return null;
}
function pyDefines(src, name) {
  const n = escapeRe(name);
  if (/__getattr__|globals\(\)\s*\[|\bexec\(/.test(src)) return true; // dynamic module, can't judge
  const flat = src.replace(/(from\s+\S+\s+import\s*)\(([^)]*)\)/g, (_, a, b) => a + b.replace(/\s+/g, ' '));
  return new RegExp(`^\\s*(?:async\\s+)?(?:def|class)\\s+${n}\\b|^\\s*${n}\\s*(?::[^=\\n]*)?=|^\\s*(?:for|with)\\b[^\\n]*\\b${n}\\b|^\\s*from\\s+\\S+\\s+import\\s+[^#\\n]*\\b${n}\\b|^\\s*import\\s+[^#\\n]*\\b${n}\\b|^\\s*${n}\\s*,[^\\n]*=`, 'm').test(flat);
}
function resolveJs(repo, from, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  for (const ext of ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js']) {
    if (repo.read(base + ext, 'head') != null) return base + ext;
  }
  return null;
}
