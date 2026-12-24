//! npm, yarn, pnpm and bun: their lock files, and package.json when there is none.

use super::*;
use yaml_rust2::parser::{Event, MarkedEventReceiver, Parser};
use yaml_rust2::scanner::Marker;
use yaml_rust2::{Yaml, YamlLoader};

const NPM: &str = "npm";

// ---------------------------------------------------------------------------
// Specs and names

/// An exact version as npm writes it: 1.2.3, 1.2.3-rc.1, 1.2.3+build.
fn exact(v: &str) -> bool {
    let core = v.split(['-', '+']).next().unwrap_or("");
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())) && v[core.len()..].bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'+'))
}

/// `name@rest`, where the name may be scoped (`@scope/name@rest`).
fn split_at(s: &str) -> Option<(&str, &str)> {
    let i = s.get(1..)?.find('@')? + 1;
    Some((&s[..i], &s[i + 1..]))
}

/// What a dependency entry of package.json asks for: the package it really names, and where from.
fn spec(name: &str, spec: &str) -> (String, At) {
    let s = spec.trim();
    if let Some(alias) = s.strip_prefix("npm:") {
        return match split_at(alias) {
            Some((real, range)) => (real.into(), self::spec(real, range).1),
            // npm:^1.0.0 (yarn) names no other package; npm:other does
            None if alias.starts_with(|c: char| c.is_ascii_digit() || "^~<>=*".contains(c)) => (name.into(), self::spec(name, alias).1),
            None => (alias.into(), At::Open),
        };
    }
    let archive = [".tgz", ".tar.gz", ".tar"].iter().any(|e| s.ends_with(e));
    let own = ["workspace:", "link:", "portal:", "file:", "./", "../", "/", "~/"].iter().any(|p| s.starts_with(p));
    let at = if own {
        if archive { At::Elsewhere } else { At::Own }
    } else if s.starts_with("catalog:") {
        At::Open
    } else if s.contains(['/', ':']) {
        // ranges and tags hold neither: this is a URL, git@host:..., github:a/b or a/b
        At::Elsewhere
    } else {
        let v = s.trim_start_matches('=').trim().trim_start_matches('v');
        if exact(v) { At::Exact(v.into()) } else { At::Open }
    };
    (name.into(), at)
}

/// The dependency tables of a package.json (or of the same tables inside a lock file).
fn wants(pkg: &Value) -> Vec<Want> {
    let mut out: Vec<Want> = vec![];
    for (table, dev) in [("dependencies", false), ("optionalDependencies", false), ("devDependencies", true)] {
        for (name, s) in pkg.get(table).and_then(|t| t.as_object()).into_iter().flatten() {
            if out.iter().any(|w| w.used_as.as_deref() == Some(name)) {
                continue;
            }
            let (real, at) = spec(name, s.as_str().unwrap_or("*"));
            out.push(Want { name: real, at, dev, used_as: Some(name.clone()) });
        }
    }
    out
}

fn json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|e| format!("not valid JSON ({e})"))
}

fn package_json(repo: &Repo, folder: &str) -> Option<Value> {
    json(&repo.read(&join(folder, "package.json")?).ok()?).ok()
}

/// package.json without a lock file.
pub fn manifest(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    out.declared(path, NPM, wants(&json(text)?));
    Ok(())
}

/// The lock answers for this folder's package.json. What that file declares and the lock does
/// not know is a lock file out of date: those packages were not checked.
fn cover(repo: &Repo, lock: &str, folder: &str, known: &BTreeSet<String>, out: &mut Found) {
    let Some(path) = join(folder, "package.json").filter(|p| repo.has(p)) else { return };
    out.cover(lock, path.clone());
    let Some(pkg) = package_json(repo, folder) else { return };
    let missing: Vec<String> = wants(&pkg).into_iter().filter(|w| w.at != At::Own).filter_map(|w| w.used_as).filter(|n| !known.contains(n)).collect();
    if !missing.is_empty() {
        out.unchecked(&path, NPM, format!("declared here but not in {lock}, which is out of date"), missing);
    }
}

