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

/// Line of the first line in `file` (under tests/fixtures/langs) that contains `needle`.
fn line_of(file: &str, needle: &str) -> u32 {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/langs").join(file);
    let t = std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()));
    t.lines().position(|l| l.contains(needle)).unwrap_or_else(|| panic!("{needle:?} not in {file}")) as u32 + 1
}

#[test]
fn langs_fixtures() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/langs");
    let mut o = Options::new(root);
    o.deps = false;
    o.offline = true;
    let r = scan(&o).expect("scan");
    let all: Vec<_> = r.findings.iter().map(|f| format!("{}:{} {}", f.file, f.line, f.rule)).collect();
    // (file, rule, text on the planted line)
    let planted = [
        ("Api/UsersController.cs", "sql-injection", "WHERE name = '{name}'"),
        ("Reports/Export.fs", "sql-injection", "sprintf \"SELECT"),
        ("infra/main.tf", "iac-public-exposure", "cidr_blocks = [\"0.0.0.0/0\"]"),
        ("infra/main.tf", "iac-unencrypted-storage", "storage_encrypted = false"),
        ("infra/main.tf", "hardcoded-secret", "password          ="),
        ("Dockerfile", "remote-script-exec", "curl -fsSL"),
        ("Dockerfile", "container-runs-as-root", "FROM node:20-alpine\n"),
        (".github/workflows/triage.yml", "ci-script-injection", "reporting: ${{ github.event.issue.title }}"),
        (".github/workflows/triage.yml", "ci-unpinned-action", "someone/labeler-action@v2"),
        ("k8s/deploy.yaml", "container-runs-as-root", "privileged: true"),
        ("db/search.sql", "sql-injection", "+ @term +"),
        ("scripts/cleanup.sh", "code-injection", "eval \"$2\""),
        ("scripts/cleanup.sh", "command-injection", "rm -rf $BUILD_DIR/"),
        ("web/Comment.vue", "xss", "v-html="),
        ("web/Comment.vue", "xss", ".innerHTML = draft"),
        ("web/Profile.svelte", "xss", "{@html user.bio}"),
        ("web/index.html", "reverse-tabnabbing", "partner.example.com"),
        ("tools/backup.pl", "command-injection", "`pg_dump $db`"),
        ("analysis/report.R", "code-injection", "eval(parse("),
        ("ios/Store.m", "sql-injection", "stringWithFormat"),
    ];
    for (file, rule, needle) in planted {
        let line = if let Some(n) = needle.strip_suffix('\n') {
            // last line equal to n (the final stage)
            let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/langs").join(file);
            std::fs::read_to_string(p).unwrap().lines().collect::<Vec<_>>().iter().rposition(|l| *l == n).unwrap() as u32 + 1
        } else {
            line_of(file, needle)
        };
        assert!(r.findings.iter().any(|f| f.file == file && f.rule == rule && f.line == line), "missing {rule} at {file}:{line}; got {all:#?}");
    }
    // safe twins stay silent
    let safe = [
        ("Api/UsersController.cs", "WHERE email = @email"),
        ("Reports/Export.fs", "WHERE customer = @c"),
        ("infra/main.tf", "cidr_blocks = [\"10.0.0.0/8\"]"),
        (".github/workflows/triage.yml", "actions/checkout@v4"),
        (".github/workflows/triage.yml", "TITLE: ${{ github.event.issue.title }}"),
        ("k8s/deploy.yaml", "allowPrivilegeEscalation: false"),
        ("db/search.sql", "sp_executesql"),
        ("scripts/cleanup.sh", "${BUILD_DIR:?}"),
        ("web/Comment.vue", "comment.summary"),
        ("web/Profile.svelte", "user.motto"),
        ("web/index.html", "noopener"),
        ("tools/backup.pl", "system('pg_dump', $db)"),
        ("analysis/report.R", "as.numeric"),
        ("ios/Store.m", "sqlite3_prepare_v2"),
    ];
    for (file, needle) in safe {
        let line = line_of(file, needle);
        assert!(!r.findings.iter().any(|f| f.file == file && f.line == line), "false alarm at {file}:{line}; got {all:#?}");
    }
    // the egress block of the bastion group is not a finding
    let egress = line_of("infra/main.tf", "egress {");
    assert!(!r.findings.iter().any(|f| f.file == "infra/main.tf" && f.rule == "iac-public-exposure" && f.line > egress && f.line < egress + 6), "{all:#?}");
    // every new file kind is counted as scanned
    assert!(r.stats.files_scanned >= 14, "{}", r.stats.files_scanned);
}
