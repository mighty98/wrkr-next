// The judge with a mock AI: no paid call. What it is asked, with which surroundings, what an answer comes to, and that
// without an AI nothing is found and nothing is passed.
//   node --test engine/decide/judge.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { QUESTIONS, foundBy, id, key, lookedFor, openIn, openWords, prompt, settle } from './questions.js';

const dir = mkdtempSync(join(tmpdir(), 'wrkr-judge-'));
process.env.WRKR_JUDGE = 'off';
process.env.WRKR_JUDGE_POLICY = join(dir, 'policy.json');
process.env.WRKR_JUDGE_LOG = join(dir, 'calls.jsonl');
// (Counted for this wording and this AI: may fail. The second was counted for another wording.)
writeFileSync(process.env.WRKR_JUDGE_POLICY, JSON.stringify({ questions: {
  'link-purpose': { fail: true, model: 'mock', wording: id('link-purpose') }, 'image-alt': { fail: true, model: 'mock', wording: 'of before' },
} }));
const { check } = await import('../check.js');
const { judgeFindings, provider } = await import('./judge.js');

const DOT = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%2240%22 height=%2240%22%3E%3Crect width=%2240%22 height=%2240%22/%3E%3C/svg%3E';
const PAGE = (lang, title, body) => `<!doctype html><html lang="${lang}"><head><title>${title}</title></head><body><main>${body}</main></body></html>`;
// "mehr" alone says nothing; "Read more" under its article and "Go", the language, are fine; "»" stands in a sentence that says it.
const GERMAN = PAGE('de', 'Verein', '<h1>Verein</h1><p id="p">Hier geht es zur <a id="satz" href="/satzung?token=geheim&seite=2">»</a> Satzung des Vereins.</p><div><a id="mehr" href="/x1">mehr</a></div><div><a id="mehr2" href="/x2">mehr</a></div>');
const ENGLISH = PAGE('en', 'Languages', `<h1>Languages</h1><ul><li><h2>Opening hours</h2><p>We open at nine.</p><a id="more" href="/hours">Read more</a></li><li><a id="go" href="/lang/go">Go</a></li></ul>
  <table><tr><th>File</th><th>Size</th></tr><tr><td><img id="file" src="/files/plan.png" alt="plan.png" width="40" height="40"></td><td>4 KB</td></tr></table>
  <figure><img id="pic" src="${DOT}" alt="spacer" width="40" height="40"><figcaption>Our logo</figcaption></figure><a href="/hidden" style="display:none">more</a>`);

let browser;
before(async () => { browser = await chromium.launch(); });
after(() => browser.close());
const open = async (html) => {
  const page = await browser.newPage();
  await page.route('http://site.test/**', (r) => (r.request().url() === 'http://site.test/' ? r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }) : r.fulfill({ contentType: 'image/svg+xml', body: decodeURIComponent(DOT.slice(19)) })));
  await page.goto('http://site.test/');
  await check(page, { only: ['dom'] });
  return page;
};
const found = (page) => page.evaluate(() => window.__wrkr.findings.map((f) => ({ rule: f.rule, kind: f.kind, id: f.el.id, detail: f.detail, judge: f.judge })));

test('a link stands under a heading only where the page says that the heading reaches', async () => {
  const page = await open(`<!doctype html><html lang="en"><title>News</title><body><header><h1>Town</h1><a href="/top">top</a></header>
    <main><h2>Notices</h2><a href="/a">more</a><a href="/b">more</a><section><h3>Bridge</h3><a href="/bridge">more</a></section><a href="/after">after</a>
    <ul><li><h3>Market</h3><a href="/market">more</a></li><li><a href="/item">item</a></li></ul>
    <table><tr><td><h3>Left</h3><a href="/left">left</a></td><td><a href="/right">right</a></td></tr></table>
    <article><h3>Fair</h3><footer><a href="/fair">more</a></footer></article></main>
    <footer><a href="/imprint">Imprint</a><h2>Contact</h2><a href="/mail">Mail</a></footer></body></html>`);
  const over = await page.evaluate(() => Object.fromEntries(window.__wrkr.toJudge.filter((a) => a.q === 'link-purpose').map((a) => [a.facts['leads to'], a.facts['heading above it']])));
  assert.deepEqual(over, { '/top': 'Town', '/a': 'Notices', '/b': 'Notices', '/bridge': 'Bridge', '/after': 'Notices', '/market': 'Market', '/item': 'Notices',
    '/left': 'Left', '/right': 'Notices', '/fair': 'Fair', '/imprint': '', '/mail': 'Contact' });
  const same = await page.evaluate(() => Object.fromEntries(window.__wrkr.toJudge.filter((a) => a.q === 'link-purpose').map((a) => [a.facts['leads to'], a.facts['other links with this name']])));
  assert.deepEqual([same['/a'], same['/bridge'], same['/market']], ['lead to 1 other place under the same heading', '', ''], 'another section has its own heading');
  await page.close();
});

