# The wrkr CLI

One command checks a site or a UI repo and writes three reports: a self-contained HTML report with
evidence, JSON, and SARIF (for GitHub code scanning). Each run is compared with the previous one
(new / persisting / fixed / regressed). Every run is recorded in a hash-chained ledger.

```bash
node cli/accessibility.js scan https://example.com --pages 10
```

```bash
node cli/accessibility.js scan --repo https://github.com/solidjs/solid-realworld --pages 3
```

After `npm link` (or a global install) the command is just `wrkr`.

Requirements: Node.js 22 or later and a Chromium browser. The wrkr finds one itself (`engine/browser.js`):
the build its Playwright wants, a compatible cached build or the system Chrome/Edge, else it installs
that build once (`npx thewrkr install-browser` does it ahead of time). If none can be had, the command
stops before scanning and says so (exit 2). Install and quickstart: the root README.md.

## Commands

```
wrkr scan <url...> [options]          check a running site (preview deployment, localhost, …)
wrkr scan --repo <git-url|path>       build the repo in the wrkr sandbox, serve it, check it
wrkr map <app-url> [options]          every route rendered signed in with mock data, then scored (wrkr map --help)
wrkr agent <url...> [options]         agent-readiness score and grade (wrkr agent --help, engine/AGENT-READINESS.md)
wrkr ledger verify [--store dir]      re-compute the run ledger's hash chain
wrkr render <report-dir>              rebuild report.html from report.json + evidence/
wrkr fix <repo-dir> [options]         write source fixes, prove them on a rebuilt copy, deliver the proven ones
```

