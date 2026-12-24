export interface OwnerContainerHttp {
  kind:'OwnerContainerHttp';version:1;port:number;method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE';
  path:string;headers:Record<string,string>;bodyBase64:string|null;
}
export function admitOwnerContainerHttp(value:unknown):Readonly<OwnerContainerHttp>;
export function ownerContainerHttpRequestDigest(value:OwnerContainerHttp):string;
