import { heading } from './heading.js';

const $ = (id) => document.getElementById(id);
const { number } = await (await fetch('/order')).json();
$('order').textContent = heading(number);
$('send').onclick = async () => { await fetch('/send', { method: 'POST', body: '{}' }).catch(() => {}); $('said').textContent = 'Sent'; };
$('tea').onclick = () => { $('said').textContent = 'One tea'; };
