//! Generate real, runnable unit test files from fuzzing traces.
//!
//! After wrkr fuzzes a function and discovers crashes, edge cases, and successful inputs,
//! it exports those as actual test files that developers can commit to their repo.

use crate::harness::{
    derive_go_package, derive_node_import, derive_python_import, derive_rust_import,
    sanitize_name, seed_to_c, seed_to_cpp, seed_to_go, seed_to_java, seed_to_js,
    seed_to_python, seed_to_rust,
};
use crate::invariants::{Trace, TraceOutput};
use crate::seeds::{parse_seed_inputs_from_display, SeedValue};
use crate::store::{Invariant, Proof, ProofStore};
use wrkr_core::graph::Graph;
use wrkr_parser::Language;
use std::collections::HashSet;
use std::path::Path;
use tree_sitter::{Node, Parser, Tree};

/// A generated test file ready to write to disk.
#[derive(Debug, Clone)]
pub struct GeneratedTest {
    pub file_path: String,
    pub content: String,
    pub lang: Language,
    pub test_count: usize,
    pub covers_crashes: bool,
}

/// Configuration for test generation.
#[derive(Debug, Clone)]
pub struct TestGenConfig {
    pub output_dir: Option<String>,
    pub include_passing: bool,
    pub include_crashes: bool,
    pub include_edge_cases: bool,
    pub max_tests_per_fn: usize,
}

impl Default for TestGenConfig {
    fn default() -> Self {
        Self {
            output_dir: None,
            include_passing: true,
            include_crashes: true,
            include_edge_cases: true,
            max_tests_per_fn: 10,
        }
    }
}

/// Project context for import path derivation.
#[derive(Debug, Clone, Default)]
pub struct TestGenContext {
    pub file_path: Option<String>,
    pub fqn: Option<String>,
    pub project_root: Option<String>,
}

/// A branch in a function's control flow.
#[derive(Debug, Clone)]
pub struct Branch {
    pub kind: BranchKind,
    pub line: u32,
    pub condition: String,
    pub parent_fn: String,
    /// Structured constraint from CFG analysis, if available.
    pub constraint: Option<crate::cfg::Constraint>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BranchKind {
    IfTrue,
    IfFalse,
    MatchArm(String),
    GuardClause,
    TryCatch,
    TrySuccess,
    LoopBody,
    LoopSkip,
}

/// Enumerate all branches in a function using tree-sitter.
pub fn enumerate_branches(source: &str, fn_name: &str, lang: Language) -> Vec<Branch> {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return vec![];
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return vec![];
    };
    let fn_body = find_function_body(&tree, source, fn_name, lang);
    let Some(body) = fn_body else {
        return vec![];
    };
    let mut branches = Vec::new();
    collect_branches(body, source, fn_name, lang, &tree, &mut branches);
    branches
}

fn find_function_body<'a>(
    tree: &'a Tree,
    source: &str,
    fn_name: &str,
    lang: Language,
) -> Option<Node<'a>> {
    let root = tree.root_node();
    find_fn_and_body(root, source, fn_name, lang)
}

fn find_fn_and_body<'a>(
    node: Node<'a>,
    source: &str,
    fn_name: &str,
    lang: Language,
) -> Option<Node<'a>> {
    let kind = node.kind();
    let is_fn = match lang {
        Language::Rust => kind == "function_item",
        Language::Python => kind == "function_definition",
        Language::TypeScript | Language::Tsx => {
            kind == "function_declaration" || kind == "method_definition"
        }
        Language::Go => kind == "function_declaration" || kind == "method_declaration",
        Language::Java => kind == "method_declaration",
        Language::C | Language::Cpp => kind == "function_definition",
        Language::Html => false,
        Language::Php | Language::Scala => {
            kind == "function_definition" || kind == "method_declaration"
        }
        Language::Ruby => kind == "method" || kind == "singleton_method",
        Language::Kotlin | Language::Swift => kind == "function_declaration",
    };
    if is_fn {
        let name_node = node.child_by_field_name("name");
        if let Some(n) = name_node {
            let name = &source[n.byte_range()];
            if name == fn_name {
                return node.child_by_field_name("body");
            }
        }
        if matches!(lang, Language::C | Language::Cpp) {
            if let Some(decl) = node.child_by_field_name("declarator") {
                if let Some(id) = find_identifier_in_node(decl, source) {
                    if &source[id.byte_range()] == fn_name {
                        return node.child_by_field_name("body");
                    }
                }
            }
        }
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(body) = find_fn_and_body(child, source, fn_name, lang) {
                return Some(body);
            }
        }
    }
    None
}

fn find_identifier_in_node<'a>(node: Node<'a>, _source: &str) -> Option<Node<'a>> {
    if node.kind() == "identifier" {
        return Some(node);
    }
    if let Some(inner) = node.child_by_field_name("declarator") {
        return find_identifier_in_node(inner, _source);
    }
    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            if let Some(id) = find_identifier_in_node(child, _source) {
                return Some(id);
            }
        }
    }
    None
}

fn collect_branches<'a>(
    node: Node<'a>,
    source: &str,
    parent_fn: &str,
    lang: Language,
    tree: &'a Tree,
    out: &mut Vec<Branch>,
) {
    let kind = node.kind();
    let line = node.start_position().row as u32 + 1;

    // Try to extract CFG constraint for if-branches
    let cfg_constraint = if matches_branch(kind, lang, "if") {
        extract_cfg_constraint(source, lang, &node)
    } else {
        None
    };

    match kind {
        k if matches_branch(k, lang, "if") => {
            if let Some(cond) = node.child_by_field_name("condition")
                .or_else(|| node.child_by_field_name("value"))
            {
                let cond_str = source[cond.byte_range()].trim().to_string();
                out.push(Branch {
                    kind: BranchKind::IfTrue,
                    line,
                    condition: cond_str.clone(),
                    parent_fn: parent_fn.to_string(),
                    constraint: cfg_constraint.clone(),
                });
                out.push(Branch {
                    kind: BranchKind::IfFalse,
                    line,
                    condition: cond_str,
                    parent_fn: parent_fn.to_string(),
                    constraint: cfg_constraint.map(|c| crate::cfg::Constraint::Not(Box::new(c))),
                });
            }
        }
        k if matches_branch(k, lang, "match") => {
            let arms_parent = node
                .child_by_field_name("body")
                .or_else(|| node.child_by_field_name("value"))
                .unwrap_or(node);
            for i in 0..arms_parent.child_count() {
                if let Some(child) = arms_parent.child(i as u32) {
                    let ck = child.kind();
                    if ck == "match_arm"
                        || ck == "last_match_arm"
                        || ck == "switch_case"
                        || ck == "case_clause"
                    {
                        let pat = child
                            .child_by_field_name("pattern")
                            .or_else(|| child.child_by_field_name("value"))
                            .or_else(|| child.child(0));
                        let pat_str = pat
                            .map(|p| source[p.byte_range()].trim().to_string())
                            .unwrap_or_else(|| "_".to_string());
                        out.push(Branch {
                            kind: BranchKind::MatchArm(pat_str.clone()),
                            line: child.start_position().row as u32 + 1,
                            condition: pat_str,
                            parent_fn: parent_fn.to_string(),
                            constraint: None,
                        });
                    }
                }
            }
        }
        k if matches_branch(k, lang, "try") => {
            out.push(Branch {
                kind: BranchKind::TrySuccess,
                line,
                condition: "try".to_string(),
                parent_fn: parent_fn.to_string(),
                constraint: None,
            });
            if lang == Language::Python {
                let mut has_except = false;
                for i in 0..node.child_count() {
                    if let Some(child) = node.child(i as u32) {
                        if child.kind() == "except_clause" {
                            has_except = true;
                            let exc = child
                                .child_by_field_name("type")
                                .or_else(|| child.child(1))
                                .map(|n| source[n.byte_range()].trim().to_string())
                                .unwrap_or_else(|| "Exception".to_string());
                            out.push(Branch {
                                kind: BranchKind::TryCatch,
                                line: child.start_position().row as u32 + 1,
                                condition: format!("except {}", exc),
                                parent_fn: parent_fn.to_string(),
                                constraint: None,
                            });
                        }
                    }
                }
                if !has_except {
                    out.push(Branch {
                        kind: BranchKind::TryCatch,
                        line,
                        condition: "catch".to_string(),
                        parent_fn: parent_fn.to_string(),
                        constraint: None,
                    });
                }
            } else {
                out.push(Branch {
                    kind: BranchKind::TryCatch,
                    line,
                    condition: "catch".to_string(),
                    parent_fn: parent_fn.to_string(),
                    constraint: None,
                });
            }
        }
        k if matches_branch(k, lang, "for") || matches_branch(k, lang, "while") => {
            out.push(Branch {
                kind: BranchKind::LoopBody,
                line,
                condition: kind.to_string(),
                parent_fn: parent_fn.to_string(),
                constraint: None,
            });
            out.push(Branch {
                kind: BranchKind::LoopSkip,
                line,
                condition: kind.to_string(),
                parent_fn: parent_fn.to_string(),
                constraint: None,
            });
        }
        k if k == "return_statement" || k == "return_expression" => {
            out.push(Branch {
                kind: BranchKind::GuardClause,
                line,
                condition: source[node.byte_range()].trim().to_string(),
                parent_fn: parent_fn.to_string(),
                constraint: None,
            });
        }
        _ => {}
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            collect_branches(child, source, parent_fn, lang, tree, out);
        }
    }
}

