import { createHash } from "node:crypto";

function plain(value) { return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null); }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (plain(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
export function canonicalAssuranceJson(value) { return JSON.stringify(stable(value)); }
export function assuranceDigest(value) { return `sha256:${createHash("sha256").update(canonicalAssuranceJson(value)).digest("hex")}`; }
