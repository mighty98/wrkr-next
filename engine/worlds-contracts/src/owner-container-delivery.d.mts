export interface OwnerContainerDelivery {
  kind:'OwnerContainerDelivery';version:1;
  entry:{mode:'image-default'}|{mode:'explicit';command:string[]};
  argv:string[];environment:Record<string,string>;stdin:string|null;
  files:Array<{path:string;content:string}>;
}
export function admitOwnerContainerDelivery(value:unknown):Readonly<OwnerContainerDelivery>;
export function ownerContainerInvocation(delivery:OwnerContainerDelivery,imageConfig:{Entrypoint?:string[]|null;Cmd?:string[]|null}):Readonly<string[]>;
export function ownerDeliveryExpectedDigests(delivery:OwnerContainerDelivery,invocation:Readonly<string[]>):Readonly<{caseDigest:string;invocationDigest:string;environment:Record<string,string>;files:Array<{path:string;digest:string}>;stdinDigest:string|null}>;
