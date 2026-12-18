# wrkr fix

Detect → fix → prove → hand back. `wrkr fix <repo>` builds and scans the repository's working tree,
writes source fixes for the findings it can fix without knowing what the content means, applies
them to a fresh copy, rebuilds and re-scans it, and delivers **only the fixes that measured as
working**. Everything that needs a person is a suggestion, never applied.

```bash
node cli/accessibility.js fix ./my-app                      # writes ./wrkr-fix/
git apply wrkr-fix/fixes.patch                     # after reviewing it
node cli/accessibility.js fix ./my-app --apply              # or let the wrkr apply the proven ones
```

In the GitHub Action, `fix: pr` opens a pull request with the proven fixes against the pull
request's branch, and `fix: comment` posts them as a comment (see [cli/README.md](../cli/README.md#fixing)).

## What it writes

| file | contents |
|---|---|
| `fixes.patch` | proven fixes only, `git apply` format; paths are relative to the git repository's top level, so run `git apply` there (from a subdirectory git silently skips paths outside it) |
| `suggestions.patch` | concrete edits that need review (an autocomplete token, a draft name); never applied |
| `FIXES.md` | the pull-request body: per fix the finding, source line, change, why this value, before/after evidence; suggestions; fixes left out and why |
| `fixes.json` | everything above, machine-readable (`schema: wrkr-fix/1`) |
| `evidence/` | screenshot of each element before and after |
| `reports/before`, `reports/confirm-N` | the full scan reports the proof compared |

## 1. Finding → source (`source.js`)

The scanner records each element's markup as Chrome rendered it. The wrkr reads every opening tag in
the repository's templates (HTML, JSX/TSX, Vue SFC `<template>`, Svelte, Angular `*.component.html`)
with its attributes, telling static values from bound ones (`{expr}`, `:x`, `v-bind:x`, `[x]`,
`[attr.x]`, `bind:x`, interpolated strings), and scores each against the rendered element: tag,
attribute names and static values (asset names compared without bundler hashes, names compared
case-insensitively, framework-added attributes like `data-v-*` and `_ngcontent-*` ignored), and the
text at the start of the element. Static attributes in source that the element lacks count against.

- one best candidate: **mapped** (file, line, column);
- several candidates scoring the same: **ambiguous**, every candidate listed, nothing applied;
- nothing that agrees: **unmapped**, with the reason (e.g. the element comes from a library
  component or is created by script).

## 2. Fixes, per rule family (`fixers.js`)

