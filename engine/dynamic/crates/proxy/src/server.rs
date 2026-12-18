use crate::handler;
use crate::state::AppState;
use axum::extract::DefaultBodyLimit;
use axum::http::{HeaderValue, StatusCode};
use axum::middleware;
use axum::routing::{delete, get, post, put};
use axum::Router;
use axum::body::Body;
use axum::response::IntoResponse;
use std::sync::Arc;
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::trace::TraceLayer;
use tracing::info;

fn constant_time_eq(a: &str, b: &str) -> bool {
    a.as_bytes().ct_eq(b.as_bytes()).into()
}

async fn chat_rate_limit_check(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    if !state.check_chat_rate_limit() {
        return (StatusCode::TOO_MANY_REQUESTS, "rate limit exceeded (60/min)").into_response();
    }
    next.run(request).await
}

/// Mandatory auth: always enforced when WRKR_AUTH_TOKEN is set.
/// Used on guarded mutation routes.
async fn require_auth(
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    if let Ok(expected) = std::env::var("WRKR_AUTH_TOKEN") {
        if !expected.is_empty() {
            let auth_header = request.headers().get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let token = auth_header.strip_prefix("Bearer ").unwrap_or(auth_header);
            if !constant_time_eq(token, &expected) {
                return (StatusCode::UNAUTHORIZED,
                    axum::Json(serde_json::json!({"error": "invalid or missing auth token"}))
                ).into_response();
            }
        }
    }
    next.run(request).await
}

/// Auth-or-localhost: allows unauthenticated access from loopback addresses,
/// requires Bearer token or valid OAuth/SAML session for remote callers.
/// When WRKR_BIND_ADDR=0.0.0.0, auth is mandatory for all mutation endpoints.
async fn auth_or_localhost(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    axum::extract::ConnectInfo(addr): axum::extract::ConnectInfo<std::net::SocketAddr>,
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    let is_loopback = addr.ip().is_loopback();
    let bind_addr = std::env::var("WRKR_BIND_ADDR").unwrap_or_default();
    let exposed = bind_addr == "0.0.0.0" || bind_addr == "::";

    if is_loopback && !exposed {
        return next.run(request).await;
    }

    let auth_header = request.headers().get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = auth_header.strip_prefix("Bearer ").unwrap_or(auth_header);

    // Check 1: WRKR_AUTH_TOKEN (static API key)
    if !token.is_empty() {
        if let Ok(expected) = std::env::var("WRKR_AUTH_TOKEN") {
            if !expected.is_empty() && constant_time_eq(token, &expected) {
                return next.run(request).await;
            }
        }
    }

    // Check 2: OAuth/SAML session token in the session store
    if !token.is_empty() {
        if state.session_store.get_session(token).is_some() {
            return next.run(request).await;
        }
    }

    if !is_loopback || exposed {
        return (StatusCode::UNAUTHORIZED,
            axum::Json(serde_json::json!({"error": "authentication required for remote access"}))
        ).into_response();
    }

    next.run(request).await
}

/// Rate limiter for expensive endpoints (10 requests/min).
async fn expensive_rate_limit(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    use std::sync::atomic::Ordering;
    let count = state.expensive_ops_count.fetch_add(1, Ordering::Relaxed);
    if count >= 10 {
        return (StatusCode::TOO_MANY_REQUESTS, "expensive operation rate limit exceeded (10/min)").into_response();
    }
    next.run(request).await
}

/// Rate limiter for auth endpoints (20 requests/min per global window).
async fn auth_rate_limit(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    use std::sync::atomic::Ordering;
    let count = state.auth_ops_count.fetch_add(1, Ordering::Relaxed);
    if count >= 20 {
        return (StatusCode::TOO_MANY_REQUESTS, "auth rate limit exceeded (20/min)").into_response();
    }
    next.run(request).await
}

async fn require_pro_tier(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    let gate_result = {
        let license = state.license.read();
        license.check_and_gate(wrkr_license::Feature::ProofEngine)
    };
    if let Err(e) = gate_result {
        let status = match &e {
            wrkr_license::LicenseError::SessionLimitExceeded => StatusCode::TOO_MANY_REQUESTS,
            _ => StatusCode::PAYMENT_REQUIRED,
        };
        return (status, e.to_string()).into_response();
    }
    next.run(request).await
}

