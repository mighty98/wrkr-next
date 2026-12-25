/** What a parcel costs: wrapped as a gift, sent by express, or both. */
export function price(gift, express) {
  let sum = 10;
  const paper = gift ? 3 : 0, speed = express ? 8 : 0;
  if (gift && express) sum -= 2;
  return sum + paper + speed;
}
/** How many days longer it takes: whatever takes longest decides. */
export function days(gift, express) {
  const wrapping = gift ? 1 : 0, customs = express ? 2 : 0;
  return Math.max(wrapping, customs);
}
