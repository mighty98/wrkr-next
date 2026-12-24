import { isDeepStrictEqual } from "node:util";
import { assuranceDigest } from "@thewrkr/worlds-core/assurance/assurance-intent";
import { FIDELITY_BOUNDARIES, fidelityAtLeast } from "@thewrkr/worlds-contracts/world-fidelity";

/** Built-in semantic adapters. Product-code drivers are registered by the
 * worker backend after it has materialized an admitted source capsule. */
export class AssuranceAdapterRegistry {
  #adapters = new Map();
  constructor(adapters = []) { for (const adapter of adapters) this.register(adapter); this.register(valueAdapter); this.register(equalAdapter); }
  register(adapter) {
    if (!adapter || typeof adapter.id !== "string" || typeof adapter.execute !== "function") throw new Error("Invalid owned assurance adapter");
    if (!Array.isArray(adapter.roles) || !adapter.roles.length || adapter.roles.some(role => !["setup", "trigger", "observation", "oracle", "assertion", "cleanup"].includes(role)) || !["none", "extracted", "executed"].includes(adapter.maximumCode) || !FIDELITY_BOUNDARIES.includes(adapter.maximumFidelity)) throw new Error("Assurance adapter must declare its roles and maximum evidence fidelity");
    if(adapter.staticAcquisitionGeneration!==undefined){const g=adapter.staticAcquisitionGeneration;if(!['go-native-evaluation','go-compiler-evidence'].includes(adapter.id)||!g||typeof g!=='object'||Object.keys(g).length!==2||g.version!==1||!/^sha256:[a-f0-9]{64}$/u.test(g.implementationDigest??''))throw new Error("Invalid static acquisition implementation generation");Object.freeze(g);}
    if (this.#adapters.has(adapter.id)) throw new Error(`Duplicate owned assurance adapter '${adapter.id}'`);
    this.#adapters.set(adapter.id, Object.freeze(adapter)); return this;
  }
  capabilities() { return [...this.#adapters.values()].map(adapter => ({ id: adapter.id, roles: [...adapter.roles], maximumCode: adapter.maximumCode, maximumFidelity: adapter.maximumFidelity, inputModes: [...(adapter.inputModes ?? [])], ...(adapter.id === "repository-runtime" && adapter.nativeGoEntry ? {nativeGoEntry:structuredClone(adapter.nativeGoEntry)} : {}), ...(adapter.staticAcquisitionGeneration?{staticAcquisitionGeneration:{...adapter.staticAcquisitionGeneration}}:{}) })); }
  async resolve({ node }) {
    const adapter = this.#adapters.get(node?.driverId);
    if (!adapter) return null;
    if (!adapter.roles.includes(node.role) || ["none", "extracted", "executed"].indexOf(node.code) > ["none", "extracted", "executed"].indexOf(adapter.maximumCode) || !FIDELITY_BOUNDARIES.includes(node.fidelity) || !fidelityAtLeast(adapter.maximumFidelity, node.fidelity)) throw new Error("Proof node exceeds its adapter evidence capability");
    if (adapter.id === "value" && (!Object.hasOwn(node.input ?? {}, "value") || node.code !== "none" || node.fidelity === "real" || !["setup", "observation", "oracle", "cleanup"].includes(node.role))) throw new Error("Value adapter cannot attest product execution or real boundaries");
    if (adapter.id === "equal" && (node.role !== "assertion" || node.code !== "none" || node.fidelity !== "simulated")) throw new Error("Equality adapter can attest only a simulated comparison");
    return adapter;
  }
}
const valueAdapter = Object.freeze({ id: "value", roles: ["setup", "observation", "oracle", "cleanup"], maximumCode: "none", maximumFidelity: "seeded", async execute({ input }) { const output = input?.value; return { status: "passed", output, outputDigest: assuranceDigest(output), evidenceDigest: assuranceDigest({ adapter: "value", output }) }; } });
const equalAdapter = Object.freeze({ id: "equal", roles: ["assertion"], maximumCode: "none", maximumFidelity: "simulated", async execute({ input, dependencies }) { const actual = lookup(input?.actual, dependencies), expected = lookup(input?.expected, dependencies), status = isDeepStrictEqual(actual, expected) ? "passed" : "diverged"; return { status, output: { actual, expected }, outputDigest: assuranceDigest({ actual, expected }), evidenceDigest: assuranceDigest({ adapter: "equal", actual, expected, status }) }; } });
function lookup(value, dependencies) {
  if (typeof value !== "string" || !dependencies.has(value)) throw new Error("Equality inputs must name available direct dependencies");
  return dependencies.get(value);
}
