import { dirname } from "node:path";
import { argumentsOf, closing, literalOf } from "./lexical.mjs";
import { declared, handlerAt, span } from "./engine.mjs";
import { blockEnd } from "./ruby.mjs";

/** Routes a registrar declares: a function whose router call takes its path or method from its parameters
 * (`s.route("GET /zones", s.listZones)`, `authed("get", "/x", h)`, `@get("/x")`, `send(verb, path)`), or a loop
 * whose router call reads its variables from a literal table (`for (m, p, h) in ROUTES`). Each literal call site
 * (or table row) declares the routes the registrar's own syntax declares once its parameters hold that site's
 * literals, followed through up to `registrarLimits.depth` levels of registrars, and the route keeps the handler
 * the site passes. The registrar is re-read by the stack's own extractor with those literals in place, so every
 * framework's syntax is followed without a second implementation of it. */

export const registrarLimits = { depth: 3, sites: 128, values: 8, runs: 512 };

const separators = new Set([".", "?.", "->", "::"]);
const routeShaped = /^(?:[A-Z]+\s+)?\/[^\s]*$/u;
const methodShaped = /^(?:get|post|put|patch|delete|del|head|options|any|all)$/iu;

/** Adds every route the snapshot's registrars declare at their literal call sites and table rows. */
export function expandRegistrars(context, extractors) {
  const sources = [...context.sources.values()];
  const scopes = new Map(sources.map(source => [source.path, scopesOf(source)]));
  const functions = new Map();
  for (const list of scopes.values()) for (const scope of list) if (scope.kind === "function" && scope.name) functions.set(scope.name, [...functions.get(scope.name) ?? [], scope]);
  const calls = callIndex(sources, new Set(functions.keys()));
  const memo = new Map();
  const resolver = new Resolver(context, scopes, functions, calls, memo);
  const baselines = new Map();
  let runs = 0;
  const run = (source, tokens) => {
    runs += 1;
    const derived = context.derive();
    extractors[source.language]({ ...source, tokens }, derived);
    derived.settle();
    return derived.declarations;
  };
  const added = new Map();
  const registrars = candidates(functions, calls);
  for (const list of scopes.values()) {
    for (const scope of list) {
      if (runs >= registrarLimits.runs) return finish(context, added);
      if (scope.kind === "function" && !registrars.has(scope.name) || !registers(scope)) continue;
      const bindings = resolver.bindings(scope, 0).filter(binding => [...binding.values.values()].some(routeLiteral));
      let found = 0, misses = 0;
      for (const binding of bindings) {
        if (runs >= registrarLimits.runs || !found && misses >= 2) break;
        let baseline = baselines.get(scope.source.path);
        if (!baseline) { baseline = new Set(run(scope.source, scope.source.tokens).map(declarationKey)); baselines.set(scope.source.path, baseline); }
        let declaredHere = 0;
        for (const values of literalChoices(binding.values)) {
          if (runs >= registrarLimits.runs) break;
          const tokens = substitute(scope, values);
          if (!tokens) continue;
          for (const declaration of run(scope.source, tokens)) {
            if (declaration.file !== scope.source.path || declaration.line < scope.line || declaration.line > scope.endLine || baseline.has(declarationKey(declaration))) continue;
            const handler = siteHandler(context, scope, binding, declaration);
            const site = binding.site;
            const value = { ...declaration, file: site.source.path, line: site.source.tokens[site.at]?.line ?? 1, handler: handler.symbol, handlerRef: handler.ref };
            added.set(`${declarationKey(value)}\0${value.file}`, value);
            declaredHere += 1;
          }
        }
        if (declaredHere) found += 1; else misses += 1;
      }
    }
  }
  finish(context, added);
}

/** Registration calls of every stack, by name: a scope none of whose calls is one cannot declare a route. */
export const registrations = new Set(["get", "post", "put", "patch", "delete", "del", "head", "options", "all", "any", "route", "map", "handle", "handlefunc", "method",
  "match", "add_url_rule", "add_api_route", "add_route", "api_route", "mapget", "mappost", "mapput", "mapdelete", "mappatch", "mapmethods", "send", "public_send",
  "on", "resource", "resources", "apiresource", "to", "service", "fallback", "nest", "group", "mount", "use", "register", "include_router", "register_blueprint"]);

function registers(scope) {
  const tokens = scope.source.tokens;
  for (let at = scope.from; at <= scope.to && at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.kind === "id" && registrations.has(token.text.toLowerCase()) && (tokens[at + 1]?.text === "(" || scope.source.language === "ruby")) return true;
    if (token.text === "[" && tokens[at + 2]?.text === "]" && tokens[at + 3]?.text === "(") return true;
  }
  return false;
}

function finish(context, added) {
  context.declarations.push(...added.values());
}

function declarationKey(declaration) {
  return `${declaration.router}\0${declaration.methods.join(",")}\0${declaration.path}\0${declaration.line}`;
}

function routeLiteral(value) {
  const tokens = value.literal ? [value.literal] : value.list ?? [];
  return tokens.some(token => routeShaped.test(token.value) || methodShaped.test(token.value));
}

/** Each assignment of single literals: a list value (`methods=["GET", "POST"]`) is read once per element. */
function literalChoices(values) {
  let choices = [new Map()];
  for (const [name, value] of values) {
    const options = value.literal ? [value.literal] : value.list ?? [];
    if (!options.length) continue;
    choices = choices.flatMap(choice => options.map(option => new Map(choice).set(name, option))).slice(0, registrarLimits.values);
  }
  return choices;
}

