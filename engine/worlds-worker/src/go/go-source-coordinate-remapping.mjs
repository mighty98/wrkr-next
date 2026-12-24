import {isDeepStrictEqual} from 'node:util';
import {assuranceDigest} from '@thewrkr/worlds-core/assurance/assurance-intent';
import {createGoTraceSourceMapper,isGoPhysicalSourceCoordinates} from '@thewrkr/worlds-worker/go/go-source-coordinates';

const sha=value=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/u.test(value);
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const fail=()=>{throw Error('Invalid Go historical coordinate authority');};
const incompatible=()=>{throw Object.assign(Error('Go coordinate catalog bases are incompatible'),{code:'GO_COORDINATE_CATALOG_INCOMPATIBLE'});};
const budget=()=>{throw Object.assign(Error('Go coordinate remapping work limit exceeded'),{code:'GO_COORDINATE_REMAPPING_BUDGET'});};
export const MAX_GO_SOURCE_CATALOG_BYTES=8*1024*1024;
/** A digest-bound catalog payload is data, not authentication. The caller must
 * verify the enclosing retained adapter/node membership before using it.
 * Preserve serialized catalog field order across canonical envelope storage:
 * the original trace digest hashes JSON.stringify(catalog), not sorted keys. */
export function createGoSourceCatalogEvidence(catalog,trace){
  if(!catalog||!Array.isArray(catalog.files)||!isGoPhysicalSourceCoordinates(trace?.sourceCoordinates)||!trace.sourceDigests||typeof trace.sourceDigests!=='object'||Array.isArray(trace.sourceDigests))fail();
  const mapper=createGoTraceSourceMapper(catalog,catalog.files.map(file=>file.path));
  if(!sha(trace?.catalogDigest)||!sha(trace?.sourceInventoryDigest)||mapper.catalogDigest!==trace.catalogDigest||mapper.sourceInventoryDigest!==trace.sourceInventoryDigest)fail();
  const sourceDigests=new Map(catalog.files.map(file=>[file.path,file.sourceDigest]));
  for(const [path,digest] of Object.entries(trace.sourceDigests))if(!sha(digest)||sourceDigests.get(path)!==digest)fail();
  const evidence={kind:'GoTraceSourceCatalogEvidence',version:1,catalogDigest:mapper.catalogDigest,sourceInventoryDigest:mapper.sourceInventoryDigest,catalogJson:JSON.stringify(catalog)};
  if(Buffer.byteLength(JSON.stringify(evidence))>MAX_GO_SOURCE_CATALOG_BYTES)fail();
  return evidence;
}
export function validateGoSourceCatalogEvidence(value,trace){
  if(!exact(value,['kind','version','catalogDigest','sourceInventoryDigest','catalogJson'])||value.kind!=='GoTraceSourceCatalogEvidence'||value.version!==1||typeof value.catalogJson!=='string'||Buffer.byteLength(value.catalogJson)>MAX_GO_SOURCE_CATALOG_BYTES)fail();
  const catalog=JSON.parse(value.catalogJson),expected=createGoSourceCatalogEvidence(catalog,trace);
  if(value.catalogDigest!==expected.catalogDigest||value.sourceInventoryDigest!==expected.sourceInventoryDigest||value.catalogJson!==expected.catalogJson)fail();
  return {...expected,catalog};
}
function endpoint(value){
  const trace=value?.trace;
  if(!exact(value,['evidenceDigest','trace','catalog'])||!sha(value.evidenceDigest)||trace?.kind!=='GoRequestSourceTrace'||![2,3].includes(trace.version)||!sha(trace.image)||!/^([a-f0-9]{40}|[a-f0-9]{64})$/u.test(trace.revision??'')||! /^[a-f0-9]{32}$/u.test(trace.traceId??''))fail();
  createGoSourceCatalogEvidence(value.catalog,trace);
  const catalog=value.catalog;
  return {catalog,trace,identity:{evidenceDigest:value.evidenceDigest,traceId:trace.traceId,image:trace.image,revision:trace.revision,catalogDigest:trace.catalogDigest,sourceInventoryDigest:trace.sourceInventoryDigest}};
}
/** Both endpoints must already be authenticated by the caller. This only
 * derives coordinate correspondence; it neither alters an observed trace nor
 * attests execution/completeness. Historical logical segments remain exact.
 * Only additional source-bound declaration spans can refine old raw gaps. */
export function deriveGoHistoricalCoordinateResolutions({historical,current}){
  const old=endpoint(historical),next=endpoint(current);
  if(old.trace.revision!==next.trace.revision||old.trace.sourceInventoryDigest!==next.trace.sourceInventoryDigest||!isDeepStrictEqual(old.catalog.entries,next.catalog.entries)||old.catalog.files.length!==next.catalog.files.length)incompatible();
  const files=new Map(next.catalog.files.map(file=>[file.path,file]));let workPerGap=0;
  for(const oldFile of old.catalog.files){
    const file=files.get(oldFile.path);if(!file)incompatible();
    const {functions:oldFunctions,...oldBasis}=oldFile,{functions,...basis}=file;
    if(!isDeepStrictEqual(oldBasis,basis))incompatible();
    const additions=new Set(functions.map(fn=>JSON.stringify(fn)));
    if(oldFunctions.some(fn=>!additions.has(JSON.stringify(fn))))incompatible();
    // Upper bound on the mapper's segment/owner comparisons, including all
    // functions rather than only the matching runtime name.
    workPerGap+=functions.length+file.segments.length*(functions.length+1);
  }
  const gaps=old.trace.coordinateGaps;
  if(!Array.isArray(gaps)||gaps.length>10000)fail();
  if(workPerGap*gaps.length>4000000)budget();
  const mapper=createGoTraceSourceMapper(next.catalog,next.catalog.files.map(file=>file.path));
  const resolutions=gaps.map((gap,gapIndex)=>{
    if(!(exact(gap,['frame','reason','request'])||exact(gap,['frame','reason','request','source']))||!['unmapped','ambiguous'].includes(gap.reason)||!Number.isSafeInteger(gap.request)||gap.request<0||!exact(gap.frame,['function','path','line']))fail();
    if(gap.source!==undefined&&(!exact(gap.source,['path','line'])||!files.has(gap.source.path)||!Number.isSafeInteger(gap.source.line)||gap.source.line<1))fail();
    const mapped=mapper.resolve(gap.frame);
    return {gapIndex,gapDigest:assuranceDigest(gap),status:mapped.scope==='repository'?'resolved':'unresolved',frame:mapped};
  });
  const receipt={kind:'GoHistoricalCoordinateResolutions',version:1,historical:old.identity,current:next.identity,complete:false,resolutions};
  if(Buffer.byteLength(JSON.stringify(receipt))>8*1024*1024)budget();
  return receipt;
}
