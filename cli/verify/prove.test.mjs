import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { prove, proveRequests, provePages } from './prove.js';
import { unable } from './drivers/guests.js';

test('a suspicion is broken by the change, older than it, wrong, new, or open', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-prove-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, encoding: 'utf8' });
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'package.json'), '{"name":"a","version":"1.0.0"}');
    writeFileSync(join(root, 'url.js'), "exports.full = (u) => (/^\\w+:\\/\\//.test(u) ? u : 'http://' + u);\nexports.port = (u) => u.split(':')[1];\nexports.scheme = (u) => (/^\\w+(?=:)/.exec(u) || [''])[0];\n");
    git('add', '-A'); git('commit', '-qm', 'before');
    const mergeBase = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'url.js'), "exports.full = (u) => (/^\\w+:/.test(u) ? u : 'http://' + u);\nexports.port = (u) => u.split(':')[1];\nexports.scheme = (u) => /^\\w+(?=:)/.exec(u)[0];\nexports.host = (u) => u.split(':')[2];\n");
    const code = (body, holds, must = '') => ({ title: body, test: { kind: 'code', code: `const m = load('url.js'); ${body}`, holds, must } });
    const out = await prove({ root, mergeBase, suspicions: [
      code("return m.full('localhost:6000');", "result === 'http://localhost:6000'"),
      code("return m.port('http://a:80');", "result === '80'"),
      code("return m.full('a.example');", "result === 'http://a.example'"),
      code("return m.host('a:80');", "result === 'a'"),
      code('return m.nothing();', 'result'),
      { title: 'only a page can show it', test: { kind: 'page' } },
      code("return m.scheme('a');", "result === ''"),
      code("return gone('a');", "result === ''"),
    ] });
    assert.deepEqual(out.map((s) => s.proof?.verdict), ['broken', 'before', 'cleared', 'new', 'open', undefined, 'broken', 'open']);
    assert.equal(out[0].proof.head.value, 'localhost:6000');
    assert.match(out[4].proof.head.why, /m\.nothing is not a function/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Every way a refusal could be taken for a proof: only the new version is refused (and holds, or does not), both are, only the old one is.
const KEPT = /what comes after a program, which is not started here/;
const allOpen = (out) => { assert.deepEqual(verdicts(out), out.map(() => 'open'), JSON.stringify(out.map((s) => s.proof), null, 1)); for (const { proof } of out) assert.match(proof.head.why ?? proof.base.why, KEPT); };

test('a test that was kept from something here proves nothing', async () => {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-prove-test-')), git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: root, encoding: 'utf8' });
  const asks = "{ try { require('node:child_process').execFileSync('git'); } catch { return 'none'; } return u; }", text = (now, before, both) => `exports.now = (u) => ${now};\nexports.before = (u) => ${before};\nexports.both = (u) => ${both};\nexports.fails = (u) => ${now === 'u' ? 'u' : "require('node:child_process').execFileSync('git')"};\n`;
  try {
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'a.js'), text('u', asks, asks));
    git('add', '-A'); git('commit', '-qm', 'before');
    const mergeBase = git('rev-parse', 'HEAD').trim();
    writeFileSync(join(root, 'a.js'), text(asks, "u + '!'", asks));
    const code = (name, holds) => ({ file: 'a.js', title: name, test: { kind: 'code', code: `return load('a.js').${name}('a');`, holds, must: '' } });
    allOpen(await prove({ root, mergeBase, suspicions: [code('now', "result === 'a'"), code('now', "result === 'none'"), code('fails', "result === 'a'"), code('both', "result === 'a'"), code('before', "result === 'a'")] }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const noPython = unable('python', process.cwd()) ?? false;

/** Suspicions about Python files, asked of a project that was `before` and is `after`. */
async function provePython(before, after, suspicions) {
  const root = mkdtempSync(join(tmpdir(), 'wrkr-prove-test-'));
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.autocrlf=false', ...a], { cwd: root, encoding: 'utf8' });
  const put = (files) => { for (const [name, text] of Object.entries(files)) { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); } };
  try {
    git('init', '-q', '-b', 'main');
    put(before); git('add', '-A'); git('commit', '-qm', 'before');
    const mergeBase = git('rev-parse', 'HEAD').trim();
    put(after);
    return await prove({ root, mergeBase, suspicions: suspicions.map(([file, code, holds]) => ({ file, title: code, test: { kind: 'code', code, holds, must: '' } })) });
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const verdicts = (out) => out.map((s) => s.proof?.verdict);

test('Python: a suspicion is broken by the change, older than it, wrong, new, or open', { skip: noPython }, async () => {
  const text = (scheme, more = '') => `import re\n\ndef full(u):\n    return u if re.match(r'\\w+:${scheme}', u) else 'http://' + u\n\ndef port(u):\n    return u.split(':')[1]\n\nasync def later(u):\n    return (full(u), {1: {'n': 2 ** 70}}, {3}, b'ab')\n${more}`;
  const url = (body, holds) => ['web/url.py', `m = load('web/url.py')\n${body}`, holds];
  const out = await provePython({ 'web/__init__.py': '', 'web/url.py': text('//') }, { 'web/url.py': text('', "\ndef host(u):\n    return u.split(':')[1]\n") }, [
    url("return m.full('localhost:6000')", "result === 'http://localhost:6000'"),
    url("return m.port('http://a:80')", "result === '80'"),
    url("return m.full('a.example')", "result === 'http://a.example'"),
    url("return m.host('a:80')", "result === 'a'"),
    url('return m.nothing()', 'result'),
    // Awaited, imported by its name, and every kind of value read as its nearest plain one.
    ['web/url.py', "    from web.url import later\n    return await later('localhost:1')", "result[0] === 'http://localhost:1' && result[1][1].n > 10 && result[2].includes(3) && result[3] === 'ab'"],
    ['web/url.py', "import os\nwith open(os.path.join(tmp, 'a'), 'w') as f:\n    f.write('x')\ntry:\n    load('web/url.py').port('none')\nexcept IndexError as e:\n    return type(e).__name__", "result === 'IndexError'"],
    ['web/url.py', 'return (', 'result'],
    ['web/url.py', 'return list(range(9999))', 'result.length === 1'],
  ]);
  assert.deepEqual(verdicts(out), ['broken', 'before', 'cleared', 'new', 'open', 'broken', 'cleared', 'open', 'open'], JSON.stringify(out.map((s) => s.proof), null, 1));
  assert.equal(out[0].proof.head.value, 'localhost:6000');
  assert.match(out[4].proof.head.why, /has no attribute 'nothing'/);
  assert.match(out[8].proof.head.why, /too large/);
});

// Bugs that no made-up input shows, small copies of real ones: whoever reads the change writes the input down.
test('Python: a test that was kept from something here proves nothing', { skip: noPython }, async () => {
  const asks = "    try:\n        subprocess.run(['git'])\n    except OSError:\n        return 'none'\n    return u\n", text = (now, before) => `import subprocess\n\n\ndef now(u):\n${now}\n\ndef before(u):\n${before}\n\ndef both(u):\n${asks}`;
  const code = (name, holds) => ['a.py', `return load('a.py').${name}('a')`, holds];
  allOpen(await provePython({ 'a.py': text('    return u\n', asks) }, { 'a.py': text(asks, "    return u + '!'\n") }, [code('now', "result === 'a'"), code('now', "result === 'none'"), code('both', "result === 'a'"), code('before', "result === 'a'")]));
});

test('Python: what only an input written on purpose shows', { skip: noPython }, async () => {
  const cases = {
    'enum.py': ['return Size[name].value', 'return getattr(Size, name).value', 'import enum\n\nclass Size(enum.Enum):\n    small = 1\n\ndef of(name):\n    ', "try:\n    return m.of('__class__')\nexcept Exception as e:\n    return type(e).__name__", "result === 'KeyError'"],
    'dotted.py': ["return name.rpartition('.')[2]", "return name.partition('.')[2]", 'def last(name):\n    ', "return m.last('a.b.c')", "result === 'c'"],
    'mail.py': ["return bool(re.fullmatch(r'\\S+@[\\w-]+(\\.[\\w-]+)+', text))", "return bool(re.fullmatch(r'\\S+@[a-z0-9-]+(\\.[a-z0-9-]+)+', text))", 'import re\n\ndef valid(text):\n    ', "return m.valid('user@bücher.example')", 'result === true'],
    'width.py': ['return max((len(c) for c in cells), default=0)', 'return max(len(c) for c in cells)', 'def width(cells):\n    ', 'return m.width([])', 'result === 0'],
    'short.py': ["i = next((i for i, w in enumerate(words) if w.endswith('.') and not words[i + 1:i + 2][0:1] or w.endswith('.') and not words[i + 1][0].islower()), len(words))", "i = next((i for i, w in enumerate(words) if w.endswith('.')), len(words))", 'def first(text):\n    words = text.split()\n    ', "return m.first('Cats vs. dogs. More.')", "result === 'Cats vs. dogs.'"],
    'months.py': ["return 'a month' if days > 14 else 'weeks'", "return 'a month' if days > 30 else 'weeks'", 'def human(days):\n    ', 'return m.human(16)', "result === 'a month'"],
  };
  const whole = (i) => Object.fromEntries(Object.entries(cases).map(([name, c]) => [`lib/${name}`, `${c[2]}${c[i]}\n${name === 'short.py' ? "    return ' '.join(words[:i + 1])\n" : ''}`]));
  const out = await provePython(whole(0), whole(1), Object.entries(cases).map(([name, c]) => [`lib/${name}`, `m = load('lib/${name}')\n${c[3]}`, c[4]]));
  assert.deepEqual(verdicts(out), Object.keys(cases).map(() => 'broken'), JSON.stringify(out.map((s) => s.proof), null, 1));
});

test('a request shows it: the same steps on both versions, each with its own sign-in and state', async () => {
  // Paying twice for one order: the new version forgets that it was paid.
  const shop = (forgets) => new Promise((done) => {
    const paid = new Set();
    const s = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/login') { res.setHeader('set-cookie', 'who=ann; Path=/'); return res.end('{}'); }
        if (req.headers.cookie !== 'who=ann') { res.statusCode = 401; return res.end('{}'); }
        const { order } = JSON.parse(body), again = paid.has(order);
        if (!forgets) paid.add(order);
        res.statusCode = again ? 409 : 200;
        res.end(JSON.stringify({ charged: !again }));
      });
    }).listen(0, '127.0.0.1', () => done([s, `http://127.0.0.1:${s.address().port}/`]));
  });
  const [[a, base], [b, head]] = await Promise.all([shop(false), shop(true)]);
  try {
    const pay = { method: 'POST', path: '/pay', body: { order: 7 } };
    const [twice, once] = await proveRequests({ base, head, suspicions: [
      { test: { kind: 'request', ...pay, before: [{ method: 'POST', path: '/login' }, pay], must: 'an order is charged once', holds: 'result.status === 409' } },
      { test: { kind: 'request', method: 'POST', path: '/pay', body: { order: 8 }, before: [{ method: 'POST', path: '/login' }], must: 'a new order is charged', holds: 'result.body.charged' } },
    ] });
    assert.equal(twice.proof.verdict, 'broken');
    assert.deepEqual(twice.proof.head.value, { status: 200, body: { charged: true } });
    assert.equal(once.proof.verdict, 'cleared');
  } finally { a.close(); b.close(); }
});

test('a request can hand on what an earlier one was answered, and two people keep apart', async () => {
  // a small server of notes: sign up gives a token in the answer and a cookie; the new version forgets to ask whose note it is
  const notes = (asks) => new Promise((done) => {
    const kept = new Map(); let n = 40;
    const s = createServer((req, res) => {
      let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
        const me = /me=(\w+)/.exec(req.headers.cookie ?? '')?.[1] ?? /^Bearer t-(\w+)$/.exec(req.headers.authorization ?? '')?.[1], end = (status, x, h = {}) => { res.writeHead(status, h); res.end(JSON.stringify(x)); };
        if (req.url === '/signup') { const { name } = JSON.parse(body); return end(200, { user: { token: `t-${name}` } }, { 'set-cookie': `me=${name}` }); }
        if (!me) return end(401, {});
        if (req.method === 'POST') { kept.set(++n, { id: n, of: me, ...JSON.parse(body) }); return end(201, kept.get(n)); }
        const note = kept.get(Number(req.url.split('/').pop()));
        return !note ? end(404, {}) : asks && note.of !== me ? end(403, {}) : end(200, note);
      });
    }).listen(0, '127.0.0.1', () => done([s, `http://127.0.0.1:${s.address().port}/`]));
  });
  const [[a, base], [b, head]] = await Promise.all([notes(true), notes(false)]), post = (as, path, body, headers) => ({ as, method: 'POST', path, body, ...(headers ? { headers } : {}) });
  const before = [post('anna', '/signup', { name: 'anna' }), post('ben', '/signup', { name: 'ben' }), post('anna', '/notes', { text: 'mine' })], get = (as, more) => ({ kind: 'request', as, method: 'GET', path: '/notes/{{3.body.id}}', before, must: 'x', ...more });
  try {
    const out = await proveRequests({ base, head, suspicions: [
      { test: get('ben', { holds: 'result.status === 403 && result.body.text !== before[2].body.text' }) },
      { test: get('anna', { holds: "result.body.text === 'mine' && result.body.id === before[2].body.id" }) },
      { test: get('', { headers: { authorization: 'Bearer {{1.body.user.token}}' }, holds: 'result.status === 200' }) },
      { test: get('ben', { path: '/notes/{{3.body.number}}', holds: 'true' }) },
    ] });
    assert.deepEqual(out.map((s) => s.proof.verdict), ['broken', 'cleared', 'cleared', 'open']);
    assert.match(out[3].proof.head.why, /answer 3 has no body\.number \(status 201\)/);
  } finally { a.close(); b.close(); }
});

