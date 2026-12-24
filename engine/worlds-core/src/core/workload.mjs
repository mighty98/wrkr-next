import {
  compileWorldSpec,
  WORLD_API_VERSION,
  canonicalJson,
} from "@thewrkr/worlds-core/core/kernel";
import { digest, identifier } from "@thewrkr/worlds-store/core/persistence";
import { isIP } from "node:net";

export function compileWorkloadPack(pack, options = {}) {
  if (pack?.kind !== "WorkloadPack" || pack.apiVersion !== WORLD_API_VERSION)
    throw new Error("Expected versioned WorkloadPack");
  identifier(pack.metadata?.name, "pack name");
  if (!Array.isArray(pack.components) || !pack.components.length)
    throw new Error("Pack requires components");
  const ids = new Set();
  for (const c of pack.components) {
    identifier(c.id, "component id");
    if (ids.has(c.id)) throw new Error("Duplicate component id");
    ids.add(c.id);
    validateLaunch(c);
  }
  validateNetworkAliases(pack.components);
  const normalized = structuredClone(pack);
  normalized.components.sort((a, b) => a.id.localeCompare(b.id));
  for (const c of normalized.components) {
    c.provides = [...c.provides].sort();
    if (c.requiresCapabilities) c.requiresCapabilities.sort();
    if (c.networkAliases) c.networkAliases.sort();
  }
  if (normalized.boundaries)
    normalized.boundaries.sort((a, b) => a.id.localeCompare(b.id));
  if (normalized.claims)
    normalized.claims.sort((a, b) => a.id.localeCompare(b.id));
  const spec = {
    apiVersion: WORLD_API_VERSION,
    kind: "WorldSpec",
    metadata: pack.metadata,
    target: {
      workload: pack.metadata.name,
      workloadPackDigest: digest(canonicalJson(normalized)),
      revisions: options.revisions ?? pack.revisions,
    },
    isolationClass: pack.isolationClass ?? "trusted-product",
    publicEgress: pack.publicEgress ?? false,
    components: pack.components,
    boundaries: pack.boundaries ?? [],
    claims: options.claims ?? pack.claims,
  };
  if (
    pack.resourceAccess !== undefined &&
    (!Array.isArray(pack.resourceAccess) ||
      pack.resourceAccess.some(
        (a) =>
          typeof a.path !== "string" ||
          !a.path.startsWith("/") ||
          !["read", "write"].includes(a.mode),
      ))
  )
    throw new Error("Invalid resourceAccess");
  const base = compileWorldSpec(spec);
  const components = base.components
    .map((c) => {
      const launch = structuredClone(pack.components.find((x) => x.id === c.id));
      if (launch.networkAliases) launch.networkAliases.sort();
      return { ...c, ...launch };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const plan = {
    ...base,
    components,
    requiredCapabilities: [...(pack.requiredCapabilities ?? [])].sort(),
    recipes: structuredClone(pack.recipes ?? []),
    resourceAccess: structuredClone(pack.resourceAccess ?? []),
    egress: structuredClone(pack.egress ?? { mode: "deny" }),
  };
  delete plan.digest;
  plan.startOrder = startOrder(components, base.boundaries);
  return freeze({ ...plan, digest: digest(canonicalJson(plan)) });
}
export function validateLaunch(c) {
  if (
    typeof c.image !== "string" ||
    !/^(?:[a-zA-Z0-9._:/-]+@)?sha256:[a-f0-9]{64}$/.test(c.image)
  )
    throw new Error(`${c.id}: image must be content-pinned; run lock first`);
  for (const field of ["command", "entrypoint"])
    if (
      c[field] !== undefined &&
      (!Array.isArray(c[field]) ||
        c[field].some((s) => typeof s !== "string" || s.includes("\0")))
    )
      throw new Error(`Invalid ${field}`);
  if (c.init !== undefined && typeof c.init !== "boolean")
    throw new Error("init must be a boolean");
  if (c.platform !== undefined && (typeof c.platform !== 'string' || !/^linux\/(?:amd64(?:\/v[1-4])?|arm64(?:\/v8)?|386)$/.test(c.platform)))
    throw new Error('Unsupported component platform');
  for (const [key, value] of Object.entries(c.env ?? {}))
    if (
      ["WORLDS_WORLD_ID", "WORLDS_PARENT_WORLD_ID", "WORLDS_CHECKPOINT_MIGRATION_DIGEST"].includes(key) ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
      typeof value !== "string" ||
      value.includes("\0")
    )
      throw new Error("Invalid environment");
  if (
    c.user !== undefined &&
    (typeof c.user !== "string" || !/^\d+(?::\d+)?$/.test(c.user))
  )
    throw new Error("user must be a numeric UID[:GID]");
  for (const [key, ref] of Object.entries(c.secretEnv ?? {}))
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
      typeof ref !== "string" ||
      !/^pwsecret:v1:[a-f0-9-]{36}$/.test(ref) ||
      ["WORLDS_WORLD_ID", "WORLDS_PARENT_WORLD_ID", "WORLDS_CHECKPOINT_MIGRATION_DIGEST"].includes(key) ||
      Object.hasOwn(c.env ?? {}, key)
    )
      throw new Error("Invalid or duplicate secret environment binding");
  const names = new Set();
  if (c.networkAliases !== undefined && (!Array.isArray(c.networkAliases) || c.networkAliases.length > 32 || c.networkAliases.some(alias => typeof alias !== 'string' || alias.length > 253 || isIP(alias) || ['localhost', 'pw-egress', 'host.docker.internal', 'gateway.docker.internal'].includes(alias) || !alias.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))))
    throw new Error('Invalid private network alias');
  for (const p of c.ports ?? []) {
    identifier(p.name, "port name");
    if (
      names.has(p.name) ||
      !Number.isInteger(p.containerPort) ||
      p.containerPort < 1 ||
      p.containerPort > 65535
    )
      throw new Error("Invalid or duplicate port");
    names.add(p.name);
  }
  const mounts = new Set();
  for (const v of c.volumes ?? []) {
    identifier(v.name, "volume name");
    if (v.readOnly !== undefined && typeof v.readOnly !== "boolean")
      throw new Error("Invalid volume readOnly");
    if (
      typeof v.mountPath !== "string" ||
      !v.mountPath.startsWith("/") ||
      v.mountPath === "/" ||
      v.mountPath.includes(",") ||
      v.mountPath.includes("..") ||
      mounts.has(v.mountPath)
    )
      throw new Error("Invalid volume mount");
    mounts.add(v.mountPath);
  }
  if (c.workerOwnedRuntime !== undefined && (!c.workerOwnedRuntime || typeof c.workerOwnedRuntime !== 'object' || Array.isArray(c.workerOwnedRuntime) || Object.keys(c.workerOwnedRuntime).sort().join(',') !== 'dockerfileDigest,receiptDigest,sourceDigest' || !Object.values(c.workerOwnedRuntime).every(value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/i.test(value)))) throw new Error('Invalid worker-owned runtime provenance');
  if (
    c.sourceRevision !== undefined &&
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(c.sourceRevision)
  )
    throw new Error("sourceRevision must be a full commit");
  if (c.sourceBuild !== undefined) {
    if (!c.sourceBuild || typeof c.sourceBuild !== 'object' || Array.isArray(c.sourceBuild)) throw new Error('Invalid source build binding');
    const capsule=c.sourceBuild.executionCapsule;
    const {digest:capsuleDigest,...capsuleBody}=capsule??{};
    if(capsule !== undefined && (!capsule || typeof capsule !== 'object' || capsule.kind!=='ExecutionCapsule' || capsule.version!==1 ||
      !/^sha256:[a-f0-9]{64}$/.test(capsuleDigest) || digest(capsuleBody)!==capsuleDigest || !Array.isArray(capsule.outputs) || !Array.isArray(capsule.materializations)))
      throw new Error('Invalid derived execution capsule binding');
    const artifact=capsule?.materializations?.find(candidate=>candidate?.kind==='oci-archive-v1');
    if (artifact !== undefined && (!artifact || typeof artifact !== 'object' ||
      typeof artifact.directory !== 'string' || !artifact.directory.startsWith('/') ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) || artifact.image!==c.image ||
      !/^sha256:[a-f0-9]{64}$/.test(artifact.archiveDigest) ||
      !Number.isSafeInteger(artifact.archiveBytes) || artifact.archiveBytes < 1))
      throw new Error('Invalid OCI execution-capsule materialization');
  }
  if (
    c.revisionProbe &&
    (!Array.isArray(c.revisionProbe.command) ||
      !c.revisionProbe.command.length ||
      c.revisionProbe.command.some((s) => typeof s !== "string") ||
      typeof c.revisionProbe.expected !== "string")
  )
    throw new Error("Invalid revision probe");
  const r = c.resources ?? {};
  for (const [key, min, max] of [
    ["memoryMb", 16, 65536],
    ["cpus", 0.1, 32],
    ["pids", 16, 4096],
    // /tmp is an explicit in-cell writable budget.  It is backed by the
    // component's cgroup memory and is never a host mount.
    ["tmpfsMb", 16, 32768],
  ])
    if (
      r[key] !== undefined &&
      (!Number.isFinite(r[key]) || r[key] < min || r[key] > max)
    )
      throw new Error(`Invalid resource ${key}`);
  if (r.tmpfsMb !== undefined && r.memoryMb !== undefined && r.tmpfsMb > r.memoryMb)
    throw new Error("tmpfsMb cannot exceed component memoryMb");
  if (
    c.health &&
    (!Array.isArray(c.health.command) ||
      !c.health.command.length ||
      c.health.command.some((s) => typeof s !== "string"))
  )
    throw new Error("Health requires command argv");
  if (c.health?.stdoutIncludes !== undefined &&
      (typeof c.health.stdoutIncludes !== 'string' || !c.health.stdoutIncludes.length ||
       Buffer.byteLength(c.health.stdoutIncludes) > 4096))
    throw new Error('Health stdoutIncludes requires 1..4096 bytes');
  if (c.health?.probeTimeoutMs !== undefined &&
      (!Number.isSafeInteger(c.health.probeTimeoutMs) || c.health.probeTimeoutMs < 100 || c.health.probeTimeoutMs > 60000))
    throw new Error('Health probeTimeoutMs requires 100..60000 milliseconds');
  // A deliberately closed launch surface: pack extensions cannot smuggle host mounts or privilege flags.
  const allowed = new Set([
    "id",
    "provides",
    "requiresCapabilities",
    "image",
    "imageRef",
    "command",
    "entrypoint",
    "init",
    "platform",
    "env",
    "ports",
    "volumes",
    "resources",
    "health",
    "user",
    "artifactDigest",
    "sourceBuild",
    "sourceRevision",
    "revisionProbe",
    "secretEnv",
    "networkAliases",
    "workerOwnedRuntime",
  ]);
  for (const key of Object.keys(c))
    if (!allowed.has(key))
      throw new Error(`Unsupported component field ${key}`);
}
function validateNetworkAliases(components) {
  const assigned = new Set(components.map(component => component.id.toLowerCase()));
  for (const component of components) for (const alias of component.networkAliases ?? []) {
    if (assigned.has(alias)) throw new Error('Network alias duplicates an alias or component ID');
    assigned.add(alias);
  }
}
export function startOrder(components, boundaries = []) {
  const providers = new Map(
      [...components, ...boundaries].flatMap((c) =>
        c.provides.map((p) => [p, c.id]),
      ),
    ),
    byId = new Map([...components, ...boundaries].map((c) => [c.id, c]));
  const componentIds = new Set(components.map((c) => c.id));
  const done = new Set(),
    active = new Set(),
    out = [];
  function visit(c) {
    if (done.has(c.id)) return;
    if (active.has(c.id)) throw new Error(`Dependency cycle at ${c.id}`);
    active.add(c.id);
    for (const cap of c.requiresCapabilities ?? []) {
      const id = providers.get(cap);
      if (byId.has(id)) visit(byId.get(id));
    }
    if (c.componentId && byId.has(c.componentId))
      visit(byId.get(c.componentId));
    active.delete(c.id);
    done.add(c.id);
    if (componentIds.has(c.id)) out.push(c.id);
  }
  for (const c of [...components].sort((a, b) => a.id.localeCompare(b.id)))
    visit(c);
  return out;
}
export function verifyPlan(plan) {
  if (plan?.apiVersion !== WORLD_API_VERSION || plan.kind !== "WorldPlan")
    throw new Error("Expected versioned WorldPlan");
  const copy = structuredClone(plan);
  delete copy.digest;
  if (digest(canonicalJson(copy)) !== plan.digest)
    throw new Error("Plan digest mismatch");
  const compiled = compileWorldSpec({
    apiVersion: WORLD_API_VERSION,
    kind: "WorldSpec",
    metadata: { name: plan.name },
    target: {
      workload: plan.workload,
      workloadPackDigest: plan.workloadPackDigest,
      revisions: plan.revisions,
    },
    isolationClass: plan.isolationClass,
    publicEgress: plan.publicEgress,
    components: plan.components,
    boundaries: plan.boundaries,
    claims: plan.claims,
  });
  for (const c of plan.components) {
    identifier(c.id, "component id");
    validateLaunch(c);
  }
  validateNetworkAliases(plan.components);
  if (
    canonicalJson(plan.startOrder) !==
    canonicalJson(startOrder(plan.components, plan.boundaries))
  )
    throw new Error("Plan start order does not cover its dependency graph");
  for (const kind of ["components", "boundaries"])
    if (
      canonicalJson(compiled[kind].map((item) => item.id)) !==
      canonicalJson(plan[kind].map((item) => item.id).sort())
    )
      throw new Error("Plan contains an undeclared or unselected dependency");
  return plan;
}
function freeze(x) {
  if (x && typeof x === "object") {
    Object.freeze(x);
    Object.values(x).forEach(freeze);
  }
  return x;
}

