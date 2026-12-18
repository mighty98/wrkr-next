//! Filesystem-level secret scanning.
//!
//! Scans raw files that aren't part of the AST-indexed codebase:
//! .env files, .pem/.key files, config files with embedded credentials,
//! and any file matching secret-sensitive patterns.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use super::secrets::{SecretConfidence, SecretFinding, SecretKind, shannon_entropy};

/// Files that should always be scanned for secrets regardless of language.
const SENSITIVE_FILENAMES: &[&str] = &[
    ".env", ".env.local", ".env.production", ".env.staging", ".env.development",
    ".env.test", ".env.example", ".npmrc", ".pypirc", ".docker/config.json",
    "credentials.json", "service-account.json", "keyfile.json",
];

const SENSITIVE_EXTENSIONS: &[&str] = &[
    "pem", "key", "p12", "pfx", "jks", "keystore", "p8",
];

/// Patterns that indicate a file may contain secrets.
const SECRET_LINE_PATTERNS: &[(&str, SecretKind)] = &[
    ("-----BEGIN RSA PRIVATE KEY-----", SecretKind::PrivateKey),
    ("-----BEGIN EC PRIVATE KEY-----", SecretKind::PrivateKey),
    ("-----BEGIN PRIVATE KEY-----", SecretKind::PrivateKey),
    ("-----BEGIN OPENSSH PRIVATE KEY-----", SecretKind::PrivateKey),
    ("-----BEGIN DSA PRIVATE KEY-----", SecretKind::PrivateKey),
    ("AKIA", SecretKind::AwsCredential),
];

/// Scan the filesystem for secrets in non-indexed files.
pub fn scan_filesystem_secrets(root: &Path) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    let mut visited = HashSet::new();
    scan_dir(root, root, &mut findings, &mut visited, 0);
    findings
}

fn scan_dir(
    root: &Path,
    dir: &Path,
    findings: &mut Vec<SecretFinding>,
    visited: &mut HashSet<PathBuf>,
    depth: usize,
) {
    if depth > 10 { return; }
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') && !is_sensitive_dotfile(&name_str) {
            continue;
        }
        if should_skip(&name_str) { continue; }

        if path.is_dir() {
            scan_dir(root, &path, findings, visited, depth + 1);
            continue;
        }

        if !visited.insert(path.clone()) { continue; }

        let rel = path.strip_prefix(root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| path.to_string_lossy().to_string());

        if is_sensitive_file(&name_str, &path) {
            if let Ok(content) = std::fs::read_to_string(&path) {
                if content.len() > 1_000_000 { continue; }
                scan_file_content(&content, &rel, findings);
            }
        }
    }
}

fn is_sensitive_dotfile(name: &str) -> bool {
    SENSITIVE_FILENAMES.iter().any(|f| name == *f)
}

fn should_skip(name: &str) -> bool {
    matches!(name,
        "node_modules" | "target" | "dist" | "build" | ".git" | "__pycache__"
        | "vendor" | ".next" | ".nuxt" | "venv" | ".venv" | "coverage"
    )
}

fn is_sensitive_file(name: &str, path: &Path) -> bool {
    if SENSITIVE_FILENAMES.iter().any(|f| name == *f) { return true; }

    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if SENSITIVE_EXTENSIONS.iter().any(|e| *e == ext) { return true; }
    }

    let name_lower = name.to_lowercase();
    name_lower.contains(".env") || name_lower.ends_with(".key") || name_lower.ends_with(".pem")
}

fn scan_file_content(content: &str, file_path: &str, findings: &mut Vec<SecretFinding>) {
    let ext = Path::new(file_path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");

    if SENSITIVE_EXTENSIONS.iter().any(|e| *e == ext) {
        for (pattern, kind) in SECRET_LINE_PATTERNS {
            if content.contains(pattern) {
                findings.push(SecretFinding {
                    kind: *kind,
                    variable_name: file_path.to_string(),
                    value_preview: format!("{}...", &content[..content.len().min(30)]),
                    line: 1,
                    confidence: SecretConfidence::High,
                    file_path: file_path.to_string(),
                });
                return;
            }
        }
    }

    for (line_num, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') && !trimmed.contains('=') {
            continue;
        }

        if let Some(eq_idx) = trimmed.find('=') {
            let key = trimmed[..eq_idx].trim();
            let value = trimmed[eq_idx + 1..].trim().trim_matches('"').trim_matches('\'');

            if value.len() < 8 { continue; }
            if is_env_placeholder(value) { continue; }

            let key_lower = key.to_lowercase();
            let key_kind = classify_env_key(&key_lower);
            let entropy = shannon_entropy(value);

            let (kind, confidence) = match key_kind {
                Some(k) if entropy > 3.5 => (k, SecretConfidence::High),
                Some(k) if entropy > 2.5 => (k, SecretConfidence::Medium),
                Some(k) => (k, SecretConfidence::Low),
                None if entropy > 4.5 && value.len() >= 20 => (SecretKind::GenericSecret, SecretConfidence::Low),
                _ => continue,
            };

            let preview = if value.len() > 8 {
                format!("{}...{}", &value[..4], &value[value.len()-4..])
            } else {
                value.to_string()
            };

            findings.push(SecretFinding {
                kind,
                variable_name: key.to_string(),
                value_preview: preview,
                line: (line_num + 1) as u32,
                confidence,
                file_path: file_path.to_string(),
            });
        }

        // Check for private key markers in any file
        for (pattern, kind) in SECRET_LINE_PATTERNS {
            if trimmed.contains(pattern) {
                findings.push(SecretFinding {
                    kind: *kind,
                    variable_name: "embedded_key".to_string(),
                    value_preview: format!("{}...", &trimmed[..trimmed.len().min(40)]),
                    line: (line_num + 1) as u32,
                    confidence: SecretConfidence::High,
                    file_path: file_path.to_string(),
                });
                break;
            }
        }
    }
}

