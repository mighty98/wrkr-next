# wrkr CLI: proof runs (2026-10-23)

Reproduce with `bash cli/proof.sh` (outputs in `out/proof/`, git-ignored). Machine: Windows 11,
Chromium from Playwright, wrkr 0.0.1, checker 0.6.1, axe-core 4.14.0, viewport 1280×800. Other
wrkr sessions were running on the same machine, so timings are loaded timings.

## 1. W3C BAD inaccessible demo (5 pages, offline mirror)

`bench/independent/w3c-bad/site`, served on 127.0.0.1:4180: home, news, tickets, survey, template.

```bash
node cli/accessibility.js scan http://127.0.0.1:4180/WAI/demos/bad/before/{home,news,tickets,survey,template}.html --store out/proof/bad-store
```

Run 1: 5/5 pages, every check completed on every page (no check errors), 21–37 s per page.

| | count |
|---|---|
| finding instances on the 5 pages | 314 |
| findings after dedupe by fingerprint | **182** (110 fail, 72 review) |
| findings seen on more than one page (shared template) | 36 |
| components (same markup repeated, grouped) | 32 groups of 2+ instances; 77 distinct components |
| findings with an element screenshot | 180 (the 2 without are `<html>`-level: lang, landmark) |
| reports | `report.html` 3.9 MB (self-contained, 180 inline screenshots), `report.json` 0.33 MB, `report.sarif` 0.25 MB (182 results, 15 rules) |

By criterion (fail / review): 1.1.1 46/0 · 1.3.1 2/50 · 1.4.3 17/7 · 1.4.4 0/6 · 1.4.10 5/5 ·
2.4.4 7/2 · 2.5.8 10/0 · 3.1.1 1/0 · 3.2.2 5/0 · 4.1.2 24/0 · best practice 0/2.

### Delta, every status

The "fixed" copy (`out/proof/bad-fixed`, made by `proof.sh`) changes only home.html: `lang="en"`,
alt text on its four nav images, plus a new icon-only close button (a new defect).

| run | pages | new | regressed | persisting | fixed | not re-checked | what it shows |
|---|---|---|---|---|---|---|---|
| 1 original | 5 | (first run) | | | | | baseline: 182 findings |
| 2 original again | 5 | 0 | 0 | 182 | 0 | 0 | fingerprints are stable: nothing churns between identical runs |
| 3 home fixed | 5 | 8 | 0 | 182 | 0 | 0 | see below |
| 4 original again | 5 | 0 | 0 | 182 | 8 | 0 | the 8 are fixed (their page was re-checked cleanly) |
| 5 home fixed again | 5 | 0 | 8 | 182 | 0 | 0 | the same 8 come back as **regressed** |
| 6 home only | 1 | 0 | 0 | 66 | 8 | 116 | findings on unscanned pages stay open as **not re-checked**, never "fixed" |

Run 3 has 0 fixed and that is correct: the home-page fixes target the shared nav and `<html>`,
which are still broken on the other four pages, so those findings (one fingerprint across pages)
persist. The 8 new ones are real:
- `axe/button-name`, `axe/image-alt` and `wrkr/target-too-small` (review) on the injected close button;
- 4 × `wrkr/same-name-different-target` (review): once the nav images had names, the "News" and
  "Survey" links exist twice with different targets (`javascript:` URLs vs real ones);
- 1 × `wrkr/text-resize-clipped` (review) that the added button shifted into a clipped position.