export function stateCompatibilityDigest(plan) {
  return digest(canonicalJson(stateContract(plan)));
}

function stateContract(plan) {
  const copy = structuredClone(plan);
  // Provider contracts and required operations remain bound here: an artifact
  // revision may change while restoring state, but its declared state semantics
  // and cross-provider entity mappings must not silently change.
  delete copy.digest;
  delete copy.revisions;
  delete copy.workloadPackDigest;
  for (const c of copy.components) {
    delete c.image;
    delete c.artifactDigest;
    delete c.sourceBuild;
    delete c.sourceRevision;
    if (c.revisionProbe) delete c.revisionProbe.expected;
  }
  return copy;
}

/** Explain compatibility without disclosing environment, credentials or provider data. */
export function compareStateContracts(sourcePlan, destinationPlan) {
  verifyPlan(sourcePlan); verifyPlan(destinationPlan);
  const sourceDigest=stateCompatibilityDigest(sourcePlan), destinationDigest=stateCompatibilityDigest(destinationPlan);
  const changes=[];let omitted=0;
  const escape=s=>s.replaceAll('~','~0').replaceAll('/','~1');
  const add=(pointer,kind)=>{if(changes.length<64)changes.push({pointer,kind});else omitted++;};
  const visit=(a,b,pointer)=>{
    if(canonicalJson(a)===canonicalJson(b))return;
    if(a===null||b===null||typeof a!=='object'||typeof b!=='object'||Array.isArray(a)!==Array.isArray(b)){add(pointer,'changed');return;}
    // Environment maps and provider entity data may contain private keys as well as values.
    if(pointer.endsWith('/env')||pointer.endsWith('/seed')||pointer.endsWith('/stateBindings')||pointer.endsWith('/providerContract')){add(pointer,'changed');return;}
    for(const key of [...new Set([...Object.keys(a),...Object.keys(b)])].sort()){
      const child=pointer+'/'+escape(key);
      if(!Object.hasOwn(a,key))add(child,'added');else if(!Object.hasOwn(b,key))add(child,'removed');else visit(a[key],b[key],child);
    }
  };
  visit(stateContract(sourcePlan),stateContract(destinationPlan),'');
  return freeze({kind:'StateContractComparison',compatible:sourceDigest===destinationDigest,sourcePlanDigest:sourcePlan.digest,destinationPlanDigest:destinationPlan.digest,sourceDigest,destinationDigest,changes,omitted,
    requiredAction:sourceDigest===destinationDigest?'verify-owned-checkpoint-archives':'explicit-state-migration-and-independent-validation',
    scope:'Declared contract comparison only. Compatible artifact changes do not prove application schema compatibility; this report never authorizes rewriting a checkpoint digest.'});
}
