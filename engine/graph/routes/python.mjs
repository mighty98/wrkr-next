import { dirname, posix } from "node:path";
import { argumentsOf, closing, literalsOf, namedArgument } from "./lexical.mjs";
import { assignedName, chainAt, declared, literal, methodNamed, scopeLine, span, variableRouter } from "./engine.mjs";

/** FastAPI, Starlette, Flask (blueprints, Flask-RESTful resources, APIFairy-decorated views) and Django URLconfs with DRF routers. */

const decoratorMethods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
const fastapiFactories = new Set(["FastAPI", "APIRouter", "Starlette"]);
const flaskFactories = new Set(["Flask", "Blueprint", "Quart", "APIBlueprint", "Sanic"]);
const viewMethods = ["get", "post", "put", "patch", "delete", "head", "options"];

export function pythonRoutes(source, context) {
  const state = pyState(context);
  const tokens = source.tokens;
  if (/\burlpatterns\b/u.test(source.content)) djangoUrls(source, context, state);
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain) continue;
    const decorated = tokens[index - 1]?.text === "@";
    const first = chain.links[0];
    const assigned = assignedName(tokens, index);
    if (assigned && first.open !== null && (fastapiFactories.has(first.name) || flaskFactories.has(first.name) || first.name === "Api" || first.name === "Namespace")) {
      const router = variableRouter(source.path, scopeLine(source, index), assigned);
      const prefix = literal(source, namedArgument(tokens, first.args, first.name === "Blueprint" || first.name === "APIBlueprint" ? "url_prefix" : first.name === "Namespace" ? "path" : "prefix"));
      if (prefix) state.selfPrefix.set(router, { prefix, override: flaskFactories.has(first.name) });
      context.bind(source, index, assigned, router);
      if (first.name === "Api" && first.args[0] && literal(source, first.args[0]) === null) {
        // Flask-RESTful and RESTX: `Api(app)` registers its resources on that application.
        const parent = routerOf(source, context, state, first.args[0]);
        context.later(() => { const target = parent(); if (target) context.mount(target, router, ""); });
      }
      continue;
    }
    if (chain.links.length < 2) continue;
    const receiver = chain.links.slice(0, -1);
    const link = chain.links.at(-1);
    if (link.open === null) continue;
    const router = () => routerChain(source, context, state, receiver);
    // A decorator a function returns (`return app.route(path, methods=[m])`) or applies (`app.route("/x")(view)`): the
    // function a caller decorates, or the one applied, is its handler.
    const applied = tokens[chain.end]?.text === "(" && !decorated ? argumentsOf(tokens, chain.end) : null;
    if (!decorated && (tokens[index - 1]?.text === "return" || applied?.length === 1) && (decoratorMethods.has(link.name) || link.name === "route" || link.name === "api_route")) {
      // Only a request path: `return response.get("body")` reads a mapping.
      const path = literal(source, link.args[0]);
      if (path === null || !path.startsWith("/")) continue;
      const method = decoratorMethods.has(link.name) ? methodNamed(link.name) : null;
      const methods = method ? [method] : explicitMethods(source, link.args) ?? ["GET"];
      const strict = Boolean(method || link.name === "api_route") && frameworkOf(source) !== "flask";
      const view = applied?.[0];
      context.later(() => { const target = router(); if (target) context.declare(source, target, methods, prefixedPath(state, target, path), link.at, view ? viewHandler(source, context, state, view) : { symbol: null, ref: null }, frameworkOf(source), strict); });
      continue;
    }
    // A not-found handler: `@app.errorhandler(404)`, `@app.exception_handler(StarletteHTTPException)`, `app.register_error_handler(404, f)`.
    if (notFoundRegistrations.has(link.name) && link.args[0] && notFoundArgument(source, link.args[0])) {
      const view = decorated ? null : link.args[1];
      const declaration = decorated ? decoratedFunction(source, chain.end) : null;
      // A blueprint's `app_errorhandler` serves the whole application, beneath no prefix.
      const whole = link.name === "app_errorhandler" ? () => "flask:application-errors" : router;
      context.later(() => { const target = whole(); if (target) context.fallback(source, target, link.at, view ? viewHandler(source, context, state, view) : handlerOf(source, declaration), frameworkOf(source)); });
      continue;
    }
    if (decorated) {
      const method = decoratorMethods.has(link.name) ? methodNamed(link.name) : null;
      if (!method && link.name !== "api_route" && link.name !== "route") continue;
      const path = literal(source, link.args[0]);
      if (path === null) continue;
      const declaration = decoratedFunction(source, chain.end);
      if (link.name === "route" && !declaration) {
        // `@ns.route("/x")` on a class: one route per HTTP method the resource defines.
        const resource = decoratedClass(source, chain.end);
        if (resource) context.later(() => { const target = router(); if (target) for (const view of resourceMethods(source, resource)) context.declare(source, target, [view.method], prefixedPath(state, target, path), link.at, { symbol: `${resource}.${view.declaration.name}`, ref: span(source.path, view.declaration) }, "flask"); });
        continue;
      }
      const methods = method ? [method] : explicitMethods(source, link.args) ?? ["GET"];
      const strict = Boolean(method || link.name === "api_route") && frameworkOf(source) !== "flask";
      context.later(() => { const target = router(); if (target) context.declare(source, target, methods, prefixedPath(state, target, path), link.at, handlerOf(source, declaration), frameworkOf(source), strict); });
      continue;
    }
    if (link.name === "include_router" || link.name === "register_blueprint" || link.name === "mount" || link.name === "register_api") {
      const mounted = link.name === "mount" ? link.args[1] : link.args[0];
      const prefix = link.name === "mount" ? literal(source, link.args[0]) : literal(source, namedArgument(tokens, link.args, link.name === "include_router" ? "prefix" : "url_prefix"));
      const child = mounted ? routerOf(source, context, state, mounted) : () => null;
      context.later(() => {
        const parent = router(), target = child();
        if (!parent || !target) return;
        const own = state.selfPrefix.get(target);
        context.mount(parent, target, own?.override ? prefix ?? own.prefix : prefix ?? "");
      });
      continue;
    }
    if (link.name === "add_url_rule" || link.name === "add_api_route" || link.name === "add_route") {
      const path = literal(source, link.args[0]);
      const view = namedArgument(tokens, link.args, "view_func") ?? namedArgument(tokens, link.args, "endpoint") ?? (link.name === "add_url_rule" ? link.args[2] : link.args[1]);
      if (path === null) continue;
      const methods = explicitMethods(source, link.args) ?? ["GET"];
      context.later(() => { const target = router(); if (target) context.declare(source, target, methods, prefixedPath(state, target, path), link.at, viewHandler(source, context, state, view), frameworkOf(source), link.name === "add_api_route"); });
      continue;
    }
    if (link.name === "add_namespace") {
      const child = link.args[0] ? routerOf(source, context, state, link.args[0]) : () => null;
      const prefix = literal(source, namedArgument(tokens, link.args, "path"));
      context.later(() => { const parent = router(), target = child(); if (parent && target) context.mount(parent, target, prefix ?? state.selfPrefix.get(target)?.prefix ?? ""); });
      continue;
    }
    if (link.name === "add_resource") {
      const paths = link.args.slice(1).map(range => literal(source, range)).filter((value) => value !== null);
      const resolved = link.args[0] ? classOf(source, context, state, link.args[0]) : () => null;
      context.later(() => {
        const target = router(), found = resolved();
        if (!target || !found) return;
        for (const path of paths) for (const view of resourceMethods(found.source, found.name)) context.declare(source, target, [view.method], path, link.at, { symbol: `${found.name}.${view.declaration.name}`, ref: span(found.source.path, view.declaration) }, "flask");
      });
    }
  }
  // A blueprint that this snapshot never registers still owns its declared prefix.
  context.later(() => context.later(() => {
    for (const [router, own] of state.selfPrefix) if (own.override && router.startsWith(`${source.path}#`) && !context.mounts.some(mount => mount.child === router)) context.mount(`${router}:unregistered`, router, own.prefix);
  }));
}