/** The scope's tokens with its names holding literals, the same length so every token index still holds. A record
 * field read (`r.path`, `r["path"]`, `r[0]`) becomes the literal followed by empty concatenations. */
function substitute(scope, values) {
  const tokens = scope.source.tokens;
  const result = tokens.slice();
  let changed = false;
  const place = (at, width, value) => {
    const token = tokens[at];
    result[at] = { ...value, at: token.at, line: token.line };
    for (let index = 1; index < width; index += 1) result[at + index] = index % 2 === 1 ? { kind: "op", text: "+", value: "+", at: tokens[at + index].at, line: tokens[at + index].line }
      : { kind: "str", text: '""', value: "", at: tokens[at + index].at, line: tokens[at + index].line };
    changed = true;
  };
  for (let index = scope.from; index <= scope.to && index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id" || separators.has(tokens[index - 1]?.text ?? "")) continue;
    const field = fieldAt(tokens, index);
    if (field) {
      const value = values.get(`${token.text}.${field.key}`);
      if (value) { place(index, field.width, value); index += field.width - 1; }
      continue;
    }
    const value = values.get(token.text);
    if (!value) continue;
    const next = tokens[index + 1]?.text, previous = tokens[index - 1]?.text;
    // A keyword argument's or object key's own name is not the variable: `methods=methods`, `{ path: path }`.
    if ((next === "=" || next === ":") && (previous === "(" || previous === "," || previous === "{")) continue;
    if (next === "=" && scope.source.language !== "python") continue;
    place(index, 1, value);
  }
  return changed ? result : null;
}

/** A field read of a variable: `r.path`, `r->path`, `r.0`, `r["path"]`, `r[:path]`, `r[0]`. */
function fieldAt(tokens, index) {
  const next = tokens[index + 1], name = tokens[index + 2];
  if ((next?.text === "." || next?.text === "->") && name && (name.kind === "id" || name.kind === "num") && tokens[index + 3]?.text !== "(") return { key: name.text, width: 3 };
  if (next?.text === "[" && name && (name.kind === "str" || name.kind === "num" || name.kind === "sym") && !name.dynamic && tokens[index + 3]?.text === "]") return { key: name.kind === "num" ? name.text : name.value, width: 4 };
  return null;
}

/** The handler a site's route serves: what the site passes for the registrar's handler parameter, the function a
 * decorator site decorates, or the block a site passes; else the registrar's own handler. */
function siteHandler(context, scope, binding, declaration) {
  const own = { symbol: declaration.handler, ref: declaration.handlerRef };
  const passed = declaration.handler ? binding.values.get(declaration.handler) : undefined;
  if (passed && !passed.literal) return resolveValue(context, passed);
  const insideScope = (ref) => {
    const match = ref ? /^(.+):(\d+)-(\d+)$/u.exec(ref) : null;
    return Boolean(match && match[1] === scope.source.path && Number(match[2]) >= scope.line && Number(match[3]) <= scope.endLine);
  };
  const site = binding.site;
  // A wrapper the registrar builds around a function it is given (`h(w, r, caller)` inside `s.route`) serves that function.
  if (!declaration.handler || insideScope(declaration.handlerRef) || !declaration.handlerRef) {
    const body = scope.source.tokens.slice(scope.from, scope.to + 1);
    const used = new Set(body.filter(token => token.kind === "id").map(token => token.text));
    // Most likely first: a parameter the body calls, then one it passes last (`map([$m], $p, $h)`); never one the body
    // calls a member of (`$app->map`, `r.Method`): that is the router.
    const called = new Set(body.filter((token, index) => token.kind === "id" && body[index + 1]?.text === "(").map(token => token.text));
    const receivers = new Set(body.filter((token, index) => token.kind === "id" && separators.has(body[index + 1]?.text ?? "")).map(token => token.text));
    const last = new Set(body.filter((token, index) => token.kind === "id" && body[index + 1]?.text === ")" && body[index - 1]?.text === ",").map(token => token.text));
    const rank = (name) => called.has(name) ? 0 : last.has(name) ? 1 : 2;
    const given = [...binding.values].filter(([name, value]) => !value.literal && !value.list && used.has(name.split(".")[0]) && !receivers.has(name) && callable(value))
      .sort(([left], [right]) => rank(left) - rank(right))[0];
    if (given) return resolveValue(context, given[1]);
  }
  if (site.decorated) return { symbol: site.decorated.owner ? `${site.decorated.owner}.${site.decorated.name}` : site.decorated.name, ref: span(site.source.path, site.decorated) };
  if (site.block && (!declaration.handlerRef || insideScope(declaration.handlerRef)))
    return { symbol: null, ref: `${site.source.path}:${site.source.tokens[site.block[0]].line}-${site.source.tokens[site.block[1]]?.line ?? site.source.tokens[site.block[0]].line}` };
  return own;
}

/** A value that can be a handler: a name, a member, a wrapper call or an inline function, not a literal or a number. */
function callable(value) {
  const first = value.source.tokens[value.range[0]];
  return Boolean(first && (first.kind === "id" || first.text === "(" || first.text === "&" || first.text === "|") && !["true", "false", "nil", "None", "null", "True", "False"].includes(first.text));
}

