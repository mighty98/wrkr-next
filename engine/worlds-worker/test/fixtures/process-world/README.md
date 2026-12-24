# Process-world fixtures

One committed CLI per runtime, all with the same behaviour, so one world plan shape
proves the same process cuts in every language:

| Reads | Writes |
|---|---|
| argv, env `PW_NAME`, all of stdin, file `input.txt`, the wall clock (epoch ms), 8 bytes of OS randomness | stdout (six `key=value` lines), stderr (`probe done`), file `result.txt` (`<name>:<input>`), exit 3 when the first argument is `fail`, otherwise 0 |

`packages/intake/test/process-boundary-discovery.test.mjs` pins each fixture's boundary
inventory. `packages/worker/test/process-world-e2e.test.mjs` runs them in real worlds
when `WORLDS_PROCESS_WORLD_E2E=1` and Docker are available.
