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
files of both come first. Files beyond it are left out. A changed file is left out in both versions or in none, so that this
does not look like a change; another file can be open in one and not in the other. The user reads that not everything that
uses a change was looked at, and that requests were not compared with their routes, and no finding between two sides is told
then. A changed file that could not be opened, for this or because it is too long, is named. What seems to be gone or
not to fit is found all the same. In JavaScript, TypeScript, Python, Go and Java it is told as certain where every file that can
have the name was read, also one that there was no room for in the graph: its text is read again (understood/, below). In the
other languages nothing of this is certain yet (below), and the file that is not open and has the name is given as the reason (closed.js in
engine/review/src/graph). In every other case it is told as "found, but not decided", with the file, near the top, and the check is neutral. Two ways are not seen by that: a
name that a macro or a running program puts together, and a library whose names such a file brings in for everybody (C# `global using
static`, Ruby `include` outside of a class). A project that needs less than the guess loses files that would have fitted. An earlier look that is brought forward to a later commit has the same room: when that is not enough the
project is looked at as a whole, in a process of its own.

What a finding of the graph that needs no AI ("verified", certain) means: **so it stands in the code, read as the language itself
loads it; nothing was seen that turns it.** That is said of the code, and not of every machine it is built or run on. Where the
answer hangs on a program of its own (a build, a bundler, a hook of Node) and a line of the project shows it, it is not decided, with
the reason; such a program is not read to get certainty back.

For JavaScript and TypeScript there are two questions, and each finding answers one of them (`Names.asks` in
engine/graph/understood/ecma/names.mjs):

- **Does the TypeScript compiler accept it?** Asked where a TypeScript file uses something. The finding says "The TypeScript compiler
  rejects it". Only what the compiler reads can turn it: declarations in other files, its settings, package.json, a file it names that
  git leaves out, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`. What a program puts into a class while it runs, a test that takes
  another file and an alias of a bundler turn nothing, since the compiler sees none of them.
- **What is there when the program runs?** Asked where a JavaScript file uses something, and in TypeScript where the compiler says
  nothing: behind the address stands JavaScript, only a tool knows the address, `require('./pay')`, or `import './pay'` without a name.
  Then what other files do while the program runs counts too, for the programs that load them.

Who is called and what a change reaches is not asked here: that comes from the calls themselves, and never from what the compiler rejects.

What it rests on. The graph finds what may be wrong: from facts, and a fact that
was never taken down is missed by nobody. So everything such a finding rests on is read a second time, from the whole syntax of
the files (engine/graph/understood, the same parser and grammars): each member of the class, each part of its head, each place
where the name could be declared or be put, each condition around the call. All of it has to be of a kind that the reader of the
language has worked out. Anything else, and every file that cannot be opened or not wholly be read, makes it "found, but not
decided", with the place. What a reader knows of the grammar is a list of what is understood. A gap in it costs a certain finding and makes none;
understood.test.mjs gives every kind of thing in right programs, one after the other, a name that nobody has heard of, and none may turn out wrong.

There is a reader for JavaScript, TypeScript, Go, Java and Python. In Rust, C#, Kotlin, C++, Ruby, PHP and Swift nothing of the
first five rows is certain; it is told as not decided, "this language is not read closely enough to be certain".

What the readers cannot see. A program or a tool that is not in the project can make each of these findings wrong:

- A file that the build writes and that git does not have. That a line of `.gitignore` could take some file stops nothing. It counts for a file that something in the project names and that is not there: an address that is taken in, with each ending that the language tries and in a folder of its name, a class by its simple name in its package, a path in a settings file. Git is asked by exactly that path, and the line is named. A declaration that adds to a module or a class from a file that git leaves out and that nothing names is not seen. Files that git has and that the graph leaves out as generated or copied are read.
- Code that a program writes into a folder. Go's `//go:generate` counts where something is NOT found: for the folder it stands in, a folder that it names and the folder of a file that it names, and for none above or below; not where it names a file that is there, by its path or in a folder that is named too, with the line by which Go says that a program wrote it, for that file is read. A call that does not fit a function that is seen needs no such stop: Go allows no second function of the name in a package (specification, "Declarations and scope"), so no other file can make it right. The line "Code generated ... DO NOT EDIT." says who wrote this file, and not that the program writes nothing else: a second file that git does not have is not seen. A line that names no folder and writes elsewhere is not seen either. A Makefile is not read.
- Python: a name that is worked out while the program runs and put on something of which it is not known what it is (`setattr(x, name, y)`; where `x` is known, it is not decided), and what a library puts into the project's own files by itself. A file, a package it is in, or a class that is handed to code which is not in the project has got away. Not seen: a function of the project that is handed the class and hands it on to a library, and what a library does that is handed the `__name__` of a file (`apipkg.initpkg(__name__, ...)`; nearly every file hands it to `logging`). A mark of a library (`@dataclass`, `@app.route`) is handed the class or the function and not the file; the one mark of Python's own library that puts names into the file is known (`enum.global_enum`), of another library it is not seen. A name without a value is never certain, since a library can give one to every file.
- Python: where the program is started. A folder around the file that asks is taken for the one its addresses begin in. For `python examples/run.py` that is `examples` itself: the folder of the project is not looked at, and a library of the same name that is installed is taken. Where the same address is in two folders of the project, and any line of it writes `sys.path` or `PYTHONPATH`, it is not decided.
- Python: who touches a file from elsewhere is asked of the whole project, tests and what belongs to them included (understood/python/touches.mjs, modules.mjs): `sys.modules`, `sys.meta_path` and `sys.path_hooks`, `__path__`, `__import__`, `x.__dict__` and `vars(x)`, a text that is run, the address of the file as a text that is handed to something, and every file that has it, or a package it is in, under a name. A place that only looks (`__path__` handed to `pkgutil.walk_packages`, `sys.modules.get(name)`) counts for nothing, and a function that takes the place of `__import__` does not either when it gives back what that itself gives. A text that nobody can read here and that is run counts for the file it is run in: that it takes in another file and changes it is not seen. Not seen either: an address that is put together (`"shop." + name`), or that comes from a file that is no Python; one word without a dot (`"pay"`) that is handed to a function of the project; a function of the file that is handed on and through which somebody finds the file (`f.__globals__` is seen where it is written).
- Python: a file that a build makes from another language and puts before the one that is read, where nothing of that name stands beside it (maturin, an extension that is named in `setup.py` only).
- TypeScript: a library that is not in the project declares something for every object, or a name for every file. (Libraries themselves are not read, so a class that is made from one is never certain.)
- TypeScript: settings that are taken over from a package outside of the project (`"extends": "@tsconfig/node20/tsconfig.json"`) are not known. They stop what is not found, and a file with another beside it that begins like it and gives the same (`pay.ios.ts`); a test is no such file. That they send the name of a package of the project to another file of it is not seen.
- Java: a dependency of Maven that is only for tests (`<scope>test</scope>`) counts for the module as a whole.
- TypeScript: a project that never runs the compiler and lives by the alias of a bundler. "The TypeScript compiler rejects it" is then still true, and the program can run all the same. Where no tsconfig of the project lists the file, the finding says so. That no script runs the compiler is not looked at. Not seen either: declarations that a tool writes into a file that git leaves out and that nothing names (`.nuxt/types`), and a tool that changes the compiler itself (`ts-patch`).
- JavaScript: what a line does while the program runs (it writes into a prototype or into `window`, tells Jest or Vitest to take another file, changes how Node finds files) counts for the files that can be loaded in one run with it (understood/ecma/runs.mjs). A run begins at a file that nothing takes in; what is only taken in for its types (`import type`, a `.d.ts`) is not loaded. A page (`.html`) is a program of its own, with the scripts it names. What a program puts into a class of TypeScript is not followed: a method that JavaScript calls on one is never certain. A file that something names in another way (settings, a text), or that gives something and is taken in by nobody, can be part of every run. Not seen: a file that gives nothing, that nothing names, and that a tool loads together with others by where it stands; tests that a tool runs in one process, where one test changes a class for the next; an address that is worked out while the program runs.
- yarn's own program and its plugins (`.yarn/`) are the tool, as Node is, and are not read; what they decided stands in the lockfile and the workspaces.
- JavaScript: a function that is handed `window` by another name and puts a name on it.
- JavaScript: an address that a bundler or Node is told to take for another. It is seen where a file of the project writes the same address as a text that takes nothing in (a test speaks for its own run), or takes something out of Node's `module` that changes how files are found (understood/ecma/turned.mjs). Not seen: a pattern, a hook that a package from outside brings, an import map (Deno, a page), and the `browser` entry of a package.json that names files of its own.
- Go: files or versions that the command line puts in the place of others (`-overlay`, `-modfile`), and files that Bazel makes.
- Links and other repositories that git keeps in the project (modes 120000 and 160000) are not followed: what stands there, or below, is not decided.
- Java: a mark (`@...`) can stand for a tool, but a tool that is run for marks can only write new files and change none (javax.annotation.processing, "Filer"), so it adds nothing to a class that stands there. A step of the build that changes classes after they are compiled (weaving, enhancing) comes too late for a call in the same module: the compiler has to find the method first. Two ways into the compiler are asked for: Lombok, by the package its marks come from, where one stands on or in the file's class or around the call; and a tool that a build file names to the compiler (`-Xplugin`), for the files below that build file. A mark that nothing says the origin of stops too. AspectJ is seen by its `.aj` files. Not seen: another tool that does what Lombok does without being named to the compiler, and a method that such a step puts into the classes of one module and that another module then calls.
- Java: another library from elsewhere that has a class of the same package and name, and comes first where the program is put together.
- Rust, C++, Swift, Kotlin, C#, Ruby and PHP have no second reader: of them nothing is told as certain. Of Rust, C++ and Swift wrong arguments are not told at all.

Settings are read the other way round: what is understood is kept, and any other entry of the part that decides where a name
leads makes the answer not decided, with that entry as the place to look at. That holds inside of a file that is known to hold
settings; a file that nobody here takes for one is not seen. What is that part, and which entries of it send no
name anywhere, is taken from the manuals and stands in tables: the options of TypeScript 5.9 (which/tsconfig.mjs; a test compares
them with the compiler), the entries of a package.json and of yarn's settings (which/npm.mjs), of go.mod and go.work
(which/go.mjs), and of pyproject.toml for five tools that build packages (which/python.mjs). An entry that is missing in one of
them costs a certain finding and makes none. Settings of TypeScript are every JSON file with `compilerOptions`, whatever it is
called, and every `tsconfig*.json` and `jsconfig*.json`. One counts for the files of its folder and of those that its "include" and "files" name;
where one of them can send an address to another file than the rest, it is not decided. Options that stand in code
(`ts.createProgram`, the settings of a bundler) are not read.

Two files of Java are certainly built together where the nearest build file is the same, or where there is none and their packages
begin in the same folder; and where the module of one asks for that of the other in its `pom.xml`, itself or by way of others, in the
version that stands in the project (which/maven.mjs). Profiles are not looked at. Gradle and other builds are not read. Which files are build files goes by their
names (which/builds.mjs): the build file of a tool that is not among them is not seen, and two modules of such a tool inside of
one of Maven or Gradle would be taken for one. The same with sbt, or with Gradle where the root file sets up everything
(`project(':app') { ... }`): subprojects that have no build file of their own count as one module.

Of settings that nobody can read here (`"extends": "@tsconfig/node20"`, a package from outside) it is asked what they could do to
this one answer at all, and a test asks TypeScript itself. To `./pay`, where that file is there, nothing: `paths` and `baseUrl` are
for names, `rootDirs` looks at the place itself first, and `moduleSuffixes` needs a file whose name begins like it (where one is
there that gives the same name, it is not decided; that such a suffix could hold a slash is left out, the manual calls it a suffix of file names). A way to a file that is not there, and a name, they can send elsewhere: that
is not decided, unless the project's own `paths` take the place of theirs.

Which copy of a package is meant is asked as the language asks it (engine/graph/which). Go: the same module, `go.work` or a
`replace` leads to the folder, and there is no copy in `vendor`. npm, yarn and pnpm: the package takes itself in, a `link:` or
`file:` leads to the folder, or it is a member of the workspace and the version that is asked for is its own (`^`, `~`, `>=`,
`*` and a whole version are understood), and no `resolutions`, `overrides` or other entry speaks of it. Java: both files belong
to the same module. Python: the one folder around the file that asks, a package before a file. Anything else
is not decided.

| Finding | Wrong when, and this is looked at | Wrong when, and this is not seen |
|---|---|---|
| A name is not exported where it is taken from | The file, or one it passes on from, gives it: also by a star, CommonJS, `globals()`, `__getattr__`, `declare module`, a type file beside it; another file puts it there; a library is passed on | See above |
| A name is gone and still used | The same; another import, a variable or a parent class has the name; everybody is given it; the file takes in a whole library | See above |
| A file is gone and still imported | Another file answers to the address, also one that could not be opened or of another kind; a library can have the name; the project's `.gitignore` takes exactly that path, so a program can write it; the import may fail without harm | A tool of the build writes the file, or sends the address elsewhere by a pattern or a name of its own |
| Wrong arguments | Another version of the function takes them, in the class, in what it is made of or in what is made from it; a parent is not seen; a decorator is on it; a line of the project puts something else under the name | See above; a library puts something else there |
| No such method | In Go a program writes a part of the package; Lombok or a tool in the compiler can write into the class; a parent, a part or an addition of the class is not worked out; a condition says more about the value. In Python also: a line puts it there, or something under a name that is worked out; the class is handed to a library; the program asks for it (`hasattr`, `try`). In plain JavaScript it is never certain. In the languages without a reader it is not asked, and the report says so | See above |
| Written twice | One stands in a condition, has a decorator, is a version or a property | (nothing known) |
| The two sides of a request do not fit | A changed file could not be opened; one side is not known for certain | A proxy or a server of another project answers |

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
| G21 | parse.mjs `KNOWS` | What a language says and the grammar shipped here does not know: a bare `&` in a text of JSX, `<!--` in a template text, what a type parameter of Python is when nobody says. At a place where the grammar lost its way the sign is put aside, and the tree counts only when nothing is lost any more | The file "cannot be read in full", as before |
| G22 | understood/ecma/runs.mjs `MOCKS`, understood/python/modules.mjs `SPREADS`, understood/java/types.mjs `WRITES` | The calls by which Jest and Vitest take another file for one, the mark of Python's own library that puts names into a file, the tool that writes into classes of Java (Lombok) | Jest, Vitest: an address counts as sent elsewhere for every file. Python: none known. Java: a tool that does the same as Lombok is not seen (above) |
| G23 | understood/java/types.mjs `GIVEN` | The methods of six interfaces of Java itself (`AutoCloseable`, `Closeable`, `Serializable`, `Cloneable`, `Comparable`, `Runnable`); a test compares them with the Java that is installed. A later Java can give one of them another method | A class with any other parent of a library is not decided |
| G24 | ports/libraries.mjs `FILLS`, reaches/origins.mjs `partsPut` | What JavaScript and Python themselves have to put fields into an object that is there or to take them out: `Object.assign`, `Object.defineProperty`, `Object.defineProperties`, `Reflect.set`; `update`, `setdefault`, `pop`, `popitem`, `clear` of a `dict` | Facts of the two languages. A name that is worked out counts as any name. In Ruby, PHP, Java, Kotlin, C#, Rust, Swift and C++ what is put into a map after it was written is not seen yet, so what is said of its fields may be too little |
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

## What a team dismissed

An AI reads whether the reason somebody gave holds for a finding of today, and names the line that shows it. Code only
looks whether that line is there and whether the change itself brings it.

- **The weak spot:** nobody checks that the line shows the reason. In ten tries with Haiku, December 2026, all ten were
  right to hold the finding back, and three of them named the line of the finding itself, which shows nothing. There is
  no rule against it, because now and then that line is the right one. Whatever is held back is told with its line.
- **Chosen numbers:** one reader gets up to 200,000 characters of cases and findings; what does not fit is asked in
  several goes, nothing is left out. It can look things up in six rounds, as much as it likes in each. What it could not
  make sure of by then is shown.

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
