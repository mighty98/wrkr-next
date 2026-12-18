import { materializeExecutableRuntimeClosure } from '@thewrkr/worlds-worker/build/executable-runtime-closure';
/**
 * A sealed runtime closure is executable only when it is an exact regular-file
 * tree. Opaque source/package blobs deliberately have no admission path here.
 */
export function materializeSealedRuntimeClosure(input = {}) {
  return materializeExecutableRuntimeClosure(input);
}
