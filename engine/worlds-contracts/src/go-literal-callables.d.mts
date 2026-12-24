import type {GoSliceValues} from './go-slice-values.mjs';
import type {GoCallableReturns} from './go-callable-return.mjs';
import type {GoClosureCaptures} from './go-closure-captures.mjs';
import type {GoInstantiatedEffects,GoInstantiatedEffectsContext} from './go-instantiated-effects.mjs';
export interface GoLiteralCallableRecord {
 literalId:string;parentInstanceId:string;parentInstanceDigest:string;literalDigest:string;
 package:string;packageSourceDigest:string;path:string;fileDigest:string;
 literal:{startOffset:number;endOffset:number;digest:string};body:{startOffset:number;endOffset:number;digest:string};
 signatureTypeKey:string;signatureTypeKeys:{receiver:null;parameters:string[];results:string[];variadic:boolean};
 captureDigest:string;captures:GoClosureCaptures;
 evaluation:{evaluationVersion:5;controlFlow:unknown;storageAssignments:unknown;callableReturns?:GoCallableReturns;sliceValues?:GoSliceValues;parameterTypes:string[];resultTypes:string[];signatureTypeKeys:GoLiteralCallableRecord['signatureTypeKeys'];roots:unknown[];nodes:Array<Record<string,unknown>>;syntaxCoverage:'complete'|'partial';unknowns:string[]};
}
export interface GoLiteralCallables {kind:'GoLiteralCallables';version:1;buildDigest:string;sourceInventoryDigest:string;records:GoLiteralCallableRecord[];omitted:string[];unknowns:string[]}
export type GoLiteralCallablesContext=GoInstantiatedEffectsContext&{instantiatedEffects:GoInstantiatedEffects;declarationIdentities?:import('./go-declaration-identities.mjs').GoDeclarationIdentities|undefined;evaluationProvenance?:{expressions:Array<any>}|undefined};
export function goLiteralCallableId(record:Pick<GoLiteralCallableRecord,'parentInstanceId'|'package'|'packageSourceDigest'|'path'|'fileDigest'|'literal'|'body'|'signatureTypeKey'|'signatureTypeKeys'|'captureDigest'>):string;
export function normalizeGoLiteralCallables(raw:unknown,context:GoLiteralCallablesContext):GoLiteralCallables;
export function validateGoLiteralCallables(value:unknown,context:GoLiteralCallablesContext):GoLiteralCallables;

/** Declaration identities only, never specialized effect authority. */
export function goLiteralCallableIdentityParents(context:GoLiteralCallablesContext):ReadonlyMap<string,{instanceId:string;instanceDigest:string;ref:{function:string}}> ;
