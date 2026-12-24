import { argumentsOf, closing, literalsOf } from "./lexical.mjs";
import { anonymousRouter, assignedName, chainAt, handlerAt, literal, methodNamed, parameterRouter, scopeLine, span, variableRouter } from "./engine.mjs";

/** ASP.NET Core: attribute-routed controllers (`[Route("api/[controller]")]`,
 * `[HttpGet("{id}")]`) and minimal APIs (`app.MapGet`, `MapGroup`, endpoint
 * extension methods on `IEndpointRouteBuilder`). */

const mapMethods = { MapGet: "GET", MapPost: "POST", MapPut: "PUT", MapDelete: "DELETE", MapPatch: "PATCH" };
const passthrough = new Set(["RequireAuthorization", "AllowAnonymous", "WithName", "WithTags", "WithOpenApi", "Produces", "ProducesProblem", "ProducesValidationProblem", "Accepts", "AddEndpointFilter", "RequireCors", "RequireRateLimiting", "WithDescription", "WithSummary", "CacheOutput", "DisableAntiforgery", "WithMetadata", "ExcludeFromDescription", "WithGroupName", "MapToApiVersion", "HasApiVersion"]);
const httpAttributes = { HttpGet: "GET", HttpPost: "POST", HttpPut: "PUT", HttpDelete: "DELETE", HttpPatch: "PATCH", HttpHead: "HEAD", HttpOptions: "OPTIONS" };

export function dotnetRoutes(source, context) {
  if (/\[\s*(?:Route|Http(?:Get|Post|Put|Delete|Patch))\b/u.test(source.content)) controllers(source, context);
  if (/\.Map(?:Get|Post|Put|Delete|Patch|Methods|Group|Fallback)\s*\(/u.test(source.content)) minimal(source, context);
}

/** The attributes in the bracket groups directly before a declaration. */
function attributesBefore(tokens, index) {
  const found = [];
  let at = index - 1;
  while (at >= 0 && tokens[at].kind === "id" && ["public", "private", "protected", "internal", "static", "async", "virtual", "override", "sealed", "abstract", "partial", "Task", "IActionResult", "ActionResult", "IResult", "void"].includes(tokens[at].text) || tokens[at]?.text === ">" || tokens[at]?.text === "<" || tokens[at]?.text === "?" || tokens[at]?.kind === "id" && tokens[at + 1]?.text !== "(" && /^[A-Z]/u.test(tokens[at].text) && tokens[at - 1]?.text !== "]") at -= 1;
  while (at >= 0 && tokens[at].text === "]") {
    let open = at, depth = 0;
    for (; open >= 0; open -= 1) { if (tokens[open].text === "]") depth += 1; if (tokens[open].text === "[" && --depth === 0) break; }
    if (open < 0) break;
    for (const [from, to] of argumentsOf(tokens, open)) {
      const name = tokens[from];
      if (name?.kind !== "id") continue;
      found.push({ name: name.text.replace(/Attribute$/u, ""), args: tokens[from + 1]?.text === "(" && from + 1 < to ? argumentsOf(tokens, from + 1) : [], at: from });
    }
    at = open - 1;
    while (at >= 0 && tokens[at].kind === "id" && ["public", "private", "protected", "internal", "static", "async", "virtual", "override", "sealed", "abstract", "partial"].includes(tokens[at].text)) at -= 1;
  }
  return found;
}

function templates(tokens, attribute) {
  if (!attribute) return [];
  const positional = attribute.args.find(range => tokens[range[0]]?.kind === "str");
  const named = attribute.args.find(range => tokens[range[0]]?.text === "template" || tokens[range[0]]?.text === "Template");
  return literalsOf(tokens, named ? [named[0] + 2, named[1]] : positional);
}

function controllers(source, context) {
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].text !== "class" || tokens[index + 1]?.kind !== "id") continue;
    const className = tokens[index + 1].text;
    const classAttributes = attributesBefore(tokens, index);
    let open = index; while (open < tokens.length && tokens[open].text !== "{") open += 1;
    const end = closing(tokens, open);
    if (end < 0) continue;
    const controller = className.replace(/Controller$/u, "");
    const prefixes = classAttributes.filter(item => item.name === "Route").flatMap(item => templates(tokens, item));
    const router = `${source.path}#controller:${className}`;
    for (const prefix of prefixes.length ? prefixes : [""]) context.mount("aspnet:application", router, substitute(prefix, controller, null));
    for (const declaration of source.declarations) {
      if (declaration.owner !== className || declaration.start <= open || declaration.end > end) continue;
      const own = attributesBefore(tokens, declaration.start);
      const verbs = own.filter(item => item.name in httpAttributes || item.name === "AcceptVerbs");
      const routes = own.filter(item => item.name === "Route").flatMap(item => templates(tokens, item));
      if (!verbs.length && !routes.length) continue;
      const entries = [];
      for (const verb of verbs) {
        const methods = verb.name === "AcceptVerbs" ? literalsOf(tokens, verb.args[0]).map(methodNamed).filter((value) => Boolean(value)) : [httpAttributes[verb.name]];
        const own = templates(tokens, verb);
        for (const template of own.length ? own : routes.length ? routes : [""]) entries.push({ methods, template, at: verb.at });
      }
      if (!verbs.length) for (const template of routes) entries.push({ methods: ["ANY"], template, at: own[0].at });
      for (const entry of entries) {
        const absolute = entry.template.startsWith("/") || entry.template.startsWith("~/");
        const path = substitute(entry.template.replace(/^~\//u, "/"), controller, declaration.name);
        const target = absolute ? `${router}:absolute` : router;
        if (absolute) context.mount("aspnet:application", target, "");
        context.declare(source, target, entry.methods, path, entry.at, { symbol: `${className}.${declaration.name}`, ref: span(source.path, declaration) }, "aspnet");
      }
    }
    index = end;
  }
}

function substitute(template, controller, action) {
  return template.replace(/\[controller\]/giu, controller).replace(/\[action\]/giu, action ?? "").replace(/\{([A-Za-z_]\w*)(?::[^}=?]*)*[?=]?[^}]*\}/gu, "{$1}");
}

