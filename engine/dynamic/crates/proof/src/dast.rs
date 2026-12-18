//! Live DAST (Dynamic Application Security Testing) — fires real HTTP requests at
//! a running target inside a sandboxed environment and observes responses.
//!
//! The sandbox guarantees:
//! - Network access is scoped to the target URL's domain only (Seatbelt/Landlock)
//! - Execution has a hard timeout (default 5s per request)
//! - Output is size-bounded (64KB)
//! - No filesystem write access outside temp
//!
//! Workflow:
//! 1. Receive discovered routes from the Recon agent
//! 2. For each route, generate attack payloads per vulnerability class
//! 3. Fire the request via curl inside the OS sandbox (`allow_network: true`)
//! 4. Analyze the response for exploit indicators (error messages, data leaks, timing)
//! 5. Return validated DAST findings

use crate::payload_gen::{AttackPayload, PayloadGenerator};
use crate::pentest::{
    AttackStep, DiscoveredRoute, ExploitEvidence, FindingSeverity, PentestFinding, AgentKind,
};
use crate::sandbox::{self, ExecResult, SandboxConfig};
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DastConfig {
    pub target_base_url: String,
    #[serde(default = "default_timeout")]
    pub request_timeout_secs: u64,
    #[serde(default = "default_max_requests")]
    pub max_requests: usize,
    #[serde(default = "default_budget")]
    pub budget_secs: u64,
    #[serde(default)]
    pub auth_header: Option<String>,
    #[serde(default)]
    pub cookies: Option<String>,
}

fn default_timeout() -> u64 { 5 }
fn default_max_requests() -> usize { 200 }
fn default_budget() -> u64 { 60 }

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DastResult {
    pub findings: Vec<PentestFinding>,
    pub requests_sent: usize,
    pub elapsed_ms: u64,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone)]
struct HttpResponse {
    pub status: u16,
    pub body: String,
    pub headers: String,
    pub elapsed_ms: u64,
    pub timed_out: bool,
}

struct AttackCatalogEntry {
    pub name: &'static str,
    pub agent: AgentKind,
    pub severity: FindingSeverity,
    pub cwe_id: u32,
    pub owasp: &'static str,
    pub remediation: &'static str,
    pub payloads: Vec<AttackPayload>,
}

pub fn run_dast(routes: &[DiscoveredRoute], config: &DastConfig) -> DastResult {
    let start = Instant::now();
    let budget = Duration::from_secs(config.budget_secs);
    let mut findings = Vec::new();
    let mut requests_sent = 0;
    let mut errors = Vec::new();

    let generator = PayloadGenerator::new();
    let attacks = build_attack_catalog(&generator);

    for route in routes {
        if start.elapsed() > budget || requests_sent >= config.max_requests { break; }

        let url = build_url(&config.target_base_url, &route.path, &route.params);

        // Baseline request (normal, no attack payload)
        let baseline = fire_request(&url, &route.method, None, config);
        if baseline.timed_out {
            errors.push(format!("Timeout on baseline {} {}", route.method, route.path));
            continue;
        }
        requests_sent += 1;

        for attack in &attacks {
            if start.elapsed() > budget || requests_sent >= config.max_requests { break; }

            for ap in &attack.payloads {
                if start.elapsed() > budget || requests_sent >= config.max_requests { break; }

                let payload = &ap.value;
                let attack_url = inject_payload(&url, payload, &route.params);
                let response = fire_request(&attack_url, &route.method, Some(payload), config);
                requests_sent += 1;

                if response.timed_out { continue; }

                let indicator = exploit_indicator_for_cwe(attack.cwe_id, payload);
                let is_exploit = detect_exploit(&baseline, &response, &indicator, attack.cwe_id);

                if is_exploit {
                    findings.push(PentestFinding {
                        id: format!("DAST-{}-{}-{}", attack.name, route.method, route.path.replace('/', "-")),
                        agent: attack.agent,
                        severity: attack.severity,
                        title: format!("[DAST] {} on {} {}", attack.name, route.method, route.path),
                        description: format!(
                            "Live request to `{} {}` with payload `{}` triggered a vulnerable response. \
                             This is a confirmed exploitable vulnerability validated against the running application.",
                            route.method, route.path, payload
                        ),
                        evidence: ExploitEvidence {
                            request: Some(format!("{} {}\nPayload: {}", route.method, attack_url, payload)),
                            response_snippet: Some(truncate(&response.body, 500)),
                            payload: payload.clone(),
                            proof: format!(
                                "HTTP {} | Response contains exploit indicator: '{}' | Response time: {}ms",
                                response.status, indicator, response.elapsed_ms
                            ),
                        },
                        owasp: attack.owasp.to_string(),
                        cwe_id: Some(attack.cwe_id),
                        file: Some(route.file.clone()),
                        line: Some(route.line),
                        remediation: Some(attack.remediation.to_string()),
                        attack_chain: vec![
                            AttackStep { step: 1, action: "Discover endpoint".to_string(), target: format!("{} {}", route.method, route.path), result: format!("Baseline: HTTP {}", baseline.status) },
                            AttackStep { step: 2, action: format!("Inject {} payload", attack.name), target: attack_url.clone(), result: format!("HTTP {} — indicator matched", response.status) },
                        ],
                        validated: true,
                    });
                    break; // one confirmed finding per attack type per route is enough
                }
            }
        }
    }

    DastResult {
        findings,
        requests_sent,
        elapsed_ms: start.elapsed().as_millis() as u64,
        errors,
    }
}

