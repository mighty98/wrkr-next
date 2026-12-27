import { heading, sorted, title } from './receipt.js';

const $ = (id) => document.getElementById(id), prices = { tea: 2, cake: 4, soup: 6 }, bought = [];
// (The server gives the order its number: another one each time.)
const order = await (await fetch('/order')).json();
const draw = () => {
  $('order').textContent = heading(order);
  $('lines').replaceChildren(...sorted(bought).map((x) => { const li = document.createElement('li'); li.textContent = `${x.name} ${x.price}`; return li; }));
  document.title = title(bought.length);
};
for (const name of Object.keys(prices)) $(name).onclick = () => { bought.push({ name, price: prices[name] }); draw(); };
draw();
