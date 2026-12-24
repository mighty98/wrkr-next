import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { NerveAuthorityBinding, NerveNodeKind } from "./nerve-graph.js";

const hex = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/iu.test(v);
const canonical = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a],[b]) => a.localeCompare(b))) : x);
const sign = (v: unknown, key: Uint8Array): string => createHmac("sha256", key).update(canonical(v)).digest("hex");
export interface ProtocolResourcePolicy {
  kind: "ResolveProtocolResourcePolicy"; schemaVersion: 1; sourceKey: string;
  source: { path: string; sourceSha256: string; startOffset: number; endOffset: number; operation: string; matcher: "node-net-socket-connect" };
  resource: { kind: Extract<NerveNodeKind,"database"|"cache"|"queue"|"endpoint"|"external-system">; name: string; authority: string; direction: "consume"|"produce"; edge: "connects"|"calls" };
  issuer: string; issuedAt: string; expiresAt: string; nonce: string; hmacSha256: string;
}
export function issueProtocolResourcePolicy(input: Omit<ProtocolResourcePolicy,"kind"|"schemaVersion"|"nonce"|"hmacSha256">, key: Uint8Array): ProtocolResourcePolicy {
  const unsigned={kind:"ResolveProtocolResourcePolicy" as const,schemaVersion:1 as const,...input,nonce:randomUUID()}; validate(unsigned); return {...unsigned,hmacSha256:sign(unsigned,key)};
}
export function verifyProtocolResourcePolicy(policy: ProtocolResourcePolicy, input:{sourceKey:string;key:Uint8Array;trustedIssuers:ReadonlySet<string>;now?:Date}): ProtocolResourcePolicy {
  validate(policy); if(policy.sourceKey!==input.sourceKey||!input.trustedIssuers.has(policy.issuer)||Date.parse(policy.expiresAt)<= (input.now??new Date()).getTime())throw Error("Protocol resource policy is untrusted, stale, or belongs to another source universe."); const{hmacSha256,...unsigned}=policy;if(!timingSafeEqual(Buffer.from(hmacSha256,"hex"),Buffer.from(sign(unsigned,input.key),"hex")))throw Error("Protocol resource policy failed host authentication.");return policy;
}
function validate(p: Omit<ProtocolResourcePolicy,"hmacSha256">|ProtocolResourcePolicy):void{const s=p.source,r=p.resource;if(p.kind!=="ResolveProtocolResourcePolicy"||p.schemaVersion!==1||!hex(p.sourceKey)||!s.path||s.path.startsWith("/")||!hex(s.sourceSha256)||!Number.isSafeInteger(s.startOffset)||!Number.isSafeInteger(s.endOffset)||s.startOffset<0||s.endOffset<=s.startOffset||!s.operation.trim()||s.matcher!=="node-net-socket-connect"||!r.name||!r.authority||!["database","cache","queue","endpoint","external-system"].includes(r.kind)||!["consume","produce"].includes(r.direction)||!["connects","calls"].includes(r.edge)||!p.issuer||!Number.isFinite(Date.parse(p.issuedAt))||!Number.isFinite(Date.parse(p.expiresAt))||Date.parse(p.expiresAt)<=Date.parse(p.issuedAt)||("hmacSha256"in p&&!hex(p.hmacSha256)))throw Error("Protocol resource policy is malformed.");}
