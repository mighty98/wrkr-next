//! Behavioral Contract Inference — mines invariants from runtime traces.
//!
//! Observes patterns across multiple `TraceSession` runs and infers behavioral
//! invariants that the system appears to uphold. Once mined, these invariants
//! become "behavioral contracts" that future runs are checked against.
//!
//! Invariant types:
//! - **ResponseSchema**: an endpoint always returns the same JSON shape
//! - **SequentialDependency**: endpoint B is always preceded by endpoint A
//! - **Idempotent**: repeated identical requests produce identical responses
//! - **Monotonic**: a numeric field in responses always increases (e.g., timestamps)
//! - **PaginationPattern**: responses follow a consistent pagination structure
//! - **EventualTermination**: a polling sequence always terminates
//! - **StatusCodeStability**: an endpoint always returns the same status class
//! - **ResponseTimeBound**: an endpoint always responds within a time bound

use crate::trace_analyzer::{CapturedRequest, TraceSession};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

// ─── Invariant Types ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Invariant {
    ResponseSchema {
        endpoint: String,
        method: String,
        /// JSON keys observed in every response
        required_keys: Vec<String>,
    },
    SequentialDependency {
        prerequisite: EndpointPattern,
        dependent: EndpointPattern,
        confidence: f64,
    },
    Idempotent {
        endpoint: String,
        method: String,
        confidence: f64,
    },
    Monotonic {
        endpoint: String,
        field_path: String,
        direction: MonotonicDirection,
    },
    PaginationPattern {
        endpoint: String,
        page_param: String,
        has_total: bool,
        has_next_link: bool,
    },
    EventualTermination {
        endpoint: String,
        max_observed_polls: usize,
        termination_status: u16,
    },
    StatusCodeStability {
        endpoint: String,
        method: String,
        expected_status_class: u16,
    },
    ResponseTimeBound {
        endpoint: String,
        method: String,
        p99_ms: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointPattern {
    pub method: String,
    pub path_pattern: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum MonotonicDirection {
    Increasing,
    Decreasing,
}

// ─── Violation Types ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InvariantViolation {
    pub invariant: Invariant,
    pub violating_request: String,
    pub expected: String,
    pub actual: String,
    pub confidence: f64,
}

// ─── Mining Engine ──────────────────────────────────────────────────────────

pub struct InvariantMiner {
    pub config: MinerConfig,
}

#[derive(Debug, Clone)]
pub struct MinerConfig {
    /// Minimum number of observations to infer an invariant
    pub min_observations: usize,
    /// Confidence threshold to emit an invariant
    pub confidence_threshold: f64,
}

impl Default for MinerConfig {
    fn default() -> Self {
        Self {
            min_observations: 3,
            confidence_threshold: 0.9,
        }
    }
}

impl InvariantMiner {
    pub fn new(config: MinerConfig) -> Self {
        Self { config }
    }

    /// Mine invariants from a collection of trace sessions
    pub fn mine(&self, sessions: &[TraceSession]) -> Vec<Invariant> {
        let mut invariants = Vec::new();

        let all_requests: Vec<&CapturedRequest> = sessions.iter()
            .flat_map(|s| s.requests.iter())
            .collect();

        invariants.extend(self.mine_response_schemas(&all_requests));
        invariants.extend(self.mine_sequential_dependencies(sessions));
        invariants.extend(self.mine_idempotency(&all_requests));
        invariants.extend(self.mine_status_stability(&all_requests));
        invariants.extend(self.mine_response_time_bounds(&all_requests));

        invariants
    }

    /// Mine response schema invariants: endpoints that always return the same JSON keys
    fn mine_response_schemas(&self, requests: &[&CapturedRequest]) -> Vec<Invariant> {
        let mut invariants = Vec::new();
        let mut endpoint_keys: HashMap<String, Vec<HashSet<String>>> = HashMap::new();

        for req in requests {
            if req.status >= 400 { continue; }
            let ep = format!("{}:{}", req.method, normalize_path(&req.url));
            if let Some(ref body) = req.response_body {
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
                    let keys = extract_json_keys(&json);
                    endpoint_keys.entry(ep).or_default().push(keys);
                }
            }
        }

        for (ep, key_sets) in &endpoint_keys {
            if key_sets.len() < self.config.min_observations { continue; }

            // Find keys present in ALL responses
            let common: HashSet<String> = key_sets[0].iter()
                .filter(|k| key_sets[1..].iter().all(|ks| ks.contains(*k)))
                .cloned()
                .collect();

            if !common.is_empty() {
                let parts: Vec<&str> = ep.splitn(2, ':').collect();
                invariants.push(Invariant::ResponseSchema {
                    endpoint: parts.get(1).unwrap_or(&"").to_string(),
                    method: parts.first().unwrap_or(&"").to_string(),
                    required_keys: common.into_iter().collect(),
                });
            }
        }

        invariants
    }

    /// Mine sequential dependencies: endpoint B is always preceded by endpoint A
    fn mine_sequential_dependencies(&self, sessions: &[TraceSession]) -> Vec<Invariant> {
        let mut invariants = Vec::new();
        let mut pair_counts: HashMap<(String, String), usize> = HashMap::new();
        let mut endpoint_counts: HashMap<String, usize> = HashMap::new();

        for session in sessions {
            let endpoints: Vec<String> = session.requests.iter()
                .filter(|r| r.status < 400)
                .map(|r| format!("{}:{}", r.method, normalize_path(&r.url)))
                .collect();

            for (i, ep) in endpoints.iter().enumerate() {
                *endpoint_counts.entry(ep.clone()).or_default() += 1;
                if i > 0 {
                    let prev = &endpoints[i - 1];
                    if prev != ep {
                        *pair_counts.entry((prev.clone(), ep.clone())).or_default() += 1;
                    }
                }
            }
        }

        for ((prereq, dep), count) in &pair_counts {
            let dep_total = endpoint_counts.get(dep).copied().unwrap_or(0);
            if dep_total < self.config.min_observations { continue; }

            let confidence = *count as f64 / dep_total as f64;
            if confidence >= self.config.confidence_threshold {
                let parse_ep = |s: &str| -> EndpointPattern {
                    let parts: Vec<&str> = s.splitn(2, ':').collect();
                    EndpointPattern {
                        method: parts.first().unwrap_or(&"").to_string(),
                        path_pattern: parts.get(1).unwrap_or(&"").to_string(),
                    }
                };

                invariants.push(Invariant::SequentialDependency {
                    prerequisite: parse_ep(prereq),
                    dependent: parse_ep(dep),
                    confidence,
                });
            }
        }

        invariants
    }

    /// Mine idempotency: repeated identical requests produce identical responses
    fn mine_idempotency(&self, requests: &[&CapturedRequest]) -> Vec<Invariant> {
        let mut invariants = Vec::new();
        let mut groups: HashMap<String, Vec<&&CapturedRequest>> = HashMap::new();

        for req in requests {
            if req.method != "GET" && req.method != "PUT" { continue; }
            if req.status >= 400 { continue; }
            let key = format!("{}:{}:{}", req.method, normalize_path(&req.url),
                req.request_body.as_deref().unwrap_or(""));
            groups.entry(key).or_default().push(req);
        }

        for (key, reqs) in &groups {
            if reqs.len() < self.config.min_observations { continue; }

            let bodies: Vec<&Option<String>> = reqs.iter().map(|r| &r.response_body).collect();
            let all_same = bodies.windows(2).all(|w| w[0] == w[1]);

            if all_same {
                let parts: Vec<&str> = key.splitn(3, ':').collect();
                invariants.push(Invariant::Idempotent {
                    endpoint: parts.get(1).unwrap_or(&"").to_string(),
                    method: parts.first().unwrap_or(&"").to_string(),
                    confidence: 1.0,
                });
            }
        }

        invariants
    }

    /// Mine status code stability: endpoints that always return the same status class
    fn mine_status_stability(&self, requests: &[&CapturedRequest]) -> Vec<Invariant> {
        let mut invariants = Vec::new();
        let mut groups: HashMap<String, Vec<u16>> = HashMap::new();

        for req in requests {
            let key = format!("{}:{}", req.method, normalize_path(&req.url));
            groups.entry(key).or_default().push(req.status);
        }

        for (key, statuses) in &groups {
            if statuses.len() < self.config.min_observations { continue; }

            let class = statuses[0] / 100;
            let all_same_class = statuses.iter().all(|s| s / 100 == class);

            if all_same_class {
                let parts: Vec<&str> = key.splitn(2, ':').collect();
                invariants.push(Invariant::StatusCodeStability {
                    endpoint: parts.get(1).unwrap_or(&"").to_string(),
                    method: parts.first().unwrap_or(&"").to_string(),
                    expected_status_class: class * 100,
                });
            }
        }

        invariants
    }

    /// Mine response time bounds: p99 of observed response times
    fn mine_response_time_bounds(&self, requests: &[&CapturedRequest]) -> Vec<Invariant> {
        let mut invariants = Vec::new();
        let mut groups: HashMap<String, Vec<u64>> = HashMap::new();

        for req in requests {
            if req.status >= 400 { continue; }
            let key = format!("{}:{}", req.method, normalize_path(&req.url));
            groups.entry(key).or_default().push(req.duration_ms);
        }

        for (key, mut durations) in groups {
            if durations.len() < self.config.min_observations { continue; }

            durations.sort_unstable();
            let p99_idx = (durations.len() as f64 * 0.99).ceil() as usize;
            let p99 = durations.get(p99_idx.min(durations.len() - 1)).copied().unwrap_or(0);

            if p99 > 0 {
                let parts: Vec<&str> = key.splitn(2, ':').collect();
                invariants.push(Invariant::ResponseTimeBound {
                    endpoint: parts.get(1).unwrap_or(&"").to_string(),
                    method: parts.first().unwrap_or(&"").to_string(),
                    p99_ms: p99,
                });
            }
        }

        invariants
    }
}

