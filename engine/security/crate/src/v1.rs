//! The one report envelope of the wrkr, `wrkr.report/v1` (schema/wrkr-report-v1.json at the
//! repository root). `--json` prints it. Each finding carries the envelope's fields
//! (id `security:<fingerprint>`, severity, title, message, file, line, endLine, rule,
//! category, cwe `CWE-n`, evidence, fix.description) plus the engine's own (kind,
//! confidence, risk, column, attack, source, trace, dependency, ai), so `from_value`
//! rebuilds the engine report exactly: `render`, `--baseline` and `bench --report`
//! read either form.

use crate::model::*;
use serde_json::{json, Map, Value};

pub const SCHEMA_V1: &str = "wrkr.report/v1";
const ID_PREFIX: &str = "security:";

pub fn finding(f: &Finding) -> Value {
    let mut m = Map::new();
    m.insert("id".into(), json!(format!("{ID_PREFIX}{}", f.id)));
    m.insert("severity".into(), json!(f.severity));
    m.insert("title".into(), json!(f.title));
    m.insert("message".into(), json!(f.message));
    m.insert("file".into(), json!(f.file));
    if f.line >= 1 {
        m.insert("line".into(), json!(f.line));
        m.insert("endLine".into(), json!(if f.end_line >= f.line { f.end_line } else { f.line }));
    }
    m.insert("rule".into(), json!(f.rule));
    m.insert("category".into(), json!(f.kind));
    if let Some(c) = f.cwe {
        m.insert("cwe".into(), json!(format!("CWE-{c}")));
    }
    m.insert("evidence".into(), json!(f.snippet));
    m.insert("fix".into(), json!({ "description": f.fix }));
    m.insert("kind".into(), json!(f.kind));
    m.insert("confidence".into(), json!(f.confidence));
    m.insert("risk".into(), json!(f.risk));
    m.insert("column".into(), json!(f.column));
    m.insert("attack".into(), json!(f.attack));
    if let Some(s) = &f.source {
        m.insert("source".into(), json!(s));
    }
    if !f.trace.is_empty() {
        m.insert("trace".into(), json!(f.trace));
    }
    if let Some(d) = &f.dependency {
        m.insert("dependency".into(), json!(d));
    }
    if let Some(a) = &f.ai {
        m.insert("ai".into(), a.clone());
    }
    Value::Object(m)
}

/// The engine report as `wrkr.report/v1`. `created_at` is an RFC 3339 UTC time.
pub fn report(r: &Report, created_at: &str) -> Value {
    let mut by = Map::new();
    for f in &r.findings {
        let e = by.entry(f.severity.as_str().to_string()).or_insert(json!(0));
        *e = json!(e.as_u64().unwrap_or(0) + 1);
    }
    let t = r.target.clone().unwrap_or_default();
    let triaged = r.cost.model_calls > 0 || r.findings.iter().chain(&r.dismissed).any(|f| f.ai.is_some());
    let source = t.ai_source.clone().unwrap_or_else(|| "key".into());
    let (label, paid_by) = match (triaged, source.as_str()) {
        (false, _) => (String::new(), if r.cost.usd > 0.0 { "your key" } else { "nobody (no AI cost)" }),
        (true, "agent") => (format!("AI triage by {} on this computer (your own plan pays; no API key)", t.ai_agent.as_deref().unwrap_or("your agent")), "your plan"),
        (true, "credits") => ("AI triage by the wrkr cloud".to_string(), "the wrkr credits"),
        (true, _) => ("AI triage of the static findings".to_string(), if r.cost.usd > 0.0 { "your key" } else { "nobody (no AI cost)" }),
    };
    let headline = if r.findings.is_empty() {
        "No security findings".to_string()
    } else {
        format!("{} security finding{}", r.findings.len(), if r.findings.len() == 1 { "" } else { "s" })
    };
    json!({
        "schema": SCHEMA_V1,
        "check": "security",
        "tool": { "name": r.tool, "version": r.version },
        "target": { "path": r.root, "repo": t.repo, "base": t.base, "head": t.head, "pr": t.pr, "url": null },
        "created_at": created_at,
        "result": if r.findings.is_empty() { "pass" } else { "fail" },
        "summary": { "headline": headline, "findings": r.findings.len(), "bySeverity": by },
        "findings": r.findings.iter().map(finding).collect::<Vec<_>>(),
        "ai": if triaged { json!({ "source": source, "agent": t.ai_agent, "model": null, "label": label }) }
              else { json!({ "source": "none", "agent": null, "model": null, "label": "static analysis only (no AI)" }) },
        "cost": { "usd": r.cost.usd, "calls": r.cost.model_calls, "paid_by": paid_by },
        "details": {
            "engine_schema": r.schema,
            "mode": r.mode,
            "unreachable": r.unreachable.iter().map(finding).collect::<Vec<_>>(),
            "hardening": r.hardening.iter().map(finding).collect::<Vec<_>>(),
            "questions": r.worth_checking().map(finding).collect::<Vec<_>>(),
            "dismissed": r.dismissed.iter().map(finding).collect::<Vec<_>>(),
            "unchecked": r.unchecked,
            "stats": r.stats,
            "tokens": { "input": r.cost.input_tokens, "output": r.cost.output_tokens },
            "notes": r.notes,
        }
    })
}

