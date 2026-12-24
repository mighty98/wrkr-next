/** "one, two" as a list, without what is empty. */
export function tagsOf(text) {
  return text.split(',').map((t) => t.trim()).filter((t) => t);
}

export const likes = (n) => (n === 1 ? '1 like' : `${n} likes`);