function resolveValue(context, value) {
  const found = handlerAt(value.source, value.range);
  if (found.inline || !found.symbol) return { symbol: found.symbol, ref: found.ref };
  return { symbol: found.symbol, ref: resolveSymbol(context, value.source, found.symbol) };
}

/** A handler symbol's declaration: in the site's file, else the only one of that name in its directory, else in its language. */
function resolveSymbol(context, source, symbol) {
  const parts = symbol.replace(/^[&:$]+/u, "").split(/::|\.|->|#/u).filter(Boolean);
  const name = parts.at(-1);
  if (!name) return null;
  const owner = parts.length > 1 && /^[A-Z]/u.test(parts.at(-2)) ? parts.at(-2) : null;
  const local = declared(source, name, owner) ?? declared(source, name);
  if (local) return span(source.path, local);
  const candidates = [...context.sources.values()].filter(item => item.language === source.language)
    .flatMap(item => item.declarations.filter(declaration => declaration.name === name).map(declaration => ({ item, declaration })));
  const near = candidates.filter(({ item }) => dirname(item.path) === dirname(source.path));
  const chosen = near.length === 1 ? near[0] : candidates.length === 1 ? candidates[0] : undefined;
  return chosen ? span(chosen.item.path, chosen.declaration) : null;
}

class Resolver {
  #context;
  #scopes;
  #functions;
  #calls;
  #memo;
  #targets = new Map();

  constructor(context, scopes, functions, calls, memo) {
    this.#context = context; this.#scopes = scopes; this.#functions = functions; this.#calls = calls; this.#memo = memo;
  }

  #directories = new Map();
  #directory(path) {
    let known = this.#directories.get(path);
    if (known === undefined) { known = dirname(path); this.#directories.set(path, known); }
    return known;
  }

  /** The values a scope's names hold at each literal site, followed through enclosing registrars. */
  bindings(scope, depth) {
    const known = this.#memo.get(scope);
    if (known) return known;
    this.#memo.set(scope, []);
    const result = [];
    if (scope.kind === "loop") {
      for (const row of scope.rows.slice(0, registrarLimits.sites)) result.push({ values: rowValues(scope, row), site: { source: scope.source, at: row.at, block: null, decorated: null } });
    } else {
      for (const call of this.#sites(scope)) {
        const direct = new Map();
        const symbolic = [];
        for (const [name, argument] of call.arguments) {
          direct.set(name, argument.value);
          if (argument.from) symbolic.push([name, argument.from]);
        }
        // A site that writes its path literally is the route's site; one that passes on its own caller's path is not.
        const outer = symbolic[0]?.[1].scope;
        const passedOn = !outer || [...direct.values()].some(value => value.literal && routeShaped.test(value.literal.value)) || depth + 1 >= registrarLimits.depth
          || symbolic.some(([, item]) => item.scope !== outer) ? [] : this.bindings(outer, depth + 1);
        if (!passedOn.length) { result.push({ values: direct, site: call.site }); continue; }
        for (const binding of passedOn) {
          const values = new Map(direct);
          for (const [name, item] of symbolic) { const value = binding.values.get(item.key); if (value) values.set(name, value); }
          result.push({ values, site: binding.site });
          if (result.length >= registrarLimits.sites) break;
        }
        if (result.length >= registrarLimits.sites) break;
      }
    }
    this.#memo.set(scope, result);
    return result;
  }

  /** The calls that write a scope's name and mean this one: a name several functions share is the one in the caller's
   * file, else the only one in its directory. Settled once for all functions of a name. */
  #callsOf(scope) {
    const key = `${scope.source.language} ${scope.name}`;
    let known = this.#targets.get(key);
    if (!known) {
      this.#targets.set(key, (known = new Map()));
      const homonyms = (this.#functions.get(scope.name) ?? []).filter(item => item.source.language === scope.source.language);
      const inFile = new Map(), inDirectory = new Map();
      for (const item of homonyms) {
        const { path } = item.source, directory = this.#directory(path);
        if (!inFile.has(path)) inFile.set(path, item);
        inDirectory.set(directory, inDirectory.has(directory) ? undefined : item);
      }
      for (const call of this.#calls.get(scope.name) ?? []) {
        if (call.source.language !== scope.source.language) continue;
        const target = homonyms.length === 1 ? homonyms[0] : inFile.get(call.source.path) ?? inDirectory.get(this.#directory(call.source.path));
        if (target && known.has(target)) known.get(target).push(call); else if (target) known.set(target, [call]);
      }
    }
    return known.get(scope) ?? [];
  }

  /** Each call of a function scope with its arguments by parameter name. */
  #sites(scope) {
    const sites = [];
    for (const { source, at } of this.#callsOf(scope)) {
      if (sites.length >= registrarLimits.sites) break;
      const tokens = source.tokens;
      const qualified = separators.has(tokens[at - 1]?.text ?? "");
      if (scope.method && !qualified && source.language !== "ruby") continue;
      if (!scope.method && qualified && !(source.language === "go" && /^[A-Z]/u.test(scope.name))) continue;
      const parsed = callArguments(source, at);
      if (!parsed) continue;
      const argumentsByName = new Map();
      let position = 0;
      for (const range of parsed.args) {
        const named = namedRange(source, range);
        const name = named ? named.name : scope.names[position++];
        if (!name || !scope.names.includes(name)) continue;
        const value = this.#argument(source, named ? named.range : range);
        if (value) argumentsByName.set(name, value);
      }
      sites.push({ site: { source, at, block: parsed.block, decorated: parsed.decorated }, arguments: argumentsByName });
    }
    return sites;
  }

  /** An argument's value: a literal or expression, or a name an enclosing registrar binds. */
  #argument(source, range) {
    if (range[1] <= range[0]) return null;
    const tokens = source.tokens;
    const width = range[1] - range[0];
    const first = tokens[range[0]];
    const reference = width === 1 && first.kind === "id" ? first.text
      : first.kind === "id" && fieldAt(tokens, range[0])?.width === width ? `${first.text}.${fieldAt(tokens, range[0]).key}` : null;
    if (reference) {
      // A parameter passed on whole (`path`), or a loop record's field (`rt.pattern`); a parameter's member (`s.list`) is an expression.
      const enclosing = (this.#scopes.get(source.path) ?? []).filter(item => item.from <= range[0] && range[0] <= item.to && item.names.includes(reference))
        .sort((left, right) => (left.to - left.from) - (right.to - right.from))[0];
      if (enclosing) return { value: valueOf(source, range), from: { scope: enclosing, key: reference } };
    }
    return { value: valueOf(source, range), from: null };
  }
}

function valueOf(source, range) {
  const tokens = source.tokens;
  const first = tokens[range[0]];
  let literal = null, list = null;
  if (range[1] - range[0] === 1 && (first.kind === "str" && !first.dynamic || first.kind === "sym")) literal = first;
  else {
    const joined = literalOf(tokens, range);
    if (joined !== null) literal = { ...first, kind: "str", text: JSON.stringify(joined), value: joined };
    else if (["[", "("].includes(first.text) && closing(tokens, range[0]) === range[1] - 1) {
      const items = argumentsOf(tokens, range[0]).map(item => item[1] - item[0] === 1 ? tokens[item[0]] : null);
      if (items.length && items.every(item => item && (item.kind === "str" && !item.dynamic || item.kind === "sym"))) list = items;
    }
  }
  return { source, range, literal, list };
}

/** A keyword argument: `path="/x"` (Python, Kotlin), `path: "/x"` (Ruby, PHP), its name and value. */
function namedRange(source, range) {
  const tokens = source.tokens;
  const first = tokens[range[0]];
  if (first?.kind === "label") return { name: source.language === "php" ? `$${first.value}` : first.value, range: [range[0] + 1, range[1]] };
  if (first?.kind === "id" && tokens[range[0] + 1]?.text === "=" && ["python", "kotlin", "csharp"].includes(source.language)) return { name: first.text, range: [range[0] + 2, range[1]] };
  return null;
}

/** The arguments of the call whose name is at `at`, and what the site wraps: a decorated function or a block. */
function callArguments(source, at) {
  const tokens = source.tokens;
  const name = tokens[at];
  let args, end;
  if (tokens[at + 1]?.text === "(" && (source.language !== "ruby" || tokens[at + 1].at === name.at + name.text.length)) {
    args = argumentsOf(tokens, at + 1);
    end = closing(tokens, at + 1) + 1;
    if (end <= 0) return null;
  } else if (source.language === "ruby" && tokens[at + 1] && tokens[at + 1].line === name.line && (tokens[at + 1].kind !== "op" || tokens[at + 1].text === "[" || tokens[at + 1].text === "(")
    && !["do", "if", "unless", "=", "end"].includes(tokens[at + 1].text)) {
    args = []; let start = at + 1, depth = 0; end = at + 1;
    for (; end < tokens.length; end += 1) {
      const item = tokens[end], previous = tokens[end - 1];
      if (depth === 0 && item.line !== previous.line && previous.text !== ",") break;
      if (depth === 0 && (item.text === "do" || item.text === "{" && tokens[end + 1]?.text === "|")) break;
      if ("([{".includes(item.text)) depth += 1;
      else if (")]}".includes(item.text)) depth -= 1;
      else if (item.text === "," && depth === 0) { args.push([start, end]); start = end + 1; }
    }
    if (start < end) args.push([start, end]);
  } else return null;
  let block = null;
  if (source.language === "ruby" && tokens[end]?.text === "do" && tokens[end].line === tokens[end - 1]?.line) block = [end, blockEnd(tokens, end)];
  else if (source.language === "ruby" && tokens[end]?.text === "{" && tokens[end + 1]?.text === "|") block = [end, closing(tokens, end)];
  let decorated = null;
  let head = at;
  while (separators.has(tokens[head - 1]?.text ?? "") && tokens[head - 2]?.kind === "id") head -= 2;
  if (tokens[head - 1]?.text === "@") {
    let next = end;
    while (tokens[next]?.text === "@") { let scan = next + 1; while (tokens[scan] && (tokens[scan].kind === "id" || separators.has(tokens[scan].text))) scan += 1; next = tokens[scan]?.text === "(" ? closing(tokens, scan) + 1 : scan; }
    if (tokens[next]?.text === "async") next += 1;
    decorated = source.declarations.find(item => item.start === next) ?? null;
  }
  return { args, block, decorated };
}

/** Every call of a name some scope declares: `name(`, Ruby's `name arg`, Python's `@name(`. */
function callIndex(sources, names) {
  const index = new Map();
  for (const source of sources) {
    const tokens = source.tokens;
    // The name tokens of declarations themselves (`func (s *S) route(`, `authed(m, p) {` in a class) are no calls.
    const headers = new Set();
    for (const item of source.declarations) for (let at = item.start; at < Math.min(item.bodyStart, item.start + 64, tokens.length); at += 1) if (tokens[at].text === item.name) { headers.add(at); break; }
    for (let at = 0; at < tokens.length; at += 1) {
      const token = tokens[at];
      if (token.kind !== "id" || !names.has(token.text)) continue;
      const previous = tokens[at - 1]?.text ?? "";
      if (["def", "func", "function", "fn", "fun", "class", "new"].includes(previous) || headers.has(at)) continue;
      const parenthesized = tokens[at + 1]?.text === "(";
      if (!parenthesized && source.language !== "ruby") continue;
      const end = parenthesized ? closing(tokens, at + 1) : (() => { let stop = at + 1; while (stop < tokens.length && tokens[stop].line === token.line) stop += 1; return stop; })();
      let literal = false;
      for (let item = at + 1; item < end && !literal; item += 1) { const value = tokens[item]; literal = (value.kind === "str" && !value.dynamic || value.kind === "sym") && (routeShaped.test(value.value) || methodShaped.test(value.value)); }
      let list = index.get(token.text);
      if (!list) { list = []; index.set(token.text, list); }
      list.push({ source, at, literal });
    }
  }
  return index;
}

/** The functions that can be registrars: those called with a route literal, and those such a function calls, to
 * `registrarLimits.depth` levels. */
function candidates(functions, calls) {
  const found = new Set([...calls].filter(([, list]) => list.some(call => call.literal)).map(([name]) => name));
  let frontier = [...found];
  for (let depth = 1; depth < registrarLimits.depth && frontier.length; depth += 1) {
    const next = [];
    for (const name of frontier) for (const scope of functions.get(name) ?? []) {
      const tokens = scope.source.tokens;
      for (let at = scope.from; at <= scope.to && at < tokens.length; at += 1) {
        const token = tokens[at];
        if (token.kind === "id" && functions.has(token.text) && !found.has(token.text) && (tokens[at + 1]?.text === "(" || scope.source.language === "ruby")) { found.add(token.text); next.push(token.text); }
      }
    }
    frontier = next;
  }
  return found;
}

// Scopes -----------------------------------------------------------------

function scopesOf(source) {
  const scopes = [];
  const tokens = source.tokens;
  for (const declaration of source.declarations) {
    if (!declaration.name || !declaration.params.length) continue;
    let names = declaration.params;
    if (source.language === "python" && ["self", "cls"].includes(names[0])) names = names.slice(1);
    if (source.language === "rust" && names[0] === "self") names = names.slice(1);
    // A C# extension method's `this` parameter is its receiver, not an argument.
    if (source.language === "csharp" && tokens[tokens.findIndex((token, index) => index > declaration.start && token.text === "(") + 1]?.text === "this") names = names.slice(1);
    if (!names.length) continue;
    const from = bodyFrom(source, declaration);
    if (from < 0) continue;
    scopes.push({ source, kind: "function", names, from, to: declaration.end, line: declaration.line, endLine: declaration.endLine, name: declaration.name,
      method: declaration.owner !== null && !(source.language === "ruby" && rubySingleton(tokens, declaration)), rows: [], pattern: null });
  }
  if (source.language === "javascript") scopes.push(...arrowScopes(source));
  scopes.push(...loopScopes(source));
  return scopes;
}

function rubySingleton(tokens, declaration) {
  return tokens[declaration.start + 1]?.text === "self" && tokens[declaration.start + 2]?.text === ".";
}

/** Where a declaration's body starts: past its parameters, so a default value is not rewritten. */
function bodyFrom(source, declaration) {
  const tokens = source.tokens;
  if (source.language !== "python" && source.language !== "ruby") return declaration.bodyStart;
  let at = declaration.start + 1;
  while (at < tokens.length && tokens[at].text !== "(" && tokens[at].line === tokens[declaration.start].line) at += 1;
  if (tokens[at]?.text === "(") at = closing(tokens, at) + 1;
  if (source.language === "python") { while (at < tokens.length && tokens[at].text !== ":") at += 1; return at + 1; }
  while (at < tokens.length && tokens[at].line === tokens[declaration.start].line) at += 1;
  return at;
}

/** `const authed = (m, p, h) => …` and `const authed = function (m, p, h) { … }`. */
function arrowScopes(source) {
  const tokens = source.tokens;
  const scopes = [];
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index].text !== "=" || tokens[index - 1]?.kind !== "id" || separators.has(tokens[index - 2]?.text ?? "")) continue;
    let at = index + 1;
    if (tokens[at]?.text === "async") at += 1;
    if (tokens[at]?.text === "function") { at += 1; if (tokens[at]?.kind === "id") at += 1; }
    if (tokens[at]?.text !== "(") continue;
    const close = closing(tokens, at);
    if (close < 0) continue;
    let body = close + 1;
    if (tokens[body]?.text === ":") while (body < tokens.length && body - close < 24 && tokens[body].text !== "=>" && tokens[body].text !== "{") body += 1;
    if (tokens[body]?.text === "=>") body += 1;
    else if (tokens[at - 1]?.text !== "function" && tokens[at - 2]?.text !== "function") continue;
    const names = argumentsOf(tokens, at).map(([from, to]) => tokens.slice(from, to).find(token => token.kind === "id")?.text ?? "").filter(Boolean);
    if (!names.length) continue;
    const end = tokens[body]?.text === "{" ? closing(tokens, body) : expressionEnd(tokens, body);
    if (end < 0) continue;
    scopes.push({ source, kind: "function", names, from: body, to: end, line: tokens[index - 1].line, endLine: tokens[end].line, name: tokens[index - 1].text, method: false, rows: [], pattern: null });
  }
  return scopes;
}

