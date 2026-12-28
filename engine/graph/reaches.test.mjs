// What has to be true for a line to run, on small projects of our own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openGraph } from './index.mjs';
import { openReaches } from './reaches/index.mjs';

const open = async (files) => openReaches(await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))));
const lineOf = (text, part) => text.split('\n').findIndex((l) => l.includes(part)) + 1;
const need = (n) => `${n.of ? `${n.of}: ` : ''}${n.code.replace(/\s+/g, ' ')} is ${n.is}`;
const start = (w) => `${w.start.event}${w.start.on ? ` on ${w.start.on.tag ? `<${w.start.on.tag}>` : w.start.on.code}` : ''}`;
/** The ways to the line with this text, each `event: needs`. */
async function ways(files, path, part) { const got = (await open(files)).at(path, lineOf(files[path], part)); return got.ways.filter((w) => !w.within).map((w) => [start(w), ...w.needs.map(need)].join(' | ')); }
/** The values asked for on the ways to a line: { code: [origins] }. */
async function origins(files, path, part) {
  const got = (await open(files)).at(path, lineOf(files[path], part)), out = {};
  const walk = (v) => { if (v.from) out[v.code] = [...new Set([...out[v.code] || [], ...v.from.map((o) => [o.kind, o.reads ?? o.part ?? o.where ?? o.route ?? (o.kind === 'constant' ? o.value : null) ?? o.why, o.name ?? o.key ?? o.names?.join('.')].filter((x) => x !== undefined && x !== null && x !== '').join(' '))])]; for (const x of v.of || []) walk(x); };
  for (const n of [...got.inside, ...got.ways.flatMap((w) => w.needs)]) walk(n.test);
  return out;
}

test('a function that begins where its file begins is found there', async () => {
  const js = 'function f(n) {\n  if (n > 2) return 1;\n  return 0;\n}\nf(3);\n', reach = await open({ 'a.js': js });
  assert.deepEqual(reach.at('a.js', 3).inside.map((x) => x.test.of[0].from.map((o) => [o.kind, o.value, o.line])), [[['constant', '3', 5]]]);
});

test('one name for another in a condition is a changed test', async () => {
  const js = 'export function f(a, b) {\n  const out = a ? 1 : 2;\n  return out;\n}\n', got = (await open({ 'a.js': js })).changed('a.js', 2, js.replace('a ?', 'b ?'));
  // (the condition, and not all of what hangs on it)
  assert.deepEqual([got.was.code, got.now.code, got.test?.was.code, got.test?.now.code], ['a', 'b', 'a', 'b']);
});

test('a call that only reads, by its parts: sure, not known whose it is, and one of the project', async () => {
  const js = `import { given } from 'somewhere';
const own = { includes: (x) => x > 3 };
export function sure(x) { if ([1, 2].includes(x)) {
  first(); } }
export function open(list, x) { if (given.list.includes(x)) {
  second(); } }
export function mine(x) { if (own.includes(x)) {
  third(); } }
`, r = await open({ 'a.js': js }), at = (part) => { const { test: t, plain } = r.at('a.js', lineOf(js, part)).inside[0]; return [t.op ?? null, t.may ?? false, plain, t.of?.map((x) => x.code) ?? null]; };
  assert.deepEqual([at('first()'), at('second()'), at('third()')], [['call', false, true, ['[1, 2]', 'x']], ['call', true, false, ['given.list', 'x']], [null, false, false, null]]);
});

test('a field is set where it is written, and not where the thing that has it was put later', async () => {
  const js = `let parcels = [];
let other = { on: false };
const box = { on: false };
const draw = () => parcels.map((p) => { check.addEventListener('click', () => { p.checked = true; draw(); }); });
form.addEventListener('submit', () => { parcels = [...parcels, { checked: false }]; });
form.addEventListener('focus', () => { box.on = true; });
form.addEventListener('blur', () => { other = box; });
form.addEventListener('input', () => { parcels = [{ checked: box.on }]; });
send.addEventListener('click', () => { for (const p of parcels) if (p.checked) {
  go(p);
} });
stop.addEventListener('click', () => { if (other.on) {
  halt();
} });
`, at = async (part) => { const got = (await open({ 'depot.js': js })).at('depot.js', lineOf(js, part)); return got.inside.flatMap((n) => n.test.from || []).filter((o) => o.kind === 'constant' && o.set).map((o) => [o.value, o.line, o.set.line, ...(o.held ? [o.held.line] : [])].join(' ')).sort(); };
  // the value, where it stands, where it is set, and where the thing that has it was put after that; what is taken over from another field is set where it is taken over
  assert.deepEqual(await at('go(p)'), ['false 3 8 5', 'false 5 5', 'true 4 4 5', 'true 6 8 5']);
  assert.deepEqual(await at('halt()'), ['false 2 2', 'false 3 7', 'true 6 6 7']);
});

