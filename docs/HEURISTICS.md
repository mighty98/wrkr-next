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
same steps are done twice more on both, in windows nobody has used. These decide where to look, in what order, and when
to stop.

| ID | Where | What | Effect |
|---|---|---|---|
| V1 | held.js | Numbers and lengths the changed code holds count as none, one or many, and as below, at or above a number the change names; a text counts as itself when the code says it more than once, else as data | When a state is new and worth going on from. Two states taken for one are not both looked at |
| V2 | reach.js | What leads to the changed code (the code graph says so, or it was seen to run it or to change a value it reads) is done again where it meets something it has not met: another setting, or another kind of value kept. Everything else is done once, and once for all that is alike and answered by the same code | A break that needs two independent things at once can be missed when each was met without the other; so can one behind the second of two alike things when the first does not come near the change (how many were left out is said) |
| V4 | reach.js `sample`, `offers` | What is typed: values that can be told apart, those the change names, and up to 20 entries of each table it looks things up in; a field too short for that is filled whole | A break behind another value is missed |
| V5 | data.js | A folder git ignores that holds code (js, ts, css, html, wasm and the like) was made by a tool from the sources of the change; neither version gets it unless the app does not come up without, and then both get the same, and that is said | A change that only shows in such code is not seen; the note says so |
| V6 | line.js, goals.js | A changed line of either version that has not run is gone for: what the code graph says is asked on the way, what the page has there now, and the step that changes it (seen to before, or the code says so). A way that was gone and did not lead there is not gone again; with no way known, what the function around the line asks and what was seen to change it lead on | A line nobody gets to is named with what it still needed, and one that ran only with values for which the old and the new code give the same is named too |
| V6a | goals.js, `behind` in engine/graph/reaches | A changed line that ran and gave the same is done again until the conditions on it, and those of the project's functions it calls, came out both ways. What would take more steps than a walk has (300) is not begun, and is named with how many it would take | A condition that never came out one way is named in the answer of the line; one deeper than the functions the line calls itself, in a loop, or that cannot be asked without calling something, is not |
| V6b | answers.js | A condition the change itself wrote that came out one way only: the change counts as checked in part, and the result is not a pass. One behind it, in what the changed lines call: the line counts as checked, and the headline says how many such cases were not met. A line that ran, and where nobody can say whether what stands there now gives the same as what stood there before (it could not be worked out, or no one expression stands for the other), counts as not judged, and the headline says how many of the changed lines are | A break behind a condition further down than that is in no headline. A line that is only new, where nothing stood before, is not among those not judged: there is nothing to hold it against |
| V6c | trial.js, `formula` in engine/graph/reaches | Where the old and the new expression of a line give something else is searched for by running both, as they are written, in an empty window in which only the language itself is in reach: for the values the page had there, the numbers and words written in the two, the numbers next to all of these, no text, no entry, one entry and twice as many; first one value changed, then two. The time for it is one second. A value that is found is gone for on the page | None of these numbers decides what is true, only how far was looked, and the sentence says it: how many tries, with which values, and that the time was over where it was. That there is no such value it never says. One that was found and that nobody was seen to reach may be one that can never come: it is no alarm, and the headline names it. A part of an expression that cannot be worked out as a whole only leads the walk; it shows nothing |
| V7 | reach.js | Order: the changed lines that have not run (V6); then a state where the versions hold something different that no screen has shown; then what nobody has done before what was done, what has a way to the change before what has none, what takes the fewest steps to get to, and as it stands on the page; last of all what lies beyond a difference that was already seen. On the way to a line, what stands in the same row of the page as the step the answers are of comes first | What stands last is what the limit cuts off |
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
this machine only): what one version does the other finds there. A difference counts when one version shows it in all of
its runs and the other in none. So what a version saved itself is compared, and a number both of them raise (likes on
one article) is not.

Limits, said in the notes when they cut something off:

- 5 changed pages are walked. 300 steps a walk (opening a page is one; steps on the way to a changed line are not counted), a third of that signed out. The 300 were chosen, not measured; of 273 walks since then half took 19 actions or fewer, nine of ten 280 or fewer (those on the way to a changed line counted in).
- The pages that use the changed code are looked for along the app's own links until one is found where it is at work (pages.js). It ends before that when every link was opened; when pages were found that read the code in and a round of four more had no button, field or link in a place where no page before had one, and no new kind of address; or with the time of a walk. The last two are said, with how many links were not followed.
- Of what the changed code holds, 400 parts of one value, 200 runs of one place after a step, 500 entries of a list a condition asks and 20 entries of a table for a field are looked at. It decides which step comes next.
- A question in a window of the browser gets one answer: yes, and to a question for a text what it suggests or "Sample item 9".
- By the clock, so a slow machine sees less: 300 s a walk (`--max-minutes`), 60 s to confirm what it found. The 300 s were chosen, not measured; of 170 walks on small apps since then, half were over within 8 s, nine of ten within 66 s, the longest that ended by itself took 211 s, and 11 were ended by it.
- The same number ends a verify of which nothing comes any more, no step, no line, no answer of its program (watch.js): a program of its own does the work, another looks on, ends it and has it said what was reached. That is a fault of ours and said to be one; what was seen and not looked at a second time is a note, never a finding.
- 256 MB of data git ignores is copied.
- What brought a page down is named, and not done again.
- Of things alike on one page, answered by the same code, 31 are looked at. Where the first one did not come near the change, the others are not tried.

Limits that are not said, because nothing is held against a page for them, or they only bound one look: a page that does
not answer for 10 s is given up, one action may take 90 s with all its waits. An answer that does not come within 30 s is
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
come. After each action both versions have to stand at the same moment; if not, the action is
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

What two pages show is compared whole: every line, every control with its name and what stands in it, every error, every
request that was held back. Only what is told is made shorter: 12 of a kind and how many more there are, a long text around
the place where the two part.

What is not read is said, with what it is and where (parts.js, "a drawing (Votes) on / was not looked into"), first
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
| held.js | 400 parts of one value (said) | Only a help for the order of the walk: a hidden difference behind that is not carried on to where it would show |
| guests (six languages) | Fields a language keeps private, and the order of the keys of a JavaScript object | Said: "the same but for their private fields". It is no finding, and the result is neutral |

## What two calls gave (drivers/)

A function the change reaches is called on both versions, and what the two gave is compared whole: the value, what it
printed, what it left in files and in its arguments, what it asked of the functions it was given, what it sent out (a
request with its address, method, headers and text), and what it left behind in the world: what the project's files give
out, the fields of its classes, names of the whole program, the environment. What a file holds when it is loaded is its own
doing, and none of the one that asked for it. The headline says all this in one line, and never just "the same". A long value is kept
short with a mark (a hash) of the whole, so a difference behind what is kept is still a difference, and is told as one
"after the first 20,000 letters". A name that a program makes up anew each time (the address of an object in memory) is
given a number by the guest that knows it for one, in the order of asking. Nobody looks for such names in a finished text.

Each changed function and each difference ends in one of these, with the reason (ends.js): told, judged as meant, open,
or the same. What got none is told as lost, a fault of ours.

"The same" is said of a function only when the change in it ran in a call that came to an end, on both versions, and nothing in
the answer was unread. What changed is the difference of the two trees that the grammars of the graph read (marks.js): a node that is
on one side only, or the smallest one around what is not alike. Two texts with the same tree differ in form alone, and nothing
else counts as no change. Each value in what changed has a mark in the text that a guest loads, and the guest says which were passed.
So `a && b`, `a?.(b)` and what stands behind an error are told when they were never worked out. What is compared are the answers of
the code without marks; where the code answers otherwise with them, what ran is not known, and it is open. A line that no call ran is
told. Anything open makes the result neutral: nothing found, but so much was not compared.

Python has no marks: it says of each instruction where it stands and when it runs (`sys.monitoring`, 3.12 and later; before that,
which changed lines ran is not known). V8 can say it for blocks only. It counts `JSON.parse(text).rate * 10` as run also when the
parsing failed, and Node 22 refuses to ask it under the permission model. So JavaScript has marks.