function expressionEnd(tokens, from) {
  let depth = 0, at = from;
  for (; at < tokens.length; at += 1) {
    const text = tokens[at].text;
    if ("([{".includes(text)) depth += 1;
    else if (")]}".includes(text)) { if (depth === 0) break; depth -= 1; }
    else if ((text === "," || text === ";") && depth === 0) break;
  }
  return at - 1;
}

/** Loops over a literal table: `for m, p, h in ROUTES:`, `for _, rt := range routes {`, `for (const [m, p] of ROUTES)`,
 * `ROUTES.forEach(([m, p]) => …)`, `ROUTES.each do |m, p|`, `foreach ($routes as [$m, $p])`, `for (m, p) in ROUTES.iter()`. */
function loopScopes(source) {
  const tokens = source.tokens;
  const scopes = [];
  const language = source.language;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    let pattern = null, table = null, body = null;
    if ((token.text === "for" || token.text === "foreach") && token.kind === "id" && !separators.has(tokens[index - 1]?.text ?? "")) {
      const parenthesized = tokens[index + 1]?.text === "(" && language !== "python" && language !== "rust";
      const headerEnd = parenthesized ? closing(tokens, index + 1) : -1;
      let at = parenthesized ? index + 2 : index + 1;
      if (["const", "let", "var", "val"].includes(tokens[at]?.text ?? "")) at += 1;
      const limit = parenthesized ? headerEnd : Math.min(tokens.length, index + 64);
      if (language === "php") {
        const as = findTop(tokens, at, limit, "as");
        if (as < 0) continue;
        table = [at, as]; pattern = [as + 1, limit];
      } else {
        const keyword = language === "go" ? findTop(tokens, at, limit, "range") : findTop(tokens, at, limit, language === "javascript" ? "of" : "in");
        if (keyword < 0) continue;
        pattern = [at, language === "go" ? Math.max(at, keyword - 1) : keyword];
        let stop = keyword + 1;
        if (parenthesized) stop = headerEnd;
        else if (language === "python") stop = findTop(tokens, keyword + 1, limit, ":");
        else stop = findTop(tokens, keyword + 1, limit, "{");
        if (stop < 0) continue;
        table = [keyword + 1, stop];
      }
      const open = parenthesized ? headerEnd + 1 : table[1];
      if (language === "python") body = [table[1] + 1, pythonBlockLast(source, index, table[1])];
      else if (tokens[open]?.text === "{") body = [open + 1, closing(tokens, open)];
      else if (parenthesized) body = [open, expressionEnd(tokens, open)];
    } else if ((token.text === "each" || token.text === "each_pair" || token.text === "forEach") && tokens[index - 1]?.text === "." ) {
      const start = receiverStart(tokens, index - 1);
      table = [start, index - 1];
      if (language === "ruby") {
        const opener = tokens[index + 1]?.text === "do" || tokens[index + 1]?.text === "{" ? index + 1 : -1;
        if (opener < 0 || tokens[opener + 1]?.text !== "|") continue;
        const bar = tokens.findIndex((item, position) => position > opener + 1 && item.text === "|");
        if (bar < 0) continue;
        pattern = [opener + 2, bar];
        body = [bar + 1, tokens[opener].text === "do" ? blockEnd(tokens, opener) : closing(tokens, opener)];
      } else if (language === "javascript" && tokens[index + 1]?.text === "(") {
        const at = index + 2;
        if (tokens[at]?.text === "(") { const close = closing(tokens, at); pattern = [at + 1, close]; if (tokens[close + 1]?.text !== "=>") continue; const start = close + 2; body = [start, tokens[start]?.text === "{" ? closing(tokens, start) : expressionEnd(tokens, start)]; }
        else if (tokens[at]?.kind === "id" && tokens[at + 1]?.text === "=>") { pattern = [at, at + 1]; const start = at + 2; body = [start, tokens[start]?.text === "{" ? closing(tokens, start) : expressionEnd(tokens, start)]; }
        else continue;
      } else continue;
    } else continue;
    if (!pattern || !table || !body || body[1] < body[0]) continue;
    const rows = tableRows(source, table);
    if (!rows) continue;
    const parsed = patternOf(source, pattern, rows.pairs);
    if (!parsed) continue;
    const names = parsed.kind === "tuple" || parsed.kind === "object" ? parsed.names : parsed.kind === "pair" ? [parsed.key, parsed.value]
      : [...new Set(rows.rows.flatMap(row => row.elements.map((element, position) => `${parsed.name}.${element.key ?? position}`)))];
    scopes.push({ source, kind: "loop", names, from: body[0], to: body[1], line: tokens[body[0]]?.line ?? token.line, endLine: tokens[body[1]]?.line ?? token.line, name: null, method: false, rows: rows.rows, pattern: parsed });
  }
  return scopes;
}

