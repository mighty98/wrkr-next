# Deploy Resolve

Resolve is a private, stateful Node service. QA calls its authenticated HTTP API;
Resolve calls a separately deployed Worlds daemon. Worlds owns customer
execution and its OCI engine. Resolve does not need a Docker socket at runtime.

This is the deployment handoff, not a release-certification claim. API readiness
checks do not close unresolved customer causal gaps.

The shipped CLI can install a GCP bounds provider from an exact operator pin,
the durable watchdog registry, live Compute Engine reads, and Worlds's
authenticated host-cap readiness. Its v2 quote separates hard-bounded runtime
units from cleanup/tax invoice variance backed by an exact operator-funded
attempt hold. The customer debit is fixed from this allocation; the eventual
cloud invoice has no hard maximum. The current shared control-plane project
cannot pass the chargeable-logging fence, and no full paid customer proof has
passed. API readiness or a live GCP watchdog is not approval for paid guest
execution.

## Independent AWS Apple verifier deployment

The AWS Apple routes require an operator-owned Resolve service reachable from
QA's configured `ASSURE_APPLE_RESOLVE_ORIGIN`, with its runtime bearer supplied
to QA as `ASSURE_APPLE_RESOLVE_TOKEN`. Inject the following variables into that
actual Resolve process through the deployment platform's private secret bindings:
`RESOLVE_APPLE_AWS_ACCESS_KEY_ID`, `RESOLVE_APPLE_AWS_SECRET_ACCESS_KEY`,
`RESOLVE_APPLE_AWS_ACCOUNT_ID`, and `RESOLVE_APPLE_AWS_REGION`. Temporary
credentials also require `RESOLVE_APPLE_AWS_SESSION_TOKEN`. The account and region
must match the reviewed AWS pair. These are process environment variables;
`scripts/deployment.mjs render` does not persist them into the service JSON, and
exporting them in a build or operator shell does not configure a running service.
Credentials are read at startup, so rotation requires replacing the service
environment and restarting the process before temporary credentials expire.

Use an independent read-only AWS principal, separate from QA's command principal.
The implemented provider reads are SSM `DescribeDocument`,
`DescribeInstanceInformation`, `ListCommands`, and `GetCommandInvocation`.
The verifier does not need `SendCommand`, host creation, or termination rights.
Keep credential values out of Terraform variables/state, image layers, command
arguments, request payloads, and logs. The QA control Terraform module now offers optional `apple_verifier` resources
for a separate Cloud Run service, dedicated service account, and empty independent
read-secret containers when AWS is configured. GitHub-only deployment requires
just the shared bearer and leaves AWS verification unavailable. Supply exact
numbered secret versions outside Terraform.
The central service image must include this Resolve revision; Terraform does
not build or upload it.

QA's existing `infra/gcp/proof-host/startup.sh` instead starts a per-repository
Resolve service behind Caddy, with only `HOME` configured in its systemd
environment. Its `wire.mjs resolve-config` renders source-scoped service JSON
and rotates the runtime bearer on boot. It does not inject these AWS variables
and is not deployment wiring for the central Apple verifier. Do not distribute
the independent AWS principal to those customer proof hosts. The optional
`infra/gcp/control/apple-verifier.tf` service is separate from that tenant path.
Its deterministic origin becomes QA's verifier origin without a resource cycle.

The dedicated image command is:

```sh
node /opt/resolve/dist/apple-verifier.js
```

It takes `RESOLVE_TOKEN` and Cloud Run's `PORT` (default 8080), listens on
`0.0.0.0`, and reuses the existing bearer authentication and 1 MiB body limit.
It permits only the three Apple verification POST routes; source grants,
analysis, proof execution, capabilities, and physical-cost routes return 404.
It has no state directory, Worlds connection, or source grants and needs no
persistent disk. Its ephemeral unused receipt key is never a retained issuance
authority. Cloud Run uses a TCP startup probe; successful startup is process
health, not provider readiness. The container endpoint is network-reachable
and protected by the application bearer, matching QA's existing verifier client.

