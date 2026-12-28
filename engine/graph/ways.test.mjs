// The ways through a product: what somebody can start, and what runs from there. Small projects of our own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';
import { elementsOf, pagesOf } from './ways/pages.mjs';
import { openWays } from './ways/index.mjs';

const PAGE = /\.(html|ejs)$/;
async function open(files) {
  const all = Object.entries(files), code = all.filter(([p]) => !PAGE.test(p)).map(([path, text]) => ({ path, text }));
  return openWays(await openGraph(code), { pages: pagesOf(new Map(all.filter(([p]) => PAGE.test(p))), (paths) => new Map(paths.map((p) => [p, files[p]])), code.map((f) => f.path)) });
}
const said = (w) => `${w.kind} ${w.on.key || w.on.address || w.says || w.on.tag || w.on.code || ''}`.trim(), runs = (w) => w.code.map((c) => c.name).filter(Boolean).sort();
const find = (all, text) => { const l = all.list.filter((w) => said(w) === text); assert.equal(l.length, 1, `${text}: ${all.list.map(said).join(' | ')}`); return l[0]; };
const REACT = { 'package.json': '{"dependencies":{"react":"19"}}' };

test('a button leads to everything it runs, a form is one thing with its fields, a link only leads elsewhere', async () => {
  const all = await open({ ...REACT, 'App.jsx': `import { useState } from 'react';
import { save, drop } from './orders';
export default function App() {
  const [name, setName] = useState('');
  const send = (event) => { event.preventDefault(); save(name); };
  return <main>
    <form onSubmit={send}><input placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} /><button>Send</button><button type="button" onClick={() => setName('')}>Empty</button></form>
    <button onClick={() => drop(name)}><b>Delete</b> it</button>
    <a href="/help">Help</a>
  </main>;
}`, 'orders.js': `const tell = (what) => fetch('/api/orders', { method: 'POST', body: JSON.stringify(what) });
export function save(name) { tell({ name }); }
export function drop(name) { tell({ gone: name }); }`, 'main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App';\ncreateRoot(document.body).render(<App />);" });
  const form = find(all, 'act Send Empty');
  assert.deepEqual([form.on.tag, form.on.events, form.parts.map((p) => p.says)], ['form', ['submit'], ['Name', 'Send']]);
  assert.deepEqual(runs(form).filter((n) => /save|tell|drop|send/.test(n)), ['save', 'send', 'tell']);
  assert.deepEqual(runs(find(all, 'act Delete it')), ['drop', 'tell']);
  assert.equal(find(all, 'act Empty').on.tag, 'button');
  assert.equal(find(all, 'link Help').to, '/help');
});

test('a part that is used twice is two things, called by the words each has', async () => {
  const all = await open({ ...REACT, 'App.jsx': `import { Button } from './Button';
const open = () => alert(1), close = () => alert(2);
export default () => <p><Button onPress={open}>Open</Button><Button onPress={close}>Close</Button></p>;`, 'Button.jsx': 'export const Button = ({ onPress, children }) => <button className="b" onClick={onPress}>{children}</button>;' });
  assert.deepEqual(runs(find(all, 'act Open')), ['open']);
  assert.deepEqual(runs(find(all, 'act Close')), ['close']);
  assert.equal(all.list.filter((w) => w.kind === 'act').length, 2);
});

test('each entry of a list that is written out is a thing of its own; a list somebody adds to is one', async () => {
  const all = await open({ ...REACT, 'App.jsx': `import { useState } from 'react';
const settings = [{ key: 'size', name: 'Size' }, { key: 'tone', name: 'Tone' }];
const set = (key, value) => localStorage.setItem(key, value);
export default function App() {
  const [notes, setNotes] = useState([]);
  return <div>{settings.map((s) => <Setting setting={s} />)}
    {notes.map((n) => <button onClick={() => setNotes(notes.filter((x) => x !== n))}>Remove</button>)}
    <button onClick={() => setNotes([...notes, { text: 'new' }])}>Add</button></div>;
}
function Setting({ setting }) { return <label>{setting.name}<input onChange={(e) => set(setting.key, e.target.value)} /><button onClick={() => set(setting.key, '')}>Back</button></label>; }` });
  const rows = all.list.filter((w) => w.row);
  assert.deepEqual(rows.map((w) => [w.row.fields.name, w.row.line, w.parts.length]), [['Size', 2, 2], ['Tone', 2, 2]]);
  assert.ok(find(all, 'act Remove') && find(all, 'act Add'));
});

test('one way for each key a listener asks for, with what that key runs', async () => {
  const all = await open({ 'a.js': `document.addEventListener('keydown', (event) => {
  if (event.repeat) return;
  switch (event.key) {
    case 'p': play(); break;
    case 'Escape': stop(); break;
  }
});
function play() { sound(); }
function stop() { sound(0); }
function sound() {}` });
  assert.deepEqual(runs(find(all, 'key p')).filter((n) => n), ['play', 'sound']);
  assert.deepEqual(runs(find(all, 'key Escape')).filter((n) => n), ['sound', 'stop']);
  assert.equal(all.list.length, 2);
});

test('pages: by the table of a router, with what is run when one is opened', async () => {
  const all = await open({ ...REACT, 'main.jsx': `import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import { Orders } from './Orders';
import { Help } from './Help';
createRoot(document.body).render(<BrowserRouter><Routes><Route path="/" element={<Orders />} /><Route path="/help" element={<Help />} /></Routes></BrowserRouter>);`,
  'Orders.jsx': "import { useEffect } from 'react';\nconst load = () => fetch('/api/orders');\nexport function Orders() { useEffect(() => { load(); }, []); return <p>Orders</p>; }", 'Help.jsx': 'export function Help() { return <p>Help</p>; }' });
  assert.deepEqual(runs(find(all, 'page /')), ['Orders', 'load']);
  assert.deepEqual(runs(find(all, 'page /help')), ['Help']);
});

test('a request goes on at the address it asks, and a page the server fills in at the address that fills it', async () => {
  const all = await open({ 'package.json': '{"dependencies":{"express":"5"}}', 'server.js': `import express from 'express';
import { book } from './book.js';
const app = express();
app.post('/api/book', (req, res) => { book(req.body.name); res.json({ ok: true }); });
app.get('/rooms', (req, res) => res.render('rooms'));
app.post('/rooms', (req, res) => { book(req.body.room); res.redirect('/rooms'); });`, 'book.js': 'export function book(name) { return name; }',
  'web/page.js': "document.querySelector('#book').addEventListener('click', () => fetch('/api/book', { method: 'POST' }));",
  'web/index.html': '<h1>Hotel</h1><button id="book">Book</button><script src="page.js"></script>', 'views/rooms.ejs': '<h1>Rooms</h1><% if (free) { %><form method="post" action="/rooms"><input name="room"><input type="hidden" name="t" value="<%= token %>"><button>Take it</button></form><% } %><a href="/rooms">Again</a>' });
  const post = find(all, 'address POST /api/book'), rooms = find(all, 'address POST /rooms'), shown = find(all, 'address GET /rooms');
  assert.ok(runs(post).includes('book'));
  assert.deepEqual(find(all, 'act Book').asks, [post.id]);
  const form = find(all, 'act Take it');
  assert.deepEqual([form.asks, form.parts.map((p) => p.says)], [[rooms.id], ['room', 'Take it']]);
  assert.deepEqual(find(all, 'page Rooms').shownBy, [shown.id]);
  assert.ok(find(all, 'link Again').asks.includes(shown.id));
});

test('what a change reaches: by what runs, by a value at the top of a file, over a request; and nothing else', async () => {
  const files = { 'package.json': '{"dependencies":{"express":"5"}}', 'server.js': `import express from 'express';
import { price } from './price.js';
const app = express();
app.post('/api/pay', (req, res) => { res.json({ sum: price(req.body.n) }); });
app.get('/api/about', (req, res) => { res.json({ name: 'shop' }); });`, 'price.js': 'const EACH = 19;\nexport function price(n) {\n  return n * EACH;\n}',
  'page.js': "document.querySelector('#pay').addEventListener('click', () => fetch('/api/pay', { method: 'POST' }));\ndocument.querySelector('#more').addEventListener('click', () => alert(1));" };
  const all = await open(files), at = (path, line) => all.touched(new Map([[path, new Set([line])]])).map((w) => w.on.address || w.on.code).sort();
  const pay = ["POST /api/pay", "document.querySelector('#pay')"];
  assert.deepEqual(at('price.js', 3), pay);
  assert.deepEqual(at('price.js', 1), pay);
  assert.deepEqual(at('page.js', 2), ["document.querySelector('#more')"]);
  assert.deepEqual(at('README.md', 1), []);
});

test('commands somebody types: told to a library, or a file a framework finds by its name', async () => {
  const all = await open({ 'cli.py': `import argparse
def seed(args):
    fill()
def fill():
    pass
def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers()
    one = sub.add_parser("seed")
    one.add_argument("--all")
    one.set_defaults(func=seed)
    sub.add_parser("check").set_defaults(func=check)
def check(args):
    pass
`, 'shop/management/commands/remind.py': 'from django.core.management.base import BaseCommand\n\nclass Command(BaseCommand):\n    def handle(self, *args, **options):\n        send()\n\ndef send():\n    pass\n' });
  assert.deepEqual(runs(find(all, 'command seed')), ['fill', 'seed']);
  assert.deepEqual(runs(find(all, 'command check')), ['check']);
  assert.ok(runs(find(all, 'command remind')).includes('send'));
});

test('elements of a page with the marks of a template language in it', () => {
  const els = elementsOf('<!-- <a href="/no"> -->\n{% if a > b %}<a class="x {% if c %}on{% endif %}" href="{% url \'shop:cart\' id %}">To the {{ cart.name }} cart</a>{% endif %}\n<select name=size><option>S</select><br><input type="text" disabled>');
  assert.deepEqual(els.map((e) => [e.tag, e.line]), [['a', 2], ['select', 3], ['option', 3], ['br', 3], ['input', 3]]);
  assert.deepEqual([els[0].attrs.href, els[0].says, els[4].attrs], ["{% url 'shop:cart' id %}", 'To the cart', { type: 'text', disabled: '' }]);
});
