/**
 * Lexical discovery of the constants one Ruby file calls methods on, and of
 * every use of each constant path in that file.
 *
 * Ruby has no import binding: `require` loads code that defines constants
 * globally, and the file's reference to a constant is the binding. A
 * constant path is exact only when every use in the file is a method call on
 * it (`Payments::Gateway.charge(...)` is the operation `charge`, `.new` is
 * `$new`) with a portable name, without a block, resolved in one lexical
 * context the guest can reproduce. Anything else makes it open: an
 * assignment or reopening, a use as a value, a setter, a block, reflection,
 * a non-portable method name, interpolation, or a file that rewrites
 * namespaces dynamically. Comments, strings, heredocs, symbols and regular
 * expressions are never read as code.
 */

export const RUBY_BINDING_FORMS = Object.freeze([
  {code: 'constant', detail: 'A constant path the file calls class-level methods on, resolved through the lexical nesting of its uses; calls from this file are cut.'},
]);
export const RUBY_OPEN_FINDINGS = Object.freeze([
  {code: 'reassigned-binding', detail: 'The file assigns, defines or reopens the constant (or its namespace).'},
  {code: 'binding-escapes', detail: 'The constant is used as a value (passed, stored, compared, rescued or included), so calls may happen where they cannot be seen.'},
  {code: 'receiver-attribute-write', detail: 'The file calls a setter on the constant.'},
  {code: 'block-argument', detail: 'A call through the constant takes a block, which no control can call.'},
  {code: 'dynamic-dispatch', detail: 'The file reaches the constant through reflection (send, public_send, method, instance_eval and the like).'},
  {code: 'operation-name-not-portable', detail: 'A method name ends in ?, ! or = or is otherwise not a portable operation name.'},
  {code: 'interpolation-use', detail: 'The constant appears inside string interpolation, which discovery does not analyse.'},
  {code: 'ambiguous-constant-lookup', detail: 'The constant is referenced from several lexical nestings that may resolve to different objects.'},
  {code: 'dynamic-namespace', detail: 'The file defines or looks up constants dynamically (eval, const_get, const_set, class_eval, binding).'},
]);

const REFLECTIVE = new Set(['send', 'public_send', '__send__', 'method', 'public_method', 'instance_method', 'define_method', 'define_singleton_method', 'instance_variable_get', 'instance_variable_set',
  'class_eval', 'module_eval', 'instance_eval', 'instance_exec', 'class_exec', 'const_get', 'const_set', 'remove_const', 'alias_method', 'extend', 'prepend', 'include', 'tap', 'then', 'yield_self']);
const DYNAMIC = new Set(['eval', 'instance_eval', 'class_eval', 'module_eval', 'const_get', 'const_set', 'remove_const', 'binding', 'const_missing']);
const OPENERS = new Set(['module', 'class', 'def', 'begin', 'case', 'do', 'for']);
const CONDITIONAL = new Set(['if', 'unless', 'while', 'until']);
const VALUE_END = new Set(['ident', 'const', 'number', 'string', 'symbol', 'ivar', 'regex']);
const SEGMENT = /^[A-Za-z_$][\w$]*$/u;

