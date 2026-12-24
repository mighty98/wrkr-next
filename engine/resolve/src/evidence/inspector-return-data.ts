/** Validate passive debugger snapshots using the collector's structural limits.
 * These values describe data at an observation boundary, not object identity,
 * accessor behavior, promise timing, or correctness of the returned data. */
export function validateInspectorReturnData(value: unknown, typed: boolean): void {
  let nodes = 0, objects = 0;
  const fail = (): never => { throw new Error("Debugger return data violates its bounded passive observation contract."); };
  const object = (item: unknown): Record<string, unknown> => {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(item))) return fail();
    const descriptors = Object.getOwnPropertyDescriptors(item);
    if (Reflect.ownKeys(item).length !== Object.keys(descriptors).length
      || Object.values(descriptors).some(entry => !entry.enumerable || !("value" in entry))) return fail();
    return item as Record<string, unknown>;
  };
  const keys = (item: Record<string, unknown>, expected: string): void => {
    if (Object.keys(item).sort().join(",") !== expected) fail();
  };
  const array = (item: unknown, maximum: number): unknown[] => {
    if (!Array.isArray(item) || item.length > maximum || Object.getPrototypeOf(item) !== Array.prototype
      || Reflect.ownKeys(item).length !== item.length + 1) return fail();
    for (let i = 0; i < item.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(item, String(i));
      if (!descriptor?.enumerable || !("value" in descriptor)) fail();
    }
    return item;
  };
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 512 || depth > 8) fail();
    if (!typed) {
      if (item === null || typeof item === "boolean" || typeof item === "string"
        || typeof item === "number" && Number.isFinite(item) && !Object.is(item, -0)) return;
      if (++objects > 64) fail();
      if (Array.isArray(item)) {
        for (const child of array(item, 255)) visit(child, depth + 1);
      } else {
        const entries = Object.values(object(item)); if (entries.length > 256) fail();
        for (const entry of entries) visit(entry, depth + 1);
      }
      return;
    }
    const node = object(item);
    switch (node.type) {
      case "null": keys(node, "type,value"); if (node.value !== null) fail(); return;
      case "boolean": keys(node, "type,value"); if (typeof node.value !== "boolean") fail(); return;
      case "string": keys(node, "type,value"); if (typeof node.value !== "string") fail(); return;
      case "number": keys(node, "type,value"); if (typeof node.value !== "number" || !Number.isFinite(node.value) || Object.is(node.value, -0)) fail(); return;
      case "date":
        keys(node, "type,value"); if (++objects > 64 || typeof node.value !== "string" || node.value.length > 32
          || node.value !== "Invalid Date" && (!Number.isFinite(Date.parse(node.value)) || new Date(node.value).toISOString() !== node.value)) fail(); return;
      case "array":
        keys(node, "items,type"); if (++objects > 64) fail();
        for (const item of array(node.items, 255)) visit(item, depth + 1); return;
      case "object": {
        keys(node, "entries,type"); if (++objects > 64) fail();
        const names = new Set<string>();
        for (const entry of array(node.entries, 256)) {
          const tuple = array(entry, 2);
          if (tuple.length !== 2 || typeof tuple[0] !== "string" || names.has(tuple[0])) fail();
          const pair = tuple as [string, unknown];
          names.add(pair[0]); visit(pair[1], depth + 1);
        }
        return;
      }
      default: fail();
    }
  };
  if (typed) { const envelope = object(value); keys(envelope, "encoding,root"); if (envelope.encoding !== "resolve-inspector-data@1") fail(); visit(envelope.root, 0); }
  else visit(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > 65_536) fail();
}