test('what a function asks before a line: branches, what was left before, loops, one of several cases', async () => {
  const js = `document.addEventListener('keydown', (event) => {
  if (event.repeat) return;
  if (busy) { stop(); } else if (event.key === 'a') {
    first();
  }
  for (const x of list) { if (!x.on) continue; each(x); }
  switch (event.code) {
    case 'KeyA': one(); break;
    case 'KeyB':
    case 'KeyC': two(); break;
    default: rest();
  }
  try { load(); } catch { failed(); }
});
`;
  const at = async (part) => (await ways({ 'a.js': js }, 'a.js', part))[0];
  assert.equal(await at('first()'), 'keydown on document | event.repeat is false | busy is false | event.key === \'a\' is true');
  assert.equal(await at("'KeyC'"), "keydown on document | event.repeat is false | event.code === 'KeyB' || event.code === 'KeyC' is true");
  assert.equal(await at('rest()'), "keydown on document | event.repeat is false | event.code === 'KeyA' is false | event.code === 'KeyB' is false | event.code === 'KeyC' is false");
  assert.match(await at('failed()'), /throws: load\(\) is true/);
});

const PAGE = {
  'main.jsx': `import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.body).render(<App />);\n`,
  'App.jsx': `import { useState } from 'react';
import { Amount } from './Amount';
export function App() {
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(0);
  const change = (name, value) => {
    if (name !== 'total') return;
    setTotal(Number(value));
  };
  return <main>
    <button onClick={() => setOpen(true)}>Edit</button>
    {open && <Amount name="total" value={total} onChange={change} />}
    <p>{total > 100 ? 'a lot' : 'little'}</p>
  </main>;
}
`,
  'Amount.jsx': `import { useState } from 'react';
export function Amount(props) {
  const [text, setText] = useState('');
  const leave = () => {
    if (text.length > 2) props.onChange(props.name, text);
  };
  return <input disabled={!props.name} value={text} onChange={(e) => setText(e.target.value)} onBlur={leave} />;
}
`,
};

test('a function handed down to a part of the page runs where that part calls it, with what that part gives it', async () => {
  assert.deepEqual(await ways(PAGE, 'App.jsx', 'setTotal(Number'), ["blur on <input> | shown: open is true | enabled: !props.name is false | text.length > 2 is true | name !== 'total' is false"]);
  const of = await origins(PAGE, 'App.jsx', 'setTotal(Number');
  assert.deepEqual(of.open, ['constant false', 'constant true']);
  assert.deepEqual(of['text.length'], ['constant', 'field value']);
  assert.deepEqual(of.name, ['constant total']);
});

test('a place that writes a value is named with each origin', async () => {
  const got = (await open(PAGE)).at('App.jsx', lineOf(PAGE['App.jsx'], 'setTotal(Number')), open_ = got.ways[0].needs[0].test.from;
  assert.deepEqual(open_.map((o) => [o.value, o.set.line, o.set.col]), [['false', 4, 9], ['true', 11, 28]]);
  const field = got.ways[0].needs[2].test.of[0].from.find((o) => o.kind === 'field');
  assert.deepEqual([field.on.tag, field.reads, field.set.line], ['input', 'value', 7]);
});

test('an object that is put together: a name that is worked out can be any name', async () => {
  const from = async (put, first = '{ month: 0 }') => {
    const text = `import { log } from './log';\nconst s = { sums: ${first} };\nfunction add(k, v) { ${put} }\nfunction show() {\n  if (s.sums.month > 0) log(1);\n}\nbutton.addEventListener('click', show);\ninput.addEventListener('input', (e) => add(e.target.name, e.target.value));\n`;
    return (await origins({ 'a.js': text }, 'a.js', 'log(1)'))['s.sums.month'].filter((x) => x !== 'constant 0').sort();
  };
  const may = ['field value'], none = 'constant';   // (it is not there: undefined)
  for (const [put, want] of [
    ['s.sums = { ...s.sums };', []], ['s.sums = { ...s.sums, [k]: v };', may], ["s.sums = { ...s.sums, ['month']: v };", may], ["s.sums = { ...s.sums, ['day']: v };", []],
    ['s.sums = { [k]: v, month: 3 };', ['constant 3']], ['s.sums = { month: 3, [k]: v };', ['constant 3', ...may]], ['s.sums = { month: 3, ...v };', ['constant 3', ...may]], ['s.sums = { month: 3, ...{ day: 1 } };', ['constant 3']], ['s.sums = { ...s.sums, ...(k && { month: v }) };', [none, ...may]],
    ['s.sums = { [k]: v };', [none, ...may]], ['s.sums[k] = v;', may], ['Object.assign(s.sums, v);', may], ['Object.assign(s.sums, { [k]: v });', may], ['Object.assign(s.sums, { day: v });', []], ['Object.assign(s, { sums: { month: v } });', may],
    ['s.sums = Object.assign({}, s.sums, { [k]: v });', [none, ...may]], ['s.sums = Object.fromEntries([[k, v]]);', [none, ...may]], ['Object.defineProperty(s.sums, k, { value: v });', may], ['Reflect.set(s.sums, k, v);', may], ['delete s.sums[k];', [none]],
  ]) assert.deepEqual(await from(put), want, put);
  // a Map: what is set under a name that is not known is one of what is in it
  const text = "import { log } from './log';\nconst m = new Map([['month', 0]]);\nfunction add(k, v) { m.set(k, v); }\nfunction show() {\n  if (m.get('month') > 0) log(1);\n}\nbutton.addEventListener('click', show);\ninput.addEventListener('input', (e) => add(e.target.name, e.target.value));\n";
  assert.deepEqual((await origins({ 'a.js': text }, 'a.js', 'log(1)')).m, ['data', 'field value']);
});

