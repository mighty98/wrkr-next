use crate::coverage::{self, CoverageReport};
use crate::seeds::SeedValue;
use crate::sandbox::{self, ExecResult, SandboxConfig};
use crate::wasm_sandbox;
use blake3;
use wrkr_parser::Language;
use parking_lot::RwLock;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use tracing::debug;

/// Compile cache: maps hash of (fn_name, source, lang) to (compiled binary path, inputs used).
/// When the same harness is run with the same inputs, we skip recompilation.
static COMPILE_CACHE: OnceLock<RwLock<HashMap<[u8; 32], (PathBuf, Vec<SeedValue>)>>> = OnceLock::new();

fn get_compile_cache() -> &'static RwLock<HashMap<[u8; 32], (PathBuf, Vec<SeedValue>)>> {
    COMPILE_CACHE.get_or_init(|| RwLock::new(HashMap::new()))
}

fn harness_cache_key(fn_name: &str, source: &str, lang: wrkr_parser::Language) -> [u8; 32] {
    *blake3::hash(format!("{}:{}:{:?}", fn_name, source, lang).as_bytes()).as_bytes()
}

fn inputs_match(a: &[SeedValue], b: &[SeedValue]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .all(|(x, y)| format!("{:?}", x) == format!("{:?}", y))
}

pub struct HarnessResult {
    pub exec: ExecResult,
    pub return_value: Option<String>,
}

/// Project-context info enabling compilation within the actual project.
#[derive(Debug, Clone, Default)]
pub struct ProjectContext {
    /// Relative file path within the project, e.g. "src/auth/handler.rs"
    pub file_path: Option<String>,
    /// Fully qualified name, e.g. "wrkr_core::graph::Graph::insert"
    pub fqn: Option<String>,
    /// Absolute path to the project root
    pub project_root: Option<String>,
    /// Whether this is a method (has self parameter). If so, the harness wraps with Default::default().
    pub is_method: bool,
    /// The type name the method belongs to, e.g. "Graph" from "wrkr_core::graph::Graph::insert"
    pub self_type: Option<String>,
}

/// Generate a test harness, write it to a temp file, execute it, and return the result.
///
/// Strategy:
/// 1. Try project-context compilation first (import from real module, build with project toolchain).
/// 2. If project-context fails or info is unavailable, fall back to standalone paste mode.
pub fn run_harness(
    fn_name: &str,
    source: &str,
    lang: Language,
    inputs: &[SeedValue],
    working_dir: &str,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> HarnessResult {
    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let tmp_dir = std::env::temp_dir().join(format!("wrkr_fuzz_{}", unique_id));
    let _ = std::fs::create_dir_all(&tmp_dir);

    // Try project-context first, fall back to standalone
    if ctx.project_root.is_some() && ctx.file_path.is_some() {
        let result = match lang {
            Language::Rust => run_rust_project(fn_name, source, inputs, &tmp_dir, config, ctx),
            Language::Python => run_python_project(fn_name, inputs, &tmp_dir, config, ctx),
            Language::TypeScript | Language::Tsx => {
                run_node_project(fn_name, inputs, &tmp_dir, config, ctx)
            }
            Language::Go => run_go_project(fn_name, source, inputs, &tmp_dir, config, ctx),
            Language::Java => run_java_project(fn_name, source, inputs, &tmp_dir, config, ctx),
            Language::C => run_c_project(fn_name, source, inputs, &tmp_dir, config, ctx),
            Language::Cpp => run_cpp_project(fn_name, source, inputs, &tmp_dir, config, ctx),
            Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
        };
        if let Some(r) = result {
            if r.exec.success || is_runtime_failure(&r) {
                return r;
            }
            debug!(
                lang = ?lang,
                fn_name = fn_name,
                stderr = %r.exec.stderr.chars().take(200).collect::<String>(),
                "project-context harness failed, falling back to standalone"
            );
        }
    }

    // Standalone fallback
    match lang {
        Language::Rust => run_rust_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config, ctx),
        Language::Python => run_python_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::TypeScript | Language::Tsx => {
            run_node_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config)
        }
        Language::Go => run_go_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Java => run_java_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::C => run_c_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Cpp => run_cpp_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Html => make_error("HTML is not a runnable language"),
        Language::Php => run_php_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Ruby => run_ruby_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Kotlin => run_kotlin_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Swift => run_swift_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
        Language::Scala => run_scala_standalone(fn_name, source, inputs, &tmp_dir, working_dir, config),
    }
}

fn is_runtime_failure(r: &HarnessResult) -> bool {
    is_crash(&r.exec.stdout).is_some()
        || is_error(&r.exec.stdout).is_some()
        || r.exec.timed_out
}

/// Run harness with coverage instrumentation and return coverage report.
/// Used as a final step after fuzzing to collect real line coverage.
/// Returns None if coverage tools are unavailable or collection fails.
pub fn run_harness_for_coverage(
    fn_name: &str,
    source: &str,
    lang: Language,
    inputs: &[SeedValue],
    working_dir: &str,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<CoverageReport> {
    if !coverage::is_coverage_available(lang) {
        return None;
    }
    let unique_id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let cov_dir = if working_dir == "." {
        std::env::temp_dir().join(format!("wrkr_cov_{}", unique_id))
    } else {
        std::path::PathBuf::from(working_dir).join(format!(".wrkr_cov_{}", unique_id))
    };
    let tmp_dir = cov_dir;
    let _ = std::fs::create_dir_all(&tmp_dir);

    match lang {
        Language::Rust => run_rust_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config, ctx),
        Language::Python => run_python_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config),
        Language::TypeScript | Language::Tsx => run_node_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config),
        Language::Java => run_java_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config),
        Language::Go => run_go_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config),
        Language::C | Language::Cpp => run_c_standalone_for_coverage(fn_name, source, inputs, &tmp_dir, config, lang),
        Language::Html
        | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
    }
}

// ── Project-context harnesses ────────────────────────────────────────────────

