//! Go: go.mod writes the exact version of every module the build uses (minimal version selection),
//! the pulled-in ones too since Go 1.17.

use super::*;

const GO: &str = "Go";

/// The words of a go.mod line; strings in "" or `` count as one.
fn words(line: &str) -> Vec<String> {
    let mut out = vec![];
    let mut rest = line.trim_start();
    while !rest.is_empty() && !rest.starts_with("//") {
        let (w, next) = match rest.chars().next().filter(|c| matches!(c, '"' | '`')) {
            Some(q) => rest[1..].split_once(q).unwrap_or((&rest[1..], "")),
            None if rest.starts_with(['(', ')']) => rest.split_at(1),
            None => rest.split_at(rest.find([' ', '\t', '(', ')']).unwrap_or(rest.len())),
        };
        out.push(w.to_string());
        rest = next.trim_start();
    }
    out
}

pub fn manifest(_: &Repo, path: &str, text: &str, out: &mut Found) -> Result<(), String> {
    let mut block = String::new();
    let mut require: Vec<(String, String, bool)> = vec![];
    let mut replace: Vec<(String, Option<String>, String, Option<String>)> = vec![];
    let mut lists_all = false;
    for line in text.lines() {
        let mut w = words(line);
        if block.is_empty() {
            if w.is_empty() {
                continue;
            }
            let verb = w.remove(0);
            if w.first().is_some_and(|x| x == "(") {
                block = verb;
                continue;
            }
            block = verb;
            w.push(")".into());
        }
        let done = w.last().is_some_and(|x| x == ")");
        if done {
            w.pop();
        }
        let w: Vec<&str> = w.iter().map(|s| s.as_str()).collect();
        match (block.as_str(), &w[..]) {
            ("go", [v]) => {
                let mut n = v.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
                lists_all = (n.next().unwrap_or(0), n.next().unwrap_or(0)) >= (1, 17);
            }
            ("require", [m, v]) => require.push((m.to_string(), v.to_string(), line.contains("// indirect"))),
            ("replace", [m, "=>", to @ ..]) if !to.is_empty() => replace.push((m.to_string(), None, to[0].into(), to.get(1).map(|v| v.to_string()))),
            ("replace", [m, v, "=>", to @ ..]) if !to.is_empty() => replace.push((m.to_string(), Some(v.to_string()), to[0].into(), to.get(1).map(|v| v.to_string()))),
            _ => {}
        }
        if done {
            block.clear();
        }
    }
    if !text.lines().any(|l| words(l).first().is_some_and(|w| w == "module")) {
        return Err("no module line in it".into());
    }
    let any = !require.is_empty();
    for (m, v, indirect) in require {
        let (m, v) = match replace.iter().find(|r| r.0 == m && r.1.as_ref().is_none_or(|x| *x == v)) {
            Some((_, _, to, Some(v))) => (to.clone(), v.clone()),
            Some(_) => continue, // a folder of yours
            None => (m, v),
        };
        out.deps.push(Dep { direct: !indirect, ..Dep::new(GO, &m, v.trim_start_matches('v'), path) });
    }
    if any && !lists_all {
        out.unchecked(path, GO, "it is from before Go 1.17, which lists only direct modules: the ones they pull in were not checked (`go mod tidy -go=1.17` lists them)", []);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_split_by_go_mod_rules() {
        assert_eq!(words("\t\"a/b\" v1.0.0 // indirect"), ["a/b", "v1.0.0"]);
        assert_eq!(words("require ( // why"), ["require", "("]);
        assert!(words("// only a comment").is_empty());
    }
}
