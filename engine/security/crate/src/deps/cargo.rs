//! Rust: Cargo.lock, and Cargo.toml when there is none.

use super::*;

const CRATES: &str = "crates.io";

fn toml(text: &str) -> Result<toml::Table, String> {
    text.parse::<toml::Table>().map_err(|e| format!("not valid TOML ({})", e.message()))
}

pub fn lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let t = toml(text)?;
    let mut own: BTreeSet<&str> = BTreeSet::new();
    let mut elsewhere = vec![];
    for p in t.get("package").and_then(|p| p.as_array()).into_iter().flatten() {
        let (Some(n), Some(v)) = (p.get("name").and_then(|x| x.as_str()), p.get("version").and_then(|x| x.as_str())) else { return Err("a package without a name or version".into()) };
        match p.get("source").and_then(|s| s.as_str()) {
            None => {
                own.insert(n);
            }
            Some(s) if s.starts_with("git+") => elsewhere.push(n.to_string()),
            Some(_) => out.deps.push(Dep::new(CRATES, n, v, path)),
        }
    }
    // the workspace's crates, by the names the lock gives them, and its root manifest
    for f in repo.below(dir(path), "Cargo.toml") {
        let name = repo.read(f).ok().and_then(|t| toml(&t).ok()).and_then(|t| t.get("package")?.get("name")?.as_str().map(String::from));
        if dir(f) == dir(path) || name.is_some_and(|n| own.contains(n.as_str())) {
            out.cover(path, f.clone());
        }
    }
    if !elsewhere.is_empty() {
        out.unchecked(path, CRATES, ELSEWHERE, elsewhere);
    }
    Ok(())
}

pub fn manifest(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let t = toml(text)?;
    let mut wants = vec![];
    let mut read = |t: Option<&toml::Value>, dev: bool| {
        for (name, v) in t.and_then(|t| t.as_table()).into_iter().flatten() {
            let get = |k: &str| v.get(k).and_then(|x| x.as_str());
            // only "=1.2.3" is one version; "1.2.3" means anything compatible with it
            let version = v.as_str().or(get("version")).unwrap_or("").trim();
            let at = match version.strip_prefix('=').map(str::trim).filter(|v| v.split('.').count() == 3 && !v.contains([',', '*'])) {
                Some(v) => At::Exact(v.into()),
                None if get("git").is_some() => At::Elsewhere,
                None if get("path").is_some() && version.is_empty() => At::Own,
                None if v.get("workspace").is_some() => continue, // the workspace's root names it
                None => At::Open,
            };
            wants.push(Want::new(get("package").unwrap_or(name), at, dev));
        }
    };
    let tables = |t: &toml::Table, read: &mut dyn FnMut(Option<&toml::Value>, bool)| {
        for (k, dev) in [("dependencies", false), ("build-dependencies", false), ("dev-dependencies", true)] {
            read(t.get(k), dev);
        }
    };
    tables(&t, &mut read);
    for (_, target) in t.get("target").and_then(|x| x.as_table()).into_iter().flatten() {
        if let Some(target) = target.as_table() {
            tables(target, &mut read);
        }
    }
    read(t.get("workspace").and_then(|w| w.get("dependencies")), false);
    out.declared(path, CRATES, wants);
    Ok(())
}
