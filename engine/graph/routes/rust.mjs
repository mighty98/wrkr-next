import { dirname, posix } from "node:path";
import { argumentsOf, closing, literalsOf, namedArgument } from "./lexical.mjs";
import { anonymousRouter, assignedName, chainAt, handlerAt, literal, methodNamed, parameterRouter, returnRouter, scopeLine, span, variableRouter } from "./engine.mjs";

/** axum (`Router::new().route(path, get(h))`, `nest`, `merge`), actix-web
 * (`#[get]` handlers, `App::new().service(...)`, `web::scope`, `web::resource`,
 * `configure`) and Rocket (`#[get]` handlers mounted with `routes![...]`). */

const methodRouters = new Set(["get", "post", "put", "patch", "delete", "head", "options", "any", "trace"]);
const passthrough = new Set(["layer", "route_layer", "with_state", "nest_service", "route_service", "wrap", "wrap_fn", "app_data", "data", "guard", "name", "into_make_service", "manage", "attach", "register", "into", "clone"]);
const fallbacks = new Set(["fallback", "fallback_service", "default_service"]);

export function rustRoutes(source, context) {
  const state = rustState(context);
  const tokens = source.tokens;
  attributeRoutes(source, context);
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain) continue;
    const assigned = assignedName(tokens, index);
    const router = walk(source, context, state, chain.links, assigned);
    if (!router) continue;
    if (assigned) context.bind(source, index, assigned, router);
    // A function's tail expression or `return` value is the router its callers mount.
    const owner = source.declarations.filter(item => item.bodyStart < index && index <= item.end).sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
    const tail = owner && (chain.end === owner.end || tokens[index - 1]?.text === "return" || tokens[index - 2]?.text === "Ok" && tokens[index - 1]?.text === "(" && tokens[chain.end]?.text === ")" && tokens[chain.end + 1]?.text !== ";" && (chain.end + 1 === owner.end || tokens[chain.end + 1]?.text === "}"));
    if (owner && tail) context.mount(returnRouter(source.path, owner), router, "");
  }
}

function rustState(context) {
  let state = context.state.get("rust");
  if (!state) { state = { prefixes: new Map() }; context.state.set("rust", state); }
  return state;
}

function prefixed(state, router, path) {
  const prefix = state.prefixes.get(router);
  return prefix ? `${prefix.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`.replace(/(.)\/$/u, "$1") : path;
}

function walk(source, context, state, links, assigned) {
  const names = links.map(link => link.name);
  let current = null;
  let rest = links;
  const created = (at) => assigned ? variableRouter(source.path, scopeLine(source, at), assigned) : anonymousRouter(source.path, at);
  if ((names[0] === "Router" || names[0] === "App" || names[0] === "Scope") && links[1]?.name === "new" && links[1].open !== null) { current = created(links[0].at); rest = links.slice(2); }
  else if (names[0] === "rocket" && (links[1]?.name === "build" || links[1]?.name === "ignite") && links[1].open !== null) { current = created(links[0].at); rest = links.slice(2); }
  else {
    const scopeAt = names.findIndex((name, index) => (name === "scope" || name === "resource") && links[index].open !== null && (index === 0 || names[index - 1] === "web"));
    if (scopeAt >= 0 && scopeAt <= 1) {
      const link = links[scopeAt];
      const path = literal(source, link.args[0]);
      if (path === null) return null;
      current = created(link.at);
      state.prefixes.set(current, path);
      rest = links.slice(scopeAt + 1);
    } else if (links[0].open === null && links.length >= 1) {
      current = context.lookup(source, links[0].at, links[0].name);
      rest = links.slice(1);
      if (!current) return null;
    } else return null;
  }
  for (const link of rest) {
    if (!current) return null;
    const router = current;
    if (link.open === null) return null;
    if (link.name === "route" && link.args.length === 2) {
      const path = literal(source, link.args[0]);
      if (path === null) return null;
      for (const item of methodChain(source, link.args[1])) context.declare(source, router, [item.method], prefixed(state, router, path), link.at, resolveHandler(source, context, item.handler), "axum", true);
      continue;
    }
    if (link.name === "route" && link.args.length === 1) {
      // actix: `web::resource("/x").route(web::get().to(h))`.
      for (const item of methodChain(source, link.args[0])) context.declare(source, router, [item.method], prefixed(state, router, ""), link.at, resolveHandler(source, context, item.handler), "actix-web", true);
      continue;
    }
    if (link.name === "to" && link.args.length === 1) { context.declare(source, router, ["ANY"], prefixed(state, router, ""), link.at, resolveHandler(source, context, link.args[0]), "actix-web", true); continue; }
    if (link.name === "nest" || link.name === "merge" || link.name === "mount") {
      const prefix = link.name === "merge" ? "" : literal(source, link.args[0]);
      if (prefix === null) return null;
      const range = link.name === "merge" ? link.args[0] : link.args[1];
      if (range) for (const child of routersIn(source, context, state, range, link.name === "mount")) context.mount(router, child, prefixed(state, router, prefix));
      continue;
    }
    if (link.name === "service") {
      for (const child of routersIn(source, context, state, link.args[0], false)) context.mount(router, child, prefixed(state, router, ""));
      continue;
    }
    if (link.name === "configure" && link.args[0]) {
      const target = functionNamed(source, context, link.args[0]);
      if (target) context.mount(router, parameterRouter(target.path, target.declaration, 0), prefixed(state, router, ""));
      continue;
    }
    if (fallbacks.has(link.name)) {
      if (link.args[0]) context.fallback(source, router, link.at, resolveHandler(source, context, link.args[0]), link.name === "default_service" ? "actix-web" : "axum");
      continue;
    }
    if (passthrough.has(link.name)) continue;
    return null;
  }
  return current;
}

