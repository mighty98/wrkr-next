//! Context-aware payload generation for the pentest engine.
//!
//! Payloads are generated from the SINK context, not from hardcoded lists.
//! If the sink is `db.execute(query)` with SQL, payloads target SQL syntax.
//! If the sink is `eval(code)`, payloads target code injection.
//! The CWE oracle is the single source of truth for base payloads.

use crate::cwe::CweOracle;
use crate::seeds::SeedValue;
use wrkr_parser::Language;
use std::path::Path;
use std::sync::LazyLock;

/// A single attack payload with metadata.
#[derive(Debug, Clone)]
pub struct AttackPayload {
    pub value: String,
    pub cwe_id: u32,
    pub mutation: PayloadMutation,
    pub description: String,
}

/// How the payload was mutated from the base oracle value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayloadMutation {
    Original,
    DoubleEncoded,
    CaseMutated,
    WhitespaceMutated,
    CommentInjected,
}

/// Generates context-aware attack payloads from the CWE oracle.
pub struct PayloadGenerator {
    oracle: CweOracle,
}

impl PayloadGenerator {
    pub fn new() -> Self {
        Self {
            oracle: CweOracle::new(),
        }
    }

    /// Generate payloads based on the sink context.
    /// Analyzes the sink's source to determine what kind of injection
    /// is possible, then generates targeted payloads.
    pub fn generate_for_sink(
        &self,
        sink_source: &str,
        sink_type: &str,
        lang: Language,
    ) -> Vec<AttackPayload> {
        let cwe_ids = self.classify_sink(sink_source, sink_type);
        let mut payloads = Vec::new();

        for cwe_id in &cwe_ids {
            if let Some(entry) = self.oracle.get(*cwe_id) {
                for base in (entry.attack_inputs)() {
                    if let Some(s) = seed_value_to_string(&base) {
                        payloads.push(AttackPayload {
                            value: s.clone(),
                            cwe_id: *cwe_id,
                            mutation: PayloadMutation::Original,
                            description: format!("CWE-{} base payload", cwe_id),
                        });
                    }
                }
            }
        }

        self.contextualize_payloads(&mut payloads, sink_source, lang);
        payloads
    }

    /// Generate auth bypass payloads (CWE-287, CWE-306): JWT none-algorithm, empty token,
    /// expired token, tampered claims.
    pub fn generate_auth_payloads(&self) -> Vec<AttackPayload> {
        let mut payloads = Vec::new();
        for cwe_id in [287, 306] {
            payloads.extend(self.generate_for_cwe(cwe_id));
        }
        payloads
    }

    /// Generate IDOR payloads (CWE-639): OTHER_USER_ID, sequential IDs, UUIDs.
    pub fn generate_idor_payloads(&self, resource_type: &str) -> Vec<AttackPayload> {
        let mut payloads = self.generate_for_cwe(639);
        // Context-aware: add resource-type-specific param names
        let param_names: Vec<&str> = match resource_type {
            "user" | "account" => vec!["id", "user_id", "uid", "account_id"],
            "order" | "invoice" => vec!["id", "order_id", "invoice_id"],
            _ => vec!["id", "user_id", "uid"],
        };
        let mut extra = Vec::new();
        for p in &payloads {
            if p.mutation == PayloadMutation::Original {
                for param in &param_names {
                    let value = p.value.strip_prefix("id=")
                        .or_else(|| p.value.strip_prefix("user_id="))
                        .or_else(|| p.value.strip_prefix("uid="))
                        .unwrap_or(&p.value);
                    let formatted = format!("{}={}", param, value);
                    if formatted != p.value {
                        extra.push(AttackPayload {
                            value: formatted,
                            cwe_id: 639,
                            mutation: PayloadMutation::Original,
                            description: format!("CWE-639 IDOR payload ({} param)", param),
                        });
                    }
                }
            }
        }
        payloads.extend(extra);
        payloads
    }

    /// Generate rate limit bypass payloads (CWE-307): rapid repetition markers, IP rotation signals.
    pub fn generate_rate_limit_payloads(&self) -> Vec<AttackPayload> {
        self.generate_for_cwe(307)
    }

