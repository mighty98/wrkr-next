#!/usr/bin/env node
import { readFile, open } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { ownedByCurrentUser, privateMode } from "./host-platform.js";
import { startAssuranceSpineServer, type LocalSpineCapability } from "./service/assurance-spine-server.js";
import { WorldsDaemonClient } from './service/worlds-daemon.js';
import { createGcpCandidateBoundsProvider, createGcpOperatorBoundsProvider } from './service/gcp-operator-bounds.js';
import { createGcloudResourceControl } from './service/gcp-resource-fence.js';
import { GcpSharedHostBudget } from './service/gcp-shared-host-budget.js';
import { createGcloudN4Control, loadOperatorGcpN4Config, readPublishedGcpN4Pin } from './service/gcp-n4-provisioner.js';
import { readGcloudLoggingRiskInventory } from './service/gcp-logging-fence.js';
import type { GcpPinnedShape } from './service/gcp-physical-bounds.js';
import type { PhysicalCostBoundsProvider } from './service/physical-cost-bridge.js';
import type {CandidateBoundsProvider} from './service/physical-candidate-lease.js';
import {CandidateProjectionReservationLedger} from './service/candidate-projection-reservation.js';

const args = process.argv.slice(2);
if (args[0] !== "assurance-spine") {
  console.error("Usage: resolve assurance-spine --config SPINE_CONFIG.json [--port PORT]");
  process.exit(2);
}
const option = (name: string): string | undefined => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const input = option("--config");
if (!input) throw new Error("assurance-spine requires --config.");
const raw = JSON.parse(await readFile(resolve(input), "utf8")) as Record<string, unknown>;
if (!raw || Array.isArray(raw) || typeof raw.token !== "string" || typeof raw.receiptKeyBase64 !== "string" || !Array.isArray(raw.capabilities)) throw new Error("Spine config requires token, receiptKeyBase64, and capabilities.");
const receiptKey = Buffer.from(raw.receiptKeyBase64, "base64");
if (receiptKey.length < 32) throw new Error("Spine receipt key must contain at least 32 bytes.");
const worlds = raw.worlds as Record<string, unknown> | undefined;
if (worlds && (typeof worlds.origin !== "string" || typeof worlds.token !== "string" || typeof raw.stateDirectory !== "string")) throw new Error("Worlds-backed spine requires stateDirectory and worlds origin/token.");
const monetary = raw.physicalCost as Record<string, unknown> | undefined;
const localOperatorFundedProofs = raw.localOperatorFundedProofs === true;
if (raw.localOperatorFundedProofs !== undefined && raw.localOperatorFundedProofs !== true)
  throw Error('localOperatorFundedProofs must be an explicit true setting.');
let physicalCost: {tariffsFile:string;signingKey:Uint8Array;issuerToken:string;recorderToken:string;boundsProvider:PhysicalCostBoundsProvider;
  candidate?:{privateKeyPem:string;boundsProvider:CandidateBoundsProvider;projection:CandidateProjectionReservationLedger}}|undefined;
