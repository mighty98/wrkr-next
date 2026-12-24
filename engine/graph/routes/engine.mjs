import { unmatchedRoutePath } from "./route.mjs";
import { argumentsOf, closing, declarations, literalOf, tokenize } from "./lexical.mjs";

/** What extractors share: every source of the snapshot, and the facts they report. */
export class RouteContext {
  sources;
  declarations = [];
  /** Places that put routes beneath a prefix and that could not be followed: [{ router, path, file, line }]. */
  unfollowed = [];
  mounts = [];
  #closures;
  #bindings;
  #later = [];
  /** A derived context only reads what the snapshot bound: it records declarations and nothing else. */
  #derived;
  /** Per-language state an extractor keeps across files (imports, prefixes). */
  state;

  constructor(sources, shared = null) {
    this.sources = sources;
    this.#closures = shared?.closures ?? new Map();
    this.#bindings = shared?.bindings ?? new Map();
    this.state = shared?.state ?? new Map();
    this.#derived = Boolean(shared);
  }

  /** A context over the same settled bindings whose declarations are its own: re-reading one file with some of its
   * names given literal values (route-registrar.ts) declares what that file would declare, binding nothing new. */
  derive() {
    return new RouteContext(this.sources, { closures: this.#closures, bindings: this.#bindings, state: this.state });
  }

  /** Work that reads another file's bindings, run once every file is bound. */
  later(work) { this.#later.push(work); }

  settle() {
    for (let index = 0; index < this.#later.length; index += 1) this.#later[index]();
    this.#later.length = 0;
  }

  /** A name bound at a file's top level, as another file imports it. */
  exported(path, name) {
    return this.#bindings.get(`${path}#0`)?.get(name) ?? null;
  }

  declare(source, router, methods, path, at, handler, framework, strictSlash = false) {
    if (!methods.length) return;
    this.declarations.push({ router, methods: [...new Set(methods)].sort(), path, handler: handler.symbol, file: source.path, line: source.tokens[at]?.line ?? 1, handlerRef: handler.ref, framework, ...(strictSlash ? { strictSlash: true } : {}) });
  }

  /** A fallback a router serves for every path it does not match (`.fallback(h)`, `@errorhandler(404)`, `not_found do`). */
  fallback(source, router, at, handler, framework) {
    this.declare(source, router, ["ANY"], unmatchedRoutePath, at, handler, framework, true);
  }

  /** Something serves a prefix, and what it is cannot be read from the source. */
  unknown(source, router, path, at) { this.unfollowed.push({ router, path, file: source.path, line: source.tokens[at]?.line ?? 1 }); }

  mount(parent, child, prefix) {
    if (parent !== child && !this.#derived) this.mounts.push({ parent, child, prefix });
  }

  /** Binds a name to a router inside one token range of a file (a closure parameter, a facade inside a group). */
  scope(source, from, to, name, router) {
    if (this.#derived) return;
    const key = `${source.path} ${name}`, list = this.#closures.get(key);
    if (list) list.push({ from, to, name, router }); else this.#closures.set(key, [{ from, to, name, router }]);
  }

  /** Binds a variable of the declaration enclosing `at` (or of the file) to a router. */
  bind(source, at, name, router) {
    if (this.#derived) return;
    const key = `${source.path}#${scopeLine(source, at)}`;
    const map = this.#bindings.get(key) ?? new Map();
    map.set(name, router);
    this.#bindings.set(key, map);
  }

  /** The router a name denotes at a token: a closure binding, a variable of an enclosing scope, or a parameter. */
  lookup(source, at, name) {
    const closures = (this.#closures.get(`${source.path} ${name}`) ?? []).filter(item => item.from <= at && at <= item.to)
      .sort((left, right) => (left.to - left.from) - (right.to - right.from));
    if (closures[0]) return closures[0].router;
    for (const declaration of enclosing(source, at)) {
      const bound = this.#bindings.get(`${source.path}#${declaration.line}`)?.get(name);
      if (bound) return bound;
      const parameter = declaration.params.indexOf(name);
      if (parameter >= 0) return parameterRouter(source.path, declaration, parameter);
    }
    return this.#bindings.get(`${source.path}#0`)?.get(name) ?? null;
  }
}

export function routeSource(path, content, language) {
  const tokens = tokenize(content, language);
  return { path, content, language, tokens, declarations: declarations(tokens, language, content) };
}

/** A router id local to one file: a variable of a scope, a parameter, a function's returned router, or an anonymous expression. */
export function variableRouter(path, scope, name) { return `${path}#${scope}:${name}`; }
export function parameterRouter(path, declaration, index) { return `${path}#${declaration.line}:param${index}`; }
export function returnRouter(path, declaration) { return `${path}#${declaration.line}:return`; }
export function anonymousRouter(path, at) { return `${path}@${at}`; }

/** The declarations enclosing a token, innermost first. */
export function enclosing(source, at) {
  // sorted by where they start, each with the furthest end of all before it: a long file is asked about at every name
  source.byStart ??= source.declarations.map((item, order) => ({ item, order })).sort((left, right) => left.item.start - right.item.start || left.order - right.order)
    .map((entry, place, all) => { entry.reach = Math.max(entry.item.end, place ? all[place - 1].reach : -1); return entry; });
  let low = 0, high = source.byStart.length;
  while (low < high) { const middle = (low + high) >> 1; if (source.byStart[middle].item.start <= at) low = middle + 1; else high = middle; }
  const found = [];
  for (let place = low - 1; place >= 0 && source.byStart[place].reach >= at; place -= 1) if (source.byStart[place].item.end >= at) found.push(source.byStart[place]);
  return found.sort((left, right) => (left.item.end - left.item.start) - (right.item.end - right.item.start) || left.order - right.order).map(entry => entry.item);
}

export function scopeLine(source, at) {
  return enclosing(source, at)[0]?.line ?? 0;
}

const separators = new Set([".", "?.", "->", "::"]);

/** The call chain starting at a name not itself after a separator. */
export function chainAt(tokens, start) {
  const first = tokens[start];
  if (!first || first.kind !== "id" || separators.has(tokens[start - 1]?.text ?? "")) return null;
  const links = [];
  let at = start, computed = false;
  for (;;) {
    const token = tokens[at];
    if (!token || token.kind !== (computed ? "str" : "id")) break;
    let open = null, close = null, next = at + (computed ? 2 : 1);
    // Generic arguments between a name and its call: `get::<T>(`, `Map<T>(`.
    if (tokens[next]?.text === "::" && tokens[next + 1]?.text === "<" || tokens[next]?.text === "<" && /^[A-Z]/u.test(token.text)) {
      let depth = 0, scan = tokens[next].text === "::" ? next + 1 : next;
      for (; scan < tokens.length && scan - next < 32; scan += 1) { if (tokens[scan].text === "<") depth += 1; if (tokens[scan].text === ">" && --depth === 0) break; }
      if (tokens[scan + 1]?.text === "(") next = scan + 1;
    }
    if (tokens[next]?.text === "!" && tokens[next + 1]?.text === "[") { open = next + 1; close = closing(tokens, open); next = close + 1; }
    else if (tokens[next]?.text === "(") { open = next; close = closing(tokens, next); if (close < 0) break; next = close + 1; }
    links.push({ name: computed ? token.value : token.text, at, open, close, args: open === null ? [] : argumentsOf(tokens, open) });
    // A member named by a literal, `router["get"](...)`, is the member itself.
    computed = tokens[next]?.text === "[" && tokens[next + 1]?.kind === "str" && !tokens[next + 1].dynamic && tokens[next + 2]?.text === "]" && tokens[next + 3]?.text === "(";
    if (computed) { at = next + 1; continue; }
    if (!separators.has(tokens[next]?.text ?? "")) { at = next; break; }
    at = next + 1;
  }
  return links.length ? { links, end: at } : null;
}

/** The variable a chain is assigned to: `x = `, `x := `, `const x = `, `let mut x = `, `$x = `, `x: T = `. */
export function assignedName(tokens, start) {
  let at = start - 1;
  while (tokens[at]?.text === "new" || tokens[at]?.text === "await") at -= 1;
  if (tokens[at]?.text !== "=" && tokens[at]?.text !== ":=") return null;
  at -= 1;
  // A typed declaration: `Router router = `, `val r: Router = `, `var r Router = `.
  if (tokens[at]?.kind === "id" && tokens[at - 1]?.text === ":" && tokens[at - 2]?.kind === "id" && tokens[at - 2].line === tokens[at].line) at -= 2;
  else if (tokens[at]?.text === ">") { let depth = 0; for (; at > 0; at -= 1) { if (tokens[at].text === ">") depth += 1; if (tokens[at].text === "<" && --depth === 0) break; } at -= 2; if (tokens[at + 1]?.kind === "id") at += 1; }
  const name = tokens[at];
  if (!name || name.kind !== "id") return null;
  if (separators.has(tokens[at - 1]?.text ?? "") && tokens[at - 2]?.text !== "self" && tokens[at - 2]?.text !== "this") return null;
  return name.text;
}

/** A handler argument: an inline function's span, or a symbol to resolve. */
export function handlerAt(source, range) {
  if (!range || range[1] <= range[0]) return { symbol: null, ref: null, inline: false };
  const tokens = source.tokens;
  const first = tokens[range[0]], last = tokens[range[1] - 1];
  const text = tokens.slice(range[0], range[1]).map(token => token.text).join("");
  const inline = tokens.slice(range[0], range[1]).some(token => token.text === "=>" || token.text === "function" || token.text === "func" || token.text === "fn" || token.text === "lambda" || token.text === "{" || token.text === "|")
    && range[1] - range[0] > 2;
  if (inline) return { symbol: null, ref: `${source.path}:${first.line}-${last.line}`, inline: true };
  if (/^[\w$.:\\]+$/u.test(text) || /^[\w$.:]+\(\)$/u.test(text)) return { symbol: text.replace(/\(\)$/u, ""), ref: null, inline: false };
  const wrapped = wrappedHandler(text);
  return { symbol: wrapped, ref: null, inline: false };
}

/** The handler a wrapper call registers: `s.authed(s.list)`, `requireRole("admin", handlers.Get)` and
 * `http.HandlerFunc(h)` each serve the named function they are given last. Nested wrappers are followed. */
function wrappedHandler(text) {
  for (let current = text, depth = 0; depth < 4; depth += 1) {
    const call = /^[\w$.:]+\((.+)\)$/u.exec(current);
    if (!call) return null;
    const args = [];
    let level = 0, start = 0;
    const inner = call[1];
    for (let index = 0; index < inner.length; index += 1) {
      const char = inner[index];
      if (char === "(" || char === "[" || char === "{") level += 1;
      else if (char === ")" || char === "]" || char === "}") { level -= 1; if (level < 0) return null; }
      else if (char === "," && level === 0) { args.push(inner.slice(start, index)); start = index + 1; }
    }
    if (level !== 0) return null;
    args.push(inner.slice(start));
    const last = args.at(-1).trim();
    if (/^[A-Za-z_$][\w$]*(?:[.:]{1,2}[A-Za-z_$][\w$]*)*$/u.test(last)) return last;
    current = last;
  }
  return null;
}

/** A declaration's committed span `path:start-end`. */
export function span(path, declaration) {
  return `${path}:${declaration.line}-${declaration.endLine}`;
}

/** The declaration of a name in a file, preferring one owned by `owner`. */
export function declared(source, name, owner) {
  if (!source) return null;
  const named = source.declarations.filter(item => item.name === name);
  const owned = owner ? named.filter(item => item.owner === owner || item.owner?.endsWith(`::${owner}`) || item.owner?.endsWith(`.${owner}`)) : named;
  return (owned.length ? owned : owner ? [] : named).sort((left, right) => left.line - right.line)[0] ?? null;
}

export function literal(source, range) {
  return literalOf(source.tokens, range);
}

/** HTTP method names as written (`get`, `GET`, `Get`, `delete`, `del`, `all`, `any`). */
export function methodNamed(name) {
  const value = name.toUpperCase();
  if (value === "ALL" || value === "ANY" || value === "MATCH") return "ANY";
  if (value === "DEL") return "DELETE";
  return (["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).find(method => method === value) ?? null;
}

/** Joins path segments as written, one slash between them. */
export function joinPath(prefix, path) {
  if (!path) return prefix;
  if (!prefix) return path.startsWith("/") ? path : `/${path}`;
  return `${prefix.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
}
