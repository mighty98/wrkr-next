// Which files of a project are its tests, and who says so: the tool that runs them. What a project tells its test tool to pick
// up counts first, else what that tool picks up by itself, as its manual has it. A tool counts where the project uses it. A
// folder called `tests` says nothing: with no tool that looks into it, what is in there is code like any other. A file nobody
// picks up by its name is a test all the same when it is written with a test library.
import { posix } from 'node:path';
import { languageOf } from './load.mjs';
import { tokenize } from './routes/lexical.mjs';

const JS = '.?(c|m)[jt]s?(x)';
/**
 * Tools for JavaScript by the package a project has them from: `picks` what the tool takes by itself, `by` the settings that
 * say otherwise, [the file, where it stands in it], `under` the folder the patterns are in when the settings name one, `also`
 * other packages that run it, `paths` whether what a command line gives it are files to run (jest and vitest only choose by it),
 * `words` whether it gives a test file `describe` and `it` without an import.
 *
 * Where the patterns are from. Compared by a test, every time: playwright, node (tests.compared.test.mjs). Read once in the
 * tool's own files: jest 29.7, vitest 4.1, pytest 8.3, unittest of Python 3. Not compared, from the manuals as remembered:
 * react-scripts, mocha, cypress, jasmine, @angular/core, qunit, tap, ava, bun, and all of BUILDS.
 */
export const RUNNERS = {
  jest: { picks: [`**/__tests__/**/*${JS}`, `**/?(*.)+(spec|test)${JS}`], files: /(^|\/)jest\.config\.\w+$/, field: ['testMatch'], regex: ['testRegex'], own: 'jest', also: ['ts-jest', 'babel-jest', 'jest-cli', '@jest/core', 'jest-expo', '@swc/jest', 'esbuild-jest', 'jest-preset-angular'], words: true },
  // its manual: jest, for what is in src
  'react-scripts': { picks: ['src/**/__tests__/**/*.{js,jsx,ts,tsx}', 'src/**/*.{spec,test}.{js,jsx,ts,tsx}'], words: true },
  vitest: { picks: [`**/*.{test,spec}${JS}`], files: /(^|\/)(vitest|vite)\.config\.\w+$/, field: ['test', 'include'], words: true },
  mocha: { picks: ['./test/*.{js,cjs,mjs}'], files: /(^|\/)\.mocharc\.\w+$/, field: ['spec'], own: 'mocha', also: ['ts-mocha'], paths: true, words: true },
  '@playwright/test': { picks: [`**/*.{test,spec}${JS}`], files: /(^|\/)playwright[\w-]*\.config\.\w+$/, field: ['testMatch'], under: ['testDir'] },
  cypress: { picks: ['cypress/e2e/**/*.cy.{js,jsx,ts,tsx}', '**/*.cy.{js,jsx,ts,tsx}'], files: /(^|\/)cypress\.config\.\w+$/, field: ['e2e', 'specPattern'], words: true },
  jasmine: { picks: ['spec/**/*[sS]pec.?(m)js'], files: /(^|\/)spec\/support\/jasmine\.\w+$/, field: ['spec_files'], also: ['jasmine-core'], paths: true, words: true },
  '@angular/core': { picks: ['**/*.spec.ts'], words: true },
  // these pick up nothing by themselves
  karma: { picks: [], words: true }, qunit: { picks: ['test/**/*.{js,cjs,mjs}'], paths: true }, tape: { picks: [], paths: true }, tap: { picks: ['{test,tests,__tests__}/**/*.{js,cjs,mjs,ts}', '**/*.{test,tests,spec}.{js,cjs,mjs,ts}'], paths: true }, uvu: { picks: [], paths: true },
  ava: { picks: ['test.js', '{src,source}/test.js', '**/__tests__/**/*.js', '**/*.spec.js', '**/*.test.js', '**/test-*.js', '**/test/**/*.js', '**/tests/**/*.js'], own: 'ava', field: ['files'], paths: true },
};
/** What `node --test` picks up when it is given nothing. */
export const NODE = ['**/*.test', '**/*-test', '**/*_test', '**/test-*', '**/test', '**/test/**/*'].map((x) => `${x}.{js,cjs,mjs,ts,cts,mts}`);
/** The same of `bun test`. */
const BUN = ['**/*{.test,_test,.spec,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}'];
/** Other languages, by the file that says the tool is used there: patterns from its folder. */
const BUILDS = [
  [/(^|\/)(pom\.xml|build\.gradle(\.kts)?)$/, () => ['src/test/**', 'src/androidTest/**', 'src/integrationTest/**', 'src/testFixtures/**', 'src/*Test/**']],
  [/(^|\/)Cargo\.toml$/, () => ['tests/**']],
  [/(^|\/)Package\.swift$/, () => ['Tests/**']],
  [/(^|\/)DESCRIPTION$/, () => ['tests/**']],
  [/\.(cs|fs|vb)proj$/, (text) => (/<IsTestProject>\s*true|Include="Microsoft\.NET\.Test\.Sdk"/i.test(text) ? ['**'] : [])],
  [/(^|\/)Gemfile(\.lock)?$/, (text) => [...(/\brspec\b/.test(text) ? ['spec/**/*_spec.rb'] : []), ...(/\b(minitest|rails)\b/.test(text) ? ['test/**/*_test.rb'] : [])]],
  [/(^|\/)phpunit\.xml(\.dist)?$/, (text) => [...text.matchAll(/<directory([^>]*)>\s*([^<]+?)\s*<\/directory>/g)].map((m) => posix.join(m[2], `**/*${/suffix="([^"]*)"/.exec(m[1])?.[1] ?? 'Test.php'}`))],
];
/** Python: files that hold settings, or say what is installed. */
const PYTHON = /(^|\/)(pytest\.ini|pyproject\.toml|tox\.ini|setup\.cfg|setup\.py|Pipfile|requirements[\w.-]*\.txt|conftest\.py|manage\.py)$/;

