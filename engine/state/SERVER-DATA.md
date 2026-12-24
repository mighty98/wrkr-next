# Server-session pages, reached by mocking their server data (measured 2026-11-01)

wrkr never signs in. A page guarded by a server session (a cookie the server checks in its
`load`) is reached the way SERVER-APPS.md says a hydrating SSR app can be: boot at a route that
renders, navigate to the guarded route client-side, and answer the server-data request the
client makes with synthesized load data that includes the session the app reads. The server is
never asked, so it never redirects; a `{type:"redirect"}` the real server would send is answered
with signed-in data instead.

## How (engine/state/serverdata.js, render.js, probe.js)

- **Channel**: detected from the app's HTML: SvelteKit (`__sveltekit_`), Next Pages Router
  (`__NEXT_DATA__`), Nuxt (`__NUXT__` / `__NUXT_DATA__`).
- **Fields**: the top-level load-data fields come from the app's own client chunks
  (`data.user`, `data.articles`, ...); nested fields are learned as the page reads them, through
  the same recording proxies as every other payload.
- **SvelteKit**: `<route>/__data.json?x-sveltekit-invalidated=…` is answered with one node per
  layout plus the page node (`SVELTEKIT <host> #layout<i>` and the page endpoint); each node is a
  learnable body, and each can be varied (error status, empty, null, long) like any endpoint.
- **Next Pages** `/_next/data/<build>/<route>.json` is answered as a JSON data request; **Nuxt**
  `_payload.json` as a devalue payload. Both are wired, **neither is measured** (no fixture yet).
- **Not done**: Remix / React Router `?_data` / `.data`, generic fragments, and Next App Router
  RSC (`?_rsc=`; its UI isn't shipped, see SERVER-APPS.md).
- **Detection**: a render showing the app's sign-in form (one password field + one account field,
  engine/state/wall.js) anywhere but the sign-in page itself is reported as **needs sign-in**, not
  counted as reached (engine/static/coverage-from-run.mjs). An error page drawn because a mocked
  node answered an error status is not counted either.

## Measured

Scored with `engine/static/coverage-from-run.mjs`. Before = main's explorer (0aefa45);
after = this branch. Same budget for both: `--seed`, `WRKR_ROUTE_BUDGET_MS=120000`.

**Fixture: a SvelteKit cookie-session app** (`engine/state/fixtures/session-app`, run locally:
`npm i && npm run build && PORT=4310 node build`). /editor and /settings redirect to /login
server-side; /profile shows the sign-in form in place. 7 routes.

| | all | signed in | signed out |
|---|---|---|---|
| before (main's coverage tool) | 4/7 | 0/7 | 4/7 (/logout's "500 Internal Error" page counted) |
| after | **7/7** | **7/7** | 3/7 |

Signed in, /editor shows "New article … Publish", /settings "Your settings … Update settings",
/profile the profile with "My articles". These are the real pages, drawn from mocks alone.
Signed out, they are reported as "Needs sign-in". Caveat: /logout is an action-only route with no
page component, and its signed-in render is the layout alone. It counts by the tool's rule, but
6/7 is the honest page count.

**realworld.svelte.dev** (lean check, 6 seeded routes; denominator 10 incl. parameterized):

| | all | signed in | signed out |
|---|---|---|---|
| before | 3/10 | 0/10 | 3/10 (/editor, /profile, /settings: "same screen as /login") |
| after | **5/10** | **5/10** | 3/10 |

/editor ("Publish Article") and /settings ("Your Settings … Update Settings") are reached signed
in, with no request to the site's backend for their data. Residuals:
- **/profile** redirected to /login. (Said here then: not a client route. Wrong: it is one, a
  redirect decided in the browser from the boot page's real layout data; see the section on
  signed-out pages below, fixed 2026-11-03.)