`wrkr ledger verify --store out/proof/bad-store`: `ledger intact: 6 runs`. Tampering (editing a
past run's counts, dropping a run) is detected: `node cli/test.mjs`.

## 2. rw-react (RealWorld React app, built by builder/, 127.0.0.1:4101)

```bash
node cli/accessibility.js scan http://127.0.0.1:4101/ --pages 3 --store out/proof/rw-react-store
```

The crawl reached `/`, `/register`, `/login` (same-origin links from `/`). All checks completed on
all three. 16 findings (9 fail, 7 review); run 2: 0 new, 16 persisting.

| outcome | rule | element (locator) | pages |
|---|---|---|---|
| fail A | wrkr/click-not-keyboard-accessible, wrkr/click-without-role | `generic` (React's `#root`, see note) | all 3 |
| fail A | wrkr/placeholder-only-label | `main > form > group > textbox "Email"` / `"Password"` / `"Your Name"` | /register, /login |
| fail A | axe/html-has-lang | `<html>` | all 3 |
| fail AA | wrkr/focus-not-visible | `main > form > button "Sign in"`, `"Sign up"`, `main > list > listitem > button "Global Feed"` | one each |
| review AA | wrkr/autocomplete-missing | textbox "Your Name", "Email" | |
| review AA | wrkr/target-too-small | nav links Home / Sign in / Sign up (one finding each across 3 pages), form buttons | |

The app unmounts its whole tree during the check (its API is dead and errors out), so on `/` the
flagged elements are detached by the time evidence is collected. The CLI records each finding's
DOM path when the checker makes it, reopens the page in a fresh context, and collects evidence
from the element at the same place (same tag). The report says so per finding ("fresh load").
Without this, the `/` nav links had no accessibility node and failed to dedupe with the other
pages (19 findings instead of 16).

Note: the `#root` finding is most likely a checker false positive. React delegates every event to
the root container, so the listener check sees it as clickable. Passed to the main session (shared
notes, `cli-report.md`).

## 3. `--repo`: build and scan a repository

```bash
node cli/accessibility.js scan --repo https://github.com/solidjs/solid-realworld --name wrkr-cli-solid --port 4191 --pages 3
```

Fresh name, so a fresh clone: detect (solid, rollup, npm), install on Node 24 (network on), build
with the network off (gVisor), serve static `public/` on 127.0.0.1:4191, scan. 514 s on the loaded
machine (build 355 s). Second run: recipe cache hit, 106 s, 0 new / 5 persisting. Findings: fail
`axe/html-has-lang`; review `target-too-small` × 3 (nav links), `landmark-one-main`. Only `/` was
crawled: the app routes by `#fragment`, and the crawler treats fragments as the same page (state
exploration will reach those routes).

One earlier attempt exited after 44 s, before the build finished. Its output was swallowed by
my log filter (`grep` treated it as binary), so the cause was not captured. The two runs after it
succeeded.

## 4. The report checks itself

The BAD run-4 report (182 findings, 3.9 MB) and the rw-react run-2 report, served over HTTP and
scanned with wrkr:

| report scanned | before fixes | after fixes |
|---|---|---|
| BAD home-page report (66 findings, first version) | 142 findings: 24 focus-not-visible, 66 reflow failures (long URLs), 5 duplicate landmark names, 47 reflow review items | (superseded by the 5-page report) |
| BAD 5-page report, run 4 | 1 fail: reflow (filter fieldset `min-width: min-content` with long page URLs in a select) | **0 findings** |
| rw-react report, run 2 | | **0 findings**, every check completed |

Fixes made because of the self-scan: `overflow-wrap: anywhere` everywhere and `min-width: 0` on
the filter fieldset (reflow at 320 px); rule blocks and component groups are no longer `section`
landmarks (duplicate landmark names); wide tables sit in focusable, named scroll containers;
inline screenshots no longer use `loading=lazy`; page URLs per finding became text rather than
links (fewer tab stops).

**Remaining, not proven:** on the 5-page report the checker's keyboard and phone-keyboard steps hit
their 120 s budget (300+ focusable elements; every focusable gets a full-page screenshot before and
after focus), so focus visibility, focus obscured and traps were only partly checked there. Those
steps completed on the rw-react report, with 0 findings. Checking by hand on the big report
(Tab to a link, a `summary`, the filter select), the 3 px `:focus-visible` outline appears. The
first self-scan's 24 focus-not-visible flags did not reproduce this way, so they look like checker
false positives on a very tall page (passed to the main session).

## 5. Unit tests

`node cli/test.mjs`: locator stability under class and wrapper churn, unnamed-element locators,
document-order numbering, merging the same rule twice on one element, delta classification
(new / persisting / fixed / not re-checked / regressed), and ledger tamper detection (an edited
entry and a dropped entry).
