import {contentDigest} from '@thewrkr/worlds-core/state/state';
import {planSnapshotRetention} from '@thewrkr/worlds-store/core/snapshot-retention-plan';
/** Apply precondition only: no deletion, rename or accounting mutation. */
export async function validateRetentionSelection({runtime,pins,plan,artifacts}){
 if(!plan||plan.kind!=='SnapshotRetentionPlan'||plan.version!==1)throw new Error('Expected snapshot retention plan');
 const {digest,...body}=plan;if(contentDigest(body)!==digest)throw new Error('Retention plan digest mismatch');
 if(!Array.isArray(artifacts)||artifacts.length<1||artifacts.length>10000||artifacts.some(a=>typeof a!=='string'||!/^sha256:[a-f0-9]{64}$/.test(a))||new Set(artifacts).size!==artifacts.length)throw new Error('Select distinct exact checkpoint digests');
 const selection=[];for(const hash of artifacts){const matches=plan.entries.filter(e=>e.artifact?.kind==='checkpoint'&&e.artifact.digest===hash);if(matches.length!==1)throw new Error('Selected checkpoint is absent or ambiguous');const entry=matches[0];if(entry.eligible!==true||entry.reasons.length)throw new Error('Selected checkpoint is protected');selection.push(entry);}
 const fresh=await planSnapshotRetention({runtime,pins});if(fresh.digest!==digest)throw new Error('Retention plan is stale; generate and review a fresh plan');
 // Recheck references synchronously after the async planner resolves. Another
 // caller can publish a pin in the promise continuation before this one resumes.
 const references={runtime:runtime.state,pins:pins.status(),storage:runtime.snapshotStorage?.status()??null};if(contentDigest(references)!==fresh.referenceStateDigest)throw new Error('Retention references changed before application');
 const result={kind:'ValidatedRetentionSelection',version:1,planDigest:digest,root:fresh.root,artifacts:[...artifacts].sort(),entries:structuredClone(selection),bytes:selection.reduce((n,e)=>n+e.bytes,0),scope:'Validated selection at observation time only. A mutator must hold coordinator and writer exclusion through durable intent and file mutation; this receipt alone is not permission or a reusable safety certificate.'};return {...result,digest:contentDigest(result)};
}