/// Workspace folders a package.json names (`workspaces: [..]` or `{packages: [..]}`), found on disk.
fn workspaces(repo: &Repo, root: &str, pkg: &Value) -> Vec<String> {
    let w = pkg.get("workspaces");
    let globs: Vec<&str> = w.and_then(|w| w.as_array()).or_else(|| w?.get("packages")?.as_array()).into_iter().flatten().filter_map(|g| g.as_str()).collect();
    if globs.is_empty() {
        return vec![];
    }
    let hit = |g: &str, d: &str| crate::glob_match(g.trim_start_matches("./").trim_end_matches('/'), d);
    repo.below(root, "package.json")
        .map(|f| dir(f))
        .filter(|d| {
            let d = d.strip_prefix(root).unwrap_or(d).trim_start_matches('/');
            !d.is_empty() && globs.iter().any(|g| !g.starts_with('!') && hit(g, d)) && !globs.iter().any(|g| g.strip_prefix('!').is_some_and(|g| hit(g, d)))
        })
        .map(String::from)
        .collect()
}

// ---------------------------------------------------------------------------
// npm

/// lockfileVersion 1 nests packages; this lists them by install path, as versions 2 and 3 do.
fn nest(under: &str, deps: &serde_json::Map<String, Value>, at: &mut BTreeMap<String, Value>) {
    for (name, info) in deps {
        let p = format!("{under}node_modules/{name}");
        if let Some(kids) = info.get("dependencies").and_then(|d| d.as_object()) {
            nest(&format!("{p}/"), kids, at);
        }
        let ver = info.get("version").and_then(|x| x.as_str()).unwrap_or("");
        let mut e = json!({
            "version": ver,
            "dev": info.get("dev").and_then(|d| d.as_bool()).unwrap_or(false),
            "dependencies": info.get("requires").filter(|r| r.is_object()).cloned().unwrap_or(json!({})),
        });
        // an alias is written "npm:real@1.2.3", and a git address stands in for the version
        match ver.strip_prefix("npm:").and_then(split_at) {
            Some((real, ver)) => {
                e["name"] = json!(real);
                e["version"] = json!(ver);
            }
            None if ver.starts_with("file:") && spec(name, ver).1 == At::Own => e["link"] = json!(true),
            None => {}
        }
        at.insert(p, e);
    }
}

/// package-lock.json / npm-shrinkwrap.json, lockfileVersion 1, 2 and 3.
pub fn npm_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v = json(text)?;
    let here = dir(path);
    let mut at: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(pk) = v.get("packages").and_then(|p| p.as_object()) {
        at.extend(pk.iter().map(|(k, v)| (k.clone(), v.clone())));
    } else if v.get("lockfileVersion").is_some() {
        if let Some(d) = v.get("dependencies").and_then(|p| p.as_object()) {
            nest("", d, &mut at);
        }
        at.insert(String::new(), package_json(repo, here).unwrap_or(json!({})));
    } else {
        return Err("no lockfileVersion in it".into());
    }
    let ids: BTreeMap<&str, usize> = at.keys().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    // Node's own lookup: the nearest node_modules on the way up
    let find = |from: &str, name: &str| -> Option<usize> {
        let mut cur = from;
        loop {
            if base(cur) != "node_modules" {
                let p = if cur.is_empty() { format!("node_modules/{name}") } else { format!("{cur}/node_modules/{name}") };
                if let Some(i) = ids.get(p.as_str()) {
                    return Some(*i);
                }
            }
            if cur.is_empty() {
                return None;
            }
            cur = dir(cur);
        }
    };
    let mut g = Graph::default();
    let mut importers: Vec<(String, BTreeSet<String>)> = vec![];
    // what somebody asked for by address, not by version
    let mut elsewhere: Vec<usize> = vec![];
    for (p, info) in &at {
        let installed = p.contains("node_modules/");
        let mut kids = vec![];
        let mut known = BTreeSet::new();
        for table in ["dependencies", "optionalDependencies", "peerDependencies", "devDependencies"] {
            if table == "devDependencies" && installed {
                continue;
            }
            for (name, s) in info.get(table).and_then(|x| x.as_object()).into_iter().flatten() {
                let Some(k) = find(p, name) else { continue };
                known.insert(name.clone());
                if spec(name, s.as_str().unwrap_or("")).1 == At::Elsewhere {
                    elsewhere.push(k);
                }
                if installed {
                    kids.push(k);
                } else {
                    g.roots.push((name.clone(), k, table == "devDependencies"));
                }
            }
        }
        if !installed {
            importers.push((p.clone(), known));
        }
        let path_name = p.rsplit("node_modules/").next().unwrap_or(p);
        let resolved = info.get("resolved").and_then(|x| x.as_str()).unwrap_or("");
        let link = info.get("link").and_then(|x| x.as_bool()) == Some(true);
        let node_at = if !installed || link {
            At::Own
        } else if resolved.starts_with("git") || resolved.starts_with("file:") {
            At::Elsewhere
        } else {
            match info.get("version").and_then(|x| x.as_str()) {
                Some(v) if exact(v) => At::Exact(v.into()),
                Some(_) => At::Elsewhere,
                None => At::Own, // an optional package npm did not install
            }
        };
        g.nodes.push(Node { name: info.get("name").and_then(|x| x.as_str()).unwrap_or(path_name).into(), at: node_at, kids, dev: info.get("dev").and_then(|x| x.as_bool()).unwrap_or(false) });
    }
    for i in elsewhere {
        if matches!(g.nodes[i].at, At::Exact(_)) {
            g.nodes[i].at = At::Elsewhere;
        }
    }
    for (p, known) in importers {
        if let Some(folder) = join(here, &p) {
            cover(repo, path, &folder, &known, out);
        }
    }
    g.emit(NPM, path, out);
    Ok(())
}

