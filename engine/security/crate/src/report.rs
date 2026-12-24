use crate::model::*;
use crate::rules;
use serde_json::{json, Value};

/// What was not checked, one line per reason: the files (yours before test ones), then the packages.
pub fn unchecked(list: &[Unchecked]) -> Vec<String> {
    let some = |v: &[&str], n: usize| if v.len() > n { format!("{} and {} more", v[..n].join(", "), v.len() - n) } else { v.join(", ") };
    let mut reasons: Vec<&str> = vec![];
    for u in list {
        if !reasons.contains(&u.reason.as_str()) {
            reasons.push(&u.reason);
        }
    }
    let line = |why: &&str| {
        let of: Vec<&Unchecked> = list.iter().filter(|u| u.reason == **why).collect();
        let mut files: Vec<&str> = of.iter().map(|u| u.file.as_str()).collect();
        files.sort_by_key(|f| (crate::is_test_path(f), f.matches('/').count(), *f));
        files.dedup();
        let mut packages: Vec<&str> = of.iter().flat_map(|u| u.packages.iter().map(|p| p.as_str())).collect();
        packages.sort();
        packages.dedup();
        let names = if packages.is_empty() { String::new() } else { format!(" ({}: {})", if packages.len() == 1 { "1 package".to_string() } else { format!("{} packages", packages.len()) }, some(&packages, 8)) };
        format!("{}: {why}{names}", some(&files, 3))
    };
    reasons.iter().map(line).collect()
}

pub fn text(r: &Report, color: bool) -> String {
    let (b, d, red, yel, cy, rs) = if color { ("\x1b[1m", "\x1b[2m", "\x1b[31m", "\x1b[33m", "\x1b[36m", "\x1b[0m") } else { ("", "", "", "", "", "") };
    let mut s = String::new();
    if r.findings.is_empty() {
        s.push_str(&format!("{b}No security findings.{rs} {d}({} files, {} functions, {} dependencies, {} ms){rs}\n", r.stats.files_scanned, r.stats.functions_analyzed, r.stats.dependencies_checked, r.stats.elapsed_ms));
    }
    for (i, f) in r.findings.iter().enumerate() {
        let sc = match f.severity {
            Severity::Critical | Severity::High => red,
            Severity::Medium => yel,
            Severity::Low => cy,
        };
        s.push_str(&format!("\n{b}{}. {sc}[{}]{rs}{b} {}{rs}  {d}({}, {}){rs}\n", i + 1, f.severity.as_str(), f.title, f.confidence.as_str(), f.rule));
        s.push_str(&format!("   {}:{}  {d}{}{rs}\n", f.file, f.line, f.snippet));
        s.push_str(&format!("   What:   {}\n", f.message));
        if f.trace.len() > 2 {
            s.push_str("   Path:   ");
            let steps: Vec<String> = f.trace.iter().map(|t| format!("{}:{} {}", short(&t.file), t.line, t.note)).collect();
            s.push_str(&steps.join("\n           -> "));
            s.push('\n');
        }
        s.push_str(&format!("   Attack: {}\n", f.attack));
        s.push_str(&format!("   Fix:    {}\n", f.fix));
        if let Some(ai) = &f.ai {
            if let Some(v) = ai.get("verdict").and_then(|v| v.as_str()) {
                s.push_str(&format!("   AI:     {}: {}\n", v, ai.get("reason").and_then(|x| x.as_str()).unwrap_or("")));
            }
        }
    }
    let check: Vec<&Finding> = r.worth_checking().collect();
    if !check.is_empty() {
        s.push_str(&format!("\n{b}Worth checking{rs} {d}who can reach what: the AI's reading, right a little more than half the time{rs}\n"));
        for q in &check {
            s.push_str(&format!("  {}:{}  {}\n    {d}{}{rs}\n", q.file, q.line, q.title, q.message));
        }
    }
    if !r.hardening.is_empty() {
        s.push_str(&format!("\n{d}{} hardening tips (containers, build pipelines), nothing an attacker reaches by itself: listed with --json.{rs}\n", r.hardening.len()));
    }
    if !r.unreachable.is_empty() {
        s.push_str(&format!("\n{d}{} dependency advisories not reachable from shipped code (dev-only or never imported), listed with --json / --show-unreachable.{rs}\n", r.unreachable.len()));
    }
    if !r.unchecked.is_empty() {
        s.push_str(&format!("\n{b}Dependencies not checked for known vulnerabilities{rs}\n"));
        for l in unchecked(&r.unchecked) {
            s.push_str(&format!("  - {l}\n"));
        }
    }
    for n in &r.notes {
        s.push_str(&format!("{d}note: {n}{rs}\n"));
    }
    if !r.findings.is_empty() {
        let c = |sev: Severity| r.findings.iter().filter(|f| f.severity == sev).count();
        s.push_str(&format!(
            "\n{b}{} findings{rs}: {} critical, {} high, {} medium, {} low  {d}| {} files, {} ms, cost ${:.4}{rs}\n",
            r.findings.len(),
            c(Severity::Critical),
            c(Severity::High),
            c(Severity::Medium),
            c(Severity::Low),
            r.stats.files_scanned,
            r.stats.elapsed_ms,
            r.cost.usd
        ));
    }
    s
}

fn short(p: &str) -> &str {
    p.rsplit('/').next().unwrap_or(p)
}

