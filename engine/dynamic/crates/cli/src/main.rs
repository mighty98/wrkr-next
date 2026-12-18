pub mod account;
mod config;
mod vuln;
mod watcher;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use config::Config;
use wrkr_core::graph::Graph;
use wrkr_proxy::AppState;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tracing::{info, warn};

#[derive(Parser)]
#[command(name = "wrkr", version, about = "The context layer beneath every AI coding agent")]
struct Cli {
    #[command(subcommand)]
    command: Command,

    /// Seconds of zero forward progress before the engine self-terminates (0 to disable)
    #[arg(long, global = true, default_value = "120", env = "WRKR_STALL_TIMEOUT")]
    stall_timeout: u64,
}

#[derive(Debug, Subcommand)]
enum TestSub {
    /// Interactive HITL review
    Review,
    /// Staging operations
    Staging {
        #[arg(value_enum)]
        action: StagingAction,
    },
    /// Schedule configuration
    Schedule,
    /// Show environment capabilities and setup status
    Setup,
}

#[derive(Debug, Clone, clap::ValueEnum)]
enum StagingAction {
    List,
    Approve,
    Commit,
}

#[derive(Debug, Subcommand)]
enum DesignSub {
    /// Interactive Figma/baseline setup
    Setup,
    /// List all design mappings
    Mappings,
    /// Compare all or specific mapping
    Compare {
        #[arg(long)]
        mapping: Option<String>,
        #[arg(long)]
        viewport: Option<String>,
        #[arg(long)]
        browser: Option<String>,
        #[arg(long)]
        profile: Option<String>,
    },
    /// Record steps for a mapping
    Record {
        mapping_id: String,
    },
    /// Show fidelity scores
    Score,
    /// Update screenshot baseline
    Baseline {
        mapping_id: String,
    },
    /// Show Figma changes since last compare
    Changes,
    /// Discover routes, states, themes and build test plan
    Discover,
    /// Run visual tests (all or filtered)
    Run {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        mapping: Option<String>,
    },
    /// Generate or view report
    Report {
        #[arg(long)]
        run_id: Option<String>,
        #[arg(long)]
        format: Option<String>,
    },
    /// Configure visual test schedule
    Schedule {
        #[arg(long)]
        cron: Option<String>,
        #[arg(long)]
        enable: bool,
        #[arg(long)]
        disable: bool,
    },
}

#[derive(Subcommand)]
enum Command {
    /// Download and install required models (~90MB)
    Setup,

    /// Initialize a .wrkr.toml config file in the current directory
    Init {
        /// Non-interactive (for CI)
        #[arg(long)]
        yes: bool,
    },

    /// Index the current directory and build the symbol graph
    Index {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output SARIF to file (for CI/CD)
        #[arg(long)]
        sarif: Option<PathBuf>,

        /// Comma-separated sub-root paths for monorepo indexing.
        /// If omitted, wrkr auto-detects workspace members from package.json,
        /// Cargo.toml, go.work, or pnpm-workspace.yaml.
        #[arg(long, value_delimiter = ',')]
        roots: Vec<PathBuf>,
    },

    /// Start the proxy server
    Start {
        #[arg(short, long, default_value = "4100")]
        port: u16,

        #[arg(short, long, env = "WRKR_UPSTREAM", default_value = "https://api.openai.com/v1")]
        upstream: String,

        #[arg(short, long, env = "WRKR_API_KEY")]
        key: Option<String>,

        #[arg(short, long, default_value = "512")]
        budget: usize,
    },

    /// Run the proof engine (fuzz all functions)
    Fuzz {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Fuzz duration in seconds per function (for CI)
        #[arg(long, default_value = "30")]
        duration: u64,

        /// Output as JSON (for CI/CD)
        #[arg(long)]
        json: bool,

        /// Output SARIF to file (for CI/CD)
        #[arg(long)]
        sarif: Option<PathBuf>,
    },

    /// CI pipeline: index + analysis + optional fuzz, output SARIF, exit 1 if high-severity issues
    Ci {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output SARIF to file (default: stdout)
        #[arg(long)]
        sarif: Option<PathBuf>,

        /// Enable fuzzing (slower but more thorough)
        #[arg(long)]
        fuzz: bool,

        /// Fuzz duration in seconds per function
        #[arg(long, default_value = "30")]
        duration: u64,
    },

