import {verifyGoReceiverAdjustmentPhysicalSources} from "./go-compiler-physical-source.js";
import {goBindingActualInputs} from "@thewrkr/worlds/go-variadic-pack";
import {verifyGoCompilerEvidence,compilerEvidenceAuthorityPayload} from "./go-native-compiler-authority.js";
import {validateCompilerSupplementOrClosureManifest,assertCompleteCompilerClosureBatches,type CompilerSupplementOrClosureManifest} from '@thewrkr/worlds/compiler-evidence-closure';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {assuranceDigest,canonicalAssuranceJson} from '@thewrkr/worlds';
import {validateCompilerSupplementManifest,validateCompilerEvidenceSourceHeader,validateCompilerEvidenceUnit,createCompilerSupplementBaselineValidator,compilerWriterAuthorityKey,type CompilerEvidenceUnit,type CompilerEvidenceSourceHeader,type CompilerSupplementManifest,type CompilerSupplementSource,type GoWriterAuthorityValue} from '@thewrkr/worlds/compiler-evidence-supplement';
import {hasGoPhysicalCoordinates,goCompilerOwnerAuthoritySchema,verifyGoAuthorityBindingShards,verifyGoBindingSiteRecords,isGoResultSite,deriveGoAdmittedResultRelations,getGoCallBindings,goCompilerEffectRegistry,type GoCompilerOwnerAuthority,type GoCompilerSemanticFacts} from './go-compiler-calls.js';
import {goDependencyPackageSchema,goFunctionEffectV3Schema,verifyGoDependencyEffectRecords,type GoDependencyProjection} from './go-dependency-inventory.js';
import {goRepositoryEffectsProjectionSchema,goEffectReferenceSchema,goEffectReferenceKey,goEffectRegistry,verifyGoRepositoryAuthorityRecords,type GoEffectReference} from './go-repository-effects.js';
import {goSourceFormalVerifier} from './go-source-formals.js';

function fail(message:string):never{throw Error(`Writer authority supplement: ${message}`);}
const same=(a:unknown,b:unknown)=>canonicalAssuranceJson(a)===canonicalAssuranceJson(b);
const bytes=(value:unknown)=>Buffer.byteLength(canonicalAssuranceJson(value));
const sha=(value:Buffer)=>`sha256:${createHash('sha256').update(value).digest('hex')}`;
const order=(a:string,b:string)=>Buffer.compare(Buffer.from(a),Buffer.from(b));
const key=(source:CompilerSupplementSource,value:Record<string,unknown>)=>compilerWriterAuthorityKey(source,value);
const effectKey=(ref:GoEffectReference)=>key(ref.authority,{kind:'GoEffectRecordAuthority',version:1,ref,record:{id:ref.function}});
const ownerKey=(owner:string)=>key('compiler',{kind:'GoCompilerOwnerAuthority',version:1,symbol:{id:owner}});
const packageKey=(domain:string,name:string)=>key(domain==='repository'?'repository-effects':'dependency-effects',{kind:'GoEffectPackageAuthority',version:1,domain,package:{importPath:name}});
const shardKey=(owner:string,digest:string)=>key('compiler',{kind:'GoBindingShardAuthority',version:1,owner,digest});
const rootKey=(target:string)=>key('repository-effects',{kind:'GoEffectRootAuthority',version:1,target});
const archiveSchema=z.object({importPath:z.string().min(1),buildId:z.string().min(1),exportDigest:z.string().regex(/^sha256:[a-f0-9]{64}$/u)}).strict();
export interface WriterAuthorityBatch {manifest:CompilerSupplementOrClosureManifest;headers:readonly CompilerEvidenceSourceHeader[];units:readonly CompilerEvidenceUnit[]}
export interface AdmittedGoWriterAuthority {
 readonly kind:'AdmittedGoWriterAuthority';readonly baselineEvidenceDigest:string;readonly baselineCompilerProjectionDigest:string;
 readonly cacheIdentity:string;readonly verifiedObjectDigests:readonly string[];readonly verifiedUnitKeys:readonly string[];
 readonly ownerCount:number;readonly siteCount:number;readonly effectCount:number;readonly complete:false;
}
const admitted=new WeakMap<AdmittedGoWriterAuthority,{owners:readonly GoCompilerOwnerAuthority[];sites:ReturnType<typeof verifyGoAuthorityBindingShards>['sites'];registry:ReturnType<typeof goEffectRegistry>;roots:Map<string,GoEffectReference>;dependencyPackages:GoDependencyProjection['packages'];repositoryPackages:z.infer<typeof goRepositoryEffectsProjectionSchema>['repositoryPackages'];candidateOnlyOwners:string[];unresolvedProviders:{owner:string;target:string;path:string;line:number;column:number}[];headers:readonly CompilerEvidenceSourceHeader[];resultRelations:ReturnType<typeof deriveGoAdmittedResultRelations>}>();

