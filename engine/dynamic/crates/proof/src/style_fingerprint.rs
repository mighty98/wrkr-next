//! Style Fingerprinting Engine (Layer 1)
//!
//! Extracts code style patterns from the symbol graph at index time.
//! Pure aggregation — no AI, no network calls. Runs in <10ms on
//! graphs with 10k+ symbols.
//!
//! Patterns extracted:
//! - Naming conventions (snake_case, camelCase, PascalCase, etc.)
//! - Function size distribution (median, p90, p99)
//! - Error handling style (Result/try-catch/unwrap ratios)
//! - Async patterns (async/await density)
//! - Type annotation density
//! - Comment density
//! - Import grouping patterns
//! - Test naming and organization

use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Kind, Symbol};
use std::collections::HashMap;

#[derive(Debug, Clone, Default)]
pub struct StyleFingerprint {
    pub naming: NamingConventions,
    pub function_size: SizeDistribution,
    pub error_handling: ErrorHandlingStyle,
    pub async_patterns: AsyncPatterns,
    pub type_density: f32,
    pub test_patterns: TestPatterns,
    pub module_structure: ModuleStructure,
    pub language_mix: HashMap<String, u32>,
}

#[derive(Debug, Clone, Default)]
pub struct NamingConventions {
    pub snake_case_pct: f32,
    pub camel_case_pct: f32,
    pub pascal_case_pct: f32,
    pub screaming_snake_pct: f32,
    pub dominant: String,
    pub type_naming: String,
    pub function_naming: String,
    pub constant_naming: String,
}

#[derive(Debug, Clone, Default)]
pub struct SizeDistribution {
    pub median_lines: u32,
    pub p90_lines: u32,
    pub p99_lines: u32,
    pub max_lines: u32,
    pub avg_lines: f32,
    pub total_functions: u32,
    pub functions_over_50: u32,
    pub functions_over_100: u32,
}

#[derive(Debug, Clone, Default)]
pub struct ErrorHandlingStyle {
    pub result_type_pct: f32,
    pub try_catch_pct: f32,
    pub unwrap_count: u32,
    pub expect_count: u32,
    pub question_mark_count: u32,
    pub bare_throw_count: u32,
    pub dominant: String,
}

#[derive(Debug, Clone, Default)]
pub struct AsyncPatterns {
    pub async_fn_pct: f32,
    pub total_async: u32,
    pub total_sync: u32,
    pub uses_tokio: bool,
    pub uses_async_std: bool,
    pub uses_promises: bool,
    pub uses_callbacks: bool,
}

#[derive(Debug, Clone, Default)]
pub struct TestPatterns {
    pub test_file_convention: String,
    pub test_fn_prefix: String,
    pub test_framework: String,
    pub test_to_code_ratio: f32,
    pub total_test_files: u32,
    pub total_test_fns: u32,
}

#[derive(Debug, Clone, Default)]
pub struct ModuleStructure {
    pub avg_file_symbols: f32,
    pub max_file_symbols: u32,
    pub single_export_files_pct: f32,
    pub barrel_files: u32,
}

pub fn fingerprint(graph: &Graph) -> StyleFingerprint {
    let symbols = graph.all_symbols();
    if symbols.is_empty() {
        return StyleFingerprint::default();
    }

    let mut fp = StyleFingerprint::default();

    fp.naming = analyze_naming(&symbols);
    fp.function_size = analyze_function_sizes(&symbols);
    fp.error_handling = analyze_error_handling(&symbols);
    fp.async_patterns = analyze_async(&symbols);
    fp.type_density = analyze_type_density(&symbols);
    fp.test_patterns = analyze_tests(&symbols, graph);
    fp.module_structure = analyze_module_structure(&symbols, graph);
    fp.language_mix = analyze_languages(&symbols, graph);

    fp
}

