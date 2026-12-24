import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Every source of provider spend needs an explicit, independently bounded tariff. */
export const physicalCostAxes = [
  'analysis', 'image-build', 'guest-compute', 'storage-duration',
  'network-ingress', 'egress', 'provider-logs', 'retry', 'cleanup', 'tax',
] as const;
export type PhysicalCostAxis = typeof physicalCostAxes[number];
export const hardPhysicalCostAxes = physicalCostAxes.filter((axis): axis is Exclude<PhysicalCostAxis,'cleanup'|'tax'> => axis!=='cleanup'&&axis!=='tax');
export const logRiskPhysicalCostAxes = hardPhysicalCostAxes.filter((axis): axis is Exclude<PhysicalCostAxis,'provider-logs'|'cleanup'|'tax'> => axis!=='provider-logs');
export type PhysicalCostUnits = Record<PhysicalCostAxis, number>;
export type PhysicalCostObservationUnits = Partial<PhysicalCostUnits>;
export type PhysicalTariff = { id: string; source: string; effectiveAt: string; expiresAt: string; microsPerMillionUnits: number };
export type PhysicalTariffs = Record<PhysicalCostAxis, PhysicalTariff>;
export type PhysicalHardTariffs = Record<typeof hardPhysicalCostAxes[number], PhysicalTariff>;
export type PhysicalLogRiskTariffs = Record<typeof logRiskPhysicalCostAxes[number], PhysicalTariff>;
export interface PhysicalCostQuoteV1 {
  version: 1;
  leaseId: string;
  attemptId: string;
  tenantId: string;
  repositoryId: string;
  revision: string;
  sourceAccessRef: string;
  grantGeneration: number;
  expiresAt: string;
  maximumUnits: PhysicalCostUnits;
  /** Digest of the exact operator-side control enrollment used at issuance. */
  controlDigest: string;
  tariffs: PhysicalTariffs;
  maximumMicros: number;
  digest: string;
  authorization: string;
}
export interface PhysicalCostQuoteV2 extends Omit<PhysicalCostQuoteV1, 'version' | 'tariffs'> {
  version: 2;
  tariffs: PhysicalHardTariffs;
  /** This is operator-funded exposure, not a hard ceiling on a cloud invoice. */
  operatorRisk: {
    axes: ['cleanup', 'tax'];
    collateralMicros: number;
    receiptDigest: string;
    providerHardCap: false;
  };
  /** In v2 maximumMicros is the funded provider allocation used to price a
   * fixed customer debit; it does not assert a maximum provider invoice. */
}
/** V3 preserves chargeable audit logs and funds their invoice variance from
 * operator collateral. The amount is an allocation, never a cloud bill cap. */
export interface PhysicalCostQuoteV3 extends Omit<PhysicalCostQuoteV1, 'version' | 'tariffs'> {
  version: 3;
  tariffs: PhysicalLogRiskTariffs;
  operatorRisk: { axes: ['provider-logs', 'cleanup', 'tax']; collateralMicros: number; receiptDigest: string; loggingEvidenceDigest: string; providerHardCap: false };
}
export type PhysicalCostQuote = PhysicalCostQuoteV1 | PhysicalCostQuoteV2 | PhysicalCostQuoteV3;

const keys = (value: object): string[] => Object.keys(value).sort();
const axes = [...physicalCostAxes].sort();
const validId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,255}$/u.test(value);
const validTime = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const fail = (message: string): never => { throw new Error(`Physical cost lease: ${message}`); };

function assertUnits(value: unknown): asserts value is PhysicalCostUnits {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !same(keys(value), axes) || physicalCostAxes.some(axis => !integer((value as Record<string, unknown>)[axis]))) fail('all spend axes require finite unit bounds');
}
function assertObservedUnits(value: unknown): asserts value is PhysicalCostObservationUnits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('physical observation has no measured spend axes');
  const names = keys(value as Record<string, unknown>);
  if (names.length === 0 || names.some(name => !axes.includes(name as PhysicalCostAxis))
    || names.some(name => !integer((value as Record<string, unknown>)[name]))) fail('physical observation has unknown or invalid measured units');
}

