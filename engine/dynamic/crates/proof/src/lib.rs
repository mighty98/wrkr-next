pub mod a11y;
pub mod animation_compare;
pub mod contract;
pub mod contract_infer;
pub mod contract_store;
pub mod contract_diff;
pub mod contract_pipeline;
pub mod contract_testgen;
pub mod contract_verify;
pub mod contract_propagate;
pub mod autofix;
pub mod fix_engine;
pub mod smt;
pub mod constraint_solver;
pub mod resource;
pub mod concurrency;
pub mod temporal;
pub mod cross_service;
pub mod test_coherence;
pub mod schema_config;
pub mod scenario;
pub mod dep_surface;
pub mod complexity;
pub mod dead_code;
pub mod design_compare;
pub mod design_mapping;
pub mod error_handling;
pub mod duplication;
pub mod type_safety;
pub mod security_posture;
pub mod perf_antipatterns;
pub mod quality_gate;
pub mod llm_provider;
pub mod jira;
pub mod sarif;
pub mod asan;
pub mod benchmark;
pub mod browser;
pub mod cfg;
pub mod dataflow;
pub mod infer;
pub mod interprocedural;
pub mod memory;
pub mod notifications;
pub mod style_fingerprint;
pub mod cochange;
pub mod behavioral;
pub mod predictive;
pub mod docker_sandbox;
pub mod drift;
pub mod cross_project;
pub mod output_grading;
pub mod team_intel;
pub mod conversation_compress;
pub mod self_healing;
pub mod rules;
pub mod scenario_generators;
pub mod apitestgen;
pub mod corpus;
pub mod coverage;
pub mod coverage_feedback;
pub mod cwe;
pub mod fuzz_mutations;
pub mod fuzzer;
pub mod dep_update;
pub mod issue_triage;
pub mod github_issues;
pub mod harness;
pub mod intercept;
pub mod interpreter;
pub mod invariants;
pub mod safety_score;
pub mod sandbox;
pub mod scheduler;
pub mod secrets;
pub mod seeds;
pub mod ssa;
pub mod status;
pub mod step_recorder;
pub mod store;
pub mod testgen;
pub mod testplan;
pub mod tracer;
pub mod types;
pub mod uitestgen;
pub mod verify;
pub mod wasm_sandbox;
pub mod sbom;
pub mod pr_review;
pub mod secrets_fs;
pub mod payload_gen;
pub mod exploit_verify;
pub mod pentest;
pub mod dast;
pub mod signature_parser;
pub mod test_impact;
pub mod test_orchestrator;
pub mod test_quality;
pub mod llm_testgen;
pub mod llm_bridge;
pub mod llm_fix;
pub mod hitl;
pub mod test_management;
pub mod traits;
pub mod temporal_store;
pub mod accuracy_engine;
pub mod tiered_compute;
pub mod unified_gate;
pub mod requirement_trace;
pub mod feedback_loop;
pub mod test_runner;
pub mod e2e_orchestrator;
pub mod autonomous;
pub mod confluence;
pub mod edge_case_engine;
pub mod semantic_diff;
pub mod assertion_quality;
pub mod integration_testgen;
pub mod test_engine;
pub mod flow_trace;
pub mod external_deps;
pub mod figma_config;
pub mod org_graph;
pub mod org_scanner;
pub mod policy;
pub mod site_explorer;
pub mod visual;
pub mod visual_discovery;
pub mod visual_report;
pub mod visual_scheduler;
pub mod visual_storage;
pub mod qa_engine;
pub mod spellcheck;
pub mod i18n;
pub mod loadtest;
pub mod cron;
pub mod incremental;
pub mod diff_target;
pub mod test_priority;
pub mod docgen;
pub mod jenkins;
pub mod rbac;
pub mod alerting;
pub mod functional;
pub mod conductor;
pub mod bug_classifier;
pub mod trace_analyzer;
pub mod behavioral_contracts;
pub mod learning_feedback;
pub mod adaptive_weights;
pub mod pattern_learner;
pub mod confidence_model;
pub mod trend_engine;
pub mod learning_orchestrator;
pub mod confidence_score;
pub mod requirement_watcher;
pub mod llm_requirement_analyzer;
pub mod mutation_testgen;
pub mod mutation_runner;
pub mod llm_code_review;
pub mod event_bus;
pub mod exec_informed;
pub mod execution;
pub mod cloud_browser;
pub mod tiered_storage;
pub mod product_guide;
pub mod ci_agent;
pub mod element_fingerprint;
pub mod input_vault;
pub mod shadow_walk;
pub mod replay_engine;
pub mod behavior;
pub mod proof_engine;
pub mod semantic_mutation;
pub mod cochange_completeness;
pub mod cross_boundary;

/// Overlay script injected into proxied pages for design mapping/recording.
pub const OVERLAY_JS: &str = include_str!("overlay.js");

/// Shadow walk capture script injected via CDP for action recording
/// and hybrid auto-capture (MutationObserver + navigation + modal detection).
pub const SHADOW_CAPTURE_JS: &str = include_str!("shadow_capture.js");

