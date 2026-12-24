export interface GoCallableReturnRange {startOffset:number;endOffset:number;startLine:number;endLine:number;startColumn:number;endColumn:number}
export interface GoCallableReturnNamed {typeKey:string;package:string;packageSourceDigest:string;path:string;fileDigest:string;source:GoCallableReturnRange}
export interface GoCallableReturnSlot {source:GoCallableReturnRange;resultIndex:number;valueNode:number;valueTypeKey:string;resultTypeKey:string;signatureTypeKey:string;assignment:'identity'|'assignable';named?:GoCallableReturnNamed}
export interface GoCallableReturns {version:1;slots:GoCallableReturnSlot[]}
export function validateGoCallableReturns(value:unknown,summary:unknown,types:readonly unknown[],inventory?:unknown,repositoryContext?:unknown):GoCallableReturns;