    /// Show proof results
    Proofs {
        #[arg(short, long, default_value = "4100")]
        port: u16,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Show graph and session statistics
    Status {
        #[arg(short, long, default_value = "4100")]
        port: u16,
    },

    /// Show AI safety score
    Score {
        #[arg(short, long, default_value = "4100")]
        port: u16,
    },

    /// Generate unit tests from fuzzing results
    Generate {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output directory for generated test files
        #[arg(short, long)]
        output: Option<String>,

        /// Include passing-case tests
        #[arg(long, default_value = "true")]
        passing: bool,

        /// Verify generated tests compile (Rust/Python/TypeScript)
        #[arg(long)]
        verify: bool,
    },

    /// Run accessibility checks on HTML/JSX/TSX files
    A11y {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,
    },

    /// Run accessibility checks against a live URL (launches headless browser)
    A11yLive {
        /// URL to test (e.g., http://localhost:3000)
        #[arg(short, long)]
        url: String,

        /// Also crawl internal links (up to N pages)
        #[arg(long, default_value = "1")]
        max_pages: usize,

        /// Show browser window (non-headless)
        #[arg(long)]
        visible: bool,

        /// Output as JSON
        #[arg(long)]
        json: bool,

        /// Skip permission prompt (for CI). Also set via WRKR_BROWSER_AUTO_APPROVE=1
        #[arg(long, env = "WRKR_BROWSER_AUTO_APPROVE", default_value_t = false)]
        browser_auto_approve: bool,
    },

    /// Detect API routes and generate API tests
    ApiTests {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output directory for generated test files
        #[arg(short, long)]
        output: Option<String>,
    },

    /// DAST: generate API tests, run against live server, confirm exploitability
    Dast {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Base URL of the running server (e.g. http://localhost:8000)
        #[arg(long)]
        url: String,

        /// Output SARIF to file
        #[arg(long)]
        sarif: Option<PathBuf>,
    },

    /// Run the proof engine benchmark suite
    Benchmark,

    /// Scan dependencies for known vulnerabilities (SCA via OSV)
    Scan {
        #[arg(short, long)]
        path: Option<PathBuf>,

        /// Output as JSON (for CI/CD)
        #[arg(long)]
        json: bool,

        /// Force re-check (bypass cache)
        #[arg(long)]
        force: bool,
    },

    /// Detect UI components and generate Playwright tests
    UiTests {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Base URL for the UI tests
        #[arg(long, default_value = "http://localhost:3000")]
        base_url: String,

        /// Output directory for generated test files
        #[arg(short, long)]
        output: Option<String>,
    },

    /// Start the LSP server (for IDE integration — VS Code, JetBrains, Neovim, etc.)
    Lsp,

    /// Show or manage finding suppressions and repo memory
    Memory {
        #[arg(short, long)]
        path: Option<PathBuf>,

        /// Show all suppressions
        #[arg(long)]
        suppressions: bool,

        /// Show false positive patterns
        #[arg(long)]
        fp_patterns: bool,

        /// Clear all memory (use with caution)
        #[arg(long)]
        clear: bool,
    },

    /// Generate UI tests from a live URL (launches headless browser, framework-agnostic)
    UiTestsLive {
        /// URL to test (e.g., http://localhost:3000)
        #[arg(short, long)]
        url: String,

        /// Also crawl internal links (up to N pages)
        #[arg(long, default_value = "1")]
        max_pages: usize,

        /// Show browser window (non-headless)
        #[arg(long)]
        visible: bool,

        /// Test framework to emit: playwright, cypress, puppeteer, json/wrkr
        #[arg(long, default_value = "playwright")]
        emitter: String,

        /// Output file for generated tests
        #[arg(short, long)]
        output: Option<String>,

        /// Skip permission prompt (for CI). Also set via WRKR_BROWSER_AUTO_APPROVE=1
        #[arg(long, env = "WRKR_BROWSER_AUTO_APPROVE", default_value_t = false)]
        browser_auto_approve: bool,
    },

    /// Encrypt all .wrkr/ files at rest (XChaCha20-Poly1305 + OS keychain)
    Encrypt {
        #[arg(short, long)]
        path: Option<PathBuf>,
    },

    /// Decrypt all .wrkr/ files (plaintext)
    Decrypt {
        #[arg(short, long)]
        path: Option<PathBuf>,
    },

    /// Activate a license key (wrkr activate <key>)
    Activate {
        /// License key from https://thewrkr.com/pricing
        key: String,
    },

    /// Show current license status
    License,

    /// Import an offline license file (wrkr license-import <file>)
    LicenseImport {
        /// Path to the signed license file (.sig)
        file: String,
    },

    /// Log in with your wrkr account (opens browser)
    Login,

    /// Log out and remove stored credentials
    Logout,

    /// Push local scan results to the wrkr cloud (requires Pro+)
    Sync {
        #[arg(short, long, default_value = "4100")]
        port: u16,
    },

    /// Run autonomous penetration testing agents against the codebase
    Pentest {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Target URL for live DAST (optional — static analysis runs by default)
        #[arg(long)]
        url: Option<String>,

        /// Auto-generate remediation patches for confirmed vulnerabilities
        #[arg(long)]
        remediate: bool,

        /// Time budget in seconds (default: 120)
        #[arg(long, default_value = "120")]
        timeout: u64,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Run quality gate — pass/fail with A-F grading (use in CI)
    Gate {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Minimum passing grade (A, B, C, D). Exits non-zero if below.
        #[arg(long, default_value = "C")]
        min_grade: String,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Generate CycloneDX 1.5 Software Bill of Materials (SBOM)
    Sbom {
        #[arg(short, long)]
        path: Option<PathBuf>,

        /// Output file (default: stdout)
        #[arg(short, long)]
        output: Option<PathBuf>,
    },

    /// Scan for secrets in code and filesystem (.env, .pem, .key files)
    Secrets {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Scan dependency licenses for compliance risks
    Licenses {
        #[arg(short, long)]
        path: Option<PathBuf>,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Test Impact Engine: discover surfaces, map tests, find gaps, generate missing tests
    Impact {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Only show surfaces affected by current git changes
        #[arg(long)]
        changed: bool,

        /// Generate test files for untested surfaces
        #[arg(long)]
        generate: bool,

        /// Output directory for generated test files
        #[arg(short, long)]
        output: Option<String>,

        /// Output as JSON
        #[arg(long)]
        json: bool,

        /// Collect real coverage for line-level gap analysis (slow)
        #[arg(long)]
        coverage: bool,
    },

    /// Unified test command: detect gaps, generate, verify, run, report
    Test {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Test type to run (unit, api, e2e, contract, edge, integration, mutation, security, a11y, visual, smoke, config, property, regression, performance)
        #[arg(short = 't', long)]
        test_type: Option<String>,

        /// Target file
        #[arg(short, long)]
        file: Option<String>,

        /// Target symbol/function
        #[arg(short, long)]
        symbol: Option<String>,

        /// Execution environment (local, sandbox, remote)
        #[arg(short, long)]
        env: Option<String>,

        /// Remote target URL for DAST/E2E
        #[arg(long)]
        target: Option<String>,

        /// CI mode: output SARIF/JUnit, exit code on failure
        #[arg(long)]
        ci: bool,

        /// Generate tests only, don't execute
        #[arg(long)]
        generate_only: bool,

        /// Run existing tests only, don't generate
        #[arg(long)]
        run_only: bool,

        /// Use LLM for enrichment
        #[arg(long)]
        llm: bool,

        /// Max tests to generate
        #[arg(long, default_value = "50")]
        max: usize,

        /// Test subcommand (review, staging, schedule, setup)
        #[command(subcommand)]
        sub: Option<TestSub>,
    },

    /// Design verification — Figma and screenshot baseline comparison
    Design {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        #[command(subcommand)]
        sub: DesignSub,
    },

    /// Show contract verification summary and findings
    Contracts {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Post analysis findings as review comments on a GitHub/GitLab PR
    Review {
        /// Git provider: github or gitlab
        #[arg(long, default_value = "github")]
        provider: String,

        /// API token (or set WRKR_GIT_TOKEN env var)
        #[arg(long, env = "WRKR_GIT_TOKEN")]
        token: String,

        /// Repository (owner/repo)
        #[arg(long)]
        repo: String,

        /// Pull request number
        #[arg(long)]
        pr: u64,

        /// Unified diff (reads from stdin if not provided)
        #[arg(long)]
        diff: Option<String>,

        #[arg(short, long, default_value = "4100")]
        port: u16,
    },

    /// Interactive chat with wrkr intelligence (like Claude Code but with full engine)
    Chat {
        #[arg(short, long, default_value = "4100")]
        port: u16,
    },

    /// LLM-powered context-aware test generation with HITL approval
    TestIntelligence {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Target symbol (empty = all gaps)
        #[arg(long)]
        symbol: Option<String>,

        /// Use LLM for enhanced generation
        #[arg(long)]
        llm: bool,

        /// Auto-approve tests above quality threshold
        #[arg(long)]
        auto_approve: bool,

        /// Quality threshold for auto-approval (0-1)
        #[arg(long, default_value = "0.85")]
        threshold: f64,

        /// Write approved tests to disk
        #[arg(long)]
        write: bool,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Run iterative test generation feedback loop
    FeedbackLoop {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Max feedback iterations
        #[arg(long, default_value = "3")]
        iterations: u32,

        /// Use LLM for enhanced generation
        #[arg(long)]
        llm: bool,

        /// Shell command to run tests (auto-detected if omitted)
        #[arg(long)]
        test_cmd: Option<String>,

        /// Shell command to collect coverage (auto-detected if omitted)
        #[arg(long)]
        coverage_cmd: Option<String>,

        /// Write approved tests to disk
        #[arg(long)]
        write: bool,
    },

    /// Autonomous test intelligence — detect gaps, generate, run, fix, verify, propose
    Autonomous {
        #[arg(short, long)]
        path: Option<PathBuf>,

        #[arg(short, long, default_value = "512")]
        budget: usize,

        /// Use LLM for generation and failure repair
        #[arg(long)]
        llm: bool,

        /// Auto-approve tests above quality threshold
        #[arg(long)]
        auto_approve: bool,

        /// Max retry attempts per failing test
        #[arg(long, default_value = "3")]
        max_retry: u32,

        /// Max surfaces to process
        #[arg(long, default_value = "20")]
        max_surfaces: usize,

        /// Write approved tests to disk
        #[arg(long)]
        write: bool,

        /// Also run E2E tests
        #[arg(long)]
        e2e: bool,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Scan all repos in a GitHub/GitLab/Bitbucket org, build the service catalog
    Org {
        /// Git provider: github, gitlab, bitbucket
        #[arg(long, default_value = "github")]
        provider: String,

        /// Organization or group name
        #[arg(long)]
        org: String,

        /// API token (or set WRKR_GIT_TOKEN env var)
        #[arg(long, env = "WRKR_GIT_TOKEN")]
        token: String,

        /// Only scan repos matching these patterns (comma-separated)
        #[arg(long)]
        include: Option<String>,

        /// Skip repos matching these patterns (comma-separated)
        #[arg(long)]
        exclude: Option<String>,

        /// Max repos to scan (0 = all)
        #[arg(long, default_value = "0")]
        max_repos: usize,

        /// Keep cloned repos after scanning (default: delete)
        #[arg(long)]
        keep: bool,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },

    /// Run E2E tests — detect framework, start server, run browser tests, teardown
    E2e {
        #[arg(short, long)]
        path: Option<PathBuf>,

        /// Base URL if server is already running
        #[arg(long)]
        base_url: Option<String>,

        /// Command to start the dev server
        #[arg(long)]
        server_cmd: Option<String>,

        /// Run browser in headed mode
        #[arg(long)]
        headed: bool,

        /// Test timeout in seconds
        #[arg(long, default_value = "120")]
        timeout: u64,

        /// Output as JSON
        #[arg(long)]
        json: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "wrkr=info,proxy=info,context=info".parse().expect("static env filter is valid")),
        )
        .compact()
        .init();

    let cli = Cli::parse();
    let license = wrkr_license::load_license();
    let stall_timeout = cli.stall_timeout;

    match cli.command {
        // Always available
        Command::Setup => cmd_setup().await,
        Command::Init { yes: _ } => cmd_init(),
        Command::Activate { key } => cmd_activate(&key),
        Command::License => cmd_license(),
        Command::LicenseImport { file } => cmd_license_import(&file),
        Command::Login => cmd_login().await,
        Command::Logout => cmd_logout(),
        Command::Status { port } => cmd_status(port).await,
        Command::Proofs { port, json } => cmd_proofs(port, json).await,
        Command::Score { port } => cmd_score(port).await,
        Command::Lsp => { wrkr_lsp::run_lsp().await; Ok(()) }

        // Free tier
        Command::Index { path, budget, sarif, roots } => cmd_index(path, budget, sarif, stall_timeout, roots),
        Command::Ci { path, budget, sarif, fuzz, duration } => {
            require_feature(&license, wrkr_license::Feature::CiScan)?;
            let mut lic = license;
            lic.record_ci_scan();
            let _ = wrkr_license::save_license(&lic);
            cmd_ci(path, budget, sarif, fuzz, duration)
        }
        Command::A11y { path, budget } => cmd_a11y(path, budget),
        Command::Scan { path, json, force } => cmd_scan(path, json, force).await,

        // Pro tier
        Command::Start { port, upstream, key, budget } => cmd_start(port, upstream, key, budget).await,
        Command::Fuzz { path, budget, duration, json, sarif } => {
            require_feature(&license, wrkr_license::Feature::Fuzz)?;
            cmd_fuzz(path, budget, duration, json, sarif)
        }
        Command::Generate { path, budget, output, passing, verify } => {
            require_feature(&license, wrkr_license::Feature::TestGen)?;
            cmd_generate(path, budget, output, passing, verify)
        }
        Command::A11yLive { url, max_pages, visible, json, browser_auto_approve } => {
            require_feature(&license, wrkr_license::Feature::A11yLive)?;
            cmd_a11y_live(url, max_pages, visible, json, browser_auto_approve).await
        }
        Command::ApiTests { path, budget, output } => cmd_api_tests(path, budget, output),
        Command::Dast { path, budget, url, sarif } => {
            require_feature(&license, wrkr_license::Feature::Dast)?;
            cmd_dast(path, budget, url, sarif).await
        }
        Command::UiTests { path, budget, base_url, output } => cmd_ui_tests(path, budget, base_url, output),
        Command::UiTestsLive { url, max_pages, visible, emitter, output, browser_auto_approve } => {
            require_feature(&license, wrkr_license::Feature::UiTestsLive)?;
            cmd_ui_tests_live(url, max_pages, visible, emitter, output, browser_auto_approve).await
        }
        Command::Benchmark => cmd_benchmark(),
        Command::Memory { path, suppressions, fp_patterns, clear } => {
            require_feature(&license, wrkr_license::Feature::Memory)?;
            cmd_memory(path, suppressions, fp_patterns, clear)
        }
        Command::Encrypt { path } => {
            require_feature(&license, wrkr_license::Feature::Encrypt)?;
            cmd_encrypt(path)
        }
        Command::Decrypt { path } => {
            require_feature(&license, wrkr_license::Feature::Encrypt)?;
            cmd_decrypt(path)
        }
        Command::Sync { port } => {
            require_feature(&license, wrkr_license::Feature::OrgSync)?;
            cmd_sync(port).await
        }

        Command::Pentest { path, budget, url, remediate, timeout, json } => {
            if url.is_some() {
                require_feature(&license, wrkr_license::Feature::Dast)?;
            }
            cmd_pentest(path, budget, url, remediate, timeout, json, stall_timeout)
        }
        Command::Gate { path, budget, min_grade, json } => {
            cmd_gate(path, budget, min_grade, json, stall_timeout)
        }
        Command::Sbom { path, output } => {
            cmd_sbom(path, output)
        }
        Command::Secrets { path, budget, json } => {
            cmd_secrets(path, budget, json, stall_timeout)
        }
        Command::Licenses { path, json } => {
            cmd_licenses(path, json)
        }
        Command::Impact { path, budget, changed, generate, output, json, coverage } => {
            cmd_impact(path, budget, changed, generate, output, json, coverage, stall_timeout)
        }
        Command::Test { path, budget, test_type, file, symbol, env, target, ci, generate_only, run_only, llm, max, sub } => {
            cmd_test(path, budget, test_type, file, symbol, env, target, ci, generate_only, run_only, llm, max, sub, stall_timeout)
        }
        Command::Design { path, budget: _budget, sub } => {
            cmd_design(path, sub)
        }
        Command::Contracts { path, budget, json } => {
            cmd_contracts(path, budget, json, stall_timeout)
        }
        Command::Review { provider, token, repo, pr, diff, port } => {
            require_feature(&license, wrkr_license::Feature::Fuzz)?;
            cmd_review(provider, token, repo, pr, diff, port).await
        }
        Command::Chat { port } => {
            cmd_chat(port).await
        }
        Command::TestIntelligence { path, budget, symbol, llm, auto_approve, threshold, write, json } => {
            cmd_test_intelligence(path, budget, symbol, llm, auto_approve, threshold, write, json, stall_timeout)
        }
        Command::FeedbackLoop { path, budget, iterations, llm, test_cmd, coverage_cmd, write } => {
            cmd_feedback_loop(path, budget, iterations, llm, test_cmd, coverage_cmd, write, stall_timeout)
        }
        Command::Autonomous { path, budget, llm, auto_approve, max_retry, max_surfaces, write, e2e, json } => {
            cmd_autonomous(path, budget, llm, auto_approve, max_retry, max_surfaces, write, e2e, json, stall_timeout)
        }
        Command::E2e { path, base_url, server_cmd, headed, timeout, json } => {
            cmd_e2e(path, base_url, server_cmd, headed, timeout, json)
        }
        Command::Org { provider, org, token, include, exclude, max_repos, keep, json } => {
            require_feature(&license, wrkr_license::Feature::MultiRepo)?;
            cmd_org(provider, org, token, include, exclude, max_repos, keep, json).await
        }
    }
}

fn require_feature(license: &wrkr_license::License, feature: wrkr_license::Feature) -> Result<()> {
    license.check_and_gate(feature).map_err(|e| anyhow::anyhow!("{e}"))
}

async fn cmd_setup() -> Result<()> {
    println!("wrkr setup — downloading models to {}", wrkr_models::model_cache_dir().display());
    wrkr_models::setup::run().await?;

    println!();
    println!("Models installed. You can now run:");
    println!("  wrkr index");
    println!("  wrkr start");
    Ok(())
}

fn cmd_init() -> Result<()> {
    let root = std::env::current_dir()?;
    let path = root.join(".wrkr.toml");
    if path.exists() {
        println!(".wrkr.toml already exists");
        return Ok(());
    }

    let template = r#"# wrkr project configuration
# All values are optional — CLI flags and env vars override these.

[proxy]
port = 4100
upstream = "https://api.openai.com/v1"
# api_key = "sk-..."            # or set WRKR_API_KEY env var
max_context_bytes = 16384
timeout_secs = 30
retries = 2

[index]
budget_mb = 512

[ignore]
dirs = []
files = []
extensions = []
"#;

    std::fs::write(&path, template)?;
    println!("Created {}", path.display());
    Ok(())
}

fn cmd_index(path: Option<PathBuf>, budget: usize, sarif: Option<PathBuf>, stall_timeout: u64, roots: Vec<PathBuf>) -> Result<()> {
    let root = resolve_root(path)?;
    let config = Config::load(&root);

    info!(root = %root.display(), "indexing");

    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(
        heartbeat.clone(),
        stall_timeout_from_secs(stall_timeout),
    );

    // Delete cached graph so build_graph does a full parallel rebuild
    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    let _ = std::fs::remove_file(&graph_path);

    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat))?;

    // Monorepo: detect or use explicit sub-roots, then assign repo_ids
    let sub_roots = if roots.is_empty() {
        detect_monorepo_roots(&root)
    } else {
        roots.iter().map(|r| {
            let abs = if r.is_absolute() { r.clone() } else { root.join(r) };
            let name = abs.file_name().unwrap_or_default().to_string_lossy().to_string();
            (name, abs)
        }).collect()
    };
    if !sub_roots.is_empty() {
        info!(count = sub_roots.len(), "monorepo sub-roots detected");
        for (name, sub_path) in &sub_roots {
            let rel = sub_path.strip_prefix(&root).unwrap_or(sub_path);
            let origin = rel.to_string_lossy().to_string();
            let repo_id = graph.register_repo(name.clone(), origin.clone());
            graph.assign_repo_to_prefix(&format!("{}/", origin), repo_id);
            info!(name = %name, repo_id = repo_id, path = %origin, "assigned sub-root");
        }
    }

    // Parse dependency manifests
    let ignored_dirs = config.ignored_dirs();
    let ignored_files = config.ignored_files();
    let ignored_exts = config.ignored_extensions();
    let rules = IgnoreRules { dirs: &ignored_dirs, files: &ignored_files, extensions: &ignored_exts };
    let manifests = collect_manifests(&root, &rules);
    let mut all_deps = Vec::new();
    for manifest in &manifests {
        match std::fs::read_to_string(manifest) {
            Ok(content) => {
                match wrkr_parser::parse_manifest(manifest, &content) {
                    Ok(deps) => {
                        info!(file = %manifest.display(), deps = deps.len(), "parsed manifest");
                        for dep in deps {
                            let rel_manifest = manifest
                                .strip_prefix(&root)
                                .map(|p| p.to_string_lossy().to_string())
                                .unwrap_or_else(|_| manifest.to_string_lossy().to_string());
                            all_deps.push(wrkr_core::graph::DepInfo {
                                name: dep.name,
                                version: dep.version,
                                ecosystem: dep.ecosystem,
                                dev_only: dep.dev_only,
                                manifest_file: Some(rel_manifest),
                            });
                        }
                    }
                    Err(e) => tracing::warn!(file = %manifest.display(), err = %e, "manifest parse failed"),
                }
            }
            Err(e) => tracing::warn!(file = %manifest.display(), err = %e, "failed to read manifest"),
        }
    }
    if !all_deps.is_empty() {
        info!(deps = all_deps.len(), "total dependencies found");
        graph.set_dependencies(all_deps);
    }

    // Co-change detection from git history
    let cochanges = wrkr_core::cochange::detect(&root, 3);
    let mut cochange_edges = 0;
    for (file_a, file_b, _count) in &cochanges {
        let id_a = graph.file_id(file_a);
        let id_b = graph.file_id(file_b);
        if let (Some(a), Some(b)) = (id_a, id_b) {
            let syms_a = graph.symbols_in_file(a);
            let syms_b = graph.symbols_in_file(b);
            for &ha in &syms_a {
                for &hb in &syms_b {
                    graph.add_cochange(ha, hb);
                    cochange_edges += 1;
                }
            }
        }
    }
    if cochange_edges > 0 {
        info!(pairs = cochanges.len(), edges = cochange_edges, "linked co-changes from git");
    }

    let stats = graph.stats();
    info!(
        symbols = stats.symbols,
        files = stats.files,
        memory = format!("{:.1}MB", stats.bytes as f64 / 1024.0 / 1024.0),
        "index complete"
    );

    // Re-save with manifests + cochanges
    std::fs::create_dir_all(&cache)?;
    graph.save(&graph_path)?;
    info!(path = %graph_path.display(), "graph saved");

    // Update org catalog with discovered routes from this project
    {
        let sources = wrkr_proof::collect_sources(&root);
        let project_name = root.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("unknown")
            .to_string();
        let routes = wrkr_proof::discover_routes_for_project(&sources, &project_name, &project_name);
        if !routes.is_empty() {
            let mut catalog = wrkr_proof::ServiceCatalog::load();
            catalog.upsert_service(&project_name, &project_name, routes.clone());
            let _ = catalog.save();
            info!(routes = routes.len(), "routes indexed into org catalog");
        }
    }

    if let Some(sarif_path) = sarif {
        let issues = run_analysis(&root, &graph);
        let report = wrkr_proof::sarif::from_issues(&issues);
        let json = wrkr_proof::sarif::to_json(&report);
        std::fs::write(&sarif_path, json)?;
        info!(path = %sarif_path.display(), issues = issues.len(), "SARIF written");
    }

    watchdog.cancel();
    Ok(())
}

async fn cmd_start(port: u16, upstream: String, key: Option<String>, budget: usize) -> Result<()> {
    let root = std::env::current_dir()?;
    let config = Config::load(&root);

    let port = config.merge_port(port);
    let upstream = config.merge_upstream(&upstream);
    let key = config.merge_key(key);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");

    let graph = build_graph(&root, budget)?;

    let stats = graph.stats();
    info!(
        symbols = stats.symbols,
        files = stats.files,
        memory = format!("{:.1}MB", stats.bytes as f64 / 1024.0 / 1024.0),
        "graph loaded"
    );

    // Start server immediately — graph is ready, models load in background
    let graph = Arc::new(graph);
    let mut state = AppState::new(graph.clone(), None, None, None, root.clone(), upstream, key)
        .with_proxy_settings(config.proxy.max_context_bytes, config.proxy.timeout_secs, config.proxy.retries);
    {
        let mut nc = state.notification_configs.lock();
        *nc = config.notifications.clone();
    }
    if !config.oauth.providers.is_empty() {
        state.oauth_config = config.oauth.clone();
        tracing::info!(
            providers = config.oauth.providers.len(),
            "loaded OAuth config from .wrkr.toml"
        );
    }
    // Open local SQLite database for history and trends
    let db_path = root.join(".wrkr").join("wrkr.db");
    match wrkr_db::Db::open(&db_path) {
        Ok(db) => {
            state.db = Some(Arc::new(db));
            tracing::info!(path = %db_path.display(), "local database opened");
        }
        Err(e) => tracing::warn!(err = %e, "failed to open local database — history disabled"),
    }
    let state = Arc::new(state);

    // Initialize proof engine: register all functions for tracking
    wrkr_proof::init_statuses(&graph, &state.proof_store());
    let proof_summary = state.proof_store().summary();

    // Update project registry with actual stats
    if let Some(project_id) = state.registry.active_id() {
        state.registry.update_stats(
            &project_id,
            stats.files as u64,
            stats.symbols as u64,
            state.issues().total() as u64,
            wrkr_proxy::registry::ProjectStatus::Ready,
        );
    }

    println!("wrkr v{} - prompt compiler listening on http://127.0.0.1:{}", env!("CARGO_PKG_VERSION"), port);
    println!("  Symbols:  {}", stats.symbols);
    println!("  Files:    {}", stats.files);
    println!("  Memory:   {:.1}MB / {}MB", stats.bytes as f64 / 1024.0 / 1024.0, budget);
    println!("  Proof:    {} functions tracked ({} untested)", proof_summary.untested + proof_summary.proven + proof_summary.failed, proof_summary.untested);
    println!("  Timeout:  {}s / {} retries", config.proxy.timeout_secs, config.proxy.retries);
    println!("  Metrics:  http://127.0.0.1:{}/wrkr/metrics", port);
    println!("  Loading models in background...");
    println!();
    println!("Point your agent here:");
    println!("  export OPENAI_API_BASE=http://127.0.0.1:{}/v1", port);

    let ignored_dirs_owned: Vec<String> = config.ignored_dirs().iter().map(|s| s.to_string()).collect();
    let auto_config = watcher::WatcherAutoConfig {
        auto_trigger: config.autonomous.auto_trigger,
        use_llm: config.autonomous.use_llm,
        max_retry: config.autonomous.max_retry,
        max_surfaces: config.autonomous.max_surfaces,
        auto_approve_threshold: config.autonomous.auto_approve_threshold,
        run_e2e: config.autonomous.run_e2e,
    };
    tokio::spawn(watcher::watch_with_auto(root.clone(), state.clone(), ignored_dirs_owned, auto_config));

    // Spawn license heartbeat (5-min interval)
    wrkr_proxy::cloud_sync::spawn_heartbeat_loop(state.clone());

    // Spawn cloud sync if license allows it
    {
        let license = state.license.read().clone();
        let api_base = std::env::var("WRKR_API_URL")
            .unwrap_or_else(|_| "https://api.thewrkr.com".to_string());
        let project_id = state.registry.active_id().unwrap_or_default();
        let sync_engine = std::sync::Arc::new(wrkr_proxy::SyncEngine::new(
            &api_base,
            &project_id,
            &state.project_data_dir(),
            &license,
        ));
        // Auto-load auth token from ~/.wrkr/auth.json (or WRKR_AUTH_TOKEN env var)
        if let Some(token) = wrkr_license::get_auth_token() {
            sync_engine.set_auth_token(&token);
            info!("cloud sync: auth token loaded");
        }
        wrkr_proxy::cloud_sync::spawn_sync_loop(state.clone(), sync_engine);
    }

    // Collect manifests before spawning (IgnoreRules borrows config)
    let manifests_to_parse = {
        let dep_count = graph.dependencies().len();
        if dep_count == 0 {
            let ignored_dirs = config.ignored_dirs();
            let ignored_files = config.ignored_files();
            let ignored_exts = config.ignored_extensions();
            let rules = IgnoreRules { dirs: &ignored_dirs, files: &ignored_files, extensions: &ignored_exts };
            collect_manifests(&root, &rules)
        } else {
            Vec::new()
        }
    };

    // Background: load models, OSV scan, static analysis, semantic index, reranker
    let bg_state = state.clone();
    let bg_graph = graph.clone();
    let bg_root = root.clone();
    tokio::spawn(async move {
        // Parse manifests and OSV scan
        if !manifests_to_parse.is_empty() {
            let mut all_deps = Vec::new();
            for manifest in &manifests_to_parse {
                if let Ok(content) = std::fs::read_to_string(manifest) {
                    if let Ok(deps) = wrkr_parser::parse_manifest(manifest, &content) {
                        let rel_manifest = manifest
                            .strip_prefix(&bg_root)
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_else(|_| manifest.to_string_lossy().to_string());
                        for dep in deps {
                            all_deps.push(wrkr_core::graph::DepInfo {
                                name: dep.name,
                                version: dep.version,
                                ecosystem: dep.ecosystem,
                                dev_only: dep.dev_only,
                                manifest_file: Some(rel_manifest.clone()),
                            });
                        }
                    }
                }
            }
            if !all_deps.is_empty() {
                bg_graph.set_dependencies(all_deps);
            }
        }

        // Run initial full-project static analysis (L1-L7)
        run_initial_analysis(&bg_state, &bg_root);

        // Persist issues after initial analysis
        bg_state.save_all();

        // SCA: scan dependencies for vulnerabilities (after static analysis)
        if !bg_graph.dependencies().is_empty() {
            let vuln_count = vuln::run_osv_scan(&bg_graph, &bg_root).await;
            vuln::store_vuln_issues(&bg_graph, &bg_state).await;
            info!(deps = bg_graph.dependencies().len(), vulns = vuln_count, "security scan complete");
        }

        // Load models
        let bundle = match load_models(&bg_graph).await {
            Some(b) => b,
            None => ModelBundle { semantic: None, intent_classifier: None, reranker: None },
        };

        if let Some(semantic) = bundle.semantic {
            let count = semantic.len();
            *bg_state.semantic.write() = Some(semantic);
            info!(indexed = count, "semantic index ready");
        }
        if let Some(intent) = bundle.intent_classifier {
            *bg_state.intent_classifier.write() = Some(intent);
            info!("intent classifier ready");
        }
        if let Some(reranker) = bundle.reranker {
            let count = reranker.precomputed_count();
            *bg_state.reranker.write() = Some(reranker);
            info!(precomputed = count, "reranker ready");
        }

        info!("all background loading complete");
    });

    // Periodic OSV re-scan timer (every 6 hours)
    let periodic_state = state.clone();
    let periodic_graph = graph.clone();
    let periodic_root = root.clone();
    tokio::spawn(async move {
        let interval = std::time::Duration::from_secs(6 * 60 * 60);
        loop {
            tokio::time::sleep(interval).await;
            if periodic_graph.dependencies().is_empty() {
                continue;
            }
            info!("periodic OSV re-scan starting");
            let vuln_count = vuln::run_osv_scan(&periodic_graph, &periodic_root).await;
            vuln::store_vuln_issues(&periodic_graph, &periodic_state).await;
            info!(vulns = vuln_count, "periodic OSV re-scan complete");
        }
    });

    wrkr_proxy::serve(state, port).await
}

async fn cmd_status(port: u16) -> Result<()> {
    let url = format!("http://127.0.0.1:{}/wrkr/status", port);
    let resp = reqwest::get(&url).await.context("wrkr not running?")?;
    let body: serde_json::Value = resp.json().await?;
    println!("{}", serde_json::to_string_pretty(&body)?);
    Ok(())
}

async fn cmd_score(port: u16) -> Result<()> {
    let status_url = format!("http://127.0.0.1:{}/wrkr/status", port);
    let safety_url = format!("http://127.0.0.1:{}/wrkr/api/ai-safety", port);
    let vulns_url = format!("http://127.0.0.1:{}/wrkr/api/vulnerabilities", port);

    let (status, safety, vulns): (serde_json::Value, serde_json::Value, serde_json::Value) =
        tokio::try_join!(
            reqwest::get(&status_url).await?.json(),
            reqwest::get(&safety_url).await?.json(),
            reqwest::get(&vulns_url).await?.json(),
        )
        .map_err(|e| anyhow::anyhow!("wrkr not running? {}", e))?;

    let empty_obj = serde_json::Map::new();
    let proof = status.get("proof_engine").and_then(|p| p.as_object()).unwrap_or(&empty_obj);
    let proven = proof.get("proven").and_then(|v| v.as_u64()).unwrap_or(0);
    let failed = proof.get("failed").and_then(|v| v.as_u64()).unwrap_or(0);
    let untested = proof.get("untested").and_then(|v| v.as_u64()).unwrap_or(0);
    let total = proven + failed + untested + proof.get("stale").and_then(|v| v.as_u64()).unwrap_or(0);
    let tested = proven + failed;
    let coverage = proof.get("avg_coverage").and_then(|v| v.as_f64()).unwrap_or(0.0) * 100.0;
    let invariants = proof.get("total_invariants").and_then(|v| v.as_u64()).unwrap_or(0);

    let score = safety.get("score").and_then(|v| v.as_u64()).unwrap_or(0);
    let risk = safety.get("risk_level").and_then(|v| v.as_str()).unwrap_or("unknown");
    let empty_arr: Vec<serde_json::Value> = vec![];
    let recs = safety.get("recommendations").and_then(|v| v.as_array()).unwrap_or(&empty_arr);
    let vuln_arr = vulns.as_array().unwrap_or(&empty_arr);
    let high = vuln_arr.iter().filter(|v| v.get("severity").and_then(|s| s.as_str()) == Some("high") || v.get("severity").and_then(|s| s.as_str()) == Some("critical")).count();
    let medium = vuln_arr.iter().filter(|v| v.get("severity").and_then(|s| s.as_str()) == Some("medium")).count();
    let vuln_summary = if vuln_arr.is_empty() {
        "0".to_string()
    } else if high > 0 && medium > 0 {
        format!("{} ({} high, {} medium)", vuln_arr.len(), high, medium)
    } else if high > 0 {
        format!("{} ({} high)", vuln_arr.len(), high)
    } else {
        format!("{} ({} medium)", vuln_arr.len(), medium)
    };

    let funcs_with_invariants = safety.get("functions_with_invariants").and_then(|v| v.as_u64()).unwrap_or(0);

    println!("AI Safety Score: {}/100 ({})", score, match risk {
        "low" => "Low Risk",
        "medium" => "Medium Risk",
        "high" => "High Risk",
        "critical" => "Critical Risk",
        _ => "Unknown",
    });
    println!("├── Functions: {} total, {} tested, {} proven, {} failed", total, tested, proven, failed);
    println!("├── Coverage: {:.1}% average", coverage);
    println!("├── Invariants: {} learned across {} functions", invariants, funcs_with_invariants);
    println!("├── Vulnerabilities: {}", vuln_summary);
    println!("└── Recommendations:");
    for r in recs {
        if let Some(s) = r.as_str() {
            println!("    • {}", s);
        }
    }
    Ok(())
}

fn cmd_generate(path: Option<PathBuf>, budget: usize, output: Option<String>, include_passing: bool, verify: bool) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    if !graph_path.exists() {
        anyhow::bail!("no graph found — run `wrkr index` first");
    }

    let graph = Graph::load(&graph_path, budget)?;
    let graph = Arc::new(graph);
    let store = wrkr_proof::ProofStore::new();
    let oracle = wrkr_proof::CweOracle::new();
    let mut scheduler = wrkr_proof::ProofScheduler::new();

    wrkr_proof::init_statuses(&graph, &store);

    let fuzz_config = wrkr_proof::FuzzConfig {
        working_dir: root.to_string_lossy().to_string(),
        budget: std::time::Duration::from_secs(30),
        ..Default::default()
    };

    println!("wrkr generate — running proof engine then generating tests");
    wrkr_proof::run_proof_pass(&graph, &store, &mut scheduler, &oracle, &fuzz_config);

    let test_config = wrkr_proof::TestGenConfig {
        output_dir: output.clone(),
        include_passing,
        include_crashes: true,
        include_edge_cases: true,
        max_tests_per_fn: 10,
    };

    let generated = wrkr_proof::generate_all_tests(&graph, &store, &test_config);

    if generated.is_empty() {
        println!("  No tests generated (no fuzzing data yet).");
        return Ok(());
    }

    let out_dir = output.map(PathBuf::from).unwrap_or_else(|| root.clone());
    let mut total_tests = 0;
    for item in &generated {
        let target = out_dir.join(&item.file_path);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, &item.content)?;
        total_tests += item.test_count;
        println!("  wrote {} ({} tests{})", item.file_path, item.test_count,
            if item.covers_crashes { ", includes crash tests" } else { "" });

        if verify {
            let lang = wrkr_parser::Language::from_path(std::path::Path::new(&item.file_path));
            if let Some(lang) = lang {
                let result = wrkr_proof::verify::verify_generated_tests(&item.content, lang);
                let compile_icon = if result.compiles { "\u{2713}" } else { "\u{2717}" };
                let run_icon = if result.runs { "\u{2713}" } else { "\u{2717}" };
                println!("    verify: compile {compile_icon}  run {run_icon}");
                for err in &result.errors {
                    println!("    error: {err}");
                }
            }
        }
    }
    println!();
    println!("Generated {} tests in {} files", total_tests, generated.len());
    Ok(())
}

async fn cmd_a11y_live(url: String, max_pages: usize, visible: bool, json_output: bool, browser_auto_approve: bool) -> Result<()> {
    println!("wrkr a11y — testing accessibility on live page");
    println!("  URL: {}", url);

    let config = wrkr_proof::browser::BrowserConfig {
        headless: !visible,
        auto_approve: browser_auto_approve,
        ..Default::default()
    };

    let snapshots = match if max_pages > 1 {
        wrkr_proof::browser::capture_site(&url, &config, max_pages).await
    } else {
        wrkr_proof::browser::capture_page(&url, &config).await.map(|s| vec![s])
    } {
        Ok(s) => s,
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("No CDP-capable browser") || msg.contains("Install Chrome") {
                return cmd_a11y_live_fallback(&url, json_output).await;
            }
            if msg.contains("Browser launch denied") {
                warn!("Browser launch denied. Skipping browser-dependent tests.");
                return Ok(());
            }
            return Err(e.into());
        }
    };

    let mut total_issues = 0;
    let mut all_results = Vec::new();
    for snapshot in &snapshots {
        let issues = wrkr_proof::check_rendered_accessibility(snapshot);
        total_issues += issues.len();
        if json_output {
            all_results.push(serde_json::json!({
                "url": snapshot.url,
                "title": snapshot.title,
                "issues": issues.iter().map(|i| serde_json::json!({
                    "rule": format!("{:?}", i.rule),
                    "severity": format!("{:?}", i.severity),
                    "message": i.message,
                    "element": i.element,
                    "suggestion": i.suggestion,
                    "wcag_criterion": i.wcag_criterion,
                })).collect::<Vec<_>>(),
            }));
        } else {
            println!("\n  Page: {} ({})", snapshot.title, snapshot.url);
            println!(
                "  DOM nodes: {}, Interactive: {}, Forms: {}",
                snapshot.total_nodes,
                snapshot.interactive_elements.len(),
                snapshot.forms.len()
            );
            for issue in &issues {
                let sev = match issue.severity {
                    wrkr_proof::A11ySeverity::Error => "ERROR",
                    wrkr_proof::A11ySeverity::Warning => "WARN ",
                    wrkr_proof::A11ySeverity::Info => "INFO ",
                };
                println!(
                    "    {} [{}] {} — {}",
                    sev, issue.wcag_criterion, issue.element, issue.message
                );
                println!("           Fix: {}", issue.suggestion);
            }
        }
    }

    if json_output {
        let out = serde_json::json!({
            "pages": all_results,
            "total_issues": total_issues,
        });
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        println!("\n  {} total issues across {} page(s)", total_issues, snapshots.len());
    }
    Ok(())
}

/// Fallback when no CDP-capable browser is available: fetch HTML and run AST-only a11y checks.
async fn cmd_a11y_live_fallback(url: &str, json_output: bool) -> Result<()> {
    warn!("{}", wrkr_proof::browser::NO_BROWSER_MESSAGE);
    println!("  Falling back to AST-only accessibility checks (fetching HTML)...");

    let client = reqwest::Client::builder()
        .user_agent("wrkr-a11y/1.0")
        .build()?;
    let html = client.get(url).send().await?.text().await?;

    let issues = wrkr_proof::check_accessibility(&html, wrkr_parser::Language::Html, url);
    let total_issues = issues.len();

    if json_output {
        let out = serde_json::json!({
            "pages": [{
                "url": url,
                "title": null,
                "issues": issues.iter().map(|i| serde_json::json!({
                    "rule": format!("{:?}", i.rule),
                    "severity": format!("{:?}", i.severity),
                    "message": i.message,
                    "element": i.element,
                    "suggestion": i.suggestion,
                    "wcag_criterion": i.wcag_criterion,
                })).collect::<Vec<_>>(),
            }],
            "total_issues": total_issues,
            "fallback": "AST-only (no browser)",
        });
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        println!("\n  Page: {} (AST-only, no rendered DOM)", url);
        for issue in &issues {
            let sev = match issue.severity {
                wrkr_proof::A11ySeverity::Error => "ERROR",
                wrkr_proof::A11ySeverity::Warning => "WARN ",
                wrkr_proof::A11ySeverity::Info => "INFO ",
            };
            println!(
                "    {} [{}] {} — {}",
                sev, issue.wcag_criterion, issue.element, issue.message
            );
            println!("           Fix: {}", issue.suggestion);
        }
        println!("\n  {} total issues (AST-only)", total_issues);
    }
    Ok(())
}

async fn cmd_ui_tests_live(url: String, max_pages: usize, visible: bool, emitter_name: String, output: Option<String>, browser_auto_approve: bool) -> Result<()> {
    let target = wrkr_proof::EmitterTarget::from_str(&emitter_name)
        .ok_or_else(|| anyhow::anyhow!(
            "unknown emitter '{}' — use: playwright, cypress, puppeteer, json/wrkr",
            emitter_name
        ))?;

    println!("wrkr ui-tests — generating {} tests from live page", emitter_name);
    println!("  URL: {}", url);

    let config = wrkr_proof::browser::BrowserConfig {
        headless: !visible,
        auto_approve: browser_auto_approve,
        ..Default::default()
    };

    let snapshots = match if max_pages > 1 {
        wrkr_proof::browser::capture_site(&url, &config, max_pages).await
    } else {
        wrkr_proof::browser::capture_page(&url, &config).await.map(|s| vec![s])
    } {
        Ok(s) => s,
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("Browser launch denied") {
                warn!("Browser launch denied. Skipping UI test generation.");
                return Ok(());
            }
            if msg.contains("No CDP-capable browser") || msg.contains("Install Chrome") {
                warn!("{}", wrkr_proof::browser::NO_BROWSER_MESSAGE);
                anyhow::bail!("UI test generation requires a CDP-capable browser. Install Chrome, Chromium, Edge, or Brave.");
            }
            return Err(e.into());
        }
    };

    let plan = wrkr_proof::PlanBuilder::from_snapshots(&snapshots);
    let total_scenarios: usize = plan.suites.iter().map(|s| s.scenarios.len()).sum();
    let code = wrkr_proof::emit(&plan, target);

    if let Some(out_path) = output {
        std::fs::write(&out_path, &code)?;
        println!("  Wrote tests to {}", out_path);
    } else {
        println!("\n{}", code);
    }

    println!(
        "\n  {} scenarios across {} page(s) ({} DOM nodes) → {}",
        total_scenarios,
        snapshots.len(),
        snapshots.iter().map(|s| s.total_nodes).sum::<u32>(),
        emitter_name,
    );
    Ok(())
}

fn cmd_a11y(path: Option<PathBuf>, budget: usize) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    if !graph_path.exists() {
        anyhow::bail!("no graph found — run `wrkr index` first");
    }

    let graph = Graph::load(&graph_path, budget)?;
    println!("wrkr a11y — checking accessibility (WCAG 2.1 AA)");

    let mut total_issues = 0;
    let mut files_checked = 0;
    let mut errors = 0;
    let mut warnings = 0;

    for sym in graph.all_symbols() {
        let file_path = match graph.file_path(sym.file_id) {
            Some(p) => p,
            None => continue,
        };
        let p = std::path::Path::new(&file_path);
        let lang = match wrkr_parser::Language::from_path(p) {
            Some(l) => l,
            None => continue,
        };

        if !matches!(lang, wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx | wrkr_parser::Language::Html) {
            continue;
        }

        let source = sym.source();
        if source.is_empty() {
            continue;
        }

        let issues = wrkr_proof::check_accessibility(&source, lang, &file_path);
        if !issues.is_empty() {
            files_checked += 1;
            for issue in &issues {
                total_issues += 1;
                match issue.severity {
                    wrkr_proof::A11ySeverity::Error => errors += 1,
                    wrkr_proof::A11ySeverity::Warning => warnings += 1,
                    wrkr_proof::A11ySeverity::Info => {}
                }
                let sev = match issue.severity {
                    wrkr_proof::A11ySeverity::Error => "ERROR",
                    wrkr_proof::A11ySeverity::Warning => "WARN ",
                    wrkr_proof::A11ySeverity::Info => "INFO ",
                };
                println!("  {} [{}] {}:{} — {}", sev, issue.wcag_criterion, &file_path, issue.line, issue.message);
                println!("         Fix: {}", issue.suggestion);
            }
        }
    }

    // Second pass: HTML files produce no symbols (parser skips them), so walk the project for .html
    let ignored_dirs = config.ignored_dirs();
    let ignored_files = config.ignored_files();
    let ignored_exts = config.ignored_extensions();
    let rules = IgnoreRules { dirs: &ignored_dirs, files: &ignored_files, extensions: &ignored_exts };
    let html_files = collect_html_files(&root, &rules);
    for html_path in &html_files {
        let rel = html_path
            .strip_prefix(&root)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| html_path.to_string_lossy().to_string());
        let source = match std::fs::read_to_string(html_path) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let issues = wrkr_proof::check_accessibility(&source, wrkr_parser::Language::Html, &rel);
        if !issues.is_empty() {
            files_checked += 1;
            for issue in &issues {
                total_issues += 1;
                match issue.severity {
                    wrkr_proof::A11ySeverity::Error => errors += 1,
                    wrkr_proof::A11ySeverity::Warning => warnings += 1,
                    wrkr_proof::A11ySeverity::Info => {}
                }
                let sev = match issue.severity {
                    wrkr_proof::A11ySeverity::Error => "ERROR",
                    wrkr_proof::A11ySeverity::Warning => "WARN ",
                    wrkr_proof::A11ySeverity::Info => "INFO ",
                };
                println!("  {} [{}] {}:{} — {}", sev, issue.wcag_criterion, rel, issue.line, issue.message);
                println!("         Fix: {}", issue.suggestion);
            }
        }
    }

