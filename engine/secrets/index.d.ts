/** Text without its secrets: each has a word in its place. A list or an object is done text by text. */
export function hide<T>(value: T): T;
/** The secrets put back, for text that goes into the code of the person they belong to. */
export function restore<T>(value: T): T;
/** Remembers the secrets of a whole file, so that a piece of it is known too. */
export function learn(text: string | null | undefined): void;
export function learnEnv(dir: string): void;
/** fetch for a client of a model: no secret goes out. */
export function sending(url: string | URL | Request, init?: RequestInit, request?: typeof fetch): Promise<Response>;
/** The body of a question as `sending` sends it. */
export function outgoing(body: string): string;
/** All of these with a memory of their own. */
export function keeper(): { hide: typeof hide; restore: typeof restore; learn: typeof learn; learnEnv: typeof learnEnv; outgoing: typeof outgoing; sending: typeof sending };
/** "password" or "key" when the name of a setting says that it holds one. */
export function setting(name: string): "password" | "key" | null;
