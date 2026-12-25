import { dirname, posix } from "node:path";
import { nodeHttpRoutes } from "./node-http.mjs";
import { argumentsOf, closing, namedArgument } from "./lexical.mjs";
import { anonymousRouter, assignedName, chainAt, declared, handlerAt, literal, methodNamed, parameterRouter, returnRouter, scopeLine, span, variableRouter } from "./engine.mjs";

/** Express, Koa, Fastify, Hono, Elysia and NestJS route syntax, with
 * `app.use(prefix, router)` mounts followed through CommonJS and ES imports. */

const factories = new Set(["express", "Router", "KoaRouter", "Hono", "Elysia", "fastify", "Fastify", "OpenAPIHono"]);
const routeMethods = new Set(["get", "post", "put", "patch", "delete", "del", "head", "options", "all"]);
const passthrough = new Set(["routes", "allowedMethods", "middleware", "use", "get", "post", "put", "patch", "delete", "del", "head", "options", "all", "route", "on", "register", "basePath", "prefix"]);
const clients = /^(?:axios|http|https|request|client|fetch|superagent|got|ky|\$|jQuery|cy|map|cache|params|headers|searchParams|url|location|store|redis|db|res|response|req|ctx|window|document|localStorage|sessionStorage|Object|Array|JSON|Promise|Math|Reflect|config|process|console)$/u;
const routerName = /^(?:app|router|server|api|routes?|r|fastify|instance|[a-z]\w*(?:Router|App|Routes|Api|Server))$/u;
const extensions = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
/** A binding known not to hold a router. */
const notRouter = "!not-a-router";

