import {verifyOwnedBrowserSimulation} from '@thewrkr/worlds/browser-simulation';
import {verifyBrowserActorReceipt} from '@thewrkr/worlds/browser-actor-receipt';
import { assuranceDigest } from "@thewrkr/worlds";
import { validateRepositoryBrowserInput, repositoryBrowserObservationMatches, repositoryBrowserOrigin } from "@thewrkr/worlds/repository-browser-proof";

import { validateRepositoryBrowserInteractions } from "@thewrkr/worlds/repository-browser-interactions";

const sha = /^sha256:[a-f0-9]{64}$/u;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
}

function sameOrigin(value: unknown, expected: string): boolean {
  if (typeof value !== "string" || value !== expected) return false;
  try { const parsed = new URL(value); return parsed.origin === value && (parsed.protocol === "http:" || parsed.protocol === "https:"); }
  catch { return false; }
}

/** A Worlds-owned browser observation earns proof authority only after
 * every accepted action, checkpoint, source coordinate and cleanup agrees. */
export function verifyBrowserReceipt(value: unknown, input: unknown, identity: {repositoryId:string;revision:string;requestId?:string;nodeId?:string;intentDigest?:string;hostBoot?:string;executionDeadline?:string;sourceAuthority?:{sourceAccessRef:string;grantGeneration:number}}, output: unknown,
  status: "passed" | "diverged"): {receiptDigest: string; verdict: "passed" | "diverged"} {
  const receipt = record(value), intended = record(input);
  if (!receipt || !intended) throw Error("Browser proof lacks its sealed receipt or reviewed input.");
  validateRepositoryBrowserInput(intended);
  validateRepositoryBrowserInteractions(intended, receipt);
  verifyBrowserActorReceipt(intended,receipt,identity);
  verifyOwnedBrowserSimulation(intended.simulation,receipt.simulation,repositoryBrowserOrigin(intended));
  const {digest, ...body} = receipt;
  const actions = intended.actions;
  const cleanup = record(receipt.cleanup), browser = record(cleanup?.browser), service = record(cleanup?.service);
  if (receipt.kind !== "WorldsBrowserReceipt" || receipt.version !== 1
    || receipt.controlIsolation !== "capability-authenticated-loopback-cdp-v1"
    || typeof receipt.id !== "string" || !uuid.test(receipt.id)
    || receipt.repositoryId !== identity.repositoryId || receipt.revision !== identity.revision
    || receipt.sourcePath !== intended.sourcePath || intended.revision !== identity.revision
    || receipt.inputDigest !== assuranceDigest(intended)
    || typeof receipt.artifactDigest !== "string" || !sha.test(receipt.artifactDigest)
    || typeof receipt.browserImage !== "string" || !sha.test(receipt.browserImage)
    || receipt.origin !== repositoryBrowserOrigin(intended) || !sameOrigin(receipt.origin, repositoryBrowserOrigin(intended))
    || typeof receipt.serviceId !== "string" || !uuid.test(receipt.serviceId)
    || typeof digest !== "string" || !sha.test(digest) || digest !== assuranceDigest(body)
    || !browser || browser.kind !== "WorldsBrowserCleanupObservation" || browser.version !== 1
    || browser.removed !== true
    || !service || service.kind !== "WorldsServiceCleanupReceipt" || service.version !== 1
    || service.id !== receipt.serviceId || service.revision !== identity.revision
    || service.status !== "closed" || typeof service.digest !== "string" || !sha.test(service.digest)
    || receipt.error !== null || !Array.isArray(actions) || !Array.isArray(receipt.actions)
    || receipt.actions.length !== actions.length || !Array.isArray(receipt.observations))
    throw Error("Browser receipt source identity, ownership, action membership, or cleanup differs.");
  for (let index = 0; index < actions.length; index++) {
    const event = record(receipt.actions[index]);
    if (!event || event.index !== index || event.actionDigest !== assuranceDigest(actions[index]))
      throw Error("Browser action differs from the reviewed sequence.");
  }
  const checkpoints = actions.flatMap((action, index) => record(action)?.action === "observe" ? [{index, expectation: record(action)?.expectation}] : []);
  if (receipt.observations.length !== checkpoints.length + 1)
    throw Error("Browser proof omitted a reviewed checkpoint or final observation.");
  let matches = true;
  for (let index = 0; index < receipt.observations.length; index++) {
    const observation = record(receipt.observations[index]);
    const expected = index < checkpoints.length ? checkpoints[index]!.expectation : intended.expectation;
    const stepIndex = index < checkpoints.length ? checkpoints[index]!.index : null;
    if (!observation || observation.stepIndex !== stepIndex || !record(expected)
      || assuranceDigest(observation.expectation) !== assuranceDigest(expected)
      || !sameOrigin(observation.origin, receipt.origin as string)
      || typeof observation.path !== "string" || !observation.path.startsWith("/"))
      throw Error("Browser observation differs from a reviewed checkpoint or owned origin.");
    const locator = record(observation.locator);
    if (observation.locator !== null && (!locator || !Number.isSafeInteger(locator.count)
      || Number(locator.count) < 0 || !Number.isSafeInteger(locator.visibleCount)
      || Number(locator.visibleCount) < 0 || Number(locator.visibleCount) > Number(locator.count)))
      throw Error("Browser locator facts are invalid.");
    matches = repositoryBrowserObservationMatches(observation, receipt.origin as string) && matches;
  }
  const verdict = matches ? "passed" : "diverged";
  if (status !== verdict || output !== matches)
    throw Error("Browser node verdict or output differs from its independently checked observations.");
  return {receiptDigest: digest as string, verdict};
}
