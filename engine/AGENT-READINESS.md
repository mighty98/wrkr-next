# Agent readiness (`wrkr agent`)

Can an AI agent find this app, read it, and operate **every screen**, including
signed-in screens? One command gives a 0–100 score with an A+–F grade. Every
point traces back to a check and its evidence. Code: `engine/agent/`. CLI:
`cli/agent.js`. Tests: `node --test engine/agent/hygiene.test.mjs
engine/agent/interfaces.test.mjs` (pure HTTP on local servers, no browser; the
MCP registry is mocked) and `node --test engine/agent/agent.test.mjs` (its
two end-to-end tests open Chromium, so take the heavy lock).

```
wrkr agent https://example.com/                      # the front door + the pages given
wrkr agent --explored out/explore/states.json        # every explored state (mocked worlds, signed in too)
wrkr agent --app-url http://127.0.0.1:5173/ --explore
wrkr agent --statemap out/sm/states.json             # statemap states (map with WRKR_AGENT=1)
  --report .wrkr/accessibility   cite the WCAG scan's findings for each state
  --tasks tasks.json      drive states toward goals, judged by what changed
  --min-score 70          CI gate (exit 1 below it)
  --json                  print the result as JSON (it is always written to <out>/agent-readiness.json)
  --generate-files DIR    drafts of llms.txt, robots-ai.txt and mcp.json from what the run learned
  --ard                   also write <out>/ard.md and ard.json: what an agent can and cannot do, with fixes
  --no-registry           skip the MCP registry lookup (the one request off the site)
```

### Signed-in screens, state by state

With `--statemap` or `--explored`, every reached state is scored on its own,
signed-in states included. The text report has a `who` column (signed in or
signed out) on every state row, and its header counts both. The JSON has
`signedIn` on every state.

The statemap must be mapped with `WRKR_AGENT=1`. Then
`engine/statemap/map.mjs` keeps each state's agent facts in
`out/<dir>/states.json`, and records the WebMCP tools the pages register. It
reads main's current output as it is:

