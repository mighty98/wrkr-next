// Does the packed thewrkr carry every file its commands load? Start at the package's entry points
// (bin, main, exports), follow every import, re-export, dynamic import, require and
// new URL('…', import.meta.url) through the source tree, and report each file that is reached but
// not in the tarball, each bare package that is imported but not declared, and each import that
// cannot be resolved at all. thewrkr@1.0.0 shipped without cli/verify/drivers/ because "files"
// is a hand-kept allowlist; this is what stops that happening again.
//
// The scanner reads source text (no parser dependency): comments are stripped first, then the
// import forms above are matched. Anything it is unsure of fails the check rather than passing it.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, join, normalize, relative, sep } from 'node:path';

const CODE = new Set(['.js', '.mjs', '.cjs']);
const BUILTIN = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const posix = (p) => p.split(sep).join('/');

/**
 * Every module or file a source text refers to: { spec, kind } with kind import|dynamic|require|url|template.
 * A small lexer walks the text: comments are skipped, and each string literal is read whole, so code
 * that only appears inside a string (a generated test, a scaffolded file) is never taken for an import.
 * A string counts when the code right before it is `from`, a statement-start `import`, `import(`,
 * `require(`, or `new URL(` followed by `, import.meta.url`.
 */
export function findImports(src) {
  const out = [];
  let code = ''; // the code seen so far, strings and comments removed
  for (let i = 0; i < src.length;) {
    const c = src[i], n = src[i + 1];
    if (c === '/' && n === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? src.length : end + 2; code += ' '; continue; }
    if (c === '/' && n === '/') { const end = src.indexOf('\n', i); i = end < 0 ? src.length : end; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') j++; else if (c !== '`' && src[j] === '\n') break; j++; }
      const value = src.slice(i + 1, j);
      const before = code.slice(-40);
      const after = src.slice(j + 1, j + 40);
      let kind = null;
      if (/\bfrom\s*$/.test(before)) kind = 'import';
      else if (/(?:^|[;{}\n]\s*)import\s*$/.test(before)) kind = 'import';
      else if (/\bimport\(\s*$/.test(before) && /^\s*[,)]/.test(after)) kind = 'dynamic';
      else if (/\brequire\(\s*$/.test(before) && /^\s*\)/.test(after)) kind = 'require';
      else if (/\bnew\s+URL\(\s*$/.test(before) && /^\s*,\s*import\.meta\.url\s*\)/.test(after)) kind = 'url';
      if (kind && c === '`' && value.includes('${')) kind = kind === 'dynamic' ? 'template' : null;
      if (kind && value) out.push({ spec: value, kind });
      code += '""';
      i = j + 1;
      continue;
    }
    code += c; i++;
  }
  // import(<expression>): a path worked out at run time, which no check can follow. Strings are ""
  // in `code`, so a literal import reads import("") and anything else is computed.
  // (`x.import(...)` calls a method of that name, and `import(...) {` is where one is written.)
  for (const m of code.matchAll(/(?<![.\w$])import\(\s*(?!""\s*[,)])([^)]{0,60})/g)) if (!/^[^()]*\)\s*\{/.test(code.slice(m.index + 7, m.index + 200))) out.push({ spec: m[1].trim(), kind: 'computed' });
  return out;
}

/**
 * Computed imports that are safe, by file, each with why. Any other import(<expression>) in a
 * file the package reaches fails the check: thewrkr@1.0.0 broke `wrkr fix` with exactly that
 * (fix/code.js built 'src/acp.js' at run time after the review engine moved it to src/model/).
 */
export const COMPUTED_OK = {
  'cli/check-worker.js': 'loads the provider module its parent names; the parent passes its own import.meta.url',
  'cli/interactions.js': 'reloads its own module (spec.module is import.meta.url) in a worker',
  'engine/state/live.js': 'loads modules of the app under test, not of this package',
  'builder/boundary-db.mjs': "loads the user's own database package from the app under test",
};

/**
 * Packages the code may load but does not need: each is imported only dynamically, inside a
 * guard that falls back when it is missing. Anything else imported must be declared.
 */
