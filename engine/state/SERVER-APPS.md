# Server-rendered apps: what the UI alone can reach, and what needs code

wrkr reaches states by mocking: it answers the app's requests with synthesized data, and the app's
own code draws the screen. That works for a screen exactly when **the code that draws it is shipped
to the browser**. Where a screen's markup is produced only on the server, no byte the browser can
fetch contains it. Mocking can't draw a screen whose code isn't there, so reaching it needs code
access.

## The rule

A screen is reachable from the UI alone if and only if its component code is in the client bundle.

| app kind | signed-in UI shipped to the browser? | how wrkr reaches it |
|---|---|---|
| Client-rendered SPA (React, Vue, Angular, Svelte, Solid, Preact) | yes | mock client auth (storage, cookies) and every data request |
| SSR that hydrates, with client navigation: SvelteKit, Nuxt, Next Pages Router, Remix / React Router 7 | yes: every page component ships for hydration | boot at a page that renders, navigate client-side, and mock the server-data channel (`__data.json`, `_payload.json`, `/_next/data/*.json`, `?_data` / `.data`), redirects included |
| Next App Router server components, Astro (non-island), classic MPAs (Rails, Django, Laravel, PHP), HTMX / Livewire / Hotwire fragments | no: markup is produced on the server | **needs code access**: build and run the app from the repository with a mocked session and data |
| Client components inside a server app (`'use client'`, Astro islands) | shipped, but only in route chunks whose hashed URLs the server names in a signed-in response | needs code access to learn the chunk; then mockable |

## Measured evidence (2026-11-01)

Each app was checked with `engine/state/probes/shipped-ui.mjs`: it collects every chunk with
`collectChunks` (engine/static) and searches for text that appears only on signed-in screens.

**SvelteKit RealWorld, realworld.svelte.dev (hydrating SSR, server cookie session).** "Your
Settings", "Update Settings", "Publish Article", "Your Feed" and "logout" are all in the client
JS (34 chunks, 126 KB). The signed-in UI ships, so it is reachable from the UI by mocking
`__data.json`.

**Next.js App Router dashboard, next-learn-dashboard.vercel.sh (vercel/next-learn final example).**
"Latest Invoices", "Recent Revenue" and "Create Invoice" are absent from all 17 chunks (562 KB)
reachable from `/login`. The source confirms why:
- `app/ui/dashboard/latest-invoices.tsx` and `revenue-chart.tsx` are
  `export default async function`, with no `'use client'`. They are server components, so their
  markup exists only in the server's response.
- `app/ui/dashboard/nav-links.tsx` is `'use client'`, but it ships in a `/dashboard` route chunk.
  That chunk's hashed URL is named only in the RSC payload the server returns to a signed-in
  request.

**Conclusion:** from the URL alone, the dashboard can't be drawn. **This needs code access.**

## Reaching server-only screens with code access (still mocking, still UI-only)

With the repository, wrkr runs the app's server locally and mocks at the server's boundary:

- **Session.** The local server runs with secrets wrkr sets (`AUTH_SECRET`, `SECRET_KEY_BASE`,
  `APP_KEY`, ...), so wrkr can mint a session the server accepts: a signed cookie or a JWT
  encrypted with that key. No real account or credentials are involved.
- **Data.** wrkr points the app at a throwaway local database filled by the app's own seed or
  fixtures, or intercepts its outbound HTTP data calls with synthesized responses. Nothing
  touches the owner's backend.
- **States.** Every route is explored as signed in and signed out, plus response variants, exactly
  as for client-rendered apps. The checks run on the real rendered HTML.

Reports name every route whose UI isn't shipped: "UI rendered on the server only: needs the
repository", with the evidence (its screen text absent from every client chunk).

## Built (2026-11-01): classify from the URL, then reach with the repository

### 1. Classify every route from the URL

`engine/state/shipped.mjs` decides, per route, whether its UI ships to the browser, and gives the proof.
`engine/state/probes/shipped-ui.mjs <app-url> [/route ...]` runs it against a live URL (on Git Bash,
prefix `MSYS_NO_PATHCONV=1`).

- **Render kind**, from the server's HTML:
  - server kinds: App Router RSC payload (`self.__next_f.push`), Astro islands, Livewire, HTMX, Hotwire;
  - hydrating kinds: Pages Router `__NEXT_DATA__`, SvelteKit, Nuxt, Remix / React Router;
  - an SPA shell: an empty mount point or next to no text, plus scripts;
  - anything else is an MPA, where the server sent the screen itself.