fn fire_request(url: &str, method: &str, body: Option<&str>, config: &DastConfig) -> HttpResponse {
    let start = Instant::now();

    let mut args: Vec<String> = vec![
        "-s".to_string(),           // silent
        "-S".to_string(),           // show errors
        "-o".to_string(), "-".to_string(), // output to stdout
        "-D".to_string(), "/dev/stderr".to_string(), // headers to stderr
        "-w".to_string(), "\n__HTTP_STATUS__:%{http_code}".to_string(),
        "-m".to_string(), config.request_timeout_secs.to_string(),
        "-X".to_string(), method.to_string(),
    ];

    if let Some(auth) = &config.auth_header {
        args.push("-H".to_string());
        args.push(format!("Authorization: {}", auth));
    }
    if let Some(cookies) = &config.cookies {
        args.push("-b".to_string());
        args.push(cookies.clone());
    }
    if let Some(b) = body {
        args.push("-H".to_string());
        args.push("Content-Type: application/x-www-form-urlencoded".to_string());
        args.push("-d".to_string());
        args.push(b.to_string());
    }
    args.push(url.to_string());

    let sandbox_config = SandboxConfig {
        timeout: Duration::from_secs(config.request_timeout_secs + 2),
        max_output_bytes: 64 * 1024,
        allow_network: true,
        ..Default::default()
    };

    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let result: ExecResult = sandbox::exec("curl", &arg_refs, ".", &sandbox_config);

    let status = extract_status(&result.stdout);
    let body = strip_status_line(&result.stdout);
    let elapsed_ms = start.elapsed().as_millis() as u64;

    HttpResponse {
        status,
        body,
        headers: result.stderr,
        elapsed_ms,
        timed_out: result.timed_out,
    }
}

fn detect_exploit(baseline: &HttpResponse, response: &HttpResponse, indicator: &str, cwe_id: u32) -> bool {
    let body_lower = response.body.to_lowercase();
    let indicator_lower = indicator.to_lowercase();

    // Direct indicator match
    if !indicator.is_empty() && body_lower.contains(&indicator_lower) {
        return true;
    }

    match cwe_id {
        // SQLi: look for SQL error messages or data dump indicators
        89 => {
            SQL_ERROR_INDICATORS.iter().any(|ind| body_lower.contains(ind))
        }
        // Command injection: look for system output
        78 => {
            body_lower.contains("root:") || body_lower.contains("uid=") || body_lower.contains("bin/")
        }
        // Path traversal: look for file contents
        22 => {
            body_lower.contains("root:x:0:0") || body_lower.contains("[boot loader]")
                || body_lower.contains("<?xml") && !baseline.body.to_lowercase().contains("<?xml")
        }
        // XSS: check if payload is reflected unescaped
        79 => {
            body_lower.contains("<script>") && !baseline.body.to_lowercase().contains("<script>")
        }
        // SSRF: check for internal metadata or different response
        918 => {
            (body_lower.contains("ami-id") || body_lower.contains("instance-id")
                || body_lower.contains("local-ipv4"))
                && !baseline.body.to_lowercase().contains("ami-id")
        }
        // Time-based detection: response significantly slower than baseline
        _ => {
            response.elapsed_ms > baseline.elapsed_ms + 4000
        }
    }
}

