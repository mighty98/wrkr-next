//! Resource Lifecycle Analysis — Layer 3 of the Quality Engine.
//!
//! Detects resource leaks, double-close, and use-after-close by tracking
//! resource handles through CFG paths with a typestate lattice.
//!
//! Resource states: Unopened → Open → Closed (happy path)
//!                  Open → Leaked (return without close)
//!                  Closed → DoubleClosed (close again)
//!                  Closed → UseAfterClose (use after close)

use crate::cfg::{self, Terminator};
use crate::ssa::{SsaCfg, SsaBlock, SsaInst};
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet, VecDeque};

/// Typestate for a single resource handle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceState {
    Open,
    Closed,
    Leaked,
    DoubleClosed,
    UseAfterClose,
    MaybeOpen,
}

impl ResourceState {
    fn join(self, other: ResourceState) -> ResourceState {
        match (self, other) {
            (a, b) if a == b => a,
            (ResourceState::Leaked, _) | (_, ResourceState::Leaked) => ResourceState::Leaked,
            (ResourceState::DoubleClosed, _) | (_, ResourceState::DoubleClosed) => ResourceState::DoubleClosed,
            (ResourceState::UseAfterClose, _) | (_, ResourceState::UseAfterClose) => ResourceState::UseAfterClose,
            (ResourceState::Open, ResourceState::Closed) | (ResourceState::Closed, ResourceState::Open) => ResourceState::MaybeOpen,
            (ResourceState::MaybeOpen, _) | (_, ResourceState::MaybeOpen) => ResourceState::MaybeOpen,
            _ => ResourceState::MaybeOpen,
        }
    }
}

/// A tracked resource: variable name, kind, and where it was opened.
#[derive(Debug, Clone)]
struct TrackedResource {
    variable: String,
    kind: String,
    open_line: u32,
    state: ResourceState,
}