/** What tests are written with, by language: a file that takes one of these in is one. */
const WITH = {
  ecma: ['node:test', 'bun:test', 'vitest', '@jest/globals', '@playwright/test', 'playwright/test', 'cypress', 'mocha', 'chai', 'ava', 'tape', 'tap', 'uvu', 'qunit', 'jasmine', 'sinon', 'supertest', 'nock', 'enzyme', '@vue/test-utils', '@testing-library'],
  python: ['pytest', 'unittest', 'django.test', 'rest_framework.test', 'flask.testing', 'starlette.testclient', 'fastapi.testclient', 'hypothesis', 'nose'],
  go: ['testing', 'net/http/httptest', 'github.com/stretchr/testify'],
  java: ['org.junit', 'junit.framework', 'org.testng', 'org.mockito', 'org.assertj', 'org.hamcrest', 'org.springframework.test', 'org.springframework.boot.test'],
  kotlin: ['kotlin.test', 'org.junit', 'io.kotest', 'io.mockk', 'org.mockito', 'org.springframework.boot.test'],
  // (`RSpec.describe User do`, and the classes that rails, minitest and test-unit give to extend)
  ruby: ['RSpec', 'Minitest::Test', 'Minitest::Spec', 'MiniTest::Test', 'Test::Unit::TestCase', 'ActiveSupport::TestCase', 'ActionController::TestCase', 'ActionDispatch::IntegrationTest', 'ActionDispatch::SystemTestCase', 'ActionMailer::TestCase', 'ActiveJob::TestCase'],
  php: ['PHPUnit', 'Pest', 'Mockery', 'Illuminate\\Foundation\\Testing', 'Illuminate.Foundation.Testing'],
};
/** How a line looks that takes one of these libraries in, or begins with a word of a test tool: { lang: expression }, for git's search and for ours. It only finds the files to read; `writtenWith` says what they are. */
export function marksOf(langs, words) {
  const any = (lang) => `(${WITH[lang].map((l) => l.replace(/[.\\]/g, '\\$&')).join('|')})`, line = '^[ \t]*';
  const how = {
    ecma: () => `['"]${any('ecma')}['"/]${words ? `|${line}(describe|it|test|suite)(\\.[a-z]+)?\\(` : ''}`,
    python: () => `${line}(import|from)[ \t]+${any('python')}`, go: () => `"${any('go')}["/]`, php: () => `${line}use[ \t]+\\\\?${any('php')}`,
    java: () => `${line}import[ \t]+(static[ \t]+)?${any('java')}`, ruby: () => `${line}(RSpec\\.|class .*<[ \t]*(::)?${any('ruby')}${words ? '|describe[ \t(]' : ''})`, kotlin: () => `${line}import[ \t]+${any('kotlin')}`,
  };
  return Object.fromEntries(Object.keys(how).filter((l) => langs.has(l)).map((l) => [l, how[l]()]));
}
/** What only starts another command, given behind it: `cross-env CI=1 nyc mocha test`. */
const STARTS = new Set(['cross-env', 'env', 'npx', 'yarn', 'pnpm', 'bunx', 'exec', 'dlx', 'x', 'run', 'nyc', 'c8', 'time', 'dotenv', 'dotenvx', '--']);
/** Options of these tools, and of Node, whose value stands behind them as a word of its own. */
const VALUED = /^(-r|--require|-c|--config|--import|--loader|--experimental-loader|--timeout|-t|--reporter|--test-reporter|-R|-C|--conditions|--extension|-e)$/;
/** The runner a word starts: its name, or the way to it in node_modules. */
function runnerOf(word) {
  const n = /(?:^|\/)node_modules\/(?:\.bin\/)?((?:@[^/]+\/)?[^/]+)/.exec(word)?.[1] ?? word;
  return n === '_mocha' ? 'mocha' : Object.keys(RUNNERS).find((k) => k === n || RUNNERS[k].also?.includes(n)) ?? null;
}
/** The commands of scripts that run tests: [{ runner, given }], with what is given to the runner and is no option. The command itself has to be the tool: `npm install mocha` and `node app.js --test` run none. */
function commands(scripts) {
  const out = [];
  for (const line of scripts.split(/\n|&&|\|\||[;|]/)) {
    const l = (line.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/^(["'])(.*)\1$/, '$2'));
    let i = 0, started = false;
    // (an option belongs to what was started before it)
    while (i < l.length && (STARTS.has(l[i]) || /^\w+=/.test(l[i]) || (started && l[i].startsWith('-')))) { started ||= STARTS.has(l[i]); i++; }
    const words = (from) => l.slice(from).filter((x, j, all) => !x.startsWith('-') && !VALUED.test(all[j - 1] || ''));
    const node = l[i] === 'node' || l[i] === 'tsx';
    if (l[i] === 'bun' && l[i + 1] === 'test') { out.push({ runner: 'bun', given: words(i + 2) }); continue; }
    if (node) {
      // Node's own options stand before the program it runs
      let j = i + 1;
      while (l[j]?.startsWith('-') && l[j] !== '--test') j += VALUED.test(l[j]) ? 2 : 1;
      if (l[j] === '--test') { out.push({ runner: 'node', given: words(j + 1) }); continue; }
      i = j;
    }
    const runner = l[i] && (!node || l[i].includes('node_modules/')) ? runnerOf(l[i]) : null;
    if (runner) out.push({ runner, given: words(i + 1) });
  }
  return out;
}

/** Is a file written with a test library, or with `words` that only a test tool gives: `describe('...', ...)` that nobody declares there? */
function writtenWith(text, lang, words) {
  const l = tokenize(text, lang === 'ecma' ? 'typescript' : lang), libs = WITH[lang], is = (from) => libs.some((x) => from === x || (from.startsWith(x) && /[./\\]/.test(from[x.length]) && !from.endsWith('/config')));   // (`vitest/config` is for a file of settings)
  const first = (i) => !i || l[i - 1].line !== l[i].line, dotted = (i) => { let s = ''; for (let j = i; j < l.length && l[j].line === l[i].line && (l[j].kind === 'id' || /^[.\\]$/.test(l[j].text)); j++) { if (l[j].kind === 'id' && l[j - 1]?.kind === 'id' && s) break; s += l[j].text; } return s; };
  let quoted = false;   // in a text of several lines, which stands between backticks
  for (let i = 0; i < l.length; i++) {
    const { kind, text: x, value } = l[i];
    if (x === '`') quoted = !quoted;
    if (quoted) continue;
    if (lang === 'ruby') {
      if (kind !== 'id' || !first(i)) continue;
      const line = []; for (let j = i; l[j]?.line === l[i].line; j++) line.push(l[j].text);
      if ((x === 'RSpec' && line[1] === '.') || (words && x === 'describe' && line.includes('do')) || (x === 'class' && libs.includes(line.join(' ').split('< ')[1]?.replace(/ /g, '').replace(/^::/, '')))) return true;
    } else if (lang === 'ecma') {
      if (kind === 'str' && (/^(from|import)$/.test(l[i - 1]?.text) || (l[i - 1]?.text === '(' && /^(require|import)$/.test(l[i - 2]?.text))) && is(value)) return true;
      const at = l[i + 1]?.text === '.' ? i + 3 : i + 1;   // `it.skip('...'`
      if (words && kind === 'id' && first(i) && /^(describe|it|test|suite)$/.test(x) && l[at]?.text === '(' && (l[at + 1]?.kind === 'str' || l[at + 1]?.text === '`') && !l.some((y, j) => declares(l, j, x))) return true;
    } else if (lang === 'go') { if (kind === 'str' && (libs.includes(value) || value.startsWith('github.com/stretchr/testify/')) && l.some((y) => y.text === 'import')) return true; } else if (kind === 'id' && first(i) && /^(import|from|use)$/.test(x)) { const at = l[i + 1]?.text === 'static' ? i + 2 : i + 1; if (l[at] && is(dotted(at))) return true; }
  }
  return false;
}

/** Does the word at this place give a name `x` a meaning of the file's own: declared, taken in, or a parameter? */
const declares = (l, j, x) => l[j].kind === 'id' && l[j].text === x && (/^(function|const|let|var|class|import)$/.test(l[j - 1]?.text || '') || (/^[{,]$/.test(l[j - 1]?.text || '') && /^[},]$/.test(l[j + 1]?.text || '')) || l[j + 1]?.text === '=>' || (l[j - 1]?.text === '(' && /^[),:]$/.test(l[j + 1]?.text || '')));

export class Tests {
  /** @param paths every file of the project; @param read (paths) => Map path -> text; @param writing ({ lang: expression }) => the files of a language with a line like that, when there is a faster way than to read them all */
  constructor(paths, read, writing = () => paths) {
    const settings = Object.values(RUNNERS).map((x) => x.files).filter(Boolean), told = paths.filter((p) => /(^|\/)package\.json$/.test(p) || settings.some((f) => f.test(p)) || BUILDS.some(([f]) => f.test(p)) || PYTHON.test(p));
    const texts = read(told);
    this.picks = [];   // [{ dir, is: RegExp, by }]
    const put = (dir, patterns, by) => { for (const p of patterns) if (p instanceof RegExp) this.regex(dir, p, by); else if (typeof p === 'string' && p) this.picks.push({ dir: dir === '.' ? '' : `${dir}/`, is: toRegExp(p.replace(/^<rootDir>\//, '').replace(/^\.\//, '')), by }); };
    const have = new Map();   // a runner -> the folders whose package.json has it
    let words = false;
    for (const p of told) {
      const dir = posix.dirname(p), text = texts.get(p) ?? '';
      if (/(^|\/)package\.json$/.test(p)) {
        const o = json(text), all = { ...o?.dependencies, ...o?.devDependencies }, runs = Object.values(o?.scripts || {}).join('\n');
        for (const [name, how] of Object.entries(RUNNERS)) if ([name, ...how.also || []].some((n) => Object.hasOwn(all, n))) {
          if (!have.has(name)) have.set(name, []);
          have.get(name).push(dir);
          const own = how.own && o[how.own], l = own && (how.field || []).reduce((x, k) => x?.[k], own), re = own && how.regex && own[how.regex[0]];
          if (l || re) { put(dir, [l || []].flat(), p); for (const x of [re || []].flat()) this.regex(dir, x, p); } else put(dir, how.picks, p);
        }
        for (const { runner, given } of commands(runs)) {
          const l = given.map((x) => posix.normalize(x).replace(/\/$/, '')).flatMap((x) => (/[*?{[]/.test(x) ? [x] : paths.includes(posix.join(dir, x)) ? [x] : paths.some((q) => q.startsWith(`${posix.join(dir, x)}/`)) ? [`${x}/**`] : []));
          if (l.length && (runner === 'node' || RUNNERS[runner]?.paths)) put(dir, l, p); else if (runner === 'node') put(dir, NODE, p); else if (runner === 'bun') put(dir, BUN, p);
          if (runner === 'bun') words = true;
        }
      }
      for (const [is, where] of BUILDS) if (is.test(p)) put(dir, where(text), p);
      // rspec, and qunit by way of rails, give the test files their words
      if (/(^|\/)Gemfile(\.lock)?$/.test(p) && /\b(rspec|minitest|qunit-rails)\b/.test(text)) words = true;
      if (PYTHON.test(p) && (/pytest/.test(text) || /(^|\/)(conftest|manage)\.py$/.test(p))) {
        const own = /^\s*python_files\s*=\s*(?:\[([^\]]*)\]|(.*(?:\n[ \t]+\S.*)*))/m.exec(text), l = own && (own[1] ?? own[2]).split(/[\s,]+/).map((x) => x.replace(/^["']|["']$/g, '')).filter(Boolean);
        put(dir, (l || (/manage\.py$/.test(p) ? ['test*.py'] : ['test_*.py', '*_test.py', 'conftest.py'])).map((x) => `**/${x}`), p);
      }
    }
    // the settings a runner has in a file of its own say it instead of what it does by itself
    for (const p of told) for (const [name, how] of Object.entries(RUNNERS)) if (how.files?.test(p) && have.has(name)) {
      const text = texts.get(p) ?? '', dir = posix.dirname(p), l = fieldsOf(text, how.field).flatMap(textsOf), re = how.regex ? fieldsOf(text, how.regex).flatMap(textsOf) : [], under = how.under ? textsOf(fieldOf(text, how.under))[0] : null;
      if (!l.length && !re.length && !under) continue;
      this.picks = this.picks.filter((x) => !(x.dir === (dir === '.' ? '' : `${dir}/`) && x.by === posix.join(dir, 'package.json') && how.picks.some((q) => String(toRegExp(q.replace(/^\.\//, ''))) === String(x.is))));
      const at = under ? posix.join(dir, under) : dir;
      put(at, l.length ? l : re.length ? [] : how.picks, p);
      for (const x of re) this.regex(dir, x, p);
    }
    words ||= [...have.keys()].some((n) => RUNNERS[n].words);
    // what no tool picks up by its name, and is written with a test library or with the words a tool gives it
    const langs = new Set(paths.map(languageOf).filter((l) => l && WITH[l])), rest = writing(marksOf(langs, words)).filter((q) => WITH[languageOf(q)] && !this.picked(q) && !settings.some((f) => f.test(q))), code = read(rest);
    this.written = new Set(rest.filter((q) => code.get(q) !== undefined && writtenWith(code.get(q), languageOf(q), words)));
    // pytest and unittest find their files by the name, also where no settings say that one of them is used
    if (!this.picks.some((x) => PYTHON.test(x.by)) && [...this.written].some((q) => languageOf(q) === 'python')) put('.', ['**/test_*.py', '**/*_test.py', '**/conftest.py'], 'pytest');
  }
  regex(dir, x, by) { try { this.picks.push({ dir: dir === '.' ? '' : `${dir}/`, is: new RegExp(x), by }); } catch { /* not one the language has */ } }

  /** Is this file one of the tests? By the tool that runs it, or by what it is written with; Go's compiler says it by itself. */
  is(path) { return this.picked(path) || this.written.has(path); }
  picked(path) { return /_test\.go$/.test(path) || /\.bats$/.test(path) || this.picks.some((x) => path.startsWith(x.dir) && x.is.test(path.slice(x.dir.length))); }
}

const json = (text) => { try { return JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return null; } };

/** A pattern of file names as these tools write them: `**`, `*`, `?`, `{a,b}`, `[ab]`, `?(x)`, `+(a|b)`, `@(a|b)`. */
export function toRegExp(glob) {
  let out = '', open = [];
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i], more = glob[i + 1];
    if (/[?+*@]/.test(c) && more === '(') { open.push({ '?': '?', '+': '+', '*': '*', '@': '' }[c]); out += '(?:'; i++; }
    else if (c === '(') { open.push(''); out += '(?:'; }
    else if (c === ')' && open.length) out += `)${open.pop()}`;
    else if (c === '|' && open.length) out += '|';
    else if (c === '*' && more === '*') { const slash = glob[i + 2] === '/'; out += slash ? '(?:.*/)?' : '.*'; i += slash ? 2 : 1; }
    else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else if (c === '{') { out += '(?:'; open.push('}'); }
    else if (c === '}' && open.at(-1) === '}') { out += ')'; open.pop(); }
    else if (c === ',' && open.at(-1) === '}') out += '|';
    else if (c === '[') { const end = glob.indexOf(']', i); if (end < 0) out += '\\['; else { out += glob.slice(i, end + 1).replace(/^\[!/, '[^'); i = end; } }
    else out += c.replace(/[.\\^$+(){}|]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** The text of a field in a file of settings, JSON or JavaScript: `['test', 'include']` of `{ test: { include: [...] } }`; null when it is not there. */
export function fieldOf(text, names) {
  let at = 0, end = text.length, got = null;
  for (const name of names) {
    const hit = keyIn(text, at, end, name, got === null);
    if (!hit) return null;
    [at, end] = hit; got = text.slice(at, end);
    if (/^\s*\{/.test(got)) { at = text.indexOf('{', at) + 1; end--; }
  }
  return got;
}
/** The same for every place that has it: jest can be told of several projects in one file. */
function fieldsOf(text, names) {
  const out = [], first = fieldOf(text, names);
  if (first === null || names.length > 1) return first === null ? [] : [first];
  for (let at = 0, hit; (hit = keyIn(text, at, text.length, names[0], true)); at = hit[1]) out.push(text.slice(...hit));
  return out;
}
/** Where the value of a key stands: of the object between two places, or with `any` of the outermost one that has it. */
function keyIn(text, from, to, name, any) {
  let deep = 0, best = null;
  for (let i = from; i < to; i++) {
    const c = text[i];
    if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) { const e = text[i + 1] === '/' ? text.indexOf('\n', i) : text.indexOf('*/', i) + 1; i = e < i ? to : e; continue; }
    if (/["'`]/.test(c) || /[A-Za-z_$]/.test(c)) {
      const quoted = /["'`]/.test(c), m = quoted ? null : /^[\w$]+/.exec(text.slice(i, i + 100))[0], e = quoted ? closing(text, i) : i + m.length - 1, word = quoted ? text.slice(i + 1, e) : m, colon = /^\s*:/.exec(text.slice(e + 1, e + 40));
      if (word === name && colon && (any || deep === 0) && (!best || deep < best.deep)) { const a = e + 1 + colon[0].length; best = { deep, a, b: valueEnd(text, a, to) }; }
      i = e; continue;
    }
    if (/[{[(]/.test(c)) deep++; else if (/[}\])]/.test(c)) deep--;
  }
  return best && [best.a, best.b];
}
const closing = (text, i) => { for (let j = i + 1; j < text.length; j++) if (text[j] === '\\') j++; else if (text[j] === text[i]) return j; return text.length; };
function valueEnd(text, from, to) {
  let deep = 0;
  for (let i = from; i < to; i++) { const c = text[i]; if (/["'`]/.test(c)) { i = closing(text, i); continue; } if (/[{[(]/.test(c)) deep++; else if (/[}\])]/.test(c)) { if (!deep) return i; if (!--deep) return i + 1; } else if (c === ',' && !deep) return i; }
  return to;
}
/** The texts written in a value: one, or a list of them; a regular expression by what is between its slashes. */
// (in a text `\\\\.` is written for `\\.`, between slashes it is as it stands)
const textsOf = (value) => (value === null ? [] : [...value.matchAll(/(["'`])((?:\\.|(?!\1).)*)\1|\/((?:\\.|\[[^\]]*\]|[^/\n\\])+)\/[a-z]*/g)].map((m) => (m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : new RegExp(m[3]))));
