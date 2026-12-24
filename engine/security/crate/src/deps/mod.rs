//! Dependencies: the exact versions a repository uses, their published advisories
//! (OSV.dev), and whether your code reaches them.
//!
//! Versions come from lock files; where a project has none, from the exact versions
//! its manifest writes down. A range ("^1.2.0") without a lock file says nothing about
//! the version in use, so it is never turned into one: those dependencies are listed as
//! not checked (`Unchecked`), and so is every manifest or lock file that cannot be read.
//! One module per ecosystem reads the files by their grammar: `js` (npm, yarn, pnpm,
//! bun), `python`, `maven`, `gradle`, `golang`, `cargo`, `dotnet`, `php`, `ruby`.
//!
//! Reachability is decided conservatively:
//! - imported by first-party code (direct dep)          -> reachable
//! - pulled in by a direct dep that is imported         -> suspected
//! - dev-only, or never imported (directly or via a
//!   dependency that is imported)                       -> unreachable list
//!
//! When we cannot tell (ecosystem without import mapping), it stays in the
//! main list as suspected: we would rather show it than hide a real issue.

mod cargo;
mod dotnet;
mod golang;
mod gradle;
mod js;
mod maven;
mod php;
mod python;
mod ruby;

use crate::model::Unchecked;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct Dep {
    pub ecosystem: String,
    pub name: String,
    pub version: String,
    /// The file the version was read from: the lock file, or the manifest that writes it.
    pub manifest: String,
    pub dev: bool,
    pub direct: bool,
    /// direct deps that (transitively) pull this one in, by the name your code imports them
    /// under; empty for direct deps / unknown
    pub parents: Vec<String>,
    /// Names your code imports it under, when they can differ from `name` (npm aliases).
    pub imported_as: Vec<String>,
    /// Other files that declare it, when the version is written elsewhere (a Maven child
    /// whose parent sets the version, a project under NuGet central versions).
    pub declared_in: Vec<String>,
}

impl Dep {
    pub(crate) fn new(ecosystem: &str, name: &str, version: &str, manifest: &str) -> Self {
        Dep { ecosystem: ecosystem.into(), name: name.into(), version: version.into(), manifest: manifest.into(), ..Default::default() }
    }

    /// Module names your code would import this package under.
    pub fn modules(&self) -> Vec<String> {
        if self.imported_as.is_empty() { import_names(&self.ecosystem, &self.name) } else { self.imported_as.clone() }
    }
}

#[derive(Debug, Clone)]
pub struct Advisory {
    pub id: String,
    pub aliases: Vec<String>,
    pub summary: String,
    pub severity: String,
    pub fixed: Option<String>,
    /// OSV "MAL-" advisory: the package itself is malware, not a bug in it.
    pub malicious: bool,
    /// Vulnerable functions named by the advisory, and whether they came from
    /// structured OSV fields (true) or from its text (false).
    pub symbols: Vec<String>,
    pub symbols_structured: bool,
}

/// What a repository depends on, and what could not be read out of it.
#[derive(Debug, Clone, Default)]
pub struct Found {
    pub deps: Vec<Dep>,
    pub unchecked: Vec<Unchecked>,
    /// lock file -> the manifests it answers for
    pub covers: BTreeMap<String, BTreeSet<String>>,
}

pub(crate) const NO_LOCK: &str = "no lock file that can be read, so the versions in use are not known";
pub(crate) const DIRECT_ONLY: &str = "no lock file that can be read: only the exact versions written here were checked, not the packages they pull in";
pub(crate) const ELSEWHERE: &str = "installed from git, a URL or a file, not from the package registry";

impl Found {
    pub(crate) fn unchecked(&mut self, file: &str, ecosystem: &str, reason: impl Into<String>, packages: impl IntoIterator<Item = String>) {
        let mut packages: Vec<String> = packages.into_iter().collect();
        packages.sort();
        packages.dedup();
        self.unchecked.push(Unchecked { file: file.into(), ecosystem: ecosystem.into(), reason: reason.into(), packages });
    }

    pub(crate) fn cover(&mut self, lock: &str, manifest: impl Into<String>) {
        self.covers.entry(lock.into()).or_default().insert(manifest.into());
    }

