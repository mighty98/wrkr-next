//! Visual test report generator — produces self-contained HTML reports with embedded
//! images, deviation tables, fidelity scores, and pass/fail badges. Also generates
//! JSON reports for CI integration.

use crate::design_compare::{DesignComparison, IssueSeverity};
use crate::visual_scheduler::{RunTrigger, VisualRunResult};
use serde::{Deserialize, Serialize};
use std::path::Path;

// ═══════════════════════════════════════════════════════════════════════════
//  Report Types
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualReport {
    pub report_id: String,
    pub run_id: String,
    pub generated_at: u64,
    pub trigger: String,
    pub summary: ReportSummary,
    pub pages: Vec<PageReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReportSummary {
    pub total_comparisons: usize,
    pub passed: usize,
    pub failed: usize,
    pub aggregate_fidelity: f64,
    pub critical_issues: usize,
    pub high_issues: usize,
    pub medium_issues: usize,
    pub low_issues: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PageReport {
    pub mapping_name: String,
    pub target_url: String,
    pub comparisons: Vec<ComparisonReport>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ComparisonReport {
    pub viewport: String,
    pub browser: String,
    pub fidelity_score: f64,
    pub passed: bool,
    pub pixel_diff_pct: Option<f64>,
    pub style_deviations: usize,
    pub text_deviations: usize,
    pub layout_deviations: usize,
    pub issues: Vec<IssueReport>,
    pub baseline_image_key: Option<String>,
    pub current_image_key: Option<String>,
    pub diff_image_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueReport {
    pub severity: String,
    pub category: String,
    pub message: String,
    pub element: String,
    pub property: Option<String>,
    pub expected: Option<String>,
    pub actual: Option<String>,
}

// ═══════════════════════════════════════════════════════════════════════════
//  Report Builder
// ═══════════════════════════════════════════════════════════════════════════

pub fn build_report(
    run: &VisualRunResult,
    comparisons: &[(String, Vec<DesignComparison>)],
) -> VisualReport {
    let report_id = format!("report-{}", run.run_id);

    let mut total = 0usize;
    let mut passed = 0usize;
    let mut failed = 0usize;
    let mut all_fidelity = Vec::new();
    let mut critical = 0usize;
    let mut high = 0usize;
    let mut medium = 0usize;
    let mut low = 0usize;

    let mut pages = Vec::new();

    for (mapping_name, comps) in comparisons {
        let mut page_comps = Vec::new();
        let url = comps
            .first()
            .map(|c| c.mapping_name.clone())
            .unwrap_or_default();

        for comp in comps {
            total += 1;
            let comp_passed = comp.fidelity_score >= 90.0;
            if comp_passed {
                passed += 1;
            } else {
                failed += 1;
            }
            all_fidelity.push(comp.fidelity_score);

            for i in &comp.issues {
                match i.severity {
                    IssueSeverity::Critical => critical += 1,
                    IssueSeverity::High => high += 1,
                    IssueSeverity::Medium => medium += 1,
                    IssueSeverity::Low => low += 1,
                }
            }

            let issues: Vec<IssueReport> = comp
                .issues
                .iter()
                .map(|i| IssueReport {
                    severity: format!("{:?}", i.severity),
                    category: i.category.clone(),
                    message: i.message.clone(),
                    element: i.element.clone(),
                    property: i.property.clone(),
                    expected: None,
                    actual: None,
                })
                .collect();

            page_comps.push(ComparisonReport {
                viewport: format!("{}x{}", comp.viewport.width, comp.viewport.height),
                browser: comp.browser.clone(),
                fidelity_score: comp.fidelity_score,
                passed: comp_passed,
                pixel_diff_pct: comp.pixel_result.as_ref().map(|p| p.diff_percentage),
                style_deviations: comp.style_deviations.len(),
                text_deviations: comp.text_deviations.len(),
                layout_deviations: comp.layout_deviations.len(),
                issues,
                baseline_image_key: None,
                current_image_key: None,
                diff_image_key: None,
            });
        }

        pages.push(PageReport {
            mapping_name: mapping_name.clone(),
            target_url: url,
            comparisons: page_comps,
        });
    }

    let agg = if all_fidelity.is_empty() {
        100.0
    } else {
        all_fidelity.iter().sum::<f64>() / all_fidelity.len() as f64
    };

    VisualReport {
        report_id,
        run_id: run.run_id.clone(),
        generated_at: unix_ts(),
        trigger: format!("{:?}", run.trigger),
        summary: ReportSummary {
            total_comparisons: total,
            passed,
            failed,
            aggregate_fidelity: agg,
            critical_issues: critical,
            high_issues: high,
            medium_issues: medium,
            low_issues: low,
        },
        pages,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//  HTML Report Generation
// ═══════════════════════════════════════════════════════════════════════════

pub fn generate_html_report(report: &VisualReport) -> String {
    let mut html = String::with_capacity(16384);

    // Header
    html.push_str("<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
    html.push_str("<title>wrkr Visual Test Report</title>");
    html.push_str("<style>");
    html.push_str(REPORT_CSS);
    html.push_str("</style></head><body>");

    // Title bar
    html.push_str(&format!(
        "<header><h1>Visual Test Report</h1><div class=\"meta\">Run: {} | Generated: {} | Trigger: {}</div></header>",
        report.run_id,
        format_timestamp(report.generated_at),
        report.trigger
    ));

    // Summary cards
    let s = &report.summary;
    let status_class = if s.failed == 0 { "pass" } else { "fail" };
    html.push_str("<section class=\"summary\">");
    html.push_str(&format!(
        "<div class=\"card {}\"><div class=\"num\">{:.1}</div><div class=\"label\">Fidelity</div></div>",
        status_class, s.aggregate_fidelity
    ));
    html.push_str(&format!(
        "<div class=\"card pass\"><div class=\"num\">{}</div><div class=\"label\">Passed</div></div>",
        s.passed
    ));
    html.push_str(&format!(
        "<div class=\"card fail\"><div class=\"num\">{}</div><div class=\"label\">Failed</div></div>",
        s.failed
    ));
    html.push_str(&format!(
        "<div class=\"card\"><div class=\"num\">{}</div><div class=\"label\">Total</div></div>",
        s.total_comparisons
    ));

    if s.critical_issues > 0 {
        html.push_str(&format!(
            "<div class=\"card critical\"><div class=\"num\">{}</div><div class=\"label\">Critical</div></div>",
            s.critical_issues
        ));
    }
    if s.high_issues > 0 {
        html.push_str(&format!(
            "<div class=\"card high\"><div class=\"num\">{}</div><div class=\"label\">High</div></div>",
            s.high_issues
        ));
    }
    html.push_str("</section>");

    // Per-page results
    for page in &report.pages {
        html.push_str(&format!(
            "<section class=\"page\"><h2>{}</h2><p class=\"url\">{}</p>",
            page.mapping_name, page.target_url
        ));

        for comp in &page.comparisons {
            let badge = if comp.passed {
                "<span class=\"badge pass\">PASS</span>"
            } else {
                "<span class=\"badge fail\">FAIL</span>"
            };
            html.push_str(&format!(
                "<div class=\"comparison\"><div class=\"comp-header\">{} <strong>{} — {}</strong> Score: {:.1}</div>",
                badge, comp.viewport, comp.browser, comp.fidelity_score
            ));

            if let Some(pct) = comp.pixel_diff_pct {
                html.push_str(&format!("<p>Pixel diff: {:.3}%</p>", pct));
            }

            html.push_str(&format!(
                "<p>Deviations: {} style, {} text, {} layout</p>",
                comp.style_deviations, comp.text_deviations, comp.layout_deviations
            ));

            // Issues table
            if !comp.issues.is_empty() {
                html.push_str("<table><thead><tr><th>Severity</th><th>Category</th><th>Element</th><th>Message</th></tr></thead><tbody>");
                for issue in &comp.issues {
                    html.push_str(&format!(
                        "<tr class=\"sev-{}\"><td>{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
                        issue.severity.to_lowercase(),
                        issue.severity,
                        issue.category,
                        issue.element,
                        issue.message
                    ));
                }
                html.push_str("</tbody></table>");
            }

            html.push_str("</div>");
        }

        html.push_str("</section>");
    }

    html.push_str("</body></html>");
    html
}

const REPORT_CSS: &str = r#"
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:#0f1117;color:#e1e4ea;line-height:1.6;padding:24px}
header{border-bottom:1px solid #2a2d35;padding-bottom:16px;margin-bottom:24px}
h1{font-size:24px;font-weight:700}
h2{font-size:18px;font-weight:600;margin-bottom:8px}
.meta{color:#8b8fa3;font-size:13px;margin-top:4px}
.summary{display:flex;gap:12px;flex-wrap:wrap;margin-bottom:32px}
.card{background:#1a1d27;border:1px solid #2a2d35;border-radius:8px;padding:16px 20px;min-width:100px;text-align:center}
.card .num{font-size:28px;font-weight:700}
.card .label{font-size:12px;color:#8b8fa3;margin-top:4px}
.card.pass{border-color:#22c55e}.card.pass .num{color:#22c55e}
.card.fail{border-color:#ef4444}.card.fail .num{color:#ef4444}
.card.critical{border-color:#dc2626}.card.critical .num{color:#dc2626}
.card.high{border-color:#f97316}.card.high .num{color:#f97316}
.page{background:#1a1d27;border:1px solid #2a2d35;border-radius:8px;padding:20px;margin-bottom:16px}
.url{color:#8b8fa3;font-size:13px;margin-bottom:12px}
.comparison{background:#14161e;border:1px solid #2a2d35;border-radius:6px;padding:16px;margin-bottom:12px}
.comp-header{margin-bottom:8px}
.badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:700;margin-right:8px}
.badge.pass{background:#22c55e20;color:#22c55e;border:1px solid #22c55e40}
.badge.fail{background:#ef444420;color:#ef4444;border:1px solid #ef444440}
table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}
th{text-align:left;padding:8px;border-bottom:1px solid #2a2d35;color:#8b8fa3;font-weight:500}
td{padding:8px;border-bottom:1px solid #1a1d27}
.sev-critical td:first-child{color:#dc2626;font-weight:700}
.sev-high td:first-child{color:#f97316;font-weight:600}
.sev-medium td:first-child{color:#eab308}
.sev-low td:first-child{color:#8b8fa3}
p{margin-bottom:8px;font-size:14px}
"#;

// ═══════════════════════════════════════════════════════════════════════════
//  JSON Report
// ═══════════════════════════════════════════════════════════════════════════

pub fn generate_json_report(report: &VisualReport) -> String {
    serde_json::to_string_pretty(report).unwrap_or_default()
}

// ═══════════════════════════════════════════════════════════════════════════
//  Persistence
// ═══════════════════════════════════════════════════════════════════════════

pub fn save_report(project_root: &Path, report: &VisualReport, html: &str) {
    let dir = project_root.join(".wrkr/visual/reports").join(&report.run_id);
    let _ = std::fs::create_dir_all(&dir);

    // HTML
    let _ = std::fs::write(dir.join("report.html"), html);
    // JSON
    let _ = std::fs::write(dir.join("report.json"), generate_json_report(report));
    // Summary
    if let Ok(summary) = serde_json::to_string_pretty(&report.summary) {
        let _ = std::fs::write(dir.join("summary.json"), summary);
    }
}

pub fn load_report(project_root: &Path, run_id: &str) -> Option<VisualReport> {
    let path = project_root
        .join(".wrkr/visual/reports")
        .join(run_id)
        .join("report.json");
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|d| serde_json::from_str(&d).ok())
}

pub fn load_report_html(project_root: &Path, run_id: &str) -> Option<String> {
    let path = project_root
        .join(".wrkr/visual/reports")
        .join(run_id)
        .join("report.html");
    std::fs::read_to_string(&path).ok()
}

pub fn list_reports(project_root: &Path) -> Vec<String> {
    let dir = project_root.join(".wrkr/visual/reports");
    if !dir.exists() {
        return Vec::new();
    }
    std::fs::read_dir(&dir)
        .ok()
        .map(|entries| {
            entries
                .flatten()
                .filter_map(|e| {
                    if e.path().is_dir() {
                        e.file_name().to_str().map(|s| s.to_string())
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn format_timestamp(ts: u64) -> String {
    let secs_per_day = 86400u64;
    let days = ts / secs_per_day;
    let rem = ts % secs_per_day;
    let h = rem / 3600;
    let m = (rem % 3600) / 60;
    let (y, mo, d) = days_to_ymd(days);
    format!("{:04}-{:02}-{:02} {:02}:{:02} UTC", y, mo, d, h, m)
}

fn days_to_ymd(mut days: u64) -> (u64, u64, u64) {
    days += 719468;
    let era = days / 146097;
    let doe = days - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if mo <= 2 { y + 1 } else { y };
    (y, mo, d)
}

fn unix_ts() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
