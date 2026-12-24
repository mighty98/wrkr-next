// Self-test of the server-app path (no browser, no sandbox):
// route classification (shipped.mjs), the repository plan (server-app.mjs),
// the offline Google-font answers, coverage of a server run, its provider.
//   node engine/state/server-test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyRoute, renderKind, shippedVerdict, uiStrings, NEEDS_REPO } from './shipped.mjs';
import { nextRoutes, serverPlan } from '../../builder/server-app.mjs';
import { coverageFromRun } from '../static/coverage-from-run.mjs';
import { serverExplored } from '../../cli/server-states.js';

// ---- Render kinds ----
assert.equal(renderKind('<script>self.__next_f.push([1,"x"])</script>').kind, 'next-app-router');
assert.equal(renderKind('<script id="__NEXT_DATA__" type="application/json">{}</script>').kind, 'next-pages');
assert.equal(renderKind('<astro-island uid="1"></astro-island>').kind, 'astro');
assert.equal(renderKind('<div hx-get="/rows" hx-target="#t"></div>').kind, 'htmx');
assert.equal(renderKind('<html><body><h1>Orders</h1><form><input name="csrfmiddlewaretoken"></form></body></html>').kind, 'mpa');
assert.equal(renderKind('<html><body><div id="root"></div><script type="module" src="/assets/index-a1.js"></script></body></html>').kind, 'spa');
assert.equal(renderKind('<script>self.__next_f.push(1)</script>').ships, 'server');
// A short server page that loads a script library is no app shell.
assert.equal(renderKind('<html><body><nav>Home About</nav><h1>Welcome</h1><p>Sign in to see your account</p><script src="/static/js/bootstrap.bundle.min.js"></script></body></html>').kind, 'mpa');
assert.equal(renderKind('<body><div id="app"></div><script src="/js/app.js"></script></body>').kind, 'spa');
assert.equal(renderKind('<div data-sveltekit-preload-data></div>').ships, 'client');

// ---- UI strings ----
const page = `<html><head><title>T</title><style>.a{}</style></head><body>
  <h1>Latest Invoices</h1><p>Recent Revenue</p><button aria-label="Create Invoice">+</button>
  <td>Delba de Oliveira</td><td>$1,234.00</td><td>Dec 6, 2022</td><td>delba@oliveira.com</td>
  <script>self.__next_f.push([1,"Latest Invoices"])</script></body></html>`;
const strings = uiStrings(page);
assert.ok(strings.includes('Latest Invoices') && strings.includes('Create Invoice'));
assert.ok(!strings.some((s) => /1,234|Dec 6|@/.test(s)), 'money, dates and emails are data, not UI');

// Server components: their text is in the HTML, in no chunk.
const js = 'function NavLinks(){return jsx("p",{children:"Home"})}';
const server = shippedVerdict({ html: page, js });
assert.equal(server.verdict, 'server-only');
// The same text in a chunk (a client component): shipped.
const shipped = shippedVerdict({ html: page, js: `${js} "Latest Invoices" "Recent Revenue" "Create Invoice" "Delba de Oliveira"` });
assert.equal(shipped.verdict, 'shipped');
// A data value (only in the seeded render) is dropped with a no-data render.
const withData = shippedVerdict({ html: page, js: `"Latest Invoices" "Recent Revenue" "Create Invoice"`, noData: ['Latest Invoices', 'Recent Revenue', 'Create Invoice'] });
assert.equal(withData.total, 3);
assert.equal(withData.verdict, 'shipped');
// Hydration data is data: a customer name in __NEXT_DATA__ is not UI.
const pagesRouter = `<body><h1>Customers</h1><h2>All customers</h2><p>Search customers</p><td>Delba de Oliveira</td><script id="__NEXT_DATA__" type="application/json">{"props":{"name":"Delba de Oliveira"}}</script></body>`;
assert.equal(shippedVerdict({ html: pagesRouter, js: '"Customers" "All customers" "Search customers"' }).found, 3);
assert.equal(shippedVerdict({ html: pagesRouter, js: '"Customers" "All customers" "Search customers"' }).total, 3);

// ---- Classification with proof ----
const appRouter = renderKind('<script>self.__next_f.push(1)</script>');
const redirected = classifyRoute({ route: '/dashboard', observed: { status: 307, location: '/login?callbackUrl=%2Fdashboard', html: '' }, js, chunks: 17, kind: appRouter });
assert.equal(redirected.needsRepo, true);
assert.equal(redirected.label, NEEDS_REPO);
assert.match(redirected.proof, /redirected \(307\) to \/login/);
const kit = classifyRoute({ route: '/settings', observed: { status: 302, location: '/login', html: '' }, js, chunks: 3, kind: renderKind('<div data-sveltekit-preload-data></div>') });
assert.equal(kit.needsRepo, false);
const signedIn = classifyRoute({ route: '/dashboard', observed: { status: 200, html: page }, js, chunks: 17, kind: appRouter, signedIn: true });
assert.equal(signedIn.verdict, 'server-only');
assert.equal(signedIn.label, NEEDS_REPO);
assert.match(signedIn.proof, /absent from every chunk: "Latest Invoices"/);
const publicServer = classifyRoute({ route: '/', observed: { status: 200, html: page }, js, chunks: 17, kind: appRouter });
assert.match(publicServer.label, /states other than the one served/);

