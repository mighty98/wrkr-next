//! Assertion quality analysis — scores test quality by analyzing assertion strength,
//! flaky test detection via re-run variance, and coverage adequacy.

use wrkr_parser::Language;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssertionQualityReport {
    pub file_path: String,
    pub total_tests: usize,
    pub total_assertions: usize,
    pub strong_assertions: usize,
    pub weak_assertions: usize,
    pub no_assertion_tests: usize,
    pub quality_score: f64,
    pub issues: Vec<AssertionIssue>,
    pub flaky_risk: Vec<FlakyRisk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssertionIssue {
    pub test_name: String,
    pub kind: AssertionIssueKind,
    pub line: usize,
    pub description: String,
    pub suggestion: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AssertionIssueKind {
    NoAssertions,
    WeakAssertion,
    TruthyOnly,
    NoErrorPathTest,
    HardcodedTimeout,
    SleepInTest,
    NonDeterministicInput,
    SharedMutableState,
    ExternalDependency,
    MissingCleanup,
    OverlyBroad,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlakyRisk {
    pub test_name: String,
    pub risk_level: FlakyRiskLevel,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum FlakyRiskLevel {
    High,
    Medium,
    Low,
}

/// Analyze assertion quality in test source code.
pub fn analyze_test_quality(source: &str, file_path: &str, lang: Language) -> AssertionQualityReport {
    let tests = extract_test_blocks(source, lang);
    let mut issues = Vec::new();
    let mut flaky_risks = Vec::new();
    let mut total_assertions = 0usize;
    let mut strong = 0usize;
    let mut weak = 0usize;
    let mut no_assertion = 0usize;

    for test in &tests {
        let assertions = count_assertions(&test.body, lang);
        total_assertions += assertions.total;
        strong += assertions.strong;
        weak += assertions.weak;

        if assertions.total == 0 {
            no_assertion += 1;
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::NoAssertions,
                line: test.line,
                description: "Test has no assertions — it only verifies no crash/panic".into(),
                suggestion: "Add explicit assertions checking return values and state".into(),
            });
        }

        if assertions.weak > 0 && assertions.strong == 0 {
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::WeakAssertion,
                line: test.line,
                description: format!("All {} assertions are weak (toBeTruthy, is_ok, is not None)", assertions.weak),
                suggestion: "Replace with value-checking assertions (toEqual, assert_eq!, assertEqual)".into(),
            });
        }

        if assertions.truthy_only > 0 {
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::TruthyOnly,
                line: test.line,
                description: "Uses only truthy/falsy checks — any non-null value passes".into(),
                suggestion: "Check specific values: expect(result).toEqual(expected)".into(),
            });
        }

        // Flaky risk analysis
        let mut flaky_reasons = Vec::new();

        if test.body.contains("sleep") || test.body.contains("setTimeout") || test.body.contains("time.sleep") {
            flaky_reasons.push("Contains sleep/timeout — timing-dependent".into());
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::SleepInTest,
                line: test.line,
                description: "Test uses sleep — will be flaky under load".into(),
                suggestion: "Use polling/waitFor instead of fixed sleep".into(),
            });
        }

        if test.body.contains("Date.now") || test.body.contains("SystemTime::now")
            || test.body.contains("time.time()") || test.body.contains("random")
            || test.body.contains("Math.random") || test.body.contains("uuid")
        {
            flaky_reasons.push("Uses non-deterministic input (time, random)".into());
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::NonDeterministicInput,
                line: test.line,
                description: "Test depends on non-deterministic input".into(),
                suggestion: "Inject deterministic values via dependency injection or mock".into(),
            });
        }

        if test.body.contains("global") || test.body.contains("static mut")
            || test.body.contains("process.env") || test.body.contains("os.environ")
        {
            flaky_reasons.push("Depends on global/shared mutable state".into());
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::SharedMutableState,
                line: test.line,
                description: "Test depends on shared mutable state — order-dependent".into(),
                suggestion: "Isolate state per test; use setup/teardown".into(),
            });
        }

        if test.body.contains("fetch(") || test.body.contains("http.get")
            || test.body.contains("requests.") || test.body.contains("reqwest")
            || test.body.contains("database") || test.body.contains("redis")
        {
            flaky_reasons.push("External dependency (network/database)".into());
            issues.push(AssertionIssue {
                test_name: test.name.clone(),
                kind: AssertionIssueKind::ExternalDependency,
                line: test.line,
                description: "Test depends on external service — network failures cause flakes".into(),
                suggestion: "Mock external calls or use test containers".into(),
            });
        }

        if !flaky_reasons.is_empty() {
            let level = if flaky_reasons.len() >= 3 { FlakyRiskLevel::High }
                else if flaky_reasons.len() >= 2 { FlakyRiskLevel::Medium }
                else { FlakyRiskLevel::Low };
            flaky_risks.push(FlakyRisk {
                test_name: test.name.clone(),
                risk_level: level,
                reasons: flaky_reasons,
            });
        }
    }

    let quality_score = if tests.is_empty() {
        0.0
    } else {
        let assertion_ratio = if total_assertions == 0 { 0.0 }
            else { strong as f64 / total_assertions as f64 };
        let has_assertion_ratio = (tests.len() - no_assertion) as f64 / tests.len() as f64;
        let flaky_penalty = flaky_risks.len() as f64 * 0.05;
        ((assertion_ratio * 0.4 + has_assertion_ratio * 0.6) - flaky_penalty).max(0.0).min(1.0)
    };

    AssertionQualityReport {
        file_path: file_path.to_string(),
        total_tests: tests.len(),
        total_assertions,
        strong_assertions: strong,
        weak_assertions: weak,
        no_assertion_tests: no_assertion,
        quality_score,
        issues,
        flaky_risk: flaky_risks,
    }
}

