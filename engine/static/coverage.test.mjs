// Route coverage judged honestly, on fixtures (no network):
//   node --test engine/static/coverage.test.mjs
// What a clean render is (no crash, blank, error, not-found, frame-only or
// sign-in screen), when two routes are one screen, which routes are only
// redirects, and the Angular route table read the way its router reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { coverageFromRun, brokenReason } from './coverage-from-run.mjs';
import { harvestAngularRoutes, harvestConfigRouteTree, extractFromCode, harvestAppRouter, harvestTableRoutes, harvestJsxRoutes } from './extract-routes.mjs';

const app = 'http://127.0.0.1:1/';
const dir = mkdtempSync(join(tmpdir(), 'wrkr-coverage-'));
let n = 0;
const run = async (states, denominator, extra = {}) => {
  const f = join(dir, `${n++}.json`);
  writeFileSync(f, JSON.stringify({ app, states, ...extra }));
  return coverageFromRun(f, { denominator });
};
// A state as render.js and explore.js keep it: the whole text and its length.
const st = (route, text, { at = route, auth = false, errors = [], signIn = false, phase = null } = {}) => {
  const screen = text.replace(/\s+/g, ' ').trim();
  return { route, at, auth, errors, ...(signIn && { signIn }), ...(phase && { phase }), text: screen.slice(0, 160), screen, textLength: screen.length };
};
const HEAD = 'Conduit Home Sign in Sign up';
const FOOT = 'conduit © 2026. An interactive learning project from Thinkster. Code licensed under MIT.';
const page = (body) => `${HEAD} ${body} ${FOOT}`;
const signInForm = page('Sign in Need an account? Email Password Sign in');

test('still rejected: a crash, a blank page, an error screen, the sign-in screen', async () => {
  const out = await run([
    st('/', page('A place to share your knowledge. Global Feed')),
    st('/crash', page('Article body text that is long enough'), { errors: ['TypeError: x is undefined'] }),
    st('/blank', ' '),
    st('/oops', page('Something went wrong 400')),
    st('/login', signInForm, { signIn: true }),
    st('/settings', signInForm, { signIn: true }),
  ], ['/', '/crash', '/blank', '/oops', '/login', '/settings']);
  assert.deepEqual(out.all.reachedRoutes, ['/', '/login']);
  assert.deepEqual(out.needsSignIn, [{ at: '/settings', signedIn: false }]);
  assert.deepEqual(out.brokenOnly.map((b) => b.at).sort(), ['/blank', '/crash', '/oops']);
});

test('a page showing a value of the wrong kind (Invalid Date, [object Object], NaN) is degraded, not reached', async () => {
  const order = (date) => page(`Order Received Order #1 Order Date: ${date} Customer Lorem ipsum dolor 1 Total $12.00`);
  const out = await run([
    st('/orders/1', order('Invalid Date')),
    st('/orders/2', order('Jan 16, 2026')),
    st('/users/1', page('Name: [object Object] Email lorem@example.com')),
    st('/stats', page('Total orders: NaN this week')),
    // (Words, not garbage: a page may say "null" or "undefined", or name a NaN-free word.)
    st('/docs', page('Returns null when undefined; the Nanny API and NaNa are words')),
    // Still rejected as before.
    st('/crash', page('Article body text that is long enough'), { errors: ['TypeError: x is undefined'] }),
    st('/oops', page('Something went wrong 400')),
  ], ['/orders/:id', '/users/:id', '/stats', '/docs', '/crash', '/oops']);
  assert.deepEqual(out.all.reachedRoutes, ['/docs', '/orders/:id']);
  assert.equal(brokenReason(st('/orders/1', order('Invalid Date'))), 'shows Invalid Date (a value of the wrong kind)');
  // (/orders/1 shows garbage; its route is reached by /orders/2's clean page.)
  assert.deepEqual(out.brokenOnly.map((b) => b.at).sort(), ['/crash', '/oops', '/orders/1', '/stats', '/users/1']);
});

test('a reached page showing data the engine didn\'t make is live data, reported apart; a variant only missing the engine\'s data is not', async () => {
  const withBodies = (s) => ({ ...s, world: { bodies: { 'GET api.example/orders/:param': '0123456789abcdef' } } });
  const order = (body) => page(`Order Received Order Summary ${body} Delivery Details Enjoy your meal`);
  const signIn = (fields) => page(`Sign in ${fields} Password Log in`);
  const out = await run([
    // The engine's order: its own text, but a date of the wrong kind (not counted).
    withBodies(st('/orders/1', order('Order Number #Lorem ipsum dolor 1 Order Date Invalid Date'))),
    // The live order a server rendered: words no engine-data state there shows.
    withBodies(st('/orders/1', order('Order Number #821368 Lamb Chicken Burger courier Bernice Blick Lindenhurst Grant Well'))),
    // A sign-in form with the engine's identity fields, and a variant that removed them.
    withBodies(st('/login', signIn('Email Lorem ipsum dolor 1'))),
    withBodies(st('/login', signIn('Email'))),
    // A page that never shows data.
    withBodies(st('/settings', page('Your Settings Update Settings Or click here to logout'))),
  ], ['/orders/:id', '/login', '/settings']);
  assert.deepEqual(out.all.reachedRoutes, ['/login', '/orders/:id', '/settings']);
  assert.deepEqual(out.engineControlled.reachedRoutes, ['/login', '/settings']);
});