| Option | Meaning |
|---|---|
| `--pages N` | Check up to N pages: the URLs given, then same-origin pages they link to (breadth first, `#fragment` ignored, non-HTML responses skipped). Default: the number of URLs given. |
| `--out DIR` | Where reports go (default `./wrkr-report`): `report.html`, `report.json`, `report.sarif`, `evidence/*.jpg`. |
| `--format LIST` | `html,json,sarif` (default all three). |
| `--viewport WxH` | Viewport in CSS px (default `1280x800`). The checker also tests 320 px reflow and a 375 px phone viewport itself. |
| `--fail-on fail\|review\|none` | Exit 1 when findings of that kind exist (default `fail`). |
| `--new-only` | With `--fail-on`, count only new and regressed findings: lets CI block regressions while old debt is worked down. |
| `--store DIR` | Memory for delta runs (default `<repo>/.wrkr` for a local repo, else `./.wrkr`). Commit it, cache it in CI, or keep it local. |
| `--repo X` | Git URL or local path. Built offline in gVisor by `builder/` (see `builder/MATRIX.md`), served on `127.0.0.1:--port`. A local path is cloned, so its committed `HEAD` is scanned. Needs Docker + runsc (in WSL on Windows). |
| `--port N`, `--name NAME` | Port and sandbox name for `--repo` (the builder caches clone, install and recipe per name). |
| `--explore` | Explore the app's states first (`engine/state/explore.js`: routes × signed in/out × response variants, served from synthesized data), then check every kept state. See [Explored states](#explored-states). |
| `--app-url URL` | With `--explore`: the already-served app to explore, instead of building `--repo`. |
| `--routes N` | With `--explore`: explore up to N routes (default 12). |
| `--explored FILE` | With `--explore`: check the states of an earlier exploration (`states.json`) instead of exploring again. |
| `--best-practice` | Also report axe rules that cite no WCAG criterion (`landmark-one-main`, `heading-order`, …), as needs review. Left out by default: they can never be a WCAG finding. `wrkr fix` always asks for them. |
| `--interactions` | Also check every state a user opens by interacting: dialogs, menus, tabs, disclosures, hover cards, form validation errors, the page a form leads to. On by default with `--explore`; `--no-interactions` turns it off. See [Interaction states](#interaction-states). |
| `--submit-forms` | With interactions: also send forms filled with valid values to the server (otherwise URL scans submit empty forms only, and explored states never send a form post that would load a page from the server). |
| `--max-revealed N` | With interactions: revealed states checked per run (default: no limit). |
| `--reveal-minutes N` | With interactions: time ceiling on revealing one page state, in minutes (default 10; 0: none). Controls it leaves are listed with the reason "time ceiling", and `interactions.ceilings` counts them per state. |
| `--concurrency N` | With `--explore`: states checked in parallel, each in its own worker thread and browser (default: CPU cores; a check only starts while 2 GB of memory is free, or when nothing else is checking). |

Exit codes: `0` ok, `1` findings at or above `--fail-on`, `2` usage, build or scan error.

## What a run does

1. **Pages and states.** Each page is opened in its own browser context (a page that crashes the
   browser costs only that page). States come from a *state provider* (`cli/states.js`): the
   page as loaded, or with `--explore` every state the state engine kept (route × auth × response
   variant reached by injected data). A provider returns `{ id, label, how, open(context) }` per
   state, and every state is checked and deduplicated like a page.
2. **Checks.** `engine/check.js` (axe-core plus the wrkr's browser checks: keyboard traversal and traps,
   focus visibility by pixel diff, focus obscured, reflow, pixel contrast, text spacing, hover
   content, target size, …).
3. **Evidence** for every finding (`cli/collect.js`):
   - screenshot of the element outlined in red with surrounding page,
   - role and accessible name **as Chrome's accessibility tree exposes them** (not recomputed),
   - the role path of its semantic ancestors,
   - outerHTML excerpt (the wrkr's own marker attributes removed),
   - the computed styles the rule measures (contrast: colours, font size and weight; focus:
     outline and box-shadow; reflow: widths and wrapping; …),
   - the measurement detail from the check (e.g. `min 2.31:1, needs 4.5:1`),
   - the WCAG 2.2 criterion text (vendored from W3C's `wcag.json`, `report/wcag.json`) and a
     plain-English *why it fails* and *how to fix*, templated per rule (`report/rules.js`; axe rules
     use axe's own help text plus fix lines). No model is involved.
4. **Fingerprints, dedupe and components** (`cli/findings.js`).
5. **Delta and ledger** (`cli/store.js`).
6. **Reports** (`report/html.js`, `report/sarif.js`, JSON).

## Explored states

```bash
node cli/accessibility.js scan --repo https://github.com/<you>/<app> --explore --routes 10
```

```bash
node cli/accessibility.js scan --app-url http://127.0.0.1:4101/ --explore
```

1. `engine/state/explore.js` explores the served app (no backend needed) and writes
   `<out>/explore/states.json` and a screenshot per kept state. Each kept state records its route
   and its whole *world*: every response body it was rendered with (by content hash, shared
   between states in `bodies`), the stored login, and the override (an error status, or a request
   held open).
2. The `explored` provider (`cli/states.js`) turns every kept state into a state to check:
   - `id`: hash of route + world (stable across runs, part of the page key `/route @id`),
   - `label`: route · signed in/out · variant, and a state class (signed out, signed in, error,
     loading, empty, many items, long text, edge value),
   - `how`, in words: e.g. `GET api.realworld.io/api/articles answered 500; nothing stored (no
     login)`,
   - `open(context)`: applies the world with `applyWorld` from `engine/state/render.js` (the same
     code the explorer rendered with), opens the route, waits for idle the same way, then waits
     for the page to settle: on the accessibility structure the explorer recorded
     (`pages[].replay.sameStructure` in report.json), on one an earlier open of the state settled
     to, or on a stable structure showing most of the explored words and no loading indicator
     (aria-busy, a progress bar, "loading") the explored state did not have: an app whose data
     is new each session. Idle alone can come early: react-admin's demo is idle on "Loading..."
     while its mock service worker starts. A page that settles on none of these is a replay
     mismatch (`replay.mismatch`, `replay.why`): it is opened again, then not checked.
     `replay.rule` names the rule each open settled by; the report counts them under `replays`.
3. Every state is checked with `engine/check.js`, in parallel worker threads (the checker keeps
   per-check deadlines in module state, so each check gets its own thread and browser).
4. Findings are deduplicated across states by fingerprint; each finding lists `states` (ids) and
   `occurrences` (page key, state, details). The report's pages table shows each state's `how`.

Proof on rw-react: [STATES-PROOF.md](STATES-PROOF.md).

## Interaction states

```bash
node cli/accessibility.js scan --app-url http://127.0.0.1:4101/ --explore      # interactions on
node cli/accessibility.js scan https://staging.example.com/ --interactions     # URL scan: ask for it
```

From each page state (the page as loaded; with `--explore`, each route's signed-out and signed-in
base states), `engine/flows/reveal.js` clicks every control (unmarked clickables, a div with a
click handler or a pointer cursor, included), hovers every hover target, chooses every option of
every select, toggles every checkbox and radio, presses the keys a keyboard user would on each
focused control (arrows, Escape, Tab; Enter and Space where they are not already the click),
submits every form empty and then filled, and does the same inside whatever opened, up to 3 steps
deep. The kinds of action take turns, so a page full of one kind does not starve another.
Every action that leads to an accessibility structure not seen before in the run becomes a state
of that page (`cli/interactions.js`). Its recipe goes into `<out>/interactions.json`, it is replayed
with the pointer and checked like any other state, and its label is the interaction path:

    /orders › click "New order" › dialog › submit "Save" empty › validation errors

Findings in it carry that path (`occurrences[].via`). `pages[].replay` says whether the replay
reached the recorded structure (`sameStructure`) and whether the state lasted through the check
(`held`). A state that did not last (a hover card, once a check moves the pointer) gets a second
pass of the checks that leave the pointer, viewport and focus alone (`heldStill`). The report's
`interactions` block (and the HTML "Interaction reach" section) counts controls found, acted on
and revealing a new state, by kind of action, and lists every control not acted on with the
reason (coverage stop after 30 actions of a kind in a row with nothing new, a budget you set, not
under the pointer, not focusable). Results: `engine/flows/RESULTS.md` "Revealed states" and
`engine/flows/RESULTS-reach.md` (the benchmark apps).

## Findings model

**Fingerprint** = rule + WCAG criteria + structural locator + occurrence number.
The locator is the chain of semantic roles (with accessible names) from the page root to the
element, from Chrome's accessibility tree:

```
navigation "Main" > list > listitem > link "Pricing"
```

Roles without semantics (`generic`, `none`, layout tables) are skipped, and CSS classes, ids and the
page URL are not part of it. So restyling, re-nesting `div`s and moving the same header to every page
keep one fingerprint, and a finding in a shared header is reported once with every page it was seen
on. An element without an accessible name is identified by what HTML says it is (an image's `src`,
a link's `href`, a field's `name`), or failing that by the heading of its section:

```
link > image src="/WAI/demos/bad/before/img/nav_news.gif"
list > listitem > generic (under heading "Latest news")
```

Elements that still share rule and locator on one page are told apart by their own text and the
attributes that say what they are (`type`, `name`, `href`, `src`, `placeholder`, `value`), not by
position: fixing one of them, or adding another before them, leaves the others' fingerprints alone.
Only elements identical in all of that are numbered in document order. (Fingerprints are
`wrkr-fp/2`; a registry written with the older position-numbered `wrkr-fp/1` is re-keyed on the
next run.)

**Component** = rule + markup shape (tag tree, `role`/`type` and attribute names, the tag chain
above it; no values, text or classes). Findings that share it are the same markup repeated, usually
one fix in one component, and the report groups them.

**Severity** is the outcome (fail / needs review) and the WCAG conformance level of the criterion
(A, AA, AAA; axe best-practice rules have no criterion). The wrkr does not invent impact scores.

**Review items** are things the wrkr detects but cannot decide (is this alt text meaningful? does the
sentence around a "read more" link explain it?). They are kept apart from failures everywhere: their
own report section, SARIF `kind: "review"` (level `none`, as the SARIF spec requires), and they don't
trip `--fail-on fail`.

## Memory, delta and the ledger

The store (`.wrkr/`) holds:

- `registry.json`: every fingerprint ever seen, its status (`open` / `fixed`), pages and history.
- `ledger.jsonl`: one line per run: run id, date, tool versions (CLI, checker, axe-core), page list,
  counts, a SHA-256 digest of the run's findings (fingerprint + kind, sorted), a digest of the report,
  and the hash of the previous line. Each line's `hash` is SHA-256 over its canonical JSON. Editing,
  reordering or dropping a past run breaks the chain: `wrkr ledger verify` says where.

Delta per fingerprint:

| status | meaning |
|---|---|
| new | never seen in this store |
| persisting | open, and seen again |
| regressed | marked fixed by an earlier run, seen again |
| fixed | open, not seen now, **and** a page it was seen on was checked again with every check completing |
| not re-checked | open, not seen, but none of its pages was checked cleanly this run (not scanned, or a check errored): stays open |

The "fixed" rule means absence is only claimed where it was measured: scanning fewer pages, or a
check timing out, never turns into a false "fixed".

## Reports

- `report.html`: one file, inline CSS/JS/screenshots, works offline. Summary by WCAG criterion and
  by severity, changes since last run, filters (outcome, level, criterion, change, page, text),
  failures then review items grouped by rule and component, evidence per finding, pages checked
  (with any check errors), and the run ledger. It works without JavaScript (filters are an
  enhancement).
- `report.json`: everything in the HTML report, machine-readable (`schema: wrkr-report/1`).
- `report.sarif`: SARIF 2.1.0. Pages are artifact locations relative to the scanned origin
  (`uriBaseId: PAGES`), the role-path locator is a logical location, and the wrkr fingerprint is in
  `partialFingerprints`, so GitHub tracks alerts across runs.

### Screenshots (W3C BAD demo, 5 pages, 4th run)

Summary: counts, findings by WCAG criterion and by severity.

![Report summary](docs/summary.png)

Changes since the last run, with the findings fixed since then.

![Changes since last run](docs/changes.png)

One rule with its criterion text, why it fails, how to fix it, its 5 instances grouped as one
component, and one finding's evidence opened.

![A rule with evidence](docs/evidence.png)

Filters: review items only, Level AA.

![Filters](docs/filters.png)

At 375 px wide.

![Report on a phone](docs/phone.png)

## GitHub Action

`action.yml` (repository root) runs on the customer's runner, free:

```yaml
on: [pull_request]
permissions: { contents: read, security-events: write }
jobs:
  a11y:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: thewrkr/wrkr@v1
        with:
          url: ${{ steps.preview.outputs.url }}   # or: repo: .
          pages: 20
          fail-on: fail
          new-only: true
```

It installs the wrkr and Chromium, restores the store from the Actions cache (falling back to the
default branch's), scans, writes a job summary table, saves the store, uploads `wrkr-report/` as
an artifact and `report.sarif` to code scanning, then applies `fail-on`. `repo:` mode needs Docker
with the gVisor runtime on the runner (self-hosted, or install runsc first).

## Fixing

```bash
node cli/accessibility.js fix ./my-app
```

Builds and scans the working tree (uncommitted changes included), maps each finding to the source
line that renders it, writes fixes for the rule families where a correct fix doesn't depend on what
the content means, applies them to a fresh copy, rebuilds and re-scans, and keeps a fix only when
its finding is gone and no page got a new or extra finding. Output in `./wrkr-fix/`: `fixes.patch`
(proven only), `suggestions.patch` (never applied), `FIXES.md`, `fixes.json`, `evidence/`. Details,
the per-family rules and the proof: [fix/README.md](../fix/README.md).

| Option | Meaning |
|---|---|
| `--build CMD` | Build command (default `npm run build` when `package.json` has one; `--build ""` for none). |
| `--serve DIR` | Directory to serve after the build (default `dist`, `build`, `out`, `_site`, Angular's `dist/*/browser`, else the repository). |
| `--paths LIST` | Comma-separated page paths to start from (default `/`); `--pages N` (default 10) crawls on from there. |
| `--apply` | Also apply the proven fixes to the working tree. |
| `--max-isolation N` | When the whole set regresses, measure at most N patch units alone (default 15). |
| `--keep-work` | Keep the built copies under `<out>/work`. |

GitHub Action, on pull requests (install the app's dependencies first):

```yaml
permissions: { contents: write, pull-requests: write, security-events: write }
steps:
  - uses: actions/checkout@v4
  - run: npm ci
  - uses: thewrkr/wrkr@v1
    with:
      url: ${{ steps.preview.outputs.url }}
      fix: pr            # or: comment
```

`fix: pr` pushes the proven patch to `wrkr/fix-pr-<n>` and opens (or updates) a pull request into
the pull request's branch, with `FIXES.md` as its body; the evidence is the `wrkr-fix` workflow
artifact. Pull requests from forks get a comment instead (the token can't push there). `fix: comment`
posts the proven patch and the suggestions as a comment.

## Proof runs

See [PROOF.md](PROOF.md) for the end-to-end runs on the W3C BAD demo, rw-react and a `--repo`
build, the delta second runs, and the wrkr's scan of its own report.

## Tests

```bash
node cli/test.mjs
node fix/test.mjs
```

Locator stability under class/wrapper churn, document-order numbering, delta classification
(new / persisting / fixed / not re-checked / regressed) and ledger tamper detection.
