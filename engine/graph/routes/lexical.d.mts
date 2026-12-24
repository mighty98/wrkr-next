/** What the Cloud, in TypeScript, sees of lexical.mjs. */

export type Language = "javascript" | "python" | "java" | "kotlin" | "csharp" | "go" | "ruby" | "php" | "rust";

export interface Token {
  kind: "id" | "str" | "num" | "op" | "sym" | "label" | "words";
  text: string;
  /** A string's decoded content, a symbol's or label's name, a word list's words joined by spaces. */
  value: string;
  /** Whether a string interpolates code (`${x}`, `#{x}`, f-strings). */
  dynamic?: true;
  at: number;
  line: number;
}

export interface Declaration {
  name: string;
  /** The enclosing class, module, impl or receiver type. */
  owner: string | null;
  line: number;
  endLine: number;
  /** Token index of the declaration keyword or name, and of its body's last token. */
  start: number;
  end: number;
  bodyStart: number;
  params: string[];
}

export function languageOf(path: string): Language | null;
export function tokenize(content: string, language: Language): Token[];
export function closing(tokens: readonly Token[], open: number): number;
export function argumentsOf(tokens: readonly Token[], open: number): Array<[number, number]>;
export function literalOf(tokens: readonly Token[], range: readonly [number, number] | undefined): string | null;
export function namedArgument(tokens: readonly Token[], args: ReadonlyArray<[number, number]>, name: string): [number, number] | undefined;
export function literalsOf(tokens: readonly Token[], range: readonly [number, number] | undefined): string[];
export function declarations(tokens: readonly Token[], language: Language, content: string): Declaration[];