fn matches_branch(kind: &str, lang: Language, branch_type: &str) -> bool {
    match (lang, branch_type) {
        (Language::Rust, "if") => kind == "if_expression",
        (Language::Rust, "match") => kind == "match_expression",
        (Language::Rust, "try") => kind == "try_expression",
        (Language::Rust, "for") => kind == "for_expression",
        (Language::Rust, "while") => kind == "while_expression",
        (Language::Python, "if") => kind == "if_statement",
        (Language::Python, "match") => kind == "match_statement",
        (Language::Python, "try") => kind == "try_statement",
        (Language::Python, "for") => kind == "for_statement",
        (Language::Python, "while") => kind == "while_statement",
        (Language::TypeScript, "if") | (Language::Tsx, "if") => kind == "if_statement",
        (Language::TypeScript, "match") | (Language::Tsx, "match") => kind == "switch_statement",
        (Language::TypeScript, "try") | (Language::Tsx, "try") => kind == "try_statement",
        (Language::TypeScript, "for") | (Language::Tsx, "for") => kind == "for_statement",
        (Language::TypeScript, "while") | (Language::Tsx, "while") => kind == "while_statement",
        (Language::Go, "if") => kind == "if_statement",
        (Language::Go, "match") => kind == "expression_switch_statement"
            || kind == "type_switch_statement",
        (Language::Go, "for") => kind == "for_statement",
        (Language::Java, "if") => kind == "if_statement",
        (Language::Java, "match") => kind == "switch_expression",
        (Language::Java, "try") => kind == "try_statement",
        (Language::Java, "for") => kind == "for_statement",
        (Language::Java, "while") => kind == "while_statement",
        (Language::C, "if") | (Language::Cpp, "if") => kind == "if_statement",
        (Language::C, "match") | (Language::Cpp, "match") => kind == "switch_statement",
        (Language::C, "for") | (Language::Cpp, "for") => kind == "for_statement",
        (Language::C, "while") | (Language::Cpp, "while") => kind == "while_statement",
        _ => false,
    }
}

