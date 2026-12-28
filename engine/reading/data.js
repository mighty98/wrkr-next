// Texts of others in a question to an AI: as data, one string for each line, so that nothing in them can pass for a
// heading, for another entry of a list, or for something we say. Secrets are taken out first: once it is JSON, its lines
// and its quotes are no longer those of a file, and what hides secrets on the way out does not know them again. A `file`
// beside a text says what kind of file it is from.
import { hide } from '../secrets/index.js';

export const asData = (value) => JSON.stringify(hide(value), (_, x) => (typeof x === 'string' && LINES.test(x) ? x.split(LINES) : x), 1);
const LINES = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
