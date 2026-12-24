import { compare, ready } from '/game.js';

const $ = (id) => document.getElementById(id);
let words = [], word = '', rows = [];

function draw(told = '') {
  $('told').textContent = told;
  $('rows').replaceChildren(...rows.map((r) => { const li = document.createElement('li'); li.textContent = `${r} ${compare(r, word)}`; return li; }));
  $('hint').textContent = rows.length > 1 ? `It begins with ${word[0]}` : '';
}
// The list is asked for anew each time: it is changed often.
async function pick() {
  words = await (await fetch('/words.json')).json();
  word = words[Math.floor(Math.random() * words.length)]; rows = [];
  draw('A new word');
}
$('random').onclick = pick;
$('guess').onsubmit = (e) => {
  e.preventDefault();
  const guess = e.target.elements.word.value.toUpperCase();
  if (!ready(guess)) return draw('Five letters, please');
  rows.push(guess); e.target.reset();
  draw(guess === word ? 'That is it!' : `${rows.length} tries`);
};
pick();