const notFoundRegistrations = new Set(["errorhandler", "app_errorhandler", "register_error_handler", "exception_handler", "add_exception_handler"]);

/** A status or exception that answers an unmatched path: 404, `NotFound`, `HTTPException`. */
function notFoundArgument(source, range) {
  const text = source.tokens.slice(range[0], range[1]).map(token => token.text).join("");
  return text === "404" || /(?:^|\.)(?:NotFound|HTTPException|StarletteHTTPException|HTTPNotFound)$/u.test(text);
}

function pyState(context) {
  let state = context.state.get("python");
  if (!state) { state = { imports: new Map(), selfPrefix: new Map() }; context.state.set("python", state); }
  return state;
}

function frameworkOf(source) {
  return /\bfrom\s+fastapi\b|\bimport\s+fastapi\b/u.test(source.content) ? "fastapi" : /\bfrom\s+starlette\b/u.test(source.content) ? "starlette" : "flask";
}

function prefixedPath(state, router, path) {
  const own = state.selfPrefix.get(router);
  if (!own || own.override) return path;
  return `${own.prefix.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
}

function explicitMethods(source, args) {
  const range = namedArgument(source.tokens, args, "methods");
  if (!range) return null;
  const methods = literalsOf(source.tokens, range).map(methodNamed).filter((value) => Boolean(value));
  return methods.length ? methods : null;
}

/** The function a decorator chain ends at, past any further decorators (APIFairy's `@body`, `@response`, `@authenticate`). */
function decoratedFunction(source, after) {
  const tokens = source.tokens;
  let at = after;
  while (tokens[at]?.text === "@") { const chain = chainAt(tokens, at + 1); if (!chain) return null; at = chain.end; }
  if (tokens[at]?.text === "async") at += 1;
  return tokens[at]?.text === "def" ? source.declarations.find(item => item.start === at) ?? null : null;
}

function decoratedClass(source, after) {
  const tokens = source.tokens;
  let at = after;
  while (tokens[at]?.text === "@") { const chain = chainAt(tokens, at + 1); if (!chain) return null; at = chain.end; }
  return tokens[at]?.text === "class" && tokens[at + 1]?.kind === "id" ? tokens[at + 1].text : null;
}

function resourceMethods(source, owner) {
  return source.declarations.filter(item => item.owner === owner && viewMethods.includes(item.name)).map(declaration => ({ method: methodNamed(declaration.name), declaration }));
}

function handlerOf(source, declaration) {
  return declaration ? { symbol: declaration.owner ? `${declaration.owner}.${declaration.name}` : declaration.name, ref: span(source.path, declaration) } : { symbol: null, ref: null };
}

/** The router a receiver chain denotes once every file is bound: `app`, `bp`, `module.router`. */
function routerChain(source, context, state, links) {
  const [first, second] = links;
  if (!first || first.open !== null) return null;
  if (links.length === 1) {
    const bound = context.lookup(source, first.at, first.name);
    if (bound) return bound;
    const imported = importsOf(source, context, state).get(first.name);
    return imported?.name ? context.exported(imported.module, imported.name) : null;
  }
  if (links.length === 2 && second && second.open === null) {
    const imported = importsOf(source, context, state).get(first.name);
    if (imported && imported.name === null) return context.exported(imported.module, second.name);
  }
  return null;
}

function routerOf(source, context, state, range) {
  const chain = chainAt(source.tokens, range[0]);
  if (!chain || chain.end !== range[1]) return () => null;
  return () => routerChain(source, context, state, chain.links);
}

function classOf(source, context, state, range) {
  const chain = chainAt(source.tokens, range[0]);
  if (!chain || chain.end !== range[1]) return () => null;
  const names = chain.links.map(link => link.name);
  return () => {
    return writtenIn(source, context, state, names[0], names.at(-1));
  };
}

/**
 * The file a class or function is written in, and its name there, also when other files only hand it on:
 * `from .label import LabelViewSet` in the `__init__.py` of the views.
 */
function writtenIn(source, context, state, first, name, on = new Set()) {
  if (declared(source, name) || new RegExp(`^class\\s+${name}\\b`, "mu").test(source.content)) return { source, name };
  if (on.has(source.path)) return null;
  on.add(source.path);
  const imports = importsOf(source, context, state), imported = imports.get(first), target = imported && context.sources.get(imported.module);
  if (target) { const own = imported.name !== null && first === name ? imported.name : name; return writtenIn(target, context, state, own, own, on); }
  for (const path of imports.wide) { const other = context.sources.get(path), found = other && writtenIn(other, context, state, name, name, on); if (found) return found; }
  return null;
}

function viewHandler(source, context, state, range) {
  const chain = range ? chainAt(source.tokens, range[0]) : null;
  if (!chain) return { symbol: null, ref: null };
  const names = chain.links.filter(link => link.name !== "as_view").map(link => link.name);
  const symbol = names.join(".");
  const name = names.at(-1);
  const at = writtenIn(source, context, state, names[0], name), found = at && declared(at.source, at.name);
  return { symbol, ref: found ? span(at.source.path, found) : null };
}

/** `from a.b import c`, `from . import views`, `import a.b as m`: names bound to modules or to a module's names. */
function importsOf(source, context, state) {
  const known = state.imports.get(source.path);
  if (known) return known;
  const tokens = source.tokens;
  const result = new Map();
  result.wide = [];   // files that everything is taken from: `from .views import *`
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const lineStart = index === 0 || tokens[index - 1].line !== token.line;
    if (token.text === "from" && lineStart) {
      let at = index + 1, dotted = "";
      while (at < tokens.length && tokens[at].text !== "import" && tokens[at].line === token.line) dotted += tokens[at++].text;
      if (tokens[at]?.text !== "import") continue;
      at += 1;
      if (tokens[at]?.text === "*") { const all = resolvePythonModule(context, source.path, dotted); if (all) result.wide.push(all); continue; }
      const parenthesized = tokens[at]?.text === "(";
      const end = parenthesized ? closing(tokens, at) : (() => { let stop = at; while (stop < tokens.length && tokens[stop].line === tokens[at].line) stop += 1; return stop; })();
      for (let item = parenthesized ? at + 1 : at; item < end; item += 1) {
        if (tokens[item].kind !== "id" || tokens[item].text === "as") continue;
        const name = tokens[item].text;
        const alias = tokens[item + 1]?.text === "as" ? tokens[item + 2]?.text ?? name : name;
        if (tokens[item + 1]?.text === "as") item += 2;
        const module = resolvePythonModule(context, source.path, dotted.endsWith(".") ? `${dotted}${name}` : `${dotted}.${name}`);
        if (module) { result.set(alias, { module, name: null }); continue; }
        const parent = resolvePythonModule(context, source.path, dotted);
        if (parent) result.set(alias, { module: parent, name });
      }
      continue;
    }
    if (token.text === "import" && lineStart) {
      let at = index + 1, dotted = "";
      while (at < tokens.length && tokens[at].line === token.line && tokens[at].text !== "as" && tokens[at].text !== ",") dotted += tokens[at++].text;
      const alias = tokens[at]?.text === "as" ? tokens[at + 1]?.text : dotted.split(".")[0];
      const module = resolvePythonModule(context, source.path, dotted);
      if (module && alias) result.set(alias, { module, name: null });
    }
  }
  state.imports.set(source.path, result);
  return result;
}

export function resolvePythonModule(context, from, dotted) {
  if (!dotted) return null;
  const leading = /^\.+/u.exec(dotted)?.[0].length ?? 0;
  const rest = dotted.slice(leading).split(".").filter(Boolean).join("/");
  if (leading) {
    let base = dirname(from);
    for (let level = 1; level < leading; level += 1) base = dirname(base);
    const stem = posix.normalize(posix.join(base, rest || "."));
    for (const candidate of [`${stem}.py`, `${stem}/__init__.py`].map(item => item.replace(/^\.\//u, ""))) if (context.sources.has(candidate)) return candidate;
    return null;
  }
  for (const candidate of [`${rest}.py`, `${rest}/__init__.py`]) if (context.sources.has(candidate)) return candidate;
  const suffixed = [...context.sources.keys()].filter(path => path.endsWith(`/${rest}.py`) || path.endsWith(`/${rest}/__init__.py`));
  if (suffixed.length === 1) return suffixed[0];
  const shared = suffixed.sort((left, right) => commonPrefix(right, from) - commonPrefix(left, from) || left.localeCompare(right));
  return shared.length > 1 && commonPrefix(shared[0], from) > commonPrefix(shared[1], from) ? shared[0] : null;
}

function commonPrefix(left, right) {
  let index = 0;
  while (index < left.length && left[index] === right[index]) index += 1;
  return index;
}

// Django -----------------------------------------------------------------

const genericViews = [
  [/RetrieveUpdateDestroy/u, ["GET", "PUT", "PATCH", "DELETE"]], [/RetrieveUpdate/u, ["GET", "PUT", "PATCH"]], [/RetrieveDestroy/u, ["GET", "DELETE"]],
  [/ListCreate/u, ["GET", "POST"]], [/List(?:API)?View\b/u, ["GET"]], [/Retrieve(?:API)?View\b|Detail(?:API)?View\b|TemplateView\b/u, ["GET"]], [/Create(?:API)?View\b/u, ["POST"]],
  [/Update(?:API)?View\b/u, ["PUT", "PATCH"]], [/(?:Destroy|Delete)(?:API)?View\b/u, ["DELETE"]],
];
const viewsetActions = [["list", "GET", false], ["create", "POST", false], ["retrieve", "GET", true], ["update", "PUT", true], ["partial_update", "PATCH", true], ["destroy", "DELETE", true]];

function djangoUrls(source, context, state) {
  const tokens = source.tokens;
  const module = `${source.path}#urls`;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text === "[" && holdsUrls(tokens, index)) {
      // a list of its own: `TEAM_URLS = [path(...)]`, or what a function gives, to be taken in elsewhere
      const name = listName(source, index);
      if (name && name !== "urlpatterns") for (const entry of argumentsOf(tokens, index)) djangoEntry(source, context, state, urlList(source.path, name), entry);
    }
    if (tokens[index].text !== "urlpatterns") continue;
    // `urlpatterns = [...]`, `urlpatterns += [...]`, `urlpatterns += router.urls`.
    const operator = tokens[index + 1]?.text === "+=" ? index + 1 : tokens[index + 1]?.text === "=" ? index + 1 : -1;
    if (operator < 0) continue;
    const open = operator + 1;
    if (tokens[open]?.text === "[") { for (const entry of argumentsOf(tokens, open)) djangoEntry(source, context, state, module, entry); continue; }
    const chain = chainAt(tokens, open);
    if (chain && chain.links.at(-1)?.name === "urls" && chain.links.length === 2) { const router = chain.links[0]; context.mount(module, variableRouter(source.path, scopeLine(source, router.at), router.name), ""); }
    else if (chain?.links.length === 1) mountList(source, context, state, module, chain.links[0].name, "");
  }
  // DRF routers: `router.register(r"users", UserViewSet)`.
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain || chain.links.length !== 2 || chain.links[1].name !== "register" || chain.links[1].open === null) continue;
    const prefix = literal(source, chain.links[1].args[0]);
    const viewset = chain.links[1].args[1];
    if (prefix === null || !viewset) continue;
    const router = variableRouter(source.path, scopeLine(source, index), chain.links[0].name);
    const found = classOf(source, context, state, viewset);
    const at = chain.links[1].at;
    context.later(() => {
      const resolved = found();
      if (!resolved) return;
      const kind = resolved.source.content.match(new RegExp(`^class\\s+${resolved.name}\\s*\\(([^)]*)\\)`, "mu"))?.[1] ?? "";
      const own = resolved.source.declarations.filter(item => item.owner === resolved.name);
      const actions = /ReadOnlyModelViewSet/u.test(kind) ? viewsetActions.filter(([, method]) => method === "GET")
        : /ModelViewSet/u.test(kind) ? viewsetActions : viewsetActions.filter(([name]) => own.some(item => item.name === name));
      for (const [name, method, detail] of actions) {
        const declaration = own.find(item => item.name === name);
        context.declare(source, router, [method], detail ? `${prefix}/{pk}/` : `${prefix}/`, at, { symbol: `${resolved.name}.${name}`, ref: declaration ? span(resolved.source.path, declaration) : null }, "django", true);
      }
      for (const declaration of own) {
        const decorator = resolved.source.content.split("\n").slice(Math.max(0, declaration.line - 4), declaration.line - 1).join("\n").match(/@action\(([^)]*)\)\s*$/u)?.[1];
        if (decorator === undefined) continue;
        const methods = [...decorator.matchAll(/["'](get|post|put|patch|delete)["']/giu)].map(item => methodNamed(item[1]));
        const detail = /detail\s*=\s*True/u.test(decorator);
        const path = decorator.match(/url_path\s*=\s*["']([^"']+)["']/u)?.[1] ?? declaration.name;
        context.declare(source, router, methods.length ? methods : ["GET"], detail ? `${prefix}/{pk}/${path}/` : `${prefix}/${path}/`, at, { symbol: `${resolved.name}.${declaration.name}`, ref: span(resolved.source.path, declaration) }, "django", true);
      }
    });
  }
}

