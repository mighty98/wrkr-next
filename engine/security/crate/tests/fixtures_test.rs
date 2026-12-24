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
        assert!(r.findings.iter().chain(&r.hardening).any(|f| f.file == file && f.rule == rule && f.line == line), "missing {rule} at {file}:{line}; got {all:#?}");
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

#[test]
fn session_cookie_password_hash_and_jwt() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file == file).map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    let js = got("session.js");
    for (rule, line) in [("cookie-no-httponly", 4), ("insecure-cookie", 4), ("weak-password-hash", 8), ("jwt-unverified", 10)] {
        assert!(has(&r, "session.js", rule, line, line), "{rule} at {line}: {js:?}");
    }
    assert!(!js.iter().any(|(_, l)| [5, 6, 7, 9, 11].contains(l)), "flags set, a theme cookie, the CSRF cookie, an email hash and verify() are fine: {js:?}");
    let py = got("session_views.py");
    for (rule, line) in [("cookie-no-httponly", 5), ("insecure-cookie", 5), ("weak-password-hash", 7), ("jwt-unverified", 9)] {
        assert!(has(&r, "session_views.py", rule, line, line), "{rule} at {line}: {py:?}");
    }
    let mine = ["cookie-no-httponly", "insecure-cookie", "weak-password-hash", "jwt-unverified"];
    assert!(!py.iter().any(|(r, l)| mine.contains(&r.as_str()) && [6, 8, 10].contains(l)), "{py:?}");
    assert!(!py.iter().any(|(r, l)| r == "weak-hash" && *l == 7), "the password finding replaces the generic weak hash: {py:?}");
}

#[test]
fn stored_fields_are_tainted_where_they_are_read() {
    let r = run();
    let got = r.findings.iter().filter(|f| f.file == "stored.js").map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    assert!(has(&r, "stored.js", "ssrf", 12, 12), "a webhook URL saved from the request and fetched later: {got:?}");
    let f = r.findings.iter().find(|f| f.file == "stored.js" && f.rule == "ssrf").unwrap();
    let src = f.source.as_ref().map(|s| s.note.clone()).unwrap_or_default();
    assert!(src.contains("webhook.url") && src.contains("stored.js:7"), "the trace names the write: {src}");
    assert!(!got.iter().any(|(r, l)| r == "path-traversal" && *l == 20), "a server-made file name is not request data: {got:?}");
}

#[test]
fn a_query_built_in_the_route_is_reported_there() {
    let r = run();
    let got = r.findings.iter().filter(|f| f.file == "helper_sql.py").map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    // built in the route, run by a generic helper: the route's line
    assert!(has(&r, "helper_sql.py", "sql-injection", 14, 14), "{got:?}");
    // the raw name handed to a helper that builds the query: the helper's line
    assert!(has(&r, "helper_sql.py", "sql-injection", 10, 10), "{got:?}");
    assert!(!got.iter().any(|(_, l)| *l == 7 || *l == 18), "{got:?}");
}

#[test]
fn starlette_bodies_redirects_mongo_and_import_aliases() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file == file).map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    let s = got("starlette_views.py");
    for (rule, line) in [("open-redirect", 7), ("nosql-injection", 13), ("xxe", 18)] {
        assert!(has(&r, "starlette_views.py", rule, line, line), "{rule} at {line}: {s:?}");
    }
    // `import os as _os` inside the route, a default value on the parameter
    let o = got("fastapi_ops.py");
    for line in [8, 11, 14] {
        assert!(has(&r, "fastapi_ops.py", "command-injection", line, line), "{line}: {o:?}");
    }
}

#[test]
fn shell_spawns_html_responses_and_angular_bypass() {
    let r = run();
    let got = r.findings.iter().filter(|f| f.file == "shell_html.js").map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    for (rule, line) in [("command-injection", 5), ("command-injection", 6), ("xss", 13), ("xss", 15)] {
        assert!(has(&r, "shell_html.js", rule, line, line), "{rule} at {line}: {got:?}");
    }
    // an argument list without a shell, a JSON response, a constant: none
    assert!(!got.iter().any(|(r, l)| (r == "command-injection" && *l == 7) || (r == "xss" && *l == 12)), "{got:?}");
    assert_eq!(got.iter().filter(|(r, l)| r == "xss" && *l == 15).count(), 1, "only the non-constant bypass: {got:?}");
}

