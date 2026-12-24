/**
 * The keys and values committed configuration files assign, for any stack.
 *
 * This is a reader, not an interpreter: it reports what each file says a key
 * is (`KEY=value` in a dotenv file, `environment:` of a compose service, a
 * container `env` entry of a Kubernetes manifest, a Terraform environment
 * map, a Dockerfile `ENV`, a Spring property, a .NET `appsettings` key, a
 * flattened YAML/JSON/TOML key) with the line that says it. Discovery decides
 * what a value means (an HTTP endpoint, a datastore DSN) from the code that
 * reads the key. A value that defers to the environment (`${NAME}`,
 * `${NAME:default}`, `<%= ENV["NAME"] %>`, `%env(NAME)%`) is reported as a
 * placeholder naming that variable and its default, never as a literal.
 *
 * `keyKind` is `env` for an environment variable the file sets, and
 * `property` for a configuration property path (dotted for Spring and
 * generic files, colon-separated for .NET).
 */
export const CONFIG_FILE_KINDS = Object.freeze(['compose', 'dockerfile', 'dotenv', 'dotnet-appsettings', 'generic', 'kubernetes', 'spring', 'terraform']);
const LIMITS = Object.freeze({ bytes: 512 * 1024, entries: 2048, depth: 16 });
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

/** The kind of configuration a repository path holds, or null when it is not one this reader reads. */
export function configFileKind(path) {
  const name = path.split('/').pop();
  const lower = name.toLowerCase();
  if (/(?:^|\/)(?:node_modules|vendor|third_party|\.git)\//u.test(path)) return null;
  if (lower === '.env' || /^\.env\.[\w.-]+$/u.test(lower) || /\.env$/u.test(lower)) return /\.(?:example|sample|template|dist)$/u.test(lower) ? null : 'dotenv';
  if (lower === 'dockerfile' || /^dockerfile\.[\w.-]+$/u.test(lower) || lower.endsWith('.dockerfile') || lower === 'containerfile') return 'dockerfile';
  if (/^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/u.test(lower)) return 'compose';
  if (lower.endsWith('.tf')) return 'terraform';
  if (/^application(?:-[\w-]+)?\.(?:properties|ya?ml)$/u.test(lower) || /^bootstrap(?:-[\w-]+)?\.(?:properties|ya?ml)$/u.test(lower)) return 'spring';
  if (/^appsettings(?:\.[\w-]+)?\.json$/u.test(lower)) return 'dotnet-appsettings';
  if (/\.(?:ya?ml)$/u.test(lower) && /(?:^|\/)(?:k8s|kubernetes|manifests?|deploy(?:ment)?s?|helm|charts?|kustomize)(?:\/|$)/u.test(path)) return 'kubernetes';
  if (/\.(?:ya?ml|json|toml|properties|ini)$/u.test(lower) && (/(?:^|\/)(?:config|conf|settings)(?:\/|$)/u.test(path) || /^(?:config|settings|app|application)(?:[._-][\w-]+)?\.(?:ya?ml|json|toml|properties|ini)$/u.test(lower))) return 'generic';
  return null;
}

/** Every key a configuration file assigns, with its line. Returns [] for files of no known kind. */
export function readConfigEntries({ path, text, kind = configFileKind(path) }) {
  if (!kind || typeof text !== 'string' || text.length > LIMITS.bytes) return [];
  const entries = [];
  const push = (entry) => { if (entries.length < LIMITS.entries && typeof entry.key === 'string' && entry.key && typeof entry.value === 'string') entries.push({ ...entry, kind, ...placeholder(entry.value) }); };
  if (kind === 'dotenv') readDotenv(text, push);
  else if (kind === 'dockerfile') readDockerfile(text, push);
  else if (kind === 'terraform') readTerraform(text, push);
  else if (path.toLowerCase().endsWith('.properties') || path.toLowerCase().endsWith('.ini')) readProperties(text, push);
  else if (path.toLowerCase().endsWith('.json')) readJson(text, push, kind === 'dotnet-appsettings' ? ':' : '.');
  else if (path.toLowerCase().endsWith('.toml')) readToml(text, push);
  else readYaml(text, push, kind);
  return entries;
}

/** A value deferring to an environment variable names it, with the default the file gives. */
function placeholder(value) {
  const spring = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([^}]*))?\}(.*)$/u.exec(value);
  if (spring) return { placeholder: { env: spring[1], default: spring[2] === undefined ? null : spring[2] + spring[3] } };
  const shell = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}(.*)$/u.exec(value);
  if (shell) return { placeholder: { env: shell[1], default: shell[2] === undefined ? null : shell[2] + shell[3] } };
  const erb = /<%=\s*ENV(?:\.fetch\(\s*|\[\s*)["']([A-Za-z_][A-Za-z0-9_]*)["']\s*(?:,\s*["']([^"']*)["']\s*)?[\])]\s*(?:\|\|\s*["']([^"']*)["']\s*)?%>/u.exec(value);
  if (erb) return { placeholder: { env: erb[1], default: erb[2] ?? erb[3] ?? null } };
  const symfony = /^%env\((?:[a-z]+:)*([A-Za-z_][A-Za-z0-9_]*)\)%$/u.exec(value);
  if (symfony) return { placeholder: { env: symfony[1], default: null } };
  return {};
}

function unquote(raw) {
  const value = raw.trim();
  if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) return value.slice(1, -1);
  return value.replace(/\s+#.*$/u, '');
}

function readDotenv(text, push) {
  text.split(/\r?\n/u).forEach((line, index) => {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (match) push({ key: match[1], keyKind: 'env', value: unquote(match[2]), line: index + 1 });
  });
}

function readDockerfile(text, push) {
  text.split(/\r?\n/u).forEach((line, index) => {
    const match = /^\s*ENV\s+(.+)$/iu.exec(line);
    if (!match) return;
    const body = match[1].trim();
    const pairs = [...body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/gu)];
    if (pairs.length) for (const pair of pairs) push({ key: pair[1], keyKind: 'env', value: unquote(pair[2]), line: index + 1 });
    else { const legacy = /^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/u.exec(body); if (legacy) push({ key: legacy[1], keyKind: 'env', value: unquote(legacy[2]), line: index + 1 }); }
  });
}

function readTerraform(text, push) {
  const lines = text.split(/\r?\n/u);
  lines.forEach((line, index) => {
    // An environment map entry: `PAYMENTS_URL = "https://…"` (upper-case keys only).
    const pair = /^\s*"?([A-Z_][A-Z0-9_]*)"?\s*=\s*"([^"]*)"\s*$/u.exec(line);
    if (pair) push({ key: pair[1], keyKind: 'env', value: pair[2], line: index + 1 });
    // A container env block: `name = "KEY"` then `value = "…"` within the next lines.
    const named = /^\s*name\s*=\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*$/u.exec(line);
    if (named) for (let next = index + 1; next < Math.min(lines.length, index + 4); next += 1) {
      const value = /^\s*value\s*=\s*"([^"]*)"\s*$/u.exec(lines[next]);
      if (value) { push({ key: named[1], keyKind: 'env', value: value[1], line: next + 1 }); break; }
    }
  });
}

