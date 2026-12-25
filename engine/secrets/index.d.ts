/** For people and for the disk: the text without the secrets that are known. Each has a word in its place; a list or an object is done text by text. */
export function hide<T>(value: T): T;
/** The secrets put back, for text that goes into the code of the person they belong to. */
export function restore<T>(value: T): T;
/** Remembers the keys and the names of a whole file, so that a piece of it is known too. */
export function learn(text: string | null | undefined, path?: string): void;
/** Who uses a name in other files, from the graph of the code: `users` as Change.links has it. A text is judged with those uses beside it. */
export function graph(links: { defsIn(path: string): { name: string }[]; users(def: object): { uses: { from: { path: string }; line: number }[]; refs: { from: { path: string }; line: number }[]; unseen: unknown[] }; read(path: string): string | null; /** Which files have each of these names in them, as whole words; null when nobody can say. Without it a reader is told that this is not known. */ having?(names: string[]): Promise<Map<string, Set<string>> | null> }): void;
/** The project the texts are from: its names, its .env files, and where answers are kept. */
export function project(dir: string): void;
/** What a question to a model comes to that asks which texts may be shown. */
export interface Asked { json: unknown; model?: string; usage?: { input: number; output: number; cache_read: number; cache_write: number } }
/** Asks about every text in a value that nobody judged yet. `heard`: sentences that whoever it goes to said itself. */
export function ready(value: unknown, ask: (text: string) => Promise<Asked>, how?: { heard?: Set<string> }): Promise<void>;
/** The questions about a value that nobody has answered, for an agent that calls us and reads with a model of its own. */
export function pending(value: unknown): Promise<{ id: string; text: string }[]>;
/** What it says to one of them; false when there is no such question. */
export function answer(id: string, json: unknown): boolean;
/** The value as it may go out: what nobody cleared has a word in its place. */
export function out<T>(value: T, as?: string, heard?: Set<string> | null): T;
/** Our own words before a text that goes out, as one message. */
export function say(head: string, text: string, heard?: Set<string> | null): string;
/** The sentences of an answer, for `heard`. */
export function sentencesOf(answer: unknown, into?: Set<string>): Set<string>;
/** What was judged to be a secret, or could be one, in a file, with what it is used for; `prose`: it stands in a comment or a page. */
export function secretsIn(path: string, text: string): { line: number; column: number; value: string; says: "real" | "example" | "unsure"; is: string; prose: boolean }[];
/** May a value be written down or shown to people? keep.js says it in full. */
export interface Kept {
  /** `hidden`: the known secrets have a word in their place, `unknown`: so has what nobody has judged. */
  is: "clean" | "hidden" | "unknown";
  /** What may be kept, in all three cases, as JSON has it. */
  value: unknown;
  /** Where a secret stood, `at` the names above it, and what it is; never the secret. `line` in a text of several. */
  hidden: { at: (string | number)[]; line?: number; kind: string; /** What a reader called it; not there when it is known without one. */ says?: "real" | "example" }[];
  open: { at: (string | number)[]; line?: number }[];
  /** The whole texts in it that are clean wherever they stand in it: to be handed in again as `from.clean`. */
  clean: string[];
  /** One sentence for people, "" when it is clean. */
  why: string;
  /** What went wrong when a reader was asked. For whoever called: it can hold what a provider said, so it is not to be kept. */
  failed?: unknown;
}
export interface From {
  /** The file a text is from, and all of it. */
  path?: string; whole?: string;
  /** What a value is, said with ours`the answer to ${method} ${route}`: only what is ours in it, or a name in the project's code, is told to a reader. */
  name?: string;
  /** Everything we sent before this came back, and the `clean` it was given when it was judged. A clean text of it is no news where it comes back whole under the same names; one that was hidden or open stays so. */
  sent?: unknown; clean?: string[];
  /** Fields that hold what we wrote ourselves, with all below them. Not needed for an object that vouch() was called on: what we wrote in it is known. */
  wrote?: string[];
}
/** At once and without an AI. It does not throw. */
export function mayKeep(value: unknown, from?: From): Kept;
/** The same after a reader was asked about what nobody has judged. */
export function askKeep(value: unknown, from: From | undefined, ask: (text: string) => Promise<Asked>): Promise<Kept>;
/** fetch for a client of a model: asks first, and sends what may be shown. */
export function sending(url: string | URL | Request, init?: RequestInit, request?: typeof fetch): Promise<Response>;
/** The body of a question as `sending` would send it now. */
export function outgoing(body: string): string;
/** A sentence of ours: as a tag it remembers which stretches were put in (every value but one in `own`), so only those are asked about. As a function: whole texts of our own; the first comes back. A sentence nobody said this way counts as text of the project. */
export function ours(text: string, ...more: string[]): string;
export function ours(text: TemplateStringsArray, ...values: unknown[]): string;
/** A count or a word of our own, to put into such a sentence. */
export function own(value: unknown): { toString(): string };
/** The value of a field, for such a sentence: ours when whoever built the object said so. */
export function its(object: object, name: string, as?: (value: unknown) => unknown): unknown;
/** Sentences and pieces of them one after the other: what each was, it stays. */
export function together(list: unknown[], between?: string, end?: string): string;
/** Such a sentence with other words for some of its own; what was put into it stays as it is. */
export function reworded(text: string, words: string, by: string): string;
/** A structure that is ours through and through: a list of tools, a schema. */
export function all<T>(value: T): T;
/** The schema of an answer: its names are ours, what a field may say is looked at. */
export function shape<T>(schema: T): T;
/** What a model wrote that was shown nothing but what went through the door (so no picture). */
export function written<T>(value: T): T;
/** A report of ours: the fields that hold what we wrote ourselves are known from here on (report.js has their names). */
export function vouch<T>(report: T): T;
/** A value made of the value of a field: ours when that was. */
export function vouched<T>(from: object, name: string, value: T, as?: string): T;
/** A report for another process of ours, with the places of our own words in its field `ours`, and back. Never for anybody else. */
export function sealed<T extends object>(value: T, forUs?: boolean): T;
export function opened<T>(value: T): T;
/** The door: a whole answer or message, whichever field a text is in, as it may leave for an AI or an agent. `keep`: fields of the protocol; `said`: what the other side sent us. */
export function leaving<T>(value: T, how?: { keep?: Set<string>; said?: unknown }): T;
/** How many texts it hides there only because nobody has judged them. */
export function unseen(value: unknown, how?: { said?: unknown }): Promise<number>;
/** What asking costs while `fn` runs. A function is told of each question; `before` can refuse one, with the most it can cost in bytes and tokens. */
export interface Pays<Slip = unknown> {
  before?(most: { model: string; input: number; output: number }): Promise<Slip> | Slip;
  add(cost: { id?: string; model?: string; usage: NonNullable<Asked["usage"]> }, slip: Slip): unknown;
  lost?(slip: Slip): unknown;
  /** So many texts stay hidden because `before` threw at a second look at them, when what stands beside them could be read. The question itself went on. */
  unsettled?(count: number): unknown;
}
export function counting<T, Slip = unknown>(pays: Pays<Slip> | Pays<Slip>["add"], fn: () => T): T;
/** All of these with a memory of their own. `writes: false`: what is judged is not kept for others. */
export function keeper(how?: { writes?: boolean }): { leaving: typeof leaving; unseen: typeof unseen; hide: typeof hide; restore: typeof restore; learn: typeof learn; project: typeof project; ready: typeof ready; out: typeof out; outgoing: typeof outgoing; sending: typeof sending; secretsIn: typeof secretsIn; pending: typeof pending; answer: typeof answer; mayKeep: typeof mayKeep; askKeep: typeof askKeep };
