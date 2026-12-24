const fs = require("node:fs");

// process.env.IGNORED in a comment is not a boundary.
const args = process.argv.slice(2);
const name = process.env.PW_NAME ?? "-";
let stdin = "";
try { stdin = fs.readFileSync(0, "utf8"); } catch { stdin = ""; }
let content = "-";
try { content = fs.readFileSync("input.txt", "utf8"); } catch { content = "-"; }
fs.writeFileSync("result.txt", `${name}:${content.trim()}`);
const now = Date.now();
const device = fs.openSync("/dev/urandom", "r");
const noise = Buffer.alloc(8);
fs.readSync(device, noise);
fs.closeSync(device);
console.log(`args=${args.join(",")}`);
console.log(`name=${name}`);
console.log(`stdin=${stdin.trim()}`);
console.log(`file=${content.trim()}`);
console.log(`now=${now}`);
console.log(`random=${noise.toString("hex")}`);
console.error("probe done");
process.exit(args[0] === "fail" ? 3 : 0);
