use anyhow::Result;
use wrkr_proxy::AppState;
use wrkr_parser::{extract_refs, is_manifest, Extractor, Language};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

/// Configuration for autonomous test trigger from the watcher.
#[derive(Debug, Clone)]
pub struct WatcherAutoConfig {
    pub auto_trigger: bool,
    pub use_llm: bool,
    pub max_retry: u32,
    pub max_surfaces: usize,
    pub auto_approve_threshold: f64,
    pub run_e2e: bool,
}

impl Default for WatcherAutoConfig {
    fn default() -> Self {
        Self {
            auto_trigger: false,
            use_llm: true,
            max_retry: 3,
            max_surfaces: 10,
            auto_approve_threshold: 0.85,
            run_e2e: false,
        }
    }
}

/// Watches the project directory for file changes and re-indexes
/// modified files into the live graph, semantic index, and reranker.
pub async fn watch(root: PathBuf, state: Arc<AppState>, ignored_dirs: Vec<String>) -> Result<()> {
    watch_with_auto(root, state, ignored_dirs, WatcherAutoConfig::default()).await
}

/// Watch with optional autonomous test trigger.
pub async fn watch_with_auto(root: PathBuf, state: Arc<AppState>, ignored_dirs: Vec<String>, auto_config: WatcherAutoConfig) -> Result<()> {
    let (tx, mut rx) = mpsc::channel::<Vec<PathBuf>>(64);

    let _watcher = spawn_watcher(root.clone(), tx, ignored_dirs.clone())?;

    let mut extractor = Extractor::new()?;

    while let Some(paths) = rx.recv().await {
        let mut new_sym_data: Vec<(u64, String, String, String, String)> = Vec::new();
        let mut analyzed_files: Vec<(String, Language)> = Vec::new();
        let mut manifest_changed = false;

        for path in paths {
            let rel = path.strip_prefix(&root).unwrap_or(&path);
            let rel_str = rel.to_string_lossy().to_string();

            // Check if this is a manifest file change
            if is_manifest(&path) {
                manifest_changed = true;
                info!(file = %rel_str, "manifest changed — will trigger vuln re-scan");
                continue;
            }

            let lang = match Language::from_path(&path) {
                Some(l) => l,
                None => continue,
            };

            // Remove old symbols from graph, semantic, and reranker
            if let Some(file_id) = state.graph().file_id(&rel_str) {
                let old_hashes = state.graph().symbols_in_file(file_id);
                state.graph().remove_file(file_id);

                let mut sem_guard = state.semantic.write();
                if let Some(ref mut idx) = *sem_guard {
                    idx.remove_symbols(&old_hashes);
                }
                drop(sem_guard);

                {
                    let reranker_guard = state.reranker.read();
                    if let Some(ref reranker) = *reranker_guard {
                        reranker.remove_precomputed(&old_hashes);
                    }
                }

                debug!(file = %rel_str, "removed stale symbols");
            }

            let file_id = state.graph().register_file(&rel_str);

            {
                let mut session = state.session.write();
                session.mark_dirty(file_id);
            }

            match extractor.extract(&path, file_id) {
                Ok(symbols) => {
                    let mut refs = Vec::new();
                    for sym in &symbols {
                        let source = sym.source();
                        if !source.is_empty() {
                            if let Ok(r) = extract_refs(sym.hash, &source, lang) {
                                for raw in r {
                                    refs.push((raw.caller_hash, raw.callee_name));
                                }
                            }
                        }
                        new_sym_data.push((
                            sym.hash,
                            sym.fqn.clone(),
                            format!("{:?}", sym.kind),
                            sym.signature(),
                            sym.source(),
                        ));
                    }

                    let count = symbols.len();
                    for sym in symbols {
                        state.graph().insert(sym);
                    }
                    let edges = state.graph().link_refs(&refs);
                    state.graph().resolve_test_edges();

                    info!(file = %rel_str, symbols = count, edges = edges, "re-indexed");
                    analyzed_files.push((rel_str, lang));
                }
                Err(e) => {
                    warn!(file = %rel_str, err = %e, "re-index failed");
                }
            }
        }

        // Refresh test impact matrix after reindex, then spawn background coverage
        if !analyzed_files.is_empty() {
            state.refresh_test_impact();
            state.spawn_background_coverage();
        }

        // --- Autonomous change analysis: flag stale/missing tests ---
        if !analyzed_files.is_empty() {
            let changed_hashes: Vec<u64> = new_sym_data.iter().map(|(h, _, _, _, _)| *h).collect();
            if !changed_hashes.is_empty() {
                let matrix = state.proj().test_impact.clone();
                let actions = wrkr_proof::analyze_changes(&changed_hashes, &matrix, &state.graph());
                for action in &actions {
                    match action.action_kind {
                        wrkr_proof::ChangeActionKind::GenerateNew => {
                            info!(
                                symbol = %action.surface_name,
                                "change detected — no tests exist, generation recommended"
                            );
                        }
                        wrkr_proof::ChangeActionKind::RerunExisting => {
                            info!(
                                symbol = %action.surface_name,
                                tests = action.affected_tests.len(),
                                "change detected — existing tests should be re-run"
                            );
                        }
                        wrkr_proof::ChangeActionKind::UpdateExisting => {
                            info!(
                                symbol = %action.surface_name,
                                tests = action.affected_tests.len(),
                                "change detected — existing tests may need updates"
                            );
                        }
                    }
                }

                // Auto-trigger autonomous engine if configured
                if auto_config.auto_trigger && actions.iter().any(|a| a.action_kind == wrkr_proof::ChangeActionKind::GenerateNew) {
                    let gaps = state.proj().coverage_gaps.clone();
                    let relevant_gaps: Vec<_> = gaps.into_iter()
                        .filter(|g| actions.iter().any(|a| a.surface_name == g.surface.name))
                        .collect();

                    if !relevant_gaps.is_empty() {
                        let graph = state.graph().clone();
                        let project_root = state.project_root().clone();
                        let style = state.proj().style_fingerprint.clone();
                        let ac = auto_config.clone();

                        std::thread::Builder::new()
                            .name("wrkr-auto-test".into())
                            .spawn(move || {
                                info!(gaps = relevant_gaps.len(), "autonomous engine auto-triggered");

                                let auto_cfg = wrkr_proof::AutonomousConfig {
                                    max_retry_per_test: ac.max_retry,
                                    auto_approve_threshold: ac.auto_approve_threshold,
                                    auto_approve: false,
                                    write_to_disk: false,
                                    use_llm: ac.use_llm,
                                    run_tests_after_generate: true,
                                    run_e2e: ac.run_e2e,
                                    collect_coverage: false,
                                    project_root,
                                    max_surfaces_per_run: ac.max_surfaces,
                                };

                                let result = wrkr_proof::run_autonomous(
                                    &relevant_gaps, &graph, None, &style, &auto_cfg,
                                );

                                info!(
                                    generated = result.tests_generated,
                                    passed = result.tests_passed,
                                    failed = result.tests_failed,
                                    proposal = ?result.proposal,
                                    "autonomous engine complete — HITL proposal created"
                                );
                            })
                            .ok();
                    }
                }
            }
        }

        // --- Static analysis on changed files (L1) ---
        if !analyzed_files.is_empty() {
            run_file_analysis(&state, &root, &analyzed_files);
        }

        // --- QA Conductor: quick mode on file save ---
        if !analyzed_files.is_empty() && auto_config.auto_trigger {
            let files: Vec<String> = analyzed_files.iter().map(|(f, _)| f.clone()).collect();
            let graph = state.graph().clone();
            let project_root = state.project_root().clone();
            let issues_store = state.issues().clone();
            let notif_configs: Vec<wrkr_proof::NotificationConfig> =
                state.notification_configs.lock().clone();

            std::thread::Builder::new()
                .name("wrkr-qa-quick".into())
                .spawn(move || {
                    let ctx = wrkr_proof::ConductorCtx {
                        graph: &graph,
                        issues: &issues_store,
                        project_root: &project_root,
                        config: wrkr_proof::ConductorConfig {
                            quick_timeout_secs: 25,
                            run_static_analysis: true,
                            generate_tests: false,
                            run_e2e: false,
                            ..Default::default()
                        },
                        notification_configs: notif_configs,
                    };

                    let trigger = wrkr_proof::Trigger::FileSave { files };
                    let run = wrkr_proof::conduct(trigger, &ctx);

                    if !run.findings.is_empty() {
                        info!(
                            findings = run.findings.len(),
                            duration_ms = run.duration_ms,
                            "QA conductor (quick): found issues on file save"
                        );
                    }
                    wrkr_proof::save_run(&project_root, &run);
                })
                .ok();
        }

        // --- Proof engine: detect stale symbols from file changes ---
        {
            let stale_count = wrkr_proof::check_stale(&state.graph(), &state.proof_store(), None);
            if !stale_count.is_empty() {
                info!(stale = stale_count.len(), "proof engine: symbols marked stale");
            }
            // Register any new functions
            wrkr_proof::init_statuses(&state.graph(), &state.proof_store());
        }

        // --- Manifest change → trigger vuln re-scan ---
        if manifest_changed {
            trigger_vuln_rescan(&state, &root, &ignored_dirs).await;
        }

        // Update incremental state
        if !new_sym_data.is_empty() {
            let inc_path = state.project_data_dir().join("incremental.json");
            let mut inc_state = wrkr_proof::load_incremental_state(&inc_path);
            let analyzed: Vec<u64> = new_sym_data.iter().map(|(h, _, _, _, _)| *h).collect();
            inc_state.mark_symbols_analyzed(&*state.graph(), &analyzed);
            let _ = wrkr_proof::save_incremental_state(&inc_state, &inc_path);
        }

        // Update semantic index and reranker with new symbols
        if !new_sym_data.is_empty() {
            let mut sem_guard = state.semantic.write();
            if let Some(ref mut idx) = *sem_guard {
                if let Err(e) = idx.add_symbols(&new_sym_data) {
                    warn!(err = %e, "watcher: semantic index update failed");
                }
            }
            drop(sem_guard);

            {
                let reranker_guard = state.reranker.read();
                if let Some(ref reranker) = *reranker_guard {
                    let rerank_data: Vec<(u64, String)> = new_sym_data.iter()
                        .map(|(hash, fqn, kind, sig, _body)| {
                            let sig_line = sig.lines().next().unwrap_or("");
                            let text = if sig_line.is_empty() {
                                format!("{} {}", kind, fqn)
                            } else {
                                format!("{} {}: {}", kind, fqn, sig_line)
                            };
                            (*hash, text)
                        })
                        .collect();
                    if let Err(e) = reranker.add_precomputed(&rerank_data) {
                        warn!(err = %e, "watcher: reranker update failed");
                    }
                }
            }
        }

        // Evict if over budget
        if state.graph().over_budget() {
            let evicted = state.graph().evict();
            if evicted > 0 {
                info!(evicted = evicted, "watcher: evicted cold symbols");
            }
        }
    }

    Ok(())
}

