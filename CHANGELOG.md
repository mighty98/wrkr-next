# Changelog

All notable changes to the wrkr are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## 1.0.2 (2026-12-23)

A safety fix. If you use `wrkr verify`, please update.

`wrkr verify` presses the buttons of your app on two versions. In 1.0.1 and earlier, when an app on your computer talked
to a server elsewhere (a hosted API, perhaps production), those presses could change real data there. We found it
ourselves and know of nobody it happened to.

- Requests that do more than read no longer leave your computer when the app under test runs on it. They are held, and
  the report lists them. This covers web requests, beacons and sockets. GraphQL queries still pass; mutations do not.
- What the app reads elsewhere is fetched once and given to both versions, so data that changes meanwhile is not
  reported as a difference.
- Two things to know. A sign-in you configured is still sent. And an app that you point `--url` at on another computer is
  not guarded: verify then works on that app as it is.

## 1.0.1 (2026-12-20)

Fixes from installing 1.0.0 from npm and running every command on a small app with planted bugs.

- `wrkr verify` no longer crashes: its drivers were left out of the package.
- `wrkr fix` no longer crashes, with a coding agent or with a key.
- `wrkr review` uses your `ANTHROPIC_API_KEY` when Claude Code is installed but signed in only
  through that key (it used to pick Claude Code and stop with "not signed in").
- `wrkr fix 2` and `wrkr explain 2` mean the second finding in the list you were just shown, and
  the short ids the lists print are accepted everywhere (CLI and MCP).
- `wrkr verify` leaves wrkr's own output (`.wrkr/`, `wrkr-report/`) out of the change it tests,
  says each difference once, and records what its AI judge cost on a key.
- Without the worlds runtime (not in the npm package yet), verify says so and compares screens.
- Accessibility findings from IBM Equal Access carry IBM's own title, explanation and help link,
  and are no longer credited to axe-core; 13 checks of our own that showed a bare rule id now
  explain what is wrong and how to fix it.
- Publishing now fails if a file the commands load is missing from the package.

## 1.0.0 (2026-12-19)

The first open-source release of the wrkr, under Apache-2.0, with its first feature: accessibility.
Everything below runs on your own machine or CI; the fix agent uses your own model key (BYOK).

- The product is the wrkr (https://thewrkr.com); accessibility and agent readiness are its
  features. The npm package is `thewrkr`, the command `wrkr`, the source github.com/thewrkr/wrkr
  and the Action `thewrkr/wrkr@v1`. Earlier names stay installed as other names for the same
  command: `wrkr` (the accessibility feature's first name) and `thewrkr` (the product's name for a
  day before this release). `wrkr a11y <command>` is the same as `wrkr <command>`. Settings keep
  their `WRKR_*` names.

### Map every state of an app

- `wrkr map <app-url>`: reads the routes from the app's own shipped bundles and renders every one
  signed in, answering the app's API calls with data built from what its code reads. No backend,
  test account or real sign-in. Says which routes render cleanly, which only broken and which not at
  all, with a screenshot and a rebuild recipe per state.
- What the mapper learns about an app is cached (`.statemap-cache/`), so a second run of the same
  build is much faster; `--relearn` starts over.
- Landing on each route is bounded and its outcomes cached; lists are built with the values the code
  looks for in them; hash-routed apps, list paging and phone-width retries are handled; errors that
  name what they need ("missing an id", "is not iterable") are repaired from the code.
- `wrkr scan --app-url <url> --explore`: checks every explored state (signed in and out, response
  variants), and with interactions on by default, the dialogs, menus, tabs and form errors a user
  opens from them.

### Agent readiness

- `wrkr agent`: a 0-100 score with an A+ to F grade for whether AI agents can find, read and operate
  an app. Site checks (robots rules for AI agents, llms.txt, sitemap, structured data, markdown, MCP
  server card and handshake, MCP error model and auth, OpenAPI, REST hygiene, OAuth discovery,
  WebMCP) and per-state checks of every mapped screen (named, unique, meaningful and native controls,
  labels, structure, hidden prompt injection), linked to the WCAG findings they share.
- `--statemap` / `--explored` score every reached state, signed-in screens included;
  `--generate-files` drafts llms.txt, a robots.txt section for AI agents and an MCP server card;
  `--min-score` gates CI.
- Agent tasks: real agents (scripted or Claude) doing tasks on mocked apps, graded by what the page
  and the app's API calls show. Results on 9 apps: `engine/agent/TASKS-RESULTS.md`.

### Accessibility checks

- WCAG 2.2 checks in a real browser: axe-core plus Tab traversal, keyboard traps, focus visibility by
  pixel diff, contrast on rendered pixels, reflow at 320 px, text spacing and resize, hover content,
  target size by hit-testing, animated GIFs, language of parts, and more.
- A precision gate: a rule may report "fail" only with measured precision at axe-core's level on
  evidence we did not write; everything else is "review". See `docs/HEURISTICS.md` and
  `docs/BENCHMARKS.md`.
- Every finding carries its evidence (screenshot, accessibility-tree role and name, measured values,
  criterion text, how to fix it). Reports in HTML (self-contained), JSON and SARIF; delta runs
  (new, regressed, fixed, persisting) with `--new-only` for CI; a hash-chained run ledger.
- Optional personas and flows (`--flows`: keyboard-only, 400% zoom, Orca screen reader with `--sr`)
  and repository builds in a gVisor sandbox (`--repo`).

### Fixes

- `wrkr fix <repo-dir>`: rule-based fixers, applied to a fresh copy, rebuilt and re-scanned; a fix
  is kept only if its finding is gone and no page got a new finding.
- The fix agent (`--agent`): Claude (OpenAI as backup) writes fixes for what the rule-based fixers
  leave, through the same proof plus the repository's tests and a screenshot diff. Fix memory turns
  each proven fix into a template reused with no model call; a model ladder, prompt caching and the
  Batch API (`--batch`) keep the cost down; `--max-cost` caps the spend.

### Self-host and Cloud

- The scan API and web viewer (`api/`, `web/`) self-host: `docs/SELF-HOST.md`.
- Pricing for the wrkr Cloud, the hosted service, is in `fix/agent/pricing.js`.

### Install

- The engine finds a browser itself: the exact Playwright build, a compatible cached build or the
  system Chrome/Edge, else it installs that build once (`WRKR_BROWSER_INSTALL`).
- An installed copy reads only `WRKR_*` settings from a project's `.env`, never its API keys; a BYOK
  key comes from the shell.

## 0.7.0-beta.1

Pre-release (not published): the WCAG checker with the precision gate, reports, delta runs and the
run ledger.
