// Small apps as people write them, each with what once made two equal versions look different. The changed version is
// served late (fixtures/small/server.js). A harmless change says nothing, a break is told once.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyLocal } from './index.js';

const SMALL = fileURLToPath(new URL('./fixtures/small/', import.meta.url)), skip = !!process.env.WRKR_SKIP_BROWSER;

/** Verify one change of a small app: `was` becomes `now` in a file of it. */
export async function changed(app, file, was, now, { log = () => {}, more = () => {} } = {}) {
  const top = mkdtempSync(join(tmpdir(), 'wrkr-small-')), dir = join(top, app);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir }).status, 0, a.join(' '));
  try {
    cpSync(join(SMALL, app), dir, { recursive: true }); cpSync(join(SMALL, 'server.js'), join(dir, 'server.js')); more(dir);
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    const text = readFileSync(join(dir, file), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(text.includes(was), `${file} says ${was}`);
    writeFileSync(join(dir, file), text.replace(was, () => now)); git('commit', '-qam', 'two');
    return await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, log });
  } finally { rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}
const titles = (r) => r.findings.map((f) => `${f.title} | ${f.message}`);
async function quiet(...a) { const r = await changed(...a); assert.deepEqual(titles(r), []); assert.deepEqual([r.exercised.state, r.compared], ['ran', true]); return r; }
async function once(...a) { const r = await changed(...a); assert.equal(r.findings.length, 1, titles(r).join('\n')); return r.findings[0]; }

test('a timer with a start, a pause and two languages', { skip, timeout: 600_000 }, async () => {
  await quiet('timer', 'session.js', 'tasks.filter((t) => !t.done).length', 'tasks.reduce((n, t) => (t.done ? n : n + 1), 0)');
  assert.equal((await once('timer', 'app.js', 'else s.rest += 5 * 60_000;', 'else s.rest += 5 * 6_000;')).file, 'app.js');
});

test('cards that are shuffled and dealt one after another', { skip, timeout: 600_000 }, async () => {
  await quiet('cards', 'deck.js', 'pile.slice(Math.max(0, pile.length - n))', 'pile.slice(-n)');
  assert.equal((await once('cards', 'app.js', 'game.stock.push(...game.pile.splice(-n));', 'game.stock.push(...game.pile.splice(-n).reverse());')).file, 'app.js');
});

test('a word picked by chance from a list that comes late', { skip, timeout: 600_000 }, async () => {
  await quiet('words', 'game.js', '  if (!(guess.length < LENGTH)) return true;\n  return false;', '  return guess.length >= LENGTH;');
  assert.equal((await once('words', 'game.js', "c < word[i] ? '>' : '<'", "c < word[i] ? '<' : '>'")).file, 'game.js');
});

// A statistics script of somebody else's: another number with every page and every event, and never the same one twice.
test('a calculator with a statistics script that never says the same twice', { skip, timeout: 900_000 }, async () => {
  let n = 0; const sent = [];
  const tag = () => `(() => { const id = '${process.hrtime.bigint()}.${++n}'; let k = 0; window.track = (what) => fetch(document.querySelector('script[src*="tag.js"]').src.replace('tag.js', 'collect?id=' + id + '&n=' + ++k + '&what=' + what), { method: 'POST', body: JSON.stringify({ id, took: ${++n} }) }).catch(() => {}); track('page'); })();`;
  const far = createServer((q, r) => { if (q.method === 'POST') sent.push(q.url); r.writeHead(200, { 'content-type': 'text/javascript', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }).end(tag()); }).listen(0, '127.0.0.1');
  await new Promise((ok) => far.once('listening', ok));
  const more = (dir) => { const p = join(dir, 'index.html'); writeFileSync(p, readFileSync(p, 'utf8').replace('STATISTICS', `http://127.0.0.1:${far.address().port}`)); };
  try {
    await quiet('rent', 'loan.js', '  const cost = (sum * rate) / (1 - (1 + rate) ** -months);\n  return cost;', '  return (sum * rate) / (1 - (1 + rate) ** -months);', { more });
    // (seen only when the box is ticked and an amount is given: the walk must not think it is past a difference already)
    const f = await once('rent', 'loan.js', 'Math.max(0, sum - early)', 'Math.max(0, sum - early / 10)', { more });
    assert.deepEqual([f.file, /collect/.test(f.message)], ['loan.js', false]);
    assert.deepEqual(sent, [], 'nothing was sent');
  } finally { far.closeAllConnections(); far.close(); }
});