export function javascriptRoutes(source, context) {
  nodeHttpRoutes(source, context);
  const state = jsState(context);
  const tokens = source.tokens;
  const arrows = arrowFunctions(source, state);
  for (const arrow of arrows) arrow.params.forEach((name, position) => context.scope(source, arrow.at, arrow.end, name, `${source.path}@${arrow.at}:param${position}`));
  nestRoutes(source, context, state);
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain) continue;
    const assigned = assignedName(tokens, index);
    const start = head(source, context, state, chain.links, tokens[index - 1]?.text === "new", assigned);
    let current = start?.router ?? null;
    let routePath = null;
    for (const link of chain.links.slice(start?.consumed ?? 1)) {
      if (!current) break;
      const router = current;
      if (link.open === null) { if (!passthrough.has(link.name)) current = null; continue; }
      const method = routeMethods.has(link.name) ? methodNamed(link.name) : null;
      if (method) {
        const first = literal(source, link.args[0]), second = literal(source, link.args[1]);
        const path = routePath !== null && (first === null || link.args.length === 1) ? routePath
          : first !== null && pathLike(first) ? first : first !== null && second !== null && pathLike(second) ? second : null;
        if (path === null) { if (!link.args.length) current = null; continue; }
        const handler = link.args.at(-1);
        context.later(() => context.declare(source, router, [method], prefixed(state, router, path), link.at, resolveHandler(source, context, state, handler), framework(source)));
        continue;
      }
      if (link.name === "route") {
        const path = literal(source, link.args[0]);
        if (path !== null && link.args.length === 1) { routePath = path; continue; }
        if (path !== null && link.args.length === 2) { const range = link.args[1]; context.later(() => { for (const child of routersIn(source, context, state, range)) context.mount(router, child, prefixed(state, router, path)); }); continue; }
        const object = link.args[0] && tokens[link.args[0][0]]?.text === "{" ? argumentsOf(tokens, link.args[0][0]) : null;
        if (object) {
          const url = literal(source, namedArgument(tokens, object, "url") ?? namedArgument(tokens, object, "path"));
          const methods = stringsIn(tokens, namedArgument(tokens, object, "method")).map(methodNamed).filter((value) => Boolean(value));
          const handler = namedArgument(tokens, object, "handler");
          if (url !== null && methods.length) context.later(() => context.declare(source, router, methods, prefixed(state, router, url), link.at, resolveHandler(source, context, state, handler), framework(source)));
        }
        continue;
      }
      if (link.name === "on" && link.args.length >= 3) {
        const methods = stringsIn(tokens, link.args[0]).map(methodNamed).filter((value) => Boolean(value));
        const path = literal(source, link.args[1]);
        const handler = link.args.at(-1);
        if (path !== null && methods.length) context.later(() => context.declare(source, router, methods, prefixed(state, router, path), link.at, resolveHandler(source, context, state, handler), framework(source)));
        continue;
      }
      if (link.name === "use") {
        const prefix = literal(source, link.args[0]);
        const ranges = link.args.slice(prefix === null ? 0 : 1);
        // A terminal handler (`app.use((req, res) => res.status(404)…)`) serves every path no route before it matched.
        const terminal = ranges.length === 1 ? notFoundHandler(source, state, ranges[0]) : false;
        if (terminal) { context.later(() => context.fallback(source, router, link.at, resolveHandler(source, context, state, ranges[0]), framework(source))); continue; }
        context.later(() => {
          const children = ranges.flatMap(range => routersIn(source, context, state, range));
          for (const child of children) context.mount(router, child, prefixed(state, router, prefix ?? ""));
          // `app.use("/files", proxy(...))`: somebody answers there, and what is not in the source
          if (!children.length && prefix) context.unknown(source, router, prefixed(state, router, prefix), link.at);
        });
        continue;
      }
      if (link.name === "register") {
        const options = link.args[1] && tokens[link.args[1][0]]?.text === "{" ? argumentsOf(tokens, link.args[1][0]) : [];
        const prefix = literal(source, namedArgument(tokens, options, "prefix")) ?? "";
        const plugin = link.args[0];
        context.later(() => { for (const child of pluginRouters(source, context, state, plugin)) context.mount(router, child, prefixed(state, router, prefix)); });
        continue;
      }
      if (link.name === "basePath" || link.name === "group" || link.name === "prefix") {
        const prefix = literal(source, link.args[0]);
        if (prefix === null) { current = null; continue; }
        const child = anonymousRouter(source.path, link.at);
        context.mount(router, child, prefix);
        const callback = link.args[1] ? arrows.find(arrow => arrow.at >= link.args[1][0] && arrow.at < link.args[1][1]) : undefined;
        if (callback?.params[0]) context.scope(source, callback.at, callback.end, callback.params[0], child);
        if (link.name !== "group") current = child;
        continue;
      }
      if ((link.name === "setNotFoundHandler" || link.name === "notFound") && link.args.length) {
        const handler = link.args.at(-1);
        context.later(() => context.fallback(source, router, link.at, resolveHandler(source, context, state, handler), framework(source)));
        continue;
      }
      if (link.name === "setGlobalPrefix") { const prefix = literal(source, link.args[0]); if (prefix !== null) state.globalPrefix = prefix; continue; }
      if (!passthrough.has(link.name)) current = null;
    }
    if (assigned && current) context.bind(source, index, assigned, current);
    // An HTTP client (`const api = axios.create()`) is no router, however it is named.
    else if (assigned && (clients.test(chain.links[0].name) || tokens[index - 1]?.text === "new" && !factories.has(chain.links[0].name))) context.bind(source, index, assigned, notRouter);
    else if (!current) callSiteMounts(source, context, state, chain.links);
  }
  returnedRouters(source, context, arrows);
}

export function finishJavascript(context) {
  const state = jsState(context);
  for (const router of state.nest) context.mount("nest:application", router, state.globalPrefix ?? "");
}

function jsState(context) {
  let state = context.state.get("javascript");
  if (!state) { state = { nest: [], globalPrefix: null, imports: new Map(), arrows: new Map(), prefixes: new Map() }; context.state.set("javascript", state); }
  return state;
}

function framework(source) {
  return /["']@nestjs\//u.test(source.content) ? "nestjs" : /["'](?:koa-router|@koa\/router)["']/u.test(source.content) ? "koa"
    : /["']fastify["']/u.test(source.content) ? "fastify" : /["']hono["']/u.test(source.content) ? "hono" : /["']elysia["']/u.test(source.content) ? "elysia" : "express";
}

function pathLike(value) {
  return value === "" || value.startsWith("/") || value === "*";
}

/** A router created with its own prefix (`new Router({ prefix })`) applies it to every route it declares. */
function prefixed(state, router, path) {
  const prefix = state.prefixes.get(router);
  return prefix ? `${prefix.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`.replace(/(.)\/+$/u, "$1") : path;
}

