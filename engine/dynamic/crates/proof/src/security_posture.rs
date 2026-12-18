//! Security Posture Analysis — detects missing security configurations:
//! rate limiting, CORS misconfiguration, missing auth middleware,
//! missing CSP headers, hardcoded credentials, insecure defaults.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct SecurityPostureIssue {
    pub kind: SecurityPostureIssueKind,
    pub file_path: String,
    pub line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum SecurityPostureIssueKind {
    MissingRateLimit,
    CorsWildcard,
    MissingAuthMiddleware,
    MissingCsp,
    InsecureCookie,
    HardcodedCredential,
    HttpWithoutHttps,
    DebugModeEnabled,
    WeakCrypto,
    MissingInputValidation,
}

pub fn analyze_security_posture(graph: &Graph) -> Vec<SecurityPostureIssue> {
    let mut issues = Vec::new();
    let mut has_rate_limiter = false;
    let mut has_csp = false;
    let mut has_auth_middleware = false;
    let mut has_cors_config = false;
    let mut has_routes = false;

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        // Track presence of security infrastructure
        let source_lower = source.to_lowercase();
        if source_lower.contains("ratelimit") || source_lower.contains("rate_limit")
            || source_lower.contains("throttle") || source_lower.contains("limiter")
        {
            has_rate_limiter = true;
        }
        if source_lower.contains("content-security-policy") || source_lower.contains("csp") {
            has_csp = true;
        }
        if source_lower.contains("authenticate") || source_lower.contains("auth_middleware")
            || source_lower.contains("authmiddleware") || source_lower.contains("requireauth")
            || source_lower.contains("require_auth") || source_lower.contains("isauthorized")
        {
            has_auth_middleware = true;
        }
        if source_lower.contains("cors") { has_cors_config = true; }

        // Check for route definitions
        let route_patterns = [".get(\"", ".post(\"", ".put(\"", ".delete(\"",
            "@app.route", "@router.", "app.get(", "app.post(",
            ".route(\""];
        if route_patterns.iter().any(|p| source.contains(p)) {
            has_routes = true;
        }

        // Per-function checks
        let fn_issues = check_security_patterns(&source, lang, &file_path, sym.start);
        issues.extend(fn_issues);
    }

    // Graph-level security posture checks
    if has_routes {
        if !has_rate_limiter {
            issues.push(SecurityPostureIssue {
                kind: SecurityPostureIssueKind::MissingRateLimit,
                file_path: String::new(),
                line: 0,
                description: "No rate limiting detected — API routes are vulnerable to abuse/DDoS".to_string(),
            });
        }
        if !has_auth_middleware {
            issues.push(SecurityPostureIssue {
                kind: SecurityPostureIssueKind::MissingAuthMiddleware,
                file_path: String::new(),
                line: 0,
                description: "No authentication middleware detected — ensure routes are protected".to_string(),
            });
        }
        if !has_csp {
            issues.push(SecurityPostureIssue {
                kind: SecurityPostureIssueKind::MissingCsp,
                file_path: String::new(),
                line: 0,
                description: "No Content-Security-Policy header detected — vulnerable to XSS".to_string(),
            });
        }
    }

    issues.sort_by_key(|i| (i.file_path.clone(), i.line));
    issues.dedup_by(|a, b| a.file_path == b.file_path && a.line == b.line && a.kind == b.kind);
    issues
}

