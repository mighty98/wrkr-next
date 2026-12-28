// Building the Java guest, and the classes it calls: the file, and what it needs of the project's other sources, is
// compiled into a temp folder with the project's libraries. Nothing is written into the project, nothing is fetched.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scratch } from './scratch.js';

// Where the marks (marks.js) are kept: in a package, as nothing in one can name a class outside all of them.
const RAN = `package wrkr;
public final class Ran {
  public static final java.util.Set<Integer> passed = java.util.concurrent.ConcurrentHashMap.newKeySet();
  public static void at(int n) { passed.add(n); }
  public static <T> T at(int n, T v) { passed.add(n); return v; }
${['boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double'].map((t) => `  public static ${t} at(int n, ${t} v) { passed.add(n); return v; }`).join('\n')}
}
`;
const GUEST = fileURLToPath(new URL('./Guest.java', import.meta.url));
const windows = process.platform === 'win32';
const run = (command, args, cwd, ms = 300_000) => { const r = spawnSync(command, args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 28, timeout: ms, shell: windows && /\.(cmd|bat)$/.test(command) }); return { ok: r.status === 0, out: r.stdout ?? '', err: `${r.stderr ?? ''}${r.error?.message ?? ''}` }; };
const kept = new Map();
const once = (key, make) => { if (!kept.has(key)) kept.set(key, make()); return kept.get(key); };

/** The folders of a project that packages are found in, the one of `file` first (its own classes come before others of the same name), and which class files lie in more than one of the others: { roots: [path], twice: [path in a root] }. */
const rootsOf = (root, file) => {
  const out = new Map(), modules = new Set();
  for (const f of run('git', ['ls-files', '-co', '--exclude-standard', '*.java'], root).out.split('\n').filter(Boolean)) {
    if (/(^|\/)module-info\.java$/.test(f)) { modules.add(dirname(f)); continue; }
    let text; try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1], dir = dirname(f), tail = pkg ? pkg.replaceAll('.', '/') : '';
    const at = !tail ? dir : dir === tail ? '.' : dir.endsWith(`/${tail}`) ? dir.slice(0, -tail.length - 1) : null;
    if (at === null) continue;
    if (!out.has(at)) out.set(at, []);
    out.get(at).push(`${tail && `${tail}/`}${basename(f, '.java')}`);
  }
  // (A folder that is a module of its own, beside the one the file is in, is compiled on its own.)
  const inIt = (d) => d === '.' || file.startsWith(`${d}/`), roots = [...out.keys()].filter((d) => !modules.has(d) || inIt(d)), own = roots.find((d) => out.get(d).some((c) => file === (d === '.' ? `${c}.java` : `${d}/${c}.java`)));
  const seen = new Set(out.get(own)), twice = new Set(), others = new Set();
  for (const c of roots.filter((d) => d !== own).flatMap((d) => out.get(d))) if (!seen.has(c)) (others.has(c) ? twice : others).add(c);
  return { roots: [...(own ? [own] : []), ...roots.filter((d) => d !== own)], twice: [...twice] };
};

/** The nearest folder at or above a file that has one of these, inside the project. */
const above = (root, file, names) => { for (let d = resolve(root, dirname(file)); ; d = dirname(d)) { if (names.some((n) => existsSync(join(d, n)))) return d; if (d === resolve(root) || d === dirname(d)) return null; } };

/** The project's libraries, as its build tool knows them without asking anybody; else the ones that lie in the project. */
const libraries = (home, file) => {
  const pom = above(home, file, ['pom.xml']), gradle = above(home, file, ['build.gradle', 'build.gradle.kts']);
  return once(`libraries ${pom ?? gradle ?? home}`, () => {
    const jars = (text) => [...new Set(text.split(/[\r\n]|(?<=\.jar)[:;]/).map((x) => x.trim()).filter((x) => /\.jar$/.test(x) && existsSync(x)))];
    const own = (name) => { const f = join(home, windows ? `${name}.cmd` : name), bat = join(home, `${name}.bat`); return existsSync(f) ? f : windows && existsSync(bat) ? bat : null; };
    if (pom) for (const mvn of ['mvn', own('mvnw')].filter(Boolean)) {
      const to = join(scratch('java'), 'libraries');
      run(windows && mvn === 'mvn' ? 'mvn.cmd' : mvn, ['-o', '-q', 'dependency:build-classpath', `-Dmdep.outputFile=${to}`], pom);
      if (existsSync(to)) return jars(readFileSync(to, 'utf8'));
    }
    if (gradle) for (const tool of [own('gradlew'), 'gradle'].filter(Boolean)) {
      const init = join(scratch('java'), 'libraries.gradle');
      writeFileSync(init, "allprojects { afterEvaluate { p -> if (p.plugins.hasPlugin('java')) p.tasks.register('wrkrLibraries') { doLast { p.sourceSets.main.compileClasspath.files.each { println it } } } } }\n");
      const r = run(tool, ['--offline', '-q', '-I', init, 'wrkrLibraries'], gradle);
      if (r.ok) return jars(r.out);
    }
    return run('git', ['ls-files', '-co', '*.jar'], home).out.split('\n').filter((f) => f && !/wrapper/.test(f)).map((f) => join(home, f));
  });
};

