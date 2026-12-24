import {goBindingActualInputs} from "../../../worlds-contracts/src/go-variadic-pack.mjs";
import {assertGoCoordinateParity} from '@thewrkr/worlds-worker/go/go-source-coordinates';
import {Buffer} from 'node:buffer';

const scope='typed-basic-parameter-value-copy-v1';
const limits={maxWitnesses:8192,maxBytes:2097152};
const compilerLimit=8*1024*1024;
const basicKinds=new Set(['bool','int','int8','int16','int32','int64','uint','uint8','uint16','uint32','uint64','uintptr','float32','float64','complex64','complex128','string']);
const supportedUnknowns=new Set(['expression-root-unresolved','local-reference-root-unresolved','formal-reference-root-unresolved']);
const builtinKinds=new Map([...basicKinds].map(kind=>[kind,kind]).concat([['byte','uint8'],['rune','int32']]));
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
const compare=(a,b)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const siteKey=value=>JSON.stringify([value.owner,value.path,value.target,value.startOffset,value.endOffset]);
function witnessOrder(a,b){return compare(a.path,b.path)||a.startOffset-b.startOffset||a.endOffset-b.endOffset||compare(a.owner,b.owner)||compare(a.target,b.target)||a.actualIndex-b.actualIndex;}

/** This capability attests ordinary typed parameter copying, not purity,
 * evaluated-input provenance, hidden backing storage, or unsafe disjointness.
 * Missing optional evidence always leaves the original binding gaps intact. */
export function readGoArgumentCopies(facts,capability){
  assertGoCoordinateParity(facts);
  if(capability!==undefined&&capability!=='1')throw Error('Unsupported Go argument-copy image capability');
  const value=facts.argumentCopies;
  if(value===undefined)return undefined;
  if(capability!=='1'||facts.version!==4)throw Error('Go argument-copy authority lacks its image/source capability');
  if(!exact(value,['kind','version','scope','complete','limits','witnesses','omittedWitnessCount','truncated'])||value.kind!=='GoArgumentCopies'||value.version!==1||value.scope!==scope||value.complete!==false||!exact(value.limits,Object.keys(limits))||Object.entries(limits).some(([key,n])=>value.limits[key]!==n)||!Array.isArray(value.witnesses)||value.witnesses.length>limits.maxWitnesses||!integer(value.omittedWitnessCount)||value.truncated!==(value.omittedWitnessCount>0))throw Error('Invalid Go argument-copy inventory');
  // Count the producer's Go JSON encoding, including HTML/line escaping.
  const nativeJSON=JSON.stringify(value).replace(/[<>&\u2028\u2029]/gu,ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'));
  if(Buffer.byteLength(nativeJSON)>limits.maxBytes)throw Error('Go argument-copy native inventory exceeds its bound');
  const symbols=new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  const owners=new Map((facts.callBindingShards?.owners??[]).map(owner=>[owner.owner,owner]));
  let prior;
  for(const witness of value.witnesses){
    if(!exact(witness,['owner','path','target','startOffset','endOffset','actualIndex','type','basicKind','evaluation'])||typeof witness.owner!=='string'||typeof witness.path!=='string'||typeof witness.target!=='string'||!witness.target||!integer(witness.startOffset)||!integer(witness.endOffset)||witness.endOffset<=witness.startOffset||!integer(witness.actualIndex)||witness.actualIndex>=64||typeof witness.type!=='string'||!witness.type||witness.type.length>2048||!basicKinds.has(witness.basicKind)||witness.type==='unsafe.Pointer'||builtinKinds.has(witness.type)&&builtinKinds.get(witness.type)!==witness.basicKind||!['constant','runtime'].includes(witness.evaluation))throw Error('Invalid Go argument-copy witness');
    const symbol=symbols.get(witness.owner),owner=owners.get(witness.owner);
    if(!symbol||symbol.path!==witness.path||!owner||owner.path!==witness.path||owner.retainedSites<=0||owner.sourceDigest!==facts.sourceDigests[witness.path])throw Error('Go argument-copy witness lacks a retained source owner');
    if(prior&&witnessOrder(prior,witness)>=0)throw Error('Go argument-copy witnesses are not ordered and unique');
    prior=witness;
  }
  return value;
}

/** Spend only capacity left after the ordinary binding/init projection. No
 * original call, writer, manifest or unknown is removed to admit a copy proof. */
export function projectGoArgumentCopies(native,projection,sites){
  if(!native||![5,6].includes(projection.version)||!projection.directState)return projection;
  const selectedOwners=new Set(projection.symbols.map(symbol=>symbol.id));
  const bySite=new Map(sites.filter(site=>selectedOwners.has(site.owner)).map(site=>[siteKey(site),site]));
  const candidates=[];
  for(const witness of native.witnesses){
    const site=bySite.get(siteKey(witness));
    if(!site)continue;
    const actual=site.actuals[witness.actualIndex],inputs=goBindingActualInputs(site).filter(input=>input.actualIndex===witness.actualIndex),input=inputs[0];
    if(site.unknowns.length||!actual||actual.type!==witness.type||inputs.length!==1||input.passing!=='value'||input.storage!=='value-only'||!input.unknowns.length||input.unknowns.some(reason=>!supportedUnknowns.has(reason))||input.packageRoots.length)throw Error('Go argument-copy witness differs from its loaded typed binding');
    candidates.push(witness);
  }
  const make=count=>{
    const argumentCopies={kind:'GoArgumentCopyProjection',version:1,scope,complete:false,compilerFactsDigest:projection.inventoryDigest,limits:{...limits},nativeWitnessCount:native.witnesses.length,nativeOmittedWitnessCount:native.omittedWitnessCount,nativeTruncated:native.truncated,witnesses:candidates.slice(0,count),omittedSelectedWitnessCount:candidates.length-count};
    const result={...projection,version:7,argumentCopies};
    if(result.initializationInventory?.version===2){
      // The existing shared initialization receipt counts every other final
      // compiler field, including this optional capability.
      const {initializationInventory,...baseline}=result;
      result.initializationInventory={...initializationInventory,allocation:{...initializationInventory.allocation,baselineBytes:bytes(baseline)}};
    }
    return result;
  };
  const fits=result=>bytes(result.argumentCopies)<=limits.maxBytes&&bytes(result)<=compilerLimit;
  const empty=make(0);
  if(!fits(empty))return projection;
  // Monotone prefix sizing bounds serialization work even with many proofs.
  let lower=0,upper=candidates.length;
  while(lower<upper){const middle=Math.ceil((lower+upper)/2);if(fits(make(middle)))lower=middle;else upper=middle-1;}
  return make(lower);
}
