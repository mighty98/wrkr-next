# Architecture: two engines, everything else on top

The wrkr answers two questions about a change. Each has one engine, and every feature uses that engine.

| Question | Engine | Where |
|---|---|---|
| What does this change touch? | **Nerve Graph** | `engine/resolve` |
| What does it do when it runs? | **Proofworld** (worlds) | `engine/worlds*` |

A laptop, CI, a self-hosted server and wrkr Cloud run the same two engines from the same source. Cloud adds
hosting, teams, shared history and signed receipts around them, never a better answer.

```text
review   verify   security   fix   accessibility   agent readiness      features: ask, judge, report
    \       |        |        |         |             /
     ----------  context: the code a reader needs  --                   one function, one budget
                     |                    |
              Nerve Graph            Proofworld
              facts -> graph         plan -> run -> compare
                     |                    |
        one adapter per language    one driver per surface
```

## Nerve Graph

1. **Facts.** One small reader per language turns files into the same facts, and one resolver turns those into symbols
   and references. It says what it could not resolve; it never guesses from a name.
2. **Graph.** Symbols, references, imports, routes, tests and data stores, in one shape for every language, stored
   on disk per file so only changed files are read again.
3. **Queries.** `callers`, `callees`, `impact`, `tests`, `routes`, `context`. Features use these and nothing lower.
4. **Receipts** (Cloud). Signing and proof obligations read the graph. The graph does not depend on them, and
   loading it must not load Proofworld, a browser, a database or a service.

## Proofworld

1. **Plan.** Which surfaces the change reaches (library, CLI, API, UI, jobs), from the graph's `impact`.
2. **Run.** Base and head in the same controlled world. One driver per surface. In a container when Docker answers,
   in a plain process when it does not; the report says which, and what that could not prove.
3. **Compare.** Differences with their evidence. A model may judge whether a difference was meant; it never invents one.

## The reading

A change is read once (`engine/reading`), and every check uses that reading: review shows it, verify runs its tests,
security asks it.

1. **Parts.** The change is cut along the graph: one changed function, or a few short neighbours, each with the class
   around it, what it calls and who calls it.
2. **Read.** One reader for each part. It is not asked for bugs; it writes down what somebody needs to come out in every
   case, then what does come out and what is left behind. A case that does not fit is a suspicion.
3. **Join.** One reader over the whole: do things that must agree do so, is a step that was taken in one place missing in
   another, is everything the change promises there.
4. **Settle.** One reader for the suspicions of a file, who may look anything up. It walks each test through the code
   and writes it so that it can be run.
5. **Sort.** A test that ran decides. Where nothing could run, only what was followed to its end counts. Severity sorts
   the list and drops nothing.

**What a suspicion is** (the one shape between the reading and whoever uses it):

```text
{ file, line, title, why, change, severity, says, who, when, walk, scenario, test, untested, proof? }

says      breaks    somebody gets a wrong result, loses something, or a hole opens
          less      nothing breaks today, but somebody will pay for it and the author would change it
          noise     who pays, when, or what to change cannot be said for this code: never shown
          cleared   it does not happen
          open      nobody could tell

test      { kind: 'code',    code, must, holds }                                   body of an async function (load, tmp, require)
          { kind: 'request', method, path, headers?, body?, before?, must, holds }
          { kind: 'page',    path, steps: [{ do, on, value }], must, holds }       do: click, type, choose, press, go
          null: `untested` says why

must      one sentence that has to be true afterwards
holds     the same as a JavaScript expression over `result`: the returned value; { status, body }; { text, url }

proof     { verdict: 'broken' | 'new' | 'before' | 'cleared' | 'open' }, from running the test before and after the change
```

Running a test runs the project's code, so the reading never does it by itself: a caller that was asked to run the
project hands it `prove` (`cli/verify/prove.js`).

## Every language, correctly

No tool can list every call by reading code: reflection, injected objects and duck typing are decided at run time.
Correct therefore means: **what we say is right, and what we could not see is named.** Three layers get there, the
same for every language:

1. **One resolver, in the Nerve Graph, for every language.** A small reader per language turns its files into the same
   facts: scopes, imports, classes and what they extend, declared types, assignments, returns. The resolver works out
   what each value is and so which function a call reaches, including every subclass version that may run. A name alone
   never links anything. Outside compilers and indexers are the yardstick we measure against, not a dependency; a
   library goes inside only when it earns its place.
2. **Proofworld fills what reading cannot.** A run records who really called whom. Those links enter the graph marked
   as seen at run time, at the revision they were seen.
3. **The rest is an explicit unknown** at that place in the code, returned by every query.

When a language's toolchain or packages are missing, the adapter runs in Proofworld's container; without Docker, the
graph falls back to file level and says so.

Proofworld is language-neutral wherever the program has an outside: HTTP, command line, files, messages, screens. Only
two things are per language: installing and starting the project, and calling a function directly (the library surface).

**A language is supported when all of this is measured**, on at least three real open-source projects we did not tune on:

| Check | Bar |
|---|---|
| Callers found, against the compiler's own answer | 95% |
| Callers listed that are wrong | under 2% |
| Unresolved calls that are reported as unknown | all |
| Projects that install and start in a world | 90% |
| Reverted real fixes whose difference shows on library, CLI and API | scored and published per surface |
| False alarms on clean changes | 0 |

