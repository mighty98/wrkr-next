import { types } from "node:util";

export const DATA_OBSERVATION_ENCODING = "resolve-data-observation@1" as const;

/** An injective snapshot of data values, not an observation of executable
 * closures, accessors, proxy handlers or arbitrary prototype state. Never
 * execute product serialization hooks to obtain evidence. Unsupported state
 * remains an observation gap, not a product exception. Ordinary JSON records
 * stay readable; reserved records, aliases and exceptional primitives are
 * escaped. The factory is also embedded unchanged in owned Node runners. */
export function createDataObservationCodec(isProxy: (value: unknown) => boolean = types.isProxy, unwrap: (value: object) => object = value => value) {
  const ownKeys = Reflect.ownKeys, descriptors = Object.getOwnPropertyDescriptors;
  const descriptorOf = Object.getOwnPropertyDescriptor;
  const prototype = Object.getPrototypeOf, extensible = Object.isExtensible;
  const array = Array.isArray, same = Object.is;
  const fromEntries = Object.fromEntries, objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;
  const datePrototype = Date.prototype, dateTime = Date.prototype.getTime, apply = Reflect.apply;
  const failures: Array<{ path: string; reason: string }> = [];
  const branded = new WeakSet<object>();
  const fail = (path: string, reason: string): never => {
    failures.push({ path, reason });
    const error = new Error(`Unsupported data observation at ${path}: ${reason}`);
    branded.add(error);
    throw error;
  };
  const errorPrototype = Error.prototype;
  const errorFields = (thrown: object, path: string) => {
    const chain: object[] = [];
    for (let owner: object | null = thrown; owner; owner = prototype(owner)) {
      if (chain.length > 200 || isProxy(owner)) return fail(path, "proxy or unbounded error prototype");
      chain.push(owner);
    }
    const read = (key: string): unknown => {
      for (const owner of chain) {
        const descriptor = descriptorOf(owner, key);
        if (descriptor) {
          if (!("value" in descriptor)) return fail(`${path}/${key}`, "error accessor requires an explicit read contract");
          return descriptor.value;
        }
      }
      return undefined;
    };
    const string = (key: string, fallback: string | null) => {
      const value = read(key);
      if (value === undefined || value === null) return fallback;
      if (typeof value === "object" || typeof value === "function" || typeof value === "symbol") return fail(`${path}/${key}`, "error field requires primitive data");
      return String(value);
    };
    const native = chain.includes(errorPrototype);
    const result = { name: string("name", "Error"), message: string("message", ""), code: string("code", null) };
    const extra: Record<string, unknown> = {};
    if (native) for (const key of ownKeys(thrown)) {
      if (typeof key !== "string") return fail(path, "symbol-keyed error state requires an identity observation");
      if (["stack", "name", "message", "code"].includes(key)) continue;
      const descriptor = descriptorOf(thrown, key)!;
      if (!("value" in descriptor)) return fail(`${path}/${key}`, "error accessor requires an explicit read contract");
      Object.defineProperty(extra, key, { value: descriptor.value, enumerable: true, writable: true, configurable: true });
    }
    return { native, result, extra };
  };
  const encode = (input: unknown, errorRoot?: object): unknown => {
    const seen = new Map<object, string>();
    if (errorRoot) seen.set(errorRoot, "$error");
    let count = 0;
    const visit = (value: unknown, path: string, depth: number): unknown => {
      if (++count > 100_000 || depth > 200) return fail(path, "snapshot size/depth limit exceeded");
      if (value === null || typeof value === "boolean" || typeof value === "string") return value;
      if (typeof value === "undefined") return { $resolveType: "undefined" };
      if (typeof value === "bigint") return { $resolveType: "bigint", value: String(value) };
      if (typeof value === "number") {
        if (same(value, -0)) return { $resolveType: "number", value: "-0" };
        if (!Number.isFinite(value)) return { $resolveType: "number", value: String(value) };
        return value;
      }
      if (typeof value !== "object") return fail(path, `${typeof value} requires an explicit behavioral/identity observation`);
      // Only host-created transparent mock proxies may supply a raw target.
      // Unknown product proxies are rejected before even asking for own keys.
      const target = unwrap(value);
      if (isProxy(target)) return fail(path, "proxy requires an explicit behavioral observation");
      const prior = seen.get(target);
      if (prior !== undefined) return { $resolveType: "reference", path: prior };
      seen.set(target, path);
      const proto = prototype(target), isArray = array(target);
      if (proto === datePrototype) {
        // Read the native internal slot, never toJSON/valueOf or a product
        // getter. Extra own state needs its own observation, not silent loss.
        if (ownKeys(target).length) return fail(path, "Date with own properties requires an explicit state observation");
        let epochMilliseconds: number;
        try { epochMilliseconds = apply(dateTime, target, []) as number; }
        catch { return fail(path, "Date prototype without a native Date internal slot"); }
        return { $resolveType: "date", epochMilliseconds: Number.isNaN(epochMilliseconds) ? null : epochMilliseconds, extensible: extensible(target) };
      }
      if (errorRoot && !isArray && proto !== objectPrototype && proto !== null) {
        const projected = errorFields(target, path);
        if (projected.native) return { $resolveType: "error", ...projected.result, ...(ownKeys(projected.extra).length ? { data: visit(projected.extra, `${path}/data`, depth + 1) } : {}) };
      }
      if (isArray ? proto !== arrayPrototype : proto !== objectPrototype && proto !== null) return fail(path, "non-data prototype requires a type-specific observation");
      const props = descriptors(target), keys = ownKeys(props);
      if (keys.some(key => typeof key !== "string")) return fail(path, "symbol-keyed state requires an identity observation");
      const properties = keys.map(key => {
        const descriptor = props[key as string]!;
        if (!("value" in descriptor)) return fail(`${path}/${String(key)}`, "accessor requires an explicit read contract");
        return [key as string, descriptor] as const;
      });
      const child = (key: string, value: unknown) => visit(value, `${path}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, depth + 1);
      const ordinary = (descriptor: PropertyDescriptor) => descriptor.writable && descriptor.enumerable && descriptor.configurable;
      if (isArray && extensible(target) && properties.every(([key, descriptor]) => key === "length" ? descriptor.writable : /^(0|[1-9][0-9]*)$/u.test(key) && Number(key) < 4294967295 && ordinary(descriptor))) {
        const length = props.length!.value as number;
        if (length > 100_000) return fail(path, "array length exceeds snapshot limit");
        return Array.from({ length }, (_, index) => props[index] ? child(String(index), props[index]!.value) : { $resolveType: "hole" });
      }
      if (!isArray && proto === objectPrototype && extensible(target) && !Object.hasOwn(props, "$resolveType") && properties.every(([, descriptor]) => ordinary(descriptor))) {
        return fromEntries(properties.map(([key, descriptor]) => [key, child(key, descriptor.value)]));
      }
      return {
        $resolveType: isArray ? "array-properties" : "record",
        prototype: proto === null ? "null" : isArray ? "array" : "object",
        extensible: extensible(target),
        properties: properties.map(([key, descriptor]) => ({ key, value: child(key, descriptor.value), writable: Boolean(descriptor.writable), enumerable: Boolean(descriptor.enumerable), configurable: Boolean(descriptor.configurable) })),
      };
    };
    return visit(input, "$", 0);
  };
  const error = (thrown: unknown): unknown => {
    try {
      if (typeof thrown !== "object" || thrown === null) {
        const thrownValue = encode(thrown);
        return { name: "Error", message: String(thrown), code: null, thrownValue };
      }
      const { native, result, extra } = errorFields(thrown, "$error");
      // Stack locations vary by runner and remain outside this error-contract
      // projection. Product data fields do not: preserve them without getters.
      if (!native) return { ...result, thrownValue: encode(thrown) };
      return { ...result, ...(ownKeys(extra).length ? {data:encode(extra, thrown)} : {}) };
    } catch (caught) {
      if (typeof caught !== "object" || caught === null || !branded.has(caught)) throw caught;
      // The runner always emits the sticky gap ledger instead of certifying
      // this placeholder, even if the scenario expected a thrown outcome.
      return {name:"ResolveObservationGap",message:"Unsupported error observation",code:null};
    }
  };
  return { encode, error, failures, isFailure: (error: unknown) => typeof error === "object" && error !== null && branded.has(error) };
}

/** Initialize before target import so product code cannot replace the
 * intrinsics used during ordinary data collection. This does not by itself
 * make arbitrary same-process hostile code a trusted proof authority. */
export function ownedDataObservationPrelude(unwrapExpression = "value=>value"): string {
  return `import { types as resolveObservationTypes } from "node:util";\nconst resolveDataObservation=(${createDataObservationCodec.toString()})(resolveObservationTypes.isProxy,${unwrapExpression});\nconst normalize=value=>resolveDataObservation.encode(value);\nconst resolveEncodeObservation=observation=>JSON.stringify({valueEncoding:${JSON.stringify(DATA_OBSERVATION_ENCODING)},...(resolveDataObservation.failures.length?{outcome:"observation-failed",gaps:resolveDataObservation.failures}:observation)});\nconst snapshotCalls=value=>JSON.parse(JSON.stringify(value));\n`;
}
