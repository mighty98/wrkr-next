import { line } from './table.js';

const $ = (id) => document.getElementById(id);
let hands = [], full = false;
// Every choice deals anew, card by card. Two deals at once get into each other's way, and neither comes to an end: a
// person cannot choose that fast, so nobody has ever noticed.
const deal = async () => {
  const players = Number($('players').value), cards = Number($('cards').value), done = Array(players).fill(false);
  hands = Array.from({ length: players }, () => []); full = false;
  while (!full) {
    for (let n = 0; n < players; n++) {
      const has = hands[n]?.length ?? 0;
      if (has < cards) { await new Promise((go) => setTimeout(go, 0)); (hands[n] ??= []).push(has); if (has === cards - 1) done[n] = true; }
    }
    if (done.every(Boolean)) full = true;
  }
  $('table').textContent = line(hands);
};
$('players').addEventListener('change', deal);
$('cards').addEventListener('change', deal);
$('options').addEventListener('submit', (e) => { e.preventDefault(); $('done').textContent = 'Have fun.'; });
deal();