test('what every part below is given by one above, and what is kept in the browser', async () => {
  const files = {
    'store.jsx': `import { createContext, useContext, useState } from 'react';
const Orders = createContext(null);
export function Provider({ children }) {
  const [orders, setOrders] = useState(() => JSON.parse(localStorage.getItem('orders') || '[]'));
  const remove = (id) => {
    setOrders((now) => now.filter((o) => o.id !== id));
  };
  return <Orders.Provider value={{ orders, remove }}>{children}</Orders.Provider>;
}
export const useOrders = () => useContext(Orders);
`,
    'List.jsx': `import { useOrders } from './store';
export function List() {
  const { orders, remove } = useOrders();
  if (!orders.length) return null;
  return orders.map((o) => <button key={o.id} onClick={() => remove(o.id)}>x</button>);
}
`,
    'main.jsx': `import { render } from 'react-dom';\nimport { List } from './List';\nimport { Provider } from './store';\nrender(<Provider><List /></Provider>, document.body);\n`,
  };
  assert.deepEqual(await ways(files, 'store.jsx', 'setOrders((now)'), ['click on <button> | shown: !orders.length is false | list: orders is true']);
  assert.ok((await origins(files, 'store.jsx', 'setOrders((now)'))['orders.length'].includes('stored localStorage orders'));
});

test('one use of a function that is given another does not count for a second use of it', async () => {
  const files = { 'a.jsx': `import { useState } from 'react';
const useBusy = (work) => { const [busy, setBusy] = useState(false); return { busy, run: async () => { setBusy(true); await work(); } }; };
const save = () => {
  put('saved');
};
const load = () => {};
export default function Page() {
  const one = useBusy(save), { run } = useBusy(load);
  return <><button onClick={one.run}>Save</button><a onClick={run}>Load</a></>;
}
` };
  assert.deepEqual(await ways(files, 'a.jsx', "put('saved')"), ['click on <button>']);
});

test('parts that are classes, that are given a function to fill them, that stand in a list or are fetched when they are shown', async () => {
  const files = {
    'package.json': '{"dependencies":{"next":"13"}}',
    'pages/index.jsx': `import { All } from '../All';
import { Panel } from '../Panel';
export default function Home() {
  return <All parts={[Panel]} />;
}
`,
    'All.jsx': `import { lazy } from 'react';
const Help = lazy(() => import('./Help'));
export function All(props) {
  const { parts } = props;
  return <>{parts.map((Part) => <Part title="a" />)}<Help /></>;
}
`,
    'Help.jsx': `const Help = () => {
  hint();
  return null;
};
export default Help;
`,
    'Panel.jsx': `import { Component } from 'react';
import { Fold } from './Fold';
export class Panel extends Component {
  state = { count: 0 };
  more = () => {
    if (this.state.count > 2) return;
    this.setState({ count: this.state.count + 1 });
  };
  render() { return <Fold onFold={this.more}>{(open) => (open ? shown(this.props.title) : null)}</Fold>; }
}
`,
    'Fold.jsx': `import { useState } from 'react';
export function Fold({ children, ...rest }) {
  const [open, setOpen] = useState(false);
  return <section><button {...rest} onClick={() => { setOpen(!open); rest.onFold(); }}>fold</button>{children(open)}</section>;
}
`,
  };
  assert.deepEqual(await ways(files, 'Panel.jsx', 'this.setState'), ['click on <button> | list: parts is true | this.state.count > 2 is false']);
  assert.deepEqual((await origins(files, 'Panel.jsx', 'this.setState'))['this.state.count'], ['constant this.state.count + 1', 'constant 0']);
  assert.deepEqual(await ways(files, 'Help.jsx', 'hint()'), ['load']);
  const got = (await open(files)).at('Panel.jsx', lineOf(files['Panel.jsx'], 'render()'), files['Panel.jsx'].split('\n')[8].indexOf('shown(') + 1);
  assert.deepEqual(got.ways.map((w) => [start(w), ...w.needs.map(need)].join(' | ')), ['load | list: parts is true | open is true']);
});