    /// A manifest without a lock file: exact versions are checked, the rest is said not to be.
    pub(crate) fn declared(&mut self, manifest: &str, ecosystem: &str, wants: Vec<Want>) {
        let (mut unknown, mut elsewhere, mut pins) = (vec![], vec![], 0);
        for w in wants {
            match w.at {
                At::Exact(v) => {
                    pins += 1;
                    let mut d = Dep::new(ecosystem, &w.name, &v, manifest);
                    d.dev = w.dev;
                    d.direct = true;
                    d.imported_as = w.used_as.into_iter().collect();
                    self.deps.push(d);
                }
                At::Open => unknown.push(w.name),
                At::Elsewhere => elsewhere.push(w.name),
                At::Own => {}
            }
        }
        if !unknown.is_empty() {
            self.unchecked(manifest, ecosystem, NO_LOCK, unknown);
        }
        if pins > 0 {
            self.unchecked(manifest, ecosystem, DIRECT_ONLY, []);
        }
        if !elsewhere.is_empty() {
            self.unchecked(manifest, ecosystem, ELSEWHERE, elsewhere);
        }
    }
}

/// Where a dependency's version comes from, as far as the file at hand says.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum At {
    /// This version, from the registry.
    Exact(String),
    /// From the registry, but which version is not written here (a range, a tag, a variable).
    Open,
    /// From git, a URL or an archive: registry advisories do not speak about it.
    Elsewhere,
    /// The repository's own code.
    Own,
}

#[derive(Debug, Clone)]
pub(crate) struct Want {
    pub name: String,
    pub at: At,
    pub dev: bool,
    pub used_as: Option<String>,
}

impl Want {
    pub fn new(name: impl Into<String>, at: At, dev: bool) -> Self {
        Want { name: name.into(), at, dev, used_as: None }
    }
}

/// The files of a repository, by path relative to its root ("/" between folders).
pub(crate) struct Repo<'a> {
    root: &'a Path,
    pub files: BTreeSet<String>,
}

impl Repo<'_> {
    pub fn read(&self, path: &str) -> Result<String, String> {
        let b = std::fs::read(self.root.join(path)).map_err(|e| e.to_string())?;
        // Windows tools write requirements.txt in UTF-16
        if b.starts_with(&[0xff, 0xfe]) || b.starts_with(&[0xfe, 0xff]) {
            let le = b[0] == 0xff;
            let units: Vec<u16> = b[2..].chunks_exact(2).map(|c| if le { u16::from_le_bytes([c[0], c[1]]) } else { u16::from_be_bytes([c[0], c[1]]) }).collect();
            return String::from_utf16(&units).map_err(|_| "not a text file".into());
        }
        let s = String::from_utf8(b).map_err(|_| "not a text file".to_string())?;
        Ok(s.strip_prefix('\u{feff}').map(String::from).unwrap_or(s))
    }
    pub fn has(&self, path: &str) -> bool {
        self.files.contains(path)
    }
    /// Files called `name` in `dir` or below it.
    pub fn below<'s>(&'s self, dir: &'s str, name: &'s str) -> impl Iterator<Item = &'s String> + 's {
        self.files.iter().filter(move |f| base(f) == name && (dir.is_empty() || f.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))))
    }
}

/// Folder of a relative path ("" at the root).
pub(crate) fn dir(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(d, _)| d)
}

pub(crate) fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// `rel` seen from folder `dir`; None when it leaves the repository.
pub(crate) fn join(dir: &str, rel: &str) -> Option<String> {
    let mut out: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in rel.split(['/', '\\']) {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            s => out.push(s),
        }
    }
    Some(out.join("/"))
}

/// A resolved dependency graph, as a lock file gives it.
#[derive(Debug, Default)]
pub(crate) struct Graph {
    pub nodes: Vec<Node>,
    /// (name your code imports it under, node, dev-only)
    pub roots: Vec<(String, usize, bool)>,
}

#[derive(Debug)]
pub(crate) struct Node {
    pub name: String,
    pub at: At,
    pub kids: Vec<usize>,
    /// The lock file's own dev flag, for nodes nothing we can see pulls in.
    pub dev: bool,
}