let physicalBudget: GcpSharedHostBudget | undefined;
let candidateProjection:CandidateProjectionReservationLedger|undefined;
if(monetary){
  if(typeof monetary.tariffsFile!=='string'||typeof monetary.signingKeyFile!=='string'||typeof monetary.issuerToken!=='string'||typeof monetary.recorderToken!=='string')throw Error('Physical cost configuration requires operator tariff and signing-key files plus distinct issuer and recorder tokens.');
  const file=await open(monetary.signingKeyFile,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const info=await file.stat();
    if(!info.isFile()||info.size!==32||!privateMode(info)||!ownedByCurrentUser(info))throw Error('Physical cost signing key must be a private 32-byte file.');
    if (!worlds || typeof worlds.origin !== 'string' || typeof worlds.token !== 'string') throw Error('GCP physical cost control requires an authenticated Worlds daemon.');
    const gcp=monetary.gcp as Record<string,unknown> | undefined;
    if(!gcp||Array.isArray(gcp)||typeof gcp.pinnedFile!=='string'||typeof gcp.provisionerConfigFile!=='string'
      ||typeof gcp.baseManifestSha256!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(gcp.baseManifestSha256)
      ||typeof gcp.baseRootfsSparseDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(gcp.baseRootfsSparseDigest)
      ||!Number.isSafeInteger(gcp.riskCollateralMicros)||Number(gcp.riskCollateralMicros)<1)
      throw Error('GCP physical cost control requires the deployed N4 provisioner, immutable VM pin, reusable-base artifact pins, and operator risk collateral per attempt.');
    const provisioner=await loadOperatorGcpN4Config(gcp.provisionerConfigFile);
    const pinned=await readPublishedGcpN4Pin(gcp.pinnedFile) as GcpPinnedShape;
    if(provisioner.pinFile!==gcp.pinnedFile||provisioner.fenceDirectory!==gcp.fenceDirectory||provisioner.fundingFile!==gcp.hostFundingFile||provisioner.tariffsFile!==monetary.tariffsFile
      ||Object.entries(provisioner.shape).some(([key,value])=>(pinned as unknown as Record<string,unknown>)[key]!==value))throw Error('GCP provisioner, operator funding, and published exact VM pin differ.');
    physicalBudget=await GcpSharedHostBudget.open(gcp.fenceDirectory,createGcloudResourceControl(),{fundingFile:gcp.hostFundingFile,tariffsFile:monetary.tariffsFile});
    const cloud=createGcloudN4Control();
    const client=new WorldsDaemonClient({origin:worlds.origin,token:worlds.token});
    const boundsInput={pinned,budget:physicalBudget,riskCollateralMicros:gcp.riskCollateralMicros as number,
      basePins:{manifestSha256:gcp.baseManifestSha256,rootfsSparseDigest:gcp.baseRootfsSparseDigest},
      loggingScope:{network:provisioner.network,subnet:provisioner.subnet},
      readLoggingFence:()=>readGcloudLoggingRiskInventory({projectId:pinned.projectId,zone:pinned.zone,
        network:provisioner.network,subnet:provisioner.subnet}),
      readBaseReadiness:(scope:Parameters<PhysicalCostBoundsProvider>[0])=>client.baseArtifactReadiness({tenantId:scope.tenantId,repositoryId:scope.repositoryId,
        sourceAccessRef:scope.sourceAccessRef,grantGeneration:scope.grantGeneration}),
      readInstance:async(exact:GcpPinnedShape)=>{await cloud.verifyLive(provisioner,{...provisioner.shape,instanceId:exact.instanceId});return cloud.readInstance({...provisioner.shape,instanceId:exact.instanceId})},
      readHostCap:(scope:Parameters<PhysicalCostBoundsProvider>[0])=>client.request('POST','/v1/assurance/physical-host-cap-readiness',{
        tenantId:scope.tenantId,repositoryId:scope.repositoryId,sourceAccessRef:scope.sourceAccessRef,grantGeneration:scope.grantGeneration,
        attemptId:scope.attemptId,leaseId:scope.leaseId,expiresAt:scope.expiresAt,
      })};
    let candidate:{privateKeyPem:string;boundsProvider:CandidateBoundsProvider;projection:CandidateProjectionReservationLedger}|undefined;
    if(monetary.candidate!==undefined){
      const config=monetary.candidate as Record<string,unknown>;
      if(!config||Array.isArray(config)||Object.keys(config).sort().join(',')!=='privateKeyFile'
        ||typeof config.privateKeyFile!=='string'||!isAbsolute(config.privateKeyFile)
        ||typeof raw.stateDirectory!=='string')throw Error('Paid candidate issuer requires a private Ed25519 key and dedicated projection volume.');
      const keyFile=await open(config.privateKeyFile,constants.O_RDONLY|constants.O_NOFOLLOW);
      let privateKeyPem:string;
      try{
        const stat=await keyFile.stat();
        if(!stat.isFile()||stat.size<64||stat.size>16_384||!privateMode(stat)
          ||!ownedByCurrentUser(stat))throw Error('Candidate issuer key file is not private and bounded.');
        privateKeyPem=await keyFile.readFile({encoding:'utf8'});
      }finally{await keyFile.close()}
      candidateProjection=await CandidateProjectionReservationLedger.open(raw.stateDirectory);
      candidate={privateKeyPem,boundsProvider:createGcpCandidateBoundsProvider(boundsInput),projection:candidateProjection};
    }
    physicalCost={tariffsFile:monetary.tariffsFile,signingKey:await file.readFile(),issuerToken:monetary.issuerToken,recorderToken:monetary.recorderToken,
      boundsProvider:createGcpOperatorBoundsProvider(boundsInput),...(candidate?{candidate}:{})};
  }catch(error){candidateProjection?.close();physicalBudget?.close();throw error}
  finally{await file.close();}
}
let server;
try {
  server = await startAssuranceSpineServer({ host: typeof raw.host === "string" ? raw.host : "127.0.0.1", port: typeof raw.port === "number" ? raw.port : Number(option("--port") ?? 8791), token: raw.token, receiptKey, capabilities: raw.capabilities as LocalSpineCapability[], ...(typeof raw.provisioningToken==='string'?{provisioningToken:raw.provisioningToken}:{}), ...(typeof raw.stateDirectory === "string" ? { stateDirectory: raw.stateDirectory } : {}), ...(raw.frontierMaxConcurrentScopes===undefined?{}:{frontierMaxConcurrentScopes:raw.frontierMaxConcurrentScopes as number}), ...(worlds ? { worlds: { origin: worlds.origin as string, token: worlds.token as string, ...(worlds.assuranceTimeoutMs === undefined ? {} : { assuranceTimeoutMs: worlds.assuranceTimeoutMs as number }), ...(worlds.transportTimeoutMs === undefined ? {} : { transportTimeoutMs: worlds.transportTimeoutMs as number }) } } : {}),...(physicalCost?{physicalCost}:{}),...(localOperatorFundedProofs?{localOperatorFundedProofs:true}:{}) });
} catch(error) { candidateProjection?.close();physicalBudget?.close(); throw error; }
server.once('close',()=>{candidateProjection?.close();physicalBudget?.close()});
const address = server.address();
console.log(JSON.stringify({ kind: "resolve-assurance-spine", url: typeof address === "object" && address ? `http://${address.address}:${address.port}` : null }));
let stopping = false;
const stop = () => { if (!stopping) { stopping = true; server.close(); } }; process.once("SIGINT", stop); process.once("SIGTERM", stop);
// Windows never delivers SIGTERM (termination there is unconditional), so the
// same drain must be reachable through Ctrl+Break and, for a supervisor that
// spawned us with an IPC channel, an explicit shutdown message. The channel is
// unref'd so it never keeps a drained server alive.
if (process.platform === "win32") process.once("SIGBREAK", stop);
if (typeof process.send === "function") {
  process.on("message", (message: unknown) => { if ((message as { type?: unknown } | null)?.type === "shutdown") stop(); });
  process.channel?.unref();
}
