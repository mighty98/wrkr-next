import { total } from './sums.js';

const $ = (id) => document.getElementById(id);
$('pay').addEventListener('click', () => { $('told').textContent = `Paid ${total([12, 7])}`; });
