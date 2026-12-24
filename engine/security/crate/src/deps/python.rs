//! Python: poetry, uv, pdm and Pipenv lock files, requirements files, pyproject.toml and Pipfile.

use super::*;

const PYPI: &str = "PyPI";

// ---------------------------------------------------------------------------
// Lock files

fn toml(text: &str) -> Result<toml::Table, String> {
    text.parse::<toml::Table>().map_err(|e| format!("not valid TOML ({})", e.message()))
}

/// poetry.lock, uv.lock, pdm.lock and pylock.toml: an array of packages, each with its source.
pub fn toml_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let t = toml(text)?;
    let list = t.get("package").or(t.get("packages")).and_then(|p| p.as_array());
    if list.is_none() && t.get("metadata").is_none() && t.get("version").is_none() && t.get("lock-version").is_none() {
        return Err("no packages in it".into());
    }
    let list: Vec<&toml::Value> = list.into_iter().flatten().collect();
    let text_of = |p: &toml::Value, k: &str| p.get(k).and_then(|x| x.as_str()).map(String::from);
    let ids: HashMap<String, usize> = list.iter().enumerate().filter_map(|(i, p)| Some((text_of(p, "name")?, i))).collect();
    let mut g = Graph::default();
    let mut folders = vec![dir(path).to_string()];
    for p in &list {
        let Some(name) = text_of(p, "name") else { continue };
        let source = p.get("source");
        let has = |k: &str| source.and_then(|s| s.get(k)).or(p.get(k)).is_some();
        let kind = source.and_then(|s| s.get("type")).and_then(|x| x.as_str()).unwrap_or("");
        // uv writes your own packages as virtual/editable/directory, poetry as a directory source
        let own = ["virtual", "editable", "directory"].iter().find_map(|k| source?.get(k)).and_then(|x| x.as_str());
        let at = if own.is_some() || kind == "directory" || p.get("directory").is_some() || p.get("editable").is_some() {
            At::Own
        } else if matches!(kind, "git" | "url" | "file") || has("git") || has("url") || has("path") || p.get("vcs").is_some() || p.get("archive").is_some() {
            At::Elsewhere
        } else {
            match text_of(p, "version") {
                Some(v) => At::Exact(v),
                None => At::Elsewhere,
            }
        };
        if let Some(folder) = own.and_then(|o| join(dir(path), o)) {
            folders.push(folder);
        }
        let edges = |list: Option<&toml::Value>| -> Vec<usize> { list.and_then(|d| d.as_array()).into_iter().flatten().filter_map(|d| ids.get(d.get("name")?.as_str()?).copied()).collect() };
        let mut kids = edges(p.get("dependencies"));
        for (_, extra) in p.get("optional-dependencies").and_then(|x| x.as_table()).into_iter().flatten() {
            kids.extend(edges(Some(extra)));
        }
        // poetry: category (before 1.5) or groups (2); pdm: groups
        let groups: Vec<&str> = p.get("groups").and_then(|g| g.as_array()).into_iter().flatten().filter_map(|g| g.as_str()).collect();
        let dev = p.get("category").and_then(|x| x.as_str()) == Some("dev") || (!groups.is_empty() && !groups.iter().any(|g| matches!(*g, "main" | "default")));
        if at == At::Own {
            // uv lists what your own package needs, development groups apart
            g.roots.extend(kids.iter().map(|k| (String::new(), *k, false)));
            for (_, group) in p.get("dev-dependencies").and_then(|x| x.as_table()).into_iter().flatten() {
                g.roots.extend(edges(Some(group)).into_iter().map(|k| (String::new(), k, true)));
            }
            kids.clear();
        }
        g.nodes.push(Node { name, at, kids, dev });
    }
    // (uv resolves its workspace; the roots only tell development packages from shipped ones)
    let (shipped, dev) = (g.walk(g.roots.iter().filter(|r| !r.2).map(|r| r.1)), g.walk(g.roots.iter().filter(|r| r.2).map(|r| r.1)));
    for (i, n) in g.nodes.iter_mut().enumerate() {
        n.dev |= dev[i] && !shipped[i];
    }
    g.roots.clear();
    for f in folders {
        if let Some(m) = join(&f, "pyproject.toml").filter(|m| repo.has(m)) {
            out.cover(path, m);
        }
    }
    g.emit(PYPI, path, out);
    Ok(())
}

