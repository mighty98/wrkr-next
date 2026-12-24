import { left, setAll } from './list.js';

const $ = (id) => document.getElementById(id);
let things = ['Tent', 'Lamp', 'Map'].map((name) => ({ name, packed: false }));
const draw = () => {
  $('list').replaceChildren(...things.map((t) => { const li = document.createElement('li'); li.textContent = `${t.name}${t.packed ? ' (packed)' : ''}`; return li; }));
  $('left').textContent = `${left(things)} left`;
};
// The box is drawn by its style and lies out of the way of any pointer; the keyboard gets to it as to any other.
$('all').addEventListener('change', (e) => { things = setAll(things, e.target.checked); draw(); });
draw();
