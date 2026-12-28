// TypeScript: does an address lead in a file to where the graph says? The settings that decide it are read here one by one, as its
// manual and its compiler name them. One that nobody here has heard of may decide it too: then the address is not decided.
import { posix } from 'node:path';
import { entry, object, under } from './settings.mjs';

/** Every option of TypeScript 5.9 that does not send an address to another file of the project (`optionDeclarations` of the compiler; compared in which.test.mjs). */
const ELSE = new Set(`help watch locale all version init project showConfig listFilesOnly preserveWatchOutput pretty noErrorTruncation listFiles explainFiles listEmittedFiles traceResolution diagnostics extendedDiagnostics generateCpuProfile generateTrace noCheck
  incremental composite tsBuildInfoFile disableSourceOfProjectReferenceRedirect disableSolutionSearching disableReferencedProjectLoad declaration declarationMap emitDeclarationOnly sourceMap inlineSourceMap noEmit outFile outDir removeComments importHelpers downlevelIteration sourceRoot mapRoot inlineSources emitBOM newLine
  stripInternal noEmitHelpers noEmitOnError preserveConstEnums declarationDir assumeChangesOnlyAffectDirectDependencies target lib jsx libReplacement experimentalDecorators emitDecoratorMetadata jsxFactory jsxFragmentFactory jsxImportSource reactNamespace noLib useDefineForClassFields moduleDetection module rootDir typeRoots types
  allowUmdGlobalAccess allowImportingTsExtensions rewriteRelativeImportExtensions noUncheckedSideEffectImports resolveJsonModule allowArbitraryExtensions allowJs checkJs maxNodeModuleJsDepth importsNotUsedAsValues out charset noImplicitUseStrict suppressExcessPropertyErrors suppressImplicitAnyIndexErrors noStrictGenericChecks
  preserveValueImports keyofStringsOnly isolatedModules verbatimModuleSyntax isolatedDeclarations erasableSyntaxOnly allowSyntheticDefaultImports esModuleInterop preserveSymlinks forceConsistentCasingInFileNames strict noImplicitAny strictNullChecks strictFunctionTypes strictBindCallApply strictPropertyInitialization
  strictBuiltinIteratorReturn noImplicitThis useUnknownInCatchVariables alwaysStrict noUnusedLocals noUnusedParameters exactOptionalPropertyTypes noImplicitReturns noFallthroughCasesInSwitch noUncheckedIndexedAccess noImplicitOverride noPropertyAccessFromIndexSignature allowUnusedLabels allowUnreachableCode
  skipDefaultLibCheck skipLibCheck disableSizeLimit plugins ignoreDeprecations`.split(/\s+/));
/**
 * Those that do, and whether this one leaves the answer to an address alone: by its value where that is understood, and else by
 * what the option can do at all (which.test.mjs asks TypeScript itself). `q.near`: the address is a way to a file (`./pay`), and no
 * name; `q.at`: the file that was found for it; `q.alone`: (far) => no other file has a name that begins like it and gives the same (`far`: a test is none, which nobody but its runner loads);
 * `q.ours`: the name is that of a package of the project; `same`: () => what these settings lead to is that file, or none.
 */
export const DECIDES = {
  baseUrl: (v, q, same) => q.near || same(), paths: (v, q, same) => q.near || same(),   // (they are only asked for names)
  rootDirs: (v, q, same) => !q.near || !!q.at || same(),   // (the place itself comes first)
  moduleSuffixes: (v, q) => (Array.isArray(v) && v.every((x) => x === '')) || (!!q.at && q.alone()),   // (`.ios` needs a file that has it in its name)
  moduleResolution: (v) => /^(node|node10|node16|nodenext|bundler)$/i.test(v),
  noResolve: (v) => !v,
  // which entry of a package.json is taken: that it leads to one file only is looked at in npm.mjs
  resolvePackageJsonExports: (v, q) => q.near || q.ours || v === true, customConditions: (v, q) => q.near || q.ours || (Array.isArray(v) && !v.length),
  resolvePackageJsonImports: (v, q) => q.near || q.ours || v === true,
};
export const known = (name) => ELSE.has(name) || Object.hasOwn(DECIDES, name);
const SETTINGS = /(^|\/)(ts|js)config[\w.-]*\.json$/;
const join = (dir, to) => posix.join(dir, to).replace(/(?<=.)\/$/, '');

