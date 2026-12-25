import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { counting, find, keeper, ours, own } from './index.js';
import { QUESTION } from './judge.js';
import { texts } from './stand-in.mjs';

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

test('finds what the security engine finds (crate/src/secrets.rs runs the same cases)', () => {
  for (const c of cases) assert.deepEqual(find(c.text.join('')).map((f) => `${f.line} ${f.kind}`), c.finds, c.name);
});

/** A keeper that has asked about a value; the reader keeps what `keeps` names (by the line with its numbers) and clears the rest. */
async function judged(value, keeps = () => [], k = keeper()) {
  const asked = [];
  await k.ready(value, async (text) => { asked.push(text); return { json: JSON.parse(texts({ system: QUESTION, messages: [{ role: 'user', content: `\n${text}` }] }, keeps)) }; });
  return { ...k, asked };
}

test('a published form is hidden without asking, no line more or less, and it can be put back', async () => {
  for (const c of cases) {
    const text = c.text.join(''), { out, restore } = await judged(text), now = out(text);
    for (const f of find(text)) if (f.id && f.id !== 'private-key') assert.ok(!now.includes(f.value), `${c.name}: ${f.kind}`);
    assert.equal(now.split('\n').length, text.split('\n').length, c.name);
    assert.equal(restore(now), text);
  }
  const { hide } = keeper();
  assert.match(hide(cases[0].text.join('')), /^const a = "\[an AWS access key\]";\nconst g = '\[a GitHub token\]';\n/);
});

test('before anybody has judged, no text goes out: not in quotes, not in settings, not in a comment, a sentence or a command', async () => {
  // (weak ones and strong ones, in the places the old list did not know)
  const j = (...p) => p.join('');
  for (const [path, before, value, after] of [
    ['a.js', "login('admin', '", j('win', 'ter'), "');"], ['a.js', 'const password = "', j('Str0ng!test', 'Horse#91'), '";'], ['a.js', "const a1 = '", 'velvet', "';"],
    ['a.js', '// the password is ', j('marm', 'alade'), ''], ['a.js', '/* staging: deploy / ', j('kes', 'trel7'), ' */'], ['a.py', '# old key: ', j('b7Yc2', 'Qw9Lp'), ''],
    ['run.sh', 'mysql -u root -p', j('cinna', 'mon'), ' shop'], ['run.sh', 'curl -u admin:', j('tama', 'rind'), ' https://ci.shop.io'], ['Makefile', '\tredis-cli -a ', j('h3ron', '-lake'), ' flushall'],
    ['a.xml', '<user><password>', j('sun', 'flower'), '</password></user>'], ['README.md', 'Password: ', j('copper', '-kettle'), ''], ['a.json5', '  dbPass: ', j('zebra', '99'), ','],
    ['a.yml', 'secret: ', j('hun', 'ter2'), ''], ['.properties', 'X=', j('to', 'do1'), ''], ['a.properties', 'x.y=', j('a', 'Secret'), ''], ['a.json', '{"db":{"p":"', j('hun', 'ter2'), '"}}'],
    ['a.py', '"""Notes.\n\n    the box: ops / ', j('tangle', '-weed'), '\n    """\nx = 1'], ['ci.yml', 'jobs:\n  run: |\n    mysql -u root -p', j('dragon', 'fly'), ' shop'], ['a.java', '     * Old customers still send ', j('legacy', '-9f41'), ' here.\n     */'],
    ['', 'Rotate the key, it was ', j('Rk29', 'vtLm'), ''], ['a.js', 'exec(`sshpass -p ', j('Gr4', 'nite'), ' ssh ${host}`);'],
  ]) {
    const { out, restore } = keeper(), text = before + value + after, given = { path, content: text }, sent = out(given).content;
    assert.ok(!sent.includes(value), text);
    assert.equal(restore(sent), text);
    // and the reader who judges does not get to see it either
    const { asked } = await judged(given);
    assert.ok(asked.length && !asked[0].includes(value), text);
  }
});

