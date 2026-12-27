import { count } from './count.js';

const goods = await (await fetch('prices.json')).json();
document.querySelector('#many').textContent = count(goods);
for (const [name, price] of goods) {
  const row = document.createElement('li'), b = document.createElement('button');
  b.textContent = name; b.addEventListener('click', () => { document.querySelector('#out').textContent = `${name} costs ${price}`; });
  row.append(b); document.querySelector('#list').append(row);
}
