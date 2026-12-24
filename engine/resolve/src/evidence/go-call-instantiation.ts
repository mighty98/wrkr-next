import {assuranceDigest} from "@thewrkr/worlds";
import {validateGoCallInstantiationIndex,goCallInstantiationMembershipKey,goCallableInstanceKey,goCallableDeclarationAuthority,type GoInstantiationAuthority,type GoCallInstantiationIndex} from "@thewrkr/worlds/go-call-instantiation";
import type {GoCompilerSemanticFacts,GoBindingSite} from "./go-compiler-calls.js";
import {goEffectRegistry,type GoEffectReference} from "./go-repository-effects.js";

/** Instance identities accompany compiler facts, but never specialize a
 * declaration's body or effects. A body overlay must independently name the
 * exact callable key and source-bound declaration authority. */
export function goCompilerInstantiationRegistry(facts:GoCompilerSemanticFacts){
 const value=facts.callInstantiationIndex;if(value===undefined)return undefined;
 const dependencies=facts.dependencyInventory;
 // An instance table without the exact original build is useful discovery
 // metadata, but it cannot authorize a specialized callable or its effects.
 // Keep that boundary explicit: callers receive no instance registry and must
 // retain the unresolved causal frontier instead of failing the whole proof or
 // manufacturing a build identity from a later evidence image.
 if(!dependencies||!dependencies.buildDigest||dependencies.buildIdentityScope!=="complete-original-source-build-v2")return undefined;
 const authority:GoInstantiationAuthority={compiler:facts.compiler,target:dependencies.target,buildDigest:dependencies.buildDigest,sourceInventoryDigest:assuranceDigest(Object.entries(facts.sourceDigests).sort(([a],[b])=>a<b?-1:a>b?1:0)),sourceDigests:facts.sourceDigests};
 const index=validateGoCallInstantiationIndex(value,authority),instances=new Map(index.instances.map(entry=>[entry.id,entry])),members=new Map(index.memberships.map(member=>[goCallInstantiationMembershipKey(member),member]));
 let declarations:ReturnType<typeof goEffectRegistry>|undefined;
 const binding=(site:Pick<GoBindingSite,"owner"|"path"|"startOffset"|"endOffset"|"target"|"selection">)=>{
  const member=members.get(goCallInstantiationMembershipKey(site));if(!member)return undefined;
  const entry=instances.get(member.instance)!;
  if(site.target!==entry.instance.origin||member.dispatchKind!==(site.selection?.kind??"function")||member.receiverIndirect!==(site.selection?.indirect??false)||assuranceDigest(member.selectionIndex)!==assuranceDigest(site.selection?.index??[]))throw Error("Go instance selection differs from its typed call binding.");
  const pack="variadicPack" in site?site.variadicPack as {formal:{index:number};sliceTypeKey?:string;elementTypeKey?:string}|undefined:undefined;
  if(pack&&(pack.sliceTypeKey!==undefined||pack.elementTypeKey!==undefined)){const slice=index.types.find(type=>type.id===pack.sliceTypeKey)?.type;if(!pack.sliceTypeKey||!pack.elementTypeKey||entry.instance.signature.parameters[pack.formal.index]!==pack.sliceTypeKey||slice?.kind!=="slice"||slice.element!==pack.elementTypeKey)throw Error("Go variadic instance type keys differ from its exact formal.");}
  return member;
 };
 return {index,authority,binding,member:(site:Parameters<typeof goCallInstantiationMembershipKey>[0])=>members.get(goCallInstantiationMembershipKey(site)),instance:(id:string)=>instances.get(id),callable:(site:Parameters<typeof binding>[0],declaration:GoEffectReference)=>{
  const membership=binding(site);if(!membership)return undefined;
  const entry=instances.get(membership.instance)!,record=(declarations??=goEffectRegistry(dependencies,"repositoryEffects" in facts?facts.repositoryEffects:undefined)).get(declaration)?.effect;
  if(!record)throw Error("Go instance lacks its exact admitted declaration record.");
  if(declaration.function!==entry.instance.origin)throw Error("Go instance belongs to another declaration.");
  return {declaration,instanceDigest:goCallableInstanceKey(entry,authority,{domain:declaration.domain,authority:goCallableDeclarationAuthority(declaration,record),function:declaration.function}),membership,descriptor:entry.instance};
 }};
}
export type GoCompilerInstantiationRegistry=NonNullable<ReturnType<typeof goCompilerInstantiationRegistry>>;
export type {GoCallInstantiationIndex};
