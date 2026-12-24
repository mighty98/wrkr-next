# wrkr fix

Detect → fix → prove → hand back. `wrkr fix <repo>` builds and scans the repository's working tree,
writes source fixes for the findings whose repair its own checks can measure, applies
them to a fresh copy, rebuilds and re-scans it, and delivers **only the fixes that measured as
working**. Everything that needs a person is a suggestion, never applied.

```bash
node cli/accessibility.js fix ./my-app                      # writes .wrkr/fix/
git apply .wrkr/fix/fixes.patch                    # after reviewing it
node cli/accessibility.js fix ./my-app --apply              # or let the wrkr apply the proven ones
```

## What it writes

| file | contents |
|---|---|
| `fixes.patch` | proven fixes only, `git apply` format; paths are relative to the git repository's top level, so run `git apply` there (from a subdirectory git silently skips paths outside it) |
| `suggestions.patch` | concrete edits that need review (an autocomplete token, a label to connect, words a model wrote); never applied |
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

- one best candidate: **mapped** (file, line, column). It is the closest match, not a place that was
  followed: a fix applied there counts only when the finding's own element measures as fixed;
- several candidates scoring the same: **ambiguous**, every candidate listed, nothing applied;
- nothing that agrees: **unmapped**, with the reason (e.g. the element comes from a library
  component or is created by script).

## 2. Fixes, per rule family (`fixers.js`)

A fix is applied by itself only where the check measures the thing it changes, so a wrong edit leaves
the finding there and the proof fails: a colour, a size, a focus outline, the tab order. A name, a
picture's text, a role, the page's language or its main part can be wrong while the finding is gone.
Those are suggestions that say what they rest on, whoever wrote them (these fixers or a model).

| family | rules | applied by itself when | otherwise a suggestion |
|---|---|---|---|
| accessible name | `axe/button-name`, `link-name`, `input-button-name`, `aria-command-name`, `svg-img-alt`, `role-img-alt` | never | what the source shows: what a click runs, where a link leads, which icon is drawn. No name is written from an icon: a minus removes a row here and lowers a number there |
| form label | `axe/label`, `axe/select-name` | never | a `<label>` with text, attached to nothing, is the last one before the field: `for` + `id` as an edit (`htmlFor` in JSX), if it is this field's. No edit when the markup renders several fields or an id is computed |
| image alt | `axe/image-alt`, `input-image-alt`, `area-alt`, `alt-is-filename`, `alt-is-generic`, `decorative-image-with-title` | never | look at the picture: its file name does not say what it tells the reader |
| contrast | `axe/color-contrast` | the colour is written once where it applies (the element's `color`/`style` attribute, one CSS rule targeting it, one CSS-in-JS template such as `styled.p`…`` with the colour as a literal, or one custom-property token) and the background measured on the live page is one opaque colour: the colour moved to the **nearest passing lightness, hue and saturation kept** (4.5:1, or 3:1 for large text, +0.1 margin), written in its original notation | translucent text, background images/gradients, the same markup on several backgrounds, the colour written in several places, a token whose new value would move past or onto a sibling token of its scale (`--brand` darker than `--brand-hover`) |
| target size | `wrkr/target-too-small`, `axe/target-size` | the element has a class rule (or a descendant rule like `.pager a` whose ancestor class is around it in the source) without a size: `min-width/min-height: 24px` (+ `inline-flex` centring for inline elements); else an inline style | the rule already sets a size; bound styles |
| focus visible | `wrkr/focus-not-visible` | an `outline: none/0` rule that applies to the element is found: a `:focus-visible` rule right after it restores a 2px `currentColor` outline (`!important` kept, Svelte `:global()` kept) | no such rule (focus hidden some other way) |
| tab order | `axe/tabindex`, `wrkr/positive-tabindex` | a positive number written there: 0 | a computed value |
| out of the tab order | `ibm/widget_tabbable_exists` | never | remove `tabindex="-1"`, unless the widget moves focus itself |
| label and visible text | `axe/label-content-name-mismatch` | never | both texts are shown; which one is right is the author's |
| language | `axe/html-has-lang`, `html-lang-valid` | a `lang` written as `en_US` is written as `en-US` | `lang` from letter statistics (franc) over the page's text, said as such; nothing with too little text or several candidate `<html>` |
| structure | `axe/landmark-one-main`, `heading-order`, `heading-level-skipped`, `page-has-heading-one`, `empty-heading`, `main-heading-misplaced` | never | the one container called `main` or `content`, said to rest only on that; the outline and wording are the author's |
| autocomplete | `wrkr/autocomplete-missing` | never | the token from the field's type/name, as an edit in `suggestions.patch` |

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
