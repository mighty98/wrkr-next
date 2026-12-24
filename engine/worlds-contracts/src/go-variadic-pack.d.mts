export interface GoVariadicPackShape<T> {kind:'GoVariadicPack';version:1;formal:{kind:'argument';index:number};sliceType:string;elementType:string;sliceTypeKey?:string|undefined;elementTypeKey?:string|undefined;allocation:'fresh'|'nil';length:number;elements:Array<Omit<T,'formal'>&{conversion:'identity'|'assignable'}>}
export function validateGoVariadicPack(site:unknown):unknown;
export function goBindingActualInputs<T extends {formal:{kind:string;index?:number};actualIndex:number}>(site:{inputs:readonly T[];variadicPack?:GoVariadicPackShape<T>|undefined}):readonly T[];
export function goBindingFormalInputs<T extends {formal:{kind:string;index?:number};actualIndex:number}>(site:{inputs:readonly T[];variadicPack?:GoVariadicPackShape<T>|undefined},formal:{kind:string;index?:number}):readonly T[];
export function isGoVariadicElement(site:{inputs:readonly unknown[];variadicPack?:unknown},input:{actualIndex:number}):boolean;
export function goVariadicInputSteps<T extends {kind:string;container?:string}>(site:{inputs:readonly unknown[];variadicPack?:unknown},input:{actualIndex:number;storage:string},steps:readonly T[],reachable?:boolean):readonly T[]|null;
