//! NuGet: packages.lock.json, project files with central versions, and packages.config.

use super::*;
use roxmltree::{Document, Node as Xml};

const NUGET: &str = "NuGet";

fn project(name: &str) -> bool {
    [".csproj", ".fsproj", ".vbproj"].iter().any(|e| name.to_ascii_lowercase().ends_with(e))
}

/// {"dependencies": {"net8.0": {"Pkg": {"type": "Direct", "resolved": "1.2.3"}}}}
pub fn lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("not valid JSON ({e})"))?;
    let frameworks = v.get("dependencies").and_then(|d| d.as_object()).ok_or("no dependencies in it")?;
    for (name, info) in frameworks.values().filter_map(|p| p.as_object()).flatten() {
        let ty = info.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if let Some(ver) = info.get("resolved").and_then(|r| r.as_str()).filter(|_| ty != "Project") {
            out.deps.push(Dep { direct: ty == "Direct", ..Dep::new(NUGET, name, ver, path) });
        }
    }
    for f in repo.files.iter().filter(|f| dir(f) == dir(path) && project(base(f))) {
        out.cover(path, f.clone());
    }
    Ok(())
}

/// One version, not a range or a floating one. A bare 1.2.3 means "1.2.3 or later", and NuGet
/// restores the lowest that fits, so for a direct dependency it is the version in use.
fn exact(v: &str) -> At {
    let v = v.trim();
    let v = v.strip_prefix('[').and_then(|x| x.strip_suffix(']')).filter(|x| !x.contains(',')).unwrap_or(v).trim();
    if v.starts_with(|c: char| c.is_ascii_digit()) && !v.contains(['*', ',', '[', ']', '(', ')', '$', ' ']) { At::Exact(v.into()) } else { At::Open }
}

fn attr<'a>(n: Xml<'a, '_>, name: &str) -> Option<&'a str> {
    n.attributes().find(|a| a.name().eq_ignore_ascii_case(name)).map(|a| a.value())
}

/// Items of a project file: (element, package, version as written, VersionOverride counted).
struct Project {
    items: Vec<(String, String, Option<String>)>,
    /// PropertyGroup values; None when a property is set under a condition, or twice
    props: BTreeMap<String, Option<String>>,
}

fn parse(text: &str) -> Result<Project, String> {
    let doc = Document::parse(text).map_err(|e| format!("not valid XML ({e})"))?;
    let mut p = Project { items: vec![], props: BTreeMap::new() };
    for n in doc.descendants().filter(|n| n.is_element()) {
        let tag = n.tag_name().name();
        if matches!(tag, "PackageReference" | "PackageVersion" | "GlobalPackageReference") {
            let inner = |k: &str| n.children().find(|c| c.tag_name().name() == k).and_then(|c| c.text());
            let version = ["VersionOverride", "Version"].iter().find_map(|k| attr(n, k).or_else(|| inner(k)));
            for name in attr(n, "Include").or_else(|| attr(n, "Update")).into_iter().flat_map(|s| s.split(';')).map(str::trim).filter(|s| !s.is_empty()) {
                p.items.push((tag.into(), name.into(), version.map(|v| v.trim().to_string())));
            }
        } else if n.parent().is_some_and(|g| g.tag_name().name() == "PropertyGroup") {
            let free = attr(n, "Condition").is_none() && n.parent().and_then(|g| attr(g, "Condition")).is_none();
            let v = n.text().map(|t| t.trim().to_string()).filter(|_| free);
            p.props.entry(tag.to_ascii_lowercase()).and_modify(|have| if *have != v { *have = None }).or_insert(v);
        }
    }
    Ok(p)
}

/// Fill in `$(Name)`; what is not known stays, and so makes no exact version.
fn fill(s: &str, props: &[&Project], depth: usize) -> String {
    let Some((before, rest)) = s.split_once("$(") else { return s.to_string() };
    let Some((name, after)) = rest.split_once(')') else { return s.to_string() };
    let v = props.iter().find_map(|p| p.props.get(&name.to_ascii_lowercase())).cloned().flatten().filter(|_| depth < 10);
    format!("{before}{}{}", v.map_or("$".into(), |v| fill(&v, props, depth + 1)), fill(after, props, depth))
}

