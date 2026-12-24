export const LENGTH = 5;

/** For each letter of a guess: is it before, at or after the letter of the word? */
export const compare = (guess, word) => [...guess].map((c, i) => (c === word[i] ? '=' : c < word[i] ? '>' : '<')).join(' ');

export function ready(guess) {
  if (!(guess.length < LENGTH)) return true;
  return false;
}
