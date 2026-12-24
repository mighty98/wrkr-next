/**
 * Where an outbound endpoint's value comes from, per language, by bounded
 * lexical data flow over committed source.
 *
 * Each source file is lexed for its language (strings and their
 * interpolations, comments) and scanned for three things:
 *
 * - configuration reads: an environment lookup (`os.Getenv`, `os.environ`,
 *   `process.env`, `System.getenv`, `Environment.GetEnvironmentVariable`,
 *   `ENV[...]`, `getenv`, `std::env::var`), a configuration property bound by a
 *   framework that reads the environment ahead of its files (Spring `@Value`
 *   and `@ConfigurationProperties`, .NET `IConfiguration` and options, viper
 *   with `AutomaticEnv`, Laravel `config()`/`env()`, pydantic settings, Go
 *   `env:` struct tags, clap `env =`, NestJS `ConfigService`, Python
 *   dependency-injector `from_env`), or a value fetched at run time from a
 *   remote configuration or feature-flag service;
 * - definitions: assignments, struct and object fields, keyword arguments,
 *   and parameters of repository functions and constructors their call sites
 *   pass a value to (one value per name, merged across files for members);
 * - sinks: the URL or address argument of a network client call or client
 *   constructor (`http.Get`, `requests.get`, `fetch`, `WebClient.builder().baseUrl`,
 *   `new Uri`, `Faraday.new(url:)`, `curl_init`, `reqwest::get`, `grpc.Dial`, …)
 *   and endpoint-named client options (`baseURL`, `BaseAddress`, `base_uri`).
 *
 * At a sink the argument is evaluated to a sequence of parts (literal text,
 * configuration reads, and opaque run-time values). An argument that starts
 * with a literal origin is a literal endpoint with the path that follows it;
 * one that starts with a configuration read is that key used as a URL; a
 * literal scheme followed by a read is the key used as a host. Nothing else is
 * guessed: an opaque part leaves the endpoint to the line scan, which names it
 * as a gap.
 */
const MAX_VALUES = 8, MAX_DEPTH = 12;
export const ENDPOINT_FLOW_LANGUAGES = Object.freeze(['csharp', 'go', 'java', 'javascript', 'kotlin', 'php', 'python', 'ruby', 'rust']);
const EXTENSIONS = Object.freeze({ '.go': 'go', '.py': 'python', '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript', '.ts': 'javascript', '.tsx': 'javascript', '.java': 'java', '.groovy': 'java', '.scala': 'java', '.kt': 'kotlin', '.kts': 'kotlin', '.cs': 'csharp', '.rb': 'ruby', '.php': 'php', '.rs': 'rust' });
export function endpointFlowLanguage(path) { const dot = path.lastIndexOf('.'); return dot < 0 ? null : EXTENSIONS[path.slice(dot)] ?? null; }

// ---------------------------------------------------------------------------
// Lexing: comments become spaces, each string literal becomes one STR token
// whose parts are literal text and interpolated code.

const STR_OPEN = '\u0001', STR_CLOSE = '\u0002';
/** Characters a string literal can start with in some language (quotes and prefixes). */
const STRING_STARTS = new Set(['"', "'", '`', 'r', 'R', 'b', 'B', 'u', 'U', 'f', 'F', '$', '@', ':']);

/** `{ code, strings }`: code with each string replaced by \u0001n\u0002 and comments blanked (newlines kept). */
export function lexSource(text, language) {
  const strings = [];
  let code = '', at = 0, line = 1;
  const hashComments = language === 'python' || language === 'ruby' || language === 'php';
  const slashComments = language !== 'python' && language !== 'ruby';
  const emit = (parts, startLine, raw) => { strings.push({ parts: mergeLiterals(parts), line: startLine, raw }); code += `${STR_OPEN}${strings.length - 1}${STR_CLOSE}`; };
  const blank = (segment) => { code += segment.replace(/[^\n]/gu, ' '); line += (segment.match(/\n/gu) ?? []).length; };
  while (at < text.length) {
    const char = text[at], next = text[at + 1];
    if (slashComments && char === '/' && next === '/') { const end = text.indexOf('\n', at); blank(text.slice(at, end < 0 ? text.length : end)); at = end < 0 ? text.length : end; continue; }
    if (slashComments && char === '/' && next === '*') { const end = text.indexOf('*/', at + 2); const stop = end < 0 ? text.length : end + 2; blank(text.slice(at, stop)); at = stop; continue; }
    if (hashComments && char === '#' && !(language === 'php' && next === '[') && !(language === 'ruby' && next === '{')) { const end = text.indexOf('\n', at); blank(text.slice(at, end < 0 ? text.length : end)); at = end < 0 ? text.length : end; continue; }
    if (language === 'ruby' && char === '=' && text.startsWith('=begin', at) && (at === 0 || text[at - 1] === '\n')) { const end = text.indexOf('\n=end', at); const stop = end < 0 ? text.length : end + 5; blank(text.slice(at, stop)); at = stop; continue; }
    const literal = STRING_STARTS.has(char) ? readString(text, at, language) : null;
    if (literal) {
      const startLine = line;
      emit(literal.parts, startLine, text.slice(at, literal.end));
      line += (text.slice(at, literal.end).match(/\n/gu) ?? []).length;
      // Keep the line count of the source: a multi-line string leaves its newlines.
      code += '\n'.repeat((text.slice(at, literal.end).match(/\n/gu) ?? []).length);
      at = literal.end; continue;
    }
    if (char === '\n') line += 1;
    code += char; at += 1;
  }
  return { code, strings };
}

function mergeLiterals(parts) {
  const merged = [];
  for (const part of parts) {
    if (part.lit !== undefined && merged.length && merged.at(-1).lit !== undefined) merged.at(-1).lit += part.lit;
    else if (part.lit === '') continue;
    else merged.push({ ...part });
  }
  return merged;
}

/** A string literal starting at `at`, or null. Parts are { lit } and { expr } (interpolated code). */
function readString(text, at, language) {
  const char = text[at];
  const before = at > 0 ? text[at - 1] : '';
  if (/[A-Za-z0-9_$]/u.test(before) && !(['python', 'csharp', 'rust'].includes(language))) return null;
  // Prefixes and quote kinds by language.
  if (language === 'python') {
    const prefix = /^([rRbBuUfF]{0,2})("""|'''|"|')/u.exec(text.slice(at, at + 5));
    if (!prefix || (prefix[1] && /[A-Za-z0-9_]/u.test(before))) return null;
    if (prefix[1] === '' && /[A-Za-z0-9_]/u.test(before)) return null;
    const flags = prefix[1].toLowerCase();
    return scanQuoted(text, at + prefix[0].length, prefix[2], { escapes: !flags.includes('r'), braces: flags.includes('f') });
  }
  if (language === 'csharp') {
    const prefix = /^(\$@|@\$|\$|@)?("""|")/u.exec(text.slice(at, at + 5));
    if (!prefix || (prefix[1] === undefined && /[A-Za-z0-9_]/u.test(before)) || (prefix[1] && /[A-Za-z0-9_]/u.test(before))) {
      if (char === "'" && /^'(?:\\.|[^\\'])'/u.test(text.slice(at, at + 4))) { const end = text.indexOf("'", at + 1 + (text[at + 1] === '\\' ? 1 : 0) + 1); return { end: end + 1, parts: [{ lit: '' }] }; }
      return null;
    }
    const verbatim = (prefix[1] ?? '').includes('@'), interpolated = (prefix[1] ?? '').includes('$');
    if (prefix[2] === '"""') return scanQuoted(text, at + prefix[0].length, '"""', { escapes: false, braces: interpolated });
    return scanQuoted(text, at + prefix[0].length, '"', { escapes: !verbatim, doubled: verbatim, braces: interpolated });
  }
  if (language === 'rust') {
    const raw = /^b?r(#*)"/u.exec(text.slice(at, at + 12));
    if (raw && !/[A-Za-z0-9_]/u.test(before)) {
      const close = `"${raw[1]}`, start = at + raw[0].length, end = text.indexOf(close, start);
      if (end < 0) return null;
      return { end: end + close.length, parts: [{ lit: text.slice(start, end) }] };
    }
    if ((char === 'b' && next(text, at) === '"') && !/[A-Za-z0-9_]/u.test(before)) return scanQuoted(text, at + 2, '"', { escapes: true });
    if (char === '"' && !/[A-Za-z0-9_]/u.test(before)) return scanQuoted(text, at + 1, '"', { escapes: true });
    if (char === "'") { const charLiteral = /^'(?:\\(?:u\{[0-9a-fA-F]+\}|x[0-9a-fA-F]{2}|.)|[^\\'])'/u.exec(text.slice(at, at + 12)); if (charLiteral) return { end: at + charLiteral[0].length, parts: [{ lit: '' }] }; }
    return null;
  }
  if (char === '"') {
    if (language === 'java' || language === 'kotlin') {
      if (text.startsWith('"""', at)) return scanQuoted(text, at + 3, '"""', { escapes: language === 'java', dollar: language === 'kotlin' });
      return scanQuoted(text, at + 1, '"', { escapes: true, dollar: language === 'kotlin' });
    }
    if (language === 'php') return scanQuoted(text, at + 1, '"', { escapes: true, php: true });
    if (language === 'ruby') return scanQuoted(text, at + 1, '"', { escapes: true, hashBraces: true });
    return scanQuoted(text, at + 1, '"', { escapes: true });
  }
  if (char === "'") {
    if (['javascript', 'php', 'ruby'].includes(language)) return scanQuoted(text, at + 1, "'", { escapes: true, singleQuoted: language !== 'javascript' });
    // A character literal in Go, Java, Kotlin.
    const charLiteral = /^'(?:\\(?:u[0-9a-fA-F]{4}|.)|[^\\'])'/u.exec(text.slice(at, at + 8));
    return charLiteral ? { end: at + charLiteral[0].length, parts: [{ lit: '' }] } : null;
  }
  if (char === '`') {
    if (language === 'javascript') return scanQuoted(text, at + 1, '`', { escapes: true, dollarBraces: true });
    if (language === 'go') { const end = text.indexOf('`', at + 1); return end < 0 ? null : { end: end + 1, parts: [{ lit: text.slice(at + 1, end) }] }; }
  }
  if (language === 'ruby' && char === ':' && /[A-Za-z_]/u.test(text[at + 1] ?? '') && before !== ':' && !/[A-Za-z0-9_\]\)]/u.test(before)) {
    // A symbol (`:url`) reads like the string of its name, so `config[:url]` finds `url`.
    const symbol = /^:([A-Za-z_]\w*[?!]?)/u.exec(text.slice(at, at + 130));
    return symbol ? { end: at + symbol[0].length, parts: [{ lit: symbol[1] }] } : null;
  }
  return null;
}
function next(text, at) { return text[at + 1]; }

