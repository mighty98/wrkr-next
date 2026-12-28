import { full, lucky } from './rules.js';

const $ = (id) => document.getElementById(id), entries = [];
let number = 5;
const draw = () => {
  $('book').textContent = `${entries.length} in the book. ${full(entries)}`;
  $('luck').textContent = `${number} ${lucky(number)}`;
};
// The field empties itself: the next entry is typed into the same one.
$('entry').onchange = (e) => { if (!e.target.value) return; entries.push(e.target.value); e.target.value = ''; draw(); };
$('double').onclick = () => { number *= 2; draw(); };
$('less').onclick = () => { number -= 4; draw(); };
draw();
