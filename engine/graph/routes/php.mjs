import { argumentsOf, closing, literalsOf, namedArgument } from "./lexical.mjs";
import { anonymousRouter, chainAt, declared, joinPath, literal, methodNamed, span } from "./engine.mjs";

/** Laravel and Lumen route files (`Route::` verbs, groups, prefixes,
 * resources, controller groups, route-file prefixes from the provider),
 * Slim (`$app->get`, `$app->group`) and Symfony `#[Route]` attributes. */

const verbs = new Set(["get", "post", "put", "patch", "delete", "options", "any"]);
const passthrough = new Set(["middleware", "name", "as", "namespace", "domain", "where", "whereNumber", "whereAlpha", "whereUuid", "withoutMiddleware", "scopeBindings", "can", "add", "setName", "only", "except", "names", "parameters", "shallow"]);
const resourceActions = [
  { action: "index", methods: ["GET"], suffix: "", member: false, api: true }, { action: "create", methods: ["GET"], suffix: "/create", member: false, api: false },
  { action: "store", methods: ["POST"], suffix: "", member: false, api: true }, { action: "show", methods: ["GET"], suffix: "", member: true, api: true },
  { action: "edit", methods: ["GET"], suffix: "/edit", member: true, api: false }, { action: "update", methods: ["PUT", "PATCH"], suffix: "", member: true, api: true },
  { action: "destroy", methods: ["DELETE"], suffix: "", member: true, api: true },
];

export function phpRoutes(source, context) {
  const state = phpState(context);
  if (/#\[\s*Route\b|@Route\(/u.test(source.content)) symfony(source, context);
  const tokens = source.tokens;
  const fileRouter = `${source.path}#Route`;
  slimNotFound(source, context, state, fileRouter);
  if (!/\bRoute::|->(?:get|post|put|patch|delete|group|map|any)\s*\(/u.test(source.content)) return;
  context.later(() => context.mount("laravel:application", fileRouter, filePrefix(context, state, source.path)));
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain) continue;
    const head = chain.links[0];
    let current = context.lookup(source, head.at, head.name)
      ?? (head.name === "Route" && tokens[head.at + 1]?.text === "::" ? fileRouter : /^\$(?:app|router|group|routes)$/u.test(head.name) ? fileRouter : null);
    if (!current || head.open !== null) continue;
    walk(source, context, state, chain.links.slice(1), current);
  }
}

function phpState(context) {
  let state = context.state.get("php");
  if (!state) { state = { controllers: new Map(), filePrefixes: null }; context.state.set("php", state); }
  return state;
}

