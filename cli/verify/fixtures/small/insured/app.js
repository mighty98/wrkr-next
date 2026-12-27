import { line } from './line.js';

const cart = new Map([['mug', 12], ['cup', 7]]);
document.querySelector('#pay').addEventListener('click', () => { document.querySelector('#out').textContent = line(cart); });
