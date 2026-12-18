//! AI-assisted issue triage.
//!
//! Ranks issues by exploitability, blast radius, and fix effort
//! to help developers focus on what matters most.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TriagedIssue {
    pub issue_index: usize,
    pub priority_score: f32,
    pub exploitability: f32,
    pub blast_radius: f32,
    pub fix_effort: f32,
    pub reasoning: String,
    pub recommended_action: TriageAction,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum TriageAction {
    FixImmediately,
    FixSoon,
    ScheduleFix,
    Investigate,
    AcceptRisk,
    FalsePositive,
}

/// Score and rank issues by priority.
pub fn triage_issues(issues: &[Issue], graph: &Graph) -> Vec<TriagedIssue> {
    let mut triaged: Vec<TriagedIssue> = issues
        .iter()
        .enumerate()
        .map(|(idx, issue)| {
            let exploitability = score_exploitability(issue);
            let blast_radius = score_blast_radius(issue, graph);
            let fix_effort = score_fix_effort(issue);

            let priority_score =
                exploitability * 0.45 + blast_radius * 0.30 + (1.0 - fix_effort) * 0.25;

            let action = if priority_score >= 0.85 {
                TriageAction::FixImmediately
            } else if priority_score >= 0.65 {
                TriageAction::FixSoon
            } else if priority_score >= 0.45 {
                TriageAction::ScheduleFix
            } else if priority_score >= 0.25 {
                TriageAction::Investigate
            } else {
                TriageAction::AcceptRisk
            };

            let reasoning = build_reasoning(issue, exploitability, blast_radius, fix_effort);

            TriagedIssue {
                issue_index: idx,
                priority_score,
                exploitability,
                blast_radius,
                fix_effort,
                reasoning,
                recommended_action: action,
            }
        })
        .collect();

    triaged.sort_by(|a, b| {
        b.priority_score
            .partial_cmp(&a.priority_score)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    triaged
}

fn score_exploitability(issue: &Issue) -> f32 {
    let mut score: f32 = 0.0;

    // Category-based base score
    score += match issue.category {
        Category::Security => 0.9,
        Category::Vulnerability => 0.85,
        Category::SecretLeak => 0.95,
        Category::DependencyVuln => 0.7,
        Category::Bug | Category::FunctionalBug => 0.5,
        Category::Concurrency => 0.6,
        Category::ResourceLeak => 0.4,
        Category::ErrorHandling => 0.35,
        Category::Performance => 0.2,
        Category::CodeSmell => 0.1,
        Category::DeadCode => 0.05,
        _ => 0.3,
    };

    // Severity modifier
    score *= match issue.severity {
        Severity::Error => 1.0,
        Severity::Warning => 0.7,
        Severity::Info => 0.4,
        Severity::Hint => 0.2,
    };

    // Analysis level confidence boost
    score *= match issue.level {
        AnalysisLevel::Proof => 1.0,
        AnalysisLevel::DataFlow => 0.95,
        AnalysisLevel::CrossFunction => 0.85,
        AnalysisLevel::VulnScan => 0.9,
        AnalysisLevel::AstPattern => 0.7,
        AnalysisLevel::Runtime => 0.95,
        AnalysisLevel::Contract => 0.9,
    };

    // Known high-risk patterns
    let msg = issue.message.to_lowercase();
    if msg.contains("injection") || msg.contains("sqli") {
        score = (score + 0.15).min(1.0);
    }
    if msg.contains("xss") || msg.contains("cross-site") {
        score = (score + 0.1).min(1.0);
    }
    if msg.contains("traversal") || msg.contains("ssrf") {
        score = (score + 0.12).min(1.0);
    }
    if msg.contains("rce") || msg.contains("remote code") {
        score = (score + 0.2).min(1.0);
    }
    if msg.contains("auth") || msg.contains("bypass") {
        score = (score + 0.15).min(1.0);
    }

    score.clamp(0.0, 1.0)
}

fn score_blast_radius(issue: &Issue, graph: &Graph) -> f32 {
    let mut score: f32 = 0.3; // base

    // Files that are imported by many others have higher blast radius
    let file = &issue.file;
    let mut dependent_count = 0u32;

    for sym in graph.all_symbols() {
        let sym_file = graph.file_path(sym.file_id).unwrap_or_default();
        if sym_file == *file {
            dependent_count += sym.incoming.len() as u32;
        }
    }

    // Scale: 0 deps = 0.1, 5+ deps = 0.5, 20+ deps = 0.9
    score += match dependent_count {
        0 => 0.0,
        1..=5 => 0.2,
        6..=20 => 0.4,
        _ => 0.6,
    };

    // Public API / entry points have higher blast radius
    let msg = issue.message.to_lowercase();
    if msg.contains("api")
        || msg.contains("endpoint")
        || msg.contains("handler")
        || msg.contains("route")
    {
        score = (score + 0.15).min(1.0);
    }

    score.clamp(0.0, 1.0)
}

fn score_fix_effort(issue: &Issue) -> f32 {
    // Lower is easier to fix
    let base: f32 = if issue.fix.is_some() { 0.1 } else { 0.5 };

    let modifier: f32 = match issue.category {
        Category::DeadCode => -0.2,
        Category::SecretLeak => -0.1,
        Category::CodeSmell => 0.0,
        Category::Security => 0.1,
        Category::Concurrency => 0.3,
        _ => 0.0,
    };

    (base + modifier).clamp(0.0, 1.0)
}

fn build_reasoning(
    issue: &Issue,
    exploitability: f32,
    blast_radius: f32,
    fix_effort: f32,
) -> String {
    let mut parts = Vec::new();

    if exploitability >= 0.7 {
        parts.push("High exploitability".to_string());
    }
    if blast_radius >= 0.6 {
        parts.push("Wide blast radius".to_string());
    }
    if fix_effort <= 0.3 {
        parts.push("Easy to fix".to_string());
    }
    if issue.fix.is_some() {
        parts.push("Auto-fix available".to_string());
    }

    if parts.is_empty() {
        format!("{:?} {} in {}", issue.category, issue.code, issue.file)
    } else {
        parts.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_issue(category: Category, severity: Severity, msg: &str) -> Issue {
        Issue {
            file: "src/auth.rs".to_string(),
            line: 1,
            col: 0,
            end_line: 1,
            end_col: 0,
            severity,
            code: "WRKR01",
            message: msg.to_string(),
            category,
            level: AnalysisLevel::DataFlow,
            fix: None,
        }
    }

    #[test]
    fn security_ranked_above_codesmell() {
        let issues = vec![
            make_issue(Category::CodeSmell, Severity::Warning, "unused variable"),
            make_issue(
                Category::Security,
                Severity::Error,
                "SQL injection in login handler",
            ),
        ];
        let graph = Graph::new(64);
        let triaged = triage_issues(&issues, &graph);
        assert!(triaged[0].priority_score > triaged[1].priority_score);
        assert_eq!(triaged[0].issue_index, 1); // security issue first
    }

    #[test]
    fn rce_highest_priority() {
        let issues = vec![
            make_issue(
                Category::Security,
                Severity::Error,
                "remote code execution via eval",
            ),
            make_issue(
                Category::Security,
                Severity::Error,
                "missing CSRF token",
            ),
        ];
        let graph = Graph::new(64);
        let triaged = triage_issues(&issues, &graph);
        assert!(triaged[0].exploitability > triaged[1].exploitability);
    }
}
