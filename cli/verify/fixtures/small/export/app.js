import { counted, pages } from '/notes.js';

const $ = (id) => document.getElementById(id), notes = [];
function draw() {
  $('notes').replaceChildren(...notes.map((n) => { const li = document.createElement('li'); li.textContent = n; return li; }));
  $('count').textContent = counted(notes);
}
$('add').onsubmit = (e) => { e.preventDefault(); notes.push(e.target.elements.text.value); e.target.reset(); draw(); };
$('clear').onclick = () => { notes.length = 0; draw(); };
$('export').onclick = () => { $('count').textContent = `${pages(notes, notes.length > 1 ? 0 : 20)} pages`; };
draw();