fn back(v: &Value) -> anyhow::Result<Finding> {
    let mut m = v.as_object().cloned().ok_or_else(|| anyhow::anyhow!("a finding is not an object"))?;
    let id = m.get("id").and_then(|x| x.as_str()).unwrap_or_default();
    let id = id.strip_prefix(ID_PREFIX).unwrap_or(id).to_string();
    m.insert("id".into(), json!(id));
    let cwe = m.get("cwe").and_then(|x| x.as_str()).and_then(|s| s.trim_start_matches("CWE-").parse::<u32>().ok());
    m.insert("cwe".into(), json!(cwe));
    let end = m.remove("endLine").and_then(|x| x.as_u64()).unwrap_or(0);
    m.insert("end_line".into(), json!(end));
    m.entry("line").or_insert(json!(0));
    let snippet = m.remove("evidence").and_then(|x| x.as_str().map(String::from)).unwrap_or_default();
    m.insert("snippet".into(), json!(snippet));
    let fix = match m.remove("fix") {
        Some(Value::Object(o)) => o.get("description").and_then(|x| x.as_str()).unwrap_or_default().to_string(),
        Some(Value::String(s)) => s,
        _ => String::new(),
    };
    m.insert("fix".into(), json!(fix));
    if !m.contains_key("kind") {
        let k = m.get("category").cloned().unwrap_or(json!("code"));
        m.insert("kind".into(), k);
    }
    m.remove("category");
    for (k, d) in [("confidence", json!("suspected")), ("risk", json!(0)), ("column", json!(0)), ("attack", json!("")), ("message", json!("")), ("rule", json!(""))] {
        m.entry(k).or_insert(d);
    }
    Ok(serde_json::from_value(Value::Object(m))?)
}

