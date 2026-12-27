// Java: is a class of the project the one that a file is built with? The compiler takes what the build hands it, and a build is a
// program of its own (Maven, Gradle): what it hands on to another module is not worked out here. So it is certain only inside of
// one module: both files belong to the same nearest build file, or, where there is none, to the same folder of packages.
import { posix } from 'node:path';
import { above } from './settings.mjs';

/** Files that say how a folder is built. One of a tool that is not named here is not seen: then it has to be the same folder of packages. */
const BUILDS = /^(pom\.xml|build\.(xml|sbt|sc|mill)|BUILD(\.bazel)?|BUCK|[\w.-]+\.gradle(\.kts)?)$/;

export class Builds {
  constructor(paths) { this.at = new Map(paths.filter((p) => BUILDS.test(posix.basename(p))).map((p) => [posix.dirname(p), p])); }
  /** The build file that a file belongs to. */
  home(path) { for (const d of above(path)) if (this.at.has(d)) return this.at.get(d); return null; }
  /** Why the file `from` may be built with another class than the one in `to`, or null: { path, line, what }. Each is { path, pack }, `pack` its package. */
  doubt(from, to) {
    const a = this.home(from.path), b = this.home(to.path);
    if (a !== b) return { path: a || b, line: 0, what: `${from.path} is built by ${a ? 'it' : 'nothing that is seen'}, and ${to.path} by ${b === null ? 'nothing that is seen' : a ? b : 'it'}: which class such a build hands on is not worked out` };
    return a || root(from) === root(to) ? null : `no build file says that ${root(to) || 'the project itself'} and ${root(from) || 'the project itself'} are built together`;
  }
}
/** The folder that the packages of a file begin in. */
function root({ path, pack }) { const at = posix.dirname(path), own = pack.replaceAll('.', '/'); return at === own ? '' : own && at.endsWith(`/${own}`) ? at.slice(0, -own.length - 1) : at; }
