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

const answerText = String, behindText = () => null, missedText = () => null;   // (this version has no answers for each line)
const logs = new WeakMap();   // what each check said while it ran

/** Verify one change of a small app: `was` becomes `now` in a file of it. */
export async function changed(app, file, was, now, { log = () => {}, more = () => {} } = {}) {
  const said = [], before = process.env.WRKR_DEBUG;
  const top = mkdtempSync(join(tmpdir(), 'wrkr-small-')), dir = join(top, app);
  const git = (...a) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...a], { cwd: dir }).status, 0, a.join(' '));
  try {
    cpSync(join(SMALL, app), dir, { recursive: true }); cpSync(join(SMALL, 'server.js'), join(dir, 'server.js')); more(dir);
    git('init', '-qb', 'base0'); git('add', '-A'); git('commit', '-qm', 'one'); git('checkout', '-qb', 'work');
    const text = readFileSync(join(dir, file), 'utf8').replaceAll('\r\n', '\n');
    assert.ok(text.includes(was), `${file} says ${was}`);
    writeFileSync(join(dir, file), text.replace(was, () => now)); git('commit', '-qam', 'two');
    process.env.WRKR_DEBUG = '1';
    const r = await verifyLocal({ root: dir, base: 'base0', start: 'node server.js', calls: false, world: false, log: (x) => { said.push(x); log(x); } });
    logs.set(r, said);
    return r;
  } finally {
    if (before === undefined) delete process.env.WRKR_DEBUG; else process.env.WRKR_DEBUG = before;
    rmSync(top, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); }
}
const titles = (r) => r.findings.map((f) => `${f.title} | ${f.message}`);
async function quiet(...a) { const r = await changed(...a); assert.deepEqual(titles(r), []); assert.deepEqual([r.exercised.state, r.compared], ['ran', true]); console.log(`HARMLESS ${a[0]}: ${missedText(r.lines ?? []) ?? behindText(r.lines ?? []) ?? 'nothing found'}${(r.lines ?? []).some((l) => l.alike) ? ' (old and new never seen to differ)' : ''}`); return r; }
/** Nothing found, and nothing said to be left out: whoever reads that takes the change for checked. */
export const silent = (r) => !r.findings.length && !r.not_compared && !r.walks?.some((w) => w.stopped || w.not_compared?.length) && (r.lines ?? []).every((l) => l.answer === 'same' && !l.unmet && !l.alike);
/** A planted break is one finding. When it is not, the failure says whether it was passed over in silence, and what was done. */
function one(r) {
  assert.equal(r.findings.length, 1, [r.findings.length ? `${r.findings.length} findings:` : silent(r) ? 'PASSED OVER IN SILENCE: a planted break, no finding, and every changed line is said to be the same' : 'NOT FOUND, and said to be not checked', ...titles(r), ...(r.lines ?? []).map(answerText), ...r.notes ?? [], '--- the walk', ...(logs.get(r) ?? []).flatMap((l, i, all) => (i < 40 || i >= all.length - 160 ? [String(l).slice(0, 2500)] : i === 40 ? [`(${all.length - 200} lines more)`] : []))].join('\n'));
  return r.findings[0];
}
async function once(...a) { return one(await changed(...a)); }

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