test('a short "Not found!" page is the not-found screen; a long page that mentions it is a page', () => {
  assert.equal(brokenReason(st('/profile/@user-1/favorites', 'Home Sign in Sign up Not found!')), 'not-found screen');
  const long = page(`Search results ${'an article title and its summary '.repeat(8)} one tag not found in the list`);
  assert.equal(brokenReason(st('/search', long)), null);
  // A long list whose data says $404.64 or "an error occurred" is still the list; an error screen is short.
  assert.equal(brokenReason(st('/orders', page(`Orders ${'Q84KB7 Kyler Roberts 1 $404.64 10/4/2026 '.repeat(20)} note: an error occurred in shipping`))), null);
  assert.equal(brokenReason(st('/orders', page('Error 404 This page could not be found'))), 'error or not-found screen');
  // A 404 that names a setting is a label: Shlink's domains table, "Regular 404 redirect".
  assert.equal(brokenReason(st('/domains', page('Manage domains Domain Base path redirect Regular 404 redirect Invalid short URL redirect example.com'))), null);
  assert.equal(brokenReason(st('/x', page('404 not found'))), 'error or not-found screen');
  // A page whose content failed, inside the app's frame (Vikunja, overnight 2026-11-05: 8 routes
  // counted on these), is an error screen; a long page whose data mentions a failure is the page.
  const frame = 'Skip to main content Notifications Lorem ipsum dolor 1 Overview Upcoming Projects Labels Teams Time tracking Powered by Vikunja Keyboard Shortcuts';
  for (const said of ['Edit This Project Loading failed, please try again. If the error persists, please contact us.', 'Error Project response is missing an id', 'Welcome Back! Server error occurred. Please try again later.'])
    assert.equal(brokenReason(st('/projects/1/settings/edit', page(`${frame} ${said}`))), 'error or not-found screen', said);
  assert.equal(brokenReason(st('/projects/1', page(`${frame} ${'Task title, due tomorrow, assigned to Ann. '.repeat(16)} one attachment failed to load`))), null);
  // (An older run's 160-character snippet of a longer page isn't known to be short.)
  assert.equal(brokenReason({ route: '/x', at: '/x', errors: [], text: `Not found ${'x'.repeat(150)}` }), null);
});