function findTop(tokens, from, to, text) {
  let depth = 0;
  for (let at = from; at < to; at += 1) {
    const value = tokens[at].text;
    if (depth === 0 && value === text && (tokens[at].kind === "id" || tokens[at].kind === "op")) return at;
    if ("([{".includes(value)) depth += 1;
    else if (")]}".includes(value)) depth -= 1;
  }
  return -1;
}

function receiverStart(tokens, dot) {
  let at = dot - 1;
  for (let guard = 0; guard < 32; guard += 1) {
    if ([")", "]", "}"].includes(tokens[at]?.text ?? "")) {
      let depth = 0;
      for (; at >= 0; at -= 1) { const text = tokens[at].text; if (")]}".includes(text)) depth += 1; else if ("([{".includes(text) && --depth === 0) break; }
      if (at < 0) return dot - 1;
      // A call or an index (`routes()`, `table[0]`) directly after its name.
      const name = tokens[at - 1];
      if (name?.kind === "id" && name.at + name.text.length === tokens[at].at) at -= 1;
    }
    if (separators.has(tokens[at - 1]?.text ?? "") && tokens[at - 2]) { at -= 2; continue; }
    return at;
  }
  return at;
}

function pythonBlockLast(source, header, colon) {
  const tokens = source.tokens;
  const lines = source.content.split("\n");
  const indent = (line) => (lines[line - 1] ?? "").match(/^\s*/u)[0].replace(/\t/gu, "    ").length;
  const base = indent(tokens[header].line);
  let last = colon;
  for (let at = colon + 1; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.line !== tokens[at - 1].line && indent(token.line) <= base) break;
    last = at;
  }
  return last;
}