Without the four required variables, authenticated
`POST /v1/assurance/apple/aws/preflight` and
`POST /v1/assurance/apple/aws/verify` return 503. Partial configuration fails
startup. After the separate central service is configured, qualify its
authenticated preflight against the exact reviewed authorities. A fresh
preflight verifies provider authority only (`executionProven: false`); it does
not certify an executed customer proof or release readiness. Central service
provisioning, secret injection, and live AWS verification remain deployment
requirements, not outcomes of the local HTTP qualification.

## Operator N4 host provisioner

`scripts/gcp-n4-provisioner.mjs` is the separate reusable-host provisioner.
Install the reviewed Resolve build, Google Cloud CLI, private credentials,
and `deploy/gcp-n4-provisioner.service` on the **operator control host**, never
inside the billed guest VM. The systemd unit requires and starts the separate
`gcp-resource-watchdog.service` first. Both processes use the same local SQLite
directory and `resolve-operator` account. Direct command execution requires an
already active watchdog. No cloud resources are created by building or
installing these files.

The private `/run/resolve/private/gcp-n4-provisioner.json` has this shape:

```json
{
  "version": 1,
  "shape": {"projectId":"example-project","zone":"asia-south1-b","name":"reviewed-unique-host-name","diskName":"reviewed-unique-host-name","machineType":"n4-standard-2","vcpuCount":2,"diskType":"hyperdisk-balanced","diskSizeGiB":120,"provisionedIops":3000,"provisionedThroughputMb":140,"maxRunDurationSeconds":5400},
  "image":"projects/ubuntu-os-cloud/global/images/exact-reviewed-image",
  "imageId":"3456789012345",
  "network":"existing-reviewed-vpc",
  "subnet":"existing-reviewed-subnet",
  "networkTag":"proof-n4-host",
  "firewallRule":"proof-iap-ssh",
  "pinFile":"/var/lib/resolve-gcp-fence/n4-pin.json",
  "fenceDirectory":"/var/lib/resolve-gcp-fence",
  "fundingFile":"/run/resolve/private/gcp-host-funding.json",
  "tariffsFile":"/run/resolve/private/physical-tariffs.json",
  "worlds":{"origin":"https://PRIVATE_WORLDS","token":"PRIVATE_DAEMON_TOKEN"}
}
```

`ensure` verifies the exact boot image numeric ID, existing subnet/network,
and effective ingress firewall scope before creation. It creates a VM with no
external IPv4 address, one exact network tag, and only the reviewed IAP SSH
rule applicable to that tag. After creation it checks the disk's immutable
`sourceImageId`, network interface, and absence of a public address. Private
Google Access or Cloud NAT needed for guest downloads must be provisioned and
priced separately; neither is created here. `ensure` locks the full VM/disk liability before creation, persists a create
attempt, creates only the exact N4 instance and boot disk in an existing
network, reads the numeric VM/disk IDs, converts the hold into a watchdog
fence, and publishes an immutable private pin. A lost create response is
reconciled by exact name and live shape; an absent VM after an attempted create
stays uncertain and is not retried automatically. A later `ensure` reuses the
same funded host across tenants and attempts while it is live. Deletion and
disk reclaim remain owned by the independent watchdog.

Run `status CONFIG EXACT_SCOPE.json` to request Worlds's authenticated
host-cap readiness for one `{tenantId,repositoryId,revision,sourceAccessRef,
grantGeneration,attemptId,leaseId,maxQuanta,expiresAt}` scope. The output
sets `placementReady` only after a fresh watchdog observation and an exact
Worlds placement cap. `status CONFIG` without a scope reports only the
funded host; it does not claim a ready customer placement.
The status JSON also reports the funded pool, held and remaining operator
micros, exact host hold and per-host contingency, with `providerHardCap:false`.
These are operator reserves, not customer credit or observed cloud billing.
Configure Resolve `physicalCost.gcp.pinnedFile` to the immutable pin path and
start Resolve only after provisioning. Resolve independently rechecks the live VM, fence,
and scoped Worlds cap at each quote. A failed provisioner or stale host cap
denies admission.

