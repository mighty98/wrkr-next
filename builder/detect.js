// Detect how to install, build and serve a UI repo from its files alone.
// Returns a recipe; nothing here runs repo code.
//
// Principles:
// - Every decision cites a file the toolchain itself reads (lockfile,
//   packageManager, engines, .nvmrc, nx.json/project.json, angular.json,
//   svelte.config dependency) rather than guessing from names.
// - The build output directory is NOT predicted here: build.js observes which
//   files the build wrote and serves from there.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const read = (dir, f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } };
const json = (dir, f) => { const s = read(dir, f); try { return s ? JSON.parse(s) : null; } catch { return null; } };

// Server-rendered frameworks: identified by the framework package, started by
// the framework's documented production server. Anything else is served as
// static files from the directory the build wrote.
const SERVER_FRAMEWORKS = [
  ['next', (d) => d.next, () => ({ start: 'node_modules/.bin/next start -p $PORT -H 0.0.0.0' })],
  // (`nuxt generate` is Nuxt's documented static build: no server to start.)
  ['nuxt', (d, term) => d.nuxt && !(['nuxt', 'nuxi'].includes(term?.tool) && term.args[0] === 'generate'), () => ({ start: 'node .output/server/index.mjs', needs: '.output/server/index.mjs' })],
  ['sveltekit', (d) => d['@sveltejs/kit'], sveltekitServe],
  ['solid-start', (d) => d['@solidjs/start'], () => ({ start: 'node .output/server/index.mjs', needs: '.output/server/index.mjs' })],
  ['remix', (d) => d['@remix-run/serve'] || d['@react-router/serve'], (_, run) => ({ start: run('start') })],
];
const CLIENT_FRAMEWORKS = [
  ['astro', (d) => d.astro], ['angular', (d) => d['@angular/core']], ['vue', (d) => d.vue], ['svelte', (d) => d.svelte],
  ['solid', (d) => d['solid-js']], ['preact', (d) => d.preact], ['react', (d) => d.react], ['lit', (d) => d.lit],
];

// SvelteKit's output depends on its adapter (a dependency). adapter-node
// writes a Node server; adapter-static writes files; every other adapter
// targets a hosting platform, so use SvelteKit's documented local production
// server, `vite preview`, which runs the built server code adapter-independently.
function sveltekitServe(deps) {
  if (deps['@sveltejs/adapter-static']) return null;
  if (deps['@sveltejs/adapter-node']) return { start: 'node build', needs: 'build/index.js', how: 'adapter-node' };
  return { start: 'node_modules/.bin/vite preview --host 0.0.0.0 --port $PORT --strictPort', how: 'vite preview (non-node adapter)' };
}

// ---- package manager -------------------------------------------------------
const readFileSafe = (f) => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
// `packageManager` (read by corepack) wins; else the lockfile present.
function packageManager(dir, pkg) {
  const field = pkg.packageManager?.match(/^(npm|pnpm|yarn|bun)@([^+\s]+)/);
  const lock = existsSync(join(dir, 'pnpm-lock.yaml')) ? 'pnpm'
    : existsSync(join(dir, 'yarn.lock')) ? 'yarn'
    : existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock')) ? 'bun'
    : 'npm';
  const name = field?.[1] ?? lock;
  // Unpinned pnpm: corepack takes the newest, but pnpm 11 dropped
  // `onlyBuiltDependencies` (its build allow-list) and fails on every
  // dependency build it then ignores. A workspace file that sets it was
  // written for pnpm 10, so pnpm 10 installs it.
  const pnpm10 = name === 'pnpm' && !field && /^onlyBuiltDependencies:/m.test(readFileSafe(join(dir, 'pnpm-workspace.yaml')));
  const version = field?.[2] ?? (pnpm10 ? '10.x' : null);
  const berry = name === 'yarn' && (existsSync(join(dir, '.yarnrc.yml')) || (version && !version.startsWith('1.')));
  const install = {
    npm: existsSync(join(dir, 'package-lock.json')) || existsSync(join(dir, 'npm-shrinkwrap.json')) ? 'npm ci' : 'npm install',
    pnpm: 'pnpm install --frozen-lockfile',
    yarn: berry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile',
    bun: 'bun install --frozen-lockfile',
  }[name];
  // When the lockfile is broken or out of sync with package.json the locked
  // install is impossible; this resolves from package.json ranges instead.
  const installUnlocked = {
    npm: 'npm install', pnpm: 'pnpm install --no-frozen-lockfile',
    yarn: berry ? 'yarn install --no-immutable' : 'yarn install --no-frozen-lockfile', bun: 'bun install',
  }[name];
  // Each runner forwards extra arguments to the script; npm needs `--`.
  const run = (s, args = '') => ({ npm: `npm run ${s}${args ? ` -- ${args}` : ''}`, pnpm: `pnpm run ${s} ${args}`, yarn: `yarn run ${s} ${args}`, bun: `bun run ${s} ${args}` }[name]).trim();
  return { name, version, install, installUnlocked, run };
}