test('what is cleared is shown, what is kept has its word, and nobody is asked twice', async () => {
  const src = "import { sign } from 'jsonwebtoken';\nconst a1 = 'velvet';\nexport const token = (d) => sign(d, a1);\nlogin('admin', 'winter7');\n", file = { path: 'a.ts', content: src };
  const k = keeper();
  k.learn(src, 'a.ts');
  const first = await judged(file, (l) => [.../(?:a1 = '|', ')\[(\d+): \d+\]/g[Symbol.matchAll](l)].map((m) => Number(m[1])), k);
  assert.equal(first.asked.length, 1);
  assert.equal(k.out(file).content, "import { sign } from 'jsonwebtoken';\nconst a1 = '[a secret]';\nexport const token = (d) => sign(d, a1);\nlogin('admin', '[a secret, no. 2]');\n");
  assert.equal((await judged(file, () => [], k)).asked.length, 0);
  // moved down, and numbered, it is the same place
  const moved = `${ours('a.ts, lines 8 to 12 of 20')}\n${src.split('\n').map((l, i) => ours`${own(String(i + 8).padStart(5))} ${l}`).join('\n')}`;
  assert.equal((await judged(moved, () => [], k)).asked.length, 0);
  assert.ok(!k.out(moved).includes('velvet') && k.out(moved).includes("'admin'"));
  // (a number that nobody said is one of a line is a text like any other)
  assert.ok(!k.out('8392 opens the back door').includes('8392') && !k.out(`FILE a.ts (M)\n 8392 ${src.split('\n')[1]}`).includes('8392'));
  assert.match(k.out(`FILE a.ts (M)\n    2 ${src.split('\n')[1]}`), /\n    2 const a1/);
  // three lines, each with one text and the same ones around it: three places
  const env = { path: 'x/app.properties', content: 'A=one1\nB=two2\nC=six6' };
  await judged(env, (l) => [.../^B=\[(\d+): /g[Symbol.matchAll](l)].map((m) => Number(m[1])), k);
  assert.equal(k.out(env).content, 'A=one1\nB=[a secret, no. 3]\nC=six6');
  // one value has one word, and is known wherever it stands
  assert.equal(k.hide('it was winter7'), 'it was [a secret, no. 2]');
});

test('a word of a comment is shown when a reader can guess it from its place, and no other', async () => {
  const noted = 'marm' + 'alade', file = { path: 'a.js', content: `// wait until the queue is empty, or ask karin: ${noted}\nrun();\n` };
  const say = (answers) => async (text) => { const nth = [...text.matchAll(/\[!(\d+): (\d+)\]/g)].map((m) => [Number(m[1]), Number(m[2])]); return { json: { clear: '1-99', words: nth.map(([n]) => `${n}n`).join(' '), stay: [], guesses: nth.map(([n, long]) => `${n}=${answers[long] ?? '-'}`).join('; ') } }; };
  const k = keeper();
  await k.ready(file, say({ 5: 'until|queue|empty', 4: 'then|wait', 2: 'is|or', 3: 'the|ask' }));
  assert.equal(k.out(file).content, '// wait until the queue is empty, or ask [a hidden text of 5 characters]: [a hidden text of 9 characters]\nrun();\n');
});

test('a piece that begins in the middle of a comment is known by its whole file', () => {
  const noted = 'osprey' + '-31', src = `/*\n  the feed is on box two\n  partner / ${noted}\n*/\nrun(feed);\n`, piece = `a.js, lines 3 to 5 of 6\n    3   partner / ${noted}\n    4 */\n    5 run(feed);`, k = keeper();
  k.learn(src, 'a.js');
  assert.ok(!k.out(piece).includes(noted) && k.out(piece).includes('run(feed);'));
});

test('a piece is asked about as the file it is of, also when a line of somebody else stands above it', async () => {
  const text = 'heron.py, lines 1 to 2 of 2\n    1 # the door code is marmalade\n    2 x = 1\n', k = keeper(), asked = [];
  await k.ready(text, async (t) => { asked.push(t); return { json: {} }; });
  // (a word of a comment is guessed, not cleared by the kind of word that fits)
  assert.match(asked[0], /^## heron\.py\n\s+# \[![^\n]* \[!\d+: 9\]$/m);
  assert.match(asked[0], /^x = \[\d+: 1\]$/m);
  assert.ok(!asked[0].includes('marmalade') && !asked[0].includes('door'));
});

test('.env files: the file and its comments never leave, a setting is asked about by its use, and its value is hidden everywhere, also the next time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-env-')), git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  const seed = "createUser('root', 'orange-9');\n", code = "listen(process.env.PORT);\nconnect('app', process.env.DB_PASSWORD);\n";
  const test = { path: 'a.test.js', content: "// the password on the box is admin\nlisten('3000');\nexpect(log).not.toContain('admin');\nexpect(log).not.toContain('orchid-7');\nexpect(log).not.toContain('orange-9');\n" };
  const gone = (text) => { for (const v of ['box is admin', "'admin'", 'orchid-7', 'orange-9']) assert.ok(!text.includes(v), v); };
  // a reader who takes the settings and the seed for secrets, and every text of the test for a label, until he is told that it is one of them
  const keeps = (l) => (/^\(number \d+: the very same text (?:is|could be) a secret/.test(l) ? [Number(/\d+/.exec(l)[0])] : /^DB_PASSWORD=|^createUser/.test(l) ? [Number(/\[(\d+): \d+\][^[]*$/.exec(l)[1])] : []);
  try {
    git('init', '-q');
    writeFileSync(join(dir, '.env'), '# Karin has the other one\nPORT=3000\nDB_PASSWORD=admin\nSPARE=orchid-7\n');
    writeFileSync(join(dir, 'app.js'), code); writeFileSync(join(dir, 'seed.js'), seed); writeFileSync(join(dir, 'a.test.js'), test.content);
    const k = keeper(); k.project(dir);
    k.learn('export const admin = 1;\n', 'roles.js');
    const { asked } = await judged([{ path: 'seed.js', content: seed }, test], keeps, k);
    gone(asked.join('\n'));
    for (const never of ['Karin', 'SPARE']) assert.ok(!asked.join('').includes(never), never);
    assert.ok(asked[0].includes('process.env.DB_PASSWORD'), 'its use stands beside the name');
    gone(k.out(test).content);
    assert.ok(k.out(test).content.includes("listen('3000')"));
    // the next run is only shown the test: what was found in it before is known again, and only the settings are asked about, for what
    // was said of those is written down nowhere
    const next = keeper(); next.project(dir);
    const again = (await judged(test, keeps, next)).asked;
    assert.equal(again.length, 1); assert.match(again[0], /DB_PASSWORD=/); assert.ok(!again[0].includes('a.test.js')); gone(again[0]);
    gone(next.out(test).content);
    // and no value is written down
    gone(readdirSync(join(dir, '.wrkr', 'readings')).map((f) => readFileSync(join(dir, '.wrkr', 'readings', f), 'utf8')).join(''));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a private key is known by its block: a first line, lines of base64, a last one, however short they are', () => {
  const line = 'MIIEow' + 'IBAAKC', first = '-----BEGIN RSA ' + 'PRIVATE KEY-----', last = '-----END RSA ' + 'PRIVATE KEY-----';
  for (const text of [`${first}\n${line}\nab==\n${last}\n`, `const k = '${first}\\n' +\n  '${line}\\n' +\n  'ab==\\n' +\n  '${last}';\n`, `KEY="${first}\\n${line}\\nab==\\n${last}"\n`]) {
    const { out, restore } = keeper(), now = out({ path: 'a.js', content: text }).content;
    assert.equal(find(text).length, 1, text);
    assert.ok(!now.includes(line) && !now.includes('ab=='), now);
    assert.equal(restore(now), text);
  }
  assert.deepEqual(find(`if (pem.startsWith('${first}')) {\n  read(pem);\n}\n`), []);
});

test('the name of a setting is shown on a numbered line too, and a file may have spaces in its name', async () => {
  const k = keeper(), file = 'conf/OAuth 1 test.yml';
  k.learn('consumerSecret: velvet-41\n# port of the box\n', file);
  const { asked } = await judged(`${ours(`${file}, lines 1 to 2 of 2`)}\n    1 consumerSecret: velvet-41\n    2 # port of the box\n`, () => [], k);
  assert.match(asked[0], new RegExp(`## ${file}\\n[^]*consumerSecret: \\[1: 9\\]`));
});

test('a text that only the hidden one beside it explains is asked about once more, when that one is shown', async () => {
  const k = keeper(), asked = [], text = { path: 'a.js', content: "headers.set('X-Drain-Token', 'velvet-41');\n" };
  await k.ready(text, async (t) => { asked.push(t); return { json: { guesses: '', words: '', clear: asked.length === 1 ? '1' : '', stay: [{ n: asked.length === 1 ? 2 : 1, says: asked.length === 1 ? 'unsure' : 'real', is: 'a token' }] } }; });
  assert.equal(asked.length, 2);
  assert.match(asked[1], /'X-Drain-Token', '\[1: 9\]'/);
  assert.match(k.out(text).content, /'X-Drain-Token', '\[a secret\]'/);
  // still not told: nobody asks for ever
  const other = keeper(); let n = 0;
  await other.ready(text, async () => { n++; return { json: { guesses: '', words: '', clear: n === 1 ? '1' : '', stay: [{ n: n === 1 ? 2 : 1, says: 'unsure', is: '' }] } }; });
  assert.equal(n, 2);
});

test('a text that is a secret elsewhere is shown only where somebody cleared it who was told so, also the next time', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wrkr-same-')), seed = { path: 'seed.js', content: "createUser('root', 'velvet-41');\n" }, label = { path: 'a.test.js', content: "expect(log).not.toContain('velvet-41');\n" }, all = [seed, label];
  try {
    for (const f of all) writeFileSync(join(dir, f.path), f.content);
    for (const [says, clears] of [['example', false], ['unsure', false], ['real', true]]) {
      rmSync(join(dir, '.wrkr'), { recursive: true, force: true });
      const k = keeper(), asked = []; k.project(dir);
      await k.ready(all, async (text) => {
        asked.push(text);
        const seeds = Number(/'\[(\d+): 9\]'\);/.exec(text.split('## seed.js')[1] ?? '')?.[1] ?? 0), here = Number(/toContain\('\[(\d+)/.exec(text)[1]), root = /createUser\('\[(\d+)/.exec(text)?.[1], shows = asked.length === 1 || clears;
        if (asked.length === 2) assert.ok(text.includes(`(number ${here}: the very same text ${says === 'unsure' ? 'could be' : 'is'} a secret at another place: a password in seed data)`), text);
        return { json: { guesses: '', words: '', clear: [root, shows ? here : null].filter(Boolean).join(', '), stay: [...(seeds ? [{ n: seeds, says, is: 'a password in seed data' }] : []), ...(shows ? [] : [{ n: here, says, is: 'the same password' }])] } };
      });
      assert.equal(asked.length, 2, 'who cleared it did not know');
      const next = keeper(); next.project(dir);
      await next.ready(all, async () => assert.fail('nobody is asked again'));
      for (const who of [k, next]) {
        assert.equal(who.out(label).content.includes('velvet-41'), clears);
        assert.ok(!who.out(seed).content.includes('velvet-41'));
        assert.equal(who.secretsIn('a.test.js', label.content).length, clears ? 0 : 1);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the numbers of a question are ours: a secret that is a number itself takes none out', async () => {
  const k = await judged("pin = '2'\n", (l) => [...l.matchAll(/'\[(\d+): 1\]'/g)].map((m) => Number(m[1]))), [q] = await keeper().pending("a = 'velvet'\nb = 'marmalade'\n");
  assert.match(k.hide("pin = '2'"), /'\[a secret\]'/);
  assert.equal(k.hide(q.text), q.text);
  assert.match(q.text, /\[!2: 6\]/);
});

test('no answer: nothing is cleared, nothing is sent', async () => {
  const text = "const a = 'velvet';", sent = [], body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: text }] });
  // (a refusal comes back in its own words)
  const refused = await keeper().sending('http://x/v1/messages', { method: 'POST', body }, async (_, init) => { sent.push(init.body); return new Response('no such key', { status: 401 }); });
  assert.deepEqual([refused.status, await refused.text()], [401, 'no such key']);
  // (each of those who waited for one question has it)
  const one = keeper(), all = await Promise.all([1, 2, 3].map(() => one.sending('http://x/v1/messages', { method: 'POST', body }, async () => new Response('no such key', { status: 401 })).then((r) => r.text())));
  assert.deepEqual(all, Array(3).fill('no such key'));
  for (const answer of [() => new Response(JSON.stringify({ content: [{ type: 'text', text: 'no' }] })), () => { throw new Error('gone'); }]) {
    await assert.rejects(keeper().sending('http://x/v1/messages', { method: 'POST', body }, async (_, init) => { sent.push(init.body); return answer(); }));
  }
  assert.equal(sent.length, 3, 'only the question about the texts went out');
  assert.ok(!sent.join('').includes('velvet'));
  // an answer that leaves one out keeps it hidden
  const k = keeper();
  await k.ready({ path: 'a.js', content: text }, async () => ({ json: { clear: '', stay: [] } }));
  assert.equal(k.out({ path: 'a.js', content: text }).content, "const a = '[a hidden text of 6 characters]';");
});

test('asking is a call like any other: what it can cost is said before, what it cost after', async () => {
  const said = [], body = JSON.stringify({ model: 'claude-sonnet-5-5', max_tokens: 9, messages: [{ role: 'user', content: "a = 'velvet'" }] });
  const model = async (_, init) => { const q = JSON.parse(init.body), t = texts(q); said.push(t ? `asks ${q.model}` : 'sends'); return new Response(JSON.stringify({ id: 'r', model: q.model, content: [{ type: 'text', text: t ?? '{}' }], usage: { input_tokens: 7, output_tokens: 2 } })); };
  await counting({ before: ({ model, input }) => { said.push(`may cost ${model} ${input > 100}`); return 'slip'; }, add: ({ usage }, slip) => said.push(`cost ${usage.input} ${usage.output} ${slip}`) }, () => keeper().sending('http://x/v1/messages', { method: 'POST', body }, model));
  assert.deepEqual(said, ['may cost claude-haiku-5-5 true', 'asks claude-haiku-5-5', 'cost 7 2 slip', 'sends']);
});

test('the same question in every form there is', async () => {
  for (const q of [{ model: 'm', response_format: { type: 'json_object' }, messages: [{ role: 'system', content: 'Read.' }, { role: 'user', content: "a = 'velvet'" }] }, { model: 'm', input: [{ role: 'developer', content: [{ type: 'input_text', text: 'Read.' }] }, { role: 'user', content: [{ type: 'input_text', text: "a = 'velvet'" }] }], text: { format: { type: 'json_schema' } } }, { requests: [{ custom_id: 'r0', params: { model: 'm', messages: [{ role: 'user', content: "a = 'velvet'" }] } }] }]) {
    const sent = [];
    await keeper().sending('http://x/v1/messages/batches', { method: 'POST', body: JSON.stringify(q) }, async (_, init) => {
      const b = JSON.parse(init.body), t = texts(b, (l) => [...l.matchAll(/'\[(\d+): \d+\]/g)].map((m) => Number(m[1]))); sent.push(init.body);
      return new Response(JSON.stringify(b.input ? { output: [{ content: [{ type: 'output_text', text: t }] }] } : b.response_format ? { choices: [{ message: { content: t } }] } : { content: [{ type: 'text', text: t }] }));
    });
    assert.equal(sent.length, 2);
    assert.ok(sent[1].includes("= '[a secret]'"), sent[1]);
  }
});

test('a memory of its own: what one has learned, another does not know', () => {
  const key = 'npm_' + 'a7Kd2Rm9Xq4Vb8Tn3Ws6Yh1Zc5Lf0PgQw2Er', a = keeper(), b = keeper();
  a.learn(`t = "${key}"`);
  assert.equal(a.hide(`it was ${key.slice(0, 40)}`), 'it was [an npm token]');
  assert.equal(b.restore('[an npm token]'), '[an npm token]');
});
