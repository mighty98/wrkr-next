import type { BoundaryControlContractV1 } from "./boundary-control-contract.js";

export type TrpcCallerAuthority = { id: string; invocation: Extract<NonNullable<BoundaryControlContractV1["invocation"]>, { kind: "trpc-caller" }> };

/** Embedded in the isolated runner. Host authorities select routes; the plan
 * supplies only raw arguments. Never invoke a resolver callback directly. */
export function createTrpcCaller(moduleValue: Record<string, unknown>, authorities: TrpcCallerAuthority[], factories: Array<(router: unknown) => Function>, isProxy: (value: unknown) => boolean, reject: (message: string) => Error): (id: string, args: unknown[]) => Promise<unknown> {
  const captured = new Map<string, { router: object; definition: object; procedures: object; procedure: unknown; caller: Function; invocation: TrpcCallerAuthority["invocation"] }>();
  const own = (object: unknown, key: string): unknown => {
    if (!object || !["object", "function"].includes(typeof object) || isProxy(object)) throw reject("tRPC routing identity must be an own non-proxy data property.");
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (!descriptor || !("value" in descriptor)) throw reject("tRPC routing identity is missing or accessor-based.");
    return descriptor.value;
  };
  for (const authority of authorities) {
    const { invocation } = authority;
    const router = own(moduleValue, invocation.routerExport) as object;
    const definition = own(router, "_def") as object;
    const procedures = own(definition, "procedures") as object;
    const procedure = own(procedures, invocation.route.join("."));
    if (typeof procedure !== "function" || isProxy(procedure) || own(own(procedure, "_def"), "type") !== invocation.operation) throw reject("tRPC runtime route differs from the compiler-selected operation.");
    const caller = own(router, "createCaller");
    // Custom caller wrappers are not silently skipped. Compare against this
    // installed vendor's factory and execute the actual router's caller.
    if (typeof caller !== "function" || isProxy(caller) || !factories.some(factory => Function.prototype.toString.call(caller) === Function.prototype.toString.call(factory(router)))) throw reject("tRPC caller is not the installed framework caller; custom wrappers need separate coverage.");
    captured.set(authority.id, { router, definition, procedures, procedure, caller, invocation });
  }
  return async (id, args) => {
    const source = captured.get(id);
    if (!source || args.length !== 2) throw reject("tRPC call lacks its host-authorized raw context/input contract.");
    const { router, definition, procedures, procedure, caller, invocation } = source;
    if (own(moduleValue, invocation.routerExport) !== router || own(router, "_def") !== definition || own(definition, "procedures") !== procedures
      || own(procedures, invocation.route.join(".")) !== procedure || own(router, "createCaller") !== caller) throw reject("tRPC router or procedure changed after source selection.");
    const client = Reflect.apply(caller, router, [args[0]]);
    let receiver = client;
    for (const segment of invocation.route.slice(0, -1)) receiver = receiver[segment];
    return await Reflect.apply(receiver[invocation.route.at(-1)!], receiver, [args[1]]);
  };
}