    println!();
    if total_issues == 0 {
        println!("No accessibility issues found.");
    } else {
        println!("{} issues in {} files ({} errors, {} warnings)", total_issues, files_checked, errors, warnings);
    }
    Ok(())
}

fn cmd_api_tests(path: Option<PathBuf>, budget: usize, output: Option<String>) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    if !graph_path.exists() {
        anyhow::bail!("no graph found — run `wrkr index` first");
    }

    let graph = Graph::load(&graph_path, budget)?;
    println!("wrkr api-tests — detecting routes and generating API tests");

    let mut all_routes = Vec::new();
    let mut lang_used = None;

    let files = graph.files_snapshot();
    for (_file_id, file_path) in &files {
        let p = std::path::Path::new(file_path);
        let lang = match wrkr_parser::Language::from_path(p) {
            Some(l) => l,
            None => continue,
        };

        let full_path = root.join(file_path);
        let source = match std::fs::read_to_string(&full_path) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let routes = wrkr_proof::extract_routes(&source, lang, file_path);
        if !routes.is_empty() {
            lang_used = Some(lang);
            for route in routes {
                println!("  {} {} -> {} ({})", route.method.as_str(), route.path, route.handler_name, file_path);
                all_routes.push(route);
            }
        }
    }

    if all_routes.is_empty() {
        println!("  No API routes detected.");
        return Ok(());
    }

    let lang = lang_used.unwrap_or(wrkr_parser::Language::TypeScript);
    let test_content = wrkr_proof::generate_api_tests(&all_routes, lang);
    let out_dir = output.map(PathBuf::from).unwrap_or_else(|| root.join("tests"));
    std::fs::create_dir_all(&out_dir)?;

    let filename = match lang {
        wrkr_parser::Language::Python => "test_wrkr_api.py",
        wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx => "wrkr_api.test.ts",
        wrkr_parser::Language::Go => "wrkr_api_test.go",
        wrkr_parser::Language::Rust => "wrkr_api_tests.rs",
        wrkr_parser::Language::Java => "WrkrApiTest.java",
        _ => "wrkr_api_tests.txt",
    };

    let target = out_dir.join(filename);
    std::fs::write(&target, &test_content)?;
    println!();
    println!("Generated API tests for {} routes -> {}", all_routes.len(), target.display());
    Ok(())
}

fn cmd_ui_tests(path: Option<PathBuf>, budget: usize, base_url: String, output: Option<String>) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    if !graph_path.exists() {
        anyhow::bail!("no graph found — run `wrkr index` first");
    }

    let graph = Graph::load(&graph_path, budget)?;
    println!("wrkr ui-tests — detecting components and generating Playwright tests");

    let mut all_components = Vec::new();

    for sym in graph.all_symbols() {
        let file_path = match graph.file_path(sym.file_id) {
            Some(p) => p,
            None => continue,
        };
        let p = std::path::Path::new(&file_path);
        let lang = match wrkr_parser::Language::from_path(p) {
            Some(l) => l,
            None => continue,
        };

        if !matches!(lang, wrkr_parser::Language::TypeScript | wrkr_parser::Language::Tsx) {
            continue;
        }

        let source = sym.source();
        if source.is_empty() {
            continue;
        }

        let components = wrkr_proof::extract_components(&source, lang, &file_path);
        for comp in components {
            println!("  {} ({} interactive elements, {} forms) in {}", comp.name, comp.interactive_elements.len(), comp.forms.len(), &file_path);
            all_components.push(comp);
        }
    }

    if all_components.is_empty() {
        println!("  No UI components detected.");
        return Ok(());
    }

    let test_content = wrkr_proof::generate_ui_tests(&all_components, &base_url);
    let out_dir = output.map(PathBuf::from).unwrap_or_else(|| root.join("tests"));
    std::fs::create_dir_all(&out_dir)?;

    let target = out_dir.join("wrkr_ui.spec.ts");
    std::fs::write(&target, &test_content)?;
    println!();
    println!("Generated UI tests for {} components -> {}", all_components.len(), target.display());
    Ok(())
}

async fn cmd_scan(path: Option<PathBuf>, json_output: bool, force: bool) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);

    let ignored_dirs = config.ignored_dirs();
    let ignored_files = config.ignored_files();
    let ignored_exts = config.ignored_extensions();
    let rules = IgnoreRules { dirs: &ignored_dirs, files: &ignored_files, extensions: &ignored_exts };
    let manifests = collect_manifests(&root, &rules);

    if manifests.is_empty() {
        if json_output {
            println!("{{\"manifests\": 0, \"dependencies\": 0, \"vulnerabilities\": []}}");
        } else {
            println!("wrkr scan — no manifest files found (Cargo.toml, package.json, requirements.txt, go.mod, Pipfile)");
        }
        return Ok(());
    }

    let mut all_deps: Vec<(String, String, String, String)> = Vec::new(); // (ecosystem, name, version, manifest)
    for manifest in &manifests {
        match std::fs::read_to_string(manifest) {
            Ok(content) => {
                match wrkr_parser::parse_manifest(manifest, &content) {
                    Ok(deps) => {
                        let rel_manifest = manifest
                            .strip_prefix(&root)
                            .map(|p| p.to_string_lossy().to_string())
                            .unwrap_or_else(|_| manifest.to_string_lossy().to_string());
                        for dep in deps {
                            all_deps.push((
                                dep.ecosystem,
                                dep.name,
                                dep.version,
                                rel_manifest.clone(),
                            ));
                        }
                    }
                    Err(e) => tracing::warn!(file = %manifest.display(), err = %e, "manifest parse failed"),
                }
            }
            Err(e) => tracing::warn!(file = %manifest.display(), err = %e, "failed to read manifest"),
        }
    }

    if all_deps.is_empty() {
        if json_output {
            println!("{{\"manifests\": {}, \"dependencies\": 0, \"vulnerabilities\": []}}", manifests.len());
        } else {
            println!("wrkr scan — {} manifest(s) found, 0 dependencies extracted", manifests.len());
        }
        return Ok(());
    }

    let cache_dir = root.join(".wrkr");
    std::fs::create_dir_all(&cache_dir)?;

    // Deduplicate before sending to OSV — monorepos list the same dep many times
    let mut seen = std::collections::HashSet::new();
    let batch: Vec<(String, String, String)> = all_deps
        .iter()
        .filter(|(eco, name, ver, _)| seen.insert(format!("{}:{}:{}", eco, name, ver)))
        .map(|(eco, name, ver, _)| (eco.clone(), name.clone(), ver.clone()))
        .collect();

    eprintln!("wrkr: scanning {} unique deps ({} total from {} manifests)", batch.len(), all_deps.len(), manifests.len());

    let mut client = wrkr_models::OsvClient::new(&cache_dir);
    let results = client.check_batch(&batch, force).await;

    let manifest_by_package: std::collections::HashMap<String, String> = all_deps
        .iter()
        .map(|(_, name, _, m)| (name.clone(), m.clone()))
        .collect();

    let mut vulns: Vec<serde_json::Value> = Vec::new();
    for (package, vuln_list) in &results {
        let manifest = manifest_by_package.get(package).cloned().unwrap_or_else(|| "unknown".to_string());
        for v in vuln_list {
            vulns.push(serde_json::json!({
                "id": v.id,
                "package": package,
                "ecosystem": v.ecosystem,
                "version": all_deps.iter().find(|(_, n, _, _)| n == package).map(|(_, _, ver, _)| ver).unwrap_or(&"*".to_string()),
                "severity": v.severity,
                "summary": v.summary,
                "manifest_file": manifest,
            }));
        }
    }

    vulns.sort_by(|a, b| {
        let sev_order = |s: &str| match s.to_uppercase().as_str() {
            "CRITICAL" => 0,
            "HIGH" => 1,
            "MEDIUM" => 2,
            _ => 3,
        };
        sev_order(a["severity"].as_str().unwrap_or(""))
            .cmp(&sev_order(b["severity"].as_str().unwrap_or("")))
    });

    if json_output {
        let out = serde_json::json!({
            "manifests": manifests.len(),
            "dependencies": all_deps.len(),
            "vulnerabilities": vulns,
        });
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        println!("wrkr scan — {} manifest(s), {} dependencies", manifests.len(), all_deps.len());
        if vulns.is_empty() {
            println!("  No known vulnerabilities found.");
        } else {
            println!("  {} vulnerability(s) found:\n", vulns.len());
            for v in &vulns {
                let sev = v["severity"].as_str().unwrap_or("?");
                let pkg = v["package"].as_str().unwrap_or("?");
                let id = v["id"].as_str().unwrap_or("?");
                let summary = v["summary"].as_str().unwrap_or("").chars().take(80).collect::<String>();
                let manifest = v["manifest_file"].as_str().unwrap_or("?");
                println!("    {} | {} | {} | {}", sev, pkg, id, manifest);
                if !summary.is_empty() {
                    println!("      {}", summary);
                }
            }
        }
    }
    Ok(())
}

fn cmd_ci(
    path: Option<PathBuf>,
    budget: usize,
    sarif: Option<PathBuf>,
    fuzz: bool,
    duration: u64,
) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    info!(root = %root.display(), "wrkr ci — index + analysis + fuzz");

    // 1. Run index
    cmd_index(Some(root.clone()), budget, None, 120, vec![])?;

    // 2. Load graph and run analysis (with self-learning adaptive taint config)
    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");
    let graph = Graph::load(&graph_path, budget)?;
    let mut issues = run_analysis(&root, &graph);

    // 2b. Run L4 cross-file inter-procedural taint analysis (reuses adaptive config)
    let adaptive_config = wrkr_proof::build_adaptive_config(&graph, &root);
    let interproc_issues = wrkr_analyzer::analyze_interproc_with_config(&graph, &root, &adaptive_config);
    issues.extend(interproc_issues);

    // 3. Load persistent proof store
    let proof_path = cache.join("proofs.bin");
    let store = if config.analysis.persist_proofs {
        wrkr_proof::ProofStore::load_or_new(&proof_path)
    } else {
        wrkr_proof::ProofStore::new()
    };

    // 3b. Optionally run fuzz
    if fuzz {
        let graph = Arc::new(graph);
        let oracle = wrkr_proof::CweOracle::new();
        let mut scheduler = wrkr_proof::ProofScheduler::new();
        wrkr_proof::init_statuses(&graph, &store);
        let fuzz_config = wrkr_proof::FuzzConfig {
            working_dir: root.to_string_lossy().to_string(),
            budget: std::time::Duration::from_secs(duration),
            ..Default::default()
        };
        let results = wrkr_proof::run_proof_pass(&graph, &store, &mut scheduler, &oracle, &fuzz_config);
        for result in &results {
            let crash_issues = wrkr_proof::sarif::crashes_to_issues(&graph, &result.crashes);
            issues.extend(crash_issues);
        }
    }

    // 4. Filter by repo memory suppressions
    let repo_mem = wrkr_proof::load_repo_memory(&root);
    issues.retain(|issue| {
        !repo_mem.is_suppressed(&issue.code, &issue.file, issue.line)
    });

    // 5. Filter by disabled rules from config
    if !config.analysis.disabled_rules.is_empty() {
        issues.retain(|issue| {
            !config.analysis.disabled_rules.iter().any(|r| issue.code == *r)
        });
    }

    // 6. Build SARIF report
    let report = wrkr_proof::sarif::from_issues(&issues);
    let json = wrkr_proof::sarif::to_json(&report);

    if let Some(sarif_path) = &sarif {
        std::fs::write(sarif_path, &json)?;
        info!(path = %sarif_path.display(), issues = issues.len(), "SARIF written");
    } else {
        println!("{}", json);
    }

    // 7. Save proof store for next run
    if config.analysis.persist_proofs {
        if let Err(e) = store.save(&proof_path) {
            tracing::warn!(err = %e, "failed to save proof store");
        }
    }

    // 8. Update repo memory with project stats and aggregate to user memory
    let mut repo_mem = wrkr_proof::load_repo_memory(&root);
    repo_mem.observe("last_ci_run", &chrono_timestamp());
    repo_mem.observe("total_findings", &issues.len().to_string());
    let _ = wrkr_proof::save_repo_memory(&root, &repo_mem);
    let _ = wrkr_proof::aggregate_to_user(&repo_mem, &root.to_string_lossy());

    // 9. Exit 1 if high-severity (Error) issues
    let fail_threshold = match config.analysis.fail_on.as_str() {
        "error" => wrkr_core::issue::Severity::Error,
        "warning" => wrkr_core::issue::Severity::Warning,
        "info" | "hint" => wrkr_core::issue::Severity::Info,
        _ => wrkr_core::issue::Severity::Error,
    };
    let high_severity = issues
        .iter()
        .any(|i| severity_gte(&i.severity, &fail_threshold));
    if high_severity {
        std::process::exit(1);
    }
    Ok(())
}

fn cmd_benchmark() -> Result<()> {
    println!("wrkr benchmark — running proof engine against test suite");
    println!();

    let result = wrkr_proof::benchmark::run_benchmark();

    println!("Suite: {}", result.suite_name);
    println!("Cases: {}", result.total_cases);
    println!();
    println!("  True positives:  {} (correctly detected vulnerabilities)", result.true_positives);
    println!("  True negatives:  {} (correctly passed safe code)", result.true_negatives);
    println!("  False positives: {} (false alarms)", result.false_positives);
    println!("  False negatives: {} (missed vulnerabilities)", result.false_negatives);
    println!();
    println!("  Precision:       {:.1}%", result.precision * 100.0);
    println!("  Recall:          {:.1}%", result.recall * 100.0);
    println!("  F1 Score:        {:.1}%", result.f1_score * 100.0);
    println!("  Detection Rate:  {:.1}%", result.detection_rate * 100.0);
    println!("  False Pos Rate:  {:.1}%", result.false_positive_rate * 100.0);
    println!("  Elapsed:         {}ms", result.elapsed_ms);

    if result.f1_score >= 0.7 {
        println!();
        println!("  PASS — F1 score is above 70% threshold");
    } else {
        println!();
        println!("  WARN — F1 score below 70% — review missed cases");
    }

    Ok(())
}

struct ModelBundle {
    semantic: Option<wrkr_models::SemanticIndex>,
    intent_classifier: Option<wrkr_context::IntentClassifier>,
    reranker: Option<Arc<wrkr_models::Reranker>>,
}

/// Load models, auto-downloading if missing.
/// All three components (semantic, intent classifier, reranker) share
/// the same underlying embedding model (all-MiniLM-L6-v2).
async fn load_models(graph: &wrkr_core::graph::Graph) -> Option<ModelBundle> {
    if !wrkr_models::setup::is_ready() {
        info!("models not found — downloading automatically");
        println!("  First run: downloading models (~90MB)...");
        match wrkr_models::setup::run().await {
            Ok(()) => info!("models downloaded"),
            Err(e) => {
                tracing::warn!(err = %e, "model download failed — running without semantic search");
                return Some(ModelBundle { semantic: None, intent_classifier: None, reranker: None });
            }
        }
    }

    wrkr_context::tokens::init_tokenizer();

    let sym_data: Vec<(u64, String, String, String, String)> = graph.all_symbols()
        .iter()
        .map(|s| (s.hash, s.fqn.clone(), format!("{:?}", s.kind), s.signature(), s.source()))
        .collect();

    // Build SemanticIndex (consumes first engine)
    let sem = match wrkr_models::ModelManager::init() {
        Ok(m) => {
            info!(status = m.summary(), "models loaded");
            match wrkr_models::SemanticIndex::build(m.embeddings, &sym_data) {
                Ok(idx) => {
                    info!(indexed = idx.len(), "semantic index ready");
                    Some(idx)
                }
                Err(e) => {
                    tracing::warn!(err = %e, "semantic index build failed");
                    None
                }
            }
        }
        Err(e) => {
            tracing::warn!(err = %e, "model init failed");
            return Some(ModelBundle { semantic: None, intent_classifier: None, reranker: None });
        }
    };

    // Build IntentClassifier using a dedicated engine
    let intent_cls = match wrkr_models::ModelManager::init() {
        Ok(mut m) => {
            match wrkr_context::IntentClassifier::init(&mut m.embeddings) {
                Some(cls) => {
                    info!("intent classifier ready (embedding zero-shot)");
                    Some(cls)
                }
                None => {
                    tracing::warn!("intent classifier init failed — using fallback");
                    None
                }
            }
        }
        Err(_) => None,
    };

    // Build Reranker with its own engine + pre-compute all symbol embeddings
    let rnk = match wrkr_models::ModelManager::init() {
        Ok(m2) => {
            let reranker = wrkr_models::Reranker::new(m2.embeddings);

            let rerank_data: Vec<(u64, String)> = sym_data.iter()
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

            match reranker.precompute(&rerank_data) {
                Ok(()) => info!(count = reranker.precomputed_count(), "reranker pre-computed"),
                Err(e) => tracing::warn!(err = %e, "reranker precompute failed"),
            }

            Some(Arc::new(reranker))
        }
        Err(_) => None,
    };

    Some(ModelBundle { semantic: sem, intent_classifier: intent_cls, reranker: rnk })
}

