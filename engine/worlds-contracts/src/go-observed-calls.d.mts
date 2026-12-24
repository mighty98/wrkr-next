export interface GoObservedCall {owner:string;target:string;path:string;line:number;columns:number[];stackIndex:number;calleeFrame:number;callerFrame:number;externalFrames:number}
export function deriveGoObservedCalls(symbols:readonly {id:string;path:string;startLine:number;endLine:number}[],calls:readonly {owner:string;line:number;column:number}[],stacks:readonly {frames:readonly {scope:string;path:string;line:number}[]}[]):GoObservedCall[];
export interface GoObservedCallGroup {owner:string;target:string;path:string;line:number;columns:number[];externalFrames:number;witnesses:[number,number,number,number][]}
export interface GoObservedCallGroups {kind:'GoObservedCallGroups';version:1;callCount:number;groups:GoObservedCallGroup[]}
export function encodeGoObservedCallGroups(calls:readonly GoObservedCall[]):GoObservedCallGroups;
export function iterateGoObservedCalls(facts:{observedCalls?:readonly GoObservedCall[]|undefined;observedCallGroups?:GoObservedCallGroups|undefined}):IterableIterator<GoObservedCall>;
