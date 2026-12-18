//! User-definable taint rules via `.wrkr-rules.toml`.
//!
//! Loads custom sources, sinks, and sanitizers from a TOML file and merges
//! them with the default taint configuration.

use crate::dataflow::{
    MatchRule, SanitizerPattern, SinkPattern, SourcePattern, TaintConfig, TaintKind,
};
use anyhow::{Context, Result};
use wrkr_core::issue::{AnalysisLevel, IssueFix, FixPatch};
use serde::Deserialize;
use std::path::Path;

fn default_kind() -> String {
    "parameter".to_string()
}

/// TOML schema for user-defined taint rules.
#[derive(Debug, Deserialize)]
pub struct RuleFile {
    #[serde(default)]
    pub sources: Vec<RuleSource>,
    #[serde(default)]
    pub sinks: Vec<RuleSink>,
    #[serde(default)]
    pub sanitizers: Vec<RuleSanitizer>,
    #[serde(default)]
    pub patterns: Vec<PatternRule>,
}

#[derive(Debug, Deserialize)]
pub struct RuleSource {
    pub name: String,
    /// Function name or pattern (e.g. "request.GET", "request", "getenv")
    pub pattern: String,
    #[serde(default = "default_kind")]
    pub kind: String,
    #[serde(default)]
    pub cwes: Vec<u32>,
}

#[derive(Debug, Deserialize)]
pub struct RuleSink {
    pub name: String,
    pub pattern: String,
    #[serde(default)]
    pub cwes: Vec<u32>,
}

#[derive(Debug, Deserialize)]
pub struct RuleSanitizer {
    pub name: String,
    pub pattern: String,
    #[serde(default)]
    pub sanitizes_cwes: Vec<u32>,
}

/// A generic pattern-based analysis rule (Semgrep-style).
#[derive(Debug, Deserialize)]
pub struct PatternRule {
    pub id: String,
    pub message: String,
    #[serde(default = "default_severity")]
    pub severity: String,
    #[serde(default = "default_category")]
    pub category: String,
    /// Glob pattern for file paths to match
    #[serde(default)]
    pub paths_include: Vec<String>,
    #[serde(default)]
    pub paths_exclude: Vec<String>,
    /// Patterns to match (all must match for the rule to fire)
    #[serde(default)]
    pub patterns: Vec<PatternClause>,
    #[serde(default)]
    pub fix: Option<String>,
    #[serde(default)]
    pub languages: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct PatternClause {
    /// "pattern", "pattern-not", "pattern-inside", "pattern-regex"
    #[serde(default = "default_clause_kind")]
    pub kind: String,
    pub value: String,
}

fn default_severity() -> String { "warning".to_string() }
fn default_category() -> String { "security".to_string() }
fn default_clause_kind() -> String { "pattern".to_string() }

/// Parse a pattern string into a MatchRule for sources.
/// - "request.GET" -> ParamName("request") (param is the receiver)
/// - "getenv" -> FunctionName("getenv")
/// - "request" -> ParamName("request")
fn pattern_to_source_match_rule(pattern: &str, kind: &str) -> MatchRule {
    if pattern.contains('.') {
        let parts: Vec<&str> = pattern.splitn(2, '.').collect();
        if parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            // "request.GET" -> treat receiver as param source
            return MatchRule::ParamName(parts[0].to_string());
        }
    }
    match kind.to_lowercase().as_str() {
        "env" | "environment" => MatchRule::FunctionName(pattern.to_string()),
        "return_value" => MatchRule::FunctionName(pattern.to_string()),
        _ => MatchRule::ParamName(pattern.to_string()),
    }
}

/// Parse a pattern string into a MatchRule for sinks/sanitizers.
/// - "raw" -> FunctionName("raw")
/// - "cursor.execute" -> ModuleFunction { module: "cursor", function: "execute" }
fn pattern_to_sink_match_rule(pattern: &str) -> MatchRule {
    if pattern.contains('.') {
        let parts: Vec<&str> = pattern.splitn(2, '.').collect();
        if parts.len() == 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            return MatchRule::ModuleFunction {
                module: parts[0].to_string(),
                function: parts[1].to_string(),
            };
        }
    }
    MatchRule::FunctionName(pattern.to_string())
}

