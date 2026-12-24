import { monthly, rest } from '/loan.js';

const $ = (id) => document.getElementById(id), num = (id) => Number($(id).value) || 0, euro = (n) => `€${Math.round(n).toLocaleString('en')}`;
function draw() {
  $('early').hidden = !$('extra').checked;
  const sum = $('extra').checked ? rest(num('price'), num('amount')) : num('price'), cost = monthly(sum, num('interest'), num('years') || 1);
  $('month').textContent = `${euro(cost)} a month`;
  $('sum').textContent = `${euro(cost * 12 * (num('years') || 1))} in all`;
  window.track?.('changed');
}
for (const e of document.querySelectorAll('input')) e.addEventListener('input', draw);
draw();
