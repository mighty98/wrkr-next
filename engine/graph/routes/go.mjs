import { dirname } from "node:path";
import { argumentsOf, closing, literalsOf } from "./lexical.mjs";
import { anonymousRouter, assignedName, chainAt, handlerAt, literal, methodNamed, parameterRouter, returnRouter, scopeLine, span, variableRouter } from "./engine.mjs";

/** Go routers: net/http ServeMux patterns, Gin, Echo, chi, gorilla/mux, Fiber
 * and httprouter, with groups, sub-routers, mounts, and router parameters
 * passed between functions and packages. */

const factories = new Set(["Default", "New", "NewRouter", "NewMux", "NewServeMux"]);
const factoryPackages = new Set(["gin", "echo", "chi", "mux", "http", "fiber", "httprouter", "gorilla"]);
const upper = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "Any"]);
const capital = new Set(["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All"]);
const groups = new Set(["Group", "Route", "PathPrefix", "Subrouter", "Mount", "With"]);

export function goRoutes(source, context) {
  const state = goState(context);
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain) continue;
    const assigned = assignedName(tokens, index);
    const result = walk(source, context, state, chain.links, assigned);
    if (assigned && result) context.bind(source, index, assigned, result);
    if (!result) callSiteMounts(source, context, state, chain.links);
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "return" || tokens[index + 1]?.kind !== "id") continue;
    const chain = chainAt(tokens, index + 1);
    const router = chain ? walk(source, context, state, chain.links, null) : null;
    const owner = source.declarations.filter(item => item.start <= index && index <= item.end).sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
    if (router && owner) context.mount(returnRouter(source.path, owner), router, "");
  }
}

function goState(context) {
  let state = context.state.get("go");
  if (!state) {
    state = { imports: new Map(), directories: [...new Set([...context.sources.values()].filter(item => item.language === "go").map(item => dirname(item.path)))] };
    context.state.set("go", state);
  }
  return state;
}