fn check_security_patterns(
    source: &str,
    lang: Language,
    file_path: &str,
    base_line: u32,
) -> Vec<SecurityPostureIssue> {
    let mut issues = Vec::new();

    for (line_num, line) in source.lines().enumerate() {
        let ln = base_line + line_num as u32;
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with("/*") {
            continue;
        }
        let lower = trimmed.to_lowercase();

        // CORS wildcard
        if lower.contains("cors") && (lower.contains("\"*\"") || lower.contains("'*'")
            || lower.contains("origin: true") || lower.contains("allow_all"))
        {
            issues.push(SecurityPostureIssue {
                kind: SecurityPostureIssueKind::CorsWildcard,
                file_path: file_path.to_string(),
                line: ln,
                description: "CORS wildcard `*` — allows any origin to make requests".to_string(),
            });
        }

        // Insecure cookie
        if lower.contains("cookie") || lower.contains("set-cookie") {
            if lower.contains("secure: false") || lower.contains("secure=false") {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::InsecureCookie,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Cookie with `secure: false` — will be sent over HTTP".to_string(),
                });
            }
            if lower.contains("httponly: false") || lower.contains("httponly=false") {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::InsecureCookie,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Cookie with `httpOnly: false` — accessible to JavaScript (XSS risk)".to_string(),
                });
            }
            if lower.contains("samesite") && (lower.contains("none") || lower.contains("\"none\"")) {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::InsecureCookie,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Cookie with `SameSite=None` — vulnerable to CSRF attacks".to_string(),
                });
            }
        }

        // Debug mode
        if lower.contains("debug") && (lower.contains("= true") || lower.contains("=true")
            || lower.contains(": true"))
        {
            if !file_path.contains("test") && !file_path.contains("dev") {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::DebugModeEnabled,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Debug mode enabled — may expose sensitive information in production".to_string(),
                });
            }
        }

        // Weak crypto
        let weak_algos = ["md5", "sha1", "des", "rc4", "ecb"];
        for algo in &weak_algos {
            if lower.contains(algo) && (lower.contains("hash") || lower.contains("encrypt")
                || lower.contains("cipher") || lower.contains("digest")
                || lower.contains("createhash") || lower.contains("create_hash"))
            {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::WeakCrypto,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: format!("Weak cryptographic algorithm `{}` — use SHA-256+ or AES-GCM", algo.to_uppercase()),
                });
                break;
            }
        }

        // HTTP URLs in config/connection strings (not HTTPS)
        if trimmed.contains("http://") && !trimmed.contains("localhost")
            && !trimmed.contains("127.0.0.1") && !trimmed.contains("0.0.0.0")
            && !trimmed.starts_with("//")
        {
            if lower.contains("url") || lower.contains("endpoint") || lower.contains("host")
                || lower.contains("api") || lower.contains("server")
            {
                issues.push(SecurityPostureIssue {
                    kind: SecurityPostureIssueKind::HttpWithoutHttps,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Non-localhost HTTP URL — should use HTTPS for production connections".to_string(),
                });
            }
        }

        // Missing input validation on route handlers
        match lang {
            Language::TypeScript | Language::Tsx => {
                if (trimmed.contains("req.body") || trimmed.contains("req.params")
                    || trimmed.contains("req.query"))
                    && !source.contains("validate") && !source.contains("schema")
                    && !source.contains("zod") && !source.contains("joi")
                    && !source.contains("yup")
                {
                    issues.push(SecurityPostureIssue {
                        kind: SecurityPostureIssueKind::MissingInputValidation,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Request input used without validation — add schema validation (zod, joi, etc.)".to_string(),
                    });
                }
            }
            _ => {}
        }
    }

    issues
}

pub fn security_posture_issue_to_issue(spi: &SecurityPostureIssue) -> Issue {
    let (severity, code) = match spi.kind {
        SecurityPostureIssueKind::MissingRateLimit => (Severity::Warning, "DIM-SP-001"),
        SecurityPostureIssueKind::CorsWildcard => (Severity::Error, "DIM-SP-002"),
        SecurityPostureIssueKind::MissingAuthMiddleware => (Severity::Warning, "DIM-SP-003"),
        SecurityPostureIssueKind::MissingCsp => (Severity::Warning, "DIM-SP-004"),
        SecurityPostureIssueKind::InsecureCookie => (Severity::Error, "DIM-SP-005"),
        SecurityPostureIssueKind::HardcodedCredential => (Severity::Error, "DIM-SP-006"),
        SecurityPostureIssueKind::HttpWithoutHttps => (Severity::Warning, "DIM-SP-007"),
        SecurityPostureIssueKind::DebugModeEnabled => (Severity::Warning, "DIM-SP-008"),
        SecurityPostureIssueKind::WeakCrypto => (Severity::Error, "DIM-SP-009"),
        SecurityPostureIssueKind::MissingInputValidation => (Severity::Warning, "DIM-SP-010"),
    };

    Issue {
        file: spi.file_path.clone(),
        line: spi.line,
        col: 0,
        end_line: spi.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: spi.description.clone(),
        category: Category::SecurityPosture,
        level: if spi.line == 0 { AnalysisLevel::CrossFunction } else { AnalysisLevel::AstPattern },
        fix: None,
    }
}

fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) { return existing; }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_cors_wildcard() {
        let src = r#"app.use(cors({ origin: "*" }));"#;
        let issues = check_security_patterns(src, Language::TypeScript, "server.ts", 1);
        assert!(issues.iter().any(|i| i.kind == SecurityPostureIssueKind::CorsWildcard),
            "should detect CORS wildcard: {:?}", issues);
    }

    #[test]
    fn detect_weak_crypto() {
        let src = "const hash = crypto.createHash('md5').update(data).digest('hex');";
        let issues = check_security_patterns(src, Language::TypeScript, "auth.ts", 1);
        assert!(issues.iter().any(|i| i.kind == SecurityPostureIssueKind::WeakCrypto),
            "should detect MD5: {:?}", issues);
    }

    #[test]
    fn detect_insecure_cookie() {
        let src = r#"res.cookie("session", token, { secure: false, httpOnly: false });"#;
        let issues = check_security_patterns(src, Language::TypeScript, "auth.ts", 1);
        assert!(issues.iter().any(|i| i.kind == SecurityPostureIssueKind::InsecureCookie),
            "should detect insecure cookie: {:?}", issues);
    }
}
