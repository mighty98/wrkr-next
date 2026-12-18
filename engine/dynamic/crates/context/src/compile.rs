use wrkr_core::graph::Graph;
use wrkr_core::symbol::{Annotation, ResolveSource};
use wrkr_core::tier::Tier;
use crate::atoms::PromptAtoms;
use crate::enrich::EnrichedItem;
use crate::intent::Intent;

/// Formalized context budget with explicit tier allocations.
/// Each tier gets a percentage of the total budget; the compiler
/// fills from must-have down to nice-to-have, stopping when full.
#[derive(Debug, Clone)]
pub struct ContextBudget {
    pub total_bytes: usize,
    /// Fraction (0.0-1.0) of budget for must-have: task block, error context, user refs
    pub must_have_pct: f32,
    /// Fraction for should-have: targets (full source) + immediate deps (signatures)
    pub should_have_pct: f32,
    /// Fraction for nice-to-have: transitive context, co-changes, proof results
    pub nice_to_have_pct: f32,
    /// Fraction for compressed: everything else as one-line summaries
    pub compressed_pct: f32,
}

impl Default for ContextBudget {
    fn default() -> Self {
        Self {
            total_bytes: 16_384,
            must_have_pct: 0.10,
            should_have_pct: 0.50,
            nice_to_have_pct: 0.25,
            compressed_pct: 0.15,
        }
    }
}

impl ContextBudget {
    pub fn with_total(total_bytes: usize) -> Self {
        Self { total_bytes, ..Self::default() }
    }

    pub fn must_have_bytes(&self) -> usize {
        (self.total_bytes as f32 * self.must_have_pct) as usize
    }

    pub fn should_have_bytes(&self) -> usize {
        (self.total_bytes as f32 * self.should_have_pct) as usize
    }

    pub fn nice_to_have_bytes(&self) -> usize {
        (self.total_bytes as f32 * self.nice_to_have_pct) as usize
    }

    pub fn compressed_bytes(&self) -> usize {
        (self.total_bytes as f32 * self.compressed_pct) as usize
    }
}

