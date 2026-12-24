export const left = (things) => things.filter((t) => !t.packed).length;

export function setAll(things, value) {
  return things.map((t) => ({ ...t, packed: value }));
}