pub static SQL_ERROR_INDICATORS: &[&str] = &[
    "sql syntax", "mysql", "sqlite3", "postgresql", "ora-", "unclosed quotation",
    "unterminated string", "syntax error", "operand type clash", "invalid column",
    "you have an error in your sql", "warning: mysql", "division by zero",
    "sql server", "odbc driver",
];

fn exploit_indicator_for_cwe(cwe_id: u32, _payload: &str) -> String {
    match cwe_id {
        79 => "<script>".to_string(),
        22 => "root:".to_string(),
        78 => "uid=".to_string(),
        918 => "ami-id".to_string(),
        _ => String::new(),
    }
}

fn build_attack_catalog(generator: &PayloadGenerator) -> Vec<AttackCatalogEntry> {
    vec![
        AttackCatalogEntry {
            name: "SQLi",
            agent: AgentKind::Injection,
            severity: FindingSeverity::Critical,
            cwe_id: 89,
            owasp: "A03:2021-Injection",
            remediation: "Use parameterized queries. Never concatenate user input into SQL.",
            payloads: generator.generate_for_cwe(89),
        },
        AttackCatalogEntry {
            name: "XSS",
            agent: AgentKind::XSS,
            severity: FindingSeverity::High,
            cwe_id: 79,
            owasp: "A03:2021-Injection",
            remediation: "HTML-encode all user input in responses. Use CSP headers.",
            payloads: generator.generate_for_cwe(79),
        },
        AttackCatalogEntry {
            name: "PathTraversal",
            agent: AgentKind::PathTraversal,
            severity: FindingSeverity::High,
            cwe_id: 22,
            owasp: "A01:2021-Broken Access Control",
            remediation: "Canonicalize paths. Verify they stay within the intended directory.",
            payloads: generator.generate_for_cwe(22),
        },
        AttackCatalogEntry {
            name: "CmdInjection",
            agent: AgentKind::Injection,
            severity: FindingSeverity::Critical,
            cwe_id: 78,
            owasp: "A03:2021-Injection",
            remediation: "Never pass user input to shell commands. Use subprocess with explicit args.",
            payloads: generator.generate_for_cwe(78),
        },
        AttackCatalogEntry {
            name: "SSRF",
            agent: AgentKind::SSRF,
            severity: FindingSeverity::High,
            cwe_id: 918,
            owasp: "A10:2021-Server-Side Request Forgery",
            remediation: "Validate URLs against an allowlist. Block internal/private IP ranges.",
            payloads: generator.generate_for_cwe(918),
        },
    ]
}

fn build_url(base: &str, path: &str, params: &[crate::pentest::ParamInfo]) -> String {
    let base = base.trim_end_matches('/');
    let mut url = format!("{}{}", base, path);

    // Replace path params with benign test values
    for param in params {
        if param.location == "path" {
            let placeholder = if param.name.contains("id") { "1" } else { "test" };
            url = url.replace(&format!(":{}", param.name), placeholder);
            url = url.replace(&format!("{{{}}}", param.name), placeholder);
        }
    }

    url
}

fn inject_payload(url: &str, payload: &str, params: &[crate::pentest::ParamInfo]) -> String {
    let query_param = params.iter()
        .find(|p| p.location == "query")
        .map(|p| p.name.as_str())
        .unwrap_or("q");

    let encoded = urlencoded(payload);

    if url.contains('?') {
        format!("{}&{}={}", url, query_param, encoded)
    } else {
        format!("{}?{}={}", url, query_param, encoded)
    }
}

/// Public helper for pentest validation: inject a payload into a URL as a query param.
pub fn inject_payload_for_validation(url: &str, payload: &str) -> String {
    let encoded = urlencoded(payload);
    if url.contains('?') {
        format!("{}&q={}", url, encoded)
    } else {
        format!("{}?q={}", url, encoded)
    }
}