Status (2026-12-23). The Nerve Graph column is `engine/graph`, the core that review on this branch reads. "Unseen" is a
project no rule was written on. Where there is no compiler to ask, the measure is weaker: names only one function has
must be linked from every place that writes them, and links are read by eye.

| Language | Nerve Graph | Proofworld |
|---|---|---|
| TypeScript, JavaScript | against the compiler: 98.7% of 2,443 callers on five projects, 96.6% on cal.com, 0 wrong on typed code. A whole untyped project (Bruno, 564 functions): 98.8% found; the 139 links the compiler did not have were checked in the source and are right, it cannot follow `require` and values there | runs; library surface measured on one project |
| Python | against real calls: 97% of 2,069 on three projects, 93% of 932 on three others; unseen first run 91% | has a runner; not measured |
| Java | against the compiler: 99.6% of 132,701 calls, 0.1% wrong; unseen 98.6% | has a runner; not measured |
| Rust | against rust-analyzer: unseen 97.0% found, 0.2% wrong; 97.6% to 99.2% on the three it was built on | has a runner; not measured |
| Go | unique names: 98.0% (Grafana) | has a runner; not measured |
| C# | unique names: 98.3%; 48 links read by eye, 1 wrong, since fixed | has a runner; not measured |
| Kotlin | unique names: 96.0% and 92.8%; 48 of 48 read by eye right | has a runner; not measured |
| PHP | unique names: 88% to 100% on three projects; 44 of 44 right | has a runner; not measured |
| Ruby | 60 of 60 links read by eye right; links guessed from a name are marked as such | named in the code; not measured |
| C | against GCC's call graph: 99.0% (lz4), 0 wrong; unseen first run (cJSON) 66%, 0 wrong, since its functions stand in macros; 100% with that rule | none |
| C++ | against GCC's call graph: 99.5% and 97.5%, up to 0.4% wrong; unseen (yaml-cpp) 73.7%, 0 wrong: 25% are calls inside templates that only an instantiation decides, all named as unknown, 1% missed in silence | none |
| Swift | no compiler to ask on the machine it was built on: names only one function has are linked in 85% to 91% of their places (three projects), 28 of 28 firm links read by eye right, one of them then reported in the wrong file (fixed); links by overload are marked as likely. **Not at the bar yet** | none |
| others | not read: review falls back to the changed code alone | none, or not checked |

## Rules

- **No second engine.** A feature that needs callers, impact or a base/head run asks these two. A private copy in a
  feature is a bug.
- **Fix the cause in the engine**, in the adapter or driver where the fact is wrong, not in the feature that noticed.
- **No secret leaves.** One list says what a secret is (`engine/secrets/formats.json`): the security engine is built with it, the hooks and the checks without AI read it, and every way to a model goes through `sending` or `hide`, which take secrets out.
- **Free first.** What an engine can prove needs no model. A model gets `context` from the graph, never whole files.
- **Unknown is an answer.** Every query can return what it could not see, and features show it.
- **Measured per language and per surface.** Callers are scored against the language's own compiler, runs against
  reverted real fixes. A language or surface with no score is "not measured", not "supported".

## Where the code is today (2026-12-23, branch product/one-graph)

| Part | State |
|---|---|
| `engine/graph` | the one resolver, twelve languages, no service and no browser behind it |
| `engine/resolve` | the older graph, still under Cloud verify. To move onto `engine/graph` |
| Review | on `engine/reading`. On 20 public pull requests not opened before, tried with Haiku subagents and not yet with the product's own calls: 31 of 59 known bugs named (22 by the review it replaces), F1 0.40 against 0.41 by the list of known bugs alone. Three blind readers each on all other comments: 65 real problems in 97 comments, against 41 in 49. Two of the 97 were false, the others true but small, which is why there are three kinds now; how well they are told apart is not measured yet |
| Verify, local | walks both versions side by side on the engine's own stage (`engine/state/stage.js`: paused clock, everything pending counted); what the changed code holds decides which states are new (`cli/verify/held.js`, `reach.js`); knows from the browser whether the changed lines ran, and which ran where the versions part (`ran.js`, `walk.js`). Nothing that would change data on a server elsewhere leaves the machine (`cli/verify/outside.js`). Both versions run in copies with the same data, the ignored files too, and go back to it before each start once the app's server is seen to keep what it is sent; where they use one database, nothing is written and that is said (`cli/verify/data.js`). 21 small apps by somebody who does not know how it works, first run: 10 of 15 breaks caught, none of 6 harmless changes reported; 15 of 15 after the causes of the five misses were fixed, which is no measurement of unseen code any more |
| Verify, Cloud | on `engine/resolve` and Proofworld, through a service |
| Security | own Rust data-flow engine. It stays for data flow, and takes callers and context from the graph |
| Fix, accessibility | on neither |

## Order of work

1. Nerve Graph: load on its own; type-aware TypeScript references; the caller score in the gate.
2. Review on the graph, name search deleted, re-scored on the 40 held-out pull requests with its cost.
3. Language by language to the bar above, both engines together: Python, Java and Kotlin, Go, C#, then PHP, Ruby,
   Rust, C and C++, Swift.
4. Proofworld on a laptop from the npm package; local and Cloud verify become one.
5. Security, fix and accessibility take context and impact from the graph.