This is a deployable control-host slice, not an installed cloud environment or
a complete guest bootstrap. The reviewed image must separately start the
Worlds host/front services and expose the authenticated placement route.
Existing VPC, subnet, image, public IP, logging, and tax charges are outside
the VM/disk pool and still need hard bounds. Customer settlement also needs an
explicit allocation between the operator host backstop and attempt quotes;
paid dispatch remains closed.

The optional private `physicalCost` configuration has this shape; the pinned
values must name the exact existing VM and billable disk shape. The fence
directory must be the same private local state used by the separate operator
watchdog process, not a customer or guest mount:

Paid candidate preparation additionally requires Resolve `stateDirectory` to
be the root of a dedicated private, fixed-size ext4 receiver volume. Resolve
and Worlds front must see the **same** `stateDirectory/source-candidates`
directory. Set Worlds front's operator-owned
source map `candidateProjectionDirectory` to that absolute path; never set it
in a guest source map. Give Resolve's private Worlds connection the separate
`sourceGrantToken` from Worlds's retained source-grant control state. Before
issuing each candidate quote, Resolve writes a fresh canary to that volume and
requires Worlds front to read its exact digest. After guest import it checks
the front's exact candidate revision and grant epoch. On revocation it drains
Worlds front first, then Resolve readers and receiver bytes; a new grant
cannot issue while the old receiver hold remains. The stock GCP CLI can now
configure a separately funded v3 candidate lease with zero analysis quanta,
its own host/risk hold, and the exact receiver reservation. It refuses startup
if the private Ed25519 key or dedicated volume is unavailable. This wiring
does not certify a customer PR proof or the live guest import path.

```json
{
  "physicalCost": {
    "tariffsFile": "/run/resolve/private/physical-tariffs.json",
    "signingKeyFile": "/run/resolve/private/physical-signing-key",
    "issuerToken": "OPERATOR_ISSUER_SECRET",
    "recorderToken": "OPERATOR_RECORDER_SECRET",
    "candidate": {"privateKeyFile": "/run/resolve/private/candidate-ed25519.pem"},
    "gcp": {
      "fenceDirectory": "/var/lib/resolve-gcp-fence",
      "hostFundingFile": "/run/resolve/private/gcp-host-funding.json",
      "provisionerConfigFile": "/run/resolve/private/gcp-n4-provisioner.json",
      "pinnedFile": "/var/lib/resolve-gcp-fence/n4-pin.json",
      "baseManifestSha256": "sha256:REVIEWED_MANIFEST_DIGEST",
      "baseRootfsSparseDigest": "sha256:REVIEWED_ROOTFS_DIGEST",
      "riskCollateralMicros": 1000000
    }
  }
}
```

This block belongs in the same private service JSON as the other Resolve
settings; it is not a standalone configuration. The deployment renderer does
not generate the block. Keep the issuer and recorder credentials separate from
the service, provisioner, and Worlds tokens. No GCP or watchdog resources
are created by Resolve startup. The service image includes the pinned Google
Cloud CLI package, watchdog, and enrollment scripts. Run the watchdog as a separately supervised
process on the operator control host, mount its private local SQLite directory
into Resolve at the configured `fenceDirectory`, and provide an operator-owned
gcloud credential configuration to both processes. That control host must be
separate from the jailed guest VM. A missing mount, inactive watchdog, or
unavailable GCP credential makes quote admission fail closed. Building the
image and starting Resolve do not start the watchdog.

The operator-owned `hostFundingFile` is a private, same-owner JSON file:

```json
{"version":1,"poolId":"gcp-proof-pool-1","budgetId":"reviewed-subscription-allocation-1","source":"subscription","fundedMicros":25000000,"contingencyPerHostMicros":5000000}
```