/** Tokens: {type: ident|const|keyword|number|string|symbol|ivar|regex|op|newline, value, line, interpolation?}. */
export function tokenizeRuby(text) {
  const tokens = [];
  const KEYWORDS = new Set(['BEGIN', 'END', 'alias', 'and', 'begin', 'break', 'case', 'class', 'def', 'defined?', 'do', 'else', 'elsif', 'end', 'ensure', 'false', 'for', 'if', 'in', 'module', 'next', 'nil', 'not', 'or', 'redo', 'rescue', 'retry', 'return', 'self', 'super', 'then', 'true', 'undef', 'unless', 'until', 'when', 'while', 'yield', '__FILE__', '__LINE__', '__dir__']);
  let index = 0, line = 1;
  const heredocs = [];
  const last = () => { for (let cursor = tokens.length - 1; cursor >= 0; cursor -= 1) return tokens[cursor]; return null; };
  const push = (type, value, extra = {}) => tokens.push({type, value, line, ...extra});
  const valueContext = () => {
    const previous = last();
    if (!previous || previous.type === 'newline') return false;
    if (previous.type === 'keyword') return ['end', 'self', 'true', 'false', 'nil', '__FILE__'].includes(previous.value);
    if (previous.type === 'op') return [')', ']', '}'].includes(previous.value);
    return VALUE_END.has(previous.type);
  };
  const readDelimited = (start, open) => {
    const pairs = {'(': ')', '[': ']', '{': '}', '<': '>'};
    const close = pairs[open] ?? open;
    let depth = 1, cursor = start, body = '';
    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '\\') { body += text.slice(cursor, cursor + 2); if (text[cursor + 1] === '\n') line += 1; cursor += 2; continue; }
      if (char === '\n') line += 1;
      if (pairs[open] && char === open) depth += 1;
      else if (char === close && --depth === 0) return {body, end: cursor + 1, terminated: true};
      body += char;
      cursor += 1;
    }
    return {body, end: cursor, terminated: false};
  };
  while (index < text.length) {
    const char = text[index];
    if (char === '\n') {
      push('newline', '\n');
      line += 1; index += 1;
      // Heredoc bodies start on the line after their opener.
      while (heredocs.length) {
        const doc = heredocs.shift();
        const startLine = line;
        let body = '';
        for (;;) {
          const end = text.indexOf('\n', index);
          const row = text.slice(index, end < 0 ? text.length : end);
          index = end < 0 ? text.length : end + 1;
          line += 1;
          if ((doc.squiggly ? row.trim() : row) === doc.id || (!doc.squiggly && doc.dash && row.trim() === doc.id)) break;
          body += `${row}\n`;
          if (end < 0) break;
        }
        doc.token.value = body;
        doc.token.interpolation = doc.interpolates ? interpolations(body) : [];
        doc.token.bodyLine = startLine;
      }
      continue;
    }
    if (char === '\\' && text[index + 1] === '\n') { index += 2; line += 1; continue; }
    if (char === ' ' || char === '\t' || char === '\r') { index += 1; continue; }
    if (char === '#') { while (index < text.length && text[index] !== '\n') index += 1; continue; }
    if ((index === 0 || text[index - 1] === '\n') && text.startsWith('=begin', index)) {
      const end = text.indexOf('\n=end', index);
      const stop = end < 0 ? text.length : end + 5;
      line += (text.slice(index, stop).match(/\n/gu) ?? []).length;
      index = stop; continue;
    }
    if ((index === 0 || text[index - 1] === '\n') && /^__END__\r?$/u.test(text.slice(index, text.indexOf('\n', index) < 0 ? text.length : text.indexOf('\n', index)))) break;
    const heredoc = /^<<([~-]?)(['"`]?)([A-Za-z_][A-Za-z0-9_]*)\2/u.exec(text.slice(index, index + 128));
    if (heredoc && !valueContext()) {
      const token = {type: 'string', value: '', line};
      tokens.push(token);
      heredocs.push({id: heredoc[3], squiggly: heredoc[1] === '~', dash: heredoc[1] === '-', interpolates: heredoc[2] !== "'", token});
      index += heredoc[0].length; continue;
    }
    if (char === '"' || char === '`' || char === "'") {
      const start = line;
      const {body, end, terminated} = readDelimited(index + 1, char);
      tokens.push({type: 'string', value: body, line: start, literalForm: char === '`' ? 'command' : 'scalar', terminated, interpolating: char !== "'", interpolation: char === "'" ? [] : interpolations(body)});
      index = end; continue;
    }
    if (char === '%' && !valueContext()) {
      const literal = /^%([qQwWiIrsx]?)([^A-Za-z0-9\s])/u.exec(text.slice(index, index + 3));
      if (literal) {
        const start = line;
        const {body, end, terminated} = readDelimited(index + literal[0].length, literal[2]);
        const kind = literal[1];
        tokens.push({type: kind === 's' ? 'symbol' : kind === 'r' ? 'regex' : 'string', value: body, line: start, literalForm: ['', 'q', 'Q'].includes(kind) ? 'scalar' : 'other', terminated, interpolating: ['', 'Q', 'W', 'I', 'r', 'x'].includes(kind), interpolation: ['', 'Q', 'W', 'I', 'r', 'x'].includes(kind) ? interpolations(body) : []});
        index = end; continue;
      }
    }
    if (char === '/' && !valueContext()) {
      const start = line;
      const {body, end} = readDelimited(index + 1, '/');
      let stop = end;
      while (/[a-z]/u.test(text[stop] ?? '')) stop += 1;
      tokens.push({type: 'regex', value: body, line: start, interpolation: interpolations(body)});
      index = stop; continue;
    }
    if (char === ':' && text[index + 1] !== ':' && (text[index + 1] === '"' || text[index + 1] === "'")) {
      const {body, end} = readDelimited(index + 2, text[index + 1]);
      tokens.push({type: 'symbol', value: body, line, interpolation: text[index + 1] === '"' ? interpolations(body) : []});
      index = end; continue;
    }
    const symbol = /^:([A-Za-z_][A-Za-z0-9_]*[?!=]?|\[\]=?|<=>|===?|=~|!=|<<|>>|<=|>=|\*\*|[-+*\/%<>!~^&|])/u.exec(text.slice(index, index + 64));
    if (char === ':' && text[index + 1] !== ':' && symbol && !(last()?.type === 'op' && last()?.value === '?') && !(text[index + 1] === ' ')) {
      push('symbol', symbol[1]); index += symbol[0].length; continue;
    }
    const label = /^([A-Za-z_][A-Za-z0-9_]*[?!]?):(?!:)/u.exec(text.slice(index, index + 128));
    if (label && (last()?.value === '(' || last()?.value === ',' || last()?.value === '{' || last()?.value === '|' || last()?.type === 'ident' || last()?.type === 'newline' || last()?.type === 'const' || last()?.value === '**')) {
      // A hash label `name:` or keyword argument: a symbol, never a constant.
      push('symbol', label[1]); index += label[0].length; continue;
    }
    const ivar = /^(@@?|\$)[A-Za-z_][A-Za-z0-9_]*/u.exec(text.slice(index, index + 128));
    if (ivar) { push('ivar', ivar[0]); index += ivar[0].length; continue; }
    const word = /^[A-Za-z_][A-Za-z0-9_]*[?!]?/u.exec(text.slice(index, index + 256));
    if (word) {
      let value = word[0];
      // `x!=` and `x?:` are an identifier and an operator.
      if (/[?!]$/u.test(value) && (text[index + value.length] === '=' && text[index + value.length + 1] !== '=' && text[index + value.length + 1] !== '~')) value = value.slice(0, -1);
      if (value.endsWith('?') && text[index + value.length] === ':' ) value = value.slice(0, -1);
      if (KEYWORDS.has(value) && last()?.value !== '.' && last()?.value !== '&.') push('keyword', value);
      else push(/^[A-Z]/u.test(value) ? 'const' : 'ident', value, {spaceBefore: text[index - 1] === ' '});
      index += value.length; continue;
    }
    const number = /^\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?|^0[xXbBoO][\da-fA-F_]+/u.exec(text.slice(index, index + 64));
    if (number) { push('number', number[0]); index += number[0].length; continue; }
    if (char === '?' && /^\?[A-Za-z0-9_](?![A-Za-z0-9_])/u.test(text.slice(index, index + 3)) && !valueContext()) { push('string', text[index + 1], {literalForm: 'scalar', terminated: true}); index += 2; continue; }
    const operator = ['**=', '<=>', '===', '...', '&&=', '||=', '<<=', '>>=', '::', '&.', '**', '==', '!=', '>=', '<=', '&&', '||', '<<', '>>', '=~', '!~', '..', '+=', '-=', '*=', '/=', '%=', '|=', '&=', '^=', '=>', '->'].find(item => text.startsWith(item, index)) ?? char;
    push('op', operator, {spaceBefore: text[index - 1] === ' ' || text[index - 1] === '\t'});
    index += operator.length;
  }
  push('newline', '\n');
  return tokens;
}

/** The code texts inside `#{...}` of an interpolating literal. */
function interpolations(body) {
  const found = [];
  for (let index = body.indexOf('#{'); index >= 0; index = body.indexOf('#{', index + 1)) {
    let escapes = 0; for (let cursor = index - 1; cursor >= 0 && body[cursor] === '\\'; cursor -= 1) escapes += 1;
    if (escapes % 2) continue;
    let depth = 1, cursor = index + 2;
    while (cursor < body.length && depth) { if (body[cursor] === '{') depth += 1; else if (body[cursor] === '}') depth -= 1; cursor += 1; }
    found.push(body.slice(index + 2, cursor - 1));
  }
  return found;
}

/** Shared lexical file-load facts, not an assertion that Ruby's loader or
 * namespace cannot be replaced at runtime. Do not evaluate source to find a
 * path, treat a command/array as a string, or guess the result of escapes. */
export function discoverRubyFileLoads(text) {
  return rubyFileLoads(tokenizeRuby(text));
}

const FILE_LOADERS = new Set(['require', 'require_relative', 'load', 'autoload']);
function rubyFileLoads(tokens, depth = 0) {
  const loads = [], gaps = [];
  const gap = (token, detail, code = 'dynamic-require') => gaps.push({code, detail, lines: [token.line]});
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index], previous = tokens[index - 1];
    for (const code of token.interpolation ?? []) {
      if (depth >= 8) { gap(token, 'Nested Ruby interpolation exceeds lexical file-load discovery.'); break; }
      const nested = rubyFileLoads(tokenizeRuby(code), depth + 1);
      if (nested.loads.length || nested.gaps.length) gap(token, 'A Ruby file load inside interpolation needs runtime resolution.');
    }
    if (token.type === 'ident' && ['send', 'public_send', '__send__', 'method', 'public_method'].includes(token.value)) {
      const name = tokens[index + (tokens[index + 1]?.value === '(' ? 2 : 1)];
      if (['symbol', 'string'].includes(name?.type) && FILE_LOADERS.has(name.value)) gap(token, 'A Ruby file loader is reached through reflection.');
    }
    if (token.type !== 'ident' || !FILE_LOADERS.has(token.value)) continue;
    if (previous?.value === 'def') { gap(token, 'The Ruby file loader is redefined.'); continue; }
    if (['.', '&.', '::'].includes(previous?.value)) { gap(token, 'A Ruby file loader has an unresolved receiver.'); continue; }
    if (token.value === 'autoload') { gap(token, 'autoload defines a constant lazily; discovery records no binding for it.', 'autoload'); continue; }
    let cursor = index + 1;
    const parenthesized = tokens[cursor]?.value === '(';
    if (parenthesized) { cursor += 1; while (tokens[cursor]?.type === 'newline') cursor += 1; }
    const argument = tokens[cursor++];
    if (parenthesized) while (tokens[cursor]?.type === 'newline') cursor += 1;
    const after = tokens[cursor];
    const terminal = parenthesized ? after?.value === ')' : !after || after.type === 'newline'
      || [';', ')', ']', '}'].includes(after.value)
      || after.type === 'keyword' && ['if', 'unless', 'while', 'until', 'and', 'or', 'rescue', 'then', 'else', 'end', 'do'].includes(after.value);
    if (argument?.type === 'string' && argument.literalForm === 'scalar' && argument.terminated === true
      && !argument.interpolation?.length && !(argument.interpolating && /#[$@{]/u.test(argument.value))
      && argument.value.length && !/[\\\r\n\0]/u.test(argument.value) && terminal) {
      loads.push({kind: token.value, value: argument.value, line: token.line});
    } else gap(token, 'A Ruby file load is computed, interpolated, or outside the supported literal syntax.');
  }
  return {loads, gaps};
}

