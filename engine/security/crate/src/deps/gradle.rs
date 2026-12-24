//! Gradle: dependency lock files, version catalogs, and the `dependencies` blocks of build scripts.
//!
//! A build script is a program (Groovy or Kotlin), so without a lock file only what it writes
//! out plainly is read: coordinates in strings, the map notation, catalog entries, and versions
//! held in a variable that is set once. The rest is reported as not checked.

use super::*;

const MAVEN: &str = "Maven";

/// gradle.lockfile: `group:artifact:version=configuration,...`; the older one-file-per-configuration
/// format (gradle/dependency-locks/<configuration>.lockfile) has the coordinates alone.
pub fn lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let per_configuration = base(dir(path)) == "dependency-locks";
    let build = base(path).starts_with("buildscript-");
    for (i, l) in text.lines().map(str::trim).enumerate() {
        if l.is_empty() || l.starts_with('#') || l.starts_with("empty=") {
            continue;
        }
        let (id, uses) = l.split_once('=').unwrap_or((l, base(path).trim_end_matches(".lockfile")));
        let [group, artifact, version] = id.split(':').collect::<Vec<_>>()[..] else { return Err(format!("line {}: not group:artifact:version", i + 1)) };
        let dev = build || uses.split(',').all(for_tests);
        out.deps.push(Dep { dev, ..Dep::new(MAVEN, &format!("{group}:{artifact}"), version, path) });
    }
    let folder = if per_configuration { dir(dir(dir(path))) } else { dir(path) };
    if !build {
        for name in ["build.gradle", "build.gradle.kts"] {
            if let Some(m) = join(folder, name).filter(|m| repo.has(m)) {
                out.cover(path, m);
            }
        }
    }
    Ok(())
}

/// testImplementation, androidTestImplementation, testRuntimeClasspath, ...
fn for_tests(configuration: &str) -> bool {
    configuration.starts_with("test") || configuration.contains("Test")
}

/// A version Gradle takes as it is: not 1.+, a range, or latest.release.
fn exact(v: &str) -> At {
    let v = v.trim().trim_end_matches("!!");
    if v.is_empty() || v.contains(['+', '[', ']', '(', ')', ',', '$', ' ']) || v.starts_with("latest.") { At::Open } else { At::Exact(v.into()) }
}

// ---------------------------------------------------------------------------
// Version catalogs

/// Accessor (`log4j.core` for the alias log4j-core) -> what it stands for.
struct Catalog {
    file: String,
    libraries: BTreeMap<String, Want>,
    bundles: BTreeMap<String, Vec<String>>,
}

fn accessor(alias: &str) -> String {
    alias.replace(['-', '_'], ".")
}

fn catalog(text: &str, file: &str) -> Result<Catalog, String> {
    let t: toml::Table = text.parse().map_err(|e: toml::de::Error| format!("not valid TOML ({})", e.message()))?;
    let versions = t.get("versions").and_then(|v| v.as_table());
    // "1.2.3", or a rich version: strictly / require / prefer
    let version = |v: &toml::Value| -> At {
        let s = v.as_str().or_else(|| ["strictly", "require", "prefer"].iter().find_map(|k| v.get(k)?.as_str()));
        s.map_or(At::Open, exact)
    };
    let mut libraries = BTreeMap::new();
    for (alias, l) in t.get("libraries").and_then(|v| v.as_table()).into_iter().flatten() {
        let get = |k: &str| l.get(k).and_then(|x| x.as_str());
        let short: Vec<&str> = l.as_str().map(|s| s.split(':').collect()).unwrap_or_default();
        let (name, at) = match short[..] {
            [g, a, v] => (format!("{g}:{a}"), exact(v)),
            _ => {
                let Some(name) = get("module").map(String::from).or_else(|| Some(format!("{}:{}", get("group")?, get("name")?))) else { continue };
                let by_ref = l.get("version").and_then(|v| v.get("ref")).and_then(|r| r.as_str());
                let at = match by_ref {
                    Some(r) => versions.and_then(|v| v.get(r)).map_or(At::Open, version),
                    None => l.get("version").map_or(At::Open, version),
                };
                (name, at)
            }
        };
        libraries.insert(accessor(alias), Want::new(name, at, false));
    }
    let bundles = t.get("bundles").and_then(|v| v.as_table()).into_iter().flatten().map(|(k, v)| (accessor(k), v.as_array().into_iter().flatten().filter_map(|x| x.as_str()).map(accessor).collect())).collect();
    Ok(Catalog { file: file.into(), libraries, bundles })
}

