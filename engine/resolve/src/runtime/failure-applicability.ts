export interface FailureApplicabilityRequirement {
  domain: string;
  categoryTerms: string[];
  rationale: string;
  paths: string[];
  workflowRequired: boolean;
  workflowPaths?: string[];
}

interface SourceBody { path: string; body: string }

const RULES: Array<Omit<FailureApplicabilityRequirement, "paths"> & { signal: RegExp }> = [
  { domain: "identity-isolation", categoryTerms: ["identity", "tenant", "session", "auth", "permission", "account", "organization"], rationale: "Identity-bearing state can cross actors, tenants, accounts, organizations, or session generations.", workflowRequired: true, signal: /\b(?:session|tenant|org(?:anization)?(?:id)?|account(?:id)?|user(?:id)?|auth(?:entication|orization)?|permission|role|cookie|login|logout|oauth|access[_-]?token|refresh[_-]?token)\b/iu },
  { domain: "freshness-and-cache", categoryTerms: ["cache", "stale", "fresh", "time", "ttl", "expiry"], rationale: "Cached or time-bounded state can outlive the identity, revision, or request that produced it.", workflowRequired: true, signal: /\b(?:cache|cached|redis|memcache|ttl|expir(?:e|y|ation)|stale|freshness|memoiz|queryClient|invalidateQueries)\b/iu },
  { domain: "ordering-and-concurrency", categoryTerms: ["order", "concurr", "race", "lock", "atomic", "idempot", "dedup"], rationale: "Concurrent or replayed work can reorder state and side effects.", workflowRequired: true, signal: /\b(?:mutex|semaphore|lock|atomic|concurren|race|idempoten|dedup|compareAndSet|optimisticLock|revision|out[_-]?of[_-]?order)\b/iu },
  { domain: "retry-and-recovery", categoryTerms: ["retry", "recovery", "timeout", "backoff", "callback", "queue", "partial"], rationale: "Retryable or asynchronous boundaries need duplicate, timeout, partial-completion, and recovery transitions.", workflowRequired: true, signal: /\b(?:retry|backoff|attempts?|timeout|AbortController|webhook|callback|queue|enqueue|dequeue|ack|nack|dead[_-]?letter|replay)\b/iu },
  { domain: "persistence-transaction", categoryTerms: ["transaction", "persist", "rollback", "commit", "integrity", "database"], rationale: "Persistent writes need commit, rollback, partial-write, read-after-write, and retry invariants.", workflowRequired: true, signal: /\b(?:transaction|commit|rollback|upsert|insert|update|delete|persist|database|prisma|drizzle|repository\.save|unitOfWork)\b/iu },
  { domain: "workflow-navigation", categoryTerms: ["workflow", "navigation", "cancel", "resume", "reentr", "alternate"], rationale: "Multi-step UI or service flows need forward, back, cancel, abort, resume, re-entry, and alternate-path coverage.", workflowRequired: true, signal: /\b(?:stepper|wizard|navigate|navigation|history|cancel|resume|reopen|onboarding|checkout|handoff|stateMachine|transition|useRouter)\b|\brouter\.(?:push|replace|back|forward)\b/iu },
  { domain: "provider-boundary", categoryTerms: ["provider", "integration", "network", "http", "third-party"], rationale: "External/provider boundaries need contract, failure, latency, duplicate, and recovery behavior.", workflowRequired: true, signal: /\b(?:fetch|axios|graphql|grpc|external[_-]?client|httpClient)\b|\b(?:stripe|github|linear|sendgrid|twilio)\s*\./iu },
  { domain: "schema-and-versioning", categoryTerms: ["schema", "serial", "version", "migration", "compatib"], rationale: "Serialized and versioned data needs missing, extra, malformed, old, and new shape coverage.", workflowRequired: false, signal: /\b(?:JSON\.(?:parse|stringify)|serialize|deserialize|schema|zod|protobuf|migration|versioned|backward[_-]?compat)\b/iu },
  { domain: "resource-lifecycle", categoryTerms: ["resource", "lifecycle", "cleanup", "dispose", "leak", "subscription"], rationale: "Owned resources need cancellation, cleanup, double-close, abandonment, and failure-path coverage.", workflowRequired: true, signal: /\b(?:dispose|cleanup|unsubscribe|removeEventListener|clearTimeout|clearInterval|finally|close\(|destroy\(|release\()\b/iu },
  { domain: "configuration-deployment", categoryTerms: ["config", "deploy", "environment", "flag", "observab"], rationale: "Configuration-dependent behavior needs missing, invalid, inconsistent, and rollout-state coverage.", workflowRequired: false, signal: /\b(?:process\.env|feature[_-]?flag|configuration|config\.|environment|telemetry|metric|logger)\b/iu },
  { domain: "ui-interaction", categoryTerms: ["ui", "accessib", "interaction", "viewport", "keyboard", "navigation"], rationale: "Interactive UI surfaces need keyboard, focus, cancel, re-entry, loading, error, and viewport behavior.", workflowRequired: true, signal: /(?:\.(?:tsx|jsx|vue|svelte)$)|\b(?:aria-|role=|onClick|onSubmit|useState|useEffect|focus\(|dialog|modal)\b/iu },
  { domain: "input-boundaries", categoryTerms: ["input", "bound", "validation", "type", "size", "limit"], rationale: "Parsed or constrained inputs need boundary, shape, missing, malformed, and coercion coverage.", workflowRequired: false, signal: /\b(?:validate|validator|parse|parser|limit|minimum|maximum|minLength|maxLength|regex|coerc|boundary)\b/iu },
  { domain: "security-controls", categoryTerms: ["security", "csrf", "signature", "sanitize", "escape", "injection", "integrity", "permission", "auth"], rationale: "Security-control code needs bypass, canonicalization, confused-deputy, replay, and fail-open regression coverage.", workflowRequired: false, signal: /\b(?:csrf|xsrf|signature|hmac|verifySignature|sanitize|escapeHtml|sql[_-]?injection|command[_-]?injection|content[_-]?security|sameSite|permission|authorization)\b/iu },
];

// Domain words describe what data means; they do not prove that the boundary
// owns a lifecycle.  A parser can inspect a username or provider hostname
// without retaining identity state or talking to a third party.  Workflow
// obligations therefore require a separate executable lifecycle signal.
const WORKFLOW_SIGNAL = /\b(?:async|await|Promise|AbortController|setTimeout|setInterval|retry|backoff|webhook|callback|queue|enqueue|dequeue|transaction|commit|rollback|upsert|insert|update|delete|persist|database|redis|cache|sessionStorage|localStorage|useState|useReducer|stateMachine|navigate|router\.(?:push|replace|back|forward)|addEventListener|removeEventListener|dispose|cleanup|unsubscribe)\b/iu;

/** A deterministic second opinion over source already read by Nemesis. It does
 * not invent values or expected behavior; it only prevents an applicable risk
 * family from disappearing because one model forgot to submit it. */
export function deriveFailureApplicability(sources: SourceBody[]): FailureApplicabilityRequirement[] {
  return RULES.flatMap(({ signal, ...rule }) => {
    const matched = sources.filter(({ path, body }) => signal.test(`${path}\n${body}`));
    const paths = matched.map(({ path }) => clean(path));
    const workflowPaths = rule.workflowRequired ? matched.filter(({ body }) => WORKFLOW_SIGNAL.test(body)).map(({ path }) => clean(path)) : [];
    signal.lastIndex = 0;
    return paths.length ? [{ ...rule, workflowRequired: workflowPaths.length > 0, workflowPaths: [...new Set(workflowPaths)].sort(), paths: [...new Set(paths)].sort() }] : [];
  });
}

/** Match a complete semantic token or an intentional token-prefix stem. Raw
 * substring matching lets `time` certify `runtime` and silently binds an
 * unrelated control to a risk domain. */
export function matchesFailureCategoryTerms(value: string, terms: readonly string[]): boolean {
  const normalized = value.toLowerCase();
  return terms.some((term) => new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term.toLowerCase())}`, "u").test(normalized));
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }

const clean = cleanEvidencePath;
import { cleanEvidencePath } from "../evidence/path.js";
