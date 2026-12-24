# Control-runtime conformance vectors

A control runtime runs inside the guest process, next to the product code. It stands
in for a boundary (a database client, an HTTP SDK, a clock) and answers the product's
calls from an admitted control plan. Afterwards it reports an **audit**: every call,
every call that went wrong, every outcome that was never used, and every call that
never finished.

The JavaScript runtime in `packages/contracts/src/controls.mjs` is the reference.
Future Python, Go, JVM and other runtimes must behave exactly the same. The vectors in
this directory are the gate: **a runtime is conformant only when it passes every
vector.**

## Files

| Path | What it is |
|---|---|
| `control-runtime/*.json` | One vector per file. The file name (without `.json`) equals the vector's `name`. |
| `control-runtime.behaviours.json` | The catalogue of behaviours. Every behaviour id must be covered by at least one vector, and every id a vector covers must be catalogued. |
| `../test/control-runtime-vectors.mjs` | The reference interpreter. Read it alongside this document. |
| `../test/control-runtime-conformance.test.mjs` | Runs every vector against `controls.mjs` as part of `npm test`. |

## Vector format

```json
{
  "format": "worlds-control-runtime-vector/v1",
  "name": "throw-outcomes",
  "description": "What this vector shows, in one or two sentences.",
  "covers": ["throw-sync", "throw-async"],
  "now": null,
  "temporal": false,
  "plan": { "schemaVersion": 1, "ports": [] },
  "calls": [],
  "expectedAudit": { "events": [], "unused": [], "unexpected": [], "pending": [] }
}
```

The fields are exact: the test rejects a vector with a missing or extra field.

- `covers`: behaviour ids from `control-runtime.behaviours.json`.
- `now`: `null`, or an ISO time. When set, the runtime's clock reads exactly this time
  for the whole vector. Only replay expiry reads the clock.
- `temporal`: when `true`, the runtime is given the owned temporal runtime (gates that
  `release` steps open). When `false` it has none.
- `plan`: the control plan, given to the runtime as-is. It is **not** passed through
  `validateControlPlan` first. Some vectors use plans that validation would reject (for
  example, ticks on a sync operation, or `defer` outcomes). Their descriptions say
  "Runtime-only". A runtime must still behave as the vector says, because it cannot
  assume every caller validated.
- `calls`: the steps to run, in order (see below).
- `expectedAudit`: what the runtime's audit must equal **exactly** after the last step.
  The audit is taken immediately after the last step, without waiting for unfinished
  calls.

## Steps

Every step has an `op`. Named values (`as`, `target`) live in one namespace per vector.

| `op` | Fields | Meaning |
|---|---|---|
| `enter` | `stageId`, `causes` | Set the current stage and causes. |
| `hydrate` | `value`, `as`, `expect`, optional `stageId` + `causes` | Turn every `{"$control": id}` in `value` into a control reference, bind the result to `as`. With `stageId`, the references use that stage and those causes instead of the current ones. |
| `call` | `target`, `path`, `arguments`, `expect`, optional `construct`, `as`, `handle` | Start from the named value `target`, follow each key in `path` (object keys, array indices, or operation segments), then call the result with `arguments`. With `construct: true`, construct it instead (`new` in JS). |
| `await` | `handle`, `expect`, optional `as` | Wait for a call started with `handle` to settle. |
| `release` | `gate` | Open a temporal gate. Calls waiting on it may continue. |
| `turns` | `count` | Let `count` scheduler turns pass (see "Ticks and turns"). |
| `mutate` | `target`, `path`, `value` | Change a value the product received (sets the last `path` key). Used to show that values are copies. |

If a `call` has a `handle`, the runner does not wait. The call must return something
awaitable, and `expect` must be `{"pending": true}`. Otherwise the runner waits for an
awaitable result at once.

`as` on `call` or `await` binds the returned or resolved value. The value can then be
used as a later `target`, for example to call a control reference returned by another
call.

## Expectations

`expect` has exactly one key.

| Key | Meaning |
|---|---|
| `returns` | The call returned this value synchronously. |
| `throws` | The call failed synchronously. A string must equal the message exactly. `null` means any message. |
| `resolves` | The call returned an awaitable that resolved to this value. |
| `rejects` | The awaitable rejected. A string must equal the message; `null` means any. |
| `pending` | The call returned an awaitable (only valid with `handle`). |