/// Compile enriched symbols + atoms into a TOON-structured prompt.
///
/// The output is a single string that replaces the old Renderer output.
/// It is structured for optimal LLM consumption:
///
///   task{intent,confidence}: ...
///   target[N]{...}: ...
///   [full source blocks]
///   deps[N]{...}: ...
///   context[N]{...}: ...
///   alerts[N]{...}: ...
///
/// TOON format: field names declared once in the header, values as
/// compact rows. Saves 30-60% tokens vs JSON for tabular data.
pub fn compile(
    atoms: &PromptAtoms,
    items: &[EnrichedItem],
    intent: Intent,
    intent_confidence: f32,
    graph: &Graph,
    max_bytes: usize,
) -> String {
    let mut output = String::with_capacity(max_bytes.min(64 * 1024));
    let mut used = 0;

    // ── Task block ──────────────────────────────────────────────────────
    let task_line = format!("task{{intent,confidence}}:\n  {},{:.2}\n", intent, intent_confidence);
    append(&mut output, &mut used, &task_line, max_bytes);

    // ── User refs from prompt atoms (file refs + error frames) ───────────
    if !atoms.file_refs.is_empty() && used < max_bytes {
        let ref_lines: Vec<String> = atoms.file_refs.iter()
            .map(|f| {
                let lines_str = if f.lines.is_empty() {
                    "".to_string()
                } else {
                    format!(",{}", f.lines.iter().map(|l| l.to_string()).collect::<Vec<_>>().join(","))
                };
                format!("  {}{}\n", escape_toon_field(&f.raw), lines_str)
            })
            .collect();
        if !ref_lines.is_empty() {
            let header = format!("\nuser_refs[{}]{{file,lines}}:\n", atoms.file_refs.len());
            append(&mut output, &mut used, &header, max_bytes);
            for line in ref_lines {
                if used + line.len() > max_bytes { break; }
                append(&mut output, &mut used, &line, max_bytes);
            }
        }
    }
    if !atoms.error_frames.is_empty() && used < max_bytes {
        let frame_lines: Vec<String> = atoms.error_frames.iter()
            .filter_map(|e| e.file.as_ref().map(|f| format!("  {},{}\n", escape_toon_field(f), e.line.unwrap_or(0))))
            .collect();
        if !frame_lines.is_empty() {
            let header = format!("\nerror_context[{}]{{file,line}}:\n", frame_lines.len());
            append(&mut output, &mut used, &header, max_bytes);
            for line in frame_lines {
                if used + line.len() > max_bytes { break; }
                append(&mut output, &mut used, &line, max_bytes);
            }
        }
    }

    // Partition items by tier, sorted by relevance density (B2: information-theoretic allocation).
    // Higher relevance_density = more information per byte = prioritized for budget.
    let mut targets: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Target && !i.dedup)
        .collect();
    targets.sort_by(|a, b| relevance_density(b).partial_cmp(&relevance_density(a)).unwrap_or(std::cmp::Ordering::Equal));

    let mut directs: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Direct && !i.dedup)
        .collect();
    directs.sort_by(|a, b| relevance_density(b).partial_cmp(&relevance_density(a)).unwrap_or(std::cmp::Ordering::Equal));

    let mut transitives: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Transitive && !i.dedup)
        .collect();
    transitives.sort_by(|a, b| relevance_density(b).partial_cmp(&relevance_density(a)).unwrap_or(std::cmp::Ordering::Equal));

    let cochanges: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Cochange)
        .collect();

    // Collect all annotations for the alerts block
    let mut alerts: Vec<String> = Vec::new();
    for item in items {
        for ann in &item.annotations {
            alerts.push(format_annotation(ann, &item.symbol.name));
        }
    }

    // ── Target block (TOON header + full source) ────────────────────────
    if !targets.is_empty() {
        let header = format!(
            "\ntarget[{}]{{symbol,kind,file,lines,health}}:\n",
            targets.len()
        );
        append(&mut output, &mut used, &header, max_bytes);

        for item in &targets {
            let file_path = graph.file_path(item.symbol.file_id).unwrap_or_default();
            let meta = format!(
                "  {},{:?},{},{}:{},{}\n",
                item.symbol.name,
                item.symbol.kind,
                file_path,
                item.symbol.start,
                item.symbol.end,
                health_label(&item.symbol),
            );
            append(&mut output, &mut used, &meta, max_bytes);

            // Full source in a fenced code block
            let source = item.symbol.source();
            if !source.is_empty() {
                let lang = infer_lang(&file_path);
                let block = format!("\n```{}\n// {}:{}-{}\n{}\n```\n", lang, file_path, item.symbol.start, item.symbol.end, source);
                if used + block.len() <= max_bytes {
                    append(&mut output, &mut used, &block, max_bytes);
                }
            }

            // Call chain context
            if !item.call_chain.is_empty() {
                let chain = format!("  // called by: {}\n", item.call_chain.join(" → "));
                append(&mut output, &mut used, &chain, max_bytes);
            }
        }
    }

    // ── Deps block (TOON tabular — signatures only) ─────────────────────
    if !directs.is_empty() && used < max_bytes {
        let header = format!(
            "\ndeps[{}]{{symbol,kind,relation,signature}}:\n",
            directs.len()
        );
        append(&mut output, &mut used, &header, max_bytes);

        for item in &directs {
            let sig = item.symbol.signature();
            let sig_line = sig.lines().next().unwrap_or("").trim();
            let relation = match item.resolved.source {
                ResolveSource::GraphExpansion => "dep",
                _ => "related",
            };
            let row = format!(
                "  {},{:?},{},{}\n",
                item.symbol.name,
                item.symbol.kind,
                relation,
                escape_toon_field(sig_line),
            );
            if used + row.len() > max_bytes {
                break;
            }
            append(&mut output, &mut used, &row, max_bytes);
        }
    }

    // ── Context block (one-line summaries for peripheral symbols) ────────
    // Group transitives by file to avoid redundancy
    if !transitives.is_empty() && used < max_bytes {
        let grouped = group_by_file(&transitives, graph);

        if grouped.len() < transitives.len() / 2 {
            // Many symbols per file: use file-level summaries
            let header = format!("\ncontext[{}]{{file,symbols,count}}:\n", grouped.len());
            append(&mut output, &mut used, &header, max_bytes);

            for (file, names) in &grouped {
                let preview: Vec<&str> = names.iter().take(5).map(|s| s.as_str()).collect();
                let more = if names.len() > 5 { format!(" +{}", names.len() - 5) } else { String::new() };
                let row = format!("  {},{}{},{}\n", file, preview.join(";"), more, names.len());
                if used + row.len() > max_bytes { break; }
                append(&mut output, &mut used, &row, max_bytes);
            }
        } else {
            // Few symbols per file: individual summaries
            let header = format!("\ncontext[{}]{{symbol,kind,relevance,note}}:\n", transitives.len());
            append(&mut output, &mut used, &header, max_bytes);

            for item in &transitives {
                let sig = item.symbol.signature();
                let first_line = sig.lines().next().unwrap_or(&item.symbol.name).trim();
                let row = format!(
                    "  {},{:?},{:.2},{}\n",
                    item.symbol.name,
                    item.symbol.kind,
                    item.resolved.score,
                    escape_toon_field(first_line),
                );
                if used + row.len() > max_bytes { break; }
                append(&mut output, &mut used, &row, max_bytes);
            }
        }
    }

    // ── Co-change hints ─────────────────────────────────────────────────
    if !cochanges.is_empty() && used < max_bytes {
        let header = format!("\ncochanges[{}]{{symbol,note}}:\n", cochanges.len());
        append(&mut output, &mut used, &header, max_bytes);

        for item in &cochanges {
            let row = format!("  {},frequently changed together\n", item.symbol.name);
            if used + row.len() > max_bytes { break; }
            append(&mut output, &mut used, &row, max_bytes);
        }
    }

    // ── Alerts block (security, code smells) ────────────────────────────
    if !alerts.is_empty() && used < max_bytes {
        let header = format!("\nalerts[{}]{{type,severity,detail}}:\n", alerts.len());
        append(&mut output, &mut used, &header, max_bytes);

        for alert in &alerts {
            let row = format!("  {}\n", alert);
            if used + row.len() > max_bytes { break; }
            append(&mut output, &mut used, &row, max_bytes);
        }
    }

    // ── Dedup notices ───────────────────────────────────────────────────
    let deduped: Vec<&EnrichedItem> = items.iter().filter(|i| i.dedup).collect();
    if !deduped.is_empty() && used < max_bytes {
        let notice = format!(
            "\n// {} symbol(s) omitted: match your pasted code. Deps shown above.\n",
            deduped.len()
        );
        append(&mut output, &mut used, &notice, max_bytes);
    }

    output
}