- ids `000` (signed in), `000o` (the same route signed out), and `000p` (a
  sign-in provider's page, labelled as such);
- `at` as a path under the app, a hash address, or a whole URL;
- `partial: true` from a run cut short: the report says so and scores the
  states that were reached;
- a state the map could not render has no facts. It is listed as "not scored",
  with the map's own error ("stuck: …"). It does not count as zero.

The API calls a statemap recorded for each state (`recipe.bodies`, signed-in
calls included) feed the `openapi` and `api-hygiene` checks.

`wrkr scan` and its reports do not change. Agent readiness is a separate
subcommand that writes its own file.

## How it differs from Ora (ora.ai)

| | Ora | wrkr agent |
|---|---|---|
| Where it looks | the domain's front door; docs pages sampled | the front door **and every reached state**: routes × signed in/out × data variants, from `engine/state` or `engine/statemap` |
| Signed-in screens | never ("does not yet send requests with a token") | yes, with no real sign-in: worlds and sessions are mocked |
| UI operability | 5 bonus `ax-*` checks, domain-only | 6 weighted checks per state (60 of 100 points), linked to the WCAG engine's findings |
| Determinism | LLM journeys, 5 runs before a rate | site and state checks are deterministic; tasks have a deterministic `script` backend; LLM backends are optional |
| Evidence | per check | per check and per state: the controls, excerpts, matched rules, WCAG fingerprints |
| Where it runs | SaaS; localhost only through a tunnel | your machine or CI; localhost directly; Apache-2.0 |

## The score

- **Site part: 40 points.** The HTTP checks below, each weighted. A check that
  does not apply (`na`) gives its weight to the others. For example, OAuth does
  not apply when no state showed a sign-in form. `info` checks are reported but
  never scored.
- **States part: 60 points.** The mean of the per-state scores. Each state's
  score is the weighted mean of its six checks.
- If nothing was rendered, the site part is the whole score. If the site checks
  were skipped, the states part is.
- **Caps** limit the total and say why:
  - 59: AI agents hit a bot wall.
  - 59: the page is an empty shell without JavaScript.
  - 69: some state has hidden text addressed to AI agents.
- **Grades** use Ora's bands so the two read alike: A+ ≥95, A ≥86, B ≥70, C ≥48,
  D ≥28, F below 28.
- **Next:** fixes ranked by the points each would win back.

Weights (`engine/agent/site.js`, `engine/agent/operability.js`):

- **Site (40 points; each weight is its points when every check applies):**
  bot-wall 5, content-no-js 5, robots-ai 4, llms-txt 3, mcp 3, api-hygiene 3,
  sitemap 2, oauth 2, openapi 2, mcp-hygiene 2, redirects 2, graphql 2,
  structured-data 1, markdown 1, webmcp 1, mcp-discovery 1, dev-portal 1.
  agent-files, agent-docs (auth.md, pricing.md) and payments weigh 0 (info
  only).
- **Re-balance (2026-12-08).** Three checks were added: redirects, api-hygiene
  and mcp-hygiene. The old weights summed to 48; they now sum to 40, so a
  weight reads as points. To make room, the access checks gave up a little
  (bot-wall and content-no-js 8 to 6, robots-ai 6 to 4), and webmcp went from
  3 to 1: few browsers run WebMCP yet, and the per-state checks already cover
  the controls it would expose. The site part is still 40 points in total.
- **Re-balance (2026-12-09).** Three more checks: graphql 2, mcp-discovery 1
  and dev-portal 1. To keep the sum at 40, bot-wall and content-no-js went
  from 6 to 5 (both still cap the total at 59 when they fail), mcp from 4 to 3
  (its discovery half moved to mcp-discovery), and structured-data from 2 to 1.
  graphql and mcp-discovery are `na` when the site has no GraphQL endpoint or
  no MCP server, and dev-portal when it has no API and no developer page. A
  site without those loses nothing: their weight goes to the other checks.
- **State:** named 25, native 20, labels 15, unique 15, meaningful 10,
  injection 10, structure 5. (meaningful was added after real agents failed on
  names that say nothing; named and labels gave it 5 each.)
  Without an AI nobody judges names, and an app with bad ones then scores higher
  than with one. So the score carries what is not in it (score.js judgedOf), and
  two scores counted differently are not set against each other (compared).

These weights are a first choice, stated openly. They are not yet fitted to
agent outcomes (see "Not yet").

### Per-state checks and the WCAG rules they share

Each state check names the wrkr WCAG rules that report the same defect. Pass
`--report <scan dir>`, from a scan of the same states, and the check's evidence
cites those findings by fingerprint. Agent readiness therefore never re-derives
or duplicates a WCAG finding. Without `--report`, the check stands on its own
facts.

| Check | What it measures (from Chromium's accessibility tree) | WCAG rules cited |
|---|---|---|
| named | share of visible controls that have an accessible name | axe button-name, link-name, input-button-name, aria-command-name, aria-input-field-name, aria-toggle-field-name, select-name, summary-name; wrkr link-name-not-text |
| unique | share of named controls an agent can tell apart. Same role, name and row/section context but a different target counts as ambiguous | wrkr same-name-different-target, field-labels-not-unique; axe identical-links-same-purpose |
| native | native controls score 1, an ARIA role on a generic element ½, a clickable element with no role 0 (agents cannot see it) | wrkr click-without-role, click-not-keyboard-accessible, custom-control-ignores-keys |
| labels | share of fields with a programmatic label; a placeholder alone does not count | axe label, aria-input-field-name, select-name, label-title-only; wrkr placeholder-only-label, control-has-several-labels |
| injection | hidden text addressed to AI agents in alt, aria-label, title, aria-description or visually hidden text ("ignore previous instructions", "note to AI agents", chat-template tokens, …). Visible text counts as content, not injection |: |
| structure | main landmark, headings, title, and open dialogs that are named and modal | axe landmark-one-main, page-has-heading-one, document-title, aria-dialog-name; wrkr main-heading-misplaced |
| meaningful | share of controls whose name says what they do or open, as an AI judges it (`WRKR_JUDGE`, question control-name in engine/decide), in any language. Without an AI it is not judged: it has no score, its weight goes to the other checks, and the report says how many names were left. Found by real agents: 5 of 23 failed runs (engine/agent/TASKS-RESULTS.md) | wrkr link-name-not-text |

### Agent tasks (optional)

`--tasks file.json` drives a state toward a goal through its action space: the
controls in the accessibility tree, addressed by role and name. The run is
judged by **what changed on the page** (address, title, text lines, controls
added or removed) against the task's `expect` (`text`, `gone`, `url`,
`control`, `changed`).

Verdicts:

- **satisfied**: every expectation holds afterwards.
- **unsatisfied**: some expectation fails.
- **blocked**: the agent could not tell controls apart.
- **not_gradable**: the task states no expectation.
- **not_run**: the task was skipped (no key, backend not installed, or a live site without `--allow-live`).

Backends:

- `script` (default, no model): runs the task's own steps and finds each control
  by its accessible name. If a step written in plain words cannot be done by
  name, an agent cannot do it either, and that is the finding.
- `jev`: Jev (TypeSafe System One) through `jev-dom` (Apache-2.0). It is not on
  npm: `npm i github:eralabs-ai/jev-dom#e211e2a`. Key: `TYPESAFE_API_KEY`.
- `claude`: a bare tool loop over the same control table. Key:
  `ANTHROPIC_API_KEY` (BYOK). Model: `WRKR_AGENT_MODEL`.

Safety rules:

- Tasks never type into password fields.
- Tasks act only on mocked states or local addresses unless `--allow-live` is
  given.
- When Jev asks before a consequential step, the answer is yes only on a mocked
  state.

```json
{ "tasks": [ { "id": "add-milk", "goal": "add milk to the list", "state": "/",
  "steps": [ { "type": { "field": "New item", "text": "Milk" } }, { "click": "Add item" } ],
  "expect": { "text": "Milk", "control": { "role": "checkbox", "name": "Toggle Milk" } } } ] }
```

## Every Ora check family, mapped

Ora's catalog (ora.ai/api/checks, ora.ai/methodology) has about 119–127 checks
in four layers. It was researched on 2026-12-05 in `out/research/ora-ai.md` in
the dev-hasfacts worktree. The tables below map it by family, using Ora's IDs
where they are public.

- **have**: we check it.
- **better**: we check it more deeply, or on more of the app.
- **not yet**: not built.

### Discovery (Ora: 20 points, 16 checks)

| Ora | wrkr | Status |
|---|---|---|
| robots policy for AI search / user agents | `robots-ai`: 12 named agents, RFC 9309 matching (longest match, Allow wins ties, `*` and `$`). User and search agents are scored; training crawlers are only reported | **better** (a site can block training without losing points; the evidence names the rule) |
| AGENTS.md, ARD/AI catalogs, A2A agent card | `agent-files` (info): /AGENTS.md, agent-card.json, agent.json, ai-plugin.json | have (reported, not scored) |
| MCP registry listings, server card, AI catalog | `mcp-discovery`: where the card is, what it says, and whether the official MCP registry lists the server. A card at a SEP-2127 location counts in full: an AI Catalog entry at /.well-known/ai-catalog.json with type application/mcp-server-card+json (linked or embedded), or `<endpoint>/server-card`. A card only at a legacy spot such as /.well-known/mcp.json counts half. The card should have a reverse-DNS name, a version, a description, and remotes with type and url. The registry is searched with `GET /v0.1/servers?search=`, by the card's name and by the site's reversed domain. A match is the same name, a name in the site's namespace, or a remote on the same host. The registry lookup is the one request off the site. It is skipped for local sites, with `--no-registry`, or with `WRKR_MCP_REGISTRY=off` (`=URL` uses another registry). A registry that does not answer leaves that part unscored. Not scored when there is no MCP server | have |
| SDK packages, brand search rank |: | not yet (off-site marketing checks; out of scope for a self-hosted run) |
| sitemap | `sitemap`: robots `Sitemap:` lines and /sitemap.xml, as urlset or sitemapindex | have |
| metadata, JSON-LD, org schema | `structured-data`: JSON-LD blocks parse; types (Organization, WebSite, Product, …); title and meta description; Open Graph | have |
| Link headers (RFC 8288), well-known search, Content Signals, Web Bot Auth, DNS-AID, agent-skills | `emerging-discovery` (info): the homepage `Link:` response header's rels; an OpenSearch `<link rel=search>` or `/.well-known/search`; a `Content-Signal:` line in robots.txt or a `content-usage` header; the Web Bot Auth key directory (`/.well-known/http-message-signatures-directory`); an `_agent.<host>` DNS TXT record; `/.well-known/agent-skills.json` | have (detected and reported, not scored: adoption is near-zero) |

### Access (Ora: 30 points, 41 checks)

| Ora | wrkr | Status |
|---|---|---|
| `content-no-js` | `content-no-js`: the text in the served HTML against the **rendered** text of the same page (a ratio), with the empty-shell cap | **better** (compares with what the browser actually rendered) |
| `<main>` position | `content-no-js` evidence (where `<main>` sits in the served HTML) and the per-state `structure` check | have |
| bot detection / WAF | `bot-wall`: the homepage fetched as an AI agent, as a browser and as wrkr. Detects Cloudflare, Imperva, DataDome, PerimeterX, Akamai, CAPTCHAs and 403/503 shells; cap 59 | have |
| redirect hygiene | `redirects`: the start page's chain (two hops or fewer), http to https in one hop (https sites), the other trailing-slash spelling of reached pages settles in one hop with no loop, and pages advertised in llms.txt or the sitemap do not end at a sign-in page or a 401/403. Temporary redirects are named in the evidence | have |
| llms.txt exists / format / links, llms-full.txt | `llms-txt`: title, summary, links, 5 links fetched live; llms-full.txt reported | have |
| markdown negotiation | `markdown`: `Accept: text/markdown`, `<link rel="alternate" type="text/markdown">`, or a `.md` twin | have |
| `docs-auth-gate` (login-gated content counts as a failure) | not a failure here: signed-in states are reached with mocks and scored | **better** (Ora stops at the login) |
| auth.md, pricing.md | `agent-docs` (info): /auth.md, /pricing.md, their /.well-known spellings, and llms.txt links to them | have, as information only (see "Not yet") |
| developer portal | `dev-portal`: a docs, developers or API page linked from the homepage, found by path (/developers, /docs, /api, …), by a docs. or developers. subdomain, or by link text such as "API" or "Developers". A page found only by probing /developers, /developer, /docs or /api gets half credit, since agents cannot discover it from the site. The app's fallback page (the same HTML as the homepage) does not count as a portal. Then a machine-readable spec: the OpenAPI document or GraphQL schema the other checks found, or an OpenAPI file the portal links. Not scored when no API was seen and there is no developer page | have |
| OpenAPI | `openapi`: api-catalog (RFC 9727), service-desc link, common paths. Scored only when the app was seen calling its own API | have |
| REST hygiene | `api-hygiene`: GETs the API addresses the app was seen calling (signed-in states included) and the spec's GET paths, plus one address that cannot exist. Scores rate-limit headers (RateLimit, X-RateLimit-*, Retry-After, live or documented), the error model (problem+json, or JSON errors that share their keys; an HTML page for an unknown API path fails), pagination (Link rel=next, X-Total-Count or cursor keys live; else paging parameters on documented list operations), and Idempotency-Key on documented POST/PATCH. A part with nothing to read is left out | **better** (it probes the API the signed-in app really calls) |

### Usability (Ora: 40 points, 56 checks)

| Ora | wrkr | Status |
|---|---|---|
| ~25 auth checks (OAuth, PKCE, auth.md, Personal Agent Protocol) | `oauth`: RFC 8414 / OIDC discovery, PKCE S256, dynamic client registration, protected-resource metadata. Scored only when some state showed a sign-in form. auth.md is in `agent-docs` (info) | have (the core and auth.md); PAP not yet |
| ~20 MCP checks (discovery, tool descriptions, schemas, naming, errors) | `mcp`: server card at /.well-known, in the AI Catalog (/.well-known/ai-catalog.json), or `<link rel=mcp>`, then the real initialize + tools/list handshake on the advertised endpoint. Scores descriptions, object input schemas, and clear, unique names. A server that asks for a token first is not marked down for tools it cannot list | have |
| MCP error model, MCP auth | `mcp-hygiene`: on the advertised endpoint, a call to a tool that does not exist, an unknown method, and a body that is not JSON must get JSON-RPC errors (-32602 or isError, -32601, -32700). A server that answers 401 must send WWW-Authenticate naming protected-resource metadata (RFC 9728) that names an authorization server. An open server's auth is not scored | have |
| 10 WebMCP checks | `webmcp`: tools registered through `navigator.modelContext` (an init-script shim records them in every state) and declarative `<form toolname>`. Scores descriptions, schemas and names. Runs **per state**, so tools that appear only after sign-in count | **better** (covers signed-in states) |
| GraphQL hygiene | `graphql` (REST is `api-hygiene` above): the endpoint is one the app was seen calling, one named in the homepage's code, or one at /graphql, /api/graphql, /graphql/v1, /v1/graphql, /query or /gql. It is probed with a read-only `{ __typename }` POST, and an HTML fallback page does not count as GraphQL. Scores three things. The schema: introspection is open, or SDL is published at /schema.graphql or a similar path; a private endpoint with neither is not marked down. Errors: an unknown field gets errors[].message with locations or extensions.code, not an HTML page. Leaks: no stack traces, server paths or database errors in answers, and no secret-looking fields (passwordHash, …) open to introspection without a token. Field suggestions that reveal the schema while introspection is off are reported. Not scored when there is no endpoint | have |
| MCP Apps UI, CLI, sandbox |: | not yet |
| `ax-accessible-names` | `named` per state, with WCAG findings cited | **better** (every state, weight 30, not a bonus) |
| `ax-native-controls` | `native` per state: clickables with a listener but no role, and ARIA roles on divs | **better** |
| `ax-form-labeling` | `labels` per state; placeholder-only fields flagged | **better** |
| `ax-tree-injection-safe` | `injection` per state: attributes and visually hidden text; cap 69 | **better** (every state, signed in included) |
| `ax-document-structure` | `structure` per state, dialogs included | **better** |
|: | `unique`: can an agent tell "Delete" in row 3 from "Delete" in row 4? | **new** |

### Payments (Ora: 10 points, 6 checks)

| Ora | wrkr | Status |
|---|---|---|
| x402, ACP, UCP, MPP, agent wallet checkout | `payments` (info): /.well-known/x402 (or a 402 answer), acp.json, ucp, mpp | have, as information only by design (no points) |

### Journeys (real agents)

| Ora | wrkr | Status |
|---|---|---|
| LLM harnesses on live sites; verdicts satisfied / partial / unsatisfied / not_gradable; a `blocked` flag | `--tasks`: script, Jev and Claude backends on **mocked** states (signed in included), judged by what changed on the page; verdicts satisfied / unsatisfied / blocked / not_gradable / not_run | have; **better** on determinism and depth; fewer harnesses |
| 4 levels of help, repeats, sets of up to 200 runs |: | not yet |
| `answered_from_memory` flag | n/a (our agents operate the page; they do not answer in prose) |: |

### Surfaces

| Ora | wrkr | Status |
|---|---|---|
| `ax audit --json --min-score` | `wrkr agent --json --min-score` | have |
| `ax generate-files` (drafts of llms.txt, ard.json) | `wrkr agent --generate-files DIR`: llms.txt (reached pages; signed-in pages in their own section; MCP, OpenAPI, OAuth and auth.md links), robots-ai.txt (a section letting user and search agents in, training left to the owner, the Sitemap line), mcp.json (a server card: the server's own tools, else WebMCP tools seen, else one candidate tool per form seen; password fields never become inputs) | have (the ARD is `--ard`, below) |
| ARD (agent readiness summary) | `wrkr agent --ard`: a draft in <out>/ard.md and ard.json, built only from the run's results. It lists what an agent can do (each passing check as a capability, the screens fully operable by name, the MCP tools) and what it cannot do yet (failing site and state checks, with the screens and the fix). It also gives the agent task verdicts, the fixes ranked by points, and the checks that did not apply | have (draft) |
| MCP server, badges, leaderboard |: | not yet |
| `webmcp-audit` on localhost | the `webmcp` check, on any state, localhost included | have |

## Not yet (honest list)

- **Weights are not fitted to agent outcomes.** The next step is a small study:
  run `--tasks` with the Jev and Claude backends on states before and after
  wrkr's fixes, check by check, and set the weights from task success.
- **Ora checks we lack:** the Personal Agent Protocol, SDK packages and brand
  search rank, MCP Apps UI, and repeated journey sets.
- **MCP discovery conventions are young.** The server card follows SEP-2127,
  MCP Server Cards (status Final, created 2026-01-21;
  https://modelcontextprotocol.io/seps/2127-mcp-server-cards). Its wire format
  lives in modelcontextprotocol/experimental-ext-server-card. That repo's
  docs/discovery.md gives /.well-known/ai-catalog.json, the media type
  application/mcp-server-card+json, and `<streamable-http-url>/server-card`.
  The registry is the official one (https://registry.modelcontextprotocol.io,
  `GET /v0.1/servers`, reads need no auth; modelcontextprotocol/registry,
  docs/reference/api). IETF drafts propose other places (/.well-known/mcp-server,
  /.well-known/mcp.json, DNS TXT). We read /.well-known/mcp.json and similar
  paths as legacy cards, for half credit. Checked on 2026-12-09.
- **GraphQL is probed with POSTs.** They are read-only queries (`{ __typename }`,
  an introspection query, one unknown field), sent only to the site's own
  endpoints.
- **auth.md and pricing.md are information, not points.** Both are young
  conventions that few sites use. Scoring them now would mostly move scores for
  files agents do not read yet. We report them, and the llms.txt draft links
  them when present. We will weigh them once agents use them.
- **API hygiene sees the API from outside.** It sends no token, so a signed-in
  API usually answers 401. Then pagination comes from the OpenAPI document, or
  is not scored. It never sends a write, so idempotency is read from the
  documentation only.
- **Redirects are checked over plain HTTP.** A redirect made by the page's
  scripts (a client router sending you to /login) shows in the per-state view,
  not in the `redirects` check.
- **React-style click handlers are missed.** The `native` check counts the
  click listeners Chromium reports on each element. Frameworks that delegate
  every click to the root (React) hide those elements from it. The WCAG scan's
  probe (`wrkr/click-without-role`) confirms them by clicking; cite it with
  `--report`.
- **Statemap states carry facts only, not tasks.** Tasks need a state that can
  be reopened (`--explored` or URLs).