function minimal(source, context) {
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index);
    if (!chain || chain.links.length < 2) continue;
    const assigned = assignedName(tokens, index);
    const router = walk(source, context, chain.links, assigned);
    if (router && assigned) context.bind(source, index, assigned, router);
    if (!router) extensionCall(source, context, chain.links);
  }
}

function walk(source, context, links, assigned) {
  const [first, ...rest] = links;
  if (!first || first.open !== null) return null;
  let current = context.lookup(source, first.at, first.name) ?? (/^(?:app|endpoints|routes|group|builder|api|router|e)$/u.test(first.name) && rest.some(link => link.name in mapMethods || link.name === "MapGroup" || link.name === "MapMethods" || link.name.startsWith("MapFallback")) ? variableRouter(source.path, scopeLine(source, first.at), first.name) : null);
  if (!current) return null;
  for (const [position, link] of rest.entries()) {
    const router = current;
    if (link.open === null) return null;
    const method = mapMethods[link.name];
    if (method || link.name === "MapMethods") {
      const path = literal(source, link.args[0]);
      const methods = method ? [method] : literalsOf(source.tokens, link.args[1]).map(methodNamed).filter((value) => Boolean(value));
      if (path === null || !methods.length) return null;
      context.declare(source, router, methods, path.replace(/\{([A-Za-z_]\w*)(?::[^}]*)?\}/gu, "{$1}"), link.at, handler(source, context, link.args.at(-1)), "aspnet-minimal");
      continue;
    }
    // `MapFallback(h)`, `MapFallbackToFile("index.html")`: what every unmatched path is answered with.
    if (link.name.startsWith("MapFallback")) {
      const last = link.args.at(-1);
      context.fallback(source, router, link.at, last && literal(source, last) === null ? handler(source, context, last) : { symbol: null, ref: `${source.path}:${source.tokens[link.at].line}-${source.tokens[link.close ?? link.at].line}` }, "aspnet-minimal");
      continue;
    }
    if (link.name === "MapGroup") {
      const prefix = literal(source, link.args[0]);
      if (prefix === null) return null;
      const child = assigned && position === rest.length - 1 ? variableRouter(source.path, scopeLine(source, link.at), assigned) : anonymousRouter(source.path, link.at);
      context.mount(router, child, prefix);
      current = child;
      continue;
    }
    if (passthrough.has(link.name)) continue;
    return null;
  }
  return current;
}

/** `app.MapTodoEndpoints()`: an extension method on the endpoint builder registers routes on its `this` parameter. */
function extensionCall(source, context, links) {
  if (links.length !== 2 || links[0].open !== null || links[1].open === null) return;
  const receiver = context.lookup(source, links[0].at, links[0].name) ?? (/^(?:app|endpoints|routes|group|builder|api)$/u.test(links[0].name) ? variableRouter(source.path, scopeLine(source, links[0].at), links[0].name) : null);
  if (!receiver) return;
  const name = links[1].name;
  context.later(() => {
    for (const item of context.sources.values()) {
      if (item.language !== "csharp") continue;
      for (const declaration of item.declarations) {
        if (declaration.name !== name) continue;
        const open = item.tokens.findIndex((token, index) => index > declaration.start && token.text === "(");
        if (item.tokens[open + 1]?.text !== "this") continue;
        context.mount(receiver, parameterRouter(item.path, declaration, 0), "");
      }
    }
  });
}

function handler(source, context, range) {
  const found = handlerAt(source, range);
  if (found.inline || !found.symbol) return found;
  const name = found.symbol.split(".").at(-1);
  for (const item of context.sources.values()) {
    if (item.language !== "csharp") continue;
    const declaration = item.declarations.find(entry => entry.name === name);
    if (declaration) return { symbol: found.symbol, ref: span(item.path, declaration) };
  }
  return found;
}
