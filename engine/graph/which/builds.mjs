// Java: is the class of another module of the project the one that a file is built with? The compiler takes what the build hands
// it, and that can be a version from elsewhere. It is the module of the project where the build file of the one that asks leads to
// it, by itself or through others: with its own version (Maven), or as a project (Gradle). Everything else is not decided.
import { posix } from 'node:path';
import { Gradle } from './gradle.mjs';
import { Maven } from './maven.mjs';
import { above } from './settings.mjs';

/** Files that say how a folder is built (Maven, Gradle, and those that are not read here: Ant, sbt, Bazel, Buck, Mill). */
const FILES = { 'pom.xml': 'maven', 'build.gradle': 'gradle', 'build.gradle.kts': 'gradle', 'build.xml': null, 'build.sbt': null, BUILD: null, 'BUILD.bazel': null, BUCK: null, 'build.sc': null };
const folder = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

export class Builds {
  constructor(files) {
    const l = files.paths.filter((p) => Object.hasOwn(FILES, posix.basename(p)) || /(^|\/)settings\.gradle(\.kts)?$/.test(p));
    files.fetch(l);
    this.at = Map.groupBy(l.filter((p) => Object.hasOwn(FILES, posix.basename(p))), folder);
    this.by = { maven: new Maven(l, files.text), gradle: new Gradle(l, files.text) };
  }
  /** The folder that a file is built in; null when nothing says so. */
  home(path) { for (const d of above(path)) if (this.at.has(d)) return d; return null; }
  /** Why the file `from` may be built with another class than the one in `to`, or null. */
  doubt(from, to) {
    const a = this.home(from), b = this.home(to);
    if (a === b) return null;
    if (a === null) return `no build file leads to ${b || 'the project'}`;
    if (b === null) return { path: this.at.get(a)[0], line: 0, what: `it does not lead to ${folder(to)}` };
    for (const p of this.at.get(a)) { const how = FILES[posix.basename(p)], why = how ? this.by[how].doubt(a, b) : { path: p, line: 0, what: 'such a build file is not read here' }; if (why) return why; }
    return null;
  }
}