Exact messages are used only where the plan configured them (a `throw` outcome, or a
recorded replay failure). Messages the runtime makes up are not part of the contract,
so those steps use `null`. The audit's `error` strings **are** part of the contract.

"Synchronously" means the failure happens at call time, before the product gets
anything to await. Map this to your language's nearest idea. For example, in Python
asyncio it means raising at call time rather than returning a coroutine that later
raises. Sync operations never return an awaitable.

## Value encodings

Vectors are JSON. A few values need special encodings:

- In `arguments`, `{"$nonJson": kind}` stands for a value JSON cannot hold. `kind` is
  one of `undefined`, `nan`, `infinity`, `function`, `cycle` (an object that contains
  itself) or `bigint`. Use your language's nearest equivalent that is not canonical
  JSON.
- In `expect`, `{"$controlReference": true}` matches any control reference.
  `{"$undefined": true}` matches an absent value. No current vector needs the second
  one.

## The audit

`audit()` returns `{ events, unused, unexpected, pending }`.

**`events`** has one entry per call that selected an outcome. Entries are listed in call
order and have exactly these fields:

- `callSequence`, `completionSequence`: see "Sequence numbers".
- `stageId`, `causes`: from the reference's hydration.
- `controlId`, `kind` (the port kind), `operation`, `attempt`.
- `argumentDigest`, `argumentShape`: see below.
- `outcome`: `return`, `throw`, `state` or `queue`. For a deferred call, this is the
  inner outcome.
- `ambiguity`: the throw ambiguity, or `null`.
- `committed`:
  - `return`: its committed flag.
  - `throw`: `true` only for `commit-with-response-lost`.
  - `state`: `true` unless the action is `get`.
  - `queue`: always `true`.
- `value`: the return value (raw, markers included) or the state or queue value.
  Otherwise `null`.
- `error`: the throw message, or `null`.
- `calibration`: `null`, or `{profileId, receiptDigest, inputDigest, validUntil}` for a
  replayed call.
- `deferredGate`: present only for deferred calls.

**`unexpected`** has one entry per call that went wrong. The fields depend on what went
wrong. Match them exactly:

| `error` | Fields besides `callSequence`, `completionSequence`, `stageId`, `causes`, `controlId`, `operation`, `error` |
|---|---|
| `invalid operation path` | `kind` |
| `arguments not canonical JSON` | none (no `kind`) |
| `operation not declared` | `kind`, `argumentDigest`, `argumentShape` |
| `control plan exhausted`, and replay blocks (`calibrated replay expired`, `no exact calibrated replay input`, `calibrated replay is ambiguous`) | `kind`, `attempt`, `argumentDigest`, `argumentShape` |
| `controlled outcome could not be applied` | `kind`, `attempt`, `argumentDigest` (no shape) |

For an undeclared port, `kind` is `"unknown"`. Key order inside an entry does not
matter; the lists themselves are ordered by when the entries were recorded.

**`unused`** has one entry `{controlId, operation, remainingOutcomes}` for each
operation that was called fewer times than it has outcomes. Entries follow plan order.
Operations with a `replay` are never listed.

**`pending`** has one entry `{controlId, operation, attempt, stageId, callSequence}`
for each event whose `completionSequence` is still `null`.

## Rules every runtime must follow

**Sequence numbers.** A single counter starts at 0. Each number is taken at the moment
something happens:

- An unexpected entry takes two numbers at once (call, then completion).
- An event takes its `callSequence` when it is recorded, and its `completionSequence`
  when its outcome is applied.
- When an applied outcome fails, the event keeps its `completionSequence` and the
  unexpected entry takes the next two numbers.

**Canonical JSON and digests.**

- `argumentDigest` and replay `inputDigest` are lower-case hex SHA-256 (no `sha256:`
  prefix) of the UTF-8 bytes of the canonical JSON of the whole argument list.
- Canonical JSON means:
  - object keys in ECMAScript property order of a sorted object: keys that are
    canonical array indices (`"0"`, `"2"`, `"10"`, up to 2^32 - 2) first, in
    ascending numeric order, then every other key sorted by UTF-16 code units
    (so `{"b":1,"10":2,"2":3,"a":4}` is `{"2":3,"10":2,"a":4,"b":1}`). This is
    what the reference produces, because it sorts the keys into a new object
    and `JSON.stringify` writes integer-like keys first;
  - no whitespace;
  - numbers written as ECMAScript `JSON.stringify` writes them (`1e+21`, `0` for `-0`,
    `0.30000000000000004`);
  - non-ASCII characters not escaped.
