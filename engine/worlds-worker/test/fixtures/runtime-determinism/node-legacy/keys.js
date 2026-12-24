const crypto = require("node:crypto");

// Every value below comes from Node's own clock or random sources.
const key = crypto.generateKeyPairSync("ed25519").publicKey.export({type: "spki", format: "der"});
const values = {
  bytes: crypto.randomBytes(8).toString("hex"),
  uuid: crypto.randomUUID(),
  int: crypto.randomInt(1000000),
  web: Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(8))).toString("hex"),
  key: crypto.createHash("sha256").update(key).digest("hex").slice(0, 16),
  math: Math.random(),
  now: Date.now(),
};
for (const [name, value] of Object.entries(values)) console.log(name + "=" + value);