function assertTariffSet(value: unknown, at: string, expiresAt: string, expected: readonly PhysicalCostAxis[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !same(keys(value), [...expected].sort())) fail('unknown or missing provider tariff');
  for (const axis of expected) {
    const tariff = (value as Record<string, unknown>)[axis];
    if (!tariff || typeof tariff !== 'object' || Array.isArray(tariff) || !same(keys(tariff), ['effectiveAt', 'expiresAt', 'id', 'microsPerMillionUnits', 'source'])
      || !validId((tariff as PhysicalTariff).id) || typeof (tariff as PhysicalTariff).source !== 'string' || !(tariff as PhysicalTariff).source.trim()
      || !validTime((tariff as PhysicalTariff).effectiveAt) || !validTime((tariff as PhysicalTariff).expiresAt)
      || (tariff as PhysicalTariff).effectiveAt > at || (tariff as PhysicalTariff).expiresAt < expiresAt
      || !integer((tariff as PhysicalTariff).microsPerMillionUnits) || (tariff as PhysicalTariff).microsPerMillionUnits === 0) fail(`unknown or inactive ${axis} tariff`);
  }
}
function assertTariffs(value: unknown, at: string, expiresAt: string): asserts value is PhysicalTariffs {assertTariffSet(value,at,expiresAt,physicalCostAxes)}
function assertHardTariffs(value: unknown, at: string, expiresAt: string): asserts value is PhysicalHardTariffs {assertTariffSet(value,at,expiresAt,hardPhysicalCostAxes)}
function assertLogRiskTariffs(value: unknown, at: string, expiresAt: string): asserts value is PhysicalLogRiskTariffs {assertTariffSet(value,at,expiresAt,logRiskPhysicalCostAxes)}

function price(units: PhysicalCostUnits, tariffs: PhysicalTariffs | PhysicalHardTariffs | PhysicalLogRiskTariffs): number {
  let total = 0;
  for (const axis of physicalCostAxes) {
    if(units[axis]===0)continue;
    const tariff=(tariffs as Partial<PhysicalTariffs>)[axis];
    if(!tariff)throw Error(`Physical cost lease: missing priced ${axis} spend axis`);
    // Exact integer arithmetic prevents a large quote from silently rounding
    // down or crossing Number.MAX_SAFE_INTEGER during multiplication.
    const cost = (BigInt(units[axis]) * BigInt(tariff.microsPerMillionUnits) + 999_999n) / 1_000_000n;
    total += Number(cost);
    if (!Number.isSafeInteger(total)) fail('provider cost overflows the monetary bound');
  }
  return total;
}

function body<T extends PhysicalCostQuote>(quote: T): Omit<T, 'digest' | 'authorization'> {
  const { digest: _digest, authorization: _authorization, ...value } = quote;
  return value;
}
function hash(value: object): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}
function secret(value: Uint8Array): void {
  if (!(value instanceof Uint8Array) || value.byteLength < 32) fail('operator signing key is unavailable');
}
function sign(digest: string, key: Uint8Array): string {
  secret(key);
  return `hmac-sha256:${createHmac('sha256', key).update(digest).digest('hex')}`;
}

/** Tariffs come from an operator-owned private regular file, never an HTTP
 * request. Re-read for each issue so expiry and file removal close admission. */
async function readOperatorTariffFile(file:string,now:number):Promise<unknown>{
  if (typeof file !== 'string' || !file.startsWith('/')) fail('operator tariff path must be absolute');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 64 * 1024 || (info.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && info.uid !== process.getuid())) fail('operator tariff file is not private and bounded');
    const raw: unknown = JSON.parse(await handle.readFile({ encoding: 'utf8' }));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !same(keys(raw), ['tariffs', 'version']) || (raw as { version?: unknown }).version !== 1) fail('operator tariff file has invalid format');
    return (raw as {tariffs:unknown}).tariffs;
  } finally { await handle.close(); }
}
export async function loadOperatorPhysicalTariffs(file: string, now = Date.now()): Promise<PhysicalTariffs> {
  const tariffs=await readOperatorTariffFile(file,now);
  assertTariffs(tariffs,new Date(now).toISOString(),new Date(now).toISOString());
  return structuredClone(tariffs);
}
export async function loadOperatorHardTariffs(file: string, now = Date.now()): Promise<PhysicalHardTariffs> {
  const tariffs=await readOperatorTariffFile(file,now);
  if(!tariffs||typeof tariffs!=='object'||Array.isArray(tariffs))throw Error('Physical cost lease: operator hard tariff file is malformed');
  const hard=Object.fromEntries(hardPhysicalCostAxes.map(axis=>[axis,(tariffs as Record<string,unknown>)[axis]]));
  if(!same(keys(tariffs),[...hardPhysicalCostAxes].sort())&&!same(keys(tariffs),axes))fail('operator hard tariff file has unknown axes');
  assertHardTariffs(hard,new Date(now).toISOString(),new Date(now).toISOString());
  return structuredClone(hard);
}
export async function loadOperatorLogRiskTariffs(file: string, now = Date.now()): Promise<PhysicalLogRiskTariffs> {
  const tariffs=await readOperatorTariffFile(file,now);
  if(!tariffs||typeof tariffs!=='object'||Array.isArray(tariffs))fail('operator log-risk tariff file is malformed');
  const names=keys(tariffs as object);
  if(!same(names,[...logRiskPhysicalCostAxes].sort())&&!same(names,[...hardPhysicalCostAxes].sort())&&!same(names,axes))fail('operator log-risk tariff file has unknown axes');
  const selected=Object.fromEntries(logRiskPhysicalCostAxes.map(axis=>[axis,(tariffs as Record<string,unknown>)[axis]]));
  assertLogRiskTariffs(selected,new Date(now).toISOString(),new Date(now).toISOString());
  return structuredClone(selected);
}