// Two things that have to come together: each of them alone shows nothing. In the first the code itself says that it takes
// both. In the second it does not: with none or one of them the sum is the larger of the two.
test('two settings that only matter together: found, or said to be not checked', { skip, timeout: 900_000 }, async (t) => {
  await quiet('parcel', 'price.js', 'gift && express', 'express && gift');
  await t.test('a condition that asks for both', async () => { assert.equal((await once('parcel', 'price.js', 'sum -= 2', 'sum -= 1')).file, 'price.js'); });
  await t.test('each was met without the other', async () => {
    const r = await changed('parcel', 'price.js', 'Math.max(wrapping, customs)', 'wrapping + customs');
    console.log(`TOGETHER: ${r.findings.length ? 'found' : (r.lines ?? []).map(answerText).join(' ')}`);
    if (!r.findings.length) assert.ok(!silent(r), 'passed over in silence');
  });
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
test('tags that all go through one line: one finding, and every different thing it breaks is named', { skip, timeout: 900_000 }, async () => {
  const line = "export const act = (kind, tag) => (kind === 'open' ? { title: `About ${tag}` } : { title: '', gone: tag });";
  const f = await once('tags', 'act.js', line, line.replace('`About ${tag}`', "''"));
  assert.deepEqual([f.file, f.line], ['act.js', 2]);
  assert.match(f.message, /The same line also makes this different:\n- /);
  assert.ok(['garden', 'kitchen', 'music'].filter((t) => JSON.stringify(f).includes(t)).length >= 2);
  const r = await changed('tags', 'act.js', line, "export const act = (kind, tag) => (kind === 'open' ? { title: '' } : { title: '' });");
  // two breaks: the title of a tag is empty, and a tag that is taken away stays
  assert.deepEqual(r.findings.map((x) => `${x.file}:${x.line}`), ['act.js:2'], titles(r).join('\n'));
  const whole = JSON.stringify(r.findings[0]);
  assert.match(whole, /About /); assert.match(whole, /Take away/);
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

// The first visit begins under a tutorial that fills the screen. Nobody can press what is under it, so nothing there is
// pressed before it is closed, and then everything can be.
test('a game under a tutorial: the tutorial first, then the game', { skip, timeout: 900_000 }, async () => {
  await quiet('tutorial', 'score.js', 'n > 9 ? 9 : n', 'Math.min(n, 9)');
  const f = await once('tutorial', 'score.js', 'n > 9 ? 9 : n', 'n > 1 ? 1 : n');
  assert.equal(f.file, 'score.js');
  assert.deepEqual(f.evidence.steps.filter((s) => s.do === 'click').map((s) => s.text).slice(0, 2), ['Next', 'Play']);
});

// A cover that stays when its words are gone: every word on the page is the same, and nobody can press anything any more.
test('something nobody sees lies on the page: what can no longer be pressed is named', { skip, timeout: 900_000 }, async () => {
  const f = await once('tutorial', 'app.js', "$('tutorial').hidden = page >= PAGES.length;", "$('tutorial').hidden = false; if (page >= PAGES.length) $('tutorial').replaceChildren();");
  assert.match(`${f.title} ${f.message}`, /One more/);
});
// A bar that stays at the edge of the screen lies on whatever is under it just now. Whoever wants that moves the page.
test('a bar at the edge of the screen takes nothing away: the page moves under it', { skip, timeout: 900_000 }, async () => {
  const bar = (dir) => { const p = join(dir, 'index.html'); writeFileSync(p, readFileSync(p, 'utf8').replace('</style>', '.bar { position: fixed; left: 0; right: 0; bottom: 0; height: 60px; background: #eee; } body { height: 200vh; } #again { position: absolute; }</style>').replace('<p id="points">', '<div class="bar">Points for everybody</div><p id="points">')); const js = join(dir, 'app.js'); writeFileSync(js, `${readFileSync(js, 'utf8')}$('again').style.top = 'calc(100vh - 120px)';\n`); };
  const r = await changed('tutorial', 'app.js', 'calc(100vh - 120px)', 'calc(100vh - 50px)', { more: bar });
  assert.deepEqual(titles(r), []);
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

// What stands in the way of a line, in general: two fields that belong together, a number put together key by key, a row of
// a list that has to be made first, three things that open one another, and a condition nobody can make true.
test('lines behind conditions: the walk goes for them, says how, and names what it could not make true', { skip, timeout: 1_800_000 }, async (t) => {
  const broken = [['two fields', 'weight * 2 + distance', 'weight * 3 + distance', 8], ['a number of keys', 'CODES.indexOf(code) + 1', 'CODES.indexOf(code) + 2', 20], ['a row of a list', 'Math.ceil(p.pieces / 25)', 'Math.floor(p.pieces / 25)', 8], ['three deep', 'Van in ${trip.days} days', 'Van in ${trip.days} weeks', 10]];
  for (const [name, was, now, most] of broken) await t.test(name, async () => {
    const r = await changed('depot', 'rules.js', was, now), w = r.walks[0];
    assert.equal(one(r).file, 'rules.js');
    assert.ok(w.lines.every((l) => l.ran && l.known !== false), JSON.stringify(w.lines)); assert.ok(w.change_ran_after <= most, `after ${w.change_ran_after} steps`);
  });
  await quiet('depot', 'rules.js', 'weight * 2 + distance', 'distance + weight * 2');
  // it runs with any number, and only one of them, the border, tells the two apart
  const border = await changed('depot', 'rules.js', 'p.pieces > 25', 'p.pieces >= 25');
  one(border); assert.ok(border.walks[0].lines.some((l) => l.apart), JSON.stringify(border.walks[0].lines));
  const r = await changed('depot', 'rules.js', 'n * 100', 'n * 10');
  assert.deepEqual(titles(r), []); assert.match(r.notes.join('\n'), /rules\.js:35 did not run\. It runs only when `globalThis\.depotLicence === 'gold'` is true/);
});

// Most changes add something. The mistake sits in new code, behind a condition only the new version has, so no way of the old one leads there.
test('new code behind a new condition: gone for by the conditions of the new version', { skip, timeout: 900_000 }, async () => {
  const add = "export function delivery(weight, distance) {\n", bulk = (price) => `${add}  if (weight > 70 && distance > 300) {\n    return ${price};\n  }\n`;
  const r = await changed('depot', 'rules.js', add, bulk('`Price ${distance * 2 - weight} with the trailer`')), w = r.walks[0];
  one(r); assert.deepEqual([r.findings[0].file, r.findings[0].line], ['rules.js', 5]);
  assert.ok(w.lines.some((l) => l.of === 'the change' && l.line === 5 && l.ran), JSON.stringify(w.lines));
  // what gives the same as before is no finding, though it ran
  await quiet('depot', 'rules.js', add, bulk('`Price ${distance + weight * 2}`'));
  // a button only the new version has: there is nothing to hold it against, but it must not break
  const button = (does) => ['depot', 'app.js', "document.title = `Depot ${total(3)}`;", `document.title = \`Depot \${total(3)}\`;\nconst b = document.createElement('button');\nb.textContent = 'Track';\nb.addEventListener('click', () => {\n  if (parcels.length > 0) {\n    ${does}\n  }\n});\n$('new').after(b);`];
  const titlesOf = async (does) => titles(await changed(...button(does)));
  assert.ok((await titlesOf('say(parcels[0].place.name);')).some((t) => /Track/.test(t) && /threw or failed/.test(t)));
  assert.ok(!(await titlesOf("say('On its way.');")).some((t) => /On its way/.test(t)));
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

test('a built app, whose files have another name with every change', { skip, timeout: 900_000 }, async () => {
  const more = (dir) => cpSync(join(SMALL, 'built.js'), join(dir, 'server.js'));
  const r = await quiet('raffle', 'desk.js', '10000 + Math.floor(Math.random() * 90000)', 'Math.floor(Math.random() * 90000) + 10000', { more });
  assert.deepEqual([r.walks[0].not_compared, r.lines.map((l) => l.answer)], [[], ['same']]);
  const f = await once('raffle', 'desk.js', 'rest === 4 ? 1 : 0', 'rest === 3 ? 1 : 0', { more });
  assert.deepEqual([f.file, f.line], ['desk.js', 11]);
});

test('a difference through three lines side by side: all three have it', { skip, timeout: 900_000 }, async () => {
  const r = await changed('raffle', 'desk.js', 'full = 4;\n  const rest = sold % 5;\n  const off = rest === 4 ? 1 : 0;', 'full = 5;\n  const rest = sold % 4;\n  const off = rest === 3 ? 1 : 0;');
  one(r);
  assert.deepEqual(r.lines.map((l) => [l.from, l.to, l.answer]), [[9, 11, 'different']]);
});

test('nothing the two showed could be compared: that is no quiet result', { skip, timeout: 900_000 }, async () => {
  const r = await changed('raffle', 'app.js', '\ndraw();', "\nfetch('/never').then(() => {});\ndraw();");
  assert.deepEqual([r.findings.length, r.compared], [0, false]); assert.match(r.not_compared, /nothing the two versions showed could be compared: .*waited there for different answers/);
  assert.ok(r.lines.length && r.lines.every((l) => l.answer === 'not compared'), JSON.stringify(r.lines));
});

test('an answer that never comes any more is a break, and one that never came is said', { skip, timeout: 900_000 }, async () => {
  const f = await once('timer', 'server.js', "q.url === '/never'", "q.url === '/quotes.json'");
  assert.match(f.message, /GET \S*\/quotes\.json → no answer in 30 seconds/);
  const r = await quiet('dance', 'steps.js', "n === 1 ? 'step' : 'steps'", "n !== 1 ? 'steps' : 'step'");
  assert.match(r.notes.join('\n'), /No answer came in 30 seconds to GET \S*\/never, in either version/);
});

test('a message only the new version shows, and only for three seconds', { skip, timeout: 900_000 }, async () => {
  const f = await once('raffle', 'app.js', 'tickets.push(ticket(tickets.length)); draw();', "tickets.push(ticket(tickets.length)); draw(); const p = document.createElement('p'); p.textContent = 'Could not save'; document.body.append(p); setTimeout(() => p.remove(), 3000);");
  assert.match(f.message, /Could not save/);
});