const urlCalls = new Set(["path", "re_path", "url"]);
/** The patterns of a file, or a list of its own in it. */
const urlList = (path, name) => (name === "urlpatterns" ? `${path}#urls` : `${path}#urls:${name}`);

/** Whether a list holds URL patterns, by its first entry that is not taken in from another list. */
function holdsUrls(tokens, open) {
  const first = argumentsOf(tokens, open).find(([from]) => tokens[from]?.text !== "*");
  return Boolean(first && tokens[first[0]]?.kind === "id" && urlCalls.has(tokens[first[0]].text) && tokens[first[0] + 1]?.text === "(");
}
/** Whether a file writes all its patterns down, as lists or by the names of lists: one that works them out cannot be read. */
function listsUrls(source) {
  const { tokens } = source, given = tokens.flatMap((token, at) => token.text === "urlpatterns" && ["=", "+=", ":"].includes(tokens[at + 1]?.text) ? [at] : []);
  return given.length > 0 && given.every(at => {
    while (tokens[at].text !== "=" && tokens[at].text !== "+=") at += 1;
    if (tokens[at + 1]?.text === "[") return tokens[at + 2]?.text !== "]";
    return Boolean(chainAt(tokens, at + 1)?.links.every(link => link.open === null));
  });
}

/** The name others take a list by: the variable it is assigned to, or the function that returns it. */
function listName(source, open) {
  const { tokens } = source;
  if (tokens[open - 1]?.text === "=") {
    // `TEAM_URLS: list[URLPattern | URLResolver] = [`: the name its statement starts with
    let at = open - 1;
    while (at > 0 && tokens[at - 1].line === tokens[open].line) at -= 1;
    return tokens[at].kind === "id" && (tokens[at + 1].text === "=" || tokens[at + 1].text === ":") ? tokens[at].text : null;
  }
  if (tokens[open - 1]?.text !== "return") return null;
  return source.declarations.filter(item => item.start <= open && open <= item.end).sort((left, right) => (left.end - left.start) - (right.end - right.start))[0]?.name ?? null;
}
/** Puts the patterns of a named list beneath a path, wherever the list is written. */
function mountList(source, context, state, module, name, path) {
  context.later(() => {
    const [first, member] = name.split("."), imported = importsOf(source, context, state).get(first);
    if (member) { if (imported) context.mount(module, urlList(imported.module, member), path); return; }
    context.mount(module, urlList(imported && imported.name !== null ? imported.module : source.path, imported?.name ?? name), path);
  });
}

