// JavaScript and TypeScript: whether a name like `@shop/pay` means the package of the project that goes by it, for the file that
// takes it in. It does where the package manager puts a link to that folder; else the name leads to a version from elsewhere.
import { posix } from 'node:path';
import YAML from 'yaml';
import { toRegExp } from '../tests.mjs';
import { entry, texts } from './settings.mjs';

const above = (dir, path) => dir === '.' || path === dir || path.startsWith(`${dir}/`);
const depth = (dir) => (dir === '.' ? 0 : dir.split('/').length);
const number = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v || '')?.slice(1).map(Number);

/** Does this version satisfy what is asked for? As npm's manual says it ("semver", ranges); null for a form that is not among these. */
export function satisfies(version, asked) {
  if (/^(\*|x|)$/.test(asked.trim()) || (/^\d/.test(version || '') && asked.trim() === version)) return true;   // (`10.3.0-pre` too)
  const [, how, rest] = /^\s*(\^|~|>=|=|v)?\s*(.*?)\s*$/.exec(asked), want = number(rest), have = number(version);
  if (!want || !have) return null;
  const same = (n) => want.slice(0, n).every((x, i) => x === have[i]), least = have[0] - want[0] || have[1] - want[1] || have[2] - want[2];
  if (how === '>=') return least >= 0;
  if (how === '~') return same(2) && least >= 0;
  if (how === '^') return same(want[0] ? 1 : want[1] ? 2 : 3) && least >= 0;
  return same(3);
}

const NEEDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
/** Entries of a package.json that lead to its files, all of them followed here. */
const LEADS = ['source', 'types', 'typings', 'module', 'browser', 'main', 'exports'];
/**
 * Entries that send no name anywhere: those of npm's manual ("package.json"), and those by which a tool finds the files it
 * works on (sideEffects: webpack; the others go by the name of the tool). Any other one that names a file or a package may.
 */
const ELSE = new Set([...NEEDS, 'workspaces', ...`$schema name version description keywords homepage bugs license author contributors maintainers funding files type bin man directories repository scripts config peerDependenciesMeta bundleDependencies bundledDependencies engines os cpu libc devEngines private publishConfig packageManager
  sideEffects jest eslintConfig eslintIgnore prettier browserslist lint-staged husky nyc c8 mocha ava volta`.split(/\s+/)]);
/** What yarn's manual lists in .yarnrc.yml and what has to do with where packages are loaded from, where they are put and what is printed; never with which one is taken. */
const YARN = new Set(`cacheFolder cacheMigrationMode checksumBehavior compressionLevel deferredVersionFolder enableColors enableGlobalCache enableHardenedMode enableHyperlinks enableImmutableCache enableImmutableInstalls enableInlineBuilds enableInlineHunks enableMessageNames enableMirror enableNetwork enableOfflineMode enableProgressBars
  enableScripts enableStrictSsl enableTelemetry enableTimers globalFolder httpProxy httpRetry httpTimeout httpsCaFilePath httpsProxy immutablePatterns initFields initScope installStatePath logFilters networkConcurrency networkSettings nmHoistingLimits nmMode nmSelfReferences nodeLinker npmAlwaysAuth npmAuditRegistry npmAuthIdent npmAuthToken
  npmPublishAccess npmPublishRegistry npmRegistries npmRegistryServer npmScopes patchFolder pnpEnableEsmLoader pnpFallbackMode pnpIgnorePatterns pnpMode pnpShebang preferInteractive preferReuse preferTruncatedLines progressBarStyle rcFilename supportedArchitectures telemetryInterval telemetryUserId tsEnableAutoTypes virtualFolder
  winLinkType yarnPath`.split(/\s+/));