// ---------------------------------------------------------------------------
// yarn

pub fn yarn_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    if text.lines().any(|l| l.starts_with("__metadata:")) { yarn_berry(repo, path, text, out) } else { yarn_classic(repo, path, text, out) }
}

/// One entry of a yarn v1 lock file.
#[derive(Debug, Default, PartialEq)]
struct Classic {
    patterns: Vec<String>,
    version: String,
    deps: Vec<(String, String)>,
}

/// One token of a yarn v1 line: a JSON string, or a bare word up to a space, comma or colon.
fn classic_token(s: &str) -> Result<(String, &str), String> {
    if s.starts_with('"') {
        let mut it = serde_json::Deserializer::from_str(s).into_iter::<String>();
        let t = it.next().and_then(|r| r.ok()).ok_or("a string that does not end")?;
        let n = it.byte_offset();
        return Ok((t, &s[n..]));
    }
    let n = s.find([' ', ',', ':']).unwrap_or(s.len());
    if n == 0 { Err("a name is missing".into()) } else { Ok((s[..n].into(), &s[n..])) }
}

/// The yarn v1 format: two-space indents, `key, key:` headers, `name value` pairs, one nested level.
fn parse_classic(text: &str) -> Result<Vec<Classic>, String> {
    let mut out: Vec<Classic> = vec![];
    let mut section = String::new();
    for (i, line) in text.lines().enumerate() {
        let line = line.trim_end();
        let body = line.trim_start_matches(' ');
        if body.is_empty() || body.starts_with('#') {
            continue;
        }
        let bad = |why: &str| format!("line {}: {why}", i + 1);
        let (mut tok, mut rest) = classic_token(body).map_err(|e| bad(&e))?;
        match line.len() - body.len() {
            0 => {
                let mut e = Classic::default();
                loop {
                    e.patterns.push(tok);
                    match rest.strip_prefix(',') {
                        Some(more) => (tok, rest) = classic_token(more.trim_start()).map_err(|e| bad(&e))?,
                        None => break,
                    }
                }
                if rest != ":" {
                    return Err(bad("not a yarn v1 entry"));
                }
                section.clear();
                out.push(e);
            }
            2 if rest == ":" => section = tok,
            n @ (2 | 4) => {
                let e = out.last_mut().ok_or_else(|| bad("a value outside an entry"))?;
                let (value, end) = classic_token(rest.trim_start()).map_err(|e| bad(&e))?;
                if !end.is_empty() {
                    return Err(bad("more than one value"));
                }
                if n == 2 {
                    section.clear();
                    if tok == "version" {
                        e.version = value;
                    }
                } else if matches!(section.as_str(), "dependencies" | "optionalDependencies") {
                    e.deps.push((tok, value));
                } else if section.is_empty() {
                    return Err(bad("a nested value outside a section"));
                }
            }
            _ => return Err(bad("unexpected indentation")),
        }
    }
    Ok(out)
}

