import {validateIsolation,type Isolation} from '@thewrkr/worlds/isolation';

/** Worlds's reported execution isolation. Resolve never synthesizes it;
 * an unknown class or field is a contract break, not a weaker default. */
export type WorldsIsolation=Isolation;

export function parseWorldsIsolation(value:unknown):WorldsIsolation|undefined{
  if(value===undefined)return undefined;
  try{return validateIsolation(value);}
  catch(cause){throw Error('Worlds isolation report is invalid or names an unknown class.',{cause});}
}

/** Returns the host expiry once the reported VM is pinned to this tenant, is
 * still live, and outlives any requested execution deadline. */
export function requireDedicatedTenantHost(isolation:WorldsIsolation|undefined,tenantId:string,now:number,deadline?:number):number{
  if(isolation?.class!=='dedicated-tenant-vm')throw Error('Worlds is not a dedicated tenant VM.');
  if(isolation.tenantId!==tenantId)throw Error('Worlds dedicated tenant VM is pinned to a different tenant.');
  const expiresAt=Date.parse(isolation.hostExpiresAt);
  if(expiresAt<=now)throw Error('Worlds dedicated tenant VM host has expired.');
  if(deadline!==undefined&&deadline>expiresAt)throw Error('Execution deadline exceeds the dedicated host expiry.');
  return expiresAt;
}
