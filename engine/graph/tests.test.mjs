// A test is what the project's test tool picks up: by its settings, or by what it does by itself.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Tests, fieldOf, toRegExp } from './tests.mjs';

const of = (files, more = []) => { const t = new Tests([...Object.keys(files), ...more], (l) => new Map(l.filter((p) => p in files).map((p) => [p, files[p]]))); return (p) => t.is(p); };

test('a folder called tests says nothing where no tool looks into it', () => {
  const is = of({ 'package.json': '{"dependencies": {"express": "4"}}' });
  assert.deepEqual(['tests/cart.js', 'src/cart.test.js', 'spec/a.js'].map(is), [false, false, false]);
});

test('JavaScript: what each tool takes by itself, and what the project tells it', () => {
  const jest = of({ 'package.json': '{"devDependencies": {"jest": "29"}}' });
  assert.deepEqual(['src/a.test.ts', 'src/__tests__/b.js', 'spec.js', 'tests/helper.js', 'src/a.ts'].map(jest), [true, true, true, false, false]);
  const own = of({ 'package.json': '{"devDependencies": {"jest": "29"}, "jest": {"testMatch": ["<rootDir>/checks/**/*.js"]}}' });
  assert.deepEqual(['checks/a/b.js', 'src/a.test.js'].map(own), [true, false]);
  const vitest = of({ 'app/package.json': '{"devDependencies": {"vitest": "1"}}', 'app/vite.config.ts': "// test: { include: ['no'] }\nexport default defineConfig({\n  plugins: [{ include: ['x'] }],\n  test: { coverage: { include: ['src/**'] }, include: ['unit/**/*.ts'] },\n});\n" });
  assert.deepEqual(['app/unit/a.ts', 'app/src/a.ts', 'app/src/a.test.ts', 'unit/a.ts'].map(vitest), [true, false, false, false]);
  const e2e = of({ 'package.json': '{"devDependencies": {"@playwright/test": "1"}}', 'playwright.config.ts': "export default { testDir: './e2e' };\n" });
  assert.deepEqual(['e2e/a.spec.ts', 'src/a.spec.ts'].map(e2e), [true, false]);
  const node = of({ 'package.json': '{"scripts": {"test": "node --test"}}' });
  assert.deepEqual(['a.test.mjs', 'test/any.js', 'lib/any.js'].map(node), [true, true, false]);
});

test('runners that hide another one, the paths in a script, and files written with a test library', () => {
  const dep = (name, more = '') => ({ 'package.json': `{"devDependencies": {"${name}": "1"}${more}}` });
  const cra = of(dep('react-scripts'));
  assert.deepEqual(['src/App.test.js', 'src/a/__tests__/b.tsx', 'App.test.js'].map(cra), [true, true, false]);
  assert.deepEqual(['a.test.ts', 'src/b_spec.ts', 'src/b.ts'].map(of({ 'package.json': '{"scripts": {"test": "bun test"}}' })), [true, true, false]);
  assert.deepEqual(['ts-jest', 'jest-expo'].map((n) => of(dep(n))('src/a.test.ts')), [true, true]);
  // the script names the files, so what mocha takes by itself does not count for it
  const mocha = of(dep('mocha', ', "scripts": {"test": "cross-env CI=1 mocha --require ./setup.js checks lib/one.js && echo test/no.js"}'), ['checks/deep/a.js', 'lib/one.js', 'setup.js', 'lib/two.js']);
  assert.deepEqual(['checks/deep/a.js', 'lib/one.js', 'setup.js', 'lib/two.js'].map(mocha), [true, true, false, false]);
  const tape = of({ ...dep('tape', ', "scripts": {"test": "tape \'spec/*.js\'"}'), 'odd/place.js': "const test = require('tape');\ntest('a', (t) => t.end());\n" });
  assert.deepEqual(['spec/a.js', 'odd/place.js', 'lib/a.js'].map(tape), [true, true, false]);
  // karma names its files nowhere we read: they are known by the words only a test tool gives
  const karma = of({ ...dep('karma'), 'ui/cart.js': "describe('cart', () => { it('adds', () => {}); });\n", 'ui/own.js': "function describe(a) {}\ndescribe('cart');\n", 'ui/text.js': "const a = `\ndescribe('x', () => {})\n`;\n// describe('y')\n" });
  assert.deepEqual(['ui/cart.js', 'ui/own.js', 'ui/text.js'].map(karma), [true, false, false]);
  const bare = of({ 'shop/check_cart.py': 'import unittest\n\nclass A(unittest.TestCase):\n    pass\n', 'shop/cart.py': '"""\nimport unittest\n"""\nX = 1\n' });
  assert.deepEqual(['shop/check_cart.py', 'shop/cart.py', 'shop/test_more.py'].map(bare), [true, false, true]);
  assert.deepEqual(['A.java', 'B.java'].map(of({ 'A.java': 'package a;\nimport static org.junit.Assert.assertTrue;\nclass A {}\n', 'B.java': 'package a;\nclass B {}\n' })), [true, false]);
});

