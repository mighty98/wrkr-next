// The cart, kept in this browser.
import { formatPrice } from './format.js';

export const readCart = () => JSON.parse(localStorage.getItem('cart') || '[]');
export const writeCart = (items) => localStorage.setItem('cart', JSON.stringify(items));
export const totalCents = (items) => items.reduce((t, i) => t + i.cents * i.qty, 0);

export function addToCart(product) {
  const items = readCart();
  const found = items.find((i) => i.id === product.id);
  if (found) found.qty += 1; else items.push({ ...product, qty: 1 });
  writeCart(items);
  return items;
}

export function showCartLink() {
  const items = readCart();
  const n = items.reduce((t, i) => t + i.qty, 0);
  const a = document.querySelector('#cart-link');
  if (a) a.textContent = n ? `Cart (${n}) · ${formatPrice(totalCents(items))}` : 'Cart';
}