pub use corpus::Corpus;
pub use coverage::{
    CoverageReport, CoverageTools, available_tools, is_coverage_available,
    collect_real_coverage_for_surface,
};
pub use cwe::CweOracle;
pub use fuzzer::{FuzzConfig, FuzzResult};
pub use harness::ProjectContext;
pub use intercept::{annotate_response, extract_code_blocks, schedule_llm_blocks, ExtractedBlock};
pub use interpreter::{compile_scenarios, CompileConfig};
pub use invariants::{mine_invariants, Trace, TraceOutput};
pub use scheduler::{FuzzPriority, FuzzTask, ProofScheduler};
pub use status::{ProofState, ProofStatus};
pub use step_recorder::{
    event_to_step, optimize_steps, stable_selector, validate_steps, steps_to_playwright,
    BoundingBoxInfo, ElementInfo, RecordingSession, RecordedStep, StepAction, StepsStatus,
};
pub use store::{Invariant, LearnedContract, Proof, ProofKind, ProofStore, ProofSummary};
pub use safety_score::{calculate_safety_score, RiskLevel, SafetyScore};
pub use testgen::{
    generate_all_tests, generate_tests, generate_tests_for_coverage,
    enumerate_branches, Branch, BranchKind, CoverageLoopContext, GeneratedTest, TestGenConfig,
    TestGenContext,
};
pub use verify::{verify_generated_tests, verify_in_project, TestVerification};
pub use tracer::{
    analyze_taint, trace_vuln_paths, trace_vuln_paths_legacy, ChainLink, Confidence,
    FunctionSummary, LocalTaintResult, SourceKind, TaintPath, TaintRole, TaintSink, TaintSource,
    TaintState, VulnPath,
};
pub use a11y::{
    check_accessibility, check_rendered_accessibility, simulate_keyboard_journey,
    A11yIssue, A11yRule, A11ySeverity, UserJourneyResult, FocusableElement,
    FocusTrapIssue, UnreachableElement,
};
pub use apitestgen::{
    extract_routes, generate_api_tests, generate_api_tests_with_options, ApiParam, ApiRoute,
    HttpMethod, ParamLocation,
};
pub use uitestgen::{
    extract_components, generate_ui_tests, generate_ui_tests_from_rendered,
    generate_ui_tests_from_rendered_with_a11y,
    generate_ui_tests_from_site, generate_ui_tests_from_site_with_a11y,
    route_from_component_name,
    ComponentProp, FormInfo, InteractiveElement, UiComponent,
};
pub use testplan::{
    Assertion, EachProperty, Emitter, EmitterTarget, PlanBuilder, Selector, TestPlan,
    TestScenario, TestStep, TestSuite, WaitCondition,
    PlaywrightEmitter, CypressEmitter, PuppeteerEmitter, JsonEmitter,
    emit,
};
pub use scenario_generators::{
    generate_accessibility_scenarios, generate_config_scenarios, generate_design_fidelity_scenarios,
    generate_property_scenarios, generate_regression_scenarios, generate_smoke_scenarios,
    generate_visual_scenarios,
};
pub use scenario::{
    BrowserAction, Expectation, HttpExpectation, ScenarioMeta, ScenarioStep, ScenarioValue,
    SetupStep, TargetInfo, TeardownStep, TestScenario as ScenarioIr, TestType as ScenarioTestType,
};
pub use benchmark::{run_benchmark, run_benchmark_with_config, benchmark_cases, BenchmarkCase, BenchmarkConfig, BenchmarkResult};
pub use contract::{
    AnnotatedContract, AnnotatedEffect, AnnotatedPostcondition, AnnotatedPrecondition,
    ContractConfidence, Contract, ContractSource, ContractStatus, ContractSummary, Effect,
    Postcondition, Precondition, StatusCondition, TrustBoundary,
};
pub use contract_infer::{
    infer_from_cfg, infer_postconditions_from_cfg, infer_from_taint, infer_from_traces,
    infer_effects_from_callees, infer_auth_requirement, infer_guard_clauses,
    infer_return_type_postconditions, infer_assertion_preconditions,
    merge_contract, InferenceSources,
};
pub use contract_store::ContractStore;
pub use contract_diff::{diff_contracts, BreakKind, BreakSeverity, ContractBreak};
pub use contract_pipeline::{run_contract_pipeline, run_contract_pipeline_with_progress, run_contract_pipeline_with_progress_and_heartbeat, reinfer_symbol, sync_contract_issues, sync_layer_issues, surface_breaking_changes, PipelineResult};
pub use contract_testgen::{generate_contract_tests, generate_contract_tests_with_context, ContractTestContext};
pub use contract_verify::{
    verify_contract, check_caller_preconditions, check_caller_postconditions, check_loop_invariants,
    CallSiteViolation, ClauseResult, ContractVerification, ViolationKind,
};
pub use contract_propagate::{propagate_contracts, propagate_contracts_deep, PropagationResult};
pub use autofix::{generate_fixes, ContractFix, FixStrategy, Patch};
pub use fix_engine::{generate_fix, generate_fixes_for_issues};
pub use llm_fix::{generate_llm_fix, generate_fix_with_llm_fallback};
pub use smt::{verify_contract_smt, verify_batch_smt, SmtResult, SmtValue};
pub use resource::{analyze_resources, resource_issue_to_issue, ResourceIssue, ResourceIssueKind};
pub use concurrency::{analyze_concurrency, concurrency_issue_to_issue, ConcurrencyIssue, ConcurrencyIssueKind};
pub use temporal::{analyze_temporal, infer_protocols, temporal_issue_to_issue, TemporalIssue, TemporalIssueKind, TemporalProperty, Protocol};
pub use cross_service::{analyze_cross_service, extract_client_calls, match_routes_to_calls, cross_service_issue_to_issue, CrossServiceIssue, CrossServiceIssueKind, HttpClientCall, ServiceConnection, parse_docker_compose, parse_k8s_manifest, extract_response_fields_deep};
pub use test_coherence::{analyze_test_coherence, test_coherence_issue_to_issue, TestCoherenceIssue, TestCoherenceIssueKind};
pub use schema_config::{analyze_schema_config, extract_env_reads, parse_env_file, schema_config_issue_to_issue, SchemaConfigIssue, SchemaConfigIssueKind};
pub use dep_surface::{analyze_dep_surface, extract_imports, dep_surface_issue_to_issue, DepSurfaceIssue, DepSurfaceIssueKind};
pub use secrets::{detect_secrets, SecretFinding, SecretKind, SecretConfidence};
pub use complexity::{analyze_complexity, analyze_complexity_with_thresholds, complexity_issue_to_issue, ComplexityMetrics, ComplexityIssue, ComplexityIssueKind, ComplexityThresholds};
pub use dead_code::{analyze_dead_code, dead_code_issue_to_issue, DeadCodeIssue, DeadCodeIssueKind};
pub use error_handling::{analyze_error_handling, error_handling_issue_to_issue, ErrorHandlingIssue, ErrorHandlingIssueKind};
pub use duplication::{analyze_duplication, analyze_duplication_with_threshold, duplication_issue_to_issue, DuplicationIssue};
pub use type_safety::{analyze_type_safety, type_safety_issue_to_issue, TypeSafetyIssue, TypeSafetyIssueKind};
pub use security_posture::{analyze_security_posture, security_posture_issue_to_issue, SecurityPostureIssue, SecurityPostureIssueKind};
pub use perf_antipatterns::{analyze_perf_antipatterns, perf_issue_to_issue, PerfIssue, PerfIssueKind};
pub use coverage_feedback::{
    CoverageFeedbackConfig, CoverageFeedbackResult, FeedbackIteration, GapKind as CoverageGapKind,
    GapTarget, identify_gaps, should_continue,
};
pub use quality_gate::{
    evaluate_quality_gate, evaluate_trend_gate, QualityGateResult, Grade, GateThresholds, GateSummary,
    CategoryScore, TrendGateConfig, TrendGateResult, TrendCheck,
};
pub use llm_provider::{LlmConfig, LlmProvider, LlmMessage, LlmResponse, LlmUsage, parse_response, wrkr_system_prompt};
pub use jira::{JiraConfig, JiraTicket, TicketType, TicketRequirements, TestScenario as JiraTestScenario, ScenarioPriority, TicketValidation, ValidationStatus, MatchedRequirement, BlastRadius, fetch_jira_ticket, parse_ticket, extract_requirements, validate_ticket_against_code, generate_ticket_tests, compute_blast_radius};
pub use asan::{run_asan, is_asan_available, AsanConfig, AsanResult, AsanFinding, AsanViolation, StackFrame as AsanStackFrame};
pub use interprocedural::{
    InterProcEngine, FnSummary, CallContext, CallSite, ApplyResult,
};
pub use ssa::{build_ssa, SsaCfg, SsaBlock, SsaInst, SsaVar, PhiNode};
pub use dataflow::{
    analyze_function, analyze_function_with_config, analyze_interproc, benchmark_taint_config,
    build_taint_config_from_context, default_web_config, merge_taint_configs, minimal_base_config,
    TaintConfig, TaintFact, TaintFlow,
    TaintFlowPoint, TaintLabel, TaintKind, SourcePattern, SinkPattern,
    SanitizerPattern, PropagatorPattern, MatchRule,
};
pub use rules::{load_rules, load_taint_config, load_taint_config_with_base, merge_rules, check_pattern_rules, RuleFile, RuleSanitizer, RuleSink, RuleSource, PatternRule, PatternClause};
pub use infer::{
    build_adaptive_config, infer_from_source, infer_from_graph, merge_inferred,
    load_models, save_models, LearnedEntry, LearnedModels, Role,
    Confidence as InferConfidence,
};
pub use memory::{
    load_repo_memory, save_repo_memory, load_user_memory, save_user_memory,
    load_org_memory, save_org_memory, aggregate_to_user, aggregate_to_org,
    load_conversation_memory, save_conversation_memory,
    RepoMemory, UserMemory, OrgMemory, Suppression, SuppressionScope,
    FindingAction, Action, Observation, FalsePositivePattern,
    ProjectStats, UserPreferences, SharedModelEntry,
    ConversationMemory, ConversationEvent, EventKind,
};
pub use style_fingerprint::{fingerprint as style_fingerprint, store_fingerprint, StyleFingerprint};
pub use cochange::{CochangeMatrix, cochange_from_delta};
pub use behavioral::{BehavioralLearner, InteractionSignal, SignalKind};
pub use predictive::{PredictiveContext, predict_context};
pub use drift::{detect_drift, DriftReport, DriftKind};
pub use cross_project::{CrossProjectTransfer, transfer_patterns};
pub use output_grading::{grade_output, GradeResult, GradeAction};
pub use team_intel::{TeamProfile, update_team_profile};
pub use conversation_compress::{compress_conversation, CompressedIntent};
pub use self_healing::{heal_response, HealResult};
pub use sbom::{generate_sbom, classify_license_risk, extract_cargo_licenses, extract_npm_licenses, Sbom, SbomComponent, DepInput, LicenseRisk};
pub use pr_review::{
    parse_diff, issues_on_diff, build_comments, build_summary, post_review,
    enforce_quality_gate,
    PrReviewConfig, PrProvider, PrReviewComment, PrReviewResult, DiffHunk,
};
pub use dep_update::{apply_update, generate_manifest_patch, DepUpdate, UpdateResult};
pub use figma_config::{load_figma_config, FigmaConfig as FigmaProjectConfig, ViewportConfig as FigmaViewportConfig};
pub use issue_triage::{triage_issues, TriagedIssue, TriageAction};
pub use github_issues::{
    create_issue, create_from_findings, list_wrkr_issues,
    create_pull_request, get_commit_checks,
    GitHubIssuesConfig, IssuePayload, CreatedIssue, IssueResult,
    PrCreateResult,
};
pub use notifications::{
    send, broadcast,
    NotificationConfig, NotificationProvider, NotificationEvent,
    NotificationPayload, NotificationResult,
};
pub use secrets_fs::scan_filesystem_secrets;
pub use exploit_verify::{
    verify_finding, verify_findings, VerificationResult, VerificationMethod, ExploitProof,
};
pub use pentest::{
    run_pentest, finding_to_issue, PentestConfig, PentestResult, PentestFinding,
    FindingSeverity, AgentKind, AgentReport, AgentStatus, ReconData,
    DiscoveredRoute, DataSink,
    ExploitEvidence, AttackStep, RemediationPatch, AuthConfig, AuthMethod, ScopeConfig,
};
pub use dast::{run_dast, DastConfig, DastResult};
pub use confluence::{
    ConfluenceConfig, ConfluencePage, ExtractedSpec, SpecType, SpecRequirement,
    RequirementCategory, DataModel, DataField, ApiContract, ConfluenceSearchResult,
    fetch_page, fetch_child_pages, search_pages, fetch_project_specs,
    extract_spec, spec_to_ticket_requirements,
};
pub use edge_case_engine::{
    analyze_edge_cases, EdgeCaseReport, EdgeCase, EdgeStrategy, EdgeSeverity,
    TestInput, InputValue, ExpectedOutcome, PathCoverageInfo,
};
pub use semantic_diff::{
    analyze as analyze_semantic_diff, test_actions_from_diff,
    SemanticDiff, SemanticChange, ChangeKind, ChangeImpact,
    TestDiffAction, DiffActionKind,
};
pub use assertion_quality::{
    analyze_test_quality, AssertionQualityReport, AssertionIssue, AssertionIssueKind,
    FlakyRisk, FlakyRiskLevel,
};
pub use integration_testgen::{
    generate_integration_tests, generate_contract_tests as generate_service_contract_tests,
    IntegrationTestConfig, DbType, ServiceDependency, MockResponse,
};
pub use test_engine::{
    generate as test_engine_generate, generate_for_diff as test_engine_generate_for_diff,
    TestEngineConfig, TestEngineResult, TestEngineSummary, GeneratedTestInfo, QualitySnapshot,
};
pub use external_deps::{
    detect_external_deps, detect_external_deps_with_catalog, generate_mocks,
    ExternalDep, ExternalCall, ServiceType,
};
pub use org_scanner::{
    scan_org, list_repos as list_org_repos, shallow_clone, collect_sources,
    finalize_cross_repo_edges,
    OrgScanConfig, OrgScanResult, DiscoveredRepo, GitProvider,
};
pub use org_graph::{
    discover_routes_for_project, build_catalog,
    ServiceCatalog, CatalogService, RouteOwnership,
    diff_routes as diff_api_routes,
    analyze_impact as analyze_cross_repo_impact,
    analyze_impact_with_graph as analyze_cross_repo_impact_with_graph,
    format_impact_report, link_cross_repo_edges,
    ImpactReport, RouteChange, RouteChangeKind,
    AffectedRepo, Impact as CrossRepoImpact, SuggestedAction,
    ImpactSummary as CrossRepoImpactSummary, CrossRepoLinkResult,
};
pub use policy::{
    load_policies, evaluate_policies,
    PolicyFile, Policy, PolicyEnforcement, PolicyEvalResult,
    PolicyViolation, PolicyException,
};