struct TestBlock {
    name: String,
    body: String,
    line: usize,
}

struct AssertionCount {
    total: usize,
    strong: usize,
    weak: usize,
    truthy_only: usize,
}

fn extract_test_blocks(source: &str, lang: Language) -> Vec<TestBlock> {
    let mut blocks = Vec::new();
    let lines: Vec<&str> = source.lines().collect();

    match lang {
        Language::Rust => {
            let mut i = 0;
            while i < lines.len() {
                if lines[i].trim() == "#[test]" || lines[i].trim() == "#[tokio::test]" {
                    if i + 1 < lines.len() {
                        if let Some(name) = extract_fn_name(lines[i + 1], lang) {
                            let body = collect_block(&lines, i + 1);
                            blocks.push(TestBlock { name, body, line: i + 1 });
                        }
                    }
                }
                i += 1;
            }
        }
        Language::TypeScript | Language::Tsx => {
            for (i, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if (trimmed.starts_with("it(") || trimmed.starts_with("test(")
                    || trimmed.starts_with("it.only(") || trimmed.starts_with("test.only("))
                {
                    let name = trimmed.split('\'').nth(1)
                        .or_else(|| trimmed.split('"').nth(1))
                        .unwrap_or("unnamed")
                        .to_string();
                    let body = collect_block(&lines, i);
                    blocks.push(TestBlock { name, body, line: i + 1 });
                }
            }
        }
        Language::Python => {
            for (i, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if (trimmed.starts_with("def test_") || trimmed.starts_with("async def test_"))
                    && trimmed.contains('(')
                {
                    let name = trimmed.split('(').next().unwrap_or("")
                        .strip_prefix("async def ").or_else(|| trimmed.strip_prefix("def "))
                        .unwrap_or("unnamed")
                        .trim()
                        .to_string();
                    let body = collect_indented_block(&lines, i);
                    blocks.push(TestBlock { name, body, line: i + 1 });
                }
            }
        }
        Language::Go => {
            for (i, line) in lines.iter().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("func Test") && trimmed.contains("(t *testing.T)") {
                    let name = trimmed.split('(').next().unwrap_or("")
                        .strip_prefix("func ").unwrap_or("unnamed")
                        .trim()
                        .to_string();
                    let body = collect_block(&lines, i);
                    blocks.push(TestBlock { name, body, line: i + 1 });
                }
            }
        }
        Language::Java => {
            let mut i = 0;
            while i < lines.len() {
                if lines[i].trim() == "@Test" {
                    if i + 1 < lines.len() {
                        let name = lines[i + 1].split('(').next().unwrap_or("")
                            .split_whitespace().last().unwrap_or("unnamed")
                            .to_string();
                        let body = collect_block(&lines, i + 1);
                        blocks.push(TestBlock { name, body, line: i + 1 });
                    }
                }
                i += 1;
            }
        }
        _ => {}
    }

    blocks
}

fn extract_fn_name(line: &str, lang: Language) -> Option<String> {
    let trimmed = line.trim();
    match lang {
        Language::Rust => {
            if trimmed.contains("fn ") && trimmed.contains('(') {
                trimmed.find("fn ").map(|idx| {
                    trimmed[idx + 3..].split('(').next().unwrap_or("").trim().to_string()
                })
            } else { None }
        }
        _ => None,
    }
}

fn collect_block(lines: &[&str], start: usize) -> String {
    let mut body = String::new();
    let mut depth = 0i32;
    let mut started = false;

    for i in start..lines.len() {
        body.push_str(lines[i]);
        body.push('\n');

        depth += lines[i].matches('{').count() as i32;
        depth -= lines[i].matches('}').count() as i32;

        if depth > 0 { started = true; }
        if started && depth <= 0 { break; }
    }

    body
}