/// A detected resource issue.
#[derive(Debug, Clone)]
pub struct ResourceIssue {
    pub kind: ResourceIssueKind,
    pub resource_variable: String,
    pub resource_type: String,
    pub file: String,
    pub line: u32,
    pub open_line: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ResourceIssueKind {
    Leak,
    DoubleClosed,
    UseAfterClose,
}

/// Language-aware resource open patterns.
fn is_resource_open(call_text: &str, lang: Language) -> Option<String> {
    let patterns: &[(&str, &str)] = match lang {
        Language::Rust => &[
            ("File::open", "file"), ("File::create", "file"),
            ("TcpStream::connect", "connection"), ("TcpListener::bind", "listener"),
            ("OpenOptions", "file"), ("BufWriter::new", "writer"),
            ("BufReader::new", "reader"), ("Connection::open", "db_connection"),
        ],
        Language::Python => &[
            ("open(", "file"), ("connect(", "connection"),
            ("cursor(", "cursor"), ("socket(", "socket"),
            ("urlopen(", "connection"), ("Session(", "session"),
        ],
        Language::Go => &[
            ("os.Open", "file"), ("os.Create", "file"),
            ("os.OpenFile", "file"), ("net.Dial", "connection"),
            ("sql.Open", "db_connection"), ("http.Get", "response"),
            ("net.Listen", "listener"),
        ],
        Language::Java => &[
            ("FileInputStream", "file"), ("FileOutputStream", "file"),
            ("BufferedReader", "reader"), ("BufferedWriter", "writer"),
            ("Connection", "db_connection"), ("Socket", "socket"),
            ("ServerSocket", "listener"), ("PreparedStatement", "statement"),
        ],
        Language::TypeScript | Language::Tsx => &[
            ("fs.open", "file"), ("createReadStream", "stream"),
            ("createWriteStream", "stream"), ("createConnection", "connection"),
            ("createServer", "server"), ("connect(", "connection"),
        ],
        Language::C | Language::Cpp => &[
            ("fopen", "file"), ("open(", "fd"),
            ("socket(", "socket"), ("malloc(", "memory"),
            ("calloc(", "memory"), ("mmap(", "mapping"),
        ],
        _ => &[
            ("open(", "file"), ("connect(", "connection"),
            ("create(", "file"), ("socket(", "socket"),
        ],
    };

    for &(pattern, kind) in patterns {
        if call_text.contains(pattern) {
            return Some(kind.to_string());
        }
    }
    None
}

/// Language-aware resource close patterns.
fn is_resource_close(call_text: &str, lang: Language) -> bool {
    let patterns: &[&str] = match lang {
        Language::Rust => &[
            ".close()", "drop(", ".shutdown(", ".flush()",
        ],
        Language::Python => &[
            ".close()", "__exit__",
        ],
        Language::Go => &[
            ".Close()", "defer", ".Shutdown(",
        ],
        Language::Java => &[
            ".close()", ".dispose()", ".shutdown(",
        ],
        Language::TypeScript | Language::Tsx => &[
            ".close()", ".end()", ".destroy()", ".release(",
        ],
        Language::C | Language::Cpp => &[
            "fclose", "close(", "free(", "munmap(",
        ],
        _ => &[
            ".close()", "close(", ".release(",
        ],
    };

    for pattern in patterns {
        if call_text.contains(pattern) {
            return true;
        }
    }
    false
}

/// Check if a language has automatic resource management for a given pattern.
fn has_auto_cleanup(source: &str, lang: Language) -> bool {
    match lang {
        Language::Rust => true, // Drop semantics — unless forget() is used
        Language::Python => source.contains("with "),
        Language::Go => source.contains("defer "),
        Language::Java => source.contains("try (") || source.contains("try("),
        Language::TypeScript | Language::Tsx => source.contains("finally"),
        _ => false,
    }
}

/// Track a resource variable through source text to detect use-after-close.
fn references_variable(text: &str, var: &str) -> bool {
    if var.is_empty() { return false; }
    // Simple substring check — the variable name appears in the text
    // as a word boundary (not inside another identifier)
    for (i, _) in text.match_indices(var) {
        let before = if i > 0 { text.as_bytes()[i - 1] } else { b' ' };
        let after_pos = i + var.len();
        let after = if after_pos < text.len() { text.as_bytes()[after_pos] } else { b' ' };
        let before_ok = !before.is_ascii_alphanumeric() && before != b'_';
        let after_ok = !after.is_ascii_alphanumeric() && after != b'_';
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

/// Analyze a single function for resource lifecycle issues.
pub fn analyze_resources(
    source: &str,
    lang: Language,
    file_path: &str,
) -> Vec<ResourceIssue> {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return Vec::new(),
    };
    let ssa = crate::ssa::build_ssa(&cfg, source);

    // Skip if the function uses automatic resource management
    if has_auto_cleanup(source, lang) && lang != Language::Rust {
        return Vec::new();
    }

    let mut issues = Vec::new();

    // Path-sensitive analysis: BFS through CFG tracking resource states
    let mut worklist: VecDeque<(usize, HashMap<String, TrackedResource>, usize)> = VecDeque::new();
    worklist.push_back((ssa.entry, HashMap::new(), 0));
    let mut visited: HashMap<usize, usize> = HashMap::new();

    while let Some((block_id, mut resources, depth)) = worklist.pop_front() {
        if depth > 80 { continue; }
        let visit_count = visited.entry(block_id).or_insert(0);
        if *visit_count > 2 { continue; }
        *visit_count += 1;

        let block = match ssa.blocks.get(block_id) {
            Some(b) => b,
            None => continue,
        };

        // Process instructions — check Call, Assign, and Declare since
        // resource-acquiring calls often appear as assignments (e.g. `f = open(...)`)
        for inst in &block.insts {
            let span = match inst {
                SsaInst::Call { original_span, .. }
                | SsaInst::Assign { original_span, .. }
                | SsaInst::Declare { original_span, .. }
                | SsaInst::Expr { original_span, .. } => *original_span,
                _ => continue,
            };

            let end = span.1.min(source.len());
            if span.0 >= end { continue; }
            let call_text = &source[span.0..end];
            let line = source[..span.0].matches('\n').count() as u32 + 1;

            // Check for resource open
            if let Some(kind) = is_resource_open(call_text, lang) {
                let var_name = extract_assigned_var(call_text);
                resources.insert(var_name.clone(), TrackedResource {
                    variable: var_name,
                    kind,
                    open_line: line,
                    state: ResourceState::Open,
                });
            }

            // Check for resource close
            if is_resource_close(call_text, lang) {
                let var = extract_receiver_var(call_text);
                if let Some(res) = resources.get_mut(&var) {
                    match res.state {
                        ResourceState::Open | ResourceState::MaybeOpen => {
                            res.state = ResourceState::Closed;
                        }
                        ResourceState::Closed => {
                            res.state = ResourceState::DoubleClosed;
                            issues.push(ResourceIssue {
                                kind: ResourceIssueKind::DoubleClosed,
                                resource_variable: res.variable.clone(),
                                resource_type: res.kind.clone(),
                                file: file_path.to_string(),
                                line,
                                open_line: res.open_line,
                            });
                        }
                        _ => {}
                    }
                }
            }

            // Check for use-after-close
            for (_, res) in resources.iter() {
                if res.state == ResourceState::Closed
                    && references_variable(call_text, &res.variable)
                    && !is_resource_close(call_text, lang)
                {
                    issues.push(ResourceIssue {
                        kind: ResourceIssueKind::UseAfterClose,
                        resource_variable: res.variable.clone(),
                        resource_type: res.kind.clone(),
                        file: file_path.to_string(),
                        line,
                        open_line: res.open_line,
                    });
                }
            }
        }

        // At return: check for leaks
        match &block.terminator {
            Terminator::Return => {
                for (_, res) in &resources {
                    if res.state == ResourceState::Open || res.state == ResourceState::MaybeOpen {
                        // In Rust, drop handles cleanup — only flag if forget() was used
                        if lang == Language::Rust && !source.contains("forget(") {
                            continue;
                        }
                        issues.push(ResourceIssue {
                            kind: ResourceIssueKind::Leak,
                            resource_variable: res.variable.clone(),
                            resource_type: res.kind.clone(),
                            file: file_path.to_string(),
                            line: source.matches('\n').count() as u32,
                            open_line: res.open_line,
                        });
                    }
                }
            }
            Terminator::Goto(target) => {
                worklist.push_back((*target, resources, depth + 1));
            }
            Terminator::Branch { then_block, else_block, .. } => {
                worklist.push_back((*then_block, resources.clone(), depth + 1));
                worklist.push_back((*else_block, resources, depth + 1));
            }
            _ => {}
        }
    }

    // Fallback: if SSA-based analysis found no resources but source has
    // resource-acquiring patterns, do a simple line-by-line scan
    if issues.is_empty() {
        let mut opened: Vec<(String, String, u32)> = Vec::new(); // (var, kind, line)
        let mut closed_vars: HashSet<String> = HashSet::new();

        for (line_num, line_text) in source.lines().enumerate() {
            let ln = (line_num + 1) as u32;
            if let Some(kind) = is_resource_open(line_text, lang) {
                let var = extract_assigned_var(line_text);
                opened.push((var, kind, ln));
            }
            if is_resource_close(line_text, lang) {
                let var = extract_receiver_var(line_text);
                closed_vars.insert(var);
            }
        }

        for (var, kind, open_line) in &opened {
            if !closed_vars.contains(var) {
                issues.push(ResourceIssue {
                    kind: ResourceIssueKind::Leak,
                    resource_variable: var.clone(),
                    resource_type: kind.clone(),
                    file: file_path.to_string(),
                    line: source.lines().count() as u32,
                    open_line: *open_line,
                });
            }
        }
    }

    // Deduplicate issues
    issues.sort_by_key(|i| (i.resource_variable.clone(), i.line, i.kind.clone()));
    issues.dedup_by(|a, b| a.resource_variable == b.resource_variable && a.line == b.line && a.kind == b.kind);
    issues
}

fn extract_assigned_var(text: &str) -> String {
    // Try "let var = ...", "var = ...", "var := ..."
    for sep in &[" = ", " := ", ": "] {
        if let Some(pos) = text.find(sep) {
            let lhs = text[..pos].trim();
            let var = lhs.split_whitespace().last().unwrap_or("_resource");
            return var.trim_start_matches("let ")
                .trim_start_matches("mut ")
                .trim_start_matches("var ")
                .trim_start_matches("const ")
                .to_string();
        }
    }
    "_resource".to_string()
}

fn extract_receiver_var(text: &str) -> String {
    // "obj.close()" → "obj", "close(obj)" → "obj"
    if let Some(dot_pos) = text.find('.') {
        let receiver = text[..dot_pos].trim();
        let var = receiver.split_whitespace().last().unwrap_or("");
        if !var.is_empty() {
            return var.to_string();
        }
    }
    if let Some(paren_pos) = text.find('(') {
        let inside = &text[paren_pos + 1..];
        if let Some(end) = inside.find(')') {
            let arg = inside[..end].trim();
            if !arg.is_empty() && !arg.contains(',') {
                return arg.to_string();
            }
        }
    }
    String::new()
}

/// Convert ResourceIssue to wrkr Issue for the IssueStore.
pub fn resource_issue_to_issue(ri: &ResourceIssue) -> Issue {
    let (severity, code, message) = match ri.kind {
        ResourceIssueKind::Leak => (
            Severity::Warning,
            "DIM-RES-001",
            format!(
                "Resource leak: `{}` ({}) opened at line {} may not be closed on all paths",
                ri.resource_variable, ri.resource_type, ri.open_line,
            ),
        ),
        ResourceIssueKind::DoubleClosed => (
            Severity::Error,
            "DIM-RES-002",
            format!(
                "Double close: `{}` ({}) opened at line {} is closed more than once",
                ri.resource_variable, ri.resource_type, ri.open_line,
            ),
        ),
        ResourceIssueKind::UseAfterClose => (
            Severity::Error,
            "DIM-RES-003",
            format!(
                "Use after close: `{}` ({}) opened at line {} is used after being closed",
                ri.resource_variable, ri.resource_type, ri.open_line,
            ),
        ),
    };

    Issue {
        file: ri.file.clone(),
        line: ri.line,
        col: 0,
        end_line: ri.line,
        end_col: 0,
        severity,
        code: leak_issue_code(code),
        message,
        category: Category::ResourceLeak,
        level: AnalysisLevel::DataFlow,
        fix: None,
    }
}

fn leak_issue_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) {
        return existing;
    }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

impl PartialOrd for ResourceIssueKind {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Eq for ResourceIssueKind {}

impl Ord for ResourceIssueKind {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        let rank = |k: &ResourceIssueKind| match k {
            ResourceIssueKind::Leak => 0,
            ResourceIssueKind::DoubleClosed => 1,
            ResourceIssueKind::UseAfterClose => 2,
        };
        rank(self).cmp(&rank(other))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_python_file_leak() {
        let source = r#"
def read_data(path):
    f = open(path, 'r')
    data = f.read()
    return data
"#;
        let issues = analyze_resources(source, Language::Python, "test.py");
        assert!(
            issues.iter().any(|i| i.kind == ResourceIssueKind::Leak),
            "should detect file leak: {:?}", issues
        );
    }

    #[test]
    fn python_with_statement_no_leak() {
        let source = r#"
def read_data(path):
    with open(path, 'r') as f:
        data = f.read()
    return data
"#;
        let issues = analyze_resources(source, Language::Python, "test.py");
        assert!(
            issues.is_empty(),
            "with statement should prevent leak detection: {:?}", issues
        );
    }

    #[test]
    fn resource_state_join() {
        assert_eq!(ResourceState::Open.join(ResourceState::Open), ResourceState::Open);
        assert_eq!(ResourceState::Open.join(ResourceState::Closed), ResourceState::MaybeOpen);
        assert_eq!(ResourceState::Leaked.join(ResourceState::Open), ResourceState::Leaked);
    }
}
