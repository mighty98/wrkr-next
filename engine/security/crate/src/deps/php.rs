//! PHP: composer.lock, and composer.json when there is none.

use super::*;

const PACKAGIST: &str = "Packagist";

fn json(text: &str) -> Result<Value, String> {
    serde_json::from_str(text).map_err(|e| format!("not valid JSON ({e})"))
}

/// A released version, without the "v" some tags have; None for a branch (dev-main, 2.x-dev).
fn release(v: &str) -> Option<&str> {
    let v = v.strip_prefix('v').unwrap_or(v);
    (v.starts_with(|c: char| c.is_ascii_digit()) && !v.ends_with("-dev") && !v.contains(['*', ' ', '|', ',', '^', '~', '@', '#'])).then_some(v)
}

pub fn lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v = json(text)?;
    if v.get("packages").is_none() {
        return Err("no packages in it".into());
    }
    let own = join(dir(path), "composer.json").filter(|m| repo.has(m));
    let wanted = own.as_ref().and_then(|m| repo.read(m).ok()).and_then(|t| json(&t).ok()).unwrap_or(Value::Null);
    let mut elsewhere = vec![];
    for (table, dev) in [("packages", false), ("packages-dev", true)] {
        for p in v.get(table).and_then(|p| p.as_array()).into_iter().flatten() {
            let get = |k: &str| p.get(k).and_then(|x| x.as_str());
            let (Some(name), Some(version)) = (get("name"), get("version")) else { return Err("a package without a name or version".into()) };
            if p.pointer("/dist/type").and_then(|t| t.as_str()) == Some("path") {
                continue; // a folder of yours
            }
            // packages from a registry carry its notification address; ones from a repository do not
            match release(version).filter(|_| p.get("notification-url").is_some()) {
                Some(ver) => {
                    let direct = ["require", "require-dev"].iter().any(|t| wanted.get(t).and_then(|x| x.get(name)).is_some());
                    out.deps.push(Dep { dev, direct, ..Dep::new(PACKAGIST, name, ver, path) });
                }
                None => elsewhere.push(name.to_string()),
            }
        }
    }
    if !elsewhere.is_empty() {
        out.unchecked(path, PACKAGIST, "installed from a repository or a branch, not from a release in the package registry", elsewhere);
    }
    if let Some(m) = own {
        out.cover(path, m);
    }
    Ok(())
}

pub fn manifest(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v = json(text)?;
    let mut wants = vec![];
    for (table, dev) in [("require", false), ("require-dev", true)] {
        // names without a vendor are the platform: php, ext-json, lib-curl
        for (name, c) in v.get(table).and_then(|t| t.as_object()).into_iter().flatten().filter(|(n, _)| n.contains('/')) {
            let at = c.as_str().and_then(|c| release(c.trim_start_matches('='))).filter(|v| v.split('.').count() >= 3).map_or(At::Open, |v| At::Exact(v.into()));
            wants.push(Want::new(name, at, dev));
        }
    }
    out.declared(path, PACKAGIST, wants);
    Ok(())
}
