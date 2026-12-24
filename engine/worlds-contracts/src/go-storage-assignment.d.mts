export interface GoStorageAssignmentRange {startOffset:number;endOffset:number;startLine:number;endLine:number;startColumn:number;endColumn:number}
export interface GoStorageAssignments {version:1;writes:Array<{source:GoStorageAssignmentRange;lhs:GoStorageAssignmentRange;rhs:GoStorageAssignmentRange;addressNode:number;valueNode:number;targetTypeKey:string;valueTypeKey:string;conversion:'identity'|'nil';guard:number;phase:'after-operands'}>}
export function validateGoStorageAssignments(value:unknown,summary:unknown,types:readonly {id:string;type:unknown}[]):GoStorageAssignments;
