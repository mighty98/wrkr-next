//! the wrkr security: find real, exploitable issues in a repository or a PR
//! diff, explain them in plain words, and never cry wolf.
//!
//! Engine pieces: taint tracking (`taint`), rule knowledge (`rules`),
//! hardcoded secrets (`secrets`), vulnerable dependencies with
//! reachability (`deps`), output (`report`), PR diff filtering (`diff`),
//! repo config (`config`), the OWASP Benchmark scorer (`bench`), and line
//! rules for C#, IaC, CI, SQL, shell and template files (`patterns`).

pub mod access;
pub mod appconfig;
pub mod bench;
pub mod config;
pub mod deps;
pub mod diff;
pub mod exposure;
pub mod java;
pub mod lang;
pub mod model;
pub mod patterns;
pub mod pr;
pub mod reach;
pub mod report;
pub mod rules;
pub mod secrets;
pub mod way;
pub mod supply;
pub mod taint;
pub mod v1;

use model::*;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;
use taint::{Analyzer, Hit, Part, Program, SourceFile, Src};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Install ring as the process-default rustls `CryptoProvider`.
///
/// The HTTP client (reqwest with rustls + webpki roots) has no provider
/// compiled in, so the first client build would panic without this. Idempotent
/// and cheap after the first call; every client builder calls it first, so it
/// holds whether the engine runs as the binary or is used as a library.
pub fn install_crypto() {
    use std::sync::Once;
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        // ring, chosen so the release binaries cross-compile with no C/asm toolchain.
        // `default_provider` is deprecated only for lacking post-quantum suites, which
        // these public-API HTTPS calls do not need.
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let _ = provider.install_default();
    });
}

#[derive(Debug, Clone)]
pub struct Options {
    pub root: PathBuf,
    pub code: bool,
    pub secrets: bool,
    pub deps: bool,
    pub offline: bool,
    pub include_tests: bool,
    pub diff_base: Option<String>,
    /// A unified diff given directly (`--diff -` on stdin, or a PR's diff): report only
    /// what it adds or touches. Wins over `diff_base`.
    pub diff_text: Option<String>,
    /// How to name that diff in the report's mode, e.g. "stdin" or "pr:12".
    pub diff_label: Option<String>,
    pub baseline: Option<PathBuf>,
    pub ignore: Vec<String>,
    pub disable_rules: Vec<String>,
    pub min_severity: Severity,
    /// Restrict to these files (relative paths); empty = whole repo.
    pub only_files: Vec<String>,
    /// Licence policy from .wrkr.yml (empty = report licences, judge nothing).
    pub license_policy: supply::LicensePolicy,
}

impl Options {
    pub fn new(root: PathBuf) -> Self {
        Options {
            root,
            code: true,
            secrets: true,
            deps: true,
            offline: false,
            include_tests: false,
            diff_base: None,
            diff_text: None,
            diff_label: None,
            baseline: None,
            ignore: vec![],
            disable_rules: vec![],
            min_severity: Severity::Low,
            only_files: vec![],
            license_policy: supply::LicensePolicy::default(),
        }
    }
}

const SKIP_DIRS: &[&str] = &[
    ".git", ".wrkr", "node_modules", "target", "dist", "build", "out", "vendor", "venv", ".venv", "env", "__pycache__", ".tox", "coverage", ".next", ".nuxt",
    "bower_components", "site-packages", ".gradle", ".idea", ".mvn", ".cache", ".pytest_cache", ".mypy_cache", "jspm_packages", ".yarn",
];

pub fn is_test_path(p: &str) -> bool {
    let l = p.to_ascii_lowercase().replace('\\', "/");
    let name = l.rsplit('/').next().unwrap_or(&l);
    l.split('/').any(|seg| matches!(seg, "test" | "tests" | "__tests__" | "spec" | "specs" | "e2e" | "cypress" | "fixtures" | "__mocks__" | "testdata" | "test-data"))
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.starts_with("test_")
        || name.ends_with("_test.py")
        || name.ends_with("test.java")
        || name.ends_with("tests.java")
        || name == "conftest.py"
        || name == "tests.py"
        || name == "test.py"
        || name.ends_with("_test.go")
        || name.ends_with("_spec.rb")
}

/// Seed, demo and fixture data: demo logins written there on purpose (seed.py,
/// seed_demo.py, db/seeds/, demo-data.ts). Generic-looking credentials there are not
/// reported; documented key formats (AWS, GitHub, Stripe...) still are.
pub fn is_seed_path(p: &str) -> bool {
    let l = p.to_ascii_lowercase().replace('\\', "/");
    let name = l.rsplit('/').next().unwrap_or(&l);
    let stem = name.split('.').next().unwrap_or(name);
    l.split('/').any(|seg| matches!(seg, "seeds" | "seeders" | "seed" | "fixtures" | "mocks" | "demo-data" | "demo_data"))
        || stem.contains("seed")
        || stem.contains("fixture")
        || stem.contains("mock")
        || stem.starts_with("demo")
        || stem.ends_with("demo")
}

fn git_out(dir: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git").arg("-C").arg(dir).args(args).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_string())
}

/// Does this file git lists for `root` belong to the project, links followed? A project can bring a link to a file of the
/// person who scans it (a key in their home, the .env git ignores), and what is read ends up in the report. A link has
/// to end in the same repository, at something git has. The same question as projectFile in engine/project.js.
fn of_project(root: &Path, p: &Path) -> bool {
    if !p.ancestors().take_while(|a| *a != root).any(|a| a.is_symlink()) {
        return true; // no link on the way
    }
    let has = |to: &Path| -> Option<bool> {
        let (dir, name) = (to.parent()?, to.file_name()?.to_str()?);
        let top = git_out(dir, &["rev-parse", "--show-toplevel"])?;
        let at = git_out(dir, &["rev-parse", "--show-prefix"])? + name;
        // Git may spell it another way (a rename of case only): the disk says whether both are the same file.
        let names = git_out(dir, &["ls-files", "-z", "--full-name", "--", &format!(":(top,literal,icase){at}")])?;
        let same = |n: &str| { let f = Path::new(&top).join(n); !f.is_symlink() && f.canonicalize().is_ok_and(|f| f == to) };
        Some(git_out(root, &["rev-parse", "--show-toplevel"])? == top && names.split('\0').any(|n| !n.is_empty() && same(n)))
    };
    let ok = p.canonicalize().is_ok_and(|to| has(&to) == Some(true));
    if !ok {
        eprintln!("wrkr: {} is not read: it leads to a file that does not belong to this project, or that git does not have yet.", rel(root, p));
    }
    ok
}

