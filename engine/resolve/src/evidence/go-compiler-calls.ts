import {validateGoNominatedInstanceRoots,type GoNominatedInstanceRoots} from '@thewrkr/worlds/go-nominated-instance-roots';
import {goDeclarationIdentitiesSchema,verifyGoDeclarationIdentities} from './go-declaration-identities.js';
import {goSourceWorld,inheritedGoSourceWorld} from './go-source-world.js';
import {goLiteralCallablesSchema,verifyGoLiteralCallables,type GoLiteralCallables} from './go-literal-callables.js';
import {goCallableDeclarationAuthority,goCallableInstanceKey,goCallableRequiresInstantiation,validateGoNativeInstanceContext} from "@thewrkr/worlds/go-call-instantiation";
import {validateGoReceiverAdjustment,type GoReceiverAdjustment} from "@thewrkr/worlds/go-receiver-adjustment";
import {goInstantiatedEffectsSchema,verifyGoInstantiatedEffects,type GoInstantiatedEffects} from "./go-instantiated-effects.js";
import {goCompilerInstantiationRegistry,type GoCallInstantiationIndex} from "./go-call-instantiation.js";
import { goBindingActualInputs, goBindingFormalInputs, goVariadicInputSteps, validateGoVariadicPack } from "@thewrkr/worlds/go-variadic-pack";
import {validateGoNativeCompilerAuthority} from "@thewrkr/worlds/go-native-evaluation-observation";
import {retainGoCoordinateAuthority} from './go-historical-coordinates.js';
import { decodeGoSourceTraceFrames } from "@thewrkr/worlds/go-source-trace-transport";
import { iterateGoObservedCalls, type GoObservedCall, type GoObservedCallGroups } from "@thewrkr/worlds/go-observed-calls";
import { verifyGoApplicationBuildPremise, type GoApplicationBuildPremise } from '@thewrkr/worlds/go-application-build-premise';
import { verifyGoStartupPremise } from './go-startup-premise.js';
import { verifyGoCompilerEvidenceImage } from './go-compiler-evidence-image.js';
import type { StartupPremiseReceipt } from '@thewrkr/worlds/startup-premise';
import { deriveGoCarrierWriterCandidates } from '@thewrkr/worlds/go-carrier-flow';
import { validateGoCarrierWriterFrontier, type GoCarrierWriterSearchFrontier } from '@thewrkr/worlds/go-carrier-writer-frontier';
import { goCarrierFlowProjectionSchema, verifyGoCarrierFlowProjection } from "./go-carrier-flow.js";
import { goEvaluationProjectionSchema, verifyGoEvaluationProjection,goEvaluationPhysicalCallKey,goNativeInstanceContextSchema,type GoEvaluationProjection } from "./go-evaluation-provenance.js";
import { goSourceCoordinatesSchema } from "./go-source-coordinates.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { verifyGoSpawnedWork, type GoSpawnedWork } from "@thewrkr/worlds/request-source-execution";
import { goDependencyProjectionSchema, verifyGoDependencyProjection } from "./go-dependency-inventory.js";
import { goRepositoryEffectsProjectionSchema, goEffectRegistry, goEffectReferenceKey, goRepositoryDependencyFrontier, verifyGoRepositoryEffects, type GoEffectReference, type GoCommonFunctionEffect } from "./go-repository-effects.js";

import { goDependencyInitializationProjectionSchema, verifyGoDependencyInitialization } from "./go-dependency-initialization.js";

const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const sourcePath = z.string().min(1).max(4096).refine(value => !value.startsWith("/") && !/[\\\0\r\n]/u.test(value) && value.split("/").every(part => part !== "" && part !== "." && part !== ".."));
const coordinate = z.number().int().positive();
const symbol = z.object({ sourceKind: z.literal("package-initializer").optional(), id: z.string().min(1), path: sourcePath, name: z.string().min(1), startLine: coordinate, endLine: coordinate });
const call = z.object({ owner: z.string().min(1), path: sourcePath, line: coordinate, column: coordinate, kind: z.enum(["direct", "builtin", "interface-dispatch", "dynamic-function"]), execution:z.enum(["goroutine","deferred"]).optional(), target: z.string().min(1).optional() }).strict();
const formalInput = z.discriminatedUnion("kind", [z.object({ kind: z.literal("receiver") }).strict(), z.object({ kind: z.literal("argument"), index: z.number().int().nonnegative() }).strict()]);
const bindingRoot = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("package"), id: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("formal"), id: z.string().min(1), owner: z.string().min(1), formalKind: z.enum(["receiver", "argument"]), index: z.number().int().nonnegative().optional() }).strict(),
  z.object({ kind: z.literal("local"), id: z.string().min(1), owner: z.string().min(1) }).strict(),
  z.object({ kind: z.literal("unknown") }).strict(),
]);
const expressionRange = { startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), line: coordinate, column: coordinate, endLine: coordinate, endColumn: coordinate };
const bindingSiteSchema = z.object({
  receiverAdjustment:z.custom<GoReceiverAdjustment>(value=>{try{validateGoReceiverAdjustment(value);return true;}catch{return false;}}).optional(),
  nativeInstanceContext:goNativeInstanceContextSchema.optional(),
    owner: z.string().min(1), path: sourcePath, target: z.string().min(1), ...expressionRange,
    actuals: z.array(z.object({ ...expressionRange, type: z.string().min(1).max(2048) }).strict()).max(64),
    inputs: z.array(z.object({ formal: formalInput, actualIndex: z.number().int().nonnegative(), passing: z.enum(["value", "implicit-address", "implicit-deref", "unknown"]), storage: z.enum(["reference-bearing", "value-only", "unknown"]), root: bindingRoot, packageRoots: z.array(z.string().min(1)), unknowns: z.array(z.string().min(1)) }).strict()).max(64),
    selection: z.object({ kind: z.enum(["method-value", "method-expression"]), index: z.array(z.number().int().nonnegative()).max(16), indirect: z.boolean() }).strict().optional(), unknowns: z.array(z.string().min(1)),
  }).strict();
const resultStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("deref") }).strict(),
  z.object({ kind: z.literal("field"), package: z.string().max(4096), ownerType: z.string().min(1).max(2048), name: z.string().min(1), index: z.array(z.number().int().nonnegative()).min(1).max(16) }).strict(),
  z.object({ kind: z.literal("element"), container: z.enum(["slice", "map", "array"]) }).strict(),
]);
const callerWitness = z.object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: coordinate, endLine: coordinate, startColumn: coordinate, endColumn: coordinate }).strict();
const localResultWitness = z.object({ id: z.string().min(1), definition: callerWitness, initializer: callerWitness }).strict();
const resultCallReference = z.object({ owner: z.string().min(1), path: sourcePath, startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), target: z.string().min(1) }).strict();
const resultOrigin = resultCallReference.extend({ resultIndex: z.number().int().nonnegative().max(63), steps: z.array(resultStep).max(8), viaLocals: z.array(localResultWitness).max(64) }).strict();
const bindingSiteV2Schema = bindingSiteSchema.extend({
  variadicPack: z.object({kind:z.literal("GoVariadicPack"),version:z.literal(1),formal:z.object({kind:z.literal("argument"),index:z.number().int().nonnegative()}).strict(),sliceType:z.string().min(1).max(2048),elementType:z.string().min(1).max(2048),sliceTypeKey:digest.optional(),elementTypeKey:digest.optional(),allocation:z.enum(["fresh","nil"]),length:z.number().int().nonnegative().max(64),elements:z.array(bindingSiteSchema.shape.inputs.element.omit({formal:true}).extend({resultOrigins:z.array(resultOrigin).max(64),conversion:z.enum(["identity","assignable"])}).strict()).max(64)}).strict().optional(),
  resultCount: z.number().int().nonnegative().max(64),
  resultStorage: z.array(z.object({ index: z.number().int().nonnegative().max(63), storage: z.enum(["value-only", "reference-bearing", "unknown"]), type: z.string().min(1).max(2048) }).strict()).max(64),
  resultUse: z.object({ version: z.literal(1), complete: z.literal(false), useCoverage: z.enum(["complete-syntactic", "partial"]),
    writes: z.array(z.object({ resultIndex: z.number().int().nonnegative().max(63), steps: z.array(resultStep).max(8), mode: z.enum(["write", "read-write"]), witness: callerWitness, viaLocals: z.array(localResultWitness).max(64), unknowns: z.array(z.string().min(1)) }).strict()).max(256), unknowns: z.array(z.string().min(1)),
  }).strict(),
  inputs: z.array(bindingSiteSchema.shape.inputs.element.extend({ resultOrigins: z.array(resultOrigin).max(64) }).strict()).max(64),
}).strict();
export type GoBindingSite = z.infer<typeof bindingSiteSchema> | z.infer<typeof bindingSiteV2Schema>;
const callBindingsSchema = z.object({
  kind: z.literal("GoCallBindings"), version: z.literal(1), scope: z.literal("typed-formal-actual-may-alias-v1"), complete: z.literal(false), truncated: z.boolean(), omittedSites: z.number().int().nonnegative(),
  sites: z.array(bindingSiteSchema).max(8192),
}).strict();
const shardDescriptorSchema = z.object({ digest, bytes: z.number().int().positive().max(262144), sites: z.number().int().positive().max(64) }).strict();
const bindingShardIndexSchema = z.object({
  kind: z.literal("GoCallBindingShardIndex"), version: z.literal(1), scope: z.literal("typed-formal-actual-may-alias-v1"), complete: z.literal(false), truncated: z.boolean(), omittedSites: z.number().int().nonnegative(), omittedOwners: z.number().int().nonnegative(), writerIndexTruncated: z.boolean(),
  limits: z.object({ maxShardBytes: z.literal(262144), maxSitesPerShard: z.literal(64), maxStoredBytes: z.literal(16777216), maxStoredSites: z.literal(16384), maxOwners: z.literal(4096), maxShards: z.literal(4096), maxIndexBytes: z.literal(2097152) }).strict(),
  owners: z.array(z.object({ owner: z.string().min(1), path: sourcePath, sourceDigest: digest, startLine: coordinate, endLine: coordinate, directSites: z.number().int().nonnegative(), retainedSites: z.number().int().nonnegative(), omittedSites: z.number().int().nonnegative(), unresolvedSites: z.number().int().nonnegative(), shards: z.array(shardDescriptorSchema).max(4096) }).strict()).max(4096),
  packageRootWriters: z.array(z.object({ variable: z.string().min(1), owner: z.string().min(1), shards: z.array(digest).max(4096) }).strict()),
}).strict();
const bindingShardSchema = z.object({ kind: z.literal("GoCallBindingShard"), version: z.literal(1), scope: z.literal("typed-formal-actual-may-alias-v1"), complete: z.literal(false), compiler: z.string().min(1), target: z.string().min(1), owner: z.string().min(1), path: sourcePath, sourceDigest: digest, sites: z.array(bindingSiteSchema).min(1).max(64) }).strict();
const bindingShardEvidenceSchema = z.object({ index: bindingShardIndexSchema, loaded: z.array(z.object({ digest, json: z.string().min(1).max(262144) }).strict()).max(4096), required: z.array(digest).max(4096), unread: z.array(z.object({ digest, reason: z.enum(["budget", "read-failed"]) }).strict()).max(4096), complete: z.literal(false), unreadWriterCandidates: z.array(z.object({ owner: z.string().min(1), variable: z.string().min(1), shards: z.array(digest).max(4096) }).strict()) }).strict();
const bindingShardIndexV2Schema = bindingShardIndexSchema.extend({ version: z.literal(2), owners: z.array(bindingShardIndexSchema.shape.owners.element.extend({ hasResultLinks: z.boolean() }).strict()).max(4096) }).strict();
const bindingShardV2Schema = bindingShardSchema.extend({ version: z.literal(2), sites: z.array(bindingSiteV2Schema).min(1).max(64) }).strict();
const carrierWriterFrontierSchema = z.unknown().transform((value,ctx):GoCarrierWriterSearchFrontier => {
  try { return validateGoCarrierWriterFrontier(value); }
  catch { ctx.addIssue({code:"custom",message:"Invalid bounded carrier writer frontier."}); return z.NEVER; }
});
const bindingShardEvidenceV2Schema = bindingShardEvidenceSchema.extend({ index: bindingShardIndexV2Schema, carrierWriterFrontier: carrierWriterFrontierSchema.optional() }).strict();
const inputCallWriteSchema = z.object({ owner: z.string().min(1), variable: z.string().min(1), path: sourcePath, line: coordinate, column: coordinate, startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive() }).strict();
const resultCallWriteSchema = inputCallWriteSchema.extend({
  producer: z.object({ call: resultCallReference, resultIndex: z.number().int().nonnegative().max(63) }).strict(),
  sink: z.discriminatedUnion("kind", [z.object({ kind: z.literal("store"), useIndex: z.number().int().nonnegative().max(255) }).strict(), z.object({ kind: z.literal("call"), call: resultCallReference, formal: formalInput, effectWriteIndex: z.number().int().nonnegative().nullable() }).strict()]),
  transfers: z.array(z.object({ call: resultCallReference, resultIndex: z.number().int().nonnegative().max(63), function: z.string().min(1), aliasIndex: z.number().int().nonnegative().max(255) }).strict()).min(1).max(16),
  certificates: z.array(z.object({ function: z.string().min(1), aliasIndex: z.number().int().nonnegative().max(255), witness: z.object({ startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), startLine: coordinate, endLine: coordinate }).strict() }).strict()).min(1).max(256),
  certainty: z.literal("possible"),
}).strict();
const resultCallWriteV2Schema = resultCallWriteSchema.extend({
  transfers: z.array(resultCallWriteSchema.shape.transfers.element.extend({ domain: z.enum(["repository", "dependency"]), authority: z.enum(["repository-effects", "dependency-effects"]) }).strict()).min(1).max(16),
  certificates: z.array(resultCallWriteSchema.shape.certificates.element.extend({ domain: z.enum(["repository", "dependency"]), authority: z.enum(["repository-effects", "dependency-effects"]) }).strict()).min(1).max(256),
  sink: z.discriminatedUnion("kind", [z.object({ kind: z.literal("store"), useIndex: z.number().int().nonnegative().max(255) }).strict(), z.object({ kind: z.literal("call"), call: resultCallReference, formal: formalInput, effectWriteIndex: z.number().int().nonnegative().nullable(), effectDomain: z.enum(["repository", "dependency"]).nullable(), effectAuthority: z.enum(["repository-effects", "dependency-effects"]).nullable() }).strict()]),
}).strict();
export type GoResultCallWrite = z.infer<typeof resultCallWriteSchema> | z.infer<typeof resultCallWriteV2Schema>;
const observedCall = z.object({owner:z.string(),target:z.string(),path:sourcePath,line:coordinate,columns:z.array(coordinate),stackIndex:z.number().int().nonnegative(),calleeFrame:z.number().int().nonnegative(),callerFrame:z.number().int().nonnegative(),externalFrames:z.number().int().nonnegative()});
const observedStack = z.object({source:z.object({path:sourcePath,line:coordinate}),frames:z.array(z.object({scope:z.enum(["repository","external"]),path:z.string(),line:coordinate})).max(256)});
const rawFrame = z.object({ function: z.string().min(1).max(4096), path: z.string().min(1).max(4096), line: z.number().int().nonnegative() }).strict();
const physicalFrame = z.discriminatedUnion("scope", [
  z.object({ scope: z.literal("repository"), function: z.string().min(1).optional(), path: sourcePath, line: coordinate, raw: rawFrame, mapping: z.object({ status: z.enum(["unique", "entry-token"]), sourceDigest: digest }).strict() }).strict(),
  z.object({ scope: z.literal("external"), function: z.string().min(1).optional(), path: z.string().min(1).max(4096), line: z.number().int().nonnegative(), raw: rawFrame }).strict(),
  z.object({ scope: z.literal("unresolved"), function: z.string().min(1).optional(), path: z.string().min(1).max(4096), line: z.number().int().nonnegative(), raw: rawFrame, mapping: z.object({ status: z.enum(["ambiguous", "unmapped"]) }).strict() }).strict(),
]);
const coordinateGap = z.object({ request: z.number().int().nonnegative(), source: z.object({ path: sourcePath, line: coordinate }).strict().optional(), frame: rawFrame, reason: z.enum(["ambiguous", "unmapped"]) }).strict();
const physicalStack = observedStack.extend({ source: z.object({path:sourcePath,line:coordinate,entryId:z.string().regex(/^[a-f0-9]{64}$/u),sourceDigest:digest}), request: z.number().int().nonnegative(), frames: z.array(physicalFrame).max(256) });
const traceV1 = z.object({ kind: z.literal("GoRequestSourceTrace"), version: z.literal(1).optional(), revision: z.string(), image: digest, compiler: z.string(), requestDigest: digest, traceId: z.string(), sessionId: z.string(), instrumentationDigest: digest.optional(),
  executed: z.array(z.object({ path: sourcePath, line: coordinate })), observedStacks: z.array(observedStack).optional(),
  requests: z.array(z.object({ ordinal: z.number().int().nonnegative(), goroutine: z.string() })).optional(), spawnedWork: z.unknown().optional(),
});
const traceV2 = traceV1.extend({ version: z.literal(2), sourceCoordinates: goSourceCoordinatesSchema, catalogDigest: digest, sourceInventoryDigest: digest, sourceDigests: z.record(sourcePath, digest), coordinateGaps: z.array(coordinateGap).max(10000),
  executed: z.array(z.object({ path: sourcePath, line: coordinate, request: z.number().int().nonnegative(), entryId: z.string().regex(/^[a-f0-9]{64}$/u), sourceDigest: digest })), observedStacks: z.array(physicalStack),
});
const stateAccess = z.object({ owner: z.string().min(1), variable: z.string().min(1), path: sourcePath, line: coordinate, column: coordinate, mode: z.enum(["read", "write", "read-write", "reachable-write", "address"]) });
const directStateSchema = z.object({
  kind: z.literal("GoDirectStateFacts"), version: z.literal(1), scope: z.literal("typed-direct-package-state-v1"), causalCompleteness: z.literal(false),
  variables: z.array(z.object({ id: z.string().min(1), package: z.string().min(1), name: z.string().min(1), path: sourcePath.optional(), line: coordinate.optional(), column: coordinate.optional() })).max(100000),
  accesses: z.array(stateAccess).max(500000),
  aliases: z.array(z.object({ owner: z.string().min(1), from: z.string().min(1), to: z.string().min(1), path: sourcePath, line: coordinate, column: coordinate })).max(500000).optional(),
  packages: z.array(z.object({ package: z.string().min(1), imports: z.array(z.string()), zeroInitializers: z.array(z.string()), variableInitializers: z.array(z.object({ owner: z.string(), variables: z.array(z.string()) })), functionInitializers: z.array(z.string()) })).max(4096),
  gaps: z.array(z.object({ owner: z.string(), path: sourcePath, line: coordinate, column: coordinate, reason: z.enum(["indirect-assignment-requires-alias-model", "indirect-increment-requires-alias-model", "address-escape-requires-alias-model", "builtin-mutation-requires-alias-model"]) })).max(500000),
});
const argumentCopyWitness = z.object({
  owner: z.string().min(1), path: sourcePath, target: z.string().min(1), startOffset: z.number().int().nonnegative(), endOffset: z.number().int().positive(), actualIndex: z.number().int().nonnegative().max(63),
  type: z.string().min(1).max(2048), basicKind: z.enum(["bool", "int", "int8", "int16", "int32", "int64", "uint", "uint8", "uint16", "uint32", "uint64", "uintptr", "float32", "float64", "complex64", "complex128", "string"]), evaluation: z.enum(["constant", "runtime"]),
}).strict();
const argumentCopyProjection = z.object({
  kind: z.literal("GoArgumentCopyProjection"), version: z.literal(1), scope: z.literal("typed-basic-parameter-value-copy-v1"), complete: z.literal(false), compilerFactsDigest: digest,
  limits: z.object({ maxWitnesses: z.literal(8192), maxBytes: z.literal(2097152) }).strict(), nativeWitnessCount: z.number().int().nonnegative().max(8192), nativeOmittedWitnessCount: z.number().int().nonnegative(), nativeTruncated: z.boolean(),
  witnesses: z.array(argumentCopyWitness).max(8192), omittedSelectedWitnessCount: z.number().int().nonnegative(),
}).strict();
const observedCallGroups = z.custom<GoObservedCallGroups>(value => {
  try {
    for (const _ of iterateGoObservedCalls({ observedCallGroups: value as GoObservedCallGroups })) { /* Validate every wire witness. */ }
    return true;
  } catch { return false; }
});
const projectionV1 = z.object({
  kind: z.literal("GoCompilerCallProjection"), version: z.literal(1), scope: z.literal("typed-call-sites-only"), causalCompleteness: z.literal(false),
  revision: z.string(), image: digest, compiler: z.string(), requestDigest: digest, traceId: z.string(), sessionId: z.string(), sourcePath,
  nominatedInstanceRoots:z.custom<GoNominatedInstanceRoots>(value=>Boolean(value&&typeof value==="object")).optional(),
  declarationIdentities:goDeclarationIdentitiesSchema.optional(),
  literalCallables:z.custom<GoLiteralCallables>(value=>goLiteralCallablesSchema.safeParse(value).success).optional(),
  instantiatedEffects:z.custom<GoInstantiatedEffects>(value=>goInstantiatedEffectsSchema.safeParse(value).success).optional(),
  callInstantiationIndex: z.custom<GoCallInstantiationIndex>(value=>Boolean(value&&typeof value==="object")).optional(),
  executionModes: z.literal("go-defer-outer-call-v1").optional(),
  directState: directStateSchema.optional(),
  roots: z.array(z.string()), symbols: z.array(symbol), calls: z.array(call), sourceDigests: z.record(sourcePath, digest), inventoryDigest: digest,
  spawnedRoots: z.array(z.object({ taskGoroutine: z.string(), request: z.number().int().nonnegative(), root: z.string(), parentSource: z.object({ path: sourcePath, line: coordinate }).optional() })).optional(),
  observedCalls: z.array(observedCall).optional(), observedCallGroups: observedCallGroups.optional(), unresolvedCalls: z.array(call), gaps: z.array(z.object({ Package: z.string(), Reason: z.string() })),
  dependencyInventory: goDependencyProjectionSchema.optional(),
}).strict();
const evaluationCapability=z.custom<GoEvaluationProjection>(value=>goEvaluationProjectionSchema.safeParse(value).success);
const projectionV2 = projectionV1.extend({ version: z.literal(2), callBindings: callBindingsSchema, inputCallWrites: z.array(inputCallWriteSchema).max(500000) }).strict();
const projectionV3 = projectionV1.extend({ version: z.literal(3), callBindingShards: bindingShardEvidenceSchema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), dependencyInventory: goDependencyProjectionSchema }).strict();
const projectionV4 = projectionV1.extend({ version: z.literal(4), callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteSchema).max(500000), dependencyInventory: goDependencyProjectionSchema }).strict();
const projectionV5 = projectionV1.extend({ version: z.literal(5), callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema }).strict();
const projectionV6 = projectionV1.extend({ version: z.literal(6), directState: directStateSchema, callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema, initializationInventory: goDependencyInitializationProjectionSchema }).strict();
const projectionV7 = projectionV1.extend({ version: z.literal(7), directState: directStateSchema, callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema, initializationInventory: goDependencyInitializationProjectionSchema.optional(), argumentCopies: argumentCopyProjection }).strict();
const projectionV8 = projectionV1.extend({ version: z.literal(8), symbols: z.array(symbol.extend({ entryId: z.string().regex(/^[a-f0-9]{64}$/u).optional() })), directState: directStateSchema, callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema, initializationInventory: goDependencyInitializationProjectionSchema.optional(), sourceCoordinates: goSourceCoordinatesSchema, argumentCopies: argumentCopyProjection.optional(), evaluationProvenance: evaluationCapability.optional() }).strict();
const projectionV9 = projectionV1.extend({ version: z.literal(9), symbols: z.array(symbol.extend({ entryId: z.string().regex(/^[a-f0-9]{64}$/u).optional() })), directState: directStateSchema, callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema, initializationInventory: goDependencyInitializationProjectionSchema.optional(), sourceCoordinates: goSourceCoordinatesSchema, argumentCopies: argumentCopyProjection.optional(), evaluationProvenance: evaluationCapability }).strict();
const projectionV10 = projectionV1.extend({ version: z.literal(10), symbols: z.array(symbol.extend({ entryId: z.string().regex(/^[a-f0-9]{64}$/u).optional() })), directState: directStateSchema, callBindingShards: bindingShardEvidenceV2Schema, inputCallWrites: z.array(inputCallWriteSchema).max(500000), resultCallWrites: z.array(resultCallWriteV2Schema).max(500000), dependencyInventory: goDependencyProjectionSchema, repositoryEffects: goRepositoryEffectsProjectionSchema, initializationInventory: goDependencyInitializationProjectionSchema.optional(), sourceCoordinates: goSourceCoordinatesSchema, argumentCopies: argumentCopyProjection.optional(), evaluationProvenance: evaluationCapability.optional(), carrierFlow: goCarrierFlowProjectionSchema }).strict();
const projection:z.ZodDiscriminatedUnion<[typeof projectionV1,typeof projectionV2,typeof projectionV3,typeof projectionV4,typeof projectionV5,typeof projectionV6,typeof projectionV7,typeof projectionV8,typeof projectionV9,typeof projectionV10],"version"> = z.discriminatedUnion("version",[projectionV1,projectionV2,projectionV3,projectionV4,projectionV5,projectionV6,projectionV7,projectionV8,projectionV9,projectionV10]);

export type GoCompilerCallProjection = z.infer<typeof projection> & { applicationBuildPremise?: Readonly<GoApplicationBuildPremise>; startupPremise?: Readonly<StartupPremiseReceipt>; spawnedWork?: GoSpawnedWork; coordinateGaps?: z.infer<typeof coordinateGap>[]; coordinateCatalogDigest?: string; coordinateSourceInventoryDigest?: string };
/** Shared typed records carry no runtime authority. The static view leaves every
 * observation field absent; the runtime wire schema above remains unchanged. */
type RuntimeCompilerFields = "kind" | "scope" | "requestDigest" | "traceId" | "sessionId" | "roots" | "observedCalls" | "observedCallGroups" | "spawnedRoots";
type SemanticView<T> = T extends unknown ? Omit<T, RuntimeCompilerFields> & Partial<Pick<T, Extract<keyof T, RuntimeCompilerFields>>> : never;
export type GoCompilerSemanticFacts = SemanticView<GoCompilerCallProjection>;
export const goNativeCompilerSemanticSchema = projection.options[7].omit({kind:true,scope:true,requestDigest:true,traceId:true,sessionId:true,roots:true,observedCalls:true,observedCallGroups:true,spawnedRoots:true,sourcePath:true,initializationInventory:true,argumentCopies:true}).strict();

// Only the shared-validated static decoder below can establish this size.
// Decoded duplicate call rows are semantic working memory, not wire payload.
const staticCompilerWireBytes=new WeakMap<GoCompilerSemanticFacts,number>();
// Admitted projections are never mutated; runtime attachments sit outside the
// wire below. Measure each object once instead of on every shard reader.
const measuredCompilerWireBytes=new WeakMap<GoCompilerSemanticFacts,number>();
const compilerWireByteLength=(facts:GoCompilerSemanticFacts)=>{
  const known=staticCompilerWireBytes.get(facts)??measuredCompilerWireBytes.get(facts);if(known!==undefined)return known;
  const bytes=Buffer.byteLength(JSON.stringify(compilerWireProjection(facts)));measuredCompilerWireBytes.set(facts,bytes);return bytes;
};

// Runtime attachments are validated separately and participate in graph/cache
// identity; they are not bytes of the sealed compiler projection allocation.
function compilerWireProjection(facts: GoCompilerSemanticFacts) {
  const { applicationBuildPremise: _application, startupPremise: _startup, spawnedWork: _spawned, coordinateGaps: _gaps, coordinateCatalogDigest: _catalog, coordinateSourceInventoryDigest: _inventory, ...wire } = facts;
  return wire;
}

export type GoInputCallWrite = z.infer<typeof inputCallWriteSchema>;