function walk(source, context, state, links, start) {
  const tokens = source.tokens;
  let current = start;
  let prefix = "";
  let controller = null;
  for (const [position, link] of links.entries()) {
    if (link.open === null) return;
    const method = verbs.has(link.name) ? methodNamed(link.name) : null;
    const rest = links.slice(position + 1);
    if (method || link.name === "match" || link.name === "map") {
      const methods = method ? [method] : literalsOf(tokens, link.args[0]).map(methodNamed).filter((value) => Boolean(value));
      const pathRange = method ? link.args[0] : link.args[1];
      const path = literal(source, pathRange);
      if (path === null || !methods.length) return;
      context.declare(source, current, methods, joinPath(prefix, path), link.at, handler(source, context, state, link.args.at(-1), link.at, controller), "laravel");
      return;
    }
    if (link.name === "fallback" && link.args[0]) {
      context.fallback(source, current, link.at, handler(source, context, state, link.args.at(-1), link.at, controller), "laravel");
      return;
    }
    if (link.name === "view" || link.name === "redirect" || link.name === "permanentRedirect") {
      const path = literal(source, link.args[0]);
      if (path !== null) context.declare(source, current, link.name === "view" ? ["GET"] : ["ANY"], joinPath(prefix, path), link.at, { symbol: null, ref: `${source.path}:${tokens[link.at].line}-${tokens[link.close ?? link.at].line}` }, "laravel");
      return;
    }
    if (["resource", "apiResource", "resources", "apiResources"].includes(link.name)) {
      const api = link.name.startsWith("api");
      const pairs = link.name.endsWith("s") && link.args[0] && tokens[link.args[0][0]]?.text === "["
        ? argumentsOf(tokens, link.args[0][0]).map(range => { const arrow = tokens.slice(range[0], range[1]).findIndex(item => item.text === "=>"); return [literal(source, [range[0], range[0] + arrow]) ?? "", [range[0] + arrow + 1, range[1]]]; })
        : [[literal(source, link.args[0]) ?? "", link.args[1]]];
      const only = rest.find(item => item.name === "only"), except = rest.find(item => item.name === "except");
      const listed = (item) => item ? literalsOf(tokens, item.args[0]) : null;
      for (const [name, controllerRange] of pairs) {
        if (!name) continue;
        const segments = name.split(".");
        const path = segments.map((segment, index) => index < segments.length - 1 ? `${segment}/{${singular(segment)}}` : segment).join("/");
        const member = `${path}/{${singular(segments.at(-1))}}`;
        const target = classReference(source, controllerRange);
        for (const action of resourceActions) {
          if (api && !action.api) continue;
          if (listed(only) ? !listed(only).includes(action.action) : (listed(except) ?? []).includes(action.action)) continue;
          context.declare(source, current, action.methods, joinPath(prefix, `${action.member ? member : path}${action.suffix}`), link.at, controllerAction(context, source, target, action.action), "laravel");
        }
      }
      return;
    }
    if (link.name === "prefix") { const value = literal(source, link.args[0]); if (value === null) return; prefix = joinPath(prefix, value); continue; }
    if (link.name === "controller") { controller = classReference(source, link.args[0]); continue; }
    if (link.name === "group") {
      const attributes = link.args.length > 1 && tokens[link.args[0][0]]?.text === "[" ? argumentsOf(tokens, link.args[0][0]) : link.args.length === 1 && tokens[link.args[0][0]]?.kind === "str" ? null : [];
      // A Slim group: `$app->group("/api", function (RouteCollectorProxy $group) { ... })`.
      const slimPrefix = link.args.length === 2 && tokens[link.args[0][0]]?.kind === "str" ? literal(source, link.args[0]) : null;
      const groupPrefix = slimPrefix ?? (attributes ? literal(source, namedArgument(tokens, attributes, "prefix")) : null);
      const groupController = attributes ? classReference(source, namedArgument(tokens, attributes, "controller")) : null;
      const body = link.args.at(-1);
      if (!body) return;
      const child = anonymousRouter(source.path, link.at);
      context.mount(current, child, joinPath(prefix, groupPrefix ?? ""));
      const closure = closureRange(tokens, body);
      if (closure) {
        context.scope(source, closure.from, closure.to, "Route", child);
        for (const name of closure.names) context.scope(source, closure.from, closure.to, name, child);
        if (controller ?? groupController) state.controllers.set(source.path, [...state.controllers.get(source.path) ?? [], { from: closure.from, to: closure.to, controller: (controller ?? groupController) }]);
      }
      return;
    }
    if (passthrough.has(link.name)) continue;
    return;
  }
}

/** Slim's `$errors->setErrorHandler(HttpNotFoundException::class, $handler)` and `$errors->setDefaultErrorHandler($handler)`:
 * the handler that answers every unmatched path. */
function slimNotFound(source, context, state, router) {
  if (!/->\s*set(?:Default)?ErrorHandler\s*\(/u.test(source.content)) return;
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const name = tokens[index].text;
    if (name !== "setErrorHandler" && name !== "setDefaultErrorHandler" || tokens[index - 1]?.text !== "->" || tokens[index + 1]?.text !== "(") continue;
    const args = argumentsOf(tokens, index + 1);
    if (name === "setErrorHandler" && (!args[0] || !tokens.slice(args[0][0], args[0][1]).some(token => token.text === "HttpNotFoundException"))) continue;
    context.fallback(source, router, index, handler(source, context, state, args.at(-1), index, null), "slim");
  }
}