test('a button that brings the page down: named, and the walk goes on', { skip, timeout: 900_000 }, async () => {
  const same = await quiet('export', 'notes.js', "${notes.length} ${notes.length === 1 ? 'note' : 'notes'}", "${notes.length} note${notes.length === 1 ? '' : 's'}");
  assert.match(same.notes.join(' '), /The page went down or stopped answering after: .*Export all/);
  assert.match((await once('export', 'notes.js', "notes.length === 1 ? 'note'", "notes.length <= 1 ? 'note'")).message, /0 notes.*0 note/);
  // only the new version goes down
  const worse = await once('export', 'app.js', 'notes.length > 1 ? 0 : 20', 'notes.length > 0 ? 0 : 20');
  assert.match(worse.message, /Export all/);
});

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
    assert.match(r.read_only, /nothing that changes data was sent to localhost:\d+, so what only shows after saving was not checked/);
    const q = await quiet(...harmless, { more: (dir) => put(dir, `version: 1\n${line}\n`) });
    assert.ok(wrote.includes('POST') && wrote.includes('DELETE')); assert.equal(q.read_only, undefined);
    const f = await once(...broken, { more: (dir) => put(dir, `version: 1\n${line}\n`) });
    assert.match(f.message, /#Sample text 1.*#ample text 1/); assert.equal(f.file, 'article.js');
  } finally { server.closeAllConnections(); server.close(); }
});

// One line that many things go through: broken in one way it is one finding with the other places under it, however many
// words the page shows; broken in two ways it is two.
test('tags that all go through one line: one break is told once, two are two', { skip, timeout: 900_000 }, async () => {
  const line = "export const act = (kind, tag) => (kind === 'open' ? { title: `About ${tag}` } : { title: '', gone: tag });";
  const f = await once('tags', 'act.js', line, line.replace('`About ${tag}`', "''"));
  assert.deepEqual([f.file, f.line], ['act.js', 2]);
  assert.match(f.message, /Also on [2-9] more places:\n- /);
  assert.ok(['garden', 'kitchen', 'music'].filter((t) => JSON.stringify(f).includes(t)).length >= 2);
  const r = await changed('tags', 'act.js', line, "export const act = (kind, tag) => (kind === 'open' ? { title: '' } : { title: '' });");
  assert.equal(r.findings.length, 2, titles(r).join('\n'));
  assert.deepEqual(r.findings.map((x) => `${x.file}:${x.line}`), ['act.js:2', 'act.js:2']);
});

// Something lies on the whole page and has nothing to press that can be seen: a person presses Escape. When not even that
// takes it away, nothing was done, and that is no quiet result.
test('a page under a notice: Escape takes it away, or it is said that nothing could be done', { skip, timeout: 900_000 }, async () => {
  const f = await once('notice', 'tip.js', '(bill * percent) / 100', '(bill * percent) / 10');
  assert.equal(f.evidence.steps.find((s) => s.do === 'press').key, 'Escape');
  await quiet('notice', 'tip.js', '(bill * percent) / 100', '(percent * bill) / 100');
  const stays = (dir) => { const p = join(dir, 'app.js'); writeFileSync(p, readFileSync(p, 'utf8').replace('CLOSES = true', 'CLOSES = false')); };
  const r = await changed('notice', 'tip.js', '(bill * percent) / 100', '(bill * percent) / 10', { more: stays });
  assert.deepEqual([r.findings.length, r.compared], [0, false]); assert.match(r.not_compared, /nothing could be done on the page: \d+ things lie under <site-notice>/);
});

test('a form whose fields set something going each: one after the other, as a hand does it', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('deal', 'table.js', 'hands[0].length', 'hands.at(0).length');
  assert.doesNotMatch(r.notes.join(' '), /went down or stopped answering/);
  await once('deal', 'table.js', 'hands[0].length', '(hands.length > 3 ? 0 : hands[0].length)');
});

test('a box no pointer gets to: the keyboard does', { skip, timeout: 600_000 }, async () => {
  const f = await once('boxes', 'list.js', 'packed: value', 'packed: !value');
  assert.deepEqual(f.evidence.steps.filter((s) => ['focus', 'press'].includes(s.do)).slice(0, 2).map((s) => s.do + (s.key ?? '')), ['focus', 'pressSpace']);
});

// The first visit begins under a tutorial that fills the screen. Nobody can press what is under it, so nothing there is
// pressed before it is closed, and then everything can be.
test('a game under a tutorial: the tutorial first, then the game', { skip, timeout: 900_000 }, async () => {
  await quiet('tutorial', 'score.js', 'n > 9 ? 9 : n', 'Math.min(n, 9)');
  const f = await once('tutorial', 'score.js', 'n > 9 ? 9 : n', 'n > 1 ? 1 : n');
  assert.equal(f.file, 'score.js');
  assert.deepEqual(f.evidence.steps.filter((s) => s.do === 'click').map((s) => s.text).slice(0, 2), ['Next', 'Play']);
});

