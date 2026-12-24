import {assuranceDigest} from '@thewrkr/worlds';
import {validateGoSourceCatalogEvidence,deriveGoHistoricalCoordinateResolutions,type GoSourceCatalogEvidence,type GoHistoricalCoordinateResolutions,MAX_GO_SOURCE_CATALOG_BYTES} from '@thewrkr/worlds/go-source-coordinate-remapping';
import type {GoCompilerCallProjection} from './go-compiler-calls.js';

interface CoordinateAuthority {evidenceDigest:string;trace:Record<string,unknown>;catalog?:GoSourceCatalogEvidence;decodedCatalog?:unknown;catalogEvidenceDigest?:string}
const authorities=new WeakMap<GoCompilerCallProjection,CoordinateAuthority>();
const clone=<T>(value:T):T=>structuredClone(value);
/** Called only after the enclosing authenticated adapter has passed compiler /
 * runtime admission. Retain the bounded coordinate premises, not all stacks. */
export function retainGoCoordinateAuthority(facts:GoCompilerCallProjection,evidence:unknown,trace:Record<string,unknown>,catalog?:unknown):void {
 if(trace.version!==2)return;
 const keys=['kind','version','sourceCoordinates','traceId','image','revision','catalogDigest','sourceInventoryDigest','sourceDigests','coordinateGaps'];
 const authority:CoordinateAuthority={evidenceDigest:assuranceDigest(evidence),trace:clone(Object.fromEntries(keys.map(key=>[key,trace[key]])))};
 authorities.set(facts,authority);
 if(catalog!==undefined)attachGoCoordinateCatalog(facts,catalog,authority.evidenceDigest);
}
/** The caller authenticates the catalog's HTTP envelope or exact static node /
 * baseline membership first. This function grants no authority to raw JSON. */
export function attachGoCoordinateCatalog(facts:GoCompilerCallProjection,value:unknown,catalogEvidenceDigest:string):void {
 const authority=authorities.get(facts);if(!authority||!/^sha256:[a-f0-9]{64}$/u.test(catalogEvidenceDigest)||Buffer.byteLength(JSON.stringify(value))>MAX_GO_SOURCE_CATALOG_BYTES)throw Error('Coordinate catalog lacks admitted trace authority.');
 const catalog=validateGoSourceCatalogEvidence(value,authority.trace);
 for(const file of (catalog.catalog as {files:Array<{path:string;sourceDigest:string}>}).files)if(facts.sourceDigests[file.path]!==file.sourceDigest)throw Error('Coordinate catalog differs from compiler source inventory.');
 if(authority.catalog&&assuranceDigest(authority.catalog)!==assuranceDigest(value))throw Error('Conflicting retained coordinate catalog.');
 authority.catalog=clone(value as GoSourceCatalogEvidence);authority.decodedCatalog=clone(catalog.catalog);authority.catalogEvidenceDigest=catalogEvidenceDigest;
}
export function hasGoCoordinateCatalog(facts:GoCompilerCallProjection):boolean{return Boolean(authorities.get(facts)?.catalog);}
export function goCoordinateAuthorityIdentity(facts:GoCompilerCallProjection):unknown {
 const a=authorities.get(facts);return a?.catalog?{evidenceDigest:a.evidenceDigest,catalogDigest:a.catalog.catalogDigest,catalogEvidenceDigest:a.catalogEvidenceDigest}:null;
}
export function goCoordinateEvidenceDigest(facts:GoCompilerCallProjection):string|undefined{return authorities.get(facts)?.evidenceDigest;}
/** Neither a newer empty trace nor a missing catalog establishes anything.
 * Both endpoints retain exact old/new payload digests; only additive catalog
 * correspondence over the identical source/segment basis can repair a gap. */
