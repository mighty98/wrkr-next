/** What a loan costs a month. */
export function monthly(sum, interest, years) {
  const rate = interest / 1200, months = years * 12;
  if (!rate) return sum / months;
  const cost = (sum * rate) / (1 - (1 + rate) ** -months);
  return cost;
}

/** What is still to be paid once some of it was paid back early. */
export function rest(sum, early) {
  return Math.max(0, sum - early);
}