/** A literal table's rows: an inline list, map or tuple, or one a name in this file is assigned. */
function tableRows(source, range) {
  const tokens = source.tokens;
  let [from, to] = range;
  // `&ROUTES`, `ROUTES.iter()`, `ROUTES.items()`, `Object.entries(ROUTES)`.
  let pairs = false;
  if (tokens[from]?.text === "&" || tokens[from]?.text === "*") from += 1;
  if (tokens[from]?.text === "Object" && tokens[from + 2]?.text === "entries" && tokens[from + 3]?.text === "(") { pairs = true; to = closing(tokens, from + 3); from += 4; }
  while (to - from >= 4 && tokens[to - 1]?.text === ")" && tokens[to - 2]?.text === "(" && separators.has(tokens[to - 4]?.text ?? "")) {
    if (["items", "entries", "each_pair"].includes(tokens[to - 3].text)) pairs = true;
    if (!["iter", "items", "entries", "into_iter", "values", "each_pair", "to_a"].includes(tokens[to - 3].text)) return null;
    to -= 4;
  }
  let open = literalOpen(tokens, from);
  if (open < 0 && to - from === 1 && tokens[from].kind === "id") open = assignedTable(source, tokens[from].text, from);
  if (open < 0) return null;
  const close = closing(tokens, open);
  if (close < 0) return null;
  const rows = [];
  for (const row of argumentsOf(tokens, open).slice(0, registrarLimits.sites)) {
    const elements = rowElements(tokens, row);
    if (!elements) continue;
    rows.push({ at: row[0], elements });
  }
  const keyed = rows.length > 0 && rows.every(row => row.elements.length === 2 && row.elements[0].key === "\0pair");
  if (keyed) for (const row of rows) { row.elements[0].key = null; }
  return rows.length ? { rows, pairs: pairs || keyed } : null;
}

