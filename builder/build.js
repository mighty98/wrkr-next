// Universal builder: clone a UI repo, detect its toolchain, then install,
// build and serve it inside a gVisor sandbox.
//   node builder/build.js <git-url> [name] [--port 4100] [--dir <subdir>] [--script <build script>] [--boundary]
//
// --dir: the UI is a project of its own inside the repository (its own
// package.json and lockfile, e.g. frontend/ next to a backend); everything
// below runs in that directory.
//
// Phases and isolation:
//   install  network on (package registries), gVisor
//   build    network off, gVisor
//   serve    gVisor, on an internal network with no route out; a proxy
//            publishes the port on 127.0.0.1 so only the browser reaches it
// Runs Docker inside WSL from Windows; the same commands run natively on Linux.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { detect, majorSatisfies } from './detect.js';
import { serverPlan } from './server-app.mjs';
import { buildDjango } from './python-app.mjs';

const DISTRO = 'Ubuntu';
export const ROOT = '/var/lib/wrkr';
export const WORK = `${ROOT}/repos`;
const RECIPES = `${ROOT}/recipes`;
export const LOGS = `${ROOT}/logs`;
export const SANDBOX_NET = 'wrkr-sandbox'; // docker network --internal: no egress
// gVisor does not see Docker's embedded DNS, so the proxy reaches the app by
// a fixed address on the internal subnet, derived from the (unique) port.
const SANDBOX_SUBNET = '10.213.0.0/16';
export const sandboxIp = (port) => `10.213.${port >> 8}.${port & 255}`;
// Package-manager binaries (corepack shims, bun) and corepack's download
// cache live on one volume, filled during install (network on) and reused
// offline by build and serve.
const TOOLS = '/opt/wrkr';
const onWindows = process.platform === 'win32';
// Host path of a WSL path, for reading repo files directly.
export const hostPath = (p) => (onWindows ? `\\\\wsl.localhost\\${DISTRO}${p.replace(/\//g, '\\')}` : p);

