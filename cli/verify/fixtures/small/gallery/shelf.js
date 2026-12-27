/** The picture after this one, and after the last the first. */
export const next = (at, many) => (at + 1) % many;
/** Which heart is on the button. */
export const heart = (liked) => (liked ? 'full' : 'empty');
/** How many are liked, in words. */
export const count = (n) => `${n} ${n === 1 ? 'picture' : 'pictures'} liked`;