/// The files in this folder that git has (`-c`), or neither has nor ignores (`-o`).
fn git_files(root: &Path, which: &str) -> Vec<String> {
    let all = git_out(root, &["ls-files", "-z", which, "--exclude-standard"]).unwrap_or_default();
    all.split('\0').filter(|f| !f.is_empty()).map(String::from).collect()
}

/// What is said of the files git does not have yet, which are not looked at. The same as newFiles in engine/project.js.
pub fn new_files(root: &Path) -> Option<String> {
    let n = git_files(root, "-o").iter().filter(|f| !f.starts_with(".wrkr/") && !f.starts_with("wrkr-report/")).count();
    let (are, them) = if n > 1 { ("s are", "them") } else { (" is", "it") };
    (n > 0).then(|| format!("{n} new file{are} not looked at: git add {them} first (git status shows which)."))
}

/// The files of the project: those git has. What git ignores the project's own .gitignore says, so a file it neither has
/// nor ignores may be the user's .env, which a pull request took out of there. Without a repository, or in a folder that
/// git ignores as a whole: every file.
pub fn list_files(root: &Path) -> Vec<PathBuf> {
    let has = git_files(root, "-c");
    if !has.is_empty() || !git_files(root, "-o").is_empty() {
        let listed: Vec<PathBuf> = has
            .iter()
            .map(|f| root.join(f))
            .filter(|p| !p.components().any(|c| SKIP_DIRS.contains(&c.as_os_str().to_str().unwrap_or(""))))
            .filter(|p| p.is_file())
            .collect();
        return listed.into_par_iter().filter(|p| of_project(root, p)).collect();
    }
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            match e.file_type() {
                Ok(t) if t.is_dir() => {
                    if !SKIP_DIRS.contains(&name.as_str()) {
                        stack.push(p);
                    }
                }
                Ok(t) if t.is_file() => out.push(p),
                _ => {}
            }
        }
    }
    out
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

/// Handlers an OpenAPI / Swagger spec routes to by `operationId: module.function` (Connexion):
/// their parameters are request input.
fn load_api_ops(root: &Path, files: &[PathBuf]) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    for p in files {
        let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
        if !matches!(ext, "yml" | "yaml" | "json") {
            continue;
        }
        let r = rel(root, p);
        if r.contains("node_modules/") || is_test_path(&r) || std::fs::metadata(p).map_or(true, |m| m.len() > 4_000_000) {
            continue;
        }
        let Ok(t) = std::fs::read_to_string(p) else { continue };
        if !t.contains("operationId") {
            continue;
        }
        for l in t.lines() {
            if let Some(i) = l.find("operationId") {
                let v = l[i + "operationId".len()..].trim_start_matches(|c: char| c == '"' || c == '\'' || c == ':' || c.is_whitespace());
                let v: String = v.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '.').collect();
                if v.contains('.') {
                    out.insert(v);
                }
            }
        }
    }
    out
}

fn load_properties(root: &Path, files: &[PathBuf]) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for p in files {
        if p.extension().and_then(|e| e.to_str()) != Some("properties") {
            continue;
        }
        let r = rel(root, p);
        if is_test_path(&r) {
            continue;
        }
        if let Ok(t) = std::fs::read_to_string(p) {
            for l in t.lines() {
                let l = l.trim();
                if l.starts_with('#') || l.starts_with('!') {
                    continue;
                }
                if let Some((k, v)) = l.split_once('=').or_else(|| l.split_once(':')) {
                    m.entry(k.trim().to_string()).or_insert_with(|| v.trim().to_string());
                }
            }
        }
    }
    m
}

/// Source files bigger than this are not analyzed: in practice they are generated (protobuf stubs, bundles),
/// and one 500 KB Java file of them took more than 4 GB of memory (mlflow).
const MAX_SOURCE_BYTES: u64 = 400_000;

/// Generated code announces itself in its first lines ("DO NOT EDIT", "Generated by the protocol buffer compiler").
fn looks_generated(text: &str) -> bool {
    let mut end = text.len().min(1500);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let head = text[..end].to_ascii_lowercase();
    ["do not edit", "generated by the protocol buffer compiler", "@generated", "code generated by", "this file was automatically generated", "auto-generated file", "autogenerated by"]
        .iter()
        .any(|m| head.contains(m))
}

pub fn build_program(root: &Path, files: &[PathBuf], opts: &Options) -> Program {
    let skipped = std::sync::atomic::AtomicUsize::new(0);
    let parsed: Vec<SourceFile> = files
        .par_iter()
        .filter_map(|p| {
            let lang = lang::Lang::from_path(p)?;
            let r = rel(root, p);
            if !opts.include_tests && is_test_path(&r) {
                return None;
            }
            if r.ends_with(".min.js") || r.ends_with(".d.ts") || r.contains(".bundle.") {
                return None;
            }
            let meta = std::fs::metadata(p).ok()?;
            if meta.len() > MAX_SOURCE_BYTES {
                skipped.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                return None;
            }
            let text = std::fs::read_to_string(p).ok()?;
            if looks_generated(&text) {
                skipped.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                return None;
            }
            // Vue/Svelte/HTML: only the <script> blocks, other lines blanked so line numbers hold
            let source = (lang::is_component(p) || lang::is_jsp(p)).then(|| text.clone());
            let text = if lang::is_component(p) { lang::script_view(&text) } else if lang::is_jsp(p) { lang::jsp_view(&text) } else { text };
            // generated / minified
            if text.lines().take(5).any(|l| l.len() > 3000) {
                return None;
            }
            let tree = lang::parse(lang, &text)?;
            Some(SourceFile { path: r, lang, text, source, tree })
        })
        .collect();
    let fn_index = taint::build_index(&parsed);
    let props = load_properties(root, files);
    let user_types = taint::build_user_types(&parsed);
    let api_ops = load_api_ops(root, files);
    let java = java::Java::build(&parsed);
    Program { files: parsed, fn_index, props, user_types, java, api_ops, skipped_large: skipped.into_inner() }
}

fn line_text(text: &str, line: u32) -> String {
    let l = text.lines().nth(line.saturating_sub(1) as usize).unwrap_or("").trim();
    let mut s: String = l.chars().take(200).collect();
    if l.chars().count() > 200 {
        s.push('…');
    }
    s
}

fn sql_quote_open(prefix: &str) -> bool {
    prefix.chars().filter(|c| *c == '\'').count() % 2 == 1
}

