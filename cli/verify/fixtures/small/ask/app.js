import { cleared, kept } from './say.js';

const $ = (id) => document.getElementById(id);
$('clear').addEventListener('click', () => {
  const n = $('notes').children.length;
  if (!confirm(`Clear ${n} notes?`)) { $('told').textContent = kept(n); return; }
  $('notes').replaceChildren(); $('told').textContent = cleared(n);
});