/** `get(h).post(h2)`, `axum::routing::get(h)`, `web::get().to(h)`: each method with its handler. */
function methodChain(source, range) {
  const chain = chainAt(source.tokens, range[0]);
  if (!chain) return [];
  const found = [];
  const links = chain.links;
  for (const [index, link] of links.entries()) {
    if (!methodRouters.has(link.name) || link.open === null) continue;
    const method = link.name === "any" ? "ANY" : methodNamed(link.name);
    if (!method) continue;
    const to = links[index + 1]?.name === "to" ? links[index + 1].args[0] : link.args[0];
    found.push({ method, handler: to });
  }
  return found;
}

/** The routers an argument denotes: a router variable, an inline router, a function returning one, an attribute handler, or `routes![...]`. */
function routersIn(source, context, state, range, rocket) {
  const tokens = source.tokens;
  const chain = chainAt(tokens, range[0]);
  if (!chain) return [];
  const last = chain.links.at(-1);
  if (last.name === "routes" && tokens[last.at + 1]?.text === "!" && last.open !== null) {
    return argumentsOf(tokens, last.open).flatMap(item => {
      const target = functionNamed(source, context, item);
      return target ? [`${target.path}#handler:${target.declaration.name}`] : [];
    });
  }
  const router = walk(source, context, state, chain.links, null);
  if (router) return [router];
  if (last.open !== null) {
    const target = functionNamed(source, context, [range[0], last.at + 1]);
    return target ? [returnRouter(target.path, target.declaration)] : [];
  }
  if (!rocket) {
    const target = functionNamed(source, context, range);
    if (target) return [`${target.path}#handler:${target.declaration.name}`];
  }
  return [];
}

/** `#[get("/x")] async fn h()` and `#[route("/x", method = "GET")]`: one router per handler, mounted by `service`/`routes!`. */
function attributeRoutes(source, context) {
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "#" || tokens[index + 1]?.text !== "[") continue;
    const name = tokens[index + 2]?.text ?? "";
    // Rocket's `#[catch(404)]` and `#[catch(default)]`: the catcher serves every unmatched path.
    if (name === "catch" && tokens[index + 3]?.text === "(" && ["404", "default"].includes(tokens[index + 4]?.text ?? "")) {
      const declaration = source.declarations.find(item => item.start > index && item.start - closing(tokens, index + 1) < 64);
      if (declaration) context.fallback(source, "rocket:catchers", index + 2, { symbol: declaration.name, ref: span(source.path, declaration) }, "rocket");
      continue;
    }
    const methods = methodRouters.has(name) && name !== "any" && name !== "trace" ? [methodNamed(name)] : [];
    if (name === "route" && tokens[index + 3]?.text === "(") {
      const args = argumentsOf(tokens, index + 3);
      for (const range of args) if (tokens[range[0]]?.text === "method") methods.push(...literalsOf(tokens, [range[0] + 2, range[1]]).map(methodNamed).filter((value) => Boolean(value)));
      if (!methods.length && namedArgument(tokens, args, "method") === undefined) methods.push("ANY");
    }
    if (!methods.length || tokens[index + 3]?.text !== "(") continue;
    const path = literal(source, argumentsOf(tokens, index + 3)[0]);
    const close = closing(tokens, index + 1);
    const declaration = source.declarations.find(item => item.start > close && item.start - close < 64);
    if (path === null || !declaration) continue;
    context.declare(source, `${source.path}#handler:${declaration.name}`, methods, path, index + 2, { symbol: declaration.name, ref: span(source.path, declaration) }, /rocket::/u.test(source.content) ? "rocket" : "actix-web", true);
  }
}

