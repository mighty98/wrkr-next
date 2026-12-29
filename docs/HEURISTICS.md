# Heuristics register

This page covers the accessibility checks, `wrkr verify`, what is hidden from an AI, and `wrkr fix`. It is not
complete: code review and security have word lists and chosen numbers of their own that are not written down here yet. An
earlier version of this page said that every heuristic in the code was listed. That was wrong.

The wrkr's rule: a **fail** must rest on a specification (WCAG success criterion, ACT rule, HTML or
ECMAScript spec, W3C accname) or on a direct measurement in a real browser. Anything that rests on
keywords, name patterns or chosen numbers is a **heuristic**: it may only nominate **review**
candidates, until a measured method (decision layer, observation) replaces it or real-site precision
justifies it. That rule is about the accessibility checks. Run-time budgets (timeouts, iteration caps)
are listed separately: they bound cost, they don't decide outcomes.

Measured precision comes from the real-website study (bench/realsites) and the independent
benchmarks (bench/independent); "not measured yet" means exactly that. The `bench/` harness and its
data live in the project's development repository and are not shipped in this package; the `bench/`
paths referenced below name where each method lives there.

## Checker heuristics (engine/)

| ID | Where | What | Produces | Measured precision | Replacement |
|---|---|---|---|---|---|
| H1 | dom-checks `link-purpose-unclear` | List of vague link texts ("click here", "read more", ...) | review | not measured yet | Decision layer question "is this link's purpose clear from its text and sentence?" (ACT 5effbb / aizyf1 labelled cases) |
| H2 | dom-checks `alt-is-filename`, `alt-is-generic` | Regex for file names; list of generic words | review | not measured yet | Decision layer "is this alt text descriptive?" (ACT qt1vmo-style cases), plus a vision model for image content |
| H3 | dom-checks `page-title-not-descriptive` | List of generic titles | review | not measured yet | Decision layer "is this title descriptive of the page?" (ACT c4a8a4 cases) |
| H4 | dom-checks `instructions-rely-on-senses` | Regex of colour / shape / position words | review | not measured yet | Decision layer question on the instruction text |
| H5 | dom-checks `autocomplete-missing` | Label word patterns to nominate personal-data fields | review | not measured yet | Decision layer "does this field ask for the user's own information, and which kind?" |
| H6 | render-checks `languageOfParts` | franc thresholds: winner margin 0.9, declared language below 0.75 | page-level fail (3.1.1), parts review | not measured yet | Calibrate the thresholds on labelled pages; for parts, decision layer |
| H7 | dom-checks `main-heading-misplaced` | More than half the text before the h1 | review | not measured yet | Remove, or decision layer on page structure |
| H8 | render-checks `layerFocus` | "A layer = newly shown, exposed (not aria-hidden/inert) floating (fixed/absolute) element containing focusables, or a newly shown dialog/menu/listbox"; passes when the next Tab reaches it | fail (2.4.3), gated by policy | v0.6.1: 0/15 (old definition, which counted hidden and pre-existing layers) | Measure on real sites; this is a definition we chose, not WCAG's |
| H9 | dom-checks `table-without-headers` | Chrome's data-vs-layout table classification (itself a heuristic inside Chrome) | fail only when exposed as data table | not measured yet | It is what assistive technology is told, which is what users get; keep, but layout tables stay review |
| ~~H10~~ | render-checks `contrastOnPixels` | (v0.7: removed. The halo rule read the text-shadow style; v0.7 measures per character as ACT afw4f7 defines it: shadow pixels are background pixels, and the best-case contrast counts them.) | – | – | done |
| H12 | render-checks `fieldBoundary` | "Tight wrapper" = an ancestor holding no other focusable except buttons/labels and no text outside them; a button whose box touches the field (gap <= 1 px, sub-pixel rounding) makes a search bar -> review | fail / review, gated by policy | v0.6.1 (old rule): 2/11 | Measure on real sites |
| H13 | render-checks `pointerOnlyControls` | Effects compared by shared tokens (any shared navigation URL, shown/hidden element or state attribute = same function); one click point per element (own box first, then its own content) | fail (2.1.1 / 4.1.2), gated by policy | not measured yet (rule rewritten in v0.7) | Measure; lenient matching can only hide failures, not invent them |
| H11 | dom-checks `target-too-small` `uaSized` | Size-related property list compared with a blank document | review when browser-sized | not measured yet | Keep (it applies the WCAG exception's wording); measure |

## Precision gate (engine/policy.json)

Measured precision, not the rule's author, decides whether a rule may say **fail**. The table is
generated from data by `node bench/realsites/policy.js` and applied at the end of `check()`: a fail
from a rule the table doesn't allow is reported as **review**, and keeps its raw verdict in the
finding's `claim` field (so a later study can measure the rule again).

- **Threshold**: the lower end of axe-core's 95% CI for its stratified real-site precision
  (bench/realsites/stats.json `totals.axe.ci[0]` = **0.541**, 50 pages, PROTOCOL.md "Statistics"). It
  is the lowest precision consistent with what axe achieves on the same pages; any other number would
  be a choice.
- **Measured rules** (at least one judged TP or FP on real sites): may fail iff the lower Wilson 95%
  bound of TP / (TP + FP) is at least the threshold. The wrkr's `axe/*` rules are measured by the axe
  sample (same axe-core version, same snapshots). A rule whose judged findings are all "can't tell"
  counts as not measured.
- **Rules with no real-site measurement**: review until measured, except a rule whose fail is a
  direct spec measurement already validated on the W3C ACT suite: it implements at least one ACT
  rule (declared mapping, bench/act/mappings.js), detects at least one failed case of that rule, and
  reports no fail on any passed or inapplicable ACT case sharing one of its success criteria
  (page-level count, the stricter one), measured on the verdicts before this gate (`claims` in
  bench/out/act-accessibility.json).
- **Certain basis** (since 2026-12-09, [bench/realsites/certain.js](../bench/realsites/certain.js)): a
  rule whose fail claim is a direct measurement of the condition of a W3C failure technique (or of a
  normative HTML/ARIA requirement), with no threshold or style heuristic in the fail branch, may fail
  while no pooled evidence holds a false alarm against it. The rule itself reports review for every
  case short of certain. Seven rules, each listed there with the condition it measures: F55 focus
  removed on focus; two link rules, a generic or symbol-only link name with no programmatically
  determined context at all (no other word in its whole landmark or section, its header cells or
  aria-describedby: F63/F84/F89, the contexts of H77-H81 and ARIA1); two alt rules, alt exactly a file
  name or a placeholder word (F30/F39); F16 an endless `<marquee>` that nothing stops; an `<li>` with a
  list marker outside any list. Fixture `bench/fixtures/wrkr-detection-3` holds each
  fail and its review near misses; `node bench/realsites/certain-check.mjs` lists every fail claim
  they make on the replayed real-site pages, for judging. A false alarm anywhere withdraws the rule
  (`node bench/realsites/policy-certain.mjs` or `policy.js --pooled`).
- A rule the table doesn't list (a new rule) is review.

With the v0.6.1 measurements (bench/realsites/RESULTS.md) and the ACT run of v0.6.3, 23 rules may
fail:

| Basis | Rules |
|---|---|
| Real sites, Wilson lower bound >= 0.541 | `wrkr/animated-gif-no-pause` (15/15, 80%), `axe/html-has-lang`, `axe/label-content-name-mismatch`, `axe/link-in-text-block`, `axe/link-name` (5/5 each, 57%) |
| ACT exception (no real-site fail to measure) | `axe/area-alt`, `aria-command-name`, `aria-input-field-name`, `aria-required-children`, `aria-required-parent`, `autocomplete-valid`, `avoid-inline-spacing`, `document-title`, `input-image-alt`, `meta-refresh`, `meta-viewport`, `nested-interactive`, `object-alt`, `role-img-alt`, `scrollable-region-focusable`, `svg-img-alt`, `td-headers-attr`, `valid-lang` |

Why the ACT exceptions are direct measurements: each tests a condition the spec states exactly, with
no judgement of meaning: an accessible name computed per accname is empty (area, aria-command,
aria-input-field, input-image, object, role-img, svg-img); ARIA's required owned elements / context
roles are absent (aria-required-children/parent); an `autocomplete` value is not a token of the HTML
autofill grammar; inline `!important` spacing overrides the 1.4.12 values; `<title>` is missing or
empty; `meta refresh` has a delay with a redirect/reload; `meta viewport` disables scaling; an
interactive element contains another; a scrollable region has no keyboard access (nothing focusable
in it, itself not focusable); `headers` points at cells outside the table; a `lang` value is not a
valid BCP 47 tag. Each detected the ACT failed cases it implements with 0 false alarms on 648
passed/inapplicable cases.

None of the wrkr's own rules qualifies for the exception: the ACT-mapped own rules are either measured on real
sites (keyboard-trap, focus-not-visible, contrast-on-pixels, all below the threshold), review-only
(same-name-different-target, link-purpose-unclear, text-resize-clipped), or detected no ACT failed
case (autoplay-audio). Everything else (focus-obscured 6/7 = 49%, target-too-small 4/12, the axe
rules with 4/4 or fewer judged, ...) is review until a measurement earns it a fail.

### v0.7 calibration (policy regenerated)

`node bench/realsites/policy.js --measure bench/realsites/stats.json,bench/realsites/stats-v07-calibration.json --act bench/act/act-wrkr-v0.7.json`
(bench/realsites/RESULTS-v0.7.md "Method"): 29 rules may fail. Added by v0.7's real-site
measurement: `wrkr/contrast-on-pixels` (15/15, Wilson 80%), `wrkr/target-too-small` (12/12, 76%),
`axe/aria-hidden-focus` (8/8), `axe/button-name` (5/5), `axe/color-contrast` (12/15, 55%),
`axe/image-alt` (13/13); `wrkr/animated-gif-no-pause` re-measured (14/14). Still review:
focus-obscured (4/11), field-boundary-contrast (4/6), reflow-horizontal-scroll (3/3: too few),
and every rule with no true positive in its calibration sample. The ACT exception list is the same 18
axe rules, recomputed on v0.7's raw verdicts (no own rule fails any passed/inapplicable ACT case).

### Pooled-evidence gate (current engine/policy.json)

`node bench/realsites/policy.js --pooled --act bench/act/act-wrkr-v0.7.json`. Same bar (Wilson
lower bound >= 0.541) on all labelled evidence of a rule's raw verdicts
(bench/realsites/evidence-pool.js): real-site judgments (v0.7 samples; for axe rules also v0.6.1's
axe sample), W3C ACT cases where the rule fires and implements the case's ACT rule (failed = TP,
passed/inapplicable = FP), and the independent benchmarks' documented elements (authors' failing
issue under its criterion = TP; an issue documented as advisory/AAA-only flagged under its criterion
= FP). Fixtures we wrote never count. The first gate's ACT exception still applies when nothing
contradicts it (no FP in any source). 34 rules may fail: 23 on pooled evidence, 11 by the ACT
exception (keyboard-trap, and axe area-alt, aria-command-name, aria-input-field-name,
aria-required-parent, meta-refresh, role-img-alt, scrollable-region-focusable, select-name,
svg-img-alt, td-headers-attr: each 1-4 ACT cases, too few for the bar). Rules that rarely fail on
real sites and have no ACT rule (table-without-headers 3/3, placeholder-only-label, aria references)
still lack the evidence: review. Per-rule counts: RESULTS-v0.7.md "Pooled-evidence gate".

