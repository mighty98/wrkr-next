// Server apps run from their repository, mocked at the server's boundary.
//
// Some screens are drawn only on the server (Next App Router server
// components, Astro pages, Rails / Django / Laravel views, HTMX and Livewire
// fragments): no byte the browser can fetch holds their markup, so mocking
// from the URL can't draw them (engine/state/SERVER-APPS.md). With the
// repository, wrkr runs the app's own server in the sandbox (build.js) and
// mocks the two things a real deployment would get from its owner:
//
//   session  the server runs with secrets wrkr sets, so wrkr mints a session
//            the server accepts (signed or encrypted with that secret, by the
//            app's own auth library). No account, no credentials.
//   data     the server's database is a throwaway one inside the sandbox
//            (boundary-db.mjs: PGlite on the Postgres wire protocol), filled by
//            the app's own seed, and switched between data / empty / down for
//            response variants. Outbound HTTP the server makes is answered by
//            the server probe (engine/state/server-probe.mjs).
//
// Nothing here runs repo code: serverPlan reads files and returns what
// build.js applies (env, a seed step, a wrapper that starts the database).
// mintSession and setDataMode run inside the serve container.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

const read = (dir, f) => { try { return readFileSync(join(dir, f), 'utf8'); } catch { return null; } };
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// Where the database lives in the sandbox, and its tools (installed on the
// tools volume with network on, used offline).
export const DB_PORT = 5432;
export const DB_URL = `postgres://postgres:postgres@127.0.0.1:${DB_PORT}/postgres`;
const DB_DIR = '/app/.wrkr/db';
const PG_TOOLS = '/opt/wrkr/postgres';
// The real Postgres server, as relocatable binaries (boundary-db.mjs explains
// why not PGlite by default).
const PG_PACKAGES = '@embedded-postgres/linux-x64@18.6.0-beta.19';

// Postgres clients whose connection string comes from the environment.
const PG_CLIENTS = ['postgres', 'pg', '@prisma/client', 'prisma', 'drizzle-orm', 'kysely', 'knex', 'sequelize', 'typeorm', 'slonik', 'pg-promise'];
// The variable names those apps read (Vercel's Postgres integration sets the
// POSTGRES_* family; most others read DATABASE_URL).
const PG_ENV = (url) => ({
  DATABASE_URL: url, POSTGRES_URL: url, POSTGRES_PRISMA_URL: url, POSTGRES_URL_NON_POOLING: url, POSTGRES_URL_NO_SSL: url,
  POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'postgres', POSTGRES_HOST: '127.0.0.1', POSTGRES_DATABASE: 'postgres',
  PGHOST: '127.0.0.1', PGPORT: String(DB_PORT), PGUSER: 'postgres', PGPASSWORD: 'postgres', PGDATABASE: 'postgres',
});

// Secrets wrkr sets: the session-signing keys each framework documents.
// Made fresh per build; the session is minted inside the container, which
// reads the same values.
export function secrets() {
  const b64 = randomBytes(32).toString('base64');
  return {
    AUTH_SECRET: b64, NEXTAUTH_SECRET: b64, AUTH_TRUST_HOST: 'true', // Auth.js / NextAuth
    SECRET_KEY_BASE: randomBytes(64).toString('hex'), // Rails
    APP_KEY: `base64:${b64}`, // Laravel
    SECRET_KEY: randomBytes(48).toString('hex'), // Django, Flask
    SESSION_SECRET: b64, COOKIE_SECRET: b64, JWT_SECRET: b64, // common Express-style names
  };
}

function walk(dir, base = dir, out = []) {
  let names = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const p = join(dir, n);
    let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, base, out); else out.push(p.slice(base.length + 1).replace(/\\/g, '/'));
  }
  return out;
}

// Routes a Next app declares, from its files (the App Router's and the Pages
// Router's documented conventions): UI pages only, not route handlers.
// Dynamic segments become :name.
export function nextRoutes(dir) {
  const routes = new Set();
  for (const root of ['app', 'src/app']) {
    for (const f of walk(join(dir, root))) {
      if (!/(^|\/)page\.(tsx|jsx|ts|js|mdx)$/.test(f)) continue;
      const segs = f.split('/').slice(0, -1)
        .filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith('@')) // route groups, parallel slots
        .filter((s) => !/^\(\.{1,3}\)/.test(s)) // intercepting routes
        .map((s) => s.replace(/^\[\[?\.\.\.(\w+)\]?\]$/, ':$1*').replace(/^\[(\w+)\]$/, ':$1'));
      routes.add(`/${segs.join('/')}`);
    }
  }
  for (const root of ['pages', 'src/pages']) {
    for (const f of walk(join(dir, root))) {
      if (!/\.(tsx|jsx|ts|js|mdx)$/.test(f) || /^(api\/|_app\.|_document\.|_error\.|404\.|500\.)/.test(f)) continue;
      const segs = f.replace(/\.(tsx|jsx|ts|js|mdx)$/, '').split('/').filter((s) => s !== 'index')
        .map((s) => s.replace(/^\[\[?\.\.\.(\w+)\]?\]$/, ':$1*').replace(/^\[(\w+)\]$/, ':$1'));
      routes.add(`/${segs.join('/')}`);
    }
  }
  return [...routes].sort();
}