fn kind_to_taint_kind(kind: &str) -> TaintKind {
    match kind.to_lowercase().as_str() {
        "env" | "environment" => TaintKind::Environment,
        "filesystem" | "file" => TaintKind::FileSystem,
        "network" => TaintKind::Network,
        "database" => TaintKind::Database,
        "deserialized" => TaintKind::Deserialized,
        "command" | "commandarg" => TaintKind::CommandArg,
        _ => TaintKind::UserInput,
    }
}

/// Load and parse a `.wrkr-rules.toml` file.
pub fn load_rules(path: &Path) -> Result<RuleFile> {
    let content = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read rules file: {}", path.display()))?;
    let rules: RuleFile = toml::from_str(&content)
        .with_context(|| format!("failed to parse rules file: {}", path.display()))?;
    Ok(rules)
}

/// Merge custom rules from a RuleFile into a base TaintConfig.
/// Appends custom rules to the base; does not replace defaults.
pub fn merge_rules(base: TaintConfig, custom: &RuleFile) -> TaintConfig {
    let mut config = base;

    for r in &custom.sources {
        let kind = kind_to_taint_kind(&r.kind);
        let match_rule = pattern_to_source_match_rule(&r.pattern, &r.kind);
        config.sources.push(SourcePattern {
            kind,
            cwes: r.cwes.clone(),
            match_rule,
        });
    }

    for r in &custom.sinks {
        let match_rule = pattern_to_sink_match_rule(&r.pattern);
        config.sinks.push(SinkPattern {
            cwes: r.cwes.clone(),
            match_rule,
            dangerous_arg_positions: vec![0],
        });
    }

    for r in &custom.sanitizers {
        let match_rule = pattern_to_sink_match_rule(&r.pattern);
        config.sanitizers.push(SanitizerPattern {
            sanitizes_cwes: r.sanitizes_cwes.clone(),
            match_rule,
        });
    }

    config
}

/// Load taint config: start with default_web_config, merge custom rules if
/// `.wrkr-rules.toml` exists in the given directory.
pub fn load_taint_config(project_root: &Path) -> TaintConfig {
    let base = crate::dataflow::default_web_config();
    load_taint_config_with_base(project_root, base)
}

/// Load taint config with a custom base config, merging `.wrkr-rules.toml` if present.
pub fn load_taint_config_with_base(project_root: &Path, base: TaintConfig) -> TaintConfig {
    let rules_path = project_root.join(".wrkr-rules.toml");
    if rules_path.exists() {
        match load_rules(&rules_path) {
            Ok(rules) => merge_rules(base, &rules),
            Err(e) => {
                tracing::warn!(path = %rules_path.display(), err = %e, "failed to load taint rules, using defaults");
                base
            }
        }
    } else {
        base
    }
}

