//! Labelled fixtures: every `// VULN <rule>` / `# VULN <rule>` comment marks a
//! function that must produce exactly that rule; every SAFE block must stay silent.

use std::path::PathBuf;
use wrkr_security::{scan, Options};

fn run() -> wrkr_security::model::Report {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/app");
    let mut o = Options::new(root);
    o.deps = false;
    o.offline = true;
    scan(&o).expect("scan")
}

fn has(r: &wrkr_security::model::Report, file: &str, rule: &str, line_from: u32, line_to: u32) -> bool {
    r.findings.iter().any(|f| f.file == file && f.rule == rule && f.line >= line_from && f.line <= line_to)
}

#[test]
fn js_fixtures() {
    let r = run();
    let js: Vec<_> = r.findings.iter().filter(|f| f.file == "server.js").map(|f| (f.rule.clone(), f.line)).collect();
    assert!(has(&r, "server.js", "sql-injection", 9, 12), "{js:?}");
    assert!(has(&r, "server.js", "command-injection", 20, 23), "{js:?}");
    assert!(has(&r, "server.js", "path-traversal", 32, 35), "{js:?}");
    assert!(has(&r, "server.js", "xss", 44, 46), "{js:?}");
    assert!(has(&r, "server.js", "code-injection", 54, 56), "{js:?}");
    assert!(has(&r, "server.js", "open-redirect", 59, 59), "{js:?}");
    // safe blocks
    for (a, b) in [(14, 17), (25, 29), (37, 41), (48, 51), (61, 66)] {
        assert!(!r.findings.iter().any(|f| f.file == "server.js" && f.line >= a && f.line <= b), "false positive in {a}-{b}: {js:?}");
    }
}

#[test]
fn python_fixtures() {
    let r = run();
    let py: Vec<_> = r.findings.iter().filter(|f| f.file == "views.py").map(|f| (f.rule.clone(), f.line)).collect();
    // SQL sink lives in the helper; the finding is reported at the sink with the route as source
    assert!(r.findings.iter().any(|f| f.file == "views.py" && f.rule == "sql-injection" && f.source.as_ref().map_or(false, |s| s.line >= 13 && s.line <= 16)), "{py:?}");
    assert!(has(&r, "views.py", "command-injection", 25, 28), "{py:?}");
    assert!(has(&r, "views.py", "template-injection", 37, 39), "{py:?}");
    assert!(has(&r, "views.py", "path-traversal", 48, 51), "{py:?}");
    for (a, b) in [(18, 22), (30, 34), (41, 46)] {
        assert!(!r.findings.iter().any(|f| f.file == "views.py" && f.line >= a && f.line <= b), "false positive in {a}-{b}: {py:?}");
    }
}

#[test]
fn java_fixtures() {
    let r = run();
    let j: Vec<_> = r.findings.iter().filter(|f| f.file == "Files.java").map(|f| (f.rule.clone(), f.line)).collect();
    assert!(has(&r, "Files.java", "sql-injection", 10, 10), "{j:?}");
    assert!(has(&r, "Files.java", "xss", 18, 18), "{j:?}");
    assert!(has(&r, "Files.java", "weak-hash", 20, 20), "{j:?}");
    assert!(!r.findings.iter().any(|f| f.file == "Files.java" && (11..=16).contains(&f.line)), "{j:?}");
    assert!(!r.findings.iter().any(|f| f.file == "Files.java" && (23..=27).contains(&f.line)), "MD5 cache key is not a finding: {j:?}");
    // the SQL one is statically verified: payload rendered into the query
    let sql = r.findings.iter().find(|f| f.file == "Files.java" && f.rule == "sql-injection").unwrap();
    assert_eq!(sql.confidence, wrkr_security::model::Confidence::Verified, "{}", sql.attack);
}