// The app's own seed, by the entry its framework or ORM documents:
//   a GET route named seed (Next's tutorial apps seed through app/seed/route.ts),
//   a package.json script named seed / db:seed, or Prisma's migrate + db seed.
function seedOf(dir, pkg, recipe) {
  const scripts = pkg.scripts ?? {};
  const routeFile = walk(join(dir, 'app')).concat(walk(join(dir, 'src/app')).map((f) => f))
    .find((f) => /(^|\/)seed\/route\.(ts|js)$/.test(f));
  if (routeFile && recipe.framework === 'next') {
    const path = `/${routeFile.split('/').slice(0, -1).filter((s) => !/^\(.*\)$/.test(s)).join('/')}`;
    return { how: `GET ${path} on the app's dev server (${routeFile})`, path, cmd: nextSeedByRoute(path) };
  }
  const script = ['seed', 'db:seed', 'seed:dev'].find((s) => scripts[s]);
  const run = (s) => (recipe.pm === 'npm' ? `npm run ${s}` : `${recipe.pm} run ${s}`);
  if (existsSync(join(dir, 'prisma/schema.prisma'))) {
    const migrate = existsSync(join(dir, 'prisma/migrations')) ? 'node_modules/.bin/prisma migrate deploy' : 'node_modules/.bin/prisma db push --skip-generate';
    const seed = pkg.prisma?.seed ? ' && node_modules/.bin/prisma db seed' : script ? ` && ${run(script)}` : '';
    return { how: `prisma schema${seed ? ' and seed' : ''}`, cmd: `${migrate}${seed}` };
  }
  if (script) return { how: `package.json script "${script}"`, cmd: run(script) };
  return null;
}

// Seed through a route: start the app's dev server on a side port, GET the
// route until it answers (the first request compiles it), stop the server.
function nextSeedByRoute(path) {
  return [
    `node_modules/.bin/next dev -p 3999 -H 127.0.0.1 > /app/.wrkr/seed-dev.log 2>&1 & DEV=$!`,
    `ok=; fails=0; for i in $(seq 300); do c=$(curl -s -o /app/.wrkr/seed.out -w '%{http_code}' http://127.0.0.1:3999${path}); `
      + `if [ "$c" = 200 ]; then ok=1; break; fi; case "$c" in 5*) fails=$((fails+1)); [ $fails -ge 3 ] && break;; esac; sleep 2; done`,
    `kill $DEV 2>/dev/null; wait $DEV 2>/dev/null`,
    `[ -n "$ok" ] || { echo "seed route ${path} answered $c:"; cat /app/.wrkr/seed.out; tail -n 40 /app/.wrkr/seed-dev.log; exit 1; }`,
    `echo "seeded: $(cat /app/.wrkr/seed.out)"`,
  ].join('\n');
}

// Session libraries: how a session the server accepts is minted with the
// secret wrkr set, using the app's own copy of the library.
function sessionOf(deps) {
  const v = deps['next-auth'];
  if (v) {
    const five = /^[\^~]?5|beta|latest/.test(v);
    // Auth.js v5: the session JWT is encrypted with a key derived from
    // AUTH_SECRET and the cookie name (its salt); v4: from NEXTAUTH_SECRET.
    const cookie = five ? 'authjs.session-token' : 'next-auth.session-token';
    const encode = five
      ? `encode({ token, secret: process.env.AUTH_SECRET, salt: ${JSON.stringify(cookie)}, maxAge: 30 * 24 * 3600 })`
      : `encode({ token, secret: process.env.NEXTAUTH_SECRET, maxAge: 30 * 24 * 3600 })`;
    return {
      lib: `next-auth ${v}`,
      cookie,
      how: `a JWT session encrypted with the AUTH_SECRET wrkr set, by the app's own next-auth/jwt encode(); cookie ${cookie}`,
      // The user: a seeded user when the database has a users table with an
      // email (the app may look its user up), else a synthetic one.
      runner: 'node',
      script: `
        const { encode } = await import('next-auth/jwt');
        let user = { id: 'wrkr-user', name: 'Wrkr Tester', email: 'tester@wrkr.invalid' };
        try {
          const { default: postgres } = await import('postgres');
          const sql = postgres(process.env.POSTGRES_URL, { ssl: 'require', max: 1 });
          const [u] = await sql\`SELECT id, name, email FROM users WHERE email IS NOT NULL LIMIT 1\`;
          if (u) user = { id: String(u.id), name: u.name ?? user.name, email: u.email };
          await sql.end();
        } catch {}
        const token = { sub: user.id, name: user.name, email: user.email };
        process.stdout.write(JSON.stringify({ name: ${JSON.stringify(cookie)}, value: await ${encode}, user }));
      `,
    };
  }
  return null;
}

