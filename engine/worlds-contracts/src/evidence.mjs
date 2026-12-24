import { storageSeedRecords, syntheticCredentialHash } from "./storage-world.mjs";
const sensitiveKey = /(?:^|[_-])(authorization|cookie|password|passwd|secret|token|api[_-]?key|private[_-]?key)(?:$|[_-])/iu;
const sensitiveValue = /(?:bearer\s+[a-z0-9._~+\/-]+=*|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[a-z0-9_-]{16,})/iu;
export function assessRedaction(value) {
    return containsSensitiveValue(value, new Set(), storageSeedRecords(value)) ? "quarantined" : "passed";
}
// A seeded record's hashed-credential column holding a well-formed one-way
// hash is synthetic data, not a credential (storage-world.mjs).
function containsSensitiveValue(value, seen, seeds) {
    if (typeof value === "string")
        return sensitiveValue.test(value);
    if (!value || typeof value !== "object")
        return false;
    if (seen.has(value))
        return false;
    seen.add(value);
    if (Array.isArray(value))
        return value.some((item) => containsSensitiveValue(item, seen, seeds));
    const compilerSourcePaths = value.kind === "GoCompilerCallProjection"
        && Number.isInteger(value.version) && value.version >= 1 && value.version <= 10
        && value.scope === "typed-call-sites-only" && value.causalCompleteness === false;
    return Object.entries(value).some(([key, item]) => {
        // This typed dictionary contains source filenames, not credential field
        // names. Retain literal-secret scanning and reject malformed maps; other
        // schemas and sibling fields still use the ordinary key heuristic.
        if (compilerSourcePaths && key === "sourceDigests")
            return !isSafeSourceDigestMap(item);
        if (seeds.has(value) && syntheticCredentialHash(key, item))
            return false;
        return sensitiveKey.test(key) || containsSensitiveValue(item, seen, seeds);
    });
}

function isSafeSourceDigestMap(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
        return false;
    return Object.entries(value).every(([path, digest]) => path.length > 0 && path.length <= 4096
        && path.endsWith(".go") && !path.startsWith("/") && !/^[a-z]:/iu.test(path)
        && !/[\\\x00-\x1f\x7f]/u.test(path)
        && path.split("/").every(part => part !== "" && part !== "." && part !== "..")
        && !sensitiveValue.test(path) && typeof digest === "string"
        && /^sha256:[a-f0-9]{64}$/u.test(digest) && !sensitiveValue.test(digest));
}