/// Static exploit check: render the payload into the reconstructed sink string
/// and confirm it changes the structure.
fn verify(rule: &str, tmpl: &[Part], sink: &str) -> Option<String> {
    let holes = tmpl.iter().filter(|p| matches!(p, Part::Hole)).count();
    if holes == 0 {
        return None;
    }
    let lits: String = tmpl.iter().filter_map(|p| if let Part::Lit(s) = p { Some(s.as_str()) } else { None }).collect();
    let mut prefix = String::new();
    let mut rendered = String::new();
    let mut ok = false;
    for p in tmpl {
        match p {
            Part::Lit(s) => {
                prefix.push_str(s);
                rendered.push_str(s);
            }
            Part::Hole => {
                let payload = match rule {
                    "sql-injection" => {
                        let l = lits.to_ascii_lowercase();
                        if !["select", "insert", "update", "delete", "call", "where", "values"].iter().any(|k| l.contains(k)) {
                            return None;
                        }
                        ok = true;
                        if sql_quote_open(&prefix) { "' OR '1'='1' -- " } else { "1 OR 1=1 -- " }
                    }
                    "command-injection" => {
                        let l = lits.to_ascii_lowercase();
                        let shell = ["sh -c", "bash -c", "cmd /c", "cmd.exe /c", "/bin/sh", "powershell"].iter().any(|k| l.contains(k))
                            || sink.contains("os.system")
                            || sink.contains("os.popen")
                            || sink.ends_with("exec")
                            || sink.ends_with("execSync");
                        if !shell {
                            return None;
                        }
                        ok = true;
                        "; cat /etc/passwd"
                    }
                    "path-traversal" => {
                        if prefix.is_empty() || prefix.ends_with('/') || prefix.ends_with('\\') {
                            ok = true;
                        }
                        "../../../../etc/passwd"
                    }
                    "xss" => {
                        ok = true;
                        "<script>alert(document.cookie)</script>"
                    }
                    "ldap-injection" => {
                        if prefix.contains('(') {
                            ok = true;
                        }
                        "*)(uid=*))(|(uid=*"
                    }
                    "xpath-injection" => {
                        if sql_quote_open(&prefix) {
                            ok = true;
                        }
                        "' or '1'='1"
                    }
                    _ => return None,
                };
                rendered.push_str(payload);
            }
        }
    }
    if ok {
        Some(rendered.chars().take(400).collect())
    } else {
        None
    }
}

pub fn hit_to_finding(prog: &Program, h: &Hit) -> Option<Finding> {
    let r = rules::rule(h.rule);
    let f = &prog.files[h.file];
    let sink_step = Step { file: f.path.clone(), line: h.line, note: format!("reaches `{}`", h.sink) };
    // reported where the request value is handed to the helper that holds the sink (one per call site)
    let (at_file, at_line, at_col, at_end) = match h.via {
        Some((vf, vl)) if h.item.is_some() => (&prog.files[vf], vl, 1, vl),
        _ => (f, h.line, h.col, h.end_line),
    };
    let snippet = line_text(at_file.source.as_deref().unwrap_or(&at_file.text), at_line);
    let sink_at = if h.via.is_some() { format!("{}:{}", f.path, h.line) } else { format!("line {}", h.line) };
    let (confidence, message, attack, source, trace, srcexpr) = match &h.item {
        None => {
            let d = h.detail.clone().unwrap_or_default();
            (Confidence::Suspected, format!("{} {}", r.what, if d.is_empty() { String::new() } else { format!("Found {d}.") }), format!("{}. Impact: {}.", r.payload, r.impact), None, vec![], d)
        }
        Some(it) => {
            let Src::Real(o) = &it.src else { return None };
            let of = &prog.files[o.file];
            let src_step = Step { file: of.path.clone(), line: o.line, note: format!("{} enters here: `{}`", o.channel, trunc(&o.expr, 120)) };
            let mut trace = vec![src_step.clone()];
            for s in it.steps.iter() {
                trace.push(Step { file: prog.files[s.file].path.clone(), line: s.line, note: s.note.clone() });
            }
            trace.push(sink_step.clone());
            let rendered = if !it.approx && !o.weak { h.tmpl.as_deref().and_then(|t| verify(h.rule, t, &h.sink)) } else { None };
            let conf = if rendered.is_some() { Confidence::Verified } else { Confidence::Reachable };
            let opaque = match (&it.approx, &it.opaque) {
                (true, Some(x)) => format!(" The path passes through `{}`, which we assumed keeps the value attacker-controlled.", trunc(x, 80)),
                _ => String::new(),
            };
            let where_from = if of.path == at_file.path { format!("line {}", o.line) } else { format!("{}:{}", of.path, o.line) };
            let msg = if o.weak {
                format!("{} The value comes from `{}` ({}) and is used by `{}` at {}.", r.what, o.channel, where_from, trunc(&h.sink, 80), sink_at)
            } else {
                format!("{} {} ({}) reaches `{}` at {} with no sanitizer on the way.{}", r.what, capitalize(&o.channel), where_from, trunc(&h.sink, 80), sink_at, opaque)
            };
            let mut attack = if o.weak {
                format!("{}: {}.", capitalize(r.payload), r.impact)
            } else {
                format!("Send `{}` as {}: {}.", r.payload, o.channel, r.impact)
            };
            if let Some(x) = &rendered {
                attack.push_str(&format!(" The value that reaches the sink becomes: `{}`", x));
            }
            (conf, msg, attack, Some(src_step), trace, o.expr.clone())
        }
    };
    let mut fnd = Finding {
        id: fingerprint(&[h.rule, &at_file.path, &norm_ws(&h.sink), &norm_ws(&srcexpr), &snippet]),
        rule: r.id.to_string(),
        cwe: Some(r.cwe),
        kind: Kind::Code,
        title: r.title.to_string(),
        severity: r.severity,
        confidence,
        risk: 0,
        file: at_file.path.clone(),
        line: at_line,
        column: at_col,
        end_line: at_end,
        snippet,
        message,
        source,
        trace,
        attack,
        fix: r.fix.to_string(),
        dependency: None,
        ai: None,
        context: vec![],
    };
    let mut places: Vec<(usize, u32)> = vec![];
    if let (Some((vf, vl)), Some(_)) = (h.via, &h.item) {
        places.push((vf, vl));
    }
    if let Some(it) = &h.item {
        if let Src::Real(o) = &it.src {
            places.push((o.file, o.line));
        }
        for s in it.steps.iter() {
            places.push((s.file, s.line));
        }
    }
    places.push((h.file, h.line));
    fnd.context = taint::context_spans(prog, &places, 240);
    fnd.compute_risk();
    Some(fnd)
}

fn trunc(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        format!("{}…", s.chars().take(n).collect::<String>())
    }
}

fn norm_ws(s: &str) -> String {
    s.chars().filter(|c| !c.is_whitespace()).collect()
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
        None => String::new(),
    }
}