#[test]
fn literal_keys_and_errors_sent_to_the_client() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file == file).map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    let js = got("errors_keys.js");
    for (rule, line) in [("hardcoded-key", 5), ("hardcoded-key", 9), ("error-disclosure", 13), ("error-disclosure", 19)] {
        assert!(has(&r, "errors_keys.js", rule, line, line), "{rule} at {line}: {js:?}");
    }
    // (the session() calls also leave the cookie without `secure`: that finding is expected)
    assert!(!js.iter().any(|(r, l)| r != "insecure-cookie" && [6, 10, 18, 20, 25, 30].contains(l)), "env keys, a 4xx validation message, next(e), a fixed message under the key `error`, a message alone: {js:?}");
    let py = got("errors_keys_views.py");
    for (rule, line) in [("hardcoded-key", 7), ("error-disclosure", 9), ("error-disclosure", 15)] {
        assert!(has(&r, "errors_keys_views.py", rule, line, line), "{rule} at {line}: {py:?}");
    }
}

#[test]
fn whole_request_written_into_a_record() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file == file && f.rule == "mass-assignment").map(|f| f.line).collect::<Vec<_>>();
    let js = got("mass.js");
    for line in [8, 9, 11] {
        assert!(js.contains(&line), "{line}: {js:?}");
    }
    assert!(!js.iter().any(|l| [12, 13, 14, 16, 17].contains(l)), "pick, a schema, named fields, a copy for the reply: {js:?}");
    let py = got("mass_views.py");
    assert!(py.contains(&8) && py.contains(&9), "{py:?}");
    assert!(!py.contains(&10), "{py:?}");
}

#[test]
fn next_route_handlers_server_actions_and_remix_loaders() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file.ends_with(file)).map(|f| (f.rule.as_str(), f.line)).collect::<Vec<_>>();
    let route = got("[id]/route.ts");
    assert!(route.contains(&("path-traversal", 5)), "route params: {route:?}");
    assert!(route.contains(&("command-injection", 10)), "request.formData(): {route:?}");
    assert!(!route.iter().any(|(_, l)| *l == 14), "an internal helper's argument is not input: {route:?}");
    assert!(got("app/actions.ts").contains(&("command-injection", 4)), "a server action's argument");
    let remix = got("routes/files.tsx");
    assert!(remix.contains(&("command-injection", 3)), "loader params: {remix:?}");
    assert!(!remix.iter().any(|(_, l)| *l == 7), "a non-loader export: {remix:?}");
}

#[test]
fn request_text_and_secrets_in_logs() {
    let r = run();
    let got = |file: &str, rule: &str| r.findings.iter().chain(&r.hardening).filter(|f| f.file == file && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
    let inj = got("logs.js", "log-injection");
    assert!(inj.contains(&6), "{inj:?}");
    assert!(!inj.iter().any(|l| [7, 8, 9].contains(l)), "a structured field, line breaks stripped, JSON: {inj:?}");
    let sec = got("logs.js", "sensitive-log");
    assert!(sec.contains(&10) && sec.contains(&11), "{sec:?}");
    assert!(!sec.iter().any(|l| [12, 13].contains(l)), "a token count, a fixed message: {sec:?}");
    let py_inj = got("logs_views.py", "log-injection");
    assert!(py_inj.contains(&8) && !py_inj.contains(&9), "{py_inj:?}");
    let py_sec = got("logs_views.py", "sensitive-log");
    assert_eq!(py_sec, vec![6], "{py_sec:?}");
}

#[test]
fn access_decided_by_a_role_the_client_sends() {
    let r = run();
    let got = |file: &str| r.findings.iter().filter(|f| f.file == file && f.rule == "client-asserted-authz").map(|f| f.line).collect::<Vec<_>>();
    assert_eq!(got("claims.js"), vec![5, 6], "the signed-in user's role, a stored row and a status are fine");
    assert_eq!(got("claims_views.py"), vec![6]);
}

#[test]
fn sessions_left_valid_after_logout_or_a_password_change() {
    let r = run();
    let got = r.findings.iter().filter(|f| f.file == "sessions.js" && f.rule == "session-not-revoked").map(|f| f.line).collect::<Vec<_>>();
    assert_eq!(got, vec![5, 16], "a logout that deletes sessions, a token-version bump and registration are fine: {got:?}");
}

#[test]
fn uploads_without_a_type_check_and_client_sized_work() {
    let r = run();
    let got = |rule: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == "uploads.js" && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v
    };
    assert_eq!(got("unrestricted-upload"), vec![5, 15], "a type-checked upload is fine");
    assert_eq!(got("unbounded-work"), vec![8, 9], "a capped count is fine");
}