pub use flow_trace::{
    trace_flows, generate_e2e_flow_tests,
    TracedFlow, FormContext, FormField, ApiContext, ApiParamInfo,
    DbOperation, DbOpType, ValidationStep, SideEffect,
};
pub use qa_engine::{
    QaConfig, QaRunKind, QaRunResult, Environment, CiConfig, CiProvider,
    ThirdPartyConfig, MockMode, RegressionConfig,
    TicketTestResult, TicketTestStatus, ContractViolation, RegressionItem,
    TestRunRecord, ApiContract as QaApiContract, DiscoveredModel, ModelField, JenkinsBuildStatus,
    generate_test_fixtures, discover_models, validate_contracts,
    detect_regressions, evaluate_release_gate,
    post_test_report_to_jira, transition_jira_ticket, create_test_subtask,
    trigger_jenkins_build, get_jenkins_build_status,
};
pub use site_explorer::{
    explore_site, generate_tests_from_exploration, credential_request_for_hitl,
    ExplorationConfig, Credentials, SiteMap, DiscoveredPage, DiscoveredWorkflow,
    DiscoveryMethod, WorkflowStep, WorkflowAction,
};
pub use design_compare::{
    compare_figma_to_dom, compare_text as compare_design_text, compute_fidelity_score,
    load_comparison as load_design_comparison, save_comparison as save_design_comparison,
    DesignComparison, DesignIssue, IssueSeverity as DesignIssueSeverity, LayoutDeviation,
    LayoutIssueKind, PixelDiffSummary, StoredComparison, StyleDeviation, TextDeviation, TextMatchKind,
};
pub use design_mapping::{
    load_mappings as load_design_mappings, save_mappings as save_design_mappings,
    get_mapping as get_design_mapping, upsert_mapping as upsert_design_mapping,
    delete_mapping as delete_design_mapping, average_fidelity_score as design_average_fidelity_score,
    BrowserKind, ComparisonProfile, DesignMapping, DesignSource, ElementMatch,
    MatchMethod as DesignMatchMethod,
    Viewport as DesignViewport,
};
pub use visual::{
    pixel_diff, run_visual_regression, update_baseline,
    compare_design_to_code, fetch_figma_nodes, export_figma_node_png,
    load_matches as load_figma_matches, save_matches as save_figma_matches,
    confirm_match as confirm_figma_match, reject_match as reject_figma_match,
    PixelDiffResult, DiffConfig, DiffRegion,
    VisualBaseline, VisualRegressionResult, VisualStatus,
    FigmaConfig, FigmaNode, FigmaStyles, FigmaEffect,
    NodeMatch, MatchMethod, Deviation, DeviationSeverity,
    DesignComparisonResult, MatchWithDeviations,
};
pub use visual_discovery::{
    build_visual_test_plan, detect_states, detect_themes, scan_routes,
    load_plan as load_visual_plan, save_plan as save_visual_plan,
    merge_plan_customizations,
    DiscoveredElement, DiscoveredPage as VisualDiscoveredPage, DiscoveredState, DiscoveredTheme,
    StateKind, StateTrigger, ThemeDetectionMethod, ThemeTrigger,
    VisualTestPlan,
};
pub use visual_report::{
    build_report as build_visual_report, generate_html_report, generate_json_report,
    load_report as load_visual_report, load_report_html as load_visual_report_html,
    list_reports as list_visual_reports, save_report as save_visual_report,
    ComparisonReport, IssueReport, PageReport, ReportSummary, VisualReport,
};
pub use visual_scheduler::{
    append_run as append_visual_run, build_run_config as build_visual_run_config,
    cron_matches_now, load_run_history as load_visual_run_history,
    load_schedule_config as load_visual_schedule_config,
    save_run_history as save_visual_run_history,
    save_schedule_config as save_visual_schedule_config,
    RunStatus, RunTrigger, VisualRunConfig, VisualRunResult, VisualScheduleConfig,
};
pub use animation_compare::{
    CssTransition, FigmaPrototypeTransition, TransitionDeviation, TransitionDeviationKind,
    KeyframeCapturePoint, KeyframeComparison,
    parse_css_transitions, normalize_figma_transitions, compare_transitions,
    keyframe_capture_plan, compare_keyframes,
};
pub use visual_storage::{VisualStorage, StorageConfig, StorageProvider, StoredAsset, AssetKind};
pub use spellcheck::{check_file as spellcheck_file, SpellIssue, SpellSource, SpellReport, RankedSuggestion, CorrectionMethod};
pub use i18n::{scan_project as i18n_scan, I18nReport, HardcodedString, HardcodedContext, MissingTranslation, LocaleIssue, LocaleIssueType};
pub use loadtest::{run_load_test, save_baseline as save_perf_baseline, detect_regression as detect_perf_regression, LoadTestConfig, LoadTestResult, LatencyStats};
pub use cron::{ScheduleConfig, ScheduleState, JobType, JobResult, CustomJob, check_due_jobs, mark_executed, start_scheduler};
pub use diff_target::{analyze_diff, analyze_working_tree, generate_ci_filter, DiffImpact, ImpactedTest, ImpactReason};
pub use test_priority::{prioritize as prioritize_tests, TestPriorityConfig, PrioritizedTest, PriorityReason, TestHistory};
pub use docgen::{generate as generate_docs, DocConfig, GeneratedDocs, DocFile};
pub use jenkins::{
    generate_jenkinsfile, generate_wrkr_pipeline, trigger_build as trigger_jenkins,
    get_build_info, get_build_history, parse_build_log,
    JenkinsConfig, PipelineDef, BuildInfo, StageResult, StageStatus, TestSummary as JenkinsTestSummary, BuildHistory,
};
pub use rbac::{
    check_and_audit, TeamConfig, TeamMember, Role as TeamRole, Permission,
    AuditLog, AuditEntry, AuditAction, AuditOutcome,
};
pub use alerting::{
    evaluate_rules, AlertConfig, AlertRule, MetricType, Condition as AlertCondition, Severity as AlertSeverity,
    Alert, MetricStore, AlertState,
};
pub use functional::{
    analyze_function as analyze_functional,
    analyze_cross_function as analyze_functional_cross,
    generate_regression_test_for_issue,
};
pub use conductor::{
    conduct, save_run, load_history, latest_findings,
    detect_regressions as detect_qa_regressions,
    check_regressions as check_qa_regressions,
    QaRun, Trigger, RunMode, Scope, Iteration,
    Finding as QaFinding, FindingKind as QaFindingKind,
    FindingSeverity as QaFindingSeverity,
    Verdict, ConductorConfig, ConductorCtx,
    RegressionReport as QaRegressionReport,
    RegressionItem as QaRegressionItem,
    CoverageDelta,
};
pub use bug_classifier::{
    classify_failure, classify_run,
    FailureVerdict, Evidence, EvidenceKind,
    ClassificationResult, SuggestedAction as BugSuggestedAction,
};
pub use trace_analyzer::{
    TraceAnalyzer, TraceAnalyzerConfig, TraceSession,
    CapturedRequest, TraceFinding, TraceIssueKind,
    TraceSeverity, TraceEvidence,
};
pub use behavioral_contracts::{
    Invariant as BehavioralInvariant,
    InvariantMiner, MinerConfig, InvariantChecker,
    InvariantViolation, EndpointPattern, MonotonicDirection,
    save_invariants, load_invariants, merge_invariants,
};
pub use docker_sandbox::{
    DockerConfig, DockerNetwork, DockerResult,
    is_available as docker_available, version as docker_version,
    exec as docker_exec, exec_tests as docker_exec_tests,
    exec_tests_with_options as docker_exec_tests_with_options,
    exec_e2e as docker_exec_e2e, ensure_image as docker_ensure_image,
    build_sandbox_image,
};
pub use test_impact::{
    discover_surfaces, build_impact_matrix, build_coverage_cache, analyze_impact, analyze_gaps, summarize,
    compute_transitive_coverage, load_matrix, save_matrix,
    TestableSurface, SurfaceKind, SurfaceMetadata,
    TestImpactMatrix, TestMapping, TestType, TestAction,
    ImpactItem, CoverageGap, GapKind, GapSeverity, ImpactSummary, KindSummary,
    TransitiveCoverage, SurfaceCoverageData,
};
pub use test_coherence::is_test_file_pub;
pub use test_quality::{
    analyze_mutation_gaps, grade_from_scores, score_test_quality,
    MutationGap, MutationType, TestQualityReport,
};
pub use test_orchestrator::{
    generate_for_surface, generate_tests_for_gaps, generate_tests_for_impact,
    OrchestrationResult,
};
pub use llm_testgen::{
    build_test_context, build_test_prompt, build_llm_messages, parse_llm_test_response,
    score_generated_tests, LlmTestGenConfig, LlmTestGenResult, TestFeedback,
    TestGenContext as LlmTestGenContext,
};
pub use unified_gate::{
    evaluate_unified_gate, UnifiedGateConfig, UnifiedGateResult, UnifiedGateInput,
    UnifiedSummary, DimensionResult, SecurityFindings, TraceabilityData, RemediationAction,
    CoverageThresholds, TestQualityThresholds, TestImpactThresholds,
    ContractThresholds, SecurityThresholds, RequirementThresholds, ProofThresholds,
};
pub use behavior::{
    extract_behaviors, Behavior, BehaviorMap, BehaviorConfig, BehaviorProofStatus,
    PathConstraint, PathEffect,
};
pub use proof_engine::{
    run_proof_engine, ProofLedger, ProofSummary as BehaviorProofSummary, ProofEngineConfig,
};
pub use semantic_mutation::{
    generate_semantic_mutants, SemanticMutant, SemanticMutationKind, SemanticMutationConfig,
};
pub use cochange_completeness::{
    check_completeness, IncompleteChange, CompletenessConfig, CompletenessResult,
};
pub use cross_boundary::{
    trace_cross_boundary, CrossBoundaryFlow, BoundaryCrossing, FlowSeverity,
    CrossBoundaryConfig, CrossBoundaryResult,
};
pub use requirement_trace::{
    build_traceability_matrix, matrix_to_gate_data, generate_tests_for_untraced,
    TraceabilityMatrix, TracedRequirement, CoverageStatus, TestSuggestion,
};
pub use feedback_loop::{
    plan_iteration, should_terminate, record_dead_end, record_improvement,
    generate_memory_events, FeedbackConfig, FeedbackState, FeedbackResult,
    IterationPlan, IterationApproach, IterationResult,
};
pub use llm_bridge::{
    call_llm_sync, call_llm_via_proxy, generate_with_llm, estimate_tokens,
    trim_context_to_budget, LlmCallResult,
};
pub use hitl::{
    propose as hitl_propose, review as hitl_review, approved_tests as hitl_approved_tests,
    apply_approved as hitl_apply_approved, decisions_to_memory as hitl_decisions_to_memory,
    stage_proposal as hitl_stage, list_staged_proposals as hitl_list_staged,
    load_staged_tests as hitl_load_staged, apply_staged as hitl_apply_staged,
    HitlProposal, ProposedTest, TriggerSource, ReviewDecision, ProposalSummary,
    StagedProposalInfo, StagedTestDetail,
};
pub use test_management::{
    generated_test_to_tms, gap_to_tms_placeholder, to_zephyr_create_payload,
    to_zephyr_execution_payload, to_zephyr_cycle_payload,
    create_review_batch, apply_review as tms_apply_review, approved_tests as tms_approved_tests,
    TmsProvider, TmsConfig, TmsTestCase, TmsTestStep, TmsExecution, TmsCycle,
    ExecutionStatus, HitlStatus, HitlReviewBatch, HitlReviewItem, HitlReviewDecision,
    HitlBatchStatus,
};
pub use cfg::{
    build_cfg, BasicBlock, Cfg, CmpOp, Condition, Constraint, ConstraintValue,
    Stmt, StmtKind, Terminator, VarRef,
};
pub use browser::{
    ask_browser_permission, capture_page, capture_page_with_screenshot, capture_site,
    detect_browsers, A11yInfo, BoundingBox, BrowserConfig, ComputedStyles, DetectedBrowser,
    FormInputInfo, FormSnapshot, HeadingInfo, ImageInfo, InteractiveInfo, LandmarkInfo, LinkInfo,
    NO_BROWSER_MESSAGE, PageSnapshot, RenderedNode, TableInfo,
};
pub use test_runner::{
    run_tests, run_single_file, RunConfig, RunResult, TestResult, TestStatus, TestRunKind,
    CoverageSnapshot, AssertionFailure,
};
pub use e2e_orchestrator::{
    run_e2e, detect_framework, detect_server_command,
    E2EConfig, E2EResult, E2EFramework,
};
pub use autonomous::{
    run_autonomous, analyze_changes, AutonomousConfig, AutonomousResult,
    SurfaceOutcome, OutcomeStatus, ChangeAction, ChangeActionKind, ProjectRunResult,
};
pub use learning_feedback::{
    load_learning_state, save_learning_state,
    LearningState, Signal as LearningSignal, Ema,
};
pub use adaptive_weights::{
    load_weights as load_adaptive_weights, save_weights as save_adaptive_weights,
    AdaptiveWeights, WeightEntry, SafetyWeights, SeverityMultipliers,
};
pub use pattern_learner::{
    load_patterns, save_patterns,
    PatternStore, LearnedPattern, ContextFingerprint, ContextFeatures,
};
pub use confidence_model::{
    load_confidence, save_confidence,
    ConfidenceModel, BetaDist,
};
pub use trend_engine::{
    load_trends, save_trends,
    TrendStore, TimeSeries, TrendDirection,
};
pub use learning_orchestrator::{
    learn_from_run, learn_from_hitl, learn_from_dismissal,
    learn_from_acknowledgement, periodic_maintenance, status_report,
    LearnedContext, FilteredFinding, LearningReport,
};
pub use confidence_score::{
    compute_confidence, CommitConfidence, ConfidenceInput,
    Dimension as ConfidenceDimension, DimensionScore as ConfidenceDimensionScore,
    ConfidenceGap as CommitGap, GapSeverity as CommitGapSeverity,
    ShipRecommendation, ConfidenceSummary, ConfidenceInterval,
};
pub use requirement_watcher::{
    RequirementWatcher, WatcherConfig, RequirementEvent, EventKind as ReqEventKind,
    RequirementDelta, DeltaKind, WatcherState,
};
pub use llm_requirement_analyzer::{
    analyze_requirements_llm, RequirementAnalysis, AnalyzedScenario,
    RequirementSource,
    AnalyzerConfig as RequirementAnalyzerConfig,
};
pub use mutation_testgen::{
    run_mutation_guided_testgen, generate_mutants, MutationTestGenConfig, MutationTestGenResult,
    Mutant, MutantStatus, MutantKind, MutationTestStrategy, MutationKillerTest,
};
pub use mutation_runner::{
    run_mutation_tests, infer_test_command, MutationRunConfig, MutationRunResult,
    MutantRunResult, MutantExecutionStatus,
};
pub use llm_code_review::{
    review_code, CodeReviewConfig, CodeReviewResult, ReviewFinding,
    ReviewFindingKind, ReviewSeverity, ReviewSuggestion,
};
pub use event_bus::{
    EventBus, Event, EventKind as BusEventKind, EventSource as BusEventSource,
    EventData, EventHandler,
};
pub use exec_informed::{
    api_probe_to_scenarios, generate_exec_informed_scenarios, probe_endpoint, probe_function,
    probe_results_to_scenarios, ExecInformedConfig, ProbeInput, ProbeOutput, ProbeResult,
};
pub use execution::{
    assess_all_types, detect_capabilities, EnvironmentCapabilities, ExecutionEnv, missing_requirements,
    RemoteTarget, RemoteTargetKind, select_environment, SetupRequirement, TestTypeAvailability,
};
pub use cloud_browser::{
    CloudBrowserConfig, CloudProvider, BrowserCapability, Browser, Os,
    ViewportPreset, ViewportCategory, CloudSession, SessionStatus,
    CrossBrowserResult, TestMatrixEntry,
    to_webdriver_caps, generate_test_matrix, viewport_presets,
};
pub use tiered_storage::{
    TieredStore, TieredStorageConfig, StoredSymbol, StorageTier, TierStats,
};
pub use incremental::{
    IncrementalDiff, IncrementalState,
    load_state as load_incremental_state,
    save_state as save_incremental_state,
};
pub use product_guide::{
    feature_catalog, onboarding_steps, config_template, tier_comparison,
    check_product_status, FeatureInfo, FeatureCategory, OnboardingStep,
    TierComparison, TierDetails, ProductStatus,
    Tier as ProductTier,
};
pub use ci_agent::{
    run_ci, CiResult, CiSummary, OutputFormat, FailCondition, RemoteTargetConfig,
    IngestedResult, to_sarif, to_junit_xml, ingest_junit, ingest_sarif,
};
pub use ci_agent::CiConfig as CiAgentConfig;