/** The router a chain starts with: a factory call, a bound or imported router, or a router-named receiver. */
function head(source, context, state, links, isNew, assigned) {
  const tokens = source.tokens;
  const [first, second] = links;
  if (!first) return null;
  const created = (at, consumed, options) => {
    const router = assigned ? variableRouter(source.path, scopeLine(source, at), assigned) : anonymousRouter(source.path, at);
    const object = options && tokens[options[0]]?.text === "{" ? argumentsOf(tokens, options[0]) : [];
    const prefix = literal(source, namedArgument(tokens, object, "prefix"));
    if (prefix) state.prefixes.set(router, prefix);
    return { router, consumed };
  };
  if (factories.has(first.name) && (first.open !== null || isNew)) return created(first.at, 1, first.args[0]);
  if (first.name === "express" && second?.name === "Router" && second.open !== null) return created(first.at, 2, second.args[0]);
  if (first.name === "require" && first.open !== null) {
    const module = literal(source, first.args[0]);
    if (module === "koa-router" || module === "@koa/router") return null;
    if (module === "express" && second?.name === "Router") return created(first.at, 2, second.args[0]);
    if (module === "express" && tokens[(first.close ?? 0) + 1]?.text === "(") return created(first.at, 1);
    return null;
  }
  if (first.open !== null) return null;
  const bound = context.lookup(source, first.at, first.name);
  if (bound === notRouter) return null;
  if (bound) return { router: bound, consumed: 1 };
  if (clients.test(first.name)) return null;
  const imported = importsOf(source, context, state).get(first.name);
  if (imported) {
    // A router imported from another file: declare on a proxy mounted under it once every file is bound.
    const proxy = `${source.path}#import:${first.name}`;
    context.later(() => { for (const router of exportedRouters(context, state, imported).routers) context.mount(router, proxy, ""); });
    return { router: proxy, consumed: 1 };
  }
  return routerName.test(first.name) ? { router: variableRouter(source.path, scopeLine(source, first.at), first.name), consumed: 1 } : null;
}

/** The routers an argument denotes: a router variable, an import, `require(...)`, `router.routes()`, or a call returning one. */
function routersIn(source, context, state, range) {
  const tokens = source.tokens;
  if (tokens[range[0]]?.text === "[") return argumentsOf(tokens, range[0]).flatMap(item => routersIn(source, context, state, item));
  const chain = chainAt(tokens, range[0]);
  // `require("./routes")()`: what the module gives is called, and what that returns is mounted
  if (chain?.links.length === 1 && chain.links[0].name === "require" && tokens[chain.end]?.text === "(" && closing(tokens, chain.end) + 1 === range[1]) {
    const module = literal(source, chain.links[0].args[0]), target = module ? resolveModule(context, source.path, module) : null;
    return target ? returned(source, context, state, exportedRouters(context, state, { module: target, name: "default" }).returns, argumentsOf(tokens, chain.end)) : [];
  }
  if (!chain || chain.end !== range[1]) return [];
  const [first, ...rest] = chain.links;
  if (!first || rest.some(link => !passthrough.has(link.name))) return [];
  if (first.name === "require" && first.open !== null) {
    const module = literal(source, first.args[0]);
    const target = module ? resolveModule(context, source.path, module) : null;
    return target ? exportedRouters(context, state, { module: target, name: "default" }).routers : [];
  }
  if (first.open === null) {
    const bound = context.lookup(source, first.at, first.name);
    if (bound === notRouter) return [];
    if (bound) return [bound];
  }
  const imported = importsOf(source, context, state).get(first.name);
  if (imported) {
    const exported = exportedRouters(context, state, imported);
    return first.open !== null ? returned(source, context, state, exported.returns, first.args) : exported.routers;
  }
  const local = declared(source, first.name);
  if (local && first.open !== null) return returned(source, context, state, [returnRouter(source.path, local)], first.args);
  const arrow = arrowFunctions(source, state).find(item => item.name === first.name);
  if (arrow && first.open !== null) return returned(source, context, state, [`${source.path}@${arrow.at}:return`], first.args);
  return [];
}
/** What a call returns; where that is what was handed to it (`routes(router)` with `return router`), it is that router. */
function returned(source, context, state, returns, args) {
  return returns.flatMap(id => {
    const own = id.replace(/return$/u, "param"), same = context.mounts.filter(item => item.parent === id && item.child.startsWith(own)).flatMap(item => { const range = args[Number(item.child.slice(own.length))]; return range ? routersIn(source, context, state, range) : []; });
    return same.length ? same : [id];
  });
}