`source` may be `subscription` or `trial`. The budget ID names an allocation
in the operator's own finance system; Resolve does not verify bank or provider
balance. The pool ID and ceiling are immutable once registered in SQLite. The
host enrollment prices the entire pinned VM and disk interval from VM creation
through the independent deletion/reclaim deadlines using the private tariff
file, adds the explicit `contingencyPerHostMicros`, then atomically holds both
against this pool before VM creation. This is operator collateral for costs
outside the normal VM/disk window, not a provider hard cap or a customer
charge; it cannot substitute for a missing physical quote axis. Existing
funding pools without this field cannot be used by the new provisioner.
Startup time and
an unconverted trial consume operator budget even without a customer quote.
A missing, changed, or exhausted pool prevents new host enrollment.

`physicalCost.gcp.riskCollateralMicros` is a private operator policy amount,
held atomically from that host's funded contingency for each distinct proof
attempt. Replaying the exact lease reuses its claim. Once the contingency is
exhausted, new attempts are refused even if CPU and disk time remain. The
example amount is illustrative; it is not a measured loss limit or a cloud
billing cap. Historical attempt receipts without collateral consume the
remaining host contingency and cannot be used to admit further risk-backed
work. The provisioner status reports held and remaining attempt collateral.

The operator provisioner must reserve the full host budget **before** calling
Compute Engine create. The N4 acceptance wrapper invokes this reviewed plan
before its first cloud create. The equivalent operator command is:

```sh
node /opt/resolve/scripts/gcp-host-budget-plan.mjs plan \
  /run/resolve/config.json PROJECT ZONE VM_NAME
```

The plan locks the private pool ceiling, exact shape, reviewed tariff, and
worst-case VM/disk lifetime in SQLite. Replaying it is idempotent. An unfunded
plan refuses creation. Immediately before the provider create call, invoke
the same command with `attempt` instead of `plan`. This durable marker means a
failed or ambiguous create can never be treated as an unused plan. If create
was never attempted, `release` with the same
arguments requires a provider observation proving both names absent.
Ambiguous creation retains the hold; converted host expense stays charged.

After the exact pinned VM exists, enroll it on the control host with the
private Resolve config:

```sh
node /opt/resolve/scripts/gcp-resource-fence-enroll.mjs \
  /run/resolve/config.json
```

For a dynamically named acceptance VM, append `PROJECT ZONE VM_NAME
NUMERIC_INSTANCE_ID`. The command reads the live VM and disk IDs and derives deletion and reclaim
deadlines from the VM creation time and provider max-run limit. It writes an
immutable local receipt; it does not create or delete cloud resources. The
receipt binds the host funding hold, exact fence, tariffs, and pool. The
watchdog must observe that exact enrollment before quote admission. Each
monetary attempt lease then acquires an atomic nonrefundable slice of the
finite host budget. A different host identity cannot reuse either resource
name, even after cleanup. Keep the
watchdog and Resolve mounts on the same local SQLite filesystem. Do not use a
network filesystem for this registry. The separate systemd template at
`deploy/gcp-resource-watchdog.service` is a deployment example, not an active
service or a guarantee that the provider will delete during an outage.
This registry permits repeated attempt leases on the same pinned VM while the
sum of their resource and operator-risk holds fits its finite budget. The
current project cannot pass the chargeable-logging fence, so paid issuance
remains closed there.
The host pool is a funded operator reserve for the planned lifetime and an
explicit contingency, booked once per
host. Per-attempt quote holds are separate customer exposure and do not debit
the pool again; they must not be summed with the pool as two provider bills.
The contingency can be exhausted by delayed deletion or other provider
charges. New host creation and attempt admission now stop if any earlier
funded host in the same pool is past its reclaim deadline without watchdog
confirmation that both its VM and disk are gone. This is a resource-cleanup
stop; delayed or unmatched cloud invoice charges remain unobserved. Final
cloud billing still needs automated reconciliation and an invoice-driven
admission stop. The reserve does not certify a hard provider-spend ceiling.
An attempted VM creation that never enrolled a watchdog fence also stops new
spend from its pool once its funded lifetime expires. Run
`scripts/gcp-host-budget-plan.mjs reconcile` for that exact plan only after
the deadline. Recovery requires one completed provider insert operation and
verified absence of both exact resource names at least two minutes later.
It permits other funded plans while retaining the entire ambiguous host hold;
an empty VM list alone is not an invoice receipt or permission to refund it.
The current quote still prices conservative per-attempt VM/disk capacity, so
settlement needs an explicit allocation rule before customer billing.
The Worlds N4 acceptance wrapper has a pre-creation gate. The operator N4
provisioner above is a separate installable path; neither has been deployed
as paid infrastructure. The older
`deploy/gcp_provision.sh` creates a different N2 lab host without this pinned
cost envelope and is not a paid runner.
The proposed quote expiry must also fit Worlds's observed remaining host
lifetime **after** its shutdown grace. A 60-minute host cap cannot cover a
60-minute proof observation plus a two-minute cleanup allowance; provision a
longer-lived host or a shorter reviewed proof tuple before requesting a quote.

