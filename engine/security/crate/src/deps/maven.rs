//! Maven: the effective dependencies of every pom.xml, as far as the repository itself decides them.
//!
//! Parents, properties, dependencyManagement and BOM imports are followed inside the repository.
//! A version that a parent or BOM from outside sets is reported as unknown, never guessed.

use super::*;
use roxmltree::{Document, Node as Xml};
use std::cell::RefCell;
use std::rc::Rc;

const MAVEN: &str = "Maven";
const DIRECT: &str = "Maven has no lock file: only the dependencies written in the pom files were checked, not the packages they pull in";

/// group:artifact:version, as written (properties not filled in).
#[derive(Debug, Clone, Default)]
struct Gav {
    group: Option<String>,
    artifact: String,
    version: Option<String>,
}

#[derive(Debug, Clone)]
struct Entry {
    gav: Gav,
    /// type and classifier: part of what dependencyManagement matches on
    kind: (String, String),
    scope: Option<String>,
    /// the pom that writes it
    file: String,
}

#[derive(Debug, Default)]
struct Pom {
    gav: Gav,
    parent: Option<(Gav, Option<String>)>,
    props: BTreeMap<String, String>,
    managed: Vec<Entry>,
    deps: Vec<Entry>,
    /// each profile: its properties and dependencies
    profiles: Vec<(BTreeMap<String, String>, Vec<Entry>, Vec<Entry>)>,
}

fn child<'a, 'i>(n: Xml<'a, 'i>, name: &str) -> Option<Xml<'a, 'i>> {
    n.children().find(|c| c.tag_name().name() == name)
}

fn text(n: Xml, name: &str) -> Option<String> {
    child(n, name).map(|c| c.children().filter_map(|t| t.text().filter(|_| t.is_text())).collect::<String>().trim().to_string())
}

fn gav(n: Xml) -> Gav {
    Gav { group: text(n, "groupId").filter(|s| !s.is_empty()), artifact: text(n, "artifactId").unwrap_or_default(), version: text(n, "version").filter(|s| !s.is_empty()) }
}

fn entries(n: Option<Xml>, file: &str) -> Vec<Entry> {
    n.and_then(|n| child(n, "dependencies"))
        .into_iter()
        .flat_map(|d| d.children().filter(|c| c.tag_name().name() == "dependency"))
        .map(|d| Entry { gav: gav(d), kind: (text(d, "type").unwrap_or_else(|| "jar".into()), text(d, "classifier").unwrap_or_default()), scope: text(d, "scope"), file: file.into() })
        .collect()
}

fn props(n: Xml) -> BTreeMap<String, String> {
    child(n, "properties").into_iter().flat_map(|p| p.children().filter(|c| c.is_element())).map(|c| (c.tag_name().name().to_string(), c.text().unwrap_or("").trim().to_string())).collect()
}

fn parse(text_: &str, file: &str) -> Result<Pom, String> {
    let doc = Document::parse(text_).map_err(|e| format!("not valid XML ({e})"))?;
    let p = doc.root_element();
    if p.tag_name().name() != "project" {
        return Err("not a Maven project".into());
    }
    let parent = child(p, "parent").map(|n| (gav(n), text(n, "relativePath")));
    let profiles = child(p, "profiles").into_iter().flat_map(|n| n.children().filter(|c| c.tag_name().name() == "profile")).map(|n| (props(n), entries(child(n, "dependencyManagement"), file), entries(Some(n), file))).collect();
    Ok(Pom { gav: gav(p), parent, props: props(p), managed: entries(child(p, "dependencyManagement"), file), deps: entries(Some(p), file), profiles })
}

/// A pom with everything it inherits inside the repository.
#[derive(Debug, Clone, Default)]
struct Model {
    /// property -> (value, the pom that sets it); the child's wins
    props: BTreeMap<String, (String, String)>,
    managed: Vec<Entry>,
    deps: Vec<Entry>,
    /// the first parent that is not in this repository
    outside: Option<String>,
}

struct Reactor {
    poms: BTreeMap<String, Pom>,
    models: RefCell<HashMap<String, Rc<Model>>>,
}

/// Fill in `${..}`. Gives the value and, when all of it is one property, the pom that sets it.
fn fill(s: &str, props: &BTreeMap<String, (String, String)>, depth: usize) -> Result<(String, Option<String>), String> {
    let Some(start) = s.find("${") else { return Ok((s.to_string(), None)) };
    let end = s[start..].find('}').map(|e| start + e).ok_or_else(|| s.to_string())?;
    let key = &s[start + 2..end];
    let (value, file) = props.get(key).filter(|_| depth < 20).ok_or_else(|| key.to_string())?;
    let (value, deeper) = fill(value, props, depth + 1)?;
    if start == 0 && end + 1 == s.len() {
        return Ok((value, Some(deeper.unwrap_or_else(|| file.clone()))));
    }
    let (rest, _) = fill(&s[end + 1..], props, depth)?;
    Ok((format!("{}{value}{rest}", &s[..start]), None))
}