export function sh(cmd, { quiet = false } = {}) {
  // `-e` runs bash directly; without it wsl.exe passes the line through the
  // login shell first, which expands `$VAR` before our bash sees it.
  const args = onWindows ? ['wsl', ['-d', DISTRO, '-u', 'root', '-e', 'bash', '-c', cmd]] : ['bash', ['-c', cmd]];
  const r = spawnSync(args[0], args[1], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (!quiet && r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    const err = new Error(`command failed (${r.status}): ${cmd.slice(0, 200)}\n${(r.stderr || r.stdout || '').slice(-3000)}`);
    err.output = (r.stdout ?? '') + (r.stderr ?? '');
    throw err;
  }
  return r.stdout;
}

export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const BASE_ENV = {
  CI: 'true',
  NODE_OPTIONS: '--max-old-space-size=4096',
  PATH: `${TOOLS}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  COREPACK_HOME: `${TOOLS}/corepack`,
  COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
  // Tools' documented switches to stay offline and non-interactive.
  NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NG_CLI_ANALYTICS: 'false',
  NUXT_TELEMETRY_DISABLED: '1', NEXT_TELEMETRY_DISABLED: '1', ASTRO_TELEMETRY_DISABLED: '1',
};

// Run a command in a gVisor container. Output goes to a log file; on failure
// the tail is in the thrown error.
export function docker(name, image, { network = 'none', ip, env = {}, detach = false, cmd, mounts = [], log }) {
  const e = Object.entries({ ...BASE_ENV, ...env }).map(([k, v]) => `-e ${k}=${q(v)}`).join(' ');
  const m = [...mounts, ['wrkr-tools', TOOLS]].map(([src, dst, ro]) => `-v ${src}:${dst}${ro ? ':ro' : ''}`).join(' ');
  // --init: a process that reaps children, so an orphan (a package manager's
  // child killed mid-install) never leaves a zombie gVisor can't remove.
  const run = `docker run --init ${detach ? '-d --restart unless-stopped' : '--rm'} --name ${name} --runtime=runsc --network ${network}${ip ? ` --ip ${ip}` : ''} ${e} ${m} -w /app ${image} bash -c ${q(cmd)}`;
  if (detach) return sh(`docker rm -f ${name} >/dev/null 2>&1; ${run}`, { quiet: true });
  // (A container left under this name by an interrupted run is removed first.)
  return sh(`mkdir -p ${LOGS}; docker rm -f ${name} >/dev/null 2>&1; ${run} > ${log} 2>&1; rc=$?; [ $rc = 0 ] || { tail -n 60 ${log}; exit $rc; }`, { quiet: true });
}

// Node release lines from nodejs.org, cached for a day. Candidates are LTS
// lines from 16 up: 16 is the first line whose bundled npm (7+) reads the
// v2/v3 lockfiles every current repo ships.
function ltsMajors() {
  const cache = `${ROOT}/node-releases.json`;
  sh(`mkdir -p ${ROOT}; find ${cache} -mmin -1440 2>/dev/null | grep -q . || curl -fsSL https://nodejs.org/dist/index.json -o ${cache}`, { quiet: true });
  const rel = JSON.parse(readFileSync(hostPath(cache), 'utf8'));
  return [...new Set(rel.filter((r) => r.lts).map((r) => Number(r.version.slice(1).split('.')[0])))].filter((m) => m >= 16).sort((a, b) => b - a);
}

function nodeLadder(c) {
  if (c.pin) return { ladder: [Number(c.pin)], why: `${c.pinSource} pins ${c.pin}` };
  const ok = ltsMajors().filter((m) => majorSatisfies(m, c.range));
  if (!ok.length) throw new Error(`no Node LTS line satisfies engines.node "${c.range}"`);
  return { ladder: ok, why: c.range ? `LTS lines satisfying engines "${c.range}", newest first` : 'no constraint: LTS lines, newest first' };
}

// Shell that installs the package manager onto the tools volume (network on).
function pmSetup(recipe) {
  const step = [`mkdir -p ${TOOLS}/bin`];
  if (recipe.pm === 'pnpm' || recipe.pm === 'yarn') {
    // A current corepack: the one bundled with older Node lines rejects
    // current package-manager signatures, and Node 25+ bundles none.
    step.push(`[ -x ${TOOLS}/bin/corepack ] || npm i -g --prefix ${TOOLS} corepack@latest`);
    step.push(`corepack enable --install-directory ${TOOLS}/bin ${recipe.pm}`);
    step.push(recipe.pmVersion ? `corepack install -g ${recipe.pm}@${recipe.pmVersion}` : `${recipe.pm} --version`);
  }
  if (recipe.pm === 'bun') {
    const v = recipe.pmVersion ?? 'latest';
    step.push(`[ -x ${TOOLS}/bin/bun ] && { [ ${q(v)} = latest ] || [ "$(bun --version)" = ${q(v)} ]; } || npm i -g --prefix ${TOOLS} bun@${v}`);
  }
  return step.join(' && ');
}

const readJson = (p) => { try { return JSON.parse(readFileSync(hostPath(p), 'utf8')); } catch { return null; } };

// boundary: run a server app mocked at its boundary (server-app.mjs): secrets
// wrkr sets, a throwaway database seeded by the app's own seed.
export function build(url, name = url.split('/').pop().replace(/\.git$/, ''), { port = 4100, dir = null, script = 'build', boundary = false } = {}) {
  const clone = `${WORK}/${name}`;
  const repo = dir ? `${clone}/${dir}` : clone;
  const t0 = Date.now();
  const timings = {};
  // Install and build containers are named per run, so two builds of the
  // same app (or a leftover of an earlier one) never collide on a name.
  const run = `${process.pid}-${t0.toString(36)}`;
  const installName = `wrkr-install-${name}-${run}`, buildName = `wrkr-build-${name}-${run}`;
  const log = (s) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);

  sh(`mkdir -p ${WORK} ${RECIPES} && (test -d ${clone}/.git || git clone -q --depth 1 --recurse-submodules --shallow-submodules ${q(url)} ${clone})`
    + ` && git -C ${clone} submodule update -q --init --recursive --depth 1`, { quiet: true });
  // A Django project (no JavaScript build): its own runner (python-app.mjs).
  if (boundary && existsSync(hostPath(`${repo}/manage.py`)) && !existsSync(hostPath(`${repo}/package.json`))) return buildDjango(url, name, { port, dir });
  const recipe = detect(hostPath(repo), { script });
  log(`detected ${JSON.stringify({ ...recipe, edits: recipe.edits.map((e) => `${e.file}: ${e.why}`) })}`);
  const plan = boundary && recipe.mode === 'server' ? serverPlan(hostPath(repo), recipe) : null;
  if (boundary && !plan) throw new Error(`--boundary needs a server app; detected a static ${recipe.framework} build`);
  if (plan) log(`boundary: db ${plan.db?.how ?? 'none'}; seed ${plan.seed?.how ?? 'none'}; session ${plan.session?.how ?? 'none'}`);

  // Recipe cache: what worked last time for the same lockfile and config.
  const cached = readJson(`${RECIPES}/${name}.json`);
  const hit = cached?.key === recipe.key && cached.node;
  let { ladder, why } = hit ? { ladder: [cached.node], why: 'recipe cache' } : nodeLadder(recipe.node);
  log(`node ladder [${ladder}] (${why})`);

  const image = (v) => `node:${v}`;
  const cacheMounts = [[`wrkr-cache-${recipe.pm}`, recipe.pm === 'npm' ? '/root/.npm' : '/root/.cache']];
  const repoMount = [repo, '/app'];
  const stamp = `${repo}/node_modules/.wrkr-installed`;

  // A lockfile the package manager itself rejects (corrupt, or out of sync
  // with package.json) cannot be installed as locked; resolve from
  // package.json ranges instead and record that the lockfile was not used.
  const LOCKFILE_REJECTED = /ERR_PNPM_BROKEN_LOCKFILE|ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_LOCKFILE_|can only install packages when your package\.json and package-lock\.json|npm-shrinkwrap\.json are in sync|Your lockfile needs to be updated|lockfile would have been modified|lockfile had changes, but lockfile is frozen/;
  const REGISTRY_FLAKE = /aborted due to timeout|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ERR_SOCKET_TIMEOUT|socket hang up/;
  let lockfile = hit && cached.lockfile?.startsWith('ignored') ? cached.lockfile : 'used';
  const installOn = (v) => {
    const t = Date.now();
    const attempt = (cmd, suffix) => docker(installName, image(v), {
      // pnpm puts its store at the project filesystem root when the default
      // store is on another device; keep it on the cache volume instead.
      // A slow registry: the package managers' documented fetch timeout and
      // retry settings (npm_config_* for npm and older pnpm, pnpm_config_* for pnpm 11), well above
      // their defaults (60 s, 2 retries).
      network: 'bridge', env: { npm_config_store_dir: '/root/.cache/pnpm-store', npm_config_fetch_timeout: '300000', npm_config_fetch_retries: '5', pnpm_config_fetch_timeout: '300000', pnpm_config_fetch_retries: '5' }, mounts: [repoMount, ...cacheMounts], log: `${LOGS}/${name}-install${suffix}.log`,
      cmd: `${pmSetup(recipe)} && ${cmd} && node -v > node_modules/.wrkr-installed`,
    });
    if (lockfile === 'used') {
      log(`install on node ${v}: ${recipe.install}`);
      try {
        try {
          attempt(recipe.install, '');
        } catch (e) {
          // A registry that timed out or dropped connections: once more.
          if (!REGISTRY_FLAKE.test(e.message)) throw e;
          log(`install hit the registry timing out (${e.message.match(REGISTRY_FLAKE)[0]}): retrying once`);
          attempt(recipe.install, '-retry');
        }
      } catch (e) {
        const why = e.message.match(LOCKFILE_REJECTED)?.[0];
        if (!why) throw e;
        sh(`docker rm -f ${installName} >/dev/null 2>&1 || true`, { quiet: true });
        lockfile = `ignored: package manager rejected it (${why})`;
      }
    }
    if (lockfile !== 'used') {
      log(`install on node ${v}: ${recipe.installUnlocked} (lockfile ${lockfile})`);
      attempt(recipe.installUnlocked, '-unlocked');
      // The unlocked install rewrites the lockfile; restore the repo's copy
      // so the recipe-cache key still describes the repo as cloned.
      sh(`cd ${repo} && git diff --name-only -- package-lock.json npm-shrinkwrap.json pnpm-lock.yaml yarn.lock bun.lock | xargs -r git checkout --`, { quiet: true });
    }
    timings.install = (Date.now() - t) / 1000;
  };
  const installedWith = () => { try { return readFileSync(hostPath(stamp), 'utf8').trim().replace(/^v/, '').split('.')[0]; } catch { return null; } };
  if (!installedWith()) {
    try {
      installOn(ladder[0]);
    } catch (e) {
      // The package manager's engine check names the Node range a dependency
      // requires. That is direct evidence, so it narrows the ladder (and
      // overrides an .nvmrc pin it contradicts).
      const need = /incompatible|notsup|Unsupported engine/i.test(e.message)
        && (e.message.match(/Expected version:?\s*"?([^"\n]+?)"?\.?\s*$/m)?.[1] ?? e.message.match(/Required: \{"node":"([^"]+)"/)?.[1]);
      const ok = need ? ltsMajors().filter((m) => majorSatisfies(m, need) && majorSatisfies(m, recipe.node.range)) : [];
      if (!ok.length) throw e;
      sh(`docker rm -f ${installName} >/dev/null 2>&1; rm -rf ${repo}/node_modules`, { quiet: true });
      ladder = ok;
      why = `a dependency requires node "${need}" (package-manager engine check)${recipe.node.pin ? `, overriding ${recipe.node.pinSource} pin ${recipe.node.pin}` : ''}`;
      log(`node ladder [${ladder}] (${why})`);
      installOn(ladder[0]);
    }
  }

  // Documented config switches the offline build needs (see detect.js).
  for (const e of recipe.edits) {
    log(`edit ${e.file}: ${e.why}`);
    writeFileSync(hostPath(`${repo}/${e.file}`), e.content);
  }

  // Ask Nuxt (and any rc-configured bundler) for source maps via its rc file.
  if (recipe.sourcemap.rc) {
    const { file, line } = recipe.sourcemap.rc;
    sh(`cd ${repo} && (grep -qxF ${q(line)} ${file} 2>/dev/null || echo ${q(line)} >> ${file})`, { quiet: true });
  }

  // Boundary: the database's tools (network on, tools volume), then the
  // app's own seed against the throwaway database (network off).
  const binMount = [`${ROOT}/bin`, '/wrkr', true];
  if (plan) {
    sh(`mkdir -p ${ROOT}/bin ${repo}/.wrkr && cp ${['./static-server.mjs', './tcp-proxy.mjs', '../engine/state/server-probe.mjs', ...plan.files.map((f) => `./${f}`)].map((f) => q(toWsl(new URL(f, import.meta.url)))).join(' ')} ${ROOT}/bin/`, { quiet: true });
    if (plan.tools) docker(`wrkr-tools-${name}-${run}`, image(ladder[0]), { network: 'bridge', mounts: [], log: `${LOGS}/${name}-tools.log`, cmd: plan.tools });
    if (plan.seed) {
      const t = Date.now();
      log(`seed (network off): ${plan.seed.how}`);
      sh(`rm -rf ${repo}/.wrkr/db`, { quiet: true });
      docker(`wrkr-seed-${name}-${run}`, image(ladder[0]), { network: 'none', env: { ...plan.env, COREPACK_ENABLE_NETWORK: '0' }, mounts: [repoMount, binMount], log: `${LOGS}/${name}-seed.log`, cmd: plan.wrap(plan.seed.cmd) });
      timings.seed = (Date.now() - t) / 1000;
    }
  }

  // Build with network off. Without a pin, fall through the satisfying LTS
  // lines until one builds; a native module compiled for another Node ABI
  // triggers a reinstall on the new line.
  let node = ladder[0];
  const marker = `${ROOT}/markers/${name}`;
  if (recipe.build) {
    const t = Date.now();
    for (const [i, v] of ladder.entries()) {
      log(`build on node ${v} (network off): ${recipe.build}`);
      sh(`mkdir -p ${ROOT}/markers && touch ${marker} && sleep 1`, { quiet: true });
      try {
        docker(buildName, image(v), {
          network: 'none', env: { ...recipe.sourcemap.env, ...plan?.env, COREPACK_ENABLE_NETWORK: '0' }, mounts: plan ? [repoMount, binMount] : [repoMount],
          cmd: plan ? plan.wrap(plan.build(recipe.build)) : recipe.build, log: `${LOGS}/${name}-build-node${v}.log`,
        });
        node = v;
        break;
      } catch (e) {
        sh(`docker rm -f ${buildName} >/dev/null 2>&1 || true`, { quiet: true });
        // A build that reached for the network fails the same on every Node
        // line: report the host instead of trying the next line.
        const host = e.message.match(/(?:getaddrinfo|connect) (?:EAI_AGAIN|ENOTFOUND|ENETUNREACH|ECONNREFUSED) ([\w.-]+)/)?.[1];
        if (host) throw new Error(`build needs network (offline sandbox): tried to reach ${host}\n${e.message}`);
        if (i === ladder.length - 1) throw e;
        log(`build failed on node ${v}: ${e.message.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 300)}`);
        if (/NODE_MODULE_VERSION|was compiled against a different Node/.test(e.message)) {
          sh(`rm -rf ${repo}/node_modules`, { quiet: true });
          installOn(ladder[i + 1]);
        }
      }
    }
    timings.build = (Date.now() - t) / 1000;
  }

  // Observe what the build wrote (ignoring dependency and VCS dirs).
  const written = recipe.build
    ? sh(`cd ${repo} && find . \\( -name node_modules -o -name .git \\) -prune -o -type f -newer ${marker} -print`, { quiet: true })
      .split('\n').filter(Boolean).map((f) => f.replace(/^\.\//, ''))
    : [];
  const maps = written.filter((f) => f.endsWith('.map'));

  const serve = { mode: recipe.mode };
  if (recipe.mode === 'static') {
    serve.root = staticRoot(written, (d) => existsSync(hostPath(`${repo}/${d ? `${d}/` : ''}index.html`)));
    if (serve.root === null) throw new Error(`build wrote no index.html and no files under a directory with one (${written.length} files written)`);
    serve.maps = maps.filter((f) => !serve.root || f.startsWith(`${serve.root}/`)).length;
  } else {
    if (recipe.startNeeds && !existsSync(hostPath(`${repo}/${recipe.startNeeds}`))) throw new Error(`build did not produce ${recipe.startNeeds}`);
    serve.start = recipe.start.replace(/\$PORT/g, String(port));
    serve.maps = maps.length;
  }
  log(`build wrote ${written.length} files, ${maps.length} source maps (${serve.maps} in served output)`);

  // Serve on the internal network (no egress); publish through a proxy.
  sh(`docker network inspect ${SANDBOX_NET} >/dev/null 2>&1 || docker network create --internal --subnet ${SANDBOX_SUBNET} ${SANDBOX_NET} >/dev/null`, { quiet: true });
  sh(`mkdir -p ${ROOT}/bin && cp ${q(toWsl(new URL('./static-server.mjs', import.meta.url)))} ${q(toWsl(new URL('./tcp-proxy.mjs', import.meta.url)))} ${q(toWsl(new URL('../engine/state/server-probe.mjs', import.meta.url)))} ${ROOT}/bin/`, { quiet: true });
  if (serve.mode === 'static') {
    log(`serve static /app/${serve.root} on 127.0.0.1:${port}`);
    docker(`wrkr-serve-${name}`, image(node), {
      network: SANDBOX_NET, ip: sandboxIp(port), detach: true, cmd: `node /wrkr/static-server.mjs ${q(`/app/${serve.root}`)} ${port}`, mounts: [[repo, '/app', true], binMount],
    });
  } else {
    // The server's own requests (server-side data loading) are answered by
    // the state engine through the server probe, preloaded with Node's
    // documented --import (engine/state/server-probe.mjs: limits there).
    log(`serve server: ${serve.start} on 127.0.0.1:${port} (server probe preloaded)`);
    docker(`wrkr-serve-${name}`, image(node), {
      network: SANDBOX_NET, ip: sandboxIp(port), detach: true,
      env: { ...plan?.env, PORT: String(port), HOST: '0.0.0.0', NODE_ENV: 'production', COREPACK_ENABLE_NETWORK: '0', NODE_OPTIONS: `${BASE_ENV.NODE_OPTIONS} --import=file:///wrkr/server-probe.mjs` },
      cmd: plan ? plan.wrap(serve.start, { keep: true }) : serve.start, mounts: [repoMount, binMount],
    });
    serve.serverProbe = true;
  }
  const proxy = `wrkr-proxy-${name}`;
  sh(`docker rm -f ${proxy} >/dev/null 2>&1; docker create --restart unless-stopped --name ${proxy} --runtime=runsc --network bridge -p 127.0.0.1:${port}:${port}`
    + ` -v ${ROOT}/bin:/wrkr:ro ${image(node)} node /wrkr/tcp-proxy.mjs ${port} ${sandboxIp(port)} ${port} >/dev/null`
    + ` && docker network connect ${SANDBOX_NET} ${proxy} && docker start ${proxy} >/dev/null`, { quiet: true });

  // Ready when the published port answers.
  const status = sh(`for i in $(seq 60); do c=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/); [ "$c" != 000 ] && { echo $c; exit 0; }; sleep 1; done; echo 000`, { quiet: true }).trim();
  if (status === '000') throw new Error(`nothing answered on 127.0.0.1:${port}; see docker logs wrkr-serve-${name}`);
  log(`ready: HTTP ${status}`);

  const result = {
    key: recipe.key, node, nodeWhy: hit ? cached.nodeWhy : why, install: lockfile === 'used' ? recipe.install : recipe.installUnlocked, lockfile, build: recipe.build,
    edits: recipe.edits.map((e) => `${e.file}: ${e.why}`),
    sourcemap: recipe.sourcemap.how, serve, httpStatus: Number(status),
  };
  sh(`cat > ${RECIPES}/${name}.json <<'EOF'\n${JSON.stringify({ ...result, nodeWhy: hit ? cached.nodeWhy : why, at: new Date().toISOString() }, null, 2)}\nEOF`, { quiet: true });
  timings.total = (Date.now() - t0) / 1000;
  if (plan) {
    result.boundary = {
      container: `wrkr-serve-${name}`, db: plan.db, seed: plan.seed && { how: plan.seed.how }, session: plan.session && { lib: plan.session.lib, cookie: plan.session.cookie, how: plan.session.how, script: plan.session.script },
      routes: plan.routes, fontMock: plan.fontMock, secrets: Object.keys(plan.env).filter((k) => !/^(DATABASE_URL|POSTGRES|PG)/.test(k)),
    };
  }
  return { name, ...(dir && { dir }), url: `http://127.0.0.1:${port}/`, recipeCache: hit ? 'hit' : 'miss', detected: recipe, ...result, timings };
}

// The static root, observed: the shallowest directory where the build wrote
// an index.html (non-hidden paths first: hidden ones are tool caches); else
// the deepest directory holding an index.html that contains written files
// (bundlers that emit next to a hand-written index.html).
export function staticRoot(written, hasIndex) {
  const depth = (f) => f.split('/').length;
  const hidden = (f) => f.split('/').some((s) => s.startsWith('.'));
  const idx = written.filter((f) => f === 'index.html' || f.endsWith('/index.html'))
    .sort((a, b) => hidden(a) - hidden(b) || depth(a) - depth(b));
  if (idx.length) return idx[0].replace(/\/?index\.html$/, '');
  const dirs = new Set();
  for (const f of written) {
    const parts = f.split('/');
    for (let i = parts.length - 1; i >= 0; i--) dirs.add(parts.slice(0, i).join('/'));
  }
  const withIndex = [...dirs].filter((d) => !hidden(d) && hasIndex(d)).sort((a, b) => b.split('/').length - a.split('/').length);
  return withIndex[0] ?? null;
}

export function toWsl(fileUrl) {
  const p = decodeURIComponent(fileUrl.pathname).replace(/^\/([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`);
  return onWindows ? p : decodeURIComponent(fileUrl.pathname);
}

if (process.argv[1]?.endsWith('build.js')) {
  const [url, name] = process.argv.slice(2).filter((a, i, all) => !a.startsWith('--') && !['--port', '--dir', '--script'].includes(all[i - 1]));
  const opt = (k) => (process.argv.includes(k) ? process.argv[process.argv.indexOf(k) + 1] : null);
  const port = Number(opt('--port') ?? 4100);
  try {
    console.log(JSON.stringify(build(url, name, { port, dir: opt('--dir'), script: opt('--script') ?? 'build', boundary: process.argv.includes('--boundary') }), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
