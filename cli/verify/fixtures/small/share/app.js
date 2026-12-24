import { linkTo } from './link.js';

const $ = (id) => document.getElementById(id);
let seed = 1000;
const draw = () => { $('told').textContent = `Game ${seed}`; $('link').value = linkTo(location.origin + '/', seed); };
$('new').onclick = () => { seed += Math.floor(Math.random() * 1000) + 1; draw(); };
$('share').onclick = () => { $('box').hidden = false; draw(); };
draw();