fn append(output: &mut String, used: &mut usize, text: &str, max_bytes: usize) {
    if *used + text.len() <= max_bytes {
        output.push_str(text);
        *used += text.len();
    }
}

fn format_annotation(ann: &Annotation, sym_name: &str) -> String {
    match ann {
        Annotation::Unsafe => format!("unsafe,medium,{} contains unsafe block", sym_name),
        Annotation::HardcodedSecret { pattern } => {
            format!("secret,high,{} contains hardcoded {} pattern", sym_name, pattern)
        }
        Annotation::SqlInjection => {
            format!("sqli,high,{} has potential SQL injection via string concatenation", sym_name)
        }
        Annotation::VulnerableDep { cve, severity, package } => {
            format!("vuln,{},{} uses {} — {}", severity, sym_name, package, cve)
        }
        Annotation::ProofResult { state, crashes, invariants, violations } => {
            let severity = if *crashes > 0 || *violations > 0 { "high" } else { "info" };
            if *violations > 0 {
                format!("proof,{},{}: {} ({} crashes, {} invariants, {} contract violations)", severity, sym_name, state, crashes, invariants, violations)
            } else {
                format!("proof,{},{}: {} ({} crashes, {} invariants)", severity, sym_name, state, crashes, invariants)
            }
        }
        Annotation::ComponentMeta(meta) => {
            format!("component,info,{} is a {} component with {} props, {} interactive elements",
                sym_name, meta.framework, meta.props.len(), meta.interactive_element_count)
        }
        Annotation::RouteMeta(meta) => {
            format!("route,info,{} {} {} ({} framework, {} branches)",
                sym_name, meta.method, meta.path, meta.framework, meta.branch_count)
        }
        Annotation::ConfigMeta(meta) => {
            format!("config,info,{} reads {} (type: {})", sym_name, meta.key, meta.config_type)
        }
        Annotation::TestMeta(meta) => {
            let subject = meta.subject_name.as_deref().unwrap_or("unknown");
            format!("test,info,{} tests {} ({})", sym_name, subject, meta.framework)
        }
        Annotation::TaintSummary { cwes, sinks, sanitized } => {
            if cwes.is_empty() {
                return String::new();
            }
            let severity = if *sanitized { "medium" } else { "high" };
            let sink_detail = if sinks.is_empty() { String::new() } else { format!(" via {}", sinks.join(", ")) };
            format!("taint,{},{} has unsanitized flow for {}{}", severity, sym_name, cwes.join(", "), sink_detail)
        }
    }
}