| family | rules | applied automatically when | otherwise a suggestion |
|---|---|---|---|
| accessible name | `axe/button-name`, `link-name`, `input-button-name`, `aria-command-name`, `svg-img-alt`, `role-img-alt` | the element's own `title`, or an icon whose meaning is the same everywhere (search, close, menu, delete, edit, settings, add, download, previous/next, …) read from an icon class (`fa-*`, `bi-*`, …), icon component (`<XMarkIcon/>`), ligature (`<mat-icon>close</mat-icon>`), sprite (`#icon-menu`) or icon image file: `aria-label` | icons with more than one meaning (heart, star), no icon, or ambiguous source: a draft from the icon or link target, marked "check the wording" |
| form label | `axe/label`, `axe/select-name` | a `<label>` with text written just before the field, attached to nothing: `for` + `id` (`htmlFor` in JSX; an existing static id is reused; a new id is unique in the repo) | no unattached label nearby; the markup renders several fields (a fixed id would be duplicated: use a per-instance id); bound ids; placeholder/title-only labels |
| image alt | `axe/image-alt` | the file name says it is layout (spacer, border, divider, background, shim, …): `alt=""` | every other image: **alt text is never invented**; `input-image-alt`, `area-alt`, `alt-is-filename`, `alt-is-generic`, `decorative-image-with-title` |
| contrast | `axe/color-contrast` | the colour is written once where it applies (the element's `color`/`style` attribute, one CSS rule targeting it, one CSS-in-JS template such as `styled.p`…`` with the colour as a literal, or one custom-property token) and the background measured on the live page is one opaque colour: the colour moved to the **nearest passing lightness, hue and saturation kept** (4.5:1, or 3:1 for large text, +0.1 margin), written in its original notation | translucent text, background images/gradients, the same markup on several backgrounds, the colour written in several places, a token whose new value would move past or onto a sibling token of its scale (`--brand` darker than `--brand-hover`) |
| target size | `wrkr/target-too-small`, `axe/target-size` | the element has a class rule (or a descendant rule like `.pager a` whose ancestor class is around it in the source) without a size: `min-width/min-height: 24px` (+ `inline-flex` centring for inline elements); else an inline style | the rule already sets a size; bound styles |
| focus visible | `wrkr/focus-not-visible` | an `outline: none/0` rule that applies to the element is found: a `:focus-visible` rule right after it restores a 2px `currentColor` outline (`!important` kept, Svelte `:global()` kept) | no such rule (focus hidden some other way) |
| language | `axe/html-has-lang`, `html-lang-valid` | the served `<html>` is found and the page text (≥200 characters) is identified by franc: `lang`; a `lang` written as `en_US` is normalised | too little text, several candidate `<html>` |
| structure | `axe/landmark-one-main` | exactly one container named `main`/`content`/`main-content` by id or class: `role="main"` | several or none; `heading-order`, `heading-level-skipped`, `page-has-heading-one`, `empty-heading`, `main-heading-misplaced` are always suggestions (the outline and wording are the author's) |
| autocomplete | `wrkr/autocomplete-missing` | never (whether the field is about the user is a judgement) | the token from the field's type/name, as an edit in `suggestions.patch` |

Every other rule: no fixer, reported as such.

Edits are minimal: one attribute, one value, one declaration list, one rule. Findings that share a
source tag or CSS rule (one component rendered many times) share one edit. Edits that collide are
not both applied; two contrast edits of one colour are merged only if one colour passes on every
measured background.

## 3. Proof (`prove.js`)

The working tree is copied (dependencies linked, not copied), built (`npm run build` when there is
one), served, and scanned with the same checker and pages each time.

- **Gone**: no finding of that rule on its pages is about the same element any more (matched by
  markup, ignoring the attributes a fix sets), and at least one of its pages was re-checked with
  every check completing, the same honesty rule as the ledger's "fixed". (Not by fingerprint alone: a
  fix may change what the fingerprint is made of, e.g. the accessible name.)
- **Nothing regressed**: for every (rule, page) checked cleanly both times, findings after ≤ findings
  before − findings claimed gone there. A renamed or shifted finding therefore counts as a
  regression, not as fixed. A page that no longer checks cleanly blocks the claim.
- If the full set regresses, each patch unit is measured alone (`--max-isolation`, default 15); units
  that regress alone are rejected.
- The delivered set is then measured **as delivered**; units whose finding is still there are dropped
  and the rest measured again (up to 3 rounds). If units that passed alone regress together, nothing
  is claimed.

Coverage of the proof is what was measured: the pages scanned (`--paths`, `--pages`), in the
initial state, at the scanner's viewports. With `--explored states.json` (an exploration of the
app, `engine/state/explore.js`), every kept state is measured too: signed in and response variants.
Each one opens in its world on the rebuilt copy: the same mocked answers, stored
login and session, with the app's own API moved to the copy's host. A finding that exists only
in a state is fixed and proven in that state. Flows are not part of a fix run yet. The fixture
test is `node fix/states.test.mjs` (a finding that exists only signed in; browser).

Benchmark: [bench/fix/RESULTS.md](../bench/fix/RESULTS.md) (in-sample fixtures, `node bench/fix/run.mjs`). Real repositories: [RESULTS-real.md](RESULTS-real.md) (`node bench/fix/real.mjs`). "Proven" does not include the repository's own tests: run them before merging (snapshot tests of CSS-in-JS class names change with any style fix).
Unit tests: `node fix/test.mjs`.