/// Start the wrkr proxy server with periodic persistence and graceful shutdown.
pub async fn serve(state: Arc<AppState>, port: u16) -> anyhow::Result<()> {
    // Free tier: always available
    let free_routes = Router::new()
        .route("/healthz", get(handler::healthz))
        .route("/readyz", get(handler::readyz))
        .route(
            "/v1/chat/completions",
            post(handler::chat).layer(middleware::from_fn_with_state(state.clone(), chat_rate_limit_check)),
        )
        .route("/v1/models", get(handler::models))
        .route("/wrkr/status", get(handler::status))
        .route("/wrkr/metrics", get(handler::metrics))
        .route("/wrkr/context", post(handler::context))
        .route("/wrkr/issues", get(handler::issues))
        .route("/wrkr/triage", get(handler::issue_triage))
        .route("/wrkr/proof-summary", get(handler::proof_summary))
        .route("/wrkr/proof-status", get(handler::proof_status))
        .route("/wrkr/proofs", get(handler::proofs))
        .route("/wrkr/a11y-check", get(handler::a11y_check_get).post(handler::a11y_check))
        .route("/wrkr/safety-score", get(handler::safety_score))
        .route("/wrkr/secrets", post(handler::detect_secrets))
        .route("/wrkr/scan-secrets", get(handler::scan_secrets))
        .route("/wrkr/scan-vulns", post(handler::scan_vulns))
        .route("/wrkr/coverage-status", get(handler::coverage_status))
        .route("/dashboard", get(handler::serve_dashboard))
        .route("/wrkr/api/overview", get(handler::api_overview))
        .route("/wrkr/api/timeline", get(handler::api_timeline))
        .route("/wrkr/api/functions", get(handler::api_functions))
        .route("/wrkr/api/vulnerabilities", get(handler::api_vulnerabilities))
        .route("/wrkr/api/ai-safety", get(handler::api_ai_safety))
        .route("/wrkr/api/export", get(handler::api_export))
        .route("/wrkr/license", get(handler::license_status))
        .route("/wrkr/config", get(handler::config))
        .route("/wrkr/quality-gate", get(handler::quality_gate))
        .route("/wrkr/policy/evaluate", get(handler::policy_evaluate))
        .route("/wrkr/projects", get(handler::list_projects))
        .route("/wrkr/contracts", get(handler::contracts_list))
        .route("/wrkr/contracts/summary", get(handler::contracts_summary))
        .route("/wrkr/contracts/fixes", get(handler::contracts_fixes))
        .route("/wrkr/intelligence/style", get(handler::intelligence_style))
        .route("/wrkr/intelligence/behavioral", get(handler::intelligence_behavioral))
        .route("/wrkr/intelligence/cochange", get(handler::intelligence_cochange))
        .route("/wrkr/intelligence/drift", get(handler::intelligence_drift))
        .route("/wrkr/intelligence/cross-project", get(handler::intelligence_cross_project))
        .route("/wrkr/graph/explore", get(handler::graph_explore))
        .route("/wrkr/sbom", get(handler::generate_sbom))
        .route("/wrkr/scan-licenses", get(handler::scan_licenses))
        .route("/wrkr/scan-secrets-fs", get(handler::scan_secrets_fs))
        .route("/wrkr/test-impact", get(handler::test_impact))
        .route("/wrkr/test-impact/gaps", get(handler::test_impact_gaps))
        .route("/wrkr/execution/capabilities", get(handler::execution_capabilities))
        .route("/wrkr/hitl/proposals", get(handler::hitl_proposals))
        .route("/wrkr/staging/list", get(handler::staging_list))
        .route("/wrkr/staging/detail", post(handler::staging_detail))
        .route("/wrkr/staging/checks", get(handler::staging_checks))
        .route("/wrkr/git/status", get(handler::git_status))
        .route("/wrkr/history/scans", get(handler::history_scans))
        .route("/wrkr/history/issues", get(handler::history_issues))
        .route("/wrkr/history/trends", get(handler::history_trends))
        .route("/wrkr/github-issues/list", get(handler::github_issues_list))
        .route("/wrkr/incremental/status", get(handler::incremental_status))
        .route("/wrkr/semantic-search", post(handler::semantic_search))
        .route("/wrkr/stream/changes", get(handler::stream_changes))
        .route("/wrkr/figma/webhook", post(handler::figma_webhook))
        .route("/wrkr/figma/files", get(handler::figma_files))
        .route("/wrkr/figma/team", post(handler::figma_team))
        .route("/wrkr/design/scores", get(handler::design_scores))
        .route("/wrkr/design/proxy", get(handler::design_proxy))
        .route("/wrkr/feedback", post(handler::context_feedback))
        .route("/wrkr/feedback/scores", get(handler::feedback_scores));

    let auth_routes = Router::<Arc<AppState>>::new()
        .route("/wrkr/auth/login", get(handler::auth_login))
        .route("/wrkr/auth/callback", get(handler::auth_callback))
        .route("/wrkr/auth/session", get(handler::auth_session))
        .route("/wrkr/auth/logout", post(handler::auth_logout))
        .route("/wrkr/auth/saml/metadata", get(handler::saml_metadata))
        .route("/wrkr/auth/saml/acs", post(handler::saml_acs))
        .layer(middleware::from_fn_with_state(state.clone(), auth_rate_limit));

    let guarded_routes = Router::<Arc<AppState>>::new()
        .route("/wrkr/hitl/review", post(handler::hitl_review))
        .route("/wrkr/tms/sync", post(handler::tms_sync))
        .route("/wrkr/tms/execution", post(handler::tms_execution))
        .route("/wrkr/tms/cycle", post(handler::tms_cycle))
        .layer(middleware::from_fn(require_auth))
        .layer(middleware::from_fn_with_state(state.clone(), expensive_rate_limit));

    // Mutation endpoints that require auth when accessed remotely
    let mutation_routes = Router::<Arc<AppState>>::new()
        .route("/wrkr/reindex", post(handler::reindex))
        .route("/wrkr/session", post(handler::session))
        .route("/wrkr/config", put(handler::update_config))
        .route("/wrkr/blast-radius", post(handler::blast_radius))
        .route("/wrkr/sync", post(handler::sync_results))
        .route("/wrkr/projects/register", post(handler::register_project))
        .route("/wrkr/projects/switch", post(handler::switch_project))
        .route("/wrkr/projects/{id}", delete(handler::remove_project))
        .route("/wrkr/project/base-branch", put(handler::set_base_branch))
        .route("/wrkr/test-impact/generate", post(handler::test_impact_generate))
        .route("/wrkr/test/run", post(handler::test_run))
        .route("/wrkr/ci/run", post(handler::ci_run))
        .route("/wrkr/ci/ingest", post(handler::ci_ingest))
        .route("/wrkr/unified-gate", post(handler::unified_gate))
        .route("/wrkr/proof-engine", post(handler::proof_engine))
        .route("/wrkr/staging/approve", post(handler::staging_approve))
        .route("/wrkr/staging/commit", post(handler::staging_commit))
        .route("/wrkr/staging/create-pr", post(handler::staging_create_pr))
        .route("/wrkr/notifications/send", post(handler::notification_send))
        .route("/wrkr/notifications/test", post(handler::notification_test))
        .route("/wrkr/notifications/config", put(handler::notification_config))
        .route("/wrkr/github-issues/create", post(handler::github_issues_create))
        .route("/wrkr/license/activate", post(handler::license_activate))
        .route("/wrkr/license/deactivate", post(handler::license_deactivate))
        .layer(middleware::from_fn_with_state(state.clone(), auth_or_localhost));

    // Pro tier: proof engine, fuzzing, test gen, autonomous, memory
    let pro_routes = Router::<Arc<AppState>>::new()
        .route("/wrkr/test-intelligence", post(handler::test_intelligence))
        .route("/wrkr/feedback-loop", post(handler::feedback_loop))
        .route("/wrkr/feedback", post(handler::process_feedback))
        .route("/wrkr/accuracy", get(handler::accuracy_overview))
        .route("/wrkr/accuracy/mutation-strategy", post(handler::mutation_strategy))
        .route("/wrkr/coverage-feedback", post(handler::coverage_feedback))
        .route("/wrkr/trend-gate", post(handler::trend_gate))
        .route("/wrkr/autonomous", post(handler::autonomous_run))
        .route("/wrkr/e2e", post(handler::e2e_run))
        .route("/wrkr/fuzz", post(handler::fuzz))
        .route("/wrkr/vuln-paths", post(handler::vuln_paths))
        .route("/wrkr/generate-tests", post(handler::generate_tests))
        .route("/wrkr/api-tests", post(handler::api_tests))
        .route("/wrkr/ui-tests", post(handler::ui_tests))
        .route("/wrkr/benchmark", post(handler::benchmark))
        .route("/wrkr/branch-tests", post(handler::branch_tests))
        .route("/wrkr/remember", post(handler::remember))
        .route("/wrkr/recall", post(handler::recall))
        .route("/wrkr/forget", post(handler::forget))
        .route("/wrkr/session-summary", post(handler::session_summary_endpoint))
        .route("/wrkr/context-compressed", post(handler::context_compressed))
        .route("/wrkr/context/trajectory", get(handler::context_trajectory))
        .route("/wrkr/what-changed", post(handler::what_changed))
        .route("/wrkr/terminal-interpret", post(handler::terminal_interpret))
        .route("/wrkr/token-stats", get(handler::token_stats_endpoint))
        .route("/wrkr/fix/generate", post(handler::generate_fix_endpoint))
        .route("/wrkr/dep-update", post(handler::dep_update))
        .route("/wrkr/mutation-test", post(handler::mutation_test))
        .route("/wrkr/contracts/verify", post(handler::contracts_verify))
        .route("/wrkr/contracts/tests", post(handler::contracts_tests))
        .route("/wrkr/contracts/diff", post(handler::contracts_diff))
        .route("/wrkr/requirements/matrix", post(handler::requirements_matrix))
        .route("/wrkr/requirements/analysis", get(handler::requirements_analysis))
        .route("/wrkr/requirements/events", get(handler::requirements_events))
        .route("/wrkr/jira/ticket/{key}", get(handler::jira_ticket))
        .route("/wrkr/jira/validate", post(handler::jira_validate))
        .route("/wrkr/pr-review", post(handler::pr_review))
        .route("/wrkr/pentest", post(handler::run_pentest))
        .route("/wrkr/context/prewarm", post(handler::context_prewarm))
        .route("/wrkr/conversation/compress", post(handler::conversation_compress))
        .route("/wrkr/pentest/verify", post(handler::pentest_verify))
        .route("/wrkr/generate", post(handler::test_engine_generate))
        .route("/wrkr/edge-cases", post(handler::edge_cases))
        .route("/wrkr/semantic-diff", post(handler::semantic_diff))
        .route("/wrkr/assertion-quality", post(handler::assertion_quality))
        .route("/wrkr/integration-tests", post(handler::integration_tests))
        .route("/wrkr/confluence/fetch", post(handler::confluence_fetch))
        .route("/wrkr/confluence/specs", get(handler::confluence_specs))
        .route("/wrkr/flow-trace", post(handler::flow_trace))
        .route("/wrkr/external-deps", post(handler::external_deps))
        .route("/wrkr/explore", post(handler::explore_site))
        .route("/wrkr/org/catalog", get(handler::org_catalog))
        .route("/wrkr/org/dep-graph", get(handler::org_dep_graph))
        .route("/wrkr/org/impact", post(handler::org_impact))
        .route("/wrkr/org/scan", post(handler::org_scan))
        .route("/wrkr/policy/exception", post(handler::policy_exception))
        .route("/wrkr/webhook/push", post(handler::webhook_push))
        .route("/wrkr/visual/asset", get(handler::visual_asset))
        .route("/wrkr/visual/baselines", get(handler::visual_baselines_list).delete(handler::visual_baseline_delete))
        .route("/wrkr/visual/regression", post(handler::visual_regression))
        .route("/wrkr/visual/baseline", post(handler::visual_update_baseline))
        .route("/wrkr/visual/figma-compare", post(handler::figma_compare))
        .route("/wrkr/visual/figma-match", post(handler::figma_confirm_match))
        .route("/wrkr/visual/figma-reject", post(handler::figma_reject_match))
        .route("/wrkr/visual/matches", get(handler::figma_matches))
        .route("/wrkr/visual/plan", get(handler::visual_plan_get).put(handler::visual_plan_put))
        .route("/wrkr/visual/plan/scan", post(handler::visual_plan_scan))
        .route("/wrkr/visual/runs", get(handler::visual_runs_get))
        .route("/wrkr/visual/run", post(handler::visual_run_post))
        .route("/wrkr/visual/reports", get(handler::visual_reports_list))
        .route("/wrkr/visual/report/{id}", get(handler::visual_report_get))
        .route("/wrkr/visual/schedule", get(handler::visual_schedule_get).put(handler::visual_schedule_put))
        .route("/wrkr/figma/file/{key}/tree", get(handler::figma_file_tree))
        .route("/wrkr/design/mappings", get(handler::design_mappings_list).post(handler::design_mappings_upsert))
        .route("/wrkr/design/mappings/{id}", get(handler::design_mapping_get).delete(handler::design_mapping_delete))
        .route("/wrkr/design/compare/{id}", get(handler::design_compare_get).post(handler::design_compare_run))
        .route("/wrkr/design/record/replay/{id}", post(handler::design_record_replay))
        .route("/wrkr/design/baseline/capture", post(handler::design_baseline_capture))
        .route("/wrkr/figma/file/{key}/images", get(handler::figma_images))
        .route("/wrkr/spellcheck", post(handler::spellcheck))
        .route("/wrkr/i18n", get(handler::i18n_scan))
        .route("/wrkr/loadtest", post(handler::load_test))
        .route("/wrkr/diff-target", post(handler::diff_target))
        .route("/wrkr/change-impact", get(handler::change_impact))
        .route("/wrkr/snapshot-base", post(handler::snapshot_base))
        .route("/wrkr/test-priority", post(handler::test_prioritization))
        .route("/wrkr/docgen", post(handler::docgen))
        .route("/wrkr/jenkins/pipeline", get(handler::jenkins_pipeline))
        .route("/wrkr/jenkins/build", post(handler::jenkins_build))
        .route("/wrkr/jenkins/status", post(handler::jenkins_status))
        .route("/wrkr/team", get(handler::team_list))
        .route("/wrkr/team/add", post(handler::team_add))
        .route("/wrkr/team/remove", post(handler::team_remove))
        .route("/wrkr/audit", post(handler::audit_log_query))
        .route("/wrkr/audit/verify", get(handler::audit_verify))
        .route("/wrkr/audit/export", post(handler::audit_export))
        .route("/wrkr/alerts/config", get(handler::alerts_config))
        .route("/wrkr/alerts/evaluate", post(handler::alerts_evaluate))
        .route("/wrkr/schedule", get(handler::schedule_config))
        .route("/wrkr/schedule/update", post(handler::schedule_update))
        .route("/wrkr/schedule/custom", post(handler::schedule_custom_job).delete(handler::schedule_remove_job))
        .route("/wrkr/functional", post(handler::functional_analysis))
        .route("/wrkr/onboarding", get(handler::onboarding_status))
        .route("/wrkr/qa/run", post(handler::qa_run))
        .route("/wrkr/qa/findings", get(handler::qa_findings))
        .route("/wrkr/qa/history", get(handler::qa_history))
        .route("/wrkr/shadow/start", post(handler::shadow_start))
        .route("/wrkr/shadow/capture", post(handler::shadow_capture))
        .route("/wrkr/shadow/stop", post(handler::shadow_stop))
        .route("/wrkr/shadow/walks", get(handler::shadow_walks))
        .route("/wrkr/shadow/replay", post(handler::shadow_replay))
        .route("/wrkr/shadow/attach", post(handler::shadow_attach))
        .layer(middleware::from_fn_with_state(state.clone(), require_pro_tier));

    // Periodic save: persist all project data every 60 seconds
    let periodic_state = state.clone();

    let bind_addr = std::env::var("WRKR_BIND_ADDR").unwrap_or_else(|_| "127.0.0.1".into());
    let cors = build_cors_layer(&bind_addr);

    let app = Router::new()
        .merge(free_routes)
        .merge(mutation_routes)
        .merge(auth_routes)
        .merge(guarded_routes)
        .merge(pro_routes)
        .route("/v1/wrkr/openapi.json", get(handler::openapi_spec))
        .layer(middleware::from_fn(api_version_header))
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .layer(DefaultBodyLimit::max(10 * 1024 * 1024))
        .with_state(state.clone());
    tokio::spawn(async move {
        let interval = std::time::Duration::from_secs(60);
        loop {
            tokio::time::sleep(interval).await;
            periodic_state.save_all();
            periodic_state.expensive_ops_count.store(0, std::sync::atomic::Ordering::Relaxed);
            periodic_state.auth_ops_count.store(0, std::sync::atomic::Ordering::Relaxed);
        }
    });

    // Initialize base graph for diff-based impact analysis
    state.init_base_graph();

    let listener = TcpListener::bind(format!("{}:{}", bind_addr, port)).await?;
    let actual_port = listener.local_addr()?.port();
    state.bound_port.store(actual_port as u64, std::sync::atomic::Ordering::Relaxed);
    info!(port = actual_port, bind = %bind_addr, "wrkr proxy listening");

    // Start the periodic quality scheduler (security scans, visual regression, etc.)
    let project_root = state.project_root();
    let _scheduler_handle = wrkr_proof::start_scheduler(
        project_root,
        |name, _job_type| {
            tracing::info!(job = %name, "scheduled quality job executed");
            Ok(format!("completed: {}", name))
        },
    );

    let make_svc = app.into_make_service_with_connect_info::<std::net::SocketAddr>();
    axum::serve(listener, make_svc)
        .with_graceful_shutdown(async move {
            shutdown_signal().await;
            info!("saving all project data before shutdown...");
            state.save_all();
        })
        .await?;
    Ok(())
}

