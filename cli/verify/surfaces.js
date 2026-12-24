// Surface enumeration, Phase 1 of the multi-surface engine (MULTI-SURFACE-DESIGN.md),
// made ECOSYSTEM-AWARE so it covers every product type, not just JS/Node.
//
// Universal reach is not total coverage: today verify drives ONE surface per app (a web
// dev server, or a Dockerfile HTTP service). A monorepo also has a CLI, a desktop GUI
// and many libraries, in any language, that are structurally unreachable, so their
// regressions are never booted. This module reads a repo and its workspaces statically
// (no launch, no network) and lists the entry points that COULD be driven. CLI and
// library surfaces come from the ecosystem registry (node, rust, go, python, java,
// ruby, dotnet); web/gui/api are detected from the Node manifest / Dockerfile here (they
// already span languages via the Docker "world"). Report-only: changes nothing driven.
//
// A surface: { kind, ecosystem?, workspace, dir, ... }. Kinds, ranked by reachability:
//   gui · cli · api · web · library · worker.

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, basename, relative, isAbsolute } from 'node:path';
import { cliSurfacesIn, librarySurfacesIn } from './ecosystems.js';

const readJSON = (f) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };

const WEB_DEPS = ['react', 'react-dom', 'vue', 'svelte', '@sveltejs/kit', '@angular/core', 'next', 'nuxt', 'vite', 'solid-js', 'preact', 'astro', '@remix-run/react'];
const SERVER_DEPS = ['express', 'fastify', 'koa', '@hapi/hapi', '@nestjs/core', 'hono', 'restify'];
const DEV_SCRIPT = /^(dev|start|serve|preview)$/;

const pickDevScript = (scripts = {}) => {
  for (const name of ['dev', 'start', 'serve', 'preview']) if (scripts[name]) return `npm run ${name}`;
  return null;
};

const hasServiceDockerfile = (dir) => {
  const f = join(dir, 'Dockerfile');
  if (!existsSync(f)) return false;
  try { return /^\s*(CMD|ENTRYPOINT)\b/im.test(readFileSync(f, 'utf8')); } catch { return false; }
};

// Web / desktop-GUI / HTTP-API surfaces from a Node package.json (these stay Node-based for
// now; CLI and library come from the ecosystem registry and cover every language).
export function webGuiApiSurfaces(dir, pkg) {
  if (!pkg) return [];
  const out = [];
  const workspace = pkg.name || basename(dir);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const depNames = Object.keys(deps);
  const scripts = pkg.scripts || {};

  const guiRun = pickDevScript(scripts); // the app's run/dev entry, the generic tier's crash-smoke command
  if (deps.electron || depNames.some((d) => d.startsWith('@electron/'))) {
    out.push({ kind: 'gui', ecosystem: 'node', framework: 'electron', workspace, dir, entry: pkg.main || null, run: guiRun });
  } else if (existsSync(join(dir, 'src-tauri')) || deps['@tauri-apps/api']) {
    out.push({ kind: 'gui', ecosystem: 'node', framework: 'tauri', workspace, dir, entry: pkg.main || null, run: guiRun });
  }
  if (depNames.some((d) => SERVER_DEPS.includes(d))) {
    out.push({ kind: 'api', ecosystem: 'node', workspace, dir, entry: pkg.main || (scripts.start ? 'npm run start' : null), start: pickDevScript(scripts) });
  }
  const builtIndex = ['dist/index.html', 'build/index.html', 'public/index.html'].find((p) => existsSync(join(dir, p)));
  const devScript = Object.keys(scripts).some((s) => DEV_SCRIPT.test(s));
  if (depNames.some((d) => WEB_DEPS.includes(d)) && (devScript || builtIndex)) {
    out.push({ kind: 'web', ecosystem: 'node', workspace, dir, start: pickDevScript(scripts), builtIndex: builtIndex || null });
  }
  return out;
}

// Monorepo dirs where a surface may live: the root, JS workspaces, and common monorepo
// subdirs of ANY ecosystem (one level under packages/crates/apps/… that holds a manifest).
const MANIFESTS = ['package.json', 'Cargo.toml', 'go.mod', 'pyproject.toml', 'setup.py', 'setup.cfg', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'Gemfile'];
const MONO_GLOBS = ['packages', 'crates', 'apps', 'libs', 'services', 'modules', 'cmd', 'components'];
function readdirIfDir(dir) { try { return statSync(dir).isDirectory() ? readdirSync(dir) : []; } catch { return []; } }
const dirHasManifest = (dir) => MANIFESTS.some((m) => existsSync(join(dir, m))) || readdirIfDir(dir).some((f) => /\.(cs|fs)proj$/.test(f) || f.endsWith('.gemspec'));
const workspaceName = (dir) => readJSON(join(dir, 'package.json'))?.name || basename(dir);