test('a page shows it: the same steps on both versions, and the question asked of what is read there', { skip: process.env.WRKR_SKIP_BROWSER ? 'WRKR_SKIP_BROWSER is set' : false, timeout: 120_000 }, async () => {
  const { chromium } = await import('playwright'), { launchOptions } = await import('../../engine/browser.js'), { side } = await import('./drive.js');
  // A choice made on the page: the new version forgets it when the page is loaded again.
  const page = (keeps) => `<!doctype html><title>Seats</title><label>Seat <select><option>1</option><option>2</option></select></label><button>Book</button><p></p><script>
    const say = () => { document.querySelector('p').textContent = 'Seat ' + (localStorage.seat ?? 'none'); }; say();
    document.querySelector('button').onclick = () => { ${keeps ? 'localStorage' : 'window'}.seat = document.querySelector('select').value; document.querySelector('p').textContent = 'Seat ' + document.querySelector('select').value; };</script>`;
  const serve = (html) => new Promise((done) => { const s = createServer((q, r) => r.setHeader('content-type', 'text/html').end(html)).listen(0, '127.0.0.1', () => done(s)); });
  const servers = await Promise.all([serve(page(true)), serve(page(false))]), browser = await chromium.launch(launchOptions({ headless: true }));
  try {
    const [base, head] = servers.map((s, i) => side(browser, { name: ['base', 'head'][i], url: `http://127.0.0.1:${s.address().port}/`, ours: true }));
    const book = [{ do: 'select', on: 'Seat', value: '2' }, { do: 'click', on: 'Book' }], t = (steps, holds) => ({ test: { kind: 'page', path: '/', steps, must: 'x', holds } });
    const out = await provePages({ base, head, suspicions: [t([...book, { do: 'reload' }], "result.lines.includes('Seat 2')"), t(book, "result.text.includes('Seat 2') && !result.thrown.length"), t([{ do: 'click', on: 'Pay' }], 'true'), { test: { kind: 'code' } }] });
    assert.deepEqual(out.map((s) => s.proof?.verdict), ['broken', 'cleared', 'open', undefined]);
    assert.match(out[2].proof.head.why, /step 1 \(click Pay\) could not be done/);
  } finally { await browser.close(); for (const s of servers) s.close(); }
});