impl Graph {
    fn walk(&self, from: impl IntoIterator<Item = usize>) -> Vec<bool> {
        let mut seen = vec![false; self.nodes.len()];
        let mut stack: Vec<usize> = from.into_iter().collect();
        while let Some(i) = stack.pop() {
            if !std::mem::replace(&mut seen[i], true) {
                stack.extend(self.nodes[i].kids.iter().copied());
            }
        }
        seen
    }

    /// Every registry package as a `Dep`; what comes from elsewhere is listed as not checked.
    pub fn emit(self, ecosystem: &str, lock: &str, out: &mut Found) {
        let shipped = self.walk(self.roots.iter().filter(|r| !r.2).map(|r| r.1));
        let dev = self.walk(self.roots.iter().filter(|r| r.2).map(|r| r.1));
        let mut parents: Vec<BTreeSet<&str>> = vec![BTreeSet::new(); self.nodes.len()];
        let mut used_as: Vec<BTreeSet<&str>> = vec![BTreeSet::new(); self.nodes.len()];
        let mut starts: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        for (name, i, _) in &self.roots {
            used_as[*i].insert(name);
            starts.entry(name).or_default().push(*i);
        }
        for (name, from) in starts {
            for (i, hit) in self.walk(from).into_iter().enumerate() {
                if hit {
                    parents[i].insert(name);
                }
            }
        }
        let mut elsewhere = vec![];
        for (i, n) in self.nodes.iter().enumerate() {
            let v = match &n.at {
                At::Exact(v) => v,
                At::Elsewhere => {
                    elsewhere.push(n.name.clone());
                    continue;
                }
                _ => continue,
            };
            let mut d = Dep::new(ecosystem, &n.name, v, lock);
            d.direct = !used_as[i].is_empty();
            d.dev = if shipped[i] || dev[i] { !shipped[i] } else { n.dev };
            if d.direct {
                d.imported_as = used_as[i].iter().map(|s| s.to_string()).collect();
            } else {
                d.parents = parents[i].iter().map(|s| s.to_string()).collect();
            }
            out.deps.push(d);
        }
        if !elsewhere.is_empty() {
            out.unchecked(lock, ecosystem, ELSEWHERE, elsewhere);
        }
    }
}

type Reader = fn(&Repo, &str, &str, &mut Found) -> Result<(), String>;

/// The reader of a lock file, and its ecosystem.
fn lock_reader(path: &str) -> Option<(&'static str, Reader)> {
    Some(match base(path) {
        "package-lock.json" | "npm-shrinkwrap.json" => ("npm", js::npm_lock),
        "yarn.lock" => ("npm", js::yarn_lock),
        "pnpm-lock.yaml" => ("npm", js::pnpm_lock),
        "bun.lock" => ("npm", js::bun_lock),
        "poetry.lock" | "pdm.lock" | "uv.lock" | "pylock.toml" => ("PyPI", python::toml_lock),
        "Pipfile.lock" => ("PyPI", python::pipfile_lock),
        "Cargo.lock" => ("crates.io", cargo::lock),
        "packages.lock.json" => ("NuGet", dotnet::lock),
        "composer.lock" => ("Packagist", php::lock),
        "Gemfile.lock" | "gems.locked" => ("RubyGems", ruby::lock),
        "gradle.lockfile" | "buildscript-gradle.lockfile" => ("Maven", gradle::lock),
        n if n.ends_with(".lockfile") && base(dir(path)) == "dependency-locks" => ("Maven", gradle::lock),
        _ => return None,
    })
}

/// The reader of a manifest no lock file answers for, and its ecosystem.
fn manifest_reader(path: &str) -> Option<(&'static str, Reader)> {
    Some(match base(path) {
        "package.json" => ("npm", js::manifest),
        "pyproject.toml" => ("PyPI", python::pyproject),
        "Pipfile" => ("PyPI", python::pipfile),
        n if python::is_requirements(path, n) => ("PyPI", python::requirements),
        "Cargo.toml" => ("crates.io", cargo::manifest),
        "go.mod" => ("Go", golang::manifest),
        "composer.json" => ("Packagist", php::manifest),
        "Gemfile" | "gems.rb" => ("RubyGems", ruby::manifest),
        "packages.config" => ("NuGet", dotnet::packages_config),
        _ => return None,
    })
}

