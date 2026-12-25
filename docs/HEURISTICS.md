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
| ~~H1~~ | dom-checks `link-purpose-unclear` | (Removed. Two lists of vague English link texts and one of price words. Every link is now a question to the judge, in any language: engine/decide.) This page said "review"; until now the code could also **fail** a link by these lists. | needs review, by an AI; without one: "not judged", with the number | see "The judge" below | – |
| ~~H2~~ | dom-checks `alt-is-filename`, `alt-is-generic` | (Removed. A list of words such as "image" and "spacer", and patterns of file names. What is left is a comparison: the text is exactly the name of the picture's own file. Every picture with a text is a question to the judge.) Here too this page said "review" and the code could **fail**. | needs review | see "The judge" below | – |
| ~~H3~~ | dom-checks `page-title-not-descriptive` | (Removed. A list of 20 English titles such as "untitled" and "react app".) The title of every page is a question to the judge, with the headings and the start of the text. | needs review, by an AI; without one: not judged | not counted yet | Count it |
| ~~H4~~ | dom-checks `instructions-rely-on-senses` | (Removed. A pattern of English words for colours, shapes and places.) All words of the page are read by the judge, in the parts its headings make; the finding stands where the quoted words are. | needs review, by an AI; without one: not judged | not counted yet | Count it; it costs about what the text of the page costs |
| ~~H5~~ | dom-checks `autocomplete-missing` | (Removed. 12 patterns of English label words, and one that left out search and coupon fields. In the fixer 11 patterns of field names, which wrote the token.) Whether a field has a valid token is read from HTML's own list of names. What it asks for, and about whom, is a question to the judge. The fixer proposes a token itself only for `type=email` and `type=tel`. | needs review, by an AI; without one: not judged | not counted yet | Count it |
| H6 | render-checks `languageOfParts` | franc thresholds: winner margin 0.9, declared language below 0.75 | page-level fail (3.1.1), parts review | not measured yet | Calibrate the thresholds on labelled pages; for parts, decision layer |
| ~~H7~~ | dom-checks `main-heading-misplaced` | (Removed without a replacement. It asked for a look when more than half of the text came before the h1, or another heading did. No criterion asks for that, and nobody had counted it.) | none | none | none |
| ~~H15~~ | dom-checks `error-field-not-identified`, `error-shown-by-colour-only` | (Removed. A list of English error words, class names that contain error, invalid or validation, and a rule that the marked fields share a class. It was not on this page before.) Every form is now a question to the judge, as it stands. | needs review, by an AI; without one: "not judged", with the number | see "The judge" below | – |
| ~~H16~~ | agent/operability.js, check `meaningful` | (Removed. 50 English words that say nothing when several controls share them, and any name without a letter. It was not on this page before, and it moved the readiness score.) Every name on a screen is now a question to the judge. | part of a score, by an AI; without one: no score for it, and the number of names not judged | not counted yet | – |
| ~~H14~~ | dom-checks `text-styled-as-heading` | (Removed. Eight price words, chosen sizes of 1.5 and 1.2 times the body text, at most 80 characters and 12 words.) What is measured is a comparison: the text is larger than the text after it, or as large and bolder. Every such text is a question to the judge. | needs review, by an AI; without one: not judged | not counted yet | Count it |
| ~~H17~~ | dom-checks `list-not-marked-up`, pictures as bullets | (Removed. A list of texts such as "bullet" and "arrow", and at most 24 pixels. It was not on this page before.) The same picture at the start of several lines is their bullet. | review | not counted yet | Characters and numbers at the start of a line are still a pattern: what a bullet looks like |
| ~~H18~~ | dom-checks `colour-only-groups` | (Removed. Eleven English colour words had to stand before the list, and it had to have three items or more in two or three colours. It was not on this page before.) Every list, table or row whose items differ in nothing but the colour of the text is a question to the judge. | needs review, by an AI; without one: not judged | not counted yet | Count it |
| ~~H19~~ | dom-checks `frame-title-unrelated` | (Removed. The title and the page in the frame had to share a word of three letters. It was not on this page before.) Every frame with a title is a question to the judge, with its picture. | needs review, by an AI; without one: not judged | not counted yet | Count it |
| H8 | render-checks `layerFocus` | "A layer = newly shown, exposed (not aria-hidden/inert) floating (fixed/absolute) element containing focusables, or a newly shown dialog/menu/listbox"; passes when the next Tab reaches it | fail (2.4.3), gated by policy | v0.6.1: 0/15 (old definition, which counted hidden and pre-existing layers) | Measure on real sites; this is a definition we chose, not WCAG's |
| H9 | dom-checks `table-without-headers` | Chrome's data-vs-layout table classification (itself a heuristic inside Chrome) | fail only when exposed as data table | not measured yet | It is what assistive technology is told, which is what users get; keep, but layout tables stay review |
| ~~H10~~ | render-checks `contrastOnPixels` | (v0.7: removed. The halo rule read the text-shadow style; v0.7 measures per character as ACT afw4f7 defines it: shadow pixels are background pixels, and the best-case contrast counts them.) | – | – | done |
| H12 | render-checks `fieldBoundary` | "Tight wrapper" = an ancestor holding no other focusable except buttons/labels and no text outside them; a button whose box touches the field (gap <= 1 px, sub-pixel rounding) makes a search bar -> review | fail / review, gated by policy | v0.6.1 (old rule): 2/11 | Measure on real sites |
| H13 | render-checks `pointerOnlyControls` | Effects compared by shared tokens (any shared navigation URL, shown/hidden element or state attribute = same function); one click point per element (own box first, then its own content) | fail (2.1.1 / 4.1.2), gated by policy | not measured yet (rule rewritten in v0.7) | Measure; lenient matching can only hide failures, not invent them |
| H11 | dom-checks `target-too-small` `uaSized` | Size-related property list compared with a blank document | review when browser-sized | not measured yet | Keep (it applies the WCAG exception's wording); measure |

## The judge (engine/decide)

What needs understanding is asked of an AI that `WRKR_JUDGE` names, not decided by words. It is given what a person has at
that place, never a guess of ours. Its answer counts only when every piece of text it quotes is really there. A finding says
that an AI judged it and what it went by. No question may fail a page: `engine/decide/judge-policy.json` lists the ones that
may, for one model and one wording, once they were counted without a false one and with a Wilson lower bound of 0.541. None is.

Without an AI nothing of this is found and nothing is passed: the report says how many links and pictures were not judged. A
finding only the judge makes is then "not re-checked", never "fixed".

What it costs: every kind of question on a page is a call of its own (20 items in one, 10 with pictures), and all calls of
a page go out at once, so nobody waits for one after the other. Each call repeats the same head, about 370 tokens
(characters divided by four). Whether several kinds in one call are answered as well is not known, so they stay apart.
`node bench/judge/cost.mjs <url>` counts calls and tokens of a page and asks nobody.

Counted on 25 December 2026 with Claude Haiku, run as a coding agent and not through the API (bench/judge, answers included):

| Question | Truth from | Cases | Wrong ones found | Right ones called wrong | The old lists: wrong ones told | The old lists: right ones told |
|---|---|---|---|---|---|---|
| Links, first set (its first round changed the wording) | who wrote them, or the W3C | 47 wrong, 53 right | 30 | 0 | 10 | 10 |
| of these the W3C's own | the W3C | 7 wrong, 13 right | 3 | 0 | 3 | 0 |
| Links, second set, never seen before | who wrote them | 40 wrong, 40 right | 31 | 1 | 1 | 13 |
| the same | a second reader | 41 wrong, 39 right | 32 | 0 | 2 | 12 |
| Pictures (the wording was changed after a first round) | who wrote them, or the W3C | 38 wrong, 29 right | 38 | 7 | 6 | 3 |
| the same | a second reader | 42 wrong, 25 right | 41 | 4 | 7 | 2 |

The cases were written by Claude Haiku. The second reader is another model (Claude Sonnet) that saw neither the first label nor
what the judge said, and its count is the one to go by. The two differ in one link and twelve pictures. Four of those are not
counted, for the judge or for the lists (p10, p15, p16 and p47): a file name as text on a page that lists files. Their writer
calls it right, the reader wrong. For users it stays at "needs review", where a person decides.

The table above is the first count. The heading of a link is taken from its own section since then (next paragraph), and all was
asked again on the same day, one answer of Claude Haiku for each (bench/judge/runs, `again`). The lists were not run again:

| Question | Cases | Wrong ones found | Right ones called wrong | Against the second reader |
|---|---|---|---|---|
| Links, first set | 47 wrong, 53 right | 24 | 0 | has none for this set |
| Links, second set | 40 wrong, 40 right | 33 | 1 | 34 of 40, 0 of 39 |
| Links, third set, never seen before | 35 wrong, 40 right | 11 | 0 | 11 of 33, 0 of 42 |
| Pictures | 41 wrong, 19 right | 41 | 0 | 35 of 35, 0 of 19 |
| Forms: is the wrong field named in words | 31 wrong, 49 right | 29 | 0 | 26 of 26, 0 of 46 |
| Forms: is colour all that shows it | 10 wrong, 15 right | 10 | 0 | the same |

The pictures' 0 is not to be read as better than the 7 above. Three of the cases had two photos mixed up: their label said right
and was wrong, as the second reader had said and a third one saw. Seven more are counted for nobody now: "Arrow" for a picture of the
word MORE (two), "Arrow" or "Icon" for an ornament beside words (four), a chart with five bars whose text speaks of four. Counted
as their writer labelled them, six of these are right ones called wrong. The forms were all made for this count, none is of a real site.

What it let pass among links was nearly always the same: "Read more" under a heading such as "News", which it took for enough. The
question was changed after that: what is behind the link is said first, and the words have to name that. The same three sets again,
Claude Haiku, one answer each (bench/judge/runs, `links`):

| Question | Cases | Wrong ones found | Right ones called wrong | Against the second reader | Wrong ones found with the old words |
|---|---|---|---|---|---|
| Links, first set | 47 wrong, 53 right | 37 | 2 | has none for this set | 24 |
| Links, second set | 40 wrong, 40 right | 37 | 2 | 37 of 40, 1 of 39 | 33 |
| Links, third set | 35 wrong, 40 right | 28 | 0 | 28 of 33, 0 of 42 | 11 |

All three sets had been seen when the words were changed. This says that the new words are better, and nothing about people's pages.
Four of the 20 it let pass are the number of a document or an article ("Reference: DOC-2291"). For somebody who holds that number
it names exactly one, their writer says it tells nothing, and the second reader agrees with the writer on the one it saw. The runs
mark them as disputed, and `count.mjs` leaves them out (102 of 118 instead of 102 of 122). The two in the first set that it
called wrong were ours: the name of the book stood in a header over three columns, and only the first column was given it. That is repaired and not asked again.

Asked without the heading, it finds 110 of the 122 and calls 28 of 133 right ones wrong. To ask without it first and end at "it is
said" was considered, because the answer could be kept for more pages, and dropped: three links that promise something else than
their address passed without the heading and not with it.

Whether the names of controls say what they do: of 440 names on 19 screens Claude Haiku called 49 empty. A second reader, asked blind,
agreed on 30 of them, and on 68 of 71 it had let pass. The 19 were filters and numbers of pages, asked without what they stand under. That
is given now: what a control lies in, the heading and the text before it, the names beside it (300 characters of each). Not counted again yet.

A heading is given for what stands in its section, and the page's own elements say where that ends: a landmark, a sectioning
element, a cell, a dialog, an item of a list. The footer of a page does not belong to the last heading before it. On a page
built of plain `<div>`s nothing says where a section ends, and the last heading before the link is given.

On the five pages of the W3C's demonstration it found one of three wrong links, the lists two.

Chosen numbers: 300 characters to each side of an element are given, 20 links or 10 pictures go into one call, and at most 40
pictures of a kind are looked at on one page (the rest is counted as not judged). A form, a list told apart by colour and a part of the page's text are given
whole or, over 6,000 characters, not at all, and are then counted as not judged: a part could lack the answer. The first number bounds what is sent; 40 links
in a call was tried and answers slipped to the wrong number.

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
  case short of certain. Three rules, each listed there with the condition it measures: F55 focus
  removed on focus; F16 an endless `<marquee>` that nothing stops; an `<li>` with a list marker outside any
  list. (Four more, two for links and two for picture texts, rested on lists of words and lost their right to
  fail on 25 December 2026.) Fixture `bench/fixtures/wrkr-detection-3` holds each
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
| V2 | reach.js | What was done before is done again where it meets something it has not met: two things that were not together before (pairs, not all combinations), or one more kind of thing the app keeps. Of those equally near to the change, the one that meets most that is new for the work it takes | A break that needs three independent things at once can be missed |
| V3 | reach.js | 30 tries in a row with nothing new end that kind of action, for as long as it has the same reason to be done (the number measured for reveal.js) | The same |
| V4 | reach.js `sample`, `offers` | What is typed: values that can be told apart, those the change names, and up to 20 entries of each table it looks things up in; a field too short for that is filled whole | A break behind another value is missed |
| V5 | data.js | A folder git ignores that holds code (js, ts, css, html, wasm and the like) was made by a tool from the sources of the change; neither version gets it unless the app does not come up without, and then both get the same, and that is said | A change that only shows in such code is not seen; the note says so |
| V6 | reach.js | What has no known way to the change is done again too, when nothing better is left of the work | Costs time, up to the limit. Whether it finds anything the known ways do not is being measured (`walks` and `first_seen` in the result) |
| V7 | reach.js | Order: what the graph says leads to the change, the shortest way first; then what has no known way, on the page where the change is most at work before the others | What stands last is what the limit cuts off |
| V8 | walk.js `gather` | Differences from the same changed line and of the same kind (text missing, new or other; controls; address; request; error) are one finding with the other places under it | Two breaks one line causes in the same way are told as one, with both places |

What is not seen: on Windows and macOS, a file outside the project that both versions write to and no settings file names
(on Linux the system tells). A server both use is found by its open connections, when the walk begins and when it ends:
one that is opened and closed again in between is missed.

A server both versions share that this project has allowed to be changed (`verify: { may_write: [...] }`, addresses on
this machine only): what one version does the other finds there. A difference counts when one version shows it in all of
its runs and the other in none. So what a version saved itself is compared, and a number both of them raise (likes on
one article) is not.

Limits, said in the notes when they cut something off:

- 5 changed pages are walked. 300 units of work a walk (an action 1, opening a page 4), a third of that signed out.
- By the clock, so a slow machine sees less: 300 s a walk, 60 s to confirm what it found.
- 256 MB of data git ignores is copied.
- 2 times the same action may bring a page down; then it is not done again.

Limits that are not said, because nothing is held against a page for them, or they only bound one look: a page that does
not answer for 10 s is given up, one action may take 90 s with all its waits. What is waited for longer than
10 s is not waited for again; two versions that wait for different answers are not compared (that is said), two that wait
for the same, or that go on moving by their own clock, are. After an action the page's clock goes on to the next mark, 20 s apart, and stands still
while a server or the browser is at work; what nobody has been at work on for a quarter of a second waits for the clock.
200 runs of one changed place are looked at an action, 400 parts of one value, two wrappers of a library around a
function; a worker silent for 3 s is not waited for again; 2,000 timers fire in one go.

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
| A plain colour written in a rule (no name of the project) becomes the nearest one that can be read, with the same hue and saturation | fixers.js `fixContrast` | Nobody is asked whether another colour of the project belongs there | The two readers, as for a named colour |
| Colours with a name are decided together: one question for every line that gives a text its colour by a name alone. The AI says the names; the value of a new one is computed, the nearest that can be read at every place that takes it, and in a theme where nothing was found it gets the value the old name has there | fix/agent/shared.js | A name the AI takes can be the wrong one: the second reader is asked for each line, as before. A colour put together in another way than one name (a fallback, a function) is asked about by itself. Several answers in one are lost together when the answer does not come | Counted on projects whose authors named the colours |
| A plain colour where the project takes a named one, and a new value for a name that is used elsewhere, are never applied: a person gets them, with the project's own colours that can be read there | fix/agent/index.js `look` | The names come from the browser. What the edit writes is read from its text by pattern: a colour made another way (a function, a preprocessor) is not recognised, and a second reader decides on it as on any other | The colour of the repaired page, asked of the browser with its names |
| The text of a picture: one reader sees the page with and without it, another finds the picture by the text | fix/agent/pictures.js | Both can be wrong in the same way; a text can fit its picture and still leave out what matters there. They look at the first place of the line only: at the others it is the same picture, and what stands beside it may differ. The only picture of a page, one line that shows different pictures, and a place where it could not be seen, are handed over | Counted on pictures whose authors wrote a text |
| What the control does is compared, for a name, at every place its line draws it: what it leads to, or else the words that say what was seen | fix/press.js `kindOf`, fix/agent/index.js `names` | Two places that do the same and show other words are taken for different, and a person gets the name. Only pages that were visited are places | Nothing: it errs to the side of asking a person |
| A name gets a second try when a reader takes the first for something else | fix/agent/index.js `names` | With two things to pick from, a name that says nothing passes one of two tries three times in four. How many things there were, and that it was the second name, stands beside "proven" | Counted with planted wrong names (fix/bench/planted.mjs) |
| The main part of a page: a reader picks, from the words of its parts, those the page is there for; the repaired page has to hold these and none of the others | fix/agent/parts.js | The reader can pick wrong, and gets the first 500 characters of each part. Parts are what the page shows when it opens; two that say the same are one. A part without words, and a page of one single part, are handed over | Counted on pages whose authors wrote a main part |
| Source lines shown to the model around each place the parts of a page are written at: 6 | fix/agent/context.js | What it needs stands further away; then it answers that a person is needed | The whole component, read by the graph |
| An `aria-label` that differs from the text shown goes when a reader finds what the control does from that text alone | fix/agent/index.js `shown` | Only controls on visited pages are tested; a shared component can be used elsewhere without text, where that was its only name. The report says so | More pages visited, or every use of the component read in the source |
| A new focus outline is 2 pixels wide, 2 pixels away, in the colour of the text | fixers.js `fixFocus` | Visible, and perhaps not the project's look | The project's own focus style, seen on its other controls |
| Which rule removes the outline or sizes a target: the selector is compared with the element's tag, id and classes | css.js `selectorTargets` | The wrong rule; then the finding stays, and the edit is not delivered | The browser says it, as it does for colours |
| An element in a second scan is the same one when its tag reads the same without the attributes a fix sets, and the first 80 characters in it | prove.js `identity` | Two elements that read alike are one | Its mark |
| Whether the project has a translation function: names of seven libraries and how their calls look, three calls | agent/conventions.js | An edit of a model is turned down, or text goes past the translation | The graph: what the texts on the page go through |
| Which snapshots of tests may be written anew: only lines where class names or single declarations changed, or an attribute a fix changed | agent/gates.js `snapshotEdits` | A line that looks like a declaration and is content is let through | The snapshot written by the fixed copy, read by somebody |
| Which parts of `npm test` are tests: the names of eight runners in its scripts | agent/gates.js `testSuites` | A runner nobody listed is not run; it is named in the report, and beside every proven fix | Run every part, and see which one reports tests |
| Whether tests ran is read in what the command prints, in the forms of the runners we know: names of failures, and the whole line in which jest, vitest, node, mocha, playwright, pytest and cargo count their tests | suite.js `readRun`, `outcome` | A program that prints exactly such a line and tests nothing is believed. A runner that prints in another form: "no test could be read", so its tests count as nothing, neither passed nor a gate. Windows ends a missing command like any failure, so there it is told the same way | The runner's own report as data, where it writes one |
| Whether the test an AI wrote for a fix ran at all before it: node names a file it could not load as one failed test with the name of the file | code.js `runTest` | A test whose name ends like its file is taken for one that did not run, and proves nothing. Where pytest is not installed a Python test runs as a script: its exit code and the kind of its last error are all there is | The runner's own report as data |
| A test that fails with all fixes and passes the second time is taken for one that fails by chance | index.js `gate` | A fix that breaks something now and then passes | The unchanged copy run as often |
| Whether a target's class rule is its own: the classes around it in the 3,000 characters before | fixers.js `fixTarget` | A size given to other elements too; it is measured, and pixels outside make it a suggestion | The browser says which rules match |
| Fix memory: the same attributes and markup, or the same lines within 40 lines, is the same case; two failures end a template | agent/memory.js | For measured kinds only, and measured again each time | The line that decides, by its mark |
| Without git: folders called `dist`, `build`, `out` and the like at the top are made by a build | copy.js `BUILT` | Somebody's own folder is not copied | Nothing: git says it |
| What a model may change: accessibility attributes, for colours and sizes also style and class | agent/validate.js | A right edit is turned down | Stays: it keeps a model from changing more than was asked |

**Limits**, said in the log or in FIXES.md: 2 explored states a fix is proven in and asked for its place in; 6 pages to
find which fix made something worse; 15 measurements for that; 4 rounds of measuring what is left; 4,000 pixels of a page
are compared; files over 512 KB are not read.

**What a reader is shown** (not said in the report): 12 pictures of a page to find one among; 30 names of other controls;
6 uses of a named colour; 80 characters of a text beside, a heading or a label; 2,000 characters of a page for its
language; 500 characters of each part of a page (160 for the model that writes); answers of 1,000 to 3,000 tokens. With less to pick from a wrong text is found by chance more easily: among 12
once in twelve, among 2 every second time. How many there were is in the report.

Said at the start of a run, with how long it may take at worst (fix/time.js), and ended earlier by `--max-minutes`: 120 seconds for pressing the controls without a name on a page, and as many for the others; what was
not pressed is counted there. 120 seconds more go to the other places the same line draws them at; one that was not reached is
not known, and its name goes to a person.

Said where it happens: a finding's element is looked for where it stood when it was found, and has to read the same there (its words;
without any, its attributes and what is inside it). Class and style may be other ones, when the one we look for stands nowhere else on
the page; in a build with repairs also the attributes the repair changes. When another element stands there, none is taken instead.
Of a translated project every place that holds a name the component uses is shown, with what it lacks.

Said beside the word "proven", or in FIXES.md, because nothing guards against it:

- Each control is pressed only on a page just opened. What a second press does (a switch that goes back) was not seen.
- Requests that only read (GET, GraphQL queries) are really sent to servers elsewhere while controls are pressed. The servers are named.
- What a page's worker says into a socket is not held back. Requests that change data, beacons and the page's own sockets are.
- Where the keyboard may get to a control now, Enter is compared with the pointer. When that could not be done, the fix is still proven, and that nobody could look is said.
- Whether a colour the rules chose is the right one. It is one that can be read.
- A colour a model wrote, and the text of a picture, are judged by the second reader at the first place they show.

"The colour that most of the screen has" is the most frequent one in a picture of the window, exact to the bit: on a page of
photographs that is hardly a background.

Not said either: of the files of a project the first 300 names go to the model that
repairs review and security findings, and 60,000 characters of a file (code.js).

**How often the second AI is wrong** is counted for names only (fix/bench/planted.mjs). For the rest nobody has counted, so "proven"
rests there on a reader whose mistakes have no number. This is how it would be counted. Nothing of it is built.

- *It is shown what was written* (the text of a picture, the name of a field): wrong ones are planted by lot, as for names. A
  picture gets the text of another picture of its page that looks different, a field the name of another field of its form. The
  product's own question is asked, the right one and the planted one never in the same call. Counted: planted ones let through, right
  ones refused, and among how many things it could pick. Two pictures can share a text, so a reader who does not know which is
  planted first says of each pair whether the text fits both; those pairs are left out. A swapped text is an easy mistake. The hard
  one, a text that fits and leaves out what matters there, has to be written by somebody else than the builder.
- *It is not shown what was written* (the purpose of a field, the language, the main part, whether a picture needs a text): there is
  nothing to plant, because its answer does not depend on it. What goes wrong is that the writer and the reader make the same
  mistake. So the authors' own value is taken away in projects that have it (`autocomplete`, `lang`, `<main>`, `alt=""`), as
  fix/bench/unname.mjs does for names, and the fixer repairs it. Counted: called proven and the same as the authors'; called proven and different; handed to a person.
- Authors are wrong too. Every "different" goes to a third reader who is not told which is whose, and both counts are kept, against
  the authors and against that reader. Each kind has its own number, never one for all, with how many cases it rests on.

**Only suggestions:** the last label within 600 characters before a field; `autocomplete` from the field's type (email, tel); the page's
language from letter statistics over at least 200 characters; the names of icons, shown as what is drawn.

**Facts:** 4.5:1 and 3:1, large text from 24 px or 18.66 px bold, 24 by 24 px (WCAG 2.2); which tags of Vue, Svelte and
Angular are not drawn; how test runners print a failure.