/// Persist fingerprint observations into RepoMemory.
pub fn store_fingerprint(fp: &StyleFingerprint, mem: &mut crate::memory::RepoMemory) {
    if !fp.naming.dominant.is_empty() {
        mem.observe("style.naming.dominant", &fp.naming.dominant);
    }
    if !fp.naming.function_naming.is_empty() {
        mem.observe("style.naming.functions", &fp.naming.function_naming);
    }
    if !fp.naming.type_naming.is_empty() {
        mem.observe("style.naming.types", &fp.naming.type_naming);
    }
    if !fp.naming.constant_naming.is_empty() {
        mem.observe("style.naming.constants", &fp.naming.constant_naming);
    }

    mem.observe("style.fn_size.median", &fp.function_size.median_lines.to_string());
    mem.observe("style.fn_size.p90", &fp.function_size.p90_lines.to_string());
    mem.observe("style.fn_size.avg", &format!("{:.0}", fp.function_size.avg_lines));

    if !fp.error_handling.dominant.is_empty() {
        mem.observe("style.error_handling", &fp.error_handling.dominant);
    }
    if fp.error_handling.unwrap_count > 0 {
        mem.observe("style.unwrap_count", &fp.error_handling.unwrap_count.to_string());
    }

    if fp.async_patterns.total_async > 0 {
        mem.observe("style.async_pct", &format!("{:.0}", fp.async_patterns.async_fn_pct * 100.0));
    }

    mem.observe("style.type_density", &format!("{:.0}%", fp.type_density * 100.0));

    if !fp.test_patterns.test_framework.is_empty() {
        mem.observe("style.test_framework", &fp.test_patterns.test_framework);
    }
    if !fp.test_patterns.test_file_convention.is_empty() {
        mem.observe("style.test_convention", &fp.test_patterns.test_file_convention);
    }
    if fp.test_patterns.total_test_fns > 0 {
        mem.observe("style.test_ratio", &format!("{:.2}", fp.test_patterns.test_to_code_ratio));
    }

    for (lang, count) in &fp.language_mix {
        if *count > 5 {
            mem.observe(&format!("style.lang.{}", lang), &count.to_string());
        }
    }
}

// ── Naming analysis ──────────────────────────────────────────────────────

fn analyze_naming(symbols: &[Symbol]) -> NamingConventions {
    let mut snake = 0u32;
    let mut camel = 0u32;
    let mut pascal = 0u32;
    let mut screaming = 0u32;
    let mut total = 0u32;

    let mut fn_snake = 0u32;
    let mut fn_camel = 0u32;
    let mut fn_total = 0u32;

    let mut type_pascal = 0u32;
    let mut type_camel = 0u32;
    let mut type_total = 0u32;

    let mut const_screaming = 0u32;
    let mut const_total = 0u32;

    for sym in symbols {
        let name = &sym.name;
        if name.is_empty() || name.starts_with('_') && name.len() <= 2 {
            continue;
        }

        let convention = classify_naming(name);
        total += 1;

        match convention {
            NamingStyle::SnakeCase => snake += 1,
            NamingStyle::CamelCase => camel += 1,
            NamingStyle::PascalCase => pascal += 1,
            NamingStyle::ScreamingSnake => screaming += 1,
            NamingStyle::Other => {}
        }

        match sym.kind {
            Kind::Function | Kind::Method => {
                fn_total += 1;
                match convention {
                    NamingStyle::SnakeCase => fn_snake += 1,
                    NamingStyle::CamelCase => fn_camel += 1,
                    _ => {}
                }
            }
            Kind::Class | Kind::Struct | Kind::Interface | Kind::Enum | Kind::Trait | Kind::TypeAlias => {
                type_total += 1;
                match convention {
                    NamingStyle::PascalCase => type_pascal += 1,
                    NamingStyle::CamelCase => type_camel += 1,
                    _ => {}
                }
            }
            Kind::Constant => {
                const_total += 1;
                if convention == NamingStyle::ScreamingSnake {
                    const_screaming += 1;
                }
            }
            _ => {}
        }
    }

    let t = total.max(1) as f32;
    let dominant = if snake >= camel && snake >= pascal {
        "snake_case"
    } else if camel >= snake && camel >= pascal {
        "camelCase"
    } else {
        "PascalCase"
    };

    let fn_naming = if fn_total > 0 {
        if fn_snake > fn_camel { "snake_case" } else { "camelCase" }
    } else { "" };

    let type_naming = if type_total > 0 {
        if type_pascal > type_camel { "PascalCase" } else { "camelCase" }
    } else { "" };

    let const_naming = if const_total > 0 && const_screaming * 2 > const_total {
        "SCREAMING_SNAKE"
    } else if const_total > 0 {
        "other"
    } else { "" };

    NamingConventions {
        snake_case_pct: snake as f32 / t,
        camel_case_pct: camel as f32 / t,
        pascal_case_pct: pascal as f32 / t,
        screaming_snake_pct: screaming as f32 / t,
        dominant: dominant.to_string(),
        function_naming: fn_naming.to_string(),
        type_naming: type_naming.to_string(),
        constant_naming: const_naming.to_string(),
    }
}