/** The body of `function () use ($router) { … }` or `fn () => …`, and the names bound inside it. */
function closureRange(tokens, range) {
  const start = range[0];
  if (tokens[start]?.text !== "function" && tokens[start]?.text !== "fn" && !(tokens[start]?.text === "static" && tokens[start + 1]?.text === "function")) return null;
  const open = tokens.findIndex((token, index) => index > start && token.text === "(");
  if (open < 0) return null;
  const names = tokens.slice(open, closing(tokens, open)).filter(token => token.text.startsWith("$")).map(token => token.text);
  let at = closing(tokens, open) + 1;
  if (tokens[at]?.text === "use") { const close = closing(tokens, at + 1); names.push(...tokens.slice(at + 1, close).filter(token => token.text.startsWith("$")).map(token => token.text)); at = close + 1; }
  while (at < range[1] && tokens[at].text !== "{" && tokens[at].text !== "=>") at += 1;
  return { from: at, to: tokens[at]?.text === "{" ? closing(tokens, at) : range[1], names };
}

/** `Ctrl::class`, `'Ctrl'`, `App\Http\Controllers\Ctrl::class`: the class name. */
function classReference(source, range) {
  if (!range) return null;
  const tokens = source.tokens.slice(range[0], range[1]);
  if (tokens.length === 1 && tokens[0].kind === "str") return tokens[0].value.split("\\").at(-1);
  const classAt = tokens.findIndex(token => token.text === "class");
  if (classAt >= 2 && tokens[classAt - 1]?.text === "::") return tokens[classAt - 2].text;
  return null;
}

function handler(source, context, state, range, at, controller) {
  if (!range) return { symbol: null, ref: null };
  const tokens = source.tokens;
  const first = tokens[range[0]];
  if (first.text === "function" || first.text === "fn" || first.text === "static") return { symbol: null, ref: `${source.path}:${first.line}-${tokens[range[1] - 1].line}` };
  const scoped = (state.controllers.get(source.path) ?? []).filter(item => item.from <= at && at <= item.to).sort((left, right) => (left.to - left.from) - (right.to - right.from))[0]?.controller ?? controller;
  if (first.text === "[") {
    const parts = argumentsOf(tokens, range[0]);
    return controllerAction(context, source, classReference(source, parts[0]), literal(source, parts[1]) ?? "__invoke");
  }
  const text = literal(source, range);
  if (text !== null) {
    const [name, action] = text.includes("@") ? text.split("@") : [scoped, text];
    return controllerAction(context, source, name ? name.split("\\").at(-1) : null, action);
  }
  const invokable = classReference(source, range);
  return invokable ? controllerAction(context, source, invokable, "__invoke") : { symbol: null, ref: null };
}

function controllerAction(context, source, controller, action) {
  if (!controller) return { symbol: null, ref: null };
  const namespace = source.content.match(new RegExp(`^use\\s+([\\w\\\\]+\\\\${controller})\\s*;`, "mu"))?.[1] ?? null;
  const candidates = [...context.sources.values()].filter(item => item.language === "php" && new RegExp(`\\bclass\\s+${controller}\\b`, "u").test(item.content));
  const owner = candidates.length === 1 ? candidates[0] : candidates.find(item => namespace && item.content.includes(`namespace ${namespace.split("\\").slice(0, -1).join("\\")};`)) ?? null;
  const declaration = owner ? declared(owner, action, controller) ?? declared(owner, action) : null;
  return { symbol: `${controller}@${action}`, ref: declaration && owner ? span(owner.path, declaration) : null };
}