/// Run the taint + pattern checks over a parsed program.
pub fn scan_code(prog: &Program) -> (Vec<Finding>, usize) {
    // Pass 1: every flow from the request, and which model fields handlers store it in.
    let (summaries, again) = (taint::Summaries::default(), taint::Summaries::default());
    let first: Vec<(Vec<Finding>, usize, Vec<taint::StoredWrite>)> = (0..prog.files.len())
        .into_par_iter()
        .map_init(|| Analyzer::new(prog, &summaries), |a, fi| {
            a.analyze_file(fi);
            let fs: Vec<Finding> = way::settle(prog, std::mem::take(&mut a.hits)).iter().filter_map(|h| hit_to_finding(prog, h)).collect();
            (fs, std::mem::take(&mut a.functions_analyzed), std::mem::take(&mut a.writes))
        })
        .collect();
    let stored = taint::Stored::from_writes(first.iter().flat_map(|(_, _, w)| w.iter().cloned()));
    // Pass 2, only when something is stored: reads of those fields from looked-up rows are tainted too
    // (a webhook URL saved by one request and fetched by another).
    let results: Vec<(Vec<Finding>, usize)> = if stored.fields.is_empty() {
        first.into_iter().map(|(f, n, _)| (f, n)).collect()
    } else {
        (0..prog.files.len())
            .into_par_iter()
            .map_init(|| Analyzer::reading(prog, &again, &stored), |a, fi| {
                a.analyze_file(fi);
                let fs: Vec<Finding> = way::settle(prog, std::mem::take(&mut a.hits)).iter().filter_map(|h| hit_to_finding(prog, h)).collect();
                (fs, std::mem::take(&mut a.functions_analyzed))
            })
            .collect()
    };
    let mut out = Vec::new();
    let mut nf = 0;
    for (fs, n) in results {
        out.extend(fs);
        nf += n;
    }
    // Mass assignment needs the request's whole object, not one of its fields (a record built
    // from req.body.text is not one), and NestJS bodies are cut to the DTO's fields by a global
    // ValidationPipe({ whitelist: true }).
    let nest_whitelist = prog.files.iter().any(|f| f.text.contains("whitelist: true") || f.text.contains("whitelist:true"));
    out.retain(|f| {
        // (in Java the engine knows a field's type: text is not an object with fields)
        if f.rule != "mass-assignment" || f.file.ends_with(".java") {
            return true;
        }
        let note = f.source.as_ref().map(|s| s.note.as_str()).unwrap_or("");
        if note.contains("(@Body)") {
            return !nest_whitelist;
        }
        // input parsed as JSON on the way (a cookie, a route parameter, an uploaded file)
        if f.trace.iter().any(|s| s.note == taint::PARSED_OBJECT) {
            return true;
        }
        let expr = note.rsplit('`').nth(1).unwrap_or("");
        let expr = expr.trim_start_matches("await ").trim_end_matches("()");
        // req.body[key] with a key taken from the body itself (for (k in req.body) patch[k] = req.body[k])
        let dynamic = ["req.body[", "req.query[", "request.body[", "body["].iter().any(|p| expr.starts_with(p)) && !expr.contains("['") && !expr.contains("[\"");
        dynamic
            || note.contains("(@")
            || matches!(
                expr,
                "req.body" | "request.body" | "ctx.request.body" | "request.json" | "request.get_json" | "request.form" | "request.POST" | "request.data" | "request.values" | "body" | "req.query" | "request.args"
                    | "request.POST.dict" | "request.GET.dict" | "request.form.to_dict" | "request.args.to_dict"
                    | "req.json" | "request.formData" | "req.formData" | "c.req.json" | "c.req.formData"
            )
    });
    (dedupe(out), nf)
}

fn dedupe(mut v: Vec<Finding>) -> Vec<Finding> {
    v.sort_by(|a, b| b.confidence.cmp(&a.confidence).then(a.trace.len().cmp(&b.trace.len())));
    // one finding per rule per sink line: the fix is at that line whichever input reaches it, so the
    // most certain one with the shortest path speaks for the rest
    let mut seen = HashSet::new();
    v.retain(|f| seen.insert((f.rule.clone(), f.file.clone(), f.line)));
    // what is wrong here is the value itself (a predictable number, an error's text, a secret): one
    // finding for it, wherever it goes on to
    let mut values = HashSet::new();
    v.retain(|f| match &f.source {
        Some(s) if matches!(f.rule.as_str(), "weak-random" | "error-disclosure" | "sensitive-response") => values.insert((f.rule.clone(), s.file.clone(), s.line)),
        _ => true,
    });
    v
}

/// Settings written into the app's own code that open it up (debug, CORS, TLS, protection headers)
/// and template output written without escaping (exposure.rs).
pub fn scan_exposure(root: &Path, files: &[PathBuf], include_tests: bool) -> Vec<Finding> {
    let py_texts: Vec<String> = files
        .iter()
        .filter(|p| p.extension().map_or(false, |e| e == "py") && !rel(root, p).contains("site-packages/"))
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .collect();
    let csrf = exposure::Csrf::from_sources(py_texts.iter().map(|s| s.as_str()));
    files
        .par_iter()
        .flat_map_iter(|p| {
            let rp = rel(root, p);
            let mut out = Vec::new();
            let name = rp.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
            let py = name.ends_with(".py");
            let js = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"].iter().any(|e| name.ends_with(e)) && !name.ends_with(".min.js") && !name.ends_with(".d.ts");
            let conf = appconfig::is_app_config(&rp);
            let jvm = name.ends_with(".java") || name.ends_with(".kt");
            let tpl = [".html", ".htm", ".jinja", ".jinja2", ".j2", ".djhtml", ".ejs", ".hbs", ".handlebars", ".pug", ".njk", ".jade"].iter().any(|e| name.ends_with(e))
                && !rp.contains("node_modules/") && !rp.contains("/dist/") && !rp.contains("/build/") && !rp.contains("/coverage/") && !rp.contains("/public/") && !rp.contains("/vendor/") && !rp.contains("/docs/");
            // vendored and bundled code is not the app's own
            let vendored = ["/public/", "/static/", "vendor/", "/plugins/", "bower_components/", "node_modules/", "/assets/js/", "/dist/", "/build/"].iter().any(|d| format!("/{rp}").contains(d))
                || name.contains(".min.") || name.contains(".bundle.") || name.contains("-bundle.");
            if !(py || js || tpl || conf || jvm) || vendored || (!include_tests && is_test_path(&rp)) || is_seed_path(&rp) || name.contains("example") || name.contains("sample") {
                return out.into_iter();
            }
            let Ok(meta) = std::fs::metadata(p) else { return out.into_iter() };
            if meta.len() > 1_000_000 {
                return out.into_iter();
            }
            let Ok(text) = std::fs::read_to_string(p) else { return out.into_iter() };
            let mut hits = if conf { appconfig::scan(&rp, &text) } else if jvm { exposure::scan_java(&text) } else if tpl { exposure::scan_template(&text) } else { exposure::scan(&text, py) };
            if py {
                hits.extend(exposure::csrf(&text, csrf));
            }
            for h in hits {
                let r = rules::rule(h.rule);
                let line = text.lines().nth(h.line as usize - 1).unwrap_or("").trim().chars().take(200).collect::<String>();
                let mut fnd = Finding {
                    id: fingerprint(&[r.id, &rp, &line]),
                    rule: r.id.into(),
                    cwe: Some(r.cwe),
                    kind: Kind::Code,
                    title: r.title.into(),
                    severity: r.severity,
                    confidence: Confidence::Reachable,
                    risk: 0,
                    file: rp.clone(),
                    line: h.line,
                    column: h.column,
                    end_line: h.line,
                    snippet: line,
                    message: format!("{}: {}.", r.title, h.what),
                    source: None,
                    trace: vec![],
                    attack: r.payload.into(),
                    fix: r.fix.into(),
                    dependency: None,
                    ai: None,
                context: vec![],
                };
                fnd.compute_risk();
                out.push(fnd);
            }
            out.into_iter()
        })
        .collect()
}