Some of what a call does can be seen, but nobody here can tell whether it matters: what a file keeps to itself, what a library
that is not there was handed (a stand-in takes its place), how long a call waits. Where that is not alike there is no finding, and
not the same either: it is open, and named. So is a changed file of a kind that nothing here compares.

What a call is kept from here (a program, a file outside the temp folder, a connection to anything but what the program itself listens with, be it a port, a file or a pipe) is noted by the guest where it happens.
What the call had asked for until then is compared, with the text of the request that was refused. Its answer, an error and all
it did after that may come from the refusal, also when the code catches it. So they are not compared, and the call is open.

A call is over when what it left for later is done too (a timer, a thread, a task). The clock moves on by the same each time it is read, and to
the next timer when nothing is left to do but wait. What differs is called again with other random numbers: what is not the same on one version is
chance, is taken out of the comparison, and is said. The name of a function that is given back is shown and not compared.

What a test is, the tool that runs it says (engine/graph/tests.mjs). No name of a folder decides it.

How the tests are started, the project says (ci.js): the first command of its own GitHub checks for Linux that starts the tool, with what it gives
it. A command that needs what only GitHub or a shell knows is not read. Where there is none, or it does not start here, the project's settings alone
say it. Where that does not start either, it is said with the tool's own last words.

Limits. Each is said when it cuts, with how much it left out:

| Where | What |
|---|---|
| run-calls.js | The time decides how much is called: 5 minutes (`maxMinutes`), half of it for the project's own tests. First what no test came to, and of that what the project's code calls the most. What was not come to is counted; a function of another file up to 3 calls away from a changed one that no export of its own file leads to; of the differences of one function, the first at each place is judged, at most 3, the rest stays open; sequences of calls: 8 functions of one object, 60 s for an object, 90 s together |
| run-calls.js, calls.js | What a function is called with is a choice: at most 200 inputs, made of what the project itself calls it with (24 calls), what it reads of its arguments, and the values its code names. That there was more to try is said |
| run-calls.js | 4,000 files are read for calls, none over 400,000 bytes; 60 tests are run to see which functions they come to, those that lead to the file by the graph, the nearest first; 12 of them are asked for one function, 3 calls of each |
| calls.js `PLACES`, play.js `HELD` | Of what a function is given, the first 32 places (fields, entries) are varied, one and two at a time; of the texts and numbers that a state holds, the first 50 are passed on in a sequence |
| written.js `FAR`, `HEIRS` | A function that others may not use is followed over 3 calls to those that use it, and one of a class through 2 of the classes made from it. What uses a function is looked for during 5 s, and 2 s for a test; how much was left is known to the graph, and said |
| guests.js | A call has 3 s, a probe 9 s, a step of a sequence 1 s. JavaScript that never waits cannot be stopped from inside: when nothing is heard of a call for 10 s, its guest is ended. A call that comes to its end on one version and not on the other within that time is open, with both times, and no finding: the limit is ours. The same holds for a file that is not loaded in time. All else that a guest is asked at once has 150 s, the loading of the file with it; where the other version has loaded, ten times as long as that took, and at least 30 s |
| marks.js `MOST_PAIRS` | Two lists of more than some 2,000 parts each, with changes at both ends, are not compared part by part: all of the list counts as changed, and has to have run |
| play.js | Sequences of up to 3 calls, each function once more at the end |
| ways.js | 15 s for the ways through one function |
| guests | 20 timers of one call and 250 ms for all else it leaves for later. Then it is said to go on. Where the time ended the wait, only the answers are compared |
| guests.js `SEEDS` | A difference is a finding when it is there in 8 tries, in every language, each with other random numbers, another time it begins (47 days, 5 hours, 13 minutes and 7.123 s apart), another speed of the clock and another number of threads. Where two things can come out, 8 tries that agree by chance on both versions are one in 32,000. What is the same in the first try is not tried again |
| guests.js `clockOf` | The clock moves on by 0.01 to 0.3 ms each time it is read, and by what is waited for. Code that waits by asking for the time comes to its end; a call that asks more than some 100,000 times may run out of its time, and is open |
| guests.js `COMPLAINT` | Of what a guest wrote to its error stream before it stopped without a word, the last 2,000 letters are told |
| guests.js `MOST_OF_TESTS` | 20,000 parts and 1,000,000 letters of each value that a call in one of the project's tests was given or gave. What is larger is said not to be read whole |
| suite.js, guest.py `Suite` | The first run says which tests come to the change. No further test begins once those that came need the time that is left, as they run three times more. One test may take half of the time that is left, then it is stopped and named. Writing down what goes in and comes out takes no more than half of the tests' time in all, and one function in one test no more than half of what is left of that; the first call of each is always written down. How many were not is said |
| guests.js `MOST` | 1,000,000 parts and 32,000,000 letters of one answer. What is longer cannot be compared to its end |
| call-runner.cjs | What Node refuses to the whole guest: a library in machine code, `node:sqlite`, a link, `fsync` and changes through an open file (`fchmod`). Whether it does is tried once, with this Node: one that lets a change through is not used. An answer without them is said not to be whole, and a file that does not load without them is not checked |
| guests | 50,000 parts and 1,000,000 letters of each thing that a file or a class holds are looked at after each call. What is larger is named, and the answer is open |
| guests | What goes through a connection that is no request (a mail server, a database) and is refused, and what is written bit by bit to a file outside the temp folder, is not known: the answer is open |
| guests | What is refused in the call's own folder and on this computer too, though it would do no harm there, as nobody tells the guard where it leads. Java: links, a dump of the memory, its store of settings (`Preferences`), a socket that is a file, `ftp`. PHP: links, a socket that is a file, writing along the include path, a stream wrapper put back, each connection, also one to what the program itself listens with. Go: whatever changes something and is asked of the system by its number, or by another package than Go's own (`golang.org/x/sys/unix`), and what is written, started or connected while its packages are set up. Python: a link of Windows made with `_winapi`, SQLite's `attach` with the name given apart. In all languages the lookup of a name. A call that does it is open, with that reason |
| call-runner.cjs | What stands beside the bytes of a list of more than 1,000,000 of them |
| guests | 300 entries of something that is made while it is read (an iterator), 5,000 questions of one call to what it was given, 5,000 things it hands to code outside the project (`outward`; where there are more, that is said) |