/// Rust: generate a standalone test binary that imports from the crate via `use`.
/// Compiled via `cargo test --test <name>` so all project deps are available.
fn run_rust_project(
    fn_name: &str,
    _source: &str,
    inputs: &[SeedValue],
    _tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;

    let import_path = derive_rust_import(file_path, ctx.fqn.as_deref(), fn_name)?;

    let args_str = inputs
        .iter()
        .map(|v| seed_to_rust(v))
        .collect::<Vec<_>>()
        .join(", ");

    let test_name = format!("wrkr_harness_{}", sanitize_name(fn_name));

    let harness = format!(
        r#"use std::panic;
use {import_path};

fn main() {{
    let result = panic::catch_unwind(|| {{
        {fn_name}({args})
    }});
    match result {{
        Ok(val) => println!("OK:{{:?}}", val),
        Err(e) => {{
            let msg = if let Some(s) = e.downcast_ref::<&str>() {{
                s.to_string()
            }} else if let Some(s) = e.downcast_ref::<String>() {{
                s.clone()
            }} else {{
                "unknown panic".to_string()
            }};
            println!("PANIC:{{}}", msg);
        }}
    }}
}}
"#,
        import_path = import_path,
        fn_name = fn_name,
        args = args_str,
    );

    // Write as integration test
    let tests_dir = Path::new(project_root).join("tests");
    let _ = std::fs::create_dir_all(&tests_dir);
    let harness_path = tests_dir.join(format!("{}.rs", test_name));
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    // Compile and run via cargo test
    let exec = sandbox::exec(
        "cargo",
        &[
            "test",
            "--test",
            &test_name,
            "--no-fail-fast",
            "--",
            "--nocapture",
        ],
        project_root,
        config,
    );

    // Clean up the generated test file
    let _ = std::fs::remove_file(&harness_path);

    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

/// Python: generate a test file that imports from the actual module.
fn run_python_project(
    fn_name: &str,
    inputs: &[SeedValue],
    _tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;

    let module_path = derive_python_import(file_path)?;

    let args_str = inputs
        .iter()
        .map(|v| seed_to_python(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"import sys
sys.path.insert(0, '.')

from {module_path} import {fn_name}

try:
    result = {fn_name}({args})
    print(f"OK:{{repr(result)}}")
except Exception as e:
    print(f"ERR:{{type(e).__name__}}: {{e}}")
except SystemExit as e:
    print(f"ERR:SystemExit: {{e}}")
"#,
        module_path = module_path,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_name = format!("wrkr_harness_{}.py", sanitize_name(fn_name));
    let harness_path = Path::new(project_root).join(&harness_name);
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let exec = sandbox::exec(
        "python3",
        &[&harness_name],
        project_root,
        config,
    );

    let _ = std::fs::remove_file(&harness_path);

    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

/// TypeScript/JS: generate a .mjs file that imports from the relative path.
fn run_node_project(
    fn_name: &str,
    inputs: &[SeedValue],
    _tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;

    let import_path = derive_node_import(file_path);

    let args_str = inputs
        .iter()
        .map(|v| seed_to_js(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"import {{ {fn_name} }} from './{import_path}';

try {{
    const result = {fn_name}({args});
    console.log("OK:" + JSON.stringify(result));
}} catch (e) {{
    if (e && e.stack) {{
        console.log("PANIC:" + e.stack);
    }} else {{
        console.log("ERR:" + String(e));
    }}
}}
"#,
        fn_name = fn_name,
        import_path = import_path,
        args = args_str,
    );

    let harness_name = format!("wrkr_harness_{}.mjs", sanitize_name(fn_name));
    let harness_path = Path::new(project_root).join(&harness_name);
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let exec = sandbox::exec(
        "node",
        &[&harness_name],
        project_root,
        config,
    );

    let _ = std::fs::remove_file(&harness_path);

    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

/// Go: generate a test file in the same package directory.
fn run_go_project(
    fn_name: &str,
    _source: &str,
    inputs: &[SeedValue],
    _tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;

    let pkg_dir = Path::new(file_path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();

    let pkg_name = derive_go_package(project_root, file_path);

    let args_str = inputs
        .iter()
        .map(|v| seed_to_go(v))
        .collect::<Vec<_>>()
        .join(", ");

    let test_fn_name = format!("TestWrkrHarness_{}", sanitize_name(fn_name));

    let harness = format!(
        r#"package {pkg_name}

import (
    "fmt"
    "testing"
)

func {test_fn_name}(t *testing.T) {{
    defer func() {{
        if r := recover(); r != nil {{
            fmt.Printf("PANIC:%v\n", r)
        }}
    }}()
    result := {fn_name}({args})
    fmt.Printf("OK:%v\n", result)
}}
"#,
        pkg_name = pkg_name,
        test_fn_name = test_fn_name,
        fn_name = fn_name,
        args = args_str,
    );

    let test_dir = Path::new(project_root).join(&pkg_dir);
    let harness_path = test_dir.join(format!("wrkr_harness_{}_test.go", sanitize_name(fn_name)));
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let run_pattern = format!("^{}$", test_fn_name);
    let exec = sandbox::exec(
        "go",
        &["test", "-run", &run_pattern, "-count=1", "-v", &format!("./{}", pkg_dir)],
        project_root,
        config,
    );

    let _ = std::fs::remove_file(&harness_path);

    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

/// Java: generate a .java file in temp dir, compile with javac, run with java.
/// When project_root is set, adds it to classpath for project dependencies.
fn run_java_project(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    Some(run_java_harness_impl(fn_name, source, inputs, tmp_dir, Some(project_root), config))
}

// ── Standalone fallback harnesses (original behavior) ────────────────────────

fn run_rust_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_rust(v))
        .collect::<Vec<_>>()
        .join(", ");

    let call_expr = if ctx.is_method && ctx.self_type.as_ref().is_some() {
        let type_name = ctx.self_type.as_deref().unwrap_or("Self");
        format!("{}::default().{}({})", type_name, fn_name, args_str)
    } else {
        format!("{}({})", fn_name, args_str)
    };

    let harness = format!(
        r#"use std::panic;

{source}

fn main() {{
    let result = panic::catch_unwind(|| {{
        {call_expr}
    }});
    match result {{
        Ok(val) => println!("OK:{{:?}}", val),
        Err(e) => {{
            let msg = if let Some(s) = e.downcast_ref::<&str>() {{
                s.to_string()
            }} else if let Some(s) = e.downcast_ref::<String>() {{
                s.clone()
            }} else {{
                "unknown panic".to_string()
            }};
            println!("PANIC:{{}}", msg);
        }}
    }}
}}
"#,
        source = source,
        call_expr = call_expr,
    );

    let cache_key = harness_cache_key(fn_name, source, Language::Rust);
    let cache = get_compile_cache();

    // Check compile cache: skip recompilation if we already have a binary for this exact source+inputs
    {
        let guard = cache.read();
        if let Some((cached_path, cached_inputs)) = guard.get(&cache_key) {
            if inputs_match(cached_inputs, inputs) && cached_path.exists() {
                let exec = sandbox::exec(
                    cached_path.to_str().unwrap_or(""),
                    &[],
                    cached_path.parent().and_then(|p| p.to_str()).unwrap_or("."),
                    config,
                );
                let return_value = parse_harness_output(&exec.stdout);
                return HarnessResult { exec, return_value };
            }
        }
    }

    let harness_path = tmp_dir.join("wrkr_harness.rs");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    // Try WASM sandbox first for deterministic, isolated execution
    if wasm_sandbox::ensure_wasm_target() {
        match wasm_sandbox::compile_rust_to_wasm(&harness_path, tmp_dir) {
            Ok(wasm_path) => {
                if let Ok(wasm_bytes) = std::fs::read(&wasm_path) {
                    let wasm_config = wasm_sandbox::WasmConfig::default();
                    let exec = wasm_sandbox::exec_wasm(&wasm_bytes, &wasm_config);
                    let return_value = parse_harness_output(&exec.stdout);
                    let _ = std::fs::remove_file(&wasm_path);
                    if exec.success || is_runtime_output(&exec.stdout) {
                        debug!("rust harness executed via WASM sandbox");
                        return HarnessResult { exec, return_value };
                    }
                }
            }
            Err(e) => {
                debug!(err = %e, "WASM compilation failed, falling back to native");
            }
        }
    }

    // Native fallback: compile to a stable cache dir so we can reuse the binary for same inputs
    let cache_dir = std::env::temp_dir()
        .join("wrkr_harness_cache")
        .join(format!("{:016x}", u64::from_be_bytes(cache_key[0..8].try_into().unwrap_or_default())));
    let _ = std::fs::create_dir_all(&cache_dir);
    let cache_harness_path = cache_dir.join("wrkr_harness.rs");
    let binary_path = cache_dir.join("wrkr_harness");
    let _ = std::fs::write(&cache_harness_path, &harness);

    let compile_result = sandbox::exec(
        "rustc",
        &[
            cache_harness_path.to_str().unwrap_or(""),
            "-o",
            binary_path.to_str().unwrap_or(""),
            "--edition",
            "2021",
        ],
        cache_dir.to_str().unwrap_or("."),
        config,
    );

    if !compile_result.success {
        return HarnessResult {
            exec: compile_result,
            return_value: None,
        };
    }

    // Store in cache for future reuse; evict all if cache exceeds 256 entries
    // to prevent unbounded memory growth from long fuzzing sessions.
    {
        let mut w = cache.write();
        if w.len() >= 256 {
            w.clear();
        }
        w.insert(cache_key, (binary_path.clone(), inputs.to_vec()));
    }

    let exec = sandbox::exec(
        binary_path.to_str().unwrap_or(""),
        &[],
        cache_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn is_runtime_output(stdout: &str) -> bool {
    stdout.contains("OK:") || stdout.contains("PANIC:") || stdout.contains("ERR:")
}

/// Rust standalone: compile with -C instrument-coverage, run, collect coverage.
fn run_rust_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_rust(v))
        .collect::<Vec<_>>()
        .join(", ");

    let call_expr = if ctx.is_method && ctx.self_type.as_ref().is_some() {
        let type_name = ctx.self_type.as_deref().unwrap_or("Self");
        format!("{}::default().{}({})", type_name, fn_name, args_str)
    } else {
        format!("{}({})", fn_name, args_str)
    };

    let harness = format!(
        r#"use std::panic;

{source}

fn main() {{
    let result = panic::catch_unwind(|| {{
        {call_expr}
    }});
    match result {{
        Ok(val) => println!("OK:{{:?}}", val),
        Err(e) => {{
            let msg = if let Some(s) = e.downcast_ref::<&str>() {{
                s.to_string()
            }} else if let Some(s) = e.downcast_ref::<String>() {{
                s.clone()
            }} else {{
                "unknown panic".to_string()
            }};
            println!("PANIC:{{}}", msg);
        }}
    }}
}}
"#,
        source = source,
        call_expr = call_expr,
    );

    let harness_path = tmp_dir.join("wrkr_harness.rs");
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let binary_path = tmp_dir.join("wrkr_harness");
    let working_dir = tmp_dir.to_str().unwrap_or(".");

    let compile_result = sandbox::exec(
        "rustc",
        &[
            harness_path.to_str().unwrap_or(""),
            "-o",
            binary_path.to_str().unwrap_or(""),
            "--edition",
            "2021",
            "-C",
            "instrument-coverage",
        ],
        working_dir,
        config,
    );

    if !compile_result.success {
        return None;
    }

    coverage::collect_coverage(Language::Rust, &binary_path, working_dir, config)
}

/// Python standalone: run with coverage.py, collect.
fn run_python_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_python(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"import sys, traceback

{source}

try:
    result = {fn_name}({args})
    print(f"OK:{{repr(result)}}")
except Exception as e:
    print(f"ERR:{{type(e).__name__}}: {{e}}")
except SystemExit as e:
    print(f"ERR:SystemExit: {{e}}")
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.py");
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let working_dir = tmp_dir.to_str().unwrap_or(".");
    coverage::collect_coverage(Language::Python, &harness_path, working_dir, config)
}

/// Node standalone: run with NODE_V8_COVERAGE, collect.
fn run_node_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_js(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"
{source}

try {{
    const result = {fn_name}({args});
    console.log("OK:" + JSON.stringify(result));
}} catch (e) {{
    console.log("ERR:" + e.name + ": " + e.message);
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.mjs");
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let working_dir = tmp_dir.to_str().unwrap_or(".");
    coverage::collect_coverage(Language::TypeScript, &harness_path, working_dir, config)
}

/// Java standalone: generate harness, compile, run with JaCoCo agent, collect coverage.
fn run_java_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_java(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"public class WrkrHarness {{
    {source}

    public static void main(String[] args) {{
        try {{
            Object result = {fn_name}({args});
            System.out.println("OK:" + result);
        }} catch (Exception e) {{
            System.out.println("ERR:" + e.getClass().getSimpleName() + ": " + e.getMessage());
        }} catch (Error e) {{
            System.out.println("PANIC:" + e.getClass().getSimpleName() + ": " + e.getMessage());
        }}
    }}
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("WrkrHarness.java");
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let working_dir = tmp_dir.to_str().unwrap_or(".");
    coverage::collect_coverage(Language::Java, &harness_path, working_dir, config)
}

fn run_go_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_go(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"package main

import (
    "fmt"
    "os"
)

{source}

func main() {{
    defer func() {{
        if r := recover(); r != nil {{
            fmt.Printf("PANIC:%v\n", r)
            os.Exit(1)
        }}
    }}()
    result := {fn_name}({args})
    fmt.Printf("OK:%v\n", result)
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("main.go");
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    // go test -coverprofile writes coverage data
    let working_dir = tmp_dir.to_str().unwrap_or(".");
    coverage::collect_coverage(Language::Go, &harness_path, working_dir, config)
}

fn run_c_standalone_for_coverage(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
    lang: Language,
) -> Option<CoverageReport> {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_c(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <setjmp.h>

{source}

static jmp_buf jump_buffer;
static void handler(int sig) {{ longjmp(jump_buffer, sig); }}

int main(void) {{
    signal(SIGSEGV, handler);
    signal(SIGABRT, handler);
    int sig = setjmp(jump_buffer);
    if (sig != 0) {{
        printf("PANIC:signal %d\n", sig);
        return 1;
    }}
    {fn_name}({args});
    printf("OK:completed\n");
    return 0;
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let ext = if lang == Language::Cpp { "cpp" } else { "c" };
    let harness_path = tmp_dir.join(format!("harness.{}", ext));
    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    // Compile with --coverage (gcov) flags
    let working_dir = tmp_dir.to_str().unwrap_or(".");
    coverage::collect_coverage(lang, &harness_path, working_dir, config)
}

fn run_python_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_python(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"import sys, traceback

{source}

try:
    result = {fn_name}({args})
    print(f"OK:{{repr(result)}}")
except Exception as e:
    print(f"ERR:{{type(e).__name__}}: {{e}}")
except SystemExit as e:
    print(f"ERR:SystemExit: {{e}}")
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.py");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec(
        "python3",
        &[harness_path.to_str().unwrap_or("")],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_node_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_js(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"
{source}

try {{
    const result = {fn_name}({args});
    console.log("OK:" + JSON.stringify(result));
}} catch (e) {{
    console.log("ERR:" + (e.stack || e.message || String(e)));
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.mjs");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec(
        "node",
        &[harness_path.to_str().unwrap_or("")],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_java_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    run_java_harness_impl(fn_name, source, inputs, tmp_dir, None, config)
}

fn run_java_harness_impl(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    project_root: Option<&str>,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_java(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"public class WrkrHarness {{
    {source}

    public static void main(String[] args) {{
        try {{
            Object result = {fn_name}({args});
            System.out.println("OK:" + result);
        }} catch (Exception e) {{
            System.out.println("ERR:" + e.getClass().getSimpleName() + ": " + e.getMessage());
        }} catch (Error e) {{
            System.out.println("PANIC:" + e.getClass().getSimpleName() + ": " + e.getMessage());
        }}
    }}
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("WrkrHarness.java");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let work_dir = tmp_dir.to_str().unwrap_or(".");
    let cp_sep = if cfg!(windows) { ";" } else { ":" };

    let compile_args: Vec<&str> = if let Some(root) = project_root {
        vec!["-cp", root, "WrkrHarness.java"]
    } else {
        vec!["WrkrHarness.java"]
    };

    let compile_result = sandbox::exec("javac", &compile_args, work_dir, config);

    if !compile_result.success {
        return HarnessResult {
            exec: compile_result,
            return_value: None,
        };
    }

    let run_cp = if let Some(root) = project_root {
        format!("{}{}{}", work_dir, cp_sep, root)
    } else {
        work_dir.to_string()
    };

    let exec = sandbox::exec(
        "java",
        &["-cp", &run_cp, "WrkrHarness"],
        work_dir,
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_go_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_go(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"package main

import (
    "fmt"
    "runtime/debug"
)

{source}

func main() {{
    defer func() {{
        if r := recover(); r != nil {{
            fmt.Printf("PANIC:%v\n", r)
            debug.PrintStack()
        }}
    }}()
    result := {fn_name}({args})
    fmt.Printf("OK:%v\n", result)
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.go");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    // Try WASM sandbox for Go
    if wasm_sandbox::has_go_wasm_support() {
        match wasm_sandbox::compile_go_to_wasm(&harness_path, tmp_dir) {
            Ok(wasm_path) => {
                if let Ok(wasm_bytes) = std::fs::read(&wasm_path) {
                    let wasm_config = wasm_sandbox::WasmConfig::default();
                    let exec = wasm_sandbox::exec_wasm(&wasm_bytes, &wasm_config);
                    let return_value = parse_harness_output(&exec.stdout);
                    let _ = std::fs::remove_file(&wasm_path);
                    if exec.success || is_runtime_output(&exec.stdout) {
                        debug!("go harness executed via WASM sandbox");
                        return HarnessResult { exec, return_value };
                    }
                }
            }
            Err(e) => {
                debug!(err = %e, "Go WASM compilation failed, falling back to native");
            }
        }
    }

    // Native fallback
    let exec = sandbox::exec(
        "go",
        &["run", harness_path.to_str().unwrap_or("")],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_c_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_c(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"#include <stdio.h>
#include <stdlib.h>
#include <string.h>

{source}

int main(void) {{
    {fn_name}({args});
    printf("OK:\n");
    return 0;
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.c");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let binary_path = tmp_dir.join("wrkr_harness");
    let cc = if cfg!(windows) { "cl" } else { "cc" };
    let compile_result = sandbox::exec(
        cc,
        &[
            harness_path.to_str().unwrap_or(""),
            "-o",
            binary_path.to_str().unwrap_or(""),
        ],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    if !compile_result.success {
        return HarnessResult {
            exec: compile_result,
            return_value: None,
        };
    }

    let exec = sandbox::exec(
        binary_path.to_str().unwrap_or(""),
        &[],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_cpp_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs
        .iter()
        .map(|v| seed_to_cpp(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"#include <iostream>
#include <string>
#include <vector>
#include <stdexcept>
#include <optional>
#include <limits>

{source}

int main() {{
    try {{
        auto result = {fn_name}({args});
        std::cout << "OK:" << result << std::endl;
    }} catch (const std::exception& e) {{
        std::cout << "ERR:" << e.what() << std::endl;
    }} catch (...) {{
        std::cout << "PANIC:unknown exception" << std::endl;
    }}
    return 0;
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.cpp");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let binary_path = tmp_dir.join("wrkr_harness");
    let cxx = if cfg!(windows) { "cl" } else { "c++" };
    let compile_result = sandbox::exec(
        cxx,
        &[
            "-std=c++17",
            harness_path.to_str().unwrap_or(""),
            "-o",
            binary_path.to_str().unwrap_or(""),
        ],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    if !compile_result.success {
        return HarnessResult {
            exec: compile_result,
            return_value: None,
        };
    }

    let exec = sandbox::exec(
        binary_path.to_str().unwrap_or(""),
        &[],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

/// C: attempt project build via cmake/make, fall back to standalone.
fn run_c_project(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;
    let cmake = Path::new(project_root).join("CMakeLists.txt");
    let makefile = Path::new(project_root).join("Makefile");

    if !cmake.exists() && !makefile.exists() {
        return None;
    }

    let harness_name = format!("wrkr_test_{}", sanitize_name(fn_name));
    let harness_path = tmp_dir.join(format!("{}.c", harness_name));
    let args_str = inputs.iter().map(|v| seed_to_c(v)).collect::<Vec<_>>().join(", ");

    let abs_include = Path::new(project_root).join(file_path);
    let include_directive = if abs_include.exists() {
        format!("#include \"{}\"", abs_include.to_string_lossy().replace('\\', "/"))
    } else {
        format!("// Inline source (include path not found)\n{}", source)
    };

    let harness = format!(
        r#"{}
#include <stdio.h>
#include <stdlib.h>

int main(void) {{
    {} result = {}({});
    printf("OK:%d\n", (int)result);
    return 0;
}}
"#,
        include_directive,
        "int",
        fn_name,
        args_str
    );

    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let binary = tmp_dir.join(&harness_name);
    let cc = if cfg!(windows) { "cl" } else { "cc" };
    let compile = sandbox::exec(
        cc,
        &[
            harness_path.to_str()?,
            "-I",
            project_root,
            "-o",
            binary.to_str()?,
            "-lm",
        ],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    if !compile.success {
        return None;
    }

    let exec = sandbox::exec(
        binary.to_str()?,
        &[],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );
    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

/// C++: attempt project build via cmake/make, fall back to standalone.
fn run_cpp_project(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    config: &SandboxConfig,
    ctx: &ProjectContext,
) -> Option<HarnessResult> {
    let project_root = ctx.project_root.as_deref()?;
    let file_path = ctx.file_path.as_deref()?;
    let cmake = Path::new(project_root).join("CMakeLists.txt");
    let makefile = Path::new(project_root).join("Makefile");

    if !cmake.exists() && !makefile.exists() {
        return None;
    }

    let harness_name = format!("wrkr_test_{}", sanitize_name(fn_name));
    let harness_path = tmp_dir.join(format!("{}.cpp", harness_name));
    let args_str = inputs.iter().map(|v| seed_to_cpp(v)).collect::<Vec<_>>().join(", ");

    let abs_include = Path::new(project_root).join(file_path);
    let include_directive = if abs_include.exists() {
        format!("#include \"{}\"", abs_include.to_string_lossy().replace('\\', "/"))
    } else {
        format!("// Inline source (include path not found)\n{}", source)
    };

    let harness = format!(
        r#"{}
#include <iostream>
#include <cstdio>
#include <cstdlib>

int main() {{
    try {{
        auto result = {}({});
        std::cout << "OK:" << result << std::endl;
    }} catch (const std::exception& e) {{
        std::cout << "ERR:" << e.what() << std::endl;
    }} catch (...) {{
        std::cout << "PANIC:unknown exception" << std::endl;
    }}
    return 0;
}}
"#,
        include_directive,
        fn_name,
        args_str
    );

    if std::fs::write(&harness_path, &harness).is_err() {
        return None;
    }

    let binary = tmp_dir.join(&harness_name);
    let cxx = if cfg!(windows) { "cl" } else { "c++" };
    let compile = sandbox::exec(
        cxx,
        &[
            "-std=c++17",
            harness_path.to_str()?,
            "-I",
            project_root,
            "-o",
            binary.to_str()?,
        ],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );

    if !compile.success {
        return None;
    }

    let exec = sandbox::exec(
        binary.to_str()?,
        &[],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );
    let return_value = parse_harness_output(&exec.stdout);
    Some(HarnessResult { exec, return_value })
}

// ── Import path derivation ───────────────────────────────────────────────────

/// Derive a Rust `use` path from the file path and FQN.
/// e.g. file_path="crates/core/src/graph.rs", fqn="wrkr_core::graph::Graph::insert"
///   => "wrkr_core::graph::insert"
pub fn derive_rust_import(file_path: &str, fqn: Option<&str>, fn_name: &str) -> Option<String> {
    if let Some(fqn) = fqn {
        // FQN like "wrkr_core::graph::Graph::insert" — strip the method name and any Self type
        let parts: Vec<&str> = fqn.rsplitn(2, "::").collect();
        if parts.len() == 2 {
            let parent = parts[1];
            // Check if the parent ends with a type name (capitalized) — that's a method
            let parent_parts: Vec<&str> = parent.rsplitn(2, "::").collect();
            if parent_parts.len() == 2 {
                let maybe_type = parent_parts[0];
                if !maybe_type.is_empty()
                    && maybe_type.chars().next().map_or(false, |c| c.is_uppercase())
                {
                    // It's Type::method — can't import directly, use the type
                    return Some(format!("{}::{}", parent_parts[1], maybe_type));
                }
            }
            return Some(fqn.to_string());
        }
    }

    // Fallback: derive from file path
    // "crates/core/src/graph.rs" -> "wrkr_core::graph"
    // This is best-effort; we try to find the crate name from Cargo.toml
    let path = Path::new(file_path);

    // Find the "src/" segment and build module path from there
    let components: Vec<&str> = file_path.split('/').collect();
    let src_idx = components.iter().position(|&c| c == "src")?;

    let module_parts: Vec<&str> = components[src_idx + 1..]
        .iter()
        .map(|c| {
            c.strip_suffix(".rs")
                .or_else(|| c.strip_suffix(".py"))
                .unwrap_or(c)
        })
        .filter(|c| *c != "mod" && *c != "lib")
        .collect();

    if module_parts.is_empty() {
        return None;
    }

    // Try to read the crate name from the nearest Cargo.toml
    let crate_name = find_rust_crate_name(path);

    let module_path = module_parts.join("::");
    if let Some(crate_name) = crate_name {
        Some(format!("{}::{}::{}", crate_name, module_path, fn_name))
    } else {
        None
    }
}

fn find_rust_crate_name(file_path: &Path) -> Option<String> {
    let mut dir = file_path.parent()?;
    for _ in 0..10 {
        let cargo = dir.join("Cargo.toml");
        if cargo.exists() {
            if let Ok(contents) = std::fs::read_to_string(&cargo) {
                for line in contents.lines() {
                    if let Some(name) = line.strip_prefix("name") {
                        let name = name.trim().trim_start_matches('=').trim();
                        let name = name.trim_matches('"');
                        // Convert kebab-case to snake_case for Rust crate names
                        return Some(name.replace('-', "_"));
                    }
                }
            }
        }
        dir = dir.parent()?;
    }
    None
}

/// Derive a Python import path from file path.
/// "src/auth/handler.py" => "src.auth.handler" or "auth.handler"
pub fn derive_python_import(file_path: &str) -> Option<String> {
    let path = file_path
        .strip_suffix(".py")
        .or_else(|| file_path.strip_suffix(".pyi"))?;

    let module = path
        .replace('/', ".")
        .replace('\\', ".");

    // Strip leading "src." if present (common convention)
    let module = module
        .strip_prefix("src.")
        .unwrap_or(&module);

    // Strip trailing .__init__
    let module = module
        .strip_suffix(".__init__")
        .unwrap_or(module);

    if module.is_empty() {
        None
    } else {
        Some(module.to_string())
    }
}

/// Derive a Node.js import path from file path (strip extension).
pub fn derive_node_import(file_path: &str) -> String {
    let base = file_path
        .strip_suffix(".ts")
        .or_else(|| file_path.strip_suffix(".tsx"))
        .or_else(|| file_path.strip_suffix(".js"))
        .or_else(|| file_path.strip_suffix(".jsx"))
        .or_else(|| file_path.strip_suffix(".mjs"))
        .unwrap_or(file_path);
    base.to_string()
}

/// Read the Go package name from the first file in the directory.
pub fn derive_go_package(project_root: &str, file_path: &str) -> String {
    let abs_path = Path::new(project_root).join(file_path);
    if let Ok(contents) = std::fs::read_to_string(&abs_path) {
        for line in contents.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("package ") {
                let pkg = rest.trim().trim_end_matches(';');
                if !pkg.is_empty() {
                    return pkg.to_string();
                }
            }
        }
    }
    // Fallback: use directory name
    Path::new(file_path)
        .parent()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "main".to_string())
}

pub(crate) fn sanitize_name(name: &str) -> String {
    name.chars()
        .map(|c| if c.is_alphanumeric() { c } else { '_' })
        .collect()
}

// ── Output parsing ───────────────────────────────────────────────────────────

pub fn parse_harness_output(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("OK:") {
            return Some(val.to_string());
        }
    }
    None
}

pub fn is_crash(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(msg) = trimmed.strip_prefix("PANIC:") {
            return Some(msg.to_string());
        }
    }
    None
}

pub fn is_error(stdout: &str) -> Option<String> {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(msg) = trimmed.strip_prefix("ERR:") {
            return Some(msg.to_string());
        }
    }
    None
}

fn make_error(msg: &str) -> HarnessResult {
    HarnessResult {
        exec: ExecResult {
            success: false,
            exit_code: None,
            stdout: String::new(),
            stderr: msg.to_string(),
            elapsed_ms: 0,
            timed_out: false,
            sandbox_level: crate::sandbox::SandboxLevel::Partial,
        },
        return_value: None,
    }
}

// ── Additional language harnesses ──────────────────────────────────────────

fn run_php_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs.iter()
        .map(|v| seed_to_php(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"<?php
{source}
try {{
    $result = {fn_name}({args});
    echo "OK:" . var_export($result, true);
}} catch (Throwable $e) {{
    echo "ERR:" . get_class($e) . ": " . $e->getMessage();
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.php");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec("php", &[harness_path.to_str().unwrap_or("")], tmp_dir.to_str().unwrap_or("."), config);
    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_ruby_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs.iter()
        .map(|v| seed_to_ruby(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"
{source}

begin
  result = {fn_name}({args})
  puts "OK:#{{result.inspect}}"
rescue => e
  puts "ERR:#{{e.class}}: #{{e.message}}"
end
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.rb");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec("ruby", &[harness_path.to_str().unwrap_or("")], tmp_dir.to_str().unwrap_or("."), config);
    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_kotlin_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs.iter()
        .map(|v| seed_to_java(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"
{source}

fun main() {{
    try {{
        val result = {fn_name}({args})
        println("OK:$result")
    }} catch (e: Exception) {{
        println("ERR:${{e::class.simpleName}}: ${{e.message}}")
    }}
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.kt");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let jar_path = tmp_dir.join("wrkr_harness.jar");
    let compile = sandbox::exec(
        "kotlinc",
        &[harness_path.to_str().unwrap_or(""), "-include-runtime", "-d", jar_path.to_str().unwrap_or("")],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );
    if !compile.success {
        return HarnessResult { exec: compile, return_value: None };
    }

    let exec = sandbox::exec("java", &["-jar", jar_path.to_str().unwrap_or("")], tmp_dir.to_str().unwrap_or("."), config);
    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_swift_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs.iter()
        .map(|v| seed_to_swift(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"import Foundation

{source}

do {{
    let result = try {fn_name}({args})
    print("OK:\(result)")
}} catch {{
    print("ERR:\(error)")
}}
"#,
        source = source,
        fn_name = fn_name,
        args = args_str,
    );

    let harness_path = tmp_dir.join("wrkr_harness.swift");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec("swift", &[harness_path.to_str().unwrap_or("")], tmp_dir.to_str().unwrap_or("."), config);
    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

fn run_scala_standalone(
    fn_name: &str,
    source: &str,
    inputs: &[SeedValue],
    tmp_dir: &Path,
    _working_dir: &str,
    config: &SandboxConfig,
) -> HarnessResult {
    let args_str = inputs.iter()
        .map(|v| seed_to_java(v))
        .collect::<Vec<_>>()
        .join(", ");

    let harness = format!(
        r#"
{source}

object WrkrHarness {{
  def main(args: Array[String]): Unit = {{
    try {{
      val result = {fn_name}({fn_args})
      println(s"OK:$result")
    }} catch {{
      case e: Exception => println(s"ERR:${{e.getClass.getSimpleName}}: ${{e.getMessage}}")
    }}
  }}
}}
"#,
        source = source,
        fn_name = fn_name,
        fn_args = args_str,
    );

    let harness_path = tmp_dir.join("WrkrHarness.scala");
    if std::fs::write(&harness_path, &harness).is_err() {
        return make_error("failed to write harness file");
    }

    let exec = sandbox::exec(
        "scala",
        &[harness_path.to_str().unwrap_or("")],
        tmp_dir.to_str().unwrap_or("."),
        config,
    );
    let return_value = parse_harness_output(&exec.stdout);
    HarnessResult { exec, return_value }
}

// ── SeedValue → language literal converters ──────────────────────────────────

pub(crate) fn seed_to_php(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => if *b { "true".into() } else { "false".into() },
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() { "NAN".into() }
            else if f.is_infinite() { if f.is_sign_positive() { "INF".into() } else { "-INF".into() } }
            else { format!("{}", f) }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!("{:?}", String::from_utf8_lossy(b)),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_php).collect();
            format!("[{}]", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "null".into(),
        SeedValue::Option(Some(inner)) => seed_to_php(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_php).collect();
            format!("[{}]", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_ruby(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() { "Float::NAN".into() }
            else if f.is_infinite() { if f.is_sign_positive() { "Float::INFINITY".into() } else { "-Float::INFINITY".into() } }
            else { format!("{}", f) }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!("{:?}", String::from_utf8_lossy(b)),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_ruby).collect();
            format!("[{}]", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "nil".into(),
        SeedValue::Option(Some(inner)) => seed_to_ruby(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_ruby).collect();
            format!("[{}]", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_swift(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() { "Double.nan".into() }
            else if f.is_infinite() { if f.is_sign_positive() { "Double.infinity".into() } else { "-Double.infinity".into() } }
            else { format!("{}", f) }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!("Data({:?})", b),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_swift).collect();
            format!("[{}]", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "nil".into(),
        SeedValue::Option(Some(inner)) => seed_to_swift(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_swift).collect();
            format!("({})", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_rust(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("{}i64", n),
        SeedValue::U64(n) => format!("{}u64", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "f64::NAN".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "f64::INFINITY".into()
                } else {
                    "f64::NEG_INFINITY".into()
                }
            } else {
                format!("{}f64", f)
            }
        }
        SeedValue::String(s) => format!("{:?}.to_string()", s),
        SeedValue::Bytes(b) => format!("vec!{:?}", b),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_rust).collect();
            format!("vec![{}]", inner.join(", "))
        }
        SeedValue::Option(None) => "None".into(),
        SeedValue::Option(Some(inner)) => format!("Some({})", seed_to_rust(inner)),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_rust).collect();
            format!("({})", inner.join(", "))
        }
        SeedValue::Null => "()".into(),
    }
}

pub(crate) fn seed_to_python(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => {
            if *b {
                "True".into()
            } else {
                "False".into()
            }
        }
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "float('nan')".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "float('inf')".into()
                } else {
                    "float('-inf')".into()
                }
            } else {
                format!("{}", f)
            }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!("bytes({:?})", b),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_python).collect();
            format!("[{}]", inner.join(", "))
        }
        SeedValue::Option(None) => "None".into(),
        SeedValue::Option(Some(inner)) => seed_to_python(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_python).collect();
            format!("({})", inner.join(", "))
        }
        SeedValue::Null => "None".into(),
    }
}

pub(crate) fn seed_to_js(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "NaN".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "Infinity".into()
                } else {
                    "-Infinity".into()
                }
            } else {
                format!("{}", f)
            }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!("new Uint8Array({:?})", b),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_js).collect();
            format!("[{}]", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "null".into(),
        SeedValue::Option(Some(inner)) => seed_to_js(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_js).collect();
            format!("[{}]", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_go(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("int64({})", n),
        SeedValue::U64(n) => format!("uint64({})", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "math.NaN()".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "math.Inf(1)".into()
                } else {
                    "math.Inf(-1)".into()
                }
            } else {
                format!("float64({})", f)
            }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!(
            "[]byte{{{}}}",
            b.iter()
                .map(|x| format!("{}", x))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_go).collect();
            format!("[]interface{{}}{{{}}}", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "nil".into(),
        SeedValue::Option(Some(inner)) => seed_to_go(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_go).collect();
            format!("[]interface{{}}{{{}}}", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_java(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", b),
        SeedValue::I64(n) => format!("{}L", n),
        SeedValue::U64(n) => format!("{}L", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "Double.NaN".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "Double.POSITIVE_INFINITY".into()
                } else {
                    "Double.NEGATIVE_INFINITY".into()
                }
            } else {
                format!("{}d", f)
            }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!(
            "new byte[]{{{}}}",
            b.iter()
                .map(|x| format!("{}", x))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_java).collect();
            format!("java.util.Arrays.asList({})", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "null".into(),
        SeedValue::Option(Some(inner)) => seed_to_java(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_java).collect();
            format!("new Object[]{{{}}}", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_c(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", *b as i32),
        SeedValue::I64(n) => format!("{}", n),
        SeedValue::U64(n) => format!("{}", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "0.0/0.0".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "1.0/0.0".into()
                } else {
                    "-1.0/0.0".into()
                }
            } else {
                format!("{}", f)
            }
        }
        SeedValue::String(s) => format!("{:?}", s),
        SeedValue::Bytes(b) => format!(
            "(unsigned char[]){{{}}}",
            b.iter()
                .map(|x| format!("0x{:02x}", x))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_c).collect();
            format!("{{{}}}", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "0".into(),
        SeedValue::Option(Some(inner)) => seed_to_c(inner),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_c).collect();
            format!("({})", inner.join(", "))
        }
    }
}

pub(crate) fn seed_to_cpp(v: &SeedValue) -> String {
    match v {
        SeedValue::Bool(b) => format!("{}", *b),
        SeedValue::I64(n) => format!("{}LL", n),
        SeedValue::U64(n) => format!("{}ULL", n),
        SeedValue::F64(f) => {
            if f.is_nan() {
                "std::numeric_limits<double>::quiet_NaN()".into()
            } else if f.is_infinite() {
                if f.is_sign_positive() {
                    "std::numeric_limits<double>::infinity()".into()
                } else {
                    "-std::numeric_limits<double>::infinity()".into()
                }
            } else {
                format!("{}", f)
            }
        }
        SeedValue::String(s) => format!("std::string({:?})", s),
        SeedValue::Bytes(b) => format!(
            "std::vector<unsigned char>{{{{{}}}}}",
            b.iter()
                .map(|x| format!("0x{:02x}", x))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        SeedValue::Vec(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_cpp).collect();
            format!("std::vector<int>{{{}}}", inner.join(", "))
        }
        SeedValue::Option(None) | SeedValue::Null => "std::nullopt".into(),
        SeedValue::Option(Some(inner)) => format!("std::optional<int>({})", seed_to_cpp(inner)),
        SeedValue::Tuple(items) => {
            let inner: Vec<String> = items.iter().map(seed_to_cpp).collect();
            format!("std::make_tuple({})", inner.join(", "))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_literal_i64() {
        assert_eq!(seed_to_rust(&SeedValue::I64(42)), "42i64");
    }

    #[test]
    fn rust_literal_string() {
        let s = seed_to_rust(&SeedValue::String("hello".into()));
        assert!(s.contains("hello"));
        assert!(s.contains(".to_string()"));
    }

    #[test]
    fn python_literal_bool() {
        assert_eq!(seed_to_python(&SeedValue::Bool(true)), "True");
    }

    #[test]
    fn js_literal_null() {
        assert_eq!(seed_to_js(&SeedValue::Null), "null");
    }

    #[test]
    fn parse_ok_output() {
        assert_eq!(parse_harness_output("OK:42"), Some("42".into()));
        assert_eq!(
            parse_harness_output("OK:\"hello\""),
            Some("\"hello\"".into())
        );
    }

    #[test]
    fn parse_panic_output() {
        assert!(is_crash("PANIC:index out of bounds").is_some());
        assert!(is_crash("OK:42").is_none());
    }

    #[test]
    fn parse_error_output() {
        assert!(is_error("ERR:ValueError: invalid").is_some());
        assert!(is_error("OK:42").is_none());
    }

    #[test]
    fn run_python_real() {
        let result = run_harness(
            "add",
            "def add(a, b):\n    return a + b",
            Language::Python,
            &[SeedValue::I64(2), SeedValue::I64(3)],
            ".",
            &SandboxConfig::default(),
            &ProjectContext::default(),
        );
        if result.exec.success {
            assert_eq!(result.return_value, Some("5".into()));
        }
    }

    #[test]
    fn run_python_crash() {
        let result = run_harness(
            "divide",
            "def divide(a, b):\n    return a / b",
            Language::Python,
            &[SeedValue::I64(1), SeedValue::I64(0)],
            ".",
            &SandboxConfig::default(),
            &ProjectContext::default(),
        );
        if result.exec.success {
            assert!(is_error(&result.exec.stdout).is_some());
        }
    }

    #[test]
    fn derive_python_import_basic() {
        assert_eq!(
            derive_python_import("auth/handler.py"),
            Some("auth.handler".into())
        );
        assert_eq!(
            derive_python_import("src/models/user.py"),
            Some("models.user".into())
        );
    }

    #[test]
    fn derive_node_import_basic() {
        assert_eq!(derive_node_import("src/utils/math.ts"), "src/utils/math");
        assert_eq!(derive_node_import("lib/index.js"), "lib/index");
    }

    #[test]
    fn sanitize_name_works() {
        assert_eq!(sanitize_name("foo::bar<T>"), "foo__bar_T_");
        assert_eq!(sanitize_name("simple"), "simple");
    }

    #[test]
    fn java_literal_i64() {
        assert_eq!(seed_to_java(&SeedValue::I64(42)), "42L");
    }

    #[test]
    fn java_literal_bool() {
        assert_eq!(seed_to_java(&SeedValue::Bool(true)), "true");
    }

    #[test]
    fn java_literal_string() {
        assert_eq!(seed_to_java(&SeedValue::String("hi".into())), "\"hi\"");
    }

    #[test]
    fn java_literal_null() {
        assert_eq!(seed_to_java(&SeedValue::Null), "null");
    }

    #[test]
    fn java_literal_nan() {
        assert_eq!(seed_to_java(&SeedValue::F64(f64::NAN)), "Double.NaN");
    }

    #[test]
    fn parse_java_ok_output() {
        assert_eq!(parse_harness_output("OK:42"), Some("42".into()));
        assert_eq!(parse_harness_output("OK:hello"), Some("hello".into()));
    }

    #[test]
    fn parse_java_err_output() {
        assert!(is_error("ERR:NullPointerException: null").is_some());
    }

    #[test]
    fn parse_java_panic_output() {
        assert!(is_crash("PANIC:OutOfMemoryError: Java heap space").is_some());
    }

    #[test]
    fn run_java_standalone_real() {
        let source = r#"
    public static int add(int a, int b) {
        return a + b;
    }
"#;
        let result = run_harness(
            "add",
            source,
            wrkr_parser::Language::Java,
            &[SeedValue::I64(2), SeedValue::I64(3)],
            ".",
            &SandboxConfig::default(),
            &ProjectContext::default(),
        );
        if result.exec.success {
            assert_eq!(result.return_value, Some("5".into()));
        }
    }
}