struct IgnoreRules<'a> {
    dirs: &'a [&'a str],
    files: &'a [&'a str],
    extensions: &'a [&'a str],
}

fn collect_files(root: &Path, rules: &IgnoreRules) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect_recursive(root, &mut files, rules);
    files
}

fn collect_manifests(root: &Path, rules: &IgnoreRules) -> Vec<PathBuf> {
    let mut manifests = Vec::new();
    collect_manifests_recursive(root, &mut manifests, rules);
    manifests
}

fn collect_manifests_recursive(dir: &Path, out: &mut Vec<PathBuf>, rules: &IgnoreRules) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') || rules.dirs.contains(&name_str.as_ref()) {
            continue;
        }

        if path.is_dir() {
            collect_manifests_recursive(&path, out, rules);
        } else if wrkr_parser::is_manifest(&path) {
            out.push(path);
        }
    }
}

fn collect_recursive(dir: &Path, out: &mut Vec<PathBuf>, rules: &IgnoreRules) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') || rules.dirs.contains(&name_str.as_ref()) {
            continue;
        }

        if path.is_dir() {
            collect_recursive(&path, out, rules);
        } else if wrkr_parser::Language::from_path(&path).is_some() {
            if rules.files.contains(&name_str.as_ref()) {
                continue;
            }
            if rules.extensions.iter().any(|ext| name_str.ends_with(ext)) {
                continue;
            }
            out.push(path);
        }
    }
}

fn collect_html_files(root: &Path, rules: &IgnoreRules) -> Vec<PathBuf> {
    let mut files = Vec::new();
    collect_html_recursive(root, &mut files, rules);
    files
}

fn collect_html_recursive(dir: &Path, out: &mut Vec<PathBuf>, rules: &IgnoreRules) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };

    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name();
        let name_str = name.to_string_lossy();

        if name_str.starts_with('.') || rules.dirs.contains(&name_str.as_ref()) {
            continue;
        }

        if path.is_dir() {
            collect_html_recursive(&path, out, rules);
        } else if name_str.ends_with(".html") || name_str.ends_with(".htm") {
            if rules.files.contains(&name_str.as_ref()) {
                continue;
            }
            if rules.extensions.iter().any(|ext| name_str.ends_with(ext)) {
                continue;
            }
            out.push(path);
        }
    }
}

/// Run L1-L3 analysis and return all issues (for SARIF).
/// Uses the self-learning inference engine to build an adaptive taint config
/// from the project's actual code, imports, and framework usage.
fn run_analysis(root: &Path, graph: &Graph) -> Vec<wrkr_core::issue::Issue> {
    let taint_config = wrkr_proof::build_adaptive_config(graph, root);
    let files = graph.files_snapshot();
    let mut all_issues = Vec::new();
    for (_file_id, rel_path) in &files {
        let full_path = root.join(rel_path);
        let lang = match wrkr_parser::Language::from_path(&full_path) {
            Some(l) => l,
            None => continue,
        };
        let source = match std::fs::read_to_string(&full_path) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let file_issues = wrkr_analyzer::analyze_file_full(
            &source,
            lang,
            rel_path,
            graph,
            Some(&taint_config),
        );
        all_issues.extend(file_issues);
    }
    all_issues
}

/// Run initial L1-L3 analysis on startup (AST, cross-function, dataflow).
fn run_initial_analysis(state: &AppState, root: &Path) {
    let start = std::time::Instant::now();
    let files = state.graph().files_snapshot();
    let mut total = 0usize;

    for (_file_id, rel_path) in &files {
        let full_path = root.join(rel_path);
        let lang = match wrkr_parser::Language::from_path(&full_path) {
            Some(l) => l,
            None => continue,
        };
        let source = match std::fs::read_to_string(&full_path) {
            Ok(s) => s,
            Err(_) => continue,
        };

        let file_issues = wrkr_analyzer::analyze_file_full(
            &source,
            lang,
            rel_path,
            state.graph().as_ref(),
            Some(&state.taint_config()),
        );
        if !file_issues.is_empty() {
            total += file_issues.len();
            state.issues().set_file(rel_path.clone(), file_issues);
        }
    }

    let elapsed = start.elapsed();
    let [errors, warnings, infos, hints] = state.issues().severity_counts();
    info!(
        total = total,
        errors = errors,
        warnings = warnings,
        infos = infos,
        hints = hints,
        elapsed_ms = elapsed.as_millis() as u64,
        "L1-L3 analysis complete"
    );
}

fn cmd_fuzz(
    path: Option<PathBuf>,
    budget: usize,
    duration: u64,
    json_output: bool,
    sarif: Option<PathBuf>,
) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;
    let config = Config::load(&root);
    let budget = config.merge_budget(budget);

    let cache = wrkr_cache_dir(&root);
    let graph_path = cache.join("graph.bin");

    if !graph_path.exists() {
        anyhow::bail!("no graph found — run `wrkr index` first");
    }

    let graph = Graph::load(&graph_path, budget)?;
    let graph = Arc::new(graph);
    let store = wrkr_proof::ProofStore::new();
    let oracle = wrkr_proof::CweOracle::new();
    let mut scheduler = wrkr_proof::ProofScheduler::new();

    wrkr_proof::init_statuses(&graph, &store);

    let fuzz_config = wrkr_proof::FuzzConfig {
        working_dir: root.to_string_lossy().to_string(),
        budget: std::time::Duration::from_secs(duration),
        ..Default::default()
    };

    if !json_output {
        println!("wrkr fuzz — running proof engine");
        println!("  Symbols: {}", graph.stats().symbols);
        println!("  Functions tracked: {}", store.summary().untested);
        println!();
    }

    let results = wrkr_proof::run_proof_pass(&graph, &store, &mut scheduler, &oracle, &fuzz_config);

    let summary = store.summary();

    if json_output {
        let out = serde_json::json!({
            "proven": summary.proven,
            "failed": summary.failed,
            "untested": summary.untested,
            "stale": summary.stale,
            "total_crashes": summary.total_crashes,
            "total_invariants": summary.total_invariants,
            "avg_coverage": summary.avg_coverage,
            "functions_tested": results.len(),
            "vulnerabilities": 0,
        });
        let json_str = serde_json::to_string_pretty(&out)?;
        let report_path = wrkr_cache_dir(&root).join("wrkr-report.json");
        std::fs::create_dir_all(wrkr_cache_dir(&root))?;
        std::fs::write(&report_path, &json_str)?;
        println!("{}", json_str);
    } else {
        println!("Results:");
        println!("  Proven:     {}", summary.proven);
        println!("  Failed:     {} ({} crashes)", summary.failed, summary.total_crashes);
        println!("  Untested:   {}", summary.untested);
        println!("  Invariants: {}", summary.total_invariants);
        println!("  Avg cover:  {:.1}%", summary.avg_coverage * 100.0);

        // Show concrete bugs
        for result in &results {
            if !result.crashes.is_empty() {
                if let Some(sym) = graph.get(result.symbol_hash) {
                    println!();
                    println!("  BUG: {} ({} crashes)", sym.name, result.crashes.len());
                    for crash in &result.crashes {
                        println!("    Input:  {}", crash.input_display);
                        println!("    Error:  {}", crash.message);
                    }
                }
            }
        }
    }

    // Trace vulnerable paths
    let vuln_paths = wrkr_proof::trace_vuln_paths(&graph, &oracle);
    if !vuln_paths.is_empty() && !json_output {
        println!();
        println!("Vulnerable paths ({}):", vuln_paths.len());
        for vp in &vuln_paths {
            println!("  CWE-{} ({}): {}", vp.cwe_id, vp.cwe_name, vp.chain_names.join(" -> "));
        }
    }

    if let Some(sarif_path) = sarif {
        let mut issues = run_analysis(&root, graph.as_ref());
        for result in &results {
            let crash_issues = wrkr_proof::sarif::crashes_to_issues(graph.as_ref(), &result.crashes);
            issues.extend(crash_issues);
        }
        let report = wrkr_proof::sarif::from_issues(&issues);
        let json = wrkr_proof::sarif::to_json(&report);
        std::fs::write(&sarif_path, json)?;
        info!(path = %sarif_path.display(), issues = issues.len(), "SARIF written");
    }

    Ok(())
}

async fn cmd_proofs(port: u16, json_output: bool) -> Result<()> {
    let url = format!("http://127.0.0.1:{}/wrkr/proof-summary", port);
    let resp = reqwest::get(&url).await.context("wrkr not running?")?;
    let body: serde_json::Value = resp.json().await?;

    if json_output {
        println!("{}", serde_json::to_string(&body)?);
    } else {
        println!("Proof Engine Status:");
        println!("  Proven:     {}", body["proven"].as_u64().unwrap_or(0));
        println!("  Failed:     {}", body["failed"].as_u64().unwrap_or(0));
        println!("  Untested:   {}", body["untested"].as_u64().unwrap_or(0));
        println!("  Stale:      {}", body["stale"].as_u64().unwrap_or(0));
        println!("  Crashes:    {}", body["total_crashes"].as_u64().unwrap_or(0));
        println!("  Invariants: {}", body["total_invariants"].as_u64().unwrap_or(0));
        println!("  Coverage:   {:.1}%", body["avg_coverage"].as_f64().unwrap_or(0.0) * 100.0);
    }

    Ok(())
}

async fn cmd_dast(
    path: Option<PathBuf>,
    budget: usize,
    base_url: String,
    sarif: Option<PathBuf>,
) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;

    info!(root = %root.display(), url = %base_url, "wrkr dast — dynamic application security testing");

    // 1. Index
    cmd_index(Some(root.clone()), budget, None, 120, vec![])?;

    // 2. Load graph, extract routes
    let cache = wrkr_cache_dir(&root);
    let graph = Graph::load(&cache.join("graph.bin"), budget)?;
    let files = graph.files_snapshot();
    let mut all_routes = Vec::new();

    for (_file_id, rel_path) in &files {
        let full_path = root.join(rel_path);
        let lang = match wrkr_parser::Language::from_path(&full_path) {
            Some(l) => l,
            None => continue,
        };
        let content = match std::fs::read_to_string(&full_path) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let mut routes = wrkr_proof::extract_routes(&content, lang, rel_path);
        all_routes.append(&mut routes);
    }

    if all_routes.is_empty() {
        println!("No API routes found.");
        return Ok(());
    }

    println!("Found {} API routes. Testing against {}...\n", all_routes.len(), base_url);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .danger_accept_invalid_certs(true)
        .build()?;

    let mut issues = Vec::new();

    // 3. Run DAST probes against each route
    for route in &all_routes {
        let method = match route.method {
            wrkr_proof::HttpMethod::Get => reqwest::Method::GET,
            wrkr_proof::HttpMethod::Post => reqwest::Method::POST,
            wrkr_proof::HttpMethod::Put => reqwest::Method::PUT,
            wrkr_proof::HttpMethod::Delete => reqwest::Method::DELETE,
            wrkr_proof::HttpMethod::Patch => reqwest::Method::PATCH,
        };

        let url = format!("{}{}", base_url.trim_end_matches('/'), route.path);
        let display_route = format!("{} {}", method, route.path);

        // SQLi probe
        let sqli_payloads = ["' OR '1'='1", "1; DROP TABLE users--", "' UNION SELECT NULL--"];
        for payload in &sqli_payloads {
            let test_url = if method == reqwest::Method::GET {
                if route.params.is_empty() {
                    format!("{}?q={}", url, payload)
                } else {
                    let param = &route.params[0].name;
                    format!("{}?{}={}", url, param, payload)
                }
            } else {
                url.clone()
            };

            let resp = if method == reqwest::Method::GET {
                client.get(&test_url).send().await
            } else {
                let body = if route.params.is_empty() {
                    serde_json::json!({"q": payload})
                } else {
                    let param = &route.params[0].name;
                    serde_json::json!({param: payload})
                };
                client.request(method.clone(), &url)
                    .json(&body)
                    .send().await
            };

            if let Ok(resp) = resp {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                // Check for SQL error indicators in response
                let sql_indicators = ["syntax error", "SQL", "sqlite", "mysql",
                                       "postgresql", "ORA-", "ODBC", "unterminated",
                                       "quoted string", "near \""];
                let body_lower = body.to_lowercase();
                if sql_indicators.iter().any(|i| body_lower.contains(&i.to_lowercase())) {
                    println!("  [CONFIRMED] {} — SQLi response (status {})", display_route, status);
                    issues.push(wrkr_core::issue::Issue {
                        file: route.file_path.clone(),
                        line: route.line,
                        col: 0,
                        end_line: route.line,
                        end_col: 0,
                        severity: wrkr_core::issue::Severity::Error,
                        category: wrkr_core::issue::Category::Security,
                        code: "DIM-DAST-89",
                        message: format!(
                            "[CONFIRMED] SQL injection on {} — server returned SQL error for payload '{}'",
                            display_route, payload
                        ),
                        level: wrkr_core::issue::AnalysisLevel::Runtime,
                        fix: None,
                    });
                    break;
                }
            }
        }

        // XSS probe
        let xss_payload = "<script>alert(1)</script>";
        let test_url = format!("{}?q={}", url, xss_payload);
        if let Ok(resp) = client.get(&test_url).send().await {
            let body = resp.text().await.unwrap_or_default();
            if body.contains(xss_payload) {
                println!("  [CONFIRMED] {} — XSS reflected in response", display_route);
                issues.push(wrkr_core::issue::Issue {
                    file: route.file_path.clone(),
                    line: route.line,
                    col: 0,
                    end_line: route.line,
                    end_col: 0,
                    severity: wrkr_core::issue::Severity::Error,
                    category: wrkr_core::issue::Category::Security,
                    code: "DIM-DAST-79",
                    message: format!(
                        "[CONFIRMED] Reflected XSS on {} — payload echoed unescaped in response",
                        display_route
                    ),
                    level: wrkr_core::issue::AnalysisLevel::Runtime,
                    fix: None,
                });
            }
        }

        // Path traversal probe
        let traversal_payloads = ["../../../etc/passwd", "..\\..\\..\\windows\\system32\\config\\sam"];
        for payload in &traversal_payloads {
            let test_url = format!("{}?path={}", url, payload);
            if let Ok(resp) = client.get(&test_url).send().await {
                let body = resp.text().await.unwrap_or_default();
                if body.contains("root:") || body.contains("[boot loader]") {
                    println!("  [CONFIRMED] {} — Path traversal exploitable", display_route);
                    issues.push(wrkr_core::issue::Issue {
                        file: route.file_path.clone(),
                        line: route.line,
                        col: 0,
                        end_line: route.line,
                        end_col: 0,
                        severity: wrkr_core::issue::Severity::Error,
                        category: wrkr_core::issue::Category::Security,
                        code: "DIM-DAST-22",
                        message: format!(
                            "[CONFIRMED] Path traversal on {} — sensitive file contents returned",
                            display_route
                        ),
                        level: wrkr_core::issue::AnalysisLevel::Runtime,
                        fix: None,
                    });
                    break;
                }
            }
        }

        // SSRF probe
        let ssrf_url = format!("{}?url=http://169.254.169.254/latest/meta-data/", url);
        if let Ok(resp) = client.get(&ssrf_url).send().await {
            let status = resp.status().as_u16();
            let body = resp.text().await.unwrap_or_default();
            if body.contains("ami-id") || body.contains("instance-id") || (status == 200 && body.len() > 10) {
                println!("  [CONFIRMED] {} — SSRF to cloud metadata", display_route);
                issues.push(wrkr_core::issue::Issue {
                    file: route.file_path.clone(),
                    line: route.line,
                    col: 0,
                    end_line: route.line,
                    end_col: 0,
                    severity: wrkr_core::issue::Severity::Error,
                    category: wrkr_core::issue::Category::Security,
                    code: "DIM-DAST-918",
                    message: format!(
                        "[CONFIRMED] SSRF on {} — cloud metadata endpoint reachable",
                        display_route
                    ),
                    level: wrkr_core::issue::AnalysisLevel::Runtime,
                    fix: None,
                });
            }
        }
    }

    // 4. Report
    println!("\n{} routes tested, {} confirmed vulnerabilities", all_routes.len(), issues.len());

    if !issues.is_empty() {
        let report = wrkr_proof::sarif::from_issues(&issues);
        let json = wrkr_proof::sarif::to_json(&report);
        if let Some(sarif_path) = &sarif {
            std::fs::write(sarif_path, &json)?;
            println!("SARIF written to {}", sarif_path.display());
        } else {
            println!("\n{}", json);
        }
    }

    Ok(())
}

fn wrkr_cache_dir(root: &Path) -> PathBuf {
    root.join(".wrkr")
}

fn cmd_memory(
    path: Option<PathBuf>,
    suppressions: bool,
    fp_patterns: bool,
    clear: bool,
) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let root = root.canonicalize().context("invalid path")?;

    if clear {
        let mem_path = root.join(".wrkr").join("memory.json");
        if mem_path.exists() {
            std::fs::remove_file(&mem_path)?;
            println!("Cleared repo memory at {}", mem_path.display());
        } else {
            println!("No repo memory found.");
        }
        return Ok(());
    }

    let mem = wrkr_proof::load_repo_memory(&root);

    if suppressions || (!fp_patterns && !clear) {
        println!("Suppressions ({}):", mem.suppressions.len());
        for s in &mem.suppressions {
            println!("  {} | {:?} | {} | {}", s.rule_id, s.scope, s.file_pattern.as_deref().unwrap_or("*"), s.reason);
        }
    }

    if fp_patterns {
        println!("\nFalse Positive Patterns ({}):", mem.false_positive_patterns.len());
        for p in &mem.false_positive_patterns {
            println!("  {} | dismissals: {} | confidence: {:.0}%", p.rule_id, p.dismiss_count, p.confidence * 100.0);
        }
    }

    println!("\nObservations ({}):", mem.observations.len());
    for o in &mem.observations {
        println!("  {} = {} (seen {} times, confidence {:.0}%)", o.key, o.value, o.observations_count, o.confidence * 100.0);
    }

    println!("\nActions recorded: {}", mem.actions.len());

    Ok(())
}

fn cmd_encrypt(path: Option<PathBuf>) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let wrkr_dir = root.join(".wrkr");

    if !wrkr_dir.exists() {
        println!("No .wrkr/ directory found at {}", root.display());
        return Ok(());
    }

    let key = wrkr_crypto::get_or_create_key()
        .map_err(|e| anyhow::anyhow!("failed to get encryption key: {}", e))?;

    let mut encrypted = 0usize;
    for entry in std::fs::read_dir(&wrkr_dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() {
            match wrkr_crypto::encrypt_file(&path, &key) {
                Ok(()) => {
                    encrypted += 1;
                    println!("  encrypted: {}", path.display());
                }
                Err(e) => eprintln!("  skip {}: {}", path.display(), e),
            }
        }
    }

    println!("\nEncrypted {} files in {}", encrypted, wrkr_dir.display());
    println!("Key stored in OS keychain (service: wrkr)");
    Ok(())
}

fn cmd_decrypt(path: Option<PathBuf>) -> Result<()> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    let wrkr_dir = root.join(".wrkr");

    if !wrkr_dir.exists() {
        println!("No .wrkr/ directory found at {}", root.display());
        return Ok(());
    }

    let key = wrkr_crypto::get_or_create_key()
        .map_err(|e| anyhow::anyhow!("failed to get encryption key: {}", e))?;

    let mut decrypted = 0usize;
    for entry in std::fs::read_dir(&wrkr_dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_file() {
            match wrkr_crypto::decrypt_file(&path, &key) {
                Ok(()) => {
                    decrypted += 1;
                    println!("  decrypted: {}", path.display());
                }
                Err(e) => eprintln!("  skip {}: {}", path.display(), e),
            }
        }
    }

    println!("\nDecrypted {} files in {}", decrypted, wrkr_dir.display());
    Ok(())
}

fn cmd_activate(key: &str) -> Result<()> {
    let api_base = std::env::var("WRKR_API_URL")
        .unwrap_or_else(|_| "https://api.thewrkr.com".to_string());
    let license = wrkr_license::activate(key, &api_base)?;
    println!("License activated!");
    println!("  Tier:       {}", license.tier);
    println!("  Machine ID: {}", license.machine_id);
    if let Some(exp) = license.expires_at {
        println!("  Expires:    {}", exp.format("%Y-%m-%d"));
    }
    println!("\nAll {} features are now unlocked.", license.tier);
    Ok(())
}

fn cmd_license() -> Result<()> {
    let license = wrkr_license::load_license();
    println!("wrkr license status");
    println!("  Tier:           {}", license.tier);
    println!("  Machine ID:     {}", license.machine_id);
    println!("  Effective tier: {}", license.effective_tier());
    if let Some(email) = &license.user_email {
        println!("  Email:          {email}");
    }
    if let Some(org) = &license.org_id {
        println!("  Org:            {org}");
    }
    if let Some(exp) = license.expires_at {
        println!("  Expires:        {}", exp.format("%Y-%m-%d"));
        if license.is_expired() {
            if license.is_in_grace_period() {
                println!("  Status:         EXPIRED (grace period active)");
            } else {
                println!("  Status:         EXPIRED");
            }
        } else {
            println!("  Status:         active");
        }
    } else {
        println!("  Expires:        never (free tier)");
    }
    if let Some(remaining) = license.remaining_ci_scans() {
        println!("  CI scans left:  {remaining}/month");
    }
    println!("\nUpgrade at https://thewrkr.com/pricing");
    Ok(())
}

fn cmd_license_import(file: &str) -> Result<()> {
    let path = std::path::Path::new(file);
    if !path.exists() {
        anyhow::bail!("license file not found: {}", file);
    }

    match wrkr_license::import_license_file(path) {
        Ok(lic) => {
            println!("License imported successfully!");
            println!("  Tier:       {}", lic.tier);
            println!("  Machine:    {}", lic.machine_id);
            if let Some(email) = &lic.user_email {
                println!("  Email:      {email}");
            }
            if let Some(exp) = lic.expires_at {
                println!("  Expires:    {}", exp.format("%Y-%m-%d"));
            }
            println!("\nLicense is now active.");
            Ok(())
        }
        Err(e) => {
            anyhow::bail!("Failed to import license: {}", e);
        }
    }
}

