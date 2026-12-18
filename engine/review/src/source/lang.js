// Language detection by extension, mapped to tree-sitter grammars.
// Languages without a WASM grammar (hcl, dockerfile, sql, fsharp, haskell, r,
// perl) and component files (vue, svelte, html) are handled in symbols.js.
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

export function isTest(path) {
  return /(^|\/)(tests?|__tests__|spec|specs)\//i.test(path)
    || /(^|\/)test_[^/]+\.py$/.test(path)
    || /_test\.(go|py|rb)$/.test(path)
    || /\.(test|spec)\.[jt]sx?$/.test(path)
    || /_spec\.rb$/.test(path)
    || /Tests?\.(java|kt|cs|fs)$/.test(path)
    || /Spec\.hs$/.test(path)
    || /\.bats$/.test(path)
    || /(^|\/)test-[^/]+\.[rR]$/.test(path);
}

export function isGenerated(path) {
  return /(^|\/)(node_modules|vendor|dist|build|\.next|target|__generated__|generated|obj|\.terraform|zig-cache|\.zig-cache)\//.test(path)
    || /\.(Designer|g|g\.i)\.cs$|\.tfstate(\.backup)?$|(^|\/)packages\.lock\.json$|\.terraform\.lock\.hcl$/.test(path)
    || /\.(min\.js|lock|map|snap)$/.test(path)
    || /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|go\.sum|Cargo\.lock|poetry\.lock|Gemfile\.lock)$/.test(path);
}

/** git pathspecs for files of the same language family, used to scope reference search. */
export function pathspecsFor(lang) {
  const fam = {
    python: ['*.py'], javascript: ['*.js', '*.jsx', '*.mjs', '*.cjs', '*.ts', '*.tsx', '*.vue', '*.svelte'],
    typescript: ['*.ts', '*.tsx', '*.js', '*.jsx', '*.mts', '*.vue', '*.svelte'], tsx: ['*.ts', '*.tsx', '*.js', '*.jsx'],
    go: ['*.go'], java: ['*.java', '*.kt'], kotlin: ['*.kt', '*.java'], ruby: ['*.rb', '*.rake', '*.erb', '*.haml'],
    rust: ['*.rs'], php: ['*.php'], c_sharp: ['*.cs', '*.cshtml', '*.razor', '*.fs'], swift: ['*.swift'], scala: ['*.scala'],
    c: ['*.c', '*.h'], cpp: ['*.cc', '*.cpp', '*.h', '*.hpp', '*.cxx'],
    fsharp: ['*.fs', '*.fsx', '*.fsi', '*.cs'], objc: ['*.m', '*.mm', '*.h'], zig: ['*.zig'], haskell: ['*.hs'],
    r: ['*.R', '*.r', '*.Rmd'], perl: ['*.pl', '*.pm', '*.t'], bash: ['*.sh', '*.bash', '*.zsh', '*.bats', 'Dockerfile', '*.yml', '*.yaml', 'Makefile'],
    hcl: ['*.tf', '*.tfvars', '*.hcl'], dockerfile: ['Dockerfile', '*.Dockerfile', '*.dockerfile', '*.yml', '*.yaml'],
    yaml: ['*.yml', '*.yaml'], sql: ['*.sql', '*.py', '*.js', '*.ts', '*.java', '*.cs', '*.go', '*.rb', '*.php'],
    vue: ['*.vue', '*.js', '*.ts'], svelte: ['*.svelte', '*.js', '*.ts'], html: ['*.html', '*.htm', '*.js', '*.css'], css: ['*.css', '*.scss', '*.less', '*.html', '*.vue', '*.svelte', '*.jsx', '*.tsx'],
  }[lang];
  return fam || [];
}
