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

## 1. Finding → source (`places.js`, `engine/components/marks.js`)

Which source made this element is asked of the running page, not worked out from how alike two texts
are. The project is copied once more, and in that copy every element the source writes (JSX, Vue,
Svelte, HTML, Angular templates; `engine/graph/elements.mjs`) gets a mark: an attribute whose name is
its number. The copy is built and its pages are opened. The finding's element is found by its place on
the page and has to read the same there; the marks on it say what it was made by:

- the tag itself, when the project writes it; when a library draws it, the place where the library's
  part is used, from the inside out;
- **several places**: elements that read alike on several pages are written in several places: every one
  is listed, nothing applied;
- **not known**, with the reason: a script or a library made it, the page was different when opened
  again, or the copy with marks did not build.

What gives a text its colour is asked the same way: behind every `color:` and every custom property a
number of its own is written that wins and loses with it, so the browser itself says which declaration
counts and which value of a name holds here, whatever Sass, CSS modules or a bundler made of the file.

The copy with marks is only for asking: nothing is measured or delivered with marks in it. Server
templates (ERB, Handlebars, Pug) and `.astro` files get no marks, so their findings are suggestions, and
the report names these files. Read is what the project's people wrote: what git, the build's settings or
a file itself call made by a tool is left out, and so is a file over 512 KB; both are named.

## 2. Fixes, per rule family (`fixers.js`)

A fix is applied by itself only where the check measures the thing it changes, so a wrong edit leaves
the finding there and the proof fails: a colour, a size, a focus outline, the tab order. A name, a
picture's text, a role, the page's language or its main part can be wrong while the finding is gone.
Those are suggestions that say what they rest on, when these fixers wrote them. With an AI such a text is applied
when a second reader, who is not told what was written, comes to the same: [agent/README.md](agent/README.md) says how
for each kind. Else it is a suggestion too, with what that reader said.

| family | rules | applied without an AI when | otherwise a suggestion |
|---|---|---|---|
| accessible name | `axe/button-name`, `link-name`, `input-button-name`, `aria-command-name`, `svg-img-alt`, `role-img-alt` | never | what the source shows: what a click runs, where a link leads, which icon is drawn. No name is written from an icon: a minus removes a row here and lowers a number there |
| form label | `axe/label`, `axe/select-name` | never | a `<label>` with text, attached to nothing, is the last one before the field: `for` + `id` as an edit (`htmlFor` in JSX), if it is this field's. No edit when the markup renders several fields or an id is computed |
| image alt | `axe/image-alt`, `input-image-alt`, `area-alt`, `alt-is-filename`, `alt-is-generic`, `decorative-image-with-title` | never | look at the picture: its file name does not say what it tells the reader |
| contrast | `axe/color-contrast` | the line that gives the element its colour is this project's and has it as a literal (a declaration, CSS-in-JS, the `color`/`style` attribute of the element or of one around it) and the background measured on the live page is one opaque colour: the colour moved to the **nearest passing lightness, hue and saturation kept** (4.5:1, or 3:1 for large text), written in its original notation | translucent text, background images/gradients, the same markup on several backgrounds, a colour a library sets or that is put together, a colour that comes from a named colour of the project |
| target size | `wrkr/target-too-small`, `axe/target-size` | the element has a class rule (or a descendant rule like `.pager a` whose ancestor class is around it in the source) without a size: `min-width/min-height: 24px` (+ `inline-flex` centring for inline elements); else an inline style | the rule already sets a size; bound styles |
| focus visible | `wrkr/focus-not-visible` | an `outline: none/0` rule that applies to the element is found: a `:focus-visible` rule right after it restores a 2px `currentColor` outline (`!important` kept, Svelte `:global()` kept) | no such rule (focus hidden some other way) |
| tab order | `axe/tabindex`, `wrkr/positive-tabindex` | a positive number written there: 0 | a computed value |
| out of the tab order | `ibm/widget_tabbable_exists` | the page was walked with Tab and the arrow keys (`keys.js`), they do not get to it, and Enter on nothing they get to does what it does: `tabindex="-1"` goes, or is 0 where HTML gives no place by itself. Walked again after the repair, and Enter there has to do what a click does | no fault when the keyboard gets to it or to one that does the same; what nobody could see is said; a control that is a `<div>` without a `tabindex` needs more than that, and an AI writes it |
| label and visible text | `axe/label-content-name-mismatch` | never | both texts are shown; which one is right is the author's |
| language | `axe/html-has-lang`, `html-lang-valid` | a `lang` written as `en_US` is written as `en-US` | `lang` from letter statistics (franc) over the page's text, said as such; nothing with too little text or several candidate `<html>` |
| structure | `axe/landmark-one-main`, `heading-order`, `heading-level-skipped`, `page-has-heading-one`, `empty-heading`, `main-heading-misplaced` | never | advice only without a model. With one: it is shown what the page holds and where each part is written, a second reader picks the parts the page is there for, and the repaired page is asked whether its main part holds these and none of the others (`agent/parts.js`). Headings stay advice: the outline and wording are the author's |
| autocomplete | `wrkr/autocomplete-missing` | never | the token from the field's type/name, as an edit in `suggestions.patch` |