/// Manifests of ecosystems (or tools) no reader here understands: said, not skipped in silence.
fn unread(repo: &Repo, path: &str) -> Option<(&'static str, &'static str)> {
    let installs = || repo.read(path).is_ok_and(|t| t.contains("install_requires"));
    let text_lock = join(dir(path), "bun.lock").is_some_and(|p| repo.has(&p));
    Some(match base(path) {
        "bun.lockb" if !text_lock => ("npm", "it is bun's binary format, which is not read: `bun install --save-text-lockfile` writes the text one"),
        "setup.py" | "setup.cfg" if installs() => ("PyPI", "setup.py and setup.cfg are not read"),
        "environment.yml" | "environment.yaml" => ("conda", "conda environments are not read"),
        "mix.exs" => ("Hex", "Elixir projects are not read"),
        "pubspec.yaml" => ("Pub", "Dart and Flutter projects are not read"),
        "Package.swift" => ("Swift", "Swift packages are not read"),
        "Podfile" => ("CocoaPods", "CocoaPods projects are not read"),
        "build.sbt" => ("Maven", "sbt builds are not read"),
        "deno.lock" => ("npm", "Deno lock files are not read"),
        "conanfile.txt" | "conanfile.py" | "vcpkg.json" => ("C/C++", "Conan and vcpkg projects are not read"),
        "paket.dependencies" => ("NuGet", "Paket projects are not read"),
        _ => return None,
    })
}

/// Read every lock file, then every manifest no lock file answers for.
pub fn collect(root: &Path, files: &[PathBuf]) -> Found {
    let rel = |p: &PathBuf| p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/");
    let repo = Repo { root, files: files.iter().map(rel).collect() };
    let mut out = Found::default();
    let run = |out: &mut Found, path: &str, eco: &str, reader: Reader| {
        if let Err(why) = repo.read(path).and_then(|t| reader(&repo, path, &t, out)) {
            out.unchecked(path, eco, format!("cannot be read: {why}"), []);
        }
    };
    for f in &repo.files {
        if let Some((eco, reader)) = lock_reader(f) {
            run(&mut out, f, eco, reader);
        }
    }
    let covered: BTreeSet<String> = out.covers.values().flatten().cloned().collect();
    for f in repo.files.iter().filter(|f| !covered.contains(*f)) {
        if let Some((eco, reader)) = manifest_reader(f) {
            run(&mut out, f, eco, reader);
        } else if let Some((eco, why)) = unread(&repo, f) {
            out.unchecked(f, eco, why, []);
        }
    }
    maven::read(&repo, &mut out);
    gradle::read(&repo, &covered, &mut out);
    dotnet::read(&repo, &covered, &mut out);
    out.deps = merge(std::mem::take(&mut out.deps));
    out
}

/// One entry per package version and file: shipped if any use of it is shipped.
fn merge(deps: Vec<Dep>) -> Vec<Dep> {
    let mut at: HashMap<(String, String, String, String), usize> = HashMap::new();
    let mut out: Vec<Dep> = vec![];
    for d in deps {
        let key = (d.ecosystem.clone(), d.name.clone(), d.version.clone(), d.manifest.clone());
        let Some(&i) = at.get(&key) else {
            at.insert(key, out.len());
            out.push(d);
            continue;
        };
        let have = &mut out[i];
        // an alias here and the plain name there: your code may import either
        if have.imported_as != d.imported_as {
            let names: BTreeSet<String> = have.modules().into_iter().chain(d.modules()).collect();
            have.imported_as = names.into_iter().collect();
        }
        have.dev &= d.dev;
        have.direct |= d.direct;
        for (into, from) in [(&mut have.parents, d.parents), (&mut have.declared_in, d.declared_in)] {
            into.extend(from);
            into.sort();
            into.dedup();
        }
    }
    out
}

fn cache_dir() -> PathBuf {
    cache_root().join("osv")
}