/// Run L1-L3 analysis on changed files (AST, cross-function, dataflow).
fn run_file_analysis(state: &AppState, root: &Path, files: &[(String, Language)]) {
    for (rel_str, lang) in files {
        let full_path = root.join(rel_str);
        let source = match std::fs::read_to_string(&full_path) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let file_issues = wrkr_analyzer::analyze_file_full(
            &source,
            *lang,
            rel_str,
            state.graph().as_ref(),
            Some(&state.taint_config()),
        );
        let count = file_issues.len();
        state.issues().set_file(rel_str.clone(), file_issues);
        if count > 0 {
            info!(file = %rel_str, issues = count, "L1-L3 analysis complete");
        }
    }
}



/// Trigger a vulnerability re-scan when manifest files change.
/// Re-indexes manifest files, updates dependencies, runs OSV check, and stores issues.
async fn trigger_vuln_rescan(state: &AppState, root: &Path, ignored_dirs: &[String]) {
    crate::vuln::run_vuln_rescan(state, root, ignored_dirs).await;
}

fn spawn_watcher(root: PathBuf, tx: mpsc::Sender<Vec<PathBuf>>, ignored_dirs: Vec<String>) -> Result<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: std::result::Result<Event, notify::Error>| {
        let Ok(event) = res else { return };

        match event.kind {
            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_) => {}
            _ => return,
        }

        let changed: Vec<PathBuf> = event.paths.into_iter()
            .filter(|p| {
                let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                !name.starts_with('.')
                    && (Language::from_path(p).is_some() || is_manifest(p))
                    && !is_ignored(p, &ignored_dirs)
            })
            .collect();

        if !changed.is_empty() {
            let _ = tx.blocking_send(changed);
        }
    })?;

    watcher.watch(&root, RecursiveMode::Recursive)?;
    info!(root = %root.display(), "file watcher started");

    Ok(watcher)
}

fn is_ignored(path: &Path, extra_dirs: &[String]) -> bool {
    let s = path.to_string_lossy();
    let default_ignored = [
        "/node_modules/", "/target/", "/__pycache__/", "/venv/",
        "/.venv/", "/dist/", "/build/", "/.wrkr/", "/.git/",
    ];
    for pat in &default_ignored {
        if s.contains(pat) { return true; }
    }
    for dir in extra_dirs {
        let pat = format!("/{}/", dir);
        if s.contains(&pat) { return true; }
    }
    false
}
