// The language of a file, by its name. Which of them the code graph reads: engine/graph/load.mjs.
export { isGenerated, isTest } from '../../../graph/kinds.mjs';

const EXT = {
  py: 'python', pyi: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx',
  go: 'go', java: 'java', rb: 'ruby', rake: 'ruby', rs: 'rust',
  kt: 'kotlin', kts: 'kotlin', php: 'php', cs: 'c_sharp', swift: 'swift', scala: 'scala',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  dart: 'dart', lua: 'lua', ex: 'elixir', exs: 'elixir',
  csx: 'c_sharp', cshtml: 'c_sharp', razor: 'c_sharp',
  fs: 'fsharp', fsx: 'fsharp', fsi: 'fsharp',
  m: 'objc', mm: 'objc', zig: 'zig', hs: 'haskell', lhs: 'haskell', r: 'r', pl: 'perl', pm: 'perl', t: 'perl',
  sh: 'bash', bash: 'bash', zsh: 'bash', ksh: 'bash', bats: 'bash',
  tf: 'hcl', tfvars: 'hcl', hcl: 'hcl', dockerfile: 'dockerfile',
  yml: 'yaml', yaml: 'yaml', sql: 'sql', psql: 'sql', plsql: 'sql', tsql: 'sql',
  vue: 'vue', svelte: 'svelte', html: 'html', htm: 'html', css: 'css', scss: 'css', less: 'css',
};

/** Configuration and markup: reviewed and graphed, but not held to code-only checks (dead code, slop). */
const CONFIG = new Set(['hcl', 'dockerfile', 'yaml', 'sql', 'css', 'html']);

export function langOf(path) {
  const name = String(path || '').split('/').pop();
  if (/^(Dockerfile|Containerfile)([.-][\w.-]+)?$/i.test(name)) return 'dockerfile';
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? EXT[m[1].toLowerCase()] || null : null;
}

export function isCode(path) {
  return langOf(path) !== null;
}

export function isConfig(path) {
  return CONFIG.has(langOf(path));
}

