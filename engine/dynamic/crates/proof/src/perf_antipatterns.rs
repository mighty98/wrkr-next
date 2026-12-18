//! Performance Anti-pattern Detection — finds N+1 queries, unbounded loops,
//! missing pagination, synchronous I/O in async contexts, and other performance issues.

use wrkr_core::graph::Graph;
use wrkr_core::issue::{AnalysisLevel, Category, Issue, Severity};
use wrkr_core::symbol::Kind;
use wrkr_parser::Language;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct PerfIssue {
    pub kind: PerfIssueKind,
    pub file_path: String,
    pub line: u32,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PerfIssueKind {
    NPlus1Query,
    UnboundedQuery,
    MissingPagination,
    SyncIoInAsync,
    LoopAllocation,
    EagerLoading,
    UnboundedCollection,
    RegexInLoop,
    ConsoleLogInProd,
}

pub fn analyze_perf_antipatterns(graph: &Graph) -> Vec<PerfIssue> {
    let mut issues = Vec::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, Kind::Function | Kind::Method) { continue; }
        let source = sym.source();
        if source.is_empty() { continue; }
        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if is_test_file(&file_path) { continue; }
        let lang = match Language::from_path(Path::new(&file_path)) {
            Some(l) => l,
            None => continue,
        };

        let fn_issues = check_perf_patterns(&source, lang, &file_path, sym.start);
        issues.extend(fn_issues);
    }

    issues.sort_by_key(|i| (i.file_path.clone(), i.line));
    issues.dedup_by(|a, b| a.file_path == b.file_path && a.line == b.line && a.kind == b.kind);
    issues
}

fn check_perf_patterns(
    source: &str,
    lang: Language,
    file_path: &str,
    base_line: u32,
) -> Vec<PerfIssue> {
    let mut issues = Vec::new();
    let lines: Vec<&str> = source.lines().collect();
    let is_async = source.contains("async ") || source.contains("async fn");

    let mut in_loop = false;
    let mut loop_depth = 0i32;
    let mut loop_start_line = 0u32;

    for (line_num, line) in lines.iter().enumerate() {
        let ln = base_line + line_num as u32;
        let trimmed = line.trim();
        if trimmed.starts_with("//") || trimmed.starts_with('#') || trimmed.starts_with("/*") {
            continue;
        }
        let lower = trimmed.to_lowercase();

        // Track loop scope
        let is_loop_start = lower.starts_with("for ") || lower.starts_with("for(")
            || lower.starts_with("while ") || lower.starts_with("while(")
            || lower.starts_with("loop ") || lower.starts_with("loop{")
            || lower.contains(".foreach(") || lower.contains(".map(")
            || lower.contains(".for_each(")
            || lower.starts_with("for _, ") || lower.starts_with("for i,");

        if is_loop_start {
            in_loop = true;
            loop_depth += 1;
            loop_start_line = ln;
        }

        let opens = trimmed.chars().filter(|&c| c == '{').count() as i32;
        let closes = trimmed.chars().filter(|&c| c == '}').count() as i32;
        if in_loop {
            loop_depth += opens - closes;
            if loop_depth <= 0 {
                in_loop = false;
                loop_depth = 0;
            }
        }

        // N+1 query: DB call inside a loop
        if in_loop {
            let db_patterns = [
                "query(", "execute(", "find(", "findone(", "findall(",
                ".select(", ".where(", ".insert(", ".update(", ".delete(",
                "fetch(", "axios.", "requests.get(", "http.get(",
                ".save()", ".create(", ".remove(",
                "cursor.execute(", "db.query(",
            ];
            for pat in &db_patterns {
                if lower.contains(pat) {
                    issues.push(PerfIssue {
                        kind: PerfIssueKind::NPlus1Query,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: format!(
                            "Potential N+1 query — `{}` called inside loop (started at line {}). Use batch query instead",
                            pat.trim_end_matches('('), loop_start_line,
                        ),
                    });
                    break;
                }
            }

            // Regex compilation inside loop
            if lower.contains("new regexp(") || lower.contains("re.compile(")
                || lower.contains("regex::new(") || lower.contains("pattern.compile(")
            {
                issues.push(PerfIssue {
                    kind: PerfIssueKind::RegexInLoop,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Regex compiled inside loop — compile once outside and reuse".to_string(),
                });
            }

            // Allocation inside loop
            if lower.contains("vec::new()") || lower.contains("hashmap::new()")
                || lower.contains("new map(") || lower.contains("new set(")
                || lower.contains("new array(")
            {
                issues.push(PerfIssue {
                    kind: PerfIssueKind::LoopAllocation,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Collection allocated inside loop — consider pre-allocating outside".to_string(),
                });
            }
        }

        // Unbounded query: SELECT without LIMIT
        if (lower.contains("select ") || lower.contains("select("))
            && lower.contains("from ")
            && !lower.contains("limit") && !lower.contains("top ")
            && !lower.contains("fetch first")
        {
            // Only flag if this looks like a raw query, not an ORM call
            if lower.contains("\"select") || lower.contains("'select") || lower.contains("`select") {
                issues.push(PerfIssue {
                    kind: PerfIssueKind::UnboundedQuery,
                    file_path: file_path.to_string(),
                    line: ln,
                    description: "Unbounded SQL query — missing LIMIT clause, may return excessive rows".to_string(),
                });
            }
        }

        // ORM findAll/find_all/all() without limit
        if (lower.contains(".findall(") || lower.contains(".find_all(")
            || lower.contains(".objects.all()") || lower.contains(".find({})"))
            && !lower.contains("limit") && !lower.contains("take(")
            && !lower.contains("first(") && !lower.contains("[:") 
        {
            issues.push(PerfIssue {
                kind: PerfIssueKind::UnboundedQuery,
                file_path: file_path.to_string(),
                line: ln,
                description: "Unbounded ORM query — `.findAll()`/`.all()` without limit may load entire table".to_string(),
            });
        }

        // Missing pagination in API handlers
        let is_list_handler = (lower.contains("getall") || lower.contains("get_all")
            || lower.contains("list_") || lower.contains("listall")
            || lower.contains("index") || lower.contains("getlist"))
            && (source.contains("req") || source.contains("request") || source.contains("ctx"));

        if is_list_handler && !source.contains("page") && !source.contains("offset")
            && !source.contains("cursor") && !source.contains("limit")
            && !source.contains("skip") && !source.contains("per_page")
        {
            issues.push(PerfIssue {
                kind: PerfIssueKind::MissingPagination,
                file_path: file_path.to_string(),
                line: base_line,
                description: format!(
                    "List endpoint without pagination — `{}` should support page/limit parameters",
                    file_path,
                ),
            });
        }

        // Sync I/O in async context
        if is_async {
            let sync_patterns = match lang {
                Language::Rust => vec!["std::fs::read", "std::fs::write", "std::thread::sleep"],
                Language::TypeScript | Language::Tsx => vec!["fs.readFileSync", "fs.writeFileSync", "child_process.execSync"],
                Language::Python => vec!["open(", "time.sleep("],
                _ => vec![],
            };
            for pat in &sync_patterns {
                if trimmed.contains(pat) {
                    issues.push(PerfIssue {
                        kind: PerfIssueKind::SyncIoInAsync,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: format!(
                            "Synchronous I/O `{}` in async function — use async equivalent to avoid blocking",
                            pat,
                        ),
                    });
                }
            }
        }

        // console.log in production code
        if !file_path.contains("test") && !file_path.contains("debug") {
            if trimmed.starts_with("console.log(") || trimmed.starts_with("print(")
                || trimmed.starts_with("println!(") || trimmed.starts_with("fmt.Println(")
            {
                if !file_path.contains("cli") && !file_path.contains("script") {
                    issues.push(PerfIssue {
                        kind: PerfIssueKind::ConsoleLogInProd,
                        file_path: file_path.to_string(),
                        line: ln,
                        description: "Debug print in production code — use a proper logger with levels".to_string(),
                    });
                }
            }
        }
    }

    issues
}