export class Npm {
  /** `text`: (path) => its text or null. `code`: (path) => the file of the project that this address means, or whether it is a folder of code; null else. */
  constructor({ paths, text, fetch, plain, code }) {
    fetch(paths.filter((p) => /(^|\/)(package\.json|pnpm-workspace\.yaml|\.yarnrc\.yml)$/.test(p)));
    Object.assign(this, { text, code, manifests: new Map(), said: new Map() });
    const list = (l) => (Array.isArray(l) ? l.filter((x) => typeof x === 'string') : []), all = (name) => paths.filter((p) => posix.basename(p) === name);
    for (const p of all('package.json')) try { const json = JSON.parse(plain(text(p))); if (json && typeof json === 'object') this.manifests.set(posix.dirname(p), json); } catch { /* not a manifest */ }
    this.pnpm = new Map(all('pnpm-workspace.yaml').map((p) => [posix.dirname(p), this.yaml(p)]));
    this.spaces = [...[...this.manifests].map(([dir, json]) => ({ dir, pnpm: false, members: list(json.workspaces?.packages || json.workspaces) })), ...[...this.pnpm].map(([dir, y]) => ({ dir, pnpm: true, members: list(y?.packages) }))]
      .filter((s) => s.members.length).map((s) => ({ ...s, members: s.members.map((g) => ({ not: g[0] === '!', is: toRegExp(g.replace(/^!?(\.\/)?/, '').replace(/\/$/, '')) })) }))
      .sort((a, b) => depth(b.dir) - depth(a.dir) || b.pnpm - a.pnpm);   // (pnpm reads its own file and nothing else)
  }
  yaml(p) { const text = this.text(p); if (text === null) return null; try { return YAML.parse(text) || {}; } catch { return null; } }
  /** The folder of the package of the project that goes by a name; null when none does. */
  home(name) { for (const [dir, j] of this.manifests) if (j.name === name) return dir; return null; }
  /** Is a folder a member of a workspace? The last line that names it says so. */
  holds(space, dir) { return dir === space.dir || (above(space.dir, dir) && !(space.members.findLast((m) => m.is.test(space.dir === '.' ? dir : dir.slice(space.dir.length + 1)))?.not ?? true)); }

