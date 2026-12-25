// What a picture tells has to be found out, and tested (browser test, one small page):
//   node fix/pictures.test.mjs
// Five pictures without a text. A scripted model writes one for each; the scan is content with all of them. Scripted readers
// then see the page with and without the picture, and pick the picture by its text:
//   sun    a drawing beside the words that say the same: an empty text, and nothing is missed: proven
//   chart  the only place that shows how sales went, and its text finds it: proven
//   map    a text that fits the chart as well: handed over
//   lock   an empty text, but the page without it does not say that the room is closed: handed over
//   faces  one line draws two different ones and gives both the same text: handed over
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFix } from './index.js';
import { MockProvider } from './agent/providers.js';

const app = mkdtempSync(join(tmpdir(), 'wrkr-pictures-app-')), out = mkdtempSync(join(tmpdir(), 'wrkr-pictures-'));
const svg = (body) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60">${body}</svg>`)}`;
const PICS = { sun: '<circle cx="40" cy="30" r="20" fill="orange"/>', chart: '<path d="M5 55L30 40L75 5" stroke="green" stroke-width="4" fill="none"/>', map: '<rect x="10" y="10" width="60" height="40" fill="teal"/>', lock: '<rect x="25" y="25" width="30" height="25" fill="red"/>', ana: '<circle cx="40" cy="20" r="12" fill="purple"/>', ben: '<circle cx="40" cy="20" r="12" fill="navy"/>' };
writeFileSync(join(app, 'index.html'), `<!doctype html>
<html lang="en">
<head><title>House</title></head>
<body>
<main>
<h1>Our house</h1>
<p><img id="sun" src="${svg(PICS.sun)}"> Sunny today</p>
<p>Sales <img id="chart" src="${svg(PICS.chart)}"></p>
<p>Where <img id="map" src="${svg(PICS.map)}"></p>
<p>Room 4 <img id="lock" src="${svg(PICS.lock)}"></p>
<p>Who lives here</p><div id="who"></div>
<template id="one">
<img class="face">
</template>
<script>
for (const src of ${JSON.stringify([svg(PICS.ana), svg(PICS.ben)])}) { const c = one.content.cloneNode(true); c.querySelector('img').src = src; who.append(c); }
</script>
</main>
</body>
</html>
`);
const TEXT = { sun: '', chart: 'Sales go up', map: 'A drawing', lock: '', face: 'A neighbour' }, asked = [];
const provider = new MockProvider((req) => {
  asked.push(req);
  const need = req.schema.required, k = Object.keys(TEXT).find((x) => new RegExp(`Rendered element: [^\n]*(id|class)="${x}"`).test(req.user));
  if (need.includes('edits')) {
    const line = new RegExp(`^ *(\\d+)\\| (.*(?:id|class)="${k}".*)$`, 'm').exec(req.user);
    return { outcome: 'fixed', altConfidence: 'high', explanation: 'Written from the picture.', edits: [{ file: 'index.html', startLine: Number(line[1]), endLine: Number(line[1]), replacement: line[2].replace(/(id|class)="(\w+)"/, `$1="$2" alt="${TEXT[k]}"`) }] };
  }
  if (need.includes('answer') || need.includes('lost')) {
    // (What the readers see is drawn by the engine; which picture it is, the test knows by its number on the page.)
    const nth = Number(/Picture (\d+) of/.exec(req.user)?.[1]);
    if (nth) return { lost: nth !== 1, what: nth === 1 ? '' : ['that sales go up', 'where the house is', 'that the room is closed'][nth - 2] ?? 'who lives there', why: 'the words beside it' };
    return { answer: /Sales go up/.test(req.user) ? letters.chart : 'none', why: 'it fits two of them' };
  }
  const at = Number(new RegExp(`^ *(\\d+)\\| .*(?:id|class)="${k}"`, 'm').exec(req.user)[1]);
  return { difficulty: 'easy', reason: 'a text is missing', sites: [{ file: 'index.html', startLine: at, endLine: at, change: 'write the text' }], risk: 'low' };
});
// The letter of the chart is drawn by lot; the test works it out the same way the sheet does.
const { lot, letter } = await import('./agent/names.js');
const letters = {};
const { pictureRequests } = await import('./agent/pictures.js');
{
  const seen = { title: 'x', address: '/', nth: 1, of: 2, looks: 1, places: 1, unseen: 0, control: false, sheet: {}, with: {}, without: {}, which: 1, pictures: 2 }, schema = () => ({});
  assert.match(pictureRequests({ alt: 'x' }, { ...seen, control: true }, schema), /what the control does/);
  assert.match(pictureRequests({ alt: 'x' }, { ...seen, sheet: null }, schema), /only picture/);
  assert.match(pictureRequests({ alt: 'x' }, { ...seen, looks: 2 }, schema), /2 different pictures/);
  const [lose, find] = pictureRequests({ alt: 'Sales go up' }, seen, schema), [empty] = pictureRequests({ alt: '' }, seen, schema);
  assert.doesNotMatch(lose.request.user, /Sales go up/, 'it is not told what was written');
  assert.deepEqual([lose.right({ lost: false, what: '' }).ok, lose.right({ lost: true, what: 'how sales went' }).ok, lose.right(null).ok, empty.right({ lost: false, what: '' }).ok, empty.right({ lost: true, what: 'who' }).ok, empty.right(null).ok], [false, true, false, true, false, false]);
  assert.deepEqual([find.right({ answer: 'B' }).ok, find.right({ answer: 'b. ' }).ok, find.right({ answer: 'A' }).ok, find.right({ answer: 'none' }).ok], [true, true, false, false]);
}
try {
  const address = '/', others = [0, 1, 2, 3, 4];
  // (On the page: sun, chart, map, lock, two faces. For the chart the other five are numbered without it.)
  const line = readFileSync(join(app, 'index.html'), 'utf8').split('\n').findIndex((l) => l.includes('id="chart"')) + 1, seed = `index.html:${line} axe/image-alt`;
  letters.chart = letter(lot(['its', ...lot(others, `${address}${seed}`, String).slice(0, 11)], seed, String).indexOf('its'));
  const r = await runFix({ repo: app, out, test: null, log: (s) => console.error(`  ${s}`), agent: { provider, memory: false } });
  const of = (k) => r.fixes.find((f) => f.rule === 'axe/image-alt' && f.at?.line && readFileSync(join(app, 'index.html'), 'utf8').split('\n')[f.at.line - 1].includes(`="${k}"`));
  const got = Object.fromEntries(Object.keys(TEXT).map((k) => [k, of(k)]));
  assert.deepEqual(Object.fromEntries(Object.entries(got).map(([k, f]) => [k, f?.status])), { sun: 'proven', chart: 'proven', map: 'finding-gone', lock: 'finding-gone', face: 'finding-gone' }, JSON.stringify(Object.values(got).map((f) => [f?.status, f?.advice, f?.agent]), null, 1));
  assert.match(got.map.advice, /did not find the picture by it among 6/);
  assert.match(got.lock.advice, /misses something: that the room is closed/);
  assert.match(got.face.advice, /2 different pictures/);
  assert.match(got.chart.basis, /found the picture by it among 6/);
  assert.match(got.chart.backing, /no longer find it.*that it is right is not measured: a second AI found the picture by this text among 6; no tests in this project/);
  assert.match(got.sun.backing, /a second AI, shown the page with and without the picture, missed nothing/);
  assert.deepEqual([got.sun.advice, got.chart.advice], [null, null], 'nobody is told to look at what was judged');
  const patch = readFileSync(join(out, 'fixes.patch'), 'utf8');
  assert.match(patch, /^\+.*id="sun" alt=""/m);
  assert.match(patch, /^\+.*id="chart" alt="Sales go up"/m);
  assert.doesNotMatch(patch, /^\+.*(id="map"|id="lock"|class="face")/m);
  if (process.env.WRKR_KEEP) asked.filter((q) => q.images.length && !q.schema.required.includes('edits')).forEach((q, i) => q.images.forEach((im, k) => writeFileSync(join(process.env.WRKR_KEEP, `pictures-${i}-${k}.jpg`), Buffer.from(im.data, 'base64'))));
  console.log('pictures: two proven, three handed over with what the reader said');
} finally { for (const d of [app, out]) rmSync(d, { recursive: true, force: true }); }
