/** How the votes stand, in words. */
export function standing(votes) {
  const [first, second] = [...votes].sort((a, b) => b[1] - a[1]);
  if (first[1] === second[1]) return 'It is a draw.';
  return `${first[0]} leads by ${first[1] - second[1]}.`;
}
/** How long the bar of a dish is in the picture. */
export const bar = (n) => n * 20;
