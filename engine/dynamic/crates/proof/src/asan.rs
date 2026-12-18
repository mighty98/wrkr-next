//! AddressSanitizer integration for C/C++ memory safety verification.
//!
//! Compiles harness code with -fsanitize=address to detect:
//! - Heap buffer overflow / underflow
//! - Stack buffer overflow
//! - Use-after-free
//! - Double-free
//! - Memory leaks
//! - Use of uninitialized memory (with -fsanitize=memory)
//!
//! This is what gives us concrete proof of memory safety violations,
//! something static analysis alone cannot do with certainty.

use std::path::Path;

#[derive(Debug, Clone)]
pub struct AsanConfig {
    pub compiler: String,
    pub extra_flags: Vec<String>,
    pub timeout_secs: u64,
    pub detect_leaks: bool,
    pub use_msan: bool,
    pub use_ubsan: bool,
}

impl Default for AsanConfig {
    fn default() -> Self {
        Self {
            compiler: detect_compiler(),
            extra_flags: vec![],
            timeout_secs: 30,
            detect_leaks: true,
            use_msan: false,
            use_ubsan: true,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AsanResult {
    pub compiled: bool,
    pub ran: bool,
    pub findings: Vec<AsanFinding>,
    pub exit_code: Option<i32>,
    pub stderr: String,
}

#[derive(Debug, Clone)]
pub struct AsanFinding {
    pub kind: AsanViolation,
    pub summary: String,
    pub stack_trace: Vec<StackFrame>,
    pub address: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AsanViolation {
    HeapBufferOverflow,
    StackBufferOverflow,
    GlobalBufferOverflow,
    UseAfterFree,
    DoubleFree,
    MemoryLeak,
    UseOfUninitializedValue,
    NullDeref,
    UndefinedBehavior(String),
    Unknown(String),
}

impl AsanViolation {
    pub fn cwe(&self) -> u32 {
        match self {
            AsanViolation::HeapBufferOverflow => 122,
            AsanViolation::StackBufferOverflow => 121,
            AsanViolation::GlobalBufferOverflow => 120,
            AsanViolation::UseAfterFree => 416,
            AsanViolation::DoubleFree => 415,
            AsanViolation::MemoryLeak => 401,
            AsanViolation::UseOfUninitializedValue => 457,
            AsanViolation::NullDeref => 476,
            AsanViolation::UndefinedBehavior(_) => 758,
            AsanViolation::Unknown(_) => 0,
        }
    }

    pub fn severity(&self) -> &'static str {
        match self {
            AsanViolation::UseAfterFree | AsanViolation::DoubleFree => "critical",
            AsanViolation::HeapBufferOverflow | AsanViolation::StackBufferOverflow
                | AsanViolation::GlobalBufferOverflow => "critical",
            AsanViolation::UseOfUninitializedValue => "high",
            AsanViolation::MemoryLeak => "medium",
            AsanViolation::NullDeref => "high",
            AsanViolation::UndefinedBehavior(_) => "high",
            AsanViolation::Unknown(_) => "medium",
        }
    }
}

#[derive(Debug, Clone)]
pub struct StackFrame {
    pub function: String,
    pub file: String,
    pub line: u32,
    pub column: u32,
}

/// Compile C/C++ source with ASan and run it, returning any findings.
pub fn run_asan(
    source_path: &Path,
    config: &AsanConfig,
    working_dir: &Path,
) -> AsanResult {
    let source_ext = source_path.extension().and_then(|e| e.to_str()).unwrap_or("c");
    let is_cpp = matches!(source_ext, "cpp" | "cc" | "cxx" | "C");

    let output_path = working_dir.join("asan_test_binary");

    // Build compiler flags
    let mut flags = vec![
        "-fsanitize=address".to_string(),
        "-fno-omit-frame-pointer".to_string(),
        "-g".to_string(),
        "-O1".to_string(),
    ];

    if config.use_ubsan {
        flags.push("-fsanitize=undefined".to_string());
    }

    flags.extend(config.extra_flags.iter().cloned());
    flags.push("-o".to_string());
    flags.push(output_path.to_string_lossy().to_string());
    flags.push(source_path.to_string_lossy().to_string());

    let compiler = if is_cpp {
        if config.compiler.contains("gcc") {
            "g++".to_string()
        } else {
            "clang++".to_string()
        }
    } else {
        config.compiler.clone()
    };

    // Compile
    let compile_result = std::process::Command::new(&compiler)
        .args(&flags)
        .current_dir(working_dir)
        .output();

    let compile_output = match compile_result {
        Ok(out) => out,
        Err(e) => {
            return AsanResult {
                compiled: false,
                ran: false,
                findings: vec![],
                exit_code: None,
                stderr: format!("Failed to run compiler {}: {}", compiler, e),
            };
        }
    };

    if !compile_output.status.success() {
        return AsanResult {
            compiled: false,
            ran: false,
            findings: vec![],
            exit_code: compile_output.status.code(),
            stderr: String::from_utf8_lossy(&compile_output.stderr).to_string(),
        };
    }

    // Run with ASan environment variables
    let mut asan_options = vec![
        "detect_stack_use_after_return=1".to_string(),
        "check_initialization_order=1".to_string(),
        "strict_init_order=1".to_string(),
        "print_scariness=1".to_string(),
    ];
    if config.detect_leaks {
        asan_options.push("detect_leaks=1".to_string());
    }
    let run_result = std::process::Command::new(&output_path)
        .env("ASAN_OPTIONS", asan_options.join(":"))
        .current_dir(working_dir)
        .output();

    // Clean up binary
    let _ = std::fs::remove_file(&output_path);

    let run_output = match run_result {
        Ok(out) => out,
        Err(e) => {
            return AsanResult {
                compiled: true,
                ran: false,
                findings: vec![],
                exit_code: None,
                stderr: format!("Failed to run binary: {}", e),
            };
        }
    };

    let stderr = String::from_utf8_lossy(&run_output.stderr).to_string();
    let findings = parse_asan_output(&stderr);

    AsanResult {
        compiled: true,
        ran: true,
        findings,
        exit_code: run_output.status.code(),
        stderr,
    }
}

/// Parse ASan error output into structured findings.
fn parse_asan_output(stderr: &str) -> Vec<AsanFinding> {
    let mut findings = Vec::new();
    let lines: Vec<&str> = stderr.lines().collect();
    let mut i = 0;

    while i < lines.len() {
        let line = lines[i];

        // ASan error headers look like:
        // ==PID==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x...
        if line.contains("ERROR: AddressSanitizer:") || line.contains("ERROR: LeakSanitizer:") {
            let violation = classify_asan_error(line);
            let summary = line.to_string();
            let mut stack_trace = Vec::new();
            let address = extract_address(line);

            // Parse stack frames following the error
            i += 1;
            while i < lines.len() {
                let frame_line = lines[i].trim();
                if frame_line.starts_with("#") {
                    if let Some(frame) = parse_stack_frame(frame_line) {
                        stack_trace.push(frame);
                    }
                } else if frame_line.is_empty() || frame_line.starts_with("==") {
                    break;
                }
                i += 1;
            }

            findings.push(AsanFinding {
                kind: violation,
                summary,
                stack_trace,
                address,
            });
            continue;
        }

        // UBSan errors
        if line.contains("runtime error:") {
            let description = line.split("runtime error:").nth(1)
                .unwrap_or("unknown").trim().to_string();
            let mut stack_trace = Vec::new();

            // Parse stack frames following the UBSan error
            let save = i;
            i += 1;
            while i < lines.len() {
                let frame_line = lines[i].trim();
                if frame_line.starts_with("#") {
                    if let Some(frame) = parse_stack_frame(frame_line) {
                        stack_trace.push(frame);
                    }
                } else if !frame_line.is_empty() {
                    break;
                }
                i += 1;
            }

            findings.push(AsanFinding {
                kind: AsanViolation::UndefinedBehavior(description.clone()),
                summary: lines[save].to_string(),
                stack_trace,
                address: None,
            });
            continue;
        }

        i += 1;
    }

    findings
}

fn classify_asan_error(line: &str) -> AsanViolation {
    if line.contains("heap-buffer-overflow") { return AsanViolation::HeapBufferOverflow; }
    if line.contains("stack-buffer-overflow") { return AsanViolation::StackBufferOverflow; }
    if line.contains("global-buffer-overflow") { return AsanViolation::GlobalBufferOverflow; }
    if line.contains("heap-use-after-free") { return AsanViolation::UseAfterFree; }
    if line.contains("double-free") || line.contains("attempting double-free") { return AsanViolation::DoubleFree; }
    if line.contains("LeakSanitizer") || line.contains("detected memory leaks") { return AsanViolation::MemoryLeak; }
    if line.contains("use-of-uninitialized-value") { return AsanViolation::UseOfUninitializedValue; }
    if line.contains("SEGV on unknown address") && line.contains("0x000000000000") { return AsanViolation::NullDeref; }
    AsanViolation::Unknown(line.to_string())
}

fn extract_address(line: &str) -> Option<String> {
    if let Some(idx) = line.find("0x") {
        let rest = &line[idx..];
        let end = rest.find(|c: char| !c.is_ascii_hexdigit() && c != 'x')
            .unwrap_or(rest.len());
        Some(rest[..end].to_string())
    } else {
        None
    }
}

fn parse_stack_frame(line: &str) -> Option<StackFrame> {
    // Typical ASan stack frame:
    // #0 0x... in function_name file.c:line:col
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 4 {
        return None;
    }

    let mut function = String::new();
    let mut file = String::new();
    let mut line_num = 0u32;
    let mut col = 0u32;

    let mut found_in = false;
    for part in &parts {
        if *part == "in" {
            found_in = true;
            continue;
        }
        if found_in && function.is_empty() {
            function = part.to_string();
            continue;
        }
        if found_in && !function.is_empty() && file.is_empty() {
            // Parse file:line:col
            let loc_parts: Vec<&str> = part.split(':').collect();
            if !loc_parts.is_empty() {
                file = loc_parts[0].to_string();
                if loc_parts.len() > 1 {
                    line_num = loc_parts[1].parse().unwrap_or(0);
                }
                if loc_parts.len() > 2 {
                    col = loc_parts[2].parse().unwrap_or(0);
                }
            }
            break;
        }
    }

    if function.is_empty() {
        return None;
    }

    Some(StackFrame {
        function,
        file,
        line: line_num,
        column: col,
    })
}

fn detect_compiler() -> String {
    // Prefer clang for ASan (better diagnostics)
    for cmd in &["clang", "gcc", "cc"] {
        if std::process::Command::new(cmd)
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return cmd.to_string();
        }
    }
    "cc".to_string()
}

/// Check if ASan is available on this system.
pub fn is_asan_available() -> bool {
    let compiler = detect_compiler();
    let temp_dir = std::env::temp_dir();
    let test_src = temp_dir.join("asan_test.c");
    let test_bin = temp_dir.join("asan_test_bin");

    let _ = std::fs::write(&test_src, "int main() { return 0; }");
    let result = std::process::Command::new(&compiler)
        .args(["-fsanitize=address", "-o"])
        .arg(&test_bin)
        .arg(&test_src)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);

    let _ = std::fs::remove_file(&test_src);
    let _ = std::fs::remove_file(&test_bin);

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_heap_overflow() {
        let output = r#"
==12345==ERROR: AddressSanitizer: heap-buffer-overflow on address 0x602000000014 at pc 0x...
    #0 0x4a3b2c in vulnerable_function /home/user/test.c:10:5
    #1 0x4a3c1d in main /home/user/test.c:20:3
"#;
        let findings = parse_asan_output(output);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].kind, AsanViolation::HeapBufferOverflow);
        assert_eq!(findings[0].kind.cwe(), 122);
        assert!(!findings[0].stack_trace.is_empty());
        assert_eq!(findings[0].stack_trace[0].function, "vulnerable_function");
        assert_eq!(findings[0].stack_trace[0].line, 10);
    }

    #[test]
    fn parse_use_after_free() {
        let output = "==99==ERROR: AddressSanitizer: heap-use-after-free on address 0x60200000\n";
        let findings = parse_asan_output(output);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].kind, AsanViolation::UseAfterFree);
        assert_eq!(findings[0].kind.cwe(), 416);
        assert_eq!(findings[0].kind.severity(), "critical");
    }

    #[test]
    fn parse_ubsan_error() {
        let output = "/test.c:5:10: runtime error: signed integer overflow: 2147483647 + 1\n";
        let findings = parse_asan_output(output);
        assert_eq!(findings.len(), 1);
        match &findings[0].kind {
            AsanViolation::UndefinedBehavior(desc) => {
                assert!(desc.contains("signed integer overflow"));
            }
            _ => panic!("expected UndefinedBehavior"),
        }
    }

    #[test]
    fn parse_memory_leak() {
        let output = "==1==ERROR: LeakSanitizer: detected memory leaks\n";
        let findings = parse_asan_output(output);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].kind, AsanViolation::MemoryLeak);
        assert_eq!(findings[0].kind.cwe(), 401);
    }

    #[test]
    fn violation_cwes_complete() {
        let violations = vec![
            AsanViolation::HeapBufferOverflow,
            AsanViolation::StackBufferOverflow,
            AsanViolation::UseAfterFree,
            AsanViolation::DoubleFree,
            AsanViolation::MemoryLeak,
            AsanViolation::NullDeref,
        ];
        for v in violations {
            assert!(v.cwe() > 0, "{:?} should have a CWE", v);
        }
    }

    #[test]
    fn asan_config_defaults() {
        let config = AsanConfig::default();
        assert!(config.detect_leaks);
        assert!(config.use_ubsan);
        assert!(!config.use_msan);
        assert_eq!(config.timeout_secs, 30);
    }

    #[test]
    fn stack_frame_parsing() {
        let frame = parse_stack_frame("    #0 0x4a3b2c in my_func /path/to/file.c:42:5");
        assert!(frame.is_some());
        let f = frame.unwrap();
        assert_eq!(f.function, "my_func");
        assert_eq!(f.file, "/path/to/file.c");
        assert_eq!(f.line, 42);
        assert_eq!(f.column, 5);
    }
}