fn classify_env_key(key_lower: &str) -> Option<SecretKind> {
    // AWS must be checked before generic secret/key patterns
    if key_lower.contains("aws_secret") || key_lower.contains("aws_access") || key_lower.contains("aws_key") {
        return Some(SecretKind::AwsCredential);
    }
    if key_lower.contains("password") || key_lower.contains("passwd") || key_lower.contains("pwd") {
        return Some(SecretKind::Password);
    }
    if key_lower.contains("private_key") || key_lower.contains("privkey") {
        return Some(SecretKind::PrivateKey);
    }
    if key_lower.contains("database_url") || key_lower.contains("connection_string")
        || key_lower.contains("redis_url") || key_lower.contains("mongo")
    {
        return Some(SecretKind::ConnectionString);
    }
    if key_lower.contains("api_key") || key_lower.contains("apikey") || key_lower.contains("app_key") {
        return Some(SecretKind::ApiKey);
    }
    if key_lower.contains("token") || key_lower.contains("bearer") {
        return Some(SecretKind::Token);
    }
    if key_lower.contains("secret") {
        return Some(SecretKind::GenericSecret);
    }
    if key_lower.ends_with("_key") || key_lower.ends_with("_secret")
        || key_lower.ends_with("_token") || key_lower.ends_with("_password")
    {
        return Some(SecretKind::GenericSecret);
    }
    None
}

fn is_env_placeholder(value: &str) -> bool {
    let lower = value.to_lowercase();
    lower.contains("changeme") || lower.contains("placeholder") || lower.contains("your_")
        || lower.contains("your-") || lower.contains("xxx") || lower.starts_with("${")
        || lower.starts_with("{{") || lower.contains("<your") || lower.contains("replace")
        || lower == "example" || lower == "password" || lower == "secret"
        || lower == "todo" || lower == "fixme"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_env_content() {
        let content = r#"
# Database
DB_PASSWORD=s3cr3tP@ssw0rd!2024
API_KEY=sk-proj-abcdef1234567890abcdef
NORMAL_VAR=hello
"#;
        let mut findings = Vec::new();
        scan_file_content(content, ".env", &mut findings);
        assert!(findings.len() >= 2, "should find at least DB_PASSWORD and API_KEY: {:?}", findings);
        assert!(findings.iter().any(|f| f.variable_name == "DB_PASSWORD"));
        assert!(findings.iter().any(|f| f.variable_name == "API_KEY"));
    }

    #[test]
    fn skip_placeholders() {
        let content = "API_KEY=your_api_key_here\nPASSWORD=changeme\n";
        let mut findings = Vec::new();
        scan_file_content(content, ".env", &mut findings);
        assert!(findings.is_empty(), "should not flag placeholders: {:?}", findings);
    }

    #[test]
    fn detect_private_key_file() {
        let content = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK...\n-----END RSA PRIVATE KEY-----\n";
        let mut findings = Vec::new();
        scan_file_content(content, "server.pem", &mut findings);
        assert!(!findings.is_empty());
        assert!(findings.iter().any(|f| f.kind == SecretKind::PrivateKey));
    }

    #[test]
    fn classify_env_keys() {
        assert_eq!(classify_env_key("db_password"), Some(SecretKind::Password));
        assert_eq!(classify_env_key("stripe_api_key"), Some(SecretKind::ApiKey));
        assert_eq!(classify_env_key("jwt_secret"), Some(SecretKind::GenericSecret));
        assert_eq!(classify_env_key("auth_token"), Some(SecretKind::Token));
        assert_eq!(classify_env_key("database_url"), Some(SecretKind::ConnectionString));
        assert_eq!(classify_env_key("aws_secret_access_key"), Some(SecretKind::AwsCredential));
        assert_eq!(classify_env_key("app_name"), None);
    }
}
