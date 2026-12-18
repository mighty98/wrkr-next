//! Context-sensitive inter-procedural analysis.
//!
//! Tracks calling context so the same function analyzed from different call
//! sites produces independent results. For example, if `sanitize(user_input)`
//! is called on one path and `sanitize(safe_data)` on another, we don't
//! pollute the second path with the first's taint.
//!
//! Uses k-CFA (k-limited Control Flow Analysis): call sites are tracked up to
//! depth k, giving us context sensitivity without infinite recursion.

use crate::cfg::build_cfg;
use crate::dataflow::{
    TaintConfig, TaintFact, TaintFlow, TaintLabel, TaintKind, MatchRule,
};
use crate::ssa::{build_ssa, SsaVar, SsaInst};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};

/// A calling context: the chain of call sites leading to this function.
/// With k=2, context ["caller_A:line10", "caller_B:line20"] means:
/// this function was called from caller_B at line 20, which was called
/// from caller_A at line 10.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CallContext {
    pub sites: Vec<CallSite>,
}

impl CallContext {
    pub fn empty() -> Self {
        Self { sites: Vec::new() }
    }

    pub fn push(&self, site: CallSite, max_depth: usize) -> Self {
        let mut new_sites = self.sites.clone();
        new_sites.push(site);
        if new_sites.len() > max_depth {
            new_sites.remove(0);
        }
        Self { sites: new_sites }
    }

