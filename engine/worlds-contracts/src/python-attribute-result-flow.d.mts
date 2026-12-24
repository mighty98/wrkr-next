export interface PythonAttributeResultFlow {
 kind:'PythonAttributeResultFlow';version:1;entrypointDigest:string;runId:string;
 interpreter:{implementation:string;version:number[]};status:'observed'|'unsupported';reason:string;
 authority:'repository-influenced-selected-execution';valueIdentity:'unproven';fieldState:'unproven';transitiveEffects:'unproven';
 codes:Array<{codeId:string;source:{path:string;fileDigest:string};codeDigest:string;firstLine:number;lines:Array<[number,number,number|null]>;bytes:string}>;
 edges:Array<{source:{path:string;fileDigest:string};codeDigest:string;codeId:string;span:[number,number,number,number];callOffset:number;consumerOffset:number;successorOffset:number;callOpcode:'CALL_FUNCTION';consumerOpcode:'MAP_ADD';phase:'consumer-completed';occurrenceId:string}>;unknowns:string[];
}
export function validatePythonAttributeResultFlow(value:unknown,entrypointDigest:string):PythonAttributeResultFlow;
