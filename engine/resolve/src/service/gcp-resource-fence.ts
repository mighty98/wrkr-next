import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import type { GcpPhysicalControlSnapshot, GcpPinnedShape } from './gcp-physical-bounds.js';

const execFileAsync = promisify(execFile);
const ident = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const resourceId = (value: unknown): string => {
  if ((typeof value !== 'string' && typeof value !== 'number') || (typeof value === 'number' && !Number.isSafeInteger(value)) || !/^\d+$/u.test(String(value))) fail('provider resource ID is malformed');
  return String(value);
};
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const hash = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const fail = (reason: string): never => { throw Error(`GCP resource fence: ${reason}`); };

export interface GcpResourceIdentity { projectId: string; zone: string; name: string; instanceId: string; diskName: string; diskId: string }
export interface GcpResourceObservation { instance: { id: string; status: string } | null; disk: { id: string; users: string[] } | null }
export interface GcpResourceControl {
  observe(identity: GcpResourceIdentity): Promise<GcpResourceObservation>;
  deleteInstance(identity: GcpResourceIdentity): Promise<void>;
  deleteDisk(identity: GcpResourceIdentity): Promise<void>;
  /** Read-only recovery of one lost-response instance insert operation. */
  inspectCreation?(scope: { projectId:string; zone:string; name:string; requestedAtMs:number; deadlineAtMs:number }): Promise<{operationId:string;endedAtMs:number}>;
}
export interface GcpFenceReceipt {
  version: 1; leaseId: string; expiresAt: string; identity: GcpResourceIdentity; enrolledAtMs: number;
  vmDeletionAtMs: number; diskReclaimAtMs: number; digest: string;
}
export interface GcpFenceAdmission {
  receipt: GcpFenceReceipt; heartbeatAtMs: number; vmDeletionDeadlineMs: number; diskReclaimDeadlineMs: number;
}

const tail = (value: unknown): string => typeof value === 'string' ? value.split('/').at(-1) ?? '' : '';
const whole = (value: unknown): number => {
  const number = typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value;
  if (!integer(number)) fail('provider returned a non-integer billable shape');
  return number as number;
};

/** Instance metadata overrides project defaults. Require explicit opt-out on
 * every admission/read so an operator edit cannot silently enable serial logs. */
export function requirePrivateSerialMetadata(vm: Record<string, unknown>): void {
  const metadata = vm.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) fail('VM metadata is missing');
  const items = (metadata as Record<string, unknown>).items;
  if (!Array.isArray(items)) fail('VM metadata items are missing');
  for (const key of ['serial-port-logging-enable', 'serial-port-enable']) {
    const matches = (items as unknown[]).filter((item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
      && (item as Record<string, unknown>).key === key);
    if (matches.length !== 1 || (matches[0] as Record<string, unknown>).value !== 'false')
      fail(`VM ${key} must be explicitly disabled`);
  }
}

/** Reads the billable VM and disk shape directly from Compute Engine. The
 * caller provides only an immutable resource pin, never a claimed live cap. */
