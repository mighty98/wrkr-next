# Checking every explored state: what it finds that page-level scanning cannot

Target: React RealWorld (`rw-react`), built and served by `builder/` from the gVisor sandbox at
`http://127.0.0.1:4101/`. Checker: `engine/check.js` 0.6.1 (unchanged on this branch). Date:
2026-10-23. Other sessions' benchmarks were running on the same 16-core machine (free memory
often under 1 GB), so every time below is a loaded time. A second app, Vue RealWorld, is at the
end ([Second app](#second-app-vue-realworld-rw-vue-12700014102)): a weaker run, for reasons stated there.

## The three scans

| | what is checked | how it is reached | pages / states | fail | review | components |
|---|---|---|---|---|---|---|
| **(a)** as loaded, no data | the 9 routes the explorer reached, as loaded | every request to another origin blocked (what a page scanner sees in our sandbox: no backend) | 9 pages | 25 | 12 | 26 |
| **(b)** as loaded, real backend | `/`, then same-origin links (breadth first), 9 pages | the app's API host `api.realworld.io` is dead (answers 530); its GET requests were answered by `api.realworld.show`, the live public backend of the same RealWorld API. Other methods blocked: nothing was written to it | 9 pages: `/`, `/register`, `/login`, 3 profiles, 3 articles | 46 | 24 | 28 |
| **(c)** every explored state | 81 states on 9 routes | `wrkr scan --explore` (see below) | 81 states | 304 | 87 | 67 |

Counts are findings the checker reported as **fail** or **review** (fingerprints, deduplicated
across pages and states). Every check completed in every page and state of the three final runs
(no check errors), and all 81 states were opened with the world the explorer recorded:
81/81 went idle and reached the exact accessibility structure (signature) the explorer
recorded for them (`pages[].replay` in report.json).

What (b) could not reach: anything signed in (it would need an account on a public service; none
was created), `/editor`, `/settings` and the own-profile route (they need a login), error and
loading states (the live backend answers 200), and pagination (the live backend has 4 articles;
the app pages at 10).

What all three share: the app's theme stylesheet is linked from `//demo.productionready.io/main.css`,
which now answers 404, so rw-react renders without its theme in all three scans (the screenshots
below are unstyled for that reason). Focus-visibility and target-size findings are measurements of
the app as it deploys today, not of the original Conduit theme.

## How (c) runs

```bash
node cli/accessibility.js scan --app-url http://127.0.0.1:4101/ --explore --routes 12
```

1. `engine/state/explore.js` explores the app with synthesized data (no backend). It kept 81
   states on 9 routes (`/`, `/register`, `/login`, `/profile/item-1`, `/article/item-1`, `/editor`,
   `/settings`, `/@item-1`, `/editor/item-1`), the same 81 as engine/state/RESULTS.md. Each state's whole
   world (every response body it was rendered with, the stored login, the override) is now in
   `states.json`: 178 distinct bodies shared by content hash, 460 KB for 81 states.
2. The `explored` provider (`cli/states.js`) opens each state in its own browser context with
   `applyWorld` from `engine/state/render.js`, the same function the explorer rendered it with,
   waits for idle the same way, then for the page's fonts.
3. `engine/check.js` checks every state, 16 at a time in worker threads (one browser each).
   Findings are deduplicated across states by fingerprint (`cli/findings.js`) and each lists the
   states it occurs in (`findings[].states`, `occurrences[]`).

Run time (loaded machine):

| step | time |
|---|---|
| exploration (1379 renders, 168 from cache) | 2826 s |
| checking 81 states, 16 at a time (sum of per-state times: 4277 s) | 1832 s (an earlier run of the same check took 705 s, see below) |
| (a) 9 pages, one at a time | 221 s |
| (b) 9 pages, one at a time | 348 s |

The first end-to-end run (`--explore`, 3535 s wall time) lost 8 of 81 states to `page.goto`
timeouts (16 checks at once while other sessions held the CPU) and had check errors in 21 states
(the checker's own `layers` step: its 120 s budget, or its own 20 s reload). States are now opened up to 3 times when
they don't load or go idle (as the explorer re-renders a timed-out world); the numbers above are
the re-check of the same `states.json` with that change, in which no state needed a second
attempt and no check errored. So the retry is a safeguard this run did not exercise.

Parallel vs one at a time: the 19 states of `/` were checked 16 at a time and one at a time. The
first comparison differed in one state (5 `target-too-small` review items missing in the parallel
run; 4 repeats one at a time always had them). Web fonts load from other hosts and arrived late
under load; waiting for `document.fonts.ready` when a state is opened made the two runs identical
(59 fingerprints, same kinds, same states each).

## Findings per state class (c)

A finding counts for a class if it was reported (fail or review) in at least one state of that
class. "Not in (a)/(b)" = role skeletons (see below) that neither page-level scan reported.

| class | states | findings | fail | review | components | skeletons not in (a)/(b) |
|---|---|---|---|---|---|---|
| signed out (base worlds) | 7 | 47 | 31 | 16 | 36 | 6 |
| signed in (base worlds) | 7 | 61 | 40 | 21 | 43 | 14 |
| error (an endpoint answered 400, 401, …) | 15 | 50 | 35 | 15 | 37 | 5 |
| empty (a list answered `[]`) | 5 | 29 | 15 | 14 | 19 | 4 |
| loading (a request never answered) | 0 | | | | | |
| many items (11 articles, 50 comments) | 6 | 319 | 251 | 68 | 33 | 10 |
| long text (a value repeated 30 times) | 1 | 24 | 19 | 5 | 19 | 5 |
| edge value (null, absent object, empty text, other values the app treats differently) | 40 | 95 | 64 | 31 | 58 | 17 |

- Many items: findings are per element, so 50 comments with an inaccessible delete icon are 50
  findings (one component). Components are the fairer count there. The synthesized lists are
  also imperfect. `vary()` (engine/state/shape.js) makes list elements differ by rewriting the
  first number in every string: that gives `item-1` … `item-50` as usernames, but it also rewrites
  the number inside each image data URL (`%3C` becomes `%1C`, a broken image) and the year of
  each date (`2026` becomes `1`). Every comment's `id` is `true` (the engine typed `comments[].id`
  as a boolean: the app only tests it for truthiness), so the rows share one React key. Why the
  delete icon then shows on all 50 rows was not investigated; with real data it shows on the
  signed-in user's own comments. Fixing `vary()` is a follow-up for engine/state.
- Loading: the explorer rendered a "never responds" variant of every endpoint, but kept none
  (none reached new app code or a new structure). No loading state of rw-react was checked.
- Long text and many items: only 1 and 6 states were kept, for the same reason (see "What real
  data found that exploration did not").

## How findings are compared across scans

Fingerprints contain accessible names, and names come from data ("Lorem ipsum dolor 1" vs
"How to Learn JavaScript Efficiently"), so fingerprints can't be compared across worlds. Neither
can components: the markup shape of `<html>` or React's `#root` contains the whole page. Findings
are compared by **role skeleton**: rule + tag + the role path with accessible names and attribute
values removed (`cli/states-proof.mjs`). That is coarser than a fingerprint: it can only merge
findings, never split them. So "not found by page-level scanning" is a strict claim. Findings
whose skeleton a page scan did report, but on a different element (an exact locator, names
included, that neither page scan reported), are listed separately below as new instances.

(a) found nothing (c) did not. (b) found 2 skeletons (c) did not (next section).

## Found only in explored states (strict: no page-level scan reported the skeleton)

These would occur with real data too. The synthesized values only decide which elements exist,
not the defect.

| # | rule (outcome) | element | state class | the state's `how` (one example) | why page-level scanning misses it |
|---|---|---|---|---|---|
| 1 | `click-not-keyboard-accessible` (fail, 2.1.1), `click-without-role` (fail, 4.1.2) | comment delete icon `<i class="ion-trash-a">` with a click handler, no role, not focusable | signed in: the app shows it on comments whose author is the signed-in user (the base world's one comment is by `item-1`, the stored login's user). In `comments x50` it is on all 50 rows (50 findings, one component): see the note on many items below | `stored login (localStorage jwtToken) holds a value`; every request answered 200 with synthesized data | needs a login and a comment by that user |
| 2 | same two rules (fail) + `target-too-small` (review, 2.5.8) | tag remove icon `<i class="ion-close-round">` in the article editor | signed out and signed in, `/editor/:slug` | `every data request answered 200 with data synthesized from what the app reads; nothing stored` | needs an existing article with tags opened in the editor; the editor route is reached only from an article page |
| 3 | `placeholder-only-label` (fail, 1.3.1/3.3.2) | comment box `<textarea placeholder="Write a comment...">` | signed in | as #1 | the comment form is only rendered signed in |
| 4 | `image-alt` (fail, 1.1.1) | the signed-in user's avatar in the top navigation, `<img>` without `alt` | signed in (44 of the 49 signed-in states) | as #1 | signed-in navigation |
| 5 | `image-alt` (fail) | the comment form's avatar `<img class="comment-author-img">` without `alt` | signed in | as #1 | signed in |
| 6 | `focus-not-visible` (fail, 2.4.7), `target-too-small` (review) | pagination buttons `<button class="page-link">1</button>`, `2` | signed out and signed in, on `/` and profiles (33 states) | `every data request answered 200 …` (the base world has `articlesCount = 11`: the explorer typed the field from the app's own `limit=10` request, one more than the limit) | the live backend has 4 articles, so the app never paginates |
| 7 | `landmark-unique` (review, best practice) | the site navigation `<nav class="navbar">`: once pagination is shown there are two unnamed `navigation` landmarks | as #6 | as #6 | as #6 |
| 8 | `autocomplete-missing` (review, 1.3.5) | settings Email and Your Name fields | signed in, `/settings` | as #1 | `/settings` needs a login |
| 9 | `image-alt` (fail) on `<img>` without `alt` or `src`, `focus-not-visible` (fail) on `Favorite Article ()` | the article and profile pages when their request answers 400: the app renders an empty article or profile instead of an error message | error | `GET api.realworld.io/api/articles/:param answered 400; stored login (localStorage jwtToken) holds a value` | a live backend answers 200; a missing backend (a) fails the request outright, a different code path that renders differently |

Screenshots (red outline = the element; from the evidence collected for each finding):

1. Comment delete icon, clickable `<i>`, not keyboard accessible (signed in, `/article/item-1`):
   ![comment delete icon](docs/states/comment-trash-click-no-role.jpg)
2. Editor tag remove icon (`/editor/item-1`):
   ![tag remove icon](docs/states/editor-tag-remove-click-no-role.jpg)
3. Comment box labelled only by its placeholder (signed in):
   ![comment placeholder](docs/states/comment-placeholder-only.jpg)
4. Avatar in the signed-in navigation with no `alt`:
   ![navigation avatar](docs/states/nav-avatar-no-alt.jpg)
6. Pagination button with no visible focus (`articlesCount = 11`):
   ![pagination](docs/states/pagination-focus.jpg)
8. Settings fields without `autocomplete` (signed in):
   ![settings](docs/states/settings-autocomplete.jpg)
9. Article page when `GET /api/articles/:slug` answers 400: an empty article with a
   `Favorite Article ()` button (no visible focus), next to images with no `alt`:
   ![error state](docs/states/error-favorite-empty.jpg)

### New instances of skeletons page scans did report

The same rule on the same kind of element as a page-level finding, on elements only explored
states render (exact locators no page scan reported, no synthesized text in the locator). They are
new elements to fix, but not a new kind of defect:

- `focus-not-visible` (fail): `Update Settings`, `Post Comment`, `Follow` / `Unfollow`,
  `Or click here to logout.`, the `Your Feed` tab (all signed in). (a)/(b) report the same on `Sign in` and
  `Sign up`.
- `placeholder-only-label` (fail): the settings fields `Email`, `URL of profile picture`,
  `Your Name`, `Short bio about you` (signed in). (a)/(b) report it on the sign-in and register fields.
- `target-too-small` (review): `New Post` and `Settings` in the signed-in navigation, the
  `Global Feed` / `Your Feed` tabs, `Delete Article`.

## Found only in explored states, but caused by synthesized values

Kept apart: each needs a value the RealWorld API does not produce (its spec requires usernames,
titles and authors), or its count comes from repeated synthesized text. They show what the app
renders for such values. They are not evidence of a defect users meet with real data.

| rule (outcome) | element | the value that causes it (state's `how`) |
|---|---|---|
| `link-name` (fail) | profile link `href="/@"` with only an image | `the stored login (localStorage jwtToken) holds username = "" (empty text)` (shot: ![empty username](docs/states/synthetic-empty-username-link.jpg)) |
| `link-name` (fail) | author link `<a href="/profile/"></a>` | `GET …/api/articles/:param answered 200 with article.author.username = "" (empty text)` |
| `image-alt` (fail) | `<img>` with no `src` and no `alt` | `… answered 200 with articles[0].author = null` |
| `empty-heading` (review) | article preview `<h1></h1>` | `… answered 200 with articles[0].title = "" (empty text)` |
| `landmark-one-main` (review) | the page has no `main` (the app renders nothing) | `… answered 200 with articles[0] = null` |
| `same-name-different-target` (review) | links named `item-1` going to `/@item-1` (navigation) and `/profile/item-1` (comment author) | The app does use two routes for one profile, so a signed-in user's own comment would trigger it with real data too. But all 53 findings come from states whose comment authors are rendered as `item-1` (see the note on many items), so the count comes from the synthesized data |

No finding came from the synthesized text itself: the language-of-parts check reported nothing on
"Lorem ipsum" (it isn't among the rules (c) reported).

## What real data found that exploration did not

(b) reported 2 skeletons that no explored state did, both on the tag pills of article previews on
`/` (`<a class="tag-pill">webdev</a>`):

- `reflow-horizontal-scroll` (fail, 1.4.10) at 320 px:
  ![real tags](docs/states/real-data-tag-reflow.jpg)
- `target-too-small` (review).

Real articles carry 4 tags each. Synthesized nested lists have one element. The explorer does render
`articles[0].tagList x11` (one more than the app's `limit=10`), but keeps a state only if it
reaches new app code or a new accessibility structure, and repeated siblings collapse in the
structure signature. A longer tag list changes layout, not code or structure, so that state was not
kept and never checked. The same holds for long text: 1 long-text state was kept. Checking
every variant, or keeping layout variants (long lists, long text) for the checker even when they
add no coverage, would close this gap at the cost of more states.

## Second app: Vue RealWorld (`rw-vue`, 127.0.0.1:4102)

This run is weaker than rw-react's, for reasons in the state engine that this branch reports but
does not fix:

- rw-vue routes with `#/…` links. The explorer queued routes by pathname, so the first run explored
  `/` alone. Fixed on this branch: hash routes are explored, crawled by page scans and keyed as
  routes.
- The explorer typed `GET /api/tags` `tags` as **text** (evidence "marker in text"). Vue's `v-for` over
  a string renders one tag per character, and with no separators the characters read back as the
  marker in `innerText`. So the home page shows one tag link per character of
  "Lorem ipsum dolor 1", and 9 of the 12 explored routes are `#/tag/L`, `#/tag/o`, `#/tag/r`, ….
  Articles, profiles, the editor and settings were never reached within `--routes 12`.

Exploration: 164 states on 12 routes in 1794 s. Checked: the 36 states on `/`, `#/login`,
`#/register` and `#/tag/L`, 16 at a time (the other 8 tag routes hold 128 near-identical states).
This took 1626 s, while other sessions held the machine at 0.2 GB free memory. 34 of 36 states opened (2 hit the
30 s load timeout 3 times; 11 needed a second attempt). Only 20 of 36 reached the structure the
explorer recorded. Re-opened alone afterwards, `#/login` matched in 2 of 2 explorer renders and
2 of 2 replays, so the mismatches came with the loaded parallel run; the cause was not
established. **Only the 20 matched states are counted below.**

| | pages / states | fail | review |
|---|---|---|---|
| (a) the 12 explored routes, no backend | 12 | 22 | 4 |
| (b) as loaded with its own live backend (`api.realworld.show`), `/` then links: `/`, login, register, 4 profiles, 4 articles, `#/tag/ai` | 12 | 142 | 14 |
| (c) matched explored states (signed out 1, signed in 1, error 6, loading 5, edge value 4, long text 3) | 20 | 166 | 454 |

rw-vue did keep loading states (5 matched), unlike rw-react.

Found only in explored states, with real data too:

- `label-content-name-mismatch` (fail, 2.5.3): the signed-in **Your Feed** tab is
  `<a aria-label="my-feed">Your Feed</a>`. Its accessible name doesn't contain its visible label,
  so speech-input users saying "click Your Feed" miss it. The label is hard-coded, so it doesn't
  depend on data. (b) reports the same rule on other links (`global-feed`, `profile`, `article`), so it's a new
  instance of a known kind, on a tab only signed-in users get:
  ![Your Feed](docs/states/vue-your-feed-label-mismatch.jpg)
- `color-contrast` (fail, 1.4.3): the signed-in navigation links `New Post`, `Settings` and the
  `Your Feed` tab (new instances; (b) reports it on the signed-out navigation).

Found only in explored states, depending on synthesized values (kept apart):

- Every finding on the per-character tag links (119 `link-name` fails on a tag that is a single
  space, 450 `label-content-name-mismatch` review items, 23 `focus-not-visible` fails on tag pills
  in the long-text states): they exist because `tags` was typed as text.
  ![character tags](docs/states/vue-synthetic-char-tags.jpg)
- `reflow-horizontal-scroll` (fail) on the signed-in navigation list at 320 px. The list holds
  the synthesized username "Lorem ipsum dolor 1"; a shorter real username may fit.
- `focus-not-visible` on the footer `Thinkster` link and `focus-removed-on-focus` on the brand link,
  only in long-text states (tags repeated 30 times, 599 characters). Not investigated.

## Reproduce

```bash
node cli/accessibility.js scan --app-url http://127.0.0.1:4101/ --explore --routes 12 --out out/states/rw-react-c
```

```bash
node cli/states-proof.mjs pages out/states/rw-react-c/explore/states.json out/states/rw-react-ab --backend api.realworld.io=api.realworld.show
```

```bash
node cli/states-proof.mjs compare out/states/rw-react-ab/a-no-data/report.json out/states/rw-react-ab/b-real-backend/report.json out/states/rw-react-c/report.json out/states/compare.json
```

(`--explored <states.json>` re-checks an earlier exploration without exploring again.)

Regression: `node bench/run.js wrkr` on this branch and on its merge base, run side by side:
identical per defect (a11ybuild-2026 21 found + 8 review, clean page 0 false alarms, holdout-1
10 + 6, holdout-2 5 + 5). The branch changes none of the files the bench loads. Both are lower than
`out/fixtures-v06.log` (22 + 7, 13 + 3, 6 + 4) on this loaded machine, i.e. the checker's
results vary with machine load. That is for the main session.