/// Adds API version headers to all responses.
/// Paths starting with /v1/ get `X-Wrkr-API-Version: v1`.
/// Legacy /wrkr/* paths get `X-Wrkr-Deprecated: true` plus `X-Wrkr-API-Version: v1`.
async fn api_version_header(
    request: axum::http::Request<Body>,
    next: middleware::Next,
) -> axum::response::Response {
    let path = request.uri().path().to_string();
    let mut response = next.run(request).await;

    response.headers_mut().insert(
        "X-Wrkr-API-Version",
        "v1".parse().unwrap(),
    );

    if path.starts_with("/wrkr/") && !path.starts_with("/v1/") {
        response.headers_mut().insert(
            "X-Wrkr-Deprecated",
            "true; use /v1/wrkr/* instead".parse().unwrap(),
        );
    }

    response
}

fn build_cors_layer(bind_addr: &str) -> CorsLayer {
    let exposed = bind_addr == "0.0.0.0" || bind_addr == "::";

    let origins = if let Ok(env_origins) = std::env::var("WRKR_CORS_ORIGINS") {
        let parsed: Vec<HeaderValue> = env_origins
            .split(',')
            .filter_map(|s| s.trim().parse::<HeaderValue>().ok())
            .collect();
        AllowOrigin::list(parsed)
    } else if exposed {
        AllowOrigin::list([
            "https://app.thewrkr.com".parse::<HeaderValue>().unwrap(),
        ])
    } else {
        AllowOrigin::any()
    };

    CorsLayer::new()
        .allow_origin(origins)
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::POST,
            axum::http::Method::PUT,
            axum::http::Method::DELETE,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers(tower_http::cors::Any)
}

