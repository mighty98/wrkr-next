import { shuffled, top } from '/deck.js';

const $ = (id) => document.getElementById(id);
let game, dealing = 0;

function draw() {
  $('table').replaceChildren(...game.table.map((c) => { const e = document.createElement('span'); e.className = 'card'; e.textContent = c; return e; }));
  $('pile').textContent = `Pile: ${top(game.pile, Number($('many').value)).join(' ') || 'empty'}`;
  $('moves').textContent = `${game.moves} moves, ${game.stock.length} cards left`;
}

// The cards come one after another. The rules of the house say how many.
async function start() {
  const turn = ++dealing, rules = await (await fetch('/rules.json')).json();
  if (turn !== dealing) return;
  game = { stock: shuffled(), table: [], pile: [], moves: 0, past: [] };
  for (let i = 0; i < rules.table; i++) setTimeout(() => { if (turn === dealing) { game.table.push(game.stock.pop()); draw(); } }, 120 * i);
}
$('new').onclick = start;
$('draw').onclick = () => {
  if (!game?.stock.length) return;
  const n = Math.min(Number($('many').value), game.stock.length);
  game.past.push(n); game.pile.push(...game.stock.splice(-n)); game.moves++; draw();
};
$('undo').onclick = () => { const n = game?.past.pop(); if (!n) return; game.stock.push(...game.pile.splice(-n)); game.moves++; draw(); };
$('many').onchange = () => game && draw();

// dust on the felt, for as long as the page is open
const felt = $('felt').getContext('2d');
(function dust() { felt.fillStyle = `rgba(0, 90, 40, ${Math.random() / 4})`; felt.fillRect(Math.random() * 200, Math.random() * 40, 2, 2); requestAnimationFrame(dust); })();
start();
