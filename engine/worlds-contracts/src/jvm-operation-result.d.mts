export type JvmOperationResult = {status:'returned';value:null|boolean|number|string|{class:string}}|{status:'threw';step:string;class:string;messageDigest:string;messageDigestScope:'utf8-first-32768-utf16-code-units'};
export function validateJvmOperationResult(value:unknown,options?:{stepIds?:readonly string[]}):JvmOperationResult;