/**
 * Analyses one file. Returns `{bindings, gaps, functions}`; each binding is a
 * constant path with `{exportName, specifier, absolute, nesting, importLine,
 * operations: Map(op → lines), findings: Map(code → lines)}`.
 */
export function analyseRubyModule(text, {entryPath, source} = {}) {
  const tokens = tokenizeRuby(text);
  const functions = new Set();
  const {loads: requires, gaps} = rubyFileLoads(tokens);
  const defined = new Map();
  const uses = new Map();
  const stack = [];
  let dynamic = null;
  const statementStart = index => { const previous = tokens[index - 1]; return !previous || previous.type === 'newline' || previous.value === ';' || (previous.type === 'keyword' && ['then', 'else', 'do', 'begin', 'ensure'].includes(previous.value)); };
  const nesting = () => {
    // Module.nesting: innermost first; `class A::B` contributes A::B alone.
    const names = [];
    let prefix = [];
    for (const frame of stack) if (frame.kind === 'module' && frame.name) { prefix = frame.name.startsWith('::') ? [frame.name.slice(2)] : frame.absoluteName ? [frame.absoluteName] : [...prefix, frame.name]; names.unshift(prefix.join('::')); prefix = [prefix.join('::')]; }
    return names;
  };
  const record = (path, key, use) => {
    if (!uses.has(path)) uses.set(path, []);
    uses.get(path).push({...use, key});
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const previous = tokens[index - 1];
    if ((token.type === 'string' || token.type === 'regex' || token.type === 'symbol') && token.interpolation?.length) {
      for (const code of token.interpolation) for (const match of code.matchAll(/(?<![\w:@$.])(?:::)?[A-Z]\w*(?:::[A-Z]\w*)*/gu)) record(match[0].replace(/^::/u, ''), null, {kind: 'interpolation', line: token.line});
      continue;
    }
    if (token.type === 'keyword') {
      if (token.value === 'module' || token.value === 'class') {
        if (tokens[index + 1]?.value === '<<') { stack.push({kind: 'singleton'}); continue; }
        let cursor = index + 1, name = '';
        if (tokens[cursor]?.value === '::') { name = '::'; cursor += 1; }
        while (tokens[cursor]?.type === 'const') { name += tokens[cursor].value; cursor += 1; if (tokens[cursor]?.value === '::' && tokens[cursor + 1]?.type === 'const') { name += '::'; cursor += 1; } else break; }
        const plain = name.replace(/^::/u, '');
        const outer = nesting()[0];
        defined.set(plain, token.line);
        if (outer && !name.startsWith('::')) defined.set(`${outer}::${plain}`, token.line);
        for (const part of plain.split('::')) defined.set(part, token.line);
        stack.push({kind: 'module', name: plain || null, absoluteName: name.startsWith('::') ? plain : (plain.includes('::') ? plain : null)});
        index = cursor - 1;
        continue;
      }
      if (token.value === 'def') {
        // An endless `def name(args) = expr` opens nothing.
        let cursor = index + 1;
        const nameToken = tokens[cursor];
        if (tokens[cursor + 1]?.value === '.') cursor += 2;
        const methodName = tokens[cursor]?.value;
        cursor += 1;
        if (tokens[cursor]?.value === '(') { let depth = 0; for (; cursor < tokens.length; cursor += 1) { if (tokens[cursor].value === '(') depth += 1; else if (tokens[cursor].value === ')' && --depth === 0) { cursor += 1; break; } } }
        const endless = tokens[cursor]?.value === '=';
        if (!stack.some(frame => frame.kind === 'module' || frame.kind === 'singleton') && !stack.some(frame => frame.kind === 'def') && nameToken?.type !== 'const' && tokens[index + 2]?.value !== '.') functions.add(methodName);
        if (!endless) stack.push({kind: 'def'});
        continue;
      }
      if (CONDITIONAL.has(token.value)) {
        if (statementStart(index) || (previous?.type === 'op' && ['=', '(', ',', '||', '&&', '||=', '&&=', '?', ':', '=>', '+=', '<<', '['].includes(previous.value)) || (previous?.type === 'keyword' && ['return', 'and', 'or', 'not'].includes(previous.value))) {
          stack.push({kind: 'block', loop: token.value === 'while' || token.value === 'until'});
        }
        continue;
      }
      if (token.value === 'do') {
        // `while x do` shares its loop's end.
        const top = stack.at(-1);
        let sameLine = false;
        for (let cursor = index - 1; cursor >= 0 && tokens[cursor].type !== 'newline'; cursor -= 1) if (tokens[cursor].type === 'keyword' && ['while', 'until', 'for'].includes(tokens[cursor].value)) sameLine = true;
        if (!(sameLine && top?.loop)) stack.push({kind: 'block'});
        continue;
      }
      if (token.value === 'for') { stack.push({kind: 'block', loop: true}); continue; }
      if (OPENERS.has(token.value)) { stack.push({kind: 'block'}); continue; }
      if (token.value === 'end') { stack.pop(); continue; }
      continue;
    }
    if (token.type === 'ident') {
      if (FILE_LOADERS.has(token.value)) continue;
      if (DYNAMIC.has(token.value)) dynamic ??= token.line;
      continue;
    }
    if (token.type !== 'const' || previous?.value === '.' || previous?.value === '&.' || (previous?.value === '::' && tokens[index - 2] && tokens[index - 2].type !== 'newline' && !['op', 'keyword'].includes(tokens[index - 2].type)) || (previous?.value === '::' && tokens[index - 2]?.type === 'op' && [')', ']'].includes(tokens[index - 2].value))) continue;
    // The full constant path, with an optional leading `::`.
    const absolute = previous?.value === '::' && (!tokens[index - 2] || tokens[index - 2].type === 'newline' || ['op', 'keyword'].includes(tokens[index - 2].type) && ![')', ']'].includes(tokens[index - 2].value));
    let cursor = index, path = token.value;
    while (tokens[cursor + 1]?.value === '::' && tokens[cursor + 2]?.type === 'const' && !(tokens[cursor + 3]?.value === '(')) { path += `::${tokens[cursor + 2].value}`; cursor += 2; }
    const after = tokens[cursor + 1];
    const context = absolute || !nesting().length ? '' : nesting().join(',');
    const use = {line: token.line, absolute, nesting: absolute ? [] : nesting(), context};
    index = cursor;
    if (after?.value === '=' || after?.value === '||=' || after?.value === '&&=') { record(path, null, {...use, kind: 'assign'}); continue; }
    if ((after?.value === '.' || after?.value === '&.' || (after?.value === '::' && tokens[cursor + 2]?.type === 'ident')) && (tokens[cursor + 2]?.type === 'ident' || tokens[cursor + 2]?.type === 'const' || tokens[cursor + 2]?.type === 'keyword')) {
      const method = tokens[cursor + 2];
      const next = tokens[cursor + 3];
      const name = method.value;
      if (REFLECTIVE.has(name)) { record(path, null, {...use, kind: 'reflective'}); continue; }
      if (next?.value === '=') { record(path, null, {...use, kind: 'setter'}); continue; }
      const block = blockFollows(tokens, cursor + 3);
      if (block) { record(path, null, {...use, kind: 'block'}); continue; }
      if (!SEGMENT.test(name)) { record(path, null, {...use, kind: 'name'}); continue; }
      record(path, name === 'new' ? '$new' : name, {...use, kind: 'call'});
      continue;
    }
    if (tokens[index - 1]?.type === 'keyword' && ['class', 'module'].includes(tokens[index - 1].value)) continue;
    record(path, null, {...use, kind: 'value'});
  }
  const bindings = [];
  for (const [path, list] of uses) {
    const operations = new Map(), findings = new Map();
    const calls = list.filter(use => use.kind === 'call');
    if (!calls.length && !list.some(use => ['setter', 'block', 'reflective', 'name', 'interpolation'].includes(use.kind))) continue;
    for (const use of list) {
      if (use.kind === 'call') add(operations, use.key, use.line);
      else add(findings, {assign: 'reassigned-binding', value: 'binding-escapes', setter: 'receiver-attribute-write', block: 'block-argument', reflective: 'dynamic-dispatch', name: 'operation-name-not-portable', interpolation: 'interpolation-use'}[use.kind], use.line);
    }
    const root = path.split('::')[0];
    const definedAt = defined.get(path) ?? defined.get(root);
    if (definedAt !== undefined) add(findings, 'reassigned-binding', definedAt);
    const contexts = new Set(list.filter(use => use.kind !== 'interpolation').map(use => use.context));
    if (contexts.size > 1) add(findings, 'ambiguous-constant-lookup', list[0].line);
    if (dynamic !== null) add(findings, 'dynamic-namespace', dynamic);
    const first = list.find(use => use.kind !== 'interpolation') ?? list[0];
    const proven = provider(root, requires, entryPath, source);
    bindings.push({form: 'constant', exportName: path, specifier: proven.specifier, local: path, importLine: proven.line ?? first.line, operations, findings,
      install: {absolute: first.absolute ?? false, nesting: first.nesting ?? []}});
  }
  return {bindings, gaps, functions, requires};
}

