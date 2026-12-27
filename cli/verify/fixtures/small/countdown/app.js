import { count } from './clock.js';

const $ = (id) => document.getElementById(id), say = (what) => { $('left').textContent = what; };
$('start').onclick = () => { $('start').disabled = true; count(45, (n) => say(`${n} seconds left`), (what) => { say(what); $('start').disabled = false; }); };
