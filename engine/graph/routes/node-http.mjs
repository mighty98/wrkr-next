import { argumentsOf, closing } from "./lexical.mjs";
import { assignedName, chainAt, methodNamed } from "./engine.mjs";

/** Routes of a plain Node HTTP server, `createServer((req, res) => { if (req.method === "GET" && url.pathname === "/x") ... })`:
 * the statements at the top of the callback that ask for one method and one written path. Dispatch by anything else
 * stays unread. */
export function nodeHttpRoutes(source, context) {
  if (!/["'](?:node:)?https?["']/u.test(source.content)) return;
  const tokens = source.tokens;
  for (let index = 0; index < tokens.length; index += 1) {
    const chain = chainAt(tokens, index), call = chain?.links.at(chain.links[1]?.name === "createServer" ? 1 : 0);
    if (call?.name !== "createServer" || call.open === null || !call.args.length || !fromHttp(tokens, chain.links[0].name)) continue;
    const callback = callbackAt(tokens, call.args.at(-1));
    if (!callback) continue;
    const urls = new Set();
    for (let at = callback.open + 1; at < callback.close; at += 1) {
      const text = tokens[at].text;
      // `const url = new URL(req.url, base)`: its pathname is the request's path
      if (text === "new" && tokens[at + 1]?.text === "URL" && is(tokens, at + 3, callback.request, "url")) { const name = assignedName(tokens, at + 1); if (name) urls.add(name); }
      if (text === "if" && tokens[at + 1]?.text === "(") {
        const asked = condition(tokens, at + 2, closing(tokens, at + 1), callback.request, urls);
        if (asked) context.declare(source, `${source.path}#node-http:${call.at}`, [asked.method], asked.path, at, { symbol: null, ref: null }, "node:http", true);
        at = closing(tokens, at + 1);
      }
      if (tokens[at].text === "{") at = closing(tokens, at);
    }
  }
}

/** Whether a name of this file is Node's http module or its createServer. */
function fromHttp(tokens, name) {
  return tokens.some((token, at) => token.kind === "str" && /^(?:node:)?https?$/u.test(token.value)
    && (tokens[at - 1]?.text === "from" ? tokens.slice(Math.max(0, tokens.findLastIndex((item, i) => i < at && item.text === "import")), at) : tokens[at - 2]?.text === "require" ? tokens.slice(Math.max(0, tokens.findLastIndex((item, i) => i < at && ["const", "let", "var"].includes(item.text))), at) : []).some(item => item.text === name));
}

/** The body of an inline callback and the name of its request. */
function callbackAt(tokens, [from, to]) {
  let open = from;
  while (open < to && tokens[open].text !== "(") open += 1;
  const close = closing(tokens, open), body = tokens[close + 1]?.text === "=>" ? close + 2 : close + 1, request = tokens[argumentsOf(tokens, open)[0]?.[0]];
  return request?.kind === "id" && tokens[body]?.text === "{" && body < to ? { request: request.text, open: body, close: closing(tokens, body) } : null;
}

const is = (tokens, at, object, member) => tokens[at]?.text === object && tokens[at + 1]?.text === "." && tokens[at + 2]?.text === member;

/** `req.method === "GET" && url.pathname === "/x"`, in either order, and nothing else. */
function condition(tokens, from, to, request, urls) {
  const and = tokens.findIndex((token, at) => at >= from && at < to && token.text === "&&");
  if (and < 0) return null;
  let method = null, path = null;
  for (const [a, b] of [[from, and], [and + 1, to]]) {
    const text = tokens.slice(a, b).find(token => token.kind === "str" && !token.dynamic)?.value, left = tokens[a].kind === "str" ? b - 3 : a;
    if (text === undefined || !tokens.slice(a, b).some(token => token.text === "==" || token.text === "===") || b - a > 6) return null;
    if (is(tokens, left, request, "method")) method = methodNamed(text);
    else if ([...urls].some(url => is(tokens, left, url, "pathname"))) path = text;
  }
  return method && method !== "ANY" && path?.startsWith("/") ? { method, path } : null;
}
