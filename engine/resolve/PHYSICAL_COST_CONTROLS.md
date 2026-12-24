# Physical cost admission

Resolve's monetary issuer reads tariffs from a private operator-owned file. An
HTTP caller supplies only the attempt identity, expiry, and Resolve quantum
count. Issuance requires an in-process `PhysicalCostBoundsProvider` that has
already enrolled a hard control for **every** cost axis. The issuer rejects a
missing provider, a missing/stale/non-finite control, and an analysis bound
that differs from Resolve's enforced `maxQuanta`. The HMAC quote includes the
digest of those exact control receipts and reserves the entire upper-bound
amount before the work-unit lease is usable. The stock CLI can install the GCP
provider, but its remaining cost axes have no receipts, so customer issuance
remains closed.

The existing host establishes only partial bounds. Resolve enforces at most 64
analysis quanta per attempt. The jailed host config limits a VM to 1–8 vCPUs
and at most 86,400,000 ms of configured lifetime; the largest configured
guest-compute envelope is therefore 691,200,000 vCPU-ms, but host crash can
leave an orphan unless an independent supervisor enforces that deadline.
Guest public egress has an aggregate packet quota of 1 MiB–64 GiB, or zero in
closed mode. This quota excludes image acquisition and other host traffic and
does not prove parity with provider-billed egress. The root disk is bounded to
10–128 GiB of logical bytes, but a retained or orphaned disk has no enforced
byte-duration TTL. The authenticated cgroup sample measures guest compute;
it does not impose a monetary cap on the other axes.

The following controls are still needed before an all-axis bounds provider can
issue a paid quote:

| Axis | Required hard control |
| --- | --- |
| Analysis | Resolve quantum cap plus worst-case price per quantum |
| Image/build | Pinned image only or total build time, storage, and transfer caps |
| Guest compute | Independent VM termination deadline, including crash recovery |
| Storage duration | Aggregate byte ceiling and independently enforced reclaim TTL |
| Network ingress | Total provider-billed ingress cap across provisioning and retries |
| Egress | Total provider-billed egress cap across guest, host, and cleanup |
| Provider logs | Provider logging byte/retention quota or disabled billing |
| Retry | Durable total retry count across all services |
| Cleanup | Independent deadline and resource ceiling for orphan cleanup |
| Tax | Operator-reviewed maximum tax/fee liability for the exact region and period |

An operator-entered number or a budget alert is not a hard control. A control
provider must derive its receipt from the enforcing service and retain it for
reconciliation. Until all ten controls exist, QA paid proof stays paused.

## GCP acceptance adapter

`createGcpPhysicalBoundsProvider` is an operator-side adapter for the pinned
Compute Engine runner. It accepts a read-only, operator-owned callback for the
live VM and host state; no request field supplies a tariff or a cap. It rejects
instance identity or billable-shape drift, a non-DELETE max-run action, restart,
any second disk, missing boot-disk auto-delete, a stale host lease, or absent
independent VM-deletion and disk-reclaim fence receipts. It derives per-attempt
compute and storage units from an immutable shared-host reservation. Each hold
covers its lease through shutdown grace, and aggregate holds cannot exceed
the pinned VM's finite vCPU-millisecond and disk-millisecond budgets. A
separate operator pool holds the whole VM/disk liability from creation through
reclaim, including idle time and an unconverted trial. The storage rate must cover
the exact pinned disk capacity, IOPS, and throughput. Its other seven axes
must arrive as separate hard-control receipts, all for the same lease.

The operator reader in `src/service/gcp-resource-fence.ts` queries the exact
Compute Engine VM, machine type, and disk. Its SQLite registry binds a host ID to
the VM and disk numeric IDs, deadlines, and names; names remain reserved after
cleanup. The separate `scripts/gcp-resource-watchdog.mjs` process checks the
resources every five seconds and retains ambiguous work for retry. The adapter
now requires this registry's recent heartbeat and exact host receipt before
it derives VM or storage duration. An enrolled row without a running watchdog
does not pass admission.

Deploy `deploy/gcp-resource-watchdog.service` on an operator control host that
is **separate from the guest VM** and has the same private SQLite state mounted
locally as the Resolve issuer. Install the reviewed Resolve build at
`/opt/resolve`, provision the `resolve-operator` account and a private gcloud
configuration in `/var/lib/resolve-gcp-fence/gcloud`, and use an operator
service account with only Compute instance/disk get, list, and delete rights.
The separate VM provisioner must have create rights; no tenant or guest
principal should have Compute create/delete in this project. Start and enable
the systemd unit only after reviewing the project, zone, credentials, and
registered resource names. The repository does not install or start it.

The CLI reads the exact GCP VM and disk and requests Worlds's authenticated
host-cap readiness for the proposed quote identity. Worlds binds the
attempt, lease, expiry, placement, and kernel quota limits in a digest. This
host cap is a prerequisite; it does not certify provider-billed ingress or
egress and the GCP adapter leaves all seven other cost axes absent. The
operator must enroll the exact pinned host once with
`scripts/gcp-resource-fence-enroll.mjs` before requesting quotes, and the
watchdog must observe it. No
deployment or cloud IAM policy was applied here. A
fresh heartbeat proves recent supervision, but neither systemd nor gcloud
guarantees future deletion during a control-host or provider outage. GCP delete
uses a name rather than a numeric-ID precondition, so an actor with create
rights could reuse a name between observation and deletion; persistent name
reservation and exclusive provisioner IAM reduce that risk only when deployed.
The registry binds each VM and disk name to one host identity permanently.
Separate monetary attempt leases acquire atomic nonrefundable slices of the
host's finite budget. The ledger persists holds across retries and restarts;
concurrent attempts cannot each claim the entire VM lifetime. This
conservative budget may deny feasible work after unused holds.
Host enrollment also requires a private subscription/trial pool allocation and
reviewed VM/disk tariffs. A durable hold prices the entire exact host lifetime
once; multiple attempts do not make duplicate pool holds. Its budget ID is an
operator assertion, not external proof of payment. Customer quote capacity
and operator host liability are distinct exposures; they cannot both be
booked as separate actual provider bills. Customer billing still needs a
settlement allocation rule. The N4 acceptance wrapper invokes a durable plan
before Compute create, durably marks the create attempt at the call boundary,
and converts it after reading the live numeric VM/disk IDs. Ambiguous creation
retains the plan; only provider-verified absence before any create attempt
releases an unused plan. A separate operator N4 provisioner now implements
the same budget/fence contract and publishes an immutable numeric-ID pin.
It has not been deployed or proven to bootstrap a ready Worlds placement;
paid customer dispatch remains closed.
The additional hard caps for image/build, all host ingress/egress, provider
logs, retries, cleanup, and tax are still missing.
Image builds, retries, and cleanup can count within this host budget only if a
deployed policy forbids Cloud Build and extra VMs/disks and their work remains
on the pinned host. Network requires a host-wide byte quota covering image
acquisition, retries, and cleanup with GCP tariff parity. Provider logs need
an enforced disable/export ceiling; tax needs a billing-account tariff ceiling.
None of these are asserted as zero here.
The guest packet quota covers only guest TAP traffic. Consequently this
adapter cannot yet authorize a paid attempt, even with an operator tariff
file. A synthetic complete envelope in the tests verifies the contract; it
does not prove a deployed cap. `maxRunDuration` starts VM termination and
auto-delete follows VM deletion, but neither gives a strict disk-reclaim
deadline. See the [Compute Engine run-time limit](https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime)
and [disk auto-delete behavior](https://docs.cloud.google.com/compute/docs/disks/modify-persistent-disk).