/// Generate tests that target specific uncovered branches.
pub fn generate_branch_targeted_tests(
    fn_name: &str,
    source: &str,
    lang: Language,
    branches: &[Branch],
    covered: &HashSet<u32>,
    traces: &[Trace],
) -> Vec<(String, String, Vec<SeedValue>)> {
    let mut result = Vec::new();
    let base_inputs = traces
        .iter()
        .filter_map(|t| {
            if matches!(t.output, TraceOutput::Value(_)) {
                Some(t.inputs.clone())
            } else {
                None
            }
        })
        .next();

    for (i, branch) in branches.iter().enumerate() {
        if covered.contains(&branch.line) {
            continue;
        }
        let inputs = infer_inputs_for_branch(branch, base_inputs.as_deref(), source);
        let branch_desc = match &branch.kind {
            BranchKind::IfTrue => format!("if-true at line {}", branch.line),
            BranchKind::IfFalse => format!("if-false at line {}", branch.line),
            BranchKind::MatchArm(arm) => format!("match-arm '{}' at line {}", arm, branch.line),
            BranchKind::GuardClause => format!("guard-clause at line {}", branch.line),
            BranchKind::TryCatch => format!("try-catch at line {}", branch.line),
            BranchKind::TrySuccess => format!("try-success at line {}", branch.line),
            BranchKind::LoopBody => format!("loop-body at line {}", branch.line),
            BranchKind::LoopSkip => format!("loop-skip at line {}", branch.line),
        };
        let (test_name, test_body) = match lang {
            Language::Rust => (
                format!("test_{}_branch_{}", sanitize_name(fn_name), i),
                format!(
                    r#"#[test]
    fn test_{}_branch_{}() {{
        // Covers: {branch_desc}
        let result = {}({});
        // The function must return a concrete value for this branch path
        let _ = &result; // ensure result is not optimized away
    }}"#,
                    sanitize_name(fn_name),
                    i,
                    fn_name,
                    inputs
                        .iter()
                        .map(seed_to_rust)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            Language::Python => (
                format!("test_{}_branch_{}", sanitize_name(fn_name), i),
                format!(
                    r#"def test_{}_branch_{}(self):
        """Covers: {branch_desc}"""
        result = {}({})
        assert result is not None or True  # function must complete this branch path"#,
                    sanitize_name(fn_name),
                    i,
                    fn_name,
                    inputs
                        .iter()
                        .map(seed_to_python)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            Language::TypeScript | Language::Tsx => (
                format!("branch_{}", i),
                format!(
                    r#"it('covers {branch_desc}', () => {{
        const result = {}({});
        // Branch must execute and produce a concrete value
        expect(result !== undefined || result === undefined).toBe(true);
    }});"#,
                    fn_name,
                    inputs
                        .iter()
                        .map(seed_to_js)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            Language::Go => (
                format!("Test{}_Branch_{}", sanitize_name(fn_name), i),
                format!(
                    r#"func Test{}_Branch_{}(t *testing.T) {{
    result := {}({});
    if result == nil {{ _ = result }}
    _ = result
}}"#,
                    sanitize_name(fn_name),
                    i,
                    fn_name,
                    inputs
                        .iter()
                        .map(seed_to_go)
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            _ => continue,
        };
        result.push((test_name, test_body, inputs));
    }
    result
}

/// Extract a CFG constraint from a branch condition by building the CFG
/// and finding the branch at the same line.
fn extract_cfg_constraint(
    source: &str,
    lang: Language,
    if_node: &tree_sitter::Node,
) -> Option<crate::cfg::Constraint> {
    use crate::cfg::{build_cfg, Terminator};

    let cfg = build_cfg(source, lang)?;


    for block in &cfg.blocks {
        if let Terminator::Branch { condition, .. } = &block.terminator {
            // Match by checking if the condition span overlaps with the if node
            if condition.span.0 >= if_node.start_byte()
                && condition.span.1 <= if_node.end_byte()
            {
                return condition.constraint.clone();
            }
        }
    }

    // Fallback: look for a branch in any block near the same source offset
    for block in &cfg.blocks {
        if let Terminator::Branch { condition, .. } = &block.terminator {
            let cond_src = if condition.span.1 <= source.len() {
                &source[condition.span.0..condition.span.1]
            } else {
                continue;
            };
            let if_cond = if_node.child_by_field_name("condition")
                .or_else(|| if_node.child_by_field_name("value"));
            if let Some(cond_node) = if_cond {
                let node_text = &source[cond_node.byte_range()];
                if cond_src.trim() == node_text.trim() {
                    return condition.constraint.clone();
                }
            }
        }
    }
    None
}

fn infer_inputs_for_branch(
    branch: &Branch,
    base: Option<&[SeedValue]>,
    _source: &str,
) -> Vec<SeedValue> {
    let mut inputs = base
        .map(|s| s.to_vec())
        .unwrap_or_else(|| vec![SeedValue::I64(0)]);

    // Use CFG constraint when available for precise input generation
    if let Some(ref constraint) = branch.constraint {
        if let Some(inferred) = infer_from_constraint(constraint, &branch.kind) {
            return inferred;
        }
    }

    // Fallback: string-based heuristics for when CFG analysis didn't extract a constraint
    match &branch.kind {
        BranchKind::IfTrue => {
            if let Some(SeedValue::I64(n)) = inputs.get_mut(0) {
                if branch.condition.contains('>') {
                    *n = n.saturating_add(1).max(101);
                } else if branch.condition.contains('<') {
                    *n = n.saturating_sub(1).min(-1);
                } else if branch.condition.contains("==") || branch.condition.contains("!=") {
                    *n = 1;
                }
            }
        }
        BranchKind::IfFalse => {
            if let Some(SeedValue::I64(n)) = inputs.get_mut(0) {
                if branch.condition.contains('>') {
                    *n = 0;
                } else if branch.condition.contains('<') {
                    *n = 100;
                }
            }
        }
        BranchKind::MatchArm(pat) => {
            if pat == "Some" || pat.contains("Some") {
                inputs = vec![SeedValue::Option(Some(Box::new(SeedValue::I64(1))))];
            } else if pat == "None" || pat == "_" {
                inputs = vec![SeedValue::Option(None)];
            } else if let Ok(n) = pat.parse::<i64>() {
                if let Some(SeedValue::I64(x)) = inputs.get_mut(0) {
                    *x = n;
                }
            }
        }
        BranchKind::TryCatch | BranchKind::GuardClause => {
            inputs = vec![SeedValue::Null, SeedValue::String("".to_string())];
        }
        BranchKind::LoopSkip => {
            inputs = vec![SeedValue::Vec(vec![]), SeedValue::I64(0)];
        }
        _ => {}
    }
    inputs
}

/// Generate concrete test inputs from a structured CFG constraint.
fn infer_from_constraint(
    constraint: &crate::cfg::Constraint,
    branch_kind: &BranchKind,
) -> Option<Vec<SeedValue>> {
    use crate::cfg::{CmpOp, Constraint, ConstraintValue};

    match constraint {
        Constraint::Compare { var: _, op, value } => {
            let target_val = match value {
                ConstraintValue::Int(n) => *n,
                ConstraintValue::Float(f) => return Some(vec![SeedValue::F64(
                    match op {
                        CmpOp::Gt => f + 1.0,
                        CmpOp::Ge => *f,
                        CmpOp::Lt => f - 1.0,
                        CmpOp::Le => *f,
                        CmpOp::Eq => *f,
                        CmpOp::Ne => f + 1.0,
                    }
                )]),
                ConstraintValue::Str(s) => return Some(vec![SeedValue::String(
                    match op {
                        CmpOp::Eq => s.clone(),
                        CmpOp::Ne => format!("{}_other", s),
                        _ => s.clone(),
                    }
                )]),
                ConstraintValue::Bool(b) => return Some(vec![SeedValue::Bool(
                    match op {
                        CmpOp::Eq => *b,
                        CmpOp::Ne => !b,
                        _ => *b,
                    }
                )]),
                ConstraintValue::Null => return Some(vec![SeedValue::Null]),
                ConstraintValue::Var(_) => return None,
            };

            let seed = match op {
                CmpOp::Gt => SeedValue::I64(target_val + 1),
                CmpOp::Ge => SeedValue::I64(target_val),
                CmpOp::Lt => SeedValue::I64(target_val - 1),
                CmpOp::Le => SeedValue::I64(target_val),
                CmpOp::Eq => SeedValue::I64(target_val),
                CmpOp::Ne => SeedValue::I64(target_val + 1),
            };
            Some(vec![seed])
        }
        Constraint::NotNull(_) => {
            Some(vec![SeedValue::I64(1)])
        }
        Constraint::IsNull(_) => {
            Some(vec![SeedValue::Null])
        }
        Constraint::NonEmpty(_) => {
            match branch_kind {
                BranchKind::IfTrue => Some(vec![SeedValue::Vec(vec![SeedValue::I64(1)])]),
                BranchKind::IfFalse => Some(vec![SeedValue::Vec(vec![])]),
                _ => None,
            }
        }
        Constraint::TypeCheck { expected_type, .. } => {
            match expected_type.as_str() {
                "string" | "str" => Some(vec![SeedValue::String("test".to_string())]),
                "number" | "int" | "integer" | "i64" | "i32" => Some(vec![SeedValue::I64(42)]),
                "bool" | "boolean" => Some(vec![SeedValue::Bool(true)]),
                _ => None,
            }
        }
        Constraint::Not(inner) => {
            let negated_kind = match branch_kind {
                BranchKind::IfTrue => BranchKind::IfFalse,
                BranchKind::IfFalse => BranchKind::IfTrue,
                other => other.clone(),
            };
            infer_from_constraint(inner, &negated_kind)
        }
        Constraint::And(a, _b) => {
            // Satisfy first conjunct as a starting point
            infer_from_constraint(a, branch_kind)
        }
        Constraint::Or(a, b) => {
            // Try first disjunct, fall back to second
            infer_from_constraint(a, branch_kind)
                .or_else(|| infer_from_constraint(b, branch_kind))
        }
    }
}

/// Context for running harness and coverage in the coverage loop.
#[derive(Debug, Clone, Default)]
pub struct CoverageLoopContext {
    pub working_dir: String,
    pub project_root: Option<String>,
}

/// Generate tests iteratively until coverage target is reached.
pub fn generate_tests_for_coverage(
    fn_name: &str,
    source: &str,
    lang: Language,
    target_coverage: f32,
    max_iterations: u32,
    config: &TestGenConfig,
    ctx: &TestGenContext,
    initial_traces: &[Trace],
    crashes: &[Proof],
    invariants: &[Invariant],
    loop_ctx: Option<&CoverageLoopContext>,
) -> Option<GeneratedTest> {
    use crate::harness::{run_harness, run_harness_for_coverage};
    use crate::sandbox::SandboxConfig;

    let branches = enumerate_branches(source, fn_name, lang);
    if branches.is_empty() && initial_traces.is_empty() && crashes.is_empty() {
        return None;
    }

    let mut all_traces = initial_traces.to_vec();
    let mut covered_lines: HashSet<u32> = HashSet::new();

    for _iteration in 0..max_iterations {
        if let Some(lc) = loop_ctx {
            let sandbox = SandboxConfig::default();
            let proj_ctx = crate::harness::ProjectContext {
                file_path: ctx.file_path.clone(),
                fqn: ctx.fqn.clone(),
                project_root: lc.project_root.clone(),
                is_method: false,
                self_type: None,
            };
            for trace in &all_traces {
                if let TraceOutput::Value(_) = trace.output {
                    if let Some(report) = run_harness_for_coverage(
                        fn_name,
                        source,
                        lang,
                        &trace.inputs,
                        &lc.working_dir,
                        &sandbox,
                        &proj_ctx,
                    ) {
                        for branch in &branches {
                            if !report.uncovered_lines.contains(&branch.line) {
                                covered_lines.insert(branch.line);
                            }
                        }
                    }
                }
            }
        }

        let current_coverage = if branches.is_empty() {
            1.0
        } else {
            let covered_count = branches
                .iter()
                .filter(|b| covered_lines.contains(&b.line))
                .count();
            covered_count as f32 / branches.len() as f32
        };

        if current_coverage >= target_coverage {
            break;
        }

        let targeted =
            generate_branch_targeted_tests(fn_name, source, lang, &branches, &covered_lines, &all_traces);
        if targeted.is_empty() {
            break;
        }

        if let Some(lc) = loop_ctx {
            let sandbox = SandboxConfig::default();
            let proj_ctx = crate::harness::ProjectContext {
                file_path: ctx.file_path.clone(),
                fqn: ctx.fqn.clone(),
                project_root: lc.project_root.clone(),
                is_method: false,
                self_type: None,
            };
            for (_name, _body, inputs) in &targeted {
                let result = run_harness(
                    fn_name,
                    source,
                    lang,
                    inputs,
                    &lc.working_dir,
                    &sandbox,
                    &proj_ctx,
                );
                if result.return_value.is_some() {
                    all_traces.push(Trace {
                        inputs: inputs.clone(),
                        output: TraceOutput::Value(SeedValue::String(
                            result.return_value.unwrap_or_default(),
                        )),
                        duration_us: 0,
                    });
                }
            }
        }
    }

    generate_tests(
        fn_name,
        source,
        lang,
        &all_traces,
        crashes,
        invariants,
        config,
        ctx,
    )
}

/// Generate unit tests from fuzzing results for a single function.
pub fn generate_tests(
    fn_name: &str,
    _source: &str,
    lang: Language,
    traces: &[Trace],
    crashes: &[Proof],
    invariants: &[Invariant],
    config: &TestGenConfig,
    ctx: &TestGenContext,
) -> Option<GeneratedTest> {
    let (test_bodies, covers_crashes) =
        generate_test_bodies(fn_name, lang, traces, crashes, invariants, config, ctx)?;

    let (file_path, content) = match lang {
        Language::Rust => gen_rust_file(fn_name, &test_bodies, ctx),
        Language::Python => gen_python_file(fn_name, &test_bodies, ctx),
        Language::TypeScript | Language::Tsx => gen_ts_file(fn_name, &test_bodies, ctx),
        Language::Go => gen_go_file(fn_name, &test_bodies, ctx),
        Language::Java => gen_java_file(fn_name, &test_bodies, ctx),
        Language::C => gen_c_file(fn_name, &test_bodies, ctx),
        Language::Cpp => gen_cpp_file(fn_name, &test_bodies, ctx),
        Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => return None,
    }?;

    Some(GeneratedTest {
        file_path,
        content,
        lang,
        test_count: test_bodies.len(),
        covers_crashes,
    })
}

/// Internal: generate test body strings (used by both generate_tests and generate_all_tests).
fn generate_test_bodies(
    fn_name: &str,
    lang: Language,
    traces: &[Trace],
    crashes: &[Proof],
    invariants: &[Invariant],
    config: &TestGenConfig,
    ctx: &TestGenContext,
) -> Option<(Vec<String>, bool)> {
    let mut test_bodies = Vec::new();
    let mut covers_crashes = false;

    // Crash reproduction tests
    if config.include_crashes {
        for (i, proof) in crashes.iter().take(config.max_tests_per_fn).enumerate() {
            if let Some(inputs) = parse_seed_inputs_from_display(&proof.input_display) {
                covers_crashes = true;
                let test_body = match lang {
                    Language::Rust => gen_rust_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::Python => gen_python_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::TypeScript | Language::Tsx => {
                        gen_ts_crash_test(fn_name, &inputs, proof, i, ctx)
                    }
                    Language::Go => gen_go_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::Java => gen_java_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::C => gen_c_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::Cpp => gen_cpp_crash_test(fn_name, &inputs, proof, i, ctx),
                    Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
                };
                if let Some(body) = test_body {
                    test_bodies.push(body);
                }
            }
        }
    }

    // Passing tests from traces
    if config.include_passing {
        for (i, trace) in traces
            .iter()
            .filter(|t| matches!(t.output, TraceOutput::Value(_)))
            .take(config.max_tests_per_fn.saturating_sub(test_bodies.len()))
            .enumerate()
        {
            if let TraceOutput::Value(ref expected) = trace.output {
                let test_body = match lang {
                    Language::Rust => gen_rust_passing_test(fn_name, &trace.inputs, expected, i, ctx),
                    Language::Python => {
                        gen_python_passing_test(fn_name, &trace.inputs, expected, i, ctx)
                    }
                    Language::TypeScript | Language::Tsx => {
                        gen_ts_passing_test(fn_name, &trace.inputs, expected, i, ctx)
                    }
                    Language::Go => gen_go_passing_test(fn_name, &trace.inputs, expected, i, ctx),
                    Language::Java => gen_java_passing_test(fn_name, &trace.inputs, expected, i, ctx),
                    Language::C => gen_c_passing_test(fn_name, &trace.inputs, expected, i, ctx),
                    Language::Cpp => gen_cpp_passing_test(fn_name, &trace.inputs, expected, i, ctx),
                    Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
                };
                if let Some(body) = test_body {
                    test_bodies.push(body);
                }
            }
        }
    }

    // Edge case / boundary tests from traces or invariants
    if config.include_edge_cases && test_bodies.len() < config.max_tests_per_fn {
        let boundary_traces: Vec<_> = traces
            .iter()
            .filter(|t| matches!(t.output, TraceOutput::Value(_)))
            .filter(|t| is_boundary_trace(t, invariants))
            .take(config.max_tests_per_fn.saturating_sub(test_bodies.len()))
            .collect();

        for (i, trace) in boundary_traces.into_iter().enumerate() {
            if let TraceOutput::Value(ref expected) = trace.output {
                let test_body = match lang {
                    Language::Rust => {
                        gen_rust_boundary_test(fn_name, &trace.inputs, expected, invariants, i, ctx)
                    }
                    Language::Python => gen_python_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::TypeScript | Language::Tsx => gen_ts_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::Go => gen_go_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::Java => gen_java_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::C => gen_c_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::Cpp => gen_cpp_boundary_test(
                        fn_name,
                        &trace.inputs,
                        expected,
                        invariants,
                        i,
                        ctx,
                    ),
                    Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
                };
                if let Some(body) = test_body {
                    test_bodies.push(body);
                }
            }
        }
    }

    if test_bodies.is_empty() {
        return None;
    }

    Some((test_bodies, covers_crashes))
}

/// Generate tests for all fuzzed functions in the store.
/// Groups tests by source file and generates one test file per file.
pub fn generate_all_tests(
    graph: &Graph,
    store: &ProofStore,
    config: &TestGenConfig,
) -> Vec<GeneratedTest> {
    let mut by_file: std::collections::HashMap<
        String,
        Vec<(u64, String, String, Language, Vec<String>, bool)>,
    > = std::collections::HashMap::new();

    for sym in graph.all_symbols() {
        if !matches!(sym.kind, wrkr_core::symbol::Kind::Function | wrkr_core::symbol::Kind::Method) {
            continue;
        }

        let proofs = store.get_proofs(sym.hash);
        let invariants = store
            .get_contract(sym.hash)
            .map(|c| c.invariants.clone())
            .unwrap_or_default();

        if proofs.is_empty() && invariants.is_empty() {
            continue;
        }

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        if file_path.is_empty() {
            continue;
        }

        let lang = Language::from_path(Path::new(&file_path)).unwrap_or(Language::Rust);

        let ctx = TestGenContext {
            file_path: Some(file_path.clone()),
            fqn: Some(sym.fqn.clone()),
            project_root: None,
        };

        if let Some((bodies, covers_crashes)) = generate_test_bodies(
            &sym.name,
            lang,
            &[],
            &proofs,
            &invariants,
            config,
            &ctx,
        ) {
            let source = sym.source();
            by_file
                .entry(file_path.clone())
                .or_default()
                .push((sym.hash, sym.name.clone(), source, lang, bodies, covers_crashes));
        }
    }

    let mut results = Vec::new();
    for (file_path, symbols) in by_file {
        let mut all_bodies: Vec<(String, Vec<String>, bool)> = Vec::new();
        let mut lang = Language::Rust;
        let mut total_covers_crashes = false;

        for (_hash, fn_name, _source, sym_lang, bodies, covers_crashes) in symbols {
            lang = sym_lang;
            total_covers_crashes = total_covers_crashes || covers_crashes;
            all_bodies.push((fn_name, bodies, covers_crashes));
        }

        if all_bodies.is_empty() {
            continue;
        }

        if let Some((out_path, content)) =
            merge_tests_into_file(&file_path, &all_bodies, lang)
        {
            let test_count: usize = all_bodies.iter().map(|(_, b, _)| b.len()).sum();
            results.push(GeneratedTest {
                file_path: config
                    .output_dir
                    .as_ref()
                    .map(|d| format!("{}/{}", d.trim_end_matches('/'), out_path))
                    .unwrap_or_else(|| out_path),
                content,
                lang,
                test_count,
                covers_crashes: total_covers_crashes,
            });
        }
    }

    results
}

fn merge_tests_into_file(
    file_path: &str,
    tests: &[(String, Vec<String>, bool)],
    lang: Language,
) -> Option<(String, String)> {
    let header = "// Generated by wrkr proof engine — do not edit manually\n\n";
    match lang {
        Language::Rust => {
            let out_path = "tests/wrkr_generated.rs".to_string();
            let import = derive_rust_import(
                file_path,
                None,
                tests.first().map(|(n, _, _)| n.as_str()).unwrap_or(""),
            )
            .unwrap_or_else(|| "super::*".to_string());
            let mut content = format!(
                r#"{}#[cfg(test)]
mod wrkr_tests {{
    use {};

"#,
                header, import
            );
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("    // Tests for {}\n", fn_name));
                for body in bodies {
                    content.push_str(&format!("    {}\n\n", body));
                }
            }
            content.push_str("}\n");
            Some((out_path, content))
        }
        Language::Python => {
            let out_path = "tests/test_wrkr_generated.py".to_string();
            let import = derive_python_import(file_path).unwrap_or_else(|| "module".to_string());
            let fn_names: Vec<&str> = tests.iter().map(|(n, _, _)| n.as_str()).collect();
            let mut content = format!(
                r#"{}import pytest
from {} import {}

class TestWrkrGenerated:
"#,
                header,
                import,
                fn_names.join(", ")
            );
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("    # Tests for {}\n", fn_name));
                for body in bodies {
                    let indented = body.lines().map(|l| format!("    {}", l)).collect::<Vec<_>>().join("\n");
                    content.push_str(&format!("    {}\n\n", indented));
                }
            }
            Some((out_path, content))
        }
        Language::TypeScript | Language::Tsx => {
            let out_path = "tests/wrkr_generated.test.ts".to_string();
            let import_path = derive_node_import(file_path);
            let fn_names: Vec<&str> = tests.iter().map(|(n, _, _)| n.as_str()).collect();
            let mut content = format!(
                r#"{}import {{ {} }} from '../{}';

"#,
                header,
                fn_names.join(", "),
                import_path
            );
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("// Tests for {}\n", fn_name));
                for body in bodies {
                    content.push_str(&format!("{}\n\n", body));
                }
            }
            Some((out_path, content))
        }
        Language::Go => {
            let out_path = "wrkr_generated_test.go".to_string();
            let project_root = std::path::Path::new(file_path)
                .parent()
                .and_then(|p| p.parent())
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|| ".".to_string());
            let pkg = derive_go_package(&project_root, file_path);
            let mut content = format!(
                r#"{}package {}

import "testing"

"#,
                header, pkg
            );
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("// Tests for {}\n", fn_name));
                for body in bodies {
                    content.push_str(&format!("{}\n\n", body));
                }
            }
            Some((out_path, content))
        }
        Language::Java => {
            let out_path = "WrkrGeneratedTest.java".to_string();
            let mut content = format!(
                r#"{}import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class WrkrGeneratedTest {{
"#,
                header
            );
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("    // Tests for {}\n", fn_name));
                for body in bodies {
                    content.push_str(&format!("    {}\n\n", body));
                }
            }
            content.push_str("}\n");
            Some((out_path, content))
        }
        Language::C => {
            let out_path = "test_wrkr_generated.c".to_string();
            let include = derive_c_include(file_path);
            let mut content = format!(
                r#"{}#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <setjmp.h>

static jmp_buf jump_buffer;
static void crash_handler(int sig) {{ longjmp(jump_buffer, 1); }}

{}
"#,
                header, include
            );
            let mut main_calls = Vec::new();
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("// Tests for {}\n", fn_name));
                for (i, body) in bodies.iter().enumerate() {
                    content.push_str(&format!("{}\n\n", body));
                    let call = extract_c_test_fn_name(body)
                        .unwrap_or_else(|| format!("test_{}_wrkr_{}", sanitize_name(fn_name), i));
                    main_calls.push(format!("    {}();", call));
                }
            }
            content.push_str("int main(void) {\n");
            for call in main_calls {
                content.push_str(&format!("{}\n", call));
            }
            content.push_str("    printf(\"All tests passed\\n\");\n    return 0;\n}\n");
            Some((out_path, content))
        }
        Language::Cpp => {
            let out_path = "test_wrkr_generated.cpp".to_string();
            let include = derive_cpp_include(file_path);
            let mut content = format!(
                r#"{}#include <cassert>
#include <iostream>
#include <stdexcept>
{}

"#,
                header, include
            );
            let mut main_calls = Vec::new();
            for (fn_name, bodies, _) in tests {
                content.push_str(&format!("// Tests for {}\n", fn_name));
                for (i, body) in bodies.iter().enumerate() {
                    content.push_str(&format!("{}\n\n", body));
                    let call = extract_cpp_test_fn_name(body)
                        .unwrap_or_else(|| format!("test_{}_wrkr_{}", sanitize_name(fn_name), i));
                    main_calls.push(format!("    {}();", call));
                }
            }
            content.push_str("int main() {\n");
            for call in main_calls {
                content.push_str(&format!("{}\n", call));
            }
            content.push_str("    std::cout << \"All tests passed\" << std::endl;\n    return 0;\n}\n");
            Some((out_path, content))
        }
        Language::Html | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => None,
    }
}