test('a header over several columns is the header of each of them', async () => {
  const page = await open(PAGE('en', 'Books', '<table><tr><th colspan="3">Ulysses</th><th>Size</th></tr><tr><td rowspan="2"><a href="/h">HTML</a></td><td><a href="/e">EPUB</a></td><td><a href="/t">Text</a></td><td><a href="/s">1 MB</a></td></tr><tr><td><a href="/p">PDF</a></td></tr></table>'));
  const of = await page.evaluate(() => Object.fromEntries(window.__wrkr.toJudge.filter((a) => a.q === 'link-purpose').map((a) => [a.facts['leads to'], a.facts['headers of that cell']])));
  assert.deepEqual(of, { '/h': 'Ulysses', '/e': 'Ulysses', '/t': 'Ulysses', '/s': 'Size', '/p': 'Ulysses' });
  await page.close();
});

test('every link is asked about with what stands around it, in any language, and no word decides', async () => {
  const page = await open(GERMAN), asked = new Map();
  assert.deepEqual((await found(page)).filter((f) => /link-(name|purpose)/.test(f.rule)).map((f) => [f.rule, f.kind, f.id]), [['wrkr/link-name-not-text', 'review', 'satz']], 'a measured fact, not a failure');
  await judgeFindings(page, provider('mock', { answer: (q, it) => { if (q === 'link-purpose') asked.set(it.facts['leads to'], it.facts); return q !== 'link-purpose' ? 'cannot tell' : it.facts['name of the link'] === 'mehr' ? { verdict: 'fails', quote: 'mehr' } : 'passes'; } }));
  assert.deepEqual([...asked.keys()].sort(), ['/satzung?token&seite', '/x1', '/x2'], 'addresses without their values');
  const satz = asked.get('/satzung?token&seite');
  assert.equal(satz['text it stands in'], 'Hier geht es zur » Satzung des Vereins.');
  assert.equal(satz['heading above it'], 'Verein');
  assert.equal(satz['what was measured'], 'the name has no letter and no digit');
  assert.equal(asked.get('/x1')['other links with this name'], 'lead to 1 other place under the same heading');
  const f = await found(page);
  assert.deepEqual(f.filter((x) => x.rule === 'wrkr/link-purpose-unclear').map((x) => [x.id, x.kind]), [['mehr', 'fail'], ['mehr2', 'fail']]);
  assert.match(f.find((x) => x.id === 'mehr' && x.rule === 'wrkr/link-purpose-unclear').detail, /^An AI judged this \(mock\): not met\. .* It went by "mehr"$/);
  const measured = f.find((x) => x.rule === 'wrkr/link-name-not-text');
  assert.equal(measured.kind, 'review');
  assert.match(measured.detail, /An AI judged this \(mock\): met\./);
  await page.close();
});

test('an English word of the old lists is judged at its place; a file name in a list of files is no failure', async () => {
  const page = await open(ENGLISH), asked = [];
  await judgeFindings(page, provider('mock', { answer: (q, it) => { asked.push([q, it]); return q === 'image-alt' && it.facts['text of the picture'] === 'spacer' ? { verdict: 'fails', quote: 'spacer' } : 'passes'; } }));
  const links = asked.filter(([q]) => q === 'link-purpose').map(([, it]) => it.facts), pics = asked.filter(([q]) => q === 'image-alt').map(([, it]) => it);
  assert.deepEqual(links.map((l) => l['name of the link']), ['Read more', 'Go'], 'one that is not shown is not asked about');
  assert.match(links[0]['item of a list'], /Opening hours.*We open at nine/);
  assert.equal(links[0]['heading above it'], 'Opening hours');
  assert.deepEqual(pics.map((p) => p.facts['text of the picture']), ['plan.png', 'spacer']);
  assert.equal(pics[0].facts['headers of that cell'], 'File');
  assert.equal(pics[0].facts['rest of its row'], '4 KB');
  assert.equal(pics[0].facts['what was measured'], "the text is the name of the picture's file");
  assert.equal(pics[1].facts.caption, 'Our logo');
  assert.ok(pics.every((p) => p.shot), 'the picture itself is shown');
  const f = await found(page);
  assert.ok(!f.some((x) => x.rule === 'wrkr/link-purpose-unclear'));
  assert.deepEqual(f.filter((x) => /alt/.test(x.rule)).map((x) => [x.rule, x.id, x.kind]), [['wrkr/alt-is-filename', 'file', 'review'], ['wrkr/image-alt-not-equivalent', 'pic', 'review']], 'counted for another wording: a person looks');
  await page.close();
});