/** The plain paths a pattern stands for: `(?:issues|groups)/` is two, `(?:latest/)?` is with and without. */
function alternatives(pattern) {
  const group = /\(\?:([^()|]*(?:\|[^()|]*)*)\)(\??)/u.exec(pattern);
  if (!group) return [pattern.replace(/([^)\]}*+])\?(?=$|\/?\$?$)/u, "$1")];
  const put = (text) => pattern.slice(0, group.index) + text + pattern.slice(group.index + group[0].length);
  return [...group[1].split("|"), ...(group[2] ? [""] : [])].flatMap(text => alternatives(put(text)));
}

function djangoEntry(source, context, state, module, entry) {
  const tokens = source.tokens;
  if (tokens[entry[0]]?.text === "*") { const taken = chainAt(tokens, entry[0] + 1); if (taken) mountList(source, context, state, module, taken.links.map(link => link.name).join("."), ""); return; }
  const chain = chainAt(tokens, entry[0]);
  const call = chain?.links[0];
  if (!chain || !call || call.open === null || !urlCalls.has(call.name)) return;
  const pattern = literal(source, call.args[0]);
  const target = call.args[1];
  if (pattern === null || !target) return;
  for (const path of call.name === "path" ? [pattern] : alternatives(pattern.replace(/^\^/u, "").replace(/\$$/u, ""))) djangoRoute(source, context, state, module, call, path, target);
}