async fn shutdown_signal() {
    if let Err(e) = tokio::signal::ctrl_c().await {
        tracing::error!(err = %e, "failed to install CTRL+C handler");
        return;
    }
    info!("shutting down gracefully...");
}

/// Build the router for testing (without binding to a port).
#[cfg(test)]
pub fn build_test_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/v1/chat/completions", post(handler::chat))
        .route("/v1/models", get(handler::models))
        .route("/wrkr/status", get(handler::status))
        .route("/wrkr/metrics", get(handler::metrics))
        .route("/wrkr/context", post(handler::context))
        .route("/wrkr/reindex", post(handler::reindex))
        .route("/wrkr/issues", get(handler::issues))
        .route("/wrkr/triage", get(handler::issue_triage))
        .route("/wrkr/proof-summary", get(handler::proof_summary))
        .route("/wrkr/safety-score", get(handler::safety_score))
        .route("/wrkr/coverage-status", get(handler::coverage_status))
        .route("/wrkr/api/overview", get(handler::api_overview))
        .route("/wrkr/api/timeline", get(handler::api_timeline))
        .route("/wrkr/api/functions", get(handler::api_functions))
        .route("/wrkr/api/vulnerabilities", get(handler::api_vulnerabilities))
        .route("/wrkr/api/ai-safety", get(handler::api_ai_safety))
        .route("/wrkr/scan-vulns", post(handler::scan_vulns))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::http::Request;
    use wrkr_core::graph::Graph;
    use http_body_util::BodyExt;
    use std::path::PathBuf;
    use tower::ServiceExt;

    fn make_test_state() -> Arc<AppState> {
        let graph = Arc::new(Graph::new(64));
        Arc::new(AppState::new(
            graph,
            None,
            None,
            None,
            PathBuf::from("/tmp/test-project"),
            "https://api.openai.com".to_string(),
            None,
        ))
    }

    #[tokio::test]
    async fn status_endpoint_returns_ok() {
        let state = make_test_state();
        let app = build_test_router(state);

        let response = app
            .oneshot(Request::builder().uri("/wrkr/status").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), 200);
    }

    async fn assert_json_response(app: Router, uri: &str) -> serde_json::Value {
        let response = app
            .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), 200, "{} should return 200", uri);

        let body = response.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body)
            .unwrap_or_else(|e| panic!("{} should return valid JSON: {} (body: {:?})",
                uri, e, String::from_utf8_lossy(&body)));
        json
    }

    #[tokio::test]
    async fn metrics_endpoint_returns_prometheus() {
        let state = make_test_state();
        let app = build_test_router(state);

        let response = app
            .oneshot(Request::builder().uri("/wrkr/metrics").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), 200);
        let body = response.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("# HELP"), "metrics should be Prometheus text format");
        assert!(text.contains("wrkr_symbols_indexed"),
            "metrics should include wrkr_symbols_indexed gauge");
    }

    #[tokio::test]
    async fn issues_endpoint_returns_json() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/issues").await;
        assert!(json.is_object() || json.is_array(),
            "/wrkr/issues should return a JSON object or array");
    }

    #[tokio::test]
    async fn proof_summary_endpoint() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/proof-summary").await;
        assert!(json.is_object(), "/wrkr/proof-summary should return a JSON object");
    }

    #[tokio::test]
    async fn safety_score_endpoint() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/safety-score").await;
        assert!(json.is_object(), "/wrkr/safety-score should return a JSON object");
    }

    #[tokio::test]
    async fn coverage_status_endpoint() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/coverage-status").await;
        assert!(json.is_object(), "/wrkr/coverage-status should return a JSON object");
    }

    #[tokio::test]
    async fn dashboard_api_overview() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/api/overview").await;
        assert!(json.is_object(), "/wrkr/api/overview should return a JSON object");
        // Overview typically has summary keys (symbols, functions, etc.)
        let keys: Vec<_> = json.as_object().unwrap().keys().collect();
        assert!(!keys.is_empty(), "overview should have at least one key");
    }

    #[tokio::test]
    async fn dashboard_api_timeline() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/api/timeline").await;
        assert!(json.is_object() || json.is_array(),
            "/wrkr/api/timeline should return a JSON object or array");
    }

    #[tokio::test]
    async fn dashboard_api_functions() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/api/functions").await;
        assert!(json.is_object() || json.is_array(),
            "/wrkr/api/functions should return a JSON object or array");
    }

    #[tokio::test]
    async fn dashboard_api_ai_safety() {
        let state = make_test_state();
        let app = build_test_router(state);
        let json = assert_json_response(app, "/wrkr/api/ai-safety").await;
        assert!(json.is_object(), "/wrkr/api/ai-safety should return a JSON object");
    }

    #[tokio::test]
    async fn nonexistent_route_returns_404() {
        let state = make_test_state();
        let app = build_test_router(state);

        let response = app
            .oneshot(Request::builder().uri("/nonexistent").body(Body::empty()).unwrap())
            .await
            .unwrap();

        assert_eq!(response.status(), 404);
    }

    #[tokio::test]
    async fn reindex_rejects_path_traversal() {
        for malicious in ["/etc/passwd", "../../etc/passwd"] {
            let state = make_test_state();
            let app = build_test_router(state);
            let body = serde_json::json!({ "files": [malicious] });
            let response = app
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/wrkr/reindex")
                        .header("content-type", "application/json")
                        .body(Body::from(serde_json::to_string(&body).unwrap()))
                        .unwrap(),
                )
                .await
                .unwrap();

            assert_eq!(response.status(), 200, "reindex should return 200 for rejected paths");
            let body = response.into_body().collect().await.unwrap().to_bytes();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["reindexed"], 0, "{} should be rejected", malicious);
        }
    }
}