/// Check a source file against pattern rules, returning issues.
pub fn check_pattern_rules(
    source: &str,
    file_path: &str,
    rules: &[PatternRule],
) -> Vec<wrkr_core::issue::Issue> {
    use wrkr_core::issue::*;
    let mut issues = Vec::new();

    for rule in rules {
        if !path_matches_rule(file_path, rule) { continue; }
        if !language_matches(file_path, rule) { continue; }

        for (line_num, line) in source.lines().enumerate() {
            let mut all_match = true;
            let mut any_negative = false;

            for clause in &rule.patterns {
                match clause.kind.as_str() {
                    "pattern" => {
                        if !line_matches_pattern(line, &clause.value) {
                            all_match = false;
                        }
                    }
                    "pattern-not" => {
                        if line_matches_pattern(line, &clause.value) {
                            any_negative = true;
                        }
                    }
                    "pattern-regex" => {
                        if let Ok(re) = regex::Regex::new(&clause.value) {
                            if !re.is_match(line) {
                                all_match = false;
                            }
                        }
                    }
                    "pattern-inside" => {
                        if !source.contains(&clause.value) {
                            all_match = false;
                        }
                    }
                    _ => {}
                }
            }

            if all_match && !any_negative && !rule.patterns.is_empty() {
                let sev = match rule.severity.to_lowercase().as_str() {
                    "error" => Severity::Error,
                    "warning" => Severity::Warning,
                    "hint" => Severity::Hint,
                    _ => Severity::Info,
                };
                let cat = match rule.category.to_lowercase().as_str() {
                    "security" => Category::Security,
                    "bug" => Category::Bug,
                    "performance" => Category::Performance,
                    "codesmell" | "code_smell" => Category::CodeSmell,
                    _ => Category::CodeSmell,
                };
                let fix = rule.fix.as_ref().map(|f| IssueFix {
                    description: f.clone(),
                    patch: FixPatch {
                        file: file_path.to_string(),
                        line: (line_num + 1) as u32,
                        old_text: line.to_string(),
                        new_text: String::new(),
                    },
                    confidence: 0.6,
                    verified: false,
                });
                issues.push(Issue {
                    file: file_path.to_string(),
                    line: (line_num + 1) as u32,
                    col: 0,
                    end_line: (line_num + 1) as u32,
                    end_col: line.len() as u32,
                    severity: sev,
                    code: leak_rule_id(&rule.id),
                    message: rule.message.clone(),
                    category: cat,
                    level: AnalysisLevel::AstPattern,
                    fix,
                });
            }
        }
    }

    issues
}

