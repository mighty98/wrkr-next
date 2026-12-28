// Small apps that live by time and by chance: timers, countdowns, movement, dice.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { beside, once, one, quiet, skip, top } from './small.mjs';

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

// It dances for good, asks a server that never answers, and is compared all the same: both do.
test('a page that never rests is compared', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n !== 1 ? 'steps' : 'step'");
  assert.doesNotMatch(top(r), /not compared there/);
  assert.equal((await once('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n === 2 ? 'step' : 'steps'")).file, 'steps.js');
});

// A timer the change is about, five minutes off: somebody waits for it. Nothing on the page says before that it is there.
test('a session that ends after some minutes', { skip, timeout: 600_000 }, async () => {
  const r = await quiet('session', 'session.js', 'setTimeout(() => over(', 'window.setTimeout(() => over(');
  assert.ok(r.walks[0].trace.some((x) => /^wait 5 minutes \(a timer set in session\.js:4\)$/.test(x.act ?? '')), JSON.stringify(r.walks[0].trace));
  const f = await once('session', 'session.js', "signed out'), 5 * MINUTE", "signed out'), 5 * MINUTE * 10");
  assert.equal(f.file, 'session.js'); assert.match(f.title, /wait 5 minutes/);
  assert.ok(f.evidence.steps.some((s) => s.do === 'wait' && s.ms === 300_000));
});

// Loaded ahead when the pointer rests on a link, and called off by whoever goes on: that says nothing about a change, and
// how much of it is there when one clicks is not decided by who has the faster server.
// A countdown that goes off every second: how far it goes nobody knows before, so it is waited for as long as that helps.
test('a countdown: what happens at its end is got to by waiting', { skip, timeout: 900_000 }, async () => {
  await quiet('countdown', 'clock.js', "over('Time is up');", "over(`Time is up`);");
  const f = await once('countdown', 'clock.js', "over('Time is up');", "over('Time is');");
  assert.equal(f.file, 'clock.js'); assert.ok(f.evidence.steps.some((s) => s.do === 'wait'), JSON.stringify(f.evidence.steps));
});

// A change that draws one number more than before moves every number after it. Those are chance; everything else is compared.
test('a change that adds one random id: what hangs on chance is left out, the rest is compared', { skip, timeout: 900_000 }, async () => {
  const was = '  return { number, price: price(sold) };', now = (price) => `  const id = crypto.randomUUID();\n  return { id, number, price: ${price} };`;
  const all = (r) => { const w = r.walks[0]; assert.deepEqual([w.states_not_compared, w.not_compared], [0, []]); assert.ok(w.states_compared > 1); };
  const r = await quiet('raffle', 'desk.js', was, now('price(sold)'));
  all(r); assert.deepEqual([r.lines.map((l) => l.answer), r.lines[0].from, r.lines.at(-1).to], [['same', 'same'], 4, 5]);
  const f = await once('raffle', 'desk.js', was, now('price(sold + 1)'));
  assert.equal(f.file, 'desk.js'); assert.match(f.message, /19 euro|15 euro/);
  // the number itself: drawn once in both, and another one now
  assert.match((await once('raffle', 'desk.js', '10000 + Math', '20000 + Math')).message, /Number/);
});

test('a message only the new version shows, and only for three seconds', { skip, timeout: 900_000 }, async () => {
  const f = await once('raffle', 'app.js', 'tickets.push(ticket(tickets.length)); draw();', "tickets.push(ticket(tickets.length)); draw(); const p = document.createElement('p'); p.textContent = 'Could not save'; document.body.append(p); setTimeout(() => p.remove(), 3000);");
  assert.match(f.message, /Could not save/);
});

// A chart that grows by itself, from frame to frame: how far it had come when somebody looked is no difference. What it has
// grown to is one, and so is a message that is only there while it grows.
test('a chart that grows is compared when it is there, and a message meanwhile is seen', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('chart', 'days.js', 'shown.map((mm) => mm / most)', 'shown.map((mm) => (mm / most))');
  assert.doesNotMatch(top(r) + beside(r), /picture/);
  assert.match((await once('chart', 'days.js', 'shown.map((mm) => mm / most)', 'shown.map((mm) => mm / 9)')).message, /another picture/);
  assert.match((await once('chart', 'app.js', "tell('One day more')", "tell('One day too many')")).message, /One day too many/);
});