pub fn pipfile_lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON ({e})"))?;
    let mut elsewhere = vec![];
    for (name, info, dev) in v.as_object().into_iter().flatten().filter(|(section, _)| *section != "_meta").flat_map(|(section, pk)| pk.as_object().into_iter().flatten().map(move |(n, i)| (n, i, section != "default"))) {
        match info.get("version").and_then(|x| x.as_str()).and_then(|v| v.strip_prefix("==")) {
            Some(ver) => out.deps.push(Dep { dev, ..Dep::new(PYPI, name, ver, path) }),
            None if info.get("path").is_some() => {}
            None => elsewhere.push(name.clone()),
        }
    }
    if !elsewhere.is_empty() {
        out.unchecked(path, PYPI, ELSEWHERE, elsewhere);
    }
    if let Some(m) = join(dir(path), "Pipfile").filter(|m| repo.has(m)) {
        out.cover(path, m);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Requirements

/// A version clause list: exact only when it has `==1.2` (no `.*`) or `===1.2`.
fn clauses(s: &str) -> At {
    let s = s.trim().trim_start_matches('(').trim_end_matches(')');
    for c in s.split(',') {
        if let Some(v) = c.trim().strip_prefix("==") {
            let v = v.trim_start_matches('=').trim();
            if !v.is_empty() && !v.contains('*') && v.starts_with(|c: char| c.is_ascii_digit() || c == 'v') {
                return At::Exact(v.trim_start_matches('v').into());
            }
        }
    }
    At::Open
}

/// PEP 508: `name[extras] (clauses) ; marker` or `name @ url`.
fn pep508(s: &str) -> Option<(String, At)> {
    let s = s.trim();
    let n = s.find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))).unwrap_or(s.len());
    if n == 0 {
        return None;
    }
    let (name, mut rest) = (s[..n].to_string(), s[n..].trim_start());
    if rest.starts_with('[') {
        rest = rest.split_once(']')?.1.trim_start();
    }
    if rest.starts_with('@') {
        return Some((name, At::Elsewhere));
    }
    let clause = rest.split(';').next().unwrap_or("").trim();
    if !clause.is_empty() && !clause.starts_with(['=', '<', '>', '~', '!', '(']) {
        return None;
    }
    Some((name, clauses(clause)))
}

/// requirements.txt, requirements-dev.txt, dev-requirements.txt, requirements/base.txt.
pub fn is_requirements(path: &str, name: &str) -> bool {
    name.ends_with(".txt") && (name.starts_with("requirements") || name.ends_with("requirements.txt") || base(dir(path)) == "requirements")
}

/// A requirements file by pip's rules: `\` joins lines, ` #` starts a comment, `-x` is an option.
struct Lines {
    wants: Vec<(String, At)>,
    include: Vec<String>,
    constrain: Vec<String>,
    odd: Vec<String>,
}

fn lines(text: &str) -> Lines {
    let mut out = Lines { wants: vec![], include: vec![], constrain: vec![], odd: vec![] };
    let mut joined = String::new();
    for l in text.lines().chain([""]) {
        if let Some(l) = l.strip_suffix('\\') {
            joined.push_str(l);
            continue;
        }
        joined.push_str(l);
        let whole = std::mem::take(&mut joined);
        let l = whole.split(" #").next().unwrap_or("").split("\t#").next().unwrap_or("").trim();
        if l.is_empty() || l.starts_with('#') {
            continue;
        }
        let option = |names: [&str; 2]| names.iter().find_map(|n| l.strip_prefix(n)).filter(|r| r.starts_with([' ', '=', '\t'])).map(|r| r.trim_start_matches([' ', '=', '\t']).trim().to_string());
        if let Some(f) = option(["--requirement", "-r"]) {
            out.include.push(f);
        } else if let Some(f) = option(["--constraint", "-c"]) {
            out.constrain.push(f);
        } else if let Some(e) = option(["--editable", "-e"]) {
            if e.contains("://") {
                out.odd.push(e.rsplit_once("#egg=").map_or(e.clone(), |x| x.1.into()));
            }
        } else if l.starts_with('-') {
            // an option of pip's own (an index, a hash mode)
        } else {
            // per-requirement options (--hash=...) come after the requirement
            match pep508(l.split(" --").next().unwrap_or(l)) {
                Some(w) => out.wants.push(w),
                None if l.starts_with('.') && !l.ends_with(".whl") && !l.ends_with(".gz") => {} // a folder of yours
                None => out.odd.push(l.to_string()),
            }
        }
    }
    out
}

