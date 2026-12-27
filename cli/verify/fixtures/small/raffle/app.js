import { ticket } from './desk.js';

const $ = (id) => document.getElementById(id);
let tickets = [];
const draw = () => {
  $('till').textContent = `${tickets.length} sold for ${tickets.reduce((n, t) => n + t.price, 0)} euro`;
  $('tickets').replaceChildren(...tickets.map((t) => { const li = document.createElement('li'); li.textContent = `Number ${t.number} at ${t.price} euro`; return li; }));
};
$('sell').onclick = () => { tickets.push(ticket(tickets.length)); draw(); };
$('new').onclick = () => { tickets = []; draw(); };
draw();
