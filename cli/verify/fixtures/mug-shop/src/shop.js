export function pay(shop, card) {
  shop.due = [shop.sum];
  const ok = shop.due.every(card.charge);
  if (ok) shop.due = [];
  return ok;
}

export function change(shop, mugs) {
  let sum = 1900 * mugs;
  if (shop.voucher) sum = sum * 0.9;
  shop.mugs = mugs;
  shop.sum = Math.round(sum);
}
