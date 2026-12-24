# Resolve deployment

The authoritative handoff is [DEPLOYMENT.md](../DEPLOYMENT.md), including image
construction, external application requirements, source grants, secrets,
networking, preflight and authenticated verification.

`Dockerfile.sandbox` and `Dockerfile.supervisor` are legacy substrate assets, not
supported Resolve service deployment paths. The current service image is the
repository-root `Dockerfile`; Worlds owns execution and isolation.