// ---- Node version ----------------------------------------------------------
// Constraints come from .nvmrc / .node-version (exact or major) and
// engines.node (a semver range). build.js intersects them with the published
// Node LTS lines and tries the newest satisfying line first.
function nodeConstraint(dir, pkg) {
  const file = ['.nvmrc', '.node-version'].find((f) => read(dir, f));
  const pin = file ? read(dir, file).trim().replace(/^v/, '') : null;
  const exact = pin?.match(/^(\d+)/)?.[1] ?? null; // "lts/*" etc. carry no version
  return { pin: exact, pinSource: exact ? file : null, range: pkg.engines?.node ?? pkg.volta?.node ?? null };
}

// Does any version in major `m` satisfy the npm semver range `range`?
export function majorSatisfies(m, range) {
  if (!range || /^\s*(\*|x|latest)?\s*$/i.test(range)) return true;
  const v = (s) => { const p = s.replace(/^v/, '').split('.'); return p.map((x) => (/^\d+$/.test(x) ? Number(x) : null)); };
  const cmp = (a, b) => { for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0); return 0; };
  const INF = [Infinity, 0, 0];
  return range.split('||').some((alt) => {
    let lo = [0, 0, 0], hi = INF, hiIncl = false;
    const raise = (x) => { if (cmp(x, lo) > 0) lo = x; };
    const lower = (x, incl) => { if (cmp(x, hi) < 0 || (cmp(x, hi) === 0 && !incl)) { hi = x; hiIncl = incl; } };
    const hy = alt.match(/^\s*(\S+)\s+-\s+(\S+)\s*$/);
    const comps = hy ? [`>=${hy[1]}`, `<=${hy[2]}`] : alt.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').trim().split(/\s+/).filter(Boolean);
    for (const c of comps) {
      const [, op = '', ver] = c.match(/^(>=|<=|>|<|=|\^|~)?\s*(.+)$/) ?? [];
      const p = v(ver);
      const parts = p.findIndex((x) => x === null) === -1 ? p.length : p.findIndex((x) => x === null);
      const base = [p[0] ?? 0, parts > 1 ? p[1] : 0, parts > 2 ? p[2] : 0];
      const nextUp = parts <= 1 ? [base[0] + 1, 0, 0] : [base[0], base[1] + 1, 0];
      if (op === '>=') raise(base);
      else if (op === '>') raise(parts < 3 ? nextUp : [base[0], base[1], base[2] + 1]);
      else if (op === '<') lower(base, false);
      else if (op === '<=') lower(parts < 3 ? nextUp : base, parts === 3);
      else if (op === '^') { raise(base); lower(base[0] > 0 || parts === 1 ? [base[0] + 1, 0, 0] : [0, base[1] + 1, 0], false); }
      else if (op === '~') { raise(base); lower(parts === 1 ? [base[0] + 1, 0, 0] : [base[0], base[1] + 1, 0], false); }
      else { raise(base); lower(parts < 3 ? nextUp : base, parts === 3); }
    }
    // Overlap of [lo, hi) with [m.0.0, m+1.0.0)
    const mLo = [m, 0, 0], mHi = [m + 1, 0, 0];
    const upper = cmp(hi, mLo) > 0 || (hiIncl && cmp(hi, mLo) === 0);
    return cmp(lo, mHi) < 0 && upper && (cmp(lo, hi) < 0 || (hiIncl && cmp(lo, hi) === 0));
  });
}