fn health_label(sym: &wrkr_core::symbol::Symbol) -> &'static str {
    match sym.health {
        wrkr_core::symbol::Health::Stable => "stable",
        wrkr_core::symbol::Health::Volatile => "volatile",
        wrkr_core::symbol::Health::Fragile => "fragile",
        wrkr_core::symbol::Health::Deprecated => "deprecated",
        wrkr_core::symbol::Health::New => "new",
    }
}

fn infer_lang(file_path: &str) -> &'static str {
    if file_path.ends_with(".rs") { "rust" }
    else if file_path.ends_with(".py") { "python" }
    else if file_path.ends_with(".ts") || file_path.ends_with(".tsx") { "typescript" }
    else if file_path.ends_with(".js") || file_path.ends_with(".jsx") { "javascript" }
    else if file_path.ends_with(".go") { "go" }
    else if file_path.ends_with(".java") { "java" }
    else { "" }
}

fn escape_toon_field(s: &str) -> String {
    if s.contains(',') || s.contains('\n') {
        format!("\"{}\"", s.replace('"', "\\\"").replace('\n', " "))
    } else {
        s.to_string()
    }
}

/// Produce a maximally compressed context optimized for token savings.
/// Instead of full source, targets get signature + proof annotation + taint summary.
/// Dependencies get one-line signatures. Everything else is a name-only reference.
pub fn compile_compressed(
    atoms: &PromptAtoms,
    items: &[EnrichedItem],
    intent: Intent,
    intent_confidence: f32,
    graph: &Graph,
    budget: &ContextBudget,
) -> String {
    let max_bytes = budget.total_bytes;
    let must_have_cap = budget.must_have_bytes();
    let should_have_cap = budget.should_have_bytes();
    let nice_to_have_cap = budget.nice_to_have_bytes();

    let mut output = String::with_capacity(max_bytes.min(64 * 1024));
    let mut used = 0;
    let mut must_have_used = 0usize;
    let mut should_have_used = 0usize;
    let mut nice_to_have_used = 0usize;

    // ── Must-have tier: task block + error context ──────────────────────
    let task_line = format!("task{{intent,confidence}}:\n  {},{:.2}\n", intent, intent_confidence);
    must_have_used += task_line.len();
    append(&mut output, &mut used, &task_line, max_bytes);

    if !atoms.error_frames.is_empty() && must_have_used < must_have_cap {
        let frame_lines: Vec<String> = atoms.error_frames.iter()
            .filter_map(|e| e.file.as_ref().map(|f| format!("  {},{}\n", escape_toon_field(f), e.line.unwrap_or(0))))
            .collect();
        if !frame_lines.is_empty() {
            let header = format!("\nerror_context[{}]{{file,line}}:\n", frame_lines.len());
            must_have_used += header.len();
            append(&mut output, &mut used, &header, max_bytes);
            for line in frame_lines {
                if must_have_used + line.len() > must_have_cap { break; }
                must_have_used += line.len();
                append(&mut output, &mut used, &line, max_bytes);
            }
        }
    }

    let targets: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Target && !i.dedup)
        .collect();
    let directs: Vec<&EnrichedItem> = items.iter()
        .filter(|i| i.resolved.tier == Tier::Direct && !i.dedup)
        .collect();
    let others: Vec<&EnrichedItem> = items.iter()
        .filter(|i| !matches!(i.resolved.tier, Tier::Target | Tier::Direct) && !i.dedup)
        .collect();

    // ── Should-have tier: targets (sig+proof+taint) + deps (signatures) ─
    if !targets.is_empty() {
        let header = format!("\ntarget[{}]{{symbol,signature,proof,taint}}:\n", targets.len());
        should_have_used += header.len();
        append(&mut output, &mut used, &header, max_bytes);

        for item in &targets {
            let sig = item.symbol.signature();
            let sig_line = sig.lines().next().unwrap_or(&item.symbol.name).trim();

            let proof_summary = build_proof_summary(&item.annotations);
            let taint_summary = build_taint_summary(graph, &item.symbol);

            let row = format!(
                "  {},{},{},{}\n",
                item.symbol.name,
                escape_toon_field(sig_line),
                proof_summary,
                taint_summary,
            );
            if should_have_used + row.len() > should_have_cap { break; }
            should_have_used += row.len();
            append(&mut output, &mut used, &row, max_bytes);

            if !item.call_chain.is_empty() {
                let chain = format!("  // chain: {}\n", item.call_chain.join(" → "));
                if should_have_used + chain.len() <= should_have_cap {
                    should_have_used += chain.len();
                    append(&mut output, &mut used, &chain, max_bytes);
                }
            }
        }
    }

    // Deps get remaining should-have budget
    let deps_budget = should_have_cap.saturating_sub(should_have_used);
    let mut deps_used = 0usize;
    if !directs.is_empty() && deps_budget > 0 && used < max_bytes {
        let header = format!("\ndeps[{}]{{symbol,signature}}:\n", directs.len());
        deps_used += header.len();
        append(&mut output, &mut used, &header, max_bytes);

        for item in &directs {
            let sig = item.symbol.signature();
            let sig_line = sig.lines().next().unwrap_or("").trim();
            let row = format!("  {},{}\n", item.symbol.name, escape_toon_field(sig_line));
            if deps_used + row.len() > deps_budget { break; }
            deps_used += row.len();
            append(&mut output, &mut used, &row, max_bytes);
        }
    }

    // ── Nice-to-have tier: peripheral symbols + alerts ──────────────────
    if !others.is_empty() && nice_to_have_used < nice_to_have_cap && used < max_bytes {
        let names: Vec<&str> = others.iter().map(|i| i.symbol.name.as_str()).collect();
        let summary = format!("\nperipheral[{}]: {}\n", others.len(), names.join(", "));
        if nice_to_have_used + summary.len() <= nice_to_have_cap {
            nice_to_have_used += summary.len();
            append(&mut output, &mut used, &summary, max_bytes);
        }
    }

    let mut alerts: Vec<String> = Vec::new();
    for item in items {
        for ann in &item.annotations {
            let formatted = format_annotation(ann, &item.symbol.name);
            if !formatted.is_empty() {
                alerts.push(formatted);
            }
        }
    }
    if !alerts.is_empty() && nice_to_have_used < nice_to_have_cap && used < max_bytes {
        let header = format!("\nalerts[{}]{{type,severity,detail}}:\n", alerts.len());
        nice_to_have_used += header.len();
        append(&mut output, &mut used, &header, max_bytes);
        for alert in &alerts {
            let row = format!("  {}\n", alert);
            if nice_to_have_used + row.len() > nice_to_have_cap { break; }
            nice_to_have_used += row.len();
            append(&mut output, &mut used, &row, max_bytes);
        }
    }

    output
}

