# The wrkr benchmarks

What the wrkr was measured on, how, and what came out. Every number below names the commit that
produced it and the harness command that measured it. The measurement harness and its raw result
files (the `bench/` and `out/` trees) live in the project's development repository and are not
shipped in this package; this page is the published summary of those runs, at main `e08475f`
(2026-10-25) unless a different commit is named.

The wrkr versions referred to here:

| Name | What it is | Commit |
|---|---|---|
| The wrkr v0.5 | First version run on independent and real-site benchmarks | engine `66f9e4d` |
| The wrkr v0.6.1 | Check isolation, budgets, fixes from the independent benchmarks | main `9572b45` |
| The wrkr v0.6.3 | Measured checks for scrolling regions, hover-only controls, colour-only links, unreachable dialog controls | `8176036` |
| **The wrkr v0.7** | Real-site false-positive fixes plus a **precision gate** (a rule may report "fail" only with measured precision at axe-core's level; everything else is "review") | engine `672bad0`; pooled gate `e55b640` (merged `57a8462`); speed build `953ef99` (merged `e08475f`) |

The CLI reports the checker version (`0.7.0`) in every report and ledger line. Comparison tools:
axe-core 4.14.0, IBM Equal Access (accessibility-checker-engine) 4.0.34, HTML_CodeSniffer 2.6.0
(as Pa11y runs it), Playwright 1.64.1 Chromium.

**Two words used throughout.** *Found*: a definite **fail** on the right element under the right
WCAG criterion. *Surfaced*: found, or reported as **needs review** on that element (the tool pointed
a person at it; a person decides).

**In one paragraph.** On two public benchmarks with 104 WCAG A/AA defects documented by their
authors (W3C's Before-and-After Demo and GOV.UK's accessibility tool audit), the wrkr 1.0 reports 37
as failures on the right element, and 78 counting the items it flags for a person to review
(83 with the optional LLM judge, which reads meaning but has not earned the right to fail). It
reported no failure on W3C's repaired pages and none on the 64 documented issues that are not A/AA
failures. axe-core alone reports 32 of the 104 (it runs inside the wrkr); of those, the wrkr holds one at
review (`dt`/`dd` outside a `dl`), and it adds 6 failures axe does not report: menu links that throw
keyboard focus away (F55), a keyboard trap, an animated GIF that cannot be paused, an alt that is a
file name, and two "Read more" links with nothing around them to say where they go. Most of the
other documented defects need a judgement of meaning (is this alt right, is this text a heading),
which the wrkr marks for review rather than calling. On 50 real pages, 99% of the failures the wrkr v0.7
reported were judged true (section 3; AI judges following a written brief, 95% CI 79-100%). Details
and reproduction: section 2, [Correctness on the 104 issues](#correctness-on-the-104-issues-2026-12-09).

---

## 1. W3C ACT Rules test suite

**What it is.** The W3C's Accessibility Conformance Testing rules ship official test cases, each
labelled "failed", "passed" or "inapplicable" by the rule authors. 1,211 cases over 87 rules; after
excluding cases without a WCAG mapping and non-HTML cases: **303 expected to fail, 648 expected to
pass or not apply**. Pages come from the W3C; we did not write them.

**Two scorings.**
- *Rule-mapped* (the way ACT implementation reports work): a tool's failure counts only for the ACT
  rule the tool says that check implements (axe `actIds`, IBM `act` metadata, the wrkr's declared
  mapping in [bench/act/mappings.js](../bench/act/mappings.js)).
- *Page-level*: any failure under the rule's WCAG criteria counts, so a real but unrelated defect on a
  test page scores as a false alarm.

| Tool | Rule-mapped detected (of 303) | Rule-mapped false alarms (of 648) | Page-level detected | Page-level false alarms |
|---|---|---|---|---|
| **The wrkr v0.7** (pooled gate) | **161 (53.1%)** | **0** | 162 (53.5%) | 8 (1.2%) |
| axe-core 4.14 | 160 (52.8%) | 0 | 163 (53.8%) | 11 (1.7%) |
| IBM Equal Access 4.0.34 | 121 of 302 (40.1%) | 7 of 646 (1.1%) | 138 (45.7%) | 36 (5.6%) |
| HTML_CodeSniffer 2.6.0 | n/a (no published mapping) | n/a | 51 (16.8%) | 44 of 646 (6.8%) |
| The wrkr v0.5 (before the gate, for history) | 170 (56.1%) | 0 | 171 (56.4%) | 11 (1.7%) |

- The wrkr v0.7 detects one more case than axe rule-mapped. Most of the wrkr's ACT detections *are* axe
  rules: the wrkr runs axe-core and adds its own browser checks (7 of which declare an ACT mapping).
- The precision gate cost recall on this suite (v0.5 170 → v0.7 161): rules without enough evidence
  report "review", and the suite scores only fails. Before the gate is applied, v0.7's raw verdicts
  detect 169 (rule-mapped), with 11 page-level false alarms, all from axe rules.
- All 8 page-level false alarms come from axe rules the wrkr includes, none from the wrkr's own checks.
  5 of them are `html-lang-valid` and `frame-title` firing on "inapplicable" cases of *other* ACT
  rules whose pages lack a valid `lang` or an iframe title (real defects of those test pages).
- 4 cases errored for the wrkr (meta-refresh pages navigating away, video timeouts).

Sources:
- The wrkr v0.7: raw run [bench/act/act-wrkr-v0.7.json](../bench/act/act-wrkr-v0.7.json) (engine
  `672bad0`, committed in `3094fa4`), gate [engine/policy.json](../engine/policy.json) (`e55b640`).
  Write-up: [bench/realsites/RESULTS-v0.7.md](../bench/realsites/RESULTS-v0.7.md), "Pooled-evidence gate".
- axe, IBM, HTML_CodeSniffer, the wrkr v0.5: [bench/act/last-run.log](../bench/act/last-run.log)
  (`94dbd88`), table in [bench/SCOREBOARD.md](../bench/SCOREBOARD.md).

Reproduce:

```bash
node bench/act/policy-replay.mjs bench/act/act-wrkr-v0.7.json
```

prints `{"failed":303,"detected":162,"mapped":161,"clean":648,"falseAlarms":8,"mappedFalseAlarms":0,"errors":4}`
(re-run for this report at `e08475f`). A full re-run of every tool (downloads and caches the ACT
pages; about an hour):

```bash
node bench/act/run-act.js
```

---

## 2. Independent benchmarks: W3C BAD and the GOV.UK tool audit

**What they are.** Two published, deliberately inaccessible sites whose issues their **own authors**
documented. The expected issues were encoded and committed (`9423ecc`, 2026-10-23) **before any tool
was run on them**. Both are mirrored and served offline. Licences, sources and encoding:
[bench/independent/README.md](../bench/independent/README.md).

- **W3C BAD** (WAI Before-and-After Demonstration, inaccessible version, 2012): 5 pages, 45 author
  annotations; 39 cite an A/AA criterion. The authors' criteria are used literally.
- **GOV.UK accessibility tool audit** (GDS, 2017–19): 142 single-issue test pages plus 5 example
  pages. The authors cite **no** WCAG criteria, so the WCAG mapping is **ours** (written before the
  runs): 65 clear A/AA failures, 23 disputed, 11 AAA only, 47 not WCAG failures.

A/AA issues documented by the authors, found / surfaced:

| Benchmark | n | axe-core 4.14 | HTML_CodeSniffer | IBM Equal Access | The wrkr v0.5 | The wrkr v0.6.3 | The wrkr v0.7 | **The wrkr 1.0 (2026-12-09)** |
|---|---|---|---|---|---|---|---|---|
| W3C BAD (5 pages) | 39 | 6 / 6 | 5 / 5 | 10 / 16 | 0 / 0 (crashed on every page) | 9 / 11 | 6 / 11 | **7 / 23** |
| GOV.UK audit, clear failures | 65 | 26 / 26 | 15 / 15 | 25 / 31 | 33 / 34 | 39 / 45 | 25 / 43 | **30 / 55** |
| GOV.UK audit, fails claimed on disputed issues | 23 | 3 | 3 | 6 | 7 | – | 0 | **2** |

The wrkr 1.0 column is the shipped CLI with its defaults (axe-core and IBM Equal Access run inside it, both
behind the precision gate), measured on 2026-12-09; see [Correctness on the 104 issues](#correctness-on-the-104-issues-2026-12-09).

- **Every tool misses most of what the authors document.** On W3C BAD the misses are mostly about
  meaning: wrong or verbose alt text, fake headings, reading order, link purpose. No tool found
  those.
- The wrkr v0.7 "finds" fewer than v0.6.3 because the precision gate sends rules without real-site
  evidence at axe's level (e.g. `table-without-headers`, `placeholder-only-label`) to review. They
  are still surfaced (45 → 43 on GOV.UK).
- What only the wrkr found on GOV.UK (v0.5 write-up): focus outline removed, a click-only concertina, a
  keyboard trap, hover-only tooltip, a fake div button. All come from browser-driven checks (Tab
  traversal, focus pixel diff, hover probing).
- IBM surfaces the most on W3C BAD, through its review rules (fake headings, CSS background images,
  a redirecting select).

### Correctness on the 104 issues (2026-12-09)

Ground truth is the benchmark's labels: the 104 A/AA issues (W3C BAD 39, GOV.UK clear failures 65),
W3C's repaired BAD pages (every criterion "pass"), and the GOV.UK issues our mapping marks AAA-only,
not a WCAG failure, or disputed. **Found** = a fail on the documented element under one of its
criteria. A fail on a repaired page or on an AAA/advisory issue is a **false fail**.

| The wrkr CLI, defaults | found at fail level | found or review | false fails, BAD "after" (WCAG criterion) | false fails, AAA/advisory issues (n=64) | fails on disputed issues (n=23) |
|---|---|---|---|---|---|
| before (main `954295d`) | 31 of 104 | 74 | 0 | 0 | 2 |
| **after, round 1 (`441d465`)** | **37 of 104** (W3C BAD 7 of 39, GOV.UK 30 of 65) | 74 | **0** | **0** | 2 |
| axe-core 4.14 alone (context) | 32 | 32 | 0 | 0 | 3 |
| IBM Equal Access 4.0.34 alone (context) | 35 | 47 | 2 | 3 | 6 |

The 6 new fail-level detections: the endless `<marquee>` (2.2.2, F16), the `<li>` outside a list
(1.3.1), the alt that is a file name (1.1.1, F30), the two GOV.UK "Read more" links whose hidden
words leave a generic name with nothing around it (2.4.4), and the W3C BAD template's
`onfocus="blur()"` menu (F55). They come from a **certain basis** added to the precision gate
([HEURISTICS.md](HEURISTICS.md#precision-gate-enginepolicyjson), [bench/realsites/certain.js](../bench/realsites/certain.js)):
a rule may fail without a real-site sample when its fail branch measures the exact condition of a
W3C failure technique, and every case short of that stays review inside the rule; any false alarm
in the pooled evidence withdraws it. The 2 fails on disputed issues are IBM's
`input_checkboxes_grouped` on radio and checkbox groups without a fieldset (H71 is a sufficient
technique, not a requirement; our mapping calls these disputed).

Checks of the new fail claims beyond this benchmark:
- W3C ACT test suite, all 951 cases, DOM checks only (`node bench/act/certain-act.mjs`): the new
  rules make **no** fail claim on any case, passed, inapplicable or failed.
- Replayed real-site pages (the 50 of section 3 plus 29 round-3 pages; `node bench/realsites/certain-check.mjs`,
  snapshots not committed): 5 fail claims, all `alt-is-filename` (alt "gettyimages-1615047026.jpg",
  "scan-moon-el.svg" and the like on NPR and Planet Debian), judged true by the model that wrote the
  rules. Earlier versions of the link rule made 4 fail claims there (the go.dev logo "Go", a nav
  "More" menu, an IKEA card overlay, a Guardian "Learn more" in a sentence) that were not certain; the
  rule was narrowed on those pages (single words never certain, context = any word in the link's
  landmark or section, visibility judged per text node), so those pages are calibration, not
  validation, for the link rules.
- The benchmark pages themselves were looked at while the rules were written: these 6 detections
  are in-sample.

The 67 issues not found at fail level, and why:

| Why | Issues | Examples |
|---|---|---|
| Found at fail level under another criterion | 5 | W3C survey fields fail 4.1.2 (no label); the authors cite 3.3.2 |
| Needs a judgement of meaning (review: whether a text, alt or styled block means what it should) | 20 | alt that is wrong or inadequate, fake headings, lists written as text, "Read more" whose cell holds a teaser (the authors note it may pass 2.4.4), page title or `lang` that names the wrong thing, CSS-inserted content, image button alt "click" |
| Table headers shown by style only (review: whether a bold or filled first row is a header is a judgement; on real sites this rule's fail claims were 2 true, 5 false before its round-3 fix) | 4 | W3C tickets and survey tables, GOV.UK "table has no table headings" |
| Behaviour measured, held at review by its evidence (false alarms on judged real sites, or fewer than ~5 independent cases) | 13 | focus not visible (2 real-site FP), fake button and click-only concertina (1 FP), lightbox control (7 FP), colour-only links (9 FP; F73 with 3:1 and no hover cue, 4 TP 0 FP but in-sample), hover-only menu and tooltip (1 TP each), select that redirects (2 TP), horizontal scroll at 320 px (3 TP), `dt`/`dd` outside `dl` (Chrome still exposes term and definition) |
| Reported on the element under a criterion that is not the issue's (meaning not decided) | 14 | wrong alt flagged only as an image of text (1.4.5), reading order, error messages |
| Not reported at all | 11 | wrong alt text on photos, emphasis by style, instructions missing, colour-only content, a 500 ms alert and form errors (not reached without `--flows`), lightbox focus order, an iframe title that does not describe |

What would decide the review items: a person (or the judge in `engine/decide`) reading
the content for the meaning rows; a judged real-site sample of about 5 independent true findings
with no false one for the measured-behaviour rows.

### Round 2 (2026-12-09, evening): more surfaced, the judge measured

Same rules as above (truth = the labels, no false fail, universal rules, measured).

| The wrkr CLI | found at fail level | found or review | false fails, BAD "after" | false fails, AAA/advisory (n=64) | fails on disputed (n=23) |
|---|---|---|---|---|---|
| round 1 (`441d465`) | 37 of 104 | 74 | 0 | 0 | 2 |
| **round 2, defaults** | **37 of 104** | **78** | **0** | **0** | 2 |
| round 2, with the judge (`WRKR_JUDGE=claude`) | 37 of 104 | **83** (not reported: 3) | 0 | 0 | 2 |

What changed:
- **Not reported at all (11 → 8 with defaults).** For each: can the wrkr see it, and can it decide it?
  - Colour as the only cue (GOV.UK): seen, not decided. New review rule `colour-only-groups` (1.4.1):
    sibling items that differ only in text colour, after text that names colours.
  - Alert shown for 500 ms (GOV.UK): not seen before (no check watched content a timer removes).
    New review rule `content-disappears-on-timer` (2.2.1): text a user action shows and a timer
    hides again within 20 s, watched from before the keyboard checks to the end.
  - Iframe title that does not describe (GOV.UK): seen, not decided. New review rule
    `frame-title-unrelated` (4.1.2): a same-origin frame whose title shares no word with the framed
    page's title or main heading.
  - Verbose or wrong alt on logos and photos (W3C home-01, template-02, news-10), emphasis by
    style only (news-07, tickets-03): seen, not decided by any rule. They are now **judge
    candidates**: with a judge configured, images with a text alternative and inline bold/italic
    text set by style are asked about, and become findings only when judged "not met"
    (`image-alt-not-equivalent`, `emphasis-not-marked-up`). Without a judge nothing changes.
  - Still not reported: the unclear chart with `alt=""` (news-09: deciding that an image hidden
    from assistive technology is informative needs a judgement no candidate asks yet), the
    missing form instructions (survey-01: a judgement over the whole form), and the lightbox whose
    focus is not moved (GOV.UK: the layer check does not recognise this `position: fixed` box
    appended at the end of `body`; a visibility gap left open).
- **Another criterion (19).** Reported under a second criterion only where WCAG's Understanding
  documents map the failure there: an image of text whose name is empty or far shorter than its
  text now carries 1.1.1 as well as 1.4.5 (Understanding 1.4.5 and 1.1.1: the alternative of an
  image of text gives the text). Not done where the mapping is not WCAG's: an unlabelled radio
  button or select (W3C survey) fails 4.1.2 (F68); the authors cite 3.3.2, which asks for a
  visible label or instruction, and these fields have visible text, so 3.3.2 is not what fails.
  The missing `lang` (template-05) is not the bypass-blocks issue the authors cite (2.4.1).
- **The judge** (engine/decide/judge.js). Review findings of 10 rules (links, generic alt, images of
  text, styled headings, text lists, tables with styled headers, page title, page language,
  sensory instructions, CSS content) and the two candidate kinds above go to a judge with the
  element's markup, its accessible name, the text around it, the page title and language, a
  picture of the element, and the WCAG question worded from the Understanding document. Tiers:
  Jev (System One, tier 2) when `JEV_API_KEY` and a jev-dom build with an element-judgement call
  are installed (not in this build: skipped and logged), then Claude (`WRKR_JUDGE_MODEL`, default
  `claude-sonnet-5-5`). Off by default; every call's tokens and cost go to `WRKR_JUDGE_LOG`; the
  test suite uses the mock provider (`node --test engine/decide/judge.test.mjs`).

**Judge precision and recall** (`node bench/judge/measure.mjs`; per question, answers "not met"):

| question | criterion | true finds: W3C BAD (seen) + ACT (held out) | false fails: BAD "after" + ACT | precision (Wilson 95% low) | recall, W3C BAD defects that reached it | earns fail |
|---|---|---|---|---|---|---|
| link purpose | 2.4.4 | 1 + 1 | 0 + 0 | 2/2 (0.34) | 1/2 | no |
| non-empty alt on decoration | 1.1.1 | 1 + 0 | 0 | 1/1 (0.21) | 1/1 | no |
| alt of an image of text | 1.1.1 | 3 + 0 | 2 + 1 | 3/6 (0.19) | 3/3 | no |
| heading by style | 1.3.1 | 2 + 0 | 0 | 2/2 (0.34) | 2/2 | no |
| list by style | 1.3.1 | 1 + 0 | 0 | 1/1 (0.21) | 1/1 | no |
| table headers by style | 1.3.1 | 3 + 0 | 0 | 3/3 (0.44) | 3/4 | no |
| sensory instructions | 1.3.3 | 0 + 2 | 0 | 2/2 (0.34) | n/a | no |
| image alt (candidates) | 1.1.1 | 3 + 2 | 1 + 0 | 5/6 (0.44) | 3/3 | no |
| emphasis by style (candidates) | 1.3.1 | 2 + 0 | 0 | 2/2 (0.34) | 2/2 | no |
| page title, page language, CSS content | 2.4.2, 3.1.1, 1.3.1 | 0 | 0 | n/a | n/a | no |

- **No question earns fail.** The bar is the precision gate's: no false fail anywhere and a Wilson
  95% lower bound of at least 0.541 on held-out cases. The W3C BAD pages were read after a first
  round (claude-haiku-5-5: verdict wording mixed up, the wrkr's own attributes in the markup,
  truncated replies; `bench/judge/runs/round-a/`) and the fixes were made with them in view, so
  they count as seen; the held-out set is ACT, where the judge makes at most 2 true finds per
  question (Wilson low 0.34 at best). False fails came from images of text: a template's
  "[IMAGE]" placeholder with empty alt and a hero photo on the repaired pages, and an ACT
  `role="presentation"` object showing a word.
- Recall on ACT is low (link purpose 1 of 6 failed cases, image name 1 of 3, sensory 2 of 4, page
  title 0 of 3, page language 0 of 5) because the judge answers only what a check routes to it.
- Judged verdicts are kept on the review finding (its `judge` field: verdict and reason); the
  level stays review.
- **Cost** (claude-sonnet-5-5, $2/$10 per million tokens): W3C BAD before + after, 131 calls,
  $0.43; ACT 302 cases, 39 calls, $0.08; the full 104-issue run with the judge 159 calls,
  $0.49. Round A (claude-haiku-5-5): 92 calls, $0.02.

**Measured but held at review (13): no new sample.** These rules need about 5 independent true
findings with no false one on judged real-site pages. On the 79 replayed real-site pages they fire
rarely, and the judged evidence that exists already says no for several: lightbox control 7 false
of 8, colour-only links 9 false of 13 judged, focus not visible 2 false, fake button 1 false. The
close ones (hover-cue links 4 true 0 false, Wilson 0.51; horizontal scroll 3 true 0 false) need
pages where they fire, which the replayed set does not have; collecting new real-site pages is a
heavy multi-site sweep, not done in this round. Nothing was promoted by hand.

ACT, full rerun with this branch's defaults (`node bench/act/run-act.js wrkr`, log in
`bench/judge/runs/act-full.log`): rule-mapped **170 of 303 detected, 0 false alarms of 647**;
page-level 169 detected, 8 false alarms (1.2%, the same axe rules as in section 1), 5 errors.

Reproduce:

```bash
node bench/independent/detect.js && node bench/independent/compare.mjs --list
WRKR_JUDGE=claude WRKR_JUDGE_MODE=measure WRKR_BENCH_TOOL=wrkr-judge-measure node bench/independent/detect.js w3c-bad,w3c-bad-after
WRKR_JUDGE=claude node bench/judge/act.mjs
node bench/judge/measure.mjs
node bench/act/run-act.js wrkr
```

Reproduce (offline, about 15 minutes; writes `bench/independent/results/*/wrkr-cli.json`):

```bash
node bench/independent/detect.js
node bench/independent/compare.mjs --list
```

Sources:
- Expected issues: `bench/independent/*/defects.json` (`git log -- bench/independent/*/defects.json`).
- axe, HTML_CodeSniffer, IBM, the wrkr v0.5: [bench/independent/RESULTS.md](../bench/independent/RESULTS.md)
  and `bench/independent/results/` (the wrkr engine `66f9e4d`).
- The wrkr v0.6.3: [bench/SCOREBOARD.md](../bench/SCOREBOARD.md) (`fb9ffce`).
- The wrkr v0.7: [bench/realsites/RESULTS-v0.7.md](../bench/realsites/RESULTS-v0.7.md), "Pooled-evidence
  gate" table (`57a8462`).

Reproduce (offline; prints per-issue tables):

```bash
node bench/independent/run.js all wrkr,axe,htmlcs,ibm
```

```bash
node bench/independent/report.js
```

---

## 3. Real websites: precision (50 pages, v0.6.1 vs v0.7)

**Question.** When the wrkr says an element **fails** a WCAG criterion on a real public website, how
often is that true?

**Protocol** ([bench/realsites/PROTOCOL.md](../bench/realsites/PROTOCOL.md), committed before any
finding was judged; changes made afterwards are listed in its "Deviations"):
- 25 sites chosen before any tool ran (government, retail, news, SaaS, universities, non-profits,
  and three expected-poor legacy sites), home page plus one inner page each: 50 pages. Sites that
  answered with a bot wall were excluded, not worked around.
- One live browser load per page on 2026-10-23, every response stored, then **replayed offline** so
  every tool and every version saw identical content. Snapshots are not committed (third-party
  content); manifests with SHA-1 of every body are ([bench/realsites/manifests/](../bench/realsites/manifests)).
- A stratified random sample of each tool's **fail** findings is judged with saved evidence
  (element screenshot in context, outerHTML, computed styles, Chromium's accessibility tree, the
  rule's own measurements) against WCAG 2.2, its Understanding document and, where one exists, the
  ACT rule. Verdict: true positive, false positive, or "can't tell".
- Precision per rule = TP / (TP + FP), Wilson 95% interval; per tool, stratified by rule and
  weighted by each rule's fail count. The "lower bound" column counts every "can't tell" as false.

**Who judged.** The verdicts were written by **Claude subagents** (an AI model), each given the
written brief [bench/realsites/JUDGE_BRIEF.md](../bench/realsites/JUDGE_BRIEF.md) verbatim and the
saved evidence only, in batches grouped by rule family, with the tool's name visible. Verdicts were
spot-checked against the screenshots by the session that ran the study. **No human accessibility
expert judged these findings.** Every verdict and its reasoning is committed
([judgments.json](../bench/realsites/judgments.json),
[judgments-v07-calibration/](../bench/realsites/judgments-v07-calibration),
[judgments-v07-validation/](../bench/realsites/judgments-v07-validation)).

**v0.7 method.** v0.7's gate was calibrated on one sample (189 findings, 96 of them reusing the
verdict of an identical earlier finding) and its precision measured on a **fresh validation sample
never judged before** (71 findings, seed 20261025), so the rules that earned a fail are not scored on
the findings that earned it.

### Headline

Share of WCAG-citing fails that are true (stratified, 95% CI):

| Tool | Fails reported | Precision | 95% CI | Lower bound (can't tell = false) |
|---|---|---|---|---|
| axe-core 4.14 | 730 | 78% | 54%–100% | 75% |
| IBM Equal Access 4.0.34 | 1,358 | 37% | 21%–52% | 29% |
| The wrkr v0.6.1, as shipped (own rules + its axe rules) | 3,086 | 45% | 34%–55% | 32% |
| The wrkr v0.6.1, own rules only | 2,370 | 35% | 24%–46% | 19% |
| **The wrkr v0.7, as shipped** | **898** | **99%** | **79%–100%** | 81% |
| **The wrkr v0.7, own rules only** | **229** | **96%** | **85%–100%** | 92% |

- With the 4 artefact pages excluded (2 Target pages served a bot check, 2 Craigslist pages broke in
  replay): v0.6.1 38% (30–47%) as shipped, 24% (16–31%) own rules; v0.7 unchanged.
- After the pooled gate (later commit `e55b640`), v0.7 reports 907 fails on these pages; re-running
  the statistics at `e08475f` gives the same 99% (79–100%) and 96% (85–100%).
- **What v0.7 gave up to get there.** Fails from the wrkr's own rules fell from 2,370 to 229. Of the 33
  true positives v0.6.1's own rules found (all missed by axe and IBM), v0.7 still reports 30 on the
  same element: 21 as fail (animated GIFs 15, pixel contrast 2, target size 4) and 9 as review
  (focus obscured 6, field boundary 1, reflow 2). 3 are no longer reported.

### Per rule (the wrkr's own rules, and the axe rules the wrkr gates)

v0.6.1 = the v0.6.1 sample. v0.7 calibration = raw verdicts before the gate. v0.7 validation =
fresh sample of what v0.7 reports as fail. "(+n?)" = can't tell. Full table, including every rule
that stays review: [RESULTS-v0.7.md "Per rule"](../bench/realsites/RESULTS-v0.7.md#per-rule).

| Rule | WCAG | v0.6.1 fails | v0.6.1 TP / judged | v0.7 calibration | v0.7 outcome | v0.7 fails | v0.7 validation |
|---|---|---|---|---|---|---|---|
| wrkr/animated-gif-no-pause | 2.2.2 | 30 | 15/15 | 14/14 (+1?) | fail | 30 | 10/10 (72–100%) |
| wrkr/contrast-on-pixels | 1.4.3 | 186 | 2/14 (+1?) | 15/15 | fail | 56 | 15/15 (80–100%) |
| wrkr/target-too-small | 2.5.8 | 236 | 4/12 (+3?) | 12/12 (+3?) | fail | 143 | 13/14 (+1?) (69–99%) |
| wrkr/focus-obscured | 2.4.11 | 779 | 6/7 (+8?) | 4/11 (+4?) | review | – | – |
| wrkr/field-boundary-contrast | 1.4.11 | 28 | 2/11 (+4?) | 4/6 (+1?) | review | – | – |
| wrkr/reflow-horizontal-scroll | 1.4.10 | 39 | 3/14 (+1?) | 3/3 (+1?) | review | – | – |
| wrkr/text-spacing-clipped | 1.4.12 | 94 | 0/6 (+9?) | 1/1 (+14?) | review | – | – |
| wrkr/click-not-keyboard-accessible | 2.1.1 | 270 | 0/15 | 0/1 (+1?) | review | – | – |
| wrkr/click-without-role | 4.1.2 | 276 | 0/13 (+2?) | 0/1 (+1?) | review | – | – |
| wrkr/duplicate-id-referenced | 1.3.1, 4.1.2 | 123 | 0/13 (+2?) | 0/0 (+5?) | review | – | – |
| wrkr/focus-not-visible | 2.4.7 | 161 | 0/8 (+7?) | 0/2 | review | – | – |
| wrkr/layer-opens-without-focus | 2.4.3 | 51 | 0/15 | 0/7 | review | – | – |
| wrkr/hover-content | 1.4.13 | 69 | 0/10 (+5?) | – | review | – | – |
| axe/color-contrast | 1.4.3 | 365 | 3/5 | 12/15 | fail | 359 | 3/3 (+2?) |
| axe/image-alt | 1.1.1 | 69 | 4/4 (+1?) | 13/13 (+2?) | fail | 59 | 5/5 |
| axe/list, axe/listitem | 1.3.1 | 12 | 0/10 | 0/14 | review | – | – |

Sources: v0.6.1 [bench/realsites/RESULTS.md](../bench/realsites/RESULTS.md) (`416f175`, merged
`7a766ac`); v0.7 [bench/realsites/RESULTS-v0.7.md](../bench/realsites/RESULTS-v0.7.md) (run and
calibration `3094fa4`, validation `65d87a0`, pooled gate `966c733`); statistics
[stats.json](../bench/realsites/stats.json), [stats-v07.json](../bench/realsites/stats-v07.json).

Reproduce the statistics from the committed verdicts:

```bash
node bench/realsites/stats.js
```

```bash
node bench/realsites/stats-v07.js
```

Re-running the tools needs the snapshots, which are not in the repository (third-party content):
record them again with `node bench/realsites/snapshot.js` (the live sites will have changed, so the
findings will differ), then `node bench/realsites/run.js --tools wrkr,axe,ibm --workers 3`.

---

## 4. Explored states: defects only visible in states a page scan never reaches

**What it is.** `wrkr scan --explore` explores a web app with **synthesized data and no backend**
(routes × signed in/out × response variants such as errors, empty lists, many items), keeps states
that reach new app code or a new accessibility structure, then checks every kept state. The
question: what does checking those states find that scanning pages as loaded does not?

**Target.** React RealWorld (`rw-react`), built and served from the gVisor sandbox. Checker 0.6.1.
Three scans:

| Scan | What is checked | Pages / states | Fail | Review |
|---|---|---|---|---|
| (a) as loaded, no backend | the 9 routes the explorer reached | 9 pages | 25 | 12 |
| (b) as loaded, real public backend (read-only: only GET requests passed through) | `/` then same-origin links | 9 pages | 46 | 24 |
| (c) every explored state | `wrkr scan --explore` | 81 states | 304 | 87 |

All 81 states re-opened to the exact accessibility structure the explorer recorded; no check errored
in the final runs.

**Found only in explored states** (strict comparison by role skeleton; would occur with real data
too): 9 classes, including a comment delete icon that is a clickable `<i>` with no role and no
keyboard access (signed in only), the editor's tag remove icon, a comment box labelled only by its
placeholder, avatars without `alt` in signed-in navigation, pagination buttons with no visible focus
(the real backend has too few articles to paginate), and an empty article rendered with unlabelled
images when the API answers 400. (b) found 2 kinds of finding that (c) did not (tag pills that
overflow at 320 px with real multi-tag data), because the explorer does not keep layout-only variants.

Findings that depend on synthesized values the real API never produces (empty usernames, null
authors) are listed separately in the source and **not** counted above. Many-item counts are
inflated by one component repeated 50 times; component counts are given there.

A second app (Vue RealWorld) gave a weaker run: the explorer typed a field wrongly and explored
mostly tag routes; only 20 of 36 checked states matched their recorded structure. Details in the source.

Source: [cli/STATES-PROOF.md](../cli/STATES-PROOF.md) (`240d14b`, rw-vue `2fbbd86`, merged `36d7bd6`).
Exploration engine: [engine/state/RESULTS.md](../engine/state/RESULTS.md).

Reproduce (needs rw-react served on 127.0.0.1:4101 by `builder/`; about 45–75 minutes on a loaded
16-thread machine):

```bash
node cli/accessibility.js scan --app-url http://127.0.0.1:4101/ --explore --routes 12 --out out/states/rw-react-c
```

```bash
node cli/states-proof.mjs pages out/states/rw-react-c/explore/states.json out/states/rw-react-ab --backend api.realworld.io=api.realworld.show
```

```bash
node cli/states-proof.mjs compare out/states/rw-react-ab/a-no-data/report.json out/states/rw-react-ab/b-real-backend/report.json out/states/rw-react-c/report.json out/states/compare.json
```

---

## 5. Speed

All timings were taken on one 16-thread Windows 11 machine that **other jobs were using heavily at
the same time** (CPU at 43–100%). They are loaded timings, not idle-machine timings; the idle
timing was not measured.

| Measurement | Result | Source |
|---|---|---|
| The wrkr v0.6.1, 50 real pages, 3 jobs in parallel | median 250 s/page, p90 542 s, max 719 s | [RESULTS.md](../bench/realsites/RESULTS.md) (`416f175`) |
| axe-core / IBM on the same pages | median 3.8 s / 12.1 s | same |
| The wrkr v0.7, 50 pages, 3 jobs in parallel | median 101 s, p90 303 s; 13 pages with a check over its 120 s budget | [RESULTS-v0.7.md "Run time"](../bench/realsites/RESULTS-v0.7.md) (`3094fa4`) |
| The wrkr v0.7 speed build, 50 pages, one job at a time | **median 56 s**, p90 238 s; 11 pages over a budget | RESULTS-v0.7.md "Speed follow-up" (`00cf235`) |
| A/B on 25 pages, previous build vs speed build, interleaved under the same load | CPU time −23% (4,194 s → 3,236 s), wall time −16% (2,610 s → 2,181 s); median page ~57 s for both | [ab-speed.json](../bench/realsites/ab-speed.json) (`ef79254`) |
| W3C BAD, 5 pages, one job (this report's demo, 2026-10-25) | 74 s total, 16 s for the home page | section 7 |

- The A/B shows the speed build cuts CPU on heavy pages (0.48–0.68× on five of them); small pages are
  unchanged. Most of the 101 s → 56 s change is one job instead of three, not the speed commit.
- Pages over a budget have 500–1,100 focusable controls or busy main threads (IKEA, Costco,
  Decathlon, Mailchimp, Target, Wikipedia article, …). Their results are partial for the check that
  ran out of time, and the report says which.
- The wrkr is 10–20× slower than axe-core per page because it drives the page: it presses Tab through
  every control, compares pixels for focus, re-renders at 320 px, hovers and probes layers.

Reproduce the per-check tables:

```bash
node bench/realsites/runtime.js findings-v0.7 findings-v0.7-1job
```

---

## 6. Our own fixtures (training data, not proof)

These pages are written by us (or, for a11ybuild-2026, were in view while the checker was written)
and were used to improve the checker. They show regressions; they do not show accuracy.

| Fixture | v0.7 (pooled gate) found / review | Note |
|---|---|---|
| a11ybuild-2026 (public benchmark, 30 seeded defects) | 11 / 18 | axe 16 + 2 review, IBM 19 + 3 review |
| a11ybuild-2026-clean (same page fixed) | 0 false alarms | |
| wrkr-holdout-1 (16 defects) | 2 found | most now review under the gate |
| wrkr-holdout-2 (10 defects) | 2 found | |

Source: RESULTS-v0.7.md "Pooled-evidence gate" (`966c733`); [bench/SCOREBOARD.md](../bench/SCOREBOARD.md).
Reproduce: `node bench/run.js wrkr,axe,ibm,htmlcs`. The checker's results on these fixtures vary
with machine load (noted in cli/STATES-PROOF.md, "Regression").

---

## 7. Demo reports

- The wrkr on the 5 W3C BAD pages, offline
  mirror. The wrkr 0.0.1, checker 0.7.0, axe-core 4.14.0, main `e08475f`, 2026-10-25. 5/5 pages, no check
  errors, **93 failures and 84 review items** (76 components). The fails: 46 images without alt, 24
  unnamed form controls / links / selects (4.1.2), 12 contrast, 10 small crowded targets, 7 link names
  (2.4.4), 1 missing `lang`.
- `wrkr scan --explore` on React RealWorld with no backend, checker 0.7.0, 2026-10-25. 81/81 states on 9 routes, all
  re-opened to their recorded structure; **157 failures, 254 review items, 87 components**; 72 min 45 s
  on a loaded machine. 98 of the 157 failures are one component repeated in a synthesized
  50-comment state. Under the v0.7 gate most of the state-only defects in §4 are review, not fail.

Reproduce the W3C BAD demo:

```bash
node builder/static-server.mjs bench/independent/w3c-bad/site/www.w3.org 4280
```

```bash
node cli/accessibility.js scan http://127.0.0.1:4280/WAI/demos/bad/before/home.html http://127.0.0.1:4280/WAI/demos/bad/before/news.html http://127.0.0.1:4280/WAI/demos/bad/before/tickets.html http://127.0.0.1:4280/WAI/demos/bad/before/survey.html http://127.0.0.1:4280/WAI/demos/bad/before/template.html --out docs/demo/w3c-bad --fail-on none
```

---

## 8. Work in progress, not part of the scan

These are measured, but nothing they produce can turn a finding into a fail.

- **Screen reader (Orca).** Orca 48.1 + Chromium headless in a container, driven by keystrokes;
  transcripts tie each utterance to a DOM element. On 160 W3C ACT pages for 11 rules: 35 true
  detections, 0 false, precision 1.00, recall 0.63 (tuned on that same set); 6/6 seeded defects
  caught on 15 fixture pages written by us, 0 false alarms. **This is Orca on Linux, not NVDA or
  JAWS**, and it is not wired into `wrkr scan`.
  Source: [engine/sr/RESULTS.md](../engine/sr/RESULTS.md) (`8cb7b23`, merged `d442148`).
- **Decision layer** (judging meaning: is this alt text right for this image?). CLIP image–text
  matching reaches AUC 0.93 out of fold on the training sites (124 items, 13 fails), but on held-out
  items (41 items, 8 fails) the combined model scores 0.54–0.68 and calls no fails. Everything it
  touches stays "review". Source: [engine/decide/RESULTS.md](../engine/decide/RESULTS.md) (`67a4bcd`,
  merged `9dc3f77`).

---

## Limitations

- **The judges are AI.** The real-site verdicts were written by Claude subagents following a written
  brief, with spot checks by the session running the study. No human accessibility expert reviewed
  them. Several verdicts rest on readings of the Understanding documents (2.5.8 spacing misses of
  0.1–0.2 px counted as failures; placeholders and icons accepted as field identification;
  cookie-banner nuances for 2.4.11). The tool name was visible to the judge.
- **50 pages, few pages per rule.** The precision study covers 25 sites. The fails the wrkr v0.7 reports
  from its own rules sit on few pages (contrast on 2, GIFs on 3, targets on 6). Findings on one page
  are correlated, so the confidence intervals, which assume independence, are optimistic. Per-rule
  validation samples are 10–15 findings.
- **Precision is not recall.** The real-site study measures how often a reported fail is true, not
  how many real failures the wrkr misses. On the independent benchmarks every tool, the wrkr included,
  misses most documented issues.
- **Meaning-based issues are mostly review.** Whether alt text is accurate, whether a heading is
  really a heading, whether reading order makes sense, whether link text is clear in context: the wrkr
  surfaces some of these for a person and decides none of them.
- **Many rules are review because they lack evidence, not because they are known to be wrong.**
  Focus visibility, focus obscured, reflow, field boundaries and keyboard-only operation all have
  real true positives, but not enough measured precision to report "fail". A clean run of the wrkr does
  not mean those criteria pass.
- **Loaded machine timings.** Every timing was taken on a shared machine under heavy load from other
  jobs. Per-page times swing a lot between runs (one page went 169 s → 25 s); totals are the fairer
  comparison. Idle-machine speed was not measured. Results of timing-sensitive checks (hover, focus,
  text resize) can vary with load; the fixture results did.
- **Fixtures written by us** (and the public a11ybuild page, which was in view while writing the
  checker) are training data. The ACT suite, W3C BAD, GOV.UK audit and real sites are the evidence.
- **The GOV.UK WCAG mapping is ours**, made before the runs, case by case, but still a judgement.
  W3C BAD's criteria are the authors', taken literally, which penalises tools that name a different
  defensible criterion.
- **Old benchmarks.** W3C BAD (2012) and the GOV.UK audit (2017–19) predate modern widget patterns
  and single-page apps.
- **Real-site snapshots are not public.** They are third-party content. The verdicts, evidence
  metadata and statistics are committed; re-running the tools means recording new snapshots of sites
  that have since changed.
- **One browser, one viewport.** Chromium only, 1280×800 (plus the wrkr's own 320 px and 375 px passes).
  No Firefox or Safari, no mobile platforms, no native apps.
- **Screen reader work is Orca, not NVDA or JAWS**, and is not part of the scan. Its ACT numbers were
  tuned on the set they are reported on.
- **State exploration is shown on two demo apps** (React and Vue RealWorld), one of them a weak run.
  Synthesized data can create states real data never produces; those are separated in the source,
  but the separation is our judgement.
- **WCAG conformance is not tested.** The wrkr finds and evidences failures of some WCAG 2.2 success
  criteria. It does not, and cannot, certify that a page conforms.