// ---------------------------------------------------------------------------
// Build scripts

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Word(String),
    /// contents, and whether `$name` in it is filled in
    Str(String, bool),
    Punct(char),
    Line,
}

fn tokens(text: &str) -> Vec<Tok> {
    let c: Vec<char> = text.chars().collect();
    let at = |i: usize, s: &str| s.chars().enumerate().all(|(k, x)| c.get(i + k) == Some(&x));
    let mut out = vec![];
    let mut i = 0;
    while i < c.len() {
        let x = c[i];
        if at(i, "//") {
            while i < c.len() && c[i] != '\n' {
                i += 1;
            }
        } else if at(i, "/*") {
            while i < c.len() && !at(i, "*/") {
                i += 1;
            }
            i += 2;
        } else if x == '"' || x == '\'' {
            let q: String = if at(i, &x.to_string().repeat(3)) { x.to_string().repeat(3) } else { x.to_string() };
            i += q.len();
            let mut s = String::new();
            while i < c.len() && !at(i, &q) && (q.len() == 3 || c[i] != '\n') {
                if c[i] == '\\' {
                    i += 1;
                }
                s.extend(c.get(i));
                i += 1;
            }
            i += q.len();
            out.push(Tok::Str(s, x == '"'));
        } else if x.is_alphabetic() || x == '_' {
            let from = i;
            while i < c.len() && (c[i].is_alphanumeric() || c[i] == '_' || (c[i] == '.' && c.get(i + 1).is_some_and(|n| n.is_alphabetic() || *n == '_'))) {
                i += 1;
            }
            out.push(Tok::Word(c[from..i].iter().collect()));
        } else {
            if x == '\n' {
                out.push(Tok::Line);
            } else if !x.is_whitespace() {
                out.push(Tok::Punct(x));
            }
            i += 1;
        }
    }
    out
}

/// `rootProject.ext.foo`, `project.foo` and `foo` are one variable; `versions.foo` is another.
fn variable(name: &str) -> &str {
    let mut n = name;
    while let Some(r) = ["rootProject.", "project.", "ext.", "extra.", "this."].iter().find_map(|p| n.strip_prefix(p)) {
        n = r;
    }
    n
}

/// `name = "literal"` anywhere in a script, each name with every value it is given.
fn assignments(t: &[Tok]) -> BTreeMap<String, BTreeSet<String>> {
    let mut out: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for w in t.windows(3) {
        if let [Tok::Word(n), Tok::Punct('='), v] = w {
            let v = match v {
                Tok::Str(s, fill) if !(*fill && s.contains('$')) => s.clone(),
                _ => String::new(), // set to something only the build knows
            };
            out.entry(variable(n).into()).or_default().insert(v);
        }
    }
    out
}

/// Values of variables, nearest file first; a name set twice, or to an expression, has none.
struct Vars(Vec<BTreeMap<String, BTreeSet<String>>>);

impl Vars {
    fn get(&self, name: &str) -> Option<&str> {
        let values = self.0.iter().find_map(|m| m.get(variable(name)))?;
        values.iter().next().filter(|v| values.len() == 1 && !v.is_empty()).map(|s| s.as_str())
    }

    /// Fill in `$name` and `${name}`; what is not known stays, and so makes no exact version.
    fn fill(&self, s: &str) -> String {
        let mut out = String::new();
        let mut rest = s;
        while let Some(i) = rest.find('$') {
            out.push_str(&rest[..i]);
            let after = &rest[i + 1..];
            let (name, next) = match after.strip_prefix('{').and_then(|b| b.split_once('}')) {
                Some((n, next)) => (n, next),
                None => after.split_at(after.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(after.len())),
            };
            match self.get(name) {
                Some(v) => out.push_str(v),
                None => out.push('$'),
            }
            rest = next;
        }
        out + rest
    }
}

/// One dependency a script declares.
enum Decl {
    Coordinates(String),
    Accessor(String),
    Unknown(String),
}