pub fn markdown(r: &Report) -> String {
    let mut s = String::new();
    s.push_str("### the wrkr security\n\n");
    if r.findings.is_empty() {
        s.push_str("No new security findings.\n");
    } else {
        s.push_str("| Risk | Finding | Where | Confidence |\n|---|---|---|---|\n");
        for f in r.findings.iter().take(50) {
            s.push_str(&format!("| {} | {} | `{}:{}` | {} |\n", f.severity.as_str(), f.title.replace('|', "\\|"), f.file, f.line, f.confidence.as_str()));
        }
    }
    let check: Vec<&Finding> = r.worth_checking().collect();
    if !check.is_empty() {
        s.push_str(&format!("\n<details><summary>{} questions for you: who may do this?</summary>\n\nThe AI read each request handler and was not sure about these.\n\n", check.len()));
        for q in &check {
            s.push_str(&format!("- `{}:{}` **{}**: {}\n", q.file, q.line, q.title, q.message));
        }
        s.push_str("\n</details>\n");
    }
    if !r.unreachable.is_empty() {
        s.push_str(&format!("\n<details><summary>{} dependency advisories not reachable from shipped code</summary>\n\n", r.unreachable.len()));
        for f in &r.unreachable {
            s.push_str(&format!("- {}: {}\n", f.title, f.message));
        }
        s.push_str("\n</details>\n");
    }
    if !r.unchecked.is_empty() {
        s.push_str("\n**Dependencies not checked for known vulnerabilities**\n\n");
        for l in unchecked(&r.unchecked) {
            s.push_str(&format!("- {l}\n"));
        }
    }
    s.push_str(&format!("\n<sub>{} files · {} ms · AI cost ${:.4}</sub>\n", r.stats.files_scanned, r.stats.elapsed_ms, r.cost.usd));
    s
}

/// Markdown body for one inline PR comment.
pub fn comment(f: &Finding) -> String {
    let mut s = format!("**{}** · {} · {}\n\n{}\n\n**Attack:** {}\n\n**Fix:** {}", f.title, f.severity.as_str(), f.confidence.as_str(), f.message, f.attack, f.fix);
    if f.trace.len() > 2 {
        s.push_str("\n\n<details><summary>Data path</summary>\n\n");
        for t in &f.trace {
            s.push_str(&format!("- `{}:{}` {}\n", t.file, t.line, t.note));
        }
        s.push_str("</details>");
    }
    s.push_str(&format!("\n\n<sub>wrkr-security · {} · id {}</sub>", f.rule, f.id));
    s
}

fn sec_score(s: Severity) -> &'static str {
    match s {
        Severity::Critical => "9.5",
        Severity::High => "8.0",
        Severity::Medium => "5.5",
        Severity::Low => "3.0",
    }
}

pub fn sarif(r: &Report) -> Value {
    let all: Vec<&Finding> = r.findings.iter().chain(r.unreachable.iter()).collect();
    let mut rule_ids: Vec<String> = all.iter().map(|f| f.rule.clone()).collect();
    rule_ids.sort();
    rule_ids.dedup();
    let rules_json: Vec<Value> = rule_ids
        .iter()
        .map(|id| {
            let ri = rules::RULES.iter().find(|x| x.id == id);
            let (title, what, fix, cwe, sev) = match ri {
                Some(x) => (x.title, x.what, x.fix, Some(x.cwe), x.severity),
                None => ("finding", "", "", None, Severity::Medium),
            };
            let mut tags = vec!["security".to_string()];
            if let Some(c) = cwe {
                tags.push(format!("external/cwe/cwe-{c}"));
            }
            json!({
                "id": id,
                "name": title.replace(' ', ""),
                "shortDescription": {"text": title},
                "fullDescription": {"text": what},
                "help": {"text": fix, "markdown": fix},
                "helpUri": "https://github.com/thewrkr/wrkr",
                "properties": {"tags": tags, "security-severity": sec_score(sev), "precision": "high"}
            })
        })
        .collect();
    let results: Vec<Value> = all
        .iter()
        .map(|f| {
            let level = match f.severity {
                Severity::Critical | Severity::High => "error",
                Severity::Medium => "warning",
                Severity::Low => "note",
            };
            let mut res = json!({
                "ruleId": f.rule,
                "ruleIndex": rule_ids.iter().position(|x| *x == f.rule).unwrap_or(0),
                "level": level,
                "message": {"text": format!("{} Attack: {} Fix: {}", f.message, f.attack, f.fix)},
                "locations": [{"physicalLocation": {"artifactLocation": {"uri": f.file}, "region": {"startLine": f.line.max(1), "startColumn": f.column.max(1), "endLine": f.end_line.max(f.line).max(1)}}}],
                "partialFingerprints": {"wrkrFingerprint/v1": f.id},
                "properties": {"confidence": f.confidence.as_str(), "risk": f.risk, "security-severity": sec_score(f.severity), "kind": f.kind}
            });
            if f.trace.len() > 1 {
                let locs: Vec<Value> = f
                    .trace
                    .iter()
                    .map(|t| json!({"location": {"physicalLocation": {"artifactLocation": {"uri": t.file}, "region": {"startLine": t.line.max(1)}}, "message": {"text": t.note}}}))
                    .collect();
                res["codeFlows"] = json!([{"threadFlows": [{"locations": locs}]}]);
            }
            res
        })
        .collect();
    json!({
        "$schema": "https://json.schemastore.org/sarif-2.1.0.json",
        "version": "2.1.0",
        "runs": [{
            "tool": {"driver": {"name": "wrkr-security", "fullName": "the wrkr security", "version": r.version, "informationUri": "https://thewrkr.com", "rules": rules_json}},
            "automationDetails": {"id": format!("wrkr-security/{}", r.mode)},
            "invocations": [{
                "executionSuccessful": true,
                "toolExecutionNotifications": unchecked(&r.unchecked).iter().map(|l| json!({"level": "warning", "message": {"text": format!("Dependencies not checked for known vulnerabilities: {l}")}})).collect::<Vec<_>>()
            }],
            "results": results
        }]
    })
}