Limits that are not said today:

| Where | What | Effect when it cuts |
|---|---|---|
| guest.php | What PHP itself complains of (a warning, a notice) and no handler of the project takes | It is not shown, and not compared |
| guests | What is left for later: a virtual thread of Java, a timer of Go that is set again (`Timer.Reset`) after it went off or was stopped, what PHP does when an object goes away | It is not waited for |
| guests | What a call changes where no name leads to it: in installed libraries, in the modules of the language itself (a log level, the sockets kept open; in JavaScript the built-in classes are looked at), and in JavaScript and Go what a function holds of the one it was made in (neither gives that out) | Where the function gives nothing back, and nothing else it did was seen, it is open: "it gave nothing back, and nothing it did was seen". Where it gives something back too, it is taken for the same |
| guest.go | What a package further off than the ones it imports holds, and how long a call sleeps | The same |
| marks.js, Go | Only the right side of `&&` and `\|\|` has a mark of its own, else the statement | A statement that is broken off by a panic, which is caught further out, counts as run |
| guest.py | A library in machine code is not loaded when its file, or that of a library it needs, takes one of the functions that send something to an address (`WAYS_OUT`). What it writes, and what it loads while it runs (a driver of ODBC, `ffi.dlopen` of cffi), nobody is asked about. | It writes there, or connects through what it loaded, and nobody says so |
| guest.py | Not in such a table: a call of the system that a library makes by its number (`syscall`, io_uring, C or Go that is linked in whole), what a framework of the Mac sends, and the parts of Windows that other parts of Windows lead to. `syscall` itself is not looked for, as it also stands for harmless ones (chance, waiting) | A library that connects that way is loaded |
| guest.py | That a library can connect does not say that it does: one that has OpenSSL in it can (cryptography), and one that reads XML from the web (lxml) | What uses it is not compared, and that is said. Where the project or another library goes on without it (`try: import`), every answer of the file is compared only in part |
| guest-go.js | In a library of the project: machine code written as bytes that asks the system itself, and an inner function of Go's `runtime` reached by `go:linkname` (Go 1.23 and later allow few). A system call in its assembler is looked for by its name, and the package is not called then | The same as in the first row on guest.py |
| guest-java.js | Annotation processors run when the project is compiled, and nothing holds them. Not compiled without them where that works too: with Lombok's `@EqualsAndHashCode` a class compiles without, and then two equal objects are not equal | Said in SECURITY.md and README.md |
| guests | What a file is refused while it is loaded is said with each of its answers. In PHP not where a call loads the file | |
| Guest.java | A function in C is refused by Java itself, with an error of its own (17 to 23) | An answer with that error does not say that it comes from us |
| guests | PHP: the numbers `var_dump` prints of objects, and the lines in the trace of an exception that is printed. Python: an address in a text the code made itself | Such an answer can differ without a reason in the code, or is said not to be the same twice |

