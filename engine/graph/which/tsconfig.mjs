// TypeScript: does an address lead in a file to where the graph says? The settings that decide it are read here one by one, as its
// manual and its compiler name them. One that nobody here has heard of may decide it too: then the address is not decided.
import { posix } from 'node:path';
import { above, entry } from './settings.mjs';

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
 * name; `q.there`: there is a file at that place; `q.alone`: () => no other file has a name that begins like it and gives the
 * same; `q.ours`: the name is that of a package of the project; `read`: the graph has followed the option.
 */
export const DECIDES = {
  baseUrl: (v, q, read) => q.near || read, paths: (v, q, read) => q.near || read,   // (they are only asked for names)
  rootDirs: (v, q, read) => (q.near && q.there) || read,   // (the place itself comes first)
  moduleSuffixes: (v, q) => (Array.isArray(v) && v.every((x) => x === '')) || (q.there && q.alone()),   // (`.ios` needs a file that has it in its name)
  moduleResolution: (v) => /^(node|node10|node16|nodenext|bundler)$/i.test(v),
  noResolve: (v) => !v,
  // which entry of a package.json is taken: that it leads to one file only is looked at in npm.mjs
  resolvePackageJsonExports: (v, q) => q.near || q.ours || v === true, customConditions: (v, q) => q.near || q.ours || (Array.isArray(v) && !v.length),
  resolvePackageJsonImports: (v, q) => q.near || q.ours || v === true,
};
export const known = (name) => ELSE.has(name) || Object.hasOwn(DECIDES, name);
export const SETTINGS = /(^|\/)(ts|js)config[\w.-]*\.json$/;

export class Compiler {
  /** `text`: (path) => its text or null; `plain`: JSON with comments as JSON; `home`: (name) => the folder of the package of the project that goes by it. */
  constructor({ paths, text, fetch, plain, home }) {
    fetch(paths.filter((p) => SETTINGS.test(p)));
    Object.assign(this, { paths, text, plain, home, kept: new Map() });
    this.in = Map.groupBy(paths.filter((p) => SETTINGS.test(p)), (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''));
  }
  /** Why an address in this file may lead elsewhere, or null: by any of the settings in the nearest folder that has some. `q`: what is asked, as DECIDES has it, and `name`, the address. */
  doubt(path, q) {
    for (const dir of above(path)) if (this.in.has(dir)) {
      for (const p of this.in.get(dir)) {
        const all = this.options(p);
        for (const { name, ...o } of all.values()) if (o.far ? !this.any(all, q) : o.stop || !(Object.hasOwn(DECIDES, name) ? DECIDES[name](o.v, q, o.read) : ELSE.has(name))) return o.stop || o.at();
      }
      return null;
    }
    return null;
  }
  /**
   * Is the answer the same whatever settings that nobody can read here may say, those of a package from outside? A way to a file
   * that is there: yes, when no other file can be a version of it. A name: only where the project's own `paths` take the place of
   * theirs, and theirs is no `baseUrl` either, or there is nothing in the project that it could lead to.
   */
  any(all, q) {
    if (!q.there || !q.alone()) return false;
    return q.near || (all.has('paths') && (all.has('baseUrl') || (q.ours && !this.paths.some((p) => p.includes(`/${q.name}/`) || p.includes(`/${q.name}.`)))));
  }
  /** The options of a file with those it takes over: Map name -> { v, read, at }, or { stop } where they cannot be read. `read`: the graph has followed the file they stand in. */
  options(p, read = true, busy = []) {
    const key = `${read} ${p}`;
    if (busy.includes(p)) return new Map();
    if (!this.kept.has(key)) this.kept.set(key, this.#options(p, read && SETTINGS.test(p), [...busy, p]));
    return this.kept.get(key);
  }
  #options(p, read, busy) {
    const text = this.text(p), out = new Map(), closed = (what, words = [], far = false) => out.set(`${p} ${what}`, { stop: entry(p, text || '', words, what), far });
    let json = null;
    try { json = JSON.parse(this.plain(text)); } catch { /* said below */ }
    if (!json || typeof json !== 'object') { closed('it could not be read'); return out; }
    for (const x of [json.extends || []].flat()) {
      const near = /^\.\.?(\/|$)/.test(x), name = near ? null : /^(@[^/]+\/)?[^/]+/.exec(x)?.[0], home = near ? null : this.home(name);
      const at = near ? posix.join(posix.dirname(p), x) : home === null || home === undefined ? null : posix.join(home, x.slice(name.length + 1) || 'tsconfig.json'), to = at && [at, `${at}.json`].find((y) => this.text(y) !== null);
      if (!to) { closed(`${x} is not in the project, and what it says is not known`, ['extends'], !near); for (const k of ['paths', 'baseUrl']) out.delete(k); } else for (const [k, v] of this.options(to, read && near, busy)) out.set(k, v);
    }
    // (a tool can have options of its own beside those of the compiler, `ts-node`: they are not followed)
    for (const [tool, x] of [[null, json], ...Object.entries(json).filter(([, x]) => x?.compilerOptions)]) for (const [name, v] of Object.entries(x.compilerOptions || {})) out.set(tool ? `${name} of ${tool}` : name, { name, v, read: read && !tool, at: () => entry(p, text, [...(tool ? [tool] : []), 'compilerOptions', name]) });
    return out;
  }
}