pub fn scan_secrets(root: &Path, files: &[PathBuf], include_tests: bool) -> Vec<Finding> {
    let r = rules::rule("hardcoded-secret");
    files
        .par_iter()
        .flat_map_iter(|p| {
            let rp = rel(root, p);
            let mut out = Vec::new();
            let name = rp.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
            let skip = name.ends_with(".lock")
                || name == "package-lock.json"
                || name.ends_with(".min.js")
                || name.ends_with(".map")
                || name.ends_with(".svg")
                || name.ends_with(".example")
                || name.ends_with(".sample")
                || name.contains(".example.")
                || name.ends_with(".md")
                || [".png", ".jpg", ".gif", ".ico", ".pdf", ".zip", ".gz", ".jar", ".class", ".woff", ".woff2", ".ttf", ".exe", ".dll", ".so"].iter().any(|e| name.ends_with(e));
            if skip {
                return out.into_iter();
            }
            let test = is_test_path(&rp);
            if test && !include_tests {
                return out.into_iter();
            }
            let Ok(meta) = std::fs::metadata(p) else { return out.into_iter() };
            if meta.len() > 1_000_000 {
                return out.into_iter();
            }
            let Ok(text) = std::fs::read_to_string(p) else { return out.into_iter() };
            let seed = is_seed_path(&rp);
            let found = secrets::scan(&text)
                .into_iter()
                .chain(secrets::fallbacks(&text).into_iter().filter(|f| !secrets::scan(&text).iter().any(|s| s.line == f.line)))
                .filter(|s| !(seed && !s.known_format && s.kind == "credential"));
            // one secret is one thing to change, however often the file repeats it
            let mut values: HashSet<String> = HashSet::new();
            for s in found.filter(|s| s.kind == "private key" || values.insert(s.value.clone())) {
                let r = if s.kind.starts_with("key with") { rules::rule("hardcoded-key") } else { r };
                let line = text.lines().nth(s.line as usize - 1).unwrap_or("");
                let masked_line = mask_line(line);
                let confidence = if s.known_format { Confidence::Reachable } else { Confidence::Suspected };
                let mut fnd = Finding {
                    id: fingerprint(&[r.id, &rp, s.kind, &s.masked]),
                    rule: r.id.into(),
                    cwe: Some(if r.id == "hardcoded-key" && s.credential { 798 } else { r.cwe }),
                    kind: Kind::Secret,
                    title: if r.id == "hardcoded-key" { r.title.to_string() } else { format!("Hardcoded {}", s.kind) },
                    severity: if s.known_format { Severity::High } else { Severity::Medium },
                    confidence,
                    risk: 0,
                    file: rp.clone(),
                    line: s.line,
                    column: s.column,
                    end_line: s.line,
                    snippet: masked_line,
                    message: format!("A {} ({}) is committed in source code.", s.kind, s.masked),
                    source: None,
                    trace: vec![],
                    attack: "Anyone who can read the repository (or a leaked copy, image or build artifact) can use this credential.".into(),
                    fix: r.fix.into(),
                    dependency: None,
                    ai: None,
                context: vec![],
                };
                fnd.compute_risk();
                out.push(fnd);
            }
            out.into_iter()
        })
        .collect()
}

fn mask_line(l: &str) -> String {
    // never print secret material: replace long tokens with a mask
    let mut out = String::new();
    for tok in l.trim().split_inclusive(|c: char| c == '"' || c == '\'' || c.is_whitespace() || c == '=' || c == ':' || c == '@') {
        let core = tok.trim_end_matches(|c: char| c == '"' || c == '\'' || c.is_whitespace() || c == '=' || c == ':' || c == '@');
        if core.len() >= 8 && secrets::entropy(core) > 3.0 && !core.contains('(') {
            out.push_str(&secrets::mask(core));
            out.push_str(&tok[core.len()..]);
        } else {
            out.push_str(tok);
        }
    }
    out.chars().take(200).collect()
}

