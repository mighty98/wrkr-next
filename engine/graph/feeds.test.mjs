// Going back from a line: what calls it, what sets the values it reads, in script and in the page part of a component.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openGraph } from './index.mjs';
import { leads } from './feeds.mjs';
import { codeOf } from './markup.mjs';

const at = (text, words) => text.split('\n').findIndex((l) => l.includes(words)) + 1;
async function back(files, path, words) {
  const g = await openGraph(Object.entries(files).map(([p, text]) => ({ path: p, text }))), got = leads(g, new Map([[path, new Set([at(files[path], words)])]]));
  assert.ok(at(files[path], words), words);
  return (p, w) => got.get(p)?.get(at(files[p], w)) ?? null;
}

test('leads: from a handler to its button, and to what puts the first item there', async () => {
  const files = { 'App.jsx': `import { useState } from 'react';
export function App() {
  const [items, setItems] = useState([]);
  const [note, setNote] = useState('');
  const remove = (id) => {
    setItems((all) => all.filter((x) => x.id !== id));
  };
  const save = () => {
    setItems((all) => [...all, { note }]);
  };
  const other = () => alert('hello');
  return <div>
    <input onChange={(e) => setNote(e.target.value)} />
    <button onClick={save}>Save</button>
    <button onClick={other}>Hello</button>
    {items.map((x) => <button onClick={() => remove(x.id)}>Remove</button>)}
  </div>;
}
` };
  const far = await back(files, 'App.jsx', 'x.id !== id');
  assert.equal(far('App.jsx', 'remove(x.id)'), 1);
  assert.ok(far('App.jsx', '[...all, { note }]') > 0, 'what adds an item');
  assert.ok(far('App.jsx', 'onClick={save}') > far('App.jsx', '[...all'), 'the button for that');
  assert.ok(far('App.jsx', 'onChange') > 0, 'the field it takes its words from');
  assert.equal(far('App.jsx', 'onClick={other}'), null, 'a button that has nothing to do with it');
});

test('leads: one line of a longer expression leads to what the whole of it reads', async () => {
  const files = { 'a.js': `export function list(all, onAdd) {
  let items = all;
  const add = (x) => { items = [...items, x]; };
  const shown = items
    .filter((i) => i.open)
    .sort((a, b) => a.n - b.n);
  onAdd(add);
  return shown;
}
` };
  const far = await back(files, 'a.js', 'a.n - b.n');
  assert.ok(far('a.js', 'const shown = items') > 0);
  assert.ok(far('a.js', '[...items, x]') > 0, 'what fills the list');
});

test('leads: through a Vue component, its loop, and a store in another file', async () => {
  const files = {
    'store.js': `import { reactive } from 'vue';\nexport const state = reactive({ tabs: [] });\nexport function close(id) {\n  state.tabs.splice(id, 1);\n}\n`,
    'Tabs.vue': `<template>\n  <ul>\n    <li v-for="(tab, i) in tabs" :key="tab.id">\n      <button\n        @click.stop="shut(i)"\n      >x</button>\n    </li>\n  </ul>\n</template>\n\n<script setup lang="ts">\nimport { state, close } from './store';\nconst tabs = state.tabs;\nfunction shut(i: number) {\n  close(i);\n}\n</script>\n`,
  };
  const far = await back(files, 'store.js', 'splice');
  assert.equal(far('Tabs.vue', 'close(i)'), 1);
  assert.equal(far('Tabs.vue', 'shut(i)"'), 2);
});

test('leads: `this` in a constructor function and its prototype is one thing', async () => {
  const files = { 'game.js': `function Game(input) {\n  this.input = input;\n  this.input.on('move', this.move.bind(this));\n}\nGame.prototype.move = function (d) {\n  return d * 2;\n};\n` };
  const far = await back(files, 'game.js', 'd * 2');
  assert.equal(far('game.js', 'this.move.bind'), 1);
});

test('a component file is code on the lines it was written on', () => {
  const vue = codeOf('A.vue', `<script>\nexport default {}\n</script>\n<template>\n  <Row v-for="x in list" @save="(e) => keep(x, e)" @drop="a = 1; b()">\n    {{ x.name }}\n    <template #cell="{ row }">{{ row.id }}</template>\n  </Row>\n  <img :src="pic">\n</template>\n`).text.split('\n');
  assert.equal(vue[1], 'export default {}');
  assert.match(vue[4], /for \(const \[x\] of \(list\)\) \{.*keep\(x, e\).*a = 1; b\(\);/);
  assert.match(vue[5], /\(\s*x\.name\s*\)/);
  assert.match(vue[6], /const \{ row \} of \[\].*row\.id.*\}/);
  assert.match(vue[8], /\(pic\)/);
  const svelte = codeOf('A.svelte', `<script lang="ts">\n  let items = [];\n</script>\n{#if $open}\n  {#each items as item, i (item.id)}\n    <button on:click={() => drop(item)} class="a {tone}">{item.name}</button>\n  {:else}\n    <p>{@html none}</p>\n  {/each}\n{/if}\n`);
  assert.equal(svelte.typed, true);
  const rows = svelte.text.split('\n');
  assert.match(rows[3], /\(open\)/);
  assert.match(rows[4], /for \(const \[item, i\] of \(items\)\) \{;\(item\.id\)/);
  assert.match(rows[5], /drop\(item\).*\(tone\).*\(item\.name\)/);
  assert.equal(rows.join('').split('{').length, rows.join('').split('}').length, 'every block is closed');
});

test('a table written over several lines leads to where it is read, with all it says', async () => {
  const { feeds } = await import('./feeds.mjs');
  const g = await openGraph([{ path: 'keys.js', text: "function listen() {\n  var map = {\n    38: 0,\n    39: 1,\n  };\n  document.addEventListener('keydown', function (e) {\n    move(map[e.which]);\n  });\n}\n" }]);
  assert.deepEqual(feeds(g.resolver, 'keys.js', new Set([6, 7, 8])).sort(), [2, 3, 4, 5]);
});