/** The bracket a literal table opens at: `[`, `(`, `{`, `&[`, `vec![`, `[]T{`, `map[K]V{`, `array(`, `listOf(`. */
function literalOpen(tokens, at) {
  const text = tokens[at]?.text;
  if (text === "&") return literalOpen(tokens, at + 1);
  if (text === "[" && tokens[at + 1]?.text === "]") { let scan = at + 2; while (scan < tokens.length && scan - at < 16 && tokens[scan].text !== "{") scan += 1; return tokens[scan]?.text === "{" ? scan : -1; }
  if (text === "map" && tokens[at + 1]?.text === "[") { let scan = at + 1; while (scan < tokens.length && scan - at < 24 && tokens[scan].text !== "{") scan += 1; return tokens[scan]?.text === "{" ? scan : -1; }
  if (text === "[" || text === "(" || text === "{") return at;
  if ((text === "vec" || text === "hash") && tokens[at + 1]?.text === "!" && tokens[at + 2]?.text === "[") return at + 2;
  if (["array", "listOf", "arrayOf", "mapOf", "List.of", "Map.of", "setOf"].includes(text ?? "") && tokens[at + 1]?.text === "(") return at + 1;
  return -1;
}

/** `ROUTES = [...]`, `const ROUTES: &[(...)] = &[...]`, `var routes = []route{...}`, `$routes = [...]` in this file. */
function assignedTable(source, name, before) {
  const tokens = source.tokens;
  for (let at = 0; at < tokens.length; at += 1) {
    if (tokens[at].text !== name || at === before || separators.has(tokens[at - 1]?.text ?? "")) continue;
    let scan = at + 1;
    // A typed declaration: `ROUTES: &[(&str, &str)] =`, `routes []route =`.
    if (tokens[scan]?.text === ":" || source.language === "go" && tokens[scan]?.text === "[") { let depth = 0; for (; scan < tokens.length && scan - at < 48; scan += 1) { const text = tokens[scan].text; if ("([{<".includes(text)) depth += 1; else if (")]}>".includes(text)) depth -= 1; else if (depth === 0 && text === "=") break; } }
    if (tokens[scan]?.text !== "=" && tokens[scan]?.text !== ":=") continue;
    const open = literalOpen(tokens, scan + 1);
    if (open >= 0) return open;
  }
  return -1;
}

