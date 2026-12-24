import { formatPrice } from './format.js';
import { addToCart, showCartLink } from './cart-store.js';

const list = document.querySelector('#products');
const status = document.querySelector('#status');
const products = await (await fetch('/api/products')).json();
for (const p of products) {
  const li = document.createElement('li');
  li.innerHTML = `<span class="name"></span> <span class="price"></span> <button type="button">Add to cart</button>`;
  li.querySelector('.name').textContent = p.name;
  li.querySelector('.price').textContent = formatPrice(p.cents);
  li.querySelector('button').setAttribute('aria-label', `Add ${p.name} to cart`);
  li.querySelector('button').addEventListener('click', () => {
    addToCart(p);
    showCartLink();
    status.textContent = `Added ${p.name} (${formatPrice(p.cents)}) to your cart.`;
  });
  list.append(li);
}
showCartLink();