/** A plugin's router: an inline function's first parameter, or a local or imported plugin's. */
function pluginRouters(source, context, state, range) {
  if (!range) return [];
  const arrow = arrowFunctions(source, state).find(item => item.at >= range[0] && item.at < range[1]);
  if (arrow) return [`${source.path}@${arrow.at}:param0`];
  const name = source.tokens[range[0]];
  if (!name || name.kind !== "id") return [];
  const local = declared(source, name.text);
  if (local) return [parameterRouter(source.path, local, 0)];
  const named = arrowFunctions(source, state).find(item => item.name === name.text);
  if (named) return [`${source.path}@${named.at}:param0`];
  const imported = importsOf(source, context, state).get(name.text);
  return imported ? exportedRouters(context, state, imported).parameters : [];
}

/** `routes(app)`, `require("./routes")(app)`: a function given a router registers routes on its parameter. */
function callSiteMounts(source, context, state, links) {
  const call = links[0];
  if (links.length !== 1 || call.open === null) return;
  const tokens = source.tokens;
  let args = call.args;
  let target;
  if (call.name === "require" && tokens[(call.close ?? 0) + 1]?.text === "(") {
    const module = literal(source, call.args[0]);
    const resolved = module ? resolveModule(context, source.path, module) : null;
    if (!resolved) return;
    target = () => exportedRouters(context, state, { module: resolved, name: "default" }).parameters;
    args = argumentsOf(tokens, (call.close ?? 0) + 1);
  } else {
    const local = declared(source, call.name);
    const arrow = arrowFunctions(source, state).find(item => item.name === call.name);
    const imported = importsOf(source, context, state).get(call.name);
    if (!local && !arrow && !imported) return;
    target = () => local ? [parameterRouter(source.path, local, 0)] : arrow ? [`${source.path}@${arrow.at}:param0`] : exportedRouters(context, state, imported).parameters;
  }
  for (const [position, range] of args.entries()) {
    const name = tokens[range[0]];
    if (!name || name.kind !== "id" || range[1] - range[0] !== 1) continue;
    const router = context.lookup(source, range[0], name.text) ?? (routerName.test(name.text) ? variableRouter(source.path, scopeLine(source, range[0]), name.text) : null);
    if (!router || router === notRouter) continue;
    context.later(() => { for (const parameter of target()) context.mount(router, parameter.replace(/param0$/u, `param${position}`), ""); });
  }
}

/** `return router` makes a function's result a router that callers can mount. */
function returnedRouters(source, context, arrows) {
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "return" || tokens[index + 1]?.kind !== "id" || ![";", "}"].includes(tokens[index + 2]?.text ?? "")) continue;
    const router = context.lookup(source, index + 1, tokens[index + 1].text);
    if (!router || router === notRouter) continue;
    const owner = source.declarations.filter(item => item.start <= index && index <= item.end).sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
    const arrow = arrows.filter(item => item.at <= index && index <= item.end).sort((left, right) => (left.end - left.at) - (right.end - right.at))[0];
    // `module.exports = function () {...}` is found as both, and asked for as either
    const same = arrow && owner && arrow.end === owner.end;
    if (arrow && (!owner || arrow.at > owner.start || same)) context.mount(`${source.path}@${arrow.at}:return`, router, "");
    if (owner && (!arrow || arrow.at <= owner.start || same)) context.mount(returnRouter(source.path, owner), router, "");
  }
}