impl Reactor {
    /// The pom of this repository a parent reference points to: relativePath first, then by name.
    fn parent(&self, path: &str) -> Option<String> {
        let (g, rel) = self.poms.get(path)?.parent.as_ref()?;
        let names = |p: &str| {
            let q = &self.poms[p];
            q.gav.artifact == g.artifact && self.group(p) == g.group
        };
        let near = match rel.as_deref() {
            Some("") => None,
            Some(r) => join(dir(path), r).map(|p| if p.ends_with(".xml") { p } else { join(&p, "pom.xml").unwrap_or(p) }),
            None => join(dir(path), "../pom.xml"),
        };
        // Maven takes the file next door only when it is the version asked for
        let same = |p: &str| self.version(p) == g.version || [self.version(p), g.version.clone()].iter().flatten().any(|v| v.contains("${"));
        near.filter(|p| p != path && self.poms.contains_key(p) && names(p) && same(p)).or_else(|| self.poms.keys().find(|p| *p != path && names(p) && self.version(p) == g.version).cloned())
    }

    fn group(&self, path: &str) -> Option<String> {
        let p = &self.poms[path];
        p.gav.group.clone().or_else(|| p.parent.as_ref()?.0.group.clone())
    }

    fn version(&self, path: &str) -> Option<String> {
        let p = &self.poms[path];
        p.gav.version.clone().or_else(|| p.parent.as_ref()?.0.version.clone())
    }

    fn model(&self, path: &str) -> Rc<Model> {
        if let Some(m) = self.models.borrow().get(path) {
            return m.clone();
        }
        let m = Rc::new(self.build(path));
        self.models.borrow_mut().insert(path.into(), m.clone());
        m
    }

    fn build(&self, path: &str) -> Model {
        let mut chain = vec![path.to_string()];
        while let Some(up) = self.parent(chain.last().unwrap()) {
            if chain.contains(&up) {
                break;
            }
            chain.push(up);
        }
        let mut m = Model::default();
        let top = &self.poms[chain.last().unwrap()];
        m.outside = top.parent.as_ref().map(|(g, _)| format!("{}:{}:{}", g.group.as_deref().unwrap_or("?"), g.artifact, g.version.as_deref().unwrap_or("?")));
        for file in &chain {
            let p = &self.poms[file];
            for (k, v) in &p.props {
                m.props.entry(k.clone()).or_insert_with(|| (v.clone(), file.clone()));
            }
            m.managed.extend(p.managed.iter().cloned());
            for d in &p.deps {
                // a child's own entry replaces the one it inherits
                if !m.deps.iter().any(|h| h.file != *file && h.kind == d.kind && h.gav.group == d.gav.group && h.gav.artifact == d.gav.artifact) {
                    m.deps.push(d.clone());
                }
            }
        }
        // what Maven calls project.*, seen from the child
        let own = &self.poms[path];
        let mut set = |k: &str, v: Option<String>| {
            if let Some(v) = v {
                for pre in ["project.", "pom.", ""] {
                    m.props.entry(format!("{pre}{k}")).or_insert_with(|| (v.clone(), path.to_string()));
                }
            }
        };
        set("groupId", self.group(path));
        set("artifactId", Some(own.gav.artifact.clone()));
        set("version", self.version(path));
        set("parent.groupId", own.parent.as_ref().and_then(|p| p.0.group.clone()));
        set("parent.version", own.parent.as_ref().and_then(|p| p.0.version.clone()));
        m
    }

    /// Is this group:artifact one of the repository's own modules?
    fn own(&self, group: &str, artifact: &str) -> Option<&String> {
        self.poms.keys().find(|p| self.poms[*p].gav.artifact == artifact && (self.group(p).as_deref() == Some(group) || self.group(p).is_some_and(|g| g.contains("${"))))
    }

    /// The managed version and scope of a dependency: the pom's own list, then the BOMs it imports.
    fn managed(&self, m: &Model, name: &(String, String), kind: &(String, String), depth: usize) -> Result<(String, String, Option<String>), String> {
        let of = |e: &Entry| -> Option<(String, String)> { Some((fill(e.gav.group.as_deref()?, &m.props, 0).ok()?.0, fill(&e.gav.artifact, &m.props, 0).ok()?.0)) };
        let mut boms = vec![];
        for e in &m.managed {
            if e.scope.as_deref() == Some("import") {
                boms.push(e);
            } else if e.kind == *kind && (e.gav.artifact == name.1 || e.gav.artifact.contains("${")) && of(e).as_ref() == Some(name) {
                let Some(v) = &e.gav.version else { break };
                let (v, from) = fill(v, &m.props, 0).map_err(|k| format!("its version is ${{{k}}}, which no pom in this repository sets outside a profile"))?;
                return Ok((v, from.unwrap_or_else(|| e.file.clone()), e.scope.clone()));
            }
        }
        // a parent from outside may manage it too, and wins over a BOM; so does an earlier BOM
        let mut outside: Vec<String> = m.outside.iter().cloned().collect();
        for b in boms {
            let Some((g, a)) = of(b) else { continue };
            match self.own(&g, &a).filter(|_| depth < 10) {
                Some(file) if outside.is_empty() => match self.managed(&self.model(file), name, kind, depth + 1) {
                    Err(e) if e == NOWHERE => {}
                    r => return r,
                },
                Some(_) => {}
                None => outside.push(format!("{g}:{a}:{}", b.gav.version.as_deref().and_then(|v| fill(v, &m.props, 0).ok()).map_or("?".into(), |v| v.0))),
            }
        }
        if outside.is_empty() { Err(NOWHERE.into()) } else { Err(format!("its version is set outside this repository, by {}", outside.join(" or "))) }
    }

