// What is in this folder (git repo, app framework, a built site, settings), and `wrkr init`: the
// optional .wrkr.yml and .wrkr/.gitignore, nothing else. Nothing here runs a check or sends anything
// anywhere.
import { existsSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, dirname, delimiter, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadConfig } from '#config';
import { ensureWrkrIgnore } from './trust.js';

// The few .wrkr.yml values the page checks start from, as plain strings.
export function readConfig(root) {
  const { file, config: c } = loadConfig(root);
  if (!file) return {};
  const out = {
    url: c.accessibility?.urls?.find((u) => /^https?:/i.test(u)) ?? c.agent_readiness?.url,
    app: c.accessibility?.app,
    pages: c.accessibility?.pages != null ? String(c.accessibility.pages) : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined && v !== ''));
}

// A program on PATH (with PATHEXT on Windows), or null.
export function which(name, env = process.env) {
  const exts = process.platform === 'win32' ? (env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';').filter(Boolean).concat('') : [''];
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext.toLowerCase());
      const q = join(dir, name + ext);
      for (const c of [q, p]) { try { if (statSync(c).isFile()) return c; } catch { /* not here */ } }
    }
  }
  return null;
}

export function gitRoot(dir) {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}

const FRAMEWORKS = [
  ['next', 'Next.js', 3000], ['nuxt', 'Nuxt', 3000], ['@sveltejs/kit', 'SvelteKit', 5173], ['@angular/core', 'Angular', 4200],
  ['astro', 'Astro', 4321], ['@remix-run/react', 'Remix', 5173], ['gatsby', 'Gatsby', 8000], ['vite', 'Vite', 5173],
  ['react-scripts', 'Create React App', 3000], ['vue', 'Vue', 5173], ['svelte', 'Svelte', 5173], ['react', 'React', 3000],
];

export function detect(root) {
  const git = gitRoot(root);
  let remote = null;
  if (git) {
    const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: git, encoding: 'utf8' });
    if (r.status === 0) remote = r.stdout.trim() || null;
  }
  let pkg = null;
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); } catch { /* not a node project */ }
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const fw = FRAMEWORKS.find(([d]) => deps[d]);
  const built = ['dist', 'build', 'out', '_site', 'public', 'www', '.'].find((d) => existsSync(join(root, d, 'index.html'))) ?? null;
  const config = readConfig(root);
  return {
    root,
    git: git && { root: git, remote },
    app: pkg ? { name: pkg.name ?? basename(root), framework: fw?.[1] ?? null, devPort: fw?.[2] ?? null, dev: pkg.scripts?.dev ? 'npm run dev' : pkg.scripts?.start ? 'npm start' : null, build: pkg.scripts?.build ? 'npm run build' : null } : null,
    built: built && (built === '.' ? root : join(root, built)),
    config,
  };
}

export function wrkrYml(f) {
  // A localhost address means nothing in CI or on a teammate's laptop: write a path (resolved against --url) and no URL for agent readiness.
  const given = f.config.url && !/localhost|127\.0\.0\.1|\[::1\]/.test(f.config.url) ? f.config.url : '';
  const starts = !!f.app?.dev; // a project that says how it runs is looked at while it runs, not as a folder of files
  const web = !!(f.config.url || f.app?.devPort || (starts && f.built));
  const url = given;
  const app = f.built && !starts ? (basename(f.built) === basename(f.root) ? '.' : basename(f.built)) : '';
  return `# The settings of the wrkr for this project: https://github.com/thewrkr/wrkr
# Every key is optional; delete what you don't need. \`wrkr config check\` checks this file.
version: 1
ai:
  source: auto        # auto | agent | key | endpoint | none (see \`wrkr ai\`)
pr:
  comments: inline    # inline | summary | off
  max_inline: 10
  block_on: [review, security]
review:
  enabled: true
  fail_on: high       # info | low | medium | high | critical | never
security:
  enabled: true
  fail_on: high
accessibility:
  enabled: ${url || app || web ? 'true' : 'false'}
${url ? `  urls: [${JSON.stringify(url)}]\n` : web ? '  urls: ["/"]     # a path of your app; the wrkr starts it, or say where it runs with --url\n' : ''}${app && !url && !web ? `  app: ${JSON.stringify(app)}\n` : ''}  fail_on: serious
agent_readiness:
  enabled: ${url ? 'true' : 'false'}
${url ? `  url: ${JSON.stringify(url)}\n` : ''}`;
}

/** Writes .wrkr.yml and .wrkr/.gitignore when they are not there (force: .wrkr.yml again). { written, skipped } */
export function init(root, { force = false, facts = detect(root) } = {}) {
  const written = [], skipped = [];
  const yml = join(root, '.wrkr.yml');
  if (existsSync(yml) && !force) skipped.push(yml);
  else { writeFileSync(yml, wrkrYml(facts)); written.push(yml); }
  const ignore = ensureWrkrIgnore(root);
  (ignore ? written : skipped).push(ignore ?? join(root, '.wrkr', '.gitignore'));
  return { written, skipped };
}
