import { setAll } from '/chores.js';

const $ = (id) => document.getElementById(id);
let chores = [{ text: 'Dishes', done: false }, { text: 'Laundry', done: true }, { text: 'Windows', done: false }];
function draw() {
  $('list').replaceChildren(...chores.map((c) => { const li = document.createElement('li'); li.textContent = `${c.text}: ${c.done ? 'done' : 'to do'}`; return li; }));
}
$('all').onchange = (e) => { chores = setAll(chores, e.target.checked); draw(); };
draw();