/** Walks a chain from its head, returning the router it ends at. */
function walk(source, context, state, links, assigned) {
  const tokens = source.tokens;
  let [first, ...rest] = links;
  if (!first) return null;
  let current = null;
  if (first.open === null && rest[0] && factoryPackages.has(first.name) && factories.has(rest[0].name) && rest[0].open !== null && importsOf(source, state).has(first.name)) {
    current = assigned ? variableRouter(source.path, scopeLine(source, first.at), assigned) : anonymousRouter(source.path, first.at);
    rest = rest.slice(1);
  } else if (first.open === null && first.name === "http" && rest[0] && (rest[0].name === "HandleFunc" || rest[0].name === "Handle") && importsOf(source, state).get("http") === "net/http") {
    current = "go:http.DefaultServeMux";
  } else if (first.open === null) {
    current = context.lookup(source, first.at, first.name);
    // A router held in a struct field (`s.router.HandleFunc`, `r := s.router`) is one router per package and field.
    if (!current && (rest.length >= 2 || rest.length === 1 && assigned) && rest[0].open === null && /router|mux|engine|app|echo|server|api|handler/iu.test(rest[0].name)) { current = `go:field:${dirname(source.path)}:${rest[0].name}`; rest = rest.slice(1); }
  } else if (first.open !== null) {
    const declaration = localFunction(source, context, state, null, first.name);
    if (declaration) current = returnRouter(declaration.path, declaration.declaration);
  }
  if (!current && first.open === null && rest[0]?.open !== null && rest[0]) {
    // `pkg.NewRouter()` returning a router built in another package.
    const declaration = localFunction(source, context, state, first.name, rest[0].name);
    if (declaration && rest.length > 1) { current = returnRouter(declaration.path, declaration.declaration); rest = rest.slice(1); }
  }
  if (!current) return null;
  for (const [position, link] of rest.entries()) {
    if (!current) return null;
    const router = current;
    if (link.open === null) return null;
    const method = upper.has(link.name) ? methodNamed(link.name) : capital.has(link.name) ? methodNamed(link.name) : null;
    if (method && link.args.length >= 2) {
      const path = literal(source, link.args[0]);
      if (path === null) return null;
      context.declare(source, router, [method], path, link.at, resolveHandler(source, context, state, link.args.at(-1)), framework(source), framework(source) !== "chi");
      continue;
    }
    if ((link.name === "HandleFunc" || link.name === "Handle" || link.name === "HandlerFunc") && link.args.length >= 1) {
      const pattern = literal(source, link.args[0]);
      if (pattern === null) return null;
      const typed = /^([A-Z]+)\s+(\/.*)$/u.exec(pattern);
      // gorilla/mux: `.HandleFunc("/x", h).Methods("GET", "POST")`.
      const chained = rest.slice(position + 1).find(item => item.name === "Methods");
      const methods = typed ? [methodNamed(typed[1])].filter((value) => Boolean(value))
        : chained ? chained.args.flatMap(range => literalsOf(tokens, range).concat(tokens.slice(range[0], range[1]).filter(token => /^Method[A-Z]/u.test(token.text)).map(token => token.text.slice(6))))
          .map(methodNamed).filter((value) => Boolean(value)) : ["ANY"];
      const handler = resolveHandler(source, context, state, link.args.at(-1));
      context.declare(source, router, methods.length ? methods : ["ANY"], typed ? typed[2] : pattern, link.at, handler, framework(source), framework(source) !== "chi");
      // A ServeMux pattern `/` (any method) matches every path no other pattern does.
      if ((typed ? typed[2] : pattern) === "/" && !typed && framework(source) === "net/http") context.fallback(source, router, link.at, handler, "net/http");
      return router;
    }
    // chi `NotFound(h)`, gin `NoRoute(h)`, echo `RouteNotFound("/*", h)`: the handler of every unmatched path.
    if ((link.name === "NotFound" || link.name === "NoRoute" || link.name === "RouteNotFound") && link.args.length) {
      context.fallback(source, router, link.at, resolveHandler(source, context, state, link.args.at(-1)), framework(source));
      continue;
    }
    if (link.name === "Handle" || link.name === "Method" || link.name === "Match") {
      const methods = literalsOf(tokens, link.args[0]).map(methodNamed).filter((value) => Boolean(value));
      const path = literal(source, link.args[1]);
      if (path !== null && methods.length) context.declare(source, router, methods, path, link.at, resolveHandler(source, context, state, link.args.at(-1)), framework(source), framework(source) !== "chi");
      continue;
    }
    if (groups.has(link.name)) {
      const prefix = link.name === "Subrouter" || link.name === "With" ? "" : literal(source, link.args[0]);
      const callback = link.args.find(range => tokens[range[0]]?.text === "func");
      if (link.name === "Group" && prefix === null && callback) {
        // chi's group has no address of its own; one that is put together while it runs is not known
        if (callback === link.args[0]) bindCallback(source, context, callback, router); else context.unknown(source, router, "", link.at);
        continue;
      }
      if (prefix === null) return null;
      if (link.name === "Mount") {
        const child = link.args[1] ? evaluate(source, context, state, link.args[1]) : null;
        if (child) context.mount(router, child, prefix);
        continue;
      }
      if (link.name === "Subrouter" || link.name === "With") continue;
      const child = assigned && position === rest.length - 1 ? variableRouter(source.path, scopeLine(source, link.at), assigned) : anonymousRouter(source.path, link.at);
      context.mount(router, child, prefix);
      if (callback) { bindCallback(source, context, callback, child); continue; }
      // `r.Group("/storage", s.storage.Routes)`: another function puts its routes there
      if (link.name === "Group" && link.args.length > 1 && !assigned) handGroup(source, context, state, child, link.args[1], router, prefix, link.at);
      current = child;
      continue;
    }
    if (["Use", "Methods", "Name", "Schemes", "Host", "Headers", "Queries", "StrictSlash", "Static", "Middlewares"].includes(link.name)) continue;
    return null;
  }
  return current;
}

/** A group filled by a function given by name: its routes go beneath the group, or are said to be unknown. */
function handGroup(source, context, state, child, range, router, prefix, at) {
  const names = source.tokens.slice(range[0], range[1]);
  if (names.some(token => !["id", "op"].includes(token.kind) || !/^[\w.]+$/u.test(token.text))) return;
  const parts = names.filter(token => token.kind === "id").map(token => token.text), name = parts.at(-1);
  const target = parts.length === 1 ? localFunction(source, context, state, null, name) : localFunction(source, context, state, parts[0], name) ?? methodFunction(source, context, state, name);
  if (target) context.mount(child, parameterRouter(target.path, target.declaration, 0), "");
  else context.unknown(source, router, prefix, at);
}

function bindCallback(source, context, range, router) {
  const tokens = source.tokens;
  const open = range[0] + 1;
  if (tokens[open]?.text !== "(") return;
  const params = argumentsOf(tokens, open).map(([from]) => tokens[from]?.kind === "id" ? tokens[from].text : null);
  const close = closing(tokens, open);
  let body = close + 1;
  while (body < range[1] && tokens[body].text !== "{") body += 1;
  const end = closing(tokens, body);
  if (params[0] && end > 0) context.scope(source, body, end, params[0], router);
}

/** An argument's router: a router variable, a group expression, or a call returning one. */
function evaluate(source, context, state, range) {
  const chain = chainAt(source.tokens, range[0]);
  if (!chain || chain.end !== range[1]) return null;
  return walk(source, context, state, chain.links, null);
}

