# Feature status

Updated 9 October 2026. Resolve authorizes source-grounded proofs; it does not run customer commands or turn incomplete evidence into certification.

| Capability | Status | Remaining work / scope |
|---|---|---|
| Immutable source grants and private assurance API | Implemented; exercised through local QA | Production grants and current-head refresh must use ordinary control paths. |
| Causal graph, proof obligations and signed execution authority | Implemented; supported-profile evidence retained | Partial traces and unmapped source remain explicit. Autonomous complete blast-radius understanding is not established. |
| Typed synthetic HTTP authentication | Implemented for direct and validated batched requests | Shared Worlds contract validates exact auth objects; arbitrary credential-bearing JSON remains refused. |
| Revision-bound execution, receipt validation and cleanup | Implemented; scoped local proofs retained | Final integrated customer/PR execution and provider publication remain separate release gates. |
| Base static evidence reuse for build-neutral candidates | Implemented for Go native evidence; offline replay qualified | Needs a Worlds build-input record on the base evidence. Base executions only plan a pre-execution proof. The candidate still acquires writer authority for its own execution. |
| Java/Kotlin compiler evidence | Scoped local qualification | Unsupported compiler profiles, frontend semantics, inlining and complete causal coverage remain open. |
| Same-repository dependent PR evidence | Scoped physical qualification | Cross-repository connected PR coordination and real provider verdict qualification remain incomplete. |
| Queue ownership/cancellation/recovery | Scoped qualification in QA | 64 deliveries /16 latest heads retained; not a claim that all business proofs passed. |
| Independent Apple verification | Implemented; activation/qualification pending | Separate verifier deployment, reviewed provider identity and actual isolated execution are required. See DEPLOYMENT.md. |
| Cost authority and reservations | Implemented | Admission and provider invoice bounds differ; current paid-host requirements must pass before execution. |
| Every repository / every stack | Not complete | Capabilities and gaps must be established for each selected repository and revision. |

The product-wide source-pinned evidence and remaining work are in QA's `features.md`, `release_readiness.md` and `pilot_release_readiness.md`. No language-level support claim replaces a customer application proof.