test('a form is asked about as it stands, in any language, and no word or class name decides', async () => {
  const page = await open(PAGE('de', 'Anmeldung', `<style>input { border: 1px solid #666 } .x7 { border-color: #c00 }</style><p>Bitte prüfen.</p>
    <form id="f"><h2>Konto</h2><label>Name <input value="Eva Geheim" class="error" readonly></label><label>PLZ <input class="x7" aria-invalid="true" aria-describedby="h" form="f"></label><p id="h">Fünf Ziffern</p><span aria-hidden="true">!</span><button aria-describedby="w">Senden</button><i id="w" style="display:none">PLZ fehlt</i></form>
    <label>Suche <input type="search"></label>`));
  const asked = await page.evaluate(() => window.__wrkr.toJudge.filter((a) => a.q === 'form-errors' || a.q === 'error-by-colour').map((a) => [a.q, a.el.localName, a.facts['the form, its fields in brackets']]));
  assert.deepEqual(asked.map((a) => a.slice(0, 2)), [['form-errors', 'form'], ['error-by-colour', 'form'], ['form-errors', 'label']], 'colour only where fields differ in one; a field without a form too');
  const text = asked[0][2];
  assert.match(text, /\[text "Name"; filled in; read only; looks: top border colour rgb\(102, 102, 102\)/);
  assert.match(text, /\[text "PLZ"; empty; set as invalid for screen readers \(aria-invalid\); described by "Fünf Ziffern"; looks: top border colour rgb\(204, 0, 0\)/);
  assert.match(text, /\(seen but not read out: "!"\)/);
  assert.match(text, /Senden \(described by "PLZ fehlt" \(not to be seen on the page\)\)/, 'a message only a screen reader gets is told as one');
  assert.ok(!/Geheim|error|x7/.test(text), 'neither what somebody typed nor a class name is given');
  assert.deepEqual((await found(page)).filter((f) => /error/.test(f.rule)), [], 'nothing is said without the judge');
  await page.close();
});

test('without an AI nothing is found and nothing is passed: it says what was not judged, how many and why', async () => {
  const page = await open(GERMAN);
  const list = await page.evaluate(() => window.__wrkr.notJudged);
  assert.deepEqual(list.map((x) => [x.question, x.n, x.why]), [['link-purpose', 3, 'no AI was asked'], ['page-title', 1, 'no AI was asked'], ['sensory-instructions', 1, 'no AI was asked']]);
  assert.ok(!(await found(page)).some((f) => foundBy('link-purpose').includes(f.rule)));
  await judgeFindings(page, { name: 'x', ask: async () => { throw new Error('no line'); } });
  assert.deepEqual(await page.evaluate(() => window.__wrkr.notJudged.map((x) => [x.n, x.why])), [3, 1, 1].map((n) => [n, 'the AI did not answer: no line']));
  await page.close();
});

test('many in one call, one call for each kind of question, all at once, and nothing is asked twice', async () => {
  const page = await open(GERMAN), file = join(dir, 'judged.jsonl');
  let calls = 0, going = 0, most = 0; const ai = provider('mock', { answer: () => 'passes' }), one = { ...ai, model: 'counted', ask: async (...a) => { calls++; most = Math.max(most, ++going); await new Promise((r) => setTimeout(r, 20)); going--; return ai.ask(...a); } };
  await judgeFindings(page, one, { file });
  await judgeFindings(page, one, { file });
  assert.deepEqual([calls, most], [3, 3], 'the links, the title, the words of the page: nobody waits for the other');
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 5);
  assert.ok(readFileSync(process.env.WRKR_JUDGE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).every((e) => e.judge && ('cost' in e || e.error || e.skipped)));
  await page.close();
});

test('an answer counts only with words that are really there', () => {
  const items = [{ facts: { name: 'Read  more', 'heading above it': 'Opening hours' } }, { facts: { name: 'x' } }, { facts: { name: 'y' } }];
  const v = settle(items, { answers: [
    { n: 1, verdict: 'not met', quotes: ['Read more', 'Opening hours'], reason: 'r' }, { n: 2, verdict: 'met', quotes: ['x', 'click here'], reason: 'r' },
  ] });
  assert.deepEqual(v.map((x) => [x.verdict, !!x.open]), [['fails', false], ['cannot tell', true], ['cannot tell', true]]);
  assert.notEqual(key('link-purpose', 'a', items[0]), key('link-purpose', 'a', items[1]));
  assert.match(prompt('link-purpose', items).user, /\[1\]\nname: Read more\nheading above it: Opening hours\n\n\[2\]/);
});

test('in a report: counted once for the same thing on two pages, and not "fixed" where nobody looked', () => {
  const x = { question: 'link-purpose', ...QUESTIONS['link-purpose'], why: 'no AI was asked' }, pages = [{ key: '/', notJudged: [{ ...x, keys: ['a', 'b'] }] }, { key: '/2', notJudged: [{ ...x, keys: ['b', 'c'] }] }];
  assert.deepEqual(openIn(pages).map((o) => [o.question, o.n, o.pages]), [['link-purpose', 3, 2]]);
  assert.deepEqual(openWords(openIn(pages)), ['not judged, because no AI was asked: 3 links (do they say where they lead?)']);
  assert.equal(lookedFor(pages[0], 'wrkr/link-purpose-unclear'), false);
  assert.equal(lookedFor(pages[0], 'wrkr/link-name-not-text'), true, 'measured without an AI');
  assert.equal(lookedFor(undefined, 'axe/label'), true);
});

test('no judge named, or one that cannot be asked', () => {
  assert.equal(provider('off'), null);
  assert.match(provider('jev').unavailable ?? '', /JEV|jev/);
});

const asks = (page, q) => page.evaluate((q) => window.__wrkr.toJudge.filter((a) => a.q === q).map((a) => ({ id: a.el.id || a.el.localName, facts: a.facts, open: a.open ?? null })), q);

test('a text that stands out from the one after it is asked about, whatever its size, its length and its words', async () => {
  const page = await open(PAGE('no', 'Butikk', `<h1>Butikk</h1><div id="pris" style="font-size:30px">Pris nå 197 kr</div><p>Gratis frakt i hele landet.</p>
    <div id="fet" style="font-weight:700">Åpningstider og bestilling av varer som ikke er på lager i butikken akkurat nå, for alle kunder</div><p id="etter">Vi har åpent fra ni.</p>
    <div style="font-size:30px;position:absolute;width:1px;height:1px;overflow:hidden">Skjult</div><p>Slutt.</p>`)), l = await asks(page, 'heading-by-style');
  assert.deepEqual(l.map((x) => x.id), ['pris', 'fet'], 'larger, or as large and bolder; not the last one, not what is hidden from the eye');
  assert.equal(l[0].facts['how it looks'], '30px, weight 400, rgb(0, 0, 0)');
  assert.equal(l[1].facts['the text after it'], 'Vi har åpent fra ni.');
  assert.equal(l[1].facts['last heading marked up before it'], 'Butikk');
  await judgeFindings(page, provider('mock', { answer: (q, it) => (q === 'heading-by-style' && it.facts.text.startsWith('Åpn') ? 'fails' : 'passes') }));
  assert.deepEqual((await found(page)).filter((f) => f.rule === 'wrkr/text-styled-as-heading').map((f) => [f.id, f.kind]), [['fet', 'review']]);
  await page.close();
});

test('the same picture at the start of lines is their bullet, whatever it is called; different ones are not', async () => {
  const pic = (n, alt) => `<img src="/${n}.png" alt="${alt}" width="40" height="40">`, page = await open(PAGE('fr', 'Liste', `<div id="puces">${pic('p', 'puce')} pain<br>${pic('p', '')} lait<br>${pic('p', 'puce')} sel</div><div id="photos">${pic('a', 'A')} Anne<br>${pic('b', 'B')} Basile</div><div id="seules">${pic('c', '')}<br>${pic('c', '')}</div>`));
  assert.deepEqual((await found(page)).filter((f) => f.rule === 'wrkr/list-not-marked-up').map((f) => f.id), ['puces']);
  await page.close();
});

test('what a field asks for is read, not looked up: every field without a valid purpose is asked about, with what is around it', async () => {
  const page = await open(PAGE('pl', 'Rezerwacja', `<h1>Rezerwacja</h1><form><fieldset><legend>Gość</legend><label>Nazwisko <input id="n"></label><label>Poczta <input id="m" type="email" autocomplete="email"></label></fieldset>
    <label>Kraj <select id="k"><option>Polska</option></select></label><label>Szukaj <input id="s" type="search" autocomplete="off"></label><input type="checkbox" aria-label="Zgoda"><input id="d" disabled aria-label="Imię"></form>`)), l = await asks(page, 'input-purpose');
  assert.deepEqual(l.map((x) => x.id), ['n', 'k', 's']);
  assert.deepEqual([l[0].facts['label of the field'], l[0].facts['group it is in'], l[0].facts['heading above it'], l[0].facts['the other fields of its form']], ['Nazwisko', 'Gość', 'Rezerwacja', 'Poczta | Kraj | Szukaj | Imię']);
  assert.deepEqual((await found(page)).filter((f) => /autocomplete/.test(f.rule)), [], 'nothing is said without the judge');
  await page.close();
});

test('the title of the page is asked about with what the page is about', async () => {
  const page = await open(PAGE('ja', '無題', '<h1>図書館の開館時間</h1><p>月曜日は休みです。</p>')), [t] = await asks(page, 'page-title');
  assert.deepEqual([t.facts['title of the page'], t.facts['headings of the page'], t.facts['where its text starts']], ['無題', '図書館の開館時間', '図書館の開館時間 / 月曜日は休みです。']);
  await judgeFindings(page, provider('mock', { answer: (q) => (q === 'page-title' ? 'fails' : 'passes') }));
  assert.equal((await found(page)).filter((f) => f.rule === 'wrkr/page-title-not-descriptive').length, 1);
  await page.close();
});

test('all words of the page are read for instructions, in the parts its headings make, and the finding stands where the quoted words do', async () => {
  const page = await open(PAGE('de', 'Antrag', `<h1>Antrag</h1><p>Bitte lesen.</p><h2>Senden</h2><div>Drücken Sie <b id="satz">den runden Knopf rechts</b>.<p>Danach warten.</p></div>`)), l = await asks(page, 'sensory-instructions');
  assert.deepEqual(l.map((x) => x.facts['text of a part of the page']), ['Antrag / Bitte lesen.', 'Senden / Drücken Sie den runden Knopf rechts. / Danach warten.']);
  await judgeFindings(page, provider('mock', { answer: (q, it) => (q === 'sensory-instructions' && /Knopf/.test(it.facts['text of a part of the page']) ? { verdict: 'fails', quote: 'den runden Knopf rechts' } : 'passes') }));
  assert.deepEqual((await found(page)).filter((f) => f.rule === 'wrkr/instructions-rely-on-senses').map((f) => f.id), ['satz']);
  await page.close();
});

test('items that differ only in colour are asked about without a word that names a colour; a frame with what is in it', async () => {
  const page = await open(PAGE('es', 'Setas', `<p>Las venenosas se ven enseguida.</p><ul id="setas"><li style="color:#c00">Amanita</li><li>Níscalo</li></ul><ul id="fuerte"><li style="color:#c00;font-weight:700">Uno</li><li>Dos</li></ul>
    <iframe id="m" title="Marco 1" srcdoc="<title>Mapa del bosque</title><h1>Mapa</h1>"></iframe>`)), [c, ...more] = await asks(page, 'colour-by-group'), [f] = await asks(page, 'frame-title');
  assert.deepEqual([c.id, more.length], ['setas', 0]);
  assert.equal(c.facts['the items, each with the colour of its text'], 'Amanita [rgb(204, 0, 0)] / Níscalo [rgb(0, 0, 0)]');
  assert.match(c.facts['text before them'], /^Las venenosas/);
  assert.deepEqual([f.facts['title of the frame'], f.facts['title of the page in it'], f.facts['heading of the page in it']], ['Marco 1', 'Mapa del bosque', 'Mapa']);
  await page.close();
});