#[test]
fn libxmljs_entity_expansion_is_xxe() {
    let r = run();
    let got = |file: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == file && f.rule == "xxe").map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v
    };
    assert_eq!(got("xml.js"), vec![6, 10], "noent: true in an options object or inline");
    assert!(got("xml_safe.js").is_empty(), "entities off by default");
}

#[test]
fn bcrypt_cost_the_caller_picks_or_low() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "hashing.js" && f.rule == "weak-password-hash").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    assert_eq!(v, vec![5, 9, 12, 15], "parameter, dto, low env fallback, fast hash of a credential; a constant 12 is fine");
}

#[test]
fn paths_the_server_picks_or_cleans_are_not_traversal() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "paths.js" && f.rule == "path-traversal").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // multer's own path (8), an allowlist replace without `/` (13), a file-name cleaner (17) are fine;
    // the raw name (21), an allowlist that keeps `/` (26) and the client's originalname (30) are not
    assert_eq!(v, vec![21, 26, 30]);
}

#[test]
fn hand_written_entity_expansion_is_xxe() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "entities.ts" && (f.rule == "xxe" || f.rule == "path-traversal")).map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    assert_eq!(v, vec![("xxe".to_string(), 10), ("xxe".to_string(), 18)], "the entity's file read and noent in a string; a fixed template read is fine");
}

#[test]
fn a_callback_sees_the_enclosing_functions_input() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "callbacks.ts" && f.rule == "command-injection").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // a parameter used inside new Promise(...) (6) and forEach (11); a callback's own constant (16) is fine
    assert_eq!(v, vec![6, 11]);
}

#[test]
fn input_spliced_into_an_ldap_filter_or_an_xpath_predicate() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "queries.ts" && (f.rule == "ldap-injection" || f.rule == "xpath-injection")).map(|f| (f.rule.clone(), f.line)).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // escaped values (14, 22), text in parentheses (15) and a URL path (23) are fine
    let want = vec![("ldap-injection".to_string(), 12), ("ldap-injection".to_string(), 13), ("xpath-injection".to_string(), 20), ("xpath-injection".to_string(), 21)];
    assert_eq!(v, want);
}

#[test]
fn an_object_the_client_shaped_written_into_a_record() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "mass_parsed.ts" && f.rule == "mass-assignment").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // JSON.parse of a cookie (9), a query value (10), a route parameter (12); keys copied from the body
    // (15); a Remix form (26). An allowlisted copy (18), a server file (20) and one parsed field (21) are fine.
    assert_eq!(v, vec![9, 10, 12, 15, 26]);
}

#[test]
fn tokens_trusted_without_their_signature() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "tokens.ts" && f.rule == "jwt-unverified").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // decode (6), fastify-jwt decode (7), jose decodeJwt (8), alg none (9), a payload decoded by hand (10),
    // a reader told to skip the check (19); an HMAC checked first (11), HS256 only (17), jwtVerify (18) are fine
    assert_eq!(v, vec![6, 7, 8, 9, 10, 19]);
}

#[test]
fn code_built_from_input_and_run() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "formulas.ts" && f.rule == "code-injection").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // a Function built from a query value and called at once (4), a multipart field from req.file() (11);
    // a fixed body (13) is fine
    assert_eq!(v, vec![4, 11]);
}

#[test]
fn recursive_merge_of_input_pollutes_the_prototype() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "merge.ts" && f.rule == "prototype-pollution").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // the recursive call of the unguarded merge (10); the guarded merge (24) and server data are fine
    assert_eq!(v, vec![10]);
}

#[test]
fn injected_services_uploads_and_next_cookies() {
    let r = run();
    let at = |file: &str, rule: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == file && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // through `this.docs` (typed DocsService, not OtherService.create): an upload's original name (9),
    // a query-builder clause (13); a ParseUUIDPipe id (17) is not input
    assert_eq!(at("nest/docs.service.ts", "sql-injection"), vec![9, 13]);
    assert_eq!(at("nest/docs.controller.ts", "mass-assignment"), Vec::<u32>::new());
    // a Next.js cookie into raw SQL (8); a session cookie states no role (14)
    assert_eq!(at("nest/tz.ts", "sql-injection"), vec![8]);
    assert_eq!(at("nest/tz.ts", "client-asserted-authz"), Vec::<u32>::new());
}

#[test]
fn html_sent_through_a_response_chain() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "html_chain.ts" && f.rule == "xss").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // res.type('html').send (6), .set('Content-Type', 'text/html').send (10); an object (12) and json (13) are fine
    assert_eq!(v, vec![6, 10]);
}

