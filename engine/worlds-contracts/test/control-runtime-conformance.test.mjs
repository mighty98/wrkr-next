import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createControls } from "../src/controls.mjs";
import { behaviourCatalog, checkVectorShape, loadVectors, runVector } from "./control-runtime-vectors.mjs";

const vectors = loadVectors();
const catalog = JSON.parse(readFileSync(behaviourCatalog, "utf8"));

test("the vector suite covers every catalogued control-runtime behaviour", () => {
  assert.ok(vectors.length >= 30);
  const covered = new Set(vectors.flatMap(({ vector }) => vector.covers));
  const catalogued = Object.keys(catalog.behaviours);
  assert.deepEqual(catalogued.filter((id) => !covered.has(id)), [], "every behaviour has a vector");
  assert.deepEqual([...covered].filter((id) => !catalogued.includes(id)), [], "every covered id is catalogued");
});

for (const { name, vector } of vectors) {
  test(`control-runtime vector ${name}`, async (t) => {
    assert.deepEqual(checkVectorShape(name, vector), []);
    const { failures, audit } = await runVector(vector, createControls);
    if (failures.length) t.diagnostic(`actual audit: ${JSON.stringify(audit)}`);
    assert.deepEqual(failures.filter((failure) => !failure.startsWith("audit differs")), [], "step expectations");
    assert.deepEqual(audit, vector.expectedAudit);
  });
}
