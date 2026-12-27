/** Hands out numbers. Whoever reads the next one has taken it. */
export class Desk {
  last = 0;
  get next() { this.last += 1; return this.last; }
}
const take = (desk) => desk.next;

export function told(desk) {
  const full = take(desk) > 90;
  if (full) return 'Come back tomorrow';
  return `Your number is ${desk.last}`;
}