ACT part refreshed in this repository: `node bench/act/run-act.js wrkr && node bench/act/policy.mjs`
recounts each rule's ACT evidence from a full run and applies the same rule; real-site and
independent evidence are kept as stored (their data sets live with the original bench). A check
shaped on ACT's own cases records its ACT hits as `fitted`, which count for nothing:
image-of-text, and keyboard-trap-cycle (focus cycling among controls, written from ACT 80af7b's
examples), which stays review until it is measured elsewhere.

## State engine heuristics (engine/state/)

| ID | Where | What | Replacement |
|---|---|---|---|
| S1 | probe.js `ARRAY_HINTS` | Calling map/filter/forEach... on a value means it's a list | Observation of an actual call; ambiguous methods (length, slice, includes) are excluded. Keep. |
| S2 | probe.js `PROTOCOL` | then, toJSON, valueOf, toString, toLocaleString, constructor are language reads | ECMAScript spec; keep. |
| S3 | explore.js `PLANTED` | Path segments equal to values the engine planted are parameters | Provenance; keep. |
| S4 | infer.js `GARBAGE` | "Invalid Date", "NaN", "undefined", "[object Object]", "null" are JS's own wrong-type output | Language behaviour; keep, but "null" can be legitimate text: measure. |

## Personas and flows (engine/flows/)

Flows rules are new, so the precision gate reports every one as review until it is measured; each
finding keeps the measurement's own verdict in `claim`. These are the choices flows make that are not
read from a specification. None of them decides a fail by itself.

