// The piece of the code by which a text is judged (statement.js, piece.js), and the second look at it (index.js `verdict`).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { counting, keeper } from './index.js';
import { MUCH } from './piece.js';
import { prepare, statements, waits } from './statement.js';

/** The statement around a text and the uses of its name, as a reader sees them. */
async function piece(path, text, word) {
  await prepare(path);
  const at = text.indexOf(word), g = statements(text, path).of(at, at + word.length), said = (parts) => parts.map((p) => (p ? text.slice(...p) : '...')).join('').replace(/\s+/g, ' ');
  return [said(g.parts), ...g.uses.map((u) => said(u.parts))];
}
/** A reader who looks at each number in its own piece: say(piece, n) is 'none', 'real', 'example' or 'unsure'. It keeps what it was asked. */
function reader(say) {
  const asked = [];
  const ask = async (text) => {
    asked.push(text);
    const stay = [], clear = [], words = [];
    for (const p of text.split(/\n(?=--\n|## )/)) for (const [, kind, n] of p.matchAll(/\[([?!]?)(\d+): \d+\]/g)) { const says = say(p, Number(n)); if (says === 'none') (kind ? words : clear).push(kind ? `${n}n` : n); else stay.push({ n: Number(n), says, is: 'what the test says' }); }
    return { json: { words: words.join(' '), guesses: '', clear: clear.join(', '), stay } };
  };
  return { ask, asked };
}
const file = (content, path = 'a.js') => ({ path, content });

test('a statement is shown with what is done with the name it gives, in every language there is a grammar for', async () => {
  const cases = {
    'a.js': ["const tail = 'marmalade';\nfunction f(b) { big(); return createHmac('sha256', tail).update(b); }\n", /^const tail = 'marmalade';$/, /^createHmac\('sha256', tail\)/],
    'a.ts': ["const tail: string = 'marmalade';\nif (given === tail) { open(1); more(); }\n", /^const tail: string = 'marmalade';$/, /^if \(given === tail\) \{ open\(1\); \.\.\. \}$/],
    'a.tsx': ["const tail = 'marmalade';\nexport const A = () => <Login code={tail} other={1} />;\n", /^const tail = 'marmalade';$/, /code=\{tail\}/],
    'a.vue': ["<template><p>a</p></template>\n<script>\nconst tail = 'marmalade';\nlogin(tail);\n</script>\n", /^const tail = 'marmalade';$/, /^login\(tail\)$/],
    'a.py': ["def f(r):\n    tail = 'marmalade'\n    if r.word == tail:\n        open_door(r)\n        more()\n", /^tail = 'marmalade'$/, /^if r\.word == tail: open_door\(r\) \.\.\.$/],
    'a.go': ['package a\nfunc f(r R) {\n tail := "marmalade"\n sign(r, tail)\n}\n', /^tail := "marmalade"$/, /^sign\(r, tail\)$/],
    'a.rs': ['fn f(r: R) {\n let tail = "marmalade";\n sign(r, tail);\n}\n', /^let tail = "marmalade";$/, /^sign\(r, tail\)$/],
    'a.java': ['class A { void f(R r) { String tail = "marmalade"; r.sign(tail); } }', /^String tail = "marmalade";$/, /sign\(tail\)/],
    'a.rb': ["def f(r)\n  tail = 'marmalade'\n  sign(r, tail)\nend\n", /^tail = 'marmalade'$/, /^sign\(r, tail\)$/],
    'a.php': ["<?php\nfunction f($r) { $tail = 'marmalade'; sign($r, $tail); }", /^\$tail = 'marmalade';$/, /^sign\(\$r, \$tail\)$/],
    'a.cs': ['class A { void F(R r) { var tail = "marmalade"; Sign(r, tail); } }', /^var tail = "marmalade";$/, /^Sign\(r, tail\)$/],
    'a.kt': ['fun f(r: R) {\n val tail = "marmalade"\n if (r.word == tail) {\n  openDoor(r)\n  more()\n }\n}\n', /^val tail = "marmalade"$/, /^if \(r\.word == tail\) \{ openDoor\(r\) \.\.\. \}$/],
    'a.swift': ['func f(r: R) {\n let tail = "marmalade"\n sign(r, tail)\n}\n', /^let tail = "marmalade"$/, /^sign\(r, tail\)$/],
    'a.c': ['void f(R r) { char *tail = "marmalade"; sign(r, tail); }', /^char \*tail = "marmalade";$/, /^sign\(r, tail\)$/],
  };
  for (const [path, [text, says, use]] of Object.entries(cases)) { const [s, ...uses] = await piece(path, text, 'marmalade'); assert.match(s, says, path); assert.ok(uses.some((u) => use.test(u)), `${path}: ${uses.join(' | ')}`); }
});

test('a name is followed, not a word: another variable of the same name, another field are left out, and the fields beside the text stay', async () => {
  const text = "function a() { const tail = 'marmalade'; sign(tail); }\nfunction b() { const tail = 1; draw(tail); }\nconst cfg = { colour: 'red', pass: 'orchid' };\npaint(cfg.colour);\nlogin(cfg.pass);\nsend(cfg);\n";
  assert.deepEqual((await piece('a.js', text, 'marmalade')).slice(1), ['sign(tail)']);
  assert.deepEqual(await piece('a.js', text, 'orchid'), ["const cfg = { colour: 'red', pass: 'orchid' };", 'login(cfg.pass)', 'send(cfg)']);
});

test('an answer belongs to one place in one state of one file: lines that look alike are each asked about, and a changed file again', async () => {
  // (each line looks the same with its texts hidden, and one of them is another thing)
  const text = "put('REGION', 'one-owl');\nput('ZIPPED', 'two-owl');\nput('DBWORD', 'red-owl');\nput('COLOUR', 'six-owl');\n";
  for (const only of [2, 4, 6, 8]) {
    const k = keeper(), r = reader((p, n) => (n === only ? 'none' : 'unsure'));
    await k.ready([file(text)], r.ask);
    assert.equal((r.asked[0].match(/\[\d+: 7\]/g) ?? []).length, 4, r.asked[0]);
    assert.deepEqual(k.out(file(text)).content.match(/[a-z]+-owl/g), [text.match(/[a-z]+-owl/g)[only / 2 - 1]], 'what was cleared at one of them is shown there and nowhere else');
  }
  const k = keeper(), one = reader(() => 'none');
  await k.ready([file(text)], one.ask);
  const n = one.asked.length;
  await k.ready([file(text)], one.ask);
  assert.equal(one.asked.length, n, 'the same file in the same state');
  assert.ok(!/owl/.test(k.out(file(text.replace('red-owl', 'our-owl'))).content), 'another text at the same place');
  assert.ok(!/owl/.test(k.out(file(text.split('\n').slice(1).join('\n'))).content), 'the line above it is gone');
  assert.ok(!/owl/.test(k.out(file(text, 'b.js')).content), 'another file');
});

test('what a reader could not tell is looked at once more with what was cleared beside it, and nothing is shown that still has a question open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-look-')), text = "await enter('orchid', 'marmalade');\n";
  // nothing tells what the second one is until the first can be read; `then` is what it is
  const say = (then) => (p, n) => (/enter\('orchid', '\[\??\d+/.test(p) ? then : p.includes(`enter('[${n}: `) ? 'none' : 'unsure');
  try {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const k = keeper(), r = reader(say('real')); k.project(dir); k.learn(text, 'a.js');
    await k.ready([file(text)], r.ask);
    assert.equal(r.asked.length, 2);
    assert.ok(!/orchid|marmalade/.test(r.asked[0]), 'the first look sees neither');
    assert.match(r.asked[1], /enter\('orchid', '\[/); assert.ok(!r.asked[1].includes('marmalade'));
    assert.match(k.out(file(text)).content, /^await enter\('orchid', '\[a secret\]'\);/);
    await k.ready([file(text)], r.ask);
    assert.equal(r.asked.length, 2, 'and nobody is asked again');
    // the next run knows it by what was kept
    const next = keeper(), other = reader(() => 'none'); next.project(dir); next.learn(text, 'a.js');
    await next.ready([file(text)], other.ask);
    assert.equal(other.asked.length, 0);
    assert.ok(!next.out(file(text)).content.includes('marmalade'));
    const fine = keeper(), f = reader(say('none'));
    await fine.ready([file(text)], f.ask);
    assert.equal(fine.out(file(text)).content, text);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('what was cleared with another text beside it is hidden again when that one turns out to be a secret', async () => {
  const text = "enter('orchid', 'marmalade');\n", k = keeper(), r = reader((p, n) => (/enter\('orchid'/.test(p) || p.includes(`enter('[${n}: `) ? 'none' : 'unsure'));
  await k.ready([file(text)], r.ask);
  assert.equal(k.out(file(text)).content, text);
  const hide = reader(() => 'real');
  await k.ready([file("password = 'orchid';\n", 'b.js')], hide.ask);
  assert.ok(!/orchid|marmalade/.test(k.out(file(text)).content));
});

test('it ends with a reader who says something else each time', async () => {
  const words = ['orchid', 'marmalade', 'thistle', 'bramble'], text = `enter('${words.join("', '")}');\nput('orchid', 'one');\n`;
  for (let seed = 1; seed < 60; seed++) {
    let x = seed; const says = () => ['none', 'unsure', 'unsure', 'example'][(x = (x * 48271) % 2147483647) % 4], k = keeper(), r = reader(says);
    await k.ready([file(text)], r.ask);
    assert.ok(r.asked.length <= 7, `${r.asked.length} questions`);
    const now = k.out(file(text)).content, first = r.asked.length;
    await k.ready([file(text)], r.ask);
    assert.equal(r.asked.length, first); assert.equal(k.out(file(text)).content, now);
  }
});

test('what a text stands in is shown: the fields beside it, the head of its function, the comment above', async () => {
  const text = "// The old one, see the wiki.\nexport function dbPassword(env) {\n  if (env === 'live') {\n    // for the owl\n    return 'marmalade';\n  }\n}\nconst list = [{ name: 'REGION', value: 'orchid', at: { deep: 'x' } }];\n";
  const r = reader(() => 'unsure');
  await keeper().ready([file(text)], r.ask);
  const of = (n) => r.asked[0].split(/\n--\n/).find((p) => new RegExp(`\\[\\d+: ${n}\\]`).test(p) && !/^\/\//.test(p.split('\n').at(-1)));
  assert.match(of(9), /^\/\/ .*\nexport function dbPassword\(env\) \.\.\.\nif \(env === '\[.*: 4\]'\) \.\.\.\n\/\/ .*\nreturn '\[\d+: 9\]';/m);
  assert.match(of(6), /\{ name: '\[\d+: 6\]', value: '\[\d+: 6\]', at: \.\.\. \}/);
});

test('a word that is a name of the project is asked about by its place in a command and in a text of the code, and read in a sentence', async () => {
  const code = file('export const gateway = 1;\nenter("gateway", "one gateway");\n'), k = keeper(), r = reader(() => 'unsure');
  k.learn(code.content, code.path);
  const list = [file('#!/bin/sh\nlogin --user ann --password gateway\n# the gateway is new\n', 'run.sh'), code];
  await k.ready(list, r.ask);
  const all = r.asked.join('');
  assert.match(all, /--\[!\d+: 8\] \[\?\d+: 7\]$/m); assert.match(all, /enter\("\[\d+: 7\]", "\[\?\d+: 3\] \[\?\d+: 7\]"\)/); assert.match(all, /# \[!\d+: 3\] gateway /);
  assert.ok(!/password gateway|enter\("gateway/.test(k.out(list).map((f) => f.content).join('')));
});

test('a text over several lines, a pattern, a list of words and what stands between tags are texts too, in a language with a grammar and without', async () => {
  const cases = {
    'a.rb': "a = \"one\n marmalade two\"\nb = %w[thistle bramble]\nc = <<~X\n  the orchid here\nX\nd = /heron/\n=begin\nstoat\n=end\n",
    'a.php': "<p>marmalade</p>\n<?php $a = <<<X\nthistle\nX;\n$b = 'one\nbramble';\n",
    'a.jsx': "export const A = () => <p title=\"x\">marmalade <b>thistle</b></p>;\nconst r = /orchid/;\n",
    'a.vue': "<template>\n<p class=\"x\">marmalade {{ name }}</p>\n</template>\n<script>\nconst a = `one\nthistle`;\n</script>\n",
    'a.rs': "fn f() { let a = r#\"one\nmarmalade\"#; let b = \"two\nthistle\"; }\n",
    'a.go': "package a\nvar a = `one\nmarmalade`\n",
    'a.sql': "insert into a values ('one', 'two\nmarmalade');\n",
    'a.scala': "val a = \"\"\"one\nmarmalade\"\"\"\n",
    'a.erb': "<p>marmalade <%= name %></p>\n",
    'a.astro': "---\nconst a = 'thistle';\n---\n<p>marmalade {name}</p>\n",
    'a.css': ".a { content: 'one\\\nmarmalade'; }\n",
  };
  for (const [path, text] of Object.entries(cases)) for (const answers of [() => 'unsure', null]) {
    const k = keeper();
    if (answers) await k.ready([file(text, path)], reader(answers).ask);
    // (and before the grammar is there, when nobody was asked)
    assert.doesNotMatch(k.out(file(text, path)).content, /marmalade|thistle|bramble|orchid|heron|stoat/, path);
  }
});

test('a reader who leaves a number out at the second look is not asked for ever', async () => {
  const k = keeper(), r = reader((p, n) => (n === 1 ? 'none' : 'unsure')); let n = 0;
  await k.ready([file("enter('orchid', 'marmalade');\n")], async (t) => (n++ ? { json: {} } : r.ask(t)));
  assert.equal(n, 2);
  assert.match(k.out(file("enter('orchid', 'marmalade');\n")).content, /^enter\('orchid', '\[a hidden text/);
});

test('when nobody pays for a second look the text stays hidden, that is counted, and the question goes on; for a first look nothing is sent', async () => {
  const text = "enter('orchid', 'marmalade');\n", body = JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 9, messages: [{ role: 'user', content: `FILE a.js\n${text}` }] });
  const run = async (looks) => {
    const k = keeper(), r = reader((p, n) => (p.includes('orchid') || p.includes(`enter('[${n}: `) ? 'none' : 'unsure')), sent = [], open = [];
    k.learn(text, 'a.js');
    const pays = { add() {}, lost() {}, unsettled: (n) => open.push(n), before: async () => { if (looks-- <= 0) throw new Error('the budget is used up'); } };
    const request = async (url, init) => { const q = JSON.parse(init.body); if (JSON.stringify(q.system ?? '').includes('You get pieces of the files')) return Response.json({ content: [{ text: JSON.stringify((await r.ask(q.messages[0].content)).json) }], usage: {} }); sent.push(init.body); return Response.json({ content: [{ text: 'fine' }] }); };
    let failed = null;
    try { await counting(pays, () => k.sending('https://model.example/v1/messages', { method: 'POST', body }, request)); } catch (e) { failed = e.message; }
    return { sent, open, failed };
  };
  const none = await run(0);
  assert.equal(none.sent.length, 0); assert.match(none.failed, /budget/);
  const one = await run(1);
  assert.equal(one.sent.length, 1); assert.deepEqual(one.open, [1]);
  assert.ok(one.sent[0].includes('orchid') && !one.sent[0].includes('marmalade'));
  const all = await run(9);
  assert.deepEqual(all.open, []); assert.ok(all.sent[0].includes('marmalade'));
});

test('uses in other files stand in the piece when somebody has the graph open, and where nobody looked that is said', async () => {
  const text = "export const tail = 'marmalade';\n", alone = reader(() => 'unsure'), k = keeper();
  await k.ready([file(text)], alone.ask);
  assert.match(alone.asked[0], /\(whether other files use `tail` is not known\)/);
  const def = { path: 'a.js', name: 'tail', start: 1, end: 1 }, there = "import { tail as t } from './a.js';\nexport const sign = (b) => createHmac('sha256', t).update(b);\n";
  const ask = async (users, having, text = "export const tail = 'marmalade';\n") => { const k = keeper(), r = reader(() => 'unsure'); k.graph({ defsIn: (p) => (p === 'a.js' ? [def] : []), users: () => users, read: (p) => (p === 'b.js' ? there : null), having: having && (async () => new Map([['tail', new Set(having)]])) }); await k.ready([file(text)], r.ask); return r.asked[0]; };
  const seen = await ask({ uses: [{ from: { path: 'b.js' }, line: 2 }], refs: [], unseen: [] }, ['a.js', 'b.js']), none = { uses: [], refs: [], unseen: [] };
  assert.match(seen, /> b\.js: .*createHmac\('\[hidden: 6\]', t\)/); assert.ok(!/not seen here|not known/.test(seen));
  // that there is no other use is said only when a search for the name found none
  assert.match(await ask(none, ['a.js']), /\(no other file has the name `tail`\)/);
  assert.match(await ask(none, ['a.js', 'c.js']), /\(1 more file has the name `tail`, what they do with it is not seen here\)/);
  assert.match(await ask(none), /not known/);
  for (const given of ["const tail = 'marmalade';\nexport { tail as t };\n", "const tail = 'marmalade';\nmodule.exports = tail;\n", "const tail = 'marmalade';\nexport default tail;\n"]) assert.match(await ask(none, ['a.js'], given), /under another name, that is not seen here/, given);
  assert.match(await ask(none, ['a.js'], "const tail = 'marmalade';\nexport { tail };\n"), /no other file has the name/);
});

test('a use in a file whose grammar is not loaded yet is there for every word of the text, not for the first alone', async () => {
  const there = 'fun sign(t: String): ByteArray {\n  return mac(tail, t)\n}\n', k = keeper(), r = reader(() => 'unsure');
  k.graph({ defsIn: (p) => (p === 'a.js' ? [{ path: p, name: 'tail' }] : []), users: () => ({ uses: [{ from: { path: 'b.kt' }, line: 2 }], refs: [], unseen: [] }), read: (p) => (p === 'b.kt' ? there : null) });
  await k.ready([file("export const tail = 'marmalade thistle bramble';\n")], r.ask);
  assert.match(r.asked[0], /> b\.kt: .*mac\(tail, t\)/);
});

test('what was looked at before its grammar was there is asked about with it', async () => {
  const text = file('<?php\n$tail = "marmalade";\nmac($tail);\n', 'early.php'), k = keeper(), r = reader(() => 'unsure');
  k.out(text);
  await k.ready([text], r.ask);
  assert.match(r.asked[0], /^\$tail = "\[1: 9\]";\n  > mac\(\$tail\)/m);
});

test('two files in one question are two pieces, each under its name, and one from below the other is marked as another', async () => {
  const r = reader(() => 'none');
  await keeper().ready([file("one('orchid');\ntwo('thistle');\n"), file("three('marmalade');\n", 'b.js')], r.ask);
  assert.match(r.asked[0], /^## a\.js\none\('\[1: 6\]'\);\n\n--\ntwo\('\[2: 7\]'\);\n\n## b\.js\nthree\('\[3: 9\]'\);\n/);
});

test('a piece too long to be read with care is not asked about, and its text stays hidden', async () => {
  const text = `const page = f(${'a, '.repeat(MUCH / 3)}'marmalade');\n`, k = keeper(), r = reader(() => 'none');
  await k.ready([file(text)], r.ask);
  assert.equal(r.asked.length, 0);
  assert.ok(!k.out(file(text)).content.includes('marmalade'));
});

test('a piece that would be too long with the texts that were cleared in it is not looked at a second time: hidden', async () => {
  const text = `const page = '${'x'.repeat(MUCH)}' + 'marmalade';\n`, k = keeper(), r = reader((p, n) => (n === 1 ? 'none' : 'unsure'));
  await k.ready([file(text)], r.ask);
  assert.ok(r.asked.every((q) => q.length < MUCH));
  assert.ok(!k.out(file(text)).content.includes('marmalade'));
});

test('a grammar is loaded for the languages in the question, and for no other', async () => {
  // (a process of its own: this one has them all)
  const code = "import { keeper } from './index.js'; import { waits } from './statement.js'; await keeper().ready([{ path: 'a.py', content: \"x = 'marmalade'\\n\" }], async () => ({ json: { clear: '1', stay: [], words: '', guesses: '' } })); console.log(['a.py', 'a.rs', 'a.js', 'a.kt'].map(waits).join());";
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('.', import.meta.url), encoding: 'utf8' }).trim(), 'false,true,true,true');
  assert.equal(waits('a.txt'), false);
});
