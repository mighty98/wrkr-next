/** Bounded mutation admission with coalesced, prioritized lease maintenance. */
export class ControlQueue {
  constructor({ maxPending = 32 } = {}) {
    if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 1024)
      throw new Error('Invalid control queue bound');
    this.maxPending = maxPending;
    this.pending = [];
    this.active = false;
    this.maintenance = null;
    this.maintenancePromise = null;
    this.waiters = [];
  }
  status() {
    return { active: this.active, pending: this.pending.length,
      maxPending: this.maxPending, maintenancePending: Boolean(this.maintenance) };
  }
  run(fn) {
    if (this.pending.length >= this.maxPending)
      return Promise.reject(Object.assign(new Error('Control operation queue is full'), { code: 'BUSY' }));
    const promise = new Promise((resolve, reject) => this.pending.push({ fn, resolve, reject }));
    this.pump();
    return promise;
  }
  maintain(fn) {
    if (this.maintenancePromise) return this.maintenancePromise;
    const promise = new Promise((resolve, reject) => { this.maintenance = { fn, resolve, reject }; });
    this.maintenancePromise = promise;
    // Clear only after this maintenance execution, including rejection.
    promise.then(() => { this.maintenancePromise = null; }, () => { this.maintenancePromise = null; });
    this.pump();
    return promise;
  }
  pump() {
    if (this.active) return;
    const item = this.maintenance ?? this.pending.shift();
    if (!item) { for (const resolve of this.waiters.splice(0)) resolve(); return; }
    if (item === this.maintenance) this.maintenance = null;
    this.active = true;
    Promise.resolve().then(item.fn).then(item.resolve, item.reject).finally(() => {
      this.active = false;
      this.pump();
    });
  }
  idle() {
    return !this.active && !this.pending.length && !this.maintenance
      ? Promise.resolve() : new Promise(resolve => this.waiters.push(resolve));
  }
}
