// What may be kept: clean, hidden or unknown, and never a secret in what comes back or in a question.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keeper, ours, own, vouch } from './index.js';

/** A reader that says of each number what `says(line, length, piece)` says: '' for cleared, 'real' or 'unsure', or for a word that has to be guessed the word. It guesses these names of fields. */
const NAMES = ['user', 'city', 'note', 'on', 'town', 'name', 'password', 'headers', 'accept', 'body', 'login', 'phrase', 'pin', 'echo', 'number', 'hello'];
const reader = (says, seen = []) => async (text) => {
  seen.push(text);
  const clear = [], stay = [], guesses = [], words = [];
  for (const l of text.split('\n')) for (const m of l.matchAll(/\[([?!]?)(\d+): (\d+)\]/g)) {
    const got = says(l, Number(m[3]), m[1]) ?? '';
    if (m[1] === '!') guesses.push(`${m[2]}=${got || (l.includes(`${m[0]}": `) && NAMES.filter((x) => x.length === Number(m[3])).join('|')) || '-'}`); else if (got) stay.push({ n: Number(m[2]), says: got, is: 'signs somebody in' }); else (m[1] ? words : clear).push(`${m[2]}${m[1] && 'n'}`);
  }
  return { json: { guesses: guesses.join('; '), words: words.join(' '), stay, clear: clear.join(', ') } };
};
const askedNothing = async () => { throw new Error('nobody should be asked'); };
const holds = (kept, ...secrets) => { const t = JSON.stringify(kept); for (const s of secrets) assert.ok(!t.includes(s), `${s} is in ${t}`); };

test('a value is unknown until somebody was asked, and the name above it is told', async () => {
  const k = keeper(), answer = { user: { city: 'Vienna', note: null, on: true } };
  const first = k.mayKeep(answer);
  assert.equal(first.is, 'unknown');
  assert.match(first.why, /^Nobody could tell yet/);
  holds(first, 'Vienna');
  const seen = [], then = await k.askKeep(answer, {}, reader(() => '', seen));
  assert.deepEqual([then.is, then.value, then.why], ['clean', answer, '']);
  assert.ok(seen.every((t) => !t.includes('Vienna')));
  assert.match(seen.at(-1), /"city": "\[\?\d+: 6\]"/, 'a name is cleared before what stands under it is asked about');
  assert.equal(k.mayKeep(structuredClone(answer)).is, 'clean', 'nobody is asked twice about the same');
  // what was said of one answer says nothing of another, however alike they are: "code" is a country here and opens a door there
  for (const [other, from] of [[{ user: { city: 'Zagreb', note: null, on: true } }], [{ user: { town: 'Vienna' } }], [answer, { name: 'POST /me/second-step' }]]) assert.equal(k.mayKeep(other, from).is, 'unknown');
});

test('what a reader calls a secret is hidden at once wherever it stands afterwards', async () => {
  const k = keeper(), says = (l, n) => (n === 9 ? 'real' : '');
  const got = await k.askKeep({ name: 'anna', password: 'stoat-ink' }, {}, reader(says));
  assert.equal(got.is, 'hidden');
  assert.deepEqual(got.hidden, [{ at: ['password'], kind: 'signs somebody in', says: 'real' }]);
  assert.match(got.why, /^Taken out: signs somebody in \(password\)\.$/);
  holds(got, 'stoat-ink');
  assert.ok(got.clean.includes('anna'));
  const log = k.mayKeep('could not sign in with stoat-ink', { name: 'log line' });
  assert.equal(log.is, 'unknown');
  assert.equal(log.hidden.length, 1);
  holds(log, 'stoat-ink');
});

test('a password that was sent does not become clean when a service gives it back', async () => {
  const k = keeper(), sent = { headers: { accept: 'text/plain' }, body: { login: 'anna', phrase: 'quiet otter lamp', pin: 4471 } };
  const says = (l, n, sign) => (/"(phrase|pin)": /.test(l) ? (sign === '!' ? '' : 'real') : '');
  const approved = await k.askKeep(sent, {}, reader(says));
  assert.notEqual(approved.is, 'clean');
  holds(approved.clean, 'otter', '4471');
  // (every place of the answer is cleared by whoever is asked: "echo" says nothing)
  const answer = { echo: 'quiet otter lamp', number: 4471, hello: 'anna' };
  for (const keep of [k, keeper()]) {   // also in another process, that knows only what it is given
    await keep.askKeep({ echo: 'plain words here', number: 1234, hello: 'otto' }, {}, reader((l, n, sign) => (sign === '!' ? 'plain|words|here' : '')));
    const back = await keep.askKeep(answer, { sent, clean: approved.clean }, reader(() => ''));
    assert.notEqual(back.is, 'clean');
    holds(back, 'otter', '4471');
    assert.equal(back.value.hello, 'anna');
  }
});

test('whole texts that were sent and clean are no news in the answer, single words of them are', () => {
  const clean = ['Order for Anna Berg is on its way', 'anna@example.org', '42'];
  const k = keeper(), may = (v) => k.mayKeep(v, { clean }).is;
  assert.equal(may('Order for Anna Berg is on its way'), 'clean');
  assert.equal(may('"Order for Anna Berg is on its way!"'), 'clean');
  assert.equal(may('Berg'), 'unknown');
  assert.equal(may('42'), 'unknown', 'one word says nothing about where it stands');
  // "postman" is a user, and a password under another name
  const sent = { user: 'postman', note: 'Order for Anna Berg' }, back = keeper().mayKeep({ user: 'postman', pass: 'postman', note: 'postman', echo: 'Order for Anna Berg' }, { sent, clean: ['user', 'postman', 'note', 'Order for Anna Berg'] });
  assert.deepEqual(back.value, { user: 'postman', '[a hidden text of 4 characters]': '[a hidden text of 7 characters]', note: '[a hidden text of 7 characters]', '[a hidden text of 4 characters, no. 2]': '[a hidden text of 5 characters] [a hidden text of 3 characters] [a hidden text of 4 characters] [a hidden text of 4 characters]' });
  assert.equal(may('421'), 'unknown');
  assert.equal(may('42-kiwi'), 'unknown');
  const more = k.mayKeep('Order for Anna Berg is on its way, code zebra', { clean });
  assert.equal(more.value, 'Order for Anna Berg is on its way, [a hidden text of 4 characters] [a hidden text of 5 characters]');
});

test('a name in the code clears the name of a field and never the value under one', () => {
  const k = keeper();
  k.learn('const postgres = open(); const password = read();\n', 'db.js');
  const got = k.mayKeep({ password: 'postgres' });
  assert.deepEqual(got.value, { password: '[a hidden text of 8 characters]' });
  assert.deepEqual(got.open, [{ at: ['password'] }]);
  // a name that nobody knows can be a secret too, and is told nowhere
  const map = k.mayKeep({ 'zebra-token-1': 'a', 'zebra-token-2': 'b' });
  holds(map, 'zebra');
  assert.equal(Object.keys(map.value).length, 2, 'no field gets lost');
});

test('of a text in a file the whole file is known', async () => {
  const k = keeper(), whole = 'const open = (key) => sign(key);\nopen("tangle-river");\nconst title = "Shop";\n';
  const got = await k.askKeep('open("tangle-river");', { path: 'a.js', whole }, reader((l) => (l.startsWith('open(') ? 'real' : '')));
  assert.deepEqual(got.hidden, [{ at: [], kind: 'signs somebody in', says: 'real' }]);
  assert.equal(got.value, 'open("[a secret]");');
  assert.match(k.mayKeep('const title = "Shop";', { path: 'a.js', whole }).is, /unknown/);
});

test('a word in a text of no file is guessed, and only the word that was guessed is clean', async () => {
  const k = keeper(), says = (l, n, sign) => (sign === '!' ? { 3: 'the', 5: 'admin|login', 2: 'is' }[n] : '');
  assert.equal((await k.askKeep('the login is admin', {}, reader(says))).is, 'clean');
  const other = await k.askKeep('the login is zebra', {}, reader(says));
  assert.equal(other.is, 'unknown');
  holds(other, 'zebra');
});

test('facts, pictures, our own fields, and what has no form', () => {
  const k = keeper(), at = (v, from) => k.mayKeep(v, from);
  const url = at({ url: 'postgres://shop:gravel-9@db/shop' }, { wrote: ['url'] });
  assert.equal(url.is, 'hidden');
  holds(url, 'gravel-9');
  assert.equal(at({ digest: { 'a.go': 'sha256:00ff' }, kind: 'x' }, { wrote: ['digest', 'kind'] }).is, 'clean');
  assert.equal(at({ kind: 'x' }, { wrote: ['digest'] }).is, 'unknown');
  for (const picture of [Buffer.from([1, 2, 3]), 'iVBORw0KGgoAAAANSUhEUg', 'data:image/png;base64,AAAA', { type: 'image', data: 'QUJD' }]) { const got = at({ shot: picture }, { wrote: ['shot'] }); assert.equal(got.is, 'unknown'); assert.match(JSON.stringify(got.value), /a picture or a file/); }
  const circle = {}; circle.me = circle;
  assert.deepEqual([at(circle).is, at(circle).value], ['unknown', null]);
  assert.match(at('a '.repeat(1_100_000)).why, /too long/);
  // JSON in a text is read as what it is
  const inner = at({ body: JSON.stringify({ secret: 'plum-harbor' }) });
  assert.equal(typeof inner.value.body, 'string');
  assert.equal(inner.open.at(-1).at.length, 2);
  holds(inner, 'plum-harbor');
  assert.deepEqual([at(null).is, at(true).is, at('').is, at({}).is], ['clean', 'clean', 'clean', 'clean']);
});

test('a reader that gives no answer: unknown, with what went wrong for the caller', async () => {
  const got = await keeper().askKeep({ a: 'zebra' }, {}, askedNothing);
  assert.equal(got.is, 'unknown');
  assert.match(got.why, /The reader that was asked gave no answer\.$/);
  assert.match(got.failed.message, /nobody should be asked/);
});

test('in a long list many texts stand at one place: what hides one of them hides all', async () => {
  const k = keeper({ writes: false }), list = ['apple', 'grape', 'melon', 'peach', 'lemon', 'berry', 'zebra', 'olive', 'mango', 'guava'], file = `export const all = [\n${list.map((x) => `  '${x}',`).join('\n')}\n];\n`;
  k.learn(file, 'list.js');
  let n = 0;
  await k.ready({ path: 'list.js', content: file }, reader((l, size) => (size === 5 && ++n === 7 ? 'real' : '')));
  const out = k.out({ path: 'list.js', content: file }).content;
  assert.ok(!out.includes('zebra'), out);
});

test('a clean text that comes back is known under its own name only, also when nobody can tell the names', () => {
  const back = (sent, value, clean) => keeper().mayKeep(value, { sent, clean }).value;
  assert.deepEqual(Object.values(back({ user: 'postman' }, { pass: 'postman' }, ['postman'])), ['[a hidden text of 7 characters]']);
  assert.deepEqual(Object.values(back({ user: 'postman' }, { user: 'postman' }, ['postman', 'user'])), ['postman']);
  assert.deepEqual(back({ phone: { code: '4711' } }, { door: { code: '4711' } }, ['phone', 'code', '4711', 'door']), { '[a hidden text of 4 characters]': { code: '[a hidden text of 4 characters]' } });
  assert.deepEqual(back({ phone: { code: '4711' } }, { code: '4711' }, ['phone', 'code', '4711']), { code: '4711' });
});

test('what the caller calls a value is told as far as the wrkr said it or the code has it', async () => {
  const seen = [], ask = reader(() => '', seen), k = keeper();
  await k.askKeep({ user: 'x' }, { name: 'GET /reset/velvet-41' }, ask);
  await k.askKeep({ user: 'x' }, { name: ours`the answer to ${own('GET')} ${'/reset/marble-12'}` }, ask);
  assert.ok(!/velvet|marble/.test(seen.join()));
  assert.match(seen.at(-1), /the answer to GET/);
});

test('under a name that stays hidden nobody is asked, and nothing is shown', async () => {
  const seen = [], got = await keeper().askKeep({ user: 'postman', passwd: 'postman', city: 'Porto', list: { velvet9: { name: 'Anna' } } }, {}, reader((l, n, sign) => (sign === '!' && n === 4 ? 'user|list|city|name' : ''), seen));
  assert.deepEqual(got.value, { user: 'postman', '[a hidden text of 6 characters]': '[a hidden text of 7 characters]', city: 'Porto', list: { '[a hidden text of 7 characters]': { name: 'Anna' } } });
  assert.equal(seen.join('\n').match(/\[\?\d+: 7\]/g).length, 1, 'one of the two is asked about');
});

// Every text in these has a length of its own, so a question tells which one it asks about without naming it.
const sizes = () => { let n = 0; return (kind) => { n++; return kind === 'number' ? Number('7'.repeat(n)) : (kind === 'code' ? 'k3-' : 'zoology-').repeat(9).slice(0, n - 1) + 'q'; }; };
const SHAPES = {
  object: (t) => ({ [t()]: t(), [t()]: t('code') }),
  list: (t) => [t(), t(), t('code'), t('code')],
  'list in a field, several alike': (t) => ({ [t()]: [t('code'), t('code'), t('code'), t('code')], [t()]: t() }),
  'lists of lists': (t) => ({ [t()]: [[t(), t('code')], [[t()], [t('code')]]] }),
  'objects in lists': (t) => ({ [t()]: [{ [t()]: t(), [t()]: t('code') }, { [t()]: t() }] }),
  'names that are values': (t) => ({ [t()]: { [t('code')]: true, [t('code')]: null, [t()]: {} } }),
  numbers: (t) => ({ [t()]: t('number'), [t()]: [t('number'), t('number')] }),
  'JSON in a text': (t) => ({ [t()]: JSON.stringify({ [t()]: t('code'), [t()]: [t()] }) }),
};
const leavesOf = (v) => (typeof v === 'string' && /^[{[]/.test(v) ? leavesOf(JSON.parse(v)) : Array.isArray(v) ? v.flatMap(leavesOf) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...leavesOf(x)]) : v === null || typeof v === 'boolean' ? [] : [String(v)]);
for (const [name, build] of Object.entries(SHAPES)) test(`nothing is shown that was not cleared at its own place: ${name}`, async () => {
  const value = build(sizes()), all = leavesOf(value), json = JSON.stringify(Array.isArray(value) ? { list: value } : value);
  // each text alone is cleared with the names, then none, then all, and one that is said to be a secret
  for (const may of [...all.map((x) => (t) => t === x), ...all.map((x) => (t) => t !== x), () => false, () => true]) {
    const cleared = new Set();
    const ask = async (question) => {
      const out = { guesses: '', words: '', stay: [], clear: '' };
      for (const t of all) assert.ok(cleared.has(t) || !question.split(/[^\w-]+/).includes(t), `${t} is in a question and nobody cleared it: ${question}`);
      for (const m of question.matchAll(/\[([?!]?)(\d+): (\d+)\]/g)) {
        const t = all.find((x) => x.length === Number(m[3]));
        if (!t || !may(t)) continue;
        cleared.add(t);
        if (m[1] === '!') out.guesses += `${m[2]}=${t}; `; else if (m[1]) out.words += `${m[2]}n `; else out.clear += `${m[2]}, `;
      }
      return { json: out };
    };
    const only = (shown, how) => { const words = shown.split(/[^\w-]+/); for (const t of all) assert.ok(cleared.has(t) || !words.includes(t), `${how}: ${t} is shown and nobody cleared it`); };
    const k = keeper({ writes: false });
    only(JSON.stringify(k.mayKeep(value)), 'before anybody was asked');
    only(JSON.stringify(await k.askKeep(value, { name: 'GET /first' }, ask)), 'kept');
    // the same thing as the answer to something else, and one that differs beside it: nobody was asked about those
    cleared.clear();
    only(JSON.stringify(k.mayKeep(value, { name: 'POST /second' })), 'under another name');
    only(JSON.stringify(k.mayKeep([value, 'x'], { name: 'GET /first' })), 'with another thing beside it');
    // what goes to a model or an agent
    for (const [how, get] of [['to a model', async (m) => { await m.ready(json, ask); return m.out(json); }], ['at the door', async (m) => { await m.ready(value, ask, { door: true }); return JSON.stringify(m.leaving(value)); }]]) { cleared.clear(); only(await get(keeper({ writes: false })), how); }
  }
});

test('what a check wrote into its own fields is known of that value there, not of the name of the field', () => {
  const k = keeper(), report = vouch({ findings: [{ id: 'f-81', rule: 'cobalt-mango', severity: 'high', labels: ['one'], title: 'puffin wallet' }], stats: { read: 12 } });
  const got = k.mayKeep(structuredClone(report));
  assert.deepEqual(got.value.findings[0], { id: 'f-81', rule: 'cobalt-mango', severity: 'high', labels: ['[a hidden text of 3 characters]'], title: '[a hidden text of 6 characters] [a hidden text of 6 characters]' });
  assert.deepEqual(got.open.map((e) => e.at.join('.')).filter((x) => /findings/.test(x)), ['findings.0.labels.0', 'findings.0.title']);
  // another text in a field of that name, and that very text in another field, are news
  for (const other of [{ rule: 'cobalt-melon' }, { title: 'cobalt-mango' }]) assert.equal(k.mayKeep(other).is, 'unknown', JSON.stringify(other));
  // and a secret that is known stays hidden in a field of ours too
  const key = ['ghp', 'a7Kd2Rm9Xq4Vb8Tn3Ws6Yh1Zc5Lf0Pg2Qw8E'].join('_'), bad = k.mayKeep(vouch({ rule: key }));
  assert.equal(bad.is, 'hidden'); holds(bad, key);
  assert.ok(bad.hidden[0].kind && !('says' in bad.hidden[0]), 'no reader was asked about a key of a known form');
});

test('a hidden entry says whether the reader took it for a real one or an example', async () => {
  const k = keeper(), got = await k.askKeep({ user: 'anna', password: 'stoat-ink', phrase: 'vole-ink' }, {}, reader((l, n, mark) => (mark === '!' ? '' : { 9: 'real', 8: 'example' }[n] ?? '')));
  assert.deepEqual(got.hidden.map((h) => [h.at[0], h.says]), [['password', 'real'], ['phrase', 'example']]);
  assert.deepEqual(k.mayKeep({ note: 'Use vole-ink here' }).hidden.map((h) => h.says), ['example'], 'and wherever it stands after that');
});