function nestRoutes(source, context, state) {
  if (!/["']@nestjs\//u.test(source.content)) return;
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "@" || tokens[index + 1]?.text !== "Controller" || tokens[index + 2]?.text !== "(") continue;
    const args = argumentsOf(tokens, index + 2);
    const object = args[0] && tokens[args[0][0]]?.text === "{" ? argumentsOf(tokens, args[0][0]) : null;
    const prefixes = object ? stringsIn(tokens, namedArgument(tokens, object, "path")) : stringsIn(tokens, args[0]);
    let at = closing(tokens, index + 2) + 1;
    while (at < tokens.length && tokens[at].text !== "class") at += 1;
    const className = tokens[at + 1]?.text;
    let open = at; while (open < tokens.length && tokens[open].text !== "{") open += 1;
    const end = closing(tokens, open);
    if (!className || end < 0) continue;
    const router = `${source.path}#nest:${className}`;
    state.nest.push(`${router}:class`);
    for (const prefix of prefixes.length ? prefixes : [""]) context.mount(`${router}:class`, router, prefix);
    for (let member = open; member < end; member += 1) {
      if (tokens[member].text !== "@" || tokens[member + 2]?.text !== "(") continue;
      const decorator = tokens[member + 1].text;
      const method = ["Get", "Post", "Put", "Patch", "Delete", "Head", "Options", "All"].includes(decorator) ? methodNamed(decorator) : null;
      if (!method) continue;
      const paths = stringsIn(tokens, argumentsOf(tokens, member + 2)[0]);
      let name = closing(tokens, member + 2) + 1;
      while (tokens[name]?.text === "@") name = tokens[name + 2]?.text === "(" ? closing(tokens, name + 2) + 1 : name + 2;
      while (tokens[name]?.kind === "id" && ["async", "public", "private", "protected", "static"].includes(tokens[name].text)) name += 1;
      const declaration = source.declarations.find(item => item.start === name);
      for (const path of paths.length ? paths : [""]) context.declare(source, router, [method], path, member + 1,
        { symbol: tokens[name]?.kind === "id" ? `${className}.${tokens[name].text}` : null, ref: declaration ? span(source.path, declaration) : null }, "nestjs");
    }
    index = end;
  }
}

/** A middleware that ends every request it gets: two parameters (`(req, res)`, no `next`), or three whose body answers
 * 404 and passes on only an error (`next(httpError(404))`), never `next()`. */
function notFoundHandler(source, state, range) {
  const tokens = source.tokens;
  const arrows = arrowFunctions(source, state);
  const inline = arrows.find(item => item.at === range[0] || item.at === range[0] + 1 && tokens[range[0]]?.text === "async");
  const named = !inline && range[1] - range[0] === 1 && tokens[range[0]]?.kind === "id" ? tokens[range[0]].text : null;
  const declaration = named ? declared(source, named) : null;
  const arrow = inline ?? (named ? arrows.find(item => item.name === named) : undefined);
  const params = arrow?.params ?? declaration?.params ?? null;
  if (!params) return false;
  const from = arrow ? arrow.at : declaration.start, to = arrow ? arrow.end : declaration.end;
  const body = tokens.slice(from, to + 1);
  const continues = body.some((token, index) => token.text === params[2] && body[index + 1]?.text === "(" && body[index + 2]?.text === ")");
  return params.length === 2 || params.length === 3 && !continues && body.some(token => token.text === "404" || token.kind === "str" && /not.?found/iu.test(token.value));
}

function stringsIn(tokens, range) {
  if (!range) return [];
  return tokens.slice(range[0], range[1]).filter(token => token.kind === "str" && !token.dynamic).map(token => token.value);
}

/** Arrow functions and function expressions with their parameters, and the name they are assigned to. */
function arrowFunctions(source, state) {
  const known = state.arrows.get(source.path);
  if (known) return known;
  const tokens = source.tokens;
  const found = [];
  const names = (open) => argumentsOf(tokens, open).map(([from]) => tokens[from]?.kind === "id" ? tokens[from].text : "").filter(Boolean);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    let params = null, arrow = -1;
    if (token.text === "(" && tokens[index - 1]?.kind !== "id") {
      const close = closing(tokens, index);
      let at = close + 1;
      if (tokens[at]?.text === ":") { while (at < tokens.length && at - close < 24 && !["=>", "{", ";"].includes(tokens[at].text)) at += 1; }
      if (close > 0 && tokens[at]?.text === "=>") { params = names(index); arrow = at; }
    } else if (token.kind === "id" && tokens[index + 1]?.text === "=>" && tokens[index - 1]?.text !== ".") { params = [token.text]; arrow = index + 1; }
    else if (token.text === "function" && (tokens[index + 1]?.text === "(" || tokens[index + 2]?.text === "(")) {
      const open = tokens[index + 1]?.text === "(" ? index + 1 : index + 2;
      params = names(open); arrow = closing(tokens, open);
    }
    if (!params || arrow < 0) continue;
    const start = tokens[index - 1]?.text === "async" ? index - 1 : index;
    let end;
    const body = tokens[arrow + 1]?.text === "{" ? arrow + 1 : -1;
    if (body >= 0) end = closing(tokens, body);
    else {
      let depth = 0;
      for (end = arrow + 1; end < tokens.length; end += 1) {
        const text = tokens[end].text;
        if ("([{".includes(text)) depth += 1;
        else if (")]}".includes(text)) { if (depth === 0) break; depth -= 1; }
        else if ((text === "," || text === ";") && depth === 0) break;
      }
      end -= 1;
    }
    if (end < 0) continue;
    const name = assignedName(tokens, start) ?? (tokens[start - 1]?.text === ":" && tokens[start - 2]?.kind === "id" ? tokens[start - 2].text : null);
    found.push({ at: start, end: Math.min(end, tokens.length - 1), params, name });
  }
  state.arrows.set(source.path, found);
  return found;
}