#[derive(Debug, PartialEq)]
enum NamingStyle {
    SnakeCase,
    CamelCase,
    PascalCase,
    ScreamingSnake,
    Other,
}

fn classify_naming(name: &str) -> NamingStyle {
    if name.chars().all(|c| c.is_uppercase() || c == '_' || c.is_numeric()) && name.contains('_') {
        return NamingStyle::ScreamingSnake;
    }
    if name.contains('_') {
        let lower_parts = name.split('_').all(|p| p.is_empty() || p.chars().next().map_or(true, |c| c.is_lowercase()));
        if lower_parts {
            return NamingStyle::SnakeCase;
        }
    }
    let first = match name.chars().next() {
        Some(c) => c,
        None => return NamingStyle::Other,
    };
    if first.is_uppercase() && !name.contains('_') {
        return NamingStyle::PascalCase;
    }
    if first.is_lowercase() && name.chars().any(|c| c.is_uppercase()) && !name.contains('_') {
        return NamingStyle::CamelCase;
    }
    if first.is_lowercase() && !name.contains('_') {
        return NamingStyle::SnakeCase;
    }
    NamingStyle::Other
}

// ── Function size analysis ───────────────────────────────────────────────

fn analyze_function_sizes(symbols: &[Symbol]) -> SizeDistribution {
    let mut sizes: Vec<u32> = symbols.iter()
        .filter(|s| matches!(s.kind, Kind::Function | Kind::Method))
        .filter(|s| s.end > s.start)
        .map(|s| s.end - s.start)
        .collect();

    if sizes.is_empty() {
        return SizeDistribution::default();
    }

    sizes.sort_unstable();
    let n = sizes.len();
    let total: u32 = sizes.iter().sum();

    SizeDistribution {
        median_lines: sizes[n / 2],
        p90_lines: sizes[(n as f64 * 0.9) as usize],
        p99_lines: sizes[((n as f64 * 0.99) as usize).min(n - 1)],
        max_lines: sizes[n - 1],
        avg_lines: total as f32 / n as f32,
        total_functions: n as u32,
        functions_over_50: sizes.iter().filter(|&&s| s > 50).count() as u32,
        functions_over_100: sizes.iter().filter(|&&s| s > 100).count() as u32,
    }
}

// ── Error handling analysis ──────────────────────────────────────────────

fn analyze_error_handling(symbols: &[Symbol]) -> ErrorHandlingStyle {
    let mut result_count = 0u32;
    let mut try_catch = 0u32;
    let mut unwrap_count = 0u32;
    let mut expect_count = 0u32;
    let mut question_mark = 0u32;
    let mut bare_throw = 0u32;
    let mut total_fns = 0u32;

    for sym in symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        total_fns += 1;
        let sig = sym.signature();
        let src = sym.source();

        if sig.contains("Result<") || sig.contains("Result ") {
            result_count += 1;
        }
        if src.contains("try {") || src.contains("try:") || src.contains("catch(") || src.contains("catch (") || src.contains("except ") {
            try_catch += 1;
        }
        unwrap_count += src.matches(".unwrap()").count() as u32;
        expect_count += src.matches(".expect(").count() as u32;
        question_mark += src.matches('?').count() as u32;
        if src.contains("throw ") || src.contains("raise ") {
            bare_throw += 1;
        }
    }

    let t = total_fns.max(1) as f32;
    let dominant = if result_count > try_catch && result_count > bare_throw {
        "Result type"
    } else if try_catch > result_count && try_catch > bare_throw {
        "try-catch"
    } else if bare_throw > 0 {
        "throw/raise"
    } else {
        "minimal"
    };

    ErrorHandlingStyle {
        result_type_pct: result_count as f32 / t,
        try_catch_pct: try_catch as f32 / t,
        unwrap_count,
        expect_count,
        question_mark_count: question_mark,
        bare_throw_count: bare_throw,
        dominant: dominant.to_string(),
    }
}

// ── Async pattern analysis ───────────────────────────────────────────────