- Python's `json.dumps` escapes non-ASCII and writes `-0.0` by default, so it is **not**
  canonical as is. `argument-digest-and-shape` pins these cases.

**Argument shape.**

| Value | Shape |
|---|---|
| `null` | `"null"` |
| boolean | `"boolean"` |
| finite number | `"number"` |
| string | `{type: "string", length}`, where `length` counts UTF-16 code units (`"😀"` is 2) |
| array | `{type: "array", length, items}` |
| object | `{type: "object", fields: [{name, shape}]}`, fields sorted by name |

Any value at depth 8 is `"depth-limit"`. The argument list itself is depth 0.

**Operation names.**

- The operation name is the path joined by `.`. Calling the reference itself is
  `$call`; constructing appends `$new`.
- Each segment must match `[A-Za-z_$][\w$]*`, and a path has at most six segments.
- The declared operations are only the plan's own keys, never inherited names such as
  `toString`.

**Ticks and turns.**

- A turn is one pass of the host's macrotask queue (`setImmediate` in Node).
- An async outcome with `ticks: t` completes during the t-th turn after its call. With
  `t = 0` it completes during the call itself.
- Calls completing in the same turn complete in call order.
- A deferred outcome first waits for its gate, then for its inner outcome's ticks.
- Sync operations ignore ticks.

**State and queue keys.**

- Keys and channels are the JSON text of the resolved expression, using the resolved
  value's own key order. They are not canonical JSON; `state-key-order` pins this.
- Over 8192 characters of JSON text is invalid.
- `{"$arg": n, "path": [...]}` must have only those keys to count as an expression.

**Copies.** Every value handed to the product, stored in state or queued, is a copy.

**References are not awaitable.** Awaiting a value that contains a control reference
must not call into the reference.

## Running

`npm test` runs the vectors against `controls.mjs`. To run only the vectors:

```sh
node --test packages/contracts/test/control-runtime-conformance.test.mjs
```

When a vector fails, the assertion shows the actual audit next to `expectedAudit`.

## Adding a vector

1. Pick the behaviour. If it is new, add an id and a one-line rule to
   `control-runtime.behaviours.json`.
2. Write the file: `format`, `name`, `description`, `covers`, `now`, `temporal`,
   `plan`, `calls`, and `expect` on every step. Write each `expect` from the rule, not
   from what the code happens to do.
3. Set `expectedAudit` to `null` and run the vector. The failure prints the actual
   audit. **Review every field** against the rules above before pasting it in. A vector
   that records a bug is worse than no vector.
4. Run `npm test`.

A vector that pins surprising behaviour (like `state-key-order`) must say so in its
`description`. If that behaviour is later changed on purpose, change the vector and
the catalogue in the same commit as `controls.mjs`.

## Passing the suite in another language

Write a small runner in the guest language. It should:

1. Read each `control-runtime/*.json` file.
2. Create the runtime from `plan`, with a fixed clock when `now` is set and gates when
   `temporal` is true.
3. Interpret `calls` as described above, checking each `expect`.
4. Compare the audit with `expectedAudit`, as JSON values, exactly.

Use `../test/control-runtime-vectors.mjs` as the model. The runtime passes when every
vector passes.

# Process-control conformance vectors

The process control runtime installs clock and randomness cuts below any language
runtime: an `LD_PRELOAD` guest for dynamically linked processes, or a runtime-native
equivalent. `packages/contracts/src/process-controls.mjs` is the reference. Every guest
must reproduce the vectors in `process-controls/` exactly.

| Kind | Fields | Meaning |
|---|---|---|
| `random` | `seed`, `requests`, `expected` | Successive requests of `requests[i]` bytes return the hex `expected[i]`. One stream per world: byte `o` is byte `o mod 8` (little-endian) of `splitmix64(seed + (floor(o/8) + 1) * 0x9e3779b97f4a7c15)`. |
| `clock` | `clock`, `reads`, `expectedWallNs` | The `n`-th controlled wall-clock read returns `start + n * stepMs` in nanoseconds. The wall and monotonic clocks count their reads separately; a controlled monotonic clock starts at one second. A zero step freezes the clock. |

`../test/process-controls.test.mjs` checks the vectors against the reference. The
`LD_PRELOAD` guest (`packages/worker/src/process-control-shim.c`) is checked against
the same files by its build harness.
