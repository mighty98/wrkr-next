//! Every lock file and manifest the README names, on small projects (tests/fixtures/locks): the
//! exact versions read, the advisory found, and what is said not to be checked. Offline: the
//! answers of OSV.dev are recorded next to the projects.

use std::collections::BTreeSet;
use std::path::PathBuf;
use wrkr_security::model::{Finding, Report, Unchecked};
use wrkr_security::{scan, Options};

fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/locks")
}

fn options(root: PathBuf) -> Options {
    // SAFETY: every test of this binary sets the same values.
    unsafe {
        std::env::set_var("WRKR_OSV_DIR", fixtures().join("osv"));
        std::env::set_var("WRKR_DEPSDEV_DIR", fixtures().join("none"));
    }
    let mut o = Options::new(root);
    o.code = false;
    o.secrets = false;
    o
}

fn run(project: &str) -> Report {
    scan(&options(fixtures().join(project))).expect("scan")
}

/// name@version, "!" when development-only, sorted.
fn read(project: &str) -> Vec<String> {
    let root = fixtures().join(project);
    let files = wrkr_security::list_files(&root);
    let mut v: Vec<String> = wrkr_security::deps::collect(&root, &files).deps.iter().map(|d| format!("{}@{}{}", d.name, d.version, if d.dev { "!" } else { "" })).collect();
    v.sort();
    v
}

fn vulnerable(r: &Report) -> BTreeSet<String> {
    let id = |f: &Finding| f.dependency.as_ref().filter(|_| f.rule == "vulnerable-dependency").map(|d| format!("{}@{}", d.package, d.version));
    r.findings.iter().chain(&r.unreachable).filter_map(id).collect()
}

fn gap<'a>(r: &'a Report, why: &str) -> &'a Unchecked {
    r.unchecked.iter().find(|u| u.reason.contains(why)).unwrap_or_else(|| panic!("no {why:?} in {:#?}", r.unchecked))
}

