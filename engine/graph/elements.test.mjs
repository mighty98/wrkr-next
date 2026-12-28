// Every element a file writes, at its place: the text from `<` to where something can be put behind the name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elementsOf } from './elements.mjs';

const named = async (path, source) => (await elementsOf(path, source)).map((e) => source.slice(e.start, e.name));

test('JSX: elements, not types and comparisons', async () => {
  assert.deepEqual(await named('a.tsx', 'const x = useState<string>(1); const y = a < b && c > d;\r\nexport const A = () => <Row<Item> title="x & y" to={1}>\r\n  <><S.Buy/><button icon={<i/>} onClick={() => <b/>}>x</button></></Row>;'), ['<Row<Item>', '<S.Buy', '<button', '<i', '<b']);
});
test('Vue: the page part only, whatever the script says', async () => {
  assert.deepEqual(await named('a.vue', '<script setup>const a = "<b>"</script>\r\n<template>\r\n  <div v-if="a > b" :x="1"><my-c @click="go"/><img src="a"></div>\r\n</template>\n<style>a > b {}</style>'), ['<div', '<my-c', '<img']);
});
test('Svelte: between scripts, styles and blocks', async () => {
  assert.deepEqual(await named('a.svelte', '<script>let a = "<p>";</script>\n{#if a}<button on:click={() => a < 2}>{a}</button>{/if}<style>i {}</style><i/>'), ['<button', '<i']);
});
test('HTML and Angular, a template inside its component too', async () => {
  assert.deepEqual(await named('i.html', '<!doctype html><html lang="en"><head><script>if (a<b) {}</script></head><body><br><!-- <u> --><p>x</p></body></html>'), ['<html', '<head', '<body', '<br', '<p']);
  assert.deepEqual(await named('a.component.html', '<ng-container *ngIf="a > 1"><button (click)="x()" [d]="y">a</button></ng-container>'), ['<ng-container', '<button']);
  assert.deepEqual(await named('a.ts', '@Component({ selector: "x", template: `<div class="a"><b>{{x}}</b></div>` })\nclass A { f = <T>(x: T) => x; o = { template: "<u>" }; }'), ['<div', '<b']);
});