fn urlencoded(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

fn extract_status(output: &str) -> u16 {
    if let Some(idx) = output.rfind("__HTTP_STATUS__:") {
        let rest = &output[idx + 16..];
        let code_str: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
        code_str.parse().unwrap_or(0)
    } else {
        0
    }
}

fn strip_status_line(output: &str) -> String {
    if let Some(idx) = output.rfind("\n__HTTP_STATUS__:") {
        output[..idx].to_string()
    } else {
        output.to_string()
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max { s.to_string() } else { format!("{}...", &s[..max]) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_url_replaces_params() {
        let params = vec![crate::pentest::ParamInfo {
            name: "id".to_string(),
            location: "path".to_string(),
            param_type: "integer".to_string(),
            required: true,
        }];
        let url = build_url("http://localhost:3000", "/api/users/:id", &params);
        assert_eq!(url, "http://localhost:3000/api/users/1");
    }

    #[test]
    fn inject_payload_adds_query() {
        let params = vec![crate::pentest::ParamInfo {
            name: "search".to_string(),
            location: "query".to_string(),
            param_type: "string".to_string(),
            required: false,
        }];
        let url = inject_payload("http://localhost:3000/api/search", "' OR '1'='1", &params);
        assert!(url.contains("search="));
        assert!(url.contains("%27")); // encoded single quote
    }

    #[test]
    fn extract_status_code() {
        let output = "some response body\n__HTTP_STATUS__:200";
        assert_eq!(extract_status(output), 200);
    }

    #[test]
    fn extract_status_missing() {
        assert_eq!(extract_status("no status here"), 0);
    }

    #[test]
    fn strip_status_line_works() {
        let output = "body content\n__HTTP_STATUS__:200";
        assert_eq!(strip_status_line(output), "body content");
    }

    #[test]
    fn urlencoded_special_chars() {
        let encoded = urlencoded("' OR '1'='1");
        assert!(encoded.contains("%27")); // single quote
        assert!(encoded.contains("%3D")); // equals
        assert!(!encoded.contains("'"));
    }

    #[test]
    fn detect_sqli_error() {
        let baseline = HttpResponse { status: 200, body: "OK".into(), headers: String::new(), elapsed_ms: 50, timed_out: false };
        let response = HttpResponse { status: 500, body: "You have an error in your SQL syntax near...".into(), headers: String::new(), elapsed_ms: 55, timed_out: false };
        assert!(detect_exploit(&baseline, &response, "", 89));
    }

    #[test]
    fn detect_xss_reflection() {
        let baseline = HttpResponse { status: 200, body: "<html>normal</html>".into(), headers: String::new(), elapsed_ms: 50, timed_out: false };
        let response = HttpResponse { status: 200, body: "<html><script>alert(1)</script></html>".into(), headers: String::new(), elapsed_ms: 52, timed_out: false };
        assert!(detect_exploit(&baseline, &response, "<script>", 79));
    }

    #[test]
    fn detect_path_traversal() {
        let baseline = HttpResponse { status: 200, body: "file not found".into(), headers: String::new(), elapsed_ms: 50, timed_out: false };
        let response = HttpResponse { status: 200, body: "root:x:0:0:root:/root:/bin/bash".into(), headers: String::new(), elapsed_ms: 55, timed_out: false };
        assert!(detect_exploit(&baseline, &response, "root:", 22));
    }

    #[test]
    fn no_false_positive_on_clean_response() {
        let baseline = HttpResponse { status: 200, body: "OK".into(), headers: String::new(), elapsed_ms: 50, timed_out: false };
        let response = HttpResponse { status: 200, body: "OK".into(), headers: String::new(), elapsed_ms: 55, timed_out: false };
        assert!(!detect_exploit(&baseline, &response, "", 89));
        assert!(!detect_exploit(&baseline, &response, "<script>", 79));
    }

    #[test]
    fn attack_catalog_has_entries() {
        let generator = PayloadGenerator::new();
        let catalog = build_attack_catalog(&generator);
        assert!(catalog.len() >= 5);
        for a in &catalog {
            assert!(!a.payloads.is_empty());
        }
    }

    #[test]
    fn dast_on_no_routes() {
        let config = DastConfig {
            target_base_url: "http://localhost:9999".into(),
            request_timeout_secs: 1,
            max_requests: 10,
            budget_secs: 5,
            auth_header: None,
            cookies: None,
        };
        let result = run_dast(&[], &config);
        assert_eq!(result.requests_sent, 0);
        assert_eq!(result.findings.len(), 0);
    }
}