## Provision the external applications

Use a Linux container host or container service with persistent disks, private
networking, outbound access to Worlds, and operator-managed secrets. Create
separate Resolve and Worlds services. Deploy Worlds using its own release
instructions and provision its execution capacity before configuring Resolve.
No cloud account, app, disk, DNS record, or credential is created by these scripts.

Resolve needs:

- A persistent writable state directory, including analyses, jobs, evidence and
  frontier checkpoints. Start with one replica per state directory; no shared
  multi-replica filesystem coordination is promised.
- Clean, pinned Git checkouts and explicit tenant/repository source grants.
  Mount repository snapshots read-only and separate cache directories writable.
  Provision equivalent grants in Worlds; IDs and revisions must agree,
  while filesystem paths are local to each service.
- A durable receipt signing key and a bearer token supplied as secrets. Preserve
  the signing key and state together across restarts. QA receives the Resolve
  token; Resolve receives the Worlds token. Do not expose either API publicly
  without a protected TLS endpoint and access controls.
- Resource limits sized for the selected workload. The image does not reserve
  RAM or CPU automatically. Validate actual customer analyses within operator
  limits before production traffic.

Resolve runs one analysis frontier per repository scope at a time. Its default
`frontierMaxConcurrentScopes` is **1**, so a second large graph cannot silently
double memory use on an 8 GiB host. To allow independent repositories to make
progress concurrently, set `RESOLVE_FRONTIER_MAX_CONCURRENT_SCOPES=2` when
rendering the private configuration, or put `"frontierMaxConcurrentScopes": 2`
in that configuration before starting Resolve. The accepted range is 1–4;
each additional slot may hold another full graph in memory. Keep the value at
1 until representative customer analyses show adequate RAM headroom. The
`/v1/assurance/activity` response reports `activeFrontierQuanta` and pending
jobs; inspect it alongside process RSS while sizing this limit. A long valid
preparation is not cancelled just to free a slot, and its durable checkpoint
survives a restart.

## Build the matched release

Use Node 22.13 or newer for tooling and Docker Buildx for image construction.
The Dockerfile pins the runtime base. For host-side npm checks, place the matching
Worlds checkout beside Resolve at `../worlds`, as required by the locked
local package dependency. Install/build from committed lockfiles:

```sh
npm ci --ignore-scripts
npm run check
node scripts/build-image.mjs --worlds /releases/worlds --tag resolve:RELEASE
```

The Worlds checkout must be the reviewed matching release. The build script
checks its package name/version against Resolve's lock; that check alone does
not pin a Git commit. Record both commits and the resulting image digest in your
release record. The image packages Worlds libraries; no sibling source mount
is needed in the running container. Push the resulting image to your operator
registry and select its immutable digest in the external application's settings.

## Configure source grants and secrets