#[test]
fn python_sql_through_forms_modules_tornado_and_openapi() {
    let r = run();
    let at = |file: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == file && f.rule == "sql-injection").map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // SQL handed to an executor not in the scan (21), SQLAlchemy text() (27), a Flask-WTF field (40),
    // Tornado get_argument (47), a handler named by an OpenAPI operationId (51); bound parameters (33) are fine
    assert_eq!(at("pyops/sql_paths.py"), vec![21, 27, 40, 47, 51]);
    // libuser.find resolves to libuser.py (the module named), not another file's find()
    assert_eq!(at("pyops/libuser.py"), vec![6]);
}

#[test]
fn python_dict_with_access_fields_updated_from_the_client() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "pyops/worksets.py" && f.rule == "mass-assignment").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // role / is_admin / credit_limit set from request.json() (10) and json.loads(request.body) (16);
    // display preferences (23) are the client's to choose
    assert_eq!(v, vec![10, 16]);
}

#[test]
fn python_html_responses() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "pyops/html_responses.py" && f.rule == "xss").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // HTMLResponse of concatenated input (9), of a Jinja Template rendered with |safe (13),
    // Response(media_type="text/html") (16); a JSON response (19) is fine
    assert_eq!(v, vec![9, 13, 16]);
}

#[test]
fn python_mongo_filters_from_json_not_from_strings() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "pyops/mongo_views.py" && f.rule == "nosql-injection").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // a filter taken out of json.loads(request.body) (8); a query-string string in a literal filter (13) cannot carry an operator
    assert_eq!(v, vec![8]);
}

#[test]
fn python_upload_names_and_archives() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "pyops/upload_paths.py" && f.rule == "path-traversal").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // FileStorage.save with the client's filename (12), tarfile.open of a query value (25), a Django
    // upload's name joined into a path (31); secure_filename (19) is fine
    assert_eq!(v, vec![12, 25, 31]);
}

#[test]
fn python_debug_on_by_default_and_weak_digest_of_a_phrase() {
    let r = run();
    let lines = |file: &str, rule: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == file && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // DEBUG on unless the environment says otherwise (3); a "0" fallback (4) is off
    assert_eq!(lines("pyops/settings.py", "debug-mode"), vec![3]);
    // MD5 of a pass phrase (11); a cache key (15) protects nothing
    assert_eq!(lines("pyops/digests.py", "weak-hash"), vec![11]);
}

#[test]
fn python_sensitive_fields_errors_and_sql_traces() {
    let r = run();
    let lines = |rule: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == "pyops/exposure_views.py" && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // a tax number in a route's answer (12); the last four card digits (17) are fine
    assert_eq!(lines("sensitive-response"), vec![12]);
    // an SSN written to a file as it is (21)
    assert_eq!(lines("cleartext-storage"), vec![21]);
    // the caught error inside the JSON answer (28)
    assert_eq!(lines("error-disclosure"), vec![28]);
    // every SQL statement printed (33)
    assert_eq!(lines("sensitive-log"), vec![33]);
}

#[test]
fn bank_numbers_stored_as_plain_text() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "vault_writes.ts" && f.rule == "cleartext-storage").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // account and routing numbers stored as they are (7); encrypted (11) and a medical licence (15) are fine
    assert_eq!(v, vec![7]);
}

#[test]
fn error_stacks_sent_to_the_client() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "stack_leaks.ts" && f.rule == "error-disclosure").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // through a renamed error (10) and a local `stack` (20); the log line (22) stays on the server
    assert_eq!(v, vec![10, 20]);
}

#[test]
fn whole_submissions_written_to_the_logs() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "log_bodies.ts" && f.rule == "sensitive-log").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // the spread body (9), the body as a field (10), a whole DTO (16); an id (11) or a length (17) is fine
    assert_eq!(v, vec![9, 10, 16]);
}

#[test]
fn values_written_into_inline_scripts_and_handlers() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "inline_script.ts" && f.rule == "xss").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // an inline script (5) and an onclick handler (9); an id and a value marked safe (15) are not
    assert_eq!(v, vec![5, 9]);
}

#[test]
fn javascript_sql_through_models_pg_promise_and_sqlite() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file.starts_with("jsql/") && f.rule == "sql-injection").map(|f| (f.file.as_str(), f.line)).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // reported where each query is built: a pg-promise model (products.js:4) and route (8), a model
    // method that hands its query to an imported executor (users.js:6), and sqlite3 db.all (search.js:4)
    assert_eq!(v, vec![("jsql/model/products.js", 4), ("jsql/model/users.js", 6), ("jsql/routes/products.js", 8), ("jsql/service/search.js", 4)]);
}