/// The statements of a `dependencies { }` block starting at `i` (just inside the brace).
fn block(t: &[Tok], mut i: usize, vars: &Vars, out: &mut Vec<(String, Decl)>) -> usize {
    while i < t.len() {
        match &t[i] {
            Tok::Punct('}') => return i + 1,
            Tok::Word(w) => {
                let from = i;
                let (mut paren, mut brace) = (0i32, 0i32);
                let mut parts: Vec<&Tok> = vec![];
                i += 1;
                let nested = matches!(w.as_str(), "if" | "else" | "for");
                while i < t.len() {
                    match &t[i] {
                        Tok::Punct('{') if nested && paren == 0 => {
                            i = block(t, i + 1, vars, out);
                            break;
                        }
                        Tok::Punct('(' | '[') => paren += 1,
                        Tok::Punct(')' | ']') => paren -= 1,
                        Tok::Punct('{') => brace += 1,
                        Tok::Punct('}') if brace == 0 => break,
                        Tok::Punct('}') => brace -= 1,
                        // a call goes on after a comma: implementation 'a:b:1', <line> 'c:d:2'
                        Tok::Line | Tok::Punct(';') if paren <= 0 && brace == 0 && t[i - 1] != Tok::Punct(',') => break,
                        x if brace == 0 && *x != Tok::Line => parts.push(x),
                        _ => {}
                    }
                    i += 1;
                }
                if !nested && i > from + 1 {
                    statement(w, &parts, vars, out);
                }
            }
            _ => i += 1,
        }
    }
    i
}

fn statement(configuration: &str, parts: &[&Tok], vars: &Vars, out: &mut Vec<(String, Decl)>) {
    let mut push = |d: Decl| out.push((configuration.to_string(), d));
    let value = |s: &str, fill: bool| if fill { vars.fill(s) } else { s.to_string() };
    // group: 'g', name: 'a', version: 'v'  (Groovy)   group = "g", name = "a", version = "v"  (Kotlin)
    let named = |k: &str| {
        parts.windows(3).find_map(|w| match w {
            [Tok::Word(n), Tok::Punct(':' | '='), v] if n == k => Some(match v {
                Tok::Str(s, f) => value(s, *f),
                Tok::Word(v) => vars.get(v).unwrap_or("").to_string(),
                _ => String::new(),
            }),
            _ => None,
        })
    };
    if let (Some(g), Some(a)) = (named("group"), named("name")) {
        return push(Decl::Coordinates(format!("{g}:{a}:{}", named("version").unwrap_or_default())));
    }
    let mut call = "";
    for (i, p) in parts.iter().enumerate() {
        match p {
            Tok::Word(w) => {
                call = w;
                let called = matches!(parts.get(i + 1), Some(Tok::Punct('(')));
                if !called && w.contains('.') {
                    push(Decl::Accessor(w.clone()));
                } else if called && w.contains('.') && w.ends_with(".get") {
                    push(Decl::Accessor(w.trim_end_matches(".get").into()));
                }
            }
            Tok::Str(s, f) => match call {
                // your own modules and files, and BOMs, which hold no code
                "project" | "files" | "fileTree" | "platform" | "enforcedPlatform" | "mavenBom" | "exclude" => {}
                "kotlin" => push(Decl::Unknown(format!("org.jetbrains.kotlin:kotlin-{s}"))),
                _ => {
                    let v = value(s, *f);
                    if v.matches(':').count() >= 1 && !v.starts_with(':') {
                        push(Decl::Coordinates(v));
                    }
                }
            },
            _ => {}
        }
    }
}

