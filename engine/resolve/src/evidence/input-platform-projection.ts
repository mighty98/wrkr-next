import {isDeepStrictEqual} from 'node:util';
import {commitExecutionTreeEntries,type ExecutionTreeEntry} from './execution-closure.js';
import type {ExecutionTreeCommitmentV1} from '../contracts.js';

/** An explicit execution-input conversion, never equivalence admission.
 * Both coordinates remain visible; metadata-sensitive consumers need proof. */
export function planSymlinkModeProjection(entries:readonly ExecutionTreeEntry[], sourcePaths:readonly string[],
  inventoryMode:ExecutionTreeCommitmentV1['inventoryMode'], targetMode:number) {
  if(!Number.isSafeInteger(targetMode)||targetMode<0||targetMode>0o777)throw new Error('Invalid target symlink mode.');
  const origin=commitExecutionTreeEntries(entries,sourcePaths,inventoryMode);
  const projected=entries.map(entry=>entry.kind==='symlink'?{...entry,mode:targetMode}:{...entry});
  const changes=entries.flatMap(entry=>entry.kind==='symlink'&&entry.mode!==targetMode
    ?[{path:entry.path,field:'symlink-mode' as const,from:entry.mode,to:targetMode}]:[]);
  return {schemaVersion:1 as const,claim:'declared-symlink-mode-projection@1' as const,
    origin,target:commitExecutionTreeEntries(projected,sourcePaths,inventoryMode),entries:projected,changes,
    certifies:false as const,behavioralParityProven:false as const,
    obligation:'Prove metadata-sensitive consumers and selected behavior under this declared runtime coordinate; do not treat origin and target as identical inputs.'};
}

export function verifySymlinkModeProjection(origin:readonly ExecutionTreeEntry[], actual:readonly ExecutionTreeEntry[],
  sourcePaths:readonly string[], inventoryMode:ExecutionTreeCommitmentV1['inventoryMode'], targetMode:number) {
  const plan=planSymlinkModeProjection(origin,sourcePaths,inventoryMode,targetMode);
  const observed=commitExecutionTreeEntries(actual,sourcePaths,inventoryMode);
  if(!isDeepStrictEqual(observed,plan.target)||!isDeepStrictEqual(actual,plan.entries)) {
    throw new Error('Materialized inputs differ beyond the declared symlink-mode projection.');
  }
  const {entries:unused,...receipt}=plan;
  return receipt;
}