/** The guest itself, compiled once. */
const guest = () => once('guest', () => { const at = scratch('guest-java'), ran = join(at, 'Ran.java'); writeFileSync(ran, RAN); const r = run('javac', ['-nowarn', '-Xlint:none', '-d', at, GUEST, ran], at); if (!r.ok) throw new Error(`the Java guest does not build: ${r.err.split('\n')[0]}`); return at; });

const version = () => once('version', () => Number(/javac (\d+)/.exec(run('javac', ['-version'], homedir()).out)?.[1] ?? 0));
/** What this Java is started with so that it asks the guest before it writes, connects or starts something (Guard in Guest.java); null when it takes nobody that it asks.
 * (Of a function in C it asks nobody: from 17 on one is only called for the modules that are named, and that is none of the project's.) */
const ALLOW = '-Djava.security.manager=allow';
const held = () => once('held', () => [[ALLOW, '--enable-native-access=java.base'], [ALLOW], []].find((how) => run('java', [...how, '-cp', guest(), 'Guest'], homedir()).ok) ?? null);

/** Can code in Java be called here: is there a JDK (a compiler, not only a machine to run on), 11 or later, that lets it be held? */
export const jdk = () => (version() >= 11 && held() ? 'javac' : null);
export const noJdk = () => (version() >= 11 ? `Java ${version()} cannot be kept from writing files, so it is not called here (Java 11 to 23 can)` : 'no JDK (11 or later) is installed');

/** The command that starts the guest on one file's folder; `marked`: files that are read with marks (marks.js), as { path: text }. Throws when the file does not compile. */
export function buildJava(root, home, file, marked = {}) {
  const at = scratch('java'), jars = libraries(home, file);
  const said = join(at, 'arguments');
  const quote = (s) => `"${s.replaceAll('\\', '\\\\')}"`;
  // (A copy with marks lies in the folder of its package, and is found before the file itself.)
  const copies = {};
  for (const [p, text] of Object.entries(marked)) {
    const to = copies[p] = join(at, 'marked', ...(/^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1].split('.') ?? []), basename(p));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, text);
  }
  const found = rootsOf(root, file), roots = [...(Object.keys(copies).length ? [join(at, 'marked')] : []), ...found.roots.map((d) => join(root, d))];
  writeFileSync(said, ['-nowarn', '-Xlint:none', '-parameters', '-g', '-implicit:class', '-proc:full', '-encoding', 'UTF-8', '-d', quote(join(at, 'classes')), '-sourcepath', quote(roots.join(delimiter)), '-cp', quote([...jars, guest()].join(delimiter)), quote(copies[file] ?? join(root, file))].join('\n'));
  let r = run('javac', [`@${said}`], root);
  if (!r.ok && /-proc:full/.test(r.err)) { writeFileSync(said, readFileSync(said, 'utf8').replace('-proc:full\n', '')); r = run('javac', [`@${said}`], root); }   // (JDK 20 and before)
  if (!r.ok) throw new Error(`does not compile: ${(r.err.split('\n').find((l) => /error:/.test(l)) ?? r.err.split('\n')[0]).replace(root, '').slice(0, 200)}`);
  // (Which of two the project means, its build knows: a test may have one that stands in for the real one.)
  const either = found.twice.find((c) => existsSync(join(at, 'classes', `${c}.class`)));
  if (either) throw new Error(`${either.replaceAll('/', '.')} is in this project more than once, and which one is meant is not known`);
  // A trace names lines, which move with every change of a file: errors have none. (A wish of ours to the machine; one that
  // does not know it runs without, see `flags` in guests.js.)
  const alike = ['-XX:-StackTraceInThrowable'];
  // The names that Java finds an address for. With such a file it asks no server for any other.
  const hosts = join(at, 'hosts');
  writeFileSync(hosts, `127.0.0.1 localhost ${hostname()}\n`);
  return ['java', [...held(), ...alike, '-XX:TieredStopAtLevel=1', '-XX:+UseSerialGC', '-Xshare:auto', '-Djava.awt.headless=true', `-Djdk.net.hosts.file=${hosts}`, '-cp', guest(), 'Guest', join(at, 'classes'), ...jars]];
}