/** The issuer takes a complete reviewed tariff set and returns an exact quote.
 * An operator number alone cannot be substituted for a missing axis. */
export function issuePhysicalCostQuote(input: Omit<PhysicalCostQuoteV1, 'version' | 'maximumMicros' | 'digest' | 'authorization'>, signingKey: Uint8Array, now = Date.now()): PhysicalCostQuoteV1 {
  secret(signingKey);
  if (!validTime(input.expiresAt) || Date.parse(input.expiresAt) <= now || Date.parse(input.expiresAt) > now + 24 * 60 * 60_000) fail('invalid expiry');
  assertUnits(input.maximumUnits);
  if(typeof input.controlDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(input.controlDigest))fail('control enrollment digest is missing');
  assertTariffs(input.tariffs, new Date(now).toISOString(), input.expiresAt);
  for (const value of [input.leaseId, input.attemptId, input.tenantId, input.repositoryId, input.revision, input.sourceAccessRef]) if (!validId(value)) fail('invalid scope identity');
  if (!integer(input.grantGeneration) || input.grantGeneration < 1) fail('invalid source authority');
  const value = { version: 1 as const, ...structuredClone(input), maximumMicros: price(input.maximumUnits, input.tariffs) };
  if (value.maximumMicros < 1) fail('empty monetary quote');
  const digest = hash(value);
  return { ...value, digest, authorization: sign(digest, signingKey) };
}

/** A v2 quote sells a fixed funded customer allocation while the operator
 * accepts cleanup/tax invoice variance against an exact durable risk hold. */