- **UI strings against client code**, when the route's HTML is visible. wrkr takes the route's UI
  text (text nodes plus `aria-label`, `placeholder`, `alt` and `title`) and searches every client
  chunk for each string. It leaves out data:
  - numbers, money, dates, emails, ids and URLs;
  - strings inside hydration-data blobs;
  - when an empty-database render exists, every string missing from it.

  The verdict depends on how many strings are found in client code:
  - 60% or more: shipped;
  - 25% or less: server-only;
  - in between: mixed.
- **A redirect, 401 or 403** (the screen is invisible from the URL) is decided by the render kind.
  Hydrating frameworks ship every page component; server renderers don't.

On the live next-learn deployment:

| route | verdict | proof |
|---|---|---|
| `/` | server-only | 0 of 9 UI strings appear in any of the 17 chunks |
| `/dashboard`, `/dashboard/invoices`, `/dashboard/customers`, `/dashboard/invoices/create` | **UI rendered on the server only: needs the repository** | 307 to `/login`; the App Router renders route markup on the server |
| `/login` | unknown | the login form is drawn by a client component, so too few UI strings are in the server HTML |

### 2. `scan --repo <git-url> --boundary`: run the server, mock at its boundary

`builder/build.js --boundary` (via `builder/server-app.mjs`) builds and serves the app in the gVisor
sandbox. Install runs with network on; seed, build and serve run with network off. It mocks three
things.

**Secrets.** It sets every common framework secret (`AUTH_SECRET`/`NEXTAUTH_SECRET`,
`SECRET_KEY_BASE`, `APP_KEY`, `SECRET_KEY`, `SESSION_SECRET`, `JWT_SECRET`, ...) to a fresh random
value.

**Session.** wrkr mints the session cookie using the app's own library inside the serve container:
- Auth.js: `next-auth/jwt` `encode()` with that `AUTH_SECRET`, using the cookie name as salt;
- Django: the app's session engine (`SESSION_KEY`, `BACKEND_SESSION_KEY`, `HASH_SESSION_KEY`).

The cookie's user is the first user row the seed made. If there is none, Auth.js gets a synthetic
user and Django gets a user created in the throwaway database. wrkr never types credentials and
never creates an account anywhere it doesn't run.

**Data.** When the app has a Postgres client (`postgres`, `pg`, Prisma, Drizzle, Kysely, ...), its
`DATABASE_URL`/`POSTGRES_URL`/`PG*` point at `builder/boundary-db.mjs`:
- a throwaway Postgres 18, from the MIT `embedded-postgres` binaries on the sandbox tools volume.
  It runs as an unprivileged user with trust auth and fsync off. No Docker image and no account are
  needed;
- behind a front that:
  - answers TLS with a self-signed certificate, since apps that require `ssl` connect unchanged;
  - switches between three modes for response variants:
    - **data**: as seeded;
    - **empty**: a copy of the schema with every table truncated, chosen by rewriting the database
      name in the startup message;
    - **down**: every connection refused.

The app's own seed fills it: a Next `seed` route handler (run on its dev server), a Prisma seed or a
`seed` script. The database runs during seed, build (prerendering queries it) and serve.

PGlite was tried first and rejected. It serves all connections through one multiplexed backend, so a
transaction held open by one connection blocks every other one. Reproduced: postgres.js `begin()`
plus outer-pool queries gave `CONNECT_TIMEOUT` after 8.6 s, exactly what next-learn's seed does.
It remains available as `--engine pglite`.

**Explore.** `engine/state/server-explore.mjs` (and `scan --explore` with a boundary) renders every
route the repository declares, signed out and then signed in. Links fill dynamic routes with real
ids. Routes that sign out are visited last, because Django deletes the session row. Then wrkr
renders every screen again with the database empty and down, and keeps the variants that differ.
States go into `states.json` with `kind: 'server'`. `cli/server-states.js` replays them for
`scan --explored`: it sets the mode, sets or clears the cookie, and checks each screen in the real
HTML. Each route's classification is recorded twice: from the URL (signed out) and with the
repository (signed in).

**Builder fixes this needed:**
- pnpm 10 for unpinned repos whose workspace file uses `onlyBuiltDependencies`. pnpm 11 dropped it,
  and installs failed with `ERR_PNPM_IGNORED_BUILDS`.
- `next/font/google` offline. wrkr sets `NEXT_FONT_GOOGLE_MOCKED_RESPONSES`, Next's own test
  switch, to `builder/next-font-offline.cjs`, which supplies fallback faces so text renders in
  Next's size-adjusted fallback font. On Next 16 it builds with `next build --webpack`: Turbopack
  left the mocked font files unresolved, giving module-not-found on Node 26, 24, 22 and 20.
- The database wait is bounded at 10 minutes and fails loudly. On a cold VM, initdb under gVisor
  took over 2 minutes, and the old 2-minute wait carried on without a database.