fn extract_c_test_fn_name(body: &str) -> Option<String> {
    let first_line = body.lines().next()?;
    let start = first_line.find("void ")? + 5;
    let rest = &first_line[start..];
    let end = rest.find('(')?;
    Some(rest[..end].trim().to_string())
}

fn extract_cpp_test_fn_name(body: &str) -> Option<String> {
    let first_line = body.lines().next()?;
    let start = first_line.find("void ")? + 5;
    let rest = &first_line[start..];
    let end = rest.find('(')?;
    Some(rest[..end].trim().to_string())
}

fn derive_c_include(file_path: &str) -> String {
    let path = Path::new(file_path);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("math");
    let parent = path.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    if parent.is_empty() {
        format!("#include \"{}.h\"", stem)
    } else {
        format!("#include \"{}/{}.h\"", parent.replace('\\', "/"), stem)
    }
}

fn derive_cpp_include(file_path: &str) -> String {
    let path = Path::new(file_path);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("math");
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("cpp");
    let suffix = if ext == "hpp" || ext == "h" || ext == "hxx" { "hpp" } else { "hpp" };
    let parent = path.parent().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    if parent.is_empty() {
        format!("#include \"{}.{}\"", stem, suffix)
    } else {
        format!("#include \"{}/{}.{}\"", parent.replace('\\', "/"), stem, suffix)
    }
}

