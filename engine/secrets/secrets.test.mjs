import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { find, hide, learn, restore, keeper } from './index.js';

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));

test('finds what the security engine finds (crate/src/secrets.rs runs the same cases)', () => {
  for (const c of cases) assert.deepEqual(find(c.text.join('')).map((f) => `${f.line} ${f.kind}`), c.finds, c.name);
});

test('nothing that is found is left, no line more or less, and what stands beside it stays', () => {
  for (const c of cases) {
    const text = c.text.join(''), out = hide(text), was = text.split('\n'), now = out.split('\n');
    for (const f of find(text)) if (f.kind !== 'private key') assert.ok(!out.includes(f.value), `${c.name}: ${f.kind}`);
    assert.equal(now.length, was.length, c.name);
    if (!c.finds.length) assert.equal(out, text, c.name);
    assert.equal(restore(out), text, 'and it can be put back');
  }
  assert.match(hide(cases[0].text.join('')), /^const a = "\[an AWS access key\]";\nconst g = '\[a GitHub token\]';\n/);
});

test('one value has one word, also where nothing beside it says what it is', () => {
  const v = 's3cret' + '-pass', out = hide(`mock('http://shop:${v}@proxy:3128');\nassert.ok(!key.includes('${v}'));\nconst db = 'postgres';\n`);
  assert.match(out, /^mock\('http:\/\/shop:(\[a password[^\]]*\])@proxy:3128'\);\nassert\.ok\(!key\.includes\('\1'\)\);\nconst db = 'postgres';\n$/);
});

test('what only names something stays, and so does code that looks for a key', () => {
  const text = "passwordInput: 'login-password-field',\nsecretName = 'AWS_SECRET_NAME'\nprivateKeyFile: '/run/secrets/shop-ed25519.pem',\nauthToken: 'window.api_token',\nif (/ghp_[a-z]+/.test(x)) warn('starts with sk_live_');\nconst url = 'https://user:pass@example.com';\npassword: await hash(input.password),\n";
  assert.equal(hide(text), text);
});

test('a memory of its own: what one has learned, another does not know', () => {
  const pass = 'q8Vt2' + 'LmZr9xW4p', a = keeper(), b = keeper();
  assert.equal(a.hide(`password = "${pass}"`), 'password = "[a password]"');
  assert.equal(a.hide(`it was ${pass}`), 'it was [a password]');
  assert.equal(b.hide(`it was ${pass}`), `it was ${pass}`);
  assert.equal(b.restore('[a password]'), '[a password]');
});

test('a text that is JSON is done inside, and what stands beside a path is text of that file', () => {
  const weak = 'tiger' + '77', { hide } = keeper(), sent = JSON.stringify({ files: [{ path: 'deploy/.env', content: `A=1\nDB_PASSWORD=${weak}\n` }] });
  assert.deepEqual(JSON.parse(hide({ text: sent }).text), { files: [{ path: 'deploy/.env', content: 'A=1\nDB_PASSWORD=[a password]\n' }] });
  const pretty = JSON.stringify({ a: 1 }, null, 2);
  assert.equal(hide(pretty), pretty, 'a file that somebody wrote keeps its form');
});