/** Scans a quoted string whose body starts at `start`; returns its end and parts. */
function scanQuoted(text, start, quote, options) {
  const parts = [];
  let literal = '', at = start;
  const flush = () => { if (literal) parts.push({ lit: literal }); literal = ''; };
  while (at < text.length) {
    if (text.startsWith(quote, at)) {
      if (options.doubled && text.startsWith(quote + quote, at)) { literal += quote; at += 2; continue; }
      flush(); return { end: at + quote.length, parts };
    }
    const char = text[at];
    if (quote.length === 1 && char === '\n' && quote !== '`') return null;
    if (char === '\\' && options.escapes) {
      const escaped = text[at + 1];
      literal += options.singleQuoted ? (escaped === quote || escaped === '\\' ? escaped : `\\${escaped}`) : ({ n: '\n', t: '\t', r: '\r', 0: '\0' }[escaped] ?? escaped);
      at += 2; continue;
    }
    const interpolation = options.braces && char === '{' ? (text[at + 1] === '{' ? 'escaped' : 1)
      : options.dollarBraces && char === '$' && text[at + 1] === '{' ? 2
        : options.hashBraces && char === '#' && text[at + 1] === '{' ? 2
          : options.php && char === '{' && text[at + 1] === '$' ? 1
            : options.dollar && char === '$' && text[at + 1] === '{' ? 2 : 0;
    if (interpolation === 'escaped') { literal += '{'; at += 2; continue; }
    if (options.braces && char === '}' && text[at + 1] === '}') { literal += '}'; at += 2; continue; }
    if (interpolation) {
      const close = matchingBrace(text, at + interpolation);
      if (close < 0) return null;
      flush();
      let inner = text.slice(at + interpolation, close);
      if (options.braces) inner = inner.replace(/(?:![rsa])?(?::[^:{}]*)?$/u, (format) => /^(?:![rsa])?(?::[^'"()[\]]*)?$/u.test(format) ? '' : format);
      parts.push({ expr: inner });
      at = close + 1; continue;
    }
    if ((options.dollar || options.php) && char === '$' && /[A-Za-z_]/u.test(text[at + 1] ?? '')) {
      const name = /^\$([A-Za-z_]\w*)(?:->([A-Za-z_]\w*))?/u.exec(text.slice(at, at + 200));
      flush(); parts.push({ expr: options.php ? name[0] : name[1] }); at += name[0].length; continue;
    }
    literal += char; at += 1;
  }
  return null;
}

function matchingBrace(text, at) {
  let depth = 0;
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (char === '"' || char === "'" || char === '`') { const end = text.indexOf(char, at + 1); if (end < 0) return -1; at = end; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') { if (!depth) return at; depth -= 1; }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Tokens of lexed code.

const TOKEN = /\u0001(\d+)\u0002|\n|[$@]{0,2}[A-Za-z_][\w]*[?!]?|\d[\w.]*|::|->|\?\.|\?\?|\?:|\|\||&&|:=|=>|===|==|!==|!=|<=|>=|<<|\.\.|\S/gu;

/** Tokens: { t: 'str', s }, { t: 'id', v }, { t: 'nl' }, { t: 'p', v }, each with its line. */
export function tokenize(code, startLine = 1) {
  const tokens = [];
  let line = startLine;
  for (const match of code.matchAll(TOKEN)) {
    const value = match[0];
    if (value === '\n') { tokens.push({ t: 'nl', line }); line += 1; continue; }
    if (match[1] !== undefined) tokens.push({ t: 'str', s: Number(match[1]), line });
    else if (/^[$@]{0,2}[A-Za-z_]/u.test(value)) tokens.push({ t: 'id', v: value, line });
    else if (/^\d/u.test(value)) tokens.push({ t: 'num', v: value, line });
    else tokens.push({ t: 'p', v: value, line });
  }
  return tokens;
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
const CLOSE = new Set([')', ']', '}']);
/** Index of the token closing the bracket opened at `at`. */
function closing(tokens, at) {
  let depth = 0;
  for (let index = at; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.t !== 'p') continue;
    if (OPEN[token.v]) depth += 1;
    else if (CLOSE.has(token.v)) { depth -= 1; if (!depth) return index; }
  }
  return tokens.length - 1;
}
/** Splits tokens [from, to) at top-level commas. */
function splitArgs(tokens, from, to) {
  const args = [];
  let depth = 0, start = from;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t === 'p' && OPEN[token.v]) depth += 1;
    else if (token.t === 'p' && CLOSE.has(token.v)) depth -= 1;
    else if (!depth && token.t === 'p' && token.v === ',') { args.push([start, index]); start = index + 1; }
  }
  if (to > start) args.push([start, to]);
  return args.map(([left, right]) => trimRange(tokens, left, right)).filter(([left, right]) => right > left);
}
function trimRange(tokens, from, to) {
  while (from < to && tokens[from].t === 'nl') from += 1;
  while (to > from && tokens[to - 1].t === 'nl') to -= 1;
  return [from, to];
}

// ---------------------------------------------------------------------------
// Values: a list of alternatives, each a sequence of parts.
//   { lit }                         literal text
//   { cfg: { key, keyKind, framework, fallback } }  a configuration read
//   { remote: sdk }                 a value fetched from a remote configuration service
//   { opaque: true }                anything else known only at run time
// Each alternative carries the anchors (path, line) that prove it.

const opaque = (anchors = []) => ({ parts: [{ opaque: true }], anchors });
const literal = (text, anchors = []) => ({ parts: [{ lit: text }], anchors });
function concat(left, right) {
  const out = [];
  for (const a of left) for (const b of right) { out.push({ parts: mergeLiterals([...a.parts, ...b.parts]).slice(0, 16), anchors: boundAnchors([...a.anchors, ...b.anchors]) }); if (out.length >= MAX_VALUES) return out; }
  return out;
}
const known = (values) => values.filter((value) => value.parts.length && !(value.parts.length === 1 && value.parts[0].opaque));
const MAX_ANCHORS = 12;
function unique(values) {
  const seen = new Map();
  for (const value of values) {
    const key = JSON.stringify(value.parts);
    const entry = seen.get(key) ?? { parts: value.parts, anchors: [] };
    entry.anchors = boundAnchors([...entry.anchors, ...value.anchors]);
    seen.set(key, entry);
  }
  return [...seen.values()].slice(0, MAX_VALUES);
}
function boundAnchors(anchors) {
  const seen = new Map();
  for (const anchor of anchors) if (seen.size < MAX_ANCHORS) seen.set(`${anchor.path}:${anchor.line}`, anchor);
  return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Language profiles: configuration reads, sinks, function definitions.

const remoteSdks = [
  [/(?:^|\.)(?:ld\w*|launch[Dd]arkly\w*|ldclient\.get)\.(?:variation|stringVariation|string_variation|StringVariation|variationDetail|variation_detail)$/u, 'LaunchDarkly'],
  [/\b(?:unleash|Unleash)\.(?:getVariant|get_variant|GetVariant)$/u, 'Unleash'],
  [/\b(?:configCatClient|configcat|ConfigCat)\w*\.(?:getValue|getValueAsync|get_value|GetValue|GetValueAsync)$/u, 'ConfigCat'],
  [/\bremoteConfig\.(?:getString|getValue|get_string)$/u, 'Firebase Remote Config'],
  [/\b(?:ssm|SSM|ssmClient|parameterStore)\.(?:get_parameter|getParameter|GetParameter)$/u, 'AWS Systems Manager Parameter Store'],
  [/\b(?:appconfig|appConfig|AppConfig)\w*\.(?:get_configuration|getConfiguration|GetConfiguration|get_latest_configuration|GetConfigurationSetting|getConfigurationSetting)$/u, 'cloud application configuration'],
  [/\b(?:consul|Consul)\w*\.(?:kv\.get|KV\(\)\.Get|getKVValue)$/u, 'Consul'],
  [/\b(?:secretsmanager|secretsManager|SecretsManager)\w*\.(?:get_secret_value|getSecretValue|GetSecretValue)$/u, 'AWS Secrets Manager'],
  [/\.(?:access_secret_version|accessSecretVersion|AccessSecretVersion)$/u, 'Google Secret Manager'],
];

/**
 * Configuration reads by callee text (a dotted reference chain) and the
 * evaluated string arguments. Each returns a cfg part or null.
 */
function configRead(language, callee, args, context) {
  const key = (index) => args[index]?.literal ?? null;
  const fallback = (index) => args[index]?.values ?? null;
  const env = (name, fallbackValues = null, framework = 'env') => name ? { cfg: { key: name, keyKind: 'env', framework, fallback: fallbackValues } } : null;
  const property = (name, framework, fallbackValues = null) => name ? { cfg: { key: name, keyKind: 'property', framework, fallback: fallbackValues } } : null;
  for (const [pattern, sdk] of remoteSdks) if (pattern.test(callee.replace(/\([^()]*\)/gu, ''))) return { remote: sdk };
  switch (language) {
    case 'go':
      if (/^os\.(?:Getenv|LookupEnv)$/u.test(callee)) return env(key(0));
      if (/^(?:viper|v|cfg|config)\.(?:Get|GetString)$/u.test(callee) && context.uses('viper')) return property(key(0), 'viper');
      return null;
    case 'python':
      if (/^(?:os\.)?(?:getenv|environ\.get|environ\.setdefault)$/u.test(callee)) return env(key(0), fallback(1) ?? args.find((arg) => arg.keyword === 'default')?.values ?? null);
      if (/^(?:env|environ\.Env\(\))(?:\.(?:str|url|get_value))?$/u.test(callee) && context.uses('environ')) return env(key(0), args.find((arg) => arg.keyword === 'default')?.values ?? null, 'django-environ');
      if (/^config$/u.test(callee) && context.uses('decouple')) return env(key(0), args.find((arg) => arg.keyword === 'default')?.values ?? null, 'python-decouple');
      if (/\.from_env$/u.test(callee)) return env(key(0), fallback(1) ?? args.find((arg) => arg.keyword === 'default')?.values ?? null, 'dependency-injector');
      return null;
    case 'javascript':
      if (/^Deno\.env\.get$/u.test(callee)) return env(key(0));
      if (/^(?:this\.)?(?:configService|config|configuration)\.(?:get|getOrThrow)$/u.test(callee) && context.uses('@nestjs/config')) return env(key(0), fallback(1), 'nestjs-config');
      return null;
    case 'java': case 'kotlin':
      if (/^System\.getenv$/u.test(callee)) return env(key(0));
      if (/^(?:this\.)?(?:env|environment|springEnvironment)\.(?:getProperty|getRequiredProperty)$/u.test(callee) && context.spring) return property(key(0), 'spring', fallback(1));
      return null;
    case 'csharp':
      if (/^(?:System\.)?Environment\.GetEnvironmentVariable$/u.test(callee)) return env(key(0));
      if (/(?:^|\.)(?:Configuration|configuration|config|Config|_configuration|_config|cfg)\.(?:GetValue(?:<[\w?]+>)?)$/u.test(callee)) return property(key(0), 'dotnet');
      return null;
    case 'ruby':
      if (/^ENV\.fetch$/u.test(callee)) return env(key(0), fallback(1));
      return null;
    case 'php':
      if (/^(?:getenv|env|\$_ENV|\$_SERVER)$/u.test(callee)) return env(key(0), fallback(1), callee === 'env' ? 'laravel' : 'env');
      if (/^config$/u.test(callee)) { const resolved = context.laravelConfig(key(0)); return resolved ? { ...resolved } : null; }
      return null;
    case 'rust':
      if (/^(?:std::)?env::(?:var|var_os)$|^(?:dotenvy?|dotenv)::var$/u.test(callee)) return env(key(0));
      if (/^(?:std::)?env!$|^option_env!$/u.test(callee)) return { compiled: key(0) };
      return null;
    default: return null;
  }
}

/** Subscript reads: `os.environ["K"]`, `process.env["K"]`, `ENV["K"]`, `$_ENV['K']`, `configuration["A:B"]`. */
function subscriptRead(language, base, keyText, context) {
  if (keyText === null) return null;
  if (language === 'python' && /^(?:os\.)?environ$/u.test(base)) return { cfg: { key: keyText, keyKind: 'env', framework: 'env', fallback: null } };
  if (language === 'javascript' && /^(?:process\.env|import\.meta\.env|Bun\.env)$/u.test(base)) return { cfg: { key: keyText, keyKind: 'env', framework: 'env', fallback: null } };
  if (language === 'ruby' && base === 'ENV') return { cfg: { key: keyText, keyKind: 'env', framework: 'env', fallback: null } };
  if (language === 'php' && /^\$_(?:ENV|SERVER)$/u.test(base)) return { cfg: { key: keyText, keyKind: 'env', framework: 'env', fallback: null } };
  if (language === 'csharp' && /(?:^|\.)(?:Configuration|configuration|config|Config|_configuration|_config|cfg)$/u.test(base)) return { cfg: { key: keyText, keyKind: 'property', framework: 'dotnet', fallback: null } };
  if (language === 'csharp') { const section = /GetSection\(\u0003([^\u0003]+)\u0003\)$/u.exec(base); if (section) return { cfg: { key: `${section[1]}:${keyText}`, keyKind: 'property', framework: 'dotnet', fallback: null } }; }
  if (language === 'ruby' && /^Rails\.application\.credentials/u.test(base)) return { remote: 'Rails encrypted credentials' };
  return null;
}

/** Member reads: `process.env.K`, `import.meta.env.K`, `Bun.env.K`. */
function memberRead(language, chain) {
  if (language === 'javascript') { const match = /^(?:process\.env|import\.meta\.env|Bun\.env)\.([A-Za-z_]\w*)$/u.exec(chain); if (match) return { cfg: { key: match[1], keyKind: 'env', framework: 'env', fallback: null } }; }
  if (language === 'ruby' && /^Rails\.application\.credentials\b/u.test(chain)) return { remote: 'Rails encrypted credentials' };
  if (language === 'csharp') { const section = /GetSection\(\u0003([^\u0003]+)\u0003\)\.Value$/u.exec(chain); if (section) return { cfg: { key: section[1], keyKind: 'property', framework: 'dotnet', fallback: null } }; }
  return null;
}

/**
 * Sinks by callee text: [pattern, index of the endpoint argument, form].
 * `url` arguments are URLs; `address` arguments are `host:port` (gRPC);
 * `host` arguments are bare host names (the scheme comes from the client).
 */
const SINKS = {
  go: [
    [/^http\.(?:Get|Head|Post|PostForm)$|^(?:\w+\.)*(?:client|Client|httpClient|HTTPClient|c\.client|c\.http)\.(?:Get|Head|Post|PostForm)$/u, 0, 'url'],
    [/^http\.NewRequest$/u, 1, 'url'], [/^http\.NewRequestWithContext$/u, 2, 'url'],
    [/^url\.Parse$|^url\.ParseRequestURI$/u, 0, 'url'],
    [/^grpc\.(?:Dial|NewClient)$/u, 0, 'address'], [/^grpc\.DialContext$/u, 1, 'address'],
    [/\.(?:SetBaseURL|SetHostURL|SetBaseUrl)$/u, 0, 'url'], [/^websocket\.(?:Dial|DefaultDialer\.Dial)$/u, 0, 'url'],
  ],
  python: [
    [/^(?:requests|httpx|session|self\.session|self\._session|client|self\.client|self\._client|s)\.(?:get|post|put|patch|delete|head|options)$/u, 0, 'url'],
    [/^(?:requests|httpx|session|self\.session|self\._session|client|self\.client)\.request$/u, 1, 'url'],
    [/^(?:urllib\.request\.)?(?:urlopen|Request)$/u, 0, 'url'], [/^aiohttp\.ClientSession\(\)\.(?:get|post)$/u, 0, 'url'],
    [/^(?:http\.client\.)?HTTPSConnection$/u, 0, 'host-https'], [/^(?:http\.client\.)?HTTPConnection$/u, 0, 'host-http'],
    [/^grpc\.(?:insecure_channel|secure_channel|aio\.insecure_channel|aio\.secure_channel)$/u, 0, 'address'],
  ],
  javascript: [
    [/^(?:fetch|globalThis\.fetch|window\.fetch|got|ky|axios|superagent\.(?:get|post|put|patch|delete)|needle\.(?:get|post)|request)$/u, 0, 'url'],
    [/^(?:axios|got|ky|this\.http|this\.httpService|httpService|http|https|client|this\.client|api|instance)\.(?:get|post|put|patch|delete|head|request)$/u, 0, 'url'],
    [/^new (?:URL)$/u, -1, 'url'], [/^new (?:WebSocket|EventSource|GraphQLClient)$/u, 0, 'url'],
    [/^(?:https?)\.(?:get|request)$/u, 0, 'url'],
  ],
  java: [
    [/^URI\.create$|^new URI$|^new URL$|^HttpRequest\.newBuilder$|\.uri$/u, 0, 'url'],
    [/(?:^|\.)WebClient\.create$|\.baseUrl$|\.rootUri$|^RestClient\.create$|\.url$/u, 0, 'url'],
    [/(?:restTemplate|RestTemplate(?:\(\))?|template|rest)\.(?:getForObject|getForEntity|postForObject|postForEntity|exchange|put|delete|patchForObject)$/u, 0, 'url'],
    [/^ManagedChannelBuilder\.forTarget$|^Grpc\.newChannelBuilder$/u, 0, 'address'],
  ],
  kotlin: [],
  csharp: [
    [/^new (?:Uri|System\.Uri)$/u, 0, 'url'], [/^GrpcChannel\.ForAddress$/u, 0, 'url'],
    [/(?:client|Client|_client|_http|http|httpClient|_httpClient)\.(?:GetAsync|PostAsync|PutAsync|DeleteAsync|GetStringAsync|GetStreamAsync|GetByteArrayAsync|GetFromJsonAsync|PostAsJsonAsync|PutAsJsonAsync|PatchAsync)$/u, 0, 'url'],
    [/^new HttpRequestMessage$/u, 1, 'url'], [/^new (?:RestClient|RestClientOptions)$/u, 0, 'url'],
  ],
  ruby: [
    [/^(?:URI|URI\.parse|URI\.join|Faraday\.new|HTTParty\.(?:get|post|put|patch|delete)|RestClient\.(?:get|post|put|patch|delete)|HTTP\.(?:get|post|put|patch|delete)|Excon\.(?:new|get|post)|Typhoeus\.(?:get|post)|Net::HTTP\.get|Net::HTTP\.get_response|base_uri|Faraday\.(?:get|post))$/u, 0, 'url'],
  ],
  php: [
    [/^(?:curl_init|file_get_contents|fopen|get_headers|Http::(?:get|post|put|patch|delete|baseUrl)|\$http->(?:get|post)|\$client->(?:get|post|put|patch|delete)|\$this->client->(?:get|post|put|patch|delete)|\$this->http->(?:get|post))$/u, 0, 'url'],
    [/^(?:\$client|\$this->client|\$http|\$this->http)->request$/u, 1, 'url'], [/^curl_setopt$/u, 2, 'url-curlopt'],
  ],
  rust: [
    [/^(?:reqwest|ureq|surf|attohttpc|isahc)(?:::blocking)?::(?:get|post|put|delete|head)$|^(?:client|self\.client|http|self\.http|c)\.(?:get|post|put|patch|delete|head)$|^Url::parse$|^url::Url::parse$/u, 0, 'url'],
    [/^(?:client|self\.client)\.request$/u, 1, 'url'],
    [/^(?:tonic::transport::)?(?:Channel|Endpoint)::(?:from_shared|from_static|new|try_from)$/u, 0, 'url'],
  ],
};
SINKS.kotlin = SINKS.java;
/** Endpoint-named client options: `baseURL: x`, `base_url=x`, `BaseAddress = x`, `'base_uri' => x`. */
/** (`endpoint_url` is left out: it is the AWS SDK endpoint of S3 and other datastores, which the storage tier owns.) */
const OPTION_SINKS = /^(?:baseURL|baseUrl|base_url|BaseAddress|BaseUrl|base_uri|prefixUrl|prefix_url|uri|server_url|apiBaseUrl|api_base_url)$/u;

// ---------------------------------------------------------------------------
// The analysis.

/**
 * Analyse every file at once. `files` are { path, text }. `config` reads
 * committed configuration (see config-key-reader) for framework context.
 * Returns the endpoints proven at sinks, each with its parts and anchors. A
 * part `{ compiled: key }` is an environment value compiled into the program
 * (Rust `env!`), which the world cannot set at run time.
 */
export function analyseEndpointFlow({ files, frameworks = {} }) {
  const units = files.map(({ path, text }) => {
    const language = endpointFlowLanguage(path);
    if (!language || text.length > 1024 * 1024) return null;
    const lexed = lexSource(text, language);
    return { path, language, ...lexed, tokens: tokenize(lexed.code), imports: importsOf(lexed.code, lexed.strings, language) };
  }).filter(Boolean);
  const laravel = laravelConfigTable(units);
  const functions = new Map(), callSites = new Map(), globals = new Map(), memo = new Map();
  const ctx = { units, functions, callSites, globals, memo, valuesOf: null };
  for (const unit of units) {
    unit.sites = new Map();
    unit.springPart = (property, fallback, line) => springPart(property, fallback, unit, line, frameworks);
    unit.context = {
      uses: (name) => unit.imports.some((item) => item === name || item.startsWith(`${name}/`) || item.endsWith(`/${name}`) || item.includes(name)),
      spring: frameworks.spring === true,
      laravelConfig: (key) => key ? laravel.get(key) ?? null : null,
    };
    const defined = functionDefinitions(unit);
    scopesOf(unit, defined);
    unit.functions = defined;
    for (const definition of defined) { const list = functions.get(definition.name) ?? []; list.push({ unit, ...definition }); functions.set(definition.name, list); }
  }
  // Index every definition site and call site; nothing is evaluated yet.
  for (const unit of units) {
    const indexing = makeEvaluator(unit, ctx, -1);
    for (const site of definitions(unit, indexing, frameworks)) {
      const scope = unit.scopeOf[site.at] ?? -1;
      const key = site.member ? `m:${site.name}` : `${scope}:${site.name}`;
      const list = unit.sites.get(key) ?? []; if (list.length < 64) list.push(site); unit.sites.set(key, list);
      if (site.member || (scope === -1 && /^[A-Z][A-Z0-9_]{2,}$/u.test(site.name))) {
        const entry = globals.get(site.name) ?? { sites: [], files: new Set(), strong: false };
        entry.files.add(unit.path); entry.strong ||= site.strong === true;
        if (entry.sites.length < 64) entry.sites.push({ unit, key });
        globals.set(site.name, entry);
      }
    }
    for (const call of calls(unit)) { const list = callSites.get(call.name) ?? []; if (list.length < 256) list.push({ unit, call }); callSites.set(call.name, list); }
  }
  for (const [name, values] of dotnetOptionProperties(units)) {
    const entry = globals.get(name) ?? { sites: [], files: new Set(), strong: true };
    entry.strong = true; entry.files = new Set([values[0].anchors[1]?.path ?? '']); entry.constant = values;
    globals.set(name, entry);
  }
  /** The values a key of one unit holds: its definition sites and, for a parameter, what its call sites pass. */
  ctx.valuesOf = (unit, key) => {
    const id = `${unit.path}\0${key}`;
    if (memo.has(id)) return memo.get(id);
    memo.set(id, []);
    let values = [];
    for (const site of unit.sites.get(key) ?? []) {
      const found = site.values ?? makeEvaluator(unit, ctx, unit.scopeOf[site.at] ?? -1).evaluate(site.range[0], site.range[1]);
      values = unique([...values, ...known(found)]);
    }
    const [scopeText, name] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    const owners = scopeText === 'm' ? unit.functions.filter((definition) => definition.primary && definition.params.includes(name)) : unit.functions.filter((definition) => String(definition.scope) === scopeText && definition.params.includes(name));
    for (const owner of owners) values = unique([...values, ...parameterValues(ctx, unit, owner, name)]);
    memo.set(id, values);
    return values;
  };
  const endpoints = new Map();
  for (const unit of units) {
    for (const sink of sinks(unit, (at) => makeEvaluator(unit, ctx, unit.scopeOf[at] ?? -1))) {
      for (const value of sink.values) {
        const key = JSON.stringify([unit.path, sink.line, sink.form, value.parts]);
        if (endpoints.has(key)) continue;
        endpoints.set(key, { path: unit.path, line: sink.line, language: unit.language, form: sink.form, parts: value.parts, anchors: boundAnchors([{ path: unit.path, line: sink.line }, ...value.anchors]) });
      }
    }
  }
  return { endpoints: [...endpoints.values()] };
}

/** What the call sites of the one repository function `owner` resolves to pass as its parameter `name`. */
function parameterValues(ctx, unit, owner, name) {
  const sameLanguage = (left, right) => left === right || (['java', 'kotlin'].includes(left) && ['java', 'kotlin'].includes(right));
  let values = [];
  for (const { unit: caller, call } of ctx.callSites.get(owner.name) ?? []) {
    const all = (ctx.functions.get(call.name) ?? []).filter((target) => sameLanguage(target.unit.language, caller.language));
    const local = all.filter((target) => target.unit === caller);
    const targets = local.length === 1 ? local : all.length === 1 ? all : [];
    if (targets[0]?.unit !== unit || targets[0].open !== owner.open || targets[0].name !== owner.name) continue;
    const index = owner.params.indexOf(name);
    for (const [position, [from, to]] of call.args.entries()) {
      const keyword = keywordOf(caller.tokens, from, to, caller.language);
      if (keyword ? keyword.name !== name : position !== index) continue;
      const found = known(makeEvaluator(caller, ctx, caller.scopeOf[from] ?? -1).evaluate(keyword ? keyword.from : from, to));
      values = unique([...values, ...found.map((value) => ({ parts: value.parts, anchors: boundAnchors([...value.anchors, { path: caller.path, line: call.line }]) }))]);
    }
  }
  return values;
}

/**
 * Function scopes of one unit: each definition with a body becomes a scope;
 * `scopeOf[i]` is the innermost scope holding token i (-1 at top level) and
 * `scopeParent[s]` the scope around scope s.
 */
function scopesOf(unit, definitions) {
  const scopeOf = new Int32Array(unit.tokens.length).fill(-1);
  const parents = [];
  const bodies = definitions.filter((definition) => definition.body).sort((left, right) => left.body[0] - right.body[0] || right.body[1] - left.body[1]);
  bodies.forEach((definition, id) => {
    const [from, to] = definition.body;
    parents.push(from < scopeOf.length ? scopeOf[from] : -1);
    for (let index = Math.max(0, definition.open ?? from); index < Math.min(to + 1, scopeOf.length); index += 1) scopeOf[index] = id;
    definition.scope = id;
  });
  unit.scopeOf = scopeOf; unit.scopeParent = parents;
}

/** Member names too common to carry one meaning across files. */
const GENERIC_MEMBERS = new Set(['url', 'uri', 'urls', 'endpoint', 'endpoints', 'host', 'hostname', 'origin', 'base', 'baseurl', 'baseuri', 'address', 'addr', 'server', 'target', 'value', 'path', 'href', 'link', 'src', 'api', 'apiurl', 'name', 'key', 'id', 'config', 'options', 'opts', 'settings', 'env', 'token', 'secret', 'data', 'result', 'res', 'req', 'request', 'response', 'client', 'http', 'conn', 'connection', 'service', 'location', 'domain', 'port', 'prefix', 'input', 'output', 'issuer', 'redirect', 'callback', 'webhook', 'route', 'resource']);

function importsOf(code, strings, language) {
  const imports = [];
  const add = (index) => { const value = strings[index]?.parts.map((part) => part.lit ?? '').join(''); if (value) imports.push(value); };
  if (language === 'python') for (const match of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gmu)) imports.push(match[1] ?? match[2]);
  else if (language === 'go' || language === 'javascript' || language === 'php' || language === 'ruby') for (const match of code.matchAll(/(?:\bimport\b|\bfrom\b|\brequire(?:_once)?\b\s*\(?|\buse\b)\s*(?:[\w{},*\s]*\bfrom\b\s*)?\(?\s*\u0001(\d+)\u0002/gu)) add(Number(match[1]));
  if (language === 'go') { const block = /\bimport\s*\(([\s\S]*?)\)/u.exec(code); if (block) for (const match of block[1].matchAll(/\u0001(\d+)\u0002/gu)) add(Number(match[1])); }
  if (language === 'php' || language === 'java' || language === 'kotlin' || language === 'csharp' || language === 'rust') for (const match of code.matchAll(/^\s*(?:import|using|use)\s+(?:static\s+)?([\w.:\\]+)/gmu)) imports.push(match[1].replace(/\\/gu, '/'));
  return imports;
}

/** Laravel `config/*.php` arrays: dotted key → the env() read it holds. */
function laravelConfigTable(units) {
  const table = new Map();
  for (const unit of units) {
    const file = /^(?:.*\/)?config\/([\w-]+)\.php$/u.exec(unit.path);
    if (unit.language !== 'php' || !file) continue;
    const stack = [];
    const tokens = unit.tokens;
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token.t === 'str' && tokens[index + 1]?.v === '=>') {
        const key = stringValue(unit.strings[token.s]);
        const value = tokens[index + 2];
        if (value?.t === 'p' && value.v === '[') { stack.push({ key, close: closing(tokens, index + 2) }); index += 2; continue; }
        if (value?.t === 'id' && value.v === 'env' && tokens[index + 3]?.v === '(') {
          const close = closing(tokens, index + 3);
          const args = splitArgs(tokens, index + 4, close);
          const name = args[0] && tokens[args[0][0]].t === 'str' ? stringValue(unit.strings[tokens[args[0][0]].s]) : null;
          const fallback = args[1] && tokens[args[1][0]].t === 'str' && args[1][1] - args[1][0] === 1 ? [literal(stringValue(unit.strings[tokens[args[1][0]].s]), [{ path: unit.path, line: tokens[args[1][0]].line }])] : null;
          if (name) table.set([file[1], ...stack.map((entry) => entry.key), key].join('.'), { cfg: { key: name, keyKind: 'env', framework: 'laravel', fallback }, anchor: { path: unit.path, line: token.line } });
        }
      }
      while (stack.length && index >= stack.at(-1).close) stack.pop();
    }
  }
  return table;
}

/**
 * .NET options: `Configure<T>(….GetSection("S"))`, `AddOptions<T>().BindConfiguration("S")`
 * or `.Bind(….GetSection("S"))` make each string auto-property `Name` of class T
 * the configuration key `S:Name`.
 */
function dotnetOptionProperties(units) {
  const sections = new Map();
  for (const unit of units) if (unit.language === 'csharp') {
    for (const match of unit.code.matchAll(/\b(?:Configure|AddOptions)<([A-Za-z_]\w*)>\s*\([^;]*?(?:GetSection|BindConfiguration)\s*\(\s*\u0001(\d+)\u0002/gu)) {
      const section = stringValue(unit.strings[Number(match[2])]);
      if (section) sections.set(match[1], { section, path: unit.path, line: unit.code.slice(0, match.index).split('\n').length });
    }
  }
  const properties = new Map();
  for (const unit of units) if (unit.language === 'csharp') for (const [type, option] of sections) {
    const declaration = new RegExp(`\\b(?:class|record)\\s+${type}\\b[^{]*\\{`, 'u').exec(unit.code);
    if (!declaration) continue;
    const body = unit.code.slice(declaration.index + declaration[0].length, declaration.index + declaration[0].length + 20000);
    for (const property of body.matchAll(/\b(?:string|String|Uri)\??\s+([A-Z]\w*)\s*\{\s*get;/gu)) {
      const line = unit.code.slice(0, declaration.index + declaration[0].length + property.index).split('\n').length;
      properties.set(property[1], [{ parts: [{ cfg: { key: `${option.section}:${property[1]}`, keyKind: 'property', framework: 'dotnet', fallback: null } }], anchors: [{ path: option.path, line: option.line }, { path: unit.path, line }] }]);
    }
  }
  return properties;
}

function stringValue(entry) { return entry && entry.parts.every((part) => part.lit !== undefined) ? entry.parts.map((part) => part.lit).join('') : null; }

/** Function and constructor definitions with their parameter names. */
function functionDefinitions(unit) {
  const { tokens, language } = unit;
  const definitions = [];
  let currentClass = null, classClose = -1;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (index > classClose) currentClass = null;
    if (token.t !== 'id') continue;
    if (['class', 'struct', 'record', 'impl', 'object'].includes(token.v) && tokens[index + 1]?.t === 'id') {
      const name = tokens[index + 1].v === 'for' ? null : tokens[index + 1].v;
      let open = index + 2;
      while (open < tokens.length && !(tokens[open].t === 'p' && (tokens[open].v === '{' || tokens[open].v === '(' || tokens[open].v === ':')) && tokens[open].t !== 'nl') open += 1;
      if (tokens[open]?.v === '(' && ['kotlin', 'csharp', 'java'].includes(language)) {
        // A primary constructor (Kotlin, C# 12) or record components (Java).
        const close = closing(tokens, open);
        definitions.push({ name, params: paramNames(tokens, open + 1, close, language), primary: true, body: null });
      }
      if (language === 'python' || language === 'ruby') { currentClass = name; classClose = blockEnd(tokens, index, language); }
      else { let brace = open; while (brace < tokens.length && tokens[brace].v !== '{' && tokens[brace].t !== 'nl') brace += 1; if (tokens[brace]?.v === '{') { currentClass = name; classClose = closing(tokens, brace); } }
      continue;
    }
    const keyword = { go: 'func', python: 'def', javascript: 'function', ruby: 'def', php: 'function', rust: 'fn', kotlin: 'fun' }[language];
    let name = null, open = -1;
    if (token.v === keyword) {
      let at = index + 1;
      if (language === 'go' && tokens[at]?.v === '(') at = closing(tokens, at) + 1;
      if (language === 'ruby' && tokens[at]?.v === 'self' && tokens[at + 1]?.v === '.') at += 2;
      if (tokens[at]?.t === 'id') { name = tokens[at].v; open = tokens[at + 1]?.v === '(' ? at + 1 : (tokens[at + 1]?.v === '<' ? tokens.findIndex((item, position) => position > at && item.v === '(') : -1); }
    } else if ((language === 'java' || language === 'csharp' || language === 'javascript' || language === 'php') && tokens[index + 1]?.v === '(' && (token.v === currentClass || token.v === 'constructor' || token.v === '__construct')) {
      name = token.v; open = index + 1;
      if (closing(tokens, open) + 1 < tokens.length && !['{', ':', 'throws', '=>'].includes(tokens[closing(tokens, open) + 1]?.v) && !(tokens[closing(tokens, open) + 1]?.t === 'nl' && tokens[closing(tokens, open) + 2]?.v === '{')) { name = null; open = -1; }
    } else if (language === 'javascript' && tokens[index + 1]?.v === '=' && tokens[index + 2]?.v === '(' && tokens[closing(tokens, index + 2) + 1]?.v === '=>') {
      name = token.v; open = index + 2;
    }
    if (!name || open < 0) continue;
    const close = closing(tokens, open);
    const params = paramNames(tokens, open + 1, close, language);
    // Constructors are called by their class name.
    const callName = ['__init__', 'initialize', 'constructor', '__construct'].includes(name) || (language === 'rust' && name === 'new') ? currentClass : name;
    const body = functionBody(unit, index, close);
    definitions.push({ name: callName ?? `<${name}>`, params: params.filter((param) => !['self', 'cls', 'this'].includes(param)), open, body });
  }
  return definitions;
}

/** The token range of a function's body: its braces, its expression (`=> e`, `= e`), its indented block or its `def … end`. */
function functionBody(unit, definitionAt, close) {
  const { tokens, language } = unit;
  if (language === 'python') return [close + 1, pythonBlockEnd(unit, definitionAt)];
  if (language === 'ruby') return [close + 1, blockEnd(tokens, definitionAt, 'ruby')];
  for (let index = close + 1; index < Math.min(tokens.length, close + 64); index += 1) {
    const token = tokens[index];
    if (token.t !== 'p') continue;
    if (token.v === '{') return [index, closing(tokens, index)];
    if (token.v === '=>' || (token.v === '=' && language === 'kotlin')) return [index, expressionEnd(tokens, index + 1, language)];
    if (token.v === ';') return null;
  }
  return null;
}

function blockEnd(tokens, at, language) {
  if (language === 'ruby') { let depth = 0; for (let index = at; index < tokens.length; index += 1) { const value = tokens[index].v; if (['class', 'module', 'def', 'do', 'if', 'unless', 'case', 'begin', 'while', 'until'].includes(value) && !(['if', 'unless', 'while', 'until'].includes(value) && tokens[index - 1]?.t !== 'nl')) depth += 1; else if (value === 'end') { depth -= 1; if (!depth) return index; } } return tokens.length; }
  return tokens.length;
}

function paramNames(tokens, from, to, language) {
  return splitArgs(tokens, from, to).map(([left, right]) => {
    const ids = [];
    for (let index = left; index < right; index += 1) {
      const token = tokens[index];
      if (token.t === 'p' && (token.v === '=' || (token.v === ':' && language !== 'ruby' && language !== 'go'))) break;
      if (token.t === 'p' && token.v === '@') { index += 1; if (tokens[index + 1]?.v === '(') index = closing(tokens, index + 1); continue; }
      if (token.t === 'id' && token.v.startsWith('@')) { if (tokens[index + 1]?.v === '(') index = closing(tokens, index + 1); continue; }
      if (token.t === 'id') ids.push(token.v);
      if (token.t === 'p' && token.v === ':' && language === 'ruby') break;
    }
    const skip = new Set(['private', 'public', 'protected', 'readonly', 'final', 'val', 'var', 'mut', 'override', 'const', 'ref', 'out', 'in', 'params', 'this']);
    const names = ids.filter((id) => !skip.has(id));
    if (!names.length) return null;
    if (language === 'go' || language === 'python' || language === 'ruby' || language === 'rust' || language === 'kotlin' || language === 'javascript') return names[0].replace(/^[*&]+/u, '');
    return names.at(-1).replace(/^\$/u, '');
  });
}

/** Call sites `Name(args)`, `new Name(args)`, `Name.new(args)`, `Name::new(args)`. */
function calls(unit) {
  const { tokens } = unit, out = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.t !== 'id') continue;
    let name = null, open = -1;
    const qualified = tokens[index - 1]?.t === 'p' && ['.', '::', '->', '?.'].includes(tokens[index - 1].v);
    if (tokens[index + 1]?.v === '(' && !qualified && !['if', 'for', 'while', 'switch', 'return', 'func', 'def', 'fn', 'function', 'catch'].includes(token.v) && !['func', 'def', 'fn', 'function', 'fun'].includes(tokens[index - 1]?.v)) { name = token.v; open = index + 1; }
    else if (tokens[index + 1]?.v === '(' && qualified && ['Factory', 'Singleton', 'ThreadSafeSingleton', 'Callable', 'Resource'].includes(token.v)) {
      // dependency-injector providers: providers.Factory(Client, base_url=…) constructs Client.
      const close = closing(tokens, index + 1);
      const [first, ...rest] = splitArgs(tokens, index + 2, close);
      if (first && first[1] - first[0] === 1 && tokens[first[0]].t === 'id') out.push({ name: tokens[first[0]].v, args: rest, line: token.line });
      continue;
    }
    else if ((tokens[index + 1]?.v === '.' || tokens[index + 1]?.v === '::') && tokens[index + 2]?.v === 'new' && tokens[index + 3]?.v === '(') { name = token.v; open = index + 3; }
    if (!name) continue;
    const close = closing(tokens, open);
    out.push({ name, args: splitArgs(tokens, open + 1, close), line: token.line });
  }
  return out;
}

/** A keyword argument or option `name = expr`, `name: expr`, `'name' => expr`. */
function keywordOf(tokens, from, to, language) {
  const first = tokens[from], second = tokens[from + 1];
  if (!first || !second || to - from < 3) return null;
  const name = first.t === 'id' ? first.v.replace(/^[$@]+/u, '') : null;
  if (name && second.t === 'p' && ((second.v === '=' && ['python', 'kotlin', 'csharp', 'go'].includes(language)) || (second.v === ':' && ['ruby', 'javascript', 'go', 'csharp'].includes(language)))) return { name, from: from + 2 };
  return null;
}

/**
 * Definitions in one unit: `name = expr`, `name := expr`, fields and
 * options (`name: expr`), framework-bound fields (`@Value`, pydantic
 * settings, Go `env:` tags, clap `env =`), with their evaluated values.
 */
function* definitions(unit, evaluator, frameworks) {
  const { tokens, language, strings } = unit;
  const valueAt = (from) => ({ range: [from, expressionEnd(tokens, from, language)] });
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    // name = expr (not ==, =>, <=, >=, !=, +=) and name := expr
    if (token.t === 'p' && (token.v === '=' || token.v === ':=') && tokens[index + 1] && !(tokens[index + 1].t === 'p' && tokens[index + 1].v === '=')) {
      // Inside parentheses `=` is a keyword argument or a parameter default, never an assignment;
      // a parameter default defines the parameter.
      const open = enclosingOpen(tokens, index);
      if (open >= 0 && tokens[open].v === '(') {
        const definer = ['def', 'function', 'fun', 'fn', 'func'].includes(tokens[open - 2]?.v) || ['constructor', '__construct', '__init__', 'initialize'].includes(tokens[open - 1]?.v);
        const name = tokens[index - 1]?.t === 'id' ? tokens[index - 1].v.replace(/^[$@]+/u, '') : null;
        if (definer && name) yield { at: index, name, member: false, ...valueAt(index + 1) };
        continue;
      }
      const target = assignmentTarget(tokens, index, language);
      if (target) yield { at: index, name: target.name, member: target.member, ...valueAt(index + 1) };
      continue;
    }
    // name: expr inside braces or parentheses (struct literals, object literals, Ruby keyword args).
    if (token.t === 'id' && tokens[index + 1]?.t === 'p' && tokens[index + 1].v === ':' && tokens[index + 2] && tokens[index + 2].t !== 'nl' && ['go', 'javascript', 'ruby', 'csharp'].includes(language) && insideBrackets(tokens, index)) {
      yield { at: index, name: token.v.replace(/^[$@]+/u, ''), member: true, ...valueAt(index + 2) };
      continue;
    }
    // const { A, B = "default" } = process.env
    if (language === 'javascript' && token.t === 'p' && token.v === '{' && ['const', 'let', 'var'].includes(tokens[index - 1]?.v)) {
      const close = closing(tokens, index);
      if (tokens[close + 1]?.v === '=' && /^(?:process\.env|import\.meta\.env|Bun\.env)$/u.test(tokens.slice(close + 2, expressionEnd(tokens, close + 2, language)).map((item) => item.v ?? '').join(''))) {
        for (const [left, right] of splitArgs(tokens, index + 1, close)) {
          const key = tokens[left];
          if (key?.t !== 'id') continue;
          const alias = tokens[left + 1]?.v === ':' && tokens[left + 2]?.t === 'id' ? tokens[left + 2].v : key.v;
          const equals = tokens.slice(left, right).findIndex((item) => item.v === '=');
          const fallback = equals >= 0 ? known(evaluator.evaluate(left + equals + 1, right)) : [];
          yield { at: index, name: alias, member: false, values: [{ parts: [{ cfg: { key: key.v, keyKind: 'env', framework: 'env', fallback: fallback.length ? fallback : null } }], anchors: [{ path: unit.path, line: key.line }] }] };
        }
      }
      continue;
    }
    // config.rates.url.from_env("RATES_URL", default): dependency-injector configuration bound to the environment.
    if (token.t === 'id' && token.v === 'from_env' && tokens[index - 1]?.v === '.' && tokens[index - 2]?.t === 'id' && tokens[index + 1]?.v === '(') {
      yield { at: index, strong: true, name: tokens[index - 2].v, member: true, range: [index - 2 - chainLength(tokens, index - 2), expressionEnd(tokens, index, language)] };
      continue;
    }
    // 'name' => expr (PHP arrays, Ruby hashes)
    if (token.t === 'str' && tokens[index + 1]?.v === '=>' && (language === 'php' || language === 'ruby')) {
      const name = stringValue(strings[token.s]);
      if (name && /^[A-Za-z_]\w*$/u.test(name)) yield { at: index, name, member: true, ...valueAt(index + 2) };
      continue;
    }
    // Go struct tags: `Field Type \`env:"KEY" envDefault:"…"\``
    if (language === 'go' && token.t === 'str' && tokens[index - 2]?.t === 'id') {
      const raw = stringValue(strings[token.s]) ?? '';
      const tag = /(?:^|\s)(?:env|envconfig):"([A-Za-z_][A-Za-z0-9_]*)[",]/u.exec(raw);
      if (tag) {
        const fallback = /(?:^|\s)(?:envDefault|default):"([^"]*)"/u.exec(raw);
        let field = index - 1; while (field > 0 && tokens[field].t !== 'nl' && tokens[field - 1].t !== 'nl') field -= 1;
        if (tokens[field]?.t === 'id') yield { at: index, strong: true, name: tokens[field].v, member: true, values: [{ parts: [{ cfg: { key: tag[1], keyKind: 'env', framework: 'go-env-tags', fallback: fallback ? [literal(fallback[1], [{ path: unit.path, line: token.line }])] : null } }], anchors: [{ path: unit.path, line: token.line }] }] };
      }
      continue;
    }
    // Spring @Value("${p:default}") Type name: on fields and on constructor or @Bean method parameters.
    if ((language === 'java' || language === 'kotlin') && token.t === 'id' && token.v === '@Value' && tokens[index + 1]?.v === '(' && tokens[index + 2]?.t === 'str') {
      const close = closing(tokens, index + 1);
      const raw = stringValue(strings[tokens[index + 2].s]) ?? '';
      const reference = /^\$\{([^:}]+)(?::([^}]*))?\}(.*)$/u.exec(raw.replace(/^\\/u, ''));
      let at = close + 1, name = null;
      for (; at < tokens.length && at < close + 12; at += 1) {
        const item = tokens[at];
        if (item.t === 'p' && [';', ',', ')', '=', '{'].includes(item.v)) break;
        if (item.t === 'p' && item.v === ':' && language === 'kotlin') break;
        if (item.t === 'id' && !['private', 'public', 'protected', 'final', 'static', 'val', 'var', 'lateinit', 'String', 'URI', 'URL', 'string'].includes(item.v)) name = item.v;
      }
      if (reference && name) yield { at: index, strong: true, name, member: true, values: [{ parts: [springPart(reference[1], reference[2], unit, tokens[index].line, frameworks)], anchors: [{ path: unit.path, line: token.line }] }] };
      continue;
    }
    // @ConfigurationProperties(prefix = "p") class X { String baseUrl; } / record X(String baseUrl)
    if ((language === 'java' || language === 'kotlin') && token.t === 'id' && token.v === '@ConfigurationProperties' && tokens[index + 1]?.v === '(') {
      const close = closing(tokens, index + 1);
      const prefixToken = tokens.slice(index + 2, close).find((item) => item.t === 'str');
      const prefix = prefixToken ? stringValue(strings[prefixToken.s]) : null;
      if (!prefix) continue;
      for (const field of declaredFields(tokens, close + 1, language)) {
        const property = `${prefix}.${kebab(field.name)}`;
        yield { at: index, strong: true, name: field.name, member: true, values: [{ parts: [springPart(property, undefined, unit, field.line, frameworks)], anchors: [{ path: unit.path, line: token.line }, { path: unit.path, line: field.line }] }] };
      }
      continue;
    }
    // pydantic settings: class X(BaseSettings): field: type [= default]
    if (language === 'python' && token.t === 'id' && token.v === 'class' && tokens[index + 2]?.v === '(' && tokens.slice(index + 3, closing(tokens, index + 2)).some((item) => item.v === 'BaseSettings')) {
      const end = pythonBlockEnd(unit, index);
      const prefixMatch = /env_prefix\s*=\s*\u0001(\d+)\u0002/u.exec(unit.code.slice(offsetOfLine(unit.code, tokens[index].line), offsetOfLine(unit.code, tokens[end - 1]?.line ?? tokens[index].line) + 4000));
      const prefix = prefixMatch ? stringValue(strings[Number(prefixMatch[1])]) ?? '' : '';
      for (let at = index; at < end; at += 1) {
        if (tokens[at].t === 'nl' && tokens[at + 1]?.t === 'id' && tokens[at + 2]?.v === ':' && !['def', 'class', 'model_config'].includes(tokens[at + 1].v)) {
          const field = tokens[at + 1];
          let fallback = null;
          for (let scan = at + 3; scan < end && tokens[scan].t !== 'nl'; scan += 1) if (tokens[scan].v === '=' && tokens[scan + 1]?.t === 'str') { const value = stringValue(strings[tokens[scan + 1].s]); if (value !== null) fallback = [literal(value, [{ path: unit.path, line: field.line }])]; break; }
          yield { at: index, strong: true, name: field.v, member: true, values: [{ parts: [{ cfg: { key: `${prefix}${field.v}`.toUpperCase(), keyKind: 'env', framework: 'pydantic-settings', fallback } }], anchors: [{ path: unit.path, line: field.line }] }] };
        }
      }
      continue;
    }
    // clap: #[arg(env = "KEY", default_value = "…")] name: String
    if (language === 'rust' && token.t === 'id' && token.v === 'env' && tokens[index + 1]?.v === '=' && tokens[index + 2]?.t === 'str') {
      const key = stringValue(strings[tokens[index + 2].s]);
      let close = index; while (close < tokens.length && tokens[close].v !== ']') close += 1;
      const attribute = tokens.slice(index - 4, close);
      const defaultAt = attribute.findIndex((item) => item.v === 'default_value');
      const fallback = defaultAt >= 0 && attribute[defaultAt + 2]?.t === 'str' ? [literal(stringValue(strings[attribute[defaultAt + 2].s]) ?? '', [{ path: unit.path, line: token.line }])] : null;
      let field = close + 1; while (field < tokens.length && tokens[field].t !== 'id') field += 1;
      while (tokens[field]?.v === 'pub' || tokens[field]?.v?.startsWith('#')) field += 1;
      if (key && tokens[field]?.t === 'id' && tokens[field + 1]?.v === ':') yield { at: index, strong: true, name: tokens[field].v, member: true, values: [{ parts: [{ cfg: { key, keyKind: 'env', framework: 'clap', fallback } }], anchors: [{ path: unit.path, line: token.line }] }] };
    }
  }
}

