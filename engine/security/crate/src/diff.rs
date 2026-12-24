//! PR mode: keep only findings the change introduces or touches.
//! A finding counts as touched when its sink line, its source line or any
//! step of its trace is on a changed line (so a new source feeding an old
//! sink is reported, too).

use crate::model::{Finding, Kind};
use std::collections::HashMap;
use std::path::Path;
use std::process::Command;

pub type Changed = HashMap<String, Vec<(u32, u32)>>;

pub fn changed_lines(root: &Path, base: &str) -> anyhow::Result<Changed> {
    let mb = Command::new("git").arg("-C").arg(root).args(["merge-base", base, "HEAD"]).output()?;
    let from = if mb.status.success() { String::from_utf8_lossy(&mb.stdout).trim().to_string() } else { base.to_string() };
    let out = Command::new("git").arg("-C").arg(root).args(["diff", "--unified=0", "--no-color", "--no-ext-diff", "--relative", &from]).output()?;
    if !out.status.success() {
        anyhow::bail!("git diff against {base} failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(parse(&String::from_utf8_lossy(&out.stdout)))
}

pub fn parse(diff: &str) -> Changed {
    let mut m: Changed = HashMap::new();
    let mut cur: Option<String> = None;
    for l in diff.lines() {
        if let Some(p) = l.strip_prefix("+++ ") {
            cur = if p == "/dev/null" { None } else { Some(p.trim_start_matches("b/").to_string()) };
            if let Some(c) = &cur {
                m.entry(c.clone()).or_default();
            }
        } else if l.starts_with("@@") {
            // @@ -a,b +c,d @@
            if let (Some(c), Some(plus)) = (&cur, l.split_whitespace().find(|t| t.starts_with('+'))) {
                let plus = plus.trim_start_matches('+');
                let (start, len) = match plus.split_once(',') {
                    Some((s, n)) => (s.parse().unwrap_or(0), n.parse().unwrap_or(1)),
                    None => (plus.parse().unwrap_or(0), 1),
                };
                if len > 0 {
                    m.entry(c.clone()).or_default().push((start, start + len - 1));
                }
            }
        }
    }
    m
}

/// Did the change touch any line of `start..=end` in this file?
pub fn touches(ch: &Changed, file: &str, start: u32, end: u32) -> bool {
    ch.get(file).map_or(false, |r| r.iter().any(|(a, b)| start <= *b && end >= *a))
}

fn touched(ch: &Changed, file: &str, line: u32) -> bool {
    ch.get(file).map_or(false, |r| r.iter().any(|(a, b)| line >= *a && line <= *b))
}

pub fn filter(v: Vec<Finding>, ch: &Changed) -> Vec<Finding> {
    v.into_iter()
        .filter(|f| {
            if f.kind == Kind::Dependency {
                return ch.contains_key(&f.file) || f.dependency.iter().flat_map(|d| &d.declared_in).any(|m| ch.contains_key(m));
            }
            touched(ch, &f.file, f.line) || f.source.as_ref().map_or(false, |s| touched(ch, &s.file, s.line)) || f.trace.iter().any(|s| touched(ch, &s.file, s.line))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_hunks() {
        let d = "diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1,0 +2,3 @@\n+a\n+b\n+c\n@@ -10 +13 @@\n-x\n+y\n";
        let m = super::parse(d);
        assert_eq!(m["x.js"], vec![(2, 4), (13, 13)]);
    }
}
