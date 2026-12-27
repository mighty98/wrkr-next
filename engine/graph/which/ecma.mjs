// JavaScript and TypeScript: whether a name like `@shop/pay` means the package of the project that goes by it, for the file that
// takes it in. It does where the package manager puts a link to that folder; else the name leads to a version from elsewhere.
import { posix } from 'node:path';
import YAML from 'yaml';
import { toRegExp } from '../tests.mjs';

const above = (dir, path) => dir === '.' || path === dir || path.startsWith(`${dir}/`);
const depth = (dir) => (dir === '.' ? 0 : dir.split('/').length);
const number = (v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v || '')?.slice(1).map(Number);

/** Does this version satisfy what is asked for? As npm's manual says it ("semver", ranges); null for a form that is not among these. */
export function satisfies(version, asked) {
  if (/^(\*|x|)$/.test(asked.trim())) return true;
  const [, how, rest] = /^\s*(\^|~|>=|=|v)?\s*(.*?)\s*$/.exec(asked), want = number(rest), have = number(version);
  if (!want || !have) return null;
  const same = (n) => want.slice(0, n).every((x, i) => x === have[i]), least = have[0] - want[0] || have[1] - want[1] || have[2] - want[2];
  if (how === '>=') return least >= 0;
  if (how === '~') return same(2) && least >= 0;
  if (how === '^') return same(want[0] ? 1 : want[1] ? 2 : 3) && least >= 0;
  return same(3);
}

export class Links {
  /** `manifests`: every package.json, { dir, json }; `settings`: every pnpm-workspace.yaml, { dir, text }. */
  constructor(manifests, settings) {
    this.manifests = new Map(manifests.map((m) => [m.dir, m.json]));
    const list = (l) => (Array.isArray(l) ? l.filter((x) => typeof x === 'string') : []), read = (text) => { try { return YAML.parse(text)?.packages; } catch { return null; } };
    this.spaces = [...manifests.map(({ dir, json }) => ({ dir, pnpm: false, members: list(json.workspaces?.packages || json.workspaces) })), ...settings.map(({ dir, text }) => ({ dir, pnpm: true, members: list(read(text)) }))]
      .filter((s) => s.members.length).map((s) => ({ ...s, members: s.members.map((g) => ({ not: g[0] === '!', is: toRegExp(g.replace(/^!?(\.\/)?/, '').replace(/\/$/, '')) })) }))
      .sort((a, b) => depth(b.dir) - depth(a.dir) || b.pnpm - a.pnpm);   // (pnpm reads its own file and nothing else)
  }
  /** Is a folder a member of a workspace? The last line that names it says so. */
  holds(space, dir) { return dir === space.dir || (above(space.dir, dir) && !(space.members.findLast((m) => m.is.test(space.dir === '.' ? dir : dir.slice(space.dir.length + 1)))?.not ?? true)); }

  /** Why `name` may not lead from the file `path` to the package in the folder `dir`; null when it does. */
  unsure(name, dir, path) {
    const homes = [...this.manifests.keys()].filter((d) => above(d, path)).sort((a, b) => depth(b) - depth(a)), own = homes.find((d) => this.manifests.get(d).name === name), json = this.manifests.get(dir) || {};
    // a package that takes itself in by its name; without "exports" it only finds itself by a link, like everybody else
    if (own === dir && json.exports) return null;
    const space = this.spaces.find((s) => homes.some((d) => this.holds(s, d))), said = homes.map((d) => ({ d, v: this.#asks(d, name) })).find((x) => x.v !== undefined), [, kind, to] = /^(link|file|portal|workspace|npm):(.*)$/.exec(said?.v ?? '') || [];
    if (kind && kind !== 'npm' && /^\.{1,2}(\/|$)/.test(to)) return posix.join(said.d, to).replace(/(?<=.)\/$/, '') === dir ? null : `${said.d}/package.json says that ${name} is in another folder`;
    if (!space || !this.holds(space, dir)) return `nothing links ${name} to ${dir}`;
    if (kind === 'workspace') return null;
    if (kind) return `${name} is ${said.v} in ${said.d}/package.json`;
    if (space.pnpm) return said ? `whether pnpm links ${name} to ${dir} hangs on its settings` : `${name} is not asked for in a package.json`;
    return said === undefined || satisfies(json.version, said.v) ? null : `${said.d}/package.json asks for ${name} ${said.v}, and the one in ${dir} is ${json.version || 'without a version'}`;
  }
  #asks(dir, name) { const j = this.manifests.get(dir); for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) if (typeof j[k]?.[name] === 'string') return j[k][name]; return undefined; }
}

/** The addresses that `./pay` can mean in a file when folders are laid over each other (`rootDirs`, TypeScript's manual): its own first. */
export function laidOver(at, roots) {
  const inside = roots.filter((d) => above(d, at)).sort((a, b) => b.length - a.length)[0];
  return inside === undefined ? [at] : [at, ...roots.filter((d) => d !== inside).map((d) => posix.join(d, inside === '.' ? at : at.slice(inside.length + 1)))];
}