/// Every build script and catalog no lock file answers for.
pub fn read(repo: &Repo, covered: &BTreeSet<String>, out: &mut Found) {
    let mut catalogs = vec![];
    for f in repo.files.iter().filter(|f| f.ends_with(".versions.toml")) {
        match repo.read(f).and_then(|t| catalog(&t, f)) {
            Ok(c) => catalogs.push(c),
            Err(why) => out.unchecked(f, MAVEN, format!("cannot be read: {why}"), []),
        }
    }
    let script = |f: &str| (f.ends_with(".gradle") || f.ends_with(".gradle.kts")) && !base(f).starts_with("settings.");
    let mut used: BTreeSet<(String, String)> = BTreeSet::new();
    for f in repo.files.iter().filter(|f| script(f) && !covered.contains(*f)) {
        let text = match repo.read(f) {
            Ok(t) => t,
            Err(why) => {
                out.unchecked(f, MAVEN, format!("cannot be read: {why}"), []);
                continue;
            }
        };
        let t = tokens(&text);
        // variables of this script, then of the scripts and gradle.properties above it
        let mut vars = Vars(vec![assignments(&t)]);
        let mut up = Some(dir(f));
        while let Some(d) = up {
            for n in ["build.gradle", "build.gradle.kts"] {
                if let Some(s) = join(d, n).filter(|p| p != f && repo.has(p)).and_then(|p| repo.read(&p).ok()) {
                    vars.0.push(assignments(&tokens(&s)));
                }
            }
            if let Some(s) = join(d, "gradle.properties").filter(|p| repo.has(p)).and_then(|p| repo.read(&p).ok()) {
                vars.0.push(s.lines().filter(|l| !l.trim_start().starts_with(['#', '!'])).filter_map(|l| l.split_once('=')).map(|(k, v)| (k.trim().to_string(), BTreeSet::from([v.trim().to_string()]))).collect());
            }
            up = if d.is_empty() { None } else { Some(dir(d)) };
        }
        let mut found = vec![];
        for i in 0..t.len() {
            if t[i] == Tok::Word("dependencies".into()) && t[i + 1..].iter().find(|x| **x != Tok::Line) == Some(&Tok::Punct('{')) {
                let open = i + 1 + t[i + 1..].iter().position(|x| *x == Tok::Punct('{')).unwrap_or(0);
                block(&t, open + 1, &vars, &mut found);
            }
        }
        let mut wants = vec![];
        for (configuration, d) in found {
            if matches!(configuration.as_str(), "constraints" | "modules" | "components" | "imports") {
                continue;
            }
            // classpath: what the build itself runs with
            let dev = for_tests(&configuration) || configuration == "classpath";
            match d {
                Decl::Unknown(n) => wants.push(Want::new(n, At::Open, dev)),
                Decl::Coordinates(c) => {
                    let c = c.split('@').next().unwrap_or("");
                    let p: Vec<&str> = c.split(':').collect();
                    wants.push(Want::new(format!("{}:{}", p[0], p[1]).replace('$', "?"), if p[0].contains('$') || p[1].contains('$') { At::Open } else { p.get(2).map_or(At::Open, |v| exact(v)) }, dev));
                }
                Decl::Accessor(a) => {
                    let Some((lib, rest)) = a.split_once('.') else { continue };
                    let Some(cat) = catalogs.iter().find(|c| base(&c.file).trim_end_matches(".versions.toml") == lib) else {
                        // libs without a catalog here (one from a plugin or another build); other
                        // dotted words are code: project.dependencies, rootProject.x
                        if lib == "libs" {
                            wants.push(Want::new(a, At::Open, dev));
                        }
                        continue;
                    };
                    let names = match rest.strip_prefix("bundles.") {
                        Some(b) => cat.bundles.get(b).cloned().unwrap_or_default(),
                        None => vec![rest.to_string()],
                    };
                    for n in names {
                        let Some(w) = cat.libraries.get(&n) else { continue };
                        used.insert((cat.file.clone(), n));
                        match &w.at {
                            At::Exact(v) => out.deps.push(Dep { dev, direct: true, declared_in: vec![f.clone()], ..Dep::new(MAVEN, &w.name, v, &cat.file) }),
                            _ => wants.push(Want { dev, ..w.clone() }),
                        }
                    }
                }
            }
        }
        out.declared(f, MAVEN, wants);
    }
    // catalog entries no script here names plainly (a plugin of the build may use them)
    for c in catalogs {
        let locked = out.covers.keys().any(|l| l.ends_with(".lockfile"));
        let rest = c.libraries.into_iter().filter(|(n, _)| !locked && !used.contains(&(c.file.clone(), n.clone()))).map(|(_, w)| w).collect();
        out.declared(&c.file, MAVEN, rest);
        if used.iter().any(|u| u.0 == c.file) {
            out.unchecked(&c.file, MAVEN, DIRECT_ONLY, []);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strings_comments_and_variables() {
        let t = tokens("val v = \"1.0\" // x = \"2\"\n/* v = \"3\" */ ext.w = 'a$b'\n");
        let vars = Vars(vec![assignments(&t)]);
        assert_eq!(vars.fill("a:b:$v"), "a:b:1.0");
        assert_eq!(vars.fill("a:b:${rootProject.ext.w}"), "a:b:a$b");
        assert_eq!(vars.fill("a:b:${versions.v}-x"), "a:b:$-x");
        let twice = Vars(vec![assignments(&tokens("v = '1'\nv = '2'\n"))]);
        assert_eq!(twice.get("v"), None);
    }

    #[test]
    fn versions_that_move_are_not_exact() {
        for v in ["1.+", "[1.0,2.0)", "latest.release", "", "$"] {
            assert_eq!(exact(v), At::Open, "{v}");
        }
        assert_eq!(exact("1.2.3!!"), At::Exact("1.2.3".into()));
    }
}