### 3. Measured: vercel/next-learn `dashboard/final-example` on localhost

The app was built from the repository with `--boundary`. It uses Next 16.0.10, Auth.js v5 and
postgres.js with `ssl: 'require'`, and was seeded by its own `/seed` route.

| | routes reached, clean renders (of 7 in the repository) | signed in |
|---|---|---|
| before: URL explorer (`engine/state/explore.js`) on the same local server | 2 (`/`, `/login`) | 0 |
| after: `server-explore.mjs` with the boundary | **7** | **5**: `/dashboard`, `/dashboard/invoices`, `/dashboard/customers`, `/dashboard/invoices/create`, `/dashboard/invoices/:id/edit` |

Both rows come from `engine/static/coverage-from-run.mjs`, run with the repository's route list as
the denominator (`--routes <after states.json>`). It counts clean renders only. The exploration made
19 states in 41 s:
- signed-out redirects to `/login`;
- the session cookie, minted for the seeded user `user@nextmail.com`, drew each dashboard screen
  with seeded data: "Collected $1,006.26", the customers table, the invoice form with customers
  listed;
- the invoice edit route was filled with a seeded id taken from a link;
- with the database **empty**, customers and invoices drew their empty tables and the edit route
  answered 404;
- with the database **down**, each of those routes answered 500 with Next's error screen.

`/dashboard` and `/dashboard/invoices/create` have no database variants. Next prerendered them at
build, with the boundary database serving the build's queries.

`scan --explore --explored <states.json>` **checked all 19 of 19 states**: 37 failures and 40 to
review, mostly color contrast (28, 1.4.3), link names (7), text resize clipping and missing `h1`.
A variant's 500 or 404 screen is checked when it answers as explored, since that error screen is
the state.

Classification, from the URL and then with the repository:
- `/dashboard/customers`, `/dashboard/invoices/create` and the edit route are server-only or mixed
  with the repository. Their tables and headings are in no chunk.
- `/dashboard/invoices` is **shipped** with the repository: most of its UI strings (search,
  pagination, "Create Invoice") are client-component literals. From the URL alone it still can't
  be drawn: it redirects, and its chunk is named only in a signed-in response.

### 4. Measured: a non-JS server app, wsvincent/djangox (Django 5, allauth, SQLite)

`builder/python-app.mjs` handles repos that have `manage.py` and no `package.json`:
- a `python:<version>-slim` image (from `.python-version` or `requires-python`) and a venv, with the
  requirements installed with network on;
- with network off: `migrate`, `loaddata` for every fixture, `collectstatic`, then `runserver`.

Routes come from walking the app's own URL resolver. The session comes from the app's session
engine, for the first user of the throwaway SQLite database. If there is none, a user is created
there; it was created once, in this throwaway database.

| | routes reached, clean renders (of 55 in the URLconf) | signed in |
|---|---|---|
| before: URL explorer | 1 (`/`; the URL explorer skips pages that run none of the app's scripts) | 0 |
| after: `server-explore.mjs` with the boundary | **34** | **31**: the allauth account pages and the Django admin (index, changelists, add/change/delete/history for users, email addresses, groups, sites) |

`scan --explore --explored` checked 70 of 87 states. The 17 it couldn't check answer an error to a
plain GET:
- 14 are debug-toolbar endpoints (404 without their query parameters; `DEBUG=True`);
- `/accounts/reauthenticate/` and `/admin/autocomplete/` answer 403;
- `/admin/logout/` answers 405 (POST only).

The classification needs the repository on every route:
- 20 routes redirect a signed-out request to login (302) and are server-rendered (`mpa`);
- 14 more (rows reached through admin links) exist only signed in. Signed in, e.g. on `/admin/`, 3 of 28 UI
strings are in client code.

Caveats:
- djangox hardcodes `SECRET_KEY` in settings, so wrkr's `SECRET_KEY` is ignored. Minting with the
  app's own session engine works either way, because it signs with whatever key the app uses.
- SQLite has no network boundary, so there are no empty/down variants. Variants need the database
  behind `boundary-db` (Postgres URL apps).
- Rails and Laravel are not built yet. The same shape (image, migrate plus seed with network off,
  a session minted by the app's own runtime) applies.

### Operating notes

- WSL stops the distro, and with it docker and every serve container, when no `wsl.exe` session is
  attached. That happened five times in an hour while host-side explorers ran. While exploring,
  keep one attached: `wsl -d Ubuntu -u root -- sleep 7200`.
- The next-learn build is about 9 minutes under gVisor, and a cold initdb up to 5. Expect about
  10 minutes from a warm install cache.
