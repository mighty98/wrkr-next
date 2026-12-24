import { createHash } from "node:crypto";
import { admitOwnedBrowserSimulation, browserSimulationDigest, validateBrowserSimulation } from "@thewrkr/worlds-contracts/browser-simulation";
/** Installs only schema/case/capture-bound browser boundaries before navigation. */
export class BrowserSimulator {
    #owned;
    #plan;
    #digest;
    #calls = [];
    #installed = [];
    #unexpected = [];
    #blocked = new Map();
    #httpCalls = new Map();
    #socketCalls = new Map();
    constructor(value, options = {}) { this.#owned=options.sourceOwnedOrigin?{origin:options.sourceOwnedOrigin,deadline:options.deadline}:null;if(this.#owned){if(!Number.isFinite(this.#owned.deadline)||this.#owned.deadline<=Date.now())throw Error("Owned browser simulation needs a live deadline");admitOwnedBrowserSimulation(value,this.#owned.origin);} this.#plan = validateBrowserSimulation(value); this.#digest = browserSimulationDigest(this.#plan); }
    async install(context, baseUrl) {
        const origin = new URL(baseUrl).origin;
        const socketOrigin = new URL(origin);
        socketOrigin.protocol = socketOrigin.protocol === "https:" ? "wss:" : "ws:";
        const granted = this.#plan.permissions.filter(item => item.state === "granted").map(item => item.name);
        await context.clearPermissions();
        if (granted.length)
            await context.grantPermissions(granted, { origin });
        for (const permission of this.#plan.permissions)
            this.installed("permission", `${permission.name}:${permission.state}`, permission);
        if (this.#plan.geolocation) {
            await context.setGeolocation(this.#plan.geolocation);
            this.installed("geolocation", "position", this.#plan.geolocation);
        }
        for (const api of this.#plan.apis) {
            await context.addInitScript(installApi, api);
            this.installed("browser-api", api.api, api);
        }
        if (this.#plan.strict) {
            await context.route("**/*", async (route) => {
                const request = route.request();
                const method = request.method().toUpperCase();
                const resource = request.resourceType();
                const shell = this.#owned ? new URL(request.url()).origin===origin : staticShellRequest(method, request.url(), resource, origin);
                if (shell) {
                    await route.fallback();
                    return;
                }
                if (this.#plan.fallback) {
                    await this.fallbackHttp(method, request.url(), this.#plan.fallback, route);
                    return;
                }
                const target = this.#owned ? "unreviewed-external-boundary" : safeTarget(request.url());
                this.block({ channel: "http", method, target, authority: boundaryAuthority(request.url(), origin), reason: "missing-contract", occurrences: 1 }, `Unmocked ${method} ${target} was blocked by the QA sandbox.`);
                await route.fulfill({
                    status: 599,
                    headers: { "content-type": "application/json", "cache-control": "no-store", "x-qa-sandbox": "missing-contract" },
                    body: JSON.stringify({ error: "QA mock coverage is missing for this application boundary." }),
                });
            });
            await context.routeWebSocket("**/*", socket => {
                if(this.#owned && new URL(socket.url()).origin===socketOrigin.origin){socket.connectToServer();return;}
                this.block({ channel: "websocket", method: "CONNECT", target: "unresolved-websocket", authority: "unknown", reason: "missing-contract", occurrences: 1 }, "An unmocked WebSocket connection was blocked by the QA sandbox.");
                void socket.close({ code: 1008, reason: "QA mock coverage missing" });
            });
        }
        for (const entry of this.#plan.http) {
            const targetOrigin = entry.origin ?? origin;
            const authority = targetOrigin === origin ? "application" : "external";
            await context.route((url) => url.origin === targetOrigin && url.pathname === entry.path, route => this.http(entry.id, entry.method, entry.requestBodyDigest, entry.outcomes, authority, route));
        }
        for (const entry of this.#plan.sockets)
            await context.routeWebSocket((url) => url.origin === socketOrigin.origin && url.pathname === entry.path, socket => {
                socket.onMessage(message => {
                    const sequence = this.#socketCalls.get(entry.id) ?? 0;
                    const exchange = entry.exchanges[sequence];
                    const received = typeof message === "string" ? message : message.toString("base64");
                    if (!exchange || received !== exchange.receive) {
                        this.block({ channel: "websocket", method: "MESSAGE", target: entry.id, authority: "application", reason: "request-mismatch", occurrences: 1 }, `WebSocket ${entry.id} received an unreviewed message at sequence ${sequence + 1}.`);
                        void socket.close({ code: 1008, reason: "Unreviewed message" });
                        return;
                    }
                    this.#socketCalls.set(entry.id, sequence + 1);
                    for (const response of exchange.send)
                        socket.send(response);
                    if (exchange.close)
                        void socket.close(exchange.close);
                    this.#calls.push({ id: entry.id, channel: "websocket", requestDigest: digest(received), outcomeDigest: digest(exchange), sequence: sequence + 1 });
                });
            });
    }
    async prepare(page) {
        if (!this.#plan.clock)
            return;
        await page.clock.setFixedTime(new Date(this.#plan.clock.now));
        this.installed("clock", "fixed", this.#plan.clock);
    }
    receipt() {
        const used = new Set(this.#calls.map(item => item.id));
        const unused = [...this.#plan.http, ...this.#plan.sockets].map(item => item.id).filter(id => !used.has(id)).sort();
        return { schemaVersion: 1, planDigest: this.#digest, calls: structuredClone(this.#calls), installed: structuredClone(this.#installed), unexpected: [...this.#unexpected], blockedBoundaries: [...this.#blocked.values()].map(item => ({ ...item })), unused };
    }
    async http(id, method, bodyDigest, outcomes, authority, route) {
        const request = route.request();
        if(this.#owned && (!["fetch","xhr"].includes(request.resourceType())||new URL(request.url()).search||Date.now()>=(this.#owned.deadline??0))){this.block({channel:"http",method,target:id,authority,reason:"request-mismatch",occurrences:1},"External browser cut request is outside its reviewed scope");await route.abort("blockedbyclient");return;}
        if (request.method() !== method) {
            await route.fallback();
            return;
        }
        const requestDigest = await digestRequest(request);
        if (bodyDigest && requestDigest !== bodyDigest) {
            this.block({ channel: "http", method, target: id, authority, reason: "request-mismatch", occurrences: 1 }, `HTTP ${id} received an unreviewed request body.`);
            await route.abort("blockedbyclient");
            return;
        }
        const sequence = this.#httpCalls.get(id) ?? 0;
        const outcome = outcomes[sequence];
        if (!outcome) {
            this.block({ channel: "http", method, target: id, authority, reason: "outcome-exhausted", occurrences: 1 }, `HTTP ${id} exceeded its ${outcomes.length}-outcome sequence.`);
            await route.abort("blockedbyclient");
            return;
        }
        this.#httpCalls.set(id, sequence + 1);
        if(this.#owned && Date.now()+outcome.delayMs>=(this.#owned.deadline??0)){this.unexpected("Browser simulation deadline expired");await route.abort("timedout");return;}
        if (outcome.delayMs)
            await new Promise(resolve => setTimeout(resolve, outcome.delayMs));
        if (outcome.kind === "abort")
            await route.abort(outcome.failure);
        else
            await route.fulfill({ status: outcome.status, headers: {...outcome.headers,...(this.#owned?{"access-control-allow-origin":this.#owned.origin}: {})}, body: typeof outcome.body === "string" ? outcome.body : JSON.stringify(outcome.body) });
        this.#calls.push({ id, channel: "http", requestDigest, outcomeDigest: digest(outcome), sequence: sequence + 1 });
    }
    async fallbackHttp(method, url, outcome, route) {
        if(this.#owned && Date.now()+outcome.delayMs>=(this.#owned.deadline??0)){this.unexpected("Browser simulation deadline expired");await route.abort("timedout");return;}
        if (outcome.delayMs)
            await new Promise(resolve => setTimeout(resolve, outcome.delayMs));
        if (outcome.kind === "abort")
            await route.abort(outcome.failure);
        else
            await route.fulfill({ status: outcome.status, headers: {...outcome.headers,...(this.#owned?{"access-control-allow-origin":this.#owned.origin}: {})}, body: typeof outcome.body === "string" ? outcome.body : JSON.stringify(outcome.body) });
        this.#calls.push({ id: "sandbox.fallback", channel: "http", requestDigest: digest(`${method} ${safeTarget(url)}`), outcomeDigest: digest(outcome), sequence: this.#calls.filter(item => item.id === "sandbox.fallback").length + 1 });
    }
    installed(channel, name, value) {
        this.#installed.push({ channel, name, digest: digest(value) });
    }
    unexpected(value) { if (this.#unexpected.length < 64)
        this.#unexpected.push(value); }
    block(value, message) {
        const key = `${value.channel}\0${value.method}\0${value.target}\0${value.authority}\0${value.reason}`;
        const current = this.#blocked.get(key);
        if (current)
            current.occurrences += value.occurrences;
        else if (this.#blocked.size < 64)
            this.#blocked.set(key, { ...value });
        this.unexpected(message);
    }
}
function staticShellRequest(method, value, resource, applicationOrigin) {
    if (method !== "GET" && method !== "HEAD")
        return false;
    let url;
    try {
        url = new URL(value);
    }
    catch {
        return false;
    }
    if (resource === "document")
        return url.origin === applicationOrigin;
    // Chromium reports some legitimate shell assets (notably root favicons) as
    // `other`. Admit those only through the same extension and data-path checks
    // as typed static resources; `other` alone is never authority.
    if (!["stylesheet", "script", "image", "font", "media", "manifest", "texttrack", "other"].includes(resource))
        return false;
    // Resource type is not authority: an API can return a private avatar, chart,
    // or download as image/media. Only extension-bearing immutable-looking
    // assets are part of the production shell. Optimizers and data endpoints
    // require an admitted mock just like fetch/XHR.
    const path = url.pathname.toLowerCase();
    return /\.(?:avif|bmp|css|eot|gif|ico|jpe?g|js|mjs|mp3|mp4|ogg|otf|png|svg|ttf|wasm|webm|webp|woff2?)$/u.test(path)
        && !/(?:^|\/)(?:api|graphql|trpc|downloads?|exports?|reports?|avatars?|attachments?|files?|private)(?:\/|$)/u.test(path);
}
async function digestRequest(request) { return digest(request.postDataBuffer() ?? Buffer.alloc(0)); }
function digest(value) { return createHash("sha256").update(Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex"); }
function safeTarget(value) {
    try {
        const url = new URL(value);
        return `${url.origin}${url.pathname}`.slice(0, 1_000);
    }
    catch {
        return "an invalid application boundary";
    }
}
function boundaryAuthority(value, applicationOrigin) {
    try {
        return new URL(value).origin === applicationOrigin ? "application" : "external";
    }
    catch {
        return "unknown";
    }
}
function installApi(api) {
    if (api.api === "battery") {
        const battery = { charging: api.charging, level: api.level, chargingTime: api.chargingTime, dischargingTime: api.dischargingTime, addEventListener() { }, removeEventListener() { }, dispatchEvent() { return true; }, onchargingchange: null, onchargingtimechange: null, ondischargingtimechange: null, onlevelchange: null };
        Object.defineProperty(navigator, "getBattery", { configurable: true, value: async () => battery });
    }
    else {
        let value = api.readText;
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => value, writeText: async (next) => { if (!api.writable)
                    throw new DOMException("Clipboard write denied", "NotAllowedError"); value = String(next); } } });
    }
}