What holds called code back. The inputs of a call are chosen by nobody, so it could do harm. A language is called only where one
place in it is asked before a file is changed, a program started and a connection opened. Where there is none here, nothing in it is
called, and the change is open with the reason. No list of dangerous functions stands in for such a place: where something is
listed, it is what is known to be harmless, and all else is refused.

| Language | The place | What is listed |
|---|---|---|
| JavaScript | Node's permission model, for the whole process: files, programs, threads, libraries in machine code (`.node`). It does not ask about connections and signals: for those the guest stands before Node's own functions | |
| Python | The audit events (`sys.addaudithook`), which no code can take away again | `HARMLESS`: events that change nothing. Any other ends the comparison. One function that raises none before 3.14 is named (`_posixsubprocess.fork_exec`). `WAYS_OUT`: the functions of the systems that send something to an address, looked for in the table of a library in machine code |
| Java | The SecurityManager, in Java 11 to 23. Later ones have none: the running Java is asked, not its number. It refuses a library in machine code; for functions in C, Java's own setting does (`--enable-native-access`) | `HARMLESS`, `OWN`: permissions that change nothing |
| PHP | Its own settings: a function that is not known to be harmless is not there (`disable_functions`), nor is an extension; all files go through the one way of PHP to a file, where the guest stands | guest-php.js: the harmless extensions and functions, of all that PHP says it has |
| Go | Linux on amd64 and arm64 only. The standard library, built with a gate where all of it goes down to the system (`Syscall` and its kin): let through is what reads, concerns the program alone or goes on with what was opened before; the functions for files, addresses and programs ask before; all else is refused with its name. It is shut from the first moment of the program. A package with code in C is not called | The list of what is let through (`LETS`): facts of Linux. A version of Go where one of these places is not found is not called |
| Ruby | None: not called yet | |

It is a guard against accidents, no wall, and the README says so: but for what Node's permission model holds, the guard is in the program
that it guards, and code that knows its names can change it. held.test.mjs goes every way we know in each language and then looks
at the world: is the file there, did the program run, did the listener hear anything. Where one version was kept from something and
the other was not, what is not the same in their answers, or that one does not load, says nothing about the change: it is open, with
what it was kept from.

Names that stand in the code, as facts of another program: in call-runner.cjs, what Electron has only in its renderer; in
run-calls.js `TEST_CALL`, the functions a JavaScript test case is written with (it only picks the lines the AI is shown).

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
| G18 | ways/index.mjs | The Behavior Book still has an answer of its own to what a test is, by the name of the file | It and the review can say different things of one file |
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
| LOOKING | 60 s | cli/verify/data.js: how long PowerShell and netstat (on a Mac ps and lsof) have to say who is connected to what; it takes less than one second. Then both are ended, it is not known which servers both versions use, that is said, and nothing that changes data is sent |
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