pub fn requirements(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let dev = {
        let n = base(path);
        ["dev", "test", "lint", "docs"].iter().any(|k| n.split(['-', '_', '.']).any(|s| s == *k || s == format!("{k}s")))
    };
    let (mut wants, mut odd, mut pins) = (vec![], vec![], HashMap::new());
    let mut open = vec![(path.to_string(), text.to_string(), false)];
    let mut seen = BTreeSet::from([path.to_string()]);
    while let Some((file, text, constraint)) = open.pop() {
        let l = lines(&text);
        for (name, at) in l.wants {
            match at {
                At::Exact(v) if constraint => {
                    pins.insert(crate::supply::pypi_norm(&name), v);
                }
                at if !constraint => wants.push(Want::new(name, at, dev)),
                _ => {}
            }
        }
        odd.extend(l.odd);
        for (f, constraint) in l.include.into_iter().map(|f| (f, constraint)).chain(l.constrain.into_iter().map(|f| (f, true))) {
            let Some(p) = join(dir(&file), &f).filter(|_| !f.contains("://")) else {
                odd.push(f);
                continue;
            };
            // an included requirements file that is found on its own is read on its own
            if !seen.insert(p.clone()) || (!constraint && repo.has(&p) && is_requirements(&p, base(&p))) {
                continue;
            }
            match repo.read(&p) {
                Ok(t) => open.push((p, t, constraint)),
                Err(_) => odd.push(f),
            }
        }
    }
    // a constraints file sets the version of what is asked for without one
    for w in wants.iter_mut().filter(|w| w.at == At::Open) {
        if let Some(v) = pins.get(&crate::supply::pypi_norm(&w.name)) {
            w.at = At::Exact(v.clone());
        }
    }
    out.declared(path, PYPI, wants);
    if !odd.is_empty() {
        out.unchecked(path, PYPI, ELSEWHERE, odd);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Manifests

/// An entry of a poetry or Pipfile table: "1.2.3", "==1.2.3", "*", {version = ".."}, {git = ".."}.
/// A bare "1.2.3" is exact for poetry; a Pipfile writes "==1.2.3".
fn table_entry(v: &toml::Value) -> At {
    let get = |k: &str| v.get(k);
    if get("path").is_some() {
        return At::Own;
    }
    if get("git").is_some() || get("url").is_some() || get("file").is_some() {
        return At::Elsewhere;
    }
    let Some(s) = v.as_str().or_else(|| get("version")?.as_str()) else { return At::Open };
    let s = s.trim();
    if !s.is_empty() && !s.contains('*') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'+' | b'-')) && s.starts_with(|c: char| c.is_ascii_digit()) {
        return At::Exact(s.into());
    }
    clauses(s)
}

pub fn pipfile(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let t = toml(text)?;
    let wants = t.iter().filter(|(k, _)| !matches!(k.as_str(), "source" | "requires" | "scripts" | "pipenv" | "pipfile")).flat_map(|(k, v)| v.as_table().into_iter().flatten().map(move |(n, v)| Want::new(n, table_entry(v), k != "packages"))).collect();
    out.declared(path, PYPI, wants);
    Ok(())
}