    fn resolve(&self, path: &str, m: &Model, deps: &[Entry], out: &mut Found, unknown: &mut BTreeMap<String, BTreeSet<String>>) {
        for e in deps {
            let written = format!("{}:{}", e.gav.group.as_deref().unwrap_or("?"), e.gav.artifact);
            let name = e.gav.group.as_deref().ok_or(String::new()).and_then(|g| Ok((fill(g, &m.props, 0)?.0, fill(&e.gav.artifact, &m.props, 0)?.0)));
            let Ok(name) = name else {
                unknown.entry("its name uses a property no pom in this repository sets outside a profile".into()).or_default().insert(written);
                continue;
            };
            if self.own(&name.0, &name.1).is_some() {
                continue;
            }
            let full = format!("{}:{}", name.0, name.1);
            let managed = self.managed(m, &name, &e.kind, 0);
            let scope = e.scope.clone().or_else(|| managed.as_ref().ok().and_then(|x| x.2.clone()));
            let found = match &e.gav.version {
                Some(v) => fill(v, &m.props, 0).map(|(v, from)| (v, from.unwrap_or_else(|| e.file.clone()))).map_err(|k| match &m.outside {
                    Some(p) => format!("its version is ${{{k}}}, which no pom in this repository sets outside a profile (the parent {p} may)"),
                    None => format!("its version is ${{{k}}}, which no pom in this repository sets outside a profile"),
                }),
                None => managed.map(|x| (x.0, x.1)),
            };
            // [1.2.3] is exactly 1.2.3; other brackets are ranges
            let found = found.and_then(|(v, from)| {
                let one = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')).filter(|x| !x.contains(',')).unwrap_or(&v).trim().to_string();
                if one.is_empty() || one.contains(['[', ']', '(', ')', ',']) || matches!(one.as_str(), "LATEST" | "RELEASE") { Err("its version is a range".into()) } else { Ok((one, from)) }
            });
            match found {
                _ if scope.as_deref() == Some("system") => {
                    unknown.entry(ELSEWHERE.into()).or_default().insert(full);
                }
                Ok((v, from)) => {
                    let mut d = Dep::new(MAVEN, &full, &v, &from);
                    d.dev = scope.as_deref() == Some("test");
                    d.direct = true;
                    if from != path {
                        d.declared_in = vec![path.into()];
                    }
                    out.deps.push(d);
                }
                Err(why) => {
                    unknown.entry(why).or_default().insert(full);
                }
            }
        }
    }
}

const NOWHERE: &str = "no version is written for it in this repository";

pub fn read(repo: &Repo, out: &mut Found) {
    let mut poms = BTreeMap::new();
    for f in repo.below("", "pom.xml") {
        match repo.read(f).and_then(|t| parse(&t, f)) {
            Ok(p) => {
                poms.insert(f.clone(), p);
            }
            Err(why) => out.unchecked(f, MAVEN, format!("cannot be read: {why}"), []),
        }
    }
    let r = Reactor { poms, models: Default::default() };
    for (path, pom) in &r.poms {
        let m = r.model(path);
        let mut unknown = BTreeMap::new();
        let before = out.deps.len();
        r.resolve(path, &m, &m.deps, out, &mut unknown);
        for (props, managed, deps) in &pom.profiles {
            let mut with = Model::clone(&m);
            with.props.extend(props.iter().map(|(k, v)| (k.clone(), (v.clone(), path.clone()))));
            with.managed.splice(0..0, managed.iter().cloned());
            r.resolve(path, &with, deps, out, &mut unknown);
        }
        for (why, names) in unknown {
            out.unchecked(path, MAVEN, why, names);
        }
        if out.deps.len() > before {
            out.unchecked(path, MAVEN, DIRECT, []);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn properties_are_followed_and_say_where_they_are_set() {
        let p = |k: &str, v: &str, f: &str| (k.to_string(), (v.to_string(), f.to_string()));
        let props: BTreeMap<_, _> = [p("a", "${b}", "x"), p("b", "1.2", "y"), p("loop", "${loop}", "x")].into();
        assert_eq!(fill("${a}", &props, 0), Ok(("1.2".into(), Some("y".into()))));
        assert_eq!(fill("${a}.3-${b}", &props, 0), Ok(("1.2.3-1.2".into(), None)));
        assert_eq!(fill("${none}", &props, 0), Err("none".into()));
        assert!(fill("${loop}", &props, 0).is_err());
    }
}