// ---- Repository plan ----
const dir = mkdtempSync(join(tmpdir(), 'wrkr-server-'));
try {
  const file = (p, s = '') => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), s); };
  file('package.json', JSON.stringify({ dependencies: { next: 'latest', 'next-auth': '5.0.0-beta.25', postgres: '^3.4.6' } }));
  file('app/page.tsx'); file('app/login/page.tsx'); file('app/seed/route.ts'); file('app/query/route.ts');
  file('app/dashboard/(overview)/page.tsx'); file('app/dashboard/invoices/page.tsx');
  file('app/dashboard/invoices/[id]/edit/page.tsx'); file('app/dashboard/@modal/page.tsx'); file('app/docs/[...slug]/page.tsx');
  file('app/ui/fonts.ts', "import { Inter } from 'next/font/google';");
  assert.deepEqual(nextRoutes(dir), ['/', '/dashboard', '/dashboard/invoices', '/dashboard/invoices/:id/edit', '/docs/:slug*', '/login']);
  const plan = serverPlan(dir, { framework: 'next', pm: 'pnpm' });
  assert.ok(plan.env.AUTH_SECRET && plan.env.NEXTAUTH_SECRET === plan.env.AUTH_SECRET && plan.env.SECRET_KEY_BASE && plan.env.APP_KEY.startsWith('base64:'));
  assert.equal(plan.env.POSTGRES_URL, plan.db.url);
  assert.match(plan.env.POSTGRES_URL, /^postgres:\/\/postgres:postgres@127\.0\.0\.1:5432\//);
  assert.equal(plan.seed.path, '/seed');
  assert.equal(plan.session.cookie, 'authjs.session-token');
  assert.ok(plan.fontMock && plan.env.NEXT_FONT_GOOGLE_MOCKED_RESPONSES);
  assert.match(plan.wrap('next build'), /boundary-db\.mjs[\s\S]*next build[\s\S]*kill \$DB/);
  assert.equal(plan.build('pnpm run build'), 'pnpm run build', 'a build script other than plain `next build` is kept');
  assert.doesNotMatch(plan.wrap('next start', { keep: true }), /kill \$DB; wait/);
  file('package.json', JSON.stringify({ scripts: { build: 'next build' }, dependencies: { next: 'latest', postgres: '^3' } }));
  assert.match(serverPlan(dir, { framework: 'next', pm: 'pnpm' }).build('pnpm run build'), /-ge 16 \]; then npx --no-install next build --webpack; else pnpm run build; fi/);
  // No Postgres client: no database, no seed.
  file('package.json', JSON.stringify({ dependencies: { next: '15' } }));
  const bare = serverPlan(dir, { framework: 'next', pm: 'npm' });
  assert.equal(bare.db, null); assert.equal(bare.seed, null); assert.equal(bare.env.POSTGRES_URL, undefined);
} finally { rmSync(dir, { recursive: true, force: true }); }

// ---- Offline Google fonts ----
const fonts = createRequire(import.meta.url)('../../builder/next-font-offline.cjs');
const css = fonts['https://fonts.googleapis.com/css2?family=Lusitana:wght@400;700&display=swap'];
assert.match(css, /font-family: 'Lusitana';[\s\S]*font-weight: 400;[\s\S]*font-weight: 700;/);
assert.match(fonts['https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap'], /font-weight: 100 900;/);

// ---- Coverage of a server run, and its provider ----
const run = mkdtempSync(join(tmpdir(), 'wrkr-server-run-'));
try {
  const st = (route, auth, at, text, variant = null) => ({ id: route + auth + variant, route, at, auth, variant, text, errors: [], signature: 'x', label: `${route} ${auth}` });
  const states = {
    kind: 'server', app: 'http://127.0.0.1:4120/', denominator: ['/', '/login', '/dashboard', '/dashboard/invoices/:id/edit'],
    routes: ['/', '/login', '/dashboard'], session: { name: 'authjs.session-token', value: 'v' }, variants: { down: 'database unavailable' },
    states: [
      st('/', false, '/', 'Welcome to Acme. This is the example for the Next.js Learn Course'),
      st('/dashboard', false, '/login', 'Please log in to continue. Email Password Log in'),
      st('/dashboard', true, '/dashboard', 'Dashboard Collected $1,000 Pending $500 Invoices 15 Customers 8'),
      st('/dashboard/invoices/abc/edit', true, '/dashboard/invoices/3958dc9e-712f-4377-85e9-fec4b6a6442a/edit', 'Edit Invoice Choose customer Choose an amount'),
      st('/dashboard', true, '/dashboard', 'Something went wrong! Try again', 'down'),
    ],
  };
  writeFileSync(join(run, 'states.json'), JSON.stringify(states));
  const cov = await coverageFromRun(join(run, 'states.json'));
  assert.equal(cov.denominatorSize, 4, 'the run names its own routes');
  assert.deepEqual(cov.signedIn.reachedRoutes, ['/dashboard', '/dashboard/invoices/:id/edit']);
  assert.equal(cov.all.reachedCount, 4);
  const provider = serverExplored(join(run, 'states.json'));
  assert.equal(provider.name, 'server');
  assert.equal(provider.all.at(-1).cls, 'error', 'database-down states are checked last, as error states');
  assert.match(provider.all[2].how, /signed in with a session minted by wrkr/);
} finally { rmSync(run, { recursive: true, force: true }); }

console.log('server-app tests passed');
