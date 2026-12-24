/**
 * Turns a repository-declared Firebase Emulator launch into a durable local
 * state boundary.  This is a narrow packaging transform: it never changes a
 * production Firebase endpoint, credentials, rules, or application code.
 */
export function firebaseEmulatorStatePatch({ path = 'package.json', script, stateDirectory = '/worlds/firebase-state/data' } = {}) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').includes('..')) throw new Error('Invalid Firebase manifest path')
  if (typeof script !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(script)) throw new Error('Invalid Firebase script name')
  if (typeof stateDirectory !== 'string' || !stateDirectory.startsWith('/worlds/firebase-state/') || stateDirectory.includes('..')) throw new Error('Firebase state directory must be a child of the owned state volume')
  const search = 'firebase emulators:start'
  return {
    path,
    search,
    replace: `firebase emulators:start --import ${stateDirectory} --export-on-exit ${stateDirectory}`,
    metadata: { kind: 'firebase-emulator-state-v1', script, stateDirectory, native: true },
  }
}

/** A repository may wrap Firebase in a shell launcher.  Preserve Firebase's
 * native export-on-exit handler before that launcher performs forceful cleanup.
 */
export function firebaseEmulatorGracefulShutdownPatch({ path = 'scripts/dev.sh' } = {}) {
  if (typeof path !== 'string' || !path || path.startsWith('/') || path.split('/').includes('..')) throw new Error('Invalid Firebase launcher path')
  return {
    path,
    search: "trap 'bash scripts/free-ports.sh' EXIT INT TERM",
    replace: "trap 'kill -INT \"$EMULATOR_PID\" 2>/dev/null || true; wait \"$EMULATOR_PID\" 2>/dev/null || true; bash scripts/free-ports.sh' EXIT INT TERM",
    metadata: { kind: 'firebase-emulator-graceful-shutdown-v1', launcher: path },
  }
}

/** Worker-owned checkpoint barrier for a live Firebase emulator suite. */
export function firebaseEmulatorExportCommand({ directory = '/worlds/firebase-state/data' } = {}) {
  if (typeof directory !== 'string' || !directory.startsWith('/worlds/firebase-state/') || directory.includes('\0') || directory.includes('..')) throw new Error('Invalid Firebase export directory')
  return ['npx', 'firebase', 'emulators:export', directory, '--force']
}
