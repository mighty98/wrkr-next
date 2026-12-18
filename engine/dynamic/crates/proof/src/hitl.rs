//! Human-in-the-Loop (HITL) Engine — approval/rejection/edit workflow for test generation.
//!
//! Every wrkr test generation path (CLI, MCP, proxy, extension) routes through
//! this module before tests are written to disk or synced to a TMS. The flow:
//!
//! 1. **Generate**: Tests are produced (deterministic or LLM)
//! 2. **Propose**: Tests are bundled into a HitlProposal
//! 3. **Review**: Human approves, rejects, or edits each test
//! 4. **Apply**: Approved tests are written to disk
//! 5. **Remember**: Decisions feed back into memory

use crate::memory::{ConversationEvent, EventKind};
use crate::test_management::{HitlStatus, HitlReviewBatch, HitlReviewItem, TmsConfig};
use crate::testgen::GeneratedTest;
use crate::test_impact::TestableSurface;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// A proposal of generated tests awaiting human review.
#[derive(Debug, Clone)]
pub struct HitlProposal {
    pub id: String,
    pub created_at: u64,
    pub trigger: TriggerSource,
    pub tests: Vec<ProposedTest>,
    pub auto_approve_threshold: f64,
    pub summary: ProposalSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TriggerSource {
    Cli,
    Mcp,
    Proxy,
    Extension,
    FeedbackLoop,
    CiPipeline,
    Autonomous,
}

#[derive(Debug, Clone)]
pub struct ProposedTest {
    pub id: String,
    pub test: GeneratedTest,
    pub surface_name: String,
    pub surface_file: String,
    pub quality_score: f64,
    pub confidence: f64,
    pub status: HitlStatus,
    pub review_comment: Option<String>,
    pub edited_content: Option<String>,
    pub llm_generated: bool,
}

#[derive(Debug, Clone)]
pub struct ProposalSummary {
    pub total: usize,
    pub auto_approved: usize,
    pub pending: usize,
    pub surfaces_covered: usize,
    pub avg_quality: f64,
}

/// Create a HITL proposal from generated tests.
pub fn propose(
    tests: Vec<GeneratedTest>,
    surfaces: &[TestableSurface],
    quality_scores: &HashMap<String, f64>,
    trigger: TriggerSource,
    auto_approve_threshold: f64,
    llm_generated: bool,
) -> HitlProposal {
    let now = epoch_ms();
    let proposal_id = format!("hitl-{}", now);
    let mut proposed = Vec::new();
    let mut auto_approved = 0;

    for (i, test) in tests.iter().enumerate() {
        let surface = surfaces.get(i).or(surfaces.first());
        let (surf_name, surf_file) = surface
            .map(|s| (s.name.clone(), s.file_path.clone()))
            .unwrap_or(("unknown".into(), test.file_path.clone()));

        let score = quality_scores.get(&test.file_path).copied().unwrap_or(0.5);
        let confidence = if llm_generated { score * 0.9 } else { score };

        let status = if confidence >= auto_approve_threshold {
            auto_approved += 1;
            HitlStatus::AutoApproved
        } else {
            HitlStatus::Pending
        };

        proposed.push(ProposedTest {
            id: format!("{}-{}", proposal_id, i),
            test: test.clone(),
            surface_name: surf_name,
            surface_file: surf_file,
            quality_score: score,
            confidence,
            status,
            review_comment: None,
            edited_content: None,
            llm_generated,
        });
    }

    let avg_quality = if proposed.is_empty() {
        0.0
    } else {
        proposed.iter().map(|p| p.quality_score).sum::<f64>() / proposed.len() as f64
    };

    let surfaces_covered = {
        let mut seen = std::collections::HashSet::new();
        for p in &proposed {
            seen.insert(p.surface_name.clone());
        }
        seen.len()
    };

    let pending = proposed.iter().filter(|p| p.status == HitlStatus::Pending).count();

    HitlProposal {
        id: proposal_id,
        created_at: now,
        trigger,
        tests: proposed,
        auto_approve_threshold,
        summary: ProposalSummary {
            total: tests.len(),
            auto_approved,
            pending,
            surfaces_covered,
            avg_quality,
        },
    }
}

/// Apply review decisions to a proposal.
pub fn review(proposal: &mut HitlProposal, decisions: &[ReviewDecision]) {
    for decision in decisions {
        if let Some(test) = proposal.tests.iter_mut().find(|t| t.id == decision.test_id) {
            test.status = decision.status;
            test.review_comment = decision.comment.clone();
            if let Some(edited) = &decision.edited_content {
                test.edited_content = Some(edited.clone());
            }
        }
    }

    let pending = proposal.tests.iter().filter(|t| t.status == HitlStatus::Pending).count();
    let auto_approved = proposal.tests.iter().filter(|t| t.status == HitlStatus::AutoApproved).count();
    proposal.summary.pending = pending;
    proposal.summary.auto_approved = auto_approved;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReviewDecision {
    pub test_id: String,
    pub status: HitlStatus,
    pub comment: Option<String>,
    pub edited_content: Option<String>,
}

/// Get all approved tests from a proposal (approved + auto-approved).
pub fn approved_tests(proposal: &HitlProposal) -> Vec<&ProposedTest> {
    proposal.tests.iter()
        .filter(|t| t.status == HitlStatus::Approved || t.status == HitlStatus::AutoApproved)
        .collect()
}

/// Write approved tests to disk, returning the files written.
pub fn apply_approved(proposal: &HitlProposal, project_root: &Path) -> Vec<PathBuf> {
    let mut written = Vec::new();
    for test in approved_tests(proposal) {
        let content = test.edited_content.as_deref()
            .unwrap_or(&test.test.content);
        let resolved = resolve_test_path(project_root, &test.surface_file, &test.test.file_path);
        let path = project_root.join(&resolved);

        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        let existing = std::fs::read_to_string(&path).unwrap_or_default();
        let final_content = if existing.is_empty() {
            content.to_string()
        } else {
            format!("{}\n\n{}", existing, content)
        };

        if std::fs::write(&path, final_content).is_ok() {
            written.push(path);
        }
    }
    written
}

/// Stage a proposal to `.wrkr/staging/{proposal_id}/` for review.
/// Each test gets its own file + a metadata JSON. Nothing touches the project.
pub fn stage_proposal(proposal: &HitlProposal, project_root: &Path) -> PathBuf {
    let staging_dir = project_root.join(".wrkr").join("staging").join(&proposal.id);
    let _ = std::fs::create_dir_all(&staging_dir);

    let meta = serde_json::json!({
        "id": proposal.id,
        "created_at": proposal.created_at,
        "trigger": format!("{:?}", proposal.trigger),
        "total": proposal.summary.total,
        "auto_approved": proposal.summary.auto_approved,
        "pending": proposal.summary.pending,
        "surfaces_covered": proposal.summary.surfaces_covered,
        "avg_quality": proposal.summary.avg_quality,
        "tests": proposal.tests.iter().map(|t| {
            let target_path = resolve_test_path(project_root, &t.surface_file, &t.test.file_path);
            serde_json::json!({
                "id": t.id,
                "surface": t.surface_name,
                "source_file": t.surface_file,
                "target_path": target_path,
                "quality_score": t.quality_score,
                "confidence": t.confidence,
                "status": format!("{:?}", t.status),
                "llm_generated": t.llm_generated,
                "test_count": t.test.test_count,
            })
        }).collect::<Vec<_>>(),
    });

    let _ = std::fs::write(
        staging_dir.join("proposal.json"),
        serde_json::to_string_pretty(&meta).unwrap_or_default(),
    );

    for test in &proposal.tests {
        let content = test.edited_content.as_deref().unwrap_or(&test.test.content);
        let file_name = test.id.replace('/', "_").replace('\\', "_");
        let target = resolve_test_path(project_root, &test.surface_file, &test.test.file_path);
        let ext = Path::new(&target).extension()
            .map(|e| e.to_string_lossy().to_string())
            .unwrap_or_else(|| "txt".into());
        let staged_file = staging_dir.join(format!("{}.{}", file_name, ext));
        let _ = std::fs::write(&staged_file, content);
    }

    staging_dir
}

/// List all staged proposals in `.wrkr/staging/`.
pub fn list_staged_proposals(project_root: &Path) -> Vec<StagedProposalInfo> {
    let staging_root = project_root.join(".wrkr").join("staging");
    let mut proposals = Vec::new();

    if let Ok(entries) = std::fs::read_dir(&staging_root) {
        for entry in entries.flatten() {
            let meta_path = entry.path().join("proposal.json");
            if meta_path.exists() {
                if let Ok(content) = std::fs::read_to_string(&meta_path) {
                    if let Ok(meta) = serde_json::from_str::<serde_json::Value>(&content) {
                        proposals.push(StagedProposalInfo {
                            id: meta["id"].as_str().unwrap_or("").to_string(),
                            created_at: meta["created_at"].as_u64().unwrap_or(0),
                            total: meta["total"].as_u64().unwrap_or(0) as usize,
                            auto_approved: meta["auto_approved"].as_u64().unwrap_or(0) as usize,
                            pending: meta["pending"].as_u64().unwrap_or(0) as usize,
                            avg_quality: meta["avg_quality"].as_f64().unwrap_or(0.0),
                            staging_dir: entry.path(),
                        });
                    }
                }
            }
        }
    }

    proposals.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    proposals
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedProposalInfo {
    pub id: String,
    pub created_at: u64,
    pub total: usize,
    pub auto_approved: usize,
    pub pending: usize,
    pub avg_quality: f64,
    pub staging_dir: PathBuf,
}

/// Load a staged proposal's test details (content + diffs).
pub fn load_staged_tests(staging_dir: &Path, project_root: &Path) -> Vec<StagedTestDetail> {
    let meta_path = staging_dir.join("proposal.json");
    let meta: serde_json::Value = std::fs::read_to_string(&meta_path)
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default();

    let mut details = Vec::new();
    let tests = meta["tests"].as_array().cloned().unwrap_or_default();

    for test_meta in &tests {
        let id = test_meta["id"].as_str().unwrap_or("").to_string();
        let target_path = test_meta["target_path"].as_str().unwrap_or("").to_string();
        let status = test_meta["status"].as_str().unwrap_or("Pending").to_string();

        let file_name = id.replace('/', "_").replace('\\', "_");
        let ext = Path::new(&target_path).extension()
            .map(|e| e.to_string_lossy().to_string())
            .unwrap_or_else(|| "txt".into());
        let staged_file = staging_dir.join(format!("{}.{}", file_name, ext));
        let new_content = std::fs::read_to_string(&staged_file).unwrap_or_default();

        let existing_path = project_root.join(&target_path);
        let existing_content = std::fs::read_to_string(&existing_path).unwrap_or_default();

        details.push(StagedTestDetail {
            id,
            surface: test_meta["surface"].as_str().unwrap_or("").to_string(),
            source_file: test_meta["source_file"].as_str().unwrap_or("").to_string(),
            target_path: target_path.clone(),
            status,
            quality_score: test_meta["quality_score"].as_f64().unwrap_or(0.0),
            new_content,
            existing_content,
        });
    }

    details
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedTestDetail {
    pub id: String,
    pub surface: String,
    pub source_file: String,
    pub target_path: String,
    pub status: String,
    pub quality_score: f64,
    pub new_content: String,
    pub existing_content: String,
}

/// Apply specific approved staged tests to the project.
/// Returns list of files written.
pub fn apply_staged(
    staging_dir: &Path,
    project_root: &Path,
    approved_ids: &[String],
) -> Vec<PathBuf> {
    let tests = load_staged_tests(staging_dir, project_root);
    let mut written = Vec::new();

    for test in &tests {
        if !approved_ids.contains(&test.id) && !approved_ids.is_empty() {
            continue;
        }

        let path = project_root.join(&test.target_path);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }

        let final_content = if test.existing_content.is_empty() {
            test.new_content.clone()
        } else {
            format!("{}\n\n{}", test.existing_content, test.new_content)
        };

        if std::fs::write(&path, final_content).is_ok() {
            written.push(path);
        }
    }

    // Clean up staging if all tests applied
    if approved_ids.is_empty() || approved_ids.len() >= tests.len() {
        let _ = std::fs::remove_dir_all(staging_dir);
    }

    written
}

/// Detect the conventional test path for a source file in this project.
///
/// Strategy:
/// 1. If `__tests__/` exists adjacent to source → use it (JS/TS convention)
/// 2. If `tests/` exists at project root → use `tests/{source_stem}_test.ext`
/// 3. If source is in `src/` → try `src/__tests__/` or `tests/`
/// 4. If Rust → test module in same file (return same file path)
/// 5. Fallback: test file adjacent to source (`source.test.ext` or `test_source.ext`)
fn resolve_test_path(project_root: &Path, source_file: &str, generated_path: &str) -> String {
    let source = Path::new(source_file);
    let lang = Language::from_path(source);

    let stem = source.file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "test".into());
    let ext = source.extension()
        .map(|e| e.to_string_lossy().to_string())
        .unwrap_or_else(|| "rs".into());
    let parent = source.parent().unwrap_or(Path::new(""));

    // Check if the generated path already looks correct
    let gen_path = Path::new(generated_path);
    if gen_path.components().count() > 1 {
        let gen_name = gen_path.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if gen_name.contains("test") || gen_name.contains("spec") {
            return generated_path.to_string();
        }
    }

    match lang {
        Some(Language::Rust) => {
            // Rust: tests/ dir at crate root or inline
            let tests_dir = project_root.join("tests");
            if tests_dir.is_dir() {
                return format!("tests/test_{}.rs", stem);
            }
            return source_file.to_string();
        }
        Some(Language::Python) => {
            // Python: tests/ dir or test_ prefix adjacent
            let tests_dir = project_root.join("tests");
            if tests_dir.is_dir() {
                return format!("tests/test_{}.py", stem);
            }
            return format!("{}/test_{}.py", parent.display(), stem);
        }
        Some(Language::TypeScript) | Some(Language::Tsx) => {
            // TS/TSX: __tests__/ adjacent or .test.ts/.spec.ts
            let tests_dir = project_root.join(parent).join("__tests__");
            if tests_dir.is_dir() {
                return format!("{}/__tests__/{}.test.{}", parent.display(), stem, ext);
            }
            return format!("{}/{}.test.{}", parent.display(), stem, ext);
        }
        Some(Language::Go) => {
            // Go: _test.go in same directory
            return format!("{}/{}_test.go", parent.display(), stem);
        }
        Some(Language::Java) => {
            // Java: src/test/java mirrors src/main/java
            let src_str = source_file.to_string();
            if src_str.contains("src/main/java") {
                return src_str.replace("src/main/java", "src/test/java")
                    .replace(&format!("{}.java", stem), &format!("{}Test.java", stem));
            }
            return format!("{}/{}Test.java", parent.display(), stem);
        }
        _ => {
            return format!("{}/{}.test.{}", parent.display(), stem, ext);
        }
    }
}

/// Generate memory events from review decisions to feed back into the system.
pub fn decisions_to_memory(proposal: &HitlProposal) -> Vec<ConversationEvent> {
    let mut events = Vec::new();

    for test in &proposal.tests {
        match test.status {
            HitlStatus::Rejected => {
                let reason = test.review_comment.as_deref().unwrap_or("rejected by reviewer");
                events.push(ConversationEvent {
                    id: epoch_ms(),
                    kind: EventKind::Deadend,
                    summary: format!(
                        "Generated test for {} was rejected: {}",
                        test.surface_name, reason
                    ),
                    timestamp_ms: epoch_ms(),
                    session_id: proposal.id.clone(),
                    symbols: vec![],
                    tags: vec!["hitl".into(), "rejected".into()],
                });
            }
            HitlStatus::NeedsEdit => {
                let reason = test.review_comment.as_deref().unwrap_or("needs editing");
                events.push(ConversationEvent {
                    id: epoch_ms(),
                    kind: EventKind::Insight,
                    summary: format!(
                        "Generated test for {} needed edits: {}",
                        test.surface_name, reason
                    ),
                    timestamp_ms: epoch_ms(),
                    session_id: proposal.id.clone(),
                    symbols: vec![],
                    tags: vec!["hitl".into(), "needs-edit".into()],
                });
            }
            HitlStatus::Approved if test.review_comment.is_some() => {
                events.push(ConversationEvent {
                    id: epoch_ms(),
                    kind: EventKind::Decision,
                    summary: format!(
                        "Test for {} approved: {}",
                        test.surface_name, test.review_comment.as_deref().unwrap_or("(no comment)")
                    ),
                    timestamp_ms: epoch_ms(),
                    session_id: proposal.id.clone(),
                    symbols: vec![],
                    tags: vec!["hitl".into(), "approved".into()],
                });
            }
            _ => {}
        }
    }

    events
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_impact::*;

    fn make_test(name: &str) -> GeneratedTest {
        GeneratedTest {
            file_path: format!("src/{}_test.rs", name),
            content: format!("#[test]\nfn test_{}() {{ assert!(true); }}", name),
            lang: Language::Rust,
            test_count: 1,
            covers_crashes: false,
        }
    }

    fn make_surface(name: &str) -> TestableSurface {
        TestableSurface {
            hash: 42,
            name: name.into(),
            fqn: format!("mod::{}", name),
            kind: SurfaceKind::Function,
            file_path: format!("src/{}.rs", name),
            line: 1,
            metadata: SurfaceMetadata::Logic {
                param_count: 0,
                param_types: vec![],
                has_error_return: false,
                complexity: 1,
                is_public: true,
            },
        }
    }

    #[test]
    fn propose_creates_correct_structure() {
        let tests = vec![make_test("foo"), make_test("bar")];
        let surfaces = vec![make_surface("foo"), make_surface("bar")];
        let scores = HashMap::new();

        let proposal = propose(tests, &surfaces, &scores, TriggerSource::Cli, 0.8, false);
        assert_eq!(proposal.tests.len(), 2);
        assert_eq!(proposal.summary.total, 2);
    }

    #[test]
    fn auto_approve_high_quality() {
        let tests = vec![make_test("safe")];
        let surfaces = vec![make_surface("safe")];
        let mut scores = HashMap::new();
        scores.insert("src/safe_test.rs".into(), 0.95);

        let proposal = propose(tests, &surfaces, &scores, TriggerSource::Mcp, 0.8, false);
        assert_eq!(proposal.summary.auto_approved, 1);
        assert_eq!(proposal.summary.pending, 0);
        assert_eq!(proposal.tests[0].status, HitlStatus::AutoApproved);
    }

    #[test]
    fn review_updates_statuses() {
        let tests = vec![make_test("a"), make_test("b")];
        let surfaces = vec![make_surface("a"), make_surface("b")];
        let mut proposal = propose(tests, &surfaces, &HashMap::new(), TriggerSource::Proxy, 0.8, false);

        let decisions = vec![
            ReviewDecision {
                test_id: proposal.tests[0].id.clone(),
                status: HitlStatus::Approved,
                comment: Some("looks good".into()),
                edited_content: None,
            },
            ReviewDecision {
                test_id: proposal.tests[1].id.clone(),
                status: HitlStatus::Rejected,
                comment: Some("weak assertions".into()),
                edited_content: None,
            },
        ];

        review(&mut proposal, &decisions);
        assert_eq!(proposal.tests[0].status, HitlStatus::Approved);
        assert_eq!(proposal.tests[1].status, HitlStatus::Rejected);
    }

    #[test]
    fn decisions_to_memory_captures_rejections() {
        let tests = vec![make_test("x")];
        let surfaces = vec![make_surface("x")];
        let mut proposal = propose(tests, &surfaces, &HashMap::new(), TriggerSource::Cli, 0.8, false);

        let id = proposal.tests[0].id.clone();
        review(&mut proposal, &[ReviewDecision {
            test_id: id,
            status: HitlStatus::Rejected,
            comment: Some("not useful".into()),
            edited_content: None,
        }]);

        let events = decisions_to_memory(&proposal);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, EventKind::Deadend);
        assert!(events[0].summary.contains("rejected"));
    }

    #[test]
    fn approved_tests_filters_correctly() {
        let tests = vec![make_test("a"), make_test("b"), make_test("c")];
        let surfaces = vec![make_surface("a"), make_surface("b"), make_surface("c")];
        let mut scores = HashMap::new();
        scores.insert("src/a_test.rs".into(), 0.9);

        let mut proposal = propose(tests, &surfaces, &scores, TriggerSource::Extension, 0.8, false);

        let id_b = proposal.tests[1].id.clone();
        let id_c = proposal.tests[2].id.clone();
        review(&mut proposal, &[
            ReviewDecision {
                test_id: id_b,
                status: HitlStatus::Approved,
                comment: None,
                edited_content: None,
            },
            ReviewDecision {
                test_id: id_c,
                status: HitlStatus::Rejected,
                comment: None,
                edited_content: None,
            },
        ]);

        let approved = approved_tests(&proposal);
        assert_eq!(approved.len(), 2); // a (auto-approved) + b (approved)
    }
}