Copy `.env.example` to an operator-private location. Populate the required renderer
inputs from the secret manager; the AWS verifier group is optional and configured
in the service environment separately. The deployment helper reads exported environment
variables; the service reads the generated JSON, not `.env` automatically.
Generate independent high-entropy bearer tokens and a base64 receipt key of at
least 32 random bytes. Do not put secret values in shell command arguments,
source control, logs, or this document.

`RESOLVE_CAPABILITIES_FILE` must contain an array of operator-controlled grants:

```json
[
  {
    "tenantId": "YOUR_TENANT_ID",
    "repositoryId": "YOUR_REPOSITORY_ID",
    "sourceAccessRef": "YOUR_SOURCE_GRANT_ID",
    "revision": "FULL_IMMUTABLE_GIT_COMMIT",
    "root": "/sources/your-repository",
    "cacheDirectory": "/state/source-cache/your-repository"
  }
]
```

For production provisioning, the file must instead be `[]` when
`RESOLVE_PROVISIONING_TOKEN` is set. This token is separate from
`RESOLVE_TOKEN`, is at least 32 characters, and belongs only to the trusted
provisioner. It authorizes the following operator API:

```text
POST /v1/assurance/source-grants
POST /v1/assurance/source-grants/observe
POST /v1/assurance/source-grants/revoke
Authorization: Bearer <RESOLVE_PROVISIONING_TOKEN>
```

Issue accepts `generation` (positive integer), `tenantId`, `repositoryId`,
`sourceAccessRef`, full immutable `revision`, and an absolute `root` pointing
to a clean checkout at that commit; optional `cacheDirectory` and
`revisionPolicy` have the same meaning as static grants. Observe and revoke
accept only the identity fields and generation. The reply includes the bound
identity, status, revision, and `grantReceiptDigest`. A retry of an identical
active generation is idempotent; changed contents, replay after revocation, or
an older generation fail. The registry and revocation tombstones persist below
`stateDirectory/source-grants`. Resolve consumes active grants for analysis,
candidate admission, and retained-evidence access. Revocation denies new
access to old retained evidence without deleting the observation itself.

The provisioner must first verify repository authority, clone and pin source,
issue the matching source grant to Worlds, then issue this grant and verify
both receipts before activating the QA repository. Revoke both service grants
before marking repository access revoked. Neither ordinary QA callers nor
repository credentials receive the provisioning token. Source paths must be
operator-owned and must not be supplied by a tenant request.

Create parent directories first, with state/cache writable by container UID/GID
1000. Keep the configuration directory private. Render without overwriting an
existing configuration:

```sh
node scripts/deployment.mjs render
node scripts/deployment.mjs preflight
```

Run preflight in the deployment namespace, as the service user, with the same
source/state/cache paths and network access as the application. It verifies
secret shape, immutable clean source checkouts, writable storage outside source
checkouts, and authenticated Worlds capabilities. It never prints secret
values. Its JSON result explicitly reports `paidProofReady:false` and
`releaseReady:false`: connectivity is not a paid customer proof or a release
gate. For rotation, render to a new private file, validate it, and update the
application's secret-file mount;
do not overwrite a live file implicitly.

## Start and connect

Configure the external container application to use the built image, mount the
private configuration read-only at `/run/resolve/config.json`, and mount the
source/state/cache paths exactly as configured. The image already starts:

```sh
node dist/cli.js assurance-spine --config /run/resolve/config.json
```

The generated configuration listens on `0.0.0.0:8791`. Expose port 8791 only on
the private service network or behind the protected TLS endpoint. QA's Resolve
origin must reach that endpoint; Resolve's `WORLDS_ORIGIN` must reach the
Worlds service from inside Resolve's network namespace. `127.0.0.1` refers
to the same container, not another service. Use service DNS/private addresses
for cross-container traffic. Origins must have no embedded credentials or path.

Set `RESOLVE_ORIGIN` to the reachable Resolve origin and verify:

```sh
node scripts/deployment.mjs verify
```