use wrkr_core::graph::Graph;
use wrkr_core::symbol::Kind;
use rayon::prelude::*;

/// Initialize proof statuses for all function symbols in the graph.
pub fn init_statuses(graph: &Graph, store: &ProofStore) {
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        if store.get_status(sym.hash).is_some() {
            continue;
        }
        let status = ProofStatus::with_hash(&sym.source());
        store.set_status(sym.hash, status);
        store.register_name(sym.name.clone(), sym.hash);
    }
}

/// Mark symbols as stale if their source has changed.
/// Returns hashes of symbols that became stale (for scheduling).
/// When a symbol becomes stale, its corpus is cleared if corpus_dir is provided.
pub fn check_stale(
    graph: &Graph,
    store: &ProofStore,
    corpus_dir: Option<&std::path::Path>,
) -> Vec<u64> {
    use std::collections::{HashSet, VecDeque};

    let mut directly_stale = Vec::new();
    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        if let Some(mut status) = store.get_status(sym.hash) {
            if status.check_stale(&sym.source()) {
                store.set_status(sym.hash, status);
                directly_stale.push(sym.hash);
                if let Some(dir) = corpus_dir {
                    let corpus = Corpus::new(dir);
                    corpus.clear(sym.hash);
                }
            }
        }
    }

    // Cascade: BFS through dependents — any symbol that transitively
    // depends on a stale symbol is also stale.
    let mut all_stale: HashSet<u64> = directly_stale.iter().copied().collect();
    let mut queue: VecDeque<u64> = directly_stale.iter().copied().collect();

    while let Some(hash) = queue.pop_front() {
        if let Some(sym) = graph.get(hash) {
            for dependent in sym.dependents() {
                if all_stale.insert(dependent) {
                    queue.push_back(dependent);
                    if let Some(mut status) = store.get_status(dependent) {
                        status.mark_cascade_stale();
                        store.set_status(dependent, status);
                    }
                    if let Some(dir) = corpus_dir {
                        let corpus = Corpus::new(dir);
                        corpus.clear(dependent);
                    }
                }
            }
        }
    }

    all_stale.into_iter().collect()
}