test('a name that is given once stands for what it is given', async () => {
  const means = (v) => (v.means ? { [v.code]: means(v.means) } : v.of ? [v.op, ...v.of.map(means)] : v.code);
  const of = async (files, path, part) => means((await open(files)).at(path, lineOf(files[path], part)).inside[0].test);
  const jsx = `import { useMemo, useState } from 'react';
import { most } from './most';
export function Form() {
  const [a, setA] = useState(0), [b, setB] = useState(0);
  const ready = a > 0 && b > 0, little = useMemo(() => a < most, [a]);
  let late = a > 5;
  const rows = [a, b].map((x) => x), fits = (n) => n < 9;
  const save = () => {
    if (!ready) return;
    one();
  };
  const send = () => { late = false; if (little) {
    two(); } };
  const put = () => { if (late) {
    three(); } };
  const go = () => { if (fits(b)) {
    four(); } };
  const all = () => { if (rows) {
    five(); } };
  return <form onSubmit={save} onReset={send} onClick={put} onKeyUp={go} onBlur={all}><input onChange={(e) => { setA(e.target.value); setB(1); }} /></form>;
}
`, files = { 'a.jsx': jsx, 'most.js': 'export const most = 3 * 2;\n' };
  assert.deepEqual(await of(files, 'a.jsx', 'one()'), ['not', { ready: ['and', ['>', 'a', '0'], ['>', 'b', '0']] }]);
  assert.deepEqual(await of(files, 'a.jsx', 'two()'), { little: ['<', 'a', { most: '3 * 2' }] });
  assert.equal(await of(files, 'a.jsx', 'three()'), 'late');
  assert.deepEqual(await of(files, 'a.jsx', 'four()'), { 'fits(b)': ['<', 'n', '9'] });
  assert.equal(await of(files, 'a.jsx', 'five()'), 'rows');
  const vue = `<script setup>
import { computed, ref } from 'vue';
const n = ref(0), ok = computed(() => n.value > 2);
const go = () => { if (ok.value) {
  next(); } };
</script>
<template><button @click="go">x</button><input v-model="n"></template>
`;
  assert.deepEqual(await of({ 'a.vue': vue }, 'a.vue', 'next()'), { 'ok.value': ['>', 'n.value', '2'] });
  const svelte = `<script>
  let n = 0;
  $: ok = n > 2;
  const go = () => { if (ok) {
    next(); } };
</script>
<button on:click={go}>x</button><input bind:value={n}>
`;
  assert.deepEqual(await of({ 'a.svelte': svelte }, 'a.svelte', 'next()'), { ok: ['>', 'n', '2'] });
});

test('Vue: conditions of the page part, a field that writes to a value, a watcher that waits for it', async () => {
  const files = { 'Form.vue': `<template>
  <form v-if="open" @submit.prevent="send">
    <input v-model="name" name="who">
    <button :disabled="!name" @click="send">Send</button>
  </form>
</template>
<script setup>
import { ref, watch } from 'vue';
const open = ref(location.hash === '#new'), name = ref('');
function send() {
  if (name.value === 'me') return;
  post(name.value);
}
watch(name, () => {
  note();
});
</script>
` };
  assert.deepEqual(await ways(files, 'Form.vue', 'post(name.value)'), ["submit on <form> | shown: open is true | name.value === 'me' is false", "click on <button> | shown: open is true | enabled: !name is false | name.value === 'me' is false"]);
  assert.deepEqual(await ways(files, 'Form.vue', 'note()'), ['input on <input> | shown: open is true']);
  const of = await origins(files, 'Form.vue', 'post(name.value)');
  assert.deepEqual(of.open, ['address hash']);
  assert.deepEqual(of['name.value'], ['constant', 'field value']);
});