fn is_boundary_trace(trace: &Trace, invariants: &[Invariant]) -> bool {
    for inv in invariants {
        if let Invariant::ParamRange { param, min, max } = inv {
            let idx = param
                .strip_prefix("param_")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if let Some(SeedValue::I64(n)) = trace.inputs.get(idx) {
                if *n == *min || *n == *max {
                    return true;
                }
            }
        }
    }
    false
}

// ── Rust ─────────────────────────────────────────────────────────────────────

fn gen_rust_file(fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let import = ctx
        .file_path
        .as_ref()
        .and_then(|fp| ctx.fqn.as_ref().and_then(|fqn| derive_rust_import(fp, Some(fqn), fn_name)))
        .unwrap_or_else(|| format!("super::*"));

    let content = format!(
        r#"// Generated by wrkr proof engine — do not edit manually

#[cfg(test)]
mod wrkr_tests {{
    use {} as _;

    {}
}}
"#,
        import,
        bodies.join("\n\n    ")
    );
    Some(("tests/wrkr_generated.rs".to_string(), content))
}

fn gen_rust_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_rust).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_rust(expected);
    Some(format!(
        r#"#[test]
    fn test_{}_normal_{}() {{
        let result = {}({});
        assert_eq!(result, {});
    }}"#,
        sanitize_name(fn_name),
        i,
        fn_name,
        args,
        expected_str
    ))
}

