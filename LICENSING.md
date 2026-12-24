# Licensing

The wrkr is open-core. Almost everything here is permissively licensed; one
component: the sealed-world execution engine, is source-available.

## The split

| Part | What it is | License |
| --- | --- | --- |
| CLI, engine, checks | `cli/`, `engine/`, `packages/review`, `packages/security`, `packages/accessibility`, `packages/config`, `packages/vscode`, and the rest | **Apache-2.0** |
| Sealed-world engine (worlds) | `packages/worlds` and `packages/worlds-*`: builds and runs your app in isolated OCI containers to prove a change (deep `verify`) | **Elastic License 2.0** (source-available) |

Each `worlds*` package carries its own `LICENSE` (Elastic License 2.0); everything
else is covered by the root [LICENSE](LICENSE) (Apache-2.0). See [NOTICE](NOTICE).

## What the Elastic License 2.0 means for you

You **may**: read the source, run it, self-host it (bring your own Docker and AI
key), modify it, and redistribute it: for free.

You **may not**: provide the `worlds` engine to third parties as a hosted or
managed service that exposes a substantial set of its features. That's the one
thing reserved for the wrkr Cloud.

This is the only line between the open project and the paid product. We run the
sealed-world engine for you: hosted runners, no ops, CI/PR checks, dashboard,
org history: as the wrkr Cloud. The algorithm isn't hidden; the service is ours
to sell.

## Why this way

Pulling the sealed-world engine out of the open project entirely would gut what
makes it worth adopting: the deep `verify` is the point. Leaving it fully
permissive would let a hyperscaler resell it as a service. Source-available (run
it yourself, don't resell it) keeps both the adoption and the business.