test('Svelte: a folder by its name, a store another file writes to, a block that is shown', async () => {
  const files = {
    'package.json': '{"devDependencies":{"@sveltejs/kit":"2"}}',
    'src/lib/game.js': `import { writable } from 'svelte/store';\nexport const playing = writable(false);\n`,
    'src/routes/Play.svelte': `<script>
  import { playing } from '$lib/game';
  const step = (event) => {
    if (event.key === ' ') {
      next();
    }
  };
</script>
{#if $playing}
  <div tabindex="0" on:keydown={step}>x</div>
{:else}
  <button on:click={() => ($playing = true)}>Play</button>
{/if}
`,
  };
  assert.deepEqual(await ways(files, 'src/routes/Play.svelte', 'next()'), ["keydown on <div> | shown: $playing is true | event.key === ' ' is true"]);
  const of = await origins(files, 'src/routes/Play.svelte', 'next()');
  assert.deepEqual(of.$playing, ['constant false', 'constant true']);
  assert.deepEqual(of['event.key'], ['key key']);
});

test('Svelte stores: what is told whenever another is written, one of two that is written to, one of its own making, one the browser keeps', async () => {
  const files = {
    'stores.js': `import { derived, writable } from 'svelte/store';
import { persisted } from 'svelte-persisted-store';
export const mode = writable('day'), day = persisted('day-list', []), night = writable([]);
export const list = derived([mode, day, night], ([$mode, $day, $night]) => ($mode === 'day' ? $day : $night));
export const shown = writable(null);
export function add(fn) { ($mode === 'day' ? day : night).update(fn); }
export function start() {
  list.subscribe((all) => {
    shown.update(() => {
      if (all.length < 1) return null;
      draw(all);
      return all;
    });
  });
}
const count = () => { const { subscribe, update } = writable(0); return { subscribe, more: () => update((n) => n + 1) }; };
export const steps = count();
`,
    'Page.svelte': `<script>
  import { add, start, steps } from './stores';
  let word = '';
  start();
  const enter = () => {
    if (word.length < 5) return;
    add((l) => [...l, word]);
    if ($steps > 3) {
      stop();
    }
  };
</script>
<input bind:value={word}><button on:click={enter}>Enter</button><b on:click={steps.more}>+</b>
`,
  };
  const got = await ways(files, 'stores.js', 'draw(all)');
  assert.deepEqual(got, ['load | all.length < 1 is false', 'click on <button> | word.length < 5 is false | all.length < 1 is false']);
  assert.ok((await origins(files, 'stores.js', 'draw(all)'))['all.length'].includes('stored localStorage day-list'));
  assert.deepEqual((await origins(files, 'Page.svelte', 'stop()')).$steps, ['constant 0', 'unknown what it was before']);
});

test('scripts of one page share their names; what a constructor is handed; functions kept in a list and called by a word', async () => {
  const files = {
    'index.html': '<script src="js/keys.js"></script><script src="js/game.js"></script><script src="js/start.js"></script>',
    'js/keys.js': `function Keys() { this.events = {}; this.listen(); }
Keys.prototype.on = function (word, callback) { if (!this.events[word]) this.events[word] = []; this.events[word].push(callback); };
Keys.prototype.emit = function (word, data) { this.events[word].forEach(function (callback) { callback(data); }); };
Keys.prototype.listen = function () {
  var self = this;
  document.addEventListener('keydown', function (event) { if (event.which === 82) self.emit('again'); else self.emit('move', event.which); });
};
`,
    'js/game.js': `function Game(Input) { this.input = new Input(); this.over = false; this.input.on('move', this.move.bind(this)); this.input.on('again', this.again.bind(this)); }
Game.prototype.move = function (way) {
  if (this.over) return;
  slide(way);
};
Game.prototype.again = function () { this.over = false; };
`,
    'js/start.js': `new Game(Keys);\n`,
  };
  const got = await ways(files, 'js/game.js', 'slide(way)');
  assert.equal(got.length, 1);
  assert.match(got[0], /^keydown on document \| event\.which === 82 is false \| .*this\.over is false$/);
});

test('scripts written into a page of html, and into a template of one', async () => {
  const files = {
    'web/index.html': `<!doctype html>
<title>Shop</title>
<!-- <button onclick="old()">Old</button> -->
<button id="pay" class="big">Pay now</button><a href="#" onclick="if (open) more(2); return false">More</a>
<script type="application/json">{"a": 1}</script>
<script type="module">
import { pay } from '/src/shop.js';
const $ = (id) => document.getElementById(id);
$('pay').onclick = () => {
  if (sum > 0) pay(sum);
};
</script>
<script src="more.js"></script>
<script>var open = false; function show(n) { open = n > 1; }</script>
</html>
`,
    'web/src/shop.js': 'export function pay(sum) {\n  fetch("/api/pay", { method: "POST" });\n}\n',
    'web/more.js': 'function more(n) {\n  show(n);\n}\n',
    'views/list.html': `{% extends "base.html" %}
{% block body %}
<form id="add"><input name="who" value="{{ who }}">{% if can %}<button onclick='add("{{ id }}")'>Add</button>{% endif %}</form>
<script>
  var limit = {{ limit|safe }}, name = "{{ name }}", list = [];
  {% for x in list %}
  list.push({{ x }});
  {% endfor %}
  function add(id) {
    if (list.length < limit) {
      send(id);
    }
  }
</script>
{% endblock %}
`,
  };
  const graph = await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))), reach = await openReaches(graph);
  const at = (p, part) => reach.at(p, lineOf(files[p], part)).ways.map((w) => [start(w), w.start.on?.text, w.start.path, ...w.needs.map(need)].join(' | '));
  assert.deepEqual(at('web/src/shop.js', 'fetch('), ['click on <button> | Pay now | web/index.html | sum > 0 is true']);
  assert.deepEqual(at('web/index.html', 'open = n > 1'), ['load |  | web/index.html', 'click on <a> | More | web/index.html | open is true']);
  assert.deepEqual(at('views/list.html', 'send(id)'), ['click on <button> | Add | views/list.html | list.length < limit is true']);
  assert.deepEqual(graph.ports().map((p) => [p.title, p.at.path, p.at.line]), [['POST /api/pay', 'web/src/shop.js', 2]]);
});