async fn cmd_login() -> Result<()> {
    let api_base = std::env::var("WRKR_API_URL")
        .unwrap_or_else(|_| "https://api.thewrkr.com".to_string());

    // Check if already logged in
    if let Some(creds) = wrkr_license::load_auth_token() {
        if !creds.is_expired() {
            println!("Already logged in as {}", creds.email);
            println!("  UID: {}", creds.uid);
            println!("\nTo switch accounts, run `wrkr logout` first.");
            return Ok(());
        }
    }

    // Start a tiny local HTTP server to receive the callback
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let callback_port = listener.local_addr()?.port();
    let callback_url = format!("http://127.0.0.1:{}/callback", callback_port);

    // The login URL points to our cloud UI which handles Firebase Auth
    // and redirects back with the token
    let login_url = format!("{}/auth/login?callback={}", api_base, urlencoded(&callback_url));

    println!("wrkr login — opening browser for authentication");
    println!();
    println!("If the browser doesn't open, visit this URL:");
    println!("  {}", login_url);
    println!();
    println!("Waiting for authentication...");

    // Try to open browser
    let _ = open_browser(&login_url);

    // Wait for callback with timeout
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(300),
        wait_for_auth_callback(listener),
    ).await;

    match result {
        Ok(Ok(creds)) => {
            // Validate the token against the cloud API and update license
            let machine_id = wrkr_license::generate_machine_id();
            match wrkr_license::License::validate_remote(&creds.id_token, &machine_id, &api_base).await {
                Ok(lic) => {
                    println!("Logged in as {}", creds.email);
                    println!("  Tier:       {}", lic.tier);
                    println!("  Machine ID: {}", lic.machine_id);
                    if let Some(exp) = lic.expires_at {
                        println!("  Expires:    {}", exp.format("%Y-%m-%d"));
                    }
                    println!();
                    if lic.tier == wrkr_license::Tier::Free {
                        println!("You're on the free tier. Upgrade at https://thewrkr.com/pricing");
                    } else {
                        println!("All {} features are active.", lic.tier);
                    }
                }
                Err(e) => {
                    warn!("license validation failed: {e} — saved credentials anyway");
                    println!("Logged in as {} (offline mode — license will validate on next sync)", creds.email);
                }
            }
            wrkr_license::save_auth_token(&creds)?;
        }
        Ok(Err(e)) => {
            anyhow::bail!("authentication failed: {e}");
        }
        Err(_) => {
            anyhow::bail!("authentication timed out (5 minutes). Try again.");
        }
    }

    Ok(())
}

async fn wait_for_auth_callback(
    listener: tokio::net::TcpListener,
) -> Result<wrkr_license::AuthCredentials> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let (mut socket, _) = listener.accept().await?;
    let mut buf = vec![0u8; 8192];
    let n = socket.read(&mut buf).await?;
    let request = String::from_utf8_lossy(&buf[..n]);

    // Parse the GET request for query params
    let first_line = request.lines().next().unwrap_or("");
    let path = first_line.split_whitespace().nth(1).unwrap_or("/");

    let success_html = r#"HTTP/1.1 200 OK
Content-Type: text/html

<!DOCTYPE html><html><body style="background:#0a0a0f;color:#e0e0e8;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h1 style="color:#7c5cff">wrkr</h1><p>Authentication successful. You can close this tab.</p></div>
</body></html>"#;

    let error_html = r#"HTTP/1.1 400 Bad Request
Content-Type: text/html

<!DOCTYPE html><html><body style="background:#0a0a0f;color:#ff6b6b;font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
<div style="text-align:center"><h1>Authentication Failed</h1><p>Please try again with `wrkr login`</p></div>
</body></html>"#;

    if let Some(query) = path.split('?').nth(1) {
        let params: std::collections::HashMap<&str, &str> = query
            .split('&')
            .filter_map(|p| {
                let mut parts = p.splitn(2, '=');
                Some((parts.next()?, parts.next()?))
            })
            .collect();

        if let (Some(id_token), Some(refresh_token), Some(email), Some(uid)) = (
            params.get("id_token"),
            params.get("refresh_token"),
            params.get("email"),
            params.get("uid"),
        ) {
            let creds = wrkr_license::AuthCredentials {
                id_token: urldecoded(id_token),
                refresh_token: urldecoded(refresh_token),
                email: urldecoded(email),
                uid: urldecoded(uid),
                expires_at: chrono::Utc::now() + chrono::Duration::hours(1),
            };
            socket.write_all(success_html.as_bytes()).await?;
            socket.flush().await?;
            return Ok(creds);
        }
    }

    socket.write_all(error_html.as_bytes()).await?;
    socket.flush().await?;
    anyhow::bail!("no credentials received in callback")
}

fn urlencoded(s: &str) -> String {
    s.replace(':', "%3A").replace('/', "%2F").replace('?', "%3F").replace('=', "%3D").replace('&', "%26")
}

fn urldecoded(s: &str) -> String {
    s.replace("%3A", ":").replace("%2F", "/").replace("%3F", "?").replace("%3D", "=").replace("%26", "&").replace("%40", "@").replace("+", " ").replace("%20", " ")
}

fn open_browser(url: &str) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open").arg(url).spawn()?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open").arg(url).spawn()?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd").args(["/c", "start", url]).spawn()?;
    }
    Ok(())
}

fn cmd_logout() -> Result<()> {
    match wrkr_license::load_auth_token() {
        Some(creds) => {
            wrkr_license::clear_auth_token()?;
            println!("Logged out from {}", creds.email);
            println!("Local data is preserved. License reverted to cached state.");
        }
        None => {
            println!("Not logged in.");
        }
    }
    Ok(())
}

async fn cmd_sync(port: u16) -> Result<()> {
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();

    let resp = client.get(format!("{base}/wrkr/status")).send().await
        .context("wrkr proxy is not running — start it with `wrkr start`")?;
    let status: serde_json::Value = resp.json().await?;
    println!("Sync: connected to local proxy (port {port})");
    println!("  Symbols: {}", status.get("symbols").unwrap_or(&serde_json::json!(0)));
    println!("  Files:   {}", status.get("files").unwrap_or(&serde_json::json!(0)));

    println!("\nPushing results to cloud…");
    let sync_resp = client.post(format!("{base}/wrkr/sync"))
        .header("content-type", "application/json")
        .body("{}")
        .send()
        .await
        .context("failed to call sync endpoint on local proxy")?;
    let sync_result: serde_json::Value = sync_resp.json().await?;

    if let Some(err) = sync_result.get("error").and_then(|v| v.as_str()) {
        eprintln!("Sync failed: {err}");
        eprintln!("Ensure WRKR_CLOUD_TOKEN is set and the cloud endpoint is reachable.");
        std::process::exit(1);
    }

    println!("Sync complete.");
    if let Some(url) = sync_result.get("dashboard_url").and_then(|v| v.as_str()) {
        println!("View results at: {url}");
    }
    Ok(())
}

// ─── Pentest ────────────────────────────────────────────────────────────────

fn cmd_pentest(
    path: Option<PathBuf>, budget: usize, url: Option<String>,
    remediate: bool, timeout: u64, json: bool, stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat))?;

    let config = wrkr_proof::PentestConfig {
        target_url: url.clone(),
        target_files: vec![],
        agents: vec![
            wrkr_proof::AgentKind::Recon,
            wrkr_proof::AgentKind::Injection,
            wrkr_proof::AgentKind::AuthBypass,
            wrkr_proof::AgentKind::IDOR,
            wrkr_proof::AgentKind::PathTraversal,
            wrkr_proof::AgentKind::SSRF,
            wrkr_proof::AgentKind::XSS,
            wrkr_proof::AgentKind::Deserialization,
            wrkr_proof::AgentKind::RateLimitBypass,
            wrkr_proof::AgentKind::MassAssignment,
        ],
        budget_secs: timeout,
        auth: None,
        scope: wrkr_proof::ScopeConfig::default(),
        auto_remediate: remediate,
        project_root: Some(root.clone()),
    };

    let result = wrkr_proof::run_pentest(&graph, &config);

    if json {
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }

    println!("\n{}", BOLD);
    println!("  wrkr pentest{}", RESET);
    println!("  ─────────────────────────────────");
    if let Some(ref u) = url {
        println!("  Mode:      Static + Live DAST");
        println!("  Target:    {u}");
    } else {
        println!("  Mode:      Static analysis");
    }
    println!("  Agents:    {}", result.agents_run);
    println!("  Payloads:  {}", result.total_payloads);
    println!("  Time:      {:.1}s", result.elapsed_ms as f64 / 1000.0);
    println!();

    let crit = result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Critical)).count();
    let high = result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::High)).count();
    let med = result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Medium)).count();
    let low = result.findings.iter().filter(|f| matches!(f.severity, wrkr_proof::FindingSeverity::Low)).count();
    let validated = result.findings.iter().filter(|f| f.validated).count();

    if crit > 0 { println!("  {RED}Critical:  {crit}{RESET}"); }
    if high > 0 { println!("  {RED}High:      {high}{RESET}"); }
    if med > 0 { println!("  {YELLOW}Medium:    {med}{RESET}"); }
    if low > 0 { println!("  Low:       {low}"); }
    println!("  Validated: {GREEN}{validated}{RESET}/{}", result.findings.len());
    println!();

    if !result.recon.technologies.is_empty() {
        println!("  Tech stack: {}", result.recon.technologies.join(", "));
    }
    println!("  Routes: {} | Auth: {} | Sinks: {}",
        result.recon.routes.len(), result.recon.auth_endpoints.len(), result.recon.data_sinks.len());
    println!();

    for f in &result.findings {
        let sev_color = match f.severity {
            wrkr_proof::FindingSeverity::Critical | wrkr_proof::FindingSeverity::High => RED,
            wrkr_proof::FindingSeverity::Medium => YELLOW,
            _ => "",
        };
        let val = if f.validated { format!(" {GREEN}✓ VALIDATED{RESET}") } else { String::new() };
        println!("  {sev_color}{:?}{RESET} {}{val}", f.severity, f.title);
        if let Some(ref file) = f.file {
            println!("    {}:{}", file, f.line.unwrap_or(0));
        }
        println!("    Agent: {} | CWE-{} | {}", f.agent.as_str(), f.cwe_id.unwrap_or(0), f.owasp);
        println!("    Payload: {}", f.evidence.payload);
        println!("    Proof: {}", f.evidence.proof);
        if let Some(ref rem) = f.remediation {
            println!("    {GREEN}Fix: {rem}{RESET}");
        }
        println!();
    }

    if !result.remediation_patches.is_empty() {
        println!("  {BOLD}Remediation Patches{RESET}");
        for p in &result.remediation_patches {
            println!("    {} ({})", p.finding_id, p.file);
            for line in p.description.lines().take(3) {
                println!("      {line}");
            }
            println!();
        }
    }

    if crit > 0 || high > 0 {
        watchdog.cancel();
        std::process::exit(1);
    }
    watchdog.cancel();
    Ok(())
}

// ─── Quality Gate ───────────────────────────────────────────────────────────

fn cmd_gate(path: Option<PathBuf>, budget: usize, min_grade: String, json: bool, stall_timeout: u64) -> Result<()> {
    let root = resolve_root(path)?;
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat.clone()))?;
    let issues = wrkr_core::issue::IssueStore::new();

    let all_syms = graph.all_symbols();
    let gate_progress = wrkr_core::ProgressTracker::with_heartbeat(
        "analyze", all_syms.len() as u64, make_sink(), Some(heartbeat),
    );

    let mut issue_count = 0usize;
    let mut batch: std::collections::HashMap<String, Vec<wrkr_core::issue::Issue>> = std::collections::HashMap::new();
    for sym in &all_syms {
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let source = sym.source();
        gate_progress.inc();
        if source.is_empty() { continue; }
        if let Some(lang) = wrkr_parser::Language::from_path(std::path::Path::new(&file)) {
            let file_issues = wrkr_analyzer::analyze_file(&source, lang, &file);
            issue_count += file_issues.len();
            batch.entry(file).or_default().extend(file_issues);
        }
    }
    gate_progress.finish();
    issues.set_batch(batch);

    let thresholds = wrkr_proof::GateThresholds::default();
    let functions = graph.all_symbols().iter()
        .filter(|s| matches!(s.kind, wrkr_core::symbol::Kind::Function | wrkr_core::symbol::Kind::Method))
        .count();
    let design_fidelity = wrkr_proof::design_average_fidelity_score(&root);

    let result = wrkr_proof::evaluate_quality_gate(&issues, &thresholds, functions, 0, 0, design_fidelity);

    if json {
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }

    let grade_color = match format!("{:?}", result.grade).as_str() {
        "A" => GREEN,
        "B" => GREEN,
        "C" => YELLOW,
        "D" => YELLOW,
        _ => RED,
    };

    println!("\n{BOLD}  wrkr quality gate{RESET}");
    println!("  ─────────────────────────────────");
    println!("  Grade:  {grade_color}{}{:?}{RESET}", BOLD, result.grade);
    println!("  Score:  {:.0}/100", result.score);
    println!("  Issues: {}", issue_count);
    println!();

    let mut cats: Vec<_> = result.category_scores.iter().collect();
    cats.sort_by(|a, b| a.0.cmp(b.0));
    for (name, cat) in &cats {
        let color = if cat.score >= 80.0 { GREEN } else if cat.score >= 50.0 { YELLOW } else { RED };
        let total = cat.error_count + cat.warning_count + cat.info_count;
        println!("    {color}{:>20}: {:.0}/100{RESET} ({} issues)", name, cat.score, total);
    }
    println!();

    let grade_str = format!("{:?}", result.grade);
    let min = min_grade.to_uppercase();
    let grade_rank = |g: &str| match g { "A" => 5, "B" => 4, "C" => 3, "D" => 2, _ => 1 };

    if grade_rank(&grade_str) < grade_rank(&min) {
        watchdog.cancel();
        println!("  {RED}FAIL: grade {:?} is below minimum {}{RESET}", result.grade, min);
        std::process::exit(1);
    } else {
        println!("  {GREEN}PASS: grade {:?} meets minimum {}{RESET}", result.grade, min);
    }
    watchdog.cancel();
    Ok(())
}

// ─── SBOM ───────────────────────────────────────────────────────────────────

fn cmd_sbom(path: Option<PathBuf>, output: Option<PathBuf>) -> Result<()> {
    let root = resolve_root(path)?;
    let deps = collect_deps_for_sbom(&root)?;
    let project_name = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "project".to_string());
    let sbom = wrkr_proof::generate_sbom(&project_name, "0.1.0", &deps);
    let json_str = serde_json::to_string_pretty(&sbom)?;

    if let Some(out) = output {
        std::fs::write(&out, &json_str)?;
        println!("SBOM written to {} ({} components)", out.display(), sbom.components.len());
    } else {
        println!("{json_str}");
    }
    Ok(())
}

fn collect_deps_for_sbom(root: &Path) -> Result<Vec<wrkr_proof::DepInput>> {
    let mut deps = Vec::new();
    for entry in walkdir_manifests(root) {
        let content = std::fs::read_to_string(&entry)?;
        if let Ok(parsed) = wrkr_parser::parse_manifest(&entry, &content) {
            for d in parsed {
                deps.push(wrkr_proof::DepInput {
                    name: d.name,
                    version: d.version,
                    ecosystem: d.ecosystem,
                    license: None,
                    dev_only: d.dev_only,
                });
            }
        }
    }
    Ok(deps)
}

fn walkdir_manifests(root: &Path) -> Vec<PathBuf> {
    let mut result = Vec::new();
    let skip = ["node_modules", "target", ".git", "vendor", "venv", ".venv", "__pycache__"];
    fn walk(dir: &Path, result: &mut Vec<PathBuf>, skip: &[&str]) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                if !skip.contains(&name.as_str()) {
                    walk(&path, result, skip);
                }
            } else if wrkr_parser::is_manifest(&path) {
                result.push(path);
            }
        }
    }
    walk(root, &mut result, &skip);
    result
}

// ─── Secrets ────────────────────────────────────────────────────────────────

fn cmd_secrets(path: Option<PathBuf>, budget: usize, json: bool, stall_timeout: u64) -> Result<()> {
    let root = resolve_root(path)?;
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat))?;

    let mut ast_secrets = Vec::new();
    for sym in graph.all_symbols() {
        let file = graph.file_path(sym.file_id).unwrap_or_default();
        let source = sym.source();
        if source.is_empty() { continue; }
        if let Some(lang) = wrkr_parser::Language::from_path(std::path::Path::new(&file)) {
            let findings = wrkr_proof::detect_secrets(&source, lang, &file);
            for f in findings {
                ast_secrets.push(serde_json::json!({
                    "kind": format!("{:?}", f.kind),
                    "variable": f.variable_name,
                    "preview": f.value_preview,
                    "line": f.line,
                    "confidence": format!("{:?}", f.confidence),
                    "file": f.file_path,
                }));
            }
        }
    }

    let fs_raw = wrkr_proof::scan_filesystem_secrets(&root);
    let fs_secrets: Vec<serde_json::Value> = fs_raw.iter().map(|f| serde_json::json!({
        "kind": format!("{:?}", f.kind),
        "variable": f.variable_name,
        "preview": f.value_preview,
        "line": f.line,
        "confidence": format!("{:?}", f.confidence),
        "file": f.file_path,
    })).collect();

    if json {
        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "code_secrets": ast_secrets.len(),
            "file_secrets": fs_secrets.len(),
            "code_findings": ast_secrets,
            "file_findings": fs_secrets,
        }))?);
        return Ok(());
    }

    println!("\n{BOLD}  wrkr secrets scan{RESET}");
    println!("  ─────────────────────────────────");
    let total = ast_secrets.len() + fs_raw.len();
    let color = if total > 0 { RED } else { GREEN };
    println!("  Code secrets: {color}{}{RESET}", ast_secrets.len());
    println!("  File secrets: {color}{}{RESET}", fs_raw.len());
    println!();

    for s in &ast_secrets {
        println!("  {RED}{}{RESET} {} = \"{}\"",
            s.get("kind").and_then(|k| k.as_str()).unwrap_or("?"),
            s.get("variable").and_then(|v| v.as_str()).unwrap_or("?"),
            s.get("preview").and_then(|p| p.as_str()).unwrap_or("?"));
        println!("    {}:{} ({})",
            s.get("file").and_then(|f| f.as_str()).unwrap_or("?"),
            s.get("line").unwrap_or(&serde_json::json!(0)),
            s.get("confidence").and_then(|c| c.as_str()).unwrap_or("?"));
        println!();
    }
    for s in &fs_raw {
        println!("  {RED}{:?}{RESET} {} = \"{}\"", s.kind, s.variable_name, s.value_preview);
        println!("    {}:{} ({:?})", s.file_path, s.line, s.confidence);
        println!();
    }

    watchdog.cancel();
    if total > 0 { std::process::exit(1); }
    Ok(())
}

// ─── Licenses ───────────────────────────────────────────────────────────────

fn cmd_licenses(path: Option<PathBuf>, json: bool) -> Result<()> {
    let root = resolve_root(path)?;
    let deps = collect_deps_for_sbom(&root)?;

    let mut high = 0u32;
    let mut medium = 0u32;
    let mut low = 0u32;
    let mut unknown = 0u32;

    let mut results = Vec::new();
    for d in &deps {
        let risk = wrkr_proof::classify_license_risk(d.license.as_deref().unwrap_or(""));
        match format!("{:?}", risk).as_str() {
            "High" => high += 1,
            "Medium" => medium += 1,
            "Low" => low += 1,
            _ => unknown += 1,
        }
        results.push(serde_json::json!({
            "name": d.name, "version": d.version, "license": d.license,
            "risk": format!("{:?}", risk), "ecosystem": d.ecosystem,
        }));
    }

    if json {
        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "dependencies": results,
            "risk_summary": { "high": high, "medium": medium, "low": low, "unknown": unknown },
        }))?);
        return Ok(());
    }

    println!("\n{BOLD}  wrkr license scan{RESET}");
    println!("  ─────────────────────────────────");
    println!("  Dependencies: {}", deps.len());
    if high > 0 { println!("  {RED}High risk:   {high}{RESET}"); }
    if medium > 0 { println!("  {YELLOW}Medium risk: {medium}{RESET}"); }
    println!("  {GREEN}Low risk:    {low}{RESET}");
    if unknown > 0 { println!("  Unknown:     {unknown}"); }

    if high > 0 { std::process::exit(1); }
    Ok(())
}

// ─── Test Impact Engine ─────────────────────────────────────────────────────

fn cmd_impact(
    path: Option<PathBuf>, budget: usize, changed: bool,
    generate: bool, output: Option<String>, json: bool, coverage: bool, stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat.clone()))?;

    let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
    let coverage_cache = if coverage {
        let project_root = root.to_string_lossy();
        Some(wrkr_proof::test_impact::build_coverage_cache(&matrix, &graph, &project_root))
    } else {
        None
    };
    let gaps = wrkr_proof::test_impact::analyze_gaps(
        &matrix,
        coverage_cache.as_ref(),
    );
    let summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&graph));

    let coverage_pct = summary.coverage_ratio * 100.0;

    if json {
        let gap_list: Vec<serde_json::Value> = gaps.iter().map(|g| {
            serde_json::json!({
                "surface": g.surface.name,
                "fqn": g.surface.fqn,
                "file": g.surface.file_path,
                "kind": format!("{:?}", g.gap_kind),
                "severity": format!("{:?}", g.severity),
                "description": g.description,
            })
        }).collect();

        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "total_surfaces": summary.total_surfaces,
            "tested": summary.tested_surfaces,
            "untested": summary.untested_surfaces,
            "coverage_percent": coverage_pct,
            "total_gaps": summary.total_gaps,
            "critical_gaps": summary.critical_gaps,
            "health_grade": summary.health_grade.to_string(),
            "gaps": gap_list,
        }))?);

        if generate {
            let result = wrkr_proof::test_orchestrator::generate_tests_for_gaps(&gaps, None);
            let gen_list: Vec<serde_json::Value> = result.generated_tests.iter().map(|t| {
                serde_json::json!({
                    "file": t.file_path,
                    "tests": t.test_count,
                    "lang": format!("{:?}", t.lang),
                })
            }).collect();
            println!("{}", serde_json::to_string_pretty(&serde_json::json!({
                "generated_files": gen_list,
                "total_tests": result.test_count,
                "surfaces_covered": result.surfaces_covered,
            }))?);
        }
    } else {
        println!("\n{BOLD}  wrkr test impact{RESET}");
        println!("  ─────────────────────────────────");
        println!("  Total surfaces: {}", summary.total_surfaces);
        println!("  Tested:         {GREEN}{}{RESET}", summary.tested_surfaces);
        println!("  Untested:       {}", if summary.untested_surfaces > 0 { format!("{RED}{}{RESET}", summary.untested_surfaces) } else { "0".into() });
        println!("  Coverage:       {:.1}%", coverage_pct);
        println!("  Health grade:   {}", summary.health_grade);
        println!("  Total gaps:     {}", summary.total_gaps);
        if summary.critical_gaps > 0 {
            println!("  {RED}Critical gaps: {}{RESET}", summary.critical_gaps);
        }
        println!();

        for (kind_name, ks) in &summary.by_kind {
            println!("  {:12} {} surfaces, {} tested, {:.0}% coverage",
                kind_name, ks.total, ks.tested, ks.coverage_ratio * 100.0);
        }
        println!();

        let critical_gaps: Vec<_> = gaps.iter()
            .filter(|g| matches!(g.severity, wrkr_proof::test_impact::GapSeverity::Critical | wrkr_proof::test_impact::GapSeverity::High))
            .take(20)
            .collect();

        if !critical_gaps.is_empty() {
            println!("  {BOLD}Top priority gaps:{RESET}");
            for g in &critical_gaps {
                let sev = match g.severity {
                    wrkr_proof::test_impact::GapSeverity::Critical => format!("{RED}CRIT{RESET}"),
                    wrkr_proof::test_impact::GapSeverity::High => format!("{RED}HIGH{RESET}"),
                    _ => format!("{:?}", g.severity),
                };
                println!("  [{}] {} — {} ({})", sev, g.surface.name, g.description, g.surface.file_path);
            }
            println!();
        }

        if generate {
            let result = wrkr_proof::test_orchestrator::generate_tests_for_gaps(&gaps, None);
            println!("  {BOLD}Generated tests:{RESET}");
            println!("  Files:    {}", result.generated_tests.len());
            println!("  Tests:    {}", result.test_count);
            println!("  Surfaces: {}", result.surfaces_covered);
            println!();

            let out_dir = output.as_deref().unwrap_or("wrkr-generated-tests");
            let out_path = root.join(out_dir);
            if let Err(e) = std::fs::create_dir_all(&out_path) {
                warn!("Failed to create output dir: {}", e);
            } else {
                for test in &result.generated_tests {
                    let rel = test.file_path.strip_prefix('/').unwrap_or(&test.file_path);
                    let file_path = out_path.join(rel);
                    if let Some(parent) = file_path.parent() {
                        let _ = std::fs::create_dir_all(parent);
                    }
                    match std::fs::write(&file_path, &test.content) {
                        Ok(_) => println!("  ✓ {}", file_path.display()),
                        Err(e) => warn!("  ✗ {}: {}", file_path.display(), e),
                    }
                }
            }
            println!();
        }
    }

    wrkr_proof::test_impact::save_matrix(&root, &matrix)?;

    watchdog.cancel();
    Ok(())
}