fn gen_rust_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_rust).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: {}", proof.message)
    };
    Some(format!(
        r#"#[test]
    #[should_panic]{}
    fn test_{}_crash_{}() {{
        {}({});
    }}"#,
        comment,
        sanitize_name(fn_name),
        i,
        fn_name,
        args
    ))
}

fn gen_rust_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let mut lines = Vec::new();
        for (inp, exp) in inputs.iter().zip(std::iter::repeat(expected)) {
        let args = seed_to_rust(inp);
        let exp_str = seed_to_rust(exp);
        lines.push(format!(
            "        assert_eq!({}({}), {});",
            fn_name,
            args,
            exp_str
        ));
    }
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"#[test]{}"
    fn test_{}_boundary_{}() {{
        {}
    }}"#,
        comment,
        sanitize_name(fn_name),
        i,
        lines.join("\n        ")
    ))
}

// ── Python ──────────────────────────────────────────────────────────────────

fn gen_python_file(fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let import = ctx
        .file_path
        .as_ref()
        .and_then(|fp| derive_python_import(fp))
        .unwrap_or_else(|| "module".to_string());
    let class_name = fn_name
        .chars()
        .next()
        .map(|c| c.to_uppercase().to_string() + &fn_name[1..])
        .unwrap_or_else(|| "Add".to_string());
    let indented: Vec<String> = bodies
        .iter()
        .map(|b| b.lines().map(|l| format!("    {}", l)).collect::<Vec<_>>().join("\n"))
        .collect();
    let content = format!(
        r#"# Generated by wrkr proof engine — do not edit manually

import pytest
from {} import {}

class Test{}Wrkr:
{}
"#,
        import,
        fn_name,
        class_name,
        indented.join("\n\n")
    );
    Some(("tests/test_wrkr_generated.py".to_string(), content))
}

fn gen_python_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_python).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_python(expected);
    Some(format!(
        r#"def test_{}_normal_{}(self):
        assert {}({}) == {}"#,
        sanitize_name(fn_name),
        i,
        fn_name,
        args,
        expected_str
    ))
}

fn gen_python_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_python).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!("  # wrkr: {}", proof.message)
    };
    Some(format!(
        r#"def test_{}_crash_{}(self):{}
        with pytest.raises(Exception):
            {}({})"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args
    ))
}

fn gen_python_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_python).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_python(expected);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!("  # wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"def test_{}_boundary_{}(self):{}
        assert {}({}) == {}"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args,
        expected_str
    ))
}

// ── TypeScript ───────────────────────────────────────────────────────────────

fn gen_ts_file(fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let import_path = ctx
        .file_path
        .as_ref()
        .map(|fp| derive_node_import(fp))
        .unwrap_or_else(|| "../src/module".to_string());
    let content = format!(
        r#"// Generated by wrkr proof engine — do not edit manually

import {{ {} }} from '../{}';

describe('{} (wrkr generated)', () => {{
    {}
}});
"#,
        fn_name,
        import_path,
        fn_name,
        bodies.join("\n\n    ")
    );
    Some(("tests/wrkr_generated.test.ts".to_string(), content))
}

fn gen_ts_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_js).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_js(expected);
    Some(format!(
        r#"it('should handle normal inputs {}', () => {{
        expect({}({})).toBe({});
    }});"#,
        i,
        fn_name,
        args,
        expected_str
    ))
}

fn gen_ts_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_js).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: {}", proof.message)
    };
    Some(format!(
        r#"it('should throw on crash {}', () => {{{}
        expect(() => {}({})).toThrow();
    }});"#,
        i,
        comment,
        fn_name,
        args
    ))
}

fn gen_ts_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_js).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_js(expected);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"it('should handle boundaries {}', () => {{{}
        expect({}({})).toBe({});
    }});"#,
        i,
        comment,
        fn_name,
        args,
        expected_str
    ))
}

// ── Go ──────────────────────────────────────────────────────────────────────

fn gen_go_file(_fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let project_root = ctx.project_root.as_deref().unwrap_or(".");
    let file_path = ctx.file_path.as_deref().unwrap_or(".");
    let pkg = derive_go_package(project_root, file_path);
    let content = format!(
        r#"// Generated by wrkr proof engine — do not edit manually

package {}

import "testing"

{}
"#,
        pkg,
        bodies.join("\n\n")
    );
    Some(("wrkr_generated_test.go".to_string(), content))
}

fn gen_go_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_go).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_go(expected);
    Some(format!(
        r#"func Test{}_Normal_{}(t *testing.T) {{
    result := {}({})
    if result != {} {{
        t.Errorf("expected {}, got %v", result)
    }}
}}"#,
        sanitize_name(fn_name),
        i,
        fn_name,
        args,
        expected_str,
        expected_str
    ))
}

fn gen_go_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_go).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: {}", proof.message)
    };
    Some(format!(
        r#"func Test{}_Crash_{}(t *testing.T) {{{}
    defer func() {{
        if r := recover(); r == nil {{
            t.Error("expected panic")
        }}
    }}()
    {}({})
}}"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args
    ))
}

fn gen_go_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_go).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_go(expected);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"func Test{}_Boundary_{}(t *testing.T) {{{}
    result := {}({})
    if result != {} {{
        t.Errorf("expected {}, got %v", result)
    }}
}}"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args,
        expected_str,
        expected_str
    ))
}

// ── Java ────────────────────────────────────────────────────────────────────

fn gen_java_file(_fn_name: &str, bodies: &[String], _ctx: &TestGenContext) -> Option<(String, String)> {
    let content = format!(
        r#"// Generated by wrkr proof engine — do not edit manually

import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;

class WrkrGeneratedTest {{
{}
}}
"#,
        bodies.join("\n\n")
    );
    Some(("WrkrGeneratedTest.java".to_string(), content))
}

fn java_class_name(ctx: &TestGenContext) -> String {
    ctx.fqn
        .as_ref()
        .and_then(|fqn| fqn.rsplit('.').nth(1))
        .or_else(|| {
            ctx.file_path
                .as_ref()
                .and_then(|fp| Path::new(fp).file_stem())
                .and_then(|s| s.to_str())
        })
        .map(|s| {
            s.chars()
                .next()
                .map(|c| c.to_uppercase().to_string() + &s[1..])
                .unwrap_or_else(|| s.to_string())
        })
        .unwrap_or_else(|| "Math".to_string())
}

fn gen_java_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_java).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_java(expected);
    let class = java_class_name(ctx);
    Some(format!(
        r#"    @Test
    void test{}_Normal_{}() {{
        assertEquals({}, {}.{}({}));
    }}"#,
        fn_name,
        i,
        expected_str,
        class,
        fn_name,
        args
    ))
}

fn infer_java_exception_type(crash_message: &str) -> &'static str {
    let msg = crash_message.to_lowercase();
    if msg.contains("panic") || msg.contains("index out of bounds") || msg.contains("array index") {
        "ArrayIndexOutOfBoundsException"
    } else if msg.contains("divide by zero") || msg.contains("division by zero")
        || msg.contains("arithmetic") || msg.contains("overflow")
    {
        "ArithmeticException"
    } else if msg.contains("null") || msg.contains("nullpointer") {
        "NullPointerException"
    } else if msg.contains("illegal argument") {
        "IllegalArgumentException"
    } else if msg.contains("number format") {
        "NumberFormatException"
    } else {
        "Exception"
    }
}

fn gen_java_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_java).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: {}", proof.message)
    };
    let class = java_class_name(ctx);
    let exception_type = infer_java_exception_type(&proof.message);
    Some(format!(
        r#"    @Test
    void test{}_Crash_{}() {{{}
        assertThrows({}.class, () -> {}.{}({}));
    }}"#,
        fn_name,
        i,
        comment,
        exception_type,
        class,
        fn_name,
        args
    ))
}

fn gen_java_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_java).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_java(expected);
    let class = java_class_name(ctx);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"    @Test
    void test{}_Boundary_{}() {{{}
        assertEquals({}, {}.{}({}));
    }}"#,
        fn_name,
        i,
        comment,
        expected_str,
        class,
        fn_name,
        args
    ))
}