fn leak_rule_id(id: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static IDS: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = IDS.lock();
    if let Some(&existing) = set.get(id) {
        return existing;
    }
    let leaked: &'static str = Box::leak(id.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

fn line_matches_pattern(line: &str, pattern: &str) -> bool {
    if pattern.contains('$') {
        let regex_pattern = pattern
            .replace("$...", ".*")
            .replace("$_", "[^,)]+")
            .replace("$", "\\w+");
        regex::Regex::new(&regex_pattern)
            .map(|re| re.is_match(line))
            .unwrap_or(false)
    } else {
        line.contains(pattern)
    }
}

fn path_matches_rule(path: &str, rule: &PatternRule) -> bool {
    if !rule.paths_include.is_empty() {
        let matches = rule.paths_include.iter().any(|p| {
            path.contains(p) || glob_match(p, path)
        });
        if !matches { return false; }
    }
    if rule.paths_exclude.iter().any(|p| path.contains(p) || glob_match(p, path)) {
        return false;
    }
    true
}

fn language_matches(path: &str, rule: &PatternRule) -> bool {
    if rule.languages.is_empty() { return true; }
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    rule.languages.iter().any(|lang| {
        match lang.to_lowercase().as_str() {
            "python" | "py" => ext == "py",
            "rust" | "rs" => ext == "rs",
            "typescript" | "ts" => ext == "ts" || ext == "tsx",
            "javascript" | "js" => ext == "js" || ext == "jsx",
            "go" => ext == "go",
            "java" => ext == "java",
            _ => ext == lang.to_lowercase().as_str(),
        }
    })
}

fn glob_match(pattern: &str, path: &str) -> bool {
    if pattern.starts_with("**/") {
        path.ends_with(&pattern[3..])
    } else if pattern.ends_with("/**") {
        path.starts_with(&pattern[..pattern.len().saturating_sub(3)])
    } else {
        path.contains(pattern)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dataflow::{analyze_function, default_web_config};
    use wrkr_parser::Language;
    use std::path::PathBuf;

    #[test]
    fn parse_sample_toml() {
        let toml = r#"
[[sources]]
name = "django_request"
pattern = "request.GET"
kind = "parameter"
cwes = [89, 79]

[[sinks]]
name = "raw_sql"
pattern = "raw"
cwes = [89]

[[sanitizers]]
name = "django_escape"
pattern = "escape"
sanitizes_cwes = [79]
"#;
        let rules: RuleFile = toml::from_str(toml).unwrap();
        assert_eq!(rules.sources.len(), 1);
        assert_eq!(rules.sources[0].name, "django_request");
        assert_eq!(rules.sources[0].pattern, "request.GET");
        assert_eq!(rules.sources[0].cwes, vec![89, 79]);

        assert_eq!(rules.sinks.len(), 1);
        assert_eq!(rules.sinks[0].pattern, "raw");
        assert_eq!(rules.sinks[0].cwes, vec![89]);

        assert_eq!(rules.sanitizers.len(), 1);
        assert_eq!(rules.sanitizers[0].pattern, "escape");
        assert_eq!(rules.sanitizers[0].sanitizes_cwes, vec![79]);
    }

    #[test]
    fn merge_rules_preserves_defaults() {
        let base = default_web_config();
        let base_source_count = base.sources.len();
        let base_sink_count = base.sinks.len();
        let base_sanitizer_count = base.sanitizers.len();

        let custom = RuleFile {
            sources: vec![RuleSource {
                name: "custom".to_string(),
                pattern: "user_input".to_string(),
                kind: "parameter".to_string(),
                cwes: vec![89],
            }],
            sinks: vec![RuleSink {
                name: "custom_sink".to_string(),
                pattern: "raw".to_string(),
                cwes: vec![89],
            }],
            sanitizers: vec![RuleSanitizer {
                name: "custom_san".to_string(),
                pattern: "escape".to_string(),
                sanitizes_cwes: vec![79],
            }],
            patterns: vec![],
        };

        let merged = merge_rules(base, &custom);
        assert_eq!(merged.sources.len(), base_source_count + 1);
        assert_eq!(merged.sinks.len(), base_sink_count + 1);
        assert_eq!(merged.sanitizers.len(), base_sanitizer_count + 1);
    }

    #[test]
    fn custom_rule_detects_flow() {
        let base = default_web_config();
        let custom = RuleFile {
            sources: vec![RuleSource {
                name: "custom_param".to_string(),
                pattern: "user_data".to_string(),
                kind: "parameter".to_string(),
                cwes: vec![89],
            }],
            sinks: vec![RuleSink {
                name: "raw_sql".to_string(),
                pattern: "raw".to_string(),
                cwes: vec![89],
            }],
            sanitizers: vec![],
            patterns: vec![],
        };
        let config = merge_rules(base, &custom);

        let source = r#"
def handler(user_data):
    sql = user_data
    raw(sql)
"#;
        let flows = analyze_function(source, Language::Python, &config);
        assert!(!flows.is_empty(), "custom source user_data -> raw should produce flow: {:?}", flows);
        assert!(flows.iter().any(|f| f.cwes.contains(&89)));
    }

    #[test]
    fn load_rules_missing_file() {
        let path = PathBuf::from("/nonexistent/.wrkr-rules.toml");
        let result = load_rules(&path);
        assert!(result.is_err());
    }

    #[test]
    fn load_taint_config_no_rules_file() {
        let root = PathBuf::from("/tmp/nonexistent-wrkr-test");
        let config = load_taint_config(&root);
        assert_eq!(config.sources.len(), default_web_config().sources.len());
    }

    #[test]
    fn empty_rules_file() {
        let toml = "";
        let rules: RuleFile = toml::from_str(toml).unwrap();
        assert!(rules.sources.is_empty());
        assert!(rules.sinks.is_empty());
        assert!(rules.sanitizers.is_empty());
    }

    #[test]
    fn load_rules_from_temp_file() {
        let dir = std::env::temp_dir().join("wrkr-rules-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".wrkr-rules.toml");
        let content = r#"
[[sources]]
name = "test"
pattern = "input"
kind = "parameter"
cwes = [89]
"#;
        std::fs::write(&path, content).unwrap();
        let rules = load_rules(&path).unwrap();
        assert_eq!(rules.sources.len(), 1);
        assert_eq!(rules.sources[0].pattern, "input");
        let _ = std::fs::remove_file(&path);
    }
}
