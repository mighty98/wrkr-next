# Deployment entry point

Use [DEPLOYMENT.md](DEPLOYMENT.md) for the authoritative commands, required private configuration, lifecycle and verification procedure. [features.md](features.md) records current qualification and pending work.

Pin this repository, QA and its other service dependency to reviewed commits. Retain the previous immutable artifacts and private configuration references for rollback. Never include customer source, private state or secrets in release archives. Keep services private and preserve source-grant, funding and cleanup authority during upgrades.

For the managed thewrkr release, follow QA’s `deploy.md`; it owns the cross-service deployment order, credential bindings, selected-customer policy and rollback. Merging code does not deploy the service or establish a live qualification.
