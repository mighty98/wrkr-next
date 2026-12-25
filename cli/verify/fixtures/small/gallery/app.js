import { count, heart, next } from './shelf.js';

const $ = (id) => document.getElementById(id), pictures = ['sea', 'hill', 'town'], liked = new Set();
let at = 0;
// The time in the address, so that no old picture is shown from the store of the browser.
const draw = () => {
  $('show').src = `/pictures/${pictures[at]}.svg?t=${Date.now()}`;
  $('heart').src = `/pictures/${heart(liked.has(at))}.svg`;
  $('liked').textContent = count(liked.size);
};
const on = () => { at = next(at, pictures.length); draw(); };
$('next').onclick = on;
$('like').onclick = () => { if (!liked.delete(at)) liked.add(at); draw(); };
setInterval(on, 4000);
draw();