Every other rule has no fixer. The report says of each why nothing was done: a question of the checks nobody has answered, a fault no repair is built for, or something above the standard the project aims for.

Edits are minimal: one attribute, one value, one declaration list, one rule. Findings that share a
source tag or CSS rule (one component rendered many times) share one edit. Edits that collide are
not both applied; two contrast edits of one colour are merged only if one colour passes on every
measured background.

## 3. Proof (`prove.js`)

The working tree is copied (dependencies linked, not copied), built (`npm run build` when there is
one), served, and scanned with the same checker and pages each time.

- **Gone**: no finding of that rule on its pages is about the same element any more (matched by
  markup, ignoring the attributes a fix sets), and at least one of its pages was re-checked with
  every check completing, the same honesty rule as the ledger's "not seen again". (Not by fingerprint alone: a
  fix may change what the fingerprint is made of, e.g. the accessible name.)
- **Nothing regressed**: for every (rule, page) checked cleanly both times, findings after ≤ findings
  before − findings claimed gone there. A renamed or shifted finding therefore counts as a
  regression, not as fixed. A page that no longer checks cleanly blocks the claim.
- If the full set regresses, each patch unit is measured alone (`--max-isolation`, default 15); units
  that regress alone are rejected.
- **Nothing else looks different**: every page is captured from two builds of the unchanged project, and
  what differs between those is that page's own noise, pixel by pixel. Anything else that differs
  outside the fixed elements, from one pixel on, makes the fix a suggestion with the pictures beside it
  (`visual/`). A page that changes its height by itself is not judged, and named. An edit that changes
  nothing but colours also changes what else takes the colour: those places are looked up in the browser,
  and do not count when every text there can be read.
- **A look that tells a state still tells it** (`looks.js`): the repaired elements and every control of their pages are compared in both
  builds at rest, under the pointer, with the keyboard on them and pressed, and with and without the attribute or class of their state. Where
  two looks were told apart before and are not now, or only the other way round, a person gets the repair with that said.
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

Real projects: `node fix/bench/real.mjs` (what it does and takes is at its head).
A repair can be right by itself and break something beside it. Where one lets the keyboard get to a control that
it did not get to before, the control is used both ways in a copy, and Enter has to do what the pointer does.
The project's own tests are a gate: they run on the unchanged copy and with the fixes, and a fix that makes one fail that
passed is not delivered. End-to-end tests run all, each time. A command that did not start, one in whose output no test can
be read, and one whose failures cannot be read are named as that, never as passed or as a gate (`fix/suite.js` `outcome`).
Unit tests: `node fix/test.mjs`; with a browser, `node fix/parts.test.mjs` and its neighbours.