| ID | Where | What | Effect |
|---|---|---|---|
| F1 | discover.js | A pointer user sees as clickable: native/ARIA controls, own click listeners, and the pointer cursor where it starts | Nominates click probes only; a task exists only if the click observably does something |
| F2 | discover.js | Hover targets: own hover listeners, and elements a `:hover` rule matches with a selector after the `:hover` compound | Nominates hover probes only |
| F3 | discover.js | Navigation tasks are the links inside navigation landmarks (other links only inside content an interaction showed) | Which links become route tasks |
| F4 | forms.js `valueFor` | The value typed into a field is the simplest one its type accepts (e-mail `user@example.com`, text `Test`, number min or 1, ...); date/time/colour/file widgets are not filled | Policy, reported with each task; a value the browser rejects shows up as a baseline failure, not a finding |
| F5 | forms.js `invalidCandidates` | Candidate invalid values (`user` for e-mail, `x`/`1`/`-` for patterns, min-1, max+1, minlength-1) | Each must raise the ValidityState flag in the browser or the scenario is dropped |
| F6 | forms.js | Colour properties (color, background, border/outline colours, box-shadow, ...) vs others, to call a change "colour only" | 1.4.1 claim; pixel diffs in colour and grayscale are recorded as evidence |
| F7 | sr.js | The screen-reader persona is told visible text (target text, field `<label>` text else placeholder, submit text) and matches it in Orca's speech (normalised containment, engine/sr `says`) | A miss is located by DOM path and classified (no name: 4.1.2; name lacks the label: 2.5.3; not reached: review) |
| F8 | states.js | 422 as "the server rejected the submission" | RFC 9110's status for content it understood and cannot process |
| F9 | personas.js | Low vision = 320 x 256 CSS px (400% of 1280 x 1024); 1.4.10 gives the 320 width, the height follows the window | Viewport |

Run-time budgets: click probes 40, hover probes 20, navigation links 20, interaction depth 2,
Tab presses per cycle 400, invalid scenarios per form 6, watch with no input 10 s (also the longest
wait for focus-shown content to go away in the keyboard tour), Orca Tab steps 150 and line-by-line
steps 250, opening an explored state 3 attempts, one page state in the bench runner 20 min.

## Test & verify, in the browser (cli/verify/)

What is wrong is never decided by these: a finding is a difference between two running versions that shows again when the
same steps are done again on both, in windows nobody has used, at least twice and as often as that still says something
new (versus.js). Every run of the one is held against every run of the other. What one version has each time and the other
never had is a difference, whatever changes beside it. What is another each time in both was not compared; that is said
with what was seen in each, and an AI is asked about it when there is one. Where a server keeps what it was sent and
cannot be started anew (`--url`), the same steps are not the same twice: what was seen there once is open, with that reason. What lies between is open and said with all that
was seen. Every difference anybody saw ends as told, as held by the AI for what the change was made for, or as open with the reason (seen.js).

All that was not looked at or not decided is one list (open.js): whoever knows of something enters what it is and why. With
anything in it the result is neutral and not a pass, and the headline names each reason with the first three things it is said
of; the whole list is in the result. What the change
does not lead to costs no pass: it is named under the result. That is said of two things only. A step that was not done,
when the code graph knows no way from it to the change, and all of the project's code that answers it was seen at work for
another element and brought nobody nearer: no changed line ran, no function around one, and nothing these read changed. And
what varied or could not be held against each other where no changed line had run in either version, when all of the change is
code the browser had and the server was sent nothing. That the graph knows no way is not enough by itself: a library that is
given a function may run it, and nobody sees that in the code. What nobody can say it of is open. Neutral ends with exit code 0, as a pass does: only a finding that blocks (1) and a check that
could not run (2) stop a build. A pull request gets the status neutral then, not success.

These decide where to look, in what order, and when to stop.