test('what was handed over for a parameter on the very way, and what is still to be taken out of it', async () => {
  const files = {
    'app.js': `import { open, book } from './rules.js';
let code = '';
const trip = { days: 0 };
document.getElementById('a').onclick = () => open(code);
document.getElementById('b').onclick = () => book({ by: 'van', trip }, code.trim());
`,
    'rules.js': `export function open(given) {
  if (given.length < 4) return 1;
  return check(given);
}
function check(text) { if (text) { return 2; } }
export function book({ trip }, by) {
  if (trip.days > 3 && by) return 3;
}
`,
  };
  const reach = await openReaches(await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))));
  const given = (part, k, ...at) => { let v = reach.at('rules.js', lineOf(files['rules.js'], part)).ways[0].needs[k].test; for (const i of at) v = v.of[i]; const l = []; for (; v; v = v.given) l.push([v.code, v.path, ...(v.way ? [v.way.join('.')] : [])].join(' ')); return l; };
  assert.deepEqual(given('return check', 0, 0), ['given.length rules.js', 'code app.js length']);
  assert.deepEqual(given('return 2', 1), ['text rules.js', 'given rules.js', 'code app.js']);
  assert.deepEqual(given('return 3', 0, 0, 0), ['trip.days rules.js', "{ by: 'van', trip } app.js trip.days"]);
  assert.equal(reach.at('rules.js', 3).inside[0].test.of[0].given, undefined);   // nobody is asked who called
});

test('a setter runs where its holder is written: Vue, an object, a class, a Svelte store of one\'s own', async () => {
  const files = {
    'Todos.vue': `<script setup>
import { computed, ref } from 'vue';
const todos = ref([{ title: 'a', completed: false }]);
const all = computed({
  get() { return todos.value.every((t) => t.completed); },
  set(value) {
    if (value) log(1);
  },
});
function reset() { all.value = false; }
</script>
<template>
  <input type="checkbox" v-model="all">
  <button @click="reset">Reset</button>
</template>
`,
    'store.js': `import { writable } from 'svelte/store';
const raw = writable(0);
export const euros = { subscribe: raw.subscribe, set: (v) => {
  raw.set(v * 100);
} };
export const pair = { set size(v) {
  log(v);
} };
`,
    'Page.svelte': `<script>
  import { euros, pair } from './store';
  const clear = () => { pair.size = 3; };
</script>
<input type="number" bind:value={$euros}>
<button on:click={clear}>Clear</button>
`,
    'box.js': "class Box {\n  set open(v) {\n    log(v);\n  }\n}\nconst box = new Box();\ndocument.getElementById('go').onclick = () => { box.open = 2; };\n",
  };
  const reach = await openReaches(await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))));
  const ways = (p, part) => reach.at(p, lineOf(files[p], part)).ways.map((w) => [start(w), ...w.steps.map((s) => `${s.name} ${s.by}`)].join(' > ')), from = (w) => w.needs[0].test.from.map((o) => [o.kind, o.reads ?? o.value].join(' '));
  assert.deepEqual(ways('Todos.vue', 'log(1)'), ['input on <input> > set event', 'click on <button> > reset event > set sets']);
  assert.deepEqual(reach.at('Todos.vue', lineOf(files['Todos.vue'], 'log(1)')).ways.map(from), [['field value'], ['constant false']]);
  assert.deepEqual(ways('store.js', 'raw.set'), ['input on <input> > set event']);
  assert.deepEqual(ways('store.js', '  log(v)'), ['click on <button> > clear event > size sets']);
  assert.deepEqual(ways('box.js', 'log(v)'), ["click on document.getElementById('go') >  event > open sets"]);
});