/// Summarize proof annotations into a compact one-line string.
fn build_proof_summary(annotations: &[Annotation]) -> String {
    for ann in annotations {
        if let Annotation::ProofResult { state, crashes, invariants, violations } = ann {
            if *violations > 0 {
                return format!("{}(crash={},inv={},viol={})", state, crashes, invariants, violations);
            }
            return format!("{}(crash={},inv={})", state, crashes, invariants);
        }
    }
    "untested".to_string()
}

/// Summarize taint flows touching a symbol into a compact representation.
/// Reads pre-computed TaintSummary annotations (set during indexing by the proof engine),
/// plus legacy SqlInjection and VulnerableDep annotations.
fn build_taint_summary(graph: &Graph, sym: &wrkr_core::symbol::Symbol) -> String {
    for ann in &sym.annotations {
        if let Annotation::TaintSummary { cwes, sinks, sanitized } = ann {
            if cwes.is_empty() {
                return "clean".to_string();
            }
            let cwe_str = cwes.join("+");
            let sink_str = if sinks.is_empty() { String::new() } else { format!("→{}", sinks.join(",")) };
            let san = if *sanitized { "/partial" } else { "" };
            return format!("TAINT({}{}{})", cwe_str, sink_str, san);
        }
    }

    if sym.annotations.iter().any(|a| matches!(a, Annotation::SqlInjection)) {
        return "TAINTED(CWE-89)".to_string();
    }

    if let Some(Annotation::VulnerableDep { cve, .. }) = sym.annotations.iter().find(|a| matches!(a, Annotation::VulnerableDep { .. })) {
        return format!("vuln_dep({})", cve);
    }

    // Walk outgoing edges to check if any direct dep has taint annotations
    for edge in &sym.outgoing {
        if let Some(dep) = graph.get(edge.target) {
            for ann in &dep.annotations {
                match ann {
                    Annotation::TaintSummary { cwes, .. } if !cwes.is_empty() => {
                        return format!("dep_taint({})", cwes.join("+"));
                    }
                    Annotation::SqlInjection => {
                        return "dep_taint(CWE-89)".to_string();
                    }
                    _ => {}
                }
            }
        }
    }

    "clean".to_string()
}

