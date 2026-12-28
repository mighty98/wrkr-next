// A name that is not there, or a call of something that is no function, is seen only when that line runs, and most lines of
// the walk run only in a browser. TypeScript sees both without running anything, in plain JavaScript too. It is asked for
// nothing else: what it says of types nobody wrote down here is mostly not so. (Where a function says that it takes one of
// our own classes, it is asked for that too.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const GIVEN = 2345, ASKED = new Map([[GIVEN, 'something else than'], [2304, 'a name that is not there'], [2552, 'a name that is not there'], [2305, 'not given by that file'], [2614, 'not given by that file'], [2724, 'not given by that file'], [2349, 'called, and no function'], [2351, 'made with new, and no class']]);

/** What is wrong in these files: { file, line, what }. others: files that are not on the disk, by their path. */
function wrong(files, others = {}) {
  const options = { allowJs: true, checkJs: true, noEmit: true, strict: false, skipLibCheck: true, types: ['node'], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, lib: ['lib.esnext.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'] };
  const host = ts.createCompilerHost(options), { readFile, fileExists } = host, of = (f) => others[f.replaceAll('\\', '/')];
  Object.assign(host, { readFile: (f) => of(f) ?? readFile(f), fileExists: (f) => of(f) !== undefined || fileExists(f), getSourceFile: (f, how) => { const t = of(f) ?? readFile(f); return t === undefined ? undefined : ts.createSourceFile(f, t, how); } });
  const program = ts.createProgram(files, options, host);
  const classes = new Set(files.flatMap((f) => program.getSourceFile(f).statements.filter(ts.isClassDeclaration).map((c) => c.name?.text)));
  const sort = (d) => ts.flattenDiagnosticMessageText(d.messageText, ' '), wants = (d) => /parameter of type '(\w+)'/.exec(sort(d))?.[1];
  return files.flatMap((f) => program.getSemanticDiagnostics(program.getSourceFile(f))).filter((d) => ASKED.has(d.code) && (d.code !== GIVEN || classes.has(wants(d))))
    .map((d) => ({ file: relative(HERE, d.file.fileName).replaceAll('\\', '/'), line: d.file.getLineAndCharacterOfPosition(d.start).line + 1, what: `${ASKED.get(d.code)}${d.code === GIVEN ? ` a ${wants(d)}` : ''}: ${d.file.text.slice(d.start, d.start + d.length)}` }));
}

test('every name in the check is there, and what is called can be called', { timeout: 600_000 }, () => {
  const mine = ['.', 'drivers'].flatMap((d) => readdirSync(join(HERE, d)).filter((f) => f.endsWith('.js')).map((f) => join(HERE, d, f))), slip = join(HERE, 'slip-of-a-name.js').replaceAll('\\', '/');
  const all = wrong([...mine, slip], { [slip]: "import { alike, learn, notThere } from './walk.js';\nexport function f() {\n  const alike = new Map();\n  if (alike([]).length) return nowhere;\n  learn(7, null, null);\n  return notThere;\n}\n" });
  const planted = all.filter((x) => x.file === 'slip-of-a-name.js');
  assert.deepEqual(planted, [{ file: 'slip-of-a-name.js', line: 1, what: 'not given by that file: notThere' }, { file: 'slip-of-a-name.js', line: 4, what: 'called, and no function: alike' }, { file: 'slip-of-a-name.js', line: 4, what: 'a name that is not there: nowhere' }, { file: 'slip-of-a-name.js', line: 5, what: 'something else than a Known: 7' }], 'a slip is seen');
  assert.deepEqual(all.filter((x) => !planted.includes(x)), []);
});