#[test]
fn session_cookies_over_plain_http() {
    let r = run();
    let mut v = r.findings.iter().filter(|f| f.file == "session_cookies.js" && f.rule == "insecure-cookie").map(|f| f.line).collect::<Vec<_>>();
    v.sort();
    v.dedup();
    // express-session with no cookie.secure (5), a hand-made Set-Cookie without Secure (10)
    assert_eq!(v, vec![5, 10]);
}

#[test]
fn csrf_exempt_views_and_unprotected_flask_posts() {
    let r = run();
    let got = |file: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == file && f.rule == "csrf").map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // an exempt view that moves money (6); a GET-only one (12) and a header-token webhook (18) are not forgeable
    assert_eq!(got("pycsrf/views.py"), vec![6]);
    // this fixture tree also holds a Flask-WTF FlaskForm app (pyops/), so Flask routes count as
    // protected here; the unprotected case is exposure.rs's own test
    assert_eq!(got("pycsrf/blog.py"), Vec::<u32>::new());
}

#[test]
fn spring_handler_parameters_files_zip_entries_and_ssrf() {
    let r = run();
    let lines = |rule: &str| {
        let mut v = r.findings.iter().filter(|f| f.file == "spring/DocsController.java" && f.rule == rule).map(|f| f.line).collect::<Vec<_>>();
        v.sort();
        v.dedup();
        v
    };
    // an unannotated handler parameter read as a file (23), an upload saved under its own name (28),
    // a zip entry's name (37)
    assert_eq!(lines("path-traversal"), vec![23, 28, 37]);
    // a URL the caller chose (45); a fixed host with the caller's id in the path (51) is not SSRF
    assert_eq!(lines("ssrf"), vec![45]);
}

#[test]
fn java_jwt_read_without_its_signature() {
    let r = run();
    let mut lines = r.findings.iter().filter(|f| f.file == "spring/TokenController.java" && f.rule == "jwt-unverified").map(|f| f.line).collect::<Vec<_>>();
    lines.sort();
    lines.dedup();
    // auth0 JWT.decode (11) and jjwt parseClaimsJwt (21); a decode after verify() (17) is fine
    assert_eq!(lines, vec![11, 21]);
}

#[test]
fn every_handler_is_a_question_with_the_code_that_answers_it() {
    let r = run();
    assert!(r.findings.iter().all(|f| f.rule != "idor" && f.rule != "missing-authorization"), "a question is not a finding");
    let qs = r.questions.iter().filter(|q| q.file == "spring/OrderController.java").collect::<Vec<_>>();
    assert_eq!(qs.iter().map(|q| q.line).collect::<Vec<_>>(), vec![16, 21, 26]);
    // the handler with its mapping annotation, and the class header
    let c = &qs[0].context;
    assert!(c.iter().any(|s| s.start == 16 && s.end == 19 && s.why == "the function"), "{c:?}");
    assert!(c.iter().any(|s| s.start == 8 && s.why == "the class it belongs to"), "{c:?}");
}

#[test]
fn a_question_shows_the_line_that_attaches_the_handler_to_its_route() {
    let r = run();
    let q = r.questions.iter().find(|q| q.file == "access/address.js").expect("the returned handler is asked about");
    // the guard sits with the route, in another file
    assert!(q.context.iter().any(|s| s.file == "access/server.js" && s.start == 6), "{:?}", q.context);
}

#[test]
fn answered_questions_are_a_list_to_check_and_never_findings() {
    let mut r = run();
    let before = wrkr_security::report::text(&r, false);
    assert!(!before.contains("Worth checking"), "with no AI there is nothing to list");
    let q = r.questions.iter_mut().find(|q| q.file == "spring/OrderController.java").unwrap();
    q.ai = Some(serde_json::json!({ "verdict": "true_positive", "confidence": 80 }));
    q.message = "any order can be read by its id".into();
    let after = wrkr_security::report::text(&r, false);
    assert!(after.contains("Worth checking") && after.contains("any order can be read by its id"));
    let v = wrkr_security::v1::report(&r, "2026-01-01T00:00:00Z");
    assert_eq!(v["details"]["questions"].as_array().unwrap().len(), 1);
    assert_eq!(v["findings"].as_array().unwrap().len(), r.findings.len());
}