    /// Generate mass assignment payloads (CWE-915): role escalation, admin flag, verified flag.
    /// Context-aware: analyzes route's expected body fields and adds extra privileged fields.
    pub fn generate_mass_assignment_payloads(&self, route_source: Option<&str>) -> Vec<AttackPayload> {
        let mut payloads = self.generate_for_cwe(915);
        if let Some(source) = route_source {
            let lower = source.to_lowercase();
            // Add context-aware payloads based on detected body fields
            let extra_fields = if lower.contains("role") || lower.contains("admin") {
                vec![r#"{"role":"admin","is_admin":true}"#]
            } else if lower.contains("verified") || lower.contains("email") {
                vec![r#"{"verified":true,"email_verified":true}"#]
            } else if lower.contains("permission") || lower.contains("permissions") {
                vec![r#"{"permissions":["admin","write","delete"]}"#]
            } else {
                vec![
                    r#"{"role":"admin","is_admin":true}"#,
                    r#"{"verified":true}"#,
                ]
            };
            for json in extra_fields {
                if !payloads.iter().any(|p| p.value == json) {
                    payloads.push(AttackPayload {
                        value: json.to_string(),
                        cwe_id: 915,
                        mutation: PayloadMutation::Original,
                        description: "CWE-915 context-aware mass assignment".to_string(),
                    });
                }
            }
        }
        payloads
    }

    /// Generate payloads for a given CWE ID (e.g. for DAST when route params are known).
    pub fn generate_for_cwe(&self, cwe_id: u32) -> Vec<AttackPayload> {
        if let Some(entry) = self.oracle.get(cwe_id) {
            let mut payloads: Vec<AttackPayload> = (entry.attack_inputs)()
                .into_iter()
                .filter_map(|base| {
                    seed_value_to_string(&base).map(|s| AttackPayload {
                        value: s,
                        cwe_id,
                        mutation: PayloadMutation::Original,
                        description: format!("CWE-{} base payload", cwe_id),
                    })
                })
                .collect();
            self.apply_mutations(&mut payloads);
            payloads
        } else {
            vec![]
        }
    }

    /// Classify sink by CWE IDs based on source patterns.
    fn classify_sink(&self, sink_source: &str, sink_type: &str) -> Vec<u32> {
        let lower = sink_source.to_lowercase();
        let mut cwe_ids = Vec::new();

        match sink_type {
            "sql" => {
                cwe_ids.push(89);
                if lower.contains("find") || lower.contains("aggregate") || lower.contains("mongo") {
                    cwe_ids.push(943);
                }
            }
            "command" => cwe_ids.push(78),
            "template" => {
                cwe_ids.push(79);
                if lower.contains("eval") || lower.contains("render") || lower.contains("template") {
                    cwe_ids.push(94);
                }
            }
            "file" => cwe_ids.push(22),
            "network" => cwe_ids.push(918),
            "deserialize" => cwe_ids.push(502),
            "auth" => {
                cwe_ids.push(287);
                cwe_ids.push(306);
            }
            "idor" => cwe_ids.push(639),
            "rate_limit" => cwe_ids.push(307),
            "mass_assignment" => cwe_ids.push(915),
            _ => {
                let matched = self.oracle.match_sinks(&[sink_type]);
                cwe_ids.extend(matched.iter().map(|e| e.id));
            }
        }

        if cwe_ids.is_empty() {
            for entry in self.oracle.all() {
                if entry.sinks.iter().any(|s| lower.contains(s)) {
                    cwe_ids.push(entry.id);
                }
            }
        }

        // Pattern-based fallback for access control CWEs
        if lower.contains("jwt") || lower.contains("jsonwebtoken") {
            cwe_ids.push(287);
        }
        if lower.contains("auth") && (lower.contains("route") || lower.contains("middleware")) {
            cwe_ids.push(306);
        }
        if (lower.contains("id") || lower.contains("user_id") || lower.contains("uid"))
            && (lower.contains("params") || lower.contains("query"))
        {
            cwe_ids.push(639);
        }
        if lower.contains("login") || lower.contains("authenticate") || lower.contains("sign_in") {
            cwe_ids.push(307);
        }
        if lower.contains("object.assign") || lower.contains("req.body") || lower.contains("{...")
            || lower.contains("**request.data") || lower.contains("update(req.body")
        {
            cwe_ids.push(915);
        }

        cwe_ids.sort();
        cwe_ids.dedup();
        cwe_ids
    }

    /// Adapt payloads to the specific sink context.
    fn contextualize_payloads(
        &self,
        payloads: &mut Vec<AttackPayload>,
        sink_source: &str,
        lang: Language,
    ) {
        let lower = sink_source.to_lowercase();

        let uses_format_string = lower.contains("format!") || lower.contains("f\"") || lower.contains("f'")
            || lower.contains("${") || lower.contains("{{") || lower.contains("%s")
            || lower.contains(".format(") || lower.contains("printf");

        let uses_concat = lower.contains('+') || lower.contains("concat") || lower.contains("join");
        let uses_template_literal = lower.contains("`") && lower.contains("${");

        if uses_format_string || uses_concat || uses_template_literal {
            self.apply_mutations(payloads);
        }
    }

    /// Apply mutation variants to expand payload space.
    fn apply_mutations(&self, payloads: &mut Vec<AttackPayload>) {
        let mut extra = Vec::new();
        for p in payloads.iter() {
            if p.mutation == PayloadMutation::Original && !p.value.is_empty() {
                if let Some(mutated) = mutate_case(&p.value) {
                    extra.push(AttackPayload {
                        value: mutated,
                        cwe_id: p.cwe_id,
                        mutation: PayloadMutation::CaseMutated,
                        description: format!("{} (case variant)", p.description),
                    });
                }
                if let Some(mutated) = mutate_whitespace(&p.value) {
                    extra.push(AttackPayload {
                        value: mutated,
                        cwe_id: p.cwe_id,
                        mutation: PayloadMutation::WhitespaceMutated,
                        description: format!("{} (whitespace variant)", p.description),
                    });
                }
                if p.cwe_id == 89 || p.cwe_id == 78 {
                    if let Some(mutated) = mutate_comment_inject(&p.value) {
                        extra.push(AttackPayload {
                            value: mutated,
                            cwe_id: p.cwe_id,
                            mutation: PayloadMutation::CommentInjected,
                            description: format!("{} (comment variant)", p.description),
                        });
                    }
                }
            }
        }
        payloads.extend(extra);
    }
}

impl Default for PayloadGenerator {
    fn default() -> Self {
        Self::new()
    }
}

fn seed_value_to_string(v: &SeedValue) -> Option<String> {
    match v {
        SeedValue::String(s) => Some(s.clone()),
        SeedValue::Bytes(b) => String::from_utf8(b.clone()).ok(),
        _ => None,
    }
}

fn mutate_case(s: &str) -> Option<String> {
    if s.chars().all(|c| !c.is_alphabetic()) {
        return None;
    }
    let mut out = String::with_capacity(s.len());
    let mut upper = true;
    for c in s.chars() {
        if c.is_alphabetic() {
            let mapped = if upper {
                c.to_uppercase().next().unwrap_or(c)
            } else {
                c.to_lowercase().next().unwrap_or(c)
            };
            out.push(mapped);
            upper = !upper;
        } else {
            out.push(c);
        }
    }
    if out == s {
        None
    } else {
        Some(out)
    }
}

fn mutate_whitespace(s: &str) -> Option<String> {
    if !s.contains(' ') && !s.contains('\t') {
        return None;
    }
    let out = s
        .replace("  ", " \t")
        .replace(" --", "\t--")
        .replace(" =", "  =");
    if out == s {
        None
    } else {
        Some(out)
    }
}

fn mutate_comment_inject(s: &str) -> Option<String> {
    let keywords = ["select", "union", " or ", " and ", "from", "where", "exec", "system"];
    let lower = s.to_lowercase();
    for kw in &keywords {
        if let Some(idx) = lower.find(kw) {
            let (before, rest) = lower.split_at(idx);
            let (matched, after) = rest.split_at(kw.len());
            let mid = matched.len() / 2;
            let injected = format!("{}{}/* */{}{}", before, &matched[..mid], &matched[mid..], after);
            if injected != lower {
                return Some(injected);
            }
        }
    }
    None
}

/// Infer language from file path for payload generation.
pub fn lang_from_file(file: &str) -> Language {
    wrkr_parser::Language::from_path(Path::new(file)).unwrap_or(Language::Rust)
}

/// Cached dictionary of all CWE attack payloads for fuzzing.
/// Used by fuzz_mutations to replace hardcoded DICT_SQL, DICT_XSS, DICT_CMD, DICT_PATH.
static FUZZ_DICTIONARY: LazyLock<Vec<String>> = LazyLock::new(|| {
    let generator = PayloadGenerator::new();
    let mut out = Vec::new();
    for cwe_id in [89, 78, 79, 22] {
        for ap in generator.generate_for_cwe(cwe_id) {
            out.push(ap.value);
        }
    }
    out
});

/// Return the combined dictionary of CWE attack payloads for fuzzing.
pub fn dictionary_for_fuzzing() -> &'static [String] {
    (&*FUZZ_DICTIONARY).as_slice()
}