// ---- workspaces and the app project ----------------------------------------
function nxProjects(dir) {
  const out = [];
  const walk = (rel, depth) => {
    if (depth > 4) return;
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'node_modules' || e.name.startsWith('.') || e.name === 'dist') continue;
      const sub = rel ? `${rel}/${e.name}` : e.name;
      const p = json(dir, `${sub}/project.json`);
      if (p) out.push({ ...p, root: sub, name: p.name ?? e.name });
      walk(sub, depth + 1);
    }
  };
  walk('', 0);
  return out;
}

// ---- the bundler the build script ends in ----------------------------------
// Extra CLI arguments appended to `<pm> run build` land on the LAST command of
// the script, so that command decides which flags can be passed.
function terminalCommand(pkg, script, seen = new Set()) {
  const body = pkg.scripts?.[script];
  if (!body || seen.has(script)) return null;
  seen.add(script);
  const last = body.split(/&&|;|\|\|/).map((s) => s.trim()).filter(Boolean).pop();
  const toks = last.split(/\s+/);
  while (toks.length && (/^\w+=/.test(toks[0]) || ['cross-env', 'npx', 'bunx', 'dotenv', '--'].includes(toks[0]) || (toks[0] === 'pnpm' && toks[1] === 'exec') || toks[0] === 'exec')) toks.shift();
  // `npm run x`, `pnpm x`, `yarn x`: follow into script x.
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(toks[0])) {
    const t = toks[1] === 'run' ? toks[2] : toks[1];
    if (pkg.scripts?.[t]) return terminalCommand(pkg, t, seen);
  }
  return { tool: toks[0], args: toks.slice(1), text: last };
}

// Each bundler's own documented switch for production source maps.
//   vite:     `vite build --sourcemap`                (vite.dev/guide/cli)
//   ng:       `ng build --source-map`                 (angular.dev/cli/build)
//   rollup:   `rollup --sourcemap`                    (rollupjs.org/command-line-interface)
//   webpack:  `webpack --devtool source-map`          (webpack-cli)
//   react-scripts: GENERATE_SOURCEMAP=true            (create-react-app advanced config)
//   nuxt:     `sourcemap.client` option; set via .nuxtrc, Nuxt's documented rc file
//   nx:       target option override, named by the executor's schema
//   parcel:   on by default for `parcel build`
//   next:     only `productionBrowserSourceMaps` in next.config (no CLI/env switch)
function sourceMapRequest(term, ctx) {
  if (!term) return { how: 'no build script' };
  const { tool, args } = term;
  if (tool === 'vite') return { args: '--sourcemap', how: 'vite --sourcemap' };
  if (tool === 'ng') return { args: '--source-map', how: 'ng build --source-map' };
  if (tool === 'rollup') return { args: '--sourcemap', how: 'rollup --sourcemap' };
  if (tool === 'webpack' || tool === 'webpack-cli') return { args: '--devtool source-map', how: 'webpack --devtool source-map' };
  if (tool === 'react-scripts') return { env: { GENERATE_SOURCEMAP: 'true' }, how: 'GENERATE_SOURCEMAP=true' };
  if (tool === 'parcel') return { how: 'parcel default' };
  if (tool === 'nuxt' || tool === 'nuxi') return { rc: { file: '.nuxtrc', line: 'sourcemap.client=true' }, how: '.nuxtrc sourcemap.client=true' };
  if (tool === 'nx') {
    // `nx run proj:target[:config]` or `nx build proj` / `nx target proj`
    const spec = args[0] === 'run' ? args[1] : args[1] ? `${args[1]}:${args[0]}` : null;
    const [proj, target] = (spec ?? '').split(':');
    const p = ctx.nxProjects.find((x) => x.name === proj);
    const executor = p?.targets?.[target]?.executor ?? '';
    // Angular and webpack executors take `sourceMap`; vite executors take `sourcemap`.
    if (/angular|webpack|rspack|esbuild/.test(executor)) return { args: '--sourceMap=true', how: `nx override sourceMap (${executor})`, project: p };
    if (/vite/.test(executor)) return { args: '--sourcemap=true', how: `nx override sourcemap (${executor})`, project: p };
    return { how: `nx executor ${executor || 'unknown'}: no known source-map option`, project: p };
  }
  if (tool === 'next') return { how: 'next: only next.config productionBrowserSourceMaps; not requested' };
  return { how: `${tool}: no known source-map switch` };
}

