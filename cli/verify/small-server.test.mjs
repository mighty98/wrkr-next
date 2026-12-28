// Small apps and what serves them: data on a server, what is loaded ahead or late, what never answers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { SMALL, beside, once, one, quiet, skip, top } from './small.mjs';

// The front end of a project whose data lies with a server of its own beside it: both versions use the same one.
test('articles on a server both versions share: only read, until the settings allow more', { skip, timeout: 1_200_000 }, async () => {
  let all = [{ id: 1, title: 'Hello', tags: ['first'], likes: 2 }], last = 1; const wrote = [];
  const server = createServer((q, r) => {
    let text = ''; q.on('data', (b) => { text += b; }); q.on('end', () => {
      const id = Number(q.url.split('/')[2]), say = (code, x) => r.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-methods': '*', 'access-control-allow-headers': '*' }).end(x === undefined ? undefined : JSON.stringify(x));
      if (q.method === 'OPTIONS') return say(204);
      if (q.method !== 'GET') wrote.push(q.method);
      if (q.method === 'POST') { const a = { id: ++last, likes: 0, ...JSON.parse(text) }; all = [a, ...all]; return say(201, a); }
      if (q.method === 'PUT') { all = all.map((a) => (a.id === id ? { ...a, ...JSON.parse(text) } : a)); return say(200, all.find((a) => a.id === id) ?? { id, title: 'gone', tags: [], likes: 0 }); }
      if (q.method === 'DELETE') { all = all.filter((a) => a.id !== id); return say(204); }
      return say(200, all);
    });
  }).listen(0, '127.0.0.1');
  await new Promise((ok) => server.once('listening', ok));
  const at = `http://localhost:${server.address().port}`, put = (dir, more) => { const p = join(dir, 'settings.js'); writeFileSync(p, readFileSync(p, 'utf8').replace('ADDRESS', at)); if (more) writeFileSync(join(dir, '.wrkr.yml'), more); };
  const line = `verify: { may_write: ["${at}"] }`, harmless = ['articles', 'article.js', "(n === 1 ? '1 like' : `${n} likes`)", "`${n} ${n === 1 ? 'like' : 'likes'}`"], 
    broken = ['articles', 'article.js', 't.trim())', 't.trim().slice(1))'];   // only what was saved shows it
  try {
    const r = await quiet(...harmless, { more: (dir) => put(dir) });
    assert.deepEqual(wrote, []);
    assert.ok(r.notes.join('\n').includes(line), r.notes.join('\n'));
    assert.match(beside(r), /^Not tried, and apart from the result.*nothing that changes data was sent to localhost:\d+, so what only shows after saving was not checked/m);
    const q = await quiet(...harmless, { more: (dir) => put(dir, `version: 1\n${line}\n`) });
    assert.ok(wrote.includes('POST') && wrote.includes('DELETE')); assert.doesNotMatch(top(q) + beside(q), /nothing that changes data was sent/);
    const f = await once(...broken, { more: (dir) => put(dir, `version: 1\n${line}\n`) });
    assert.match(f.message, /#Sample text 1.*#ample text 1/); assert.equal(f.file, 'article.js');
  } finally { server.closeAllConnections(); server.close(); }
});

test('a link to be shared holds the address of the copy: that is no difference, what it leads to is', { skip, timeout: 900_000 }, async () => {
  await quiet('share', 'link.js', 'base + "?seed=" + seed', '`${base}?seed=${seed}`');
  assert.match((await once('share', 'link.js', 'base + "?seed=" + seed', 'base + "?seed=" + (seed + 1)')).message, /app\/\?seed=/);
});

test('places that are loaded ahead, and called off', { skip, timeout: 600_000 }, async () => {
  await quiet('links', 'words.js', "place.people.toLocaleString('en')", "Number(place.people).toLocaleString('en')");
  assert.equal((await once('links', 'words.js', "place.people.toLocaleString('en')", "place.people.toLocaleString('de')")).file, 'words.js');
});

// One version waits for its save before it goes on, the other does not: the note may never have arrived.
test('a page that is left before its save has gone out', { skip, timeout: 600_000 }, async () => {
  await quiet('leave', 'app.js', "await send('Milk, bread');", "send('Milk, bread', true);");
  const f = await once('leave', 'app.js', "await send('Milk, bread');", "send('Milk, bread');");
  assert.equal(f.file, 'app.js'); assert.match(f.message, /POST \/kept\.json, and the page was left before its answer/);
});

test('a built app, whose files have another name with every change', { skip, timeout: 900_000 }, async () => {
  const more = (dir) => cpSync(join(SMALL, 'built.js'), join(dir, 'server.js'));
  const r = await quiet('raffle', 'desk.js', '10000 + Math.floor(Math.random() * 90000)', 'Math.floor(Math.random() * 90000) + 10000', { more });
  assert.deepEqual([r.walks[0].not_compared, r.lines.map((l) => l.answer)], [[], ['same']]);
  const f = await once('raffle', 'desk.js', 'rest === 4 ? 1 : 0', 'rest === 3 ? 1 : 0', { more });
  assert.deepEqual([f.file, f.line], ['desk.js', 11]);
});

test('an answer that never comes any more is a break, and one that never came is said', { skip, timeout: 900_000 }, async () => {
  const f = await once('timer', 'server.js', "q.url === '/never'", "q.url === '/quotes.json'");
  assert.match(f.message, /GET \S*\/quotes\.json → no answer in 30 seconds/);
  const r = await quiet('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n !== 1 ? 'steps' : 'step'");
  assert.match(top(r), /no answer came in 30 seconds, in either version, and from then on it was not waited for there: GET \S*\/never/);
});
