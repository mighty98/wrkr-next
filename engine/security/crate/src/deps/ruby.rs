//! Ruby: Gemfile.lock (gems.locked), and Gemfile (gems.rb) when there is none.

use super::*;

const GEMS: &str = "RubyGems";

/// Bundler's format: sections (GEM, GIT, PATH, ...), under them `specs:` with a gem at four
/// spaces, `name (version-platform)`, and what it needs at six.
pub fn lock(repo: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let (mut section, mut specs) = ("", false);
    let mut gems: Vec<(String, String)> = vec![];
    let mut direct: BTreeSet<String> = BTreeSet::new();
    let mut elsewhere = vec![];
    for line in text.lines().map(str::trim_end).filter(|l| !l.is_empty()) {
        if line.starts_with("<<<<<<<") {
            return Err("it has merge conflicts".into());
        }
        let body = line.trim_start_matches(' ');
        let indent = line.len() - body.len();
        if indent == 0 {
            (section, specs) = (body, false);
        } else if indent == 2 && matches!(section, "GEM" | "GIT" | "PATH" | "PLUGIN SOURCE") {
            specs = body == "specs:";
        } else if indent == 4 && specs {
            let Some((name, v)) = body.split_once(" (").and_then(|(n, v)| Some((n, v.strip_suffix(')')?))) else { return Err(format!("{body} has no version")) };
            match section {
                // 1.15.0-x86_64-linux: gem versions hold no "-", what follows is the platform
                "GEM" => gems.push((name.into(), v.split('-').next().unwrap_or(v).into())),
                "PATH" => {}
                _ => elsewhere.push(name.to_string()),
            }
        } else if indent == 2 && section == "DEPENDENCIES" {
            direct.insert(body.split([' ', '!']).next().unwrap_or(body).to_string());
        }
    }
    if section.is_empty() {
        return Err("it is empty".into());
    }
    for (name, v) in gems {
        out.deps.push(Dep { direct: direct.contains(&name), ..Dep::new(GEMS, &name, &v, path) });
    }
    if !elsewhere.is_empty() {
        out.unchecked(path, GEMS, ELSEWHERE, elsewhere);
    }
    let manifest = if base(path) == "gems.locked" { "gems.rb" } else { "Gemfile" };
    if let Some(m) = join(dir(path), manifest).filter(|m| repo.has(m)) {
        out.cover(path, m);
    }
    Ok(())
}

/// The string literals of a `gem` line up to its options, and the options after them.
fn gem(line: &str) -> Option<(Vec<String>, String)> {
    let mut rest = line.strip_prefix("gem").filter(|r| r.starts_with([' ', '(']))?.trim_start_matches([' ', '(']);
    let mut args = vec![];
    while let Some(q) = rest.chars().next().filter(|c| matches!(c, '"' | '\'')) {
        let (s, next) = rest[1..].split_once(q)?;
        args.push(s.to_string());
        let next = next.trim_start();
        match next.strip_prefix(',') {
            Some(n) => rest = n.trim_start(),
            None => {
                rest = next;
                break;
            }
        }
    }
    (!args.is_empty()).then(|| (args, rest.to_string()))
}

pub fn manifest(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let mut wants = vec![];
    let mut groups: Vec<bool> = vec![];
    for line in text.lines().map(|l| l.split(" #").next().unwrap_or(l).trim()) {
        if line == "end" {
            groups.pop();
        } else if line.ends_with(" do") || line.contains(" do |") || line.starts_with("if ") || line.starts_with("unless ") {
            groups.push(line.starts_with("group") && !line.contains("production") && !line.contains("default"));
        } else if let Some((args, options)) = gem(line) {
            let has = |k: &str| options.contains(&format!("{k}:")) || options.contains(&format!(":{k} =>"));
            let at = if has("path") {
                At::Own
            } else if ["git", "github", "gist", "bitbucket", "gitlab"].iter().any(|k| has(k)) {
                At::Elsewhere
            } else {
                match &args[1..] {
                    [v] if v.trim_start_matches(['=', ' ']).starts_with(|c: char| c.is_ascii_digit()) => At::Exact(v.trim_start_matches(['=', ' ']).trim().into()),
                    _ => At::Open,
                }
            };
            wants.push(Want::new(&args[0], at, groups.contains(&true)));
        }
    }
    out.declared(path, GEMS, wants);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gem_lines() {
        assert_eq!(gem("gem 'rack', '~> 2.2', '>= 2.2.3', require: false"), Some((vec!["rack".into(), "~> 2.2".into(), ">= 2.2.3".into()], "require: false".into())));
        assert_eq!(gem("gem(\"pg\")"), Some((vec!["pg".into()], ")".into())));
        assert_eq!(gem("gemspec"), None);
    }
}
