/** One compiled Go program can be presented by several immutable revisions:
 * a candidate whose change cannot reach the compiler (a document, a file no
 * build selects) builds exactly what its base built. A grant records that
 * proven fact for one complete original-source build: a base build's recorded
 * input set was compared byte for byte with the candidate tree and nothing
 * differed. Grants are facts about immutable trees and sealed builds, so they
 * never expire; they are created only by build-input comparison and never by
 * a request. Static native evidence of the base build may then speak for the
 * candidate. Runtime evidence stays bound to the revision that executed. */
export interface GoSourceWorldGrant {readonly from:string;readonly to:string;readonly buildDigest:string;readonly buildInputRecordDigest:string}
const grants=new Map<string,GoSourceWorldGrant>(),bound=4096;
const key=(revision:string,buildDigest:string)=>`${revision}\0${buildDigest}`;

export function grantGoSourceWorld(grant:GoSourceWorldGrant):void{
 if(grant.from===grant.to||![grant.from,grant.to].every(value=>/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(value))||![grant.buildDigest,grant.buildInputRecordDigest].every(value=>/^sha256:[a-f0-9]{64}$/u.test(value)))throw Error('Invalid inherited source-world grant.');
 const previous=grants.get(key(grant.to,grant.buildDigest));
 // A candidate has one base. A second base for the same build would make the
 // world of that candidate ambiguous, so the first proven donor is kept.
 if(previous&&previous.from!==grant.from)return;
 grants.delete(key(grant.to,grant.buildDigest));grants.set(key(grant.to,grant.buildDigest),Object.freeze({...grant}));
 if(grants.size>bound)grants.delete(grants.keys().next().value!);
}
/** The proven grant letting `from`'s build speak for `to`, if any. */
export function inheritedGoSourceWorld(from:string,to:string,buildDigest:string|undefined):GoSourceWorldGrant|undefined{
 if(!buildDigest)return undefined;const grant=grants.get(key(to,buildDigest));return grant?.from===from?grant:undefined;
}
/** Canonical revision of a complete build: the proven donor when one exists. */
export function goSourceWorld(revision:string,buildDigest:string|undefined):string{
 return buildDigest?grants.get(key(revision,buildDigest))?.from??revision:revision;
}