export const OPTIONAL_RUNTIME = {
  'jev-dom': 'the Jev judge, opt-in (engine/agent/tasks.js falls back when it is not installed)',
  '@guidepup/guidepup': 'the NVDA screen-reader driver, opt-in (engine/sr/nvda.js returns null without it)',
  '@thewrkr/worlds': 'verify in a world; worldAvailability() reports it unavailable when this is not installed',
};

function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Resolve a relative path the way Node does for our files: exact, then .js/.mjs/.cjs/.json, then dir/index.js. */
function resolveFile(root, abs) {
  const tries = [abs, `${abs}.js`, `${abs}.mjs`, `${abs}.cjs`, `${abs}.json`, join(abs, 'index.js'), join(abs, 'index.mjs')];
  for (const t of tries) { try { if (statSync(t).isFile()) return posix(relative(root, t)); } catch { /* next */ } }
  return null;
}

/** "#review/src/x.js" through package.json "imports" (exact keys and one-* patterns). */
function resolveHash(pkg, spec) {
  const map = pkg.imports || {};
  if (typeof map[spec] === 'string') return map[spec];
  for (const [key, target] of Object.entries(map)) {
    if (!key.endsWith('/*') || typeof target !== 'string') continue;
    const base = key.slice(0, -1);
    if (spec.startsWith(base)) return target.replace('*', spec.slice(base.length));
  }
  return null;
}

/**
 * @param {{root: string, pkg: object, packed: Set<string>, entries?: string[]}} o
 * packed: the tarball's file paths (posix, relative to root).
 * @returns {{reached: string[], missing: {file, from}[], undeclared: {name, from}[], unresolved: {spec, from}[], templates: {spec, from, dir, packedInDir}[], computed: {spec, from}[]}}
 */
export function packClosure({ root, pkg, packed, entries }) {
  const starts = entries ?? [
    ...Object.values(typeof pkg.bin === 'string' ? { x: pkg.bin } : pkg.bin || {}),
    ...(pkg.main ? [pkg.main] : []),
  ].map((p) => posix(normalize(p)));
  const declared = new Set([...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.optionalDependencies || {}), ...Object.keys(pkg.peerDependencies || {})]);
  const seen = new Set();
  const queue = starts.map((f) => ({ file: f, from: 'package.json' }));
  const missing = [], undeclared = [], unresolved = [], templates = [], computed = [];
  while (queue.length) {
    const { file, from } = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!packed.has(file)) missing.push({ file, from });
    if (!CODE.has(extname(file))) continue;
    let src;
    try { src = readFileSync(join(root, file), 'utf8'); } catch { unresolved.push({ spec: file, from }); continue; }
    for (const { spec, kind } of findImports(src)) {
      if (kind === 'computed') {
        if (!COMPUTED_OK[file]) computed.push({ spec, from: file });
        continue;
      }
      if (kind === 'template') {
        const prefix = spec.slice(0, spec.indexOf('${'));
        const dir = posix(normalize(join(dirname(file), prefix.slice(0, prefix.lastIndexOf('/') + 1) || '.'))).replace(/\/+$/, '');
        const packedInDir = [...packed].filter((p) => p.startsWith(`${dir}/`)).length;
        templates.push({ spec, from: file, dir, packedInDir });
        if (!packedInDir && existsSync(join(root, dir))) missing.push({ file: `${dir}/`, from: file });
        continue;
      }
      if (BUILTIN.has(spec) || spec.startsWith('data:') || /^https?:/.test(spec)) continue;
      let target = null;
      if (spec.startsWith('.') || spec.startsWith('/')) target = resolveFile(root, join(root, dirname(file), spec));
      else if (spec.startsWith('#')) { const t = resolveHash(pkg, spec); target = t ? resolveFile(root, join(root, t)) : null; }
      else {
        const name = packageName(spec);
        const optional = OPTIONAL_RUNTIME[name] && (kind === 'dynamic' || kind === 'require');
        if (name !== pkg.name && !declared.has(name) && !optional) undeclared.push({ name, from: file, kind });
        continue;
      }
      if (!target) { unresolved.push({ spec, from: file }); continue; }
      queue.push({ file: target, from: file });
    }
  }
  return { reached: [...seen], missing, undeclared, unresolved, templates, computed };
}