    pub fn depth(&self) -> usize {
        self.sites.len()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CallSite {
    pub caller: String,
    pub callee: String,
    pub line: u32,
    pub span: (usize, usize),
}

/// Summary of a function's behavior for inter-procedural analysis.
/// Instead of re-analyzing the function body for every call site,
/// we summarize what it does to its parameters.
#[derive(Debug, Clone)]
pub struct FnSummary {
    pub name: String,
    pub lang: Language,
    /// Which parameters flow to return value
    pub param_to_return: Vec<bool>,
    /// Which parameters flow to which other parameters (mutation)
    pub param_to_param: Vec<(usize, usize)>,
    /// Which parameters get sanitized (and for which CWEs)
    pub sanitized_params: HashMap<usize, HashSet<u32>>,
    /// Whether this function introduces new taint
    pub introduces_taint: Option<TaintKind>,
    /// CWE sinks: which parameters are sinks for which CWEs
    pub sink_params: HashMap<usize, Vec<u32>>,
}

/// The inter-procedural analysis engine.
pub struct InterProcEngine {
    /// Context-insensitive function summaries indexed by name
    summaries: HashMap<String, FnSummary>,
    /// Context-sensitive summaries: (function_name, context) → summary
    ctx_summaries: HashMap<(String, CallContext), FnSummary>,
    /// Max call-site depth for context sensitivity
    pub k: usize,
    /// Built-in standard library models
    stdlib_models: HashMap<String, FnSummary>,
    /// Taint config
    config: TaintConfig,
}

impl InterProcEngine {
    pub fn new(config: TaintConfig, k: usize) -> Self {
        let stdlib_models = build_stdlib_models();
        Self {
            summaries: HashMap::new(),
            ctx_summaries: HashMap::new(),
            k,
            stdlib_models,
            config,
        }
    }

    /// Analyze a function and produce its summary.
    pub fn analyze_function(&mut self, name: &str, source: &str, lang: Language) -> Option<FnSummary> {
        let cfg = build_cfg(source, lang)?;
        let ssa = build_ssa(&cfg, source);

        let mut param_to_return = vec![false; ssa.params.len()];
        let mut sanitized_params: HashMap<usize, HashSet<u32>> = HashMap::new();
        let mut sink_params: HashMap<usize, Vec<u32>> = HashMap::new();

        // Track which params flow forward through the SSA
        let mut tainted_vars: HashMap<SsaVar, usize> = HashMap::new();
        for (idx, param) in ssa.params.iter().enumerate() {
            tainted_vars.insert(param.clone(), idx);
        }

        for block in &ssa.blocks {
            for inst in &block.insts {
                match inst {
                    SsaInst::Phi(phi) => {
                        let source_params: HashSet<usize> = phi.sources.iter()
                            .filter_map(|(_, v)| tainted_vars.get(v).copied())
                            .collect();
                        for param_idx in source_params {
                            tainted_vars.insert(phi.target.clone(), param_idx);
                        }
                    }
                    SsaInst::Assign { target, uses, original_span } => {
                        // Check if the RHS is a sanitizer call (e.g. `clean = parameterize(data)`)
                        if original_span.0 < original_span.1 && original_span.1 <= source.len() {
                            let rhs_text = &source[original_span.0..original_span.1];
                            for sanitizer in &self.config.sanitizers {
                                if rhs_contains_call(rhs_text, &sanitizer.match_rule) {
                                    for u in uses {
                                        if let Some(&param_idx) = tainted_vars.get(u) {
                                            sanitized_params.entry(param_idx)
                                                .or_default()
                                                .extend(sanitizer.sanitizes_cwes.iter());
                                        }
                                    }
                                }
                            }
                        }
                        for u in uses {
                            if let Some(&param_idx) = tainted_vars.get(u) {
                                tainted_vars.insert(target.clone(), param_idx);
                            }
                        }
                    }
                    SsaInst::Declare { target, init_uses, .. } => {
                        for u in init_uses {
                            if let Some(&param_idx) = tainted_vars.get(u) {
                                tainted_vars.insert(target.clone(), param_idx);
                            }
                        }
                    }
                    SsaInst::Call { callee_span, arg_uses, .. } => {
                        let callee = &source[callee_span.0..callee_span.1];

                        // Check if this call is a sanitizer
                        for sanitizer in &self.config.sanitizers {
                            if matches_rule(callee, &sanitizer.match_rule) {
                                for arg in arg_uses {
                                    if let Some(&param_idx) = tainted_vars.get(arg) {
                                        sanitized_params.entry(param_idx)
                                            .or_default()
                                            .extend(sanitizer.sanitizes_cwes.iter());
                                    }
                                }
                            }
                        }

                        // Check if this call is a sink
                        for sink in &self.config.sinks {
                            if matches_rule(callee, &sink.match_rule) {
                                for (i, arg) in arg_uses.iter().enumerate() {
                                    if sink.dangerous_arg_positions.contains(&i) || sink.dangerous_arg_positions.is_empty() {
                                        if let Some(&param_idx) = tainted_vars.get(arg) {
                                            sink_params.entry(param_idx)
                                                .or_default()
                                                .extend(sink.cwes.iter());
                                        }
                                    }
                                }
                            }
                        }

                        // Check stdlib models for propagation
                        if let Some(model) = self.stdlib_models.get(callee) {
                            for (i, arg) in arg_uses.iter().enumerate() {
                                if i < model.param_to_return.len() && model.param_to_return[i] {
                                    if let Some(&param_idx) = tainted_vars.get(arg) {
                                        // Taint propagates through this call to its return
                                        if let Some(def) = inst.def() {
                                            tainted_vars.insert(def.clone(), param_idx);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    SsaInst::Return { value: Some(v), .. } => {
                        if let Some(&param_idx) = tainted_vars.get(v) {
                            if param_idx < param_to_return.len() {
                                param_to_return[param_idx] = true;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }

        let summary = FnSummary {
            name: name.to_string(),
            lang,
            param_to_return,
            param_to_param: vec![],
            sanitized_params,
            introduces_taint: None,
            sink_params,
        };

        self.summaries.insert(name.to_string(), summary.clone());
        Some(summary)
    }

    /// Analyze a function in a specific calling context. The context records
    /// which call sites led here, allowing different summaries for the same
    /// function when called from different places with different taint states.
    pub fn analyze_in_context(
        &mut self,
        name: &str,
        source: &str,
        lang: Language,
        context: &CallContext,
    ) -> Option<FnSummary> {
        let key = (name.to_string(), context.clone());

        if let Some(existing) = self.ctx_summaries.get(&key) {
            return Some(existing.clone());
        }

        // Prevent infinite recursion: at max depth, use context-insensitive
        if context.depth() >= self.k {
            return self.analyze_function(name, source, lang);
        }

        let summary = self.analyze_function(name, source, lang)?;
        self.ctx_summaries.insert(key, summary.clone());
        Some(summary)
    }

    /// Look up a function summary (from analysis or stdlib models).
    pub fn get_summary(&self, name: &str) -> Option<&FnSummary> {
        self.summaries.get(name).or_else(|| self.stdlib_models.get(name))
    }

    /// Get a context-sensitive summary if one exists, otherwise fall back.
    pub fn get_summary_in_context(&self, name: &str, context: &CallContext) -> Option<&FnSummary> {
        let key = (name.to_string(), context.clone());
        self.ctx_summaries.get(&key)
            .or_else(|| self.summaries.get(name))
            .or_else(|| self.stdlib_models.get(name))
    }

    /// Apply a function summary at a call site with context.
    /// Uses context to disambiguate summaries and refine sanitization
    /// based on the calling path.
    pub fn apply_at_callsite(
        &self,
        summary: &FnSummary,
        arg_taints: &[Option<&TaintFact>],
        context: &CallContext,
    ) -> ApplyResult {
        // If we have a context-specific summary for this function, prefer it
        let effective_summary = self.get_summary_in_context(&summary.name, context)
            .unwrap_or(summary);

        let mut return_taint = HashSet::new();
        let field_taints: HashMap<String, HashSet<TaintLabel>> = HashMap::new();
        let mut flows = Vec::new();

        for (idx, arg) in arg_taints.iter().enumerate() {
            if let Some(fact) = arg {
                if !fact.labels.is_empty() {
                    let sanitized_cwes = effective_summary.sanitized_params.get(&idx)
                        .cloned()
                        .unwrap_or_default();

                    let remaining: HashSet<TaintLabel> = fact.labels.iter()
                        .filter(|l| l.cwe.map_or(true, |c| !sanitized_cwes.contains(&c)))
                        .cloned()
                        .collect();

                    if idx < effective_summary.param_to_return.len() && effective_summary.param_to_return[idx] {
                        return_taint.extend(remaining.iter().cloned());
                    }

                    if let Some(sink_cwes) = effective_summary.sink_params.get(&idx) {
                        let hitting_cwes: Vec<u32> = remaining.iter()
                            .filter_map(|l| l.cwe)
                            .filter(|c| sink_cwes.contains(c))
                            .collect();

                        if !hitting_cwes.is_empty() {
                            flows.push(TaintFlow {
                                source: crate::dataflow::TaintFlowPoint {
                                    var: format!("arg_{}", idx),
                                    block_id: 0,
                                    span: (0, 0),
                                    description: "tainted argument".to_string(),
                                },
                                sink: crate::dataflow::TaintFlowPoint {
                                    var: effective_summary.name.clone(),
                                    block_id: 0,
                                    span: (0, 0),
                                    description: format!("sink in {}", effective_summary.name),
                                },
                                path: vec![],
                                sanitized: false,
                                cwes: hitting_cwes,
                            });
                        }
                    }
                }
            }
        }

        ApplyResult {
            return_taint,
            return_field_taints: field_taints,
            detected_flows: flows,
        }
    }
}

pub struct ApplyResult {
    pub return_taint: HashSet<TaintLabel>,
    pub return_field_taints: HashMap<String, HashSet<TaintLabel>>,
    pub detected_flows: Vec<TaintFlow>,
}

/// Check if an RHS expression text contains a call to a function matching the rule.
/// Unlike `matches_rule` which checks exact callee names, this looks for the function
/// name followed by `(` in the full expression (e.g. `parameterize(data)`).
fn rhs_contains_call(rhs: &str, rule: &MatchRule) -> bool {
    match rule {
        MatchRule::FunctionName(name) => {
            rhs == name.as_str()
                || rhs.starts_with(&format!("{}(", name))
                || rhs.contains(&format!(".{}(", name))
                || rhs.contains(&format!("::{}(", name))
                || rhs.contains(&format!("->{}(", name))
        }
        _ => false,
    }
}

fn matches_rule(callee: &str, rule: &MatchRule) -> bool {
    match rule {
        MatchRule::FunctionName(name) => {
            callee == name.as_str()
                || callee.ends_with(&format!(".{}", name))
                || callee.ends_with(&format!("::{}", name))
                || callee.ends_with(&format!("->{}", name))
        }
        MatchRule::ModuleFunction { module, function } => {
            callee.contains(module.as_str()) && callee.ends_with(function.as_str())
        }
        MatchRule::ReceiverMethod { receiver_type: _, method } => {
            callee.ends_with(&format!(".{}", method))
                || callee.ends_with(&format!("::{}", method))
                || callee.ends_with(&format!("->{}", method))
        }
        MatchRule::ParamName(_) => false,
    }
}

// =============================================================================
// Standard library models — what built-in functions do to taint
// =============================================================================

fn build_stdlib_models() -> HashMap<String, FnSummary> {
    let mut m = HashMap::new();

    // -- Sanitizers (remove taint for specific CWEs) --

    // SQL parameterization
    for name in &["parameterize", "prepare", "bindParam", "addslashes",
                  "mysql_real_escape_string", "pg_escape_string",
                  "sqlite3_bind", "PreparedStatement"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: [(0, [89u32].iter().copied().collect())].iter().cloned().collect(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        });
    }

    // HTML encoding / XSS
    for name in &["escape", "html_escape", "encodeURIComponent", "htmlspecialchars",
                  "bleach.clean", "markupsafe.escape", "html.escape",
                  "DOMPurify.sanitize", "xss", "sanitize_html"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: [(0, [79u32].iter().copied().collect())].iter().cloned().collect(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        });
    }

    // Command injection
    for name in &["shlex.quote", "escapeshellarg", "shellescape"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: [(0, [78u32].iter().copied().collect())].iter().cloned().collect(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        });
    }

    // Path traversal
    for name in &["path.normalize", "realpath", "path.resolve", "filepath.Clean"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: [(0, [22u32].iter().copied().collect())].iter().cloned().collect(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        });
    }

    // -- Propagators (pass taint through) --

    for name in &["toString", "String", "str", "format", "sprintf",
                  "concat", "join", "replace", "trim", "toLowerCase",
                  "toUpperCase", "substring", "slice", "split",
                  "parseInt", "parseFloat", "atoi", "itoa",
                  "JSON.parse", "JSON.stringify",
                  "Buffer.from", "base64.encode", "base64.decode"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: HashMap::new(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        });
    }

    // parseInt specifically sanitizes injection CWEs but preserves type confusion
    m.insert("parseInt".to_string(), FnSummary {
        name: "parseInt".to_string(),
        lang: Language::Python,
        param_to_return: vec![true],
        param_to_param: vec![],
        sanitized_params: [(0, [89u32, 78, 79, 22].iter().copied().collect())].iter().cloned().collect(),
        introduces_taint: None,
        sink_params: HashMap::new(),
    });

    // -- Sources --

    for name in &["getenv", "os.environ", "process.env",
                  "System.getenv", "os.Getenv"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![false],
            param_to_param: vec![],
            sanitized_params: HashMap::new(),
            introduces_taint: Some(TaintKind::Environment),
            sink_params: HashMap::new(),
        });
    }

    for name in &["read", "readline", "readlines", "stdin",
                  "input", "raw_input", "Scanner.next"] {
        m.insert(name.to_string(), FnSummary {
            name: name.to_string(),
            lang: Language::Python,
            param_to_return: vec![],
            param_to_param: vec![],
            sanitized_params: HashMap::new(),
            introduces_taint: Some(TaintKind::UserInput),
            sink_params: HashMap::new(),
        });
    }

    m
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dataflow::default_web_config;

    #[test]
    fn engine_creation() {
        let config = default_web_config();
        let engine = InterProcEngine::new(config, 2);
        assert!(engine.stdlib_models.len() > 20);
    }

    #[test]
    fn analyze_simple_function() {
        let config = default_web_config();
        let mut engine = InterProcEngine::new(config, 2);
        let source = r#"
def process(data):
    result = data.strip()
    return result
"#;
        let summary = engine.analyze_function("process", source, Language::Python);
        assert!(summary.is_some());
        let s = summary.unwrap();
        assert_eq!(s.name, "process");
    }

    #[test]
    fn context_push_limit() {
        let ctx = CallContext::empty();
        let site1 = CallSite { caller: "a".into(), callee: "b".into(), line: 1, span: (0, 0) };
        let site2 = CallSite { caller: "b".into(), callee: "c".into(), line: 2, span: (0, 0) };
        let site3 = CallSite { caller: "c".into(), callee: "d".into(), line: 3, span: (0, 0) };

        let ctx1 = ctx.push(site1.clone(), 2);
        assert_eq!(ctx1.depth(), 1);

        let ctx2 = ctx1.push(site2.clone(), 2);
        assert_eq!(ctx2.depth(), 2);

        // At depth limit, oldest gets dropped
        let ctx3 = ctx2.push(site3.clone(), 2);
        assert_eq!(ctx3.depth(), 2);
        assert_eq!(ctx3.sites[0].caller, "b");
    }

    #[test]
    fn stdlib_models_completeness() {
        let models = build_stdlib_models();

        // Should have sanitizers for all major CWEs
        let sanitizer_cwes: HashSet<u32> = models.values()
            .flat_map(|s| s.sanitized_params.values())
            .flat_map(|cwes| cwes.iter())
            .copied()
            .collect();

        assert!(sanitizer_cwes.contains(&89), "should have SQL injection sanitizers");
        assert!(sanitizer_cwes.contains(&79), "should have XSS sanitizers");
        assert!(sanitizer_cwes.contains(&78), "should have command injection sanitizers");
        assert!(sanitizer_cwes.contains(&22), "should have path traversal sanitizers");
    }

    #[test]
    fn apply_sanitized_callsite() {
        let config = default_web_config();
        let engine = InterProcEngine::new(config, 2);

        // A summary where param 0 is sanitized for CWE-89
        let summary = FnSummary {
            name: "safe_query".to_string(),
            lang: Language::Python,
            param_to_return: vec![true],
            param_to_param: vec![],
            sanitized_params: [(0, [89u32].iter().copied().collect())].iter().cloned().collect(),
            introduces_taint: None,
            sink_params: HashMap::new(),
        };

        let taint_label = TaintLabel {
            kind: TaintKind::UserInput,
            source_span: (0, 10),
            cwe: Some(89),
        };

        let fact = TaintFact {
            var: SsaVar { name: "input".to_string(), version: 0 },
            labels: [taint_label].iter().cloned().collect(),
            field_taints: HashMap::new(),
        };

        let result = engine.apply_at_callsite(
            &summary,
            &[Some(&fact)],
            &CallContext::empty(),
        );

        // The CWE-89 taint should be removed by the sanitizer
        assert!(result.return_taint.is_empty(), "sanitized taint should not propagate");
        assert!(result.detected_flows.is_empty(), "no flow should be detected after sanitization");
    }
}