/**
 * The repository file a literal require of the importer loads that defines
 * the constant's root, or `::Root` (the global namespace) when no repository
 * file is proven to: a gem or the standard library.
 */
function provider(root, requires, entryPath, source) {
  if (!source || !entryPath) return {specifier: `::${root}`, line: null};
  const directory = entryPath.includes('/') ? entryPath.slice(0, entryPath.lastIndexOf('/')) : '';
  const definition = new RegExp(`^\\s*(?:(?:module|class)\\s+(?:::)?${root}\\b|${root}\\s*=[^=~])`, 'mu');
  for (const item of requires) {
    const name = item.value.endsWith('.rb') ? item.value : `${item.value}.rb`;
    const candidates = item.kind === 'require_relative' ? [normalise(directory ? `${directory}/${name}` : name)] : [normalise(`lib/${name}`), normalise(name)];
    for (const file of candidates) if (file && source.files.includes(file) && definition.test(source.read(file).toString('utf8'))) return {specifier: file, line: item.line};
  }
  return {specifier: `::${root}`, line: null};
}
function normalise(file) {
  const parts = [];
  for (const part of file.split('/')) { if (part === '' || part === '.') continue; if (part === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(part); }
  return parts.join('/');
}

function add(map, key, line) { if (!map.has(key)) map.set(key, new Set()); map.get(key).add(line); }

/** A `do ... end` or `{ |...| ... }` block, or `&block`, given to the call that starts at `index`. */
function blockFollows(tokens, index) {
  let cursor = index, depth = 0;
  if (tokens[cursor]?.value === '(') {
    for (; cursor < tokens.length; cursor += 1) {
      if (tokens[cursor].value === '(') depth += 1;
      else if (tokens[cursor].value === ')' && --depth === 0) { cursor += 1; break; }
      else if (tokens[cursor].value === '&' && depth === 1 && (tokens[cursor - 1]?.value === '(' || tokens[cursor - 1]?.value === ',')) return true;
    }
    return tokens[cursor]?.value === '{' || (tokens[cursor]?.type === 'keyword' && tokens[cursor].value === 'do');
  }
  // Unparenthesised arguments run to the end of the line.
  for (; cursor < tokens.length && tokens[cursor].type !== 'newline'; cursor += 1) {
    if (tokens[cursor].type === 'keyword' && tokens[cursor].value === 'do') return true;
    if (tokens[cursor].value === '{' && cursor === index) return true;
    if (tokens[cursor].value === '&' && (tokens[cursor - 1]?.value === ',' || cursor === index)) return true;
    if (tokens[cursor].type === 'keyword' && ['if', 'unless', 'while', 'until', 'rescue', 'and', 'or'].includes(tokens[cursor].value)) return false;
  }
  return false;
}