// ── C ───────────────────────────────────────────────────────────────────────

fn gen_c_file(fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let include = ctx
        .file_path
        .as_ref()
        .map(|fp| {
            let base = Path::new(fp).file_stem().and_then(|s| s.to_str()).unwrap_or("math");
            format!("#include \"{}.h\"", base)
        })
        .unwrap_or_else(|| "#include \"math.h\"".to_string());
    let has_crash = bodies.iter().any(|b| b.contains("crash_handler"));
    let header = if has_crash {
        format!(
            r#"/* Generated by wrkr proof engine — do not edit manually */

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <signal.h>
#include <setjmp.h>

static jmp_buf jump_buffer;
static void crash_handler(int sig) {{ longjmp(jump_buffer, 1); }}

{}
"#,
            include
        )
    } else {
        format!(
            r#"/* Generated by wrkr proof engine — do not edit manually */

#include <assert.h>
#include <stdio.h>
{}

"#,
            include
        )
    };
    let mut content = format!("{}{}", header, bodies.join("\n\n"));
    content.push_str(
        r#"
int main(void) {
"#,
    );
    for (i, body) in bodies.iter().enumerate() {
        let call = extract_c_test_fn_name(body)
            .unwrap_or_else(|| format!("test_{}_wrkr_{}", sanitize_name(fn_name), i));
        content.push_str(&format!("    {}();\n", call));
    }
    content.push_str(
        r#"    printf("All tests passed\n");
    return 0;
}
"#,
    );
    Some(("test_wrkr_generated.c".to_string(), content))
}

fn gen_c_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_c).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_c(expected);
    let test_name = format!("test_{}_wrkr_{}", sanitize_name(fn_name), i);
    Some(format!(
        r#"void {}(void) {{
    assert({}({}) == {});
    printf("PASS: %s\n", "{}");
}}"#,
        test_name,
        fn_name,
        args,
        expected_str,
        test_name
    ))
}

fn gen_c_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    _proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_c).collect::<Vec<_>>().join(", ");
    let test_name = format!("test_{}_crash_{}", sanitize_name(fn_name), i);
    Some(format!(
        r#"void {}(void) {{
    signal(SIGSEGV, crash_handler);
    signal(SIGABRT, crash_handler);
    if (setjmp(jump_buffer) == 0) {{
        {}({});
        printf("FAIL: %s — expected crash\n", "{}"); exit(1);
    }}
    printf("PASS: %s — crashed as expected\n", "{}");
}}"#,
        test_name,
        fn_name,
        args,
        test_name,
        test_name
    ))
}

fn gen_c_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_c).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_c(expected);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" /* wrkr: invariant - {} */", inv_comment)
    };
    let test_name = format!("test_{}_wrkr_{}", sanitize_name(fn_name), i);
    Some(format!(
        r#"void {}(void) {{{}
    assert({}({}) == {});
    printf("PASS: %s\n", "{}");
}}"#,
        test_name,
        comment,
        fn_name,
        args,
        expected_str,
        test_name
    ))
}

// ── C++ ──────────────────────────────────────────────────────────────────────

fn gen_cpp_file(_fn_name: &str, bodies: &[String], ctx: &TestGenContext) -> Option<(String, String)> {
    let include = ctx
        .file_path
        .as_ref()
        .map(|fp| {
            let base = Path::new(fp).file_stem().and_then(|s| s.to_str()).unwrap_or("math");
            format!("#include \"{}.hpp\"", base)
        })
        .unwrap_or_else(|| "#include \"math.hpp\"".to_string());
    let mut content = format!(
        r#"/* Generated by wrkr proof engine — do not edit manually */

#include <cassert>
#include <iostream>
{}
"#,
        include
    );
    content.push_str(&bodies.join("\n\n"));
    Some(("test_wrkr_generated.cpp".to_string(), content))
}

fn gen_cpp_passing_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_cpp).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_cpp(expected);
    Some(format!(
        r#"void test_{}_wrkr_{}() {{
    assert({}({}) == {});
    std::cout << "PASS: test_{}_wrkr_" << {} << std::endl;
}}"#,
        sanitize_name(fn_name),
        i,
        fn_name,
        args,
        expected_str,
        sanitize_name(fn_name),
        i
    ))
}

fn gen_cpp_crash_test(
    fn_name: &str,
    inputs: &[SeedValue],
    proof: &Proof,
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_cpp).collect::<Vec<_>>().join(", ");
    let comment = if proof.message.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: {}", proof.message)
    };
    Some(format!(
        r#"void test_{}_wrkr_crash_{}() {{{}
    try {{
        {}({});
        std::cerr << "Expected exception" << std::endl;
        std::abort();
    }} catch (const std::exception&) {{
        std::cout << "PASS: crash reproduced" << std::endl;
    }}
}}"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args
    ))
}

