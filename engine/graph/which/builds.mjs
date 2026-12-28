// Java: is a class of the project the one that a file is built with? The compiler takes what the build hands it, and a build is a
// program of its own. So it is certain inside of one module, where both files belong to the same nearest build file, or, where there
// is none, to the same folder of packages; and from one module of Maven to another that it asks for (maven.mjs).
import { posix } from 'node:path';
import { Maven } from './maven.mjs';
import { above } from './settings.mjs';

/** Files that say how a folder is built. One of a tool that is not named here is not seen: then it has to be the same folder of packages. */
const BUILDS = /^(pom\.xml|build\.(xml|sbt|sc|mill)|BUILD(\.bazel)?|BUCK|[\w.-]+\.gradle(\.kts)?)$/;

export class Builds {
  constructor(paths, text) { this.maven = new Maven(paths.filter((p) => posix.basename(p) === 'pom.xml'), text); this.at = new Map(paths.filter((p) => BUILDS.test(posix.basename(p))).map((p) => [posix.dirname(p), p])); }
  /** The build file that a file belongs to. */
  home(path) { for (const d of above(path)) if (this.at.has(d)) return this.at.get(d); return null; }
  /** Why the file `from` may be built with another class than the one in `to`, or null: { path, line, what }. Each is { path, pack }, `pack` its package. */
  doubt(from, to) {
    const a = this.home(from.path), b = this.home(to.path);
    const led = a && b && a !== b ? this.maven.leads(a, b) : null;
    if (led) return led === true ? null : led;
    if (a !== b) return { path: a || b, line: 0, what: `${from.path} is built by ${a ? 'it' : 'nothing that is seen'}, and ${to.path} by ${b === null ? 'nothing that is seen' : a ? b : 'it'}: which class such a build hands on is not worked out` };
    // (a module of Maven has a file of its own; any other build file can say of each folder below it what it is built with)
    if (a && posix.basename(a) !== 'pom.xml' && set(from) !== set(to)) return { path: a, line: 0, what: `it can build ${root(to) || 'the project itself'} and ${root(from) || 'the project itself'} apart from each other` };
    return a || root(from) === root(to) ? null : `no build file says that ${root(to) || 'the project itself'} and ${root(from) || 'the project itself'} are built together`;
  }
}
/** The folder of a module by the layout that Maven, Gradle and sbt share, `src/<main or test>/java`; else the one that its packages begin in. */
const set = (x) => root(x).replace(/(^|\/)src\/[^/]+\/java$/, '$1src');
/** The folder that the packages of a file begin in. */
function root({ path, pack }) { const at = posix.dirname(path), own = pack.replaceAll('.', '/'); return at === own ? '' : own && at.endsWith(`/${own}`) ? at.slice(0, -own.length - 1) : at; }
