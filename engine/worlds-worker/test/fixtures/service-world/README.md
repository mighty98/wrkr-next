Service world fixtures: one HTTP service per language whose `/quote` route
reads an env value, the wall clock and randomness, and calls an outside rates
API. `service-world-e2e.test.mjs` runs each in a service world: the process
tier cuts the env read, the clock and the randomness; the network tier
answers the rates API; two fresh instances must agree.