// ─── Unified Test Command ─────────────────────────────────────────────────────

fn cmd_test(
    path: Option<PathBuf>,
    budget: usize,
    test_type: Option<String>,
    file: Option<String>,
    symbol: Option<String>,
    _env: Option<String>,
    _target: Option<String>,
    ci: bool,
    generate_only: bool,
    run_only: bool,
    _llm: bool,
    max: usize,
    sub: Option<TestSub>,
    stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;

    // 1. Detect capabilities
    let caps = wrkr_proof::detect_capabilities(&root);

    // 2. If --setup subcommand, show capabilities and missing requirements, then exit
    if matches!(sub, Some(TestSub::Setup)) {
        let availability = wrkr_proof::assess_all_types(&caps);
        println!("\n{BOLD}  wrkr test setup{RESET}");
        println!("  ─────────────────────────────────");
        println!("  Docker:       {}", if caps.docker_available { format!("{GREEN}✓{RESET}") } else { "✗".into() });
        println!("  Playwright:   {}", if caps.playwright_available { format!("{GREEN}✓{RESET}") } else { "✗".into() });
        println!("  Languages:    {:?}", caps.languages);
        println!("  Remote:       {} targets", caps.remote_targets.len());
        println!();
        println!("  {BOLD}Test type availability:{RESET}");
        for ta in &availability {
            let status = if ta.available { format!("{GREEN}✓{RESET}") } else { format!("{YELLOW}○{RESET}") };
            println!("    {} {:?} ({:?})", status, ta.test_type, ta.environment);
            for req in &ta.missing {
                if req.blocking {
                    println!("      {RED}blocking:{RESET} {}", req.description);
                } else {
                    println!("      {DIM}optional:{RESET} {}", req.description);
                }
            }
        }
        return Ok(());
    }

    // ── HITL Review ──
    if matches!(sub, Some(TestSub::Review)) {
        let engine = std::env::var("WRKR_ENGINE_URL")
            .unwrap_or_else(|_| "http://localhost:9315/wrkr".to_string());
        let client = reqwest::blocking::Client::new();
        let resp = client.get(format!("{}/hitl/proposals", engine)).send();
        match resp {
            Ok(r) if r.status().is_success() => {
                let body: serde_json::Value = r.json().unwrap_or_default();
                let total = body.get("total").and_then(|v| v.as_u64()).unwrap_or(0);
                let proposals = body.get("proposals").and_then(|v| v.as_array());
                println!("\n{BOLD}  wrkr test review{RESET}");
                println!("  ────────────────────────");
                println!("  {} pending proposal(s)\n", total);
                if let Some(items) = proposals {
                    for (i, p) in items.iter().enumerate() {
                        let status = p.get("status").and_then(|v| v.as_str()).unwrap_or("pending");
                        let tests = p.get("tests").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                        let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("?");
                        let color = match status {
                            "approved" => GREEN,
                            "rejected" => RED,
                            _ => YELLOW,
                        };
                        println!("  {}. {color}{}{RESET}  ({} tests)  id={}", i + 1, status, tests, id);
                    }
                }
                if total == 0 {
                    println!("  No proposals to review. Generate tests first with {BOLD}wrkr test{RESET}.");
                } else {
                    println!("\n  Approve:  {DIM}wrkr test staging approve{RESET}");
                    println!("  Review in UI:  {DIM}http://localhost:4201/verify/workflow{RESET}");
                }
            }
            Ok(r) => {
                eprintln!("Engine returned {}: ensure engine is running", r.status());
            }
            Err(e) => {
                eprintln!("Cannot reach engine at {}: {}", engine, e);
                eprintln!("Start engine first or set WRKR_ENGINE_URL");
            }
        }
        return Ok(());
    }

    // ── Staging Operations ──
    if let Some(TestSub::Staging { action }) = &sub {
        let engine = std::env::var("WRKR_ENGINE_URL")
            .unwrap_or_else(|_| "http://localhost:9315/wrkr".to_string());
        let client = reqwest::blocking::Client::new();

        match action {
            StagingAction::List => {
                let resp = client.get(format!("{}/staging/list", engine)).send();
                match resp {
                    Ok(r) if r.status().is_success() => {
                        let body: serde_json::Value = r.json().unwrap_or_default();
                        let proposals = body.get("proposals").and_then(|v| v.as_array());
                        println!("\n{BOLD}  wrkr staging{RESET}");
                        println!("  ────────────────────────");
                        if let Some(items) = proposals {
                            if items.is_empty() {
                                println!("  No staged proposals.");
                            }
                            for (i, p) in items.iter().enumerate() {
                                let id = p.get("id").and_then(|v| v.as_str()).unwrap_or("?");
                                let files = p.get("files").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
                                println!("  {}. {}  ({} files)", i + 1, id, files);
                            }
                        }
                    }
                    _ => eprintln!("Cannot reach engine at {}", engine),
                }
            }
            StagingAction::Approve => {
                let resp = client.post(format!("{}/staging/approve", engine))
                    .json(&serde_json::json!({}))
                    .send();
                match resp {
                    Ok(r) if r.status().is_success() => {
                        println!("{GREEN}✓{RESET} Staged proposals approved");
                    }
                    Ok(r) => eprintln!("Approve failed: {}", r.status()),
                    Err(e) => eprintln!("Cannot reach engine: {}", e),
                }
            }
            StagingAction::Commit => {
                let resp = client.post(format!("{}/staging/commit", engine))
                    .json(&serde_json::json!({}))
                    .send();
                match resp {
                    Ok(r) if r.status().is_success() => {
                        let body: serde_json::Value = r.json().unwrap_or_default();
                        let committed = body.get("committed").and_then(|v| v.as_u64()).unwrap_or(0);
                        println!("{GREEN}✓{RESET} Committed {} file(s) to disk", committed);
                    }
                    Ok(r) => eprintln!("Commit failed: {}", r.status()),
                    Err(e) => eprintln!("Cannot reach engine: {}", e),
                }
            }
        }
        return Ok(());
    }

    // ── Schedule ──
    if matches!(sub, Some(TestSub::Schedule)) {
        let engine = std::env::var("WRKR_ENGINE_URL")
            .unwrap_or_else(|_| "http://localhost:9315/wrkr".to_string());
        let client = reqwest::blocking::Client::new();
        let resp = client.get(format!("{}/ci/schedules", engine)).send();
        match resp {
            Ok(r) if r.status().is_success() => {
                let body: serde_json::Value = r.json().unwrap_or_default();
                let schedules = body.get("schedules").and_then(|v| v.as_array());
                println!("\n{BOLD}  wrkr test schedule{RESET}");
                println!("  ────────────────────────");
                if let Some(items) = schedules {
                    if items.is_empty() {
                        println!("  No schedules configured.");
                        println!("  Configure in UI:  {DIM}http://localhost:4201/verify/workflow{RESET}");
                    }
                    for (i, s) in items.iter().enumerate() {
                        let cron = s.get("cron").and_then(|v| v.as_str()).unwrap_or("?");
                        let suite = s.get("suite").and_then(|v| v.as_str()).unwrap_or("default");
                        println!("  {}. {BOLD}{}{RESET}  cron={}", i + 1, suite, cron);
                    }
                } else {
                    println!("  No schedules configured.");
                }
            }
            _ => {
                eprintln!("Cannot reach engine. Configure schedules in UI or .wrkr.toml.");
            }
        }
        return Ok(());
    }

    // 3. Build graph and impact matrix
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat.clone()))?;

    let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
    let mut gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);

    // 4. Filter gaps by --type, --file, --symbol
    if let Some(ref tt) = test_type {
        let tt_lower = tt.to_lowercase();
        gaps.retain(|g| {
            g.suggested_test_types.iter().any(|st| format!("{:?}", st).to_lowercase().contains(&tt_lower))
                || format!("{:?}", g.gap_kind).to_lowercase().contains(&tt_lower)
        });
    }
    if let Some(ref f) = file {
        gaps.retain(|g| g.surface.file_path.contains(f));
    }
    if let Some(ref s) = symbol {
        gaps.retain(|g| g.surface.name.contains(s) || g.surface.fqn.contains(s));
    }

    // 5. Limit gaps for generation
    gaps.truncate(max);

    let summary = wrkr_proof::test_impact::summarize(&matrix, &gaps, Some(&graph));
    let coverage_pct = summary.coverage_ratio * 100.0;

    // 6. If not --run-only: generate scenarios via generate_tests_for_gaps
    let gen_result = if run_only {
        wrkr_proof::test_orchestrator::OrchestrationResult {
            generated_tests: vec![],
            surfaces_covered: 0,
            test_count: 0,
        }
    } else {
        let target_url = None::<&str>;
        wrkr_proof::test_orchestrator::generate_tests_for_gaps(&gaps, target_url)
    };

    // 7. Write generated tests to disk (generate_tests_for_gaps returns compiled code)
    let out_dir = "wrkr-generated-tests";
    let out_path = root.join(out_dir);
    if !gen_result.generated_tests.is_empty() {
        if let Err(e) = std::fs::create_dir_all(&out_path) {
            warn!("Failed to create output dir: {}", e);
        } else {
            for test in &gen_result.generated_tests {
                let rel = test.file_path.strip_prefix('/').unwrap_or(&test.file_path);
                let file_path = out_path.join(rel);
                if let Some(parent) = file_path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                if let Err(e) = std::fs::write(&file_path, &test.content) {
                    warn!("  ✗ {}: {}", file_path.display(), e);
                }
            }
        }
    }

    // 8. If not --generate-only: run tests via test_runner
    let run_result = if !generate_only && !gen_result.generated_tests.is_empty() {
        let lang = gen_result
            .generated_tests
            .first()
            .map(|t| t.lang)
            .unwrap_or(wrkr_parser::Language::Rust);
        let config = wrkr_proof::RunConfig {
            project_root: root.clone(),
            lang,
            kind: wrkr_proof::TestRunKind::Unit,
            timeout_secs: 120,
            collect_coverage: false,
            test_filter: None,
            env_vars: std::collections::HashMap::new(),
            e2e_base_url: None,
        };
        Some(wrkr_proof::run_tests(&config))
    } else if !generate_only && run_only {
        // Run existing project tests
        let lang = if root.join("Cargo.toml").exists() {
            wrkr_parser::Language::Rust
        } else if root.join("package.json").exists() {
            wrkr_parser::Language::TypeScript
        } else if root.join("pyproject.toml").exists() || root.join("setup.py").exists() {
            wrkr_parser::Language::Python
        } else {
            wrkr_parser::Language::Rust
        };
        let config = wrkr_proof::RunConfig {
            project_root: root.clone(),
            lang,
            kind: wrkr_proof::TestRunKind::Unit,
            timeout_secs: 120,
            collect_coverage: false,
            test_filter: None,
            env_vars: std::collections::HashMap::new(),
            e2e_base_url: None,
        };
        Some(wrkr_proof::run_tests(&config))
    } else {
        None
    };

    // 9. Print report (table format for terminal)
    println!("\n{BOLD}  wrkr test{RESET}");
    println!("  ─────────────────────────────────");
    println!("  Total surfaces: {}", summary.total_surfaces);
    println!("  Tested:         {GREEN}{}{RESET}", summary.tested_surfaces);
    println!("  Untested:       {}", if summary.untested_surfaces > 0 { format!("{RED}{}{RESET}", summary.untested_surfaces) } else { "0".into() });
    println!("  Coverage:       {:.1}%", coverage_pct);
    println!("  Gaps analyzed:  {}", gaps.len());
    println!("  Generated:      {} tests in {} files", gen_result.test_count, gen_result.generated_tests.len());
    if let Some(ref r) = run_result {
        println!("  Run result:     {}/{} passed, {} failed",
            r.passed, r.total, r.failed);
    }
    println!();

    // 10. If --ci: output SARIF, exit 1 on failures
    if ci {
        if let Some(ref r) = run_result {
            if r.failed > 0 || r.errors > 0 {
                std::process::exit(1);
            }
        }
    }

    wrkr_proof::test_impact::save_matrix(&root, &matrix)?;
    watchdog.cancel();
    Ok(())
}

// ─── Design ─────────────────────────────────────────────────────────────────

fn cmd_design(path: Option<PathBuf>, sub: DesignSub) -> Result<()> {
    let root = resolve_root(path)?;

    match sub {
        DesignSub::Setup => {
            println!("wrkr visual test setup:");
            println!("  1. Connect Figma (optional): wrkr UI > Integrations > Figma");
            println!("  2. Create mappings:");
            println!("     - From Figma: UI > Visual Testing > Mappings > Add > From Figma");
            println!("     - From screenshot: UI > Visual Testing > Mappings > Add > Screenshot Baseline");
            println!("  3. Record steps: UI > Visual Testing > Mappings > [mapping] > Record");
            println!("  4. Configure schedule: .wrkr.toml [visual] section");
            println!("  5. Run: wrkr design run --all");
        }
        DesignSub::Mappings => {
            let mappings = wrkr_proof::load_design_mappings(&root);
            if mappings.is_empty() {
                println!("No design mappings. Use the wrkr UI to create mappings.");
                return Ok(());
            }
            println!("\n{BOLD}Design Mappings{RESET}");
            println!("{0:<24} {1:<20} {2:<8} {3:<12} {4:<12} {5:<20} {6:<12} {7:<12}", "ID", "Name", "Source", "Score", "Status", "Viewports", "States", "Themes");
            println!("────────────────────────────────────────────────────────────────────────────────────────────────────────────");
            for m in &mappings {
                let source_str = match &m.source {
                    wrkr_proof::DesignSource::Figma { node_name, .. } => {
                        format!("figma:{}", node_name)
                    }
                    wrkr_proof::DesignSource::Baseline { .. } => "baseline".to_string(),
                };
                let score = if m.element_matches.is_empty() {
                    0.0
                } else {
                    m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
                        / m.element_matches.len() as f64
                };
                let score_pct = (score * 100.0).round();
                let status = format!("{:?}", m.steps_status);
                let viewports: String = m.viewports.iter().map(|v| v.name.as_str()).collect::<Vec<_>>().join(", ");
                let states: String = if m.states.is_empty() { "-".into() } else { m.states.join(", ") };
                let themes: String = if m.themes.is_empty() { "-".into() } else { m.themes.join(", ") };
                println!("{0:<24} {1:<20} {2:<8} {3:<8}% {4:<12} {5:<20} {6:<12} {7:<12}",
                    m.id.chars().take(24).collect::<String>(),
                    m.name.chars().take(20).collect::<String>(),
                    source_str.chars().take(8).collect::<String>(),
                    score_pct,
                    status.chars().take(12).collect::<String>(),
                    viewports.chars().take(20).collect::<String>(),
                    states.chars().take(12).collect::<String>(),
                    themes.chars().take(12).collect::<String>(),
                );
            }
        }
        DesignSub::Compare { mapping, viewport, browser, profile } => {
            let mappings = wrkr_proof::load_design_mappings(&root);
            let filtered: Vec<_> = mappings
                .iter()
                .filter(|m| {
                    mapping.as_ref().map_or(true, |n| m.id == *n || m.name == *n)
                        && viewport.as_ref().map_or(true, |v| m.viewports.iter().any(|vp| vp.name == *v))
                        && browser.as_ref().map_or(true, |b| {
                            m.browsers.iter().any(|br| format!("{:?}", br) == *b)
                        })
                        && profile.as_ref().map_or(true, |p| format!("{:?}", m.profile) == *p)
                })
                .collect();
            if filtered.is_empty() {
                println!("No mappings match the filters.");
                return Ok(());
            }
            println!("\n{BOLD}Compare results{RESET} — {} mapping(s)", filtered.len());
            let mut total_pass = 0usize;
            let mut total_fail = 0usize;
            for m in &filtered {
                let score = if m.element_matches.is_empty() {
                    0.0
                } else {
                    m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
                        / m.element_matches.len() as f64 * 100.0
                };
                let issues = m.element_matches.iter().filter(|e| e.confidence < 0.9).count();
                let pass = score >= 90.0;
                if pass { total_pass += 1; } else { total_fail += 1; }
                let result_str = if pass { format!("{GREEN}Pass{RESET}") } else { format!("{RED}Fail{RESET}") };
                for vp in &m.viewports {
                    println!("  {} | {} | {} | {:.1}% | {} | {} issues",
                        m.name, vp.name, format!("{:?}", m.browsers.first().unwrap_or(&wrkr_proof::BrowserKind::Chromium)),
                        score, result_str, issues);
                }
            }
            println!("\n{BOLD}Summary{RESET}: {GREEN}{} passed{RESET}, {RED}{} failed{RESET}", total_pass, total_fail);
        }
        DesignSub::Score => {
            let mappings = wrkr_proof::load_design_mappings(&root);
            if mappings.is_empty() {
                println!("No design mappings.");
                return Ok(());
            }
            println!("\n{BOLD}Fidelity Scores{RESET}");
            println!("{0:<24} {1:<10} {2:<8} {3:<10}", "Mapping", "Score", "Grade", "Issues");
            println!("────────────────────────────────────────────────");
            for m in &mappings {
                let score = if m.element_matches.is_empty() {
                    0.0
                } else {
                    m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
                        / m.element_matches.len() as f64 * 100.0
                };
                let grade = if score >= 95.0 { "A" } else if score >= 85.0 { "B" } else if score >= 70.0 { "C" } else { "D" };
                let issues = m.element_matches.iter().filter(|e| e.confidence < 0.9).count();
                println!("  {0:<24} {1:.1}%     {2:<8} {3}",
                    m.name.chars().take(24).collect::<String>(), score, grade, issues);
            }
        }
        DesignSub::Record { mapping_id } => {
            println!("Record steps for mapping '{}' via wrkr UI: Visual Testing > Mappings > [{}] > Record", mapping_id, mapping_id);
        }
        DesignSub::Baseline { mapping_id } => {
            println!("Update baseline for mapping '{}' via wrkr UI, or capture via API if headless.", mapping_id);
        }
        DesignSub::Changes => {
            let mappings = wrkr_proof::load_design_mappings(&root);
            if mappings.is_empty() {
                println!("No design mappings.");
                return Ok(());
            }
            let needs_relearn: Vec<_> = mappings.iter().filter(|m| matches!(m.steps_status, wrkr_proof::StepsStatus::NeedsRelearn)).collect();
            let has_figma_changes: Vec<_> = mappings.iter().filter(|m| m.last_source_modified.is_some()).collect();
            println!("\n{BOLD}Mappings needing attention{RESET}");
            if needs_relearn.is_empty() && has_figma_changes.is_empty() {
                println!("  All mappings up to date.");
                return Ok(());
            }
            if !needs_relearn.is_empty() {
                println!("  Needs re-learn:");
                for m in needs_relearn {
                    println!("    - {} ({})", m.name, m.id);
                }
            }
            if !has_figma_changes.is_empty() {
                println!("  Figma changes detected:");
                for m in has_figma_changes {
                    println!("    - {} (modified: {:?})", m.name, m.last_source_modified);
                }
            }
        }
        DesignSub::Discover => {
            let sources = read_project_sources(&root);
            let mappings = wrkr_proof::load_design_mappings(&root);
            let mut seen_vp = std::collections::HashSet::new();
            let viewports: Vec<_> = mappings.iter().flat_map(|m| m.viewports.clone()).filter(|v| seen_vp.insert(v.name.clone())).collect();
            let viewports = if viewports.is_empty() {
                vec![
                    wrkr_proof::DesignViewport { name: "Desktop".into(), width: 1440, height: 900, device_scale_factor: 1.0 },
                    wrkr_proof::DesignViewport { name: "Tablet".into(), width: 768, height: 1024, device_scale_factor: 2.0 },
                    wrkr_proof::DesignViewport { name: "Mobile".into(), width: 375, height: 812, device_scale_factor: 3.0 },
                ]
            } else {
                viewports.into_iter().take(10).collect()
            };
            let mut seen_br = std::collections::HashSet::new();
            let browsers: Vec<_> = mappings.iter().flat_map(|m| m.browsers.clone()).filter(|b| seen_br.insert(format!("{:?}", b))).collect();
            let browsers = if browsers.is_empty() { vec![wrkr_proof::BrowserKind::Chromium] } else { browsers };
            let figma_variants = std::collections::HashMap::new();
            let plan = wrkr_proof::build_visual_test_plan(&root, &sources, viewports, browsers, &figma_variants, &mappings);
            let pages_count = plan.pages.len();
            let elements_count: usize = plan.pages.iter().map(|p| p.elements.len()).sum();
            let states_count: usize = plan.pages.iter().flat_map(|p| &p.elements).flat_map(|e| &e.states).count();
            let themes_count = plan.themes.len().max(1);
            let viewport_count = plan.viewports.len();
            let browser_count = plan.browsers.len();
            println!("\n{BOLD}Visual test plan matrix{RESET}");
            println!("  Pages:       {}", pages_count);
            println!("  Elements:    {}", elements_count);
            println!("  States:     {}", states_count);
            println!("  Themes:     {}", themes_count);
            println!("  Viewports:  {}", viewport_count);
            println!("  Browsers:   {}", browser_count);
            println!("  Total combinations: {}", plan.total_combinations);
        }
        DesignSub::Run { all, mapping } => {
            let config = Config::load(&root);
            let schedule_config = wrkr_proof::VisualScheduleConfig {
                schedule: config.visual.schedule.clone(),
                run_on_push: config.visual.run_on_push,
                run_on_figma_change: config.visual.run_on_figma_change,
                diff_aware: config.visual.diff_aware,
                ..Default::default()
            };
            let mappings = wrkr_proof::load_design_mappings(&root);
            let selected: Vec<_> = if let Some(id) = &mapping {
                mappings.iter().filter(|m| m.id == *id || m.name == *id).cloned().collect()
            } else if all {
                mappings.clone()
            } else {
                mappings.clone()
            };
            if selected.is_empty() {
                println!("No mappings to run. Use --mapping <id> or --all.");
                return Ok(());
            }
            let trigger = wrkr_proof::RunTrigger::OnDemand { requested_by: "cli".into() };
            let plan = wrkr_proof::load_visual_plan(&root);
            let run_config = wrkr_proof::build_visual_run_config(trigger, &schedule_config, &selected, plan.as_ref());
            let run_id = run_config.run_id.clone();
            let mut passed = 0usize;
            let mut failed = 0usize;
            for m in &selected {
                let score = if m.element_matches.is_empty() {
                    0.0
                } else {
                    m.element_matches.iter().map(|e| e.confidence).sum::<f64>()
                        / m.element_matches.len() as f64 * 100.0
                };
                if score >= 90.0 { passed += 1; } else { failed += 1; }
            }
            let result = wrkr_proof::VisualRunResult {
                run_id: run_id.clone(),
                trigger: run_config.trigger,
                started_at: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs(),
                completed_at: Some(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_secs()),
                status: wrkr_proof::RunStatus::Completed,
                total_comparisons: selected.len(),
                passed,
                failed,
                skipped: 0,
                aggregate_fidelity: if selected.is_empty() { 0.0 } else {
                    selected.iter().map(|m| {
                        if m.element_matches.is_empty() { 0.0 } else {
                            m.element_matches.iter().map(|e| e.confidence).sum::<f64>() / m.element_matches.len() as f64 * 100.0
                        }
                    }).sum::<f64>() / selected.len() as f64
                },
                report_path: Some(format!(".wrkr/visual/reports/{}", run_id)),
            };
            wrkr_proof::append_visual_run(&root, result);
            println!("\n{BOLD}Visual run{RESET} {}", run_id);
            println!("  Mappings: {} | {GREEN}{} passed{RESET} | {RED}{} failed{RESET}",
                selected.len(), passed, failed);
        }
        DesignSub::Report { run_id, format } => {
            let reports = wrkr_proof::list_visual_reports(&root);
            if reports.is_empty() {
                println!("No visual reports found.");
                return Ok(());
            }
            let run_id = run_id.unwrap_or_else(|| reports.last().cloned().unwrap_or_default());
            if let Some(report) = wrkr_proof::load_visual_report(&root, &run_id) {
                match format.as_deref() {
                    Some("html") => {
                        let path = root.join(".wrkr/visual/reports").join(&run_id).join("report.html");
                        if path.exists() {
                            println!("Report: {}", path.display());
                        } else {
                            println!("HTML report not found for run {}", run_id);
                        }
                    }
                    Some("json") => {
                        println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
                    }
                    _ => {
                        println!("\n{BOLD}Report{RESET} {}", report.report_id);
                        println!("  Run ID:    {}", report.run_id);
                        println!("  Trigger:   {}", report.summary.total_comparisons);
                        println!("  Passed:    {GREEN}{}{RESET}", report.summary.passed);
                        println!("  Failed:    {RED}{}{RESET}", report.summary.failed);
                        println!("  Fidelity:  {:.1}%", report.summary.aggregate_fidelity);
                    }
                }
            } else {
                println!("Report not found for run_id: {}", run_id);
            }
        }
        DesignSub::Schedule { cron, enable, disable } => {
            let mut config = Config::load(&root);
            if let Some(c) = cron {
                config.visual.schedule = Some(c);
                println!("Schedule set to: {}", config.visual.schedule.as_deref().unwrap_or("(none)"));
            }
            if enable {
                config.visual.run_on_push = true;
                config.visual.run_on_figma_change = true;
                println!("Visual tests enabled for push and Figma changes.");
            }
            if disable {
                config.visual.schedule = None;
                config.visual.run_on_push = false;
                config.visual.run_on_figma_change = false;
                println!("Visual tests disabled.");
            }
            config.save_project(&root).map_err(|e| anyhow::anyhow!("{}", e))?;
            let schedule_config = wrkr_proof::VisualScheduleConfig {
                schedule: config.visual.schedule.clone(),
                run_on_push: config.visual.run_on_push,
                run_on_figma_change: config.visual.run_on_figma_change,
                diff_aware: config.visual.diff_aware,
                ..Default::default()
            };
            wrkr_proof::save_visual_schedule_config(&root, &schedule_config);
        }
    }

    Ok(())
}

