export type GoCallableParameterIdentity = {kind:'parameter';package:string;owner:string;scope:'function'|'receiver';index:number;constraint:string} | {kind:'parameter';package:string;file:string;line:number;column:number;constraint:string};
export interface GoInstantiationAuthority {compiler:string;target:string;buildDigest:string;sourceInventoryDigest:string;sourceDigests:Record<string,string>}
export interface GoCallableInstanceDescriptor {origin:string;bindings:Array<{parameter:string;argument:string}>;functionTypeArguments:string[];receiverTypeArguments:string[];signature:{receiver:string|null;parameters:string[];results:string[];variadic:boolean};symbolic:boolean}
export interface GoCallInstantiationMembership {owner:string;path:string;fileDigest:string;startOffset:number;endOffset:number;designatorStartOffset:number;designatorEndOffset:number;instance:string;dispatchKind:'function'|'method-value'|'method-expression';selectionIndex:number[];receiverIndirect:boolean}
export interface GoCallInstantiationIndex {kind:'GoCallInstantiationIndex';version:1;compiler:string;target:string;types:Array<{id:string;type:Record<string,unknown>}>;instances:Array<{id:string;instance:GoCallableInstanceDescriptor}>;memberships:GoCallInstantiationMembership[];omittedCalls:number}
export function validateGoCallInstantiationIndex(value:unknown,authority:GoInstantiationAuthority):GoCallInstantiationIndex;
export function goCallInstantiationMembershipKey(m:Pick<GoCallInstantiationMembership,'owner'|'path'|'startOffset'|'endOffset'>):string;
export function goCallableInstanceKey(instance:{id:string;instance:GoCallableInstanceDescriptor},authority:GoInstantiationAuthority,declaration:{domain:'repository'|'dependency';authority:string;function:string}):string;
export function goCallableDeclarationAuthority(ref:{domain:'repository'|'dependency';authority:'repository-effects'|'dependency-effects';function:string},record:{id:string;[key:string]:unknown}):string;
export function projectGoCallInstantiationIndex(value:GoCallInstantiationIndex,sourceDigests:Record<string,string>,owners:Iterable<string>,extraInstanceIds?:string[],extraTypeIds?:string[]):GoCallInstantiationIndex;

export interface GoNativeInstanceContext {callerNonGeneric:true;calleeNonGeneric:boolean;calleeInstanceId:string|null;}
export function validateGoNativeInstanceContext(value:unknown,call:{owner:string;path:string;target:string|null;startOffset:number;endOffset:number},index:GoCallInstantiationIndex):GoNativeInstanceContext;

export function goCallableRequiresInstantiation(instance:GoCallableInstanceDescriptor):boolean;
