import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { privateMode } from "../host-platform.js";

/**
 * Create one durable host-only browser evidence key per run/phase. The target
 * workspace and evidence mount never receive this directory; crash recovery
 * can therefore revalidate old artifacts without putting the key in a receipt.
 */
export async function ensureBrowserLedgerKey(runDirectory: string): Promise<string> {
  return await ensureLedgerKey(runDirectory, "browser-ledger.key", "browser");
}

/** Private signer key for the host-owned World proxy. The World worker, target,
 * browser and model receive only signed receipts, never this path or key. */
export async function ensureWorldLedgerKey(runDirectory: string): Promise<string> {
  return await ensureLedgerKey(runDirectory, "world-ledger.key", "world");
}

/** Host signer for authd RPC receipts. The key is never inherited by authd. */
export async function ensureAuthLedgerKey(runDirectory: string): Promise<string> {
  return await ensureLedgerKey(runDirectory, "auth-ledger.key", "auth");
}

export async function ensureProofLedgerKey(runDirectory: string): Promise<string> {
  return await ensureLedgerKey(runDirectory, "proof-ledger.key", "proof");
}

async function ensureLedgerKey(runDirectory: string, filename: string, kind: "browser" | "world" | "auth" | "proof"): Promise<string> {
  const directory = join(runDirectory, "private"), path = join(directory, filename);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = await readFile(path).catch(() => null);
  if (existing) {
    await validate(path, existing, kind);
    return path;
  }
  try { await writeFile(path, randomBytes(32), { mode: 0o600, flag: "wx" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    await validate(path, await readFile(path), kind);
  }
  return path;
}

export function browserLedgerKeyPathForEvidence(evidenceDirectory: string): string {
  return join(dirname(evidenceDirectory), "private", "browser-ledger.key");
}

export function worldLedgerKeyPathForEvidence(evidenceDirectory: string): string {
  return join(dirname(evidenceDirectory), "private", "world-ledger.key");
}

export function authLedgerKeyPathForEvidence(evidenceDirectory: string): string {
  return join(dirname(evidenceDirectory), "private", "auth-ledger.key");
}

export function proofLedgerKeyPathForEvidence(evidenceDirectory: string): string {
  return join(dirname(evidenceDirectory), "private", "proof-ledger.key");
}

async function validate(path: string, bytes: Buffer, kind: "browser" | "world" | "auth" | "proof"): Promise<void> {
  const details = await lstat(path);
  if (!details.isFile() || details.isSymbolicLink() || bytes.length !== 32 || !privateMode(details)) throw new Error(`Persisted ${kind} ledger key is invalid or not private.`);
}