fn yarn_classic(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let entries = parse_classic(text)?;
    let mut by_pattern: HashMap<&str, usize> = HashMap::new();
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, e) in entries.iter().enumerate() {
        for p in &e.patterns {
            by_pattern.insert(p, i);
            if let Some((name, _)) = split_at(p) {
                by_name.entry(name).or_default().push(i);
            }
        }
    }
    // "resolutions" can point a range at an entry of another pattern: then any entry of that name
    let find = |name: &str, range: &str| -> Vec<usize> { by_pattern.get(format!("{name}@{range}").as_str()).map(|i| vec![*i]).or_else(|| by_name.get(name).cloned()).unwrap_or_default() };
    let mut g = Graph::default();
    for e in &entries {
        let (name, range) = e.patterns.first().and_then(|p| split_at(p)).ok_or("an entry without a package name")?;
        let (real, at) = spec(name, range);
        let at = match at {
            At::Exact(_) | At::Open if exact(&e.version) => At::Exact(e.version.clone()),
            At::Exact(_) | At::Open => At::Elsewhere,
            other => other,
        };
        let kids = e.deps.iter().flat_map(|(n, r)| find(n, r)).collect();
        g.nodes.push(Node { name: real, at, kids, dev: false });
    }
    // which ones are yours, and which only for development, is in the package.json files
    let here = dir(path);
    let root = package_json(repo, here).unwrap_or(Value::Null);
    for f in std::iter::once(here.to_string()).chain(workspaces(repo, here, &root)) {
        let Some(pkg) = package_json(repo, &f) else { continue };
        let mut known = BTreeSet::new();
        for (table, dev) in [("dependencies", false), ("optionalDependencies", false), ("devDependencies", true)] {
            for (name, s) in pkg.get(table).and_then(|t| t.as_object()).into_iter().flatten() {
                for i in find(name, s.as_str().unwrap_or("")) {
                    known.insert(name.clone());
                    g.roots.push((name.clone(), i, dev));
                }
            }
        }
        cover(repo, path, &f, &known, out);
    }
    g.emit(NPM, path, out);
    Ok(())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let (mut out, mut i) = (Vec::with_capacity(b.len()), 0);
    while i < b.len() {
        match s.get(i + 1..i + 3).filter(|_| b[i] == b'%').and_then(|h| u8::from_str_radix(h, 16).ok()) {
            Some(c) => {
                out.push(c);
                i += 3;
            }
            None => {
                out.push(b[i]);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A yarn berry locator, `name@protocol:reference::bindings`: the package, and where it is from.
fn locator(s: &str) -> Option<(String, At)> {
    let (name, reference) = split_at(s)?;
    let reference = match reference.strip_prefix("virtual:") {
        Some(v) => v.split_once('#')?.1,
        None => reference,
    };
    if let Some(p) = reference.strip_prefix("patch:") {
        // patch:<locator, escaped>#<patch file>::version=..&hash=..: the package it patches
        return locator(&percent_decode(p.split('#').next()?));
    }
    let reference = reference.split("::").next()?;
    Some(match reference.strip_prefix("npm:") {
        Some(v) if exact(v) => (name.into(), At::Exact(v.into())),
        Some(_) => (name.into(), At::Elsewhere),
        None => spec(name, reference),
    })
}

fn yarn_berry(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let docs = yaml(text)?;
    let doc = docs.first().and_then(|d| d.as_hash()).ok_or("not a yarn lock file")?;
    let entries: Vec<(&str, &Yaml)> = doc.iter().filter_map(|(k, v)| Some((k.as_str()?, v))).filter(|(k, _)| *k != "__metadata").collect();
    // before yarn 4 the dependency lists leave out "npm:"
    let descriptor = |name: &str, range: &str| format!("{name}@{}", range.strip_prefix("npm:").unwrap_or(range));
    let mut by_descriptor: HashMap<String, usize> = HashMap::new();
    let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, (key, _)) in entries.iter().enumerate() {
        for (name, range) in key.split(", ").filter_map(split_at) {
            by_descriptor.insert(descriptor(name, range), i);
            by_name.entry(name).or_default().push(i);
        }
    }
    let find = |name: &str, range: &str| -> Vec<usize> { by_descriptor.get(&descriptor(name, range)).map(|i| vec![*i]).or_else(|| by_name.get(name).cloned()).unwrap_or_default() };
    let mut g = Graph::default();
    let mut own: Vec<(String, BTreeSet<String>)> = vec![];
    for (key, e) in &entries {
        let res = e["resolution"].as_str().ok_or_else(|| format!("{key} has no resolution"))?;
        let (name, at) = locator(res).ok_or_else(|| format!("{res} is not a yarn locator"))?;
        let mut deps: Vec<(&str, usize)> = vec![];
        for table in ["dependencies", "optionalDependencies"] {
            for (n, r) in e[table].as_hash().into_iter().flatten() {
                let (Some(n), Some(r)) = (n.as_str(), word(r)) else { continue };
                deps.extend(find(n, &r).into_iter().map(|i| (n, i)));
            }
        }
        let mut kids = vec![];
        if let Some(folder) = split_at(res).and_then(|(_, r)| r.strip_prefix("workspace:")).and_then(|w| join(dir(path), w)) {
            // a workspace of yours; its list mixes in the development ones, package.json tells them apart
            let pkg = package_json(repo, &folder).unwrap_or(Value::Null);
            let dev = |n: &str| pkg["devDependencies"].get(n).is_some() && pkg["dependencies"].get(n).is_none() && pkg["optionalDependencies"].get(n).is_none();
            g.roots.extend(deps.iter().map(|(n, k)| (n.to_string(), *k, dev(n))));
            own.push((folder, deps.iter().map(|d| d.0.to_string()).collect()));
        } else {
            kids = deps.iter().map(|d| d.1).collect();
        }
        g.nodes.push(Node { name, at, kids, dev: false });
    }
    for (folder, known) in own {
        cover(repo, path, &folder, &known, out);
    }
    g.emit(NPM, path, out);
    Ok(())
}

// ---------------------------------------------------------------------------
// YAML

/// Lock files use no YAML aliases; a file that does could unfold to any size, so it is refused.
struct Aliases(bool);
impl MarkedEventReceiver for Aliases {
    fn on_event(&mut self, ev: Event, _: Marker) {
        self.0 |= matches!(ev, Event::Alias(_));
    }
}

fn yaml(text: &str) -> Result<Vec<Yaml>, String> {
    let mut seen = Aliases(false);
    Parser::new_from_str(text).load(&mut seen, true).map_err(|e| format!("not valid YAML ({e})"))?;
    if seen.0 {
        return Err("it uses YAML aliases, which no package manager writes".into());
    }
    YamlLoader::load_from_str(text).map_err(|e| format!("not valid YAML ({e})"))
}

/// A scalar as it is written: 5.4 is a version here, not a number.
fn word(y: &Yaml) -> Option<String> {
    match y {
        Yaml::String(s) | Yaml::Real(s) => Some(s.clone()),
        Yaml::Integer(i) => Some(i.to_string()),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// pnpm

/// The version part of a pnpm key without its peers: `1.2.3(react@17.0.2)`, `1.2.3_react@17.0.2`.
fn no_peers(v: &str) -> &str {
    v.split(['(', '_']).next().unwrap_or(v)
}

/// The package a key of `packages` / `snapshots` stands for.
/// Version 5: /name/1.2.3_peers; 6: /name@1.2.3(peers); 9: name@1.2.3(peers). A registry other
/// than the default one comes first (host/name/1.2.3), and so does a git host.
fn pnpm_key(key: &str) -> Option<(String, String)> {
    let bare = key.split('(').next()?;
    let parse = |k: &str| -> Option<(String, String)> {
        if let Some((name, v)) = split_at(k) {
            if exact(v) && name.matches('/').count() == usize::from(name.starts_with('@')) {
                return Some((name.into(), v.into()));
            }
        }
        let parts: Vec<&str> = k.split('/').collect();
        let (name, v) = match parts[..] {
            [scope, name, v] if scope.starts_with('@') => (format!("{scope}/{name}"), v),
            [name, v] if !name.starts_with('@') => (name.to_string(), v),
            _ => return None,
        };
        exact(no_peers(v)).then(|| (name, no_peers(v).to_string()))
    };
    match bare.strip_prefix('/') {
        Some(k) => parse(k),
        None => parse(bare).or_else(|| parse(bare.split_once('/')?.1)),
    }
}

/// pnpm-lock.yaml, lockfileVersion 5.x, 6.x and 9.0. pnpm 11 writes two documents: its own
/// version and the config dependencies first, the project second.
pub fn pnpm_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let docs = yaml(text)?;
    let mut folders: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut found = Found::default();
    let mut read = 0;
    for doc in docs.iter().filter(|d| !d.is_null()) {
        let version = word(&doc["lockfileVersion"]).ok_or("no lockfileVersion in it")?;
        let major: u32 = version.split(['.', '-']).next().and_then(|m| m.parse().ok()).unwrap_or(0);
        if !(5..=9).contains(&major) {
            return Err(format!("pnpm lockfileVersion {version} is not known here"));
        }
        read += 1;
        // 9 splits what a package is (packages) from what it was installed with (snapshots)
        let split = doc["snapshots"].as_hash().is_some();
        let rows = |t: &str| doc[t].as_hash().into_iter().flatten().filter_map(|(k, v)| Some((k.as_str()?, v)));
        let mut keys: Vec<(&str, &Yaml)> = rows(if split { "snapshots" } else { "packages" }).collect();
        if split {
            let have: HashSet<&str> = keys.iter().map(|(k, _)| k.split('(').next().unwrap_or(k)).collect();
            keys.extend(rows("packages").filter(|(k, _)| !have.contains(k)));
        }
        let ids: HashMap<&str, usize> = keys.iter().enumerate().map(|(i, (k, _))| (*k, i)).collect();
        // a dependency's value is a version (with peers), or the whole key: an alias, a git or file address
        let find = |name: &str, v: &str| [v.to_string(), format!("/{name}/{v}"), format!("/{name}@{v}"), format!("{name}@{v}")].iter().find_map(|k| ids.get(k.as_str()).copied());
        let mut g = Graph::default();
        for (key, info) in &keys {
            let meta = if split { &doc["packages"][key.split('(').next().unwrap_or(key)] } else { *info };
            let (name, at) = match pnpm_key(key) {
                Some((name, v)) => (name, At::Exact(v)),
                None => {
                    let name = meta["name"].as_str().or_else(|| split_at(key).map(|(n, _)| n)).unwrap_or(key);
                    // a folder of this repository, injected as a copy
                    let own = meta["resolution"]["type"].as_str() == Some("directory");
                    (name.to_string(), if own { At::Own } else { At::Elsewhere })
                }
            };
            let kids = ["dependencies", "optionalDependencies"].iter().flat_map(|t| info[*t].as_hash().into_iter().flatten()).filter_map(|(n, v)| find(n.as_str()?, &word(v)?)).collect();
            g.nodes.push(Node { name, at, kids, dev: info["dev"].as_bool() == Some(true) });
        }
        // one project writes its tables at the top (5 and 6), several under `importers`
        let importers: Vec<(&str, &Yaml)> = if doc["importers"].as_hash().is_some() { rows("importers").collect() } else { vec![(".", doc)] };
        for (folder, imp) in importers {
            let Some(folder) = join(dir(path), folder) else { continue };
            let known = folders.entry(folder).or_default();
            for (table, dev) in [("dependencies", false), ("optionalDependencies", false), ("devDependencies", true), ("configDependencies", true), ("packageManagerDependencies", true)] {
                for (name, v) in imp[table].as_hash().into_iter().flatten() {
                    let Some(name) = name.as_str() else { continue };
                    known.insert(name.into());
                    let v = if v.as_hash().is_some() { word(&v["version"]) } else { word(v) };
                    if let Some(i) = v.and_then(|v| find(name, &v)) {
                        g.roots.push((name.into(), i, dev));
                    }
                }
            }
        }
        g.emit(NPM, path, &mut found);
    }
    if read == 0 {
        return Err("it is empty".into());
    }
    out.deps.append(&mut found.deps);
    out.unchecked.append(&mut found.unchecked);
    for (folder, known) in folders {
        cover(repo, path, &folder, &known, out);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bun

/// JSON with comments and trailing commas, as bun writes it, to JSON.
fn plain_json(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '"' => {
                out.push(c);
                while let Some(c) = it.next() {
                    out.push(c);
                    if c == '\\' {
                        out.extend(it.next());
                    } else if c == '"' {
                        break;
                    }
                }
            }
            '/' if it.peek() == Some(&'/') => while it.next_if(|c| *c != '\n').is_some() {},
            '/' if it.peek() == Some(&'*') => {
                it.next();
                let mut last = ' ';
                for c in it.by_ref() {
                    if last == '*' && c == '/' {
                        break;
                    }
                    last = c;
                }
            }
            '}' | ']' => {
                let keep = out.trim_end();
                if keep.ends_with(',') {
                    out.truncate(keep.len() - 1);
                }
                out.push(c);
            }
            c => out.push(c),
        }
    }
    out
}

/// The parent of a bun key: `a/@s/b/c` -> `a/@s/b`.
fn bun_parent(key: &str) -> Option<&str> {
    let (up, _) = key.rsplit_once('/')?;
    match up.rsplit_once('/') {
        Some((above, last)) if last.starts_with('@') => Some(above),
        None if up.starts_with('@') => None,
        _ => Some(up),
    }
}

/// bun.lock (text): `packages` maps an install path to [name@version, registry, info, integrity].
pub fn bun_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v = json(&plain_json(text))?;
    let pk = v.get("packages").and_then(|p| p.as_object()).ok_or("no packages in it")?;
    let ids: HashMap<&str, usize> = pk.keys().enumerate().map(|(i, k)| (k.as_str(), i)).collect();
    let find = |from: Option<&str>, name: &str| -> Option<usize> {
        let mut cur = from;
        while let Some(k) = cur {
            if let Some(i) = ids.get(format!("{k}/{name}").as_str()) {
                return Some(*i);
            }
            cur = bun_parent(k);
        }
        ids.get(name).copied()
    };
    let mut g = Graph::default();
    for (key, e) in pk {
        let id = e.get(0).and_then(|x| x.as_str()).ok_or_else(|| format!("{key} has no version"))?;
        let (name, reference) = split_at(id).ok_or_else(|| format!("{id} is not name@version"))?;
        let at = match spec(name, reference).1 {
            At::Exact(v) => At::Exact(v),
            At::Own => At::Own,
            _ if reference.starts_with("root:") => At::Own,
            _ => At::Elsewhere,
        };
        let info = e.as_array().into_iter().flatten().find(|x| x.is_object());
        let kids = ["dependencies", "optionalDependencies", "peerDependencies"].iter().flat_map(|t| info.and_then(|i| i.get(t)).and_then(|d| d.as_object()).into_iter().flatten()).filter_map(|(n, _)| find(Some(key), n)).collect();
        // a workspace's dependencies are roots of their own, below
        g.nodes.push(Node { name: name.into(), kids: if at == At::Own { vec![] } else { kids }, at, dev: false });
    }
    for (folder, w) in v.get("workspaces").and_then(|w| w.as_object()).into_iter().flatten() {
        // a workspace's own copy of a package sits under the workspace's name
        let own = w.get("name").and_then(|n| n.as_str()).filter(|_| !folder.is_empty());
        let mut known = BTreeSet::new();
        for (table, dev) in [("dependencies", false), ("optionalDependencies", false), ("devDependencies", true)] {
            for (name, _) in w.get(table).and_then(|t| t.as_object()).into_iter().flatten() {
                known.insert(name.clone());
                if let Some(i) = find(own, name) {
                    g.roots.push((name.clone(), i, dev));
                }
            }
        }
        if let Some(f) = join(dir(path), folder) {
            cover(repo, path, &f, &known, out);
        }
    }
    g.emit(NPM, path, out);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specs_say_what_they_name_and_where_from() {
        let s = |x: &str| spec("a", x);
        assert_eq!(s("1.2.3"), ("a".into(), At::Exact("1.2.3".into())));
        assert_eq!(s("=1.2.3-rc.1"), ("a".into(), At::Exact("1.2.3-rc.1".into())));
        assert_eq!(s("npm:@s/b@1.2.3"), ("@s/b".into(), At::Exact("1.2.3".into())));
        assert_eq!(s("npm:^1.2"), ("a".into(), At::Open));
        for open in ["^1.2.3", "1.2", "1.x", ">=1.2.3 <2", "latest", "*", "", "catalog:", "1.2.3 || 2.0.0"] {
            assert_eq!(s(open).1, At::Open, "{open}");
        }
        for git in ["github:a/b", "a/b#v1.0.0", "git+ssh://git@h/a.git", "git@github.com:a/b.git", "https://h/a.tgz", "file:x.tgz"] {
            assert_eq!(s(git).1, At::Elsewhere, "{git}");
        }
        for own in ["workspace:*", "file:../b", "link:../b", "portal:../b"] {
            assert_eq!(s(own).1, At::Own, "{own}");
        }
    }

    #[test]
    fn pnpm_keys_of_every_version() {
        let k = |x: &str| pnpm_key(x).map(|(n, v)| format!("{n} {v}"));
        assert_eq!(k("/lodash.merge/4.6.2").as_deref(), Some("lodash.merge 4.6.2"));
        assert_eq!(k("/@s/n/1.0.0-rc.1_react@17.0.2+x@1.0.0").as_deref(), Some("@s/n 1.0.0-rc.1"));
        assert_eq!(k("/@s/n@1.0.0(@t/y@2.0.0(z@1.0.0))").as_deref(), Some("@s/n 1.0.0"));
        assert_eq!(k("n@1.0.0(patch_hash=ab)(react@17.0.2)").as_deref(), Some("n 1.0.0"));
        assert_eq!(k("@s/n@1.0.0").as_deref(), Some("@s/n 1.0.0"));
        assert_eq!(k("registry.npmjs.org/n/1.0.0").as_deref(), Some("n 1.0.0"));
        assert_eq!(k("npm.acme.dev/@s/n@1.0.0(x@1.0.0)").as_deref(), Some("@s/n 1.0.0"));
        for x in ["github.com/a/b/0123456", "f@https://codeload.github.com/a/b/tar.gz/01", "@s/ui@file:packages/ui(react@17.0.2)", "file:packages/ui"] {
            assert_eq!(k(x), None, "{x}");
        }
    }

    #[test]
    fn berry_locators() {
        let l = |x: &str| locator(x).unwrap();
        assert_eq!(l("@s/a@npm:1.2.3::__archiveUrl=https%3A%2F%2Fh%2Fa.tgz"), ("@s/a".into(), At::Exact("1.2.3".into())));
        assert_eq!(l("a@virtual:0f#npm:1.2.3"), ("a".into(), At::Exact("1.2.3".into())));
        assert_eq!(l("fsevents@patch:fsevents@npm%3A2.3.3#optional!builtin<compat/fsevents>::version=2.3.3&hash=df0bf1"), ("fsevents".into(), At::Exact("2.3.3".into())));
        assert_eq!(l("a@patch:a@patch%3Aa@npm%253A1.0.0%23x.patch#y.patch::version=1.0.0"), ("a".into(), At::Exact("1.0.0".into())));
        assert_eq!(l("a@workspace:packages/a").1, At::Own);
        assert_eq!(l("a@https://github.com/a/a.git#commit=01").1, At::Elsewhere);
    }

    #[test]
    fn classic_yarn_grammar() {
        let e = parse_classic("# c\n\n\"@s/a@^1\", b@^1.0.0:\n  version \"1.2.3\"\n  resolved \"https://h/a:b\"\n  dependencies:\n    \"@s/c\" \"^2 || ^3\"\n    d \"1\"\n").unwrap();
        assert_eq!(e, vec![Classic { patterns: vec!["@s/a@^1".into(), "b@^1.0.0".into()], version: "1.2.3".into(), deps: vec![("@s/c".into(), "^2 || ^3".into()), ("d".into(), "1".into())] }]);
        assert!(parse_classic("<<<<<<< HEAD\na@1:\n  version \"1.0.0\"\n").is_err());
        assert!(parse_classic("a@1:\n   version \"1.0.0\"\n").is_err());
    }

    #[test]
    fn bun_json_and_keys() {
        assert_eq!(plain_json("{ // c\n \"a//\": [1, 2,],\n /* x, */ }").split_whitespace().collect::<String>(), "{\"a//\":[1,2]}");
        assert_eq!((bun_parent("a/@s/b/c"), bun_parent("a/@s/b"), bun_parent("@s/b"), bun_parent("@s/b/c"), bun_parent("a")), (Some("a/@s/b"), Some("a"), None, Some("@s/b"), None));
    }

    #[test]
    fn yaml_that_could_unfold_is_refused() {
        assert!(yaml("a: &x [1]\nb: *x\n").unwrap_err().contains("aliases"));
        assert!(yaml("a: {b\n---").is_err());
    }
}
