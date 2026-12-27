// Which pages use the changed code (pages.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pagesUsing } from './pages.js';

/** An app of pages: address -> { links, places, reads, works }. */
const search = async (site, { times = Infinity, pause = true } = {}) => {
  const page = (p) => { const { links = [], places = [], reads = false, works = false } = site(p) ?? {}; return { outline: { sameOrigin: links, places }, change: { files: reads || works ? ['a.js'] : [], work: works ? 1 : 0 } }; };
  const opened = new Map([['/', page('/')]]); let n = 0;
  const r = await pagesUsing({ opened, pause, first: ['/'], over: () => n >= times, open: async (l) => { n++; for (const p of l) if (!opened.has(p)) opened.set(p, page(p)); } });
  return { ...r, opened: opened.size };
};
const items = Array.from({ length: 500 }, (_, i) => `/item/${i}`);

test('the page that uses it is found however many links there are before it', async () => {
  const r = await search((p) => (p === '/' ? { links: [...items, '/help/pay'] } : p === '/help/pay' ? { works: true } : { places: ['main > button'] }));
  assert.deepEqual([r.using, r.end], [['/help/pay'], null]); assert.ok(r.opened < 10, `${r.opened}`);   // (one of each kind first)
  const last = await search((p) => (p === '/' ? { links: items } : p === '/item/499' ? { works: true } : { places: ['main > button'] }));
  assert.deepEqual(last.using, ['/item/499']);
});
test('read in everywhere and at work nowhere: it stops for other work when nothing new comes, and goes on to the end after that', async () => {
  const r = await search((p) => (p === '/' ? { links: [...items, '/cart'], reads: true } : { places: ['main > button'], reads: true }));
  assert.equal(r.end, 'pause'); assert.ok(r.opened < 15, `${r.opened}`); assert.equal(r.left.length, 502 - r.opened); assert.equal(r.using[0], '/');
  const all = await search((p) => (p === '/' ? { links: [...items, '/cart'], reads: true } : { places: ['main > button'], reads: true, works: p === '/item/400' }), { pause: false });
  assert.deepEqual([all.using[0], all.end], ['/item/400', null]);
});
test('no page has it: every link is followed, until there is none or no time', async () => {
  assert.deepEqual(await search((p) => (p === '/' ? { links: items } : {})).then(({ using, left, end, opened }) => [using, left, end, opened]), [[], [], null, 501]);
  const r = await search((p) => (p === '/' ? { links: items } : {}), { times: 10 });
  assert.equal(r.end, 'time'); assert.equal(r.left.length, 501 - r.opened);
});