function bundlerOf(term, deps, nxProject) {
  if (term?.tool === 'nx') {
    const ex = Object.values(nxProject?.targets ?? {}).map((t) => t.executor).find((e) => /build|application|browser/.test(e ?? ''));
    return ex ? `nx → ${ex}` : 'nx';
  }
  const t = term?.tool;
  if (t === 'ng') return 'angular-cli';
  if (t === 'nuxt' || t === 'nuxi') return 'nuxt (vite)';
  if (t === 'svelte-kit') return 'vite';
  return t ?? (deps.vite ? 'vite' : 'unknown');
}

// Builds run offline. Angular's production optimization inlines Google Fonts
// CSS by downloading it at build time; its documented switch to skip that is
// `optimization.fonts: false` (angular.dev/reference/configs/workspace-config
// #optimization-configuration). The fonts' <link> then stays in index.html and
// the browser loads it at runtime, as in development builds. Returns config
// edits for every Angular build target (angular.json or Nx project.json).
const ANGULAR_BUILDERS = /^@angular(-devkit)?\/build(-angular)?:(application|browser|browser-esbuild)$|^@nx\/angular:(application|browser-esbuild|webpack-browser)$/;
const offlineOptimization = (o) => {
  if (o === false) return false;
  const base = o === true || o === undefined ? { scripts: true, styles: { minify: true, inlineCritical: true } } : o;
  return { ...base, fonts: false };
};
function angularOfflineEdits(dir, nx) {
  const files = [];
  const ng = json(dir, 'angular.json');
  if (ng) files.push(['angular.json', ng, Object.values(ng.projects ?? {}).map((p) => p.architect?.build ?? p.targets?.build)]);
  for (const p of nx) {
    const doc = json(dir, `${p.root}/project.json`);
    files.push([`${p.root}/project.json`, doc, Object.values(doc?.targets ?? {})]);
  }
  const edits = [];
  for (const [file, doc, targets] of files) {
    let changed = false;
    for (const t of targets) {
      if (!t || !ANGULAR_BUILDERS.test(t.builder ?? t.executor ?? '')) continue;
      t.options ??= {};
      // Unset optimization defaults to on for these builders.
      const next = offlineOptimization(t.options.optimization);
      if (JSON.stringify(next) !== JSON.stringify(t.options.optimization)) { t.options.optimization = next; changed = true; }
      for (const c of Object.values(t.configurations ?? {})) {
        if (c.optimization === undefined || c.optimization === false) continue;
        const n = offlineOptimization(c.optimization);
        if (JSON.stringify(n) !== JSON.stringify(c.optimization)) { c.optimization = n; changed = true; }
      }
    }
    if (changed) edits.push({ file, content: `${JSON.stringify(doc, null, 2)}\n`, why: 'optimization.fonts=false (offline build)' });
  }
  return edits;
}

// Files whose contents decide the recipe; their hash keys the recipe cache.
const KEY_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  '.nvmrc', '.node-version', 'nx.json', 'angular.json', 'pnpm-workspace.yaml'];