Verification requires anonymous access to be rejected, authenticated capability
forwarding to succeed, and the activity protocol to be valid. There is no
`/readyz` route: use authenticated `/v1/assurance/capabilities` for connectivity
and `/v1/assurance/activity` for an activity snapshot. A settled snapshot is not
an exclusive maintenance lease; the JSON result also keeps `paidProofReady`
and `releaseReady` false until a separate customer and release acceptance
establishes them. Stop new submissions and observe durable jobs
settling before an operator restart; client disconnects do not cancel shared work.

## Advance retained static evidence

`POST /v1/assurance/analysis-work` is the production entrypoint for retained
static work, including a Go native evaluation acquisition. It is available only
when Resolve has its persistent state directory and Worlds connection. The
caller sends the ordinary source-scoped analysis query, never a compiler
baseline, an evaluation demand, source bytes, a checkout path, or an adapter
instruction. Resolve authorizes the source grant, reads only the retained
evidence for that exact tenant/repository/revision/access reference, derives a
bounded next demand, durably saves its ownership record, and independently
reconciles Worlds before it releases that ownership.

For example, submit one query through the protected service endpoint:

```json
{
  "schemaVersion": 1,
  "requestId": "operator-correlation-id",
  "tenantId": "YOUR_TENANT_ID",
  "repositoryId": "YOUR_REPOSITORY_ID",
  "revision": "FULL_IMMUTABLE_GIT_COMMIT",
  "sourceAccessRef": "YOUR_SOURCE_GRANT_ID",
  "rootPaths": ["path/to/changed-file.go"],
  "scope": "bounded-cone",
  "purpose": "impact"
}
```

The accepted response contains a work `id`, an observer token, and an owner
token for the creator. Observe it with
`POST /v1/assurance/analysis-work/<id>/observe` and the observer token. A work
record reports `pending`, `running`, `fixedpoint`, or `cancelled`, along with a
bounded failure record when a phase cannot proceed. `fixedpoint` means this
retained evidence frontier has no further eligible bounded acquisition; it does
not mean that outstanding causal uncertainties were erased. The response can
also include a verified analysis reference. Only the owner token may cancel or
resume work. Do not use `/v1/assurance/analyze` for durable acquisition
recovery: that synchronous route is for a single immediate analysis response.

Finally run an authorized customer workflow through QA, confirm Worlds
receipts and cleanup, and repeat observation after a service restart without
replaying the customer action. Preserve any blocking gaps. Back up private state,
source grants and signing credentials together; retain the previous image and
configuration for rollback. Do not delete durable jobs or evidence to obtain a
clean health result.

The normal authenticated `POST /v1/assurance/base-artifact-readiness` route accepts only tenant, repository, source-access ref and positive grant epoch. Resolve checks its live grant, verifies the matching exact revision and epoch with Worlds, then forwards to Worlds's authenticated front/host readiness action. It rejects a stale epoch or mismatched placement response. It also rejects reusable-base readiness unless the host explicitly reports `hostileCodeCertified:true`, or reports `hostileCodeCertified:false` with `isolation.class:"dedicated-tenant-vm"` whose `isolation.tenantId` equals the requested tenant and whose `isolation.hostExpiresAt` is in the future. A tenant mismatch or an expired host is refused. The experimental shared host reports false with no dedicated isolation. Resolve validates any `isolation` report strictly (`{class:"trusted-product"}` or `{class:"dedicated-tenant-vm",tenantId,hostExpiresAt,egress:{runtime:"denied",build:"dependency-install"|"denied"}}`), refuses an unknown class, and passes it through on this route and on `GET /v1/assurance/capabilities`. QA uses the returned cache manifest and rootfs identity only as a pre-quote preparation check; readiness is not a physical attempt, monetary settlement, or release certification.

### Dedicated tenant VM funding