export function issueRiskBackedPhysicalCostQuote(input: Omit<PhysicalCostQuoteV2, 'version' | 'maximumMicros' | 'digest' | 'authorization'>, signingKey: Uint8Array, now = Date.now()): PhysicalCostQuoteV2 {
  secret(signingKey);
  if (!validTime(input.expiresAt) || Date.parse(input.expiresAt) <= now || Date.parse(input.expiresAt) > now + 24 * 60 * 60_000) fail('invalid expiry');
  assertUnits(input.maximumUnits);
  if(typeof input.controlDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(input.controlDigest))fail('control enrollment digest is missing');
  assertHardTariffs(input.tariffs, new Date(now).toISOString(), input.expiresAt);
  for (const value of [input.leaseId, input.attemptId, input.tenantId, input.repositoryId, input.revision, input.sourceAccessRef]) if (!validId(value)) fail('invalid scope identity');
  if (!integer(input.grantGeneration) || input.grantGeneration < 1) fail('invalid source authority');
  const risk=input.operatorRisk;
  if(!risk||!same(keys(risk),['axes','collateralMicros','providerHardCap','receiptDigest'])
    ||!same(risk.axes,['cleanup','tax'])||!integer(risk.collateralMicros)||risk.collateralMicros<1
    ||risk.providerHardCap!==false||typeof risk.receiptDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(risk.receiptDigest)
    ||input.maximumUnits.cleanup!==0||input.maximumUnits.tax!==0)
    fail('operator risk receipt must own unbounded cleanup and tax axes');
  const bounded=price(input.maximumUnits,input.tariffs);
  const allocation=BigInt(bounded)+BigInt(risk.collateralMicros);
  if(allocation>BigInt(Number.MAX_SAFE_INTEGER))fail('funded provider allocation overflows');
  const value={version:2 as const,...structuredClone(input),maximumMicros:Number(allocation)};
  const digest=hash(value);
  return {...value,digest,authorization:sign(digest,signingKey)};
}
export function issueLogRiskPhysicalCostQuote(input: Omit<PhysicalCostQuoteV3, 'version' | 'maximumMicros' | 'digest' | 'authorization'>, signingKey: Uint8Array, now = Date.now()): PhysicalCostQuoteV3 {
  secret(signingKey);
  if (!validTime(input.expiresAt) || Date.parse(input.expiresAt) <= now || Date.parse(input.expiresAt) > now + 24 * 60 * 60_000) fail('invalid expiry');
  assertUnits(input.maximumUnits);
  if(typeof input.controlDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(input.controlDigest))fail('control enrollment digest is missing');
  assertLogRiskTariffs(input.tariffs,new Date(now).toISOString(),input.expiresAt);
  for(const value of [input.leaseId,input.attemptId,input.tenantId,input.repositoryId,input.revision,input.sourceAccessRef])if(!validId(value))fail('invalid scope identity');
  if(!integer(input.grantGeneration)||input.grantGeneration<1)fail('invalid source authority');
  const risk=input.operatorRisk;
  if(!risk||!same(keys(risk),['axes','collateralMicros','loggingEvidenceDigest','providerHardCap','receiptDigest'])
    ||!same(risk.axes,['provider-logs','cleanup','tax'])||!integer(risk.collateralMicros)||risk.collateralMicros<1
    ||risk.providerHardCap!==false||typeof risk.receiptDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(risk.receiptDigest)
    ||typeof risk.loggingEvidenceDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(risk.loggingEvidenceDigest)
    ||input.maximumUnits['provider-logs']!==0||input.maximumUnits.cleanup!==0||input.maximumUnits.tax!==0)
    fail('operator risk receipt must own provider logging, cleanup, and tax axes');
  const allocation=BigInt(price(input.maximumUnits,input.tariffs))+BigInt(risk.collateralMicros);
  if(allocation>BigInt(Number.MAX_SAFE_INTEGER))fail('funded provider allocation overflows');
  const value={version:3 as const,...structuredClone(input),maximumMicros:Number(allocation)};
  const digest=hash(value);
  return {...value,digest,authorization:sign(digest,signingKey)};
}

export async function issueOperatorPhysicalCostQuote(input: Omit<PhysicalCostQuoteV1, 'version' | 'maximumMicros' | 'digest' | 'authorization' | 'tariffs'>, tariffsFile: string, signingKey: Uint8Array, now = Date.now()): Promise<PhysicalCostQuoteV1> {
  const tariffs = await loadOperatorPhysicalTariffs(tariffsFile, now);
  return issuePhysicalCostQuote({ ...input, tariffs }, signingKey, now);
}

export function validatePhysicalCostQuote(value: unknown, signingKey: Uint8Array, now = Date.now()): PhysicalCostQuote {
  secret(signingKey);
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid quote shape');
  const quote = value as PhysicalCostQuote;
  const expectedKeys=['attemptId', 'authorization', 'controlDigest', 'digest', 'expiresAt', 'grantGeneration', 'leaseId', 'maximumMicros', 'maximumUnits', 'repositoryId', 'revision', 'sourceAccessRef', 'tariffs', 'tenantId', 'version'];
  if((quote.version!==1&&quote.version!==2&&quote.version!==3)||!same(keys(quote),quote.version===1?expectedKeys.sort():[...expectedKeys,'operatorRisk'].sort())
    ||!integer(quote.maximumMicros)||typeof quote.digest!=='string')fail('invalid quote version or amount');
  const expected=quote.version===3?issueLogRiskPhysicalCostQuote(body(quote),signingKey,now)
    :quote.version===2?issueRiskBackedPhysicalCostQuote(body(quote),signingKey,now)
    :issuePhysicalCostQuote(body(quote),signingKey,now);
  if (quote.maximumMicros !== expected.maximumMicros || quote.digest !== expected.digest) fail('quote terms or digest differ');
  if (typeof quote.authorization !== 'string' || !/^hmac-sha256:[a-f0-9]{64}$/u.test(quote.authorization)
    || !timingSafeEqual(Buffer.from(quote.authorization), Buffer.from(expected.authorization))) fail('quote has no trusted operator authorization');
  return structuredClone(quote);
}