/** A function a path names (`handler`, `auth::router`, `crate::routes::index`) through `use` aliases and module files. */
function functionNamed(source, context, range) {
  const segments = source.tokens.slice(range[0], range[1]).filter(token => token.kind === "id").map(token => token.text);
  if (!segments.length) return null;
  const name = segments.at(-1);
  const modules = segments.slice(0, -1);
  if (!modules.length) {
    const local = source.declarations.find(item => item.name === name && item.owner === null);
    if (local) return { path: source.path, declaration: local };
    const imported = useAlias(source, name);
    if (imported) return resolvePath(source, context, imported);
    return null;
  }
  const alias = useAlias(source, modules[0]);
  const path = alias ? [...alias, ...modules.slice(1), name] : [...modules, name];
  return resolvePath(source, context, path);
}

/** `use crate::features::auth::routes as auth;` binds `auth` to that module path. */
function useAlias(source, name) {
  for (const match of source.content.matchAll(/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([\w:]+)(?:\s+as\s+(\w+))?\s*;/gmu)) {
    const path = match[1].split("::");
    if ((match[2] ?? path.at(-1)) === name) return path;
  }
  for (const match of source.content.matchAll(/^\s*(?:pub\s+)?use\s+([\w:]+)::\{([^}]*)\}\s*;/gmu)) {
    for (const item of match[2].split(",").map(value => value.trim())) {
      const [path, alias] = item.split(/\s+as\s+/u);
      if (!path) continue;
      const parts = path.split("::");
      if ((alias ?? parts.at(-1)) === name) return [...match[1].split("::"), ...parts.filter(part => part !== "self")];
    }
  }
  return null;
}

function resolvePath(source, context, path) {
  const name = path.at(-1);
  const crate = crateRoot(source.path);
  let base;
  let rest = path.slice(0, -1);
  if (rest[0] === "crate") { base = [crate]; rest = rest.slice(1); }
  else if (rest[0] === "super" || rest[0] === "self") {
    base = [moduleDirectory(source.path)];
    while (rest[0] === "super") { base = [dirname(base[0])]; rest = rest.slice(1); }
    if (rest[0] === "self") rest = rest.slice(1);
  } else base = [moduleDirectory(source.path), crate];
  for (const root of base) {
    const directory = posix.join(root, ...rest);
    for (const file of rest.length ? [`${directory}.rs`, `${directory}/mod.rs`] : [source.path]) {
      const target = context.sources.get(file);
      if (!target) continue;
      const declaration = target.declarations.find(item => item.name === name && item.owner === null);
      if (declaration) return { path: target.path, declaration };
      const reexport = useAlias(target, name);
      if (reexport && reexport.join("::") !== path.join("::")) {
        const found = resolvePath(target, context, reexport);
        if (found) return found;
      }
      // `pub use admin::*;` re-exports every public item of a child module.
      for (const glob of target.content.matchAll(/^\s*pub\s+use\s+([\w:]+)::\*\s*;/gmu)) {
        const found = resolvePath(target, context, [...glob[1].split("::"), name]);
        if (found) return found;
      }
    }
  }
  return null;
}

function crateRoot(path) {
  const index = path.lastIndexOf("src/");
  return index >= 0 ? path.slice(0, index + 3) : dirname(path);
}

/** The directory of a file's child modules: `src/a/mod.rs` and `src/a.rs` both own `src/a/`. */
function moduleDirectory(path) {
  if (/(?:^|\/)(?:mod|lib|main)\.rs$/u.test(path)) return dirname(path);
  return path.replace(/\.rs$/u, "");
}

function resolveHandler(source, context, range) {
  const found = handlerAt(source, range);
  if (found.inline || !found.symbol || !range) return found;
  const target = functionNamed(source, context, range);
  return { symbol: found.symbol, ref: target ? span(target.path, target.declaration) : null };
}
