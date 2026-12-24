import {createHash} from 'node:crypto';
export function browserWindows(page,baseUrl,guard,context,options={}) {
 const state={active:'product',entries:new Map([['product',{page,origin:new URL(baseUrl).origin}]]),guard,context,events:[],transfers:[],sessionTransitions:[],deadline:()=>Infinity,opening:false,pendingPopup:null,violation:null,...options};
 context.on('page',popup=>{if(state.opening&&!state.pendingPopup){state.pendingPopup=popup;}else{state.violation='An unreviewed browser window opened';void popup.close().catch(()=>{});}});
 return state;
}
export function assertJourneyHealthy(state){if(state.violation)throw Error(state.violation);}
export async function act(state,action,baseUrl){assertJourneyHealthy(state);state.opening=action.action==='open-window';state.pendingPopup=null;try{const result=await executeAction(state,action,baseUrl);assertJourneyHealthy(state);return result;}finally{state.opening=false;}}
function budget(state,maximum){const remaining=state.deadline()-Date.now();if(remaining<=0)throw Error('Browser journey deadline expired');return Math.min(maximum,remaining);}
function target(base,path){const value=new URL(path,base);if(value.origin!==new URL(base).origin)throw Error('Browser navigation left reviewed origin');return value.href;}
function sameOriginPath(raw,base){const u=new URL(raw);return u.origin===new URL(base).origin?u.pathname:null;}
export function activeWindow(state) {
    const value = state.entries.get(state.active);
    if (!value)
        throw new Error(`Active browser window is unavailable: ${state.active}.`);
    return value;
}
export function refreshWindowOwner(state) {
    if (state.active === "product")
        return;
    const current = activeWindow(state);
    if (current.page.isClosed() || !current.origin)
        return;
    const actual = new URL(current.page.url()).origin;
    if (actual !== current.origin)
        current.origin = null;
}
async function executeAction(state, action, baseUrl) {
    if (action.action === "open-window") {
        if (state.entries.has(action.name) || state.entries.size >= 5)
            throw new Error("Browser popup name is already owned or the reviewed window limit was reached.");
        const page = activeWindow(state).page;
        if (page.isClosed())
            throw new Error("The active browser window closed before opening the reviewed popup.");
        const popupReady = page.waitForEvent("popup", { timeout: budget(state, 10_000) });
        void popupReady.catch(()=>{});
        await page.getByRole(action.role, { name: action.control, exact: true }).click({ timeout: budget(state, 10_000) });
        const popup = await popupReady;
        await popup.waitForLoadState("domcontentloaded", { timeout: budget(state, 10_000) }).catch(error => {if(error?.name!=='TimeoutError')throw error;});
        if (state.guard.error) {
            await popup.close().catch(error => {if(error?.name!=='TimeoutError')throw error;});
            throw new Error(state.guard.error);
        }
        const origin = new URL(popup.url()).origin;
        state.guard.allow(popup.url());
        state.entries.set(action.name, { page: popup, origin: null });
        state.events.push({ action: "open", name: action.name, origin });
        return null;
    }
    if (action.action === "identify-window") {
        const entry = state.entries.get(action.name);
        if (!entry || action.name === "product" || entry.page.isClosed())
            throw new Error(`Browser popup is unavailable for identification: ${action.name}.`);
        await entry.page.waitForLoadState("domcontentloaded", { timeout: budget(state, 10_000) }).catch(error => {if(error?.name!=='TimeoutError')throw error;});
        const origin = new URL(entry.page.url()).origin;
        if (origin !== action.origin)
            throw new Error(`Browser popup ${action.name} opened at ${origin}, not its reviewed origin ${action.origin}.`);
        state.guard.allow(entry.page.url());
        entry.origin = origin;
        state.events.push({ action: "identify", name: action.name, origin });
        return null;
    }
    if (action.action === "switch-window") {
        const entry = state.entries.get(action.name);
        if (!entry || entry.page.isClosed() || !entry.origin)
            throw new Error(`Browser window is unavailable or unidentified: ${action.name}.`);
        const origin = new URL(entry.page.url()).origin;
        if (origin !== entry.origin)
            throw new Error(`Browser window ${action.name} left its identified origin and must be identified again.`);
        state.guard.visit(entry.page.url());
        state.active = action.name;
        state.events.push({ action: "switch", name: action.name, origin });
        return null;
    }
    if (action.action === "close-window") {
        if (action.name === "product" || action.name === state.active)
            throw new Error("The product or active browser window cannot be closed by a proof action.");
        const entry = state.entries.get(action.name);
        if (!entry)
            throw new Error(`Browser window is unavailable for close: ${action.name}.`);
        const origin = entry.origin ?? safeOrigin(entry.page.url());
        if (!entry.page.isClosed())
            await entry.page.close();
        state.entries.delete(action.name);
        state.events.push({ action: "close", name: action.name, origin });
        return null;
    }
    const page = activeWindow(state).page;
    if (page.isClosed())
        throw new Error(`Active browser window closed before action ${action.action}.`);
    if (action.action === "fill") {
        await page.getByLabel(action.label, { exact: true }).fill(action.value, { timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "press") {
        if (action.label === null)
            await page.keyboard.press(action.key);
        else
            await page.getByLabel(action.label, { exact: true }).press(action.key, { timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "check") {
        await page.getByLabel(action.label, { exact: true }).check({ timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "uncheck") {
        await page.getByLabel(action.label, { exact: true }).uncheck({ timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "select") {
        await page.getByLabel(action.label, { exact: true }).selectOption(action.value, { timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "navigate") {
        await page.goto(target(baseUrl, action.path), { waitUntil: "domcontentloaded", timeout: budget(state, 20_000) });
        return null;
    }
    if (action.action === "back") {
        await page.goBack({ waitUntil: "domcontentloaded", timeout: budget(state, 20_000) });
        return null;
    }
    if (action.action === "forward") {
        await page.goForward({ waitUntil: "domcontentloaded", timeout: budget(state, 20_000) });
        return null;
    }
    if (action.action === "reload") {
        await page.reload({ waitUntil: "domcontentloaded", timeout: budget(state, 20_000) });
        return null;
    }
    if (action.action === "scroll") {
        if (action.region === null)
            await page.evaluate(edge => scrollTo({ top: edge === "start" ? 0 : document.documentElement.scrollHeight, behavior: "instant" }), action.edge);
        else
            await page.getByRole("region", { name: action.region, exact: true }).evaluate((element, edge) => { element.scrollTop = edge === "start" ? 0 : element.scrollHeight; }, action.edge);
        await page.waitForTimeout(100);
        return null;
    }
    if (action.action === "upload") {
        const buffer = Buffer.from(action.file.contentBase64, "base64");
        await page.getByLabel(action.label, { exact: true }).setInputFiles({ name: action.file.name, mimeType: action.file.mimeType, buffer }, { timeout: budget(state, 10_000) });
        state.transfers.push({ direction: "upload", name: action.file.name, mimeType: action.file.mimeType, bytes: buffer.byteLength, digest: createHash("sha256").update(buffer).digest("hex") });
        return null;
    }
    if (action.action === "download") {
        const receipt = await state.download(page, action, budget(state, 10_000));
        state.transfers.push(receipt);
        return null;
    }
    if (action.action === "clear-session" || action.action === "restore-session") {
        await state.session(action.action, state);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: budget(state, 20_000) });
        return null;
    }
    // On the way through another site (a sign-in, a payment) what that site shows counts too: the guard only lets the
    // reviewed ones in. An address is always one of the product's own.
    if (action.action === "observe")
        return { name: action.name, matched: await observeBrowser(page, action.expectation, action.expectation.kind === 'url-path' ? baseUrl : page.url(), state.deadline()).then(observation => observation.matched), expectation: structuredClone(action.expectation), path: sameOriginPath(page.url(), baseUrl) };
    if (action.action === "hover") {
        await page.getByRole(action.role, { name: action.name, exact: true }).hover({ timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "double-click") {
        await page.getByRole(action.role, { name: action.name, exact: true }).dblclick({ timeout: budget(state, 10_000) });
        return null;
    }
    if (action.action === "drag") {
        await page.getByLabel(action.sourceLabel, { exact: true }).dragTo(page.getByLabel(action.targetLabel, { exact: true }), { timeout: budget(state, 10_000) });
        return null;
    }
    const unexpectedPopup = page.waitForEvent("popup", { timeout: 350 }).catch(() => null);
    await page.getByRole(action.role, { name: action.name, exact: true }).click({ timeout: budget(state, 10_000) });
    const popup = await unexpectedPopup;
    if (popup) {
        await popup.close().catch(error => {if(error?.name!=='TimeoutError')throw error;});
        throw new Error("A popup opened from an ordinary click. Use the reviewed open-window action.");
    }
    return null;
}
function safeOrigin(raw) { try {
    return new URL(raw).origin;
}
catch {
    return "unavailable";
} }

export async function observeBrowser(page,expectation,baseUrl,expiresAt=Infinity){
 const timeout=Math.min(10000,Math.max(1,expiresAt-Date.now()));let locator=null;
 if(expectation.kind==='url-path')try{await page.waitForURL(url=>url.origin===new URL(baseUrl).origin&&url.pathname===expectation.path,{timeout,waitUntil:'domcontentloaded'});}catch(error){if(error?.name!=='TimeoutError')throw error;}
 else {const target=expectation.kind==='text-visible'?page.getByText(expectation.text,{exact:true}):page.getByRole(expectation.role,{name:expectation.name,exact:true});try{await target.waitFor({state:'visible',timeout});}catch(error){if(error?.name!=='TimeoutError')throw error;}const count=await target.count();locator={count,visibleCount:count===1&&await target.isVisible()?1:0};}
 const current=new URL(page.url());const observation={expectation:structuredClone(expectation),origin:current.origin,path:current.pathname,locator};return {...observation,matched:current.origin===new URL(baseUrl).origin&&(expectation.kind==='url-path'?current.pathname===expectation.path:locator.count===1&&locator.visibleCount===1)};
}
export async function localBrowserDownload(page,action,timeout){const pending=page.waitForEvent('download',{timeout});await page.getByRole(action.role,{name:action.name,exact:true}).click({timeout});const download=await pending;try{const failure=await download.failure();if(failure)throw Error('Reviewed download failed');const name=download.suggestedFilename();if(action.expectedName!==null&&name!==action.expectedName)throw Error('Reviewed download name differs');const stream=await download.createReadStream();if(!stream)throw Error('Reviewed download did not expose payload');const hash=createHash('sha256');let bytes=0;for await(const chunk of stream){bytes+=chunk.length;if(bytes>action.maximumBytes){await download.cancel();throw Error('Reviewed download exceeded its byte limit');}hash.update(chunk);}return {direction:'download',name,mimeType:null,bytes,digest:hash.digest('hex')};}finally{await download.delete();}}