function importsOf(source, context, state) {
  const known = state.imports.get(source.path);
  if (known) return known;
  const tokens = source.tokens;
  const result = new Map();
  const add = (name, module, exported) => { const path = resolveModule(context, source.path, module); if (path) result.set(name, { module: path, name: exported }); };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.text === "require" && tokens[index + 1]?.text === "(" && tokens[index + 2]?.kind === "str" && tokens[index + 3]?.text === ")") {
      if (tokens[index - 1]?.text !== "=") continue;
      const module = tokens[index + 2].value;
      const member = tokens[index + 4]?.text === "." && tokens[index + 5]?.kind === "id" ? tokens[index + 5].text : null;
      const name = tokens[index - 2];
      if (name?.kind === "id") add(name.text, module, member ?? "default");
      else if (name?.text === "}") {
        let open = index - 2; while (open > 0 && tokens[open].text !== "{") open -= 1;
        for (const [from, to] of argumentsOf(tokens, open)) {
          const ids = tokens.slice(from, to).filter(item => item.kind === "id");
          if (ids[0]) add(ids.at(-1).text, module, ids[0].text);
        }
      }
      continue;
    }
    if (token.text !== "import" || tokens[index - 1]?.text === "." || tokens[index + 1]?.text === "type" || tokens[index + 1]?.text === "(") continue;
    let end = index + 1;
    while (end < tokens.length && tokens[end].text !== "from" && tokens[end].kind !== "str" && end - index < 400) end += 1;
    const module = tokens[end]?.text === "from" ? tokens[end + 1]?.value : undefined;
    if (!module) continue;
    for (let at = index + 1; at < end; at += 1) {
      const item = tokens[at];
      if (item.kind === "id" && item.text !== "as" && (tokens[at + 1]?.text === "," || tokens[at + 1]?.text === "from") && tokens[at - 1]?.text !== "as") add(item.text, module, "default");
      if (item.text === "*" && tokens[at + 1]?.text === "as" && tokens[at + 2]) add(tokens[at + 2].text, module, "*");
      if (item.text === "{") {
        for (const [from, to] of argumentsOf(tokens, at)) {
          const ids = tokens.slice(from, to).filter(value => value.kind === "id" && value.text !== "as" && value.text !== "type");
          if (ids[0]) add(ids.at(-1).text, module, ids[0].text);
        }
        at = closing(tokens, at);
      }
    }
  }
  state.imports.set(source.path, result);
  return result;
}