/// (project, every package read, the ones with an advisory)
type Case = (&'static str, &'static [&'static str], &'static [&'static str]);

const JS: &[&str] = &["@babel/code-frame@7.12.13", "minimist@1.2.5", "minimist@1.2.8!", "mkdirp@0.5.6!", "path-parse@1.0.6", "react-dom@17.0.2", "react@17.0.2"];
const LOG4J: &str = "org.apache.logging.log4j:log4j-core@2.14.1";

const CASES: &[Case] = &[
    ("npm-v1", &["minimist@1.2.5", "minimist@1.2.8", "mkdirp@0.5.1", "ms@2.1.3", "rimraf@3.0.2!"], &["minimist@1.2.5"]),
    ("npm-v3", &["minimist@1.2.5", "ms@2.1.3"], &["minimist@1.2.5"]),
    ("yarn-v1", &["@babel/code-frame@7.12.13", "minimist@1.2.5", "minimist@1.2.8!", "mkdirp@0.5.6!", "ms@2.1.3", "path-parse@1.0.6"], &["minimist@1.2.5", "path-parse@1.0.6"]),
    ("yarn-berry", &["minimist@1.2.5", "minimist@1.2.8!", "mkdirp@0.5.6!", "ms@2.1.3", "path-parse@1.0.6"], &["minimist@1.2.5", "path-parse@1.0.6"]),
    ("pnpm-5", JS, &["minimist@1.2.5", "path-parse@1.0.6"]),
    ("pnpm-6", JS, &["minimist@1.2.5", "path-parse@1.0.6"]),
    ("pnpm-9", &["@babel/code-frame@7.12.13", "minimist@1.2.5", "minimist@1.2.8!", "mkdirp@0.5.6!", "path-parse@1.0.6", "pnpm@11.0.0!", "react-dom@17.0.2", "react@17.0.2"], &["minimist@1.2.5", "path-parse@1.0.6", "pnpm@11.0.0"]),
    ("bun", &["@babel/code-frame@7.12.13", "minimist@1.2.5", "minimist@1.2.8!", "mkdirp@0.5.6!", "path-parse@1.0.6"], &["minimist@1.2.5", "path-parse@1.0.6"]),
    ("pip", &["Jinja2@2.11.2", "markupsafe@2.0.1", "requests@2.32.4", "six@1.16.0"], &["Jinja2@2.11.2", "requests@2.32.4"]),
    ("poetry", &["jinja2@2.11.2", "markupsafe@2.0.1", "six@1.16.0!"], &["jinja2@2.11.2"]),
    ("uv", &["jinja2@2.11.2", "markupsafe@2.0.1", "six@1.16.0!"], &["jinja2@2.11.2"]),
    ("pipenv", &["jinja2@2.11.2", "markupsafe@2.0.1", "six@1.16.0!"], &["jinja2@2.11.2"]),
    ("maven", &["com.google.code.gson:gson@2.11.0", "commons-io:commons-io@2.6", "junit:junit@4.13.2!", LOG4J], &["commons-io:commons-io@2.6", LOG4J]),
    ("maven-outside", &[LOG4J], &[LOG4J]),
    ("gradle", &["com.google.code.gson:gson@2.11.0", "junit:junit@4.13.2!", LOG4J], &[LOG4J]),
    ("gradle-kts", &["com.google.code.gson:gson@2.11.0", "commons-io:commons-io@2.6", "junit:junit@4.13.2!", LOG4J, "org.postgresql:postgresql@42.7.7"], &["commons-io:commons-io@2.6", LOG4J, "org.postgresql:postgresql@42.7.7"]),
    ("go", &["github.com/dgrijalva/jwt-go@3.2.0+incompatible", "github.com/pkg/errors@0.9.1", "golang.org/x/net@0.38.0", "golang.org/x/text@0.3.7"], &["github.com/dgrijalva/jwt-go@3.2.0+incompatible", "golang.org/x/net@0.38.0", "golang.org/x/text@0.3.7"]),
    ("cargo", &["itoa@1.0.11", "smallvec@1.6.0"], &["smallvec@1.6.0"]),
    ("nuget-lock", &["Newtonsoft.Json@12.0.3", "Serilog@3.1.1"], &["Newtonsoft.Json@12.0.3"]),
    ("nuget", &["Newtonsoft.Json@12.0.3", "Serilog@3.1.1", "jQuery@3.3.1"], &["Newtonsoft.Json@12.0.3", "jQuery@3.3.1"]),
    ("composer", &["guzzlehttp/psr7@1.7.0", "psr/http-message@1.0.1", "psr/log@1.1.4!"], &["guzzlehttp/psr7@1.7.0"]),
    ("bundler", &["nokogiri@1.18.9", "racc@1.8.1", "rack@2.2.2", "rspec-support@3.13.2"], &["nokogiri@1.18.9", "rack@2.2.2"]),
];

#[test]
fn every_format_gives_its_exact_versions_and_the_known_advisories() {
    for (project, packages, bad) in CASES {
        assert_eq!(read(project), *packages, "{project}: packages read");
        assert_eq!(vulnerable(&run(project)), bad.iter().map(|s| s.to_string()).collect(), "{project}: advisories");
    }
}

#[test]
fn a_package_from_git_is_said_not_to_be_checked() {
    for project in ["npm-v3", "yarn-v1", "yarn-berry", "pnpm-5", "pnpm-6", "pnpm-9", "bun", "poetry", "uv", "pipenv", "cargo", "bundler"] {
        assert_eq!(gap(&run(project), "installed from git").packages, ["forked"], "{project}");
    }
    assert_eq!(gap(&run("composer"), "a repository or a branch").packages, ["acme/forked"]);
}

#[test]
fn an_alias_is_looked_up_by_its_real_name_and_reached_by_the_name_you_import() {
    for project in ["npm-v3", "yarn-v1", "yarn-berry", "pnpm-5", "pnpm-6", "pnpm-9", "bun"] {
        let r = run(project);
        let f = r.findings.iter().find(|f| f.dependency.as_ref().is_some_and(|d| d.package == "minimist")).unwrap_or_else(|| panic!("{project}: {:#?}", r.unreachable));
        assert_eq!(f.dependency.as_ref().unwrap().imported_by, ["server.js"], "{project}");
    }
}

#[test]
fn maven_versions_come_from_the_repository_or_are_said_to_be_unknown() {
    let r = run("maven");
    let log4j = r.findings.iter().find_map(|f| f.dependency.as_ref().filter(|d| d.package.ends_with("log4j-core"))).unwrap();
    assert_eq!((log4j.manifest.as_str(), &log4j.declared_in[..]), ("pom.xml", &["api/pom.xml".to_string()][..]), "the parent sets the version, the child uses it");
    assert_eq!(gap(&r, "is a range").packages, ["org.example:ranged"]);
    let r = run("maven-outside");
    assert_eq!(gap(&r, "set outside this repository, by org.springframework.boot:spring-boot-starter-parent:2.5.0").packages, ["org.springframework.boot:spring-boot-starter-web"]);
    assert_eq!(gap(&r, "${snakeyaml.version}").packages, ["org.yaml:snakeyaml"]);
    assert!(gap(&r, "not the packages they pull in").packages.is_empty());
}

#[test]
fn no_lock_file_or_an_unreadable_one_is_never_silent() {
    let r = run("no-lock");
    assert_eq!(vulnerable(&r), ["minimist@1.2.5".to_string()].into(), "exact versions are still checked");
    let open: Vec<(&str, &[String])> = r.unchecked.iter().filter(|u| u.reason.contains("versions in use are not known")).map(|u| (u.file.as_str(), &u.packages[..])).collect();
    assert_eq!(open, [("package.json", &["ms".to_string()][..]), ("svc/Cargo.toml", &["smallvec".to_string()][..])]);
    assert_eq!(gap(&r, "Dart").file, "svc/pubspec.yaml");
    let r = run("broken");
    assert_eq!(gap(&r, "cannot be read: not valid YAML").file, "pnpm-lock.yaml");
    assert_eq!(gap(&r, "bun's binary format").file, "bun/bun.lockb");
    assert!(r.unchecked.iter().filter(|u| u.packages == ["ms"]).count() == 2, "{:#?}", r.unchecked);
    // and people see it in every output
    for out in [wrkr_security::report::text(&r, false), wrkr_security::report::markdown(&r), wrkr_security::report::sarif(&r).to_string()] {
        assert!(out.contains("not checked for known vulnerabilities") && out.contains("pnpm-lock.yaml"), "{out}");
    }
    let v1 = wrkr_security::v1::report(&r, "2026-12-23T00:00:00Z");
    assert_eq!(v1["details"]["unchecked"].as_array().unwrap().len(), r.unchecked.len());
    assert_eq!(wrkr_security::v1::from_value(v1).unwrap().unchecked, r.unchecked);
}

#[test]
fn a_lock_file_out_of_date_and_other_shapes_of_it() {
    let dir = tempfile::tempdir().unwrap();
    let write = |p: &str, t: &str| {
        let p = dir.path().join(p);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, t).unwrap();
    };
    write("package.json", r#"{"dependencies":{"minimist":"^1.2.0","added":"^1.0.0"}}"#);
    write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      minimist: {specifier: ^1.2.0, version: 1.2.5}\npackages:\n  minimist@1.2.5: {resolution: {integrity: x}}\nsnapshots:\n  minimist@1.2.5: {}\n");
    write("old/package.json", r#"{"dependencies":{"ms":"^2.0.0"}}"#);
    write("old/pnpm-lock.yaml", "lockfileVersion: 4\npackages: {}\n");
    write("go/go.mod", "module x\ngo 1.16\nrequire github.com/pkg/errors v0.9.1\n");
    let r = scan(&options(dir.path().to_path_buf())).unwrap();
    assert_eq!(vulnerable(&r), ["minimist@1.2.5".to_string()].into());
    assert_eq!(gap(&r, "not in pnpm-lock.yaml, which is out of date").packages, ["added"]);
    assert_eq!(gap(&r, "lockfileVersion 4 is not known").file, "old/pnpm-lock.yaml");
    assert_eq!(gap(&r, "before Go 1.17").file, "go/go.mod");

    // only the manifest picked: its lock file still answers for it
    let mut o = options(dir.path().to_path_buf());
    o.only_files = vec!["package.json".into()];
    let r = scan(&o).unwrap();
    assert_eq!(vulnerable(&r), ["minimist@1.2.5".to_string()].into());
    assert!(r.unchecked.iter().all(|u| u.file == "package.json"), "{:#?}", r.unchecked);
}

#[test]
fn the_rarer_files_are_read_too() {
    let dir = tempfile::tempdir().unwrap();
    let files: &[(&str, &str, &[&str])] = &[
        ("shrink/npm-shrinkwrap.json", r#"{"lockfileVersion":2,"packages":{"":{"dependencies":{"a":"1"}},"node_modules/a":{"version":"1.0.0"}}}"#, &["a@1.0.0"]),
        ("pdm/pdm.lock", "[metadata]\nlock_version = \"4.5.0\"\n[[package]]\nname = \"a\"\nversion = \"1.0\"\ngroups = [\"default\"]\n[[package]]\nname = \"t\"\nversion = \"2.0\"\ngroups = [\"test\"]\n[[package]]\nname = \"g\"\nversion = \"1\"\ngit = \"https://h/g.git\"\n", &["a@1.0", "t@2.0!"]),
        ("pylock/pylock.toml", "lock-version = \"1.0\"\n[[packages]]\nname = \"a\"\nversion = \"1.0\"\n[[packages]]\nname = \"own\"\n[packages.directory]\npath = \".\"\n", &["a@1.0"]),
        ("pyproject/pyproject.toml", "[project]\ndependencies = [\"a[x]==1.0; python_version > '3'\", \"b>=2\"]\n[tool.poetry.group.dev.dependencies]\nc = \"3.0\"\n", &["a@1.0", "c@3.0!"]),
        ("pipfile/Pipfile", "[packages]\na = \"==1.0\"\nb = \"*\"\n[dev-packages]\nc = \"==3.0\"\n", &["a@1.0", "c@3.0!"]),
        ("gems/gems.locked", "GEM\n  remote: https://rubygems.org/\n  specs:\n    a (1.0.0-java)\n\nDEPENDENCIES\n  a\n", &["a@1.0.0"]),
        ("gemfile/Gemfile", "gem 'a', '1.0.0'\ngem 'b', '~> 2'\ngroup :test do\n  gem \"c\", '= 3.0'\nend\n", &["a@1.0.0", "c@3.0!"]),
        ("composer/composer.json", r#"{"require":{"php":"8.1.0","x/a":"1.0.0","x/b":"^2.0"}}"#, &["x/a@1.0.0"]),
        ("gradle/gradle/dependency-locks/runtimeClasspath.lockfile", "# c\ng:a:1.0\n", &["g:a@1.0"]),
        ("fs/App.fsproj", r#"<Project><ItemGroup><PackageReference Include="A" Version="1.0.0" /></ItemGroup></Project>"#, &["A@1.0.0"]),
    ];
    for (path, text, want) in files {
        let p = dir.path().join(path);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, text).unwrap();
        let mut got: Vec<String> = wrkr_security::deps::collect(dir.path(), &[p]).deps.iter().map(|d| format!("{}@{}{}", d.name, d.version, if d.dev { "!" } else { "" })).collect();
        got.sort();
        assert_eq!(got, *want, "{path}");
    }
}

#[test]
fn one_problem_in_two_lock_files_is_one_finding() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("package.json"), r#"{"dependencies":{"minimist":"^1.2.0"}}"#).unwrap();
    std::fs::write(dir.path().join("yarn.lock"), "minimist@^1.2.0:\n  version \"1.2.5\"\n").unwrap();
    std::fs::write(dir.path().join("package-lock.json"), r#"{"lockfileVersion":3,"packages":{"":{"devDependencies":{"minimist":"^1.2.0"}},"node_modules/minimist":{"version":"1.2.5","dev":true}}}"#).unwrap();
    std::fs::write(dir.path().join("a.js"), "require('minimist')").unwrap();
    let r = scan(&options(dir.path().to_path_buf())).unwrap();
    assert_eq!((r.findings.len(), r.unreachable.len()), (1, 0), "{:#?}", r.unreachable);
    assert_eq!(r.findings[0].file, "yarn.lock", "shipped there, development-only in the other");
}

#[test]
fn a_change_answers_for_the_dependency_files_it_touches() {
    let mut o = options(fixtures().join("maven"));
    o.diff_text = Some("--- a/api/pom.xml\n+++ b/api/pom.xml\n@@ -1 +1 @@\n-a\n+b\n".into());
    let r = scan(&o).unwrap();
    assert!(vulnerable(&r).contains(LOG4J), "the child uses a version its parent sets");
    assert!(r.unchecked.iter().any(|u| u.reason.contains("range")));
    o.diff_text = Some("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b\n".into());
    let r = scan(&o).unwrap();
    assert!(r.findings.is_empty() && r.unchecked.is_empty(), "nothing about dependencies the change leaves alone");
}
