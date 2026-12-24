# the wrkr worlds

A world runs your service with everything it depends on under control, on your own Docker:

- **Time and chance.** The clock is frozen and moved to each request's instant. Randomness is seeded.
- **Inputs.** The environment values and files your code reads come from the world's plan.
- **Outside services.** Every service your code calls is answered by a stand-in. Anything else it reaches for (another host, an address literal, a raw socket) is refused and reported, not silently allowed.
- **Data stores.** Postgres, MySQL, MariaDB, Redis, MongoDB, MinIO, Kafka, RabbitMQ and others run as owned engines. They are migrated by your repository's own tool and seeded with rows.
- **Two runs that must agree.** Every request runs against two fresh instances in the same world. If their answers differ, the run is refused as nondeterministic and the fields that differ are named.

`wrkr verify` uses a world when Docker answers. It runs your service before and after the change in the same world and reports the requests whose answers changed. Your AI says which of those changes are broken and which the change meant. Without Docker, verify runs the screen diff instead and says so.

## A world is not a security sandbox

A local world controls what your app *sees*. It does not contain what your app *does*. The service runs in ordinary containers on your Docker, with the rights Docker has on your machine. Run code you don't trust in the wrkr cloud, which runs each world in its own VM.

## Packages

| Package | What it is |
|---|---|
| `@thewrkr/worlds` | One import for everything below, and the runner (`runner/`) that `wrkr verify` starts as a container beside your Docker engine |
| `@thewrkr/worlds-intake` | Discovery: what a service reads (env, files, clock, randomness), the outside services it calls, its data stores |
| `@thewrkr/worlds-worker` | The worlds on Docker: process, network, storage, service and module worlds, and the language guests (Node, Python, Go, JVM, .NET, Rust, Ruby, PHP) |
| `@thewrkr/worlds-boundary` | Stand-ins for outside services: state machines, a catalogue of emulators, recorded HTTP(S), gRPC and TLS replays, the network world's gateway |
| `@thewrkr/worlds-contracts` | The plans, receipts and evidence formats, and their validators |
| `@thewrkr/worlds-core` | The kernel: admission, evidence, the local daemon |
| `@thewrkr/worlds-microworld` | The MicroWorld kernel (the fidelity ladder) |
| `@thewrkr/worlds-store` | The local content-addressed store |
| `@thewrkr/worlds-cells` | The small programs that run inside a world's containers (gateway, route, replays) |
| `@thewrkr/worlds-browser-journey` | Browser journeys in a world |

## Where it came from

These packages come from Worlds (commit `92d2fda`), a private engine that had no licence. The founder decided on 2026-12-11 that the wrkr absorbs it and that these packages are licensed under Apache-2.0.

The hosted service stays commercial (the wrkr's `ee/proof`): isolation on VMs for code you don't trust, signed receipts and their independent verification, calibration of stand-ins against real providers with your stored credentials, hosted parallel runs, and evidence retention.

Internal protocol names (`Worlds…` record kinds, `WORLDS_*` variables) are kept, because they are part of sealed receipts and digests.