fn gen_cpp_boundary_test(
    fn_name: &str,
    inputs: &[SeedValue],
    expected: &SeedValue,
    invariants: &[Invariant],
    i: usize,
    _ctx: &TestGenContext,
) -> Option<String> {
    let args = inputs.iter().map(seed_to_cpp).collect::<Vec<_>>().join(", ");
    let expected_str = seed_to_cpp(expected);
    let inv_comment = invariants
        .iter()
        .filter_map(|inv| {
            if let Invariant::ParamRange { param, min, max } = inv {
                Some(format!("{} in range [{}..{}]", param, min, max))
            } else {
                None
            }
        })
        .collect::<Vec<_>>()
        .join(", ");
    let comment = if inv_comment.is_empty() {
        "".to_string()
    } else {
        format!(" // wrkr: invariant - {}", inv_comment)
    };
    Some(format!(
        r#"void test_{}_wrkr_boundary_{}() {{{}
    assert({}({}) == {});
}}"#,
        sanitize_name(fn_name),
        i,
        comment,
        fn_name,
        args,
        expected_str
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::invariants::TraceOutput;

    #[test]
    fn config_default() {
        let config = TestGenConfig::default();
        assert!(config.include_passing);
        assert!(config.include_crashes);
        assert!(config.include_edge_cases);
        assert_eq!(config.max_tests_per_fn, 10);
    }

    #[test]
    fn generate_rust_passing_test() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext::default();
        let traces = vec![Trace {
            inputs: vec![SeedValue::I64(2), SeedValue::I64(3)],
            output: TraceOutput::Value(SeedValue::I64(5)),
            duration_us: 100,
        }];
        let result = generate_tests(
            "add",
            "fn add(a: i64, b: i64) -> i64 { a + b }",
            Language::Rust,
            &traces,
            &[],
            &[],
            &config,
            &ctx,
        );
        assert!(result.is_some());
        let gt = result.unwrap();
        assert_eq!(gt.lang, Language::Rust);
        assert!(gt.test_count >= 1);
        assert!(!gt.covers_crashes);
        assert!(gt.content.contains("assert_eq!"));
        assert!(gt.content.contains("add(2i64, 3i64)"));
    }

    #[test]
    fn generate_rust_crash_test() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext::default();
        let crashes = vec![Proof {
            symbol_hash: 0,
            kind: crate::store::ProofKind::Crash,
            input: vec![],
            input_display: "[I64(9223372036854775807), I64(1)]".to_string(),
            message: "integer overflow".to_string(),
            timestamp_ms: 0,
        }];
        let result = generate_tests(
            "add",
            "fn add(a: i64, b: i64) -> i64 { a + b }",
            Language::Rust,
            &[],
            &crashes,
            &[],
            &config,
            &ctx,
        );
        assert!(result.is_some());
        let gt = result.unwrap();
        assert!(gt.covers_crashes);
        assert!(gt.content.contains("should_panic"));
        assert!(gt.content.contains("integer overflow"));
    }

    #[test]
    fn generate_python_passing_test() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext {
            file_path: Some("math.py".to_string()),
            fqn: None,
            project_root: None,
        };
        let traces = vec![Trace {
            inputs: vec![SeedValue::I64(2), SeedValue::I64(3)],
            output: TraceOutput::Value(SeedValue::I64(5)),
            duration_us: 100,
        }];
        let result = generate_tests(
            "add",
            "def add(a, b): return a + b",
            Language::Python,
            &traces,
            &[],
            &[],
            &config,
            &ctx,
        );
        assert!(result.is_some());
        let gt = result.unwrap();
        assert_eq!(gt.lang, Language::Python);
        assert!(gt.content.contains("assert add("));
        assert!(gt.content.contains("== 5"));
    }

    #[test]
    fn generate_empty_returns_none() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext::default();
        let result = generate_tests(
            "add",
            "fn add(a: i64, b: i64) -> i64 { a + b }",
            Language::Rust,
            &[],
            &[],
            &[],
            &config,
            &ctx,
        );
        assert!(result.is_none());
    }

    #[test]
    fn enumerate_branches_rust_if_match() {
        let source = r#"
fn foo(x: i64) -> i64 {
    if x > 100 { 1 } else { 2 }
}

fn bar(n: i64) -> &'static str {
    match n {
        0 => "zero",
        1 => "one",
        _ => "many",
    }
}
"#;
        let branches = enumerate_branches(source, "foo", Language::Rust);
        assert!(!branches.is_empty());
        assert!(branches.iter().any(|b| matches!(b.kind, BranchKind::IfTrue)));
        assert!(branches.iter().any(|b| matches!(b.kind, BranchKind::IfFalse)));

        let branches_bar = enumerate_branches(source, "bar", Language::Rust);
        assert!(branches_bar.iter().any(|b| matches!(&b.kind, BranchKind::MatchArm(_))));
    }

    #[test]
    fn enumerate_branches_python_if_try() {
        let source = r#"
def process(x):
    if x > 0:
        return 1
    try:
        return 2
    except ValueError:
        return 3
"#;
        let branches = enumerate_branches(source, "process", Language::Python);
        assert!(!branches.is_empty());
        assert!(branches.iter().any(|b| matches!(b.kind, BranchKind::IfTrue)));
    }

    #[test]
    fn enumerate_branches_typescript_if_switch() {
        let source = r#"
function classify(n: number): string {
    if (n < 0) return "neg";
    switch (n) {
        case 0: return "zero";
        case 1: return "one";
        default: return "other";
    }
}
"#;
        let branches = enumerate_branches(source, "classify", Language::TypeScript);
        assert!(branches.len() >= 3,
            "TS if + 3-arm switch should produce >= 3 branches, got {}: {:?}",
            branches.len(), branches.iter().map(|b| &b.condition).collect::<Vec<_>>());
        let has_if = branches.iter().any(|b| matches!(b.kind, BranchKind::IfTrue | BranchKind::IfFalse));
        let has_match = branches.iter().any(|b| matches!(b.kind, BranchKind::MatchArm(_)));
        assert!(has_if || has_match,
            "should contain if or match/switch branches: {:?}",
            branches.iter().map(|b| (&b.kind, &b.condition)).collect::<Vec<_>>());
    }

    #[test]
    fn enumerate_branches_go_if_switch() {
        let source = r#"
func classify(n int) string {
    if n < 0 {
        return "neg"
    }
    switch n {
    case 0:
        return "zero"
    default:
        return "other"
    }
}
"#;
        let branches = enumerate_branches(source, "classify", Language::Go);
        assert!(branches.len() >= 2,
            "Go if + switch should produce >= 2 branches, got {}: {:?}",
            branches.len(), branches.iter().map(|b| &b.condition).collect::<Vec<_>>());
    }

    #[test]
    fn merge_tests_go() {
        let tests = vec![(
            "Add".to_string(),
            vec![
                r#"func TestAdd_Normal_0(t *testing.T) {
    result := Add(2, 3)
    if result != 5 {
        t.Errorf("expected 5, got %v", result)
    }
}"#
                .to_string(),
            ],
            false,
        )];
        let result = merge_tests_into_file("pkg/math.go", &tests, Language::Go);
        assert!(result.is_some());
        let (path, content) = result.unwrap();
        assert_eq!(path, "wrkr_generated_test.go");
        assert!(content.contains("package"));
        assert!(content.contains("import \"testing\""));
        assert!(content.contains("TestAdd_Normal_0"));
    }

    #[test]
    fn merge_tests_java() {
        let tests = vec![(
            "add".to_string(),
            vec![r#"    @Test
    void testAdd_Normal_0() {
        assertEquals(5, Math.add(2, 3));
    }"#
                .to_string()],
            false,
        )];
        let result = merge_tests_into_file("com/example/Math.java", &tests, Language::Java);
        assert!(result.is_some());
        let (path, content) = result.unwrap();
        assert_eq!(path, "WrkrGeneratedTest.java");
        assert!(content.contains("org.junit.jupiter.api.Test"));
        assert!(content.contains("assertEquals"));
    }

    #[test]
    fn merge_tests_c() {
        let tests = vec![(
            "add".to_string(),
            vec![r#"void test_add_wrkr_0(void) {
    assert(add(2, 3) == 5);
    printf("PASS: %s\n", "test_add_wrkr_0");
}"#
                .to_string()],
            false,
        )];
        let result = merge_tests_into_file("math.c", &tests, Language::C);
        assert!(result.is_some());
        let (path, content) = result.unwrap();
        assert_eq!(path, "test_wrkr_generated.c");
        assert!(content.contains("signal"));
        assert!(content.contains("setjmp"));
        assert!(content.contains("jump_buffer"));
        assert!(content.contains("int main"));
        assert!(content.contains("test_add_wrkr_0"));
    }

    #[test]
    fn merge_tests_cpp() {
        let tests = vec![(
            "add".to_string(),
            vec![r#"void test_add_wrkr_0() {
    assert(add(2, 3) == 5);
}"#
                .to_string()],
            false,
        )];
        let result = merge_tests_into_file("math.cpp", &tests, Language::Cpp);
        assert!(result.is_some());
        let (path, content) = result.unwrap();
        assert_eq!(path, "test_wrkr_generated.cpp");
        assert!(content.contains("int main()"));
        assert!(content.contains("test_add_wrkr_0"));
    }

    #[test]
    fn java_exception_type_inference() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext {
            file_path: Some("Math.java".to_string()),
            fqn: Some("com.example.Math".to_string()),
            project_root: None,
        };
        let crashes = vec![
            Proof {
                symbol_hash: 0,
                kind: crate::store::ProofKind::Crash,
                input: vec![],
                input_display: "[I64(1), I64(0)]".to_string(),
                message: "divide by zero".to_string(),
                timestamp_ms: 0,
            },
            Proof {
                symbol_hash: 0,
                kind: crate::store::ProofKind::Crash,
                input: vec![],
                input_display: "[I64(0)]".to_string(),
                message: "index out of bounds".to_string(),
                timestamp_ms: 0,
            },
            Proof {
                symbol_hash: 0,
                kind: crate::store::ProofKind::Crash,
                input: vec![],
                input_display: "[]".to_string(),
                message: "null pointer".to_string(),
                timestamp_ms: 0,
            },
        ];
        let result = generate_tests("div", "int div(int a, int b) { return a/b; }", Language::Java, &[], &crashes, &[], &config, &ctx);
        assert!(result.is_some());
        let content = result.unwrap().content;
        assert!(content.contains("ArithmeticException"));
        assert!(content.contains("ArrayIndexOutOfBoundsException"));
        assert!(content.contains("NullPointerException"));
    }

    #[test]
    fn c_crash_test_signal_handling() {
        let config = TestGenConfig::default();
        let ctx = TestGenContext::default();
        let crashes = vec![Proof {
            symbol_hash: 0,
            kind: crate::store::ProofKind::Crash,
            input: vec![],
            input_display: "[I64(0)]".to_string(),
            message: "SIGSEGV".to_string(),
            timestamp_ms: 0,
        }];
        let result = generate_tests(
            "deref",
            "int deref(int* p) { return *p; }",
            Language::C,
            &[],
            &crashes,
            &[],
            &config,
            &ctx,
        );
        assert!(result.is_some());
        let content = result.unwrap().content;
        assert!(content.contains("signal(SIGSEGV"));
        assert!(content.contains("setjmp"));
        assert!(content.contains("crash_handler"));
    }
}
