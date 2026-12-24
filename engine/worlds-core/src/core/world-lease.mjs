import { randomUUID } from 'node:crypto';

function coordinateFor(identity) {
  const coordinate = Object.freeze({
    attemptId: identity?.attemptId ?? `PWATTEMPT-${randomUUID()}`,
    worldId: identity?.worldId ?? `pwworld:${randomUUID()}`,
  });
  if (!/^PWATTEMPT-[0-9a-f-]{36}$/i.test(coordinate.attemptId) || !/^pwworld:[0-9a-f-]{36}$/i.test(coordinate.worldId)) {
    throw new Error('World lease identity is invalid');
  }
  return coordinate;
}

/**
 * Opens one provider-neutral world lease. The adapter owns the concrete
 * runtime; the wrkr owns immutable identity, serialization and exactly-once
 * teardown. This supports persistent worlds such as browser sessions as well
 * as one-shot process worlds, without knowing their language or substrate.
 */
export async function openWorldLease({ prepare, identity = undefined } = {}) {
  if (typeof prepare !== 'function') throw new Error('World lease needs a prepare function');
  const coordinate = coordinateFor(identity);
  const prepared = await prepare(coordinate);
  if (!prepared || typeof prepared.dispose !== 'function') throw new Error('World adapter must provide dispose');

  let disposed = false;
  let cleanupPromise;
  let queue = Promise.resolve();
  const serial = work => {
    const operation = queue.then(async () => {
      if (disposed) throw new Error('World lease is closed');
      return work();
    });
    queue = operation.catch(() => undefined);
    return operation;
  };
  return Object.freeze({
    ...coordinate,
    execute(work) {
      if (typeof work !== 'function') throw new Error('World lease execution needs a function');
      return serial(() => work(prepared, coordinate));
    },
    async dispose() {
      if (!cleanupPromise) {
        disposed = true;
        cleanupPromise = queue.then(() => prepared.dispose());
      }
      return cleanupPromise;
    },
  });
}

/** Execute a one-shot world through the same persistent lease contract. */
export async function executeWorldLease({ prepare, identity = undefined } = {}) {
  const lease = await openWorldLease({
    identity,
    prepare: async coordinate => {
      const prepared = await prepare(coordinate);
      if (!prepared || typeof prepared.execute !== 'function' || typeof prepared.dispose !== 'function') {
        throw new Error('World adapter must provide execute and dispose');
      }
      return prepared;
    },
  });
  let result;
  let executionError;
  try { result = await lease.execute(prepared => prepared.execute()); }
  catch (error) { executionError = error; }
  let cleanup;
  let cleanupError;
  try { cleanup = await lease.dispose(); }
  catch (error) { cleanupError = error; }
  if (executionError && cleanupError) throw new AggregateError([executionError, cleanupError], 'World execution and cleanup both failed');
  if (cleanupError) throw cleanupError;
  if (executionError) throw executionError;
  return Object.freeze({ attemptId: lease.attemptId, worldId: lease.worldId, result, cleanup });
}
