const crypto = require("node:crypto");

// Every value below comes from Node's own clock or random sources, through the functions a Node before OpenSSL 3 still answers from the world.
const values = {
  bytes: crypto.randomBytes(8).toString("hex"),
  uuid: crypto.randomUUID(),
  int: crypto.randomInt(1000000),
  web: Buffer.from(crypto.webcrypto.getRandomValues(new Uint8Array(8))).toString("hex"),
  fill: crypto.randomFillSync(Buffer.alloc(8)).toString("hex"),
  math: Math.random(),
  now: Date.now(),
};
for (const [name, value] of Object.entries(values)) console.log(name + "=" + value);