/// Findings about the packages themselves: licences against the policy and
/// names that look like a typo of a popular package. No network needed.
pub fn supply_findings(deps: &[deps::Dep], lic: &[Option<String>], policy: &supply::LicensePolicy) -> Vec<Finding> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (d, l) in deps.iter().zip(lic) {
        if !seen.insert((d.ecosystem.clone(), d.name.clone(), d.version.clone())) {
            continue;
        }
        let mut push = |rule: &str, sev: Option<Severity>, conf: Confidence, title: String, message: String, attack: String, fix: String, advisory: String| {
            let r = rules::rule(rule);
            let mut f = Finding {
                id: fingerprint(&[rule, &d.ecosystem, &d.name, &d.version, &advisory]),
                rule: r.id.into(),
                cwe: Some(r.cwe),
                kind: Kind::Dependency,
                title,
                severity: sev.unwrap_or(r.severity),
                confidence: conf,
                risk: 0,
                file: d.manifest.clone(),
                line: 1,
                column: 1,
                end_line: 1,
                snippet: format!("{} {}", d.name, d.version),
                message,
                source: None,
                trace: vec![],
                attack,
                fix,
                dependency: Some(DependencyInfo {
                    ecosystem: d.ecosystem.clone(), package: d.name.clone(), version: d.version.clone(), advisory, aliases: vec![], fixed_in: None,
                    manifest: d.manifest.clone(), imported_by: vec![], dev_only: d.dev, license: l.clone(), vulnerable_functions: vec![], call_sites: vec![], declared_in: d.declared_in.clone(),
                }),
                ai: None,
            context: vec![],
            };
            f.compute_risk();
            out.push(f);
        };
        if let Some(target) = supply::typosquat(&d.ecosystem, &d.name) {
            push("typosquat-suspect", None, Confidence::Suspected, format!("{} looks like a typo of {}", d.name, target),
                format!("The {} package {} is one typo (or a lure suffix) away from the popular package {}. Look-alike names are a common way to ship malware.", d.ecosystem, d.name, target),
                format!("Someone who meant {target} installs {} instead, and its install script or code runs on your machines.", d.name),
                format!("If you meant {target}, replace {} with {target}. If {} is intended, disable typosquat-suspect for it.", d.name, d.name), format!("typosquat:{target}"));
        }
        if (d.dev && !policy.include_dev) || policy.is_empty() {
            continue;
        }
        let Some(expr) = l else { continue };
        match supply::judge(expr, policy) {
            Some(supply::Verdict::Deny(id)) => push("license-denied", None, Confidence::Verified, format!("{}@{} is licensed {} (denied by your policy)", d.name, d.version, expr),
                format!("{} {} is licensed {}; {} is on the deny list in .wrkr.yml.", d.name, d.version, expr, id),
                "Shipping it may oblige you to publish your source or break the licence terms.".into(),
                format!("Replace {} or get it under another licence; or change the licence policy if legal agrees.", d.name), format!("license:{expr}")),
            Some(supply::Verdict::Warn(id)) => push("license-warn", None, Confidence::Verified, format!("{}@{} is licensed {} (review)", d.name, d.version, expr),
                format!("{} {} is licensed {}; {} is on the warn list in .wrkr.yml.", d.name, d.version, expr, id),
                "The licence has conditions to check for how you use and ship it.".into(),
                format!("Check what {} requires for how you use {}.", id, d.name), format!("license:{expr}")),
            None => {}
        }
    }
    out
}

fn license_note(lic: &[Option<String>]) -> String {
    let mut count: HashMap<&str, usize> = HashMap::new();
    for l in lic.iter().flatten() {
        *count.entry(l.as_str()).or_default() += 1;
    }
    let mut v: Vec<(&str, usize)> = count.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    let known = lic.iter().filter(|l| l.is_some()).count();
    let top = v.iter().take(6).map(|(l, n)| format!("{l} {n}")).collect::<Vec<_>>().join(", ");
    format!("licences: {known} of {} dependencies known{}", lic.len(), if top.is_empty() { String::new() } else { format!(" ({top})") })
}

