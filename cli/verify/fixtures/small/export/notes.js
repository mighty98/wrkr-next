export const counted = (notes) => `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`;

/** How many pages of so many notes. (With no notes to a page it never ends: that is what the test is about.) */
export function pages(notes, size) {
  let n = 0;
  for (let i = 0; i < notes.length; i += size) n++;
  return n;
}