/** The prefix a route file is loaded under: the provider's `prefix(...)->group(base_path("routes/x.php"))`, Laravel 11's `withRouting`, or the `api` convention. */
function filePrefix(context, state, path) {
  if (!state.filePrefixes) {
    const found = new Map();
    for (const item of context.sources.values()) {
      if (item.language !== "php" || !/routes\/[\w./-]+\.php/u.test(item.content)) continue;
      for (const match of item.content.matchAll(/((?:->|::)\s*\w+\s*\([^;]*?)->\s*group\s*\(\s*(?:base_path\s*\(\s*)?(?:__DIR__\s*\.\s*)?["']([^"']*routes\/[\w./-]+\.php)["']/gu)) {
        const prefix = /prefix\s*\(\s*["']([^"']*)["']\s*\)/u.exec(match[1])?.[1] ?? "";
        found.set(match[2].replace(/^.*?(routes\/)/u, "$1"), prefix);
      }
      for (const match of item.content.matchAll(/\b(api|web)\s*:\s*__DIR__\s*\.\s*["'][^"']*?(routes\/[\w./-]+\.php)["']/gu)) {
        const apiPrefix = /apiPrefix\s*:\s*["']([^"']*)["']/u.exec(item.content)?.[1];
        found.set(match[2], match[1] === "api" ? apiPrefix ?? "api" : "");
      }
    }
    state.filePrefixes = found;
  }
  const relative = path.replace(/^.*?(routes\/)/u, "$1");
  const known = state.filePrefixes.get(relative);
  if (known !== undefined) return known;
  // Laravel's convention when no provider names the prefix: an application (controllers, providers or bootstrap) serves routes/api.php under /api.
  return /(?:^|\/)routes\/api\.php$/u.test(path) && [...context.sources.keys()].some(item => /(?:^|\/)(?:app\/Http\/|app\/Providers\/|bootstrap\/app\.php$)/u.test(item)) ? "api" : "";
}

function singular(name) {
  return name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("s") ? name.slice(0, -1) : name;
}

/** Symfony routes: `#[Route]` attributes and `@Route` annotations on a controller class and its methods. */
function symfony(source, context) {
  const lines = source.content.split("\n");
  const routeAt = (line) => {
    const found = [];
    for (let at = line - 2; at >= 0 && at >= line - 16; at -= 1) {
      const text = lines[at];
      if (/^\s*(?:public|private|protected|final|abstract|class|function|\}|\{)\b/u.test(text) && at !== line - 1) break;
      const match = /(?:#\[\s*Route|@Route)\s*\(\s*(?:path\s*[:=]\s*)?["']([^"']*)["']([^)]*)\)/u.exec(text);
      if (!match) continue;
      const methods = [...(/methods\s*[:=]\s*[[{]([^\]}]*)[\]}]/u.exec(match[2])?.[1] ?? "").matchAll(/["']([A-Za-z]+)["']/gu)].map(item => methodNamed(item[1])).filter((value) => Boolean(value));
      found.push({ path: match[1], methods: methods.length ? methods : ["ANY"], line: at + 1 });
    }
    return found;
  };
  const classLine = lines.findIndex(text => /^\s*(?:final\s+|abstract\s+)?class\s+\w+/u.test(text));
  if (classLine < 0) return;
  const className = /class\s+(\w+)/u.exec(lines[classLine])[1];
  const router = `${source.path}#symfony:${className}`;
  const prefixes = routeAt(classLine + 1).map(item => item.path);
  for (const prefix of prefixes.length ? prefixes : [""]) context.mount("symfony:application", router, prefix);
  for (const declaration of source.declarations) {
    if (declaration.owner !== className) continue;
    for (const route of routeAt(declaration.line)) {
      const at = source.tokens.findIndex(token => token.line === route.line);
      context.declare(source, router, route.methods, route.path, Math.max(0, at), { symbol: `${className}::${declaration.name}`, ref: span(source.path, declaration) }, "symfony");
    }
  }
}