/// B2: Information-theoretic budget allocation.
/// Symbols with high score but small source size are more information-dense
/// and should be prioritized within their tier.
fn relevance_density(item: &EnrichedItem) -> f64 {
    let source_bytes = item.symbol.footprint().max(1) as f64;
    item.resolved.score / source_bytes
}

fn group_by_file(items: &[&EnrichedItem], graph: &Graph) -> Vec<(String, Vec<String>)> {
    let mut groups: std::collections::BTreeMap<String, Vec<String>> = std::collections::BTreeMap::new();

    for item in items {
        let file = graph.file_path(item.symbol.file_id).unwrap_or_else(|| "unknown".to_string());
        groups.entry(file).or_default().push(item.symbol.name.clone());
    }

    groups.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escape_toon_field_with_comma() {
        assert_eq!(
            escape_toon_field("fn foo(a: i32, b: i32)"),
            "\"fn foo(a: i32, b: i32)\""
        );
    }

    #[test]
    fn escape_toon_field_without_comma() {
        assert_eq!(escape_toon_field("fn foo()"), "fn foo()");
    }

    #[test]
    fn infer_lang_rust() {
        assert_eq!(infer_lang("src/main.rs"), "rust");
    }

    #[test]
    fn infer_lang_python() {
        assert_eq!(infer_lang("app/handler.py"), "python");
    }
}