function surfaceDirs(root) {
  const seen = new Set();
  const dirs = [];
  const add = (dir) => { if (!seen.has(dir) && dirHasManifest(dir)) { seen.add(dir); dirs.push({ dir, workspace: workspaceName(dir) }); } };
  add(root);
  const ws = readJSON(join(root, 'package.json'))?.workspaces;
  const globs = Array.isArray(ws) ? ws : Array.isArray(ws?.packages) ? ws.packages : [];
  for (const g of globs) { const m = /^(.*)\/\*$/.exec(g); if (m) for (const n of readdirIfDir(join(root, m[1]))) add(join(root, m[1], n)); else add(join(root, g)); }
  for (const base of MONO_GLOBS) for (const n of readdirIfDir(join(root, base))) add(join(root, base, n));
  return dirs;
}

const RANK = { gui: 0, cli: 1, api: 2, web: 3, library: 4, worker: 5 };

/** Every surface a repo exposes, across its root and workspaces of every ecosystem,
 * ranked by reachability. Static only, reads manifests and the filesystem, launches nothing. */
export function detectSurfaces(root) {
  const out = [];
  if (hasServiceDockerfile(root)) out.push({ kind: 'api', ecosystem: 'docker', workspace: readJSON(join(root, 'package.json'))?.name || '.', dir: root, entry: 'Dockerfile' });

  for (const { dir, workspace } of surfaceDirs(root)) {
    const pkg = readJSON(join(dir, 'package.json'));
    if (pkg) out.push(...webGuiApiSurfaces(dir, pkg));
    out.push(...cliSurfacesIn(dir, workspace));
    out.push(...librarySurfacesIn(dir, workspace));
  }

  const seen = new Set();
  const deduped = out.filter((s) => {
    const key = `${s.kind}:${s.dir}:${s.command || ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  deduped.sort((a, b) => (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9));
  return deduped;
}

/**
 * The app to start for a change, when nobody said how: { start, dir, workspace, others } or null. The one that holds the
 * changed files, else one that uses a package which does (as its manifest says), else the only one there is.
 * A desktop app is not started here: it would open a window.
 */
export function appToStart(root, surfaces, changed) {
  const gui = new Set(surfaces.filter((s) => s.kind === 'gui').map((s) => s.dir));
  const apps = [];
  for (const s of surfaces) if (/^(web|api)$/.test(s.kind) && s.start && !gui.has(s.dir) && !apps.some((a) => a.dir === s.dir)) apps.push(s);
  if (!apps.length) return null;
  const under = (dir, file) => { const r = relative(dir, join(root, file)); return !r.startsWith('..') && !isAbsolute(r); };
  // the innermost package a file is in
  const homes = surfaceDirs(root).map((d) => d.dir).sort((a, b) => b.length - a.length), homeOf = (file) => homes.find((d) => under(d, file));
  const touched = new Set(changed.map(homeOf).filter(Boolean)), names = new Map(), uses = new Map();
  for (const d of homes) { const pkg = readJSON(join(d, 'package.json')); if (pkg?.name) names.set(pkg.name, d); uses.set(d, Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies })); }
  const reaches = (from) => { const seen = new Set([from]); for (const d of seen) for (const n of uses.get(d) ?? []) if (names.has(n)) seen.add(names.get(n)); return seen; };
  const pick = apps.find((a) => touched.has(a.dir)) ?? apps.find((a) => [...reaches(a.dir)].some((d) => touched.has(d))) ?? (apps.length === 1 ? apps[0] : null);
  return pick && { start: pick.start, dir: pick.dir, workspace: pick.workspace, others: apps.filter((a) => a !== pick).map((a) => a.workspace) };
}

/** One-line summary for the verify log: what's here (by kind, with non-node ecosystems), and which kinds are driven today. */
export function surfacesSummary(surfaces, drivenKinds = []) {
  if (!surfaces.length) return 'surfaces: none detected (single package, no bin/gui/server markers)';
  const byKind = {};
  for (const s of surfaces) (byKind[s.kind] ||= new Set()).add(s.workspace);
  const ecos = [...new Set(surfaces.map((s) => s.ecosystem).filter((e) => e && e !== 'node' && e !== 'docker'))];
  const parts = Object.entries(byKind).map(([kind, ws]) => `${kind}×${ws.size}`);
  const driven = surfaces.filter((s) => drivenKinds.includes(s.kind)).length;
  const undriven = surfaces.length - driven;
  const ecoNote = ecos.length ? ` [${ecos.join(', ')}]` : '';
  return `surfaces: ${parts.join(', ')}${ecoNote} (${driven} driven, ${undriven} not yet driven)`;
}