/** How many tokens of a dotted reference precede the identifier at `at`. */
function chainLength(tokens, at) {
  let length = 0;
  while (at - length - 2 >= 0 && tokens[at - length - 1]?.t === 'p' && ['.', '::', '->'].includes(tokens[at - length - 1].v) && tokens[at - length - 2]?.t === 'id') length += 2;
  return length;
}

function springPart(property, fallbackText, unit, line, frameworks) {
  const fallback = fallbackText !== undefined ? [literal(fallbackText, [{ path: unit.path, line }])] : null;
  return { cfg: { key: property, keyKind: 'property', framework: frameworks.spring ? 'spring' : 'spring-unproven', fallback } };
}
function kebab(name) { return name.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').replace(/_/gu, '-').toLowerCase(); }

function declaredFields(tokens, from, language) {
  const fields = [];
  let at = from;
  while (at < tokens.length && !['class', 'record', 'data'].includes(tokens[at].v)) at += 1;
  while (at < tokens.length && tokens[at].v !== '(' && tokens[at].v !== '{') at += 1;
  if (at >= tokens.length) return fields;
  const close = closing(tokens, at);
  if (tokens[at].v === '(') {
    for (const [left, right] of splitArgs(tokens, at + 1, close)) { const names = paramNames(tokens, left, right, language); if (names[0]) fields.push({ name: names[0], line: tokens[left].line }); }
    return fields;
  }
  let depth = 0;
  for (let index = at + 1; index < close; index += 1) {
    const token = tokens[index];
    if (token.t === 'p' && OPEN[token.v]) depth += 1;
    else if (token.t === 'p' && CLOSE.has(token.v)) depth -= 1;
    else if (!depth && token.t === 'id' && (tokens[index + 1]?.v === ';' || tokens[index + 1]?.v === '=') && tokens[index - 1]?.t === 'id') fields.push({ name: token.v, line: token.line });
  }
  return fields;
}

function pythonBlockEnd(unit, at) {
  const { tokens, code } = unit;
  const startLine = tokens[at].line;
  const lines = code.split('\n');
  const indent = (lines[startLine - 1].match(/^\s*/u) ?? [''])[0].length;
  let endLine = lines.length;
  for (let line = startLine; line < lines.length; line += 1) { const text = lines[line]; if (text.trim() && (text.match(/^\s*/u) ?? [''])[0].length <= indent) { endLine = line + 1; break; } }
  let end = at; while (end < tokens.length && tokens[end].line < endLine) end += 1;
  return end;
}
function offsetOfLine(code, line) { let offset = 0; for (let current = 1; current < line; current += 1) { const next = code.indexOf('\n', offset); if (next < 0) return code.length; offset = next + 1; } return offset; }

/** The index of the innermost bracket open at `at`, or -1; computed once per token list. */
const OPENERS = new WeakMap();
function enclosingOpen(tokens, at) {
  let openers = OPENERS.get(tokens);
  if (!openers) {
    openers = new Int32Array(tokens.length).fill(-1);
    const stack = [];
    for (let index = 0; index < tokens.length; index += 1) {
      openers[index] = stack.length ? stack.at(-1) : -1;
      const token = tokens[index];
      if (token.t !== 'p') continue;
      if (OPEN[token.v]) stack.push(index);
      else if (CLOSE.has(token.v)) stack.pop();
    }
    OPENERS.set(tokens, openers);
  }
  return at >= 0 && at < openers.length ? openers[at] : -1;
}

function insideBrackets(tokens, at) {
  const open = enclosingOpen(tokens, at);
  return open >= 0 && (tokens[open].v === '{' || tokens[open].v === '(');
}

/** The name an assignment at `at` defines, and whether it is a member (field, attribute, setting). */
function assignmentTarget(tokens, at, language) {
  const previous = tokens[at - 1];
  if (!previous) return null;
  if (previous.t === 'p' && ['+', '-', '*', '/', '%', '|', '&', '^', '!', '<', '>', '=', '?', '.'].includes(previous.v)) return null;
  // Walk back to the start of the statement.
  let start = at - 1;
  while (start > 0) {
    const token = tokens[start - 1];
    if (token.t === 'nl' || (token.t === 'p' && [';', '{', '}', '(', ','].includes(token.v))) break;
    start -= 1;
  }
  const target = tokens.slice(start, at);
  if (!target.length || target.some((token) => token.t === 'str')) return null;
  // `name: Type = …` (Python, TypeScript, Kotlin, Rust annotations)
  const colon = target.findIndex((token) => token.t === 'p' && token.v === ':');
  let nameToken;
  if (colon > 0 && language !== 'go') nameToken = target[colon - 1];
  else if (language === 'go' && target[0]?.v === 'var') nameToken = target[1];
  else if (language === 'go' && target.some((token) => token.v === ',')) nameToken = target[0];
  else nameToken = [...target].reverse().find((token) => token.t === 'id');
  if (!nameToken || nameToken.t !== 'id') return null;
  const name = nameToken.v.replace(/^[$@]+/u, '');
  const position = target.indexOf(nameToken);
  const member = target[position - 1]?.t === 'p' && ['.', '->', '::'].includes(target[position - 1].v) || nameToken.v.startsWith('@') || /^[A-Z][A-Z0-9_]+$/u.test(name);
  if (['if', 'for', 'while', 'return', 'const', 'let', 'var', 'val'].includes(name)) return null;
  return { name, member };
}

/** The end of the expression starting at `from`: a statement or argument boundary at depth 0. */
function expressionEnd(tokens, from, language) {
  let depth = 0;
  for (let index = from; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.t === 'p' && OPEN[token.v]) depth += 1;
    else if (token.t === 'p' && CLOSE.has(token.v)) { if (!depth) return index; depth -= 1; }
    else if (!depth && token.t === 'p' && (token.v === ';' || token.v === ',')) return index;
    else if (!depth && token.t === 'nl') {
      const before = tokens[index - 1];
      if (before && before.t === 'p' && ['+', '.', '(', ',', '=', '||', '&&', '??', '?', ':', '\\'].includes(before.v)) continue;
      const after = tokens[index + 1];
      if (after && after.t === 'p' && ['+', '.', '?', ':', '||', '??', '&&'].includes(after.v) && language !== 'python') continue;
      return index;
    }
    else if (!depth && token.t === 'id' && ['if', 'unless', 'do'].includes(token.v) && language === 'ruby') return index;
  }
  return tokens.length;
}