test('what is written to a thing of a list by the name it has there', async () => {
  const files = {
    'depot.js': `let parcels = [];
const list = document.getElementById('list');
const draw = () => {
  list.replaceChildren(...parcels.filter((p) => p).map((p) => {
    const check = document.createElement('button'), send = document.createElement('button');
    check.addEventListener('click', () => { p.checked = true; draw(); });
    send.addEventListener('click', () => { parcel(p); });
    return check;
  }));
};
function parcel(p) {
  if (!p.checked) return 'first';
  return 'sent';
}
document.getElementById('new').onclick = () => { parcels = [...parcels, { name: 'a', checked: false }]; draw(); };
document.getElementById('one').onclick = () => { const it = parcels.find((q) => q.name); it.checked = 'found'; };
`,
    'Row.jsx': `import { useState } from 'react';
export function App() {
  const [items] = useState([{ id: 1, done: false }]);
  return <ul>{items.map((item) => <Row key={item.id} item={item} />)}</ul>;
}
function Row({ item }) {
  const go = () => {
    if (item.done) {
      send(item);
    }
  };
  return <li><button onClick={() => { item.done = 'yes'; }}>Do</button><button onClick={go}>Go</button></li>;
}
`,
  };
  const reach = await openReaches(await openGraph(Object.entries(files).map(([path, text]) => ({ path, text }))));
  const from = (p, part) => { const w = reach.at(p, lineOf(files[p], part)).ways[0], t = w.needs.at(-1).test; return [...new Set((t.of ? t.of[0] : t).from.filter((o) => o.kind === 'constant').map((o) => o.value))].map(String).sort(); };
  assert.deepEqual(from('depot.js', "return 'sent'"), ['false', 'found', 'true']);
  assert.deepEqual(from('Row.jsx', 'send(item)'), ['false', 'yes']);
});

test('what is read straight from the page: a field looked for, a form taken as a whole, an element held by a ref', async () => {
  const js = `const $ = (id) => document.getElementById(id);
document.querySelector('#sum').addEventListener('submit', (e) => {
  const a = Number(document.getElementById('a').value), b = $('b').value;
  const note = new FormData(e.target).get('note');
  if (a > 10 && b && note) {
    done();
  }
});
`;
  const [w] = (await open({ 'a.js': js })).at('a.js', 6).ways, [{ of: [[a], b], }, note] = w.needs[0].test.of.map((x) => (x.of ? { of: x.of.map((y) => y.of || y) } : x)), on = (v) => [v.from[0].kind, v.from[0].reads, v.from[0].on.looked.text];
  assert.deepEqual([on(a), on(b), on(note)], [['field', 'value', 'a'], ['field', 'value', 'b'], ['field', 'value', 'note']]);
  assert.deepEqual(note.from[0].on.form.looked, { by: 'querySelector', text: '#sum' });
  const jsx = `import { useRef } from 'react';
export const Ask = () => {
  const box = useRef(null);
  const go = () => {
    if (box.current.value === 'x') {
      yes();
    }
  };
  return <><input name="q" ref={box} /><button onClick={go}>Go</button></>;
};
`, { from } = (await open({ 'b.jsx': jsx })).at('b.jsx', 6).inside[0].test.of[0];
  assert.deepEqual([from[0].kind, from[0].reads, from[0].on.attrs.name], ['field', 'value', 'q']);
});

test('an answer, a library that is not known, and nobody who calls', async () => {
  const files = { 'a.js': `import { ask } from 'somewhere';
async function check() {
  const r = await fetch('/api/orders');
  if (!r.ok) {
    wrong();
  }
  if (ask()) other();
}
check();
const never = () => {
  alone();
};
` };
  const of = await origins(files, 'a.js', 'wrong()');
  assert.deepEqual(of['r.ok'], ['answer GET /api/orders ok']);
  assert.deepEqual((await origins(files, 'a.js', 'other()'))['ask()'], ['unknown ask.() of somewhere']);
  const got = (await open(files)).at('a.js', lineOf(files['a.js'], 'alone()'));
  assert.deepEqual([got.ways.length, got.unseen.map((u) => u.why)], [0, ['nobody is seen who calls never']]);
});