pub fn pyproject(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let t = toml(text)?;
    let at = |keys: &[&str]| keys.iter().try_fold(None::<&toml::Value>, |v, k| Some(Some(match v { None => t.get(*k)?, Some(v) => v.get(k)? }))).flatten();
    let mut wants = vec![];
    let mut list = |v: Option<&toml::Value>, dev: bool| wants.extend(v.and_then(|x| x.as_array()).into_iter().flatten().filter_map(|s| pep508(s.as_str()?)).map(|(n, a)| Want::new(n, a, dev)));
    list(at(&["project", "dependencies"]), false);
    for (group, v) in at(&["project", "optional-dependencies"]).and_then(|x| x.as_table()).into_iter().flatten() {
        list(Some(v), matches!(group.as_str(), "dev" | "test" | "tests" | "docs" | "lint"));
    }
    for keys in [&["dependency-groups"][..], &["tool", "pdm", "dev-dependencies"]] {
        for (_, v) in at(keys).and_then(|x| x.as_table()).into_iter().flatten() {
            list(Some(v), true);
        }
    }
    list(at(&["tool", "uv", "dev-dependencies"]), true);
    let mut table = |v: Option<&toml::Value>, dev: bool| wants.extend(v.and_then(|x| x.as_table()).into_iter().flatten().filter(|(n, _)| *n != "python").map(|(n, v)| Want::new(n, table_entry(v), dev)));
    table(at(&["tool", "poetry", "dependencies"]), false);
    table(at(&["tool", "poetry", "dev-dependencies"]), true);
    for (_, g) in at(&["tool", "poetry", "group"]).and_then(|x| x.as_table()).into_iter().flatten() {
        table(g.get("dependencies"), true);
    }
    // uv: where a dependency comes from is written apart
    if let Some(src) = at(&["tool", "uv", "sources"]).and_then(|x| x.as_table()) {
        for w in &mut wants {
            if let Some(s) = src.get(&w.name) {
                w.at = if s.get("workspace").is_some() || s.get("path").is_some() { At::Own } else if s.get("index").is_some() { w.at.clone() } else { At::Elsewhere };
            }
        }
    }
    out.declared(path, PYPI, wants);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requirement_lines() {
        let l = lines("# c\nA==1.0 \\\n    --hash=sha256:00\nb[x,y]==2.0 ; python_version > '3'  # why\nc>=1,==1.5\nd==1.*\ne @ https://h/e.whl\n-e git+https://h/f.git#egg=f\n-e .\n./own\n--index-url https://h\n-r more.txt\n-c=pins.txt\ng\n");
        let x = |v: &str| At::Exact(v.into());
        assert_eq!(l.wants, vec![("A".into(), x("1.0")), ("b".into(), x("2.0")), ("c".into(), x("1.5")), ("d".into(), At::Open), ("e".into(), At::Elsewhere), ("g".into(), At::Open)]);
        assert_eq!((l.include, l.constrain, l.odd), (vec!["more.txt".to_string()], vec!["pins.txt".to_string()], vec!["f".to_string()]));
    }

    #[test]
    fn which_files_are_requirements() {
        for (p, yes) in [("requirements.txt", true), ("requirements-dev.txt", true), ("dev-requirements.txt", true), ("requirements/base.txt", true), ("notes.txt", false), ("robots.txt", false)] {
            assert_eq!(is_requirements(p, base(p)), yes, "{p}");
        }
    }

    #[test]
    fn manifest_versions() {
        let v = |s: &str| table_entry(&format!("x = {s}").parse::<toml::Table>().unwrap()["x"]);
        assert_eq!(v("\"1.2.3\""), At::Exact("1.2.3".into()));
        assert_eq!(v("\"==1.2.3\""), At::Exact("1.2.3".into()));
        assert_eq!(v("{version = \"1.2.3\", extras = [\"a\"]}"), At::Exact("1.2.3".into()));
        assert_eq!((v("\"^1.2\""), v("\"*\""), v("{git = \"https://h\"}"), v("{path = \"../a\"}")), (At::Open, At::Open, At::Elsewhere, At::Own));
    }
}