/** One row's elements: a tuple, list, struct or map literal's items (keyed when written `key: v`, `key => v`, `key = v`),
 * or a map entry `"key": value`. */
function rowElements(tokens, range) {
  const [from, to] = range;
  const keyOf = (item) => {
    const first = tokens[item[0]];
    if (first.kind === "label") return { key: first.value, range: [item[0] + 1, item[1]] };
    if ((first.kind === "id" || first.kind === "str" || first.kind === "sym") && [":", "=>", "="].includes(tokens[item[0] + 1]?.text ?? "") && item[1] - item[0] > 2)
      return { key: first.kind === "id" ? first.text : first.value, range: [item[0] + 2, item[1]] };
    return { key: null, range: item };
  };
  // A map entry: `"/x": view`, `"/x" => :view`.
  const entry = findTop(tokens, from, to, ":") >= 0 && tokens[from]?.kind === "str" ? findTop(tokens, from, to, ":") : findTop(tokens, from, to, "=>");
  if (entry > from && tokens[from].kind !== "label" && ![ "(", "[", "{" ].includes(tokens[from].text)) return [{ key: "\0pair", range: [from, entry] }, { key: null, range: [entry + 1, to] }];
  let open = from;
  if (tokens[open]?.kind === "id" && tokens[open + 1]?.text && "({".includes(tokens[open + 1].text)) open += 1;
  else if (tokens[open]?.text === "array" && tokens[open + 1]?.text === "(") open += 1;
  else if (tokens[open]?.text === "&" ) open += 1;
  if (!["(", "[", "{"].includes(tokens[open]?.text ?? "") || closing(tokens, open) !== to - 1) return null;
  return argumentsOf(tokens, open).map(keyOf);
}

/** How a loop's variables read a row: a tuple `(m, p, h)`, a record `r`, a key and value, or an object `{ method, path }`. */
function patternOf(source, range, pairs) {
  const tokens = source.tokens;
  let [from, to] = range;
  if (tokens[from]?.text === "&") from += 1;
  const bracket = ["(", "["].includes(tokens[from]?.text ?? "") && closing(tokens, from) === to - 1;
  if (tokens[from]?.text === "{" && closing(tokens, from) === to - 1) {
    const names = argumentsOf(tokens, from).map(([start, stop]) => tokens.slice(start, stop).find(token => token.kind === "id")?.text ?? "").filter(Boolean);
    return names.length ? { kind: "object", names } : null;
  }
  const parts = bracket ? argumentsOf(tokens, from) : splitTop(tokens, from, to);
  // PHP `$path => $handler`.
  const arrow = findTop(tokens, from, to, "=>");
  if (arrow > 0 && !bracket) {
    const key = tokens[from], value = tokens[arrow + 1];
    return key.kind === "id" && value?.kind === "id" ? { kind: "pair", key: key.text, value: value.text } : null;
  }
  const names = parts.map(([start, stop]) => stop - start === 1 && tokens[start].kind === "id" ? tokens[start].text : stop - start === 2 && tokens[start].text === "&" ? tokens[start + 1].text : "");
  if (names.some(name => !name)) return null;
  if (source.language === "go") {
    // `for _, rt := range routes`: the value is the row; `for path, h := range handlers`: a map's key and value.
    if (names.length === 2 && pairs) return { kind: "pair", key: names[0], value: names[1] };
    if (names.length === 2) return { kind: "record", name: names[1] };
    return null;
  }
  if (bracket && source.language === "javascript" && pairs && names.length === 2) return { kind: "pair", key: names[0], value: names[1] };
  if (pairs && names.length === 2) return { kind: "pair", key: names[0], value: names[1] };
  if (names.length === 1) return { kind: "record", name: names[0] };
  return { kind: "tuple", names };
}

function splitTop(tokens, from, to) {
  const parts = [];
  let depth = 0, start = from;
  for (let at = from; at < to; at += 1) {
    const text = tokens[at].text;
    if ("([{".includes(text)) depth += 1;
    else if (")]}".includes(text)) depth -= 1;
    else if (text === "," && depth === 0) { parts.push([start, at]); start = at + 1; }
  }
  if (start < to) parts.push([start, to]);
  return parts;
}

function rowValues(scope, row) {
  const values = new Map();
  const pattern = scope.pattern;
  const element = (index) => row.elements[index];
  if (pattern.kind === "tuple") pattern.names.forEach((name, index) => { const item = element(index); if (item) values.set(name, valueOf(scope.source, item.range)); });
  else if (pattern.kind === "pair") { const key = element(0), value = element(1); if (key) values.set(pattern.key, valueOf(scope.source, key.range)); if (value) values.set(pattern.value, valueOf(scope.source, value.range)); }
  else if (pattern.kind === "object") for (const name of pattern.names) { const item = row.elements.find(entry => entry.key === name); if (item) values.set(name, valueOf(scope.source, item.range)); }
  else row.elements.forEach((item, index) => values.set(`${pattern.name}.${item.key ?? index}`, valueOf(scope.source, item.range)));
  return values;
}