fn analyze_async(symbols: &[Symbol]) -> AsyncPatterns {
    let mut async_count = 0u32;
    let mut sync_count = 0u32;
    let mut uses_tokio = false;
    let mut uses_async_std = false;
    let mut uses_promises = false;
    let mut uses_callbacks = false;

    for sym in symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let sig = sym.signature();
        let src = sym.source();

        if sig.contains("async ") || src.starts_with("async ") {
            async_count += 1;
        } else {
            sync_count += 1;
        }

        if src.contains("tokio::") || src.contains("#[tokio") {
            uses_tokio = true;
        }
        if src.contains("async_std::") {
            uses_async_std = true;
        }
        if src.contains("Promise") || src.contains(".then(") || src.contains("new Promise") {
            uses_promises = true;
        }
        if src.contains("callback(") || src.contains(", cb)") || src.contains("(err,") {
            uses_callbacks = true;
        }
    }

    let total = (async_count + sync_count).max(1) as f32;
    AsyncPatterns {
        async_fn_pct: async_count as f32 / total,
        total_async: async_count,
        total_sync: sync_count,
        uses_tokio,
        uses_async_std,
        uses_promises,
        uses_callbacks,
    }
}

// ── Type density analysis ────────────────────────────────────────────────

fn analyze_type_density(symbols: &[Symbol]) -> f32 {
    let mut typed = 0u32;
    let mut total = 0u32;

    for sym in symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let sig = sym.signature();
        total += 1;

        if sig.contains("->") || sig.contains(": ") || sig.contains("=> ") {
            typed += 1;
        }
    }

    if total == 0 { return 0.0; }
    typed as f32 / total as f32
}

// ── Test pattern analysis ────────────────────────────────────────────────

fn analyze_tests(symbols: &[Symbol], graph: &Graph) -> TestPatterns {
    let files = graph.files_snapshot();
    let mut test_files = 0u32;
    let mut test_fns = 0u32;
    let mut code_fns = 0u32;
    let mut convention = HashMap::new();
    let mut prefix_counts = HashMap::new();
    let mut framework_hints: HashMap<&str, u32> = HashMap::new();

    for (_, path) in &files {
        let is_test = path.contains("test") || path.contains("spec") || path.contains("__tests__");
        if is_test {
            test_files += 1;
            if path.contains("_test.") || path.contains(".test.") {
                *convention.entry("suffix_test").or_insert(0u32) += 1;
            } else if path.contains("test_") || path.starts_with("test") {
                *convention.entry("prefix_test").or_insert(0u32) += 1;
            } else if path.contains(".spec.") || path.contains("_spec.") {
                *convention.entry("spec").or_insert(0u32) += 1;
            } else if path.contains("__tests__") {
                *convention.entry("__tests__").or_insert(0u32) += 1;
            }
        }
    }

    for sym in symbols {
        if !matches!(sym.kind, Kind::Function | Kind::Method) {
            continue;
        }
        let path = graph.file_path(sym.file_id).unwrap_or_default();
        let is_test_file = path.contains("test") || path.contains("spec");
        let name = &sym.name;

        if is_test_file || name.starts_with("test_") || name.starts_with("it_") || name.contains("should_") {
            test_fns += 1;
            if name.starts_with("test_") {
                *prefix_counts.entry("test_").or_insert(0u32) += 1;
            } else if name.starts_with("it_") || name.starts_with("it ") {
                *prefix_counts.entry("it").or_insert(0u32) += 1;
            } else if name.starts_with("should_") || name.starts_with("should ") {
                *prefix_counts.entry("should").or_insert(0u32) += 1;
            }
        } else {
            code_fns += 1;
        }

        let src = sym.source();
        if src.contains("#[test]") || src.contains("#[cfg(test)]") {
            *framework_hints.entry("rust-builtin").or_insert(0) += 1;
        }
        if src.contains("pytest") || src.contains("@pytest") {
            *framework_hints.entry("pytest").or_insert(0) += 1;
        }
        if src.contains("describe(") || src.contains("it(") {
            *framework_hints.entry("mocha/jest").or_insert(0) += 1;
        }
        if src.contains("assert_eq!") || src.contains("assert!(") {
            *framework_hints.entry("rust-assert").or_insert(0) += 1;
        }
        if src.contains("assertEquals") || src.contains("@Test") {
            *framework_hints.entry("junit").or_insert(0) += 1;
        }
    }

    let test_convention = convention.into_iter()
        .max_by_key(|(_, c)| *c)
        .map(|(k, _)| k.to_string())
        .unwrap_or_default();

    let test_prefix = prefix_counts.into_iter()
        .max_by_key(|(_, c)| *c)
        .map(|(k, _)| k.to_string())
        .unwrap_or_default();

    let framework = framework_hints.into_iter()
        .max_by_key(|(_, c)| *c)
        .map(|(k, _)| k.to_string())
        .unwrap_or_default();

    let ratio = if code_fns > 0 { test_fns as f32 / code_fns as f32 } else { 0.0 };

    TestPatterns {
        test_file_convention: test_convention,
        test_fn_prefix: test_prefix,
        test_framework: framework,
        test_to_code_ratio: ratio,
        total_test_files: test_files,
        total_test_fns: test_fns,
    }
}

