import {validateNativeEntryWitness, type NativeObservedFunction} from '@thewrkr/worlds/native-entry-witness';

export interface VerifiedNativeEntryObservation {
  kind: 'resolve-verified-native-entry-observation'; version: 1;
  witnessDigest: string; repositoryId: string; revision: string;
  scope: 'process-invocation-function-entry'; causalCompleteness: false;
  functions: NativeObservedFunction[];
  gaps: string[];
}

/** Called only after the normal worker node, adapter transport and source grant
 * have been authenticated. Compiler/source maps alone never mint this result. */
export function verifyNativeEntryObservation(input: {
  evidence: unknown; output: unknown; repositoryId: string; revision: string; invocation: unknown;
}): VerifiedNativeEntryObservation {
  const {witness,observedFunctions} = validateNativeEntryWitness(input.evidence, {
    repositoryId:input.repositoryId,revision:input.revision,input:input.invocation,output:input.output,
  });
  return {
    kind:'resolve-verified-native-entry-observation',version:1,witnessDigest:witness.digest,
    repositoryId:witness.source.repositoryId,revision:witness.source.revision,
    scope:'process-invocation-function-entry',causalCompleteness:false,functions:observedFunctions,
    gaps:['function-entry-does-not-prove-lines-or-branches','inlined-or-eliminated-functions-unobserved',
      'no-request-or-cross-invocation-causality','no-data-or-control-flow-integrity'],
  };
}

/** A trusted compiler observation still has to name the exact bytes read by
 * this analysis. No missing file, changed source or unmatched function gets
 * source authority by proximity to another observed function. */
export function anchorNativeEntryObservation(observation: VerifiedNativeEntryObservation, files: ReadonlyMap<string,string|null>): VerifiedNativeEntryObservation {
  for (const fn of observation.functions) {
    const digest = files.get(fn.path);
    if (!digest || `sha256:${digest.replace(/^sha256:/u,'')}` !== fn.sourceDigest) throw Error('Native function entry differs from retained analysis source bytes');
  }
  return observation;
}