export class Compiler {
  /** `text`: (path) => its text or null; `home`: (name) => the folder of the package of the project that goes by it; `says`: the files that write `compilerOptions`, whatever they are called. */
  constructor({ paths, text, home, says = [] }) {
    Object.assign(this, { paths, text, home, kept: new Map(), taken: new Map() });
    this.all = [...new Set([...paths.filter((p) => SETTINGS.test(p)), ...says.filter((p) => /\.jsonc?$/.test(p) && object(text(p) || '')?.compilerOptions)])].map((p) => ({ p, dir: posix.dirname(p) })).sort((a, b) => b.dir.length - a.dir.length);
  }
  /** Which settings hold for a file: those of a folder around it, and those that say themselves that they take in files of another folder. */
  * of(path) { for (const { p, dir } of this.all) if (under(dir, path) || this.takes(p).some((d) => under(d, path))) yield p; }
  /** Does one of the settings files of the project list this file (TypeScript's manual: "files", "include", "exclude")? One that is not listed is only looked at where another file takes it in. */
  lists(path) {
    return this.all.some(({ p }) => {
      const files = this.said(p, 'files'), include = this.said(p, 'include') || (files ? null : { dir: posix.dirname(p), l: ['**/*'] }), exclude = this.said(p, 'exclude'), of = (x, out) => !!x && x.l.some((g) => listed(join(x.dir, g.replace(/^\$\{configDir\}\/?/, './')), path, out));
      return !!files?.l.some((x) => join(files.dir, x) === path) || (of(include, false) && !of(exclude, true));
    });
  }
  /** One of these lists, of the settings file itself or of the one it takes over: { dir, l }, from the folder of the file that says it. */
  said(p, key, busy = []) {
    const j = busy.includes(p) ? null : object(this.text(p) || '');
    if (Array.isArray(j?.[key])) return { dir: posix.dirname(p), l: j[key].filter((x) => typeof x === 'string') };
    return j ? this.above(p, j).map(({ to }) => (to ? this.said(to, key, [...busy, p]) : null)).filter(Boolean).at(-1) || null : null;
  }
  /** The folders that a settings file names in "include" and "files", or that the one it takes over does. */
  takes(p) { if (!this.taken.has(p)) this.taken.set(p, this.#takes(p, [])); return this.taken.get(p); }
  #takes(p, busy) {
    const j = busy.includes(p) ? null : object(this.text(p) || ''), l = j && [...[j.include || []].flat(), ...[j.files || []].flat()].filter((x) => typeof x === 'string');
    if (l?.length) return l.map((x) => join(posix.dirname(p), x.replace(/^\$\{configDir\}\/?/, '').replace(/[^/]*[*?].*$|[^/]+\.\w+$/, '') || '.'));
    return j ? this.above(p, j).flatMap(({ to }) => (to ? this.#takes(to, [...busy, p]) : [])) : [];
  }
  /** What a settings file takes over (`extends`): [{ x, near, to }], `to` null for what is not in the project. */
  above(p, json) {
    return [json.extends || []].flat().filter((x) => typeof x === 'string').map((x) => {
      const near = /^\.\.?(\/|$)/.test(x), name = near ? null : /^(@[^/]+\/)?[^/]+/.exec(x)?.[0], home = near ? null : this.home(name);
      const at = near ? posix.join(posix.dirname(p), x) : typeof home === 'string' ? posix.join(home, x.slice(name.length + 1) || 'tsconfig.json') : null;
      return { x, near, to: (at && [at, `${at}.json`].find((y) => this.text(y) !== null)) || null };
    });
  }
  /** Why an address in this file may lead elsewhere, or null: by any of the settings that hold for it. `q`: what is asked, as DECIDES has it, `name` the address and `file` what a path means in the project. */
  doubt(path, q) {
    for (const p of this.of(path)) {
      const all = this.options(p), same = () => { const to = this.leads(all, path, q); return !to || to === q.at; };
      for (const { name, ...o } of all.values()) if (o.far ? !q.at || !q.alone(true) : o.stop || !(Object.hasOwn(DECIDES, name) ? DECIDES[name](o.v, q, same) : ELSE.has(name))) return o.stop || o.at();
    }
    return null;
  }
  /** The file that an address leads to by these options alone; null when by them it leads to none of the project. */
  leads(all, path, { name, near, file }) {
    if (near) { const roots = this.roots(all); return roots ? laidOver(join(posix.dirname(path), name), roots).map(file).find(Boolean) || null : null; }
    for (const { k, to } of this.names(all)) { const mid = fits(k, name); for (const t of mid === null ? [] : to) { const got = file(t.replace('*', mid)); if (got) return got; } }
    return null;
  }
  /** What names mean by these options: [{ k, to, loose }], `loose` for all names that are asked for in one folder. The longest pattern comes first. */
  names(all) {
    const base = all.get('baseUrl'), paths = all.get('paths'), root = typeof base?.v === 'string' ? join(base.dir, base.v) : null;
    return [...Object.entries(paths?.v || {}).filter(([, v]) => Array.isArray(v)).map(([k, v]) => ({ k, to: v.map((x) => join(root ?? paths.dir, x)) })).sort((a, b) => b.k.length - a.k.length), ...(root === null ? [] : [{ k: '*', to: [join(root, '*')], loose: true }])];
  }
  /** The folders that are laid over each other by these options; null when none are. */
  roots(all) { const x = all.get('rootDirs'); return Array.isArray(x?.v) ? x.v.map((d) => join(x.dir, d)) : null; }
  /** (`far`: settings of a package from outside. They stop only what is not found, or what has another file beside it that can be a version of it.)
   * The options of a file with those it takes over: Map name -> { v, dir, at }, `dir` the folder of the file that says it, or { stop } where they cannot be read. */
  options(p, busy = []) {
    if (busy.includes(p)) return new Map();
    if (!this.kept.has(p)) this.kept.set(p, this.#options(p, [...busy, p]));
    return this.kept.get(p);
  }
  #options(p, busy) {
    const text = this.text(p) || '', out = new Map(), json = object(text), closed = (what, words = [], far = false) => out.set(`${p} ${what}`, { stop: entry(p, text, words, what), far });
    if (!json) { closed('it could not be read'); return out; }
    for (const { x, near, to } of this.above(p, json)) {
      if (to) for (const [k, v] of this.options(to, busy)) out.set(k, v); else { closed(`${x} is not in the project, and what it says is not known`, ['extends'], !near); for (const k of ['paths', 'baseUrl']) out.delete(k); }
    }
    // (a tool can have options of its own beside those of the compiler, `ts-node`: they are not followed)
    for (const [tool, x] of [[null, json], ...Object.entries(json).filter(([, x]) => x?.compilerOptions)]) for (const [name, v] of Object.entries(x.compilerOptions || {})) if (tool && Object.hasOwn(DECIDES, name)) closed(`what ${tool} does with "${name}" is not worked out here`, [tool, 'compilerOptions', name]); else out.set(name, { name, v, dir: posix.dirname(p), at: () => entry(p, text, [...(tool ? [tool] : []), 'compilerOptions', name], Object.hasOwn(DECIDES, name) ? `by "${name}" the address can lead to another file` : null) });
    return out;
  }
}
/** Does such an entry mean this file: `src` and all in it, `src/*.ts`, `**\/*.test.ts`? `out`: one that leaves out takes a folder that fits with all in it. */
const listed = (g, path, out) => under(g, path) || new RegExp(`^${g.split('/').map((x) => (x === '**' ? '(?:[^/]+/)*' : `${x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')}/`)).join('')}${out ? '' : '$'}`).test(`${path}/`);
/** What stands for the star of a pattern in a name, '' for a pattern without one; null when it does not fit. */
export function fits(k, name) {
  const star = k.indexOf('*'), head = star < 0 ? k : k.slice(0, star), tail = star < 0 ? '' : k.slice(star + 1);
  return star < 0 ? (name === k ? '' : null) : name.length >= head.length + tail.length && name.startsWith(head) && name.endsWith(tail) ? name.slice(head.length, name.length - tail.length) : null;
}
/** The addresses that `./pay` can mean in a file when folders are laid over each other (`rootDirs`, TypeScript's manual): its own first. */
export function laidOver(at, roots) {
  const inside = roots.filter((d) => under(d, at)).sort((a, b) => b.length - a.length)[0];
  return inside === undefined ? [at] : [at, ...roots.filter((d) => d !== inside).map((d) => posix.join(d, inside === '.' ? at : at.slice(inside.length + 1)))];
}