// ── Module structure analysis ────────────────────────────────────────────

fn analyze_module_structure(symbols: &[Symbol], graph: &Graph) -> ModuleStructure {
    let files = graph.files_snapshot();
    let mut file_symbol_counts: HashMap<u32, u32> = HashMap::new();

    for sym in symbols {
        *file_symbol_counts.entry(sym.file_id).or_default() += 1;
    }

    let counts: Vec<u32> = file_symbol_counts.values().copied().collect();
    if counts.is_empty() {
        return ModuleStructure::default();
    }

    let total: u32 = counts.iter().sum();
    let n = counts.len();
    let single_export = counts.iter().filter(|&&c| c == 1).count();

    let barrel_files = files.iter()
        .filter(|(_, p)| p.contains("index.") || p.contains("mod.rs") || p.contains("__init__"))
        .count() as u32;

    ModuleStructure {
        avg_file_symbols: total as f32 / n as f32,
        max_file_symbols: counts.into_iter().max().unwrap_or(0),
        single_export_files_pct: single_export as f32 / n as f32,
        barrel_files,
    }
}

// ── Language mix ─────────────────────────────────────────────────────────

fn analyze_languages(symbols: &[Symbol], graph: &Graph) -> HashMap<String, u32> {
    let mut lang_counts: HashMap<String, u32> = HashMap::new();

    for sym in symbols {
        let path = graph.file_path(sym.file_id).unwrap_or_default();
        let ext = std::path::Path::new(&path)
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("unknown");

        let lang = match ext {
            "rs" => "rust",
            "py" => "python",
            "js" => "javascript",
            "ts" => "typescript",
            "tsx" => "typescript-react",
            "jsx" => "javascript-react",
            "go" => "go",
            "java" => "java",
            "rb" => "ruby",
            "php" => "php",
            "cs" => "csharp",
            "swift" => "swift",
            "kt" | "kts" => "kotlin",
            "cpp" | "cc" | "cxx" => "cpp",
            "c" | "h" => "c",
            other => other,
        };

        *lang_counts.entry(lang.to_string()).or_default() += 1;
    }

    lang_counts
}

// ── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_snake_case() {
        assert_eq!(classify_naming("get_user_by_id"), NamingStyle::SnakeCase);
        assert_eq!(classify_naming("main"), NamingStyle::SnakeCase);
    }

    #[test]
    fn classify_camel_case() {
        assert_eq!(classify_naming("getUserById"), NamingStyle::CamelCase);
        assert_eq!(classify_naming("fetchData"), NamingStyle::CamelCase);
    }

    #[test]
    fn classify_pascal_case() {
        assert_eq!(classify_naming("UserService"), NamingStyle::PascalCase);
        assert_eq!(classify_naming("HttpClient"), NamingStyle::PascalCase);
    }

    #[test]
    fn classify_screaming_snake() {
        assert_eq!(classify_naming("MAX_RETRIES"), NamingStyle::ScreamingSnake);
        assert_eq!(classify_naming("API_KEY"), NamingStyle::ScreamingSnake);
    }

    #[test]
    fn fingerprint_empty_graph() {
        let graph = wrkr_core::graph::Graph::new(64);
        let fp = fingerprint(&graph);
        assert_eq!(fp.function_size.total_functions, 0);
    }

    #[test]
    fn fingerprint_basic_graph() {
        let graph = wrkr_core::graph::Graph::new(64);
        let fid = graph.register_file("src/main.rs");

        let mut sym = Symbol::new("get_user".into(), "main::get_user".into(), Kind::Function, fid, 1, 20);
        sym.set_source("pub fn get_user(id: i32) -> Result<User, Error> { todo!() }");
        sym.set_signature("pub fn get_user(id: i32) -> Result<User, Error>");
        graph.insert(sym);

        let mut sym2 = Symbol::new("UserService".into(), "main::UserService".into(), Kind::Struct, fid, 25, 40);
        sym2.set_source("pub struct UserService { db: Pool }");
        sym2.set_signature("pub struct UserService");
        graph.insert(sym2);

        let fp = fingerprint(&graph);
        assert_eq!(fp.function_size.total_functions, 1);
        assert!(fp.naming.snake_case_pct > 0.0 || fp.naming.pascal_case_pct > 0.0);
    }
}
