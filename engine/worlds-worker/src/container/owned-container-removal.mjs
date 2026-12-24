// Callers must first establish ownership. Concurrent cleanup shares only the
// immutable container identity; target-provided names are never removal authority.
// Share deletion by immutable identity; a provider's pending removal is never
// itself proof of absence.
const removals=new WeakMap();
const ownedCleanupTimeoutMs=30000;
export function removeOwnedContainerById(backend,containerId){
 if(!/^[a-f0-9]{64}$/u.test(containerId))throw Error('Owned cleanup requires an immutable full container ID');
 let active=removals.get(backend);if(!active){active=new Map();removals.set(backend,active);}
 if(active.has(containerId))return active.get(containerId);
 const pending=(async()=>{
  const deadline=Date.now()+ownedCleanupTimeoutMs;let failure=null;
  try{await backend.run(['rm','-f',containerId]);}catch(error){failure=error;}
  for(;;){
   try{await backend.inspect(containerId);}catch(error){if(/No such|not found/i.test(error.message))return;throw error;}
   if(failure&&!/removal .*already in progress/i.test(failure.message))throw failure;
   if(Date.now()>=deadline)throw new Error('Owned container absence remains unverified');
   await new Promise(resolve=>setTimeout(resolve,100));
  }
 })().finally(()=>{active.delete(containerId);});
 active.set(containerId,pending);return pending;
}