// ---------------------------------------------------------------------------
// Expression evaluation.

function makeEvaluator(unit, ctx, scope, home = unit) {
  const { tokens, strings, language, path } = unit;
  const anchor = (index) => ({ path, line: tokens[index]?.line ?? 1 });
  /**
   * The values `name` holds here: its definitions in the enclosing function
   * scopes and then the file's top level (with what call sites pass to a
   * parameter), then the file's members (fields), then a member defined in
   * exactly one file of the repository when the name is distinctive or bound
   * by a configuration framework.
   */
  const lookup = (name, member) => {
    if (!ctx.valuesOf) return null;
    if (!member) {
      let current = scope;
      for (let guard = 0; guard < 64; guard += 1) {
        const found = ctx.valuesOf(home, `${current}:${name}`);
        if (found.length) return found;
        if (current < 0) break;
        current = home.scopeParent[current] ?? -1;
      }
    }
    const field = ctx.valuesOf(home, `m:${name}`);
    if (field.length) return field;
    if (member || /^[A-Z][A-Z0-9_]{2,}$/u.test(name)) {
      const global = ctx.globals.get(name);
      if (global && global.files.size === 1 && (global.strong || !GENERIC_MEMBERS.has(name.toLowerCase().replace(/[-_]/gu, '')))) {
        if (global.constant) return global.constant;
        let values = [];
        for (const site of global.sites) if (site.unit !== home) values = unique([...values, ...ctx.valuesOf(site.unit, site.key)]);
        if (values.length) return values;
      }
    }
    return null;
  };
  const stringAt = (index, depth) => {
    const entry = strings[tokens[index].s];
    let values = [{ parts: [], anchors: [anchor(index)] }];
    for (const part of entry.parts) {
      if (part.lit !== undefined) values = concat(values, [literal(part.lit)]);
      else values = concat(values, evaluateCode(part.expr, tokens[index].line, depth + 1));
    }
    return values;
  };
  const evaluateCode = (code, line, depth) => {
    if (depth > MAX_DEPTH) return [opaque()];
    const inner = lexSource(code, language);
    // Strings inside an interpolation are lexed again; their indices are local to this code.
    const sub = { ...unit, code: inner.code, strings: inner.strings, tokens: tokenize(inner.code, line) };
    return makeEvaluator(sub, ctx, scope, home).evaluate(0, sub.tokens.length, depth);
  };
  const literalOf = (from, to) => to - from === 1 && tokens[from].t === 'str' ? stringValue(strings[tokens[from].s]) : null;
  const argsOf = (open, depth) => {
    const close = closing(tokens, open);
    return { close, args: splitArgs(tokens, open + 1, close).map(([from, to]) => {
      const keyword = keywordOf(tokens, from, to, language);
      const start = keyword ? keyword.from : from;
      return { keyword: keyword?.name ?? null, literal: literalOf(start, to), values: evaluate(start, to, depth + 1), range: [start, to] };
    }) };
  };

  /** Evaluates tokens [from, to) to a list of values. */
  function evaluate(from, to, depth = 0) {
    [from, to] = trimRange(tokens, from, to);
    if (from >= to || depth > MAX_DEPTH) return [opaque()];
    // A Rust closure's value is its body: `unwrap_or_else(|_| "https://…".to_string())`.
    if (language === 'rust' && tokens[from].t === 'p' && (tokens[from].v === '||' || tokens[from].v === '|')) {
      const close = tokens[from].v === '||' ? from : tokens.findIndex((item, position) => position > from && position < to && item.v === '|');
      if (close >= from) return evaluate(close + 1, to, depth + 1);
    }
    // Fallback operators: `a || b`, `a ?? b`, `a or b`, `a ?: b`: a configuration read keeps the literal fallback.
    const fallbackAt = topLevel(tokens, from, to, (token) => (token.t === 'p' && ['||', '??', '?:'].includes(token.v)) || (token.t === 'id' && token.v === 'or' && language === 'python'));
    if (fallbackAt >= 0) {
      const primary = evaluate(from, fallbackAt, depth + 1), alternative = evaluate(fallbackAt + 1, to, depth + 1);
      return unique(primary.flatMap((value) => value.parts.length === 1 && value.parts[0].cfg && !value.parts[0].cfg.fallback
        ? [{ parts: [{ cfg: { ...value.parts[0].cfg, fallback: known(alternative).length ? known(alternative) : null } }], anchors: value.anchors }] : [value]));
    }
    // A ternary is opaque unless both arms agree; keep both as alternatives.
    const question = topLevel(tokens, from, to, (token) => token.t === 'p' && token.v === '?' && language !== 'rust');
    if (question >= 0) {
      const colon = topLevel(tokens, question + 1, to, (token) => token.t === 'p' && token.v === ':');
      if (colon >= 0) return unique([...evaluate(question + 1, colon, depth + 1), ...evaluate(colon + 1, to, depth + 1)]);
    }
    // Python `"fmt" % args`
    if (language === 'python' || language === 'ruby') {
      const percent = topLevel(tokens, from, to, (token) => token.t === 'p' && token.v === '%');
      if (percent > from && tokens[from].t === 'str' && percent === from + 1) {
        const format = stringValue(strings[tokens[from].s]);
        if (format !== null) return formatValues(format, argumentValues(percent + 1, to, depth), /%(?:\([^)]*\))?[-+ #0]*\d*(?:\.\d+)?[sdirf]/gu, depth);
      }
    }
    // Concatenation.
    const plus = splitTopLevel(tokens, from, to, (token) => token.t === 'p' && (token.v === '+' || (language === 'php' && token.v === '.') || (language === 'ruby' && token.v === '<<')));
    if (plus.length > 1) return plus.reduce((values, [left, right]) => concat(values, evaluate(left, right, depth + 1)), [{ parts: [], anchors: [] }]);
    return primary(from, to, depth);
  }

  function argumentValues(from, to, depth) {
    [from, to] = trimRange(tokens, from, to);
    if (tokens[from]?.v === '(' && closing(tokens, from) === to - 1) return splitArgs(tokens, from + 1, to - 1).map(([left, right]) => evaluate(left, right, depth + 1));
    if (tokens[from]?.v === '[' && closing(tokens, from) === to - 1) return splitArgs(tokens, from + 1, to - 1).map(([left, right]) => evaluate(left, right, depth + 1));
    return [evaluate(from, to, depth + 1)];
  }

  function formatValues(format, args, verb, depth) {
    const pieces = format.split(verb);
    let values = [literal(pieces[0])];
    pieces.slice(1).forEach((piece, index) => { values = concat(concat(values, args[index] ?? [opaque()]), [literal(piece)]); });
    return values;
  }

  /** A reference chain or call: `a.b(c).d["k"]`, `new X(…)`, a string, a parenthesised expression. */
  function primary(from, to, depth) {
    let at = from;
    let constructed = false;
    while (at < to && tokens[at].t === 'id' && ['new', 'await', 'yield', 'return', 'const', 'let', 'var', 'val', 'final', 'readonly', 'static'].includes(tokens[at].v)) { if (tokens[at].v === 'new') constructed = true; at += 1; }
    if (at >= to) return [opaque()];
    const first = tokens[at];
    if (first.t === 'p' && (first.v === '&' || first.v === '*' || first.v === '!')) return primary(at + 1, to, depth);
    if (first.t === 'p' && first.v === '(' && closing(tokens, at) === to - 1) return evaluate(at + 1, to - 1, depth + 1);
    if (first.t === 'str' && at === to - 1) return stringAt(at, depth);
    if (first.t === 'str') {
      // "…".format(a, b) (Python), "…".formatted(a) (Java), "…".to_string() (Rust)
      if (tokens[at + 1]?.v === '.' && ['format', 'formatted'].includes(tokens[at + 2]?.v) && tokens[at + 3]?.v === '(') {
        const format = stringValue(strings[first.s]);
        const { args } = argsOf(at + 3, depth);
        if (format !== null) return tokens[at + 2].v === 'format' && language === 'python' ? formatValues(format, args.map((arg) => arg.values), /\{[^{}]*\}/gu, depth) : formatValues(format, args.map((arg) => arg.values), /%[-+ #0]*\d*(?:\.\d+)?[sdvf]/gu, depth);
      }
      if (tokens[at + 1]?.v === '.' || tokens[at + 1]?.v === '?') return stringAt(at, depth);
      return [opaque()];
    }
    if (first.t !== 'id') return [opaque()];
    // Collect the chain text and its calls.
    let chain = first.v, index = at + 1, values = null;
    if (language === 'rust' && tokens[index]?.v === '!' && tokens[index + 1]?.v === '(') { chain += '!'; index += 1; }
    while (index < to) {
      const token = tokens[index];
      if (token.t === 'p' && (token.v === '.' || token.v === '::' || token.v === '->' || token.v === '?.') && tokens[index + 1]?.t === 'id') {
        chain += (token.v === '?.' ? '.' : token.v) + tokens[index + 1].v; index += 2; continue;
      }
      if (token.t === 'p' && token.v === '<' && language === 'csharp') { const close = tokens.findIndex((item, position) => position > index && item.v === '>'); if (close > 0 && close < to) { chain += tokens.slice(index, close + 1).map((item) => item.v).join(''); index = close + 1; continue; } }
      if (token.t === 'p' && token.v === '(') {
        const { close, args } = argsOf(index, depth);
        // The receiver of a method called on a reference: `base_url.rstrip("/")`.
        if (!values && /(?:\.|::|->)[\w$]+$/u.test(chain)) {
          const prefix = chain.replace(/(?:\.|::|->)[\w$]+$/u, '');
          const segments = prefix.split(/\.|::|->/u);
          const read = memberRead(language, prefix);
          values = read ? [{ parts: [read.remote ? { remote: read.remote } : read], anchors: [anchor(at)] }] : prefix.includes('(') ? null : lookup(segments.at(-1).replace(/^[$@]+/u, ''), segments.length > 1 || prefix.startsWith('@'));
        }
        values = callValue((constructed && !chain.includes('.') ? 'new ' : '') + chain, args, values, index, depth);
        chain += `(${args.map((arg) => arg.literal !== null ? `\u0003${arg.literal}\u0003` : '').join(',')})`;
        index = close + 1; continue;
      }
      if (token.t === 'p' && token.v === '[') {
        const close = closing(tokens, index);
        const key = literalOf(index + 1, close);
        const read = subscriptRead(language, chain.replace(/\(\)$/u, '()'), key, unit.context);
        if (read) values = [{ parts: [read.remote ? { remote: read.remote } : read], anchors: [anchor(index)] }];
        else if (key !== null && /^[A-Za-z_]\w*$/u.test(key)) values = lookup(key, true) ?? [opaque()];
        else values = [opaque()];
        chain += `[${key ?? ''}]`; index = close + 1; continue;
      }
      if (token.t === 'p' && token.v === '?' && language === 'rust') { index += 1; continue; }
      if (token.t === 'p' && token.v === '!' && language === 'csharp') { index += 1; continue; }
      if (token.t === 'p' && token.v === '{' && language === 'ruby') { const close = closing(tokens, index); if (values?.[0]?.parts[0]?.cfg && !values[0].parts[0].cfg.fallback) values = [{ parts: [{ cfg: { ...values[0].parts[0].cfg, fallback: known(evaluate(index + 1, close, depth + 1)) } }], anchors: values[0].anchors }]; index = close + 1; continue; }
      break;
    }
    if (index < to) return [opaque()];
    if (values && (chain.endsWith(')') || !/\.(?:\w+)$/u.test(chain.replace(/\([^()]*\)$/u, '')))) return values;
    if (values) {
      // A member read after a call: `x.unwrap().value` keeps x; `GetSection("S").Value` is a read.
      const read = memberRead(language, chain);
      return read ? [{ parts: [read.remote ? { remote: read.remote } : read], anchors: [anchor(at)] }] : values;
    }
    const read = memberRead(language, chain);
    if (read) return [{ parts: [read.remote ? { remote: read.remote } : read], anchors: [anchor(at)] }];
    // A bare or member reference.
    const segments = chain.split(/\.|::|->/u);
    const name = segments.at(-1).replace(/^[$@]+/u, '');
    const member = segments.length > 1 || first.v.startsWith('@') || first.v.startsWith('$this');
    return lookup(name, member) ?? [opaque()];
  }

  /** The value of calling `callee` with `args`; `receiver` is the value of the chain before the call. */
  function callValue(callee, args, receiver, index, depth) {
    const read = configRead(language, callee, args, unit.context);
    if (read?.compiled) return [{ parts: [{ compiled: read.compiled }], anchors: [anchor(index)] }];
    if (read?.remote) return [{ parts: [{ remote: read.remote }], anchors: [anchor(index)] }];
    if (read?.cfg) return [{ parts: [read], anchors: [anchor(index), ...(read.anchor ? [read.anchor] : [])] }];
    const name = callee.split(/\.|::|->|\s/u).at(-1);
    // Wrappers that keep their argument's value.
    if (/^(?:new )?(?:URI|URL|Uri|System\.Uri)$|^(?:url\.Parse|url\.ParseRequestURI|URI\.parse|URI\.create|URI|Url::parse|url::Url::parse|String|str|string|strval|String\.valueOf|Uri\.parse|Uri\.EscapeUriString|toURI|URI\.join)$/u.test(callee.replace(/^new /u, '').replace(/^new /u, '')) && args.length) {
      if ((/^(?:new )?(?:URL|Uri|System\.Uri)$/u.test(callee) || callee === 'URI.join') && args.length >= 2) return unique(callee === 'URI.join' ? concat(args[0].values, args[1].values) : concat(args[1].values, args[0].values));
      return args[0].values;
    }
    if (/^(?:strings\.(?:TrimSuffix|TrimRight|TrimSpace|TrimPrefix)|path\.Join|filepath\.Join)$/u.test(callee) && args.length) return callee.endsWith('Join') ? args.slice(1).reduce((values, arg) => concat(concat(values, [literal('/')]), arg.values), args[0].values) : args[0].values;
    if (/^fmt\.Sprintf$|^String\.format$|^sprintf$|^format!$|^String\.Format$|^format$|^Kernel\.format$/u.test(callee) && args.length && args[0].literal !== null) {
      const verb = callee === 'format!' ? /\{[^{}]*\}/gu : callee === 'String.Format' ? /\{\d+(?::[^{}]*)?\}/gu : /%[-+ #0]*\d*(?:\.\d+)?[sdvfq]/gu;
      if (callee === 'format!') {
        // Inline names: format!("{base}/v1") and positional {}.
        const format = args[0].literal;
        let positional = 1, values = [{ parts: [], anchors: [anchor(index)] }], last = 0;
        for (const match of format.matchAll(/\{([A-Za-z_]\w*)?(?::[^{}]*)?\}/gu)) {
          values = concat(values, [literal(format.slice(last, match.index))]);
          values = concat(values, match[1] ? (lookup(match[1], false) ?? args.find((arg) => arg.keyword === match[1])?.values ?? [opaque()]) : (args[positional++]?.values ?? [opaque()]));
          last = match.index + match[0].length;
        }
        return concat(values, [literal(format.slice(last).replace(/\{\{/gu, '{').replace(/\}\}/gu, '}'))]);
      }
      return formatValues(args[0].literal, args.slice(1).map((arg) => arg.values), verb, depth);
    }
    // Methods that keep the receiver's value: unwrap, expect, trim, rstrip, toString, …
    if (receiver && /^(?:unwrap|expect|trim|trim_end_matches|trim_end|rstrip|strip|chomp|to_string|toString|ToString|to_owned|into|clone|as_str|get|Value|orElseThrow|unwrap_or_default|to_s|TrimEnd)$/u.test(name)) return receiver;
    if (receiver && /^(?:unwrap_or|unwrap_or_else|orElse|or|fetch|getOrDefault|GetValueOrDefault)$/u.test(name) && args.length) {
      return receiver.map((value) => value.parts.length === 1 && value.parts[0].cfg && !value.parts[0].cfg.fallback ? { parts: [{ cfg: { ...value.parts[0].cfg, fallback: known(args.at(-1).values).length ? known(args.at(-1).values) : null } }], anchors: value.anchors } : value);
    }
    if (receiver && /^(?:join|resolve|Join)$/u.test(name) && args.length) return concat(receiver, args[0].values);
    // A record accessor or getter of a bound member: `props.url()`, `props.getUrl()`.
    if (!args.length && /(?:\.|::|->)[\w$]+$/u.test(callee)) {
      const member = /^get[A-Z]/u.test(name) ? name[3].toLowerCase() + name.slice(4) : name;
      const values = lookup(member, true);
      if (values) return values;
    }
    return [opaque()];
  }

  return { evaluate };
}

function topLevel(tokens, from, to, test) {
  let depth = 0;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t === 'p' && OPEN[token.v]) depth += 1;
    else if (token.t === 'p' && CLOSE.has(token.v)) depth -= 1;
    else if (!depth && test(token)) return index;
  }
  return -1;
}
function splitTopLevel(tokens, from, to, test) {
  const ranges = [];
  let depth = 0, start = from;
  for (let index = from; index < to; index += 1) {
    const token = tokens[index];
    if (token.t === 'p' && OPEN[token.v]) depth += 1;
    else if (token.t === 'p' && CLOSE.has(token.v)) depth -= 1;
    else if (!depth && test(token) && index > from) { ranges.push([start, index]); start = index + 1; }
  }
  ranges.push([start, to]);
  return ranges;
}

/** Sink sites in one unit with the values of their endpoint argument. */
const SINK_ANY = Object.fromEntries(Object.entries(SINKS).map(([language, table]) => [language, new RegExp(table.map(([pattern]) => `(?:${pattern.source})`).join('|') || '(?!)', 'u')]));
function* sinks(unit, evaluatorAt) {
  const { tokens, language, strings } = unit;
  const table = SINKS[language] ?? [];
  const any = SINK_ANY[language];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    // An endpoint-named option: `baseURL: x`, `base_url=x`, `BaseAddress = x`, `'base_uri' => x`.
    const optionName = token.t === 'id' ? token.v.replace(/^[$@]+/u, '') : token.t === 'str' && (language === 'php' || language === 'ruby') ? stringValue(strings[token.s]) : null;
    const assigns = tokens[index + 1]?.t === 'p' && (tokens[index + 1].v === ':' || tokens[index + 1].v === '=' || tokens[index + 1].v === '=>') && !(tokens[index + 2]?.t === 'p' && tokens[index + 2].v === '=');
    // A client option is a key of an options object or keyword argument; as an assignment only `BaseAddress` (HttpClient) is one.
    const optionForm = assigns && (tokens[index + 1].v !== '=' || optionName === 'BaseAddress' || enclosingOpen(tokens, index) >= 0 && ['(', '{'].includes(tokens[enclosingOpen(tokens, index)].v) && !['def', 'function', 'fun', 'fn', 'func'].includes(tokens[enclosingOpen(tokens, index) - 2]?.v));
    if (optionName && OPTION_SINKS.test(optionName) && optionForm) {
      const from = index + 2, to = expressionEnd(tokens, from, language);
      const values = known(evaluatorAt(index).evaluate(from, to));
      if (values.length) yield { line: token.line, form: 'url', values };
      continue;
    }
    // @FeignClient(url = "${fx.url}") binds a declarative client to a Spring property.
    if ((language === 'java' || language === 'kotlin') && token.t === 'id' && token.v === '@FeignClient' && tokens[index + 1]?.v === '(') {
      const close = closing(tokens, index + 1);
      for (const [left, right] of splitArgs(tokens, index + 2, close)) {
        if (tokens[left]?.v !== 'url' || tokens[left + 1]?.v !== '=' || tokens[left + 2]?.t !== 'str') continue;
        const raw = (stringValue(strings[tokens[left + 2].s]) ?? '').replace(/^\\/u, '');
        const reference = /^\$\{([^:}]+)(?::([^}]*))?\}(.*)$/u.exec(raw);
        const values = reference ? [{ parts: mergeLiterals([unit.springPart(reference[1], reference[2], tokens[left].line), { lit: reference[3] }]), anchors: [{ path: unit.path, line: tokens[left].line }] }] : evaluatorAt(index).evaluate(left + 2, right);
        if (known(values).length) yield { line: token.line, form: 'url', values: known(values) };
      }
      continue;
    }
    if (token.t !== 'id') continue;
    // Read the callee chain ending in a call at this position.
    if (tokens[index - 1]?.t === 'p' && ['.', '::', '->', '?.'].includes(tokens[index - 1].v)) continue;
    let chain = token.v, at = index + 1;
    if (tokens[index - 1]?.t === 'id' && tokens[index - 1].v === 'new') chain = `new ${chain}`;
    while (at < tokens.length) {
      const item = tokens[at];
      if (item.t === 'p' && ['.', '::', '->', '?.'].includes(item.v) && tokens[at + 1]?.t === 'id') { chain += (item.v === '?.' ? '.' : item.v) + tokens[at + 1].v; at += 2; continue; }
      if (item.t === 'p' && item.v === '!' && language === 'rust' && tokens[at + 1]?.v === '(') { chain += '!'; at += 1; continue; }
      if (item.t === 'p' && item.v === '(') {
        const bare = chain.startsWith('new ') ? chain.slice(4) : chain;
        const sink = any.test(chain) || any.test(bare) ? table.find(([pattern]) => pattern.test(chain) || pattern.test(bare)) : undefined;
        const close = closing(tokens, at);
        if (sink) {
          const args = splitArgs(tokens, at + 1, close);
          const [, position, form] = sink;
          let arg = position === -1 ? args.at(-1) : args[position];
          if (form === 'url-curlopt') { if (!args[1] || !/CURLOPT_URL/u.test(tokens.slice(args[1][0], args[1][1]).map((item) => item.v).join(''))) arg = null; }
          if (position === -1 && args.length === 2) {
            // new URL(path, base): the base, then the path.
            const evaluator = evaluatorAt(index);
            const values = known(concat(evaluator.evaluate(args[1][0], args[1][1]), evaluator.evaluate(args[0][0], args[0][1])));
            if (values.length) yield { line: token.line, form: 'url', values };
          } else if (arg) {
            const keyword = keywordOf(tokens, arg[0], arg[1], language);
            const values = known(evaluatorAt(index).evaluate(keyword ? keyword.from : arg[0], arg[1]));
            if (values.length) yield { line: token.line, form: form === 'url-curlopt' ? 'url' : form, values };
          }
        }
        // Builder chains: `HttpRequest.newBuilder().uri(URI.create(x))` keep reading.
        chain += '()'; at = close + 1; continue;
      }
      break;
    }
  }
}