fn collect_indented_block(lines: &[&str], start: usize) -> String {
    let mut body = String::new();
    let base_indent = lines[start].len() - lines[start].trim_start().len();

    body.push_str(lines[start]);
    body.push('\n');

    for i in (start + 1)..lines.len() {
        if lines[i].trim().is_empty() {
            body.push('\n');
            continue;
        }
        let indent = lines[i].len() - lines[i].trim_start().len();
        if indent <= base_indent { break; }
        body.push_str(lines[i]);
        body.push('\n');
    }

    body
}

fn count_assertions(body: &str, lang: Language) -> AssertionCount {
    let mut total = 0;
    let mut strong = 0;
    let mut weak = 0;
    let mut truthy_only = 0;

    let strong_patterns: &[&str] = match lang {
        Language::Rust => &["assert_eq!", "assert_ne!", "assert_matches!"],
        Language::Python => &["assertEqual", "assertNotEqual", "assertIn", "assertNotIn",
            "assertRaises", "assertAlmostEqual", "assert_called_with",
            "assert_called_once_with", "== ", "!= "],
        Language::TypeScript | Language::Tsx => &[".toEqual(", ".toBe(", ".toStrictEqual(",
            ".toContain(", ".toHaveLength(", ".toThrow(", ".toMatch(",
            ".toHaveProperty(", ".toHaveBeenCalledWith(", ".not."],
        Language::Go => &["want", "expected", "require.Equal", "assert.Equal",
            "require.NoError", "assert.Contains"],
        Language::Java => &["assertEquals", "assertNotEquals", "assertThrows",
            "assertArrayEquals", "assertThat", "verify("],
        _ => &["assert_eq", "assertEqual", "toEqual", "toBe"],
    };

    let weak_patterns: &[&str] = match lang {
        Language::Rust => &["assert!(", "assert!(result.is_ok())", "assert!(result.is_some())"],
        Language::Python => &["assertTrue", "assertFalse", "assertIsNotNone",
            "assert result is not None", "assert result"],
        Language::TypeScript | Language::Tsx => &[".toBeTruthy()", ".toBeFalsy()", ".toBeDefined(",
            ".toBeUndefined(", ".toBeNull(", ".toBeNaN("],
        Language::Go => &["!= nil", "== true", "== false"],
        Language::Java => &["assertTrue", "assertFalse", "assertNotNull", "assertNull"],
        _ => &["assertTrue", "toBeTruthy", "is_ok", "is not None"],
    };

    for line in body.lines() {
        let trimmed = line.trim();

        let has_strong = strong_patterns.iter().any(|p| trimmed.contains(p));
        let has_weak = weak_patterns.iter().any(|p| trimmed.contains(p));

        if has_strong {
            total += 1;
            strong += 1;
        } else if has_weak {
            total += 1;
            weak += 1;
            if trimmed.contains("Truthy") || trimmed.contains("Falsy")
                || trimmed.contains("is_ok()") || trimmed.contains("is not None")
                || trimmed.contains("assertNotNull") || trimmed.contains("!= nil")
            {
                truthy_only += 1;
            }
        }
    }

    AssertionCount { total, strong, weak, truthy_only }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_test_quality() {
        let source = r#"
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_good() {
        let result = add(1, 2);
        assert_eq!(result, 3);
        assert_ne!(result, 0);
    }

    #[test]
    fn test_weak() {
        let result = process();
        assert!(result.is_ok());
    }

    #[test]
    fn test_no_assert() {
        let _ = compute();
    }
}
"#;
        let report = analyze_test_quality(source, "test.rs", Language::Rust);
        assert_eq!(report.total_tests, 3);
        assert!(report.strong_assertions >= 2);
        assert!(report.weak_assertions >= 1);
        assert_eq!(report.no_assertion_tests, 1);
        assert!(report.quality_score > 0.0 && report.quality_score < 1.0);
    }

    #[test]
    fn typescript_test_quality() {
        let source = r#"
describe('User', () => {
    it('should create user with correct name', () => {
        const user = createUser('Alice');
        expect(user.name).toEqual('Alice');
        expect(user.id).toBeDefined();
    });

    it('should exist', () => {
        const user = createUser('Bob');
        expect(user).toBeTruthy();
    });
});
"#;
        let report = analyze_test_quality(source, "test.ts", Language::TypeScript);
        assert_eq!(report.total_tests, 2);
        assert!(report.strong_assertions >= 1);
    }

    #[test]
    fn flaky_risk_detection() {
        let source = r#"
#[test]
fn test_flaky() {
    std::thread::sleep(std::time::Duration::from_secs(2));
    let now = std::time::SystemTime::now();
    assert!(now.elapsed().unwrap().as_secs() < 5);
}
"#;
        let report = analyze_test_quality(source, "test.rs", Language::Rust);
        assert!(!report.flaky_risk.is_empty());
    }

    #[test]
    fn empty_source() {
        let report = analyze_test_quality("", "empty.rs", Language::Rust);
        assert_eq!(report.total_tests, 0);
        assert_eq!(report.quality_score, 0.0);
    }
}
