import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { WorldRuntime } from "../src/core/runtime.mjs";
import { SecretStore } from "../src/core/secrets.mjs";
import { compileWorkloadPack } from "../src/core/workload.mjs";
const WIN_SKIP = process.platform === 'win32' ? 'needs POSIX symlinks, file modes or process groups (Linux or macOS); skipped on Windows' : false;
test("runtime passes scoped secrets only via private short-lived env file and redacts durable/API outputs", { skip: WIN_SKIP }, async (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "pw-runtime-secret-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const store = new SecretStore({
    directory: path.join(directory, "encrypted"),
    key: randomBytes(32),
  });
  t.after(() => store.close());
  const value = "synthetic-secret-to-redact-012345",
    ref = store.put({
      name: "api-token",
      value,
      scope: { namespace: "secret-demo" },
    }),
    image = "sha256:" + "a".repeat(64);
  let handlePath;
  const backend = {
    capabilities: () => ({
      isolationClasses: ["trusted-product"],
      features: [],
    }),
    resolve: async () => image,
    network: async () => {},
    create: async (_w, _c, _d, options) => {
      handlePath = options.secretEnvFile;
      assert.equal(fs.statSync(handlePath).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(handlePath, "utf8"), `API_TOKEN=${value}\n`);
      return "cell";
    },
    start: async () => {},
    inspect: async () => ({ State: { Running: true } }),
    endpoints: async () => ({}),
    exec: async () => ({
      exitCode: 0,
      stdout: `value ${value} complete`,
      stderr: `error ${value}`,
    }),
    destroy: async () => ({
      verified: true,
      residue: { containers: [], networks: [], volumes: [] },
    }),
  };
  const runtime = new WorldRuntime({ directory, backend, secretStore: store });
  const plan = compileWorkloadPack({
    apiVersion: "worlds.dev/v1alpha1",
    kind: "WorkloadPack",
    metadata: { name: "secret-demo" },
    revisions: { baseline: "a", candidate: "b" },
    components: [
      { id: "app", image, provides: ["app"], secretEnv: { API_TOKEN: ref } },
    ],
    claims: [{ id: "test", requiresCapabilities: ["app"] }],
  });
  const world = await runtime.create(plan);
  assert(!fs.existsSync(handlePath));
  const result = await runtime.exec(world.id, "app", ["print-secret"]);
  assert.equal(result.stdout, "value [REDACTED] complete");
  assert.equal(result.stderr, "error [REDACTED]");
  assert(!JSON.stringify(runtime.list()).includes(value));
  assert(
    !fs
      .readFileSync(path.join(directory, "worlds.json"), "utf8")
      .includes(value),
  );
  await runtime.destroy(world.id);
});
