# Builder test matrix: RealWorld apps

Each app was cloned, detected, installed (network on), built (network off) and served under gVisor
by `node builder/matrix.mjs`, then loaded in Chromium by `node builder/smoke.mjs`. Raw results are in
`builder/matrix-results/<name>.json` (build) and `<name>.smoke.json` (browser). Run on 2026-10-23,
WSL2 Ubuntu, Docker + runsc, 6 GB RAM.

| repo | framework | bundler | pkg manager | node | install / build time | source maps | serve mode | smoke | notes |
|---|---|---|---|---|---|---|---|---|---|
| [mutoe/vue3-realworld-example-app](https://github.com/mutoe/vue3-realworld-example-app) (rw-vue, 4102) | Vue 3 | Vite (`vite build --sourcemap`) | pnpm 10.33.0 (corepack, `packageManager`) | 24 (engines `>= 20`, newest LTS satisfying) | 125 s / 11 s | yes: 16 `.map` written, 8/9 scripts' maps fetched | static `dist/` | PASS: "Conduit", articles listed, 0 errors | Rebuild hit the recipe cache: 25 s total, no ladder. |
| [realworld-apps/angular-realworld-example-app](https://github.com/realworld-apps/angular-realworld-example-app) (rw-angular, 4103) | Angular | Angular CLI `@angular/build:application` (`ng build --source-map`) | bun (latest, from `bun.lock`) | 24 (engines `>=20.11.1`) | 73 s / 50 s | yes: 25 written, 10/10 fetched | static `dist/angular-conduit/browser` | PASS: articles listed, 0 errors | Needed the `realworld` git submodule (theme CSS, assets): clones now use `--recurse-submodules`. Offline build needed `optimization.fonts: false` (see below). |
| [stefanoslig/angular-ngrx-nx-realworld-example-app](https://github.com/stefanoslig/angular-ngrx-nx-realworld-example-app) (rw-angular-nx, 4104) | Angular + NgRx signals, Nx monorepo | Nx → `@angular-devkit/build-angular:browser-esbuild` (`--sourceMap=true` override) | npm (`npm ci`) | 24 (no constraint) | ≈6.5 min (from log timestamps) / 83 s | yes: 23 in served output (+23 copies in `.nx/cache`), 9/9 fetched | static `dist/apps/conduit` | PASS: shell + "No articles are here... yet" | App project `conduit` found from the root build script (`nx run conduit:build`) and `apps/conduit/project.json`. Console errors are CORS failures from its live Heroku API: browser-side, so the engine's interception covers them. Same font fix as rw-angular, applied to `project.json`. |
| [sveltejs/realworld](https://github.com/sveltejs/realworld) (rw-sveltekit, 4105) | SvelteKit 2 (Svelte 5) | Vite (`vite build --sourcemap`) | pnpm 10.20.0 | 24 (`.nvmrc` pins 20, overridden: see notes) | 21 s / 65 s | yes: 119 written, 18/18 fetched | server: `vite preview` (adapter is `adapter-vercel`) | FAIL on `/` (HTTP 500), as expected. `/login` gives 200 | `/` fails because its server `load` calls the API and the serve sandbox has no egress (`TypeError: fetch failed` in the server log). The upstream `pnpm-lock.yaml` is corrupt (duplicate `devalue@5.8.1` key, `ERR_PNPM_BROKEN_LOCKFILE`), so the install resolves from package.json ranges. That pulls `sanitize-html@2.18.1`, which requires `node >=22.12.0`, and `.npmrc` sets `engine-strict`, so the package manager's engine check moves the build off the `.nvmrc` pin of 20. |
| [solidjs/solid-realworld](https://github.com/solidjs/solid-realworld) (rw-solid, 4106) | Solid | Rollup (`rollup --sourcemap`) | npm | 24 (no constraint) | 28 s / 23 s | yes: 9 written, 3/3 fetched | static `public/` (bundle written next to the hand-written `index.html`) | RENDERS: shell renders, then 1 uncaught error | `Cannot read properties of undefined (reading 'reduce')` follows its backend `api.realworld.io` failing (dead, no CORS). The error is browser-side, so the engine's request interception covers it. |
| [bogdan0083/nuxt3-realworld-app](https://github.com/bogdan0083/nuxt3-realworld-app) (rw-nuxt, 4107) | Nuxt 3 | Nuxt (Vite + Nitro) (`.nuxtrc sourcemap.client=true`) | npm | 24 (no constraint) | 392 s / 57 s | yes: 105 written (client + server), 13/13 client maps fetched | server: `node .output/server/index.mjs` | PASS: page renders, but the SSR feed shows "An error occurred while loading the articles" | Server-side data fails. Without egress Nuxt reports `[nuxt] instance unavailable`. With egress (tested once in a throwaway container) `api.realworld.io` answers 530: that backend is dead. |
| rw-react (4101, from the previous session) | React | Vite | npm | 18 (ladder) | not rebuilt here | yes | static | PASS (re-smoked) | Left running untouched, as asked. It still uses the old bridge-network serve. |

Every app builds and serves. Five render cleanly. rw-solid renders and then throws because its
backend is gone. rw-sveltekit's home page needs server-side data the sandbox deliberately blocks.

## What changed in the builder (all generic)

- **Package managers.** `packageManager` (corepack's own field) wins over the lockfile. A current
  corepack and bun are installed onto a shared `wrkr-tools` volume during install (network on).
  Corepack's cache is on the same volume, so build and serve run the same pinned pnpm/yarn offline
  (`COREPACK_ENABLE_NETWORK=0`). A current corepack is needed because the corepack bundled with
  older Node lines rejects current package signatures, and Node 25+ bundles none. pnpm's store is
  pointed at the cache volume so it doesn't land in the repo.
- **Node version.** Constraints come from `.nvmrc` / `.node-version` (pin), or else
  `engines.node` / `volta.node` (a semver range). These are intersected with the LTS lines
  published at nodejs.org/dist/index.json, from 16 up (16 is the first line whose npm reads v2/v3
  lockfiles), newest first. If the package manager's engine check fails, the Node range it names
  narrows the ladder. A build failure that is a network access (`getaddrinfo EAI_AGAIN host`)
  stops the ladder: another Node line can't fix it, so the builder reports the host. A native-ABI
  mismatch reinstalls on the next line.
- **Lockfiles.** If the package manager rejects the lockfile (corrupt or out of sync), the builder
  installs from package.json ranges. It then restores the tracked lockfile and records
  `lockfile: ignored: …` in the recipe.
- **Monorepos.** Nx projects are read from `project.json` files. The app is the one the root
  `build` script runs (`nx run <proj>:build`), or else `nx.json` `defaultProject` or the only
  application project. The source-map option name comes from that target's executor.
- **Build output is observed, not predicted.** A marker is written before the build, and every file
  the build writes is listed (`find -newer`, skipping `node_modules` and `.git`). The static root
  is the shallowest directory where the build wrote an `index.html`; hidden directories such as
  `.nx/cache` rank last. If no `index.html` was written, it is the deepest directory with an
  `index.html` that contains written files. This handles `dist/`, `dist/<project>/browser`,
  `dist/apps/<app>` and Rollup writing into `public/` without any name tables.
- **Source maps, via each tool's documented switch.** The switch goes to the last command of the
  build script, because that is where `<pm> run build <args>` appends:
  - Vite: `--sourcemap`.
  - Angular CLI: `--source-map`.
  - Nx: an executor-schema override, `--sourceMap=true` for Angular/webpack executors and
    `--sourcemap=true` for Vite.
  - Rollup: `--sourcemap`.
  - webpack: `--devtool source-map`.
  - CRA: `GENERATE_SOURCEMAP=true`.
  - Nuxt: there is no CLI flag, so `sourcemap.client=true` goes in `.nuxtrc`, Nuxt's documented rc
    file.
  - Next: this has only `productionBrowserSourceMaps` in `next.config`, so it is reported as not
    requested.

  `.map` files are counted in the build output, and the smoke test checks that each script's
  `sourceMappingURL` resolves.
- **Offline Angular builds.** Production optimization inlines Google Fonts CSS by downloading it at
  build time. The builder sets the documented `optimization.fonts: false` on Angular build targets
  (`angular.json` or Nx `project.json`). The `<link>` stays in `index.html` and the browser loads
  it at runtime. This is the only config edit made. It is listed in the recipe as `edits`.
- **Server-rendered frameworks** are identified by their package and started by their documented
  production server, with `PORT`/`HOST`:
  - Nuxt and SolidStart: `node .output/server/index.mjs`.
  - Next: `next start`.
  - SvelteKit: `node build` with `adapter-node`, static output with `adapter-static`, and
    otherwise `vite preview`. `vite preview` is SvelteKit's adapter-independent production server,
    used because platform adapters such as Vercel write no runnable server.
- **Network policy for serving.** App containers run on `wrkr-sandbox`, a Docker `--internal`
  network with no route out. A per-app TCP proxy (`tcp-proxy.mjs`, also under runsc) is the only
  container on both that network and the bridge, and it publishes `127.0.0.1:<port>`. So the
  browser reaches the app, and the app reaches nothing. gVisor doesn't use Docker's embedded DNS, so
  each app gets a fixed address derived from its port (`10.213.<port>>8>.<port&255>`).
- **Submodules.** Clones use `--recurse-submodules --shallow-submodules`, and existing clones run
  `git submodule update --init`.
- **Recipe cache** (`/var/lib/wrkr/recipes/<name>.json`). It is keyed by a hash of the lockfiles,
  package.json, Node pins, `nx.json` and `angular.json`, as the build sees them after edits. It
  stores the Node line that worked, the install/build commands, the lockfile status, the static
  root or start command, and the source-map method. On a key match the build runs straight on the
  cached Node line.

## Server-side data (intercepted since state engine v3)

The engine intercepts only browser requests. In these apps, data that is fetched in the Node server
never reaches the browser's network layer:

- **rw-sveltekit: all application data is server-side.**
  - `src/lib/api.js` calls `https://api.realworld.show/api` with Node `fetch`.
  - It is called from the `load` functions in `+page.server.js` / `+layout.server.js`:
    - home: `articles` or `articles/feed`, plus `tags`
    - `article/[slug]`: the article and its comments
    - `profile/@[user]`: the profile, plus the user's or favorited articles
    - `editor/[slug]`: the article
  - It is also called from form `actions`: login, register, settings, editor create/update,
    comment create/delete, favorite, follow, delete article.
  - Auth is the `jwt` cookie, decoded server-side in `hooks.server.js` into `locals.user`.
  - Client-side navigations fetch `__data.json` from the SvelteKit server. The browser sees those
    requests, but their contents come from the server-side API calls.
  - In the sandbox the server has no egress, so these fail (`/` → 500). Routes without server
    fetches, such as `/login`, render.
  - The seam to inject at is the `load` / `actions` return values, or Node `fetch` in the server
    process.
- **rw-nuxt: first-load data is server-side, later navigations are client-side.**
  - The composables in `composables/api/**` use `useLazyAsyncData` → `apiFetch` (`$fetch` to
    `https://api.realworld.io/api`). The calls are articles/feed, tags, article, comments, profile
    and current user.
  - On the first request these run during SSR, and the results are serialized into the Nuxt payload
    (`__NUXT_DATA__`). After hydration, client navigations call the API from the browser.
  - Auth is the `token` and `user` cookies (`useCookie`), read on the server too.
  - In the sandbox the SSR fetch fails ("An error occurred while loading the articles"). With
    egress it still fails, because `api.realworld.io` returns 530.
  - The seams are the Nuxt payload / `useAsyncData` keys, or Nitro's server-side `$fetch`.
- The static apps (vue, angular, angular-nx, solid, react) fetch only from the browser.

Since state engine v3, server-mode apps are served with `engine/state/server-probe.mjs` preloaded
(`NODE_OPTIONS=--import=file:///wrkr/server-probe.mjs`, the file copied to `/var/lib/wrkr/bin`).
Every page request the engine makes carries the world id and render id in headers; the probe handles
the request inside an `AsyncLocalStorage` context and answers every `fetch` the server makes while
handling it from that world, recording what server code reads. The sandbox still has no egress:
nothing leaves the container. Without the headers (a plain browser) the server behaves as before.
Design and limits: `engine/state/server-probe.mjs` and `engine/state/RESULTS-v3.md`.

## Known limits

- Install times are dominated by registry downloads, which are cached per package manager
  (`wrkr-cache-<pm>` volumes).
- Next.js production builds get no source maps without editing `next.config` (not in this matrix).
- `matrix.mjs` builds one repo at a time. The tools volume isn't locked against concurrent first
  installs of the same package manager.
- The previous-session `wrkr-serve-rw-react` container still uses the old bridge-network serve
  (egress allowed). Rebuilding it with `matrix.mjs rw-react` moves it onto the sandbox network.
