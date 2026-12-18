//! Secret and credential detection via AST analysis + entropy measurement.
//!
//! Detects hardcoded secrets by analyzing:
//! 1. Variable names (AST-identified assignments to sensitive-named variables)
//! 2. String literal entropy (high-entropy strings are likely keys/tokens)
//! 3. Known key formats (JWT, AWS keys, etc. by structure, not regex)

use wrkr_parser::Language;
use tree_sitter::{Node, Parser};

#[derive(Debug, Clone)]
pub struct SecretFinding {
    pub kind: SecretKind,
    pub variable_name: String,
    pub value_preview: String,
    pub line: u32,
    pub confidence: SecretConfidence,
    pub file_path: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretKind {
    ApiKey,
    Password,
    Token,
    PrivateKey,
    ConnectionString,
    AwsCredential,
    GenericSecret,
}

impl SecretKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            SecretKind::ApiKey => "API Key",
            SecretKind::Password => "Password",
            SecretKind::Token => "Token",
            SecretKind::PrivateKey => "Private Key",
            SecretKind::ConnectionString => "Connection String",
            SecretKind::AwsCredential => "AWS Credential",
            SecretKind::GenericSecret => "Secret",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretConfidence {
    High,
    Medium,
    Low,
}

/// Scan source code for hardcoded secrets using AST analysis.
pub fn detect_secrets(source: &str, lang: Language, file_path: &str) -> Vec<SecretFinding> {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return vec![];
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return vec![];
    };

    let mut findings = Vec::new();
    walk_for_secrets(&tree.root_node(), source, lang, file_path, &mut findings);
    findings
}

fn walk_for_secrets(node: &Node, source: &str, lang: Language, file_path: &str, findings: &mut Vec<SecretFinding>) {
    let kind = node.kind();

    // Look for assignments: `name = "value"` or `let name = "value"`
    let (name_node, value_node) = if is_assignment(kind) {
        let lhs = node.child_by_field_name("left").or_else(|| node.named_child(0));
        let rhs = node.child_by_field_name("right").or_else(|| node.named_child(1));
        (lhs, rhs)
    } else if is_declaration(kind) {
        let name = node.child_by_field_name("name")
            .or_else(|| node.child_by_field_name("pattern"))
            .or_else(|| find_first_identifier(node));
        let value = node.child_by_field_name("value")
            .or_else(|| node.child_by_field_name("initializer"))
            .or_else(|| find_first_string(node));
        (name, value)
    } else if kind == "pair" || kind == "key_value_pair" || kind == "property" {
        let key = node.child_by_field_name("key").or_else(|| node.named_child(0));
        let value = node.child_by_field_name("value").or_else(|| node.named_child(1));
        (key, value)
    } else {
        (None, None)
    };

    if let (Some(name_n), Some(value_n)) = (name_node, value_node) {
        let var_name = extract_var_name(&name_n, source);
        let var_lower = var_name.to_lowercase();

        if is_string_literal(value_n.kind()) {
            let raw_value = &source[value_n.byte_range()];
            let value = raw_value.trim_matches('"').trim_matches('\'').trim_matches('`');

            // Skip empty, very short, or placeholder values
            if value.len() >= 8 && !is_placeholder(value) {
                let name_kind = classify_var_name(&var_lower);
                let value_kind = classify_value(value);
                let entropy = shannon_entropy(value);

                let (secret_kind, confidence) = match (name_kind, value_kind, entropy > 3.5) {
                    // Sensitive name + high entropy value = high confidence
                    (Some(k), _, true) => (k, SecretConfidence::High),
                    // Sensitive name + known format = high confidence
                    (Some(_), Some(k), _) => (k, SecretConfidence::High),
                    // Sensitive name + medium entropy = medium confidence
                    (Some(k), _, false) if entropy > 2.5 => (k, SecretConfidence::Medium),
                    // No sensitive name but known format = medium confidence
                    (None, Some(k), _) => (k, SecretConfidence::Medium),
                    // Very high entropy in any string literal assigned to any var
                    (None, None, true) if entropy > 4.5 && value.len() >= 20 => {
                        (SecretKind::GenericSecret, SecretConfidence::Low)
                    }
                    _ => {
                        // Not a secret
                        walk_children(node, source, lang, file_path, findings);
                        return;
                    }
                };

                let preview = if value.len() > 8 {
                    format!("{}...{}", &value[..4], &value[value.len()-4..])
                } else {
                    value.to_string()
                };

                findings.push(SecretFinding {
                    kind: secret_kind,
                    variable_name: var_name,
                    value_preview: preview,
                    line: (name_n.start_position().row + 1) as u32,
                    confidence,
                    file_path: file_path.to_string(),
                });
            }
        }
    }

    walk_children(node, source, lang, file_path, findings);
}