fn read_project_sources(root: &Path) -> std::collections::HashMap<String, String> {
    let mut sources = std::collections::HashMap::new();
    let extensions = ["ts", "tsx", "js", "jsx", "py", "rs", "go"];
    read_sources_recursive(root, root, &extensions, &mut sources);
    sources
}

fn read_sources_recursive(
    root: &Path,
    dir: &Path,
    extensions: &[&str],
    sources: &mut std::collections::HashMap<String, String>,
) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name == "node_modules" || name == "target" || name == "dist" || name == "__pycache__" {
            continue;
        }
        if path.is_dir() {
            read_sources_recursive(root, &path, extensions, sources);
        } else if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            if extensions.contains(&ext) {
                if let Ok(content) = std::fs::read_to_string(&path) {
                    let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().to_string();
                    sources.insert(rel, content);
                }
            }
        }
    }
}

// ─── Contracts ──────────────────────────────────────────────────────────────

fn cmd_contracts(path: Option<PathBuf>, budget: usize, json: bool, stall_timeout: u64) -> Result<()> {
    let root = resolve_root(path)?;
    let heartbeat = wrkr_core::Heartbeat::new();
    let watchdog = wrkr_core::StallWatchdog::spawn(heartbeat.clone(), stall_timeout_from_secs(stall_timeout));
    let graph = build_graph_with_progress(&root, budget, make_sink(), Some(heartbeat.clone()))?;
    let proof_store = wrkr_proof::ProofStore::new();
    let contract_store = wrkr_proof::ContractStore::new();
    let oracle = wrkr_proof::CweOracle::new();

    let result = wrkr_proof::run_contract_pipeline_with_progress_and_heartbeat(
        &graph, &proof_store, &contract_store, &oracle, make_sink(), Some(heartbeat),
    );
    let contracts = contract_store.all();

    if json {
        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "total": contracts.len(),
            "formally_proven": result.formally_proven,
            "violated": result.violated,
            "contracts_inferred": result.contracts_inferred,
            "contracts_updated": result.contracts_updated,
        }))?);
        return Ok(());
    }

    println!("\n{BOLD}  wrkr contracts{RESET}");
    println!("  ─────────────────────────────────");
    println!("  Contracts inferred: {}", result.contracts_inferred);
    println!("  Updated:            {}", result.contracts_updated);
    println!("  {GREEN}Proven:   {}{RESET}", result.formally_proven);
    if result.violated > 0 { println!("  {RED}Violated: {}{RESET}", result.violated); }
    println!("  Fixes generated:    {}", result.fixes_generated);
    println!();

    for c in contracts.iter().take(20) {
        let status_str = format!("{:?}", c.status);
        let status = match status_str.as_str() {
            "Proven" | "FormallyProven" => format!("{GREEN}{status_str}{RESET}"),
            "Violated" => format!("{RED}{status_str}{RESET}"),
            _ => status_str,
        };
        println!("  {} ({}) — {status}", c.symbol_name, c.file_path);
        println!("    Pre: {} | Post: {} | Effects: {}",
            c.preconditions.len(), c.postconditions.len(), c.effects.len());
        println!();
    }
    if contracts.len() > 20 {
        println!("  ... and {} more", contracts.len() - 20);
    }

    watchdog.cancel();
    Ok(())
}

// ─── PR Review ──────────────────────────────────────────────────────────────

async fn cmd_review(
    provider: String, token: String, repo: String, pr: u64,
    diff: Option<String>, port: u16,
) -> Result<()> {
    let client = reqwest::Client::new();
    let url = format!("http://127.0.0.1:{port}/wrkr/pr-review");

    let diff_text = match diff {
        Some(d) => d,
        None => {
            use std::io::Read;
            let mut buf = String::new();
            std::io::stdin().read_to_string(&mut buf)?;
            buf
        }
    };

    let resp = client.post(&url)
        .json(&serde_json::json!({
            "provider": provider,
            "token": token,
            "repo": repo,
            "pr_number": pr,
            "diff": diff_text,
        }))
        .send().await
        .context("wrkr proxy is not running — start it with `wrkr start`")?;

    let result: serde_json::Value = resp.json().await?;

    println!("\n{BOLD}  wrkr PR review{RESET}");
    println!("  ─────────────────────────────────");
    println!("  Provider:   {provider}");
    println!("  Repo:       {repo}");
    println!("  PR:         #{pr}");
    println!("  Comments:   {}", result.get("comments_posted").unwrap_or(&serde_json::json!(0)));
    println!("  Grade:      {}", result.get("quality_grade").unwrap_or(&serde_json::json!("?")));

    Ok(())
}

// ─── Interactive Chat ───────────────────────────────────────────────────────

async fn cmd_chat(port: u16) -> Result<()> {
    let client = reqwest::Client::new();
    let base = format!("http://127.0.0.1:{port}");

    // Verify proxy is running
    client.get(format!("{base}/wrkr/status")).send().await
        .context("wrkr proxy is not running — start it with `wrkr start`")?;

    println!("{BOLD}wrkr{RESET} — interactive mode");
    println!("Type your message. Press Enter to send. Ctrl+C to exit.");
    println!("Commands: /status, /gate, /pentest, /scan, /exit");
    println!("─────────────────────────────────────────────────");
    println!();

    let mut history: Vec<serde_json::Value> = Vec::new();

    loop {
        eprint!("{BOLD}you:{RESET} ");
        let mut input = String::new();
        if std::io::stdin().read_line(&mut input).is_err() || input.trim().is_empty() {
            continue;
        }
        let input = input.trim();
        if input == "/exit" || input == "/quit" { break; }

        // Slash commands
        if input == "/status" {
            let resp = client.get(format!("{base}/wrkr/status")).send().await?;
            let data: serde_json::Value = resp.json().await?;
            println!("\n  Symbols: {} | Files: {} | Requests: {}",
                data.get("symbols").unwrap_or(&serde_json::json!(0)),
                data.get("files").unwrap_or(&serde_json::json!(0)),
                data.get("total_requests").unwrap_or(&serde_json::json!(0)));
            println!();
            continue;
        }
        if input == "/gate" {
            let resp = client.get(format!("{base}/wrkr/quality-gate")).send().await?;
            let data: serde_json::Value = resp.json().await?;
            println!("\n  Grade: {} | Score: {}",
                data.get("grade").unwrap_or(&serde_json::json!("?")),
                data.get("score").unwrap_or(&serde_json::json!(0)));
            println!();
            continue;
        }
        if input == "/pentest" {
            println!("\n  Running pentest agents...");
            let resp = client.post(format!("{base}/wrkr/pentest"))
                .json(&serde_json::json!({"budget_secs": 60}))
                .send().await?;
            let data: serde_json::Value = resp.json().await?;
            let summary = data.get("summary").cloned().unwrap_or_default();
            println!("  Critical: {} | High: {} | Medium: {} | Validated: {}",
                summary.get("critical").unwrap_or(&serde_json::json!(0)),
                summary.get("high").unwrap_or(&serde_json::json!(0)),
                summary.get("medium").unwrap_or(&serde_json::json!(0)),
                summary.get("validated").unwrap_or(&serde_json::json!(0)));
            println!();
            continue;
        }
        if input == "/scan" {
            println!("\n  Scanning secrets...");
            let resp = client.get(format!("{base}/wrkr/scan-secrets")).send().await?;
            let data: serde_json::Value = resp.json().await?;
            let findings = data.get("findings").and_then(|f| f.as_array()).map(|a| a.len()).unwrap_or(0);
            println!("  Secrets found: {findings}");
            println!();
            continue;
        }

        // Get wrkr context first
        let ctx_resp = client.post(format!("{base}/wrkr/context"))
            .json(&serde_json::json!({"query": input}))
            .send().await?;
        let ctx: serde_json::Value = ctx_resp.json().await?;
        let context_str = ctx.get("context").and_then(|c| c.as_str()).unwrap_or("");
        let stats = ctx.get("stats").cloned().unwrap_or_default();

        let default_zero = serde_json::json!(0);
        let sym_count = stats.get("symbols_injected").unwrap_or(&default_zero);
        let intent = stats.get("intent").and_then(|i| i.as_str()).unwrap_or("unknown");
        if !context_str.is_empty() {
            println!("  {DIM}[wrkr: {sym_count} symbols | {intent}]{RESET}");
        }

        // Build messages with context
        history.push(serde_json::json!({"role": "user", "content": input}));

        let mut messages = Vec::new();
        if !context_str.is_empty() {
            messages.push(serde_json::json!({"role": "system", "content": context_str}));
        }
        for h in &history {
            messages.push(h.clone());
        }

        // Send to upstream LLM via wrkr proxy
        let chat_resp = client.post(format!("{base}/v1/chat/completions"))
            .json(&serde_json::json!({
                "model": "gpt-4o",
                "messages": messages,
                "stream": false,
            }))
            .send().await;

        match chat_resp {
            Ok(resp) => {
                let data: serde_json::Value = resp.json().await.unwrap_or_default();
                let reply = data.get("choices")
                    .and_then(|c| c.get(0))
                    .and_then(|c| c.get("message"))
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .unwrap_or("(no response)");

                println!("\n{BOLD}wrkr:{RESET} {reply}\n");
                history.push(serde_json::json!({"role": "assistant", "content": reply}));
            }
            Err(e) => {
                println!("  {RED}Error: {e}{RESET}");
                println!("  Make sure an API key is configured (wrkr start --key or WRKR_API_KEY)");
                println!();
            }
        }
    }

    println!("Goodbye.");
    Ok(())
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn resolve_root(path: Option<PathBuf>) -> Result<PathBuf> {
    let root = path.unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")));
    root.canonicalize().context("invalid path")
}

/// Auto-detect monorepo sub-roots from workspace configuration files.
/// Returns `(name, absolute_path)` pairs for each detected workspace member.
fn detect_monorepo_roots(root: &Path) -> Vec<(String, PathBuf)> {
    let mut sub_roots = Vec::new();

    // npm/pnpm workspaces: package.json { "workspaces": ["packages/*"] }
    let pkg_json = root.join("package.json");
    if pkg_json.exists() {
        if let Ok(content) = std::fs::read_to_string(&pkg_json) {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                if let Some(workspaces) = val.get("workspaces") {
                    let patterns = match workspaces {
                        serde_json::Value::Array(arr) => arr.iter().filter_map(|v| v.as_str().map(String::from)).collect::<Vec<_>>(),
                        serde_json::Value::Object(obj) => {
                            obj.get("packages").and_then(|p| p.as_array())
                                .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
                                .unwrap_or_default()
                        }
                        _ => Vec::new(),
                    };
                    for pattern in patterns {
                        for entry in expand_workspace_glob(root, &pattern) {
                            let name = entry.file_name().unwrap_or_default().to_string_lossy().to_string();
                            sub_roots.push((name, entry));
                        }
                    }
                }
            }
        }
    }

    // pnpm-workspace.yaml: packages: ["packages/*"]
    let pnpm_ws = root.join("pnpm-workspace.yaml");
    if sub_roots.is_empty() && pnpm_ws.exists() {
        if let Ok(content) = std::fs::read_to_string(&pnpm_ws) {
            for line in content.lines() {
                let trimmed = line.trim().trim_start_matches("- ").trim_matches('"').trim_matches('\'');
                if trimmed.contains('*') || trimmed.contains('/') {
                    for entry in expand_workspace_glob(root, trimmed) {
                        let name = entry.file_name().unwrap_or_default().to_string_lossy().to_string();
                        sub_roots.push((name, entry));
                    }
                }
            }
        }
    }

    // Cargo.toml: [workspace] members = ["crates/*"]
    let cargo_toml = root.join("Cargo.toml");
    if sub_roots.is_empty() && cargo_toml.exists() {
        if let Ok(content) = std::fs::read_to_string(&cargo_toml) {
            if let Ok(val) = content.parse::<toml::Value>() {
                if let Some(members) = val.get("workspace").and_then(|w| w.get("members")).and_then(|m| m.as_array()) {
                    for member in members {
                        if let Some(pattern) = member.as_str() {
                            for entry in expand_workspace_glob(root, pattern) {
                                let name = entry.file_name().unwrap_or_default().to_string_lossy().to_string();
                                sub_roots.push((name, entry));
                            }
                        }
                    }
                }
            }
        }
    }

    // go.work: use ( ./cmd/api ./pkg/core )
    let go_work = root.join("go.work");
    if sub_roots.is_empty() && go_work.exists() {
        if let Ok(content) = std::fs::read_to_string(&go_work) {
            let mut in_use = false;
            for line in content.lines() {
                let trimmed = line.trim();
                if trimmed == "use (" { in_use = true; continue; }
                if trimmed == ")" { in_use = false; continue; }
                if in_use && !trimmed.is_empty() {
                    let dir_path = root.join(trimmed.trim_start_matches("./"));
                    if dir_path.is_dir() {
                        let name = dir_path.file_name().unwrap_or_default().to_string_lossy().to_string();
                        sub_roots.push((name, dir_path));
                    }
                }
            }
        }
    }

    sub_roots
}

/// Expand a workspace glob pattern (e.g. "packages/*") relative to root.
fn expand_workspace_glob(root: &Path, pattern: &str) -> Vec<PathBuf> {
    let mut results = Vec::new();
    if pattern.ends_with("/*") || pattern.ends_with("\\*") {
        let dir = root.join(pattern.trim_end_matches("/*").trim_end_matches("\\*"));
        if dir.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        results.push(path);
                    }
                }
            }
        }
    } else {
        let path = root.join(pattern);
        if path.is_dir() {
            results.push(path);
        }
    }
    results
}

fn build_graph_with_progress(
    root: &Path,
    budget: usize,
    sink: Arc<dyn wrkr_core::ProgressSink>,
    heartbeat: Option<wrkr_core::Heartbeat>,
) -> Result<Graph> {
    let config = Config::load(root);
    let budget = config.merge_budget(budget);

    // Try loading cached graph first
    let cache_path = root.join(".wrkr").join("graph.bin");
    if cache_path.exists() {
        if let Some(ref hb) = heartbeat { hb.set_phase("load", 0, 1); }
        sink.emit(wrkr_core::ProgressEvent { phase: "load", current: 0, total: 1, message: "loading cached graph...".into() });
        match Graph::load(&cache_path, budget) {
            Ok(graph) => {
                let sym_count = graph.all_symbols().len();
                sink.finish("load", format!("{} symbols loaded from cache", sym_count));
                return Ok(graph);
            }
            Err(e) => {
                warn!(err = %e, "cached graph invalid, rebuilding");
            }
        }
    }

    // Collect files
    let graph = Graph::new(budget);
    let ignored_dirs = config.ignored_dirs();
    let ignored_files = config.ignored_files();
    let ignored_exts = config.ignored_extensions();
    let rules = IgnoreRules { dirs: &ignored_dirs, files: &ignored_files, extensions: &ignored_exts };
    let files = collect_files(root, &rules);

    // Pre-register file IDs
    let file_ids: Vec<(PathBuf, u32)> = files.iter().map(|f| {
        let rel = f.strip_prefix(root).unwrap_or(f);
        let id = graph.register_file(&rel.to_string_lossy());
        (f.clone(), id)
    }).collect();

    let total_files = file_ids.len() as u64;

    // Phase 1: Parallel parse
    use rayon::prelude::*;
    use std::cell::RefCell;

    let parse_progress = wrkr_core::ProgressTracker::with_heartbeat(
        "parse", total_files, sink.clone(), heartbeat.clone(),
    );

    thread_local! {
        static TL_EXTRACTOR: RefCell<Option<wrkr_parser::Extractor>> = RefCell::new(None);
    }

    struct FileResult {
        symbols: Vec<wrkr_core::symbol::Symbol>,
        lang: Option<wrkr_parser::Language>,
    }

    let results: Vec<FileResult> = file_ids
        .par_iter()
        .map(|(path, file_id)| {
            let result = TL_EXTRACTOR.with(|cell| {
                let mut borrow = cell.borrow_mut();
                let ext = borrow.get_or_insert_with(|| {
                    wrkr_parser::Extractor::new().expect("extractor init")
                });
                let lang = wrkr_parser::Language::from_path(path);
                match ext.extract(path, *file_id) {
                    Ok(symbols) => FileResult { symbols, lang },
                    Err(_) => FileResult { symbols: Vec::new(), lang },
                }
            });
            let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            parse_progress.inc_with(name);
            result
        })
        .collect();
    parse_progress.finish();

    // Phase 2: Insert + group by language
    use std::collections::HashMap;
    let mut by_lang: HashMap<wrkr_parser::Language, Vec<(u64, String)>> = HashMap::new();
    let mut total_symbols = 0u64;

    for result in &results {
        if let Some(lang) = result.lang {
            for sym in &result.symbols {
                let source = sym.source();
                if !source.is_empty() {
                    by_lang.entry(lang).or_default().push((sym.hash, source.to_string()));
                }
            }
        }
        total_symbols += result.symbols.len() as u64;
        for sym in result.symbols.iter().cloned() {
            graph.insert(sym);
        }
    }

    // Phase 3: Batch ref extraction
    let total_syms_for_refs: u64 = by_lang.values().map(|v| v.len() as u64).sum();
    let ref_progress = wrkr_core::ProgressTracker::with_heartbeat(
        "refs", total_syms_for_refs, sink.clone(), heartbeat.clone(),
    );

    let all_refs: Vec<(u64, String, wrkr_core::EdgeKind)> = by_lang.into_par_iter().flat_map(|(lang, sym_sources)| {
        let refs_input: Vec<(u64, &str)> = sym_sources.iter().map(|(h, s)| (*h, s.as_str())).collect();
        let count = refs_input.len() as u64;
        let result: Vec<_> = wrkr_parser::extract_refs_batch(&refs_input, lang)
            .into_iter()
            .map(|r| (r.caller_hash, r.callee_name, refkind_to_edgekind(r.kind)))
            .collect();
        ref_progress.inc_by(count, format!("{:?}", lang));
        result
    }).collect();
    ref_progress.finish();

    // Phase 4: Link refs — uses heartbeat directly so the watchdog sees per-ref progress
    if let Some(ref hb) = heartbeat { hb.set_phase("link", 0, all_refs.len() as u64); }
    sink.emit(wrkr_core::ProgressEvent { phase: "link", current: 0, total: all_refs.len() as u64, message: "linking cross-references...".into() });
    graph.link_typed_refs(&all_refs, heartbeat.as_ref());
    sink.finish("link", format!("{} refs linked", all_refs.len()));

    // Phase 4b: Resolve test→implementation edges using Kind::Test + naming
    let test_edges = graph.resolve_test_edges();
    if test_edges > 0 {
        sink.emit(wrkr_core::ProgressEvent { phase: "test-edges", current: test_edges as u64, total: test_edges as u64, message: format!("{} test→impl edges resolved", test_edges) });
        sink.finish("test-edges", format!("{} test edges", test_edges));
    }

    // Phase 4c: Cross-language HTTP endpoint linking
    // Extract HTTP client calls from symbol bodies and match to Route symbols
    let mut http_refs: Vec<(u64, String)> = Vec::new();
    for sym in graph.all_symbols() {
        let source = sym.source();
        if !source.is_empty() {
            for raw in wrkr_parser::extract_http_client_calls(sym.hash, &source) {
                http_refs.push((raw.caller_hash, raw.callee_name));
            }
        }
    }
    if !http_refs.is_empty() {
        let http_linked = graph.link_http_endpoints(&http_refs);
        if http_linked > 0 {
            sink.emit(wrkr_core::ProgressEvent { phase: "http-link", current: http_linked as u64, total: http_refs.len() as u64, message: format!("{} HTTP client→route edges", http_linked) });
            sink.finish("http-link", format!("{} cross-language HTTP edges", http_linked));
        }
    }

    // Save
    if let Some(ref hb) = heartbeat { hb.set_phase("save", 0, 1); }
    sink.emit(wrkr_core::ProgressEvent { phase: "save", current: 0, total: 1, message: "saving graph cache...".into() });
    let wrkr_dir = root.join(".wrkr");
    let _ = std::fs::create_dir_all(&wrkr_dir);
    if let Err(e) = graph.save(&cache_path) {
        warn!(err = %e, "failed to cache graph");
    }
    if let Some(ref hb) = heartbeat { hb.tick(); }
    sink.finish("save", format!("{} symbols, {} files", total_symbols, total_files));

    Ok(graph)
}