// script: the production build script, when the project names it otherwise
// than `build` (an input from the project's docs, e.g. `build:production`).
export function detect(dir, { script = 'build' } = {}) {
  const pkg = json(dir, 'package.json');
  if (!pkg) throw new Error('no package.json at repo root');
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const pm = packageManager(dir, pkg);
  const node = nodeConstraint(dir, pkg);

  const isNx = existsSync(join(dir, 'nx.json'));
  const projects = isNx ? nxProjects(dir) : [];
  const workspaces = !!(pkg.workspaces || isNx || (read(dir, 'pnpm-workspace.yaml') ?? '').match(/^packages:/m) || existsSync(join(dir, 'turbo.json')));

  // The repo's own declared build is the root `build` script. An Nx
  // workspace without one builds its default application project.
  let buildScript = pkg.scripts?.[script] ? script : null;
  let term = terminalCommand(pkg, script);
  let buildCmd = null;
  // Arguments appended to `<pm> run <script>` reach its last command. When
  // that command isn't the bundler (`vite build && workbox copyLibraries
  // dist/`), the script's own commands are run instead, the switch added to
  // the bundler's command, with the package's binaries on PATH as the
  // package manager would put them.
  let inline = null;
  if (buildScript && !sourceMapRequest(term, { nxProjects: [] }).args) {
    const segs = pkg.scripts[buildScript].split(/(&&|;|\|\|)/);
    const i = segs.findIndex((seg, k) => k % 2 === 0 && sourceMapRequest(terminalCommand({ scripts: { x: seg } }, 'x'), { nxProjects: [] }).args);
    if (i >= 0) {
      const t = terminalCommand({ scripts: { x: segs[i] } }, 'x');
      inline = { segs, i, term: t };
      term = t;
    }
  }
  if (!buildScript && isNx) {
    const apps = projects.filter((p) => p.projectType === 'application' && p.targets?.build);
    const nx = json(dir, 'nx.json');
    const app = apps.find((p) => p.name === nx?.defaultProject) ?? (apps.length === 1 ? apps[0] : null);
    if (!app) throw new Error(`nx workspace: cannot choose an app among [${apps.map((p) => p.name)}] (no root build script, no defaultProject)`);
    term = { tool: 'nx', args: ['run', `${app.name}:build`], text: `nx run ${app.name}:build` };
    buildCmd = `node_modules/.bin/nx run ${app.name}:build`;
  }
  const sm = sourceMapRequest(term, { nxProjects: projects });
  if (inline) {
    inline.segs[inline.i] = `${inline.segs[inline.i].trimEnd()} ${sm.args} `;
    buildCmd = `PATH="$PWD/node_modules/.bin:$PATH" bash -c ${JSON.stringify(inline.segs.join(''))}`;
  } else if (buildScript) buildCmd = pm.run(buildScript, sm.args ?? '');
  else if (buildCmd && sm.args) buildCmd += ` ${sm.args}`;

  const serverFw = SERVER_FRAMEWORKS.map(([name, test, serve]) => test(deps, term) && [name, serve(deps, (s) => pm.run(s))]).find(Boolean);
  const serve = serverFw?.[1] ?? null;
  const framework = serverFw?.[0] ?? CLIENT_FRAMEWORKS.find(([, test]) => test(deps))?.[0] ?? 'unknown';

  const edits = angularOfflineEdits(dir, projects);

  // Keyed on the files as the build will see them (after edits), so a
  // rebuild of an already-edited clone hits the same cache entry.
  const key = createHash('sha256');
  const edited = Object.fromEntries(edits.map((e) => [e.file, e.content]));
  for (const f of KEY_FILES) key.update(`${f}\0${edited[f] ?? read(dir, f) ?? ''}\0`);

  return {
    framework,
    bundler: bundlerOf(term, deps, sm.project),
    mode: serve ? 'server' : 'static',
    pm: pm.name, pmVersion: pm.version,
    node,
    workspaces, nxProject: sm.project?.name ?? null,
    install: pm.install,
    installUnlocked: pm.installUnlocked,
    build: buildCmd,
    buildTool: term?.text ?? null,
    sourcemap: { how: sm.how, env: sm.env ?? {}, rc: sm.rc ?? null },
    edits, // config edits applied before building: [{ file, content, why }]
    start: serve?.start ?? null,
    startNeeds: serve?.needs ?? null,
    serveHow: serve?.how ?? null,
    key: key.digest('hex').slice(0, 16),
  };
}
