# Demo reports

Real output of the wrkr, unedited except where noted. Each `report.html` is one self-contained file
(inline styles and screenshots, works offline and without JavaScript): download it and open it in a
browser.

## w3c-bad: the W3C WAI Before-and-After Demonstration, inaccessible version

[w3c-bad/report.html](w3c-bad/report.html) (3.8 MB), plus [report.json](w3c-bad/report.json) and
[report.sarif](w3c-bad/report.sarif).

- Pages: the 5 pages of the inaccessible demo (home, news, tickets, survey, template), written by
  W3C's Education and Outreach Working Group (2012) to be inaccessible, served from the offline
  mirror in `bench/independent/w3c-bad/site` (W3C Document License). The pages' only off-site
  references are links, which the wrkr does not follow off the origin.
- Run: 2026-10-25, main `e08475f`, the wrkr CLI 0.0.1, checker 0.7.0, axe-core 4.14.0, Chromium from
  Playwright 1.64.1, viewport 1280×800, Windows 11, one job, while other jobs were using the machine.
- Result: 5/5 pages, every check completed (no check errors), 74 s. **93 failures, 84 review items,
  76 components.**

| Criterion | Fail | Review |
|---|---|---|
| 1.1.1 Non-text Content | 46 | 0 |
| 1.3.1 Info and Relationships | 0 | 52 |
| 1.4.3 Contrast (Minimum) | 12 | 7 |
| 1.4.4 Resize Text | 0 | 6 |
| 1.4.10 Reflow | 0 | 10 |
| 2.4.4 Link Purpose (In Context) | 7 | 2 |
| 2.5.8 Target Size (Minimum) | 10 | 0 |
| 3.1.1 Language of Page | 1 | 0 |
| 3.2.2 On Input | 0 | 5 |
| 4.1.2 Name, Role, Value | 24 | 0 |
| best practice | 0 | 2 |

What to read it with: the W3C authors' own annotations of these pages
(<https://www.w3.org/WAI/demos/bad/before/annotated/home.html>) list 45 issues. Most of them are about
meaning (wrong alt text, fake headings, reading order), which the wrkr, like every tool we benchmarked,
does not find. How the wrkr and three other tools score against those annotations:
[BENCHMARKS.md §2](../BENCHMARKS.md#2-independent-benchmarks-w3c-bad-and-the-govuk-tool-audit).
The 52 `table-without-headers` review items are mostly layout tables (page frame, menus, the
survey's form grid), with a few real data tables among them (ticket prices, the survey's rating
table, the news page's figures). Telling those apart is a judgement, which is why that rule is
review, not fail.

Edit made: `run.store` in report.json held the local path of the run's store directory; it was
replaced with `.wrkr` and report.html re-rendered from report.json with `wrkr render`. The ledger
line shown in the report is the original run's.

Reproduce: [BENCHMARKS.md §7](../BENCHMARKS.md#7-demo-reports).

## rw-react-states: every explored state of React RealWorld

[rw-react-states/report.html](rw-react-states/report.html) (3.0 MB), plus
[report.json](rw-react-states/report.json) and [report.sarif](rw-react-states/report.sarif).

- App: React RealWorld ("Conduit"), built and served at 127.0.0.1:4101 by `builder/` from the gVisor
  sandbox, **with no backend**. Its theme stylesheet (`//demo.productionready.io/main.css`) now
  answers 404, so the app renders unstyled; focus and target-size results describe it that way.
- Run: `wrkr scan --app-url http://127.0.0.1:4101/ --explore --routes 12 --concurrency 6`,
  2026-10-25, main `e08475f`, CLI 0.0.1, checker 0.7.0, axe-core 4.14.0, on a machine other jobs
  were using. 72 min 45 s in total (exploration about 58 min, checking 81 states 6 at a time about 14 min).
- Result: 9 routes, **81/81 states** checked, all 81 re-opened to the accessibility structure the
  explorer recorded. One state (`/article/item-1`, 50 comments) had its pointer check stop at the
  120 s budget; its target-size results are partial. **157 failures, 254 review items, 87
  components.** 49 states are signed in.

How to read the counts:
- **98 of the 157 failures come from one synthesized state** (`/article/item-1`, signed in, 50
  comments): each comment row has an author avatar without `alt` and an author link with no name,
  so one component appears 49 times for each rule. The component count (87) is the fairer number.
- Some failures exist only because of synthesized values the real API never sends (an empty
  username, a `null` author). The state label in the report says which value each state used, e.g.
  `article.author.username empty`.
- The defects [STATES-PROOF.md](../../cli/STATES-PROOF.md) found only in explored states are here,
  but under checker 0.7 most are **review**, not fail, because those rules have not earned a fail
  on measured evidence: the comment delete icon `<i class="ion-trash-a">` (click-not-keyboard-accessible,
  click-without-role), the editor's tag remove icon, the comment box labelled only by its placeholder,
  pagination buttons without visible focus. The signed-in avatars without `alt` are fails (axe
  image-alt). The proof run used checker 0.6.1, before the precision gate, so its counts (304 fail,
  87 review) differ from these.

By criterion (fail / review): 1.1.1 78/0 · 1.3.1 0/20 · 1.3.5 0/4 · 2.1.1 0/53 · 2.4.4 78/53 ·
2.4.6 0/6 · 2.4.7 0/41 · 2.5.8 0/24 · 3.1.1 1/0 · 3.3.2 0/14 · 4.1.2 78/50 · best practice 0/9.
(A finding that cites two criteria is counted under both.)

Same edit as above: `run.store` replaced with `.wrkr`, report.html re-rendered with `wrkr render`.
