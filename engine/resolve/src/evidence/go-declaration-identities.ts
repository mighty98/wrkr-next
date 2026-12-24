import {markAnalysisPreparationFailure} from '../service/analysis-work-failure.js';
const sourceFailure=(phase:string):never=>{try{return fail();}catch(error){markAnalysisPreparationFailure(error,phase);throw error;}};
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {goEffectReferenceSchema,goRepositoryEffectsProjectionSchema} from './go-repository-effects.js';
import type {GoDependencyProjection} from './go-dependency-inventory.js';
import {goSourceFormalVerifier} from './go-source-formals.js';
import type {verifyGoEvaluationSources} from './go-evaluation-provenance.js';
const digest=z.string().regex(/^sha256:[a-f0-9]{64}$/u),text=z.string().min(1);
const shape=goRepositoryEffectsProjectionSchema.shape;
/** Original records are retained only to reproduce their declaration digest.
 * Calls, writes, aliases and status in these rows grant no effect authority. */
export const goDeclarationIdentitiesSchema=z.object({kind:z.literal('GoDeclarationIdentities'),version:z.literal(1),scope:z.literal('typed-declaration-identities-only'),compiler:text,target:text,compilerFactsDigest:digest,dependencyInventoryDigest:digest,buildDigest:digest,policyDigest:digest,adapterDigest:digest,repositoryPackages:shape.repositoryPackages,records:z.array(z.object({ref:goEffectReferenceSchema.extend({authority:z.literal('repository-effects')}),record:z.union([shape.functions.element,shape.dependencyExtensions.element])}).strict()).max(512),omitted:z.array(goEffectReferenceSchema.extend({authority:z.literal('repository-effects')})).max(4096)}).strict();
export type GoDeclarationIdentities=z.infer<typeof goDeclarationIdentitiesSchema>;
type Context={repositoryEffects?:{adapterDigest:string}|undefined;compiler:string;inventoryDigest:string;sourceDigests:Record<string,string>;dependencyInventory:GoDependencyProjection;symbols:readonly {id:string;path:string;name:string;startLine:number;endLine:number}[]};
const fail=():never=>{throw Error('Go declaration identity differs from its original compiler-selected source.');};
const hash=(bytes:Buffer|string)=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
export function verifyGoDeclarationIdentities(value:GoDeclarationIdentities,context:Context):void{
 const d=context.dependencyInventory;if(Buffer.byteLength(JSON.stringify(value))>1048576||d.buildIdentityScope!=='complete-original-source-build-v2'||value.compiler!==context.compiler||value.target!==d.target||value.compilerFactsDigest!==context.inventoryDigest||value.dependencyInventoryDigest!==d.inventoryDigest||value.buildDigest!==d.buildDigest||d.effects?.version!==3||value.policyDigest!==d.effects.policyDigest||value.adapterDigest!==context.repositoryEffects?.adapterDigest)fail();
 const packages=new Map(),external=new Map([...d.packages,...d.effects!.packages].map(p=>[p.importPath,p])),symbols=new Map(context.symbols.map(s=>[s.id,s]));
 for(const p of value.repositoryPackages){if(packages.has(p.importPath)||!d.repositoryPackages.includes(p.importPath)||external.has(p.importPath))fail();let previous='';for(const f of p.files){if(f.path<=previous||context.sourceDigests[f.path]!==f.digest||(f.path.includes('/')?f.path.slice(0,f.path.lastIndexOf('/')):'.')!==p.directory)fail();previous=f.path;}if(p.sourceDigest!==hash(p.files.map(f=>`go\0${f.path}\0${f.digest}\n`).join('')))fail();packages.set(p.importPath,p);}
 const seen=new Set<string>();for(const {ref,record:r}of value.records){const key=JSON.stringify([ref.domain,ref.authority,ref.function]);if(seen.has(key)||ref.authority!=='repository-effects'||ref.domain!==r.domain||ref.function!==r.id||!r.id.startsWith(r.package+'#'))fail();seen.add(key);const p=(r.domain==='repository'?packages:external).get(r.package);if(!p||p.sourceDigest!==r.packageSourceDigest||!r.path||!r.fileDigest||!r.bodyDigest||r.startOffset===undefined||r.endOffset===undefined||r.endOffset<=r.startOffset||!p.files.some((f:{path:string;digest:string})=>f.path===r.path&&f.digest===r.fileDigest))fail();
  if(r.domain==='repository'){const s=symbols.get(r.id);if(!s||!r.symbol||['id','path','name','startLine','endLine'].some(k=>s[k as keyof typeof s]!==r.symbol![k as keyof typeof r.symbol]))fail();}
 }
 const omitted=new Set<string>();for(const r of value.omitted){const key=JSON.stringify([r.domain,r.authority,r.function]);if(r.authority!=='repository-effects'||seen.has(key)||omitted.has(key))fail();omitted.add(key);}
}
export function verifyGoDeclarationIdentitySources(value:GoDeclarationIdentities,context:Pick<Parameters<typeof verifyGoEvaluationSources>[1],'source'|'sourceDigest'|'sourceForDependency'>):void{
 for(const {record:r}of value.records){if(!r.path||!r.fileDigest||!r.bodyDigest||r.startOffset===undefined||r.endOffset===undefined)sourceFailure('declaration-source-metadata');const path=r.path!,source=context.sourceDigest(path)===r.fileDigest?context.source(path):context.sourceForDependency?.(r.package,path,r.fileDigest!);if(!source)sourceFailure('declaration-source-unavailable');if(hash(source!.content)!==r.fileDigest)sourceFailure('declaration-source-digest');if(r.endOffset!>source!.bytes)sourceFailure('declaration-source-extent');const declaration=goSourceFormalVerifier(source!.content,path).declaration(r.id,r.startOffset!,r.endOffset!);if(!declaration||declaration.receiver!==r.receiver||declaration.parameterCount!==r.parameterCount||declaration.resultCount!==r.resultCount||declaration.startLine!==r.startLine||declaration.endLine!==r.endLine)sourceFailure('declaration-source-header');if(hash(source!.content.subarray(r.startOffset!,r.endOffset!))!==r.bodyDigest)sourceFailure('declaration-source-body');
 }
}