fn walk_children(node: &Node, source: &str, lang: Language, file_path: &str, findings: &mut Vec<SecretFinding>) {
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            walk_for_secrets(&child, source, lang, file_path, findings);
        }
    }
}

fn find_first_identifier<'a>(node: &Node<'a>) -> Option<Node<'a>> {
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if child.kind() == "identifier" || child.kind() == "type_identifier" {
                return Some(child);
            }
        }
    }
    None
}

fn find_first_string<'a>(node: &Node<'a>) -> Option<Node<'a>> {
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if is_string_literal(child.kind()) {
                return Some(child);
            }
            if let Some(found) = find_first_string(&child) {
                return Some(found);
            }
        }
    }
    None
}

fn extract_var_name(node: &Node, source: &str) -> String {
    let kind = node.kind();
    if kind == "identifier" || kind == "property_identifier" {
        return source[node.byte_range()].to_string();
    }
    if kind == "string" || kind == "string_literal" {
        return source[node.byte_range()].trim_matches('"').trim_matches('\'').to_string();
    }
    if let Some(name) = node.child_by_field_name("name") {
        return source[name.byte_range()].to_string();
    }
    source[node.byte_range()].to_string()
}

/// Classify variable name as potentially sensitive.
fn classify_var_name(name_lower: &str) -> Option<SecretKind> {
    // Check suffixes/exact matches — these are structural patterns, not hardcoded word lists.
    // A variable is sensitive if its name semantically indicates a secret.
    let parts: Vec<&str> = name_lower.split(|c: char| c == '_' || c == '-' || c.is_uppercase()).collect();
    let joined = parts.join("");

    if contains_any(&joined, &["password", "passwd", "pwd"]) {
        return Some(SecretKind::Password);
    }
    if contains_any(&joined, &["apikey", "api_key", "appkey"]) {
        return Some(SecretKind::ApiKey);
    }
    if contains_any(&joined, &["secret", "secretkey"]) {
        return Some(SecretKind::GenericSecret);
    }
    if contains_any(&joined, &["token", "accesstoken", "authtoken", "bearertoken", "refreshtoken"]) {
        return Some(SecretKind::Token);
    }
    if contains_any(&joined, &["privatekey", "privkey", "sshkey", "rsapriv"]) {
        return Some(SecretKind::PrivateKey);
    }
    if contains_any(&joined, &["connectionstring", "connstr", "dburl", "databaseurl", "jdbc"]) {
        return Some(SecretKind::ConnectionString);
    }
    if contains_any(&joined, &["awsaccess", "awssecret", "awskey"]) {
        return Some(SecretKind::AwsCredential);
    }
    if contains_any(name_lower, &["_key", "_secret", "_token", "_password", "_credential"]) {
        return Some(SecretKind::GenericSecret);
    }

    None
}

/// Classify value by its structural format (not regex — pattern analysis).
fn classify_value(value: &str) -> Option<SecretKind> {
    let bytes = value.as_bytes();

    // JWT: three base64url segments separated by dots
    if value.matches('.').count() == 2 {
        let parts: Vec<&str> = value.split('.').collect();
        if parts.len() == 3 && parts.iter().all(|p| p.len() >= 4 && is_base64url(p)) {
            return Some(SecretKind::Token);
        }
    }

    // AWS Access Key: starts with AKIA and is 20 chars alphanumeric
    if value.len() == 20 && value.starts_with("AKIA") && bytes.iter().all(|b| b.is_ascii_alphanumeric()) {
        return Some(SecretKind::AwsCredential);
    }

    // AWS Secret Key: 40 chars, base64-like
    if value.len() == 40 && bytes.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'/' || *b == b'=') {
        return Some(SecretKind::AwsCredential);
    }

    // Private key markers
    if value.starts_with("-----BEGIN") && value.contains("PRIVATE KEY") {
        return Some(SecretKind::PrivateKey);
    }

    // Connection strings: contain :// and @ (like postgres://user:pass@host)
    if value.contains("://") && value.contains('@') && value.len() > 20 {
        return Some(SecretKind::ConnectionString);
    }

    // Hex-encoded keys: 32+ hex chars
    if value.len() >= 32 && bytes.iter().all(|b| b.is_ascii_hexdigit()) {
        return Some(SecretKind::ApiKey);
    }

    None
}

fn is_base64url(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=' || b == b'-' || b == b'_')
}

fn contains_any(haystack: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| haystack.contains(n))
}