/** The caller authenticates manifest membership in the retained parent node.
 * This verifier independently checks source, typed records and exact closure.
 * Its handle is additive; no selected projection or omission audit is rewritten. */
export function admitGoWriterAuthoritySupplements(input:{baselineEvidence:unknown;revision:string;traceIds:readonly string[];supplements:Iterable<WriterAuthorityBatch>;source:(path:string)=>Buffer|undefined;carrierPrerequisites?:true;argumentCopyPrerequisites?:true;evaluationPrerequisites?:true}):AdmittedGoWriterAuthority {
 const facts=verifyGoCompilerEvidence(input.baselineEvidence,input.revision,input.traceIds);
 if(!facts||!hasGoPhysicalCoordinates(facts)||facts.dependencyInventory.buildIdentityScope!=='complete-original-source-build-v2')fail('complete physical build required');
 const binding= createCompilerSupplementBaselineValidator(input.baselineEvidence),members=new Map<string,CompilerEvidenceUnit>(),headers=new Map<string,CompilerEvidenceSourceHeader>(),objects=new Set<string>();let batchCount=0,totalBytes=0;
 for(const batch of assertCompleteCompilerClosureBatches([...input.supplements])){
  if(++batchCount>128)fail('batch admission bound');const manifest=validateCompilerSupplementOrClosureManifest(batch.manifest);binding(manifest.binding);
  if(manifest.binding.nativeIdentity.version!==2||batch.headers.length!==manifest.headers.length||batch.units.length!==manifest.units.length||manifest.headers.some(row=>row.family!=='writer-authority'&&!((input.carrierPrerequisites&&row.family==='carrier'||input.argumentCopyPrerequisites&&row.family==='argument-copy'||input.evaluationPrerequisites&&row.family==='evaluation')))||manifest.units.some(row=>row.family!=='writer-authority'&&!((input.carrierPrerequisites&&row.family==='carrier'||input.argumentCopyPrerequisites&&row.family==='argument-copy'||input.evaluationPrerequisites&&row.family==='evaluation'))))fail('authority-only authenticated v2 batch required');
  const map=new Map<string,CompilerEvidenceUnit|CompilerEvidenceSourceHeader>();for(const object of [...batch.headers,...batch.units]){const digest=assuranceDigest(object);if(map.has(digest))fail('duplicate object');map.set(digest,object);}
  for(const row of manifest.headers){const value=map.get(row.payloadDigest);if(!value||value.kind!=='GoCompilerEvidenceSourceHeader'||bytes(value)!==row.payloadBytes)fail('header bytes');const h=validateCompilerEvidenceSourceHeader(value,manifest.binding.nativeIdentity);if(h.source!==row.source||h.family!==row.family||h.nativeUnitCount!==row.nativeUnitCount)fail('header identity');if(h.family==='carrier'||h.family==='argument-copy'||h.family==='evaluation'){objects.add(row.payloadDigest);continue;}const old=headers.get(h.source);if(old&&!same(old,h))fail('conflicting acquisition header');if(!old){totalBytes+=row.payloadBytes;if(totalBytes>32*1024*1024)fail('retained authority bound');}headers.set(h.source,structuredClone(h));objects.add(row.payloadDigest);}
  for(const row of manifest.units){const value=map.get(row.payloadDigest);if(!value||value.kind!=='GoCompilerEvidenceUnit'||bytes(value)!==row.payloadBytes)fail('unit bytes');const unit=validateCompilerEvidenceUnit(value,manifest.binding.nativeIdentity);if(unit.unitKey!==row.unitKey||unit.source!==row.source||unit.family!==row.family||unit.capabilityVersion!==row.capabilityVersion||!same(unit.requires,row.requires))fail('unit identity');if(unit.family==='carrier'||unit.family==='argument-copy'||unit.family==='evaluation'){objects.add(row.payloadDigest);continue;}const old=members.get(unit.unitKey);if(old&&!same(old,unit))fail('conflicting immutable unit');if(!old){totalBytes+=row.payloadBytes;if(totalBytes>32*1024*1024||members.size>=16384)fail('retained authority bound');members.set(unit.unitKey,structuredClone(unit));}objects.add(row.payloadDigest);}
  objects.add(assuranceDigest(manifest));
 }
 if(!batchCount)fail('no batches');for(const unit of members.values())for(const dependency of unit.requires)if(!members.has(dependency))fail('incomplete atomic authority closure');
 const owners=new Map<string,GoCompilerOwnerAuthority>(),shards=new Map<string,{digest:string;json:string;owner:string}>(),effects=new Map<string,{ref:GoEffectReference;record:Record<string,unknown>}>(),packages=new Map<string,GoWriterAuthorityValue&{kind:'GoEffectPackageAuthority'}>(),roots=new Map<string,GoEffectReference>();
 for(const unit of members.values()){
  const value=unit.value as unknown as GoWriterAuthorityValue;
  if(value.kind==='GoCompilerOwnerAuthority'){const owner=goCompilerOwnerAuthoritySchema.parse(value);owners.set(owner.symbol.id,owner);}
  else if(value.kind==='GoBindingShardAuthority')shards.set(value.digest,value);
  else if(value.kind==='GoEffectRecordAuthority'){const ref=goEffectReferenceSchema.parse(value.ref);const record=ref.authority==='dependency-effects'?goFunctionEffectV3Schema.parse(value.record):ref.domain==='repository'?goRepositoryEffectsProjectionSchema.shape.functions.element.parse(value.record):goRepositoryEffectsProjectionSchema.shape.dependencyExtensions.element.parse(value.record);effects.set(goEffectReferenceKey(ref),{ref,record});}
  else if(value.kind==='GoEffectPackageAuthority'){const pkg=value.domain==='repository'?goRepositoryEffectsProjectionSchema.shape.repositoryPackages.element.parse(value.package):goDependencyPackageSchema.parse(value.package);if(!value.archive)fail('package archive identity unavailable');const archive=archiveSchema.parse(value.archive);if(archive.importPath!==pkg.importPath)fail('archive package mismatch');packages.set(JSON.stringify([value.domain,pkg.importPath]),{...value,package:pkg,archive});}
  else {const ref=goEffectReferenceSchema.parse(value.ref);if(ref.function!==value.target)fail('root identity');roots.set(value.target,ref);}
 }
 for(const unit of members.values())if(!headers.has(unit.source))fail('missing native source header');
 for(const h of headers.values()){
  const header=h.header as {nativeHeader:Record<string,unknown>;counts:Record<string,number>},n=header.nativeHeader;
  if(Object.values(header.counts).reduce((a,b)=>a+b,0)!==h.nativeUnitCount)fail('native authority count');
  const delivered=[...members.values()].filter(unit=>unit.source===h.source),kindCounts={owners:'GoCompilerOwnerAuthority',shards:'GoBindingShardAuthority',effects:'GoEffectRecordAuthority',packages:'GoEffectPackageAuthority',rootRefs:'GoEffectRootAuthority'};for(const [name,kind] of Object.entries(kindCounts))if(delivered.filter(unit=>unit.value.kind===kind).length>(header.counts[name]??-1))fail('delivered units exceed native count');
  if(n.compiler!==facts.compiler||n.target!==facts.dependencyInventory.target||h.source!=='dependency-effects'&&!same(n.sourceCoordinates,facts.sourceCoordinates))fail('native header build coordinates');
  if(h.source==='compiler'){if(n.kind!=='GoCompilerSourceFacts'||n.version!==4||n.causalCompleteness!==false||!same(n.gaps,facts.gaps)||n.executionModes!==facts.executionModes)fail('compiler acquisition header');}
  else if(h.source==='dependency-effects'){
   const e=n.effects as Record<string,unknown>,a=n.archiveHeader as Record<string,unknown>;
   if(n.kind!=='GoDependencyInventory'||n.version!==1||n.buildDigest!==facts.dependencyInventory.buildDigest||n.buildIdentityScope!=='complete-original-source-build-v2'||!same(n.build,facts.dependencyInventory.build)||!e||e.version!==3||e.policy!==facts.dependencyInventory.effects?.policy||e.policyDigest!==facts.dependencyInventory.effects?.policyDigest||e.compilerFactsDigest!==facts.inventoryDigest||!same(e.sourceCoordinates,facts.sourceCoordinates)||!a||a.kind!=='GoSelectedPackageArchives'||a.version!==1||a.complete!==true||!Array.isArray(a.unresolvedInputs)||a.unresolvedInputs.length)fail('dependency acquisition header');
  }else if(n.kind!=='GoRepositoryEffects'||n.version!==1||n.compilerFactsDigest!==facts.inventoryDigest||n.dependencyInventoryDigest!==facts.dependencyInventory.inventoryDigest||n.buildDigest!==facts.dependencyInventory.buildDigest||n.policyDigest!==facts.repositoryEffects.policyDigest||n.adapterDigest!==facts.repositoryEffects.adapterDigest||!same(n.limits,facts.repositoryEffects.limits)||!Array.isArray(n.unknowns))fail('repository acquisition header');
 }
 const needed=(unit:CompilerEvidenceUnit,wanted:readonly string[])=>{for(const id of wanted)if(!members.has(id)||id!==unit.unitKey&&!unit.requires.includes(id))fail('semantic prerequisite omitted');};
 for(const unit of members.values()){
  const value=unit.value as unknown as GoWriterAuthorityValue;
  if(value.kind==='GoCompilerOwnerAuthority'){
   const index=facts.callBindingShards.index.owners.find(row=>row.owner===value.symbol.id);
   needed(unit,(index?.shards??[]).map(row=>shardKey(String(value.symbol.id),row.digest)));

  }else if(value.kind==='GoBindingShardAuthority')needed(unit,[ownerKey(value.owner)]);
  else if(value.kind==='GoEffectRecordAuthority'){
   const ref=goEffectReferenceSchema.parse(value.ref),entry=effects.get(goEffectReferenceKey(ref))!,r=entry.record as {package:string;calls:unknown[];inputWrites:{writes:{via?:unknown}[]};resultAliases:{aliases:{via?:unknown}[]}};
   const refs=[...r.calls,...r.inputWrites.writes.flatMap(w=>w.via?[w.via]:[]),...r.resultAliases.aliases.flatMap(a=>a.via?[a.via]:[])].map(raw=>ref.authority==='dependency-effects'?{domain:'dependency' as const,authority:'dependency-effects' as const,function:typeof raw==='string'?raw:(raw as {function:string}).function}:goEffectReferenceSchema.parse(Object.fromEntries(Object.entries(raw as object).filter(([k])=>['domain','authority','function'].includes(k)))));
   needed(unit,[packageKey(ref.domain,r.package),...(ref.domain==='repository'?[ownerKey(ref.function)]:[]),...refs.map(effectKey)]);
  }else if(value.kind==='GoEffectRootAuthority')needed(unit,[effectKey(goEffectReferenceSchema.parse(value.ref))]);
 }
 const union=<T>(old:readonly T[],next:readonly T[],id:(row:T)=>string):T[]=>{const map=new Map(old.map(row=>[id(row),row]));for(const row of next){const prior=map.get(id(row));if(prior&&!same(prior,row))fail('baseline immutable record changed');map.set(id(row),row);}return [...map].sort(([a],[b])=>order(a,b)).map(([,row])=>row);};
 const deps=structuredClone(facts.dependencyInventory),repo=structuredClone(facts.repositoryEffects);
 if(deps.effects?.version!==3)fail('effect capability');
 const depPackages=[...packages.values()].filter(row=>row.domain==='dependency').map(row=>goDependencyPackageSchema.parse(row.package));
 deps.effects.functions=union(deps.effects.functions,[...effects.values()].filter(row=>row.ref.authority==='dependency-effects').map(row=>goFunctionEffectV3Schema.parse(row.record)),row=>row.id);
 deps.packages=union(deps.packages,depPackages,row=>row.importPath);
 const depEffectPackages=new Set(deps.effects.functions.map(row=>row.package));
 deps.effects.packages=union(deps.effects.packages,depPackages.filter(row=>depEffectPackages.has(row.importPath)),row=>row.importPath);
 repo.functions=union(repo.functions,[...effects.values()].filter(row=>row.ref.domain==='repository').map(row=>goRepositoryEffectsProjectionSchema.shape.functions.element.parse(row.record)),row=>row.id);
 repo.dependencyExtensions=union(repo.dependencyExtensions,[...effects.values()].filter(row=>row.ref.authority==='repository-effects'&&row.ref.domain==='dependency').map(row=>goRepositoryEffectsProjectionSchema.shape.dependencyExtensions.element.parse(row.record)),row=>row.id);
 repo.repositoryPackages=union(repo.repositoryPackages,[...packages.values()].filter(row=>row.domain==='repository').map(row=>goRepositoryEffectsProjectionSchema.shape.repositoryPackages.element.parse(row.package)),row=>row.importPath);
 repo.rootRefs=union(repo.rootRefs,[...roots.values()],row=>row.function).sort((a,b)=>order(a.function,b.function)||order(goEffectReferenceKey(a),goEffectReferenceKey(b)));
 deps.repositoryPackages=[...new Set([...deps.repositoryPackages,...repo.repositoryPackages.map(row=>row.importPath)])].sort(order);
 const symbols=union(facts.symbols,[...owners.values()].map(owner=>owner.symbol),row=>row.id);
 verifyGoDependencyEffectRecords(deps,facts.inventoryDigest);
 verifyGoRepositoryAuthorityRecords(repo,{...facts,symbols,dependencyInventory:deps});
 const sourceCache=new Map<string,{content:Buffer;starts:number[];formal:ReturnType<typeof goSourceFormalVerifier>}>();
 const source=(path:string)=>{let saved=sourceCache.get(path);if(!saved){const content=input.source(path);if(!content||sha(content)!==facts.sourceDigests[path])fail('source file digest');const starts=[0];for(let i=0;i<content.length;i++)if(content[i]===10)starts.push(i+1);saved={content,starts,formal:goSourceFormalVerifier(content,path)};sourceCache.set(path,saved);}return saved;};
 const point=(path:string,line:number,column:number)=>{const file=source(path),start=file.starts[line-1];if(start===undefined||column<1)fail('physical source line');const offset=start+column-1;if(offset>=file.content.length||offset>=(file.starts[line]??file.content.length)||(file.content[offset]!&0xc0)===0x80)fail('physical source column');return offset;};
 const variables=new Set(facts.directState.variables.map(row=>row.id));
 for(const owner of owners.values()){
  const symbol=owner.symbol,file=source(symbol.path);if(owner.fileDigest!==facts.sourceDigests[symbol.path]||symbol.endLine<symbol.startLine||symbol.endLine>file.starts.length||!symbol.sourceKind&&!symbol.entryId)fail('source owner identity');
  if(!symbol.sourceKind&&!file.formal.ownerExtent(symbol.id,symbol.startLine,symbol.endLine,symbol.entryId!))fail('owner entry identity');
  const index=facts.callBindingShards.index.owners.find(row=>row.owner===symbol.id);if(index&&(index.path!==symbol.path||index.sourceDigest!==owner.fileDigest||index.startLine!==symbol.startLine||index.endLine!==symbol.endLine||index.directSites!==owner.calls.filter(call=>call.kind==='direct').length))fail('owner differs from compiler shard index');
  for(const row of [...owner.calls,...owner.directAccesses,...owner.directAliases,...owner.directGaps]){if(row.owner!==symbol.id||row.path!==symbol.path||row.line<symbol.startLine||row.line>symbol.endLine)fail('record escapes source owner');point(row.path,row.line,row.column);}
  for(const call of owner.calls)if(call.kind!=='dynamic-function'&&!call.target)fail('call target unavailable');
  for(const access of owner.directAccesses)if(!variables.has(access.variable))fail('state access lacks declared variable');
  for(const alias of owner.directAliases){const from=owner.directAccesses.filter(a=>a.variable===alias.from).map(a=>a.mode),to=owner.directAccesses.filter(a=>a.variable===alias.to).map(a=>a.mode);if(alias.from===alias.to||!variables.has(alias.from)||!variables.has(alias.to)||!from.some(mode=>['write','read-write','reachable-write'].includes(mode))||!to.some(mode=>['read','read-write','reachable-write','address'].includes(mode)))fail('state alias lacks source assignment');}
 }
 for(const effect of repo.functions){if(!effect.path||effect.startOffset===undefined||effect.endOffset===undefined)continue;const file=source(effect.path);if(sha(file.content.subarray(effect.startOffset,effect.endOffset))!==effect.bodyDigest)fail('effect declaration digest');const lineAt=(offset:number)=>{let line=0;while(line+1<file.starts.length&&file.starts[line+1]!<=offset)line++;return line+1;};if(lineAt(effect.startOffset)!==effect.startLine||lineAt(effect.endOffset-1)!==effect.endLine)fail('effect physical declaration lines');for(const witness of [...effect.inputWrites.writes.map(w=>w.witness),...effect.resultAliases.aliases.map(a=>a.witness)])if(lineAt(witness.startOffset)!==witness.startLine||lineAt(witness.endOffset-1)!==witness.endLine)fail('effect witness physical lines');}
 const shardUnion=union(facts.callBindingShards.loaded,[...shards.values()].map(({digest,json})=>({digest,json})),row=>row.digest),checked=verifyGoAuthorityBindingShards(facts,shardUnion);
 const baselineOwners=new Set(facts.symbols.map(row=>row.id));
 for(const owner of owners.values())if(baselineOwners.has(owner.symbol.id)){const id=owner.symbol.id;if(!same(owner.calls,facts.calls.filter(row=>row.owner===id))||!same(owner.directAccesses,facts.directState.accesses.filter(row=>row.owner===id))||!same(owner.directAliases,(facts.directState.aliases??[]).filter(row=>row.owner===id))||!same(owner.directGaps,facts.directState.gaps.filter(row=>row.owner===id)))fail('baseline owner changed');}
 const calls=[...facts.calls,...[...owners.values()].filter(owner=>!baselineOwners.has(owner.symbol.id)).flatMap(owner=>owner.calls)];
 // This private view supplies lookup context only. It is never serialized or
 // accepted as a replacement selected projection or a completeness certificate.
 const lookup={...facts,symbols,calls,dependencyInventory:deps,repositoryEffects:repo,callBindingShards:{...facts.callBindingShards,loaded:shardUnion,unread:facts.callBindingShards.unread.filter(row=>!shardUnion.some(shard=>shard.digest===row.digest))}} as GoCompilerSemanticFacts;
 verifyGoBindingSiteRecords(lookup,checked.sites);
 verifyGoReceiverAdjustmentPhysicalSources(lookup,checked.sites,path=>{const file=source(path);return {...file,bytes:file.content.length};});
 for(const site of checked.sites){const file=source(site.path);for(const range of [site,...site.actuals])for(const [offset,line,column] of [[range.startOffset,range.line,range.column],[range.endOffset,range.endLine,range.endColumn]])if(offset!>file.content.length||file.starts[line!-1]===undefined||file.starts[line!-1]!+column!-1!==offset||file.starts[line!]!==undefined&&offset!>=file.starts[line!]!)fail('typed site physical range');const owner=symbols.find(row=>row.id===site.owner)??checked.owners.get(site.owner)!;for(const input of goBindingActualInputs(site))if(input.root.kind==='formal'||input.root.kind==='local'){const offset=Number(input.root.id.slice(input.root.id.lastIndexOf(':')+1));if(input.root.kind==='formal'?!file.formal(site.owner,owner.startLine,owner.endLine,input.root.formalKind,input.root.index,offset):!Number.isSafeInteger(offset)||offset<file.starts[owner.startLine-1]!||offset>=(file.starts[owner.endLine]??file.content.length))fail('typed lexical declaration');}}
 for(const site of checked.sites)if(isGoResultSite(site)){
  const file=source(site.path),chains=[...site.resultUse.writes.map(write=>write.viaLocals),...goBindingActualInputs(site).flatMap(input=>input.resultOrigins.map(origin=>origin.viaLocals))];
  for(const chain of chains)for(const local of chain)if(!/^[\p{L}_][\p{L}\p{Nd}_]*$/u.test(file.content.subarray(local.definition.startOffset,local.definition.endOffset).toString('utf8')))fail('result declaration is not an identifier');
  const ranges=[...site.resultUse.writes.flatMap(write=>[write.witness,...write.viaLocals.flatMap(local=>[local.definition,local.initializer])]),...goBindingActualInputs(site).flatMap(input=>input.resultOrigins.flatMap(origin=>origin.viaLocals.flatMap(local=>[local.definition,local.initializer])))];
  for(const range of ranges)for(const [offset,line,column] of [[range.startOffset,range.startLine,range.startColumn],[range.endOffset,range.endLine,range.endColumn]])if(offset!>file.content.length||file.starts[line!-1]===undefined||file.starts[line!-1]!+column!-1!==offset||file.starts[line!]!==undefined&&offset!>=file.starts[line!]!)fail('result-use physical source range');
 }
 const baselineEvidenceDigest=assuranceDigest(input.baselineEvidence),baselineCompilerProjectionDigest=assuranceDigest(compilerEvidenceAuthorityPayload(input.baselineEvidence)),verifiedObjectDigests=Object.freeze([...objects].sort()),verifiedUnitKeys=Object.freeze([...members.keys()].sort());
 const result:AdmittedGoWriterAuthority=Object.freeze({kind:'AdmittedGoWriterAuthority',baselineEvidenceDigest,baselineCompilerProjectionDigest,cacheIdentity:assuranceDigest([baselineEvidenceDigest,baselineCompilerProjectionDigest,verifiedObjectDigests]),verifiedObjectDigests,verifiedUnitKeys,ownerCount:owners.size,siteCount:checked.sites.length,effectCount:effects.size,complete:false});
 const candidateOnlyOwners=[...owners.keys()].filter(id=>!baselineOwners.has(id)).sort(order),unresolvedProviders=[...owners.values()].filter(owner=>!baselineOwners.has(owner.symbol.id)).flatMap(owner=>owner.calls.filter(call=>call.kind!=='builtin'&&(!call.target||!roots.has(call.target))).map(call=>({owner:call.owner,target:call.target??'',path:call.path,line:call.line,column:call.column})));
 const registry=goEffectRegistry(deps,repo);
 // Preserve same-owner producer chains across already loaded and newly
 // delivered sites, without treating a baseline D fallback as a new provider.
 const siteKey=(site:{owner:string;path:string;target:string;startOffset:number;endOffset:number})=>canonicalAssuranceJson([site.owner,site.path,site.target,site.startOffset,site.endOffset]);
 const baselineSites=new Set(getGoCallBindings(facts).sites.map(siteKey));
 const addedOwners=new Set(checked.sites.filter(site=>!baselineSites.has(siteKey(site))).map(site=>site.owner));
 const relationSites=checked.sites.filter(site=>addedOwners.has(site.owner));
 const baselineRegistry=goCompilerEffectRegistry(facts)!;
 const resultRelations=deriveGoAdmittedResultRelations(facts,{sites:relationSites,registry,
  provider:site=>{if(baselineSites.has(siteKey(site)))return baselineRegistry.target(site.target);const ref=roots.get(site.target);return ref?registry.get(ref):undefined;}});

 admitted.set(result,{owners:[...owners.values()],sites:checked.sites,registry,roots,resultRelations,dependencyPackages:union(deps.packages,deps.effects.packages,row=>row.importPath),repositoryPackages:repo.repositoryPackages,candidateOnlyOwners,unresolvedProviders,headers:[...headers.values()]});return result;
}
export function getAdmittedGoWriterAuthority(sidecar:AdmittedGoWriterAuthority,baselineCompilerProjectionDigest:string){
 const state=admitted.get(sidecar);if(!state||sidecar.baselineCompilerProjectionDigest!==baselineCompilerProjectionDigest)fail('unadmitted handle or different baseline');
 return {...structuredClone(state.resultRelations),dependencyPackages:structuredClone(state.dependencyPackages),repositoryPackages:structuredClone(state.repositoryPackages),rootRefs:structuredClone([...state.roots.values()]),owners:structuredClone(state.owners),sites:structuredClone(state.sites),headers:structuredClone(state.headers),candidateOnlyOwners:[...state.candidateOnlyOwners],unresolvedProviders:structuredClone(state.unresolvedProviders),
  effect:(ref:GoEffectReference)=>{const value=state.registry.get(ref);return value?structuredClone(value):undefined;},
  provider:(owner:string,target:string)=>{if(!state.owners.some(row=>row.symbol.id===owner&&row.calls.some(call=>call.kind==='direct'&&call.target===target)))return undefined;const ref=state.roots.get(target);if(!ref)return undefined;const value=state.registry.get(ref);return value?structuredClone(value):undefined;}};
}