/// Full proof engine pass: check stale, schedule, fuzz, persist invariants.
pub fn run_proof_pass(
    graph: &Graph,
    store: &ProofStore,
    scheduler: &mut ProofScheduler,
    oracle: &CweOracle,
    config: &FuzzConfig,
) -> Vec<FuzzResult> {
    // 1. Detect stale symbols
    let stale = check_stale(graph, store, config.corpus_dir.as_deref());
    scheduler.enqueue_batch(&stale, FuzzPriority::Stale);

    // 2. Enqueue untested
    let untested = store.symbols_needing_test();
    scheduler.enqueue_batch(&untested, FuzzPriority::Untested);

    // 3. Drain all tasks from scheduler
    let mut tasks = Vec::new();
    while let Some(task) = scheduler.next() {
        tasks.push(task);
    }

    let mut work_items = Vec::new();
    let mut completed_without_work = Vec::new();
    for task in tasks {
        if let Some(sym) = graph.get(task.symbol_hash) {
            let source = sym.source();
            let path_str = graph.file_path(sym.file_id).unwrap_or_else(|| sym.fqn.clone());
            if let Some(lang) =
                wrkr_parser::Language::from_path(std::path::Path::new(&path_str))
            {
                work_items.push((task, source, lang));
                continue;
            }
        }
        completed_without_work.push(task.symbol_hash);
    }

    // 4. Fuzz in parallel
    let pool = match rayon::ThreadPoolBuilder::new()
        .num_threads(config.parallel_jobs)
        .build()
    {
        Ok(p) => p,
        Err(e) => {
            tracing::error!(err = %e, "failed to create rayon thread pool");
            return vec![];
        }
    };

    let flat_results: Vec<(scheduler::FuzzTask, FuzzResult)> = pool.install(|| {
        work_items
            .into_par_iter()
            .map(|(task, source, lang)| {
                if let Some(mut status) = store.get_status(task.symbol_hash) {
                    status.mark_proving();
                    store.set_status(task.symbol_hash, status);
                }

                let result = fuzzer::fuzz_symbol(
                    task.symbol_hash,
                    &source,
                    lang,
                    store,
                    graph,
                    oracle,
                    config,
                );
                (task, result)
            })
            .collect()
    });

    // 5. Update statuses and persist contracts sequentially
    let mut results_out = Vec::new();
    for (task, result) in flat_results {
        if let Some(mut status) = store.get_status(task.symbol_hash) {
            if result.crashes.is_empty() {
                status.mark_proven(
                    result.coverage,
                    result.inputs_tried as u32,
                    result.invariants.len() as u32,
                );
            } else {
                status.mark_failed(
                    result.coverage,
                    result.inputs_tried as u32,
                    result.crashes.len() as u32,
                );
            }
            store.set_status(task.symbol_hash, status);
        }

        if !result.invariants.is_empty() {
            let existing = store.get_contract(task.symbol_hash);
            let observations = existing.as_ref().map_or(0, |c| c.observations);
            store.set_contract(LearnedContract {
                symbol_hash: task.symbol_hash,
                invariants: result.invariants.clone(),
                observations: observations + result.inputs_tried as u32,
            });
        }

        results_out.push(result);
        scheduler.complete(task.symbol_hash);
    }

    for hash in completed_without_work {
        scheduler.complete(hash);
    }

    results_out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn store_creation_and_status_lifecycle() {
        let store = ProofStore::new();
        let summary = store.summary();
        assert_eq!(summary.proven, 0);
        assert_eq!(summary.untested, 0);

        let status = ProofStatus::with_hash("fn test() {}");
        store.set_status(42, status.clone());
        assert!(store.get_status(42).is_some());
        assert_eq!(store.summary().untested, 1);

        let mut proven = status;
        proven.mark_proving();
        proven.mark_proven(0.95, 100, 5);
        store.set_status(42, proven);
        assert_eq!(store.summary().proven, 1);
    }

    #[test]
    fn cwe_oracle_covers_major_categories() {
        let oracle = CweOracle::new();
        let all = oracle.all();
        assert!(all.len() >= 8, "should have at least 8 CWE entries, got {}", all.len());

        let ids: Vec<u32> = all.iter().map(|e| e.id).collect();
        assert!(ids.contains(&89), "missing CWE-89 SQLi");
        assert!(ids.contains(&78), "missing CWE-78 command injection");
        assert!(ids.contains(&79), "missing CWE-79 XSS");
        assert!(ids.contains(&22), "missing CWE-22 path traversal");
        assert!(ids.contains(&476), "missing CWE-476 null deref");

        // Every entry should generate attack inputs
        for entry in all {
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(),
                "CWE-{} ({}) should have attack inputs", entry.id, entry.name);
        }
    }

    #[test]
    fn scheduler_priority_ordering() {
        let mut sched = ProofScheduler::new();
        sched.enqueue(1, FuzzPriority::Untested);
        sched.enqueue(2, FuzzPriority::Stale);
        assert!(!sched.is_empty());

        // Stale should come before Untested
        let first = sched.next().unwrap();
        assert_eq!(first.symbol_hash, 2, "stale should be prioritized");
        let second = sched.next().unwrap();
        assert_eq!(second.symbol_hash, 1);

        sched.complete(1);
        sched.complete(2);
        assert!(sched.is_empty());
    }

    #[test]
    fn init_statuses_populates_store() {
        let graph = Graph::new(64);
        let fid = graph.register_file("src/test.py");
        let mut sym = wrkr_core::symbol::Symbol::new(
            "process".into(),
            "test::process".into(),
            Kind::Function,
            fid, 1, 10,
        );
        sym.set_source("def process(x):\n    return x + 1\n");
        graph.insert(sym);

        let store = ProofStore::new();
        init_statuses(&graph, &store);

        assert_eq!(store.summary().untested, 1, "should register one untested function");
    }

    #[test]
    fn check_stale_detects_changed_source() {
        let graph = Graph::new(64);
        let fid = graph.register_file("src/test.py");
        let mut sym = wrkr_core::symbol::Symbol::new(
            "process".into(),
            "test::process".into(),
            Kind::Function,
            fid, 1, 10,
        );
        sym.set_source("def process(x):\n    return x + 1\n");
        let hash = sym.hash;
        graph.insert(sym);

        let store = ProofStore::new();
        let mut status = ProofStatus::with_hash("def process(x):\n    return x + 1\n");
        // Must be Proven (or Failed) for check_stale to trigger —
        // an Untested symbol can't become stale.
        status.mark_proven(0.95, 100, 5);
        store.set_status(hash, status);

        // No changes → nothing stale
        let stale = check_stale(&graph, &store, None);
        assert!(stale.is_empty(), "unchanged source should not be stale");

        // Mutate the symbol's source
        if let Some(mut sym_ref) = graph.get_mut(hash) {
            sym_ref.set_source("def process(x):\n    return x * 2\n");
        }

        let stale = check_stale(&graph, &store, None);
        assert_eq!(stale.len(), 1, "changed source should mark as stale");
        assert_eq!(stale[0], hash);
    }

    #[test]
    fn run_proof_pass_end_to_end() {
        let graph = Graph::new(64);
        let fid = graph.register_file("src/test.py");
        let mut sym = wrkr_core::symbol::Symbol::new(
            "add".into(),
            "test.py::add".into(),
            Kind::Function,
            fid, 1, 5,
        );
        sym.set_source("def add(a, b):\n    return a + b\n");
        graph.insert(sym);

        let store = ProofStore::new();
        init_statuses(&graph, &store);

        let oracle = CweOracle::new();
        let mut config = FuzzConfig::default();
        config.max_inputs = 10;
        config.parallel_jobs = 1;
        config.budget = std::time::Duration::from_secs(5);
        let mut scheduler = ProofScheduler::new();

        let _results = run_proof_pass(&graph, &store, &mut scheduler, &oracle, &config);

        // The function should have been processed; untested must be 0
        // (we enqueued it and drained the scheduler)
        let summary = store.summary();
        assert_eq!(summary.untested, 0,
            "proof pass should process all symbols, leaving none untested: {:?}", summary);
        assert!(summary.proven > 0 || summary.failed > 0,
            "processed symbol should be either proven or failed: {:?}", summary);
    }
}
