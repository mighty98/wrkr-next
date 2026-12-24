export interface HttpSourceSet {kind:'WorldsHttpSourceSet';version:1;producer:{origin:{sourceAccessRef:string;grantGeneration:number};repositoryId:string;revision:string;sourceAccessRef:string;grantGeneration:number;sourcePath:string;port:number;scenarioId:string;analysisUnits:number;bookDigest:string;impactDigest:string;approvalDigest:string};binding:{environment:string}}
export interface HttpSourceScope {tenantId:string;repositoryId:string;revision:string;sourceAccessRef?:string;grantGeneration?:number}
export function validateHttpSourceSet(value:unknown,consumer?:HttpSourceScope):HttpSourceSet;
export function requestHttpSourceSet(request:unknown):HttpSourceSet|null;
export function httpSourceSetScopes(request:unknown):HttpSourceScope[];
export function httpSourceSetDigest(value:unknown,consumer:HttpSourceScope):string;