function readProperties(text, push) {
  text.split(/\r?\n/u).forEach((line, index) => {
    if (/^\s*[#!;[]/u.test(line)) return;
    const match = /^\s*([A-Za-z0-9_.\-[\]]+)\s*[=:]\s*(.*)$/u.exec(line);
    if (match) push({ key: match[1], keyKind: 'property', value: match[2].trim(), line: index + 1 });
  });
}

function readJson(text, push, separator) {
  let parsed;
  try { parsed = JSON.parse(text.replace(/^﻿/u, '').replace(/^\s*\/\/.*$/gmu, '')); } catch { return; }
  // Lines are found by searching for each leaf's `"key": value` from where the previous one was found.
  const lines = text.split(/\r?\n/u);
  let cursor = 0;
  const lineOf = (key, value) => {
    for (let index = cursor; index < lines.length; index += 1) if (lines[index].includes(JSON.stringify(key)) && lines[index].includes(JSON.stringify(value).slice(1, -1).slice(0, 64))) { cursor = index; return index + 1; }
    return null;
  };
  const walk = (value, prefix, depth) => {
    if (depth > LIMITS.depth || value === null || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [key, child] of Object.entries(value)) {
      const path = prefix ? `${prefix}${separator}${key}` : key;
      if (typeof child === 'string') { const line = lineOf(key, child); if (line) push({ key: path, keyKind: 'property', value: child, line }); }
      else walk(child, path, depth + 1);
    }
  };
  walk(parsed, '', 0);
}

function readToml(text, push) {
  let table = '';
  text.split(/\r?\n/u).forEach((line, index) => {
    const header = /^\s*\[{1,2}\s*([A-Za-z0-9_.\-"]+)\s*\]{1,2}\s*$/u.exec(line);
    if (header) { table = header[1].replace(/"/gu, ''); return; }
    const pair = /^\s*([A-Za-z0-9_\-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/u.exec(line);
    if (pair) push({ key: table ? `${table}.${pair[1]}` : pair[1], keyKind: 'property', value: pair[2].slice(1, -1), line: index + 1 });
  });
}

/**
 * Indentation-scoped YAML: flattened `a.b.c: value` scalars, plus the two
 * shapes that set environment variables, a compose `environment:` (a list of
 * `KEY=value` or a map) and a container `env:` list of `- name: KEY` /
 * `value: …` pairs.
 */
function readYaml(text, push, kind) {
  const stack = [];
  let pendingName = null;
  const lines = text.split(/\r?\n/u);
  lines.forEach((raw, index) => {
    if (/^\s*(?:#|$)/u.test(raw) || /^---/u.test(raw)) { if (/^---/u.test(raw)) stack.length = 0; return; }
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    const item = line.startsWith('- ') ? line.slice(2).trim() : null;
    while (stack.length && stack.at(-1).indent >= indent && !(item !== null && stack.at(-1).indent === indent && stack.at(-1).list)) stack.pop();
    const path = stack.map((entry) => entry.key);
    const parent = path.at(-1);
    const environmentScope = parent === 'environment' || parent === 'env' || parent === 'variables' || (kind === 'kubernetes' && parent === 'data');
    if (item !== null) {
      const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u.exec(item);
      if (environmentScope && assigned) push({ key: assigned[1], keyKind: 'env', value: unquote(assigned[2]), line: index + 1 });
      const named = /^name:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/u.exec(item);
      if (named) pendingName = { key: named[1], indent };
      return;
    }
    const pair = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.\-/]+):(?:\s+(.*))?$/u.exec(line);
    if (!pair) return;
    const key = pair[1].replace(/^["']|["']$/gu, '');
    const rest = (pair[2] ?? '').trim();
    if (pendingName && key === 'value' && indent > pendingName.indent && rest) { push({ key: pendingName.key, keyKind: 'env', value: unquote(rest), line: index + 1 }); pendingName = null; return; }
    if (!rest || rest === '|' || rest === '>' || rest.startsWith('&') || rest.startsWith('{') || rest.startsWith('[')) { stack.push({ key, indent, list: true }); return; }
    if (environmentScope && envName.test(key)) push({ key, keyKind: 'env', value: unquote(rest), line: index + 1 });
    else if (kind !== 'kubernetes' && kind !== 'compose' && stack.length < LIMITS.depth) push({ key: [...path, key].join('.'), keyKind: 'property', value: unquote(rest), line: index + 1 });
  });
}