test('a page that is only the app frame (another page with its content taken out) is not reached', async () => {
  const out = await run([
    st('/', page('A place to share your knowledge. Global Feed No articles are here yet.')),
    st('/login', signInForm, { signIn: true }),
    st('/article', `${HEAD} ${FOOT}`),
  ], ['/', '/login', '/article']);
  assert.deepEqual(out.all.reachedRoutes, ['/', '/login']);
  assert.match(out.brokenOnly.find((b) => b.at === '/article').reason, /only the app's frame/);
  // A page with content of its own is not the frame, however much of it it shares.
  const ok = await run([st('/', page('Global Feed and a long list of articles here')), st('/about', page('About us'))], ['/', '/about']);
  assert.deepEqual(ok.all.reachedRoutes, ['/', '/about']);
});

test('two routes are one screen only when their whole text is the same', async () => {
  const rows = `Reviews ${'a review row with its customer and rating '.repeat(6)}`;
  const list = page(rows);
  // (The drawer opens over the list, before the footer.)
  const drawer = (id) => page(`${rows} Edit review ${id}: the comment field, the rating, Save`);
  const out = await run([st('/reviews', list), st('/reviews/7', drawer(7)), st('/reviews/8', drawer(8)), st('/reviews/9', list), st('/orders', page('Orders and their totals'))], ['/reviews', '/reviews/:id', '/orders']);
  // /reviews/7 starts like /reviews for 160 characters and more, but is another
  // screen; and the list, the start and end of its drawers, is a page, not the frame.
  assert.deepEqual(out.all.reachedRoutes, ['/orders', '/reviews', '/reviews/:id']);
  assert.deepEqual(out.sameScreen, [{ at: '/reviews/9', as: '/reviews' }]);
});

test('a child route showing its parent\'s screen is reached only when its own code ran', async () => {
  const profile = page(`ann Unfollow My Posts Favorited Posts ${'an article row with its title and date '.repeat(6)}`);
  const ran = (st, functions) => ({ ...st, fingerprint: { functions } });
  const out = await run([
    ran(st('/profile/ann', profile), ['app', 'profile', 'list']),
    // The favorites tab: its own component ran; its mocked list is the posts tab's.
    ran(st('/profile/ann/favorites', profile), ['app', 'profile', 'list', 'favorites']),
    // A child that only shows its parent: nothing of its own ran.
    ran(st('/profile/ann/following', profile), ['app', 'profile', 'list']),
    // Its own code, but not a child: still the profile's screen.
    ran(st('/profiles-of/ann', profile), ['app', 'profile', 'list', 'profiles-of']),
  ], ['/profile/:u', '/profile/:u/favorites', '/profile/:u/following', '/profiles-of/:u']);
  assert.deepEqual(out.all.reachedRoutes, ['/profile/:u', '/profile/:u/favorites']);
  assert.deepEqual(out.sameScreen, [{ at: '/profiles-of/ann', as: '/profile/ann' }, { at: '/profile/ann/following', as: '/profile/ann' }]);
});

test('a child route with its parent\'s words is reached when its structure is its own (another tab selected), not when it is its parent\'s', async () => {
  // (Vue RealWorld: /profile/:username/favorites reads like the profile, the
  // Favorited Articles tab selected instead of My articles.)
  const profile = page(`ann Unfollow My articles Favorited Articles ${'an article row with its title and date '.repeat(6)}`);
  const shape = (st, signature) => ({ ...st, signature });
  const out = await run([
    shape(st('/profile/ann', profile), 'tabs: my-articles selected'),
    shape(st('/profile/ann/favorites', profile), 'tabs: favorited selected'),
    // The parent's very structure: a router falling back to the profile.
    shape(st('/profile/ann/following', profile), 'tabs: my-articles selected'),
    // Its own structure, but not a child: still the profile's screen.
    shape(st('/profiles-of/ann', profile), 'tabs: other'),
    // Still rejected, structure or not: an error screen, a blank page, a crash.
    shape(st('/profile/ann/broken', page('Something went wrong 400')), 'error'),
    shape(st('/profile/ann/blank', ' '), 'blank'),
    shape(st('/profile/ann/crash', profile, { errors: ['TypeError: x is undefined'] }), 'tabs: crashed'),
  ], ['/profile/:u', '/profile/:u/favorites', '/profile/:u/following', '/profiles-of/:u', '/profile/:u/broken', '/profile/:u/blank', '/profile/:u/crash']);
  assert.deepEqual(out.all.reachedRoutes, ['/profile/:u', '/profile/:u/favorites']);
  assert.deepEqual(out.sameScreen, [{ at: '/profiles-of/ann', as: '/profile/ann' }, { at: '/profile/ann/following', as: '/profile/ann' }]);
});

test('a route that only redirects is named with where it went, outside the denominator', async () => {
  const home = page('Your Feed Global Feed');
  const states = [
    st('/', home, { auth: true }),
    st('/login', signInForm, { signIn: true }),
    // /profile: signed out to the sign-in page, signed in to a profile.
    st('/profile', signInForm, { at: '/login', signIn: true }),
    st('/profile/@ann', page('ann Articles Favorites'), { auth: true }),
    // /settings: guarded, and the mocked session never got past the guard.
    st('/settings', signInForm, { at: '/login', signIn: true }),
  ];
  const landings = [
    { route: '/profile', auth: true, at: '/profile/@ann' },
    { route: '/settings', auth: true, at: '/login', signIn: true },
    // A parameter the app doesn't know sends it home: still a route not reached.
    { route: '/article/slug-1', auth: false, at: '/' },
  ];
  const out = await run(states, ['/', '/login', '/profile', '/profile/@:user', '/settings', '/article/:slug'], { landings });
  assert.deepEqual(out.redirects, [{ route: '/profile', to: ['/login', '/profile/@ann (signed in)'] }]);
  assert.equal(out.denominatorSize, 5);
  assert.deepEqual(out.all.unreached, ['/article/:slug', '/settings']);
  // The sign-in page with its form taken away by a variant is still the sign-in page: no proof.
  const variant = await run([st('/login', signInForm, { signIn: true }), st('/login', page('Sign in with SSO only')), st('/', signInForm, { at: '/login', signIn: true })], ['/', '/login']);
  assert.deepEqual(variant.redirects, []);
});

test('a guard\'s redirect of a session the run never decided is not a redirect: the route stays in the denominator', async () => {
  // Mealie, 2026-11-05: signed out /admin goes to the sign-in page, "signed in" to the group's
  // home, but the app keeps its session in storage and the run decided none: the user it
  // rendered may be one the app doesn't take (no admin), and the guard sent it home.
  const home = page('Recipes Cookbooks Shopping lists');
  const states = [st('/g/home', home, { auth: true }), st('/login', signInForm, { signIn: true }), st('/admin', signInForm, { at: '/login', signIn: true })];
  const landings = [{ route: '/admin', auth: true, at: '/g/home' }, { route: '/admin', auth: false, at: '/g/home' }];
  const table = ['/g/home', '/login', '/admin'];
  const undecided = await run(states, table, { landings, session: null, storageKeys: ['localStorage:token'] });
  assert.deepEqual(undecided.redirects, []);
  assert.equal(undecided.denominatorSize, 3);
  assert.ok(undecided.all.unreached.includes('/admin'));
  // (With the session decided, the same landing is past the guard: a redirect.)
  const decided = await run(states, table, { landings, session: ['localStorage:token'], storageKeys: ['localStorage:token'] });
  assert.deepEqual(decided.redirects, [{ route: '/admin', to: ['/g/home', '/g/home (signed in)', '/login'] }]);
  // (A run that reads guards: a decided session sent away, home, is a guard whatever its read
  // found. Mealie's slot 26: unread (/admin/ai), read with nothing to try (/manage/users,
  // 0 tries), read with every flip failing (/group/data, canOrganize, 1 try): printed 14/30,
  // honestly 14/62.)
  for (const guards of [[], [{ route: '/admin', passed: false, tries: 0 }], [{ route: '/admin', passed: false, tries: 1, fields: ['canOrganize'] }]]) {
    const r = await run(states, table, { landings, session: ['cookie:token'], storageKeys: ['cookie:token'], guards });
    assert.deepEqual(r.redirects, [], JSON.stringify(guards));
  }
  // (Landing on a page of the route itself is a redirect: SvelteKit's /profile on /profile/@ann,
  // Vikunja's /user/settings on /user/settings/general, as before.)
  const own = await run([st('/profile/@ann', page('ann Articles Favorites'), { auth: true }), st('/login', signInForm, { signIn: true }), st('/profile', signInForm, { at: '/login', signIn: true })],
    ['/login', '/profile', '/profile/@:user'], { landings: [{ route: '/profile', auth: true, at: '/profile/@ann' }], session: ['cookie:token'], storageKeys: ['cookie:token'], guards: [{ route: '/profile', passed: false, tries: 0 }] });
  assert.deepEqual(own.redirects, [{ route: '/profile', to: ['/login', '/profile/@ann (signed in)'] }]);
  // (An app that stores no session, signed in by its server data (SvelteKit realworld's /profile), as before.)
  const serverSigned = await run(states, table, { landings, session: null, storageKeys: [] });
  assert.equal(serverSigned.redirects.length, 1);
});

test('a catch-all is reached by the app\'s own not-found screen, cleanly drawn, at an address no other route takes', async () => {
  const table = ['/', '/settings', '/:pathMatch(.*)', '/:pathMatch(.*)*'];
  const home = st('/', page('Your Feed Global Feed'));
  const notFound = (route, o) => st(route, page('Not found The page you requested does not exist.'), o);
  const ok = await run([home, notFound('/pathMatch-1')], table);
  // (The repeatable /:pathMatch(.*)* ranks below /:pathMatch(.*), as Vue Router ranks it: no address is its.)
  assert.deepEqual(ok.all.reachedRoutes, ['/', '/:pathMatch(.*)']);
  // Anywhere else the not-found screen is still a route not reached.
  const elsewhere = await run([home, notFound('/settings')], table);
  assert.deepEqual(elsewhere.all.reachedRoutes, ['/']);
  assert.equal(elsewhere.brokenOnly.find((b) => b.at === '/settings').reason, 'not-found screen');
  // And at a catch-all's address a crash, a blank page, another error or the sign-in form is not reached.
  for (const bad of [
    notFound('/pathMatch-1', { errors: ['TypeError: x is undefined'] }),
    st('/pathMatch-1', ' '),
    st('/pathMatch-1', page('Something went wrong: page not found')),
    st('/pathMatch-1', signInForm, { signIn: true }),
  ]) assert.deepEqual((await run([home, st('/login', signInForm, { signIn: true }), bad], table)).all.reachedRoutes, ['/'], bad.screen);
  // Another page at an address only the catch-all takes (one the table doesn't name) is not the catch-all's screen.
  assert.deepEqual((await run([home, st('/wrkr-item-1', page('Lorem ipsum, a page of its own with content'))], table)).all.reachedRoutes, ['/']);
  // No catch-all in the table: the rule is unchanged.
  assert.deepEqual((await run([home, notFound('/pathMatch-1')], ['/', '/settings'])).all.reachedRoutes, ['/']);
});

test('a parameter the router constrains with a regex is matched by it; a planted :param is a number', async () => {
  const table = ['/projects/:projectId(\\d+)/settings/edit', '/projects/:projectId(-[2-9]\\d*|-1\\d+)/settings/edit'];
  const edit = (at, what) => st(at, page(`Edit This ${what} Title Description Save`));
  const out = await run([edit('/projects/:param/settings/edit', 'Project'), edit('/projects/-2/settings/edit', 'Saved Filter'), edit('/projects/-1/settings/edit', 'Thing')], table);
  assert.deepEqual(out.all.reachedRoutes, table.slice().sort());
  assert.deepEqual(out.all.unmatchedReached, ['/projects/-1/settings/edit']);
});

test('a config router\'s routes: table: children joined to their parents, absolute children kept, redirects out', () => {
  const src = 'const r=Y({history:H(),routes:[{path:`/`,name:`home`,component:A},{path:`/admin`,component:B,children:[{path:``,name:`admin.overview`,component:C},{path:`users`,name:`admin.users`,component:D}]},'
    + '{path:`/user/settings`,name:`user.settings`,component:E,redirect:{name:`user.settings.general`},children:[{path:`/user/settings/general`,component:F},{path:`/migrate/:service`,component:G}]},'
    + '{path:`/projects/:projectId`,name:`project.index`,redirect(e){return{name:`project.view`}}},{path:`/projects/:projectId(\\\\d+)/settings/edit`,component:()=>n(()=>import(`./E.js`),__vite__mapDeps([1,2]))},'
    + '{path:`/:pathMatch(.*)*`,name:`not-found`,component:N}]});';
  const t = harvestConfigRouteTree(['https://h/router.js'], new Map([['https://h/router.js', src]]));
  assert.deepEqual([...t.routes].sort(), ['/', '/admin', '/admin/users', '/user/settings/general']);
  assert.deepEqual([...t.parameterized].sort(), ['/:pathMatch(.*)*', '/migrate/:service', '/projects/:projectId(\\d+)/settings/edit']);
  assert.deepEqual([...t.redirects].sort(), ['/projects/:projectId', '/user/settings']);
});

test('Angular routes: nested and lazy routes joined; redirects, wildcards and prose left out', () => {
  // main: eager routes, the lazy modules, and the router's own error message
  // quoting an example config inside a string (its newlines are \n escapes).
  const main = String.raw`var e="The requested path contains undefined segment.\n      Example:\n      const routes: Routes = [\n        { path: '', redirectTo: '/dashboard', pathMatch: 'full' },\n        { path: 'dashboard',  component: DashboardComponent },\n        { path: 'detail/:id', component: HeroDetailComponent }\n      ];";`
    + 'r.wb(1024,g.i,function(){return[[{path:"",component:d,resolve:{isAuthenticated:nt}}],[{path:"login",component:x},{path:"register",component:x}],'
    + '[{path:"settings",loadChildren:"./settings/settings.module#SettingsModule"},{path:"profile",loadChildren:"./profile/profile.module#ProfileModule"},{path:"old",redirectTo:"/"},{path:"**",component:nf}]]});';
  const profile = 'u.d(n,"ProfileModuleNgFactory",function(){return N});t.wb(1024,c.i,function(){return[[{path:":username",component:v,resolve:{profile:G},children:[{path:"",component:L},{path:"favorites",component:K}]}]]});';
  const settings = 'u.d(n,"SettingsModuleNgFactory",function(){return w});t.wb(1024,c.i,function(){return[[{path:"",component:c,canActivate:[j.a]}]]});';
  const code = new Map([['https://h/main.js', main], ['https://h/7.js', profile], ['https://h/8.js', settings]]);
  const t = harvestAngularRoutes([...code.keys()], code);
  assert.deepEqual([...t.routes].sort(), ['/', '/login', '/register', '/settings']);
  assert.deepEqual([...t.parameterized].sort(), ['/profile/:username', '/profile/:username/favorites']);
  assert.deepEqual([...t.redirects], ['/old']);
  // Not Angular: no router config read.
  assert.equal(harvestAngularRoutes(['https://h/a.js'], new Map([['https://h/a.js', 'const r=[{path:"/a",element:x}]']])), null);
});

test('a routes: table whose records name themselves before their path is the router\'s table (Vue RealWorld)', () => {
  // (As served: assets/router-BFkKlL5S.js, abridged.)
  const src = '$=v({history:_(),routes:[{name:`global-feed`,path:`/`,component:()=>Q(()=>import(`./Home-xhw-GtDO.js`),__vite__mapDeps([0,1]))},{name:`my-feed`,path:`/my-feeds`,component:()=>Q(()=>import(`./Home-xhw-GtDO.js`),__vite__mapDeps([0,1]))},'
    + '{name:`article`,path:`/article/:slug`,component:()=>Q(()=>import(`./Article.js`),[])},{name:`profile-favorites`,path:`/profile/:username/favorites`,component:()=>Q(()=>import(`./Profile.js`),[])},'
    + '{name:`settings`,path:`/settings`,component:()=>Q(()=>import(`./Settings.js`),[])}]});';
  const t = harvestConfigRouteTree(['https://h/router.js'], new Map([['https://h/router.js', src]]));
  assert.deepEqual([...t.routes].sort(), ['/', '/my-feeds', '/settings']);
  assert.deepEqual([...t.parameterized].sort(), ['/article/:slug', '/profile/:username/favorites']);
});

test('Nuxt\'s generated table, a variable, is read as a tree: children under their parents (Mealie)', () => {
  // (As served by demo.mealie.io, abridged: read flat, /admin/backups was /backups and
  // /g/:groupSlug()/r/create/ai was /ai, about 25 of 62 routes addresses the app doesn't have.)
  const src = 'B_=[{name:`index`,path:`/`,component:()=>V(()=>import(`./a.js`),[])},'
    + '{name:`admin`,path:`/admin`,meta:{middleware:[`auth`,`admin-only`]},component:()=>V(()=>import(`./b.js`),[]),children:[{name:`admin-backups`,path:`backups`,meta:j_||{},component:()=>V(()=>import(`./c.js`),[])},{name:`admin-manage-users`,path:`manage/users`,component:()=>V(()=>import(`./d.js`),[])},{name:`admin-manage-users-id`,path:`manage/users/:id()`,component:()=>V(()=>import(`./e.js`),[])}]},'
    + '{name:`g-groupSlug-r-create`,path:`/g/:groupSlug()/r/create`,component:()=>V(()=>import(`./f.js`),[]),children:[{name:`g-groupSlug-r-create-ai`,path:`ai`,meta:y_||{},component:()=>V(()=>import(`./g.js`),[])},{name:`g-groupSlug-r-create-bulk`,path:`bulk`,component:()=>V(()=>import(`./h.js`),[])}]},'
    + '{name:g_?.name,path:`/group/data`,meta:{middleware:[`auth`,`can-organize-only`]},component:()=>V(()=>import(`./i.js`),[])}];';
  const t = harvestConfigRouteTree(['https://h/routes.js'], new Map([['https://h/routes.js', src]]));
  assert.deepEqual([...t.routes].sort(), ['/', '/admin', '/admin/backups', '/admin/manage/users', '/group/data']);
  assert.deepEqual([...t.parameterized].sort(), ['/admin/manage/users/:id()', '/g/:groupSlug()/r/create', '/g/:groupSlug()/r/create/ai', '/g/:groupSlug()/r/create/bulk']);
  // (No child read as a route of its own.)
  assert.ok(![...t.routes, ...t.parameterized].some((r) => ['/backups', '/ai', '/bulk', '/manage/users'].includes(r)));
});

test('an API client\'s request paths are not routes: {path, method} and paths under a base URL are left out', () => {
  const src = 'const api={articles:{path:"/articles",method:"GET"},feed:{path:"/articles/feed",method:"GET"},login:{method:"POST",path:"/users/login"}};'
    + 'const client={baseURL:"https://api.realworld.io/api",path:"/user"};const routes=[{path:"/settings",component:S},{path:"/login",component:L}];';
  assert.deepEqual([...extractFromCode(src).routes].sort(), ['/login', '/settings']);
});

test('a Next.js App Router app\'s routes: page and layout chunks it names, and the resources its flight data hands the client (refine)', () => {
  // (As served by example.refine.dev: the RSC flight data in the HTML, abridged.)
  const flight = JSON.stringify('2:["$","$La",null,{"resources":[{"name":"categories","show":"/categories/:id"},{"name":"orders","list":"/orders","show":"/orders/:id"}],"routerProvider":"$b"}]');
  const html = `<script src="/_next/static/chunks/app/layout-8c6e515974009f44.js"></script><script src="/_next/static/chunks/app/categories/%5Bid%5D/layout-ccc0d37e944a00d4.js"></script>`
    + `<script src="/_next/static/chunks/app/settings/page-1a2b3c.js"></script><script>self.__next_f.push([1,${flight}])</script>`;
  const t = harvestAppRouter(html);
  assert.deepEqual([...t.routes].sort(), ['/orders', '/settings']);
  assert.deepEqual([...t.parameterized].sort(), ['/categories/:id', '/orders/:id']);
  // (Not an App Router page: nothing.)
  assert.equal(harvestAppRouter('<script src="/main.js"></script>'), null);
});

test('a path table declared right after another site\'s base URL is that site\'s links, not the app\'s routes', () => {
  // (twenty: its routes are enums, `a.SignInUp="/welcome"`; beside them, the
  // docs site's paths, `y="https://docs.twenty.com",c={KEY:"/developers/…"}`.)
  const enums = 'b=(function(a){return a.Verify="/verify",a.SignInUp="/welcome",a.Invite="/invite/:hash",a.ResetPassword="/reset-password/:token",a})({})';
  const docs = 'y="https://docs.twenty.com",c={DEV_LOCAL_SETUP:"/developers/contribute/local-setup",DEV_COMMANDS:"/developers/contribute/commands",GUIDE_DATA:"/user-guide/data-model",GUIDE_VIEWS:"/user-guide/views"}';
  const got = harvestTableRoutes(`${enums};${docs};`);
  assert.deepEqual([...got.routes].sort(), ['/verify', '/welcome']);
  assert.deepEqual([...got.parameterized].sort(), ['/invite/:hash', '/reset-password/:token']);
  // (Unminified: `export const DOCS_URL = '…'; export const DOCS_PATHS = {…}`.)
  const plain = harvestTableRoutes(`${enums};export const DOCS_URL = 'https://docs.example.com/v2';\nexport const DOCS_PATHS = {A: '/developers/a', B: '/developers/b', C: '/user-guide/c'};`);
  assert.ok(![...plain.routes].some((r) => /developers|user-guide/.test(r)), [...plain.routes].join(' '));
  // The same table with no base URL before it is still a table of the app's own paths.
  const own = harvestTableRoutes(`${enums};c={DEV_LOCAL_SETUP:"/developers/contribute/local-setup",DEV_COMMANDS:"/developers/contribute/commands"};`);
  assert.ok(own.routes.has('/developers/contribute/local-setup') && own.routes.has('/welcome'));
});

test('a screen at a junk URL (/profile/@undefined) is not reached, and a redirect only to it is not proven', async () => {
  const profile = page('Articles Favorites Edit Profile Settings');
  const states = [
    st('/', page('Your Feed Global Feed'), { auth: true }),
    st('/login', signInForm, { signIn: true }),
    st('/profile', signInForm, { at: '/login', signIn: true }),
    st('/profile', profile, { at: '/profile/@undefined', auth: true }),
  ];
  const landings = [{ route: '/profile', auth: true, at: '/profile/@undefined' }];
  const table = ['/', '/login', '/profile', '/profile/@:user'];
  const out = await run(states, table, { landings });
  assert.deepEqual(out.redirects, []);
  assert.ok(!out.all.reachedRoutes.includes('/profile/@:user'), out.all.reachedRoutes.join(' '));
  assert.match(brokenReason({ at: '/profile/@undefined', text: 'Articles Favorites Edit Profile Settings', textLength: 41 }), /junk URL \/profile\/@undefined \(built from undefined\)/);
  // The same screen at the user's own address: reached, and /profile a redirect to it.
  const ok = await run([...states.slice(0, 3), st('/profile', profile, { at: '/profile/@ann', auth: true })], table, { landings: [{ route: '/profile', auth: true, at: '/profile/@ann' }] });
  assert.deepEqual(ok.redirects, [{ route: '/profile', to: ['/login', '/profile/@ann (signed in)'] }]);
});

test('an address with the engine\'s value planted, @item-1 -> @:param (or, recorded before, :param), is the pattern\'s', async () => {
  const profile = page('item-1 Articles Favorites Edit Profile Settings');
  const table = ['/', '/profile/@:user', '/profile/@:user/favorites'];
  const home = st('/', page('Your Feed Global Feed'), { auth: true });
  // (The engine keeps the "@": /profile/@:param.)
  const kept = await run([home, st('/profile/@item-1', profile, { at: '/profile/@:param', auth: true })], table);
  assert.ok(kept.all.reachedRoutes.includes('/profile/@:user'), kept.all.reachedRoutes.join(' '));
  // (Recorded before: the "@" dropped, /profile/:param; still the engine's planted value there.)
  const old = await run([home, st('/profile/@item-1', profile, { at: '/profile/:param', auth: true }), st('/profile/@item-1/favorites', page('item-1 Articles Favorites, the favorites tab'), { at: '/profile/:param/favorites', auth: true })], table);
  assert.ok(old.all.reachedRoutes.includes('/profile/@:user'), old.all.reachedRoutes.join(' '));
  assert.ok(old.all.reachedRoutes.includes('/profile/@:user/favorites'), old.all.reachedRoutes.join(' '));
  // A literal segment with a parameter is still matched as it is: file-:id doesn't take :param.
  const file = await run([home, st('/file-x', page('a file page with its own content here'), { at: '/:param' })], ['/', '/file-:id']);
  assert.ok(!file.all.reachedRoutes.includes('/file-:id'), file.all.reachedRoutes.join(' '));
});

test('a tab with its profile\'s words is the profile\'s child when the profile is at the engine\'s planted value', async () => {
  // (realworld: the profile at /profile/@item-1, recorded /profile/:param; its favorites tab at
  // /profile/@user-1/favorites, the same mocked articles, another tab selected: its own structure.)
  const text = page('item-1 Articles Favorites Lorem ipsum dolor 1 Read more');
  const table = ['/', '/profile/@:user', '/profile/@:user/favorites'];
  const states = [
    st('/', page('Your Feed Global Feed'), { auth: true }),
    { ...st('/profile/@item-1', text, { at: '/profile/:param', auth: true }), signature: 'profile-tab-selected' },
    { ...st('/profile/@user-1/favorites', text, { at: '/profile/@user-1/favorites', auth: true }), signature: 'favorites-tab-selected' },
  ];
  const out = await run(states, table);
  assert.ok(out.all.reachedRoutes.includes('/profile/@:user/favorites'), out.all.reachedRoutes.join(' '));
  // The same structure as the profile's: still the profile's screen, not reached.
  const same = await run([states[0], states[1], { ...states[2], signature: 'profile-tab-selected' }], table);
  assert.ok(!same.all.reachedRoutes.includes('/profile/@:user/favorites'), same.all.reachedRoutes.join(' '));
});

// Vikunja's snapshot, slot 101: every signed-in page drawn inside the app's
// "Loading…" placeholder, no menu, no user: 43/60 counted. A page still
// loading without the chrome of the app's loaded pages is a loading shell.
test('a loading shell (still loading, without the chrome its loaded pages share) is not reached', async () => {
  const signedOut = [st('/login', 'Welcome Back! Login Username Password Login Create account', { signIn: true }), st('/register', 'Welcome Back! Create account Username Email Password Register')];
  const shell = (body) => `Loading… ${body} Powered by Vikunja`;
  // (No signed-in page ever loaded: every signed-in page still loading is a shell.)
  const out = await run([...signedOut,
    st('/labels', shell('New label Manage labels You currently do not have any labels.'), { auth: true }),
    st('/projects', shell('Show Archived New Saved Filter New project'), { auth: true }),
    st('/about', shell('About Frontend version v2.8.0 API version'), { auth: true }),
    // (The catch-all's not-found screen, drawn in the shell: not reached either.)
    st('/:pathMatch(.*)*', shell('Not found The page you requested does not exist.'), { at: '/nope', auth: true }),
  ], ['/login', '/register', '/labels', '/projects', '/about', '/:pathMatch(.*)*']);
  assert.deepEqual(out.all.reachedRoutes, ['/login', '/register']);
  for (const at of ['/labels', '/projects', '/about']) assert.match(out.brokenOnly.find((b) => b.at === at).reason, /a loading shell/, at);
  // Loaded pages share the chrome (the menu, the user); a page with a panel
  // still "Loading…" inside that chrome is loaded; one without it is a shell.
  const frame = (body) => `Overview Upcoming Projects Labels Teams Ann Lee ${body} Powered by Vikunja`;
  const ok = await run([...signedOut,
    st('/labels', frame('New label Manage labels You currently do not have any labels.'), { auth: true }),
    st('/projects', frame('Show Archived New Saved Filter New project'), { auth: true }),
    st('/teams', frame('Teams Create a team Loading… members'), { auth: true }),
    st('/about', shell('About Frontend version v2.8.0 API version'), { auth: true }),
  ], ['/login', '/register', '/labels', '/projects', '/teams', '/about']);
  assert.deepEqual(ok.all.reachedRoutes, ['/labels', '/login', '/projects', '/register', '/teams']);
  assert.match(ok.brokenOnly.find((b) => b.at === '/about').reason, /a loading shell/);
  // (A page that says "loading" as a word, no ellipsis, is not still loading.)
  assert.equal(brokenReason(st('/docks', page('Loading docks and bays: three are free today, two are booked'))), null);
});

// An error the app shows over a page (a toast, an alert) anywhere on it, a
// long page included: rendered with an error, not reached. A page's own words
// about an error ("an error occurred in shipping", "failed to load") are not one.
test('a page showing an error toast is rendered with an error, not reached', async () => {
  const long = (end) => page(`Task ${'a task row, due tomorrow, assigned to Ann; '.repeat(20)} ${end}`);
  assert.match(brokenReason(st('/tasks/1', long('Error Task response is missing an id'))), /^rendered with an error \("Task response is missing an id"\)/);
  assert.match(brokenReason(st('/settings/webhooks', long('Error e.map is not a function'))), /^rendered with an error/);
  assert.match(brokenReason(st('/x', long("TypeError: Cannot read properties of undefined (reading 'id')"))), /^rendered with an error/);
  assert.equal(brokenReason(st('/orders', long('note: an error occurred in shipping'))), null);
  assert.equal(brokenReason(st('/tasks/2', long('one attachment failed to load'))), null);
  const out = await run([st('/', page('Global Feed and a long list of articles here')), st('/tasks/1', long('Error Task response is missing an id'))], ['/', '/tasks/:id']);
  assert.deepEqual(out.all.reachedRoutes, ['/']);
});

// A loading or partial snapshot is the page on its way: only the settled page
// is judged. A route whose only clean state is a snapshot is not reached; its
// settled page still is, and a settled page with an error, a crash, a blank
// page or a sign-in screen is still not.
test('a loading or partial snapshot is not the page: only a settled state reaches a route', async () => {
  assert.match(brokenReason(st('/share/s/auth', 'Welcome Back! Using Vikunja installation change Authenticating… Ann', { phase: 'loading' })), /^a loading snapshot/);
  assert.match(brokenReason(st('/settings/webhooks', page('Webhooks Configure webhook URLs'), { phase: 'partial' })), /^a partial snapshot/);
  assert.equal(brokenReason(st('/settings/webhooks', page('Webhooks Configure webhook URLs'), { phase: 'settled' })), null);
  const out = await run([
    st('/', page('Global Feed and a long list of articles here')),
    // (Only a snapshot: not reached.)
    st('/share/s/auth', 'Welcome Back! Using Vikunja installation change Authenticating… Ann', { phase: 'loading' }),
    // (A snapshot, and its settled page with an error toast: not reached.)
    st('/settings/webhooks', page('Webhooks Configure webhook URLs'), { phase: 'partial' }),
    st('/settings/webhooks', page('Webhooks Configure webhook URLs Error e.map is not a function')),
    // (A snapshot beside its clean settled page: reached, by the settled one.)
    st('/teams', page('Teams Loading…'), { phase: 'loading' }),
    st('/teams', page('Teams Create a team You are not part of any team')),
    // (Settled and broken as before: a crash, a blank page, an error screen;
    // the sign-in screen at a route not its own, beside /login's.)
    st('/a', page('Projects'), { errors: ['TypeError: x is undefined'] }),
    st('/b', ''),
    st('/c', page('Something went wrong 400')),
    st('/login', signInForm, { signIn: true }),
    st('/settings', signInForm, { signIn: true }),
  ], ['/', '/share/:share/auth', '/settings/webhooks', '/teams', '/a', '/b', '/c', '/login', '/settings']);
  assert.deepEqual(out.all.reachedRoutes, ['/', '/login', '/teams']);
});

// An error the page announces in an alert or live region (render.js alerts):
// not reached, whatever its wording. An alert that announces no failure
// ("Saved!", "3 results") is a page's own news: the page is reached.
test('a page announcing an error in an alert region is not reached; one announcing news is', async () => {
  const withAlerts = (s, alerts) => ({ ...s, alerts });
  const cb = (alerts) => withAlerts(st('/auth/openid/p', 'Welcome Back! Using Vikunja installation change State does not match, refusing to continue! Ann'), alerts);
  assert.match(brokenReason(cb(['State does not match, refusing to continue!'])), /^announces an error \("State does not match/);
  assert.match(brokenReason(withAlerts(st('/x', page('Projects')), ['Could not load your projects'])), /^announces an error/);
  assert.equal(brokenReason(withAlerts(st('/x', page('Projects')), ['Saved!'])), null);
  assert.equal(brokenReason(withAlerts(st('/x', page('Projects')), ['3 results', 'Notifications'])), null);
  const out = await run([
    st('/', page('Global Feed and a long list of articles here')),
    cb(['State does not match, refusing to continue!']),
    withAlerts(st('/settings', page('Settings Your name Save')), ['Saved!']),
    // (Still rejected as before: a crash, a blank page, an error screen.)
    st('/a', page('Projects'), { errors: ['TypeError: x is undefined'] }),
    st('/b', ''),
    st('/c', page('Something went wrong 400')),
  ], ['/', '/auth/openid/:provider', '/settings', '/a', '/b', '/c']);
  assert.deepEqual(out.all.reachedRoutes, ['/', '/settings']);
});

// React Router written as JSX: a route with a splat child hands the rest of the address to its
// element, and the <Routes> its code renders (here through a memo temporary, a fragment behind
// a flag, a path read from an object, and a lazily imported chunk) are under it.
test('React Router JSX routes: descendant <Routes> joined to the splat route whose element renders them', () => {
  const main = [
    'function App(){return (0,j.jsxs)(Rs,{children:[(0,j.jsx)(Rt,{path:`/`,element:(0,j.jsx)(Home,{})}),(0,j.jsx)(Rt,{path:`/login`,element:(0,j.jsx)(Login,{})}),',
    '(0,j.jsx)(Rt,{path:`/server/:id`,children:[``,`*`].map(e=>(0,j.jsx)(Rt,{path:e,element:(0,j.jsx)(Server,{})},e))}),(0,j.jsx)(Rt,{path:`/reports/*`,element:(0,j.jsx)(Reports,{})})]})}',
    'function Server(){let t1;$[0]?t1=$[1]:(t1=(0,j.jsx)(Rt,{path:`/overview`,element:(0,j.jsx)(Ov,{})}),$[1]=t1);',
    'return (0,j.jsxs)(Rs,{children:[t1,flag&&(0,j.jsxs)(j.Fragment,{children:[(0,j.jsx)(Rt,{path:`/beta`,element:null}),(0,j.jsx)(Rt,{path:`/beta2`,element:null})]}),(0,j.jsx)(Rt,{path:T.list.sub,element:null})]})}',
    'var T={list:{sub:`list`}};function Reports(){return (0,j.jsx)(Load,{importer:loadR})}var loadR=()=>import(`./reports.chunk.js`);',
  ].join('');
  const reports = 'function RR(){return (0,k.jsxs)(X,{children:[(0,k.jsx)(Y,{index:!0,element:null}),(0,k.jsx)(Y,{path:`net-worth`,element:null}),(0,k.jsx)(Y,{path:`net-worth/:id`,element:null})]})}';
  const out = harvestJsxRoutes([main, reports], ['http://x/assets/index.js', 'http://x/assets/reports.chunk.js']);
  assert.deepEqual([...out.routes].sort(), ['/', '/login', '/reports', '/reports/net-worth']);
  assert.deepEqual([...out.parameterized].sort(), ['/reports/net-worth/:id', '/server/:id', '/server/:id/beta', '/server/:id/beta2', '/server/:id/list', '/server/:id/overview']);
});
