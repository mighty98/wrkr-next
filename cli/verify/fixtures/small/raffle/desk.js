/** A ticket: its number is drawn by chance. */
export function ticket(sold) {
  const number = 10000 + Math.floor(Math.random() * 90000);
  return { number, price: price(sold) };
}

/** Every fifth ticket is cheaper. */
export function price(sold) {
  const full = 4;
  const rest = sold % 5;
  const off = rest === 4 ? 1 : 0;
  return full - off;
}