test('the one expression that is another in a new text, and whether it only reads', async () => {
  const js = `function rate(total, n) {\n  const part = total / n;\n  if (part < 10) return save(part);\n  return Math.round(part);\n}\n`, reach = await open({ 'a.js': js });
  const change = (from, to) => { const got = reach.changed('a.js', lineOf(js, from), js.replace(from, to)); return got && [got.was.code, got.now.code, got.was.plain && got.now.plain, got.was.line, got.was.col]; };
  assert.deepEqual(change('part < 10', 'part <= 10'), ['part < 10', 'part <= 10', true, 3, 7]);
  assert.deepEqual(change('total / n', 'total / (n + 1)'), ['n', 'n + 1', true, 2, 24]);
  assert.deepEqual(change('save(part)', 'save(n)'), ['part', 'n', true, 3, 30]);
  assert.deepEqual(change('Math.round(part)', 'save(part)'), ['Math.round(part)', 'save(part)', false, 4, 10]);
  // the widest around it that only reads: the whole condition, or the whole expression where nothing is asked
  const wide = (from, to) => { const { test: x } = reach.changed('a.js', lineOf(js, from), js.replace(from, to)); return x && [x.was.code, x.now.code]; };
  assert.deepEqual([wide('part < 10', 'part < 20'), wide('total / n', 'total / 2'), wide('save(part)', 'save(n)'), wide('Math.round(part)', 'save(part)')], [['part < 10', 'part < 20'], ['total / n', 'total / 2'], ['part', 'n'], null]);
  // both as tests, with where their values come from
  const page = `import { useState } from 'react';
export const Sum = () => {
  const [n, setN] = useState(0);
  const go = () => {
    const over = n > 5;
    if (over && n < 9) say();
  };
  return <input onChange={(e) => setN(e.target.value)} onBlur={go} />;
};
`, { was, now } = (await open({ 'p.jsx': page })).changed('p.jsx', 6, page.replace('n < 9', 'n <= 9'));
  assert.deepEqual([was.op, now.op, now.plain, now.of[0].from.map((o) => o.kind)], ['<', '<=', true, ['constant', 'field']]);
  const { test: whole } = (await open({ 'p.jsx': page })).changed('p.jsx', 6, page.replace('n < 9', 'n < 8'));
  assert.deepEqual([whole.was.code, whole.now.code, whole.now.op, whole.was.of[0].means.op], ['over && n < 9', 'over && n < 8', 'and', '>']);
  assert.equal(change('const part', 'const piece'), null);
  assert.equal(change('  return Math.round(part);', '  log();\n  return Math.round(part);'), null);
});

test('one element for each entry of a list that is written out, and who reads what the top of a file defines', async () => {
  const files = {
    'settings.js': `export const basic = [
  { key: 'sound', label: 'Sound', on: true },
  { key: 'dark', label: 'Dark mode', on: false },
];
const more = { key: 'beta', label: 'Beta', on: false };
export const settings = [...basic, more];
export const price = 12;
const full = { rate: price * 2 };
export const cost = (n) => n * full.rate;
export const free = (n) => n < 3;
`,
    'Settings.svelte': `<script>
  import { settings } from './settings';
  export let set;
</script>
{#each settings as s}
  <label>{s.label}<input type="checkbox" on:change={() => set(s.key)}></label>
{/each}
`,
    'List.jsx': `import { basic, price as p, free } from './settings';
import { useState } from 'react';
const names = ['a', 'b'];
export function List({ extra }) {
  const [own, setOwn] = useState([]);
  const pay = () => p + 1;
  const all = basic.every(free);
  return <>
    {basic.filter((b) => b.on).map((b) =>
      <i key={b.key} />)}
    {names.map((n) => own.map((o) =>
      <b onClick={() => setOwn([n, pay()])} />))}
    {extra.map((x) =>
      <u />)}
  </>;
}
`,
  }, reach = await open(files), at = (p, part) => reach.rows(p, lineOf(files[p], part)).map((x) => [x.list.code, x.rows.map((r) => r.fields.key ?? r.fields[''] ?? r.fields), x.open]);
  assert.deepEqual(at('Settings.svelte', '<input'), [['settings', ['sound', 'dark', 'beta'], null]]);
  assert.deepEqual(reach.rows('Settings.svelte', 6)[0].rows[1], { path: 'settings.js', line: 3, col: 3, endLine: 3, endCol: 49, fields: { key: 'dark', label: 'Dark mode', on: false } });
  assert.deepEqual(at('List.jsx', '<i key'), [['basic.filter((b) => b.on)', ['sound', 'dark'], 'filter leaves some out']]);
  assert.deepEqual(at('List.jsx', '<b onClick'), [['names', ['a', 'b'], null], ['own', ['a', 'b', 'p + 1'], null]]);
  assert.match(at('List.jsx', '<u />')[0][2], /nobody is seen/);
  const read = (part) => reach.readers('settings.js', lineOf(files['settings.js'], part)).map((x) => [x.path, x.name, x.by.join(' > ')]);
  assert.deepEqual(read('price = 12'), [['settings.js', 'cost', 'price > full'], ['List.jsx', 'pay', 'p']]);
  assert.deepEqual(read('const more'), [['Settings.svelte', '', 'more > settings']]);
});
