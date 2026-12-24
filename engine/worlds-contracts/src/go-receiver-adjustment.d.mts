export interface GoReceiverAdjustment {
 kind:'GoReceiverAdjustment';version:1;actualIndex:0;actualTypeKey:string;projectedTypeKey:string;receiverTypeKey:string;
 passing:'value'|'implicit-address'|'implicit-deref';mayPanic:boolean;
 steps:({kind:'deref';fromTypeKey:string;toTypeKey:string}|{kind:'field';fromTypeKey:string;toTypeKey:string;index:number;name:string;embedded:true;declaration:{package:string;path:string;fileDigest:string;source:{startOffset:number;endOffset:number;startLine:number;endLine:number;startColumn:number;endColumn:number}}})[];
}
export function validateGoReceiverAdjustment(value:unknown,context?:{types?:readonly {id:string;type:unknown}[];actualTypeKey?:string;receiverTypeKey?:string}):GoReceiverAdjustment;