/// wrkr's cache folder (WRKR_CACHE_DIR, else XDG_CACHE_HOME/wrkr, else ~/.cache/wrkr).
pub fn cache_root() -> PathBuf {
    let base = std::env::var_os("WRKR_CACHE_DIR").map(PathBuf::from).or_else(|| {
        std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(|h| PathBuf::from(h).join(".cache")))
    });
    base.unwrap_or_else(|| PathBuf::from(".")).join("wrkr")
}

/// Canned OSV answers for tests: WRKR_OSV_DIR/query.json maps "eco/name@version"
/// to advisory ids; WRKR_OSV_DIR/vulns/<id>.json holds each advisory.
fn osv_fixture(dir: &Path, deps: &[Dep]) -> (Vec<Vec<String>>, HashMap<String, Value>) {
    let q: HashMap<String, Vec<String>> = std::fs::read_to_string(dir.join("query.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let ids: Vec<Vec<String>> = deps.iter().map(|d| q.get(&format!("{}/{}@{}", d.ecosystem, d.name, d.version)).cloned().unwrap_or_default()).collect();
    let mut details = HashMap::new();
    for id in ids.iter().flatten() {
        let v = std::fs::read_to_string(dir.join("vulns").join(format!("{id}.json"))).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        details.insert(id.clone(), v);
    }
    (ids, details)
}

fn client() -> Option<reqwest::blocking::Client> {
    crate::install_crypto();
    reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(30)).user_agent("wrkr-security").build().ok()
}

/// Query OSV for every dependency. Returns advisories per dep index.
pub fn query_osv(deps: &[Dep]) -> anyhow::Result<Vec<Vec<Advisory>>> {
    if let Some(dir) = std::env::var_os("WRKR_OSV_DIR") {
        let (ids, details) = osv_fixture(Path::new(&dir), deps);
        return Ok(advisories(deps, &ids, &details));
    }
    let c = client().ok_or_else(|| anyhow::anyhow!("http client"))?;
    let mut ids_per_dep: Vec<Vec<String>> = vec![vec![]; deps.len()];
    let query = |i: usize| json!({"package": {"name": deps[i].name, "ecosystem": deps[i].ecosystem}, "version": deps[i].version});
    let all: Vec<usize> = (0..deps.len()).collect();
    for chunk in all.chunks(500) {
        let mut open: Vec<(usize, Value)> = chunk.iter().map(|&i| (i, query(i))).collect();
        // a long answer comes in pages: ask again for the ones that say there is more
        while !open.is_empty() {
            let queries: Vec<&Value> = open.iter().map(|(_, q)| q).collect();
            let resp: Value = c.post("https://api.osv.dev/v1/querybatch").json(&json!({ "queries": queries })).send()?.error_for_status()?.json()?;
            let results = resp.get("results").and_then(|r| r.as_array()).cloned().unwrap_or_default();
            let mut more = vec![];
            for ((i, _), r) in open.iter().zip(&results) {
                if let Some(v) = r.get("vulns").and_then(|v| v.as_array()) {
                    ids_per_dep[*i].extend(v.iter().filter_map(|x| x.get("id").and_then(|i| i.as_str()).map(String::from)));
                }
                if let Some(t) = r.get("next_page_token").and_then(|t| t.as_str()).filter(|t| !t.is_empty()) {
                    let mut q = query(*i);
                    q["page_token"] = json!(t);
                    more.push((*i, q));
                }
            }
            open = more;
        }
    }
    let dir = cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut details: HashMap<String, Value> = HashMap::new();
    for id in ids_per_dep.iter().flatten() {
        if details.contains_key(id) {
            continue;
        }
        let cp = dir.join(format!("{}.json", id.replace(['/', '\\', ':'], "_")));
        let fresh = std::fs::metadata(&cp).ok().and_then(|m| m.modified().ok()).map_or(false, |t| t.elapsed().map_or(false, |e| e.as_secs() < 86400));
        let v: Value = if fresh {
            serde_json::from_str(&std::fs::read_to_string(&cp).unwrap_or_default()).unwrap_or(Value::Null)
        } else {
            match c.get(format!("https://api.osv.dev/v1/vulns/{id}")).send().and_then(|r| r.error_for_status()).and_then(|r| r.json::<Value>()) {
                Ok(v) => {
                    let _ = std::fs::write(&cp, v.to_string());
                    v
                }
                Err(_) => Value::Null,
            }
        };
        details.insert(id.clone(), v);
    }
    Ok(advisories(deps, &ids_per_dep, &details))
}

fn advisories(deps: &[Dep], ids_per_dep: &[Vec<String>], details: &HashMap<String, Value>) -> Vec<Vec<Advisory>> {
    let mut out = Vec::new();
    for (di, ids) in ids_per_dep.iter().enumerate() {
        let d = &deps[di];
        let mut advs: Vec<Advisory> = Vec::new();
        for id in ids {
            let v = details.get(id).cloned().unwrap_or(Value::Null);
            let aliases: Vec<String> = v.get("aliases").and_then(|a| a.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            // skip duplicates of the same advisory under another id (GHSA vs PYSEC vs CVE)
            if advs.iter().any(|a| a.aliases.contains(id) || aliases.contains(&a.id)) {
                continue;
            }
            let summary = v.get("summary").and_then(|s| s.as_str()).or_else(|| v.get("details").and_then(|s| s.as_str())).unwrap_or("").chars().take(300).collect::<String>();
            let severity = v.get("database_specific").and_then(|d| d.get("severity")).and_then(|s| s.as_str()).map(|s| s.to_ascii_lowercase()).unwrap_or_else(|| cvss_severity(&v));
            let fixed = fixed_version(&v, &d.name, &d.version);
            let malicious = id.starts_with("MAL-") || aliases.iter().any(|a| a.starts_with("MAL-"));
            let (symbols, symbols_structured) = crate::supply::advisory_symbols(&v, &d.name);
            advs.push(Advisory { id: id.clone(), aliases, summary, severity, fixed, malicious, symbols, symbols_structured });
        }
        out.push(advs);
    }
    out
}

fn cvss_severity(v: &Value) -> String {
    // Without a CVSS calculator we only trust an explicit numeric score.
    if let Some(arr) = v.get("severity").and_then(|s| s.as_array()) {
        for s in arr {
            if let Some(score) = s.get("score").and_then(|x| x.as_str()).and_then(|x| x.parse::<f64>().ok()) {
                return if score >= 9.0 { "critical" } else if score >= 7.0 { "high" } else if score >= 4.0 { "medium" } else { "low" }.into();
            }
        }
    }
    "medium".into()
}

fn fixed_version(v: &Value, pkg: &str, version: &str) -> Option<String> {
    // the "fixed" event of the range that contains our version (introduced <= version < fixed)
    let aff = v.get("affected")?.as_array()?;
    let mut fallback = None;
    for a in aff {
        if !a.get("package").and_then(|p| p.get("name")).and_then(|n| n.as_str()).map_or(true, |n| n.eq_ignore_ascii_case(pkg)) {
            continue;
        }
        for r in a.get("ranges").and_then(|r| r.as_array()).into_iter().flatten() {
            let mut introduced: Option<String> = None;
            for e in r.get("events").and_then(|e| e.as_array()).into_iter().flatten() {
                if let Some(i) = e.get("introduced").and_then(|x| x.as_str()) {
                    introduced = Some(i.to_string());
                }
                if let Some(f) = e.get("fixed").and_then(|x| x.as_str()) {
                    let lo_ok = introduced.as_deref().map_or(true, |i| i == "0" || vcmp(i, version) != std::cmp::Ordering::Greater);
                    if lo_ok && vcmp(version, f) == std::cmp::Ordering::Less {
                        return Some(f.to_string());
                    }
                    // otherwise the highest fixed version newer than ours
                    if vcmp(version, f) == std::cmp::Ordering::Less && fallback.as_deref().map_or(true, |b: &str| vcmp(f, b) == std::cmp::Ordering::Greater) {
                        fallback = Some(f.to_string());
                    }
                }
            }
        }
    }
    fallback
}

/// Compare dotted versions numerically (1.2.10 > 1.2.9); non-numeric parts compare as text.
fn vcmp(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<&str> = a.trim_start_matches('v').split(|c| c == '.' || c == '-' || c == '+').collect();
    let pb: Vec<&str> = b.trim_start_matches('v').split(|c| c == '.' || c == '-' || c == '+').collect();
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (pa.get(i).copied().unwrap_or("0"), pb.get(i).copied().unwrap_or("0"));
        let o = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(m), Ok(n)) => m.cmp(&n),
            _ => x.cmp(y),
        };
        if o != std::cmp::Ordering::Equal {
            return o;
        }
    }
    std::cmp::Ordering::Equal
}

