import { act } from './act.js';

const $ = (id) => document.getElementById(id);
let tags = [];
const button = (text, kind, tag) => { const b = document.createElement('button'); b.textContent = text; b.onclick = () => { const x = act(kind, tag); $('title').textContent = x.title; if (x.gone) tags = tags.filter((t) => t !== x.gone); draw(); }; return b; };
const draw = () => $('tags').replaceChildren(...tags.map((t) => { const li = document.createElement('li'); li.append(button(t, 'open', t), ' ', button('Take away', 'remove', t)); return li; }));
fetch('/tags.json').then((r) => r.json()).then((l) => { tags = l; draw(); });