/** `register(r)`, `users.Register(v1.Group("/users"))`: a function given a router registers routes on its parameter. */
function callSiteMounts(source, context, state, links) {
  const call = links.at(-1);
  if (call.open === null || links.length > 2 || links.length === 2 && links[0].open !== null) return;
  const target = localFunction(source, context, state, links.length === 2 ? links[0].name : null, call.name)
    ?? (links.length === 2 ? methodFunction(source, context, state, call.name) : null);
  if (!target) return;
  for (const [position, range] of call.args.entries()) {
    const router = evaluate(source, context, state, range);
    if (router) context.mount(router, parameterRouter(target.path, target.declaration, position), "");
  }
}

/** A package function by name: in this package, or in the package an import alias names. */
function localFunction(source, context, state, qualifier, name) {
  const directory = qualifier === null ? dirname(source.path) : packageDirectory(state, importsOf(source, state).get(qualifier) ?? null);
  if (directory === null) return null;
  const found = declarationsIn(context, state, directory, name).filter(item => item.declaration.owner === null);
  return found.length === 1 ? found[0] : null;
}

/** A method called on a receiver of this package (`s.routes(r)`), when its name is unique here. */
function methodFunction(source, context, state, name) {
  const found = declarationsIn(context, state, dirname(source.path), name).filter(item => item.declaration.owner !== null);
  return found.length === 1 ? found[0] : null;
}

/** Every declaration of a name in a package. */
function declarationsIn(context, state, directory, name) {
  if (!state.declared) {
    state.declared = new Map();
    for (const item of context.sources.values()) {
      if (item.language !== "go") continue;
      const folder = dirname(item.path);
      for (const declaration of item.declarations) {
        const key = `${folder}\0${declaration.name}`;
        if (!state.declared.has(key)) state.declared.set(key, []);
        state.declared.get(key).push({ path: item.path, declaration });
      }
    }
  }
  return state.declared.get(`${directory}\0${name}`) ?? [];
}

function packageDirectory(state, importPath) {
  if (!importPath) return null;
  state.folders ??= new Map();
  if (state.folders.has(importPath)) return state.folders.get(importPath);
  const matches = state.directories.filter(directory => directory !== "." && (importPath === directory || importPath.endsWith(`/${directory}`)));
  const found = matches.sort((left, right) => right.length - left.length)[0] ?? null;
  state.folders.set(importPath, found);
  return found;
}

function importsOf(source, state) {
  const known = state.imports.get(source.path);
  if (known) return known;
  const tokens = source.tokens;
  const result = new Map();
  const add = (alias, path) => { if (alias !== "_" && alias !== ".") result.set(alias ?? path.split("/").filter(part => !/^v\d+$/u.test(part)).at(-1), path); };
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "import") continue;
    if (tokens[index + 1]?.text === "(") {
      const end = closing(tokens, index + 1);
      for (let at = index + 2; at < end; at += 1) {
        if (tokens[at].kind !== "str") continue;
        const alias = tokens[at - 1]?.kind === "id" && tokens[at - 1].line === tokens[at].line ? tokens[at - 1].text : null;
        add(alias, tokens[at].value);
      }
      index = end;
    } else if (tokens[index + 1]?.kind === "str") add(null, tokens[index + 1].value);
    else if (tokens[index + 2]?.kind === "str") add(tokens[index + 1].text, tokens[index + 2].value);
  }
  // Packages this repository imports by their module path are found by directory, not by alias.
  if (!result.has("http") && /"net\/http"/u.test(source.content)) result.set("http", "net/http");
  state.imports.set(source.path, result);
  return result;
}

function framework(source) {
  return /"github\.com\/gin-gonic\/gin"/u.test(source.content) ? "gin" : /"github\.com\/labstack\/echo/u.test(source.content) ? "echo"
    : /"github\.com\/go-chi\/chi/u.test(source.content) ? "chi" : /"github\.com\/gorilla\/mux"/u.test(source.content) ? "gorilla"
    : /"github\.com\/gofiber\/fiber/u.test(source.content) ? "fiber" : /httprouter"/u.test(source.content) ? "httprouter" : "net/http";
}

/** An inline handler's span, a package function's, `pkg.Handler`'s, or a method value's when its name is unique in the package. */
function resolveHandler(source, context, state, range) {
  const found = handlerAt(source, range);
  if (found.inline || !found.symbol) return found;
  const parts = found.symbol.split(".");
  const name = parts.at(-1);
  const qualifier = parts.length === 2 && importsOf(source, state).has(parts[0]) ? parts[0] : null;
  const local = localFunction(source, context, state, qualifier, name) ?? (parts.length >= 2 ? methodFunction(source, context, state, name) : null);
  return { symbol: found.symbol, ref: local ? span(local.path, local.declaration) : null };
}