test('a link to be shared holds the address of the copy: that is no difference, what it leads to is', { skip, timeout: 900_000 }, async () => {
  await quiet('share', 'link.js', 'base + "?seed=" + seed', '`${base}?seed=${seed}`');
  assert.match((await once('share', 'link.js', 'base + "?seed=" + seed', 'base + "?seed=" + (seed + 1)')).message, /app\/\?seed=/);
});

// It dances for good, asks a server that never answers, and is compared all the same: both do.
test('a page that never rests is compared', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n !== 1 ? 'steps' : 'step'");
  assert.doesNotMatch(r.notes.join(' '), /Not compared/);
  assert.equal((await once('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n === 2 ? 'step' : 'steps'")).file, 'steps.js');
});

// What stands in the way of a line, in general: two fields that belong together, a number put together key by key, a row of
// a list that has to be made first, three things that open one another, and a condition nobody can make true.
test('lines behind conditions: the walk goes for them, says how, and names what it could not make true', { skip, timeout: 1_800_000 }, async (t) => {
  const broken = [['two fields', 'weight * 2 + distance', 'weight * 3 + distance', 8], ['a number of keys', 'CODES.indexOf(code) + 1', 'CODES.indexOf(code) + 2', 20], ['a row of a list', 'Math.ceil(p.pieces / 25)', 'Math.floor(p.pieces / 25)', 8], ['three deep', 'Van in ${trip.days} days', 'Van in ${trip.days} weeks', 10]];
  for (const [name, was, now, most] of broken) await t.test(name, async () => {
    const r = await changed('depot', 'rules.js', was, now), w = r.walks[0];
    assert.equal(r.findings.length, 1, titles(r).join('\n')); assert.equal(r.findings[0].file, 'rules.js');
    assert.ok(w.lines.every((l) => l.ran && l.known !== false), JSON.stringify(w.lines)); assert.ok(w.change_ran_after <= most, `after ${w.change_ran_after} steps`);
  });
  await quiet('depot', 'rules.js', 'weight * 2 + distance', 'distance + weight * 2');
  // it runs with any number, and only one of them, the border, tells the two apart
  const border = await changed('depot', 'rules.js', 'p.pieces > 25', 'p.pieces >= 25');
  assert.equal(border.findings.length, 1, titles(border).join('\n')); assert.ok(border.walks[0].lines.some((l) => l.apart), JSON.stringify(border.walks[0].lines));
  const r = await changed('depot', 'rules.js', 'n * 100', 'n * 10');
  assert.deepEqual(titles(r), []); assert.match(r.notes.join('\n'), /rules\.js:35 did not run\. It needs `globalThis\.depotLicence === 'gold'` to be true/);
});

// Most changes add something. The mistake sits in new code, behind a condition only the new version has, so no way of the old one leads there.
test('new code behind a new condition: gone for by the conditions of the new version', { skip, timeout: 900_000 }, async () => {
  const add = "export function delivery(weight, distance) {\n", bulk = (price) => `${add}  if (weight > 70 && distance > 300) {\n    return ${price};\n  }\n`;
  const r = await changed('depot', 'rules.js', add, bulk('`Price ${distance * 2 - weight} with the trailer`')), w = r.walks[0];
  assert.equal(r.findings.length, 1, titles(r).join('\n')); assert.deepEqual([r.findings[0].file, r.findings[0].line], ['rules.js', 5]);
  assert.ok(w.lines.some((l) => l.of === 'the change' && l.line === 5 && l.ran), JSON.stringify(w.lines));
  // what gives the same as before is no finding, though it ran
  await quiet('depot', 'rules.js', add, bulk('`Price ${distance + weight * 2}`'));
  // a button only the new version has: there is nothing to hold it against, but it must not break
  const button = (does) => ['depot', 'app.js', "document.title = `Depot ${total(3)}`;", `document.title = \`Depot \${total(3)}\`;\nconst b = document.createElement('button');\nb.textContent = 'Track';\nb.addEventListener('click', () => {\n  if (parcels.length > 0) {\n    ${does}\n  }\n});\n$('new').after(b);`];
  const titlesOf = async (does) => titles(await changed(...button(does)));
  assert.ok((await titlesOf('say(parcels[0].place.name);')).some((t) => /Track/.test(t) && /threw or failed/.test(t)));
  assert.ok(!(await titlesOf("say('On its way.');")).some((t) => /On its way/.test(t)));
});
