// An image the app builds from the engine's value is an image, on a local page (no network):
//   node --test engine/state/planted-images.test.mjs
// Nuxt Movies joins poster_path to TMDB's image base: the engine's value
// (item-1) made https://image.tmdb.org/t/p/w500item-1, a broken image on every
// card (and what an accessibility check then sees). A request for an image
// whose URL holds a value the engine planted is answered with a placeholder
// image; other images load as they are.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { applyWorld, CONTEXT } from './render.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('an image URL holding a planted value is answered with an image; a real one loads as it is', { timeout: 60_000 }, async () => {
  const server = createServer((req, res) => {
    if (req.url.startsWith('/real.png')) return res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    if (req.url.startsWith('/img/')) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html lang="en"><head><title>t</title></head><body><img id="planted" alt="a poster" src="/img/w500item-1"><img id="real" alt="a logo" src="/real.png"></body></html>');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext(CONTEXT);
    await applyWorld(ctx, origin, { bodies: {}, storage: null, override: null });
    const page = await ctx.newPage();
    await page.goto(origin + '/', { waitUntil: 'load' });
    const loaded = await page.evaluate(() => [...document.images].map((i) => [i.id, i.complete && i.naturalWidth > 0]));
    assert.deepEqual(loaded, [['planted', true], ['real', true]]);
  } finally {
    await browser.close();
    server.close();
  }
});
