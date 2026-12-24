import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const umbrella = fileURLToPath(new URL("../../worlds/", import.meta.url));
const contracts = fileURLToPath(new URL("../", import.meta.url));
const names = ["world-fidelity", "boundary-inventory", "world-plan", "world-receipt", "isolation", "process-controls", "process-world", "composed-world", "world-composition", "service-world", "service-batch", "module-adapter", "module-world", "module-tier"];

test("world and isolation contracts are exported by the contracts package and by @thewrkr/worlds", async () => {
  const rootExports = JSON.parse(readFileSync(`${umbrella}package.json`, "utf8")).exports;
  const packageExports = JSON.parse(readFileSync(`${contracts}package.json`, "utf8")).exports;
  for (const name of names) {
    assert.deepEqual(rootExports[`./${name}`], { types: `./src/${name}.d.mts`, default: `./src/${name}.mjs` });
    assert.deepEqual(packageExports[`./${name}`], { types: `./src/${name}.d.mts`, default: `./src/${name}.mjs` });
    for (const target of Object.values(rootExports[`./${name}`])) assert.ok(existsSync(`${umbrella}${target}`), target);
    const viaPackage = await import(`@thewrkr/worlds-contracts/${name}`);
    const direct = await import(`../src/${name}.mjs`);
    assert.equal(viaPackage, direct);
    const viaUmbrella = await import(`@thewrkr/worlds/${name}`);
    for (const key of Object.keys(direct)) assert.equal(viaUmbrella[key], direct[key], `${name}.${key}`);
  }
});
