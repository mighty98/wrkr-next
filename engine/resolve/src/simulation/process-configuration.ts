export const PROCESS_CONFIGURATION_CONTRACT = {
  input: "ambientJson",
  shape: "{schemaVersion:2,globals:{},process:{environment:{SOURCE_DERIVED_APPLICATION_KEY:'explicit synthetic value or null for absence'}}}",
  execution: "Node scenario, isolated Docker only; installs real process.env before product imports. No host environment is read or copied.",
  proof: "Fixed configuration is bound to the invocation and support bundle, not claimed as an exercised read, backend state, or successful effect. Supply the same world for replay; changed configuration cannot reuse an existing FX receipt.",
  constraints: "Read the owning initialization contract to derive keys and valid synthetic values. Loader, identity, proxy and execution-policy variables are adapter-owned. This does not create a database, service or credentials; each required backend still needs an owned boundary or real isolated service.",
} as const;

/** Explicit application configuration for a fresh owned process. Never reads
 * the operator's environment. Loader, identity and execution-policy variables
 * belong to the execution adapter, not to a product fixture. */
export function parseProcessConfiguration(value: unknown): Record<string, string | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("Process configuration must be a plain environment object.");
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 256) throw new Error("Process configuration requires 1–256 explicit environment entries.");
  const normalized: Record<string, string | null> = Object.create(null);
  for (const [key, item] of entries.sort(([a], [b]) => a.localeCompare(b))) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(key)) throw new Error(`Invalid process configuration key '${key}'.`);
    if (/^(?:NODE_|LD_|DYLD_|RESOLVE_|DOCKER_|SSL_|OPENSSL_|PYTHON|RUBY|PERL|JAVA_TOOL_OPTIONS$|JDK_JAVA_OPTIONS$|CLASSPATH$)/iu.test(key)
      || /^(?:PATH|PATHEXT|HOME|USER|LOGNAME|SHELL|SHELLOPTS|BASH_ENV|ENV|IFS|TMP|TEMP|TMPDIR|SYSTEMROOT|COMSPEC|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/iu.test(key))
      throw new Error(`Process configuration '${key}' is owned by the execution adapter.`);
    if (item !== null && (typeof item !== "string" || item.length > 16_384 || item.includes("\0"))) throw new Error(`Process configuration '${key}' must be a bounded NUL-free string or null for explicit absence.`);
    normalized[key] = item as string | null;
  }
  return normalized;
}

/** Install through Node's real process.env before product imports. No proxy,
 * getenv emulator, fabricated read trace, or ambient host-secret inheritance. */
export function ownedProcessConfigurationPrelude(environment: Record<string, string | null>): string {
  return `for(const [key,value] of Object.entries(JSON.parse(${JSON.stringify(JSON.stringify(environment))}))){if(value===null)delete process.env[key];else process.env[key]=value;}\n`;
}
