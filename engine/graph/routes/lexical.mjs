import { extname } from "node:path";

const extensions = {
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".ts": "javascript", ".tsx": "javascript", ".mts": "javascript", ".cts": "javascript",
  ".py": "python", ".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".cs": "csharp", ".go": "go", ".rb": "ruby", ".php": "php", ".rs": "rust",
};

export function languageOf(path) {
  return extensions[extname(path).toLowerCase()] ?? null;
}

const multi = ["...", "::", "=>", "->", "?.", "..", "==", "!=", "<=", ">=", "&&", "||", ":=", "+=", "-=", "**", "??"];

export function tokenize(content, language) {
  const tokens = [];
  const hash = language === "python" || language === "ruby" || language === "php";
  const slash = language !== "python" && language !== "ruby";
  let line = 1;
  let index = 0;
  const advance = (to) => { for (let at = index; at < to; at += 1) if (content.charCodeAt(at) === 10) line += 1; index = to; };
  const push = (token, start, startLine) => tokens.push({ ...token, at: start, line: startLine });
  while (index < content.length) {
    const char = content[index], next = content[index + 1] ?? "";
    if (char === "\n" || char === " " || char === "\t" || char === "\r") { advance(index + 1); continue; }
    const start = index, startLine = line;
    if (slash && char === "/" && next === "/" || hash && char === "#" && !(language === "php" && next === "[")) {
      const end = content.indexOf("\n", index); advance(end < 0 ? content.length : end); continue;
    }
    if (slash && char === "/" && next === "*") {
      let depth = 1, at = index + 2;
      while (at < content.length && depth > 0) {
        if (content.startsWith("*/", at)) { depth -= 1; at += 2; }
        else if (language === "rust" && content.startsWith("/*", at)) { depth += 1; at += 2; }
        else at += 1;
      }
      advance(at); continue;
    }
    if (language === "ruby" && char === "=" && content.startsWith("=begin", index) && (index === 0 || content[index - 1] === "\n")) {
      const end = content.indexOf("\n=end", index); advance(end < 0 ? content.length : end + 5); continue;
    }
    if (language === "python" && /[rbfuRBFU]/u.test(char)) {
      const prefix = /^[rbfuRBFU]{1,2}(?=["'])/u.exec(content.slice(index, index + 3));
      if (prefix) { const scanned = scanString(content, index + prefix[0].length, language, prefix[0].toLowerCase().includes("r"));
        push({ kind: "str", text: content.slice(start, scanned.end), value: scanned.value, ...(prefix[0].toLowerCase().includes("f") && scanned.value.includes("{") ? { dynamic: true } : {}) }, start, startLine);
        advance(scanned.end); continue; }
    }
    if (language === "rust" && (char === "r" || char === "b") && /^(?:br|r|b)#*"/u.test(content.slice(index, index + 8))) {
      const match = /^(?:br|r|b)(#*)"/u.exec(content.slice(index, index + 8));
      if (match[0].startsWith("b") && !match[0].startsWith("br")) { const scanned = scanString(content, index + 1, language, false); push({ kind: "str", text: content.slice(start, scanned.end), value: scanned.value }, start, startLine); advance(scanned.end); continue; }
      const close = `"${match[1]}`;
      const end = content.indexOf(close, index + match[0].length);
      const stop = end < 0 ? content.length : end + close.length;
      push({ kind: "str", text: content.slice(start, stop), value: content.slice(index + match[0].length, end < 0 ? content.length : end) }, start, startLine);
      advance(stop); continue;
    }
    if (language === "csharp" && (char === "@" || char === "$") && (next === "\"" || (next === "@" || next === "$") && content[index + 2] === "\"")) {
      const verbatim = content.slice(index, index + 3).includes("@");
      const quote = content.indexOf("\"", index);
      const scanned = scanString(content, quote, language, verbatim);
      push({ kind: "str", text: content.slice(start, scanned.end), value: scanned.value, ...(content.slice(index, quote).includes("$") ? { dynamic: true } : {}) }, start, startLine);
      advance(scanned.end); continue;
    }
    if (char === "\"" || char === "'" || char === "`" && (language === "javascript" || language === "go")) {
      if (char === "'" && (language === "rust" || language === "java" || language === "kotlin" || language === "csharp" || language === "go")) {
        const literal = /^'(?:\\.[^']{0,8}|[^'\\\n])'/u.exec(content.slice(index, index + 12));
        if (!literal) { push({ kind: "op", text: "'", value: "'" }, start, startLine); advance(index + 1); continue; }
        push({ kind: "str", text: literal[0], value: literal[0].slice(1, -1) }, start, startLine); advance(index + literal[0].length); continue;
      }
      const scanned = scanString(content, index, language, char === "`" && language === "go");
      push({ kind: "str", text: content.slice(start, scanned.end), value: scanned.value, ...(scanned.dynamic ? { dynamic: true } : {}) }, start, startLine);
      advance(scanned.end); continue;
    }
    if (language === "javascript" && char === "/" && regexAllowed(tokens.at(-1))) {
      const end = scanRegex(content, index);
      if (end > index) { push({ kind: "op", text: "/regex/", value: content.slice(index, end) }, start, startLine); advance(end); continue; }
    }
    if (language === "ruby" && char === "%" && /^%[iwIW][[({<]/u.test(content.slice(index, index + 3))) {
      const open = content[index + 2], close = ({ "[": "]", "(": ")", "{": "}", "<": ">" })[open];
      const end = content.indexOf(close, index + 3);
      const stop = end < 0 ? content.length : end + 1;
      push({ kind: "words", text: content.slice(start, stop), value: content.slice(index + 3, end < 0 ? content.length : end).trim().split(/\s+/u).filter(Boolean).join(" ") }, start, startLine);
      advance(stop); continue;
    }
    if (language === "ruby" && char === ":" && next !== ":" && /[A-Za-z_]/u.test(next) && !/[\w:]/u.test(content[index - 1] ?? "")) {
      const match = /^:([A-Za-z_]\w*[?!=]?)/u.exec(content.slice(index, index + 128));
      push({ kind: "sym", text: match[0], value: match[1] }, start, startLine); advance(index + match[0].length); continue;
    }
    const named = /[A-Za-z_$@]/u.test(char) && !(char === "@" && language !== "ruby") && !(char === "$" && language !== "javascript" && language !== "php")
      && (language === "ruby" ? /^@{0,2}[A-Za-z_]\w*[?!]?/u : /^[A-Za-z_$][\w$]*/u).exec(content.slice(index, index + 256));
    if (named) {
      let text = named[0];
      if (language === "ruby" && text.endsWith("?") && content[index + text.length] === ":") text = text.slice(0, -1);
      if (language === "ruby" && content[index + text.length] === ":" && content[index + text.length + 1] !== ":") {
        push({ kind: "label", text: `${text}:`, value: text }, start, startLine); advance(index + text.length + 1); continue;
      }
      push({ kind: "id", text, value: text }, start, startLine); advance(index + text.length); continue;
    }
    if (/[0-9]/u.test(char)) {
      const match = /^[0-9][\w.]*/u.exec(content.slice(index, index + 64));
      push({ kind: "num", text: match[0], value: match[0] }, start, startLine); advance(index + match[0].length); continue;
    }
    const op = multi.find(item => content.startsWith(item, index)) ?? char;
    push({ kind: "op", text: op, value: op }, start, startLine); advance(index + op.length);
  }
  return tokens;
}

function scanString(content, open, language, raw) {
  const quote = content[open];
  const triple = (language === "python" || language === "kotlin" || language === "java") && content.startsWith(quote.repeat(3), open);
  const delimiter = triple ? quote.repeat(3) : quote;
  let value = "", dynamic = false, at = open + delimiter.length;
  while (at < content.length) {
    if (content.startsWith(delimiter, at)) {
      if (raw && language === "csharp" && content[at + 1] === "\"") { value += "\""; at += 2; continue; }
      return { end: at + delimiter.length, value, dynamic };
    }
    const char = content[at];
    if (char === "\n" && !triple && quote !== "`" && !(language === "ruby" || language === "php" || raw && language === "csharp")) return { end: at, value, dynamic };
    if (char === "\\" && !raw) { value += content[at + 1] ?? ""; at += 2; continue; }
    if (quote === "`" && language === "javascript" && content.startsWith("${", at)) {
      dynamic = true;
      let depth = 1, scan = at + 2;
      while (scan < content.length && depth > 0) { if (content[scan] === "{") depth += 1; else if (content[scan] === "}") depth -= 1; scan += 1; }
      value += content.slice(at, scan); at = scan; continue;
    }
    if (quote === "\"" && (language === "ruby" && content.startsWith("#{", at) || language === "kotlin" && /^\$[{A-Za-z_]/u.test(content.slice(at, at + 2))
      || language === "php" && /^\$[A-Za-z_{]/u.test(content.slice(at, at + 2)))) dynamic = true;
    value += char; at += 1;
  }
  return { end: content.length, value, dynamic };
}

function regexAllowed(previous) {
  if (!previous) return true;
  if (previous.kind === "op") return ![")", "]", "}"].includes(previous.text);
  return previous.kind === "id" && ["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "instanceof", "yield", "await"].includes(previous.text);
}

function scanRegex(content, open) {
  let at = open + 1, klass = false;
  while (at < content.length) {
    const char = content[at];
    if (char === "\n") return -1;
    if (char === "\\") { at += 2; continue; }
    if (char === "[") klass = true;
    else if (char === "]") klass = false;
    else if (char === "/" && !klass) { at += 1; while (/[a-z]/u.test(content[at] ?? "")) at += 1; return at; }
    at += 1;
  }
  return -1;
}

const pairs = { "(": ")", "[": "]", "{": "}" };

/** The index of the bracket closing the one at `open`, or -1. */
export function closing(tokens, open) {
  const opener = tokens[open]?.text;
  const closer = opener ? pairs[opener] : undefined;
  if (!closer) return -1;
  let depth = 0;
  for (let index = open; index < tokens.length; index += 1) {
    const text = tokens[index].text;
    if (text === opener) depth += 1;
    else if (text === closer && --depth === 0) return index;
  }
  return -1;
}

/** The top-level comma-separated ranges `[start, end)` between a bracket and its match. */
export function argumentsOf(tokens, open) {
  const end = closing(tokens, open);
  if (end < 0) return [];
  const result = [];
  let depth = 0, start = open + 1;
  for (let index = open + 1; index < end; index += 1) {
    const text = tokens[index].text;
    if (text === "(" || text === "[" || text === "{") depth += 1;
    else if (text === ")" || text === "]" || text === "}") depth -= 1;
    else if (text === "," && depth === 0) { result.push([start, index]); start = index + 1; }
  }
  if (start < end) result.push([start, end]);
  return result;
}

/** A range's literal string: one string token, or several joined by `+`/`.`. */
export function literalOf(tokens, range) {
  if (!range || range[1] <= range[0]) return null;
  let value = "";
  for (let index = range[0]; index < range[1]; index += 1) {
    const token = tokens[index];
    if ((index - range[0]) % 2 === 1) { if (token.text !== "+" && token.text !== ".") return null; continue; }
    if (token.kind !== "str" || token.dynamic) return null;
    value += token.value;
  }
  return value;
}

/** A named argument's range in a call (`prefix="/api"`, `prefix: "/api"`, `'prefix' => 'api'`, `path = "/x"`). */
export function namedArgument(tokens, args, name) {
  for (const [start, end] of args) {
    const first = tokens[start];
    if (!first) continue;
    if (first.kind === "label" && first.value === name) return [start + 1, end];
    if ((first.kind === "id" || first.kind === "str") && first.value === name && [":", "=", "=>"].includes(tokens[start + 1]?.text ?? "")) return [start + 2, end];
    if (first.kind === "sym" && first.value === name && tokens[start + 1]?.text === "=>") return [start + 2, end];
  }
  return undefined;
}

/** The string literals of a range: one literal, or a bracketed list of them. */
export function literalsOf(tokens, range) {
  if (!range) return [];
  const single = literalOf(tokens, range);
  if (single !== null) return [single];
  const open = tokens[range[0]]?.text;
  if (open === "[" || open === "{" || open === "(" || tokens[range[0]]?.text === "arrayOf" || tokens[range[0]]?.text === "new") {
    const values = [];
    for (let index = range[0]; index < range[1]; index += 1) {
      const token = tokens[index];
      if (token.kind === "str" && !token.dynamic) values.push(token.value);
      else if (token.kind === "sym") values.push(token.value);
      else if (token.kind === "words") values.push(...token.value.split(" "));
    }
    return values;
  }
  if (tokens[range[0]]?.kind === "sym") return [tokens[range[0]].value];
  if (tokens[range[0]]?.kind === "words") return tokens[range[0]].value.split(" ");
  return [];
}

const braceKeywords = new Set(["if", "for", "while", "switch", "catch", "return", "new", "else", "synchronized", "using", "lock", "foreach", "when", "try", "do", "throw", "sizeof", "typeof", "nameof", "match", "loop", "await", "yield", "base", "this", "super", "fixed", "checked", "unchecked", "default", "function", "fn", "func", "def", "elif", "assert", "in", "is", "as"]);

/** Function and method declarations with their spans. */
export function declarations(tokens, language, content) {
  if (language === "python") return pythonDeclarations(tokens, content);
  if (language === "ruby") return rubyDeclarations(tokens);
  const found = [];
  const owners = [];
  for (let index = 0; index < tokens.length; index += 1) {
    while (owners.length && index > owners.at(-1).end) owners.pop();
    const token = tokens[index];
    const previous = tokens[index - 1];
    if (token.kind === "id" && ["class", "interface", "object", "struct", "record", "trait", "enum", "impl", "module", "namespace"].includes(token.text) && previous?.text !== "." && previous?.text !== "::") {
      let name = null, at = index + 1;
      if (token.text === "impl") {
        // impl<T> Trait for Type { the type after `for`, else the first path.
        const open = tokens.findIndex((item, position) => position > index && item.text === "{");
        if (open < 0) continue;
        const header = tokens.slice(index + 1, open);
        const forAt = header.findIndex(item => item.text === "for");
        const names = (forAt >= 0 ? header.slice(forAt + 1) : header).filter(item => item.kind === "id" && !["dyn", "mut", "where"].includes(item.text) && !/^[A-Z]$/u.test(item.text));
        name = names[0]?.text ?? null;
        at = open;
      } else {
        while (tokens[at]?.kind === "id" && ["data", "sealed", "abstract", "final", "open", "inner", "companion", "static", "partial", "public", "private"].includes(tokens[at].text)) at += 1;
        name = tokens[at]?.kind === "id" ? tokens[at].text : null;
        const header = at;
        while (at < tokens.length && tokens[at].text !== "{" && tokens[at].text !== ";" && at - index < 200
          && !(at > header && tokens[at].kind === "id" && ["class", "fun", "interface", "object", "def", "func", "fn"].includes(tokens[at].text))) at += 1;
      }
      if (name && tokens[at]?.text === "{") { const end = closing(tokens, at); if (end > 0) owners.push({ name, end }); }
      continue;
    }
    const keyword = language === "kotlin" ? "fun" : language === "rust" ? "fn" : language === "go" ? "func" : language === "php" || language === "javascript" ? "function" : null;
    let nameAt = -1, parametersAt = -1, owner = owners.at(-1)?.name ?? null;
    if (keyword && token.text === keyword && token.kind === "id") {
      let at = index + 1;
      if (language === "go" && tokens[at]?.text === "(") {
        const close = closing(tokens, at);
        const receiver = tokens.slice(at + 1, close).filter(item => item.kind === "id");
        owner = receiver.at(-1)?.text ?? owner;
        at = close + 1;
      }
      if (language === "kotlin" && tokens[at]?.text === "<") { while (at < tokens.length && tokens[at].text !== ">") at += 1; at += 1; }
      if (language === "kotlin" && tokens[at + 1]?.text === ".") at += 2;
      if (language === "javascript" && tokens[at]?.text === "*") at += 1;
      if (tokens[at]?.kind === "id") { nameAt = at; at += 1; }
      if (language === "rust" && tokens[at]?.text === "<") { let depth = 0; for (; at < tokens.length; at += 1) { if (tokens[at].text === "<") depth += 1; if (tokens[at].text === ">" && --depth === 0) { at += 1; break; } } }
      if (tokens[at]?.text === "(") parametersAt = at;
      if (nameAt < 0 && language !== "javascript" && language !== "php") continue;
    } else if ((language === "java" || language === "csharp" || language === "javascript" || language === "kotlin") && token.kind === "id" && tokens[index + 1]?.text === "(" && owners.length
      && !braceKeywords.has(token.text) && previous?.text !== "." && previous?.text !== "new" && previous?.text !== "?.") {
      // A method: `Type name(params) [throws X] {` inside a class body.
      if (previous && previous.kind === "op" && ![";", "{", "}", ">", "]", ")", "*"].includes(previous.text)) continue;
      nameAt = index; parametersAt = index + 1;
    }
    if (parametersAt < 0) continue;
    const close = closing(tokens, parametersAt);
    if (close < 0) continue;
    let body = close + 1;
    while (body < tokens.length && body - close < 64 && tokens[body].text !== "{" && tokens[body].text !== ";" && !(tokens[body].text === "=>" && language === "javascript")
      && !(tokens[body].text === "=" && (language === "kotlin" || language === "csharp")) && !(language === "csharp" && tokens[body].text === "=>")) body += 1;
    const expression = language === "csharp" && tokens[body]?.text === "=>";
    if (tokens[body]?.text !== "{" && !expression) continue;
    let end = expression ? body : closing(tokens, body);
    if (expression) { let depth = 0; for (; end < tokens.length; end += 1) { const text = tokens[end].text; if ("([{".includes(text)) depth += 1; else if (")]}".includes(text)) depth -= 1; else if (text === ";" && depth <= 0) break; } }
    if (end < 0) continue;
    const params = argumentsOf(tokens, parametersAt).map(([start, stop]) => parameterName(tokens, start, stop, language)).filter((value) => Boolean(value));
    found.push({ name: nameAt >= 0 ? tokens[nameAt].text : "", owner, line: tokens[index].line, endLine: tokens[end].line, start: index, end, bodyStart: body, params });
  }
  return found;
}

function parameterName(tokens, start, stop, language) {
  const ids = tokens.slice(start, stop).filter(item => item.kind === "id" && !["this", "mut", "ref", "out", "in", "params", "final", "val", "var", "readonly", "public", "private", "protected"].includes(item.text));
  if (!ids.length) return null;
  const colon = tokens.slice(start, stop).findIndex(item => item.text === ":");
  if (language === "go") return ids[0].text;
  if (language === "php") return ids.find(item => item.text.startsWith("$"))?.text ?? null;
  if (language === "rust" || language === "kotlin" || language === "javascript") return colon > 0 ? tokens[start + colon - 1].text : ids[0].text;
  // Java and C#: the identifier after the type, before any default.
  const equals = tokens.slice(start, stop).findIndex(item => item.text === "=");
  const before = (equals >= 0 ? tokens.slice(start, start + equals) : tokens.slice(start, stop)).filter(item => item.kind === "id");
  return before.at(-1)?.text ?? null;
}

function pythonDeclarations(tokens, content) {
  const lines = content.split("\n");
  const indent = (line) => (lines[line - 1] ?? "").match(/^\s*/u)[0].replace(/\t/gu, "    ").length;
  const blockEnd = (line) => {
    const base = indent(line);
    let end = line;
    let open = 0;
    for (let at = line; at <= lines.length; at += 1) {
      const text = lines[at - 1];
      if (at > line && open <= 0 && text.trim() && indent(at) <= base && !/^\s*[)\]}]/u.test(text)) break;
      if (text.trim()) end = at;
      for (const char of text.replace(/#.*$/u, "")) open += char === "(" || char === "[" ? 1 : char === ")" || char === "]" ? -1 : 0;
    }
    return end;
  };
  const classes = [];
  const found = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id" || (token.text !== "def" && token.text !== "class")) continue;
    const startOfLine = index === 0 || tokens[index - 1].line !== token.line || tokens[index - 1].text === "async";
    if (!startOfLine || tokens[index + 1]?.kind !== "id") continue;
    while (classes.length && token.line > classes.at(-1).end) classes.pop();
    const end = blockEnd(token.line);
    if (token.text === "class") { classes.push({ name: tokens[index + 1].text, indent: indent(token.line), end }); continue; }
    const owner = classes.length && indent(token.line) > classes.at(-1).indent ? classes.at(-1).name : null;
    const open = index + 2;
    const params = tokens[open]?.text === "(" ? argumentsOf(tokens, open).map(([start]) => tokens[start]?.kind === "id" ? tokens[start].text : tokens[start + 1]?.text ?? "").filter(Boolean) : [];
    let last = index;
    while (last + 1 < tokens.length && tokens[last + 1].line <= end) last += 1;
    found.push({ name: tokens[index + 1].text, owner, line: token.line, endLine: end, start: index, end: last, bodyStart: index, params });
  }
  return found;
}

const rubyOpeners = new Set(["def", "class", "module", "if", "unless", "while", "until", "case", "begin", "for"]);

function rubyDeclarations(tokens) {
  const found = [];
  const stack = [];
  const owners = () => stack.filter(item => (item.kind === "class" || item.kind === "module") && item.name).map(item => item.name);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "id") continue;
    const previous = tokens[index - 1];
    const statementStart = !previous || previous.line !== token.line || previous.text === ";" || previous.text === "=" || previous.text === "(" || previous.text === "||=";
    if (token.text === "do" || token.text === "end" && previous?.text === ".") { if (token.text === "do") stack.push({ kind: "do", name: null, index }); continue; }
    if (rubyOpeners.has(token.text) && (statementStart || token.text === "def" || token.text === "class" || token.text === "module") && previous?.text !== ".") {
      if (token.text === "def" && rubyEndless(tokens, index)) continue;
      if (token.text === "class" && tokens[index + 1]?.text === "<<") { stack.push({ kind: "class", name: null, index }); continue; }
      let name = null;
      if (token.text === "def") {
        let at = index + 1;
        if (tokens[at]?.text === "self" && tokens[at + 1]?.text === ".") at += 2;
        name = tokens[at]?.kind === "id" || tokens[at]?.kind === "op" ? tokens[at].text : null;
      } else if (token.text === "class" || token.text === "module") {
        let at = index + 1; const parts = [];
        while (tokens[at]?.kind === "id") { parts.push(tokens[at].text); if (tokens[at + 1]?.text !== "::") break; at += 2; }
        name = parts.join("::") || null;
      }
      stack.push({ kind: token.text, name, index });
      continue;
    }
    if (token.text === "end" && previous?.text !== "." ) {
      const open = stack.pop();
      if (!open || open.kind !== "def" || !open.name) continue;
      // Each parameter's own name, past `self.` and the method name, `*`/`&` markers and default values.
      let name = open.index + 1;
      if (tokens[name]?.text === "self" && tokens[name + 1]?.text === ".") name += 2;
      const line = tokens[open.index].line;
      const params = [];
      if (tokens[name + 1]?.text === "(") {
        for (const [from, to] of argumentsOf(tokens, name + 1)) { const id = tokens.slice(from, to).find(item => item.kind === "id" || item.kind === "label"); if (id) params.push(id.kind === "label" ? id.value : id.text); }
      } else {
        let expecting = true;
        for (let at = name + 1; at < index && tokens[at].line === line; at += 1) {
          const item = tokens[at];
          if (item.text === ",") expecting = true;
          else if (expecting && (item.kind === "id" || item.kind === "label")) { params.push(item.kind === "label" ? item.value : item.text); expecting = false; }
        }
      }
      found.push({ name: open.name, owner: owners().join("::") || null, line: tokens[open.index].line, endLine: token.line, start: open.index, end: index, bodyStart: open.index, params });
    }
  }
  return found;
}

function rubyEndless(tokens, index) {
  // `def name = expression` and `def name(args) = expression` have no `end`.
  let at = index + 2;
  if (tokens[at]?.text === "(") at = closing(tokens, at) + 1;
  return tokens[at]?.text === "=" && tokens[at].line === tokens[index].line;
}