  /** Why `name` may not lead from the file `path` to the file `to` of the package in the folder `dir`; null when it does. */
  doubt(name, dir, path, to) { return this.link(name, dir, path) || this.strange(dir, to); }
  link(name, dir, path) {
    const at = (d, words, what) => entry(posix.join(d, 'package.json'), this.text(posix.join(d, 'package.json')) || '', words, what);
    const homes = [...this.manifests.keys()].filter((d) => above(d, path)).sort((a, b) => depth(b) - depth(a)), own = homes.find((d) => this.manifests.get(d).name === name), json = this.manifests.get(dir) || {};
    // a package that takes itself in by its name; without "exports" it only finds itself by a link, like everybody else
    if (own === dir && json.exports) return null;
    // an entry that nobody here has heard of, or one that names other versions, and that speaks of this package
    const is = new RegExp(`(?<![\\w.-])${name.replace(/[^\w]/g, '\\$&')}(?![\\w-])`), speaks = (v) => texts(v).some((t) => is.test(t));
    for (const d of homes) for (const [k, v] of Object.entries(this.manifests.get(d))) if (!ELSE.has(k) && !LEADS.includes(k) && !(k === 'resolutions' && /^workspace:/.test(v?.[name])) && speaks({ [k]: v })) return at(d, [k], `"${k}" speaks of ${name}, and can send it elsewhere`);
    for (const [d, y] of this.pnpm) if (above(d, path)) { const p = posix.join(d, 'pnpm-workspace.yaml'), k = Object.keys(y || {}).find((x) => x !== 'packages' && speaks(y[x])); if (!y) return { path: p, line: 0, what: 'it could not be read' }; if (k) return entry(p, this.text(p), [k], `"${k}" speaks of ${name}, and can send it elsewhere`); }
    const space = this.spaces.find((s) => homes.some((d) => this.holds(s, d))), said = homes.map((d) => ({ d, v: this.#asks(d, name) })).find((x) => x.v !== undefined), [, kind, where] = /^(link|file|portal|workspace|npm):(.*)$/.exec(said?.v ?? '') || [];
    if (kind && kind !== 'npm' && /^\.{1,2}(\/|$)/.test(where)) return posix.join(said.d, where).replace(/(?<=.)\/$/, '') === dir ? null : at(said.d, [name], `${name} is in another folder`);
    if (!space || !this.holds(space, dir)) return `nothing links ${name} to ${dir}`;
    if (kind === 'workspace') return null;
    if (kind) return at(said.d, [name], `${name} is ${said.v} here`);
    if (space.pnpm) return said ? at(said.d, [name], `whether pnpm links ${name} to ${dir} hangs on its settings`) : `${name} is not asked for in a package.json`;
    if (said && satisfies(json.version, said.v) !== true) return at(said.d, [name], `${name} ${said.v} is asked for, and the one in ${dir} is ${json.version || 'without a version'}`);
    return this.yarn(space.dir);
  }
  #asks(dir, name) { const j = this.manifests.get(dir); for (const k of NEEDS) if (typeof j[k]?.[name] === 'string') return j[k][name]; return undefined; }
  /** An entry of yarn's own settings that can keep it from taking the package of the project, or null. */
  yarn(dir) {
    const p = posix.join(dir, '.yarnrc.yml');
    if (this.text(p) === null) return null;
    const y = this.yaml(p), k = Object.keys(y || {}).find((x) => !YARN.has(x) && !(x === 'plugins' && [y[x]].flat().every((g) => this.idle(posix.join(dir, String(g?.path || g))))) && !(x === 'packageExtensions'));
    return !y ? { path: p, line: 0, what: 'it could not be read' } : k ? entry(p, this.text(p), [k]) : null;
  }
  /** Does a plugin of yarn, which is a file of the project, register nothing that has a say in which package is taken? (Yarn's manual, "Plugin tutorial": resolvers, fetchers, linkers, and the hook reduceDependency.) */
  idle(path) { const text = this.text(path); return text !== null && !/\b(resolvers|fetchers|linkers|reduceDependency)\s*[:=(]/.test(text); }
  /** An entry of the package itself that nobody here has heard of and that names another of its files than `to`, or null. */
  strange(dir, to) {
    const j = this.manifests.get(dir);
    for (const [k, v] of Object.entries(j || {})) {
      if (ELSE.has(k) || LEADS.includes(k)) continue;
      const other = texts(v).map((t) => t.replace(/\*.*$/, '')).find((t) => { if (!t || t === '.' || t === './') return false; const got = this.code(posix.join(dir, t)); return got && got !== to; });
      if (other) return entry(posix.join(dir, 'package.json'), this.text(posix.join(dir, 'package.json')), [k], `"${k}" names ${other}, and what for is not worked out here`);
    }
    return null;
  }
  /** Does the package lead to more than one of its files for the same thing, one for each kind of reader? */
  several(dir, e, sub) {
    const j = this.manifests.get(dir) || {}, leaves = (x) => (typeof x === 'string' ? [x] : x && typeof x === 'object' ? Object.values(x).flatMap(leaves) : []), all = new Set([...leaves(e), ...(sub ? [] : LEADS.slice(0, -1).flatMap((k) => (typeof j[k] === 'string' ? [j[k]] : [])))].map((x) => this.code(posix.join(dir, x))).filter((x) => typeof x === 'string'));
    return all.size > 1 ? { path: posix.join(dir, 'package.json'), line: 0, what: `it leads to more than one file: ${[...all].slice(0, 2).join(', ')}` } : null;
  }
}

/** The addresses that `./pay` can mean in a file when folders are laid over each other (`rootDirs`, TypeScript's manual): its own first. */
export function laidOver(at, roots) {
  const inside = roots.filter((d) => above(d, at)).sort((a, b) => b.length - a.length)[0];
  return inside === undefined ? [at] : [at, ...roots.filter((d) => d !== inside).map((d) => posix.join(d, inside === '.' ? at : at.slice(inside.length + 1)))];
}
