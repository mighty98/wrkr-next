import { shown } from './score.js';

const $ = (id) => document.getElementById(id), PAGES = ['Every press is a point.', 'That is all.'];
let points = 0, page = localStorage.getItem('seen') ? PAGES.length : 0;
function draw() {
  $('points').textContent = `${shown(points)} points`;
  $('tutorial').hidden = page >= PAGES.length;
  if (page < PAGES.length) { $('page').textContent = PAGES[page]; $('next').textContent = page === PAGES.length - 1 ? 'Play' : 'Next'; }
}
$('more').onclick = () => { points++; draw(); };
$('again').onclick = () => { points = 0; draw(); };
$('next').onclick = () => { if (++page === PAGES.length) localStorage.setItem('seen', 'yes'); draw(); };
draw();
