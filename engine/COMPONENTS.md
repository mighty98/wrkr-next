# Component coverage

wrkr has counted reach in routes and states. For accessibility the better unit is the
**component**: the piece of code that renders some UI, in each state that changes what it
renders, with each data value known to break accessibility. A million product pages come from
about ten components. A fix lands in one of them (`ProductCard`), and every listing gets it. So
coverage is per component, and further instances of a component add nothing once it has been
tried in its states and with its risky values.

The prototype lives in `engine/components/`. Results are in `engine/components/RESULTS.md`.

## The measure

For each component C:

| | numerator | denominator |
|---|---|---|
| **risky values** | (field, risk) pairs rendered and checked | pairs that apply to C (see the risk catalogue) |
| **data states** | empty list, error answer rendered and checked | the endpoints that feed C |
| **interactions** | C's controls acted on | C's controls found |

The report lists, for each component, its findings with the source file where `fix/source.js` can
map them, and "instances seen". Instances are reported but never counted as coverage.

A component is **covered** when every applicable risk and data state has been tried, and every
control found has been acted on or given a reason. An app's coverage is the share of its
components that are covered, plus the three sums above over all components. Routes and pages are
only the way to reach components.

## 1. Inventory

**With source.** This is the runtime path for React, the first framework done. Each DOM element
has a fiber. Walking `.return` gives the component functions that rendered it, innermost first.
Each function's text (`fn.toString()`) is found in the served bundle, and the bundle's source map
turns that offset into a source file. The **owner** is the innermost function whose file is app
code (not `node_modules` or a library package). The component key is `file#Name`. Elements with
no app owner are named after their nearest library component (`lib:Pagination`).

The source files come from a repository (`--src`) or from the source map's `sourcesContent`,
which is the exact source that was deployed. A static pass (`inventory-source.js`) lists every
component declared in those files and its inputs: destructured props, `record.x` / `props.x`
reads, and `source="x"` attributes. Components in that list that never render on any route
visited are reported as **not reached**. They are the denominator's honest residual.

**Without source.** Sibling subtrees that share a markup shape are candidate instances. They are
grouped as one component when their accessibility structure is also the same: the same
normalisation as `signatureOf` in `engine/flows/reveal.js` (aria snapshot without names, words or
field values), applied to the subtree. The normalisation is exported from there as `shapeOf`. Both
inventories run on every page, so their counts can be compared.

## 2. Field → component map

The page's own `fetch` is wrapped (init script, `world.js`), so this works whether the data comes
from a server, the state engine's mocks, or a service worker in the page (the react-admin demo
answers in the browser through MSW, where `engine/state` has no payload fields to vary). Three
render modes:

- **record**: JSON answers are kept, keyed by endpoint (`GET /reviews`, `GET /products/:id`) and
  field path (`[].comment`, `customer.avatar`).
- **taint**: every string leaf (except ids and references) gets a marker `zq<k>q`. URLs get it
  as a query, so images still load. Dates get a distinct year, and numbers (except small
  integers and ids) a distinct value 7001+k. The page is searched for markers in text and
  attributes. Each hit gives (field, element, use), where use is one of: name of a control, alt,
  img src, href, id reference, heading, label or text. The element's owner gives the component.
- **set**: risky values are applied to chosen field paths, and endpoints can be answered empty or
  with an error status.

`engine/state/explore.js` coverage (blocks per state) answers a different question: which code
ran. It is used where the state engine has payload fields (served apps). Here the taint map is
more direct. It says which field shows up in which element, and how.

## 3. Risk catalogue (`risks.js`)

| risk | applies when a field feeds… | value tried |
|---|---|---|
| missing image description | an `img` src or alt | `null`, and `""` for alt |
| empty name | a control's name (text in a link or button, aria-label) | `""` |
| ambiguous links | a control's name in a repeated item | the same `"View"` in every item |
| repeated ids | an `id` / `for` / `aria-*` reference | the same value in every item |
| value shown only visually | a small integer that changes the structure but never shows as text (star ratings) | 0 and the maximum seen |
| long text | any text, name, heading or label | 300 characters of words plus one 60-character unbroken token |
| empty list | a component fed by a list endpoint | `[]`, total 0 |
| error state | a component fed by any endpoint | HTTP 500 |

Each risk is one checked render per route, with the value applied to every applicable field at
once. Findings in that render are attributed to components by the finding element's DOM path.
**Value shown only visually** has its own check: the instance's accessible text must contain the
value.

Stop rule: a (component, risk) pair counts as tried once, on the first route where it was
rendered with the value taking effect (the marker or value seen in the component). Later routes
and instances add nothing to it.

## 4. Crawling by template (live sites, no route table)

`cli/scan.js` crawls links first in, first out, up to `--pages`. With `--by-template`,
`cli/templates.js` groups the URLs it finds by **path pattern**: numeric, UUID, hash and slug
segments become `:id`, and the hash route counts as the path. Once a page is checked, its page
structure (`signatureOf`) refines the group. The page budget is spread across templates: each
template's first instance comes first, then more instances (up to `--per-template`, default 3,
chosen to differ in query and path) until the budget runs out. Pages not checked are reported as
`same template as <checked URL>`, never dropped silently.

## Not done in the prototype

- Vue/Svelte/Angular runtime owners (`__vueParentComponent`, Svelte dev metadata). Without them,
  those apps fall back to the structural inventory.
- `XMLHttpRequest` data (only `fetch` is wrapped).
- Risky values in forms the user types into (the flows engine covers input; this measure covers
  data the app shows).
