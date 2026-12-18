# Visual vs semantic structure: measurement protocol

Written and committed **before engine/visual was run on any real-site page** and before any finding
was judged. Changes made later are listed under "Deviations", with the reason.

## Questions

1. **Recall on documented issues**: of the issues that the authors of two intentionally inaccessible
   sites document as structure conveyed only visually (headings, lists, tables not marked up; reading
   order that differs from the visual order), how many does engine/visual report on the right
   element under the right criterion (1.3.1 / 1.3.2)?
2. **Precision on real sites**: when engine/visual reports a finding on a real public page, how often
   is it a real failure of the cited criterion? Per finding type (rule), with 95% intervals.
3. **Gate proposal**: which rules may say `fail`, by the checker's existing precision gate
   (engine/policy.json, HEURISTICS.md "Precision gate").

## Benchmarks (question 1)

bench/independent (W3C WAI BAD demo, GOV.UK accessibility tool audit), expected issues as committed
there (9423ecc), scored with the shared harness scorer (bench/run.js `scorer`: a finding counts on
an expected issue if it is on one of the issue's elements and cites one of its criteria; `Y` = fail,
`R` = review). Runner: `node engine/visual/bench/independent.js`. Reported:

- all expected issues citing 1.3.1 or 1.3.2 (GOV.UK: status fail or disputed per its mapping.js);
- the subset whose authors' description is one of this module's finding types (fake heading, list
  not marked up, table/headers not marked up, reading sequence), listed by id in RESULTS.md;
- every finding not on an expected issue's element, classified by reading the page.

The rules were developed on these pages (they are the only documented ground truth available), so
the benchmark numbers show what the method can find, not an unbiased recall estimate.

## Sites (question 2)

The 50 real-site snapshots of bench/realsites (25 sites x home + inner page; sites.json; replay:
lib.js `replay`, offline, identical for every run). The sites are split, before any run, by a
seeded shuffle (engine/visual/bench/split.js, seed 20261025) into:

- **development** (8 sites, 16 pages): abc, berkshire, cambridge, costco, craigslist, govuk,
  mailchimp, nhs. Used to find and fix bugs and to refine the rules. Their findings are never
  counted in the precision estimate.
- **test** (17 sites, 34 pages): arngren, atlassian, bbc, decathlon, github, guardian, harvard,
  ikea, npr, rnib, servicepublic, stanford, target, unicef, usagov, webaim, wikipedia. Not run, not
  looked at, until the rules are frozen.

**Freeze**: when development ends, the engine/visual commit is recorded in RESULTS.md and the test
pages are run once with it (`node engine/visual/bench/realsites.js --pages <test pages>`). No rule is
changed after that for the reported numbers. If a bug is found afterwards, it is reported, not fixed
for this measurement.

## Population and sample

Unit: one finding (page, rule, element or group of elements) as the module reports it, whatever its
kind (all rules are `review` until a measurement allows `fail`; the raw claim is `fail` for every
rule except `heading-looks-like-body`, which is review by design and is judged for information).

Sample ([sample.js](bench/sample.js), mulberry32, seed 20261025), from the **test pages only**: per
rule, findings are drawn in random order; a finding is skipped if its page already has 3 sampled
findings of that rule (findings on one page are correlated); up to **30** per rule (all if fewer).
The sample is written to `results/sample.json` and committed before judging.

## Evidence (per sampled finding)

Captured by the run itself (bench/realsites.js), saved with the finding:
- screenshot of the finding's region with ~80 px of context; the elements are outlined by an
  overlay (ours, not the page's): heading candidate (magenta) and the content it labels (blue);
  list/table region; reading-order units labelled with their position in the AT reading order;
- the measured style of the element vs the page's body text style (size, weight, line height), the
  gaps above and below, the marker / grid / pairs measured;
- the accessible role chain from Chromium's accessibility tree (CDP) for the element, or its absence;
- the element locator (CSS path, outerHTML, text, box).

Judges get only the evidence (JSON + image), not the live site.

## Judging

Judges are Claude subagents (batches grouped by rule), given [JUDGE_BRIEF.md](JUDGE_BRIEF.md)
verbatim; each finding is **TP**, **FP**, or **unclear** with a written reason. The session that ran
the study re-checks at least 20% of the verdicts (random, all rules) against the images and reports
agreement. TP/FP is decided against WCAG 2.2 1.3.1 / 1.3.2 and their Understanding documents and
failure techniques (F2 headings by presentation, F91 table headers, F33/F34 whitespace tables and
columns, F1/F49 reading order from CSS / layout tables, H42/H48/H51 sufficient techniques).

## Statistics

- Precision per rule = TP / (TP + FP), unclear excluded, 95% **Wilson** interval; also the lower bound
  counting unclear as FP. Distinct pages per rule are reported (intervals assume independence and are
  optimistic).
- Gate (question 3): a rule may be **proposed** as `fail` iff its Wilson lower bound (unclear
  excluded) is at least the gate's threshold in engine/policy.json at the time of judging
  (**0.541**, axe-core's stratified real-site precision lower bound). Otherwise it stays `review`.
  The proposal is written to engine/visual/policy.json; engine/policy.json (owned by another session)
  is not changed.

## Deviations

1. **Development changes** (before the freeze, on development pages only, as planned): listed in the
   freeze commit 18a4bd7 and in RESULTS.md "Design decisions made on development data".
2. **Evidence capture fix after the test run** (detection unchanged). 14 of the 54 sampled findings
   had no screenshot: the capture scrolled the window only, and the elements were inside nested
   scrollers, in a page that scrolls inside `<body>` (Guardian), or re-rendered by the page after the
   measurement. evidence.js now uses `scrollIntoView` and falls back to a full-page capture (live
   boxes, or the measured box when the live element has no box). The 6 affected test pages were
   re-run with the new evidence code; each produced exactly the same findings (rule and message,
   in order) as the frozen run, and only the screenshots were taken from the re-run
   (`imageRecaptured` in evidence.json). No detection code changed.
