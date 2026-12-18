//! Policy-as-code enforcement.
//!
//! Allows defining enforceable policies that can block merges,
//! require exception approval, or generate warnings.
//! Policies are defined in `.wrkr-policy.toml`.

use wrkr_core::issue::Issue;
use serde::{Deserialize, Serialize};
use std::path::Path;

/// A policy definition.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Policy {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default = "default_enforcement")]
    pub enforcement: PolicyEnforcement,
    #[serde(default)]
    pub rules: Vec<PolicyRule>,
    #[serde(default)]
    pub exceptions: Vec<PolicyException>,
}

#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub enum PolicyEnforcement {
    Block,
    Warn,
    Audit,
}

fn default_enforcement() -> PolicyEnforcement {
    PolicyEnforcement::Warn
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PolicyRule {
    /// What to check: "no-eval", "require-auth-middleware", "no-hardcoded-secrets", etc.
    pub check: String,
    /// Pattern to match (regex or literal)
    #[serde(default)]
    pub pattern: String,
    /// Languages to apply to
    #[serde(default)]
    pub languages: Vec<String>,
    /// File paths to include
    #[serde(default)]
    pub paths: Vec<String>,
    /// Custom message
    #[serde(default)]
    pub message: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PolicyException {
    pub policy_id: String,
    pub file: String,
    pub reason: String,
    pub approved_by: String,
    pub expires: Option<String>,
}

/// Policy file schema
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct PolicyFile {
    #[serde(default)]
    pub policies: Vec<Policy>,
    #[serde(default)]
    pub exceptions: Vec<PolicyException>,
}

/// Result of a policy evaluation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyEvalResult {
    pub passed: bool,
    pub violations: Vec<PolicyViolation>,
    pub warnings: Vec<PolicyViolation>,
    pub blocked: bool,
    pub requires_exception: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyViolation {
    pub policy_id: String,
    pub policy_name: String,
    pub enforcement: String,
    pub file: String,
    pub line: u32,
    pub message: String,
    pub has_exception: bool,
}

/// Load policies from `.wrkr-policy.toml`.
pub fn load_policies(project_root: &Path) -> PolicyFile {
    let path = project_root.join(".wrkr-policy.toml");
    if !path.exists() {
        return default_policies();
    }
    match std::fs::read_to_string(&path) {
        Ok(content) => toml::from_str(&content).unwrap_or_else(|e| {
            tracing::warn!(err = %e, "failed to parse .wrkr-policy.toml, using defaults");
            default_policies()
        }),
        Err(_) => default_policies(),
    }
}

/// Built-in default policies.
fn default_policies() -> PolicyFile {
    PolicyFile {
        policies: vec![
            Policy {
                id: "no-eval".to_string(),
                name: "No eval/exec".to_string(),
                description: "Prohibit use of eval() and exec() which enable code injection"
                    .to_string(),
                enforcement: PolicyEnforcement::Block,
                rules: vec![PolicyRule {
                    check: "pattern".to_string(),
                    pattern: r"eval\s*\(|exec\s*\(|Function\s*\(".to_string(),
                    languages: vec![
                        "python".to_string(),
                        "javascript".to_string(),
                        "typescript".to_string(),
                    ],
                    paths: vec![],
                    message: "eval/exec is prohibited — use safe alternatives".to_string(),
                }],
                exceptions: vec![],
            },
            Policy {
                id: "no-hardcoded-secrets".to_string(),
                name: "No hardcoded secrets".to_string(),
                description: "Prevent committing API keys, passwords, and tokens in source code"
                    .to_string(),
                enforcement: PolicyEnforcement::Block,
                rules: vec![PolicyRule {
                    check: "category".to_string(),
                    pattern: "SecretLeak".to_string(),
                    languages: vec![],
                    paths: vec![],
                    message: "Hardcoded secrets must be moved to environment variables"
                        .to_string(),
                }],
                exceptions: vec![],
            },
            Policy {
                id: "no-critical-vulns".to_string(),
                name: "No critical vulnerabilities".to_string(),
                description: "Block deployment with unpatched critical CVEs".to_string(),
                enforcement: PolicyEnforcement::Block,
                rules: vec![PolicyRule {
                    check: "severity-category".to_string(),
                    pattern: "Error:Security,Error:Vulnerability".to_string(),
                    languages: vec![],
                    paths: vec![],
                    message: "Critical security issues must be resolved before merge".to_string(),
                }],
                exceptions: vec![],
            },
        ],
        exceptions: vec![],
    }
}

/// Evaluate all policies against the current issues.
pub fn evaluate_policies(
    issues: &[Issue],
    sources: &std::collections::HashMap<String, String>,
    policy_file: &PolicyFile,
) -> PolicyEvalResult {
    let mut violations = Vec::new();
    let mut warnings = Vec::new();
    let mut blocked = false;
    let mut needs_exception = Vec::new();

    for policy in &policy_file.policies {
        for rule in &policy.rules {
            let rule_violations = match rule.check.as_str() {
                "pattern" => check_pattern_policy(rule, sources, policy),
                "category" => check_category_policy(rule, issues, policy),
                "severity-category" => check_severity_category_policy(rule, issues, policy),
                _ => Vec::new(),
            };

            for mut v in rule_violations {
                // Check exceptions
                v.has_exception = policy_file.exceptions.iter().any(|exc| {
                    exc.policy_id == policy.id && (exc.file == v.file || exc.file == "*")
                });

                if v.has_exception {
                    warnings.push(v);
                    continue;
                }

                match policy.enforcement {
                    PolicyEnforcement::Block => {
                        blocked = true;
                        needs_exception.push(policy.id.clone());
                        violations.push(v);
                    }
                    PolicyEnforcement::Warn => {
                        warnings.push(v);
                    }
                    PolicyEnforcement::Audit => {
                        warnings.push(v);
                    }
                }
            }
        }
    }

    needs_exception.dedup();

    PolicyEvalResult {
        passed: !blocked,
        violations,
        warnings,
        blocked,
        requires_exception: needs_exception,
    }
}

fn check_pattern_policy(
    rule: &PolicyRule,
    sources: &std::collections::HashMap<String, String>,
    policy: &Policy,
) -> Vec<PolicyViolation> {
    let mut violations = Vec::new();
    let re = match regex::Regex::new(&rule.pattern) {
        Ok(r) => r,
        Err(_) => return violations,
    };

    for (file, content) in sources {
        if !rule.languages.is_empty() {
            let ext = Path::new(file).extension().and_then(|e| e.to_str()).unwrap_or("");
            let matches_lang = rule.languages.iter().any(|l| {
                match l.to_lowercase().as_str() {
                    "python" | "py" => ext == "py",
                    "javascript" | "js" => ext == "js" || ext == "jsx",
                    "typescript" | "ts" => ext == "ts" || ext == "tsx",
                    "rust" | "rs" => ext == "rs",
                    "go" => ext == "go",
                    _ => false,
                }
            });
            if !matches_lang {
                continue;
            }
        }

        for (line_num, line) in content.lines().enumerate() {
            if re.is_match(line) {
                violations.push(PolicyViolation {
                    policy_id: policy.id.clone(),
                    policy_name: policy.name.clone(),
                    enforcement: format!("{:?}", policy.enforcement),
                    file: file.clone(),
                    line: (line_num + 1) as u32,
                    message: if rule.message.is_empty() {
                        format!("Policy violation: {}", policy.description)
                    } else {
                        rule.message.clone()
                    },
                    has_exception: false,
                });
            }
        }
    }

    violations
}

fn check_category_policy(
    rule: &PolicyRule,
    issues: &[Issue],
    policy: &Policy,
) -> Vec<PolicyViolation> {
    let target_category = &rule.pattern;
    issues
        .iter()
        .filter(|i| format!("{:?}", i.category) == *target_category)
        .map(|i| PolicyViolation {
            policy_id: policy.id.clone(),
            policy_name: policy.name.clone(),
            enforcement: format!("{:?}", policy.enforcement),
            file: i.file.clone(),
            line: i.line,
            message: if rule.message.is_empty() {
                i.message.clone()
            } else {
                rule.message.clone()
            },
            has_exception: false,
        })
        .collect()
}

fn check_severity_category_policy(
    rule: &PolicyRule,
    issues: &[Issue],
    policy: &Policy,
) -> Vec<PolicyViolation> {
    let pairs: Vec<(&str, &str)> = rule
        .pattern
        .split(',')
        .filter_map(|p| {
            let parts: Vec<&str> = p.trim().splitn(2, ':').collect();
            if parts.len() == 2 {
                Some((parts[0], parts[1]))
            } else {
                None
            }
        })
        .collect();

    issues
        .iter()
        .filter(|i| {
            let sev = format!("{:?}", i.severity);
            let cat = format!("{:?}", i.category);
            pairs.iter().any(|(s, c)| sev == *s && cat == *c)
        })
        .map(|i| PolicyViolation {
            policy_id: policy.id.clone(),
            policy_name: policy.name.clone(),
            enforcement: format!("{:?}", policy.enforcement),
            file: i.file.clone(),
            line: i.line,
            message: if rule.message.is_empty() {
                i.message.clone()
            } else {
                rule.message.clone()
            },
            has_exception: false,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_policies_exist() {
        let p = default_policies();
        assert!(p.policies.len() >= 3);
        assert!(p.policies.iter().any(|pp| pp.id == "no-eval"));
    }

    #[test]
    fn pattern_policy_detects_eval() {
        let mut sources = std::collections::HashMap::new();
        sources.insert("app.py".to_string(), "x = eval(user_input)\n".to_string());

        let policy_file = default_policies();
        let result = evaluate_policies(&[], &sources, &policy_file);
        assert!(!result.passed);
        assert!(result.blocked);
        assert!(!result.violations.is_empty());
    }

    #[test]
    fn exception_allows_violation() {
        let mut sources = std::collections::HashMap::new();
        sources.insert("app.py".to_string(), "x = eval(user_input)\n".to_string());

        let mut policy_file = default_policies();
        policy_file.exceptions.push(PolicyException {
            policy_id: "no-eval".to_string(),
            file: "app.py".to_string(),
            reason: "Legacy code, scheduled for refactor".to_string(),
            approved_by: "admin@example.com".to_string(),
            expires: None,
        });

        let result = evaluate_policies(&[], &sources, &policy_file);
        assert!(result.passed); // exception grants a pass
    }
}