fn is_test_file(path: &str) -> bool {
    let lower = path.to_lowercase();
    lower.contains("test") || lower.contains("spec") || lower.contains("__tests__")
}

pub fn perf_issue_to_issue(pi: &PerfIssue) -> Issue {
    let (severity, code) = match pi.kind {
        PerfIssueKind::NPlus1Query => (Severity::Error, "DIM-PERF-001"),
        PerfIssueKind::UnboundedQuery => (Severity::Warning, "DIM-PERF-002"),
        PerfIssueKind::MissingPagination => (Severity::Warning, "DIM-PERF-003"),
        PerfIssueKind::SyncIoInAsync => (Severity::Warning, "DIM-PERF-004"),
        PerfIssueKind::LoopAllocation => (Severity::Info, "DIM-PERF-005"),
        PerfIssueKind::EagerLoading => (Severity::Warning, "DIM-PERF-006"),
        PerfIssueKind::UnboundedCollection => (Severity::Warning, "DIM-PERF-007"),
        PerfIssueKind::RegexInLoop => (Severity::Warning, "DIM-PERF-008"),
        PerfIssueKind::ConsoleLogInProd => (Severity::Info, "DIM-PERF-009"),
    };

    Issue {
        file: pi.file_path.clone(),
        line: pi.line,
        col: 0,
        end_line: pi.line,
        end_col: 0,
        severity,
        code: leak_code(code),
        message: pi.description.clone(),
        category: Category::Performance,
        level: AnalysisLevel::AstPattern,
        fix: None,
    }
}

fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));
    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) { return existing; }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_n_plus_1() {
        let src = r#"
async function getOrders(users) {
    for (const user of users) {
        const orders = await db.query("SELECT * FROM orders WHERE user_id = ?", user.id);
    }
}
"#;
        let issues = check_perf_patterns(src, Language::TypeScript, "api.ts", 1);
        assert!(issues.iter().any(|i| i.kind == PerfIssueKind::NPlus1Query),
            "should detect N+1: {:?}", issues);
    }

    #[test]
    fn detect_unbounded_query() {
        let src = r#"const users = await User.findAll({});"#;
        let issues = check_perf_patterns(src, Language::TypeScript, "api.ts", 1);
        assert!(issues.iter().any(|i| i.kind == PerfIssueKind::UnboundedQuery),
            "should detect unbounded query: {:?}", issues);
    }

    #[test]
    fn detect_sync_io_in_async() {
        let src = r#"
async fn process() {
    let data = std::fs::read("file.txt").unwrap();
}
"#;
        let issues = check_perf_patterns(src, Language::Rust, "handler.rs", 1);
        assert!(issues.iter().any(|i| i.kind == PerfIssueKind::SyncIoInAsync),
            "should detect sync I/O: {:?}", issues);
    }

    #[test]
    fn detect_regex_in_loop() {
        let src = r#"
for item in items:
    pattern = re.compile(r'\d+')
    match = pattern.match(item)
"#;
        let issues = check_perf_patterns(src, Language::Python, "process.py", 1);
        assert!(issues.iter().any(|i| i.kind == PerfIssueKind::RegexInLoop),
            "should detect regex in loop: {:?}", issues);
    }
}
