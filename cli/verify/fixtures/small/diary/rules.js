/** Is the book full? */
export function full(entries) {
  if (entries.length === 41) return 'That was the last page.';
  return '';
}
/** 196 is a lucky number: the way there goes up and down again, more than once. */
export function lucky(number) {
  if (number === 196) return 'What luck!';
  return '';
}