// ─── Violation Checker ──────────────────────────────────────────────────────

pub struct InvariantChecker;

impl InvariantChecker {
    /// Check a trace session against a set of known invariants
    pub fn check(invariants: &[Invariant], session: &TraceSession) -> Vec<InvariantViolation> {
        let mut violations = Vec::new();

        for invariant in invariants {
            match invariant {
                Invariant::ResponseSchema { endpoint, method, required_keys } => {
                    for req in &session.requests {
                        if &req.method != method { continue; }
                        if normalize_path(&req.url) != *endpoint { continue; }
                        if req.status >= 400 { continue; }

                        if let Some(ref body) = req.response_body {
                            if let Ok(json) = serde_json::from_str::<serde_json::Value>(body) {
                                let keys = extract_json_keys(&json);
                                let missing: Vec<&String> = required_keys.iter()
                                    .filter(|k| !keys.contains(*k))
                                    .collect();
                                if !missing.is_empty() {
                                    violations.push(InvariantViolation {
                                        invariant: invariant.clone(),
                                        violating_request: req.request_id.clone(),
                                        expected: format!("Keys: {:?}", required_keys),
                                        actual: format!("Missing: {:?}", missing),
                                        confidence: 1.0,
                                    });
                                }
                            }
                        }
                    }
                }
                Invariant::StatusCodeStability { endpoint, method, expected_status_class } => {
                    for req in &session.requests {
                        if &req.method != method { continue; }
                        if normalize_path(&req.url) != *endpoint { continue; }
                        if req.status / 100 != expected_status_class / 100 {
                            violations.push(InvariantViolation {
                                invariant: invariant.clone(),
                                violating_request: req.request_id.clone(),
                                expected: format!("{}xx", expected_status_class / 100),
                                actual: format!("{}", req.status),
                                confidence: 0.9,
                            });
                        }
                    }
                }
                Invariant::ResponseTimeBound { endpoint, method, p99_ms } => {
                    for req in &session.requests {
                        if &req.method != method { continue; }
                        if normalize_path(&req.url) != *endpoint { continue; }
                        // Flag if 2x over p99
                        if req.duration_ms > p99_ms * 2 {
                            violations.push(InvariantViolation {
                                invariant: invariant.clone(),
                                violating_request: req.request_id.clone(),
                                expected: format!("<= {}ms (p99)", p99_ms),
                                actual: format!("{}ms", req.duration_ms),
                                confidence: 0.8,
                            });
                        }
                    }
                }
                _ => {}
            }
        }

        violations
    }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn normalize_path(url: &str) -> String {
    let path = if let Some(pos) = url.find("://") {
        let after = &url[pos + 3..];
        if let Some(slash) = after.find('/') {
            let p = &after[slash..];
            p.split('?').next().unwrap_or(p)
        } else {
            "/"
        }
    } else {
        url.split('?').next().unwrap_or(url)
    };

    path.split('/')
        .map(|seg| {
            if seg.parse::<u64>().is_ok()
                || (seg.len() > 8 && seg.chars().all(|c| c.is_ascii_hexdigit() || c == '-'))
            {
                "{id}"
            } else {
                seg
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn extract_json_keys(value: &serde_json::Value) -> HashSet<String> {
    let mut keys = HashSet::new();
    if let Some(obj) = value.as_object() {
        for key in obj.keys() {
            keys.insert(key.clone());
        }
    }
    keys
}

// ─── Persistence ────────────────────────────────────────────────────────────

use std::path::Path;

const INVARIANTS_FILE: &str = ".wrkr/behavioral-invariants.json";

/// Save mined invariants to disk.
pub fn save_invariants(project_root: &Path, invariants: &[Invariant]) {
    let path = project_root.join(INVARIANTS_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_string_pretty(invariants) {
        let _ = std::fs::write(&path, json);
    }
}

/// Load previously mined invariants from disk.
pub fn load_invariants(project_root: &Path) -> Vec<Invariant> {
    let path = project_root.join(INVARIANTS_FILE);
    match std::fs::read_to_string(&path) {
        Ok(data) => serde_json::from_str(&data).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}

/// Merge new invariants with existing ones, deduplicating by endpoint+method+kind.
pub fn merge_invariants(existing: &[Invariant], new: &[Invariant]) -> Vec<Invariant> {
    let mut merged: Vec<Invariant> = existing.to_vec();

    for inv in new {
        let key = invariant_key(inv);
        if !merged.iter().any(|e| invariant_key(e) == key) {
            merged.push(inv.clone());
        }
    }

    merged
}

fn invariant_key(inv: &Invariant) -> String {
    match inv {
        Invariant::ResponseSchema { endpoint, method, .. } =>
            format!("schema:{}:{}", method, endpoint),
        Invariant::SequentialDependency { prerequisite, dependent, .. } =>
            format!("seq:{}:{}->{}:{}", prerequisite.method, prerequisite.path_pattern, dependent.method, dependent.path_pattern),
        Invariant::Idempotent { endpoint, method, .. } =>
            format!("idem:{}:{}", method, endpoint),
        Invariant::Monotonic { endpoint, field_path, .. } =>
            format!("mono:{}:{}", endpoint, field_path),
        Invariant::PaginationPattern { endpoint, page_param, .. } =>
            format!("page:{}:{}", endpoint, page_param),
        Invariant::EventualTermination { endpoint, .. } =>
            format!("term:{}", endpoint),
        Invariant::StatusCodeStability { endpoint, method, .. } =>
            format!("status:{}:{}", method, endpoint),
        Invariant::ResponseTimeBound { endpoint, method, .. } =>
            format!("time:{}:{}", method, endpoint),
    }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trace_analyzer::CapturedRequest;

    fn make_req(method: &str, url: &str, status: u16, ts: u64, body: Option<&str>) -> CapturedRequest {
        CapturedRequest {
            request_id: format!("r-{}", ts),
            url: url.to_string(),
            method: method.to_string(),
            status,
            request_headers: HashMap::new(),
            response_headers: HashMap::new(),
            request_body: None,
            response_body: body.map(String::from),
            timestamp_ms: ts,
            initiator_stack: None,
            duration_ms: 50,
        }
    }

    fn make_session(requests: Vec<CapturedRequest>) -> TraceSession {
        TraceSession {
            requests,
            base_url: "http://app.com".into(),
            duration_ms: 1000,
        }
    }

    #[test]
    fn mines_response_schema_invariant() {
        let sessions = vec![
            make_session(vec![
                make_req("GET", "http://app.com/api/users", 200, 100, Some(r#"{"id": 1, "name": "A"}"#)),
                make_req("GET", "http://app.com/api/users", 200, 200, Some(r#"{"id": 2, "name": "B"}"#)),
                make_req("GET", "http://app.com/api/users", 200, 300, Some(r#"{"id": 3, "name": "C"}"#)),
            ]),
        ];

        let miner = InvariantMiner::new(MinerConfig { min_observations: 3, confidence_threshold: 0.9 });
        let invariants = miner.mine(&sessions);

        assert!(invariants.iter().any(|i| matches!(i, Invariant::ResponseSchema { required_keys, .. } if required_keys.contains(&"id".to_string()) && required_keys.contains(&"name".to_string()))));
    }

    #[test]
    fn mines_status_stability_invariant() {
        let sessions = vec![
            make_session(vec![
                make_req("GET", "http://app.com/api/health", 200, 100, None),
                make_req("GET", "http://app.com/api/health", 200, 200, None),
                make_req("GET", "http://app.com/api/health", 204, 300, None),
            ]),
        ];

        let miner = InvariantMiner::new(MinerConfig::default());
        let invariants = miner.mine(&sessions);

        assert!(invariants.iter().any(|i| matches!(i, Invariant::StatusCodeStability { expected_status_class: 200, .. })));
    }

    #[test]
    fn detects_schema_violation() {
        let invariants = vec![
            Invariant::ResponseSchema {
                endpoint: "/api/users".into(),
                method: "GET".into(),
                required_keys: vec!["id".into(), "name".into()],
            },
        ];

        let session = make_session(vec![
            make_req("GET", "http://app.com/api/users", 200, 100, Some(r#"{"id": 1}"#)),
        ]);

        let violations = InvariantChecker::check(&invariants, &session);
        assert_eq!(violations.len(), 1);
        assert!(violations[0].actual.contains("name"));
    }

    #[test]
    fn detects_status_violation() {
        let invariants = vec![
            Invariant::StatusCodeStability {
                endpoint: "/api/health".into(),
                method: "GET".into(),
                expected_status_class: 200,
            },
        ];

        let session = make_session(vec![
            make_req("GET", "http://app.com/api/health", 500, 100, None),
        ]);

        let violations = InvariantChecker::check(&invariants, &session);
        assert_eq!(violations.len(), 1);
    }

    #[test]
    fn mines_sequential_dependency() {
        let sessions: Vec<TraceSession> = (0..5).map(|i| {
            make_session(vec![
                make_req("POST", "http://app.com/auth/login", 200, i * 1000, None),
                make_req("GET", "http://app.com/api/profile", 200, i * 1000 + 100, None),
            ])
        }).collect();

        let miner = InvariantMiner::new(MinerConfig { min_observations: 3, confidence_threshold: 0.9 });
        let invariants = miner.mine(&sessions);

        assert!(invariants.iter().any(|i| matches!(i, Invariant::SequentialDependency { .. })));
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-behavioral-test");
        let _ = std::fs::create_dir_all(&dir);

        let invariants = vec![
            Invariant::StatusCodeStability {
                endpoint: "/api/health".into(),
                method: "GET".into(),
                expected_status_class: 200,
            },
        ];

        save_invariants(&dir, &invariants);
        let loaded = load_invariants(&dir);
        assert_eq!(loaded.len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn merge_deduplicates() {
        let existing = vec![
            Invariant::StatusCodeStability {
                endpoint: "/api/health".into(),
                method: "GET".into(),
                expected_status_class: 200,
            },
        ];
        let new = vec![
            Invariant::StatusCodeStability {
                endpoint: "/api/health".into(),
                method: "GET".into(),
                expected_status_class: 200,
            },
            Invariant::Idempotent {
                endpoint: "/api/config".into(),
                method: "GET".into(),
                confidence: 1.0,
            },
        ];

        let merged = merge_invariants(&existing, &new);
        assert_eq!(merged.len(), 2);
    }

    #[test]
    fn mines_idempotent_get() {
        let sessions = vec![
            make_session(vec![
                make_req("GET", "http://app.com/api/config", 200, 100, Some(r#"{"v":"1"}"#)),
                make_req("GET", "http://app.com/api/config", 200, 200, Some(r#"{"v":"1"}"#)),
                make_req("GET", "http://app.com/api/config", 200, 300, Some(r#"{"v":"1"}"#)),
            ]),
        ];

        let miner = InvariantMiner::new(MinerConfig::default());
        let invariants = miner.mine(&sessions);

        assert!(invariants.iter().any(|i| matches!(i, Invariant::Idempotent { .. })));
    }
}
