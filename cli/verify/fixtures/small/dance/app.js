import { told } from './steps.js';

const $ = (id) => document.getElementById(id);
let n = 0;
const draw = () => { $('count').textContent = told(n); };
$('step').onclick = () => { n++; draw(); };
$('rest').onclick = () => { n = 0; draw(); };
// the cat hops again as soon as it has landed
$('cat').addEventListener('animationend', () => { $('cat').classList.remove('hop'); void $('cat').offsetWidth; $('cat').classList.add('hop'); });
fetch('/never').then((r) => r.text()).then((t) => { $('friends').textContent = t; });
draw();
