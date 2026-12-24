//! OWASP Benchmark (Java, v1.2) scorer. Uses the benchmark's own expected
//! results and its official scoring rule: a test case is detected when a
//! result in that test file carries the test's CWE; score = TPR - FPR per
//! category, averaged over categories.

use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

#[derive(Debug, Clone, Default, Serialize)]
pub struct Cat {
    pub tp: u32,
    pub fp: u32,
    pub tn: u32,
    pub r#fn: u32,
    pub tpr: f64,
    pub fpr: f64,
    pub score: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct Score {
    pub tool: String,
    pub cases: u32,
    pub categories: BTreeMap<String, Cat>,
    pub tp: u32,
    pub fp: u32,
    pub tn: u32,
    pub r#fn: u32,
    pub tpr: f64,
    pub fpr: f64,
    pub precision: f64,
    /// Average of per-category (TPR - FPR): the official Benchmark score.
    pub benchmark_score: f64,
}

pub struct Expected {
    /// test name -> (category, vulnerable, cwe)
    pub cases: HashMap<String, (String, bool, u32)>,
}

pub fn load_expected(csv: &Path) -> anyhow::Result<Expected> {
    let t = std::fs::read_to_string(csv)?;
    let mut cases = HashMap::new();
    for l in t.lines() {
        if l.starts_with('#') || l.trim().is_empty() {
            continue;
        }
        let p: Vec<&str> = l.split(',').map(|s| s.trim()).collect();
        if p.len() < 4 {
            continue;
        }
        cases.insert(p[0].to_string(), (p[1].to_string(), p[2] == "true", p[3].parse().unwrap_or(0)));
    }
    Ok(Expected { cases })
}

/// Normalise CWE ids the way the official scorecard does (e.g. 328 hash also reported as 327 by some tools).
fn cwe_matches(expected: u32, got: u32) -> bool {
    expected == got
}

/// `detections`: (file path, cwe) pairs from any tool.
pub fn score(tool: &str, exp: &Expected, detections: &[(String, u32)]) -> Score {
    let mut flagged: HashSet<(String, u32)> = HashSet::new();
    for (file, cwe) in detections {
        let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
        let test = name.split('.').next().unwrap_or(name);
        if exp.cases.contains_key(test) {
            flagged.insert((test.to_string(), *cwe));
        }
    }
    let mut s = Score { tool: tool.to_string(), ..Default::default() };
    for (name, (cat, vuln, cwe)) in &exp.cases {
        let hit = flagged.iter().any(|(t, c)| t == name && cwe_matches(*cwe, *c));
        let c = s.categories.entry(cat.clone()).or_default();
        match (vuln, hit) {
            (true, true) => c.tp += 1,
            (true, false) => c.r#fn += 1,
            (false, true) => c.fp += 1,
            (false, false) => c.tn += 1,
        }
        s.cases += 1;
    }
    let mut sum = 0.0;
    for c in s.categories.values_mut() {
        c.tpr = c.tp as f64 / (c.tp + c.r#fn).max(1) as f64;
        c.fpr = c.fp as f64 / (c.fp + c.tn).max(1) as f64;
        c.score = c.tpr - c.fpr;
        sum += c.score;
        s.tp += c.tp;
        s.fp += c.fp;
        s.tn += c.tn;
        s.r#fn += c.r#fn;
    }
    s.tpr = s.tp as f64 / (s.tp + s.r#fn).max(1) as f64;
    s.fpr = s.fp as f64 / (s.fp + s.tn).max(1) as f64;
    s.precision = s.tp as f64 / (s.tp + s.fp).max(1) as f64;
    s.benchmark_score = sum / s.categories.len().max(1) as f64;
    s
}

/// Pull (file, cwe) out of a SARIF log (Semgrep, CodeQL, ours...).
pub fn sarif_detections(v: &serde_json::Value) -> Vec<(String, u32)> {
    let mut out = Vec::new();
    for run in v.get("runs").and_then(|r| r.as_array()).into_iter().flatten() {
        let rules: Vec<&serde_json::Value> = run.pointer("/tool/driver/rules").and_then(|r| r.as_array()).map(|a| a.iter().collect()).unwrap_or_default();
        let cwe_of_rule = |id: &str| -> Vec<u32> {
            let r = rules.iter().find(|r| r.get("id").and_then(|x| x.as_str()) == Some(id));
            let mut v = Vec::new();
            if let Some(r) = r {
                let s = r.to_string();
                let re = regex::Regex::new(r"(?i)cwe[-_ ]?(\d+)").unwrap();
                for c in re.captures_iter(&s) {
                    if let Ok(n) = c[1].parse() {
                        v.push(n);
                    }
                }
            }
            v
        };
        for res in run.get("results").and_then(|r| r.as_array()).into_iter().flatten() {
            let id = res.get("ruleId").and_then(|x| x.as_str()).unwrap_or("");
            let uri = res.pointer("/locations/0/physicalLocation/artifactLocation/uri").and_then(|x| x.as_str()).unwrap_or("");
            let mut cwes = cwe_of_rule(id);
            if cwes.is_empty() {
                let re = regex::Regex::new(r"(?i)cwe[-_ ]?(\d+)").unwrap();
                for c in re.captures_iter(&res.to_string()) {
                    if let Ok(n) = c[1].parse() {
                        cwes.push(n);
                    }
                }
            }
            cwes.sort();
            cwes.dedup();
            for c in cwes {
                out.push((uri.to_string(), c));
            }
        }
    }
    out
}

pub fn table(scores: &[Score]) -> String {
    let mut cats: Vec<String> = scores.iter().flat_map(|s| s.categories.keys().cloned()).collect();
    cats.sort();
    cats.dedup();
    let mut s = String::from("| category |");
    for sc in scores {
        s.push_str(&format!(" {} TPR / FPR / score |", sc.tool));
    }
    s.push_str("\n|---|");
    for _ in scores {
        s.push_str("---|");
    }
    s.push('\n');
    for c in &cats {
        s.push_str(&format!("| {c} |"));
        for sc in scores {
            match sc.categories.get(c) {
                Some(x) => s.push_str(&format!(" {:.0}% / {:.0}% / {:+.0} |", x.tpr * 100.0, x.fpr * 100.0, x.score * 100.0)),
                None => s.push_str(" - |"),
            }
        }
        s.push('\n');
    }
    s.push_str("| **overall** |");
    for sc in scores {
        s.push_str(&format!(" TP {} FP {} FN {} TN {}; TPR {:.1}% FPR {:.1}% precision {:.1}%; **score {:+.1}** |", sc.tp, sc.fp, sc.r#fn, sc.tn, sc.tpr * 100.0, sc.fpr * 100.0, sc.precision * 100.0, sc.benchmark_score * 100.0));
    }
    s.push('\n');
    s
}