/// The nearest file of this name in the folder of `path` or above it, as MSBuild looks it up.
fn above<'a>(files: &'a BTreeMap<String, Project>, path: &str, name: &str) -> Option<(&'a String, &'a Project)> {
    let mut d = dir(path);
    loop {
        if let Some(hit) = files.iter().find(|(f, _)| dir(f) == d && base(f).eq_ignore_ascii_case(name)) {
            return Some(hit);
        }
        if d.is_empty() {
            return None;
        }
        d = dir(d);
    }
}

pub fn read(repo: &Repo, covered: &BTreeSet<String>, out: &mut Found) {
    let shared = |n: &str| ["directory.packages.props", "directory.build.props", "directory.build.targets"].iter().any(|s| n.eq_ignore_ascii_case(s));
    let mut files = BTreeMap::new();
    for f in repo.files.iter().filter(|f| project(base(f)) || shared(base(f))) {
        match repo.read(f).and_then(|t| parse(&t)) {
            Ok(p) => {
                files.insert(f.clone(), p);
            }
            Err(why) => out.unchecked(f, NUGET, format!("cannot be read: {why}"), []),
        }
    }
    for (f, p) in files.iter().filter(|(f, _)| !covered.contains(*f) && !base(f).eq_ignore_ascii_case("directory.packages.props")) {
        let central = above(&files, f, "Directory.Packages.props");
        let props: Vec<&Project> = [Some(p), central.map(|c| c.1), above(&files, f, "Directory.Build.props").map(|c| c.1)].into_iter().flatten().collect();
        let mut wants = vec![];
        let global = central.iter().filter(|_| project(base(f))).flat_map(|(_, c)| c.items.iter().filter(|i| i.0 == "GlobalPackageReference"));
        for (tag, name, version) in p.items.iter().filter(|i| i.0 == "PackageReference").chain(global) {
            // no version here: Directory.Packages.props sets it
            let set = version.as_ref().filter(|_| tag == "PackageReference").map(|v| (f, v)).or_else(|| {
                let (file, c) = central?;
                c.items.iter().find(|i| i.0 != "PackageReference" && i.1.eq_ignore_ascii_case(name)).and_then(|i| Some((file, i.2.as_ref()?)))
            });
            match set.map(|(file, v)| (file, exact(&fill(v, &props, 0)))) {
                Some((file, At::Exact(v))) if file != f => out.deps.push(Dep { direct: true, declared_in: vec![f.clone()], ..Dep::new(NUGET, name, &v, file) }),
                Some((_, at)) => wants.push(Want::new(name, at, false)),
                None => wants.push(Want::new(name, At::Open, false)),
            }
        }
        out.declared(f, NUGET, wants);
    }
    let central: BTreeSet<String> = out.deps.iter().filter(|d| d.ecosystem == NUGET && !d.declared_in.is_empty()).map(|d| d.manifest.clone()).collect();
    for f in central {
        out.unchecked(&f, NUGET, DIRECT_ONLY, []);
    }
}

/// packages.config lists every package it installs, the pulled-in ones too.
pub fn packages_config(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let doc = Document::parse(text).map_err(|e| format!("not valid XML ({e})"))?;
    for n in doc.root_element().children().filter(|n| n.tag_name().name() == "package") {
        if let (Some(id), Some(At::Exact(v))) = (attr(n, "id"), attr(n, "version").map(exact)) {
            out.deps.push(Dep { dev: attr(n, "developmentDependency") == Some("true"), direct: true, ..Dep::new(NUGET, id, &v, path) });
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_files_by_element() {
        let p = parse(
            r#"<Project xmlns="http://schemas.microsoft.com/developer/msbuild/2003"><PropertyGroup><A>1.2.3</A><B>$(A)</B></PropertyGroup>
<PropertyGroup Condition="'$(X)'=='y'"><C>9</C></PropertyGroup>
<ItemGroup><PackageReference Version="$(B)" Include="First" /><PackageReference Include="Nested"><Version> 2.10.0 </Version></PackageReference></ItemGroup></Project>"#,
        )
        .unwrap();
        assert_eq!(p.items.iter().map(|i| (i.1.as_str(), i.2.as_deref().unwrap())).collect::<Vec<_>>(), [("First", "$(B)"), ("Nested", "2.10.0")]);
        assert_eq!(fill("$(B)", &[&p], 0), "1.2.3");
        assert_eq!(exact(&fill("$(C)", &[&p], 0)), At::Open);
        assert_eq!((exact("[1.0.0]"), exact("[1.0,2.0)"), exact("1.*")), (At::Exact("1.0.0".into()), At::Open, At::Open));
    }
}
