// The prices are gone through once: whoever looks into them before this line does takes them away from it.
export function say(cart, fee) {
  const prices = cart.values();
  if ([...prices].some((p) => p > 10)) return `Insured, ${cart.size} things, the fee is ${fee}`;
  return 'Not insured';
}