export function resolveModule(context, from, module) {
  if (!module.startsWith(".") && !module.startsWith("@/") && !module.startsWith("~/") && !module.startsWith("src/")) return null;
  const base = module.startsWith(".") ? posix.normalize(posix.join(dirname(from), module)) : module.replace(/^[@~]\//u, "");
  const stem = base.replace(/\.(?:js|mjs|cjs|jsx)$/u, "");
  const candidates = [base, ...extensions.map(item => `${stem}${item}`), ...extensions.map(item => `${base}/index${item}`)];
  for (const candidate of candidates) if (context.sources.has(candidate)) return candidate;
  if (!module.startsWith(".")) {
    const suffix = [...context.sources.keys()].filter(path => candidates.some(candidate => path.endsWith(`/${candidate}`)));
    if (suffix.length === 1) return suffix[0];
  }
  return null;
}

/** What an import denotes once every file is bound: the routers it exports, the routers its functions are given, and the routers they return. */
function exportedRouters(context, state, imported) {
  const target = context.sources.get(imported.module);
  if (!target) return { routers: [], parameters: [], returns: [] };
  const tokens = target.tokens;
  const arrows = arrowFunctions(target, state);
  const local = (name) => {
    const declaration = declared(target, name);
    const arrow = arrows.find(item => item.name === name);
    const bound = context.exported(target.path, name);
    return {
      routers: bound ? [bound] : [],
      parameters: declaration ? [parameterRouter(target.path, declaration, 0)] : arrow ? [`${target.path}@${arrow.at}:param0`] : [],
      returns: declaration ? [returnRouter(target.path, declaration)] : arrow ? [`${target.path}@${arrow.at}:return`] : [],
    };
  };
  const inline = (value) => {
    const arrow = arrows.find(item => item.at === value);
    if (arrow) return { routers: [], parameters: [`${target.path}@${arrow.at}:param0`], returns: [`${target.path}@${arrow.at}:return`] };
    if (tokens[value]?.text === "function" && tokens[value + 1]?.kind === "id") return local(tokens[value + 1].text);
    if (tokens[value]?.kind === "id" && !["function", "class", "async"].includes(tokens[value].text)) return local(tokens[value].text);
    return null;
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const commonDefault = token.text === "module" && tokens[index + 1]?.text === "." && tokens[index + 2]?.text === "exports" && tokens[index + 3]?.text === "=";
    const esDefault = token.text === "export" && tokens[index + 1]?.text === "default";
    if (imported.name === "default" && (commonDefault || esDefault)) {
      const found = inline(index + (commonDefault ? 4 : 2));
      if (found) return found;
    }
    if (imported.name === "default" || imported.name === "*") continue;
    const assignment = token.text === "exports" && tokens[index + 1]?.text === "." && tokens[index + 2]?.text === imported.name && tokens[index + 3]?.text === "=";
    if (assignment) { const found = inline(index + 4); if (found) return found; }
    if (token.text === "export" && ["const", "let", "var", "function", "class"].includes(tokens[index + 1]?.text ?? "") && tokens[index + 2]?.text === imported.name) return local(imported.name);
    if (token.text === "export" && tokens[index + 1]?.text === "async" && tokens[index + 3]?.text === imported.name) return local(imported.name);
    if (token.text === "export" && tokens[index + 1]?.text === "{") {
      for (const [from, to] of argumentsOf(tokens, index + 1)) {
        const ids = tokens.slice(from, to).filter(item => item.kind === "id" && item.text !== "as");
        if (ids.at(-1)?.text === imported.name) return local(ids[0].text);
      }
    }
    if (commonDefault && tokens[index + 4]?.text === "{") {
      for (const [from, to] of argumentsOf(tokens, index + 4)) {
        const ids = tokens.slice(from, to).filter(item => item.kind === "id");
        if (ids[0]?.text === imported.name) return local(ids.at(-1).text);
      }
    }
  }
  return { routers: [], parameters: [], returns: [] };
}

/** An inline handler's span, or a named one's declaration in this file or the module it is imported from. */
function resolveHandler(source, context, state, range) {
  const found = handlerAt(source, range);
  if (found.inline || !found.symbol) return found;
  const parts = found.symbol.split(".");
  const name = parts.at(-1);
  const owner = parts.length > 1 ? parts.at(-2) : null;
  const find = (target) => {
    const declaration = (owner && /^[A-Z]/u.test(owner) ? declared(target, name, owner) : null) ?? declared(target, name);
    if (declaration) return span(target.path, declaration);
    const arrow = arrowFunctions(target, state).find(item => item.name === name);
    return arrow ? `${target.path}:${target.tokens[arrow.at].line}-${target.tokens[arrow.end].line}` : null;
  };
  const local = find(source);
  if (local) return { symbol: found.symbol, ref: local };
  const imported = importsOf(source, context, state).get(parts[0]);
  const target = imported ? context.sources.get(imported.module) : undefined;
  return { symbol: found.symbol, ref: target ? find(target) : null };
}
