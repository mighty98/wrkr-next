import { closing, literalsOf, namedArgument } from "./lexical.mjs";
import { declared, joinPath, methodNamed, span } from "./engine.mjs";

const verbs = new Set(["get", "post", "put", "patch", "delete", "match", "options", "head"]);
const actions = [
  { action: "index", methods: ["GET"], suffix: "", member: false }, { action: "create", methods: ["POST"], suffix: "", member: false },
  { action: "new", methods: ["GET"], suffix: "/new", member: false }, { action: "show", methods: ["GET"], suffix: "", member: true },
  { action: "edit", methods: ["GET"], suffix: "/edit", member: true }, { action: "update", methods: ["PATCH", "PUT"], suffix: "", member: true },
  { action: "destroy", methods: ["DELETE"], suffix: "", member: true },
];

export function rubyRoutes(source, context) {
  if (/(?:^|\/)config\/routes(?:\.rb|\/[^/]+\.rb)$/u.test(source.path) && /\broutes\.draw\b|^\s*(?:resources?|namespace|scope|get|post)\b/mu.test(source.content)) {
    if (source.path.includes("config/routes/")) return;
    const rails = new Rails(source, context);
    rails.block(0, source.tokens.length, { path: "", module: [], controller: null, nested: null, on: null });
    return;
  }
  if (/\bSinatra\b|require\s+["']sinatra/u.test(source.content)) sinatra(source, context);
}

/** One statement per line: a name, its arguments up to the line's end (or a `do` block), and the block. */
function statements(tokens, from, to) {
  const found = [];
  let index = from;
  while (index < to) {
    const token = tokens[index];
    if (token.kind !== "id" || token.text === "end") { index += 1; continue; }
    const args = [];
    let at = index + 1, start = at, depth = 0;
    const parenthesized = tokens[at]?.text === "(" && tokens[at].at === token.at + token.text.length;
    if (parenthesized) { const close = closing(tokens, at); start = at + 1; depth = 0; for (let item = at + 1; item < close; item += 1) { const text = tokens[item].text; if ("([{".includes(text)) depth += 1; else if (")]}".includes(text)) depth -= 1; else if (text === "," && depth === 0) { args.push([start, item]); start = item + 1; } } if (start < close) args.push([start, close]); at = close + 1; }
    else {
      for (; at < to; at += 1) {
        const item = tokens[at];
        const previous = tokens[at - 1];
        if (depth === 0 && item.line !== previous.line && previous.text !== "," && previous.text !== "=>" && previous.text !== "\\") break;
        if (depth === 0 && (item.text === "do" || item.text === "{" && tokens[at + 1]?.text === "|")) break;
        if ("([{".includes(item.text)) depth += 1;
        else if (")]}".includes(item.text)) depth -= 1;
        else if (item.text === "," && depth === 0) { args.push([start, at]); start = at + 1; }
      }
      if (start < at) args.push([start, at]);
    }
    let block = null, end = at;
    if (tokens[at]?.text === "do" && tokens[at].line === tokens[at - 1]?.line) {
      const close = blockEnd(tokens, at);
      block = [at + 1, close];
      end = close + 1;
    } else if (tokens[at]?.text === "{" && tokens[at].line === tokens[at - 1]?.line && (parenthesized || tokens[at + 1]?.text === "|")) {
      // A brace block: `get("/x") { … }`, `send(verb, path) { |x| … }`.
      const close = closing(tokens, at);
      if (close > at) { block = [at + 1, close]; end = close + 1; }
    }
    found.push({ name: token.text, at: index, args, block, end });
    index = Math.max(end, index + 1);
  }
  return found;
}

/** The `end` matching a `do`, counting nested blocks and line-leading keywords. */
export function blockEnd(tokens, open) {
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id" || tokens[index - 1]?.text === ".") continue;
    const leading = tokens[index - 1]?.line !== token.line || tokens[index - 1]?.text === "=";
    if (token.text === "do" || leading && ["if", "unless", "case", "begin", "def", "class", "module", "while", "until"].includes(token.text)) depth += 1;
    else if (token.text === "end" && --depth === 0) return index;
  }
  return tokens.length;
}

class Rails {
  #source;
  #context;
  #concerns = new Map();
  #apiOnly;

  constructor(source, context) {
    this.#source = source;
    this.#context = context;
    this.#apiOnly = [...context.sources.values()].some(item => /(?:^|\/)config\/application\.rb$/u.test(item.path) && /config\.api_only\s*=\s*true/u.test(item.content));
  }

  block(from, to, scope, sourceOverride) {
    const source = sourceOverride ?? this.#source;
    const tokens = source.tokens;
    for (const statement of statements(tokens, from, to)) {
      const option = (name) => namedArgument(tokens, statement.args, name);
      const text = (range) => range ? literalsOf(tokens, range)[0] ?? null : null;
      const first = statement.args[0] && !(tokens[statement.args[0][0]]?.kind === "label") ? statement.args[0] : undefined;
      const inner = statement.block;
      switch (statement.name) {
        case "draw": {
          const name = text(first);
          const file = name ? this.#context.sources.get(`${source.path.replace(/routes\.rb$/u, "")}routes/${name}.rb`) : undefined;
          if (file) this.block(0, file.tokens.length, scope, file);
          break;
        }
        case "namespace": {
          const name = text(first);
          if (!name || !inner) break;
          const path = text(option("path")) ?? name;
          this.block(inner[0], inner[1], { ...scope, path: joinPath(scope.path, path), module: [...scope.module, ...(text(option("module")) ?? name).split("/")], nested: null }, sourceOverride);
          break;
        }
        case "scope": {
          if (!inner) break;
          const path = text(first) ?? text(option("path"));
          const module = text(option("module"));
          const controller = text(option("controller"));
          this.block(inner[0], inner[1], { ...scope, path: path ? joinPath(scope.path, optional(path)) : scope.path, module: module ? [...scope.module, ...module.split("/")] : scope.module, controller: controller ?? scope.controller }, sourceOverride);
          break;
        }
        case "controller": {
          const name = text(first);
          if (name && inner) this.block(inner[0], inner[1], { ...scope, controller: name }, sourceOverride);
          break;
        }
        case "constraints": case "defaults": case "with_options":
          if (inner) this.block(inner[0], inner[1], scope, sourceOverride);
          break;
        case "concern": {
          const name = text(first);
          if (name && inner) this.#concerns.set(name, inner);
          break;
        }
        case "concerns":
          for (const name of statement.args.flatMap(range => literalsOf(tokens, range))) { const body = this.#concerns.get(name); if (body) this.block(body[0], body[1], scope, sourceOverride); }
          break;
        case "member": case "collection":
          if (inner && scope.nested) this.block(inner[0], inner[1], { ...scope, path: statement.name === "member" ? scope.nested.member : scope.nested.base, on: statement.name }, sourceOverride);
          break;
        case "resources": case "resource":
          for (const name of statement.args.filter(range => tokens[range[0]]?.kind === "sym" || tokens[range[0]]?.kind === "str").flatMap(range => literalsOf(tokens, range)))
            this.resources(source, statement, name, statement.name === "resource", scope, option, sourceOverride);
          break;
        case "root": {
          const target = text(option("to")) ?? text(first);
          this.route(source, statement.at, ["GET"], joinPath(scope.path, "/"), target, scope);
          break;
        }
        default: {
          // `Rails.application.routes.draw do` and other wrappers: their block holds the routes.
          if (!verbs.has(statement.name)) { if (inner) this.block(inner[0], inner[1], scope, sourceOverride); break; }
          let methods = statement.name === "match" ? [] : [methodNamed(statement.name)];
          if (statement.name === "match") methods = literalsOf(tokens, option("via")).map(value => value === "all" ? "ANY" : methodNamed(value)).filter((value) => Boolean(value));
          if (!methods.length) break;
          const head = statement.args[0];
          if (!head) break;
          // `get "path" => "ctrl#action"`, `get "path", to: "ctrl#action"`, `get :action`.
          const arrow = tokens.slice(head[0], head[1]).findIndex(item => item.text === "=>");
          const pathToken = tokens[head[0]];
          const raw = pathToken.kind === "str" || pathToken.kind === "sym" ? pathToken.value : null;
          if (raw === null) break;
          const target = arrow >= 0 ? text([head[0] + arrow + 1, head[1]]) : text(option("to"));
          const on = text(option("on"));
          const action = text(option("action"));
          const base = scope.nested && !scope.on ? on === "collection" ? scope.nested.base : on === "member" ? scope.nested.member : scope.nested.member.replace(/\{id\}$/u, `{${singular(lastSegment(scope.nested.base))}_id}`) : scope.path;
          const path = joinPath(base, optional(raw));
          const controller = text(option("controller"));
          const resolved = target ?? (controller ? `${controller}#${action ?? raw}` : scope.nested ? `${scope.nested.controller}#${action ?? raw}` : scope.controller ? `${scope.controller}#${action ?? raw}` : raw.includes("/") ? `${raw.split("/").slice(0, -1).join("/")}#${raw.split("/").at(-1)}` : null);
          this.route(source, statement.at, methods, path, resolved, scope);
        }
      }
    }
  }

  resources(source, statement, name, singularResource, scope, option, sourceOverride) {
    const tokens = source.tokens;
    const only = option("only") ? literalsOf(tokens, option("only")) : null;
    const except = option("except") ? literalsOf(tokens, option("except")) : [];
    const segment = literalsOf(tokens, option("path"))[0] ?? name;
    const param = literalsOf(tokens, option("param"))[0] ?? "id";
    const controller = literalsOf(tokens, option("controller"))[0] ?? (singularResource ? plural(name) : name);
    const module = literalsOf(tokens, option("module"))[0];
    const own = { ...scope, module: module ? [...scope.module, module] : scope.module };
    const parent = scope.nested && !scope.on ? scope.nested.member.replace(/\{[^}]+\}$/u, `{${singular(lastSegment(scope.nested.base))}_id}`) : scope.path;
    const base = joinPath(parent, segment);
    const member = singularResource ? base : `${base}/{${param}}`;
    const file = this.#controller(own, controller);
    for (const item of actions) {
      if (singularResource && item.action === "index") continue;
      if (only ? !only.includes(item.action) : except.includes(item.action)) continue;
      if ((item.action === "new" || item.action === "edit") && (this.#apiOnly || file && !declared(file, item.action))) continue;
      if (file && !only && !declared(file, item.action) && !inheritedActions(file)) continue;
      this.route(source, statement.at, item.methods, `${item.member || singularResource ? member : base}${item.suffix}`, `${controller}#${item.action}`, own);
    }
    for (const concern of literalsOf(tokens, option("concerns"))) {
      const body = this.#concerns.get(concern);
      if (body) this.block(body[0], body[1], { ...own, path: base, nested: { base, member, controller }, on: null }, sourceOverride);
    }
    if (statement.block) this.block(statement.block[0], statement.block[1], { ...own, path: base, nested: { base, member, controller }, on: null }, sourceOverride);
  }

  route(source, at, methods, path, target, scope) {
    const [controller, action] = target?.includes("#") ? target.split("#") : [scope.controller, target];
    const file = controller ? this.#controller(scope, controller) : null;
    const declaration = file && action ? declared(file, action) : null;
    const symbol = controller && action ? `${[...(controller.startsWith("/") ? [] : scope.module), controller.replace(/^\//u, "")].join("/")}#${action}` : null;
    this.#context.declare(source, "rails:routes", methods, path, at, { symbol, ref: declaration && file ? span(file.path, declaration) : null }, "rails");
  }

  #controller(scope, controller) {
    const name = [...(controller.startsWith("/") ? [] : scope.module), controller.replace(/^\//u, "")].join("/");
    return [...this.#context.sources.values()].find(item => item.path.endsWith(`app/controllers/${name}_controller.rb`)) ?? null;
  }
}

function inheritedActions(file) {
  // A controller that includes or inherits actions it does not define (scaffold concerns, InheritedResources) keeps every route.
  return /\binherit_resources\b|<\s*InheritedResources::Base|\binclude\s+\w*(?:Actions|Crud)\b/u.test(file.content);
}

function optional(path) {
  return path.replace(/\([^()]*\)/gu, "");
}

function lastSegment(path) {
  return path.split("/").filter(Boolean).at(-1) ?? "";
}

function singular(name) {
  return name.endsWith("ies") ? `${name.slice(0, -3)}y` : name.endsWith("ses") || name.endsWith("xes") ? name.slice(0, -2) : name.endsWith("s") ? name.slice(0, -1) : name;
}

function plural(name) {
  return name.endsWith("y") && !/[aeiou]y$/u.test(name) ? `${name.slice(0, -1)}ies` : name.endsWith("s") ? name : `${name}s`;
}

function sinatra(source, context) {
  const tokens = source.tokens;
  const walk = (from, to, prefix) => {
    for (const statement of statements(tokens, from, to)) {
      const path = statement.args[0] ? literalsOf(tokens, statement.args[0])[0] ?? null : null;
      if (statement.name === "namespace" && path !== null && statement.block) { walk(statement.block[0], statement.block[1], joinPath(prefix, path)); continue; }
      // `not_found do … end`, `error 404 do … end`, `error Sinatra::NotFound do … end`.
      if (statement.block && (statement.name === "not_found" || statement.name === "error" && statement.args[0] && /^(?:404|Sinatra::NotFound|NotFound)$/u.test(tokens.slice(statement.args[0][0], statement.args[0][1]).map(token => token.text).join("")))) {
        context.fallback(source, "sinatra:application", statement.at, { symbol: null, ref: `${source.path}:${tokens[statement.at].line}-${tokens[statement.block[1]]?.line ?? tokens[statement.at].line}` }, "sinatra");
        continue;
      }
      // `send(:get, "/x") do … end` and `send(verb, path, &block)`: the verb is the first argument.
      const sent = (statement.name === "send" || statement.name === "public_send") && statement.args[0] ? literalsOf(tokens, statement.args[0])[0] ?? null : null;
      const verb = sent !== null && verbs.has(sent) ? sent : statement.name;
      const own = verb === statement.name ? path : statement.args[1] ? literalsOf(tokens, statement.args[1])[0] ?? null : null;
      const passed = verb !== statement.name && statement.args.slice(2).some(range => tokens[range[0]]?.text === "&");
      if (["class", "module"].includes(statement.name) || statement.block && !verbs.has(verb)) { if (statement.block) walk(statement.block[0], statement.block[1], prefix); continue; }
      const method = verbs.has(verb) && verb !== "match" ? methodNamed(verb) : null;
      if (!method || own === null || !statement.block && !passed || !own.startsWith("/")) continue;
      context.declare(source, "sinatra:application", [method], joinPath(prefix, own), statement.at,
        statement.block ? { symbol: null, ref: `${source.path}:${tokens[statement.at].line}-${tokens[statement.block[1]]?.line ?? tokens[statement.at].line}` } : { symbol: null, ref: null }, "sinatra");
    }
  };
  // A class body (`class App < Sinatra::Base` … `end`) is not a block: its routes are top-level statements.
  walk(0, tokens.length, "");
}