| ID | Where | What | Effect |
|---|---|---|---|
| V1 | held.js | Numbers and lengths the changed code holds count as none, one or many, and as below, at or above a number the change names; a text counts as itself when the code says it more than once, else as data. The parts of an address likewise: a number by its kind, a word the project says or names a file by as itself, any other as data | When a state is new and worth going on from. Two states taken for one are not both looked at |
| V2 | reach.js | What leads to the changed code (the code graph says so, or it was seen to run it or to change a value it reads) is done again where it meets something it has not met: another setting, or another kind of value kept. Everything else is done once, and once for all that is alike and answered by the same code | A break that needs two independent things at once can be missed when each was met without the other; so can one behind the second of two alike things when the first does not come near the change (how many were left out is said) |
| V4 | reach.js `sample`, `offers` | What is typed: values that can be told apart, those the change names, and up to 20 entries of each table it looks things up in; a field too short for that is filled whole | A break behind another value is missed |
| V5 | data.js | A folder git ignores that holds code (js, ts, css, html, wasm and the like) was made by a tool from the sources of the change; neither version gets it unless the app does not come up without, and then both get the same, and that is said | A change that only shows in such code is not seen; the note says so |
| V6 | line.js, goals.js | A changed line of either version that has not run is gone for: what the code graph says is asked on the way, what the page has there now, and the step that changes it (seen to before, or the code says so). A way that was gone and did not lead there is not gone again; with no way known, what the function around the line asks and what was seen to change it lead on | A line nobody gets to is named with what it still needed, and one that ran only with values for which the old and the new code give the same is named too |
| V6a | goals.js, `behind` in engine/graph/reaches | A changed line that ran and gave the same is done again until the conditions on it, and those of the project's functions it calls, came out both ways. What would take more steps than a walk has (300) is not begun, and is named with how many it would take | A condition that never came out one way is named in the answer of the line, a list that was never empty and a loop that never went round as well. Whether something failed in a `try` is asked only when the change lets another call fail there, or has it lead to another catch or finally, seen from its calls as they are written. A `try` that only stands around the change asks about the world, and is counted and not named; so is one in what the line calls, also where the change hands that something else. That reading a field of nothing can fail as well is not looked at. A default value, `?.` and `??=` ask as well whether something is missing. One deeper than the functions the line calls itself is not named |
| V6f | whole.js, `whole` in engine/graph/reaches | Where more than one expression is another, or one that calls something of the program, the smallest whole function around the change is run by itself, old and new, in the same empty window and with values found in the same way as in V6c. Whatever nobody has a value for (a function of the program, a thing the page made) stands there as that thing: it can be handed on, asked for a part, set and called, and none of it is carried out, only written down in its order. Held against each other are what is given back, what was called with what, what was set, what became of the values it had, and what each function does that is handed out, which is run at the end. What the language leaves to chance is tried on each number written there and between any two of them, and each call to the outside is made to fail once. As soon as the code asks such a thing whether it holds, compares it, calculates with it or hands it to something of the language, that run says nothing, and nothing is settled. That both did the same settles something only where all they met was given to them here and tried: the values that were found, plain data made of these, and what of the language only reads or changes only what it is called on (`PURE` and `CHANGES` in engine/graph/reaches/tables.mjs). Everything else is not known, whatever it is, and the first of it is named with the line: a thing of the program that is called, set or handed on, a function that is handed out, waiting, the time, chance, `this` where nobody called it on something, a value it was given and changes, any other function of the language, and what V6c holds apart from the same. A function that cannot stand alone (a class, a generator, `eval`, defaults of parameters) is not run | It settles a function that only works something out of its values, under the same conditions as V6c, and says so in the same words: how many tries, with which values. A function that does anything to the rest of the program is never settled by this, however harmless the change is: that line stays open. Another name of a function that is handed out, or another order of calls, counts as another. A value the browser would not read where it stands, because reading it there is noted by the app (Vue, Immer), is read when somebody looks, as the last thing it was. A place that is not settled is judged once more at the end of the walk, by what it was seen with since. When the two part, that is no finding: the place stays open, and with which value they part is named. A difference only at a value nobody thought of stays unseen, which is why it is never said that they are the same |
| V6d | forks.js | Which way a condition went is told by the browser's own count of what ran, and by nothing else; a question to the page only steers. The block it decides about ran: it came out so. Asked more often than that block ran, less the times something failed in that function: it came out the other way as well. To know the last the page stands still for a moment where something fails, 50 times between two steps at most; after that only the first of these is said for that step. What a question to the page runs is counted too, so the count is read before and after it, and what came in between is thrown away. Held against programs made by chance: 600 in the engine of node with every run of the tests, 2,000 in Chromium with `node cli/verify/bench/forks.mjs`, to be run again for a new one. What none of these programs has was not looked at | V8 counts blocks and not conditions. It says nothing of one that only gives a value (`const big = n > 3`), of a default value, `??=`, `\|\|=` and `&&=`, of a promise that was waited for by `.catch`, and of one a build has joined with others. Behind a loop its number may be that of the loop's body: only what holds for the smaller of the two is said. Each of these is named as not known, with its reason, and counts as open. What the page runs while its screen is read (a getter of an element of its own, say) counts as the app's |
| V6b | answers.js | A condition the change itself wrote that came out one way only: the change counts as checked in part. One behind it, in what the changed lines call: the line counts as checked, and the case is open by itself. A line that ran, and where nobody can say whether what stands there now gives the same as what stood there before (it could not be worked out, or no one expression stands for the other), counts as not judged. All three are open | A break behind a condition further down than that is in no headline. A line that is only new, where nothing stood before, is not among those not judged: there is nothing to hold it against |
| V6c | trial.js, `formula` in engine/graph/reaches | Where the old and the new expression of a line give something else is searched for by running both, as they are written, in an empty window in which only the language itself is in reach: for the values the page had there; then for what the two name themselves: each number and word in them and whatever else is read there, on it and beside it, as a value and as how long a text or a list is, and nothing at all where they ask for it; then for the smallest steps from each of these (the next number and the half way to it, a text twice, cut, in the other case, with spaces around it, a list empty, twice, turned round, one thing in it changed), and for every number what is no number at all, `NaN`: where the two part only there, that place is named and nothing is settled, since nobody works out whether anything can bring it there; first one value changed, then two. Where an AI is there and all of this gave the same, it is asked once for inputs that tell the two apart; they are data only and are run like the others, and what it says of them counts for nothing. The time for it is one second. What was tried is enough to go by when each value had more than one, no value was nothing in every try, whatever is read of one gave something at least once, and what is read by a key that is put together or looked up gave something for each key by itself: which keys there are is said by the tries in which every value is one the app had, and a key the code itself names counts in every try (the place in a list is no key), and whatever the two ask (a comparison, a condition, is it there) came out both ways; else it is said what is missing, and open. What a value is, and when two are the same, stands in one place for this and for V6f (`VALUES` in trial.js). Another value is: no number, a place in a list with nothing in it, a key with nothing under it, another order of keys, a thing without a prototype, an error of another kind or with other words. No other value, but nothing is settled by it, and it is named: a thing itself in the place of a copy of it, a 0 with another sign, whatever is no plain data (an iterator, a function, a field that is worked out when it is read), and an answer that hangs on the time, on the language or time zone of whoever looks (`LOCAL` in engine/graph/reaches/tables.mjs), or on which of the things somebody has are one and the same, for here they are copies. A value that is found is gone for on the page | None of these numbers decides what is true, only how far was looked, and the sentence says it: how many tries, with which values, and that the time was over where it was. That there is no such value it never says. One that was found and that nobody was seen to reach may be one that can never come: it is no alarm, and it is open. A value the page had is taken over only where a copy has all of it: one with a hidden field, a field with a symbol for a name or one that is worked out when it is read, a list with more than its places, a thing of a class, and one in which the same thing stands twice are not worked with, and the place stays open. Apps whose library marks its data like that pass less often. A lookup with one key that has no entry stays open, however harmless the change is; so does one whose key begins with a word of the code when an empty text behind it makes that word the key. A part of an expression that cannot be worked out as a whole only leads the walk; it shows nothing |
| V6e | answers.js (`standing`), `same` in engine/graph/reaches | What nobody tried costs no pass where it cannot matter as far as that could be worked out: each place that is another was seen running, its old and new code gave the same for more than was met (V6c), and around these places both files are the same program, but for comments and needless brackets. The result then says for what it was tried, in a line of its own ("What the pass rests on"), and what was not tried stands apart, in every place a result is read | It promises this and no more: the same in so many tries, with the values this app had and those next to them, and everything the code reads there, of a list at least one place, was given to it and seen with a value. Trying is no proof: a difference only at a value nobody named and nothing is next to stays unseen (a second dash in a text that never had one, a text where only numbers came), and the line says how many tries, and with what. Names count as part of the program, for a name can be a key; so does a comment that begins with `@` or `#` or stands in the brackets of an `import()`, for a tool reads it. A change in anything but code a browser runs, a file that is new or gone, or one difference that was seen and not settled: whatever nobody tried stays open. A line whose own tries are enough to go by is not among what is open then either, and if it comes to a pass, the pass names that line with its tries. Both are decided in that one place |
| V7 | reach.js | Order: the changed lines that have not run (V6); then a state where the versions hold something different that no screen has shown; then what nobody has done before what was done, what has a way to the change before what has none, what takes the fewest steps to get to, and as it stands on the page; last of all what lies beyond a difference that was already seen. What was done before is done again where something is there that was not there when it was done; and what comes near the change also where such a thing is there beside something the versions hold differently and have not shown. On the way to a line, what stands in the same row of the page as the step the answers are of comes first; and of several steps after which a value was another, the one of which the code says that it sets it, then the one nearest on the page to what reads it. Each of them is done, and what it does is seen | What stands last is what the limit cuts off |
| V7a | versus.js | Two versions are held against each other by whole pieces (a line, a control, a request), wherever they stand: what every run of the one has and no run of the other is a difference, and so is another order where each version keeps to its own. As many runs are made as say something new about them, and one more after both were started again; what the walk itself saw by the same steps is one of them. What is another each time lies between two pieces that stand still, and that is one place; in a line that is alone there its words are the pieces | What is another each time in both versions, by chance the same in all runs of each and not the same in the two, is told: 1 in 100 or fewer for a word that is one of two or four and for a line that is there or not, 2 in 100 for four such lines, seen by 2,000 tries (walk.test.mjs); next to nothing for a number, a time or a list in any order. A break that is another each time, in a place that is another each time in the old version as well, is not told: it is open, with a pair of its values in the headline |
| V7b | versus.js `Known` | What was seen to be another by itself after the same steps, in either version and in any round (the walk's own looks count), is not held against the change at that place of that page again, but for one thing: only one version was seen to do that there, and the other shows something there in every look that the first never showed. That is told once it was there too often for luck: of all the ways to deal so many looks to two sides it is one, and there are more ways than pieces the walk has compared so far. Until then both are looked at again, for as long as there is time. Looks between which one of them has changed data both look at (by a request that writes, to the app or to a server the settings allow) teach nothing here, and neither do looks that sent the app's own server something and then differ: they are taken again, each on a server started anew. This holds for lines, controls, pictures, the title, the address, requests, and errors that came some times only. It is open, with what each version showed. A place is a way through the page; where things in one box were seen to move up because one beside them came or went, it is known by what it says instead, and what stood still beside it is compared as ever | A break at a place that both versions change by themselves is open and no finding (an order number that is another each time, and another wrong one each time now). A page that is always drawn later in one version than in the other can show something there each time that the other never showed |
| V7c | apps.js `answersWith`, requests.js | Where neither version has a page at /, the other addresses the app may have one at are asked: those that lead to the change first (the code graph, the files), then its other routes and its files, and last every text in its code that reads like an address, until one answers with HTML. Only GET, and only on the app's own server. Where somebody else runs that server (`--url`, `--base-url`), asking may change something there: only what a file of a page stands for is asked, and the rest is open. The app says whether something is there; the code only says where to ask. Only when all of them answered and none is a page there are no screens; then the requests that lead to a changed line have to have been asked, and none is asked today. Did the app not come up, its screens are open | An address that is only put together while the app runs, and one with a value in it, is not asked; the second is open |
| V7e | engine/processes.js `end`, apps.js `startOnce` | An app is gone when nobody lives of all that came of its command, whether that leads a group of processes or not, and nobody listens on its port; that the command itself has ended says nothing. It is up when the one started here answers: its own port was nobody's just before, and an address it prints does not count when somebody listened there before, or when it is another app's that was started here. It has 5 s to end by itself, then it is ended, with as long again to be gone: that is patience, and no answer hangs on it. Whoever cannot be ended is named by number. Is it not gone then, or does somebody else hold the port, it is not started anew, and that is said | Two apps that begin at the same moment and both name one port which neither holds yet are told apart by who listens; a program outside that takes a printed port within the start is taken for the app |
| V7d | questions.js, held.js, `asked` in engine/graph/reaches | Asking the page for a value must not change it, and no table says what does. A name is read where it stands. So is what it leads to, as long as every step is seen to run nothing of the app: a value that lies there (no getter, nothing kept in a `Proxy`; to know those, the page's `Proxy` is the browser's own with one thing more done: it notes, weakly, what it makes. An app can tell it only by its text, `function () { [native code] }` without the name, and by one more line in the stack of an error that making one throws; both versions have the same), and the language's own functions that only read (the list of the graph, `PURE`), as long as they are the ones that were there before the app came. The page does not stop for that. For anything more it stops there, and the browser works it out with `throwOnSideEffect`: it breaks off before the first thing that would change something. Both versions are asked the same. What it breaks off where the code stands is asked for once more at rest, when nothing is drawn; broken off there too, it is not asked again. For the moment the page stands still, its `Reflect.get` is one of ours that reads the same, for the browser breaks off at its own, and Vue and Svelte read through it; the page puts its own back before any of its code goes on. Only when the connection to the browser goes just then, the piece of code it stood in goes on to its end with ours. What may run code of the project is asked only where the app itself is about to run it. After a question the page has to say that it has its own `Reflect.get` again, and is thrown away and opened anew when it does not. In a window that confirms a difference nothing is asked. The page stops 50 times at one place between two steps, for each stop costs time | A question that is broken off costs steps, and nothing is said on the strength of it (V6d). A pattern kept in a variable is among these, also one that changes nothing; and so is a function that reads a name its module exports or imports, as most do where a development server sends each file by itself, and any state of Svelte in its development mode. That a place was asked only the first 50 times is said |
| V8 | walk.js `gather` | Differences that come through the same changed line are one finding; each different thing it breaks is named in it | Two breaks through one line are one finding with both named |

What is not seen: on Windows and macOS, a file outside the project that both versions write to and no settings file names
(on Linux the system tells). A server both use is found by its open connections, when the walk begins and when it ends:
one that is opened and closed again in between is missed.

A copy the wrkr starts gets out only where nothing can be changed (`cli/verify/gate.js`): to what it opened itself, to any
place by a request over HTTP that reads (GET, HEAD, OPTIONS), and to the ports on this machine the settings allow.
Everything else is closed for it as a port nobody listens on is, and what it reached for is named. An address of a
database or a queue in its settings leads nowhere, in whatever language it is read. In Node and Python every connection is
asked about before it is made. In any other language a connection that does not come from the settings is only seen once
it is open: the system is asked after the start, before each page that is opened and before each action, and at the first
such connection both copies are stopped, that is said, and nothing their screens showed is held against the change. What
the app did in that one step has happened; the result names the step. A program without the guard that a guarded app starts later is looked for
at the end only.

A server both versions share that this project has allowed to be changed (`verify: { may_write: [...] }`, addresses on
this machine only): what one version does the other finds there. They take turns at going first, so each has been the one
that finds what the other did. A difference counts when one version shows it in all of its runs and the other in none. So what a version saved itself is compared, and a number both of them raise (likes on
one article) is not.

Limits. What one of them cut off is open, so the result is neutral and the headline names it:

- Five pages are walked at once: first those where the changed code is at work, then those that read it in, in the order they were found. The others follow as long as there is time; those that had no turn are open. The walk goes on until nothing is left to do or the time is over (below), signed out for a third of that time. (Until 28 December 2026 it also ended after 300 steps, so that a busy machine would find the same. It ended a check with half its time left, before the step that shows a known bug. The order of the steps is the same on every machine; a slower one gets less far.)
- The pages that use the changed code are looked for along the app's own links until one is found where it is at work, no link is left or the time is over (pages.js). Where pages read the code in and the last four opened had nothing new on them, the walk comes first; if changed code has still not run in the browser after it, the search goes on. How many links were not opened when the time was over is said.
- Of what the changed code holds, 400 parts of one value, 200 runs of one place after a step, 500 entries of a list a condition asks and 20 entries of a table for a field are looked at. It decides which step comes next.
- A question in a window of the browser is answered with yes, and one for a text with what it suggests or "Sample item 9"; then the same step is done again and the answer is no. The answer stands in the name of the step. On a server somebody else runs the answer is no, and that the other was not given is open. Of several questions in one step all get the same answer.
- By the clock, so a slow machine sees less: 300 s a walk (`--max-minutes`), and in them everything it found is shown again. For what is not shown again yet so much of the time is kept as its ways take, by what a step took so far. The clock is looked at before every step: a way that is broken off shows nothing, and what it was gone for is open, seen and not shown again. In at most 60 s of it a way with fewer steps is looked for. The 300 s were chosen, not measured; of 170 walks on small apps since then, half were over within 8 s, nine of ten within 66 s, the longest that ended by itself took 211 s, and 11 were ended by it.
- The same number ends a verify of which nothing comes any more, no step, no line, no answer of its program (watch.js): a program of its own does the work, another looks on, ends it and has it said what was reached. That is a fault of ours and said to be one; what was seen and not looked at a second time is open, never a finding.
- 256 MB of data git ignores is copied.
- What brought a page down is named, and not done again.
- Of things alike on one page, answered by the same code, 31 are looked at. Where the first one did not come near the change, the others are not tried.

Limits that are not said, because nothing is held against a page for them, or they only bound one look: a page that does
not answer for 10 s is given up, one that leaves a question to the browser about it unanswered for 30 s too (some are only
answered when the page goes on, and that may take the 30 s an answer of a server has), and one that went down at once. Given up means:
the page is closed, the step it happened after is named as open, what it had not said is asked of the next page, and where only
the new version did it, it is a finding only if it does it again from the start; one action may take 90 s with all its waits. An answer that does not come within 30 s is
not waited for again in that version, and that is said; when the old version got it, the lack of it is a finding. A stream
that goes on for good is one of these: from then on the versions are compared where as much of it had come in both.

The time on a page is moved by the page's own timers (`engine/state/moment.js`): after an action from one timer to the
next, until nothing the action began is open, 20 s of the page's time at most. It stands still while a
server or the browser is at work, so no time limit of the app's own runs out in between: a request that is given 10 ms now
and had 10 s before looks the same here. A timer set again and again from the same place in the code, and still set at the end of
the 20 s, is taken to go on for good and from then on not followed further than a second. 2,000 timers in one go are the
emergency brake: a page that gets there on either side is opened or walked to once more, now that what goes on for good is
known; if it gets there again, it is said to have never come to rest, by its address, and nothing is compared from there on. A timer
set by a changed file that is further off than those 20 s is waited for as a step of its own, and one that goes off over
and over (a countdown) until its next time, as often as that brings a condition nearer; one set elsewhere is not
waited for, and that is not told. What the page shows a second after the action is looked at as well when more is still to
come; while something goes from frame to frame then (a chart grows), once that is over. What the browser is asked to measure
(ResizeObserver, IntersectionObserver) is waited for like an answer. After each action both versions have to stand at the same moment; if not, the action is
done once more from the start, and if they part again, that is said, and of what is shown from there on only what goes
wrong in the new version alone is held against the change. When that is so for everything a walk saw, the result says that
nothing was compared.

Chance is known by trying it. Each file has dice of its own, the same in both versions. When a file asks for chance another
number of times in one version, all it draws after that is another number there: from then on each version is walked twice
at once, the second time with other dice for that file, and what differs between a version and itself is chance and is
left out. Everything else is compared. A file whose name only one version has (a build puts another word into it) is taken
for the one only the other version has, in the order in which they first ask; a wrong pair asks differently often and is
treated as above. Where both versions change the same data there is no second walk beside, and such a page counts as not
compared.

A changed line that can run has an answer of its own: another result now, the same, not compared (with the reason), or not
run. The result is a pass only when each has one of the first two. What can run is what the grammar of the language says:
no comments, types, empty lines or lone brackets.

What an app reads from other servers, a file or data, is fetched once and given to both versions, the lack of an answer
after 20 s too. News that arrive by themselves (an event stream, a socket to another computer) are closed for both, and
that is said. What a script from elsewhere sends on its own to a server the app reads nothing from is not compared.
Two wrappers of a library around a function are looked through for the project's own (it decides the order only); a worker silent for 3 s is not waited for again, and that is said.
On the way to a changed line, a step after which the values asked for were the same the last two times is not done again while the
page's state, what is typed there and these values are as they were when it was done (for opening the page: what is kept). What a
step depends on is not known whole, so this is evidence and no proof: a step that does something else only the third time is
missed. Where something stays open, each such step stands in the open list by its name.

What two pages show is compared whole: every line, every control with its name and what stands in it, every error, every
request that was held back. Only what is told is made shorter: 12 of a kind and how many more there are, a long text around
the place where the two part. What a function prints is kept for 4,000 letters, and of the rest whether it is the same.

What is not read is open, with what it is and where (parts.js, "not looked into: a drawing (Votes) on /"), first
what stood on the page when the changed code had run: what is inside a frame, inside a component that keeps its tree to
itself (closed shadow DOM), on a canvas, in a film or an embedded file, in a picture the page made itself. That it is there, and which file it shows, is compared.

What is NOT compared, or not whole, and not said today. Two versions that differ only there look the same. Each has to be
compared, or said:

| Where | What | What is lost |
|---|---|---|
| drive.js `SNAP` | Sizes, places, and how anything looks that is not to be pressed; what a picture shows when its address is the same | A picture made anew under its old name, a wrong background, a finished row that is not struck through |
| walk.js `sameLooks` | A style that was changed: where all controls of one look have another one now, that is taken for the same look (said as "a new look") | A button that is alone in its look and turned grey |
| drive.js `watch` | Warnings in the console | A new warning |
| outside.js | What goes into a socket and is no text | All but its size |
| held.js | 200 runs of one place between two actions (said) | A question costs time also where the page does not stop: the browser takes about 0.3 ms for any condition of a breakpoint, even `false`, where the line itself takes a ten thousandth of that. A line in a loop of 100,000 would hold every step for half a minute. So a value that first comes after 200 runs is not known, and that is told |
| held.js | 400 parts of one value (said) | Only a help for the order of the walk: a hidden difference behind that is not carried on to where it would show |
| guests (six languages) | A text behind 20,000 letters (but for its length), 500 entries of a list, 300 of a map, 10 levels, 2,000 parts, 6,000 bytes of a file or of bytes, 20,000 letters printed (8,000 in JavaScript), 5,000 questions to the outside | A function that answers differently behind that is said to give the same. For a list JavaScript and Python say that there was more, for a text all say how long it was |

## What calls what (engine/graph)

The graph follows the code. What it cannot follow it is meant to call "not known" (null, `may`, `unseen`), and nothing is
meant to be reported on that. Below is where a number or a list stands in the way.

Numbers that are NOT said today. When one of them cuts, an answer is missing and nobody hears of it. Each has to be said
or go.

| ID | Where | What | Effect when it cuts |
|---|---|---|---|
| G1 | resolver.mjs `DEEP` 80, `EFFORT` 4,000 | Values inside values, and steps for one question, before values that hang on each other are settled as they are | A caller or a type is missing |
| G2 | resolver.mjs, 40 | Calls whose values are looked at to learn what a parameter without a type is | The type is not known |
| G3 | resolver.mjs, 12 (two places) | Classes that take in a trait or a module, looked at for a method the trait itself lacks | A method that only another of them has is missing |
| G4 | resolver.mjs, 400 and 200 | Names under which one thing is looked for, and files that rename a name before it is too common to follow | A use under yet another name is missing |
| G5 | ports/types.mjs, 40 | Types inside types that are opened up | The kind of the value is not known |
| G6 | ports/text.mjs `WAYS` 64, `LOOKS` 2,000 | Texts one expression can be, expressions looked at for that | An address is not known |
| G7 | ports/routers.mjs `FAR` 12 | Hands a router goes through | Its routes are missing |
| G8 | ports/callers.mjs `FAR` 6 | Wrappers around a request | The outermost callers are missing |
| G9 | routes/route.mjs, 16 prefixes; `routeLimits` 4,000 routes, 12 deep, 400 characters | Addresses one router can be reached under | Further addresses are missing |
| G10 | routes/*.mjs, windows of 16 to 400 tokens or lines | How far apart the parts of a declaration may stand in the older readers, which read words and not the grammar | A route or a declaration written wider than that is missing |

Numbers for memory. How much a project takes nobody can know before (two were measured: 3 to 4.4 and 5.2 to 7.5 bytes for each
byte of facts). The look at a whole project (whole.mjs) begins with a guess of 5, and with half of what is free; at 70 percent
of that it goes on in smaller parts, and when it dies of it another process does. What was asked while memory ran short is
thrown away and asked again, so these numbers decide how long it takes and not what is found. A look that could not be started, or
could not be written down, is not taken for one without memory: the user reads the real error. When the smallest part does not fit
into all that is free, the user reads what was looked at and what was not.

One number for memory still decides what is found. What a change leads to is opened in the process itself, up to a guess of 8
bytes for each byte of facts, with a quarter kept free (load.mjs `roomNow`). Both versions share that room, and the changed
files of both come first. Files beyond it are left out, each in both versions or in none, so that it does not look like a
change: the user reads that not everything that uses a change was looked at, and that requests were not compared with their
routes, and no finding between two sides is told then. When a changed file is left out, that file is named and nothing at all is
proven from the graph, because what is missing elsewhere may be in it. A project that needs less than the guess loses files that
would have fitted. An earlier look that is brought forward to a later commit has the same room: when that is not enough the
project is looked at as a whole, in a process of its own.

Not explained: on a project of four files the first run of engine/graph/bench/little.mjs printed nothing within 60 seconds. It was
started as `timeout 60 node engine/graph/bench/little.mjs <project> 1000`, directly after `.wrkr` had been removed. 69 later runs
were fine, 48 of them four at a time. When a user reports a look that stands still, begin here.

Limits that ARE said to the user when they cut: 120 seconds for the changed definitions of one review, 3,000 steps for one
end of a connection, lines of more than 2,000 characters. 40 hands on the way to a value are said inside the graph (`unseen`),
and no feature passes that on to the user yet.

Tables. They state what a library, a language or a tool does by its own manual, as a type file would. What is missing from
one is "not known", not "no".

| ID | Where | What | Effect when it is incomplete |
|---|---|---|---|
| G11 | ports/standard.mjs | What the methods of the language and of the browser give back. Made from TypeScript's own lib files (standard.make.mjs), and a test compares the two | None known |
| G12 | tests.mjs | Which files each test tool runs when nothing else is said, where its settings stand, and which libraries tests are written with. A package that is no test library but only used in tests is not in it. Compared with the tools by a test: Node, Playwright. Read once in the tool's own files: jest, vitest, pytest, unittest. The rest is from the manuals as remembered and not compared; the file says which | A test is read as product code |
| G13 | tests.mjs `writtenWith` | `describe`, `it`, `test`, `suite` at the start of a line, called with a text, in a project whose test tool gives these words without an import, and not declared in the file | A file of another meaning with exactly this form is taken for a test |
| G14 | tests.mjs `STARTS`, `VALUED` | The commands that only start another one (`npx`, `cross-env`, `nyc`), and the options of test tools and of Node that take a value | A test tool behind a command that is not in it is not seen; the value of an option is taken for a test |
| G16 | commonjs.mjs | A CommonJS file is not seen as taken in where its address is worked out (`require(path)`, `path.join(...)`), stands in backticks, or is given to `require` under another name (`createRequire`, `module.require`, `jest.requireActual`). So what is put into it there is not seen. Nor is a function from another file that stands in the object and writes into `this` (`init: require('./init')`) | A name that is added in such a way is told as missing |
| G17 | everybody.mjs | The names a language gives to every file, for "this name is gone and still used". JavaScript, Python and Java are asked of the tools themselves (everybody.make.mjs), and a test compares the JavaScript part. Go and Rust are from their specifications and not compared. For Kotlin, C#, Swift, C++, Ruby and PHP there is no list, the answer is "not known" where the language could have the name | A name of the language that is not in it is told as missing |
| G18 | ways/index.mjs, cli/verify/drivers/written.js | The Behavior Book and verify still have an answer of their own to what a test is, by the name of the file | They and the review can say different things of one file |
| G19 | ports/native.mjs `param` | What is at a way of names in a parameter is asked of who calls, but not when the way goes through the same name twice (`node.next.next`, `answer.data.data`): in a function that calls itself with `node.next` there is no end to it | Whether a method is the language's own is "not known" |
| G20 | ports/native.mjs `outside` | What comes out of `JSON.parse` or of an answer counts as the language's own. What the program puts into it by the same name, in the same function, is seen (`s.items = new Store()`, `s.list.push(x)`, `Object.assign(s, x)`). Not seen: by another name for it, a part taken out of it, a class field, in a function it is handed to or that goes over its elements, after `.then`; and by the same name `s['items'] = x`, `[s.items] = [x]`, `Object.defineProperty`, `Reflect.set`, `Object.setPrototypeOf`, `push.call` and `push.apply`, what was put into a list and is read by `at(-1)`, `pop()` or `slice()`, and an own method laid on a list. Of 4,224 programs that were really run it said yes to 2,172, and 156 of those were wrong. Nothing that is told to a user hangs on it today; before `reaches` is used that has to be zero | A method of the project's own thing is taken for one of the language |
| G15 | sources/tables.mjs, ports and routes tables | Which call of a library brings a value in, sends one out or answers a request | The place is not known as an entrance or an end |

## What is hidden from an AI (engine/secrets)

This is still decided by names, not by what a value is used for; that is to be replaced. Until then, when unsure, it is
hidden: a value under a name that speaks of a password, secret, token, key or the like goes out as a word in brackets,
whatever it looks like. No word in the value, no length and no measure of randomness lets it go out.

| ID | Where | What | Effect |
|---|---|---|---|
| S1 | index.js `setting` | Which names hold a secret: the words of formats.json `setting`, and what the last word of the name is about (`SECRET_NAME` holds a name) | A secret under a name that does not say so goes out, unless its form is a published one or it stands in an address or after `Bearer` or `Basic` |
| S2 | index.js `held` | Shown all the same: true, false and nothing; a reference such as `${DB_PASSWORD}`; a sentence under a name that goes on after the word (`invalidPasswordMessage`) | A pass phrase under such a name goes out |
| S3 | index.js `held` | `key` alone and `KEY_MAX` are what lists have too: there only a value that looks random is hidden | A weak key under the name `key` goes out |
| S4 | index.js `plainWord`, `refers` | A hidden value that is a plain word or a name as well is hidden where it stands, not everywhere in the file | The same weak password in a comment goes out |

Measured on 2.28 million lines of six public projects (24 December 2026): 7,787 lines changed, 3,844 of them
translations. Before, when the look of a value decided, it was 577. Nearly all of the difference is needless, and it is
the price of the rule.

What is reported as a secret is decided by a list of its own (formats.json `assigned`, `random`, `placeholders`).

## Run-time budgets (cost bounds, not decisions)

| Name | Value | Where |
|---|---|---|
| MOST_PARKED | 3 pairs | cli/verify/reach.js: windows left standing at places of the app that are not done with, so that nobody has to go there again; only while 1 GB and room for another pair stay free. The order and the count of the work are the same with none |
| SETTLE_BUDGET_MS | 2000 | engine/idle.js: longest wait for a page to finish reacting to input (v0.7: only work caused by the input counts) |
| OP_BUDGET_MS | 5000 | engine/check.js: one screenshot or similar browser operation |
| CHECK_BUDGET_MS | 120000 | engine/check.js: one check on one page |
| short timer cut-off | 1000 ms | engine/idle.js: longer timers are polling/autoplay, not a reaction |
| lookahead rounds | 3 | engine/state: learning rounds per hypothesis |
| hover triggers | 40 | engine/render-checks hoverContent: triggers tried per page |
| layer triggers | 30 | engine/render-checks layerFocus: triggers tried per page |
| probe page load | 20000 ms | engine/render-checks openProbe / layerFocus / selectChangesContext: loading the page copy |
| iframe Tab presses | focusable count + 5 | engine/check.js keyboardChecks: presses inside a frame before it is reported as a possible trap (review) |

Exceeding a budget is recorded (checkErrors) and never turned into a finding.

## WCAG numbers (from the standard, not chosen)

4.5:1 / 3:1 contrast, 24 px targets, 320 CSS px reflow, 200% text, text-spacing values (1.5 / 0.12em /
0.16em / 2em), 3 s audio, 5 s moving content: all from WCAG 2.2.

## Fix (`fix/`)

What the fixer decides by a number, a list or a name today. "Applied" means that it can decide whether an edit is
delivered as proven; everything else only shapes a suggestion or is a limit. Facts are at the end.

**Applied**

| What | Where | What can go wrong | What replaces it |
|---|---|---|---|
| Which checks measure the thing itself (colour, size, focus outline, tab order, underline of links in text) | fixers.js `MEASURED` | A list made by hand, by reading the checks. A check on it that measures less than it seems calls a wrong edit proven | Each check says itself what it measures |
| "The same colour, lighter or darker": hue and saturation kept as HSL has them, give or take the rounding to eight bits | color.js `sameTint` | A definition, not a taste, and a strict one: a designer may see two of the project's greens as one colour and this does not. Then the edit is handed over | The second reader sees before and after |
| A new focus outline is 2 pixels wide, 2 pixels away, in the colour of the text | fixers.js `fixFocus` | Visible, and perhaps not the project's look | The project's own focus style, seen on its other controls |
| Which rule removes the outline or sizes a target: the selector is compared with the element's tag, id and classes | css.js `selectorTargets` | The wrong rule; then the finding stays, and the edit is not delivered | The browser says it, as it does for colours |
| An element in a second scan is the same one when its tag reads the same without the attributes a fix sets, and the first 80 characters in it | prove.js `identity` | Two elements that read alike are one | Its mark |
| Whether the project has a translation function: names of seven libraries and how their calls look, three calls | agent/conventions.js | An edit of a model is turned down, or text goes past the translation | The graph: what the texts on the page go through |
| Which end-to-end specs run for a change: names of its files and pages in them | agent/gates.js `specsFor` | A spec that would have failed does not run | The graph says which spec reaches the file |
| Which snapshots of tests may be written anew: only lines where class names or single declarations changed, or an attribute a fix changed | agent/gates.js `snapshotEdits` | A line that looks like a declaration and is content is let through | The snapshot written by the fixed copy, read by somebody |
| Which parts of `npm test` are tests: the names of eight runners in its scripts | agent/gates.js `testSuites` | A runner nobody listed is not run; it is named in the report | Run every part, and see which one reports tests |
| A test that fails with all fixes and passes the second time is taken for one that fails by chance | index.js `gate` | A fix that breaks something now and then passes | The unchanged copy run as often |
| Whether a target's class rule is its own: the classes around it in the 3,000 characters before | fixers.js `fixTarget` | A size given to other elements too; it is measured, and pixels outside make it a suggestion | The browser says which rules match |
| Fix memory: the same attributes and markup, or the same lines within 40 lines, is the same case; two failures end a template | agent/memory.js | For measured kinds only, and measured again each time | The line that decides, by its mark |
| Without git: folders called `dist`, `build`, `out` and the like at the top are made by a build | copy.js `BUILT` | Somebody's own folder is not copied | Nothing: git says it |
| What a model may change: accessibility attributes, for colours and sizes also style and class | agent/validate.js | A right edit is turned down | Stays: it keeps a model from changing more than was asked |

**Limits**, said in the log or in FIXES.md: 2 explored states a fix is proven in and asked for its place in; 6 pages to
find which fix made something worse; 15 measurements for that; 4 rounds of measuring what is left; 4,000 pixels of a page
are compared; files over 512 KB are not read. Not said: of the files of a project the first 300 names go to the model that
repairs review and security findings, and 60,000 characters of a file (code.js).

**Only suggestions:** the last label within 600 characters before a field; the field's name for `autocomplete`; the page's
language from letter statistics over at least 200 characters; the names of icons, shown as what is drawn.

**Facts:** 4.5:1 and 3:1, large text from 24 px or 18.66 px bold, 24 by 24 px (WCAG 2.2); which tags of Vue, Svelte and
Angular are not drawn; how test runners print a failure.
