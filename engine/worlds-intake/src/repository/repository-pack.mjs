import { execFileSync } from 'node:child_process';
import { objectDigest } from '@thewrkr/worlds-store/core/object-store';

const git=(repository,args)=>execFileSync('git',['-C',repository,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:64*1024*1024});
const fullCommit=value=>typeof value==='string'&&/^[a-f0-9]{40,64}$/i.test(value);
const MAX_DELTA_DEPTH=64;

async function resolvedEntries(store, digest) {
  const snapshot=await store.get('source-snapshots',digest);
  const parent=snapshot.parentDigest ? await resolvedEntries(store,snapshot.parentDigest) : {entries:new Map(),depth:0};
  const entries=new Map(parent.entries);
  for(const path of snapshot.removals??[]) entries.delete(path);
  for(const entry of snapshot.entries??[]) entries.set(entry.path,entry);
  return {snapshot,entries,depth:parent.depth+1};
}

/** An immutable source manifest references Git objects; it does not copy a
 * checkout. A later manifest structurally shares identical path/blob entries. */
export async function snapshotRepository({ store, repository, repositoryIdentity, commit, parentDigest }={}) {
  if (!store || typeof store.put!=='function' || typeof store.get!=='function' || typeof repository!=='string' || !fullCommit(commit)) throw new Error('Pinned repository snapshot input required');
  const resolved=git(repository,['rev-parse',`${commit}^{commit}`]).trim(); if(resolved!==commit) throw new Error('Commit identity mismatch');
  // A pack must travel between a laptop, a self-hosted worker, and R2 without
  // exposing a developer's absolute checkout path. The identity is opaque.
  const repositoryId=typeof repositoryIdentity==='string'&&repositoryIdentity.length>0
    ? repositoryIdentity
    : `repo:${objectDigest({locator:repository})}`;
  let parent; if(parentDigest){ parent=await resolvedEntries(store,parentDigest); if(parent.snapshot.repositoryId!==repositoryId) throw new Error('Snapshot parent repository mismatch'); }
  const prior=parent?.entries??new Map();
  const rows=git(repository,['ls-tree','-r','-l',resolved]).trim().split('\n').filter(Boolean).map(line=>{const match=/^\d+\s+\w+\s+([a-f0-9]+)\s+(\d+)\t(.+)$/.exec(line);if(!match)throw new Error('Unexpected Git tree record');return {path:match[3],gitBlob:match[1],bytes:Number(match[2])};}).sort((a,b)=>a.path.localeCompare(b.path));
  const changedEntries=rows.filter(row=>{const old=prior.get(row.path);return old?.gitBlob!==row.gitBlob||old.bytes!==row.bytes;});
  const currentPaths=new Set(rows.map(row=>row.path));
  const removals=[...prior.keys()].filter(path=>!currentPaths.has(path)).sort();
  // A bounded delta chain makes subsequent commits tiny without making a
  // long-lived repository expensive to resolve. The 65th snapshot is a new
  // full base; no application bytes are copied in either representation.
  const full=!parent||parent.depth>=MAX_DELTA_DEPTH;
  const storedEntries=full?rows:changedEntries;
  const changed=changedEntries.length+removals.length;
  const snapshot={kind:'WorldsSourceSnapshot',version:2,repositoryId,commit,entries:storedEntries,removals:full?[]:removals,parentDigest:full?null:parentDigest,storage:full?'base':'delta',delta:{files:rows.length,changed,reused:rows.length-changed},sourceIdentity:objectDigest({repositoryId,commit,entries:rows})};
  const ref=await store.put('source-snapshots',snapshot); return {...ref,snapshot};
}

/** A repository pack binds discovery and admission to an immutable source base.
 * It has no target-specific path outside the supplied repository identity. */
export async function createRepositoryPack({ store, snapshotDigest, discovery, admission, adapterVersions={}, policy={} }={}) {
  if(!store||typeof store.put!=='function'||typeof store.get!=='function'||typeof snapshotDigest!=='string')throw new Error('Pack store and snapshot digest required'); const snapshot=await store.get('source-snapshots',snapshotDigest);
  if(!discovery||discovery.kind!=='RepositoryDiscovery'||discovery.status!=='proposed'||!discovery.capsule||discovery.capsule.source?.commit!==snapshot.commit) throw new Error('Discovery must describe the pinned source snapshot');
  if(!admission||admission.kind!=='RepositoryAdmission'||admission.status!=='admitted'||admission.runnable!==true||!admission.capsule||admission.capsule.executionStatus!=='admitted'||admission.capsule.discoveryDigest!==discovery.capsule.discoveryDigest||admission.capsule.source?.commit!==snapshot.commit) throw new Error('Admission must bind exactly to the supplied discovery');
  const pack={kind:'WorldsRepositoryPack',version:1,snapshotDigest,source:{repositoryId:snapshot.repositoryId,commit:snapshot.commit,sourceIdentity:snapshot.sourceIdentity},discovery,admission,adapterVersions,policy};
  const ref=await store.put('repository-packs',pack); return {...ref,pack};
}