/// Module names a package is imported under.
pub fn import_names(eco: &str, name: &str) -> Vec<String> {
    match eco {
        "npm" => vec![name.to_string()],
        "PyPI" => {
            let n = name.to_ascii_lowercase().replace('-', "_");
            let known: &[(&str, &str)] = &[
                ("pyyaml", "yaml"), ("beautifulsoup4", "bs4"), ("pillow", "PIL"), ("python_dateutil", "dateutil"), ("scikit_learn", "sklearn"),
                ("opencv_python", "cv2"), ("psycopg2_binary", "psycopg2"), ("pyjwt", "jwt"), ("protobuf", "google.protobuf"), ("python_jose", "jose"),
                ("pycryptodome", "Crypto"), ("pycrypto", "Crypto"), ("python_multipart", "multipart"), ("djangorestframework", "rest_framework"),
                ("msgpack_python", "msgpack"), ("gitpython", "git"), ("pymongo", "pymongo"), ("python_ldap", "ldap"), ("lxml", "lxml"), ("markupsafe", "markupsafe"),
            ];
            match known.iter().find(|(k, _)| *k == n) {
                Some((_, m)) => vec![m.to_string()],
                None => vec![n],
            }
        }
        _ => vec![],
    }
}

/// Is any of `mods` imported by first-party source text?
pub fn imported_by(eco: &str, mods: &[String], sources: &[(String, String)]) -> Vec<String> {
    let mut out = Vec::new();
    for (path, text) in sources {
        let hit = mods.iter().any(|m| match eco {
            "npm" => {
                let q = |p: &str| format!("'{m}{p}") ;
                let dq = |p: &str| format!("\"{m}{p}");
                ["'", "/"].iter().any(|p| text.contains(&q(p))) || ["\"", "/"].iter().any(|p| text.contains(&dq(p))) || text.contains(&format!("`{m}`"))
            }
            "PyPI" => text.lines().any(|l| {
                let l = l.trim_start();
                l.starts_with(&format!("import {m}")) || l.starts_with(&format!("from {m} ")) || l.starts_with(&format!("from {m}.")) || l.contains(&format!("import {m},")) || l.contains(&format!(", {m}"))&& l.starts_with("import ")
            }),
            _ => false,
        });
        if hit {
            out.push(path.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_stay_inside_the_repository() {
        assert_eq!(join("a/b", "../c/./d").as_deref(), Some("a/c/d"));
        assert_eq!(join("", "../x"), None);
        assert_eq!((dir("a/b/c.json"), dir("c.json"), base("a/c.json")), ("a/b", "", "c.json"));
    }

    #[test]
    fn a_package_is_dev_only_when_nothing_shipped_pulls_it_in() {
        let node = |n: &str, kids: Vec<usize>| Node { name: n.into(), at: At::Exact("1.0.0".into()), kids, dev: false };
        let g = Graph { nodes: vec![node("a", vec![2]), node("t", vec![2, 3]), node("both", vec![]), node("tool", vec![])], roots: vec![("alias".into(), 0, false), ("t".into(), 1, true)] };
        let mut f = Found::default();
        g.emit("npm", "x.lock", &mut f);
        let get = |n: &str| f.deps.iter().find(|d| d.name == n).unwrap();
        assert_eq!((get("a").dev, get("a").direct, get("a").modules()), (false, true, vec!["alias".to_string()]));
        assert_eq!((get("both").dev, get("both").parents.clone()), (false, vec!["alias".to_string(), "t".to_string()]));
        assert!(get("tool").dev && !get("tool").direct && get("t").dev);
    }
}
