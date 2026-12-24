import fs from 'node:fs';
import os from 'node:os';

/** Assurance executions own their worlds, sessions and request scope, so they
 * run beside each other and beside the daemon's control mutations instead of
 * holding the one mutation queue for a whole proof. A lane bounds how many run
 * at once. A source identity's first execution runs alone (it may build the
 * image, guests and caches that later ones reuse), and the daemon's first
 * execution runs alone (it may build the images every source shares). */
export class AssuranceLane {
  constructor({ concurrency = 1, maxPending = 32 } = {}) {
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > ASSURANCE_LANE_MAX)
      throw new Error(`Assurance execution concurrency must be an integer from 1 to ${ASSURANCE_LANE_MAX}`);
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 1024) throw new Error('Invalid assurance lane bound');
    this.concurrency = concurrency;
    this.maxPending = maxPending;
    this.pending = [];
    this.active = new Map();
    this.warm = new Set();
    this.daemonWarm = false;
    this.waiters = [];
  }
  status() {
    return { concurrency: this.concurrency, active: this.active.size, pending: this.pending.length, maxPending: this.maxPending };
  }
  /** `key` names the source identity whose caches the execution builds or reuses. */
  run(key, fn) {
    if (typeof key !== 'string' || !key) return Promise.reject(new Error('Assurance lane key required'));
    if (this.pending.length >= this.maxPending)
      return Promise.reject(Object.assign(new Error('Assurance execution queue is full'), { code: 'BUSY' }));
    const promise = new Promise((resolve, reject) => this.pending.push({ key, fn, resolve, reject }));
    this.pump();
    return promise;
  }
  #eligible(item) {
    if (this.active.size >= this.concurrency) return false;
    if (!this.daemonWarm && this.active.size) return false;
    // A cold source runs alone within its source; a warm source shares the lane.
    return this.warm.has(item.key) || ![...this.active.values()].includes(item.key);
  }
  pump() {
    for (let index = 0; index < this.pending.length && this.active.size < this.concurrency;) {
      const item = this.pending[index];
      if (!this.#eligible(item)) { index += 1; continue; }
      this.pending.splice(index, 1);
      const token = Symbol(item.key);
      this.active.set(token, item.key);
      Promise.resolve().then(item.fn).then(value => {
        this.warm.add(item.key); this.daemonWarm = true;
        item.resolve(value);
      }, item.reject).finally(() => {
        this.active.delete(token);
        this.pump();
      });
    }
    if (!this.active.size && !this.pending.length) for (const resolve of this.waiters.splice(0)) resolve();
  }
  idle() {
    return !this.active.size && !this.pending.length ? Promise.resolve() : new Promise(resolve => this.waiters.push(resolve));
  }
}

export const ASSURANCE_LANE_MAX = 8;

/** One assurance execution (one side of a proof: a service instance, its
 * replica and their sidecars), as measured, not as limited. Measured in WSL
 * with telemetry on and both instances under request load: 65-151 MiB for the
 * Go, Rust, Express, Flask, FastAPI, Sinatra and Slim dev services and 283 MiB
 * for Spring. CPU was 0.1-2.1 cores only while both instances were flooded
 * with 8 requests in flight; a proof sends its requests one at a time per
 * instance (a generated batch runs its cases sequentially), about an eighth of
 * that. The budget keeps about 60% memory headroom over the heaviest stack and
 * 0.4 CPU per execution. Container limits (1 CPU, 1 GiB per instance) stay the
 * per-instance bound; this only decides how many run at once. */
export const ASSURANCE_EXECUTION_MEMORY_MIB = 450;
export const ASSURANCE_EXECUTION_CPUS = 0.4;
/** Kept for the daemon, Resolve, the worker and a build beside the executions
 * (MemAvailable already excludes what is running when it is read). */
const RESERVED_MEMORY_MIB = 1024;
const RESERVED_CPUS = 0.25;

/** Executions this host can run at once without crowding the daemon, its
 * builds or the machine it shares, from the measured per-execution budget
 * above and the host's effective CPUs and memory (a cgroup limit counts when
 * the plane runs in a container). A 2-vCPU / 8 GB runner runs 4 executions,
 * that is 2 proofs with their base and head sides at once. An explicit `WORLDS_ASSURANCE_CONCURRENCY` (1-8) overrides it. */
export function hostAssuranceConcurrency(environment = process.env, probe = {}) {
  const configured = environment.WORLDS_ASSURANCE_CONCURRENCY;
  if (configured !== undefined && configured.trim() !== '') {
    const value = Number(configured);
    if (!Number.isSafeInteger(value) || value < 1 || value > ASSURANCE_LANE_MAX)
      throw new Error(`WORLDS_ASSURANCE_CONCURRENCY must be an integer from 1 to ${ASSURANCE_LANE_MAX}`);
    return value;
  }
  const cpus = probe.cpus ?? effectiveCpus();
  const availableMiB = probe.availableMiB ?? availableMemoryMiB();
  const byCpu = Math.floor((cpus - RESERVED_CPUS) / ASSURANCE_EXECUTION_CPUS);
  const byMemory = Math.floor((availableMiB - RESERVED_MEMORY_MIB) / ASSURANCE_EXECUTION_MEMORY_MIB);
  return Math.max(1, Math.min(4, byCpu, byMemory));
}

/** CPUs this process may use: the host's, or a lower cgroup v2 quota. */
function effectiveCpus() {
  const host = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  try {
    const [quota, period] = fs.readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').trim().split(/\s+/u);
    if (quota !== 'max' && Number(quota) > 0 && Number(period) > 0) return Math.min(host, Number(quota) / Number(period));
  } catch { /* no cgroup v2 quota */ }
  return host;
}

/** MemAvailable where the kernel reports it (free memory alone ignores reclaimable cache). */
function availableMemoryMiB() {
  let available = os.freemem() / 1024 / 1024;
  try {
    const match = /^MemAvailable:\s+(\d+)\s+kB$/mu.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (match) available = Number(match[1]) / 1024;
  } catch { /* not Linux */ }
  // A cgroup v2 memory limit below the host's free memory is what this plane really has.
  try {
    const limit = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim();
    if (limit !== 'max') available = Math.min(available, (Number(limit) - Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8').trim())) / 1048576);
  } catch { /* no cgroup v2 limit */ }
  return available;
}
