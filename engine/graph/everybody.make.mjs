// Makes everybody.mjs: the names a language gives to every file without being asked for them. Each language is asked itself:
// JavaScript and the browser by the files TypeScript ships, Node by its global object, Python by `builtins`, Java by its
// own packages. `node engine/graph/everybody.make.mjs` writes it anew (Python 3 and a JDK have to be there); a test compares
// the part of JavaScript. Go's and Rust's are written down from their specification and std::prelude, and not compared.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** What stands at the top of TypeScript's files with these names: variables, functions, namespaces. */
export function declared(files) {
  const ts = createRequire(import.meta.url)('typescript'), lib = dirname(createRequire(import.meta.url).resolve('typescript')), K = ts.SyntaxKind, out = new Set();
  for (const f of readdirSync(lib).filter((x) => files.test(x))) for (const n of ts.createSourceFile(f, readFileSync(join(lib, f), 'utf8'), ts.ScriptTarget.Latest).statements) {
    if (n.kind === K.VariableStatement) for (const d of n.declarationList.declarations) out.add(d.name.text);
    else if (n.kind === K.FunctionDeclaration || n.kind === K.ModuleDeclaration) out.add(n.name.text);
  }
  return [...out].sort();
}
export const LANGUAGE = /^lib\.(es\d[\w.]*|decorators[\w.]*)\.d\.ts$/;
export const PAGE = /^lib\.(dom[\w.]*|webworker[\w.]*)\.d\.ts$/;

const python = () => execFileSync('python', ['-I', '-c', 'import builtins; print(" ".join(dir(builtins)))'], { encoding: 'utf8' }).trim().split(/\s+/);
function java() {
  const dir = mkdtempSync(join(tmpdir(), 'names-'));
  try {
    writeFileSync(join(dir, 'Names.java'), `import java.net.URI; import java.nio.file.*;
class Names { public static void main(String[] a) throws Exception { try (var l = Files.list(FileSystems.getFileSystem(URI.create("jrt:/")).getPath("modules/java.base/java/lang"))) { for (Path p : (Iterable<Path>) l::iterator) { String n = p.getFileName().toString(); if (n.endsWith(".class") && !n.contains("$") && !n.contains("-")) { Class<?> c = Class.forName("java.lang." + n.substring(0, n.length() - 6), false, null); if (java.lang.reflect.Modifier.isPublic(c.getModifiers())) System.out.println(c.getSimpleName()); } } } } }`);
    return execFileSync('java', [join(dir, 'Names.java')], { encoding: 'utf8' }).trim().split(/\s+/).sort();
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const GO = 'any append bool byte cap clear close comparable complex complex128 complex64 copy delete error false float32 float64 imag int int16 int32 int64 int8 iota len make max min new nil panic print println real recover rune string true uint uint16 uint32 uint64 uint8 uintptr';
const RUST = 'AsMut AsRef Box Clone Copy Default DoubleEndedIterator Drop Eq Err ExactSizeIterator Extend Fn FnMut FnOnce From FromIterator Into IntoIterator Iterator None Ok Option Ord PartialEq PartialOrd Result Send Sized Some String Sync ToOwned ToString TryFrom TryInto Unpin Vec align_of align_of_val drop size_of size_of_val';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const language = declared(LANGUAGE), page = [...new Set([...declared(PAGE), ...Object.getOwnPropertyNames(globalThis), 'require', 'module', 'exports', '__dirname', '__filename'])].filter((n) => !language.includes(n)).sort();
  const line = (l) => `'${l.join(' ')}'`;
  writeFileSync(join(dirname(fileURLToPath(import.meta.url)), 'everybody.mjs'), `// Made by everybody.make.mjs, not by hand: the names a language gives to every file. A name of the project that is gone may be
// one of these now. Versions asked: Node ${process.versions.node.split('.')[0]}, Python ${execFileSync('python', ['-I', '-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' }).trim()}, Java ${/version "?(\d+)/.exec(execFileSync('java', ['--version'], { encoding: 'utf8' }) + ' version ' + execFileSync('java', ['--version'], { encoding: 'utf8' }).match(/\d+/)[0])[1]}.
const names = (text) => new Set(text.split(' '));
export const EVERYBODY = {
  ecma: names(${line(language)}),
  python: names(${line(python())}),
  java: names(${line(java())}),
  go: names('${GO}'),
  rust: names('${RUST}'),
};
/** What only a page, a worker or Node gives: whether it is there hangs on where the file runs. */
export const SOMEWHERE = { ecma: names(${line(page)}) };
`);
}