export function deriveAdmittedGoCoordinateResolutions(facts:readonly GoCompilerCallProjection[]):{receipts:GoHistoricalCoordinateResolutions[];resolved:Map<GoCompilerCallProjection,Set<number>>;deferredPairs:number} {
 const receipts:GoHistoricalCoordinateResolutions[]=[],resolved=new Map<GoCompilerCallProjection,Set<number>>();let pairs=0,deferredPairs=0,work=0;
 const seenHistorical=new Set<string>(),catalogCosts=new Map<string,number>();
 const ordered=[...facts].sort((a,b)=>(authorities.get(a)?.evidenceDigest??'').localeCompare(authorities.get(b)?.evidenceDigest??''));
 for(const oldFacts of ordered){const old=authorities.get(oldFacts);if(!old?.catalog||!oldFacts.coordinateGaps?.length)continue;
  if(seenHistorical.has(old.evidenceDigest))continue;seenHistorical.add(old.evidenceDigest);
  const matches=new Map<number,string>(),seenCatalogs=new Set<string>();
  for(const nextFacts of ordered){const next=authorities.get(nextFacts);if(!next?.catalog||next===old||oldFacts.revision!==nextFacts.revision||old.catalog.sourceInventoryDigest!==next.catalog.sourceInventoryDigest||old.catalog.catalogDigest===next.catalog.catalogDigest)continue;
   if(seenCatalogs.has(next.catalog.catalogDigest))continue;seenCatalogs.add(next.catalog.catalogDigest);
   let cost=catalogCosts.get(next.catalog.catalogDigest);
   if(cost===undefined){cost=(next.decodedCatalog as {files:Array<{functions:unknown[];segments:unknown[]}>}).files.reduce((sum,file)=>sum+file.functions.length+file.segments.length*(file.functions.length+1),0);catalogCosts.set(next.catalog.catalogDigest,cost);}
   const charge=cost*oldFacts.coordinateGaps.length;
   if(++pairs>128||work+charge>4000000){deferredPairs++;continue;}work+=charge;
   let receipt:GoHistoricalCoordinateResolutions;
   try{receipt=deriveGoHistoricalCoordinateResolutions({historical:{evidenceDigest:old.evidenceDigest,trace:old.trace,catalog:old.decodedCatalog},current:{evidenceDigest:next.evidenceDigest,trace:next.trace,catalog:next.decodedCatalog}});}catch(error){const code=(error as {code?:string}).code;if(code==='GO_COORDINATE_CATALOG_INCOMPATIBLE')continue;if(code==='GO_COORDINATE_REMAPPING_BUDGET'){deferredPairs++;continue;}throw error;}
   const complete=receipt.resolutions.filter(row=>row.status==='resolved');if(!complete.length)continue;
   for(const row of complete){if(assuranceDigest(oldFacts.coordinateGaps[row.gapIndex])!==row.gapDigest)throw Error('Historical coordinate gap changed after admission.');const key=assuranceDigest(row.frame),prior=matches.get(row.gapIndex);if(prior&&prior!==key)throw Error('Authenticated catalogs disagree on a historical coordinate.');matches.set(row.gapIndex,key);}
   receipts.push(receipt);
  }
  if(matches.size)resolved.set(oldFacts,new Set(matches.keys()));
 }
 const byDigest=new Map([...resolved].map(([fact,indices])=>[authorities.get(fact)!.evidenceDigest,indices]));
 for(const fact of facts){const indices=byDigest.get(authorities.get(fact)?.evidenceDigest??'');if(indices)resolved.set(fact,indices);}
 return {receipts:receipts.sort((a,b)=>assuranceDigest(a).localeCompare(assuranceDigest(b))),resolved,deferredPairs};
}

/** Called after exact static node / prior adapter membership is verified. */
export function verifyStaticCoordinateCatalog(value:unknown,baselineEvidence:unknown,descriptor:unknown):GoSourceCatalogEvidence {
 const v=value as {kind?:unknown;version?:unknown;observationKind?:unknown;source?:unknown;image?:unknown;baselineNodeDigest?:unknown;baselineEvidenceDigest?:unknown;sourceCatalog?:unknown;artifactRead?:unknown;runtimeExecutionObserved?:unknown;session?:{kind?:unknown;version?:unknown;name?:unknown;command?:unknown;network?:unknown;readOnly?:unknown;revision?:unknown;image?:unknown};cleanup?:{kind?:unknown;version?:unknown;id?:unknown;containerClosed?:unknown;imageHoldReleased?:unknown}};
 const b=baselineEvidence as {source?:unknown;sourceTrace?:unknown;compilerCalls?:{image?:unknown;revision?:unknown}};
 const d=descriptor as {nodeReceiptDigest?:unknown;adapterReference?:{adapterEvidenceDigest?:unknown}};
 if(v?.kind!=='GoCompilerEvidenceObservation'||v.version!==1||v.observationKind!=='static-native-artifact-read'||v.runtimeExecutionObserved!==false||v.baselineNodeDigest!==d.nodeReceiptDigest||v.baselineEvidenceDigest!==assuranceDigest(baselineEvidence)||v.baselineEvidenceDigest!==d.adapterReference?.adapterEvidenceDigest||v.source!==b.source||v.source!==b.compilerCalls?.revision||v.image!==b.compilerCalls?.image||v.session?.image!==v.image||v.session?.revision!==v.source||v.cleanup?.kind!=='GoCompilerEvidenceCleanup'||v.cleanup.version!==1||typeof v.cleanup.id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(v.cleanup.id)||v.session?.kind!=='GoCompilerEvidenceSession'||v.session.version!==1||v.session.name!==`pw-assurance-go-evidence-${v.cleanup.id}`||v.session.network!=='none'||v.session.readOnly!==true||assuranceDigest(v.session.command)!==assuranceDigest(['/bin/sleep','90'])||v.cleanup.containerClosed!==true||v.cleanup.imageHoldReleased!==true||Object.keys(v.cleanup).sort().join(',')!=='containerClosed,id,imageHoldReleased,kind,version')throw Error('Static catalog observation differs from its authenticated baseline.');
 if(v.artifactRead!==undefined&&assuranceDigest(v.artifactRead)!==assuranceDigest({user:'0',path:'/pw-trace-catalog.json',command:['cat','/pw-trace-catalog.json']}))throw Error('Catalog read exceeds the fixed artifact premise.');
 if(Buffer.byteLength(JSON.stringify(v.sourceCatalog))>MAX_GO_SOURCE_CATALOG_BYTES)throw Error('Static source catalog exceeds its bound.');
 validateGoSourceCatalogEvidence(v.sourceCatalog,b.sourceTrace);
 return clone(v.sourceCatalog as GoSourceCatalogEvidence);
}

export function copyGoCoordinateCatalog(from:GoCompilerCallProjection,to:GoCompilerCallProjection):void {
 const old=authorities.get(from),next=authorities.get(to);if(!old?.catalog)return;
 if(!next||old.evidenceDigest!==next.evidenceDigest)throw Error('Coordinate authority cannot cross envelope membership.');
 attachGoCoordinateCatalog(to,old.catalog,old.catalogEvidenceDigest!);
}