fn make_sink() -> Arc<dyn wrkr_core::ProgressSink> {
    use std::io::IsTerminal;
    if std::io::stderr().is_terminal() {
        Arc::new(wrkr_core::TerminalSink::new())
    } else {
        Arc::new(wrkr_core::LogSink)
    }
}

fn stall_timeout_from_secs(secs: u64) -> std::time::Duration {
    std::time::Duration::from_secs(secs)
}

fn build_graph(root: &Path, budget: usize) -> Result<Graph> {
    build_graph_with_progress(root, budget, make_sink(), None)
}

fn refkind_to_edgekind(rk: wrkr_parser::RefKind) -> wrkr_core::EdgeKind {
    match rk {
        wrkr_parser::RefKind::Call => wrkr_core::EdgeKind::Call,
        wrkr_parser::RefKind::QualifiedCall => wrkr_core::EdgeKind::QualifiedCall,
        wrkr_parser::RefKind::Import => wrkr_core::EdgeKind::Import,
        wrkr_parser::RefKind::Inherit => wrkr_core::EdgeKind::Inherit,
        wrkr_parser::RefKind::Implement => wrkr_core::EdgeKind::Implement,
        wrkr_parser::RefKind::TypeRef => wrkr_core::EdgeKind::TypeRef,
        wrkr_parser::RefKind::Override => wrkr_core::EdgeKind::Override,
        wrkr_parser::RefKind::DbAccess => wrkr_core::EdgeKind::DbAccess,
        wrkr_parser::RefKind::Config => wrkr_core::EdgeKind::Config,
        wrkr_parser::RefKind::HttpCall => wrkr_core::EdgeKind::HttpCall,
    }
}

const BOLD: &str = "\x1b[1m";
const RESET: &str = "\x1b[0m";
const RED: &str = "\x1b[31m";
const GREEN: &str = "\x1b[32m";
const YELLOW: &str = "\x1b[33m";
const DIM: &str = "\x1b[2m";

fn chrono_timestamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    secs.to_string()
}

fn severity_gte(a: &wrkr_core::issue::Severity, threshold: &wrkr_core::issue::Severity) -> bool {
    use wrkr_core::issue::Severity;
    let rank = |s: &Severity| match s {
        Severity::Error => 3,
        Severity::Warning => 2,
        Severity::Info => 1,
        Severity::Hint => 0,
    };
    rank(a) >= rank(threshold)
}

fn cmd_test_intelligence(
    path: Option<PathBuf>, budget: usize, symbol: Option<String>,
    use_llm: bool, auto_approve: bool, threshold: f64, write: bool, json_out: bool,
    _stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;
    let graph = build_graph(&root, budget)?;

    let contract_store = wrkr_proof::ContractStore::new();
    let contract_path = root.join(".wrkr").join("contracts.json");
    if contract_path.exists() { let _ = contract_store.load(&contract_path); }
    let _ = wrkr_proof::propagate_contracts(&graph, &contract_store);

    let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
    let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);
    let target_gaps: Vec<_> = match &symbol {
        Some(s) => gaps.iter().filter(|g| g.surface.name.contains(s.as_str())).cloned().collect(),
        None => gaps.clone(),
    };

    let style = wrkr_proof::style_fingerprint(&graph);
    let repo_mem = wrkr_proof::load_repo_memory(&root);
    let llm_config = wrkr_proof::LlmConfig::default();

    let mut all_tests = Vec::new();
    let mut all_surfaces = Vec::new();
    let mut quality_scores = std::collections::HashMap::new();

    for gap in target_gaps.iter().take(20) {
        let surface = &gap.surface;
        let abs_path = root.join(&surface.file_path);
        let source = std::fs::read_to_string(&abs_path).ok();
        let lang = wrkr_parser::Language::from_path(std::path::Path::new(&surface.file_path));
        let Some(lang) = lang else { continue };

        let mut dep_sigs = Vec::new();
        if let Some(sym) = graph.get(surface.hash) {
            let neighborhood = graph.neighborhood(surface.hash, 2);
            for dep_hash in sym.deps().iter().chain(neighborhood.iter()).take(20) {
                if *dep_hash == surface.hash { continue; }
                if let Some(dep) = graph.get(*dep_hash) {
                    let first_line = dep.source().lines().next().unwrap_or("").to_string();
                    dep_sigs.push((dep.name.clone(), first_line, dep.deps().is_empty()));
                }
            }
        }

        let contracts: Vec<wrkr_proof::AnnotatedContract> = contract_store.get(surface.hash).into_iter().collect();

        let mutation_gaps = source.as_deref().map(|src| {
            wrkr_proof::analyze_mutation_gaps(src, &[], lang)
        }).unwrap_or_default();

        let mut ctx = wrkr_proof::build_test_context(
            surface, source.as_deref(),
            &dep_sigs, &contracts, None, &mutation_gaps, None,
            &style, &repo_mem, &[], &[], lang,
        );
        wrkr_proof::trim_context_to_budget(&mut ctx, 8192);

        if use_llm {
            let gen_result = wrkr_proof::generate_with_llm(&ctx, surface, lang, &llm_config, true);
            let feedback = gen_result.feedback.as_ref();
            for t in &gen_result.generated_tests {
                quality_scores.insert(t.file_path.clone(), feedback.map(|f| f.quality_score).unwrap_or(0.6));
            }
            all_tests.extend(gen_result.generated_tests);
        } else if let Some(tests) = wrkr_proof::generate_for_surface(surface, None) {
            for t in &tests { quality_scores.insert(t.file_path.clone(), 0.6); }
            all_tests.extend(tests);
        }
        all_surfaces.push(surface.clone());
    }

    let proposal = wrkr_proof::hitl_propose(
        all_tests, &all_surfaces, &quality_scores,
        wrkr_proof::TriggerSource::Cli, if auto_approve { threshold } else { 2.0 }, use_llm,
    );

    if json_out {
        let output = serde_json::json!({
            "proposal_id": proposal.id,
            "surfaces": target_gaps.len(),
            "tests_generated": proposal.summary.total,
            "auto_approved": proposal.summary.auto_approved,
            "pending": proposal.summary.pending,
            "avg_quality": proposal.summary.avg_quality,
        });
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        println!("\n{BOLD}  wrkr test-intelligence{RESET}");
        println!("  Surfaces analyzed: {}", target_gaps.len());
        println!("  Tests generated:   {}", proposal.summary.total);
        println!("  Auto-approved:     {}", proposal.summary.auto_approved);
        println!("  Pending review:    {}", proposal.summary.pending);
        println!("  Avg quality:       {:.0}%", proposal.summary.avg_quality * 100.0);
        println!("  LLM used:          {}", use_llm);
    }

    if write {
        let written = wrkr_proof::hitl_apply_approved(&proposal, &root);
        for p in &written {
            println!("  Wrote: {}", p.display());
            if let Ok(content) = std::fs::read_to_string(p) {
                if let Some(vlang) = wrkr_parser::Language::from_path(p) {
                    let v = wrkr_proof::verify_generated_tests(&content, vlang);
                    if v.compiles { println!("    {GREEN}✓ compiles{RESET}"); }
                    else { println!("    {RED}✗ compile errors: {:?}{RESET}", v.errors); }
                }
            }
        }
    } else {
        for pt in &proposal.tests {
            println!("\n--- {} [{:?}] quality:{:.0}% ---", pt.surface_name, pt.status, pt.quality_score * 100.0);
            println!("{}", pt.test.content);
        }
    }

    Ok(())
}

fn cmd_feedback_loop(
    path: Option<PathBuf>, budget: usize, max_iterations: u32,
    use_llm: bool, test_cmd: Option<String>, coverage_cmd: Option<String>, write: bool,
    _stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;
    let graph = build_graph(&root, budget)?;

    let _style = wrkr_proof::style_fingerprint(&graph);
    let _repo_mem = wrkr_proof::load_repo_memory(&root);

    let (auto_run, auto_cov) = {
        if root.join("Cargo.toml").exists() { (Some("cargo test".to_string()), Some("cargo tarpaulin --out json 2>/dev/null | tail -1".to_string())) }
        else if root.join("package.json").exists() { (Some("npm test".to_string()), Some("npx jest --coverage 2>&1 | tail -20".to_string())) }
        else if root.join("pyproject.toml").exists() { (Some("python -m pytest -v".to_string()), Some("python -m pytest --cov 2>&1 | tail -20".to_string())) }
        else { (None, None) }
    };
    let run_cmd = test_cmd.or(auto_run);
    let cov_cmd = coverage_cmd.or(auto_cov);

    let config = wrkr_proof::FeedbackConfig {
        max_iterations,
        use_llm,
        run_tests_command: run_cmd,
        coverage_command: cov_cmd,
        project_root: root.clone(),
        ..Default::default()
    };

    let mut fb_state = wrkr_proof::FeedbackState::default();

    println!("\n{BOLD}  wrkr feedback-loop{RESET} (max {max_iterations} iterations, LLM: {use_llm})");

    for iteration in 0..max_iterations {
        fb_state.iteration = iteration;
        if let Some(reason) = wrkr_proof::should_terminate(&fb_state, &config) {
            println!("  Terminated: {}", reason);
            break;
        }

        let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
        let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);
        let plan = wrkr_proof::plan_iteration(&fb_state, &gaps, None, &config);

        println!("  Iteration {iteration}: {:?}, {} targets, {} gaps", plan.approach, plan.targets.len(), gaps.len());

        let mut iter_tests = Vec::new();
        for gap in gaps.iter().take(plan.targets.len().max(10)) {
            let surface = &gap.surface;
            if let Some(tests) = wrkr_proof::generate_for_surface(surface, None) {
                iter_tests.extend(tests);
            }
        }

        let test_count = iter_tests.len();
        fb_state.total_tests_generated += test_count;
        println!("    Generated {test_count} tests");

        if write {
            let surfaces: Vec<_> = gaps.iter().map(|g| g.surface.clone()).collect();
            let proposal = wrkr_proof::hitl_propose(
                iter_tests, &surfaces, &std::collections::HashMap::new(),
                wrkr_proof::TriggerSource::Cli, 0.0, use_llm,
            );
            let written = wrkr_proof::hitl_apply_approved(&proposal, &root);
            for p in &written { println!("    Wrote: {}", p.display()); }
        }

        if let Some(cmd) = &config.run_tests_command {
            if let Ok(output) = std::process::Command::new("sh").arg("-c").arg(cmd).current_dir(&root).output() {
                if output.status.success() {
                    fb_state.total_tests_passed += test_count;
                    println!("    Tests: {GREEN}PASS{RESET}");
                } else {
                    fb_state.total_tests_failed += 1;
                    println!("    Tests: {RED}FAIL{RESET}");
                }
            }
        }
    }

    println!("\n  Total tests generated: {}", fb_state.total_tests_generated);
    println!("  Tests passed: {}, failed: {}", fb_state.total_tests_passed, fb_state.total_tests_failed);
    Ok(())
}

fn cmd_autonomous(
    path: Option<PathBuf>, budget: usize, use_llm: bool, auto_approve: bool,
    max_retry: u32, max_surfaces: usize, write: bool, run_e2e: bool, json_out: bool,
    _stall_timeout: u64,
) -> Result<()> {
    let root = resolve_root(path)?;
    let graph = build_graph(&root, budget)?;

    let matrix = wrkr_proof::test_impact::build_impact_matrix(&graph);
    let gaps = wrkr_proof::test_impact::analyze_gaps(&matrix, None);
    let style = wrkr_proof::style_fingerprint(&graph);
    let llm_config = wrkr_proof::LlmConfig::default();

    let config = wrkr_proof::AutonomousConfig {
        max_retry_per_test: max_retry,
        auto_approve_threshold: 0.85,
        auto_approve,
        write_to_disk: write,
        use_llm,
        run_tests_after_generate: true,
        run_e2e,
        collect_coverage: false,
        project_root: root.clone(),
        max_surfaces_per_run: max_surfaces,
    };

    if !json_out {
        println!("\n{BOLD}  wrkr autonomous{RESET} (gaps: {}, LLM: {}, retries: {}, e2e: {})", gaps.len(), use_llm, max_retry, run_e2e);
    }

    let llm_ref = if use_llm { Some(&llm_config) } else { None };
    let result = wrkr_proof::run_autonomous(&gaps, &graph, llm_ref, &style, &config);

    if json_out {
        let outcomes: Vec<serde_json::Value> = result.outcomes.iter().map(|o| {
            serde_json::json!({
                "surface": o.surface_name,
                "fqn": o.surface_fqn,
                "file": o.file_path,
                "gap_kind": o.gap_kind,
                "generated": o.tests_generated,
                "passed": o.tests_passed,
                "failed": o.tests_failed,
                "retries": o.retries_used,
                "status": format!("{:?}", o.final_status),
                "failure_reason": o.failure_reason,
                "files": o.generated_files,
            })
        }).collect();

        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "surfaces_analyzed": result.surfaces_analyzed,
            "tests_generated": result.tests_generated,
            "tests_passed": result.tests_passed,
            "tests_failed": result.tests_failed,
            "surfaces_fully_covered": result.surfaces_fully_covered,
            "retries_total": result.retries_total,
            "proposal_id": result.proposal,
            "outcomes": outcomes,
            "project_run": result.project_run.as_ref().map(|pr| serde_json::json!({
                "total": pr.total,
                "passed": pr.passed,
                "failed": pr.failed,
                "errors": pr.errors,
            })),
            "e2e": result.e2e_result.as_ref().map(|e| serde_json::json!({
                "framework": format!("{:?}", e.framework),
                "total": e.run_result.total,
                "passed": e.run_result.passed,
                "failed": e.run_result.failed,
            })),
        })).unwrap_or_default());
        return Ok(());
    }

    println!();
    for o in &result.outcomes {
        let icon = match o.final_status {
            wrkr_proof::OutcomeStatus::AllPassed => format!("{GREEN}✓{RESET}"),
            wrkr_proof::OutcomeStatus::PartialPass => format!("{YELLOW}◐{RESET}"),
            wrkr_proof::OutcomeStatus::GenerationFailed => format!("{RED}⊘{RESET}"),
            _ => format!("{RED}✗{RESET}"),
        };
        println!("  {} {} {DIM}({}){RESET} — {}/{} passed, {} retries",
            icon, o.surface_name, o.gap_kind, o.tests_passed, o.tests_generated, o.retries_used);
        if let Some(ref reason) = o.failure_reason {
            println!("      └─ {DIM}{reason}{RESET}");
        }
    }

    println!();
    println!("  {BOLD}Surfaces:{RESET}  {} analyzed, {GREEN}{}{RESET} covered, {YELLOW}{}{RESET} partial, {RED}{}{RESET} failed",
        result.surfaces_analyzed, result.surfaces_fully_covered, result.surfaces_partially_covered, result.surfaces_failed);
    println!("  {BOLD}Tests:{RESET}     {} generated, {GREEN}{}{RESET} passed, {RED}{}{RESET} failed",
        result.tests_generated, result.tests_passed, result.tests_failed);
    println!("  {BOLD}Retries:{RESET}   {}", result.retries_total);
    if let Some(ref p) = result.proposal {
        println!("  {BOLD}Proposal:{RESET} {}", p);
    }
    if let Some(ref pr) = result.project_run {
        println!("  {BOLD}Project suite:{RESET} {}/{} passed", pr.passed, pr.total);
        for err in &pr.errors {
            println!("    {RED}✗{RESET} {}", err);
        }
    }
    if let Some(ref e2e) = result.e2e_result {
        println!("  {BOLD}E2E ({:?}):{RESET} {}/{} passed", e2e.framework, e2e.run_result.passed, e2e.run_result.total);
    }
    println!();

    Ok(())
}

fn cmd_e2e(
    path: Option<PathBuf>, base_url: Option<String>, server_cmd: Option<String>,
    headed: bool, timeout: u64, json_out: bool,
) -> Result<()> {
    let root = resolve_root(path)?;

    let config = wrkr_proof::E2EConfig {
        project_root: root.clone(),
        framework: None,
        base_url,
        start_server_command: server_cmd,
        server_ready_url: None,
        server_ready_timeout_secs: 30,
        test_timeout_secs: timeout,
        headless: !headed,
        env_vars: std::collections::HashMap::new(),
    };

    if !json_out {
        let fw = wrkr_proof::detect_framework(&root)
            .map(|f| format!("{:?}", f))
            .unwrap_or_else(|| "none detected".into());
        println!("\n{BOLD}  wrkr e2e{RESET} (framework: {fw}, timeout: {timeout}s)");
    }

    let result = wrkr_proof::run_e2e(&config);

    if json_out {
        let tests: Vec<serde_json::Value> = result.run_result.tests.iter().map(|t| {
            serde_json::json!({
                "name": t.name,
                "file": t.file_path,
                "status": format!("{:?}", t.status),
                "error": t.error_message,
            })
        }).collect();

        println!("{}", serde_json::to_string_pretty(&serde_json::json!({
            "framework": format!("{:?}", result.framework),
            "server_started": result.server_started,
            "server_url": result.server_url,
            "total": result.run_result.total,
            "passed": result.run_result.passed,
            "failed": result.run_result.failed,
            "tests": tests,
            "screenshots": result.screenshots,
            "errors": result.errors,
        })).unwrap_or_default());
        return Ok(());
    }

    println!();
    for t in &result.run_result.tests {
        let icon = if t.status == wrkr_proof::TestStatus::Passed {
            format!("{GREEN}✓{RESET}")
        } else {
            format!("{RED}✗{RESET}")
        };
        println!("  {} {}", icon, t.name);
        if let Some(ref err) = t.error_message {
            println!("      └─ {DIM}{err}{RESET}");
        }
    }

    println!();
    println!("  {BOLD}Framework:{RESET}  {:?}", result.framework);
    println!("  {BOLD}Server:{RESET}     {} ({})", if result.server_started { "started" } else { "not started" }, result.server_url);
    println!("  {BOLD}Total:{RESET}      {}", result.run_result.total);
    println!("  {BOLD}Passed:{RESET}     {GREEN}{}{RESET}", result.run_result.passed);
    println!("  {BOLD}Failed:{RESET}     {RED}{}{RESET}", result.run_result.failed);
    if !result.screenshots.is_empty() {
        println!("  {BOLD}Screenshots:{RESET} {}", result.screenshots.len());
    }
    for err in &result.errors {
        println!("  {YELLOW}⚠{RESET}  {}", err);
    }
    println!();

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn scan_command_runs_empty_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let result = cmd_scan(Some(tmp.path().to_path_buf()), false, false).await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn scan_command_finds_manifests() {
        let tmp = tempfile::tempdir().unwrap();
        let cargo_toml = tmp.path().join("Cargo.toml");
        std::fs::write(
            &cargo_toml,
            r#"[package]
name = "test"
version = "0.1.0"

[dependencies]
serde = "1.0"
"#,
        )
        .unwrap();
        let result = cmd_scan(Some(tmp.path().to_path_buf()), true, false).await;
        assert!(result.is_ok());
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  wrkr org — scan an entire GitHub/GitLab/Bitbucket org
// ═══════════════════════════════════════════════════════════════════════════

async fn cmd_org(
    provider: String,
    org: String,
    token: String,
    include: Option<String>,
    exclude: Option<String>,
    max_repos: usize,
    keep: bool,
    json: bool,
) -> Result<()> {
    let git_provider = match provider.to_lowercase().as_str() {
        "github" => wrkr_proof::GitProvider::GitHub,
        "gitlab" => wrkr_proof::GitProvider::GitLab,
        "bitbucket" => wrkr_proof::GitProvider::Bitbucket,
        other => anyhow::bail!("unknown git provider: {}. Use github, gitlab, or bitbucket.", other),
    };

    let include_patterns: Vec<String> = include
        .map(|s| s.split(',').map(|p| p.trim().to_string()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let exclude_patterns: Vec<String> = exclude
        .map(|s| s.split(',').map(|p| p.trim().to_string()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();

    let config = wrkr_proof::OrgScanConfig {
        provider: git_provider,
        org: org.clone(),
        token,
        include: include_patterns,
        exclude: exclude_patterns,
        clone_dir: None,
        cleanup: !keep,
        max_repos,
    };

    if !json {
        println!("wrkr org — scanning {} ...", org);
        println!();
    }

    let result = wrkr_proof::scan_org(&config).await;

    if json {
        println!("{}", serde_json::to_string_pretty(&result).unwrap_or_default());
    } else {
        println!("  Repos found:   {}", result.repos_found);
        println!("  Repos scanned: {}", result.repos_scanned);
        println!("  Repos skipped: {}", result.repos_skipped);
        println!("  Routes found:  {}", result.total_routes);
        println!("  Services:      {}", result.catalog.services.len());
        println!();

        if !result.catalog.services.is_empty() {
            println!("  Service Map:");
            for svc in &result.catalog.services {
                let consumer_info = if svc.consumers.is_empty() {
                    String::new()
                } else {
                    format!(" ← consumed by: {}", svc.consumers.join(", "))
                };
                println!("    {} ({} routes){}", svc.name, svc.routes.len(), consumer_info);
                for route in &svc.routes {
                    println!("      {}", route);
                }
            }
            println!();
        }

        if !result.errors.is_empty() {
            println!("  Errors:");
            for e in &result.errors {
                println!("    - {}", e);
            }
            println!();
        }

        println!("  Catalog saved to: {}", wrkr_proof::ServiceCatalog::path().display());
    }

    Ok(())
}