/** `as_view({"get": "list", "post": "create"})`: which function of a view set answers which method. */
function actionsOf(source, link) {
  const { tokens } = source, given = link?.args?.[0];
  if (!given || tokens[given[0]]?.text !== "{") return [];
  const words = literalsOf(tokens, given), out = [];
  for (let i = 0; i + 1 < words.length; i += 2) { const method = methodNamed(words[i]); if (method) out.push([method, words[i + 1]]); }
  return out;
}

function djangoRoute(source, context, state, module, call, path, target) {
  const tokens = source.tokens;
  const inner = chainAt(tokens, target[0]);
  const head = inner?.links[0];
  if (head?.name === "include" && head.open !== null) {
    const argument = head.args[0];
    const included = literal(source, argument);
    if (included !== null) { const file = resolvePythonModule(context, source.path, included); if (file) context.mount(module, `${file}#urls`, path); if (!file || !listsUrls(context.sources.get(file))) context.unknown(source, module, path, call.at); return; }
    const reference = argument ? chainAt(tokens, argument[0]) : null;
    if (reference?.links.length === 1 && reference.end === argument[1]) {
      const { name } = reference.links[0];
      // `include(api_urls)`: a list, or a module of the project imported by that name
      context.later(() => {
        const imported = importsOf(source, context, state).get(name);
        if (imported && imported.name === null) context.mount(module, `${imported.module}#urls`, path); else mountList(source, context, state, module, name, path);
      });
      return;
    }
    if (reference?.links.at(-1)?.name === "urls" && reference.links.length === 2) {
      const name = reference.links[0].name;
      context.later(() => {
        const imported = importsOf(source, context, state).get(name);
        context.mount(module, imported && imported.name === null ? `${imported.module}#urls` : variableRouter(source.path, 0, name), path);
      });
    }
    return;
  }
  const names = inner?.links.map(link => link.name) ?? [];
  const asView = names.includes("as_view");
  context.later(() => {
    const view = viewHandler(source, context, state, target);
    let methods = ["ANY"];
    let ref = view.ref;
    const written = names.length ? writtenIn(source, context, state, names[0], names.filter(item => item !== "as_view").at(-1) ?? "") : null;
    const owner = written?.source ?? source, name = written?.name ?? "";
    if (asView) {
      const actions = actionsOf(source, inner.links.find(link => link.name === "as_view"));
      if (actions.length) {
        for (const [method, action] of actions) {
          const item = owner.declarations.find(one => one.owner === name && one.name === action);
          context.declare(source, module, [method], path, call.at, { symbol: `${view.symbol}.${action}`, ref: item ? span(owner.path, item) : null }, "django", true);
        }
        return;
      }
      const base = owner.content.match(new RegExp(`^class\\s+${name}\\s*\\(([^)]*)\\)`, "mu"))?.[1] ?? "";
      const defined = owner.declarations.filter(item => item.owner === name && viewMethods.includes(item.name));
      if (defined.length) {
        for (const item of defined) context.declare(source, module, [methodNamed(item.name)], path, call.at, { symbol: `${view.symbol}.${item.name}`, ref: span(owner.path, item) }, "django", true);
        return;
      }
      methods = genericViews.find(([pattern]) => pattern.test(base))?.[1] ?? ["ANY"];
    } else {
      const declaration = declared(owner, name);
      const decorators = declaration ? owner.content.split("\n").slice(Math.max(0, declaration.line - 4), declaration.line - 1).join("\n") : "";
      const listed = decorators.match(/@(?:api_view|require_http_methods)\(\s*\[([^\]]*)\]/u)?.[1];
      if (listed) methods = [...listed.matchAll(/["']([A-Za-z]+)["']/gu)].map(item => methodNamed(item[1])).filter((value) => Boolean(value));
      else if (/@require_GET\b|@require_safe\b/u.test(decorators)) methods = ["GET"];
      else if (/@require_POST\b/u.test(decorators)) methods = ["POST"];
    }
    context.declare(source, module, methods.length ? methods : ["ANY"], path, call.at, { symbol: view.symbol, ref }, "django", true);
  });
}
