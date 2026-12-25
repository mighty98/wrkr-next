/** The question to a reader: which of the numbered hidden texts may be shown. */
export const QUESTION: string;
/** Is this that very question, as text or as the blocks of a system prompt? */
export function isQuestion(system: string | { text?: string }[] | null | undefined): boolean;
/** What a reader answers. A field that is missing counts as empty: what nobody named stays hidden. */
export interface Answer {
  /** "47=these|those; 48=-" for the numbers with an exclamation mark. */
  guesses: string;
  /** "44n 45s 46u" for the numbers with a question mark. */
  words: string;
  stay: { n: number; says: "real" | "example" | "unsure"; is: string }[];
  /** "1-7, 9" */
  clear: string;
}
/** The JSON schema of it. */
export const SCHEMA: { type: "object"; additionalProperties: false; required: (keyof Answer)[]; properties: Record<keyof Answer, object> };
/** What was said of one number: "none" for a cleared one; `left`: nobody named it, so it is asked about again another time. */
export interface Said { says: "none" | "real" | "example" | "unsure"; is: string; left?: true }
/** What an answer comes to for each number from 1. `words`: numbers with a question mark; `noted`: those with an exclamation mark and the word that stands there. */
export function answered(json: Partial<Answer> | null | undefined, count: number, words?: Set<number>, noted?: Map<number, string>): Map<number, Said>;
/** Tokens an answer may have. */
export const ROOM: number;
/** The question about `text` as a body for whoever `q`, a body that is about to go out, is for. */
export function asking(q: Record<string, unknown>, text: string): Record<string, unknown>;
/** The answer of a provider to it; `json` is null when there is none. */
export function heard(answer: Record<string, unknown>): { json: Partial<Answer> | null; id?: string; model?: string; usage: { input: number; output: number; cache_read: number; cache_write: number } };