export async function readGcloudPhysicalInstance(pinned: GcpPinnedShape, gcloud = 'gcloud'): Promise<GcpPhysicalControlSnapshot['instance']> {
  if (![pinned.projectId, pinned.zone, pinned.name, pinned.instanceId, pinned.machineType].every(ident)) fail('invalid pinned VM');
  const read = async (args: string[]): Promise<Record<string, unknown>> => {
    const { stdout } = await execFileAsync(gcloud, ['--quiet', ...args, '--format=json'], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    const value: unknown = JSON.parse(stdout);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('provider returned malformed resource');
    return value as Record<string, unknown>;
  };
  const project = `--project=${pinned.projectId}`, zone = `--zone=${pinned.zone}`;
  const vm = await read(['compute', 'instances', 'describe', pinned.name, project, zone]);
  if (resourceId(vm.id) !== pinned.instanceId || vm.name !== pinned.name || tail(vm.zone) !== pinned.zone) fail('exact VM identity changed');
  requirePrivateSerialMetadata(vm);
  if (vm.serviceAccounts !== undefined && (!Array.isArray(vm.serviceAccounts) || vm.serviceAccounts.length !== 0))
    fail('VM has a service account that can export chargeable logs');
  const scheduling = vm.scheduling as Record<string, unknown> | undefined;
  if (scheduling?.maxRunDuration !== undefined) fail('duration-based termination can extend after VM restart');
  const vmDisks = vm.disks;
  if (!Array.isArray(vmDisks) || vmDisks.length !== 1 || !vmDisks[0] || typeof vmDisks[0] !== 'object') fail('live VM has no single pinned boot disk');
  const attachment = (vmDisks as unknown[])[0] as Record<string, unknown>;
  const diskName = tail(attachment.source);
  if (!ident(diskName)) fail('boot disk source is missing');
  const [machine, disk] = await Promise.all([
    read(['compute', 'machine-types', 'describe', tail(vm.machineType), project, zone]),
    read(['compute', 'disks', 'describe', diskName, project, zone]),
  ]);
  if (tail(vm.machineType) !== pinned.machineType || machine.name !== pinned.machineType
    || disk.name !== diskName || tail(disk.zone) !== pinned.zone) fail('machine or disk identity changed');
  resourceId(disk.id);
  if (!Array.isArray(disk.users) || disk.users.length !== 1 || tail(disk.users[0]) !== pinned.name) fail('boot disk has an unexpected attachment');
  const createdAtMs = typeof vm.creationTimestamp === 'string' ? Date.parse(vm.creationTimestamp) : NaN;
  if (!integer(createdAtMs) || createdAtMs > Date.now()) fail('VM creation timestamp is invalid');
  const scheduledTerminationAtMs = typeof scheduling?.terminationTime === 'string' ? Date.parse(scheduling.terminationTime) : NaN;
  const terminationAtMs = typeof vm.terminationTimestamp === 'string' ? Date.parse(vm.terminationTimestamp) : NaN;
  const fundedEndMs = createdAtMs + (pinned.maxRunDurationSeconds + 300) * 1000;
  // GCP can omit the read-only terminationTimestamp on a newly RUNNING VM,
  // even though scheduling.terminationTime already contains the enforced
  // absolute limit. Use that setting as authority; if GCP reports the
  // derived timestamp too, require exact agreement.
  if (!integer(scheduledTerminationAtMs)
    || (vm.terminationTimestamp != null && (!integer(terminationAtMs) || scheduledTerminationAtMs !== terminationAtMs))
    || scheduledTerminationAtMs <= Date.now() || !integer(fundedEndMs)
    || scheduledTerminationAtMs < createdAtMs + (pinned.maxRunDurationSeconds - 30) * 1000
    || scheduledTerminationAtMs + 30_000 > fundedEndMs)
    fail('absolute provider termination differs from the funded host lifetime');
  return {
    projectId: pinned.projectId, zone: pinned.zone, name: pinned.name, id: resourceId(vm.id), createdAtMs, terminationAtMs:scheduledTerminationAtMs,
    status: String(vm.status) as 'RUNNING', machineType: tail(vm.machineType), vcpuCount: whole(machine.guestCpus),
    maxRunDurationSeconds: pinned.maxRunDurationSeconds, instanceTerminationAction: String(scheduling?.instanceTerminationAction) as 'DELETE',
    automaticRestart: scheduling?.automaticRestart as false,
    disks: [{ id: resourceId(disk.id), name: diskName, boot: attachment.boot === true, autoDelete: attachment.autoDelete === true, type: tail(disk.type),
      sizeGiB: whole(disk.sizeGb), provisionedIops: whole(disk.provisionedIops), provisionedThroughputMb: whole(disk.provisionedThroughput) }],
  };
}

/** A command runner can be replaced by a fake gcloud executable in acceptance.
 * No shell is involved, and every call names the exact project and zone. */
export function createGcloudResourceControl(gcloud = 'gcloud'): GcpResourceControl {
  async function command(args: string[]): Promise<unknown> {
    const { stdout } = await execFileAsync(gcloud, ['--quiet', ...args], { timeout: 30_000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  }
  async function optional(args: string[]): Promise<Record<string, unknown> | null> {
    const value = await command(args);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('provider returned malformed resource');
    return value as Record<string, unknown>;
  }
  async function verifyAbsent(args: string[], identity: GcpResourceIdentity): Promise<null> {
    try { await optional(args); return fail('resource appeared after an empty list'); }
    catch (error) {
      const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
      const exactPath = `projects/${identity.projectId}/zones/${identity.zone}/`;
      if (!stderr.includes(exactPath) || !stderr.includes(args[3] ?? '') || !/was not found/u.test(stderr)) throw error;
      return null;
    }
  }
  const base = (identity: GcpResourceIdentity) => [`--project=${identity.projectId}`, `--zone=${identity.zone}`];
  return {
    async inspectCreation(scope) {
      if(!ident(scope.projectId)||!ident(scope.zone)||!ident(scope.name)||!integer(scope.requestedAtMs)
        ||!integer(scope.deadlineAtMs)||scope.deadlineAtMs<=scope.requestedAtMs)fail('creation recovery scope is invalid');
      const target=`/projects/${scope.projectId}/zones/${scope.zone}/instances/${scope.name}`;
      const value=await command(['compute','operations','list',`--project=${scope.projectId}`,`--zones=${scope.zone}`,
        `--filter=targetLink:instances/${scope.name}`,'--format=json']);
      if(!Array.isArray(value))fail('provider operation inventory is malformed');
      const matches=(value as unknown[]).filter((item:unknown)=>item&&typeof item==='object'&&!Array.isArray(item)
        &&['insert','compute.instances.insert'].includes(String((item as Record<string,unknown>).operationType))
        &&typeof (item as Record<string,unknown>).targetLink==='string'
        &&new URL(String((item as Record<string,unknown>).targetLink)).pathname.endsWith(target)
        &&Date.parse(String((item as Record<string,unknown>).insertTime))>=scope.requestedAtMs-1000
        &&Date.parse(String((item as Record<string,unknown>).insertTime))<=scope.deadlineAtMs);
      if(matches.length!==1)fail('exact instance creation operation is missing or ambiguous');
      const operation=matches[0] as Record<string,unknown>;
      const endedAtMs=Date.parse(String(operation.endTime));
      if(operation.status!=='DONE'||!/^\d+$/u.test(String(operation.id))||!integer(endedAtMs)
        ||endedAtMs<scope.requestedAtMs||endedAtMs>scope.deadlineAtMs)
        fail('instance creation operation is not definitively complete within the funded window');
      return {operationId:String(operation.id),endedAtMs};
    },
    async observe(identity) {
      const [instances, disks] = await Promise.all([
        command(['compute', 'instances', 'list', `--project=${identity.projectId}`, `--zones=${identity.zone}`, `--filter=name=${identity.name}`, '--format=json']),
        command(['compute', 'disks', 'list', `--project=${identity.projectId}`, `--zones=${identity.zone}`, `--filter=name=${identity.diskName}`, '--format=json']),
      ]);
      if (!Array.isArray(instances) || !Array.isArray(disks)) fail('provider list is malformed');
      const exact = (rows: unknown[], name: string) => {
        const matches = rows.filter(row => row && typeof row === 'object' && (row as Record<string, unknown>).name === name);
        if (matches.length > 1) fail('provider returned duplicate exact resource');
        return matches.length ? matches[0] as Record<string, unknown> : null;
      };
      const listedInstance = exact(instances as unknown[], identity.name), listedDisk = exact(disks as unknown[], identity.diskName);
      const [vm, disk] = await Promise.all([
        listedInstance ? optional(['compute', 'instances', 'describe', identity.name, ...base(identity), '--format=json']) : verifyAbsent(['compute', 'instances', 'describe', identity.name, ...base(identity), '--format=json'], identity),
        listedDisk ? optional(['compute', 'disks', 'describe', identity.diskName, ...base(identity), '--format=json']) : verifyAbsent(['compute', 'disks', 'describe', identity.diskName, ...base(identity), '--format=json'], identity),
      ]);
      if (listedInstance && (!vm || resourceId(vm.id) !== resourceId(listedInstance.id))) fail('instance changed during observation');
      if (listedDisk && (!disk || resourceId(disk.id) !== resourceId(listedDisk.id))) fail('disk changed during observation');
      if (vm && typeof vm.status !== 'string') fail('instance observation is malformed');
      const users = disk?.users ?? [];
      if (disk && (!Array.isArray(users) || !users.every(user => typeof user === 'string'))) fail('disk observation is malformed');
      return { instance: vm ? { id: resourceId(vm.id), status: String(vm.status) } : null,
        disk: disk ? { id: resourceId(disk.id), users: users as string[] } : null };
    },
    async deleteInstance(identity) {
      await execFileAsync(gcloud, ['--quiet', 'compute', 'instances', 'delete', identity.name, ...base(identity)], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    },
    async deleteDisk(identity) {
      await execFileAsync(gcloud, ['--quiet', 'compute', 'disks', 'delete', identity.diskName, ...base(identity)], { timeout: 60_000, maxBuffer: 1024 * 1024 });
    },
  };
}

function validIdentity(value: GcpResourceIdentity): void {
  if (!value || !Object.values(value).every(ident) || !/^\d+$/u.test(value.instanceId) || !/^\d+$/u.test(value.diskId)) fail('exact resource identity is missing');
}

/** Durable work queue for an independently scheduled operator process. A row
 * is immutable: a lease cannot be rebound to a new VM or disk after retry. */
export class GcpResourceFence {
  readonly #db: DatabaseSync;
  readonly #control: GcpResourceControl;
  private constructor(db: DatabaseSync, control: GcpResourceControl) { this.#db = db; this.#control = control; }
  static async open(directory: string, control: GcpResourceControl): Promise<GcpResourceFence> {
    if (!directory.startsWith('/')) fail('operator state directory must be absolute');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, 'gcp-resource-fence.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS fences (lease_id TEXT PRIMARY KEY, receipt TEXT NOT NULL, vm_gone INTEGER NOT NULL DEFAULT 0, disk_gone INTEGER NOT NULL DEFAULT 0, last_error TEXT); CREATE TABLE IF NOT EXISTS resource_names (resource_key TEXT PRIMARY KEY, lease_id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS watchdog_heartbeat (id INTEGER PRIMARY KEY CHECK(id=1), at_ms INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS fence_observations (lease_id TEXT PRIMARY KEY, at_ms INTEGER NOT NULL);');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of db.prepare('SELECT lease_id,receipt FROM fences').all() as Array<{ lease_id: string; receipt: string }>) {
        const receipt = JSON.parse(row.receipt) as GcpFenceReceipt;
        validIdentity(receipt.identity);
        for (const key of [`vm:${receipt.identity.projectId}:${receipt.identity.zone}:${receipt.identity.name}`, `disk:${receipt.identity.projectId}:${receipt.identity.zone}:${receipt.identity.diskName}`]) {
          const owner = db.prepare('SELECT lease_id FROM resource_names WHERE resource_key=?').get(key) as { lease_id: string } | undefined;
          if (owner && owner.lease_id !== row.lease_id) fail('durable resource name was reused');
          db.prepare('INSERT OR IGNORE INTO resource_names(resource_key,lease_id) VALUES(?,?)').run(key,row.lease_id);
        }
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); db.close(); throw error; }
    return new GcpResourceFence(db, control);
  }
  async enroll(input: Omit<GcpFenceReceipt, 'version' | 'digest'>): Promise<GcpFenceReceipt> {
    if (!ident(input.leaseId) || typeof input.expiresAt!=='string' || !Number.isFinite(Date.parse(input.expiresAt))
      || new Date(input.expiresAt).toISOString()!==input.expiresAt) fail('invalid lease identity or expiry');
    validIdentity(input.identity);
    if (![input.enrolledAtMs, input.vmDeletionAtMs, input.diskReclaimAtMs].every(integer)
      || input.vmDeletionAtMs <= input.enrolledAtMs || input.diskReclaimAtMs < input.vmDeletionAtMs
      || input.diskReclaimAtMs - input.enrolledAtMs > 86_430_000
      || Date.parse(input.expiresAt)<=input.enrolledAtMs || Date.parse(input.expiresAt)>input.vmDeletionAtMs) fail('unbounded resource lifetime');
    const receipt: GcpFenceReceipt = { version: 1, ...input, digest: hash({ version: 1, ...input }) };
    const existing = this.status(input.leaseId);
    if (existing) {
      if (JSON.stringify(existing.receipt) !== JSON.stringify(receipt)) fail('lease was rebound to another resource or deadline');
      return existing.receipt;
    }
    const observed = await this.#control.observe(input.identity);
    if (observed.instance?.id !== input.identity.instanceId || observed.disk?.id !== input.identity.diskId) fail('exact VM and disk are not live');
    const expectedUser = `projects/${input.identity.projectId}/zones/${input.identity.zone}/instances/${input.identity.name}`;
    if (!observed.disk || observed.disk.users.length !== 1 || !observed.disk.users[0]?.endsWith(expectedUser)) fail('disk is not attached only to exact VM');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const prior = this.#db.prepare('SELECT receipt FROM fences WHERE lease_id=?').get(input.leaseId) as { receipt: string } | undefined;
      if (prior && prior.receipt !== JSON.stringify(receipt)) fail('lease was rebound to another resource or deadline');
      if (!prior) {
        for (const key of [`vm:${input.identity.projectId}:${input.identity.zone}:${input.identity.name}`, `disk:${input.identity.projectId}:${input.identity.zone}:${input.identity.diskName}`]) {
          const owner = this.#db.prepare('SELECT lease_id FROM resource_names WHERE resource_key=?').get(key) as { lease_id: string } | undefined;
          if (owner && owner.lease_id !== input.leaseId) fail('resource name was previously owned by another lease');
          this.#db.prepare('INSERT OR IGNORE INTO resource_names(resource_key,lease_id) VALUES(?,?)').run(key,input.leaseId);
        }
        this.#db.prepare('INSERT INTO fences(lease_id,receipt) VALUES(?,?)').run(input.leaseId, JSON.stringify(receipt));
      }
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
    return receipt;
  }
  status(leaseId: string): { receipt: GcpFenceReceipt; vmGone: boolean; diskGone: boolean; lastError: string | null } | null {
    if (!ident(leaseId)) fail('invalid lease identity');
    const row = this.#db.prepare('SELECT receipt,vm_gone,disk_gone,last_error FROM fences WHERE lease_id=?').get(leaseId) as { receipt: string; vm_gone: number; disk_gone: number; last_error: string | null } | undefined;
    if (!row) return null;
    const receipt = JSON.parse(row.receipt) as GcpFenceReceipt;
    const { digest, ...body } = receipt;
    if (receipt.version !== 1 || receipt.leaseId !== leaseId || typeof receipt.expiresAt!=='string'
      || !Number.isFinite(Date.parse(receipt.expiresAt)) || new Date(receipt.expiresAt).toISOString()!==receipt.expiresAt
      || !/^sha256:[a-f0-9]{64}$/u.test(digest) || hash(body) !== digest) fail('durable fence receipt is corrupt');
    validIdentity(receipt.identity);
    return { receipt, vmGone: row.vm_gone === 1, diskGone: row.disk_gone === 1, lastError: row.last_error };
  }
  /** Recent heartbeat is evidence of an operating supervisor at admission.
   * It does not promise future cloud availability or a hard deletion SLA. */
  requireAdmission(leaseId: string, identity: GcpResourceIdentity, startedAtMs: number, expiresAt: string, now = Date.now()): GcpFenceAdmission {
    validIdentity(identity);
    if (!integer(startedAtMs) || !integer(now) || startedAtMs > now) fail('invalid resource start time');
    const state = this.status(leaseId);
    if (!state || state.receipt.expiresAt!==expiresAt || JSON.stringify(state.receipt.identity) !== JSON.stringify(identity) || state.vmGone || state.diskGone || state.lastError) return fail('exact lease fence is unavailable');
    const row = this.#db.prepare('SELECT at_ms FROM watchdog_heartbeat WHERE id=1').get() as { at_ms: number } | undefined;
    if (!row || !integer(row.at_ms) || row.at_ms > now || now - row.at_ms > 15_000) return fail('independent watchdog heartbeat is stale');
    const observed = this.#db.prepare('SELECT at_ms FROM fence_observations WHERE lease_id=?').get(leaseId) as { at_ms: number } | undefined;
    if (!observed || observed.at_ms < state.receipt.enrolledAtMs || observed.at_ms > now || now - observed.at_ms > 15_000) return fail('exact resource has no fresh watchdog observation');
    const vmDeletionDeadlineMs = state.receipt.vmDeletionAtMs - startedAtMs;
    const diskReclaimDeadlineMs = state.receipt.diskReclaimAtMs - startedAtMs;
    if (!integer(vmDeletionDeadlineMs) || !integer(diskReclaimDeadlineMs) || vmDeletionDeadlineMs < 1 || diskReclaimDeadlineMs < vmDeletionDeadlineMs) fail('resource deadlines precede VM creation');
    return { receipt: state.receipt, heartbeatAtMs: row.at_ms, vmDeletionDeadlineMs, diskReclaimDeadlineMs };
  }
  /** Idempotent sweep. Success is persisted only after a fresh provider read
   * proves absence. Errors remain queued for the next independent invocation. */
  async sweep(now = Date.now()): Promise<Array<{ leaseId: string; state: 'pending' | 'complete' | 'uncertain'; reason?: string }>> {
    if (!integer(now)) fail('invalid sweep time');
    const rows = this.#db.prepare('SELECT lease_id,receipt,vm_gone,disk_gone FROM fences WHERE disk_gone=0 ORDER BY lease_id').all() as Array<{ lease_id: string; receipt: string; vm_gone: number; disk_gone: number }>;
    const result: Array<{ leaseId: string; state: 'pending' | 'complete' | 'uncertain'; reason?: string }> = [];
    for (const row of rows) {
      try {
        const state=this.status(row.lease_id);
        if(!state) throw Error('GCP resource fence: durable fence disappeared');
        const receipt=state.receipt;
        const { identity } = receipt;
        let observed = await this.#control.observe(identity);
        if (observed.instance && observed.instance.id !== identity.instanceId) fail('VM name was reused; refusing deletion');
        if (observed.disk && observed.disk.id !== identity.diskId) fail('disk name was reused; refusing deletion');
        const expectedUser = `projects/${identity.projectId}/zones/${identity.zone}/instances/${identity.name}`;
        if (observed.instance && observed.disk && (observed.disk.users.length !== 1 || !observed.disk.users[0]?.endsWith(expectedUser))) fail('disk attachment changed; refusing deletion');
        if (now >= receipt.vmDeletionAtMs && observed.instance) {
          await this.#control.deleteInstance(identity);
          observed = await this.#control.observe(identity);
          if (observed.instance) fail('VM deletion has not been verified');
        }
        if (!observed.instance && row.vm_gone === 0) this.#db.prepare('UPDATE fences SET vm_gone=1 WHERE lease_id=?').run(row.lease_id);
        if (now >= receipt.diskReclaimAtMs && observed.disk) {
          if (observed.instance) fail('VM still exists; disk reclaim deferred');
          if (observed.disk.users.length) fail('disk has an attachment; refusing deletion');
          await this.#control.deleteDisk(identity);
          observed = await this.#control.observe(identity);
          if (observed.disk) fail('disk deletion has not been verified');
        }
        if (!observed.disk) this.#db.prepare('UPDATE fences SET disk_gone=1,last_error=NULL WHERE lease_id=?').run(row.lease_id);
        else this.#db.prepare('UPDATE fences SET last_error=NULL WHERE lease_id=?').run(row.lease_id);
        this.#db.prepare('INSERT INTO fence_observations(lease_id,at_ms) VALUES(?,?) ON CONFLICT(lease_id) DO UPDATE SET at_ms=excluded.at_ms').run(row.lease_id,now);
        result.push({ leaseId: row.lease_id, state: observed.disk ? 'pending' : 'complete' });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.#db.prepare('UPDATE fences SET last_error=? WHERE lease_id=?').run(reason, row.lease_id);
        result.push({ leaseId: row.lease_id, state: 'uncertain', reason });
      }
    }
    this.#db.prepare('INSERT INTO watchdog_heartbeat(id,at_ms) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET at_ms=excluded.at_ms').run(now);
    return result;
  }
  close(): void { this.#db.close(); }
}

/** Operator pre-quote enrollment. All resource IDs and deadlines come from a
 * live pinned Compute read; the caller supplies only the proposed lease ID and
 * expiry. This records future cleanup work but performs no cloud deletion. */
export async function enrollPinnedGcpResourceFence(input: {
  fence: GcpResourceFence; pinned: GcpPinnedShape; leaseId: string; expiresAt: string;
  readInstance?: (pinned: GcpPinnedShape) => Promise<GcpPhysicalControlSnapshot['instance']>;
  now?: number;
}): Promise<GcpFenceReceipt> {
  const now=input.now??Date.now();
  if (!ident(input.leaseId) || !integer(now) || typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt))
    || new Date(input.expiresAt).toISOString() !== input.expiresAt) fail('operator enrollment has invalid lease identity or expiry');
  const vm=input.readInstance?await input.readInstance(input.pinned):await readGcloudPhysicalInstance(input.pinned);
  const disk=vm.disks[0], pinned=input.pinned;
  if (!disk) return fail('live GCP VM has no pinned disk');
  if (vm.projectId!==pinned.projectId || vm.zone!==pinned.zone || vm.name!==pinned.name || vm.id!==pinned.instanceId
    || vm.status!=='RUNNING' || vm.machineType!==pinned.machineType || vm.vcpuCount!==pinned.vcpuCount
    || vm.maxRunDurationSeconds!==pinned.maxRunDurationSeconds || vm.maxRunDurationSeconds<300
    || vm.instanceTerminationAction!=='DELETE' || vm.automaticRestart!==false || vm.disks.length!==1
    || !disk.boot || !disk.autoDelete || disk.type!==pinned.diskType || disk.sizeGiB!==pinned.diskSizeGiB
    || disk.provisionedIops!==pinned.provisionedIops || disk.provisionedThroughputMb!==pinned.provisionedThroughputMb)
    fail('live GCP VM or billable disk differs from operator pin');
  if (!integer(vm.createdAtMs) || vm.createdAtMs>now) fail('GCP VM creation timestamp is invalid');
  if (!integer(vm.terminationAtMs) || vm.terminationAtMs<=now
    || vm.terminationAtMs<vm.createdAtMs+(vm.maxRunDurationSeconds-30)*1000
    || vm.terminationAtMs+30_000>vm.createdAtMs+(vm.maxRunDurationSeconds+300)*1000)
    fail('provider termination exceeds funded host lifetime');
  const vmDeletionAtMs=vm.createdAtMs+(vm.maxRunDurationSeconds-120)*1000;
  const diskReclaimAtMs=vm.createdAtMs+(vm.maxRunDurationSeconds-30)*1000;
  const identity={projectId:vm.projectId,zone:vm.zone,name:vm.name,instanceId:vm.id,diskName:disk.name,diskId:disk.id};
  const prior=input.fence.status(input.leaseId);
  if(prior){
    if(prior.receipt.expiresAt!==input.expiresAt||JSON.stringify(prior.receipt.identity)!==JSON.stringify(identity)
      ||prior.receipt.vmDeletionAtMs!==vmDeletionAtMs||prior.receipt.diskReclaimAtMs!==diskReclaimAtMs)fail('operator enrollment cannot rebind an existing lease');
    return prior.receipt;
  }
  if (!integer(vmDeletionAtMs) || !integer(diskReclaimAtMs) || vmDeletionAtMs<now+30_000
    || Date.parse(input.expiresAt)>vmDeletionAtMs-30_000) fail('VM deadline cannot cover proposed lease and shutdown');
  return input.fence.enroll({
    leaseId:input.leaseId, expiresAt:input.expiresAt,identity,
    enrolledAtMs:now,vmDeletionAtMs,diskReclaimAtMs,
  });
}

/** Runs on an operator host separate from the jailed VM. Each sweep leaves
 * uncertain work in SQLite and repeats it; callers must supervise this loop. */
export async function runGcpResourceWatchdog(input: {
  fence: GcpResourceFence; signal: AbortSignal; intervalMs: number;
  onSweep?: (result: Awaited<ReturnType<GcpResourceFence['sweep']>>) => void;
}): Promise<void> {
  if (!integer(input.intervalMs) || input.intervalMs < 1000 || input.intervalMs > 30_000) fail('watchdog interval must be 1–30 seconds');
  while (!input.signal.aborted) {
    const result = await input.fence.sweep();
    input.onSweep?.(result);
    try { await delay(input.intervalMs, undefined, { signal: input.signal }); }
    catch (error) { if (!input.signal.aborted) throw error; }
  }
}