export function serverPlan(dir, recipe) {
  let pkg = {};
  try { pkg = JSON.parse(read(dir, 'package.json') ?? '{}'); } catch {}
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const env = secrets();
  const pg = PG_CLIENTS.some((c) => deps[c]);
  if (pg) Object.assign(env, PG_ENV(DB_URL));
  // next/font/google downloads its fonts at build time, which the offline
  // build can't. Next's documented test switch answers those requests from a
  // module (next-font-offline.cjs: fallback faces, so text renders in the
  // fallback font the page names).
  const usesGoogleFont = recipe.framework === 'next' && walk(dir).some((f) => /\.(tsx|jsx|ts|js)$/.test(f) && /from ['"]next\/font\/google['"]/.test(read(dir, f) ?? ''));
  if (usesGoogleFont) env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES = '/wrkr/next-font-offline.cjs';
  const seed = pg ? seedOf(dir, pkg, recipe) : null;
  const session = sessionOf(deps);
  const routes = recipe.framework === 'next' ? nextRoutes(dir) : [];
  return {
    env,
    db: pg ? { kind: 'postgres', url: DB_URL, how: 'throwaway Postgres 18 in the sandbox (embedded-postgres binaries), seeded by the app, behind a TLS front that switches data / empty / down' } : null,
    seed,
    session,
    routes,
    fontMock: usesGoogleFont,
    // Idempotent; runs with network on, on the tools volume.
    tools: pg ? `[ -x ${PG_TOOLS}/node_modules/@embedded-postgres/linux-x64/native/bin/postgres ] || npm i --prefix ${PG_TOOLS} --no-audit --no-fund ${PG_PACKAGES}` : null,
    // Next 16 builds with Turbopack, which leaves the mocked font files
    // unresolved (module-not-found on every Node line, measured on
    // next-learn); webpack serves them as Next's test mode intends. Only for
    // a plain `next build` script, decided against the installed Next.
    build: (cmd) => (usesGoogleFont && /^next build\s*$/.test(pkg.scripts?.build ?? '')
      ? `if [ "$(node -p "require('next/package.json').version.split('.')[0]")" -ge 16 ]; then npx --no-install next build --webpack; else ${cmd}; fi`
      : cmd),
    files: ['boundary-db.mjs', ...(usesGoogleFont ? ['next-font-offline.cjs'] : [])],
    // Start the database before the command (seed, build, serve), stop it after.
    wrap: (cmd, { keep = false } = {}) => (pg
      ? [`mkdir -p ${DB_DIR}`,
        `node /wrkr/boundary-db.mjs ${DB_DIR} --port ${DB_PORT} --modules ${PG_TOOLS} > /app/.wrkr/db.log 2>&1 & DB=$!`,
        // (initdb in gVisor on a cold VM takes minutes; never run on without it)
        `for i in $(seq 1200); do grep -q listening /app/.wrkr/db.log 2>/dev/null && break; kill -0 $DB 2>/dev/null || { cat /app/.wrkr/db.log; exit 1; }; sleep 0.5; done`,
        `grep -q listening /app/.wrkr/db.log || { echo "boundary database did not start in 10 minutes"; cat /app/.wrkr/db.log; kill $DB; exit 1; }`,
        keep ? cmd : `( ${cmd} ); rc=$?; kill $DB; wait $DB; exit $rc`].join('\n')
      : cmd),
  };
}

// ---- In the running serve container ----

// Mint the session cookie: the session's script, run by the app's own runtime
// in /app (node for Auth.js, the app's Python for Django). Prints and returns
// { name, value, user }.
export function mintSession(sh, container, session) {
  const run = session.runner === 'python' ? `/app/.wrkr/venv/bin/python manage.py shell -c ${q(session.script)}` : `node --input-type=module -e ${q(session.script)}`;
  const out = sh(`docker exec -w ${session.workdir ?? '/app'} ${container} bash -c ${q(run)}`, { quiet: true });
  return JSON.parse(out.trim().split('\n').pop());
}

// Switch what the database answers (data | empty | down); waits until applied.
export function setDataMode(sh, container, mode) {
  sh(`docker exec ${container} bash -c ${q(`echo ${mode} > ${DB_DIR}/mode; for i in $(seq 120); do [ "$(cat ${DB_DIR}/mode.ack 2>/dev/null)" = ${mode} ] && exit 0; sleep 0.25; done; echo "database did not switch to ${mode}"; exit 1`)}`, { quiet: true });
}
