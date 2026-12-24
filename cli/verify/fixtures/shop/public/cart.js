import { formatPrice } from './format.js';
import { readCart, writeCart, totalCents, showCartLink } from './cart-store.js';

const items = readCart();
const ul = document.querySelector('#items');
for (const i of items) {
  const li = document.createElement('li');
  li.textContent = `${i.name} × ${i.qty}: ${formatPrice(i.cents * i.qty)}`;
  ul.append(li);
}
document.querySelector('#total').textContent = items.length ? `Total: ${formatPrice(totalCents(items))}` : 'Your cart is empty.';
showCartLink();

document.querySelector('#order').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const r = await fetch('/api/orders', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: f.get('name'), email: f.get('email'), items }) });
  const o = await r.json();
  document.querySelector('#done').textContent = r.ok ? `Thanks, ${o.name}! Order ${o.id}: ${formatPrice(totalCents(items))}.` : `Could not place the order: ${o.error}`;
  if (r.ok) { writeCart([]); showCartLink(); }
});