/** Reserves worst-case physical usage before a paid operation. Holds are never
 * refunded on a timeout or lost reply; recovered callers replay the exact ID. */
export class PhysicalCostLedger {
  readonly #db: DatabaseSync;
  readonly #signingKey: Uint8Array;
  private constructor(db: DatabaseSync, signingKey: Uint8Array) { this.#db = db; this.#signingKey = Uint8Array.from(signingKey); }
  static async open(directory: string, signingKey: Uint8Array): Promise<PhysicalCostLedger> {
    secret(signingKey);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(directory, 'physical-cost.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=0; CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS charges (id TEXT PRIMARY KEY, lease_id TEXT NOT NULL, units TEXT NOT NULL); CREATE INDEX IF NOT EXISTS charges_lease ON charges(lease_id); CREATE TABLE IF NOT EXISTS observations (id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, units TEXT NOT NULL); CREATE INDEX IF NOT EXISTS observations_operation ON observations(operation_id);');
    return new PhysicalCostLedger(db, signingKey);
  }
  /** The physical runner records cumulative measured usage under a previously
   * admitted operation. Repeated provider receipts cannot double charge, and
   * late receipts remain admissible after lease expiry for reconciliation. */
  observe(operationId: string, observationId: string, unitsValue: unknown): void {
    if (!validId(operationId) || !validId(observationId)) fail('invalid observation identity');
    assertObservedUnits(unitsValue);
    const units = unitsValue;
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const charge = this.#db.prepare('SELECT units FROM charges WHERE id=?').get(operationId) as { units: string } | undefined;
      if (!charge) throw new Error('Physical cost lease: observation has no authorized physical operation');
      const existing = this.#db.prepare('SELECT operation_id,units FROM observations WHERE id=?').get(observationId) as { operation_id: string; units: string } | undefined;
      if (existing) {
        if (existing.operation_id !== operationId || existing.units !== JSON.stringify(units)) fail('observation was rebound or changed');
      } else {
        const ceiling: unknown = JSON.parse(charge.units); assertUnits(ceiling);
        const observed = Object.fromEntries(physicalCostAxes.map(axis => [axis, 0])) as PhysicalCostUnits;
        for (const row of this.#db.prepare('SELECT units FROM observations WHERE operation_id=?').all(operationId) as Array<{ units: string }>) {
          const previous: unknown = JSON.parse(row.units); assertObservedUnits(previous);
          for (const axis of physicalCostAxes) observed[axis] += previous[axis] ?? 0;
        }
        for (const axis of physicalCostAxes) {
          observed[axis] += units[axis] ?? 0;
          if (!Number.isSafeInteger(observed[axis]) || observed[axis] > ceiling[axis]) fail(`${axis} physical usage exceeds reserved allowance`);
        }
        this.#db.prepare('INSERT INTO observations(id,operation_id,units) VALUES(?,?,?)').run(observationId, operationId, JSON.stringify(units));
      }
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  reserve(quoteValue: unknown, operationId: string, unitsValue: unknown, now = Date.now()): { maximumMicros: number; heldMicros: number } {
    const quote = validatePhysicalCostQuote(quoteValue, this.#signingKey, now);
    if (!validId(operationId)) fail('invalid operation identity');
    assertUnits(unitsValue);
    const units = unitsValue;
    if (physicalCostAxes.every(axis => units[axis] === 0)) fail('zero-cost dispatch is forbidden');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.#db.prepare('SELECT body FROM quotes WHERE id=?').get(quote.leaseId) as { body: string } | undefined;
      const serialized = JSON.stringify(quote);
      if (previous && previous.body !== serialized) fail('lease identity was reissued with different terms');
      const existing = this.#db.prepare('SELECT lease_id,units FROM charges WHERE id=?').get(operationId) as { lease_id: string; units: string } | undefined;
      if (existing) {
        if (existing.lease_id !== quote.leaseId || existing.units !== JSON.stringify(units)) fail('operation was rebound or changed');
      } else {
        const totals = Object.fromEntries(physicalCostAxes.map(axis => [axis, 0])) as PhysicalCostUnits;
        const rows = this.#db.prepare('SELECT units FROM charges WHERE lease_id=?').all(quote.leaseId) as Array<{ units: string }>;
        for (const row of rows) {
          const prior: unknown = JSON.parse(row.units); assertUnits(prior);
          for (const axis of physicalCostAxes) totals[axis] += prior[axis];
        }
        for (const axis of physicalCostAxes) {
          totals[axis] += units[axis];
          if (!Number.isSafeInteger(totals[axis]) || totals[axis] > quote.maximumUnits[axis]) fail(`${axis} allowance exhausted`);
        }
        if (!previous) this.#db.prepare('INSERT INTO quotes(id,body) VALUES(?,?)').run(quote.leaseId, serialized);
        this.#db.prepare('INSERT INTO charges(id,lease_id,units) VALUES(?,?,?)').run(operationId, quote.leaseId, JSON.stringify(units));
      }
      const total = Object.fromEntries(physicalCostAxes.map(axis => [axis, 0])) as PhysicalCostUnits;
      for (const row of this.#db.prepare('SELECT units FROM charges WHERE lease_id=?').all(quote.leaseId) as Array<{ units: string }>) {
        const held: unknown = JSON.parse(row.units); assertUnits(held);
        for (const axis of physicalCostAxes) total[axis] += held[axis];
      }
      const result = { maximumMicros: quote.maximumMicros,
        heldMicros: price(total, quote.tariffs)+(quote.version===1?0:quote.operatorRisk.collateralMicros) };
      this.#db.exec('COMMIT');
      return result;
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  /** Recovery is read-only and remains available after the dispatch lease
   * expires. It does not release uncertain work or authorize a fresh charge. */
  status(leaseId: string): { quote: PhysicalCostQuote; heldUnits: PhysicalCostUnits; heldMicros: number; observedUnits: PhysicalCostUnits; observedAxes: PhysicalCostAxis[]; observedMicros: number; operationIds: string[]; observationIds: string[] } | null {
    if (!validId(leaseId)) fail('invalid lease identity');
    const row = this.#db.prepare('SELECT body FROM quotes WHERE id=?').get(leaseId) as { body: string } | undefined;
    if (!row) return null;
    const quote = JSON.parse(row.body) as PhysicalCostQuote;
    const heldUnits = Object.fromEntries(physicalCostAxes.map(axis => [axis, 0])) as PhysicalCostUnits;
    const observedUnits = Object.fromEntries(physicalCostAxes.map(axis => [axis, 0])) as PhysicalCostUnits;
    const operationIds: string[] = [];
    const observationIds: string[] = [];
    const observedAxes = new Set<PhysicalCostAxis>();
    for (const charge of this.#db.prepare('SELECT id,units FROM charges WHERE lease_id=? ORDER BY id').all(leaseId) as Array<{ id: string; units: string }>) {
      const units: unknown = JSON.parse(charge.units); assertUnits(units);
      for (const axis of physicalCostAxes) {
        heldUnits[axis] += units[axis];
        if (!Number.isSafeInteger(heldUnits[axis]) || heldUnits[axis] > quote.maximumUnits[axis]) fail('durable held units exceed quote');
      }
      operationIds.push(charge.id);
      for (const receipt of this.#db.prepare('SELECT id,units FROM observations WHERE operation_id=? ORDER BY id').all(charge.id) as Array<{ id:string; units: string }>) {
        observationIds.push(receipt.id);
        const observed: unknown = JSON.parse(receipt.units); assertObservedUnits(observed);
        for (const axis of physicalCostAxes) if (observed[axis] !== undefined) { observedAxes.add(axis); observedUnits[axis] += observed[axis]; }
      }
    }
    for (const axis of physicalCostAxes) if (!Number.isSafeInteger(observedUnits[axis]) || observedUnits[axis] > heldUnits[axis]) fail('durable observed usage exceeds hold');
    return { quote, heldUnits,
      heldMicros: price(heldUnits, quote.tariffs)+(quote.version!==1&&operationIds.length?quote.operatorRisk.collateralMicros:0),
      observedUnits, observedAxes: physicalCostAxes.filter(axis => observedAxes.has(axis)), observedMicros: price(observedUnits, quote.tariffs), operationIds, observationIds };
  }
  close(): void { this.#db.close(); }
}
