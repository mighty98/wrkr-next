use crate::sandbox::{self, SandboxConfig};
use wrkr_parser::Language;
use std::path::Path;
use std::sync::OnceLock;
use tracing::{debug, info};

/// Cached availability of coverage tools per language.
#[derive(Debug, Clone)]
pub struct CoverageTools {
    pub rust_llvm: bool,
    pub python_coverage: bool,
    pub node_available: bool,
    pub go_available: bool,
    pub c_gcov: bool,
    pub java_jacoco: bool,
}

static TOOLS: OnceLock<CoverageTools> = OnceLock::new();

/// Detect which coverage tools are available on this system.
/// Results are cached for the lifetime of the process.
pub fn available_tools() -> &'static CoverageTools {
    TOOLS.get_or_init(|| {
        let mut rust_llvm = find_llvm_tool("llvm-profdata").is_some()
            && find_llvm_tool("llvm-cov").is_some();

        if !rust_llvm {
            let install = std::process::Command::new("rustup")
                .args(["component", "add", "llvm-tools-preview"])
                .output();
            if matches!(install, Ok(ref out) if out.status.success()) {
                info!("installed llvm-tools-preview for Rust coverage");
                rust_llvm = find_llvm_tool("llvm-profdata").is_some()
                    && find_llvm_tool("llvm-cov").is_some();
            }
        }

        let python_coverage = std::process::Command::new("python3")
            .args(["-m", "coverage", "--version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        let node_available = std::process::Command::new("node")
            .args(["--version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        let go_available = std::process::Command::new("go")
            .args(["version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        let c_gcov = std::process::Command::new("gcov")
            .args(["--version"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        let java_jacoco = ensure_jacoco_tools().is_some();

        info!(
            rust_llvm, python_coverage, node_available, go_available, c_gcov, java_jacoco,
            "coverage tool detection complete"
        );

        CoverageTools { rust_llvm, python_coverage, node_available, go_available, c_gcov, java_jacoco }
    })
}

/// Check if coverage is supported for a given language on this system.
pub fn is_coverage_available(lang: Language) -> bool {
    let tools = available_tools();
    match lang {
        Language::Rust => tools.rust_llvm,
        Language::Python => tools.python_coverage,
        Language::TypeScript | Language::Tsx => tools.node_available,
        Language::Go => tools.go_available,
        Language::C | Language::Cpp => tools.c_gcov,
        Language::Java => tools.java_jacoco,
        Language::Html => false,
        _ => false,
    }
}

/// Coverage data collected from a single harness execution.
#[derive(Debug, Clone, Default)]
pub struct CoverageReport {
    pub line_coverage: f32,
    pub branch_coverage: f32,
    pub lines_hit: u32,
    pub lines_total: u32,
    pub branches_hit: u32,
    pub branches_total: u32,
    pub uncovered_lines: Vec<u32>,
}

impl CoverageReport {
    /// True if this report carries real instrumentation data (not zeros).
    pub fn is_real(&self) -> bool {
        self.lines_total > 0
    }
}

/// Collect coverage for a Rust harness using LLVM source-based coverage.
///
/// Requires: `rustup component add llvm-tools-preview`
/// Flow: compile with `-C instrument-coverage`, run, merge profraw, export JSON.
pub fn collect_rust_coverage(
    _harness_path: &Path,
    binary_path: &Path,
    working_dir: &str,
    config: &SandboxConfig,
    surface_file_path: Option<&str>,
) -> Option<CoverageReport> {
    let profraw = binary_path.with_extension("profraw");
    let profdata = binary_path.with_extension("profdata");

    // Run the instrumented binary with LLVM_PROFILE_FILE set so profraw is written to expected path
    let llvm_profile = profraw.to_str().unwrap_or("default.profraw");
    let exec = sandbox::exec_with_env(
        binary_path.to_str().unwrap_or(""),
        &[],
        working_dir,
        config,
        &[("LLVM_PROFILE_FILE", llvm_profile)],
    );
    if !exec.success && !exec.stdout.contains("OK:") && !exec.stdout.contains("PANIC:") {
        return None;
    }

    // Find llvm-profdata in the rustup toolchain
    let llvm_profdata = find_llvm_tool("llvm-profdata");
    let llvm_cov = find_llvm_tool("llvm-cov");

    if llvm_profdata.is_none() || llvm_cov.is_none() {
        debug!("llvm-tools not available, skipping Rust coverage");
        return None;
    }

    let (llvm_profdata, llvm_cov) = match (llvm_profdata, llvm_cov) {
        (Some(p), Some(c)) => (p, c),
        _ => {
            debug!("llvm-tools not fully available after check, skipping Rust coverage");
            return None;
        }
    };

    // Merge the raw profile data
    let merge = sandbox::exec(
        &llvm_profdata,
        &[
            "merge",
            "-sparse",
            profraw.to_str().unwrap_or(""),
            "-o",
            profdata.to_str().unwrap_or(""),
        ],
        working_dir,
        config,
    );
    if !merge.success {
        return None;
    }

    // Export coverage as JSON
    let export = sandbox::exec(
        &llvm_cov,
        &[
            "export",
            binary_path.to_str().unwrap_or(""),
            &format!("-instr-profile={}", profdata.to_str().unwrap_or("")),
            "--format=text",
        ],
        working_dir,
        config,
    );

    // Clean up profiling artifacts
    let _ = std::fs::remove_file(&profraw);
    let _ = std::fs::remove_file(&profdata);

    if !export.success {
        return None;
    }

    parse_llvm_cov_json(&export.stdout, surface_file_path)
}

/// Collect coverage for a Python harness using `coverage.py`.
///
/// Requires: `pip install coverage` (commonly available).
/// Flow: `coverage run --branch <file>`, then `coverage json`.
pub fn collect_python_coverage(
    harness_path: &Path,
    working_dir: &str,
    config: &SandboxConfig,
    surface_file_path: Option<&str>,
) -> Option<CoverageReport> {
    let cov_json = Path::new(working_dir).join(".wrkr_coverage.json");

    // Run with coverage
    let run = sandbox::exec(
        "python3",
        &[
            "-m",
            "coverage",
            "run",
            "--branch",
            harness_path.to_str().unwrap_or(""),
        ],
        working_dir,
        config,
    );

    if !run.success && !run.stdout.contains("OK:") && !run.stdout.contains("ERR:") {
        let _ = std::fs::remove_file(&cov_json);
        return None;
    }

    // Export as JSON
    let export = sandbox::exec(
        "python3",
        &[
            "-m",
            "coverage",
            "json",
            "-o",
            cov_json.to_str().unwrap_or(""),
        ],
        working_dir,
        config,
    );

    if !export.success {
        let _ = std::fs::remove_file(&cov_json);
        return None;
    }

    let report = parse_coverage_py_json(&cov_json, surface_file_path);
    let _ = std::fs::remove_file(&cov_json);
    let _ = std::fs::remove_file(Path::new(working_dir).join(".coverage"));
    report
}

/// Collect coverage for a Node.js harness using V8's built-in coverage.
///
/// Flow: set `NODE_V8_COVERAGE=<dir>`, run node, parse the JSON output.
pub fn collect_node_coverage(
    harness_path: &Path,
    working_dir: &str,
    _config: &SandboxConfig,
) -> Option<CoverageReport> {
    let cov_dir = std::env::temp_dir().join(format!(
        "wrkr_v8cov_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let _ = std::fs::create_dir_all(&cov_dir);

    // Run node with V8 coverage enabled
    let exec = std::process::Command::new("node")
        .arg(harness_path.to_str().unwrap_or(""))
        .current_dir(working_dir)
        .env("NODE_V8_COVERAGE", cov_dir.to_str().unwrap_or(""))
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .output();

    let report = match exec {
        Ok(_output) => parse_v8_coverage_dir(&cov_dir),
        Err(_) => None,
    };

    let _ = std::fs::remove_dir_all(&cov_dir);
    report
}

/// Collect coverage for C/C++ using gcov.
///
/// Expects the binary to have been compiled with `-fprofile-arcs -ftest-coverage` and run.
/// Runs `gcov` on the source file and parses the .gcov output.
pub fn collect_c_coverage(
    harness_artifact: &Path,
    working_dir: &str,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    // Find source file: try .c and .cpp (harness_artifact may be binary or source path)
    let stem = harness_artifact.file_stem().and_then(|s| s.to_str())?;
    let work_path = Path::new(working_dir);
    let source_path = work_path
        .join(format!("{}.c", stem))
        .canonicalize()
        .ok()
        .or_else(|| work_path.join(format!("{}.cpp", stem)).canonicalize().ok())?;

    let source_name = source_path.file_name().and_then(|n| n.to_str())?;

    // Run gcov on the source file
    let gcov_exec = sandbox::exec("gcov", &[source_name], working_dir, config);

    if !gcov_exec.success {
        return None;
    }

    // gcov produces source_name.gcov (e.g. wrkr_harness.c.gcov)
    let gcov_file = work_path.join(format!("{}.gcov", source_name));
    let report = parse_gcov_file(&gcov_file);
    let _ = std::fs::remove_file(&gcov_file);
    report
}

/// Parse gcov output file. Format: "       12:    5:  int x = 0;" (count:line_num:source)
fn parse_gcov_file(gcov_path: &Path) -> Option<CoverageReport> {
    let text = std::fs::read_to_string(gcov_path).ok()?;
    let mut lines_total = 0u32;
    let mut lines_hit = 0u32;
    let mut uncovered_lines = Vec::new();

    for line in text.lines() {
        let parts: Vec<&str> = line.splitn(3, ':').collect();
        if parts.len() < 2 {
            continue;
        }
        let count_str = parts[0].trim();
        let line_num_str = parts[1].trim();
        let line_num: u32 = line_num_str.parse().ok()?;
        // "-" = not executable, "#####" = executed 0 times, number = execution count
        let is_executable = !count_str.is_empty() && count_str != "-";
        let count: u64 = count_str.parse().unwrap_or(0);

        if line_num > 0 && is_executable {
            lines_total += 1;
            if count > 0 {
                lines_hit += 1;
            } else {
                uncovered_lines.push(line_num);
            }
        }
    }

    if lines_total == 0 {
        return None;
    }

    let line_coverage = lines_hit as f32 / lines_total as f32;
    Some(CoverageReport {
        line_coverage,
        branch_coverage: line_coverage,
        lines_hit,
        lines_total,
        branches_hit: 0,
        branches_total: 0,
        uncovered_lines,
    })
}

/// Collect coverage for a Go test using `-coverprofile`.
pub fn collect_go_coverage(
    pkg_dir: &str,
    test_pattern: &str,
    working_dir: &str,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let cover_file = Path::new(working_dir).join(".wrkr_cover.out");

    let exec = sandbox::exec(
        "go",
        &[
            "test",
            "-run",
            test_pattern,
            "-count=1",
            &format!("-coverprofile={}", cover_file.to_str().unwrap_or("")),
            pkg_dir,
        ],
        working_dir,
        config,
    );

    if !exec.success {
        let _ = std::fs::remove_file(&cover_file);
        return None;
    }

    let report = parse_go_cover_profile(&cover_file);
    let _ = std::fs::remove_file(&cover_file);
    report
}

/// Dispatch coverage collection based on language.
/// Checks tool availability first and skips languages where tools aren't present.
pub fn collect_coverage(
    lang: Language,
    harness_artifact: &Path,
    working_dir: &str,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    if !is_coverage_available(lang) {
        debug!(lang = ?lang, "coverage tools not available for language, using heuristic fallback");
        return None;
    }

    match lang {
        Language::Rust => {
            let binary = harness_artifact.with_extension("");
            collect_rust_coverage(harness_artifact, &binary, working_dir, config, None)
        }
        Language::Python => collect_python_coverage(harness_artifact, working_dir, config, None),
        Language::TypeScript | Language::Tsx => {
            collect_node_coverage(harness_artifact, working_dir, config)
        }
        Language::Go => collect_go_coverage(
            ".",
            "TestWrkr",
            working_dir,
            config,
        ),
        Language::C | Language::Cpp => collect_c_coverage(harness_artifact, working_dir, config),
        Language::Java => collect_java_coverage(harness_artifact, working_dir, config),
        Language::Html | _ => None,
    }
}

/// Collect real coverage for a surface by running the test file with coverage instrumentation.
///
/// Determines language from the surface's file path, runs the appropriate coverage collector
/// (llvm-cov for Rust, coverage.py for Python, c8/istanbul/V8 for JS/TS), and returns
/// line/branch coverage data when available.
pub fn collect_real_coverage_for_surface(
    surface_file_path: &str,
    test_file: &str,
    project_root: &Path,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let lang = Language::from_path(Path::new(surface_file_path))?;
    if !is_coverage_available(lang) {
        debug!(lang = ?lang, "coverage tools not available for surface language");
        return None;
    }

    let test_path = Path::new(test_file);
    let working_dir = project_root.to_string_lossy();

    match lang {
        Language::Python => collect_python_coverage(test_path, &working_dir, config, Some(surface_file_path)),
        Language::TypeScript | Language::Tsx => collect_node_coverage(test_path, &working_dir, config),
        Language::Rust => {
            let binary = project_root.join("target").join("debug").join("deps").join(
                test_path.file_stem().unwrap_or_default(),
            );
            if binary.exists() {
                collect_rust_coverage(test_path, &binary, &working_dir, config, Some(surface_file_path))
            } else {
                debug!("Rust test binary not found, run cargo test first");
                None
            }
        }
        Language::Go => {
            let pkg_dir = test_path
                .parent()
                .and_then(|p| p.to_str())
                .unwrap_or(".");
            collect_go_coverage(pkg_dir, ".*", &working_dir, config)
        }
        Language::Java => collect_java_coverage(test_path, &working_dir, config),
        Language::C | Language::Cpp => collect_c_coverage(test_path, &working_dir, config),
        _ => None,
    }
}

/// JaCoCo version to download from Maven Central.
const JACOCO_VERSION: &str = "0.8.14";

/// Ensure jacocoagent.jar and jacococli.jar exist in ~/.cache/wrkr/tools/.
/// Downloads from Maven Central if missing. Returns (agent_path, cli_path) or None.
fn ensure_jacoco_tools() -> Option<(String, String)> {
    let cache_dir = dirs::cache_dir()
        .or_else(|| dirs::home_dir().map(|d| d.join(".cache")))
        .map(|d| d.join("wrkr").join("tools"))?;
    let _ = std::fs::create_dir_all(&cache_dir);

    let agent_jar = cache_dir.join("jacocoagent.jar");
    let cli_jar = cache_dir.join("jacococli.jar");

    if agent_jar.exists() && cli_jar.exists() {
        return Some((
            agent_jar.to_string_lossy().to_string(),
            cli_jar.to_string_lossy().to_string(),
        ));
    }

    // Download jacocoagent from org.jacoco.agent (runtime classifier)
    let agent_url = format!(
        "https://repo1.maven.org/maven2/org/jacoco/org.jacoco.agent/{}/org.jacoco.agent-{}-runtime.jar",
        JACOCO_VERSION, JACOCO_VERSION
    );
    if !agent_jar.exists() {
        if let Err(e) = download_file(&agent_url, &agent_jar) {
            debug!(err = %e, "failed to download jacocoagent.jar");
            return None;
        }
    }

    // Download jacococli from org.jacoco.cli (nodeps)
    let cli_url = format!(
        "https://repo1.maven.org/maven2/org/jacoco/org.jacoco.cli/{}/org.jacoco.cli-{}-nodeps.jar",
        JACOCO_VERSION, JACOCO_VERSION
    );
    if !cli_jar.exists() {
        if let Err(e) = download_file(&cli_url, &cli_jar) {
            debug!(err = %e, "failed to download jacococli.jar");
            let _ = std::fs::remove_file(&agent_jar);
            return None;
        }
    }

    Some((
        agent_jar.to_string_lossy().to_string(),
        cli_jar.to_string_lossy().to_string(),
    ))
}

fn download_file(url: &str, dest: &Path) -> std::io::Result<()> {
    let resp = reqwest::blocking::get(url).map_err(|e| {
        std::io::Error::new(std::io::ErrorKind::Other, e.to_string())
    })?;
    if !resp.status().is_success() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::Other,
            format!("HTTP {}", resp.status()),
        ));
    }
    let bytes = resp.bytes().map_err(|e| {
        std::io::Error::new(std::io::ErrorKind::Other, e.to_string())
    })?;
    std::fs::write(dest, bytes)
}

/// Collect coverage for a Java class using JaCoCo agent.
///
/// Flow: compile harness if .java, run with -javaagent:jacocoagent.jar,
/// generate CSV report via jacococli, parse for line/branch coverage.
pub fn collect_java_coverage(
    harness_path: &Path,
    working_dir: &str,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let (agent_jar, cli_jar) = ensure_jacoco_tools()?;

    let work_path = Path::new(working_dir);
    let harness_stem = harness_path.file_stem().and_then(|s| s.to_str())?;

    // Compile if harness is .java
    if harness_path.extension().and_then(|e| e.to_str()) == Some("java") {
        let compile = sandbox::exec(
            "javac",
            &[harness_path.file_name().and_then(|n| n.to_str()).unwrap_or("")],
            working_dir,
            config,
        );
        if !compile.success {
            return None;
        }
    }

    let jacoco_exec = work_path.join("jacoco.exec");
    let jacoco_exec_str = jacoco_exec.to_str().unwrap_or("jacoco.exec");

    // Run with JaCoCo agent
    let java_args = [
        format!("-javaagent:{}={}", agent_jar, format!("destfile={}", jacoco_exec_str)),
        "-cp".to_string(),
        working_dir.to_string(),
        harness_stem.to_string(),
    ];
    let run = sandbox::exec(
        "java",
        &java_args.iter().map(|s| s.as_str()).collect::<Vec<_>>(),
        working_dir,
        config,
    );
    if !run.success && !run.stdout.contains("OK:") && !run.stdout.contains("ERR:") {
        let _ = std::fs::remove_file(&jacoco_exec);
        return None;
    }

    if !jacoco_exec.exists() {
        return None;
    }

    // Generate CSV report
    let csv_path = work_path.join("jacoco_report.csv");
    let report = sandbox::exec(
        "java",
        &[
            "-jar",
            &cli_jar,
            "report",
            jacoco_exec_str,
            "--classfiles",
            working_dir,
            "--csv",
            csv_path.to_str().unwrap_or("jacoco_report.csv"),
        ],
        working_dir,
        config,
    );

    let _ = std::fs::remove_file(&jacoco_exec);

    if !report.success {
        let _ = std::fs::remove_file(&csv_path);
        return None;
    }

    let result = parse_jacoco_csv(&csv_path);
    let _ = std::fs::remove_file(&csv_path);
    result
}

/// Parse JaCoCo CSV report. Format: GROUP,PACKAGE,CLASS,INSTRUCTION_MISSED,INSTRUCTION_COVERED,
/// BRANCH_MISSED,BRANCH_COVERED,LINE_MISSED,LINE_COVERED,...
fn parse_jacoco_csv(csv_path: &Path) -> Option<CoverageReport> {
    let text = std::fs::read_to_string(csv_path).ok()?;
    let mut lines_total = 0u32;
    let mut lines_hit = 0u32;
    let mut branches_total = 0u32;
    let mut branches_hit = 0u32;
    let uncovered_lines = Vec::new();

    for line in text.lines().skip(1) {
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() < 9 {
            continue;
        }
        let line_missed: u32 = parts.get(7).and_then(|s| s.parse().ok()).unwrap_or(0);
        let line_covered: u32 = parts.get(8).and_then(|s| s.parse().ok()).unwrap_or(0);
        let branch_missed: u32 = parts.get(5).and_then(|s| s.parse().ok()).unwrap_or(0);
        let branch_covered: u32 = parts.get(6).and_then(|s| s.parse().ok()).unwrap_or(0);

        lines_total += line_missed + line_covered;
        lines_hit += line_covered;
        branches_total += branch_missed + branch_covered;
        branches_hit += branch_covered;

        // JaCoCo CSV doesn't list uncovered lines per-class; we approximate from totals
    }

    if lines_total == 0 {
        return None;
    }

    let line_coverage = lines_hit as f32 / lines_total as f32;
    let branch_coverage = if branches_total > 0 {
        branches_hit as f32 / branches_total as f32
    } else {
        line_coverage
    };

    Some(CoverageReport {
        line_coverage,
        branch_coverage,
        lines_hit,
        lines_total,
        branches_hit,
        branches_total,
        uncovered_lines,
    })
}

// ── Parsing helpers ──────────────────────────────────────────────────────────

/// Find an LLVM tool in the rustup toolchain sysroot.
fn find_llvm_tool(tool: &str) -> Option<String> {
    let output = std::process::Command::new("rustc")
        .args(["--print", "sysroot"])
        .output()
        .ok()?;
    let sysroot = String::from_utf8_lossy(&output.stdout).trim().to_string();

    let tool_path = Path::new(&sysroot)
        .join("lib")
        .join("rustlib")
        .join(current_target())
        .join("bin")
        .join(tool);

    if tool_path.exists() {
        return Some(tool_path.to_string_lossy().to_string());
    }

    // Also check the bin directory directly
    let alt_path = Path::new(&sysroot).join("bin").join(tool);
    if alt_path.exists() {
        return Some(alt_path.to_string_lossy().to_string());
    }

    None
}

fn current_target() -> String {
    let output = std::process::Command::new("rustc")
        .args(["-vV"])
        .output()
        .ok();
    if let Some(out) = output {
        let text = String::from_utf8_lossy(&out.stdout);
        for line in text.lines() {
            if let Some(host) = line.strip_prefix("host: ") {
                return host.trim().to_string();
            }
        }
    }
    "unknown".to_string()
}

/// Normalize path for comparison: use forward slashes and strip trailing path components.
fn path_matches(json_path: &str, surface_path: &str) -> bool {
    let a = json_path.replace('\\', "/").trim_end_matches('/').to_string();
    let b = surface_path.replace('\\', "/").trim_end_matches('/').to_string();
    a == b || a.ends_with(&b) || b.ends_with(&a)
}

/// Parse LLVM coverage export JSON.
/// Format: { "data": [{ "totals": {...}, "files": [{ "filename": "...", "segments": [[line, col, endLine, endCol, count], ...] }] }] }
/// Segments with count=0 are uncovered. When surface_file_path is provided, only extract uncovered lines for that file.
fn parse_llvm_cov_json(json_text: &str, surface_file_path: Option<&str>) -> Option<CoverageReport> {
    let val: serde_json::Value = serde_json::from_str(json_text).ok()?;
    let data = val.get("data")?.as_array()?.first()?;
    let totals = data.get("totals")?;

    let lines = totals.get("lines")?;
    let lines_total = lines.get("count")?.as_u64()? as u32;
    let lines_hit = lines.get("covered")?.as_u64()? as u32;

    let branches = totals.get("branches");
    let (branches_total, branches_hit) = if let Some(br) = branches {
        let bt = br.get("count").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        let bh = br.get("covered").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
        (bt, bh)
    } else {
        (0, 0)
    };

    let line_coverage = if lines_total > 0 {
        lines_hit as f32 / lines_total as f32
    } else {
        0.0
    };
    let branch_coverage = if branches_total > 0 {
        branches_hit as f32 / branches_total as f32
    } else {
        line_coverage
    };

    let mut uncovered_lines = Vec::new();
    if let Some(files) = data.get("files").and_then(|f| f.as_array()) {
        for file in files {
            let filename = file.get("filename").and_then(|v| v.as_str()).unwrap_or("");
            if surface_file_path.map_or(true, |sf| path_matches(filename, sf)) {
                if let Some(segments) = file.get("segments").and_then(|s| s.as_array()) {
                    for seg in segments {
                        if let Some(arr) = seg.as_array() {
                            if arr.len() >= 5 {
                                let count = arr.get(4).and_then(|v| v.as_u64()).unwrap_or(1);
                                if count == 0 {
                                    let line = arr.get(0).and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                                    if line > 0 && !uncovered_lines.contains(&line) {
                                        uncovered_lines.push(line);
                                    }
                                }
                            }
                        }
                    }
                }
                if surface_file_path.is_some() {
                    break;
                }
            }
        }
        uncovered_lines.sort_unstable();
    }

    Some(CoverageReport {
        line_coverage,
        branch_coverage,
        lines_hit,
        lines_total,
        branches_hit,
        branches_total,
        uncovered_lines,
    })
}

/// Parse Python `coverage json` output.
/// Per-file: missing_lines (array of line numbers), executed_lines. When surface_file_path
/// is provided, only extract uncovered lines for that file.
fn parse_coverage_py_json(json_path: &Path, surface_file_path: Option<&str>) -> Option<CoverageReport> {
    let text = std::fs::read_to_string(json_path).ok()?;
    let val: serde_json::Value = serde_json::from_str(&text).ok()?;

    let totals = val.get("totals")?;
    let lines_total = totals.get("num_statements")?.as_u64()? as u32;
    let lines_hit = lines_total - totals.get("missing_lines").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let branches_total = totals.get("num_branches").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let branches_hit = branches_total
        - totals
            .get("missing_branches")
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;

    let line_coverage = if lines_total > 0 {
        lines_hit as f32 / lines_total as f32
    } else {
        0.0
    };
    let branch_coverage = if branches_total > 0 {
        branches_hit as f32 / branches_total as f32
    } else {
        line_coverage
    };

    let mut uncovered_lines = Vec::new();
    if let Some(files) = val.get("files").and_then(|f| f.as_object()) {
        for (file_path, file_data) in files {
            if surface_file_path.map_or(true, |sf| path_matches(file_path, sf)) {
                if let Some(missing) = file_data.get("missing_lines").and_then(|v| v.as_array()) {
                    for line in missing {
                        if let Some(n) = line.as_u64() {
                            uncovered_lines.push(n as u32);
                        }
                    }
                }
                if surface_file_path.is_some() {
                    break;
                }
            }
        }
        uncovered_lines.sort_unstable();
    }

    Some(CoverageReport {
        line_coverage,
        branch_coverage,
        lines_hit,
        lines_total,
        branches_hit,
        branches_total,
        uncovered_lines,
    })
}

/// Parse V8 coverage JSON files from the coverage directory.
fn parse_v8_coverage_dir(cov_dir: &Path) -> Option<CoverageReport> {
    let entries = std::fs::read_dir(cov_dir).ok()?;
    let mut total_ranges = 0u32;
    let mut covered_ranges = 0u32;

    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let text = std::fs::read_to_string(&path).ok()?;
        let val: serde_json::Value = serde_json::from_str(&text).ok()?;

        if let Some(results) = val.get("result").and_then(|r| r.as_array()) {
            for script in results {
                // Skip node internal modules
                let url = script.get("url").and_then(|u| u.as_str()).unwrap_or("");
                if url.starts_with("node:") || url.contains("node_modules") {
                    continue;
                }
                if let Some(functions) = script.get("functions").and_then(|f| f.as_array()) {
                    for func in functions {
                        if let Some(ranges) = func.get("ranges").and_then(|r| r.as_array()) {
                            for range in ranges {
                                total_ranges += 1;
                                let count = range.get("count").and_then(|c| c.as_u64()).unwrap_or(0);
                                if count > 0 {
                                    covered_ranges += 1;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if total_ranges == 0 {
        return None;
    }

    let coverage = covered_ranges as f32 / total_ranges as f32;
    Some(CoverageReport {
        line_coverage: coverage,
        branch_coverage: coverage,
        lines_hit: covered_ranges,
        lines_total: total_ranges,
        branches_hit: covered_ranges,
        branches_total: total_ranges,
        uncovered_lines: vec![],
    })
}

/// Parse a Go cover profile (output of `go test -coverprofile=file`).
fn parse_go_cover_profile(cover_file: &Path) -> Option<CoverageReport> {
    let text = std::fs::read_to_string(cover_file).ok()?;
    let mut total_stmts = 0u32;
    let mut covered_stmts = 0u32;

    for line in text.lines().skip(1) {
        // Format: "file.go:startLine.startCol,endLine.endCol stmtCount count"
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() >= 3 {
            let stmts: u32 = parts[1].parse().unwrap_or(0);
            let count: u32 = parts[2].parse().unwrap_or(0);
            total_stmts += stmts;
            if count > 0 {
                covered_stmts += stmts;
            }
        }
    }

    if total_stmts == 0 {
        return None;
    }

    let coverage = covered_stmts as f32 / total_stmts as f32;
    Some(CoverageReport {
        line_coverage: coverage,
        branch_coverage: coverage,
        lines_hit: covered_stmts,
        lines_total: total_stmts,
        branches_hit: 0,
        branches_total: 0,
        uncovered_lines: vec![],
    })
}

/// Merge multiple coverage reports into a combined report.
pub fn merge_reports(reports: &[CoverageReport]) -> CoverageReport {
    if reports.is_empty() {
        return CoverageReport::default();
    }

    let real_reports: Vec<&CoverageReport> = reports.iter().filter(|r| r.is_real()).collect();
    if real_reports.is_empty() {
        return CoverageReport::default();
    }

    let mut total_lines = 0u32;
    let mut total_lines_hit = 0u32;
    let mut total_branches = 0u32;
    let mut total_branches_hit = 0u32;
    let mut all_uncovered = Vec::new();

    for r in &real_reports {
        total_lines += r.lines_total;
        total_lines_hit += r.lines_hit;
        total_branches += r.branches_total;
        total_branches_hit += r.branches_hit;
        all_uncovered.extend(&r.uncovered_lines);
    }

    let line_coverage = if total_lines > 0 {
        total_lines_hit as f32 / total_lines as f32
    } else {
        0.0
    };
    let branch_coverage = if total_branches > 0 {
        total_branches_hit as f32 / total_branches as f32
    } else {
        line_coverage
    };

    CoverageReport {
        line_coverage,
        branch_coverage,
        lines_hit: total_lines_hit,
        lines_total: total_lines,
        branches_hit: total_branches_hit,
        branches_total: total_branches,
        uncovered_lines: all_uncovered,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_llvm_cov_json_basic() {
        let json = r#"{
            "data": [{
                "totals": {
                    "lines": { "count": 100, "covered": 80 },
                    "branches": { "count": 20, "covered": 15 }
                }
            }]
        }"#;
        let report = parse_llvm_cov_json(json, None).unwrap();
        assert_eq!(report.lines_total, 100);
        assert_eq!(report.lines_hit, 80);
        assert!((report.line_coverage - 0.8).abs() < 0.01);
        assert_eq!(report.branches_total, 20);
        assert_eq!(report.branches_hit, 15);
        assert!((report.branch_coverage - 0.75).abs() < 0.01);
    }

    #[test]
    fn merge_empty() {
        let report = merge_reports(&[]);
        assert_eq!(report.lines_total, 0);
        assert_eq!(report.branch_coverage, 0.0);
    }

    #[test]
    fn merge_two_reports() {
        let a = CoverageReport {
            line_coverage: 0.8,
            branch_coverage: 0.7,
            lines_hit: 80,
            lines_total: 100,
            branches_hit: 7,
            branches_total: 10,
            uncovered_lines: vec![5, 10],
        };
        let b = CoverageReport {
            line_coverage: 0.6,
            branch_coverage: 0.5,
            lines_hit: 30,
            lines_total: 50,
            branches_hit: 5,
            branches_total: 10,
            uncovered_lines: vec![3],
        };
        let merged = merge_reports(&[a, b]);
        assert_eq!(merged.lines_total, 150);
        assert_eq!(merged.lines_hit, 110);
        assert_eq!(merged.branches_total, 20);
        assert_eq!(merged.branches_hit, 12);
        assert_eq!(merged.uncovered_lines.len(), 3);
    }

    #[test]
    fn coverage_report_is_real() {
        let empty = CoverageReport::default();
        assert!(!empty.is_real());

        let real = CoverageReport {
            lines_total: 10,
            lines_hit: 5,
            ..Default::default()
        };
        assert!(real.is_real());
    }

    #[test]
    fn tool_detection_returns_cached_result() {
        let tools1 = available_tools();
        let tools2 = available_tools();
        assert!(std::ptr::eq(tools1, tools2));
    }

    #[test]
    fn is_coverage_available_html_false() {
        assert!(!is_coverage_available(Language::Html));
    }

    #[test]
    fn parse_go_cover_profile_basic() {
        let tmp = std::env::temp_dir().join("wrkr_test_cover.out");
        std::fs::write(
            &tmp,
            "mode: set\nexample.go:1.1,5.1 3 1\nexample.go:7.1,10.1 2 0\n",
        )
        .unwrap();
        let report = parse_go_cover_profile(&tmp).unwrap();
        assert_eq!(report.lines_total, 5);
        assert_eq!(report.lines_hit, 3);
        let _ = std::fs::remove_file(&tmp);
    }
}
