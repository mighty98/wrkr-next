/** Restores sessionStorage and virtual passkeys that Playwright storageState does not own directly. */
export async function installBrowserSession(context, state, replaceCredentials = false) {
    if (replaceCredentials)
        for (const credential of await context.credentials.get())
            await context.credentials.delete(credential.id);
    for (const credential of state.credentials ?? [])
        await context.credentials.create(credential.rpId, credential);
    if (state.credentials?.length)
        await context.credentials.install();
    if (!state.sessionStorage?.length)
        return null;
    return context.addInitScript((entries) => {
        const entry = entries.find(item => item.origin === location.origin);
        if (!entry)
            return;
        sessionStorage.clear();
        for (const item of entry.items)
            sessionStorage.setItem(item.name, item.value);
    }, structuredClone(state.sessionStorage));
}
/** Clears every mutable browser-owned identity store before an anonymous branch. */
export async function clearBrowserSession(context,timeoutMs=10000) {
 if(!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>10000)throw Error('Browser session clearing deadline is invalid');
 for(const credential of await context.credentials.get())await context.credentials.delete(credential.id);
 for(const page of context.pages()){
  if(page.isClosed()||page.url()==='about:blank')continue;
  await page.evaluate(async timeout=>{
   localStorage.clear();sessionStorage.clear();
   if(indexedDB.databases)for(const database of await indexedDB.databases())if(database.name)await new Promise((resolve,reject)=>{
    const request=indexedDB.deleteDatabase(database.name),timer=setTimeout(()=>reject(Error('Session database clearing expired')),timeout);
    request.onsuccess=()=>{clearTimeout(timer);resolve();};request.onerror=()=>{clearTimeout(timer);reject(Error('Session database clearing failed'));};request.onblocked=()=>{clearTimeout(timer);reject(Error('Session database clearing remains blocked'));};
   });
  },timeoutMs);
 }
}
