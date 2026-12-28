// Small apps where the change has to be got to first, or something is in the way of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { answerText } from './answers.js';
import { openOf, openTexts } from './open.js';
import { beside, changed, logs, once, one, quiet, silent, skip, titles, top } from './small.mjs';

// More than one expression is another, and something of the app is called: neither can be worked out alone. The function around
// them can be run, old and new. Both did the same, by chance and with what the app does then: nobody gave it these, so that
// is said with the line, with what is not known, and it is no pass.
test('a function that does something to the app, written in another way: no finding and no pass, and it says what is not known', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('share', 'app.js', 'seed += Math.floor(Math.random() * 1000) + 1; draw();', 'const more = Math.floor(Math.random() * 1000); seed += 1 + more; draw();');
  const said = r.lines.map(answerText).join('\n'); assert.ok(!silent(r), top(r)); assert.match(said, /The whole function around it, old and new, was run by itself, and both did the same in [\d,]+ tr(y|ies): .*That is not enough to go by: nobody knows /);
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

// The number is taken by whoever reads it, and nothing in the code of the changed line says so.
test('a value that is another once it was read: what the walk asks the page is no finding', { skip, timeout: 900_000 }, async () => {
  await quiet('tickets', 'desk.js', '  const full = take(desk) > 90;\n  if (full) return', '  if (desk.next > 90) return');
  await once('tickets', 'desk.js', 'desk.last}`', 'desk.last + 1}`');
});

test('a button that brings the page down: named, and the walk goes on', { skip, timeout: 900_000 }, async () => {
  const same = await quiet('export', 'notes.js', "${notes.length} ${notes.length === 1 ? 'note' : 'notes'}", "${notes.length} note${notes.length === 1 ? '' : 's'}");
  assert.match(top(same), /the page went down or stopped answering after it, and what comes then was not looked at: .*Export all/);
  assert.match((await once('export', 'notes.js', "notes.length === 1 ? 'note'", "notes.length <= 1 ? 'note'")).message, /0 notes.*0 note/);
  // only the new version goes down
  const worse = await once('export', 'app.js', 'notes.length > 1 ? 0 : 20', 'notes.length > 0 ? 0 : 20');
  assert.match(worse.message, /Export all/);
});

// Many an app sends its server a line about every click. What the change broke is shown again at once all the same, before
// the walk takes another step, and not when all the time has gone into looking for more.
test('an app that tells its server of every click: what differs is shown again at once', { skip, timeout: 900_000 }, async () => {
  const r = await changed('tickets', 'desk.js', 'desk.last}`', 'desk.last + 1}`', { more: (dir) => { const p = join(dir, 'app.js'); writeFileSync(p, `${readFileSync(p, 'utf8')}\ndocument.addEventListener('click', () => { fetch('/log', { method: 'POST', body: '{}' }).catch(() => {}); });\n`); } });
  one(r); const [w] = r.walks; console.log(`AT ONCE: found after ${w.marks.found?.seconds} s, ${Math.round(w.asking_again / 1000)} s to show it again, ${w.seconds} s in all`);
  assert.ok(w.asking_again > 0, 'shown again during the walk');
});

// The size is 20 or -20. With -20 one of the two never ends, and nobody is told of the -20: the page is gone before it can
// say so. For 20, and for all that is tried from there and from the code, the two lines give the same. So the values alone
// would settle it, and still one version goes down where the other does not.
test('a page that goes down in one of the two versions only: never taken for the same', { skip, timeout: 900_000 }, async (t) => {
  const never = 'i += size', ends = 'i += Math.max(size, -size - 10)', put = (dir, f, a, b) => { const p = join(dir, f), s = readFileSync(p, 'utf8'); assert.ok(s.includes(a)); writeFileSync(p, s.replace(a, () => b)); };
  await t.test('in the old one', async () => {
    const r = await changed('export', 'notes.js', never, ends, { more: (dir) => put(dir, 'app.js', '? 0 : 20', '? -20 : 20') });
    console.log(`ONE SIDE: ${titles(r).join('; ') || top(r)}`);
    if (!r.findings.length) { assert.ok(!silent(r), `passed over in silence: ${top(r)}`); assert.match(openTexts(openOf(r), Infinity).join('\n'), /the page went down or stopped answering after it, and what comes then was not looked at: .*Export all/); }
  });
  await t.test('in the new one', async () => {
    const f = await once('export', 'notes.js', ends, never, { more: (dir) => { put(dir, 'app.js', '? 0 : 20', '? -20 : 20'); put(dir, 'notes.js', never, ends); } });
    assert.match(f.message, /Export all/);
  });
});

// What one sees is the label, and the field lies over it: a press there is a press on the field, for anybody.
test('a field that shows nothing and lies over its own label is there to be pressed', { skip, timeout: 900_000 }, async () => {
  await quiet('chores', 'chores.js', '({ ...c, done: on })', '({ text: c.text, done: on })');
  const f = await once('chores', 'chores.js', 'done: on', 'done: !on');
  assert.deepEqual([f.file, f.line], ['chores.js', 1]);
});

// One line that many things go through: broken in one way it is one finding with the other places under it, however many
// words the page shows; broken in two ways it is two.
test('tags that all go through one line: one finding, and every different thing it breaks is named', { skip, timeout: 900_000 }, async () => {
  const line = "export const act = (kind, tag) => (kind === 'open' ? { title: `About ${tag}` } : { title: '', gone: tag });";
  const f = await once('tags', 'act.js', line, line.replace('`About ${tag}`', "''"));
  assert.deepEqual([f.file, f.line], ['act.js', 2]);
  assert.match(f.message, /The same place was different after other steps as well: /);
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
  assert.doesNotMatch(top(r), /went down or stopped answering/);
  await once('deal', 'table.js', 'hands[0].length', '(hands.length > 3 ? 0 : hands[0].length)');
});

// The first visit begins under a tutorial that fills the screen. Nobody can press what is under it, so nothing there is
// pressed before it is closed, and then everything can be.
test('a game under a tutorial: the tutorial first, then the game', { skip, timeout: 900_000 }, async () => {
  const r = await quiet('tutorial', 'score.js', 'n > 9 ? 9 : n', 'Math.min(n, 9)');
  assert.match(r.lines.map(answerText).join('\n'), /score\.js:2 ran, .*the code before the change gives the same as the code now: `n > 9 \? 9 : n` and `Math\.min\(n, 9\)` were never seen to differ/);
  // whatever was not tried there cannot matter as far as that was worked out: it passes, and says for what
  assert.ok(silent(r), top(r)); assert.match(top(r), /^the old and the new code gave the same in [\d,]+ tries, with the values this app had and those next to them, and everything read there, of a list at least one place, was seen with a value: `n` as /);
  const note = await quiet('tutorial', 'score.js', 'n > 9 ? 9 : n', '/* nine at most */ (n > 9 ? 9 : n)');
  assert.ok(silent(note), top(note));
  // a value nobody gets to, at which they part: no alarm, and no pass
  const below = await quiet('tutorial', 'score.js', 'n > 9 ? 9 : n', 'n < 0 ? 0 : n > 9 ? 9 : n');
  assert.ok(!silent(below) && !below.settled, top(below));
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

// What stands in the way of a line, in general: two fields that belong together, a number put together key by key, a row of
// a list that has to be made first, three things that open one another, and a condition nobody can make true.
test('lines behind conditions: the walk goes for them, says how, and names what it could not make true', { skip, timeout: 1_800_000 }, async (t) => {
  const broken = [['two fields', 'weight * 2 + distance', 'weight * 3 + distance'], ['a number of keys', 'CODES.indexOf(code) + 1', 'CODES.indexOf(code) + 2'], ['a row of a list', 'Math.ceil(p.pieces / 25)', 'Math.floor(p.pieces / 25)'], ['three deep', 'Van in ${trip.days} days', 'Van in ${trip.days} weeks']];
  for (const [name, was, now] of broken) await t.test(name, async () => {
    const r = await changed('depot', 'rules.js', was, now), w = r.walks[0];
    assert.equal(one(r).file, 'rules.js');
    assert.ok(w.lines.every((l) => l.ran && l.known !== false), JSON.stringify(w.lines));
    // (Gone for, not come upon: it ran before the walk went on to whatever else there is to do. How many steps that took is in the log.)
    assert.ok(w.change_ran_after <= w.marks.gone.actions, [`after ${w.change_ran_after} steps, gone for until ${w.marks.gone.actions}`, ...logs.get(r)].join('\n'));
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

// Two kinds of way that are not always found: a field that empties itself has to be typed into again and again, and two
// buttons have to be pressed in turns, away from the goal at times. Found or not: a break behind them is never passed over.
test('a line the walk does not get to: it is named, with what was missing, and nothing says all is well', { skip, timeout: 900_000 }, async (t) => {
  for (const [name, was, now, miss] of [['a field typed into again', "'That was the last page.'", "'That was the last pages.'", /entries\.length === 41/], ['two buttons in turns', "'What luck!'", "'What luck?'", /number === 196/]]) await t.test(name, async () => {
    const r = await changed('diary', 'rules.js', was, now), told = r.lines.map(answerText).join(' '), said = top(r);
    console.log(`NOT REACHED ${name}: ${r.findings.length ? 'found' : `${said} | ${told}`}`);
    if (r.findings.length) return;
    assert.ok(!silent(r), 'passed over in silence');
    assert.match(said, /not checked: /); assert.match(told, /did not run/); assert.match(told, miss);
  });
});

// What is inside a web component is on the page like anything else: it is read and pressed. What only the page itself can
// look into (a closed one), and what is drawn, is not, and that is said.
test('web components: read and pressed like the page, and what cannot be read is said to be not looked into', { skip, timeout: 900_000 }, async (t) => {
  await t.test('a harmless change', async () => {
    const r = await quiet('poll', 'count.js', 'first[1] - second[1]', 'first[1] + -second[1]');
    // (what stands in the page itself comes before what a component has in it)
    assert.match(beside(r), /^Not tried, and apart from the result.*not looked into: a closed component \(<sealed-note>\) on \/, a drawing \(Votes\) on \//m);
  });
  await t.test('a break that shows after a press in it', async () => {
    const f = await once('poll', 'count.js', 'first[1] === second[1]', 'first[1] === second[1] && first[1] === 0');
    assert.match(f.message, /It is a draw/); assert.match(JSON.stringify(f.evidence.steps), /dish-row.* >> button/);
  });
  await t.test('a break that shows after a press on what the page puts into it', async () => { assert.match(JSON.stringify((await once('poll', 'count.js', "return 'It is a draw.'", "return first[1] ? 'It is a draw.' : 'Nobody has voted.'")).evidence.steps), /clear/); });
  await t.test('a bar that is drawn too long', async () => {
    const r = await changed('poll', 'count.js', 'n * 20', 'n * 30');
    if (!r.findings.length) assert.match(top(r) ?? '', /a drawing \(Votes\) on \//);
  });
});

// Much on a page is another each time without anybody's change: a number in the address of a picture, a word of the day.
// It is no finding, it is said, and a break beside it is still one.
test('what is another each time: taken out, said, and nothing with it', { skip, timeout: 900_000 }, async (t) => {
  await t.test('a harmless change', async () => {
    const r = await quiet('gallery', 'shelf.js', '(at + 1) % many', '(1 + at) % many');
    assert.match(top(r), /both versions show something else there each time/);
  });
  await t.test('the wrong picture', async () => { assert.match((await once('gallery', 'shelf.js', "liked ? 'full' : 'empty'", "liked ? 'empty' : 'full'")).message, /picture/); });
  await t.test('a count beside it', async () => { assert.match((await once('gallery', 'shelf.js', 'n === 1', 'n <= 1')).message, /0 picture/); });
});

// The number of the order is another one each time, and all around it is not: the order of what is said, the title, and
// what stands in the place of the number every time.
test('beside a number of the server: the order, the title and a word that is always the same are told', { skip, timeout: 900_000 }, async (t) => {
  await t.test('a harmless change', async () => {
    const r = await quiet('till', 'receipt.js', 'b.price - a.price', '-(a.price - b.price)');
    assert.match(top(r), /both versions show something else there each time/);
  });
  await t.test('the wrong way round', async () => { assert.match((await once('till', 'receipt.js', 'b.price - a.price', 'a.price - b.price')).message, /the order is another: before "(cake|soup) \d", "(tea|cake) \d"; now "(tea|cake) \d", "(cake|soup) \d"/); });
  await t.test('the number is lost', async () => { assert.match((await once('till', 'receipt.js', 'order.number', 'order.nr')).message, /now it shows "Order undefined is open"/); });
  await t.test('only the title', async () => { assert.match((await once('till', 'receipt.js', 'Till (${n})', 'Till (${n - 1})')).message, /the title of the page is "Till \(0\)" \(before: "Till \(1\)"\)/); });
  // lost, with something else behind it each time: nobody can know that from here, and it is said
  await t.test('something else each time, and wrong', async () => {
    const r = await changed('till', 'receipt.js', 'order.number', 'order.nr}-${order.number');
    assert.match([...titles(r), top(r)].join(), /Order undefined-|both versions show something else there each time/);
  });
});

// What marks the chosen one is how it looks. (Its class has a name nobody could have listed.)
test('the one that is chosen: known by its look', { skip, timeout: 900_000 }, async (t) => {
  await t.test('the class has another name now', () => quiet('tabs', 'view.js', "const ON = 'on'", "const ON = 'css-1x9'"));
  await t.test('always the first is marked', async () => { assert.match((await once('tabs', 'view.js', 'nth === at', 'nth === 0')).message, /look different/); });
  await t.test('none is marked', async () => { assert.match((await once('tabs', 'view.js', 'nth === at', 'nth > 9')).message, /looks? different/); });
});

// Nothing at /, and nothing at an address a file is named after: where its page is, only its own code says.
test('an app without a page at /: the page is found where the code says it is', { skip, timeout: 900_000 }, async (t) => {
  await t.test('a harmless change', () => quiet('counter', 'sums.js', 'sum + p', 'p + sum'));
  await t.test('a sum that is lost', async () => { assert.match((await once('counter', 'sums.js', 'sum + p', 'p')).message, /Paid 19.*Paid 7/); });
  await t.test('a button that does nothing any more', async () => { assert.match((await once('counter', 'pages/counter.tpl', 'id="pay"', 'id="pay2"')).message, /addEventListener.*Also different after it:.*Pay/s); });
});

// "Clear 2 notes?" has two answers, and both are steps.
test('what an app asks in a window of the browser is answered with yes and with no', { skip, timeout: 900_000 }, async (t) => {
  await t.test('a harmless change', async () => assert.ok(silent(await quiet('ask', 'say.js', '`All ${n} are still here`', "'All ' + n + ' are still here'"))));
  await t.test('wrong after yes', async () => { assert.match((await once('ask', 'say.js', '`${n} notes are gone`', '`${n + 1} notes are gone`')).title, /Clear all" and say yes on/); });
  await t.test('wrong after no', async () => { assert.match((await once('ask', 'say.js', '`All ${n} are', '`All ${n - 1} are')).title, /Clear all" and say no/); });
});

// The app takes what was typed when the field is left; there is nothing else on the page to go on to.
test('a field that is listened to only as it is left', { skip, timeout: 900_000 }, async () => {
  const f = await once('limit', 'rule.js', 'most > 0', 'most < 0');
  assert.deepEqual([f.file, f.line], ['rule.js', 1]);
  await quiet('limit', 'rule.js', 'most > 0', '0 < most');
});
