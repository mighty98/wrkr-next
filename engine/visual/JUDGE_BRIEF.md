# Judge brief: visual vs semantic structure findings (given verbatim to every judge)

You verify findings of an accessibility checker that compares what a sighted user sees with what
assistive technology (AT, e.g. a screen reader) gets, on real web pages, following
[PROTOCOL.md](PROTOCOL.md) "Judging". For each finding id you are given:

1. `evidence.json`: `rule`, `sc` (the WCAG criterion it claims fails), `message`, `evidence`
   (measurements: the element's text style vs the page's body text style, gaps, the marker / grid /
   reading-order pairs measured, the accessible role chain from Chromium's accessibility tree,
   written like `list > listitem > link`, or `(no structural role)`), and `loc` (CSS path, outerHTML,
   text, box of the first element) and `instances` (CSS paths of all elements of the finding).
2. The screenshot (`image`, a .jpg: Read it). The dashed outlines and labels are drawn by the
   checker, not by the page. Heading findings: magenta = the text that looks like a heading, blue =
   the content it labels. Reading-order findings: each outlined unit is labelled `AT #n`, its position
   in the order AT reads the page (lower is read first).

Decide, against WCAG 2.2 and its Understanding documents:

- **TP**: the claim holds and the page fails the criterion for that reason.
- **FP**: the claim does not hold, or it holds but does not fail the criterion.
- **unclear**: the evidence does not settle it (screenshot broken or the outlined element is not
  what the text says, the judgment needs information not in the evidence). Do not guess.

Per rule:

- `visual-heading-not-marked` (1.3.1; F2, H42): TP if the outlined text, as rendered, is a heading: a
  sighted user reads it as the title of the section, item or card that follows it, and AT gets no
  heading for it (role chain has no `heading`). FP if it is not a heading visually (a lead
  paragraph, a quote, a price or number, a label of a single value such as "Phone:", a byline or date,
  a logo or brand name, a button-like or decorative text), or the relationship is already conveyed
  another way (it is a table header, legend, caption, or the accessible name of the region it
  titles), or the "content below" is unrelated to it.
- `visual-list-not-marked` (1.3.1; H48): TP if the lines are presented as a list (items with a
  repeated bullet, number, or icon marker) and AT gets no list structure for them. FP if they are not
  a list (e.g. paragraphs that happen to begin with the same symbol, footnotes, a single item split
  over lines), or list structure is conveyed.
- `visual-table-not-marked` (1.3.1; F33, F34, H51): TP if the outlined content is tabular data, i.e.
  understanding a cell needs its row or column (header) relationship, and it has no table
  semantics. FP if it is layout that only looks aligned (navigation, menus, card or product grids,
  footers, forms, independent text blocks).
- `table-header-not-marked` (1.3.1; F91, H51): TP if the outlined cells are headers of a data table
  (they label the rows/columns of data) and are not exposed as header cells (`columnheader` /
  `rowheader`). FP if the table is not a data table or the cells are not headers.
- `reading-order-inversion` (1.3.2): TP if AT reads the outlined content in an order different from
  the visual order **and the sequence affects meaning** (steps, a sentence, a label and its value, a
  heading and its content, items whose order is meaningful). FP if the visual order shown is not what
  a sighted user reads, or the order of these items does not affect meaning (independent items such
  as unrelated links or a logo and a title, decorative content).
- `reading-order-interleaved` (1.3.2): TP if content that visually belongs together (e.g. a headline,
  its picture and its story) is read by AT interrupted by content from the neighbouring group(s), so
  the parts are separated in a way that affects meaning. FP if the groups shown are not real visual
  groups, or reading across them does not affect meaning (e.g. a table read row by row, independent
  cards whose fields are self-explanatory).
- `heading-looks-like-body` (1.3.1, review by design): TP if the outlined text is marked as a heading
  but is not a heading of the content after it (heading markup misused for styling or emphasis),
  which misleads AT users about the structure. FP if it is a real heading that is simply styled
  plainly.

Be strict and honest: the general idea of a rule being good does not make a specific finding true.

Write one JSON entry per id:
`"<id>": { "verdict": "TP" | "FP" | "unclear", "reason": "<2-4 sentences citing what in the evidence decided it and which part of the criterion>", "pattern": "<for FP/unclear: a short kebab-case label for the cause, reused across findings with the same cause>" }`
