import { assuranceDigest } from "@thewrkr/worlds-core/assurance/assurance-intent";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { createAssuranceContainerLease } from "@thewrkr/worlds-worker/assurance/assurance-container-lease";
import { ensureHelperImage } from "@thewrkr/worlds-worker/container/helper-image";

const digest = value => `sha256:${createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex")}`;

/** Exact-commit, dependency-free Node module adapter. This is deliberately a
 * worker adapter: source bytes are copied into a temporary no-network
 * container and erased after the result is hashed. Imports require a
 * materialized product capsule and are therefore routed to the broader
 * runtime adapter rather than silently executing on the host. */
export function createNodeModuleAssuranceAdapter({ backend, timeoutMs = 30000 } = {}) {
  if (!backend || typeof backend.run !== "function") throw new Error("Node assurance adapter requires an owned OCI backend");
  return Object.freeze({ id: "node-module", roles: ["trigger", "observation"], maximumCode: "executed", maximumFidelity: "real", async execute({ source, input, signal }) {
    signal?.throwIfAborted();
    if (!input || typeof input.path !== "string" || !/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$)).+\.(?:m?js)$/u.test(input.path) || typeof input.exportName !== "string" || !/^[A-Za-z_$][\w$]*$/u.test(input.exportName) || !Array.isArray(input.arguments)) throw new Error("Node module proof input is not a bounded JavaScript module call");
    const module = execFileSync("git", ["-C", source.repository, "show", `${source.revision}:${input.path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024 });
    if (/(?:^|\n)\s*(?:import(?!\s+type\b)|export\s+.+\s+from)\b/u.test(module)) throw new Error("Node module has runtime imports and requires a materialized product runtime adapter");
    if (typeof backend.writeStdin !== "function") throw new Error("Owned OCI backend cannot write the active temporary filesystem");
    const name = `pw-assurance-${randomUUID()}`, image = await ensureHelperImage(backend);
    const invocation = `import * as m from '/tmp/module.mjs';const a=JSON.parse(process.argv[1]);const f=m[process.argv[2]];if(typeof f!=='function')throw Error('missing export');process.stdout.write(JSON.stringify(await f(...a)));`;
    const lease = await createAssuranceContainerLease({backend, source, name, ttlMs: Math.max(1000, timeoutMs + 30000)});
    try {
      await backend.run(["create", ...lease.createArguments, "--name", name, "--network", "none", "--read-only", "--tmpfs", "/tmp:rw,nosuid,nodev,noexec,size=32m", "--memory", "256m", "--memory-swap", "256m", "--cpus", "0.5", "--pids-limit", "64", "--entrypoint", "/bin/sleep", image, "30"]);
      signal?.throwIfAborted();
      await backend.run(["start", name]);
      await backend.writeStdin(["exec", "-i", name, "/bin/sh", "-c", "cat > /tmp/module.mjs"], Buffer.from(module));
      const output = await backend.run(["exec", name, "node", "-e", invocation, JSON.stringify(input.arguments), input.exportName], {timeout: timeoutMs, signal}); const parsed = JSON.parse(output);
      const evidence = {kind:"WorldsNodeExecutionEvidence",version:1,source:{repositoryId:source.repositoryId ?? null,revision:source.revision},path:input.path,exportName:input.exportName,image,moduleDigest:digest(module),outputDigest:assuranceDigest(parsed),network:"none"};
      return { status: "passed", output: parsed, outputDigest: digest(parsed), evidence, evidenceDigest: assuranceDigest(evidence) };
    } finally { await lease.close(); }
  }});
}