/// `files` is the whole repository, also when only some files are asked for (`only_files`): a
/// manifest is judged by its lock file, whoever of the two was picked.
pub fn scan_deps(root: &Path, files: &[PathBuf], prog: &Program, opts: &Options, notes: &mut Vec<String>, unchecked: &mut Vec<Unchecked>) -> (Vec<Finding>, Vec<Finding>, usize) {
    let mut found = deps::collect(root, files);
    if !opts.only_files.is_empty() {
        let picked = |f: &String| opts.only_files.contains(f);
        found.deps.retain(|d| picked(&d.manifest) || d.declared_in.iter().any(picked) || found.covers.get(&d.manifest).is_some_and(|c| c.iter().any(picked)));
        found.unchecked.retain(|u| picked(&u.file) || found.covers.get(&u.file).is_some_and(|c| c.iter().any(picked)));
    }
    unchecked.extend(found.unchecked);
    let deps = found.deps;
    if deps.is_empty() {
        return (vec![], vec![], 0);
    }
    let lic = supply::licenses(root, files, &deps, opts.offline);
    notes.push(license_note(&lic));
    let mut main = supply_findings(&deps, &lic, &opts.license_policy);
    if opts.offline {
        notes.push("vulnerable and malicious dependency check skipped (--offline)".into());
        return (main, vec![], deps.len());
    }
    let advs = match deps::query_osv(&deps) {
        Ok(a) => a,
        Err(e) => {
            // every file whose packages were to be looked up
            let asked: std::collections::BTreeSet<(&str, &str)> = deps.iter().map(|d| (d.manifest.as_str(), d.ecosystem.as_str())).collect();
            let why = format!("nothing in it was checked, because OSV.dev did not answer ({e})");
            unchecked.extend(asked.into_iter().map(|(file, ecosystem)| Unchecked { file: file.into(), ecosystem: ecosystem.into(), reason: why.clone(), packages: vec![] }));
            return (main, vec![], deps.len());
        }
    };
    let sources: Vec<(String, String)> = prog.files.iter().map(|f| (f.path.clone(), f.text.clone())).collect();
    let r = rules::rule("vulnerable-dependency");
    let mut low = Vec::new();
    let mut graph: Option<reach::Graph> = None;
    let mut import_cache: HashMap<(String, String), Vec<String>> = HashMap::new();
    let mut imported = |eco: &str, name: &str| -> Vec<String> {
        import_cache.entry((eco.to_string(), name.to_string())).or_insert_with(|| deps::imported_by(eco, &[name.to_string()], &sources)).clone()
    };
    for (di, (d, list)) in deps.iter().zip(advs).enumerate() {
        for a in list {
            if a.malicious {
                let m = rules::rule("malicious-package");
                let mut fnd = Finding {
                    id: fingerprint(&["malicious-package", &d.ecosystem, &d.name, &d.version, &a.id]),
                    rule: m.id.into(),
                    cwe: Some(m.cwe),
                    kind: Kind::Dependency,
                    title: format!("{}@{} is a known malicious package ({})", d.name, d.version, a.id),
                    severity: Severity::Critical,
                    confidence: Confidence::Verified,
                    risk: 0,
                    file: d.manifest.clone(),
                    line: 1,
                    column: 1,
                    end_line: 1,
                    snippet: format!("{} {}", d.name, d.version),
                    message: format!("{} {} is listed as malware: {}{}", d.name, d.version, if a.summary.is_empty() { a.id.clone() } else { a.summary.clone() }, if d.dev { " (dev-only, but it still ran on every machine that installed it)" } else { "" }),
                    source: None,
                    trace: vec![],
                    attack: format!("Installing the package runs it. See https://osv.dev/vulnerability/{}", a.id),
                    fix: m.fix.into(),
                    dependency: Some(DependencyInfo {
                        ecosystem: d.ecosystem.clone(), package: d.name.clone(), version: d.version.clone(), advisory: a.id.clone(), aliases: a.aliases.clone(), fixed_in: None,
                        manifest: d.manifest.clone(), imported_by: vec![], dev_only: d.dev, license: lic[di].clone(), vulnerable_functions: vec![], call_sites: vec![], declared_in: d.declared_in.clone(),
                    }),
                    ai: None,
                context: vec![],
                };
                fnd.compute_risk();
                main.push(fnd);
                continue;
            }
            let known_eco = d.ecosystem == "npm" || d.ecosystem == "PyPI";
            let mut users: Vec<String> = if known_eco { d.modules().iter().flat_map(|m| imported(&d.ecosystem, m)).collect() } else { vec![] };
            users.sort();
            users.dedup();
            let parents_used: Vec<String> = d.parents.iter().filter(|p| known_eco && deps::import_names(&d.ecosystem, p).iter().any(|m| !imported(&d.ecosystem, m).is_empty())).cloned().collect();
            let (conf, reach_note, unreachable) = if d.dev {
                (Confidence::Suspected, "dev-only dependency: not shipped to production".to_string(), true)
            } else if !known_eco {
                (Confidence::Suspected, "reachability not determined for this ecosystem".to_string(), false)
            } else if !users.is_empty() {
                (Confidence::Reachable, format!("imported by {}", users.iter().take(3).cloned().collect::<Vec<_>>().join(", ")), false)
            } else if !parents_used.is_empty() {
                (Confidence::Suspected, format!("pulled in by {} which your code imports", parents_used.iter().take(3).cloned().collect::<Vec<_>>().join(", ")), false)
            } else if d.direct || !d.parents.is_empty() {
                (Confidence::Suspected, "never imported by your code (directly or through a dependency you import)".to_string(), true)
            } else {
                (Confidence::Suspected, "transitive dependency; could not tell which of your imports pulls it in".to_string(), false)
            };
            // function level: is the vulnerable function used from code that can run? (call graph)
            let mut calls: Vec<String> = vec![];
            let (conf, reach_note, unreachable) = if users.is_empty() || a.symbols.is_empty() || d.dev {
                (conf, reach_note, unreachable)
            } else {
                let g = graph.get_or_insert_with(|| reach::Graph::build(prog));
                let importers = users.iter().take(3).cloned().collect::<Vec<_>>().join(", ");
                match reach::verdict(prog, g, &d.ecosystem, &d.name, &d.modules(), &a.symbols) {
                    reach::Verdict::Used(sites) => {
                        calls = sites.clone();
                        (Confidence::Reachable, format!("your code uses the vulnerable {} at {}", a.symbols.join(", "), sites.iter().take(3).cloned().collect::<Vec<_>>().join(", ")), false)
                    }
                    reach::Verdict::NotUsed(_) if a.symbols.iter().any(|s| reach::public_in_source(root, &d.ecosystem, &d.name, s.rsplit(['.', ':']).next().unwrap_or(s)) == Some(false)) => {
                        (Confidence::Suspected, format!("imported by {importers}; the advisory names {}, an internal function of {} that its public functions may call, so reachability is not determined", a.symbols.join(", "), d.name), false)
                    }
                    reach::Verdict::NotUsed(dead) if a.symbols_structured => {
                        let tail = if dead.is_empty() { String::new() } else { format!("; it appears only in code nothing runs: {}", dead.iter().take(3).cloned().collect::<Vec<_>>().join(", ")) };
                        (Confidence::Suspected, format!("imported by {importers}, but no code that runs uses the vulnerable {}{tail}", a.symbols.join(", ")), true)
                    }
                    reach::Verdict::NotUsed(_) => (Confidence::Suspected, format!("imported by {importers}; the advisory names {}, which your code does not appear to use", a.symbols.join(", ")), false),
                    reach::Verdict::Unknown(why) => (Confidence::Suspected, format!("imported by {importers}; whether the vulnerable {} is used is not determined ({why})", a.symbols.join(", ")), false),
                }
            };
            let sev = Severity::parse(&a.severity.replace("moderate", "medium")).unwrap_or(Severity::Medium);
            let fix = match &a.fixed {
                Some(v) => format!("Upgrade {} to {} or later{}.", d.name, v, if d.direct { "" } else { " (update the dependency that pulls it in, or add an override/resolution)" }),
                None => format!("No fixed version is published for {}; remove it or replace it with a maintained alternative.", d.name),
            };
            let mut fnd = Finding {
                id: fingerprint(&["vulnerable-dependency", &d.ecosystem, &d.name, &d.version, &a.id]),
                rule: r.id.into(),
                cwe: None,
                kind: Kind::Dependency,
                title: format!("{}@{}: {}", d.name, d.version, a.id),
                severity: sev,
                confidence: conf,
                risk: 0,
                file: d.manifest.clone(),
                line: 1,
                column: 1,
                end_line: 1,
                snippet: format!("{} {}", d.name, d.version),
                message: format!("{} {} has a published vulnerability: {} ({}).", d.name, d.version, if a.summary.is_empty() { a.id.clone() } else { a.summary.clone() }, reach_note),
                source: None,
                trace: vec![],
                attack: format!("See https://osv.dev/vulnerability/{}", a.id),
                fix,
                dependency: Some(DependencyInfo {
                    ecosystem: d.ecosystem.clone(),
                    package: d.name.clone(),
                    version: d.version.clone(),
                    advisory: a.id.clone(),
                    aliases: a.aliases.clone(),
                    fixed_in: a.fixed.clone(),
                    manifest: d.manifest.clone(),
                    imported_by: users.clone(),
                    dev_only: d.dev,
                    license: lic[di].clone(),
                    vulnerable_functions: a.symbols.clone(),
                    call_sites: calls.clone(),
                    declared_in: d.declared_in.clone(),
                }),
                ai: None,
            context: vec![],
            };
            fnd.compute_risk();
            if unreachable {
                fnd.risk /= 4;
                low.push(fnd);
            } else {
                main.push(fnd);
            }
        }
    }
    let main = one_each(main);
    let shown: HashSet<&str> = main.iter().map(|f| f.id.as_str()).collect();
    low.retain(|f| !shown.contains(f.id.as_str()));
    let low = one_each(low);
    (main, low, deps.len())
}

