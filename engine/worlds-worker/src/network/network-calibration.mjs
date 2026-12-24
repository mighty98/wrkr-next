// Network calibration receipts: reading and persisting them. A current receipt upgrades a network stand-in from
// "simulated" to "calibrated" for exactly the cut it covers. Producing a receipt sends requests to the real
// provider with a stored credential: that probe is part of the wrkr cloud (ee/proof), not the open-source runner.
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { calibrationCoversCut, validateNetworkCalibrationReceipt } from "@thewrkr/worlds-contracts/network-calibration";
import { sealHostAdmission, verifyHostAdmission } from "@thewrkr/worlds-boundary/core/host-admission";

export const NETWORK_CALIBRATION_KEY_PURPOSE = 'network-calibration-receipt';
const RECORD = 'WorldsNetworkCalibrationRecord';
const FILE = /^network-calibration-([a-f0-9]{64})\.json$/u;
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Seal a receipt with this host's key and keep it in `directory`. */
export function persistNetworkCalibration({ directory, receipt, key }) {
  const checked = validateNetworkCalibrationReceipt(receipt);
  try {
    const root = resolve(directory);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const file = join(root, `network-calibration-${checked.digest.slice(7)}.json`), temporary = join(root, `.${randomUUID()}.tmp`);
    writeFileSync(temporary, JSON.stringify(sealHostAdmission({ kind: RECORD, version: 1, receipt: checked }, key)), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
    return file;
  } finally { key.fill(0); }
}

/** Every receipt in `directory` that this host sealed; anything else is ignored. */
export function loadNetworkCalibrations({ directory, key, limit = 256 }) {
  const receipts = [];
  try {
    let names = [];
    try { names = readdirSync(resolve(directory)).filter(name => FILE.test(name)).sort().slice(0, limit); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const name of names) {
      try {
        const file = join(resolve(directory), name), stat = lstatSync(file);
        if (!stat.isFile() || stat.size > 512 * 1024) continue;
        const body = verifyHostAdmission(JSON.parse(readFileSync(file, 'utf8')), key, 'Network calibration record');
        if (body.kind !== RECORD || body.version !== 1) continue;
        const receipt = validateNetworkCalibrationReceipt(body.receipt);
        if (`network-calibration-${receipt.digest.slice(7)}.json` === name) receipts.push(receipt);
      } catch {}
    }
    return receipts;
  } finally { key.fill(0); }
}

/** The current calibration of exactly this cut's stand-in, if this host holds one: the one valid longest. */
export function currentCalibration({ receipts, route, now }) {
  return receipts.filter(receipt => calibrationCoversCut(receipt, route, now)).sort((left, right) => left.validUntil < right.validUntil ? 1 : left.validUntil > right.validUntil ? -1 : 0)[0] ?? null;
}