// Capability checks are explicit so a new transport version does not silently
// bypass the source-authority, result-binding or shard verification it inherits.
export function hasGoRepositoryEffects(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection, { version: 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoRepositoryEffects(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoRepositoryEffects(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 5 | 6 | 7 | 8 | 9 | 10 }> { return facts.version === 5 || facts.version === 6 || facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10); }
export function hasGoResultBindings(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection, { version: 4 | 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoResultBindings(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 4 | 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoResultBindings(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 4 | 5 | 6 | 7 | 8 | 9 | 10 }> { return facts.version === 4 || facts.version === 5 || facts.version === 6 || facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10); }
export function hasGoBindingShards(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection, { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoBindingShards(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 }>;
export function hasGoBindingShards(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 }> { return facts.version === 3 || facts.version === 4 || facts.version === 5 || facts.version === 6 || facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10); }


export function hasGoInitialization(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection, { version: 6 }> | (Extract<GoCompilerCallProjection, { version: 7 | 8 | 9 | 10 }> & { initializationInventory: z.infer<typeof goDependencyInitializationProjectionSchema> });
export function hasGoInitialization(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 6 }> | (Extract<GoCompilerSemanticFacts, { version: 7 | 8 | 9 | 10 }> & { initializationInventory: z.infer<typeof goDependencyInitializationProjectionSchema> });
export function hasGoInitialization(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, { version: 6 }> | (Extract<GoCompilerSemanticFacts, { version: 7 | 8 | 9 | 10 }> & { initializationInventory: z.infer<typeof goDependencyInitializationProjectionSchema> }) {
  return facts.version === 6 || (facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10)) && facts.initializationInventory !== undefined;
}
export function hasGoPhysicalCoordinates(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection, {version:8|9|10}>;
export function hasGoPhysicalCoordinates(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, {version:8|9|10}>;
export function hasGoPhysicalCoordinates(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts, {version:8|9|10}> { return facts.version===8||facts.version===9||facts.version===10; }
export function hasGoEvaluationProvenance(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection,{version:9}> | (Extract<GoCompilerCallProjection,{version:8|10}> & {evaluationProvenance:z.infer<typeof goEvaluationProjectionSchema>});
export function hasGoEvaluationProvenance(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts,{version:9}> | (Extract<GoCompilerSemanticFacts,{version:8|10}> & {evaluationProvenance:z.infer<typeof goEvaluationProjectionSchema>});
export function hasGoEvaluationProvenance(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts,{version:9}> | (Extract<GoCompilerSemanticFacts,{version:8|10}> & {evaluationProvenance:z.infer<typeof goEvaluationProjectionSchema>}) { return facts.version===9||(facts.version===8||facts.version===10)&&facts.evaluationProvenance!==undefined; }
export function hasGoCarrierFlow(facts: GoCompilerCallProjection): facts is Extract<GoCompilerCallProjection,{version:10}>;
export function hasGoCarrierFlow(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts,{version:10}>;
export function hasGoCarrierFlow(facts: GoCompilerSemanticFacts): facts is Extract<GoCompilerSemanticFacts,{version:10}> { return facts.version===10; }
export type GoArgumentCopyWitness = z.infer<typeof argumentCopyWitness>;
export function goArgumentCopyKey(site: { owner: string; path: string; target: string; startOffset: number; endOffset: number }, actualIndex: number): string { return JSON.stringify([site.owner, site.path, site.target, site.startOffset, site.endOffset, actualIndex]); }
export function getGoArgumentCopies(facts: GoCompilerSemanticFacts): GoArgumentCopyWitness[] { return facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10) ? facts.argumentCopies?.witnesses ?? [] : []; }

const hasGoResultLinks = (site: z.infer<typeof bindingSiteV2Schema>) => goBindingActualInputs(site).some(input => input.resultOrigins.length > 0) || site.resultStorage.some(result => result.storage !== "value-only") && (site.resultUse.writes.length > 0 || site.resultUse.unknowns.length > 0 || site.resultUse.useCoverage === "partial");
const utf8Order = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));
const strictlyOrdered = (values: string[]) => values.every((value, index) => index === 0 || utf8Order(values[index - 1]!, value) < 0);
function readGoBindingShards(facts: Extract<GoCompilerSemanticFacts, { version: 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 }>, authorityUnits = false) {
  const evidence = ((hasGoResultBindings(facts)) ? bindingShardEvidenceV2Schema : bindingShardEvidenceSchema).parse(facts.callBindingShards), index = evidence.index;
  const frontier = hasGoResultBindings(facts) ? facts.callBindingShards.carrierWriterFrontier : undefined;
  if (frontier) {
    const variables = new Set(facts.directState?.variables.map(variable => variable.id) ?? []);
    const owners = new Set(facts.symbols.map(symbol => symbol.id));
    if (frontier.nativeCompilerDigest !== facts.inventoryDigest || frontier.activeVariables.some(variable => !variables.has(variable))
      || frontier.candidateOwners.some(owner => !owners.has(owner))
      || hasGoCarrierFlow(facts) && (frontier.policyDigest !== facts.carrierFlow.policyDigest || frontier.capabilityVersion !== facts.carrierFlow.version)) {
      throw new Error("Carrier writer frontier differs from the selected native source and storage authority.");
    }
  }
  // The complete projection may arrive as authenticated 512 KiB pages. Its
  // aggregate envelope remains bounded at 16 MiB; the index stays separately
  // capped so page transport cannot expand discovery work.
  if (!authorityUnits && compilerWireByteLength(facts) > 16 * 1024 * 1024 || Buffer.byteLength(JSON.stringify(index)) > 2 * 1024 * 1024) throw new Error("Sharded compiler evidence exceeds its transport/index budget.");
  if (!strictlyOrdered(index.owners.map(owner => owner.owner)) || !strictlyOrdered(evidence.required) || !strictlyOrdered(evidence.loaded.map(shard => shard.digest)) || !strictlyOrdered(evidence.unread.map(shard => shard.digest))) throw new Error("Binding shard identities are not ordered and unique.");
  const owners = new Map(index.owners.map(owner => [owner.owner, owner]));
  const descriptors = new Map<string, { owner: typeof index.owners[number]; descriptor: z.infer<typeof shardDescriptorSchema> }>();
  let storedBytes = 0, storedSites = 0, omittedSites = 0;
  for (const owner of index.owners) {
    if (owner.endLine < owner.startLine || !strictlyOrdered(owner.shards.map(shard => shard.digest)) || owner.retainedSites !== owner.shards.reduce((sum, shard) => sum + shard.sites, 0) || owner.omittedSites !== owner.directSites - owner.retainedSites || owner.unresolvedSites > owner.retainedSites) throw new Error("Binding shard owner accounting is inconsistent.");
    omittedSites += owner.omittedSites;
    for (const descriptor of owner.shards) {
      if (descriptors.has(descriptor.digest)) throw new Error("Binding shard descriptor is shared by multiple owners.");
      descriptors.set(descriptor.digest, { owner, descriptor }); storedBytes += descriptor.bytes; storedSites += descriptor.sites;
    }
  }
  if (storedBytes > 16 * 1024 * 1024 || storedSites > 16384 || descriptors.size > 4096 || index.omittedSites < omittedSites || index.omittedOwners === 0 && index.omittedSites !== omittedSites || (index.omittedSites > 0 || index.omittedOwners > 0) && (!index.truncated || !index.writerIndexTruncated) || index.truncated !== index.writerIndexTruncated) throw new Error("Binding shard directory hides truncation or exceeds storage bounds.");
  const requested = [...evidence.loaded.map(item => item.digest), ...evidence.unread.map(item => item.digest)].sort(utf8Order);
  if (!strictlyOrdered(requested) || JSON.stringify(requested) !== JSON.stringify(evidence.required) || requested.some(id => !descriptors.has(id))) throw new Error("Binding shard read coverage differs from its requested directory entries.");
  if (index.packageRootWriters.some((writer, i) => i > 0 && (utf8Order(index.packageRootWriters[i - 1]!.variable, writer.variable) || utf8Order(index.packageRootWriters[i - 1]!.owner, writer.owner)) >= 0)) throw new Error("Binding writer buckets are not ordered and unique.");
  for (const writer of index.packageRootWriters) if (!owners.has(writer.owner) || !/^[^#]+#var:.+$/u.test(writer.variable) || !writer.shards.length || !strictlyOrdered(writer.shards) || writer.shards.some(id => descriptors.get(id)?.owner.owner !== writer.owner)) throw new Error("Binding writer bucket names an unavailable owner or shard.");
  if ((hasGoResultBindings(facts))) for (const bucket of index.packageRootWriters) {
    const owner = owners.get(bucket.owner)!;
    if ("hasResultLinks" in owner && owner.hasResultLinks && JSON.stringify(bucket.shards) !== JSON.stringify(owner.shards.map(shard => shard.digest))) throw new Error("Result-linked writer bucket omits an owner shard.");
  }
  const loaded = new Map<string, z.infer<typeof bindingShardSchema> | z.infer<typeof bindingShardV2Schema>>(); let readBytes = 0, readSites = 0;
  const siteKeys = new Set<string>();
  for (const item of evidence.loaded) {
    const entry = descriptors.get(item.digest)!;
    const bytes = Buffer.byteLength(item.json); readBytes += bytes;
    if (bytes !== entry.descriptor.bytes || `sha256:${createHash("sha256").update(item.json).digest("hex")}` !== item.digest) throw new Error("Binding shard bytes differ from the sealed descriptor.");
    const shard = ((hasGoResultBindings(facts)) ? bindingShardV2Schema : bindingShardSchema).parse(JSON.parse(item.json)); readSites += shard.sites.length;
    if (shard.owner !== entry.owner.owner || shard.path !== entry.owner.path || shard.sourceDigest !== entry.owner.sourceDigest || shard.sourceDigest !== facts.sourceDigests[shard.path] || shard.compiler !== facts.compiler || shard.target !== facts.dependencyInventory.target || shard.sites.length !== entry.descriptor.sites) throw new Error("Binding shard lacks its exact source/compiler/target descriptor binding.");
    let previous: typeof shard.sites[number] | undefined;
    for (const site of shard.sites) {
      const key = JSON.stringify([site.owner, site.path, site.startOffset, site.endOffset, site.target]);
      if (site.owner !== shard.owner || site.path !== shard.path || site.line < entry.owner.startLine || site.endLine > entry.owner.endLine || siteKeys.has(key)) throw new Error("Binding shard duplicates a site or escapes its source owner.");
      if (previous && (utf8Order(previous.path, site.path) || previous.startOffset - site.startOffset || previous.endOffset - site.endOffset || utf8Order(previous.owner, site.owner) || utf8Order(previous.target, site.target)) >= 0) throw new Error("Binding shard sites are not ordered and unique.");
      siteKeys.add(key); previous = site;
    }
    const actualWriters = [...new Set(shard.sites.flatMap(site => goBindingActualInputs(site).flatMap(input => input.storage === "reference-bearing" ? input.packageRoots : [])))].sort(utf8Order);
    const indexedWriters = index.packageRootWriters.filter(writer => writer.owner === shard.owner && writer.shards.includes(item.digest)).map(writer => writer.variable).sort(utf8Order);
    if (facts.version === 3 || !("hasResultLinks" in entry.owner) || !entry.owner.hasResultLinks) {
      if (JSON.stringify(actualWriters) !== JSON.stringify(indexedWriters)) throw new Error("Binding writer index differs from the loaded typed shard.");
    } else if (actualWriters.some(variable => !indexedWriters.includes(variable))) throw new Error("Result writer index omits a loaded package root.");
    if ((hasGoResultBindings(facts)) && shard.sites.some(site => isGoResultSite(site) && hasGoResultLinks(site)) && (!("hasResultLinks" in entry.owner) || !entry.owner.hasResultLinks)) throw new Error("Binding owner hides its loaded result links.");
    loaded.set(item.digest, shard);
  }
  if (readBytes > (authorityUnits ? 16 : 3) * 1024 * 1024 || readSites > (authorityUnits ? 16384 : 8192)) throw new Error("Binding shard reads exceed their declared transport or native storage budget.");
  for (const owner of index.owners) if (owner.shards.every(shard => loaded.has(shard.digest))) {
    const unresolved = owner.shards.flatMap(shard => loaded.get(shard.digest)!.sites).filter(site => site.unknowns.length || goBindingActualInputs(site).some(input => input.unknowns.length || input.root.kind === "unknown" || input.storage === "unknown" || input.passing === "unknown" || (input.storage !== "value-only" && (input.root.kind !== "package" || input.packageRoots.length === 0))) || isGoResultSite(site) && (site.resultUse.unknowns.length > 0 || site.resultUse.useCoverage === "partial" || site.resultUse.writes.some(write => write.unknowns.length > 0) || site.resultStorage.some(result => result.storage === "unknown"))).length;
    if (unresolved !== owner.unresolvedSites) throw new Error("Binding owner unresolved-site accounting differs from its loaded shards.");
    if ((hasGoResultBindings(facts)) && "hasResultLinks" in owner) {
      const sites = owner.shards.flatMap(shard => loaded.get(shard.digest)!.sites);
      if (owner.hasResultLinks !== sites.some(site => isGoResultSite(site) && hasGoResultLinks(site))) throw new Error("Binding owner result-link accounting differs from its loaded shards.");
      if (owner.hasResultLinks) {
        const actual = [...new Set(sites.flatMap(site => goBindingActualInputs(site).flatMap(input => input.storage === "reference-bearing" ? input.packageRoots : [])))].sort(utf8Order);
        const indexed = index.packageRootWriters.filter(bucket => bucket.owner === owner.owner).map(bucket => bucket.variable).sort(utf8Order);
        if (JSON.stringify(actual) !== JSON.stringify(indexed)) throw new Error("Result-linked writer index differs from its complete owner.");
      }
    }
  }
  return { evidence, index, owners, descriptors, loaded };
}

/** Validate separately transported shard bytes against an already admitted
 * baseline index. The native storage bound applies to this union; the public
 * compiler projection retains its unchanged transport/read bounds. */
export function verifyGoAuthorityBindingShards(facts: GoCompilerSemanticFacts, loaded: readonly {digest:string;json:string}[]) {
  if (!hasGoPhysicalCoordinates(facts)) throw new Error("Writer authority requires physical source coordinates.");
  const evidence = {...facts.callBindingShards, loaded:[...loaded].sort((a,b)=>utf8Order(a.digest,b.digest)), required:loaded.map(item=>item.digest).sort(utf8Order), unread:[]};
  const audit = readGoBindingShards({...facts,callBindingShards:evidence}, true);
  return {sites:[...audit.loaded.values()].flatMap(shard=>shard.sites), owners:audit.owners};
}

/** Native record schemas reused by additive authority admission. This exports
 * structure, not an alternate compiler/source authority. */
export const goCompilerOwnerAuthoritySchema = z.object({
  kind:z.literal("GoCompilerOwnerAuthority"),version:z.literal(1),
  symbol:symbol.extend({entryId:z.string().regex(/^[a-f0-9]{64}$/u).optional()}).strict(),fileDigest:digest,
  calls:z.array(call),directAccesses:directStateSchema.shape.accesses,
  directAliases:directStateSchema.shape.aliases.unwrap(),directGaps:directStateSchema.shape.gaps,
  gaps:z.array(z.never()),
}).strict();
export type GoCompilerOwnerAuthority = z.infer<typeof goCompilerOwnerAuthoritySchema>;

/** V3 preserves raw producer bytes in the envelope; graph callers consume this
 * verified view rather than a second mutable inline copy. */
export function getGoCallBindings(facts: GoCompilerSemanticFacts, includeUnselected = false): Omit<z.infer<typeof callBindingsSchema>, "sites" | "version"> & { version: 1 | 2; sites: GoBindingSite[] } {
  if (facts.version === 1) return { kind: "GoCallBindings", version: 1, scope: "typed-formal-actual-may-alias-v1", complete: false, truncated: false, omittedSites: 0, sites: [] };
  if (facts.version === 2) return facts.callBindings;
  const audit = readGoBindingShards(facts), selected = new Set(facts.symbols.map(symbol => symbol.id));
  const sites = [...audit.loaded.values()].flatMap(shard => shard.sites).filter(site => includeUnselected || selected.has(site.owner));
  sites.sort((a, b) => utf8Order(a.path, b.path) || a.startOffset - b.startOffset || a.endOffset - b.endOffset || utf8Order(a.owner, b.owner) || utf8Order(a.target, b.target));
  const omittedSites = facts.symbols.reduce((sum, symbol) => sum + (audit.owners.get(symbol.id)?.omittedSites ?? facts.calls.filter(call => call.owner === symbol.id && call.kind === "direct").length), 0)
    + audit.evidence.unread.filter(item => selected.has(audit.descriptors.get(item.digest)!.owner.owner)).reduce((sum, item) => sum + audit.descriptors.get(item.digest)!.descriptor.sites, 0);
  return { kind: "GoCallBindings", version: (hasGoResultBindings(facts)) ? 2 : 1, scope: "typed-formal-actual-may-alias-v1", complete: false, truncated: omittedSites > 0, omittedSites, sites };
}

/** Package-only declaration authority never adds an effect root or source call. */
export function goDeclarationDependencyPackages(facts: GoCompilerSemanticFacts): string[] {
  if (!facts.declarationIdentities) return [];
  if (!facts.dependencyInventory) throw Error("Declaration identity lacks build authority.");
  verifyGoDeclarationIdentities(facts.declarationIdentities,{...facts,dependencyInventory:facts.dependencyInventory});
  return [...new Set(facts.declarationIdentities.records.map(row=>row.record.package))];
}

/** Loaded but excluded candidate owners still require the exact certificates
 * used to exclude them; these audit targets are not invented source calls. */
export function goDependencyVerificationFrontier(facts: GoCompilerSemanticFacts): { kind: string; target?: string | undefined }[] {
  if (!hasGoBindingShards(facts)) return facts.unresolvedCalls;
  const selected = new Set(facts.symbols.map(symbol => symbol.id));
  return [...facts.unresolvedCalls, ...getGoCallBindings(facts, true).sites.filter(site => !selected.has(site.target)).map(site => ({ kind: "direct", target: site.target })), ...(hasGoRepositoryEffects(facts) ? goRepositoryDependencyFrontier(facts.repositoryEffects) : [])];
}

/** Index buckets retain possible writers whose requested bytes could not be read.
 * They carry no invented call coordinate or concrete write observation. */
export function getGoUnreadWriterCandidates(facts: GoCompilerSemanticFacts): { owner: string; variable: string; shards: string[] }[] {
  if (!hasGoBindingShards(facts)) return [];
  const audit = readGoBindingShards(facts), selected = new Set(facts.symbols.map(symbol => symbol.id)), bindings = getGoCallBindings(facts);
  const active = new Set((facts.directState?.accesses ?? []).filter(access => access.mode !== "write").map(access => access.variable));
  for (const site of bindings.sites) for (const input of goBindingActualInputs(site)) for (const variable of input.packageRoots) active.add(variable);
  let changed = true; while (changed) { changed = false; for (const alias of facts.directState?.aliases ?? []) if (active.has(alias.from) || active.has(alias.to)) for (const variable of [alias.from, alias.to]) if (!active.has(variable)) { active.add(variable); changed = true; } }
  const required = new Set<string>();
  for (const symbol of facts.symbols) {
    const owner = audit.owners.get(symbol.id), direct = facts.calls.filter(call => call.owner === symbol.id && call.kind === "direct").length;
    if (!owner) { if (direct && audit.index.omittedOwners === 0) throw new Error("Selected source owner is missing from complete binding directory."); continue; }
    if (owner.path !== symbol.path || owner.startLine !== symbol.startLine || owner.endLine !== symbol.endLine || owner.sourceDigest !== facts.sourceDigests[symbol.path] || owner.directSites !== direct) throw new Error("Selected binding directory owner differs from native source calls.");
    for (const shard of owner.shards) required.add(shard.digest);
  }
  const unread = new Set(audit.evidence.unread.map(shard => shard.digest));
  const candidates: { owner: string; variable: string; shards: string[] }[] = [];
  const effectLookup = goCompilerEffectLookup(facts);
  const resultCandidates = new Set(getGoResultWriterCandidates(facts).map(candidate => JSON.stringify([candidate.owner, candidate.variable])));
  for (const bucket of audit.index.packageRootWriters) if (active.has(bucket.variable)) {
    for (const id of bucket.shards) required.add(id);
    if (bucket.shards.some(id => unread.has(id))) {
      if (!selected.has(bucket.owner)) throw new Error("Unread possible writer owner was pruned from the source cone.");
      candidates.push({ owner: bucket.owner, variable: bucket.variable, shards: bucket.shards });
    } else {
      const possible = bucket.shards.some(id => audit.loaded.get(id)?.sites.some(site => {
        const effect = effectLookup(site.target,site);
        if ((hasGoRepositoryEffects(facts) || !selected.has(site.target)) && effect?.status === "verified" && (effect.nonlocalState === "none" || effect.nonlocalState === "input-read-only")) return false;
        return goBindingActualInputs(site).some(input => input.storage === "reference-bearing" && input.packageRoots.includes(bucket.variable));
      }));
      if ((possible || resultCandidates.has(JSON.stringify([bucket.owner, bucket.variable]))) && !selected.has(bucket.owner)) throw new Error("Loaded possible writer owner was pruned from the source cone.");
    }
  }
  candidates.sort((a, b) => utf8Order(JSON.stringify([a.owner, a.variable]), JSON.stringify([b.owner, b.variable])));
  if (JSON.stringify([...required].sort(utf8Order)) !== JSON.stringify(audit.evidence.required)) throw new Error("Binding shard reads omit or add a required source/writer demand.");
  if (JSON.stringify(candidates) !== JSON.stringify(audit.evidence.unreadWriterCandidates)) throw new Error("Unread writer candidates differ from active sealed index buckets.");
  return candidates;
}

export function goCompilerEffectRegistry(facts: GoCompilerSemanticFacts) {
  if(facts.dependencyInventory?.effects?.version!==3)return undefined;
  const overlay=facts.instantiatedEffects?verifyGoInstantiatedEffects(facts,facts.instantiatedEffects):undefined;
  const literalCallables=facts.literalCallables?verifyGoLiteralCallables(facts,facts.literalCallables):undefined;
  const registry=goEffectRegistry(facts.dependencyInventory,hasGoRepositoryEffects(facts)?facts.repositoryEffects:undefined,overlay?.views),instances=goCompilerInstantiationRegistry(facts);
  const genericTargets=new Set(facts.callInstantiationIndex?.instances.filter(entry=>goCallableRequiresInstantiation(entry.instance)).map(entry=>entry.instance.origin)??[]);
  const instanceFor=(site:GoBindingSite):string|null|undefined=>{const member=instances?.binding(site);if(!member)return site.unknowns.includes("generic-instantiation-unmapped")||genericTargets.has(site.target)?null:undefined;const declaration=registry.target(site.target);if(!declaration)return null;return instances!.callable(site,declaration.ref)?.instanceDigest??null;};
  return {...registry,literalCallables:literalCallables??new Map<string,import("./go-literal-callables.js").GoLiteralCallable>(),instanceSummaries:overlay?.summaries??[],instanceFor,targetFor:(site:GoBindingSite)=>{const instance=instanceFor(site);return instance===null?undefined:registry.target(site.target,instance);}};
}

/**
 * Re-admit the optional native nomination certificate at the one consumer
 * boundary that may extend the selected repository-root frontier.  The
 * certificate itself establishes source call/summary witnesses; Resolve adds
 * the independent declaration and instantiated callable checks here.  A
 * nomination remains eligibility only: without a separately admitted overlay
 * it never supplies an effect, closure, or absence claim.
 */
export function goNominatedInstanceRootRegistry(facts: GoCompilerSemanticFacts) {
  if (facts.nominatedInstanceRoots === undefined) return new Map<string, never>();
  if (facts.version !== 8 || !hasGoRepositoryEffects(facts)) throw Error("Nominated instance roots require static native repository authority.");
  const certificate = validateGoNominatedInstanceRoots(facts.nominatedInstanceRoots, facts);
  const instances = goCompilerInstantiationRegistry(facts), registry = goCompilerEffectRegistry(facts);
  if (!instances || !registry) throw Error("Nominated instance roots lack instantiated declaration authority.");
  const selected = new Map([...facts.repositoryEffects.rootRefs, ...facts.repositoryEffects.projectionOmittedRoots].map(ref => [goEffectReferenceKey(ref), ref]));
  const admitted = new Map<string, GoNominatedInstanceRoots["roots"][number]>();
  for (const root of certificate.roots) {
    const key = goEffectReferenceKey(root.ref), selectedRef = selected.get(key), instance = instances.instance(root.instanceId), declaration = registry.get(root.ref);
    if (!selectedRef || !instance || !declaration || instance.instance.origin !== root.ref.function || admitted.has(key)) throw Error("Nominated instance root lacks one exact selected declaration or callable identity.");
    const declarationAuthorityDigest = goCallableDeclarationAuthority(root.ref, declaration.effect);
    const instanceDigest = goCallableInstanceKey(instance, instances.authority, { domain: root.ref.domain, authority: declarationAuthorityDigest, function: root.ref.function });
    if (root.declarationAuthorityDigest !== declarationAuthorityDigest || root.instanceDigest !== instanceDigest) throw Error("Nominated instance root differs from its independently admitted declaration witness.");
    admitted.set(key, root);
  }
  return admitted;
}
export function goCompilerEvaluationInstanceResolver(facts:GoCompilerSemanticFacts,registry=goCompilerEffectRegistry(facts)){
 const sites=new Map(getGoCallBindings(facts,true).sites.map(site=>[goEvaluationPhysicalCallKey(site),site]));
 const genericTargets=new Set(facts.callInstantiationIndex?.instances.filter(entry=>goCallableRequiresInstantiation(entry.instance)).map(entry=>entry.instance.origin)??[]);
 return (call:Parameters<typeof goEvaluationPhysicalCallKey>[0]):string|null|undefined=>{const site=sites.get(goEvaluationPhysicalCallKey(call));return site?registry?.instanceFor(site):call.target&&genericTargets.has(call.target)?null:undefined;};
}
export function goCompilerEffectLookup(facts: GoCompilerSemanticFacts) {
  const registry = hasGoRepositoryEffects(facts) ? goCompilerEffectRegistry(facts) : undefined;
  const genericTargets=new Set(facts.callInstantiationIndex?.instances.filter(entry=>goCallableRequiresInstantiation(entry.instance)).map(entry=>entry.instance.origin)??[]);
  return (target: string,site?:GoBindingSite) => site&&(site.unknowns.includes("generic-instantiation-unmapped")||genericTargets.has(target))?registry?.targetFor(site)?.effect:registry ? (site?registry.targetFor(site):registry.target(target))?.effect : facts.dependencyInventory?.effects?.functions.find(item => item.id === target);
}

function verifyGoArgumentCopies(facts: Extract<GoCompilerSemanticFacts, { version: 7 | 8 | 9 | 10 }>): void {
  const copies = facts.argumentCopies; if (!copies) return;
  if (copies.compilerFactsDigest !== facts.inventoryDigest || Buffer.byteLength(JSON.stringify(copies)) > copies.limits.maxBytes || compilerWireByteLength(facts) > 8388608 || copies.nativeTruncated !== (copies.nativeOmittedWitnessCount > 0) || copies.witnesses.length + copies.omittedSelectedWitnessCount > copies.nativeWitnessCount) throw new Error("Go argument-copy capability has inconsistent authority, bounds, or omission accounting.");
  const sites = new Map(getGoCallBindings(facts).sites.map(site => [goArgumentCopyKey(site, -1), site]));
  let previous: GoArgumentCopyWitness | undefined;
  for (const witness of copies.witnesses) {
    if (previous && (utf8Order(previous.path, witness.path) || previous.startOffset - witness.startOffset || previous.endOffset - witness.endOffset || utf8Order(previous.owner, witness.owner) || utf8Order(previous.target, witness.target) || previous.actualIndex - witness.actualIndex) >= 0) throw new Error("Go argument-copy witnesses are not ordered and unique.");
    previous = witness;
    verifyGoArgumentCopyWitnessBinding(witness, sites.get(goArgumentCopyKey(witness, -1)));
  }
}

/** Shared by inline and authenticated supplemental admission. It establishes
 * ordinary typed copying only, never runtime value or callee effect closure. */
export function verifyGoArgumentCopyWitnessBinding(witness: GoArgumentCopyWitness, site: ReturnType<typeof getGoCallBindings>["sites"][number] | undefined): void {
  argumentCopyWitness.parse(witness);
  const builtinKinds = new Map<string, string>([...argumentCopyWitness.shape.basicKind.options.map(kind => [kind, kind] as [string, string]), ["byte", "uint8"], ["rune", "int32"]]);
  const actual = site?.actuals[witness.actualIndex], input = site ? goBindingActualInputs(site).find(input => input.actualIndex === witness.actualIndex) : undefined;
  if (!site || !actual || !input || site.unknowns.length || input.passing !== "value" || input.storage !== "value-only" || input.packageRoots.length !== 0 || goBindingActualInputs(site).filter(candidate => candidate.actualIndex === witness.actualIndex).length !== 1 || !input.unknowns.length || input.unknowns.some(reason => !["expression-root-unresolved", "local-reference-root-unresolved", "formal-reference-root-unresolved"].includes(reason)) || witness.type === "unsafe.Pointer" || witness.type !== actual.type || witness.endOffset <= witness.startOffset || (builtinKinds.has(witness.type) ? builtinKinds.get(witness.type) !== witness.basicKind : !/^(?:[^\s*\[\]{}(),]+\.)?[_\p{L}][_\p{L}\p{N}]*$/u.test(witness.type))) throw new Error("Go argument-copy witness lacks its exact supported typed actual/formal binding.");
}

/** These are possible caller-owned writes, never invented native accesses.
 * Only this projection's admitted external certificates may exclude a writer. */
export function deriveGoInputCallWrites(facts: GoCompilerSemanticFacts): GoInputCallWrite[] {
  if (facts.version === 1) return [];
  const internal = new Set(facts.symbols.map(symbol => symbol.id));
  const effectLookup = goCompilerEffectLookup(facts);
  const values = new Map<string, GoInputCallWrite>();
  for (const site of getGoCallBindings(facts).sites) {
    const effect = effectLookup(site.target,site);
    if ((hasGoRepositoryEffects(facts) || !internal.has(site.target)) && effect?.status === "verified" && (effect.nonlocalState === "none" || effect.nonlocalState === "input-read-only")) continue;
    for (const input of goBindingActualInputs(site)) if (input.storage === "reference-bearing") for (const variable of input.packageRoots) {
      const value = { owner: site.owner, variable, path: site.path, line: site.line, column: site.column, startOffset: site.startOffset, endOffset: site.endOffset };
      values.set(JSON.stringify([value.owner, value.path, value.startOffset, value.endOffset, value.variable]), value);
    }
  }
  return [...values].sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right))).map(([, value]) => value);
}

type GoResultSite = z.infer<typeof bindingSiteV2Schema>;
export const isGoResultSite = (site: GoBindingSite): site is GoResultSite => "resultUse" in site && "resultStorage" in site;
type GoResultEffect = GoCommonFunctionEffect;
type GoResultStep = z.infer<typeof resultStep>;
const resultRef = (site: GoBindingSite) => ({ owner: site.owner, path: site.path, startOffset: site.startOffset, endOffset: site.endOffset, target: site.target });
const resultRefKey = (site: z.infer<typeof resultCallReference>) => JSON.stringify([site.owner, site.path, site.startOffset, site.endOffset, site.target]);
const resultWriteKey = (write: GoResultCallWrite) => JSON.stringify([write.owner, write.path, write.startOffset, write.endOffset, write.variable, write.producer, write.sink, write.transfers]);
const stepEqual = (left: GoResultStep, right: GoResultStep) => JSON.stringify(left) === JSON.stringify(right);
const canonicalResultValue = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => utf8Order(a, b))) : item);
const stepPrefix = (prefix: GoResultStep[], value: GoResultStep[], semantic = false) => prefix.length <= value.length && prefix.every((step, index) => semantic ? canonicalResultValue(step) === canonicalResultValue(value[index]) : stepEqual(step, value[index]!));
const crossesCarrier = (kind: "pointer" | "map" | "slice", step: GoResultStep | undefined) => kind === "pointer" ? step?.kind === "deref" : step?.kind === "element" && step.container === kind;

/** Independent composition of native result uses and source-backed carrier pairs.
 * Candidate roots remain conservative when a positive certificate is unavailable. */
interface GoAdmittedResultContext {
  sites: readonly GoBindingSite[];
  registry: Omit<NonNullable<ReturnType<typeof goCompilerEffectRegistry>>,"instanceSummaries"|"targetFor"|"instanceFor"|"literalCallables">;
  provider?: (site: GoResultSite) => ReturnType<NonNullable<ReturnType<typeof goCompilerEffectRegistry>>["target"]>;
}
function analyzeGoResultWrites(facts: GoCompilerSemanticFacts, admittedContext?: GoAdmittedResultContext): { writes: GoResultCallWrite[]; candidates: { owner: string; variable: string }[] } {
  if ((!hasGoResultBindings(facts)) || facts.dependencyInventory.effects?.version !== 3) return { writes: [], candidates: [] };
  const sites = (admittedContext?.sites ?? getGoCallBindings(facts, true).sites).filter(isGoResultSite).sort((a, b) => utf8Order(JSON.stringify(resultRef(a)), JSON.stringify(resultRef(b))));
  const siteMap = new Map(sites.map(site => [resultRefKey(site), site]));
  const ownRegistry=goCompilerEffectRegistry(facts)!,registry=admittedContext?.registry??ownRegistry;
  const provider = (site: GoResultSite) => ownRegistry.instanceFor(site)!==undefined?ownRegistry.targetFor(site):admittedContext?.provider ? admittedContext.provider(site) : registry.target(site.target);
  const effectFor = (site: GoResultSite) => provider(site)?.effect;
  const readonly = (site: GoResultSite) => { const effect = effectFor(site); return effect?.status === "verified" && (effect.nonlocalState === "none" || effect.nonlocalState === "input-read-only") && effect.inputWrites.writes.length === 0; };
  const candidates = new Map<string, { owner: string; variable: string }>(), writes = new Map<string, GoResultCallWrite>();
  const pending: GoResultSite[] = [], reached = new Set<string>();
  const enqueue = (site: GoResultSite | undefined) => { if (site && !reached.has(resultRefKey(site))) { reached.add(resultRefKey(site)); pending.push(site); } };
  const mutable = (step: GoResultStep) => step.kind === "deref" || step.kind === "element" && (step.container === "slice" || step.container === "map");
  for (const site of sites) {
    if (site.resultStorage.some(result => result.storage !== "value-only") && (site.resultUse.useCoverage === "partial" || site.resultUse.unknowns.length || site.resultUse.writes.some(write => write.steps.some(mutable) || write.unknowns.length))) enqueue(site);
    if (!readonly(site)) for (const input of goBindingActualInputs(site)) if (input.storage === "reference-bearing") for (const origin of input.resultOrigins) { const producer = siteMap.get(resultRefKey(origin)); if (producer?.owner === site.owner && producer.path === site.path) enqueue(producer); }
  }
  // This independent finite ownership walk is not charged to positive proof
  // work: exhausting a proof cannot remove an already known possible writer.
  for (let index = 0; index < pending.length; index++) for (const input of goBindingActualInputs(pending[index]!)) {
    if (input.storage === "value-only") continue;
    for (const variable of input.packageRoots) { const value = { owner: pending[index]!.owner, variable }; candidates.set(JSON.stringify([value.owner, variable]), value); }
    for (const origin of input.resultOrigins) { const producer = siteMap.get(resultRefKey(origin)); if (producer?.owner === pending[index]!.owner && producer.path === pending[index]!.path) enqueue(producer); }
  }
  let work = 0;
  const spend = () => ++work <= 8192;
  const certificates = (transfers: GoResultCallWrite["transfers"]): GoResultCallWrite["certificates"] | undefined => {
    const values = new Map<string, GoResultCallWrite["certificates"][number]>(), active = new Set<string>();
    const visit = (ref: GoEffectReference, aliasIndex: number, depth: number): boolean => {
      if (depth > 16 || !spend()) return false;
      const key = JSON.stringify(hasGoRepositoryEffects(facts) ? [ref.authority, ref.domain, ref.function, aliasIndex] : [ref.function, aliasIndex]); if (values.has(key)) return true; if (active.has(key)) return false;
      const alias = registry.get(ref)?.effect.resultAliases.aliases[aliasIndex]; if (!alias || values.size >= 256) return false;
      active.add(key); if (alias.via && !visit(alias.via, alias.via.aliasIndex, depth + 1)) return false;
      active.delete(key); values.set(key, { function: ref.function, aliasIndex, witness: alias.witness, ...(hasGoRepositoryEffects(facts) ? { domain: ref.domain, authority: ref.authority } : {}) }); return true;
    };
    if (!transfers.every(transfer => visit("domain" in transfer && "authority" in transfer ? transfer as GoEffectReference : { domain: "dependency", authority: "dependency-effects", function: transfer.function }, transfer.aliasIndex, 0))) return undefined;
    return [...values].sort(([a], [b]) => utf8Order(a, b)).map(([, value]) => value);
  };
  type Resolution = { variable: string; transfers: GoResultCallWrite["transfers"] };
  const resolve = (site: GoResultSite, resultIndex: number, steps: GoResultStep[], reachable: boolean, transfers: GoResultCallWrite["transfers"], active: Set<string>): Resolution[] => {
    if (!spend() || transfers.length >= 16) return [];
    const key = JSON.stringify([resultRef(site), resultIndex, steps, reachable]); if (active.has(key)) return [];
    const effect = effectFor(site); if (!effect) return [];
    const nextActive = new Set(active).add(key), values: Resolution[] = [];
    for (let aliasIndex = 0; aliasIndex < effect.resultAliases.aliases.length; aliasIndex++) {
      if (!spend()) break;
      const alias = effect.resultAliases.aliases[aliasIndex]!; if (alias.resultIndex !== resultIndex) continue;
      let translated: GoResultStep[];
      if (stepPrefix(alias.resultSteps, steps, hasGoRepositoryEffects(facts))) {
        const tail = steps.slice(alias.resultSteps.length);
        if (!crossesCarrier(alias.carrier.kind, tail[0]) && !(reachable && tail.length === 0)) continue;
        translated = [...alias.inputSteps, ...tail];
      } else if (reachable && stepPrefix(steps, alias.resultSteps, hasGoRepositoryEffects(facts))) translated = alias.inputSteps;
      else continue;
      if (translated.length > 8) continue;
      for (const input of goBindingFormalInputs(site, alias.root)) {
      if(input.storage === "value-only") continue;
      const actualSteps=goVariadicInputSteps(site,input,translated,reachable); if(!actualSteps) continue;
      const ref = provider(site)!.ref;
      const chain = [...transfers, { call: resultRef(site), resultIndex, function: site.target, aliasIndex, ...(hasGoRepositoryEffects(facts) ? { domain: ref.domain, authority: ref.authority } : {}) }];
      for (const variable of input.packageRoots) values.push({ variable, transfers: chain });
      for (const origin of input.resultOrigins) {
        const producer = siteMap.get(resultRefKey(origin)); if (!producer || producer.owner !== site.owner || producer.path !== site.path) continue;
        const upstream = [...origin.steps, ...actualSteps]; if (upstream.length <= 8) values.push(...resolve(producer, origin.resultIndex, upstream, reachable, chain, nextActive));
      }
      }
    }
    return values;
  };
  const emit = (site: GoResultSite, resultIndex: number, steps: GoResultStep[], reachable: boolean, sink: GoResultCallWrite["sink"], location: Pick<GoResultCallWrite, "line" | "column" | "startOffset" | "endOffset">) => {
    for (const resolved of resolve(site, resultIndex, steps, reachable, [], new Set())) {
      const closure = certificates(resolved.transfers); if (!closure) continue;
      const value: GoResultCallWrite = { owner: site.owner, variable: resolved.variable, path: site.path, ...location, producer: { call: resultRef(site), resultIndex }, sink, transfers: resolved.transfers, certificates: closure, certainty: "possible" };
      writes.set(resultWriteKey(value), value);
    }
  };
  for (const site of sites) {
    site.resultUse.writes.forEach((write, useIndex) => { if (!write.unknowns.length) emit(site, write.resultIndex, write.steps, false, { kind: "store", useIndex }, { line: write.witness.startLine, column: write.witness.startColumn, startOffset: write.witness.startOffset, endOffset: write.witness.endOffset }); });
    if (readonly(site)) continue;
    for (const input of goBindingActualInputs(site)) {
      if (input.storage !== "reference-bearing") continue;
      const sinks: { index: number | null; steps: GoResultStep[] }[] = (effectFor(site)?.inputWrites.writes ?? []).flatMap((write, index) => (hasGoRepositoryEffects(facts) ? canonicalResultValue(write.root) === canonicalResultValue(input.formal) : JSON.stringify(write.root) === JSON.stringify(input.formal)) ? [{ index, steps: write.steps }] : []);
      sinks.push({ index: null, steps: [] });
      for (const origin of input.resultOrigins) {
        const producer = siteMap.get(resultRefKey(origin)); if (!producer || producer.owner !== site.owner || producer.path !== site.path) continue;
        for (const sink of sinks) { const actualSteps=goVariadicInputSteps(site,input,sink.steps,sink.index===null); if(!actualSteps) continue; const steps = [...origin.steps, ...actualSteps]; if (steps.length <= 8) emit(producer, origin.resultIndex, steps, sink.index === null, { kind: "call", call: resultRef(site), formal: input.formal, effectWriteIndex: sink.index, ...(hasGoRepositoryEffects(facts) ? { effectDomain: provider(site)?.ref.domain ?? null, effectAuthority: provider(site)?.ref.authority ?? null } : {}) }, { line: site.line, column: site.column, startOffset: site.startOffset, endOffset: site.endOffset }); }
      }
    }
    if (work > 8192) break;
  }
  return { writes: [...writes].sort(([a], [b]) => utf8Order(a, b)).map(([, value]) => value), candidates: [...candidates].sort(([a], [b]) => utf8Order(a, b)).map(([, value]) => value) };
}
export function deriveGoResultCallWrites(facts: GoCompilerSemanticFacts): GoResultCallWrite[] {
  const selected = new Set(facts.symbols.map(symbol => symbol.id)); return analyzeGoResultWrites(facts).writes.filter(write => selected.has(write.owner));
}
export function getGoResultWriterCandidates(facts: GoCompilerSemanticFacts): { owner: string; variable: string }[] { return analyzeGoResultWrites(facts).candidates; }

/** Graph-only local result provenance; package writer selection remains the
 * separately admitted resultCallWrites contract. These edges never discharge
 * local/formal/unknown alias obligations. */
export function getGoLocalResultStoreAliases(facts: GoCompilerSemanticFacts, admittedContext?: GoAdmittedResultContext) {
  if ((!hasGoResultBindings(facts)) || facts.dependencyInventory.effects?.version !== 3) return [];
  const ownRegistry=goCompilerEffectRegistry(facts)!,registry=admittedContext?.registry??ownRegistry;
  const provider = (site: GoResultSite) => ownRegistry.instanceFor(site)!==undefined?ownRegistry.targetFor(site):admittedContext?.provider ? admittedContext.provider(site) : registry.target(site.target);
  const effectFor = (site: GoResultSite) => provider(site)?.effect;
  const values: { site: GoResultSite; useIndex: number; aliasIndex: number; effect: GoResultEffect; ref: GoEffectReference; input: GoResultSite["inputs"][number] }[] = [];
  let work = 0;
  for (const site of (admittedContext?.sites ?? getGoCallBindings(facts).sites).filter(isGoResultSite).sort((a, b) => utf8Order(JSON.stringify(resultRef(a)), JSON.stringify(resultRef(b))))) {
    const effect = effectFor(site); if (!effect) continue;
    for (let useIndex = 0; useIndex < site.resultUse.writes.length; useIndex++) {
      const use = site.resultUse.writes[useIndex]!; if (use.unknowns.length) continue;
      for (let aliasIndex = 0; aliasIndex < effect.resultAliases.aliases.length; aliasIndex++) {
        if (++work > 8192) return values;
        const alias = effect.resultAliases.aliases[aliasIndex]!;
        if (alias.resultIndex !== use.resultIndex || !stepPrefix(alias.resultSteps, use.steps, hasGoRepositoryEffects(facts)) || !crossesCarrier(alias.carrier.kind, use.steps[alias.resultSteps.length])) continue;
        for(const input of goBindingFormalInputs(site,alias.root)) if(input.storage !== "value-only" && input.packageRoots.length === 0 && goVariadicInputSteps(site,input,[...alias.inputSteps,...use.steps.slice(alias.resultSteps.length)])) values.push({ site, useIndex, aliasIndex, effect, ref: provider(site)!.ref, input });
      }
    }
  }
  return values;
}

/** Derive additive observations only after source/shard/qualified-provider
 * admission. The explicit registry must not supply an implicit provider fallback.
 * Original projection fields and their completeness/selection audits stay intact. */
export function deriveGoAdmittedResultRelations(facts: GoCompilerSemanticFacts, context: GoAdmittedResultContext) {
  const analyzed = analyzeGoResultWrites(facts, context);
  return {resultCallWrites: analyzed.writes, resultWriterCandidates: analyzed.candidates,
    localResultStoreAliases: getGoLocalResultStoreAliases(facts, context)};
}

function verifyGoResultBindings(facts: Extract<GoCompilerSemanticFacts, { version: 4 | 5 | 6 | 7 | 8 | 9 | 10 }>, suppliedSites?: readonly GoBindingSite[]): void {
  const effectLookup = goCompilerEffectLookup(facts);
  const sites = (suppliedSites ?? getGoCallBindings(facts, true).sites).filter(isGoResultSite), byCall = new Map(sites.map(site => [resultRefKey(site), site]));
  const owners = new Map(facts.callBindingShards.index.owners.map(owner => [owner.owner, owner])), unread = new Set(facts.callBindingShards.unread.map(item => item.digest));
  const ordered = (values: string[], name: string) => { if (!strictlyOrdered(values)) throw new Error(`Native result ${name} is not ordered and unique.`); };
  const range = (value: z.infer<typeof callerWitness>, site: GoResultSite) => {
    const owner = owners.get(site.owner)!;
    if (value.startOffset >= value.endOffset || value.startLine < owner.startLine || value.endLine > owner.endLine || value.endLine < value.startLine || value.startLine === value.endLine && value.endColumn <= value.startColumn) throw new Error("Native result witness lies outside its source owner.");
  };
  const locals = (chain: z.infer<typeof localResultWitness>[], site: GoResultSite, producer: z.infer<typeof resultCallReference>) => {
    const ids = new Set<string>(); let prior = { startOffset: producer.startOffset, endOffset: producer.endOffset };
    for (const local of chain) {
      range(local.definition, site); range(local.initializer, site);
      if (ids.has(local.id) || !local.id.startsWith(`${site.owner.split("#", 1)[0]}#object:${site.path}:`) || Number(local.id.slice(local.id.lastIndexOf(":") + 1)) !== local.definition.startOffset || local.definition.endOffset > local.initializer.startOffset || local.initializer.startOffset > prior.startOffset && ids.size === 0 || ids.size === 0 && local.initializer.endOffset < prior.endOffset) throw new Error("Native result lexical chain lacks its unique defining source witness.");
      // Later initializer expressions refer to the prior identifier; its exact
      // token contents and source coordinates are checked by graph admission.
      ids.add(local.id); prior = local.definition;
    }
  };
  for (const site of sites) {
    if (site.resultStorage.length !== site.resultCount || site.resultStorage.some((result, index) => result.index !== index)) throw new Error("Native result storage omits or reorders a result ordinal.");
    const effect = effectLookup(site.target);
    if (effect && "resultCount" in effect && effect.resultCount !== null && effect.resultCount !== site.resultCount) throw new Error("Native result count differs from its dependency signature.");
    ordered(site.resultUse.unknowns, "use unknowns");
    for (let index = 1; index < site.resultUse.writes.length; index++) {
      const prior = site.resultUse.writes[index - 1]!, current = site.resultUse.writes[index]!;
      if ((prior.witness.startOffset - current.witness.startOffset || prior.resultIndex - current.resultIndex || utf8Order(JSON.stringify(prior), JSON.stringify(current))) >= 0) throw new Error("Native result stores are not source-ordered and unique.");
    }
    if (site.resultUse.useCoverage === "partial" && !site.resultUse.unknowns.length) throw new Error("Partial native result-use coverage lacks an explicit frontier.");
    for (const write of site.resultUse.writes) {
      if (write.resultIndex >= site.resultCount) throw new Error("Native result store names an unavailable result.");
      range(write.witness, site); locals(write.viaLocals, site, site); ordered(write.unknowns, "store unknowns");
      if (write.viaLocals.some(local => local.initializer.endOffset > write.witness.startOffset)) throw new Error("Native result store precedes its defining assignment.");
    }
    let originCount = 0;
    for (const input of goBindingActualInputs(site)) {
      originCount += input.resultOrigins.length; ordered(input.resultOrigins.map(origin => JSON.stringify(origin)), "origins");
      for (const origin of input.resultOrigins) {
        if (origin.owner !== site.owner || origin.path !== site.path || origin.endOffset <= origin.startOffset) throw new Error("Native result origin belongs to another source owner.");
        const producer = byCall.get(resultRefKey(origin));
        if (!producer) {
          if (!owners.get(site.owner)!.shards.some(shard => unread.has(shard.digest))) throw new Error("Native result origin lacks its loaded producing call.");
        } else if (origin.resultIndex >= producer.resultCount) throw new Error("Native result origin names an unavailable producing result.");
        locals(origin.viaLocals, site, origin);
        const actual = site.actuals[input.actualIndex]!;
        if (!origin.viaLocals.length && (origin.startOffset < actual.startOffset || origin.endOffset > actual.endOffset)) throw new Error("Direct result origin lies outside its actual expression.");
        if (origin.viaLocals.some(local => local.initializer.endOffset > actual.startOffset)) throw new Error("Result-origin use precedes its defining assignment.");
      }
    }
    if (originCount > 64) throw new Error("Native call exceeds its aggregate result-origin bound.");
  }
}

/** Reusable receiver-only admission; source-call/owner checks remain separate. */
export function verifyGoReceiverAdjustmentBinding(facts:GoCompilerSemanticFacts,site:GoBindingSite,instances=goCompilerInstantiationRegistry(facts)):void{
 const membership=instances?.binding(site);
    if(site.receiverAdjustment){if(!facts.callInstantiationIndex)throw Error('Receiver adjustment lacks structural types.');const receiverKey=membership?instances!.instance(membership.instance)!.instance.signature.receiver:null;const adjustment=validateGoReceiverAdjustment(site.receiverAdjustment,{types:facts.callInstantiationIndex.types,...(receiverKey?{receiverTypeKey:receiverKey}:{})}),receiver=site.inputs.find(input=>input.formal.kind==='receiver');if(!facts.callInstantiationIndex||!receiver||receiver.actualIndex!==0||receiver.passing!==adjustment.passing||!receiver.unknowns.includes('receiver-projection-transfer-required')||!site.selection||site.selection.kind!=='method-value'||JSON.stringify(adjustment.steps.filter(step=>step.kind==='field').map(step=>step.index))!==JSON.stringify(site.selection.index.slice(0,-1)))throw Error('Receiver adjustment differs from its selected typed binding.');}
}
/** Existing typed site checks reused for authenticated whole-owner shard units.
 * This does not establish the selected call frontier or derived-write coverage. */
export function verifyGoBindingSiteRecords(facts: GoCompilerSemanticFacts, sites: readonly GoBindingSite[]) {
  const instances=goCompilerInstantiationRegistry(facts);
  const effectLookup = goCompilerEffectLookup(facts);
  const signatureLookup = (target:string) => { const effect=effectLookup(target);return hasGoRepositoryEffects(facts)&&(!effect?.path||!effect.bodyDigest)?undefined:effect; };
  const symbols = new Map(facts.symbols.map(item => [item.id, item]));
  const selectedOwners = new Set(symbols.keys());
  if (hasGoBindingShards(facts)) for (const owner of facts.callBindingShards.index.owners) if (!symbols.has(owner.owner)) symbols.set(owner.owner, { id: owner.owner, path: owner.path, name: owner.owner, startLine: owner.startLine, endLine: owner.endLine });
  const variables = new Set(facts.directState?.variables.map(item => item.id) ?? []);
  const siteKeys = new Set<string>(), matched = new Map<string, number>();
  const key = (site: { owner: string; path: string; line: number; column: number; target?: string | undefined }) => JSON.stringify([site.owner, site.path, site.line, site.column, site.target]);
  // Index the exact same source-call identity once. Rescanning every compiler
  // call for each binding turns admission into quadratic serialization work.
  const directCallKeys = new Set(facts.calls.filter(call => call.kind === "direct" && selectedOwners.has(call.owner)).map(key));
  const ordered = (values: string[]) => values.every((value, index) => index === 0 || Buffer.compare(Buffer.from(values[index - 1]!), Buffer.from(value)) < 0);
  const validRange = (value: z.infer<typeof callBindingsSchema>["sites"][number]["actuals"][number] | z.infer<typeof callBindingsSchema>["sites"][number]) => value.endOffset > value.startOffset && (value.endLine > value.line || value.endLine === value.line && value.endColumn > value.column);
  for (const site of sites) {
    const membership=instances?.binding(site);
    verifyGoReceiverAdjustmentBinding(facts,site,instances);

    if(site.nativeInstanceContext){
      // Validate the compiler's raw membership even when the complete original
      // build is unavailable.  The richer registry is deliberately absent in
      // that case, because it would otherwise turn a missing authority into a
      // false mismatch and fail the entire proof instead of retaining a gap.
      if(!facts.callInstantiationIndex)throw Error("Native instance context lacks a compiler instance index.");
      const witness=validateGoNativeInstanceContext(site.nativeInstanceContext,site,facts.callInstantiationIndex);
      if(instances&&(witness.calleeInstanceId!==null&&membership?.instance!==witness.calleeInstanceId||witness.calleeNonGeneric&&membership&&(!instances.instance(membership.instance)||goCallableRequiresInstantiation(instances.instance(membership.instance)!.instance))))throw Error("Native instance context differs from its source-bound call membership.");
    }
    const owner = symbols.get(site.owner), siteKey = JSON.stringify([site.owner, site.path, site.startOffset, site.endOffset, site.target]);
    if (!owner || owner.path !== site.path || site.line < owner.startLine || site.endLine > owner.endLine || !validRange(site) || !facts.sourceDigests[site.path] || siteKeys.has(siteKey)
      || selectedOwners.has(site.owner) && !directCallKeys.has(key(site)) || !ordered(site.unknowns)) throw new Error("Typed call binding lacks its unique source call.");
    siteKeys.add(siteKey); if (selectedOwners.has(site.owner)) matched.set(key(site), (matched.get(key(site)) ?? 0) + 1);
    for (const actual of site.actuals) if (!validRange(actual) || actual.startOffset < site.startOffset || actual.endOffset > site.endOffset || actual.line < site.line || actual.endLine > site.endLine) throw new Error("Typed actual lies outside its call.");
    validateGoVariadicPack(site);
    const formals = new Set<string>();
    for (const input of site.inputs) { const key=JSON.stringify(input.formal); if(formals.has(key)) throw new Error("Repeated ordinary formal binding."); formals.add(key); }
    for (const input of goBindingActualInputs(site)) {
      const formal = JSON.stringify(input.formal), root = input.root;
      if (input.actualIndex >= site.actuals.length || !ordered(input.packageRoots) || !ordered(input.unknowns) || input.packageRoots.some(id => !variables.has(id)) || input.storage !== "reference-bearing" && input.packageRoots.length) throw new Error("Typed call input has invalid formal or package-state binding.");
      formals.add(formal);
      if (root.kind === "package" && (!variables.has(root.id) || input.storage === "reference-bearing" && !input.packageRoots.includes(root.id))) throw new Error("Typed package input lacks its declared root.");
      if ((root.kind === "local" || root.kind === "formal") && (root.owner !== site.owner || !root.id.startsWith(`${site.owner.split("#", 1)[0]}#object:${site.path}:`) || !/:\d+$/u.test(root.id))) throw new Error("Typed lexical input belongs to another source owner.");
      if (root.kind === "formal" && (root.formalKind === "argument" ? root.index === undefined : root.index !== undefined)) throw new Error("Typed formal root has an inconsistent ordinal.");
      if ((root.kind === "unknown" || input.passing === "unknown" || input.storage === "unknown") && !input.unknowns.length && !site.unknowns.length) throw new Error("Unresolved typed input lacks its explicit uncertainty.");
      const effect = signatureLookup(site.target);
      if (effect && (input.formal.kind === "receiver" ? !effect.receiver : input.formal.index >= effect.parameterCount)) throw new Error("Call binding names an unavailable callee formal.");
    }
    if (!site.unknowns.length) {
      const effect = signatureLookup(site.target);
      const receiver = Boolean(site.selection || effect?.receiver);
      const inputs=goBindingActualInputs(site), pack="variadicPack" in site ? site.variadicPack : undefined;
      const actualIndices = new Set(inputs.map(input => input.actualIndex));
      if (inputs.length !== site.actuals.length || actualIndices.size !== site.actuals.length
        || effect && site.inputs.length + Number(Boolean(pack)) !== effect.parameterCount + Number(Boolean(effect.receiver))
        || site.inputs.some(input => input.formal.kind === "receiver"
          ? !receiver || input.actualIndex !== 0
          : input.actualIndex !== input.formal.index + Number(receiver))
        || receiver && !goBindingActualInputs(site).some(input => input.formal.kind === "receiver")) throw new Error("Supported typed call binding omits or reorders a formal/actual input.");
    }
  }
  if (hasGoResultBindings(facts)) verifyGoResultBindings(facts, sites);
  return {matched,key};
}

export function verifyGoCallBindings(facts: GoCompilerSemanticFacts): void {
  if(facts.declarationIdentities){if(!facts.dependencyInventory)throw Error("Declaration identity lacks build authority.");verifyGoDeclarationIdentities(facts.declarationIdentities,{...facts,dependencyInventory:facts.dependencyInventory});}
  goCompilerInstantiationRegistry(facts);
  if (hasGoRepositoryEffects(facts)) {
    verifyGoRepositoryEffects(facts.repositoryEffects, facts);
    if (hasGoInitialization(facts)) verifyGoDependencyInitialization(facts.initializationInventory, facts, compilerWireProjection(facts));
    const targets = new Set([...facts.calls.filter(call => call.kind === "direct").map(call => call.target), ...getGoCallBindings(facts, true).sites.map(site => site.target)]);
    const nominated = goNominatedInstanceRootRegistry(facts);
    if ([...facts.repositoryEffects.rootRefs, ...facts.repositoryEffects.projectionOmittedRoots].some(ref => !targets.has(ref.function) && !nominated.has(goEffectReferenceKey(ref)))) throw new Error("Repository effect roots differ from the loaded/direct call frontier.");
  }
  const effectLookup = goCompilerEffectLookup(facts);
  const signatureLookup = (target: string) => { const effect = effectLookup(target); return hasGoRepositoryEffects(facts) && (!effect?.path || !effect.bodyDigest) ? undefined : effect; };
  const effects = facts.dependencyInventory?.effects;
  if ((hasGoBindingShards(facts)) && effects?.version !== ((hasGoResultBindings(facts)) ? 3 : 2) || effects && effects.version !== (facts.version === 1 ? 1 : (hasGoResultBindings(facts)) ? 3 : 2)) throw new Error("Compiler bindings and dependency effect capabilities differ.");
  if (facts.version === 1) return;
  const bindings = getGoCallBindings(facts);
  if (facts.version === 2 && (Buffer.byteLength(JSON.stringify(bindings)) > 3 * 1024 * 1024 || bindings.truncated !== (bindings.omittedSites > 0))) throw new Error("Compiler call-binding bounds are inconsistent.");
  const {matched,key} = verifyGoBindingSiteRecords(facts, ((hasGoBindingShards(facts)) ? getGoCallBindings(facts, true) : bindings).sites);
  const direct = new Map<string, number>();
  for (const call of facts.calls) if (call.kind === "direct") direct.set(key(call), (direct.get(key(call)) ?? 0) + 1);
  if ([...matched].some(([id, count]) => count > (direct.get(id) ?? 0)) || !bindings.truncated && [...direct].some(([id, count]) => matched.get(id) !== count)) throw new Error("Compiler projection hides or duplicates typed call bindings.");
  if (facts.version === 7 || (facts.version === 8 || facts.version === 9 || facts.version === 10)) verifyGoArgumentCopies(facts);
  if (hasGoEvaluationProvenance(facts)) { const registry=goCompilerEffectRegistry(facts); verifyGoEvaluationProjection(facts.evaluationProvenance,{inventoryDigest:facts.inventoryDigest,dependencyInventoryDigest:facts.dependencyInventory.inventoryDigest,repositoryInventoryDigest:facts.repositoryEffects.inventoryDigest,sourceDigests:facts.sourceDigests,sites:bindings.sites,getEffect:ref=>registry!.get(ref),instanceForCall:goCompilerEvaluationInstanceResolver(facts,registry),...(facts.callInstantiationIndex?{typeKeys:new Set(facts.callInstantiationIndex.types.map(entry=>entry.id)),structuralTypes:facts.callInstantiationIndex.types}:{})}); }
  if (hasGoCarrierFlow(facts)) {
    const registry=goCompilerEffectRegistry(facts)!;
    verifyGoCarrierFlowProjection(facts.carrierFlow,{inventoryDigest:facts.inventoryDigest,dependencyInventoryDigest:facts.dependencyInventory.inventoryDigest,repositoryInventoryDigest:facts.repositoryEffects.inventoryDigest,sourceDigests:facts.sourceDigests,
      symbol:id=>facts.symbols.find(symbol=>symbol.id===id),effect:ref=>registry.get(ref),flowUnit:()=>undefined});
  }
  if (hasGoBindingShards(facts)) getGoUnreadWriterCandidates(facts);
  if (JSON.stringify(deriveGoInputCallWrites(facts)) !== JSON.stringify(facts.inputCallWrites)) throw new Error("Compiler possible input writes differ from their typed bindings and admitted effects.");
  if ((hasGoResultBindings(facts)) && (hasGoRepositoryEffects(facts) ? canonicalResultValue(deriveGoResultCallWrites(facts)) !== canonicalResultValue(facts.resultCallWrites) : JSON.stringify(deriveGoResultCallWrites(facts)) !== JSON.stringify(facts.resultCallWrites))) throw new Error("Compiler possible result writes differ from their native uses and source alias witnesses.");
}

/** Legacy digests omitted selected language/manifests and non-Go inputs.
 * Only a complete compiler-authoritative source build can transfer knowledge
 * between distinct observations. This does not claim runtime image parity. */
export function hasCompleteGoSourceBuild(facts: GoCompilerSemanticFacts): boolean {
  return facts.dependencyInventory?.buildIdentityScope === "complete-original-source-build-v2" && Boolean(facts.dependencyInventory.buildDigest);
}

export function sameGoSourceBuild(left: GoCompilerSemanticFacts, right: GoCompilerSemanticFacts): boolean {
  return (left.version >= 8) === (right.version >= 8) && hasCompleteGoSourceBuild(left) && hasCompleteGoSourceBuild(right) && goSourceWorld(left.revision, left.dependencyInventory!.buildDigest) === goSourceWorld(right.revision, right.dependencyInventory!.buildDigest) && left.compiler === right.compiler
    && left.dependencyInventory!.buildDigest === right.dependencyInventory!.buildDigest;
}

/** A later typed observation can resolve a previously unknown call only in
 * the same immutable build. Runtime target observations are not substitutes
 * for this static single-target evidence. Legacy records lack this premise. */
export function resolvedGoCall(facts: GoCompilerSemanticFacts, site: GoCompilerSemanticFacts["calls"][number], observations: readonly GoCompilerSemanticFacts[]) {
  if (!hasCompleteGoSourceBuild(facts)) return site;
  const sameCoordinate = (next: GoCompilerSemanticFacts["calls"][number]) => next.owner === site.owner && next.path === site.path && next.line === site.line && next.column === site.column && next.execution === site.execution;
  // Nested calls such as factory()() can share a start coordinate. Without a
  // unique AST site identity, never transfer the inner target to the outer call.
  if (facts.calls.filter(sameCoordinate).length !== 1) return site;
  const candidates = observations.filter(candidate => sameGoSourceBuild(facts, candidate) && candidate.sourceDigests[site.path] === facts.sourceDigests[site.path])
    .flatMap(candidate => {
      const bucket = candidate.calls.filter(sameCoordinate);
      return bucket.length === 1 && bucket[0]!.kind === "direct" && bucket[0]!.target ? bucket : [];
    });
  const targets = new Set(candidates.map(candidate => candidate.target));
  if (targets.size > 1 || site.kind === "direct" && targets.size && !targets.has(site.target)) throw new Error("Compiler observations disagree on a statically resolved call target.");
  return candidates[0] ?? site;
}

/** Old observations remain useful for possible dependencies. Their missing
 * scheduling metadata may be supplied by a newer native inventory only when
 * that inventory covers the same source bytes, symbols and call sites. This
 * does not discharge any dynamic-call or goroutine-lifetime obligation. */
export function hasGoExecutionModeCoverage(facts: GoCompilerSemanticFacts, observations: readonly GoCompilerSemanticFacts[]): boolean {
  if (facts.executionModes) return true;
  if (!hasCompleteGoSourceBuild(facts)) return false;
  const siteKey = (site: GoCompilerSemanticFacts["calls"][number]) => JSON.stringify([site.owner, site.path, site.line, site.column, site.kind, site.target ?? null]);
  return observations.some(candidate => {
    if (!candidate.executionModes || !sameGoSourceBuild(facts, candidate)
      || Object.entries(facts.sourceDigests).some(([path, digest]) => candidate.sourceDigests[path] !== digest)) return false;
    const symbols = new Map(candidate.symbols.map(symbol => [symbol.id, symbol]));
    if (facts.symbols.some(symbol => {
      const next = symbols.get(symbol.id);
      return !next || next.path !== symbol.path || next.startLine !== symbol.startLine || next.endLine !== symbol.endLine;
    })) return false;
    const available = new Map<string, number>();
    for (const site of candidate.calls) { const key = siteKey(site); available.set(key, (available.get(key) ?? 0) + 1); }
    for (const site of facts.calls) {
      const key = siteKey(site), count = available.get(key) ?? 0;
      if (!count) return false;
      available.set(key, count - 1);
    }
    return true;
  });
}

/** The same source-owned state/alias checks serve runtime and static admission. */
function verifyGoCompilerStateFacts(facts: GoCompilerSemanticFacts, symbols: Map<string, GoCompilerSemanticFacts["symbols"][number]>) {
  const state = facts.directState;
  const initializationRoots = state?.packages.flatMap(pkg => [...pkg.zeroInitializers, ...pkg.variableInitializers.map(entry => entry.owner), ...pkg.functionInitializers]) ?? [];
  const stateAccesses = new Map<string, NonNullable<typeof state>["accesses"]>(), stateWriters = new Map<string, Set<string>>();
  const stateLinks = new Map<string, Set<string>>();
  if (state) {
    const variables = new Map(state.variables.map(item => [item.id, item]));
    if (variables.size !== state.variables.length || new Set(state.packages.map(pkg => pkg.package)).size !== state.packages.length || new Set(initializationRoots).size !== initializationRoots.length) throw new Error("Compiler state inventory has duplicate identities.");
    for (const variable of state.variables) if (variable.id !== `${variable.package}#var:${variable.name}` || (variable.path ? !variable.line || !variable.column || !facts.sourceDigests[variable.path] : variable.line !== undefined || variable.column !== undefined)) throw new Error("Compiler state declaration lacks source ownership.");
    for (const pkg of state.packages) {
      for (const id of [...pkg.zeroInitializers, ...pkg.variableInitializers.map(entry => entry.owner), ...pkg.functionInitializers]) if (!id.startsWith(`${pkg.package}#`) || !symbols.has(id)) throw new Error("Compiler initializer lacks package/source ownership.");
      for (const id of [...pkg.zeroInitializers, ...pkg.variableInitializers.map(entry => entry.owner), ...pkg.functionInitializers]) if (symbols.get(id)?.sourceKind !== "package-initializer") throw new Error("Compiler synthetic initializer lacks its non-observation marker.");
      for (const entry of pkg.variableInitializers) for (const id of entry.variables) if (!variables.has(id) || !state.accesses.some(access => access.owner === entry.owner && access.variable === id && access.mode === "write")) throw new Error("Compiler variable initializer lacks its assignment.");
    }
    for (const access of state.accesses) {
      const owner = symbols.get(access.owner);
      if (!owner || owner.path !== access.path || access.line < owner.startLine || access.line > owner.endLine || !variables.has(access.variable)) throw new Error("Compiler state access lacks its owning symbol/declaration.");
      const entries = stateAccesses.get(access.owner) ?? []; entries.push(access); stateAccesses.set(access.owner, entries);
      if (access.mode !== "read") { const writers = stateWriters.get(access.variable) ?? new Set<string>(); writers.add(access.owner); stateWriters.set(access.variable, writers); }
    }
    const accessModes = new Map<string, Set<string>>();
    for (const access of state.accesses) { const key = JSON.stringify([access.owner, access.variable]), modes = accessModes.get(key) ?? new Set<string>(); modes.add(access.mode); accessModes.set(key, modes); }
    for (const alias of state.aliases ?? []) {
      const owner = symbols.get(alias.owner), fromModes = accessModes.get(JSON.stringify([alias.owner, alias.from])), toModes = accessModes.get(JSON.stringify([alias.owner, alias.to]));
      if (!owner || owner.path !== alias.path || alias.line < owner.startLine || alias.line > owner.endLine || alias.from === alias.to || !variables.has(alias.from) || !variables.has(alias.to)
        || !fromModes || !["write", "read-write", "reachable-write"].some(mode => fromModes.has(mode)) || !toModes || !["read", "read-write", "reachable-write", "address"].some(mode => toModes.has(mode))) throw new Error("Compiler state alias lacks its source-bound assignment and input.");
      for (const [from, to] of [[alias.from, alias.to], [alias.to, alias.from]] as const) { const links = stateLinks.get(from) ?? new Set<string>(); links.add(to); stateLinks.set(from, links); const writers = stateWriters.get(from) ?? new Set<string>(); writers.add(alias.owner); stateWriters.set(from, writers); }
    }
    for (const gap of state.gaps) { const owner = symbols.get(gap.owner); if (!owner || owner.path !== gap.path || gap.line < owner.startLine || gap.line > owner.endLine) throw new Error("Compiler state gap lacks its owning symbol."); }
  }
  if (facts.version !== 1) for (const write of facts.inputCallWrites) {
    const access = { owner: write.owner, variable: write.variable, path: write.path, line: write.line, column: write.column, mode: "reachable-write" as const };
    const accesses = stateAccesses.get(write.owner) ?? []; accesses.push(access); stateAccesses.set(write.owner, accesses);
    const writers = stateWriters.get(write.variable) ?? new Set<string>(); writers.add(write.owner); stateWriters.set(write.variable, writers);
  }
  for (const candidate of getGoResultWriterCandidates(facts)) { const writers = stateWriters.get(candidate.variable) ?? new Set<string>(); writers.add(candidate.owner); stateWriters.set(candidate.variable, writers); }
  for (const candidate of getGoUnreadWriterCandidates(facts)) { const writers = stateWriters.get(candidate.variable) ?? new Set<string>(); writers.add(candidate.owner); stateWriters.set(candidate.variable, writers); }
  // Admit the same conservative writer cone as acquisition, using only the
  // source-bound C units actually delivered by this projection.
  const carrierCandidates=facts.version===10?deriveGoCarrierWriterCandidates(facts.carrierFlow.sources[0]?.units??[],facts.directState.variables.map(variable=>variable.id)):{accesses:[],unresolvedOwners:[]};
  const carrierReads=new Map<string,Set<string>>();
  for(const access of carrierCandidates.accesses){if(access.mode==='read'){const reads=carrierReads.get(access.owner)??new Set<string>();reads.add(access.variable);carrierReads.set(access.owner,reads);}else{const writers=stateWriters.get(access.variable)??new Set<string>();writers.add(access.owner);stateWriters.set(access.variable,writers);}}
  return {stateAccesses,stateWriters,stateLinks,initializationRoots,carrierCandidates,carrierReads};
}

/** Expand lossless static transport only after its exact bounded wire admits.
 * The returned view carries no runtime fields and is not an opaque source handle. */
export function decodeGoNativeCompilerAuthority(value:unknown,sourcePath:string):Extract<GoCompilerSemanticFacts,{version:8}> {
 // Decoding is a pure function of the exact JSON wire and source path. Every
 // frontier quantum re-admits the same retained authority several times, so
 // reuse the verified view by content and give each caller a private copy.
 let wire:string|undefined;try{wire=plainJsonWire(value);}catch{wire=undefined;}
 const key=wire===undefined?undefined:createHash("sha256").update(sourcePath).update("\0").update(wire).digest("hex"),cached=key===undefined?undefined:decodedNativeAuthorities.get(key);
 if(key!==undefined&&cached){decodedNativeAuthorities.delete(key);decodedNativeAuthorities.set(key,cached);const facts=structuredClone(cached.facts);staticCompilerWireBytes.set(facts,cached.bytes);return facts;}
 const facts=decodeUncachedGoNativeCompilerAuthority(value,sourcePath);
 if(key!==undefined){
  const bytes=staticCompilerWireBytes.get(facts)!;decodedNativeAuthorities.set(key,{facts:structuredClone(facts),bytes});decodedNativeAuthorityBytes+=bytes;
  for(const [oldest,entry] of decodedNativeAuthorities){if(decodedNativeAuthorityBytes<=MAX_DECODED_NATIVE_AUTHORITY_BYTES)break;decodedNativeAuthorities.delete(oldest);decodedNativeAuthorityBytes-=entry.bytes;}
 }
 return facts;
}
const MAX_DECODED_NATIVE_AUTHORITY_BYTES=32*1024*1024;
const decodedNativeAuthorities=new Map<string,{facts:Extract<GoCompilerSemanticFacts,{version:8}>;bytes:number}>();let decodedNativeAuthorityBytes=0;
/** JSON text identifies a value only when nothing is dropped or coerced. */
function plainJsonWire(value:unknown):string|undefined {
 let plain=true;
 const wire=JSON.stringify(value,function(this:Record<string,unknown>,key,item){
  const own=this[key],prototype=own!==null&&typeof own==="object"?Object.getPrototypeOf(own):null;
  if(own===undefined||typeof own==="function"||typeof own==="symbol"||typeof own==="number"&&(!Number.isFinite(own)||Object.is(own,-0))||prototype!==null&&prototype!==Object.prototype&&prototype!==Array.prototype)plain=false;
  return item;
 });
 return plain?wire:undefined;
}
function decodeUncachedGoNativeCompilerAuthority(value:unknown,sourcePath:string):Extract<GoCompilerSemanticFacts,{version:8}> {
 const authority=validateGoNativeCompilerAuthority(value);
 const fail=():never=>{throw Error("Static unresolved-call indices differ from native calls.");};
 const {kind:_kind,scope:_scope,version:_version,target:_target,selectedOwners,unresolvedCallIndices,...fields}=authority;
 const symbols=new Set(authority.symbols.map(symbol=>symbol.id));
 if(!Array.isArray(unresolvedCallIndices))fail();
 let cursor=0,previous=-1;
 for(const index of unresolvedCallIndices){if(!Number.isSafeInteger(index)||index<=previous||index<0||index>=authority.calls.length)fail();previous=index;}
 for(let index=0;index<authority.calls.length;index++){
  const call=authority.calls[index]!;
  if(call.kind!=="builtin"&&(call.kind!=="direct"||!symbols.has(call.target)))if(unresolvedCallIndices[cursor++]!==index)fail();
 }
 if(cursor!==unresolvedCallIndices.length)fail();
 const parsed=goNativeCompilerSemanticSchema.parse({...fields,version:8,unresolvedCalls:unresolvedCallIndices.map(index=>authority.calls[index]!)});
 if(!parsed.sourceDigests[sourcePath])fail();
 const facts={...parsed,sourcePath};
 staticCompilerWireBytes.set(facts,Buffer.byteLength(JSON.stringify(value)));
 try{verifyGoStaticCompilerSemanticFacts(facts,selectedOwners);}catch(error){staticCompilerWireBytes.delete(facts);throw error;}
 return facts;
}

/** Static inventory membership is source authority, never observed reachability. */
export function verifyGoStaticCompilerSemanticFacts(facts: Extract<GoCompilerSemanticFacts,{version:8}>, selectedOwners: readonly string[]): void {
  const symbols = new Map(facts.symbols.map(symbol=>[symbol.id,symbol]));
  if(symbols.size!==facts.symbols.length || new Set(selectedOwners).size!==selectedOwners.length || selectedOwners.some(owner=>!symbols.has(owner)))throw Error("Static compiler owners differ from native membership.");
  const entries=new Set<string>();
  for(const symbol of facts.symbols){
    if(symbol.endLine<symbol.startLine||!facts.sourceDigests[symbol.path]||symbol.sourceKind!=="package-initializer"&&(!symbol.entryId||entries.has(symbol.entryId)))throw Error("Static compiler symbol lacks physical source identity.");
    if(symbol.entryId)entries.add(symbol.entryId);
  }
  for(const site of facts.calls){const owner=symbols.get(site.owner);if(!owner||owner.path!==site.path||site.line<owner.startLine||site.line>owner.endLine||site.kind!=="dynamic-function"&&!site.target)throw Error("Static compiler call lacks its exact owner.");}
  const unresolved=facts.calls.filter(site=>site.kind!=="builtin"&&(site.kind!=="direct"||!site.target||!symbols.has(site.target)));
  if(JSON.stringify(unresolved)!==JSON.stringify(facts.unresolvedCalls))throw Error("Static compiler unresolved calls differ from the inventory.");
  verifyGoCallBindings(facts);
  verifyGoCompilerStateFacts(facts,symbols);
  verifyGoDependencyProjection(facts.dependencyInventory,facts.compiler,goDependencyVerificationFrontier(facts),facts.inventoryDigest,goDeclarationDependencyPackages(facts));
}

/** Admission of sealed compiler facts, not a causal certificate. A valid call
 * projection cannot discharge data-flow, dynamic dispatch, or background work.
 * The caller must first verify the containing Worlds evidence digest. */
export function verifyGoCompilerCallEvidence(value: unknown, revision: string, traceIds: readonly string[]): GoCompilerCallProjection | null {
  if (!value || typeof value !== "object" || !("compilerCalls" in value)) return null;
  // Decode only the local verification view; callers retain the exact signed wire envelope.
  const verificationValue = "sourceTrace" in value ? { ...value, sourceTrace: decodeGoSourceTraceFrames(value.sourceTrace) } : value;
  if ("sourceTrace" in verificationValue && verificationValue.sourceTrace && typeof verificationValue.sourceTrace === "object") { const raw = verificationValue.sourceTrace as Record<string, unknown>; if (raw.version !== 2 && ["sourceCoordinates", "catalogDigest", "sourceInventoryDigest", "coordinateGaps"].some(key => raw[key] !== undefined)) throw new Error("Legacy runtime trace cannot claim physical coordinate authority."); }
  const envelope = z.object({ source: z.string(), sourcePath, sourceDigest: digest, traceId: z.string(), session: z.object({ id: z.string(), revision: z.string(), image: digest, name: z.string().optional(), capsuleDigest: digest.optional(), startupPremise: z.unknown().optional() }), sourceTrace: z.union([traceV1, traceV2]), sourceExecution: z.unknown().optional(), applicationBuildPremise: z.unknown().optional(), sourceCatalog:z.unknown().optional(), compilerEvidenceImage: z.unknown().optional(), evaluationAcquisition: z.unknown().optional(), carrierAcquisition: z.unknown().optional(), compilerCalls: projection }).parse(verificationValue);
  const facts = envelope.compilerCalls, trace = envelope.sourceTrace;
  // An execution of another revision's identical build verifies against its
  // own revision; only a proven build-input grant lets it into this analysis.
  if (envelope.source !== revision && inheritedGoSourceWorld(envelope.source, revision, facts.dependencyInventory?.buildDigest)) revision = envelope.source;
  const startupPremise = verifyGoStartupPremise(envelope.session, { revision, image: facts.image, sessionId: facts.sessionId });
  let applicationBuildPremise: Readonly<GoApplicationBuildPremise> | undefined;
  if (envelope.applicationBuildPremise !== undefined) {
    if (!startupPremise || envelope.sourceExecution === undefined) throw new Error("Application build premise lacks its runtime and coverage observations.");
    applicationBuildPremise=verifyGoApplicationBuildPremise(envelope.applicationBuildPremise,{
      revision,image:facts.image,sessionId:facts.sessionId,containerId:startupPremise.containerId,capsuleDigest:startupPremise.capsuleDigest,
      compilerCalls:facts,sourceTrace:trace,sourceExecution:envelope.sourceExecution,
    });
  }
  // Native facts read from a separate demand evidence image must name this
  // projection, this application binary and exactly the demands acquired.
  if (envelope.compilerEvidenceImage !== undefined) verifyGoCompilerEvidenceImage(envelope.compilerEvidenceImage, { facts, applicationBuildPremise, evaluationAcquisition: envelope.evaluationAcquisition as { digest?: unknown } | undefined, carrierAcquisition: envelope.carrierAcquisition as { digest?: unknown } | undefined });
  const marked = (facts.version === 8 || facts.version === 9 || facts.version === 10);
  if (marked !== (trace.version === 2) || marked !== Boolean(facts.dependencyInventory?.effects?.sourceCoordinates) || hasGoRepositoryEffects(facts) && marked !== Boolean(facts.repositoryEffects.sourceCoordinates) || hasGoInitialization(facts) && marked !== Boolean(facts.initializationInventory.inventory.sourceCoordinates)) throw new Error("Compiler, runtime, and effect coordinate capabilities disagree.");
  if (trace.version === 2) {
    for (const [path, digest] of Object.entries(trace.sourceDigests)) if (facts.sourceDigests[path] !== digest) throw new Error("Runtime physical mapping differs from compiler source bytes.");
    for (const entry of trace.executed) if (trace.sourceDigests[entry.path] !== entry.sourceDigest) throw new Error("Runtime entry token lacks source-bound physical coordinates.");
    const gaps = new Set<string>();
    for (const gap of trace.coordinateGaps) {
      const key = JSON.stringify([gap.request, gap.source ?? null, gap.frame, gap.reason]);
      if (gaps.has(key) || !(trace.requests ?? []).some(request => request.ordinal === gap.request) || gap.source && !trace.sourceDigests[gap.source.path]) throw new Error("Runtime coordinate gaps are duplicate or lack request/source binding.");
      gaps.add(key);
    }
  }
  const spawnedWork = trace.spawnedWork === undefined ? undefined : verifyGoSpawnedWork(trace.spawnedWork, { requests: trace.requests ?? [] });
  if (spawnedWork && (trace.version === 2) !== (spawnedWork.version === 2)) throw new Error("Spawned work coordinate version differs from its request trace.");
  if (trace.version === 2) {
    const entries = [...trace.executed, ...spawnedWork?.tasks.flatMap(task => task.executed.map(entry => traceV2.shape.executed.element.parse(entry))) ?? []];
    const requests = new Set((trace.requests ?? []).map(request => request.ordinal));
    const gapKeys = new Set(trace.coordinateGaps.map(gap => JSON.stringify([gap.request, gap.reason, gap.frame.function, gap.frame.path, gap.frame.line])));
    for (const entry of entries) if (!requests.has(entry.request) || trace.sourceDigests[entry.path] !== entry.sourceDigest) throw new Error("Runtime entry token lacks its request/source-bound physical coordinates.");
    const validateFrames = (frames: unknown[], request: number, source?: { path: string; line: number }) => {
      for (const [index, value] of frames.entries()) {
        const frame = physicalFrame.parse(value);
        if (frame.function !== undefined && frame.function !== frame.raw.function) throw new Error("Runtime frame changed its retained raw function.");
        if (frame.scope === "repository") {
          if (trace.sourceDigests[frame.path] !== frame.mapping.sourceDigest || frame.mapping.status === "entry-token" && (index !== 0 || source?.path !== frame.path || source.line !== frame.line || !entries.some(entry => entry.request === request && entry.path === frame.path && entry.line === frame.line && entry.sourceDigest === frame.mapping.sourceDigest))) throw new Error("Runtime frame lacks its source-bound physical mapping.");
        } else {
          if (frame.path !== frame.raw.path || frame.line !== frame.raw.line) throw new Error("Unmapped runtime frame changed its raw coordinates.");
          if (frame.scope === "unresolved" && !gapKeys.has(JSON.stringify([request, frame.mapping.status, frame.raw.function, frame.raw.path, frame.raw.line]))) throw new Error("Runtime stack hides an unresolved coordinate mapping.");
        }
      }
    };
    for (const value of [...trace.observedStacks, ...spawnedWork?.tasks.flatMap(task => task.observedStacks) ?? []]) {
      const stack = physicalStack.parse(value);
      if (trace.sourceDigests[stack.source.path] !== stack.source.sourceDigest || !entries.some(entry => entry.request === stack.request && entry.path === stack.source.path && entry.line === stack.source.line && entry.entryId === stack.source.entryId && entry.sourceDigest === stack.source.sourceDigest) || !requests.has(stack.request)) throw new Error("Runtime physical stack lacks its observed entry/request.");
      const first = stack.frames[0];
      if (!first || first.scope === "external" || first.scope === "repository" && (first.path !== stack.source.path || first.line !== stack.source.line)) throw new Error("Runtime stack has a contradictory entry coordinate.");
      validateFrames(stack.frames, stack.request, stack.source);
    }
    for (const task of spawnedWork?.tasks ?? []) {
      validateFrames(task.created.stack, task.request);
      validateFrames(task.created.entryStack, task.request);
    }
  }
  const observedStacks = [...trace.observedStacks ?? [], ...spawnedWork?.tasks.flatMap(task => task.observedStacks) ?? []];
  const executed = [...trace.executed, ...spawnedWork?.tasks.flatMap(task => task.executed) ?? []];
  if (envelope.source !== revision || envelope.session.revision !== revision || envelope.traceId !== trace.traceId || !traceIds.includes(trace.traceId)
    || envelope.session.id !== trace.sessionId || envelope.session.image !== trace.image || envelope.sourcePath !== facts.sourcePath || !trace.compiler.startsWith(`go version ${facts.compiler} `)) throw new Error("Compiler facts have a different execution binding.");
  for (const field of ["revision", "image", "requestDigest", "traceId", "sessionId"] as const) if (facts[field] !== trace[field]) throw new Error("Compiler facts belong to another source observation.");
  if (facts.revision !== revision) throw new Error("Compiler facts have a different source revision.");
  const symbols = new Map(facts.symbols.map(item => [item.id, item]));
  if (symbols.size !== facts.symbols.length || new Set(facts.roots).size !== facts.roots.length) throw new Error("Compiler facts contain duplicate identities.");
  if ((facts.version === 8 || facts.version === 9 || facts.version === 10)) { const entries = facts.symbols.filter(item => item.sourceKind !== "package-initializer").map(item => item.entryId); if (new Set(entries).size !== entries.length) throw new Error("Physical compiler symbols have duplicate entry tokens."); }
  for (const item of facts.symbols) if (item.endLine < item.startLine || !facts.sourceDigests[item.path] || marked && item.sourceKind !== "package-initializer" && !("entryId" in item && item.entryId)) throw new Error("Compiler symbol lacks source coordinates or digest.");
  for (const id of facts.roots) {
    const root = symbols.get(id);
    if (!root || root.sourceKind === "package-initializer" || root.path !== facts.sourcePath || !trace.executed.some(entry => entry.path === root.path && entry.line === root.startLine && (!marked || "entryId" in entry && "entryId" in root && entry.entryId === root.entryId))) throw new Error("Compiler root was not observed in this request.");
  }
  const spawnedIdentities = new Set<string>();
  for (const entry of facts.spawnedRoots ?? []) {
    const task = spawnedWork?.tasks.find(task => task.goroutine === entry.taskGoroutine && task.request === entry.request), root = symbols.get(entry.root);
    const identity = JSON.stringify(entry);
    if (!task || !root || root.sourceKind === "package-initializer" || spawnedIdentities.has(identity) || !task.executed.some(item => item.path === root.path && item.line === root.startLine && (!marked || "entryId" in item && "entryId" in root && item.entryId === root.entryId))) throw new Error("Compiler spawned root lacks its attributed native source entry.");
    const parent = task.created.stack.find(frame => frame.scope === "repository");
    if (parent ? !entry.parentSource || entry.parentSource.path !== parent.path || entry.parentSource.line !== parent.line || !facts.sourceDigests[parent.path] : entry.parentSource !== undefined) throw new Error("Compiler spawned root has a different parent source binding.");
    spawnedIdentities.add(identity);
  }
  if (spawnedWork && !facts.spawnedRoots) throw new Error("Compiler projection omits its spawned-work roots.");
  if (spawnedWork) {
    const expected = spawnedWork.tasks.flatMap(task => {
      const parent = task.created.stack.find(frame => frame.scope === "repository");
      return task.executed.flatMap(entry => facts.symbols.filter(symbol => symbol.sourceKind !== "package-initializer" && symbol.path === entry.path && symbol.startLine === entry.line && (!marked || "entryId" in entry && "entryId" in symbol && entry.entryId === symbol.entryId)).map(symbol =>
        JSON.stringify({ taskGoroutine: task.goroutine, request: task.request, root: symbol.id, ...(parent ? { parentSource: { path: parent.path, line: parent.line } } : {}) })));
    });
    if (JSON.stringify([...new Set(expected)].sort()) !== JSON.stringify([...spawnedIdentities].sort())) throw new Error("Compiler projection hides an observed spawned root.");
  }
  for (const task of spawnedWork?.tasks ?? []) for (const frame of [...task.created.stack, ...task.created.entryStack]) if (frame.scope === "repository" && !facts.sourceDigests[frame.path]) throw new Error("Spawned task ancestry lacks its repository source binding.");
  if (facts.roots.length && facts.sourceDigests[facts.sourcePath] !== envelope.sourceDigest) throw new Error("Compiler root bytes differ from the sealed source.");
  for (const site of facts.calls) {
    const owner = symbols.get(site.owner);
    if (!owner || owner.path !== site.path || site.line < owner.startLine || site.line > owner.endLine || (site.kind !== "dynamic-function" && !site.target)) throw new Error("Compiler call lacks its owning source symbol.");
  }
  verifyGoCallBindings(facts);
  const observedByOwner=new Map<string,GoObservedCall[]>();
  const observedColumns = new Map<string, Set<number>>();
  for (const site of facts.calls) {
    const key = JSON.stringify([site.owner, site.line]), columns = observedColumns.get(key) ?? new Set<number>();
    columns.add(site.column); observedColumns.set(key, columns);
  }
  const observedColumnLists = new Map([...observedColumns].map(([key, columns]) => [key, [...columns].sort((a,b)=>a-b)]));
  const executedCoordinates = new Set(executed.map(entry => JSON.stringify([entry.path, entry.line])));
  for(const observed of iterateGoObservedCalls(facts)){
    const owner=symbols.get(observed.owner),target=symbols.get(observed.target),stack=observedStacks[observed.stackIndex];
    const caller=stack?.frames[observed.callerFrame],callee=stack?.frames[observed.calleeFrame];
    if(!owner||!target||owner.sourceKind==="package-initializer"||target.sourceKind==="package-initializer"||!stack||!caller||!callee||observed.callerFrame<=observed.calleeFrame||observed.externalFrames!==observed.callerFrame-observed.calleeFrame-1
      ||stack.frames.some(frame=>frame.scope==="unresolved")||caller.scope!=="repository"||callee.scope!=="repository"||caller.path!==owner.path||callee.path!==target.path||observed.path!==owner.path||observed.line!==caller.line
      ||caller.line<owner.startLine||caller.line>owner.endLine||callee.line<target.startLine||callee.line>target.endLine
      ||stack.frames.slice(observed.calleeFrame+1,observed.callerFrame).some(frame=>frame.scope!=="external")
      ||!executedCoordinates.has(JSON.stringify([stack.source.path,stack.source.line]))
      ||stack.frames[0]?.path!==stack.source.path||stack.frames[0]?.line!==stack.source.line)throw new Error("Observed compiler call lacks its sealed source stack.");
    const columns=observedColumnLists.get(JSON.stringify([owner.id,caller.line]))??[];
    if(!columns.length||JSON.stringify(columns)!==JSON.stringify(observed.columns))throw new Error("Observed compiler call hides ambiguous source sites.");
    const entries=observedByOwner.get(owner.id)??[];entries.push(observed);observedByOwner.set(owner.id,entries);
  }
  const {stateAccesses,stateWriters,stateLinks,initializationRoots,carrierCandidates,carrierReads}=verifyGoCompilerStateFacts(facts,symbols);
  const retainedCarrierCandidates = hasGoResultBindings(facts) ? facts.callBindingShards.carrierWriterFrontier?.candidateOwners ?? [] : [];
  const reached = new Set([...retainedCarrierCandidates,...carrierCandidates.unresolvedOwners,...facts.roots, ...(facts.spawnedRoots ?? []).map(entry => entry.root), ...initializationRoots]), pending = [...reached];
  const relatedWriters = new Map<string, string[]>();
  const writersFor = (variable: string): string[] => {
    const prior = relatedWriters.get(variable); if (prior) return prior;
    const seen = new Set<string>(), queue = [variable], writers = new Set<string>();
    while (queue.length) { const id = queue.pop()!; if (seen.has(id)) continue; seen.add(id); for (const writer of stateWriters.get(id) ?? []) writers.add(writer); for (const next of stateLinks.get(id) ?? []) queue.push(next); }
    const result = [...writers].sort(); for (const id of seen) relatedWriters.set(id, result); return result;
  };
  const byOwner = new Map<string, typeof facts.calls>();
  for (const site of facts.calls) { const sites = byOwner.get(site.owner) ?? []; sites.push(site); byOwner.set(site.owner, sites); }
  while (pending.length) {
    const owner=pending.pop()!;
    for (const access of stateAccesses.get(owner) ?? []) if (access.mode !== "write") for (const writer of writersFor(access.variable)) if (!reached.has(writer)) { reached.add(writer); pending.push(writer); }
    for(const variable of carrierReads.get(owner)??[])for(const writer of writersFor(variable))if(!reached.has(writer)){reached.add(writer);pending.push(writer);}
    for (const site of byOwner.get(owner) ?? []) if (site.kind === "direct" && site.target && symbols.has(site.target) && !reached.has(site.target)) { reached.add(site.target); pending.push(site.target); }
    for(const site of observedByOwner.get(owner)??[])if(!reached.has(site.target)){reached.add(site.target);pending.push(site.target);}
  }
  if (reached.size !== symbols.size) throw new Error("Compiler projection includes unreachable symbols.");
  const unresolved = facts.calls.filter(site => site.kind !== "builtin" && (site.kind !== "direct" || !site.target || !symbols.has(site.target)));
  if (JSON.stringify(unresolved) !== JSON.stringify(facts.unresolvedCalls)) throw new Error("Compiler projection hides unresolved calls.");
  if (facts.dependencyInventory) verifyGoDependencyProjection(facts.dependencyInventory, facts.compiler, goDependencyVerificationFrontier(facts), facts.inventoryDigest, goDeclarationDependencyPackages(facts));
  const admitted:GoCompilerCallProjection = { ...facts, ...(applicationBuildPremise ? { applicationBuildPremise } : {}), ...(startupPremise ? { startupPremise } : {}), ...(spawnedWork ? { spawnedWork } : {}), ...(trace.version === 2 ? { coordinateGaps: trace.coordinateGaps, coordinateCatalogDigest: trace.catalogDigest, coordinateSourceInventoryDigest: trace.sourceInventoryDigest } : {}) };
  retainGoCoordinateAuthority(admitted,value,trace,envelope.sourceCatalog);
  return admitted;
}