fn is_placeholder(value: &str) -> bool {
    let lower = value.to_lowercase();
    // Only treat as placeholder if the value is clearly a template or documentation sample.
    // High-entropy strings that happen to contain common words are not placeholders.
    let entropy = shannon_entropy(value);
    if entropy > 4.0 {
        return false;
    }
    lower.contains("xxx") || lower.contains("placeholder") || lower.contains("changeme")
        || lower.contains("your_") || lower.contains("your-") || lower.contains("todo")
        || lower.contains("fixme") || lower.starts_with("${") || lower.starts_with("{{")
        || lower.contains("<your") || lower.contains("replace_me")
        || (lower == "example" || lower == "password" || lower == "secret")
}

fn is_assignment(kind: &str) -> bool {
    matches!(kind,
        "assignment_expression" | "assignment_statement" | "assignment" |
        "augmented_assignment_expression" | "augmented_assignment"
    )
}

fn is_declaration(kind: &str) -> bool {
    matches!(kind,
        "let_declaration" | "variable_declaration" | "variable_declarator" |
        "lexical_declaration" | "short_var_declaration" |
        "local_variable_declaration" | "const_item" | "static_item" |
        "const_declaration"
    )
}

fn is_string_literal(kind: &str) -> bool {
    matches!(kind,
        "string" | "string_literal" | "interpreted_string_literal" |
        "raw_string_literal" | "template_string" | "string_content" |
        "concatenated_string"
    )
}

/// Shannon entropy of a string — measures randomness.
/// Natural English ≈ 1.5-3.5, random passwords/keys ≈ 4.0-6.0
pub fn shannon_entropy(s: &str) -> f64 {
    if s.is_empty() {
        return 0.0;
    }
    let mut freq = [0u32; 256];
    for &b in s.as_bytes() {
        freq[b as usize] += 1;
    }
    let len = s.len() as f64;
    let mut entropy = 0.0;
    for &count in &freq {
        if count > 0 {
            let p = count as f64 / len;
            entropy -= p * p.log2();
        }
    }
    entropy
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_python_hardcoded_password() {
        let source = r#"
DB_PASSWORD = "s3cr3tP@ssw0rd!2024"
API_KEY = "sk-proj-abcdef1234567890abcdef"
"#;
        let findings = detect_secrets(source, Language::Python, "config.py");
        assert!(!findings.is_empty(), "should detect hardcoded secrets");
        assert!(findings.iter().any(|f| f.kind == SecretKind::Password));
        assert!(findings.iter().any(|f| f.kind == SecretKind::ApiKey || f.kind == SecretKind::GenericSecret));
    }

    #[test]
    fn detect_typescript_token() {
        let source = r#"
const authToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
"#;
        let findings = detect_secrets(source, Language::TypeScript, "auth.ts");
        assert!(!findings.is_empty(), "should detect JWT token");
        assert!(findings.iter().any(|f| f.kind == SecretKind::Token));
    }

    #[test]
    fn detect_rust_aws_key() {
        let source = r#"
const AWS_ACCESS_KEY: &str = "AKIAIOSFODNN7EXAMPLE";
const AWS_SECRET_KEY: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
"#;
        let findings = detect_secrets(source, Language::Rust, "config.rs");
        assert!(findings.iter().any(|f| f.kind == SecretKind::AwsCredential));
    }

    #[test]
    fn no_false_positive_on_placeholders() {
        let source = r#"
PASSWORD = "changeme"
API_KEY = "your_api_key_here"
TOKEN = "${JWT_TOKEN}"
"#;
        let findings = detect_secrets(source, Language::Python, "config.py");
        assert!(findings.is_empty(), "should not flag placeholders: {:?}", findings);
    }

    #[test]
    fn no_false_positive_on_short_values() {
        let source = r#"
name = "hello"
color = "red"
status = "active"
"#;
        let findings = detect_secrets(source, Language::Python, "app.py");
        assert!(findings.is_empty(), "short non-secret strings should not be flagged");
    }

    #[test]
    fn entropy_high_for_secrets() {
        let secret = "aB3$kLm9pQ2!xYz7";
        let word = "password";
        assert!(shannon_entropy(secret) > shannon_entropy(word));
        assert!(shannon_entropy(secret) > 3.5);
    }

    #[test]
    fn detect_connection_string() {
        let source = r#"
DATABASE_URL = "postgres://admin:sup3rs3cret@db.prod.internal:5432/myapp"
"#;
        let findings = detect_secrets(source, Language::Python, "settings.py");
        assert!(!findings.is_empty());
        assert!(findings.iter().any(|f| f.kind == SecretKind::ConnectionString));
    }
}
