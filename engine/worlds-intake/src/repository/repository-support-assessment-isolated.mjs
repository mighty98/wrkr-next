import { Worker } from 'node:worker_threads';

let activeWorkers = 0;
const maxActiveWorkers = 2;

/** Bound synchronous Git inspection to a disposable worker, never the daemon event loop. */
export function assessRepositorySupportIsolated({ repository, commit, signal } = {}) {
  signal?.throwIfAborted();
  if (activeWorkers >= maxActiveWorkers) throw Object.assign(new Error('ASSESSMENT_BUSY'), { code: 'ASSESSMENT_BUSY' });
  activeWorkers += 1;
  return new Promise((resolve, reject) => {
    let worker;
    try { worker = new Worker(new URL('./repository-support-assessment-worker.mjs', import.meta.url), { workerData: { repository, commit }, resourceLimits: { maxOldGenerationSizeMb: 1024 }, execArgv: [] }); }
    catch { activeWorkers -= 1; reject(new Error('ASSESSMENT_WORKER_FAILED')); return; }
    let settled = false;
    const finish = async (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      try { await worker.terminate(); } catch { /* worker already exited */ }
      activeWorkers -= 1;
      if (error) reject(error); else resolve(value);
    };
    const abort = () => { void finish(new Error('ASSESSMENT_ABORTED')); };
    const timer = setTimeout(() => { void finish(new Error('ASSESSMENT_TIMEOUT')); }, 25_000);
    timer.unref?.();
    worker.once('message', message => {
      if (message.error) return void finish(new Error('ASSESSMENT_WORKER_FAILED'));
      let bytes;
      try { bytes = Buffer.byteLength(JSON.stringify(message.result)); } catch { return void finish(new Error('ASSESSMENT_RESULT_INVALID')); }
      if (bytes > 1024 * 1024) return void finish(new Error('ASSESSMENT_RESULT_TOO_LARGE'));
      void finish(null, message.result);
    });
    worker.once('error', () => { void finish(new Error('ASSESSMENT_WORKER_FAILED')); });
    worker.once('exit', () => { void finish(new Error('ASSESSMENT_WORKER_FAILED')); });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