/// Read a report in either form: `wrkr.report/v1` or the engine's `wrkr.security/v1`.
pub fn from_value(v: Value) -> anyhow::Result<Report> {
    if v.get("schema").and_then(|s| s.as_str()) != Some(SCHEMA_V1) {
        return Ok(serde_json::from_value(v)?);
    }
    if v.get("check").and_then(|s| s.as_str()) != Some("security") {
        anyhow::bail!("this wrkr.report/v1 report is not a security report");
    }
    let list = |x: Option<&Value>| -> anyhow::Result<Vec<Finding>> { x.and_then(|a| a.as_array()).map(|a| a.iter().map(back).collect()).unwrap_or(Ok(vec![])) };
    let d = v.get("details").cloned().unwrap_or(json!({}));
    let t = v.get("target").cloned().unwrap_or(json!({}));
    let s = |x: &Value, k: &str| x.get(k).and_then(|y| y.as_str()).map(String::from);
    let tokens = d.get("tokens").cloned().unwrap_or(json!({}));
    Ok(Report {
        schema: SCHEMA.into(),
        tool: v.pointer("/tool/name").and_then(|x| x.as_str()).unwrap_or("wrkr-security").into(),
        version: v.pointer("/tool/version").and_then(|x| x.as_str()).unwrap_or("").into(),
        root: s(&t, "path").unwrap_or_else(|| ".".into()),
        mode: s(&d, "mode").unwrap_or_else(|| "repo".into()),
        findings: list(v.get("findings"))?,
        unreachable: list(d.get("unreachable"))?,
        hardening: list(d.get("hardening")).unwrap_or_default(),
        questions: list(d.get("questions")).unwrap_or_default(),
        dismissed: list(d.get("dismissed"))?,
        unchecked: d.get("unchecked").cloned().and_then(|x| serde_json::from_value(x).ok()).unwrap_or_default(),
        stats: d.get("stats").cloned().and_then(|x| serde_json::from_value(x).ok()).unwrap_or_default(),
        cost: Cost {
            usd: v.pointer("/cost/usd").and_then(|x| x.as_f64()).unwrap_or(0.0),
            model_calls: v.pointer("/cost/calls").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
            input_tokens: tokens.get("input").and_then(|x| x.as_u64()).unwrap_or(0),
            output_tokens: tokens.get("output").and_then(|x| x.as_u64()).unwrap_or(0),
        },
        notes: d.get("notes").cloned().and_then(|x| serde_json::from_value(x).ok()).unwrap_or_default(),
        target: Some(Target {
            repo: s(&t, "repo"),
            base: s(&t, "base"),
            head: s(&t, "head"),
            pr: t.get("pr").and_then(|x| x.as_str().map(String::from).or_else(|| x.as_u64().map(|n| n.to_string()))),
            ai_source: v.pointer("/ai/source").and_then(|x| x.as_str()).filter(|x| *x != "none").map(String::from),
            ai_agent: v.pointer("/ai/agent").and_then(|x| x.as_str()).map(String::from),
        }),
    })
}

pub fn parse(text: &str) -> anyhow::Result<Report> {
    from_value(serde_json::from_str(text)?)
}

/// RFC 3339 UTC time for `created_at`, from the system clock (no date library needed).
pub fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn date_is_rfc3339() {
        let t = now_rfc3339();
        assert_eq!(t.len(), 20, "{t}");
        assert!(t.starts_with("20") && t.ends_with('Z'));
    }

    #[test]
    fn agent_triage_names_the_agent_and_the_payer() {
        let mut r = Report {
            schema: SCHEMA.into(), tool: "wrkr-security".into(), version: "0".into(), root: ".".into(), mode: "repo".into(),
            findings: vec![], unreachable: vec![], hardening: vec![], questions: vec![], dismissed: vec![], unchecked: vec![], stats: Stats::default(),
            cost: Cost { usd: 0.0, model_calls: 3, input_tokens: 0, output_tokens: 0 }, notes: vec![],
            target: Some(Target { ai_source: Some("agent".into()), ai_agent: Some("claude".into()), ..Default::default() }),
        };
        let v = report(&r, "2026-12-11T00:00:00Z");
        assert_eq!(v["ai"]["source"], "agent");
        assert_eq!(v["ai"]["agent"], "claude");
        assert_eq!(v["cost"]["paid_by"], "your plan");
        // and it survives a round trip through the v1 JSON
        let back = from_value(v.clone()).unwrap();
        assert_eq!(back.target.as_ref().unwrap().ai_agent.as_deref(), Some("claude"));
        r.target = None;
        r.cost.model_calls = 0;
        assert_eq!(report(&r, "2026-12-11T00:00:00Z")["cost"]["paid_by"], "nobody (no AI cost)");
    }
}