test('a regular expression in the settings, words within blocks, and what Ruby writes its tests with', () => {
  const play = of({ 'package.json': '{"devDependencies": {"@playwright/test": "1"}}', 'playwright.config.ts': "export default { projects: [{ testMatch: /.*\\.e2e\\.tsx?/ }] };\n" });
  assert.deepEqual(['web/login.e2e.ts', 'web/login.ts'].map(play), [true, false]);
  const vite = of({ 'package.json': '{"devDependencies": {"vitest": "1"}}', 'odd/a.ts': "describe('a', () => { describe('b', () => { it('c', () => {}); });\n  it('d', () => {});\n});\n", 'odd/b.ts': "const { it } = kit;\nit('d', () => {});\n", 'odd/c.ts': "rows.forEach((it) => {\n  it('x');\n});\n" });
  assert.deepEqual(['odd/a.ts', 'odd/b.ts', 'odd/c.ts'].map(vite), [true, false, false]);
  const ruby = of({ Gemfile: "gem 'rspec'\n", 'plugins/poll/spec/polls_spec.rb': "describe ::Poll do\nend\n", 'lib/a.rb': "describe = 1\n", 'plugins/b.rb': 'class ATest < ::ActiveSupport::TestCase\nend\n', 'lib/c.rb': 'class C < Cart\nend\n' });
  assert.deepEqual(['plugins/poll/spec/polls_spec.rb', 'lib/a.rb', 'plugins/b.rb', 'lib/c.rb'].map(ruby), [true, false, true, false]);
});

test('the command itself has to be the tool', () => {
  const runs = (script, files, dep = '"mocha": "1"') => files.map(of({ 'package.json': `{"devDependencies": {${dep}}, "scripts": {"x": "${script}"}}` }, ['src/a.js', 'checks/a.js', 'test/deep/a.js']));
  for (const other of ['npm install mocha src', 'echo mocha src', 'eslint --plugin mocha src', 'node app.js --test src', 'node src/a.js mocha checks']) assert.deepEqual(runs(other, ['src/a.js', 'checks/a.js', 'test/deep/a.js']), [false, false, false], other);
  for (const own of ['mocha checks', 'npx mocha checks', 'CI=1 mocha checks', 'cross-env CI=1 nyc --all mocha -r ./src/a.js checks', 'npm run build && ts-mocha checks', 'node --no-warnings node_modules/.bin/mocha checks', 'node ./node_modules/mocha/bin/mocha.js checks']) assert.deepEqual(runs(own, ['src/a.js', 'checks/a.js']), [false, true], own);
  assert.deepEqual(runs('node --import ./src/a.js --test', ['src/a.js', 'test/deep/a.js'], ''), [false, true]);
  assert.deepEqual(runs('ts-mocha checks', ['checks/a.js'], '"ts-mocha": "1"'), [true]);
  const vite = of({ 'package.json': '{"devDependencies": {"vitest": "1"}}', 'vite.config.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({});\n", 'build/shared.ts': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({});\n", 'odd/setup.ts': "import { vi } from 'vitest';\nvi.fn();\n" });
  assert.deepEqual(['vite.config.ts', 'build/shared.ts', 'odd/setup.ts'].map(vite), [false, false, true]);
});

test('other languages', () => {
  assert.deepEqual(['cart_test.go', 'cart.go'].map(of({})), [true, false]);
  const py = of({ 'requirements-dev.txt': 'pytest==8\n' });
  assert.deepEqual(['tests/test_cart.py', 'app/cart_test.py', 'tests/conftest.py', 'tests/helper.py'].map(py), [true, true, true, false]);
  assert.deepEqual(['checks/check_a.py', 'test_a.py'].map(of({ 'pytest.ini': '[pytest]\npython_files = check_*.py\n' })), [true, false]);
  assert.deepEqual(['shop/tests.py', 'shop/tests/test_a.py', 'shop/models.py'].map(of({ 'manage.py': '' })), [true, true, false]);
  assert.deepEqual(['api/src/test/java/A.java', 'api/src/main/java/ATest.java'].map(of({ 'api/pom.xml': '<project/>' })), [true, false]);
  assert.deepEqual(['Shop.Tests/A.cs', 'Shop/A.cs'].map(of({ 'Shop.Tests/Shop.Tests.csproj': '<PackageReference Include="Microsoft.NET.Test.Sdk" />', 'Shop/Shop.csproj': '<Project/>' })), [true, false]);
  assert.deepEqual(['spec/a_spec.rb', 'test/a_test.rb'].map(of({ Gemfile: "gem 'rspec-rails'\n" })), [true, true]);
  assert.deepEqual(['tests/Unit/ATest.php', 'tests/Helper.php'].map(of({ 'phpunit.xml': '<directory suffix="Test.php">./tests/Unit</directory>' })), [true, false]);
});

test('patterns, and a field of settings that are code', () => {
  assert.ok(toRegExp('**/?(*.)+(spec|test).[jt]s?(x)').test('a/b.test.tsx'));
  assert.ok(!toRegExp('./test/*.{js,cjs}'.slice(2)).test('test/a/b.js'));
  assert.equal(fieldOf('{ a: { b: [1, { c: 2 }], d: "x, }" } }', ['a', 'd']).trim(), '"x, }"');
  assert.equal(fieldOf('{ a: 1 }', ['b']), null);
});
