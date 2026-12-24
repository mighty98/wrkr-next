// A small shop for `wrkr verify`'s tests: products, a cart (kept in the browser), sign-in, an order.
// node server.js (PORT from the environment). Sign in: demo / demo-pass (test values).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const PRODUCTS = [
  { id: 'mug', name: 'Mug', cents: 1250 },
  { id: 'tee', name: 'T-shirt', cents: 2000 },
  { id: 'sticker', name: 'Sticker', cents: 350 },
];
const signedIn = (req) => /(?:^|;\s*)sid=demo-session(?:;|$)/.test(req.headers.cookie ?? '');
const body = (req) => new Promise((ok) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => ok(b)); });
const json = (res, code, v, headers = {}) => { res.writeHead(code, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(v)); };

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/products') return json(res, 200, PRODUCTS);
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const b = await body(req);
    const f = req.headers['content-type']?.includes('json') ? JSON.parse(b || '{}') : Object.fromEntries(new URLSearchParams(b));
    if (f.user === 'demo' && f.password === 'demo-pass') { res.writeHead(303, { location: f.next || '/', 'set-cookie': 'sid=demo-session; Path=/; HttpOnly' }); return res.end(); }
    res.writeHead(303, { location: '/login.html?wrong=1' });
    return res.end();
  }
  if (url.pathname === '/api/orders' && req.method === 'POST') {
    if (!signedIn(req)) return json(res, 401, { error: 'sign in first' });
    const o = JSON.parse((await body(req)) || '{}');
    return json(res, 201, { id: 'A-1001', name: o.name, items: o.items?.length ?? 0 });
  }
  let path = url.pathname === '/' ? '/index.html' : url.pathname;
  if (path === '/cart.html' && !signedIn(req)) { res.writeHead(302, { location: '/login.html?next=/cart.html' }); return res.end(); }
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); }
}).listen(Number(process.env.PORT ?? 3000), '127.0.0.1', function () { console.log(`shop on http://localhost:${this.address().port}/`); });