/// The same package version in several dependency files is one problem: one finding, which names them all.
fn one_each(list: Vec<Finding>) -> Vec<Finding> {
    let mut out: Vec<Finding> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for f in list {
        let Some(&i) = at.get(&f.id) else {
            at.insert(f.id.clone(), out.len());
            out.push(f);
            continue;
        };
        // keep the surer one
        let other = if f.risk > out[i].risk { std::mem::replace(&mut out[i], f) } else { f };
        let (file, declared) = (other.file, other.dependency.map(|d| d.declared_in).unwrap_or_default());
        let keep = &mut out[i];
        if let Some(d) = &mut keep.dependency {
            for m in std::iter::once(file).chain(declared) {
                if m != keep.file && !d.declared_in.contains(&m) {
                    d.declared_in.push(m);
                }
            }
        }
    }
    for f in &mut out {
        if let Some(d) = f.dependency.as_ref().filter(|d| !d.declared_in.is_empty()) {
            let more = if d.declared_in.len() > 5 { format!(" and {} more", d.declared_in.len() - 5) } else { String::new() };
            f.message.push_str(&format!(" Also used by {}{more}.", d.declared_in.iter().take(5).cloned().collect::<Vec<_>>().join(", ")));
        }
    }
    out
}

/// Full scan per options.
pub fn scan(opts: &Options) -> anyhow::Result<Report> {
    let t0 = Instant::now();
    let root = opts.root.canonicalize().unwrap_or(opts.root.clone());
    let mut files = list_files(&root);
    files.retain(|p| {
        let r = rel(&root, p);
        !opts.ignore.iter().any(|i| r.starts_with(i.trim_start_matches("./")) || glob_match(i, &r))
    });
    let all_files = files.clone();
    if !opts.only_files.is_empty() {
        let set: HashSet<&str> = opts.only_files.iter().map(|s| s.as_str()).collect();
        files.retain(|p| set.contains(rel(&root, p).as_str()));
    }
    let mut notes: Vec<String> = new_files(&root).into_iter().collect();
    let prog = build_program(&root, &files, opts);
    if prog.skipped_large > 0 {
        notes.push(format!("{} generated or very large source files were not analyzed (generated code, or over {} KB)", prog.skipped_large, MAX_SOURCE_BYTES / 1000));
    }
    let mut findings = Vec::new();
    let mut nfun = 0;
    let mut npattern = 0;
    if opts.code {
        let (f, n) = scan_code(&prog);
        findings.extend(f);
        nfun = n;
        let (f, n) = patterns::scan(&root, &files, opts.include_tests);
        findings.extend(f);
        npattern = n;
    }
    if opts.secrets {
        findings.extend(scan_secrets(&root, &files, opts.include_tests));
    }
    if opts.code {
        findings.extend(scan_exposure(&root, &files, opts.include_tests));
    }
    let mut unreachable = Vec::new();
    let mut ndeps = 0;
    let mut unchecked = Vec::new();
    if opts.deps {
        let (m, l, n) = scan_deps(&root, &all_files, &prog, opts, &mut notes, &mut unchecked);
        findings.extend(m);
        unreachable.extend(l);
        ndeps = n;
    }
    // two readers of the same line saying the same thing (a password constant, and where it is hashed)
    let mut said: HashSet<(String, String, u32)> = HashSet::new();
    findings.retain(|f| f.kind == Kind::Dependency || said.insert((f.rule.clone(), f.file.clone(), f.line)));
    // a file read that expands a document's own entity is XXE, not path traversal: one finding, the right one
    let xxe: std::collections::HashSet<(String, u32)> = findings.iter().filter(|f| f.rule == "xxe").map(|f| (f.file.clone(), f.line)).collect();
    findings.retain(|f| !(f.rule == "path-traversal" && xxe.contains(&(f.file.clone(), f.line))));
    findings.retain(|f| !opts.disable_rules.contains(&f.rule) && f.severity >= opts.min_severity);
    let mut mode = "repo".to_string();
    if let Some(text) = &opts.diff_text {
        let changed = diff::parse(text);
        unchecked.retain(|u| changed.contains_key(&u.file));
        findings = diff::filter(findings, &changed);
        unreachable = diff::filter(unreachable, &changed);
        mode = format!("diff:{}", opts.diff_label.as_deref().unwrap_or("stdin"));
    } else if let Some(base) = &opts.diff_base {
        let changed = diff::changed_lines(&root, base)?;
        unchecked.retain(|u| changed.contains_key(&u.file));
        findings = diff::filter(findings, &changed);
        unreachable = diff::filter(unreachable, &changed);
        mode = format!("diff:{base}");
    }
    if let Some(b) = &opts.baseline {
        let known: HashSet<String> = std::fs::read_to_string(b)
            .ok()
            .and_then(|t| v1::parse(&t).ok())
            .map(|r| r.findings.into_iter().chain(r.unreachable).chain(r.hardening).map(|f| f.id).collect())
            .unwrap_or_default();
        findings.retain(|f| !known.contains(&f.id));
        unreachable.retain(|f| !known.contains(&f.id));
    }
    findings.sort_by(|a, b| b.risk.cmp(&a.risk).then(a.file.cmp(&b.file)).then(a.line.cmp(&b.line)));
    let reviewed = |q: &Finding, ch: &diff::Changed| q.context.iter().any(|s| diff::touches(ch, &s.file, s.start, s.end));
    let mut questions: Vec<Finding> = vec![];
    if opts.code && !["idor", "missing-authorization"].iter().all(|r| opts.disable_rules.iter().any(|d| d == r)) {
        questions = access::questions(&prog);
        if let Some(text) = &opts.diff_text {
            let ch = diff::parse(text);
            questions.retain(|q| reviewed(q, &ch));
        } else if let Some(base) = &opts.diff_base {
            let ch = diff::changed_lines(&root, base)?;
            questions.retain(|q| reviewed(q, &ch));
        }
        questions.sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
    }
    let (hardening, findings): (Vec<Finding>, Vec<Finding>) = findings.into_iter().partition(|f| rules::hardening(&f.rule));
    unreachable.sort_by(|a, b| b.severity.cmp(&a.severity).then(a.file.cmp(&b.file)));
    Ok(Report {
        schema: SCHEMA.into(),
        tool: "wrkr-security".into(),
        version: VERSION.into(),
        root: root.to_string_lossy().to_string(),
        mode,
        findings,
        unreachable,
        hardening,
        questions,
        dismissed: vec![],
        unchecked,
        stats: Stats { files_scanned: prog.files.len() + npattern, functions_analyzed: nfun, dependencies_checked: ndeps, elapsed_ms: t0.elapsed().as_millis() as u64 },
        cost: Cost { usd: 0.0, model_calls: 0, input_tokens: 0, output_tokens: 0 },
        notes,
        target: None,
    })
}

pub fn glob_match(pat: &str, s: &str) -> bool {
    // minimal glob: '*' within a segment, '**' across segments
    let re = regex::escape(pat).replace(r"\*\*", ".*").replace(r"\*", "[^/]*").replace(r"\?", ".");
    regex::Regex::new(&format!("^{re}$")).map(|r| r.is_match(s)).unwrap_or(false)
}