- **Placeholders**: at a 2-minute budget against a remote site, the leaf typing did not finish,
  so the nav shows the session's username as `[object Object]`. The local fixture, at the same
  budget, typed it ("Lorem ipsum dolor 1"). The default 30-minute budget is the fix.
- **Parameterized routes** (`/article/:slug`, `/profile/@:user`, …) were not seeded in this
  lean run.

Tests: `npm run test:wall` (sign-in form structure, channel/node mapping, a mini SvelteKit client
whose guarded page is reached with mocked `__data.json` despite the server redirecting, and the
coverage rules).

## Signed-out pages and in-browser redirects (2026-11-03)

Two leaks of the real server's data, found on realworld.svelte.dev's cloud run (989cc09):
- **Signed-out pages were live data.** The server-data world was given to signed-in passes
  only, so every signed-out SvelteKit page was a cold server render: the real site's articles and
  bios, not the engine's. Coverage labelled one of them (`/profile/@:user/favorites`) live data.
- **/profile never redirected signed in.** Its load runs in the browser (`+page.js`:
  `const { user } = await parent(); redirect(307, user ? '/profile/@' + user.username : '/login')`).
  It has no server load, so a client navigation there fetches no `__data.json`, and `parent()`
  hands back the root layout's data from the boot page's cold render. That data was the real
  server's, `user: null`, so every signed-in render landed on /login.

Fixes:
- **No hydration from the real server** (render.js `unhydrated`): a SvelteKit document is the
  real one with its inlined load data dropped (`kit.start(app, element)` with no hydration
  argument). The client starts fresh, clears the server's markup, and loads every node's data
  through `__data.json`, from the world. A layout's session is now the world's on every page.
- **Signed-out passes are mocked too**, with no session: the fields the real server's root layout
  answers `null` when no one is signed in (one GET of `/__data.json`, the request a cold load
  already makes; `user` on both SvelteKit apps) are null in every node of a signed-out world.
  Everything else comes from the engine.

Fixture (`engine/state/signedout.test.mjs`, against a real build of `fixtures/session-app`, which
gained `/me`, a `+page.js` redirect like realworld's /profile):
- Signed out, `/` draws the world's article where the real server has none, with no signed-in
  tab and no username in the nav.
- `/me` lands on `/profile` signed in and on `/login` signed out.
- With the hydration drop disabled, signed-in `/me` lands on `/login` and the test fails.

On realworld.svelte.dev (single renders, no sign-in): signed in, `/profile` → `/profile/@zq-user`;
signed out, `/profile` → `/login`, and `/` shows the engine's (empty) feed, not the site's articles.

## Two regressions from that change, fixed (cloud run 41600845442, d7513b4)

- **`/` unreached: "page threw: Error: Not found: /__wrkr-boot".** The start page is reached by
  booting at a page that doesn't exist, then navigating. Unhydrated, SvelteKit's client throws
  "Not found" for that page as it starts. That error is the engine's, not the page's: errors
  naming `__wrkr-boot` are left out of a render's errors (render.js). (Booting at the start page
  itself fails when the start page is guarded: the real server redirects it to /login.)
- **Signed in, `/profile` went to `/profile/@undefined`.** Signed out, the session fields are null
  whatever the world holds, but the page still reads them (`if (data.user)`): the engine typed
  `user` from those reads as a leaf (text), and signed in the layout's user had no `username`.
  What a signed-out render reads of a forced-null field is no longer evidence (render.js). Signed
  in, the field is learned as the object its code reads.
- Coverage: a screen at an address built from a non-value (`undefined`, `null`, `NaN`,
  `[object Object]`, `Invalid Date`) is a junk URL, not a route reached, and a redirect proven
  only by landing there is not proven (engine/static/coverage-from-run.mjs).

Fixtures: engine/state/signedout.test.mjs (fixture `/me` redirects to `/u/<username>`, explored:
signed in it lands on a user's page, not `/u/undefined`; the boot page's "Not found" isn't a
page error) and engine/static/coverage.test.mjs (junk URL).
