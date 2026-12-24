# State engine v4: real open-source apps (choice)

The v3 engine was only run on RealWorld clones: small apps that share one API.
v4 runs it on five well-known, actively maintained open-source web apps. This
file records the choice, made before any of them were built or explored.

## Criteria

1. **Licence**: OSI-approved.
2. **Maintained**: commits in the last month (checked 2026-10-26 on a shallow clone).
3. **A UI that calls an API**: the engine synthesizes what the UI reads from
   its requests, so a static site with no data requests teaches nothing.
4. **Buildable offline by builder/**: a JS frontend with a lockfile, built by a
   bundler builder/ knows (Vite, webpack, Angular CLI, Nuxt, SvelteKit).
   Its install may use the network; its build may not.
5. **Size**: larger and messier than RealWorld, but buildable in the 6 GB WSL VM.
6. **Spread**: different frameworks, data protocols and auth schemes, so that
   different engine assumptions get tested.

## Chosen

| app | category | licence | UI | framework, build | data | session |
|---|---|---|---|---|---|---|
| [go-vikunja/vikunja](https://github.com/go-vikunja/vikunja) `frontend/` | project management (tasks, kanban) | AGPL-3.0 | Vue 3 SPA | Vite 8, pnpm 11 | REST `/api/v1` | JWT in localStorage |
| [saleor/saleor-dashboard](https://github.com/saleor/saleor-dashboard) | e-commerce admin | BSD-3-Clause | React 18 SPA | Vite 7, pnpm 11 (8 GB build heap) | **GraphQL** (one URL, many operations) | JWT in localStorage |
| [pocketbase/pocketbase](https://github.com/pocketbase/pocketbase) `ui/` | backend / CMS admin (collections, records) | MIT | Svelte SPA | Vite 8, npm | REST `/api/...` on the same origin | auth store in localStorage |
| [sysadminsmedia/homebox](https://github.com/sysadminsmedia/homebox) `frontend/` | self-hosted inventory dashboard | AGPL-3.0 | Nuxt 4, `ssr: false` | `nuxt generate` (static), pnpm 10 | REST `/api/v1` | token in a cookie / localStorage |
| [jellyfin/jellyfin-web](https://github.com/jellyfin/jellyfin-web) | self-hosted media server dashboard | GPL-2.0 | React + legacy JS | webpack 5, npm (`build:production`) | REST, server address chosen at runtime | credentials in localStorage |

What each is expected to stress:

- **Vikunja**: a big Vue app (projects, tasks, kanban, settings) with nested
  routes and a router guard on the stored token.
- **Saleor Dashboard**: every request is `POST /graphql/`. The engine's endpoint
  id is method + host + path, so every GraphQL operation is one "endpoint"
  with one body: a known break of an engine assumption.
- **PocketBase UI**: same-origin API (the engine must tell data requests from
  assets on the same origin), Svelte, a small router.
- **Homebox**: Nuxt as a static SPA (`nuxt generate`): a server framework that
  ends up with no server.
- **Jellyfin Web**: an older, very large, partly non-module codebase whose API
  base URL comes from a server picked at runtime (stored), not from config.

## Considered and not chosen

- Uptime Kuma, The Lounge, Rocket.Chat, Mattermost, Element: their data comes
  over WebSockets (socket.io, Matrix sync); the engine answers fetch/XHR only.
  Noted as an open limit rather than five apps that would all fail on it.
- Directus (BSL 1.1), Kirby: not OSI-licensed.
- Plane, Homarr, Payload, Umami, Linkwarden: Next.js; builder/ gets no
  production source maps from Next without editing `next.config`.
- Memos: Connect RPC with binary protobuf bodies, not JSON.
- Immich `web/`: depends on a workspace package built at the repository root
  (`open-api/typescript-sdk`); builder/ builds one project directory.
- Ghost Admin, Strapi admin, Grafana: very large monorepos whose admin build
  needs the whole server workspace.
- A design-system/Storybook site: builds offline, but has no data requests, so
  it tests nothing in the engine beyond the RealWorld runs.

## How they are built

`node builder/build.js <git-url> <name> --port <p> [--dir <subdir>] [--script <name>]`
(builder/realapps.mjs lists all five). `--dir` and `--script` are inputs, not
detection: the UI's directory and the production build script are taken from
each project's own README / contributing docs.
