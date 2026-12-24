import { createHash } from "node:crypto";
export function validateBrowserSession(value, expectedOrigin) {
    if (!record(value) || !Array.isArray(value.cookies) || !Array.isArray(value.origins)
        || Object.keys(value).some(key => !["cookies", "origins", "credentials", "sessionStorage"].includes(key)))
        throw new Error("Browser session state is invalid.");
    if (value.cookies.length > 512 || value.origins.length > 8)
        throw new Error("Browser session state exceeds its item bounds.");
    const cookies = value.cookies.map(cookie);
    const origins = value.origins.map(originState);
    const credentials = value.credentials === undefined ? undefined : credentialsState(value.credentials);
    const sessionStorage = value.sessionStorage === undefined ? undefined : sessionState(value.sessionStorage);
    const state = { cookies, origins, ...(credentials ? { credentials } : {}), ...(sessionStorage ? { sessionStorage } : {}) };
    if (Buffer.byteLength(JSON.stringify(state)) > 1024 * 1024)
        throw new Error("Browser session state exceeds 1 MiB.");
    if (expectedOrigin)
        assertBrowserSessionScope(state, expectedOrigin);
    return structuredClone(state);
}
export function browserSessionDigest(value) {
    return createHash("sha256").update(JSON.stringify(validateBrowserSession(value))).digest("hex");
}
export function assertBrowserSessionScope(state, expectedOrigin) {
    const target = exactOrigin(expectedOrigin);
    const hostname = new URL(target).hostname.toLowerCase();
    for (const item of state.cookies)
        if (item.domain.replace(/^\./u, "").toLowerCase() !== hostname)
            outside();
    for (const item of state.origins)
        if (exactOrigin(item.origin) !== target)
            outside();
    for (const item of state.sessionStorage ?? [])
        if (exactOrigin(item.origin) !== target)
            outside();
    for (const item of state.credentials ?? [])
        if (item.rpId.toLowerCase() !== hostname)
            outside();
}
export function playwrightState(value) {
    return { cookies: structuredClone(value.cookies), origins: structuredClone(value.origins) };
}
function cookie(value) {
    if (!record(value) || !exactKeys(value, ["name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite"])
        || !text(value.name, 1, 256) || !text(value.value, 0, 64 * 1024) || !text(value.domain, 1, 253) || !text(value.path, 1, 2_048)
        || !Number.isFinite(value.expires) || typeof value.httpOnly !== "boolean" || typeof value.secure !== "boolean"
        || !["Strict", "Lax", "None"].includes(value.sameSite))
        throw new Error("Browser session state contains an invalid cookie.");
    return structuredClone(value);
}
function originState(value) {
    if (!record(value) || !text(value.origin, 1, 2_048) || !Array.isArray(value.localStorage) || value.localStorage.length > 512
        || Object.keys(value).some(key => key !== "origin" && key !== "localStorage" && key !== "indexedDB"))
        throw new Error("Browser session state contains invalid origin state.");
    exactOrigin(value.origin);
    const localStorage = value.localStorage.map(storageItem);
    if (value.indexedDB !== undefined && (!Array.isArray(value.indexedDB) || Buffer.byteLength(JSON.stringify(value.indexedDB)) > 512 * 1024))
        throw new Error("Browser session IndexedDB state is invalid.");
    return { origin: value.origin, localStorage, ...(value.indexedDB === undefined ? {} : { indexedDB: structuredClone(value.indexedDB) }) };
}
function credentialsState(value) {
    if (!Array.isArray(value) || value.length > 32)
        throw new Error("Browser session passkey state is invalid.");
    return value.map(item => {
        if (!record(item) || !exactKeys(item, ["id", "rpId", "userHandle", "privateKey", "publicKey"])
            || !text(item.id, 1, 8_192) || !text(item.rpId, 1, 253) || !text(item.userHandle, 0, 8_192)
            || !text(item.privateKey, 1, 32_768) || !text(item.publicKey, 1, 32_768))
            throw new Error("Browser session passkey state is invalid.");
        return structuredClone(item);
    });
}
function sessionState(value) {
    if (!Array.isArray(value) || value.length > 8)
        throw new Error("Browser sessionStorage state is invalid.");
    return value.map(entry => {
        if (!record(entry) || !exactKeys(entry, ["origin", "items"]) || !text(entry.origin, 1, 2_048) || !Array.isArray(entry.items) || entry.items.length > 512)
            throw new Error("Browser sessionStorage state is invalid.");
        exactOrigin(entry.origin);
        return { origin: entry.origin, items: entry.items.map(storageItem) };
    });
}
function storageItem(value) {
    if (!record(value) || !exactKeys(value, ["name", "value"]) || !text(value.name, 1, 2_048) || !text(value.value, 0, 64 * 1024))
        throw new Error("Browser session storage item is invalid.");
    return { name: value.name, value: value.value };
}
function exactOrigin(value) {
    let url;
    try {
        url = new URL(value);
    }
    catch {
        throw new Error("Browser session origin is invalid.");
    }
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
        throw new Error("Browser session origin is invalid.");
    return url.origin;
}
function outside() { throw new Error("Browser actor profile contains credentials outside the configured browser origin."); }
function text(value, minimum, maximum) { return typeof value === "string" && value.length >= minimum && Buffer.byteLength(value) <= maximum; }
function record(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function exactKeys(value, expected) { return Object.keys(value).sort().join("\0") === [...expected].sort().join("\0"); }
