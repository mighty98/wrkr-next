import { argumentsOf, closing, literalsOf, namedArgument } from "./lexical.mjs";
import { methodNamed, span } from "./engine.mjs";

const springMethods = { GetMapping: "GET", PostMapping: "POST", PutMapping: "PUT", DeleteMapping: "DELETE", PatchMapping: "PATCH" };
const jaxMethods = new Set(["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS"]);
const micronautMethods = { Get: "GET", Post: "POST", Put: "PUT", Delete: "DELETE", Patch: "PATCH", Head: "HEAD", Options: "OPTIONS" };

export function jvmRoutes(source, context) {
  if (!/@(?:RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|Path|Controller|Get|Post|Put|Delete|Patch|ExceptionHandler)\b/u.test(source.content)) return;
  const tokens = source.tokens;
  const micronaut = /\bio\.micronaut\b/u.test(source.content);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id" || !["class", "interface", "object"].includes(token.text) || tokens[index - 1]?.text === "." || tokens[index + 1]?.kind !== "id") continue;
    const className = tokens[index + 1].text;
    const annotations = annotationsBefore(tokens, index);
    let open = index + 2;
    while (open < tokens.length && tokens[open].text !== "{" && tokens[open].text !== ";") open += 1;
    const end = tokens[open]?.text === "{" ? closing(tokens, open) : -1;
    if (end < 0) continue;
    const classPaths = mappingPaths(tokens, annotations.find(item => item.name === "RequestMapping" || item.name === "Path" || micronaut && item.name === "Controller"));
    const router = `${source.path}#class:${className}`;
    for (const path of classPaths.length ? classPaths : [""]) context.mount("jvm:application", router, path);
    for (const declaration of source.declarations) {
      if (declaration.start <= open || declaration.end > end || declaration.owner !== className) continue;
      const own = annotationsBefore(tokens, declaration.start);
      // Spring's handler for a request no mapping matched: `@ExceptionHandler(NoHandlerFoundException.class)`.
      const notFound = own.find(item => item.name === "ExceptionHandler" && item.args.some(range => tokens.slice(range[0], range[1]).some(token => /^No(?:Handler|Resource)FoundException$/u.test(token.text))));
      if (notFound) context.fallback(source, "jvm:unmatched", notFound.at, { symbol: `${className}.${declaration.name}`, ref: span(source.path, declaration) }, "spring");
      const route = methodRoute(tokens, own, micronaut);
      if (!route) continue;
      const at = own.find(item => item.name === route.annotation)?.at ?? declaration.start;
      for (const path of route.paths.length ? route.paths : [""]) context.declare(source, router, route.methods, path, at, { symbol: `${className}.${declaration.name}`, ref: span(source.path, declaration) }, micronaut ? "micronaut" : route.annotation in springMethods || route.annotation === "RequestMapping" ? "spring" : "jax-rs");
    }
  }
}

/** The annotations directly before a declaration, past modifiers and other annotations. */
function annotationsBefore(tokens, index) {
  const found = [];
  let at = index - 1;
  const modifiers = new Set(["public", "private", "protected", "static", "final", "abstract", "open", "data", "suspend", "override", "fun", "synchronized", "internal", "sealed", "inline"]);
  // Return types and generic parameters between annotations and the name.
  for (let guard = 0; at >= 0 && guard < 400; guard += 1) {
    const token = tokens[at];
    if (token.text === ")") {
      let open = at, depth = 0;
      for (; open >= 0; open -= 1) { if (tokens[open].text === ")") depth += 1; if (tokens[open].text === "(" && --depth === 0) break; }
      const name = tokens[open - 1];
      if (name?.kind === "id" && tokens[open - 2]?.text === "@") { found.push({ name: name.text, args: argumentsOf(tokens, open), at: open - 1 }); at = open - 3; continue; }
      if (name?.kind === "id" && tokens[open - 2]?.text === "." && tokens[open - 4]?.text === "@") { found.push({ name: name.text, args: argumentsOf(tokens, open), at: open - 1 }); at = open - 5; continue; }
      break;
    }
    if (token.kind === "id" && tokens[at - 1]?.text === "@") { found.push({ name: token.text, args: [], at }); at -= 2; continue; }
    if (token.kind === "id" && tokens[at - 1]?.text === "." && tokens[at - 3]?.text === "@") { found.push({ name: token.text, args: [], at }); at -= 4; continue; }
    if (token.kind === "id" && (modifiers.has(token.text) || /^[A-Z]/u.test(token.text) || ["void", "int", "long", "boolean", "String"].includes(token.text))) { at -= 1; continue; }
    if ([">", "<", ",", "?", "[", "]", ".", ":"].includes(token.text) || token.kind === "id") { at -= 1; continue; }
    break;
  }
  return found;
}

function mappingPaths(tokens, annotation) {
  if (!annotation || !annotation.args.length) return [];
  const named = namedArgument(tokens, annotation.args, "value") ?? namedArgument(tokens, annotation.args, "path");
  const positional = annotation.args.find(range => tokens[range[0]]?.kind === "str" || tokens[range[0]]?.text === "{" || tokens[range[0]]?.text === "[" || tokens[range[0]]?.text === "arrayOf");
  return literalsOf(tokens, named ?? positional);
}

function methodRoute(tokens, annotations, micronaut) {
  const path = annotations.find(item => item.name === "Path");
  for (const annotation of annotations) {
    const spring = springMethods[annotation.name];
    if (spring) return { methods: [spring], paths: mappingPaths(tokens, annotation), annotation: annotation.name };
    if (annotation.name === "RequestMapping") {
      const range = namedArgument(tokens, annotation.args, "method");
      const methods = range ? tokens.slice(range[0], range[1]).filter(token => token.kind === "id" && jaxMethods.has(token.text)).map(token => methodNamed(token.text)) : [];
      return { methods: methods.length ? methods : ["ANY"], paths: mappingPaths(tokens, annotation), annotation: annotation.name };
    }
    if (jaxMethods.has(annotation.name) && annotation.args.length === 0) return { methods: [methodNamed(annotation.name)], paths: mappingPaths(tokens, path), annotation: annotation.name };
    const micro = micronaut ? micronautMethods[annotation.name] : undefined;
    if (micro) return { methods: [micro], paths: mappingPaths(tokens, annotation), annotation: annotation.name };
  }
  return null;
}