When Worlds's `GET /v1/capabilities` reports `isolation.class:"dedicated-tenant-vm"`, compute is a fixed-cost operator host bounded by its VM shape and lifetime. A provisioned proof job may then carry `fundingMode:"dedicated-host"` with an exact `executionDeadline` and no `attemptLease`. Resolve admits it only when `isolation.tenantId` equals the job's tenant, the host has not expired, and the deadline is at most 30 minutes ahead and no later than `isolation.hostExpiresAt`. Resolve rechecks these rules immediately before dispatch. On a dedicated host, a proof for any other tenant is refused in every funding mode, and a paid lease's abort time is capped at the host expiry. Unleased analysis for the pinned tenant is admitted on the same terms: a proof-purpose query needs the bounded deadline, and impact analysis is bounded by the host expiry. Frontier quanta are still counted. The public proof job records `request.fundingMode` and the Worlds `isolation` observed at dispatch. `fundingMode:"operator"` still requires `localOperatorFundedProofs` on a loopback nonproduction Resolve.

A selected change (a pull-request or branch merge) on the same host needs no CandidateLease. `POST /v1/assurance/candidates` with `fundingMode:"dedicated-host"`, an exact `executionDeadline` and `expectedTree` is admitted under provisioned grants only on the same terms: a dedicated VM pinned to the requesting tenant that outlives a deadline at most 30 minutes ahead. The base must be the active grant's exact revision in both brokers. Resolve materializes the candidate under that epoch and keeps it only when its tree equals `expectedTree`; a mismatched candidate is retired before Worlds is asked. Worlds must then admit the identical pair (base, patch digest, revision, tree, epoch). Analysis and proofs are then granted for that derived revision only. The head commit and any other revision stay `awaiting-provisioning`, and a later epoch never inherits the candidate. Without `fundingMode`, the route keeps refusing provisioned materialization (`CANDIDATE_LEASE_REQUIRED`).

## Match the QA and Worlds handoffs

Use the same `tenantId`, `repositoryId`, `sourceAccessRef`, and immutable revision
in Resolve and Worlds. QA's `ASSURE_SPINE_TENANT_ID`,
`ASSURE_TARGET_REPOSITORY_ID`, and `ASSURE_SPINE_SOURCE_ACCESS_REF` map to those
first three fields respectively. Shared tenant/source-access IDs are 16–256
characters; repository IDs are 1–256. Use ASCII letters/digits and `_ . : @ / -`,
starting with a letter/digit. Set a Resolve bearer token of 32–512 characters so
it satisfies both the deployment helper and QA's client configuration.

QA's `ASSURE_SPINE_TOKEN` is this service's top-level `token`.
`WORLDS_TOKEN` is the different private daemon token recorded in Worlds's
`daemon.json`. Worlds retains that token in its durable state directory;
preserve that directory across restarts. Its URL can change when the daemon uses
an ephemeral port, so verify the metadata and refresh this service's configuration
if needed without rotating the Resolve receipt key. Neither token substitutes
for an operator source grant.

For QA on Cloud Run, the current QA Terraform does not provision private egress
to this service. Provide a reachable protected HTTPS ingress or configure the
private network route separately. For this service's Worlds hop, the current
Worlds host script binds loopback: a separate container cannot reach it via
its own localhost. Provision the private transport explicitly. Complete
Worlds verification first, this service second, and QA verification last.

For the optional AWS iOS VM surface, configure
`RESOLVE_APPLE_IOS_VM_VERIFIER_PUBLIC_KEY` as the independent qualification
verifier's Ed25519 SPKI public key. This is a public trust anchor, not an AWS
credential or a signing key. Resolve has no qualification-issuing fallback.
The existing authenticated AWS preflight endpoint accepts an optional
`iosVmQualification` signed envelope and refuses it unless the signature, current
validity and observer AMI match. Its response binds `qualificationDigest`.
Historical proof verification rechecks the full retained envelope against this
separate key, the exact VM/image identity, both command digests and the admitted
execution window. An expired qualification can still verify an execution whose
entire admitted window was covered; it cannot authorize a new expired execution.
Absent this key or genuine qualification evidence, iOS remains unavailable while
ordinary Mac verification is unchanged.
