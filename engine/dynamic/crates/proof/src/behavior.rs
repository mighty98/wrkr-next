//! Behavior Extraction Engine — decomposes functions into semantic execution paths.
//!
//! A **behavior** is a feasible entry-to-exit path through a function's CFG.
//! Unlike line coverage (syntax) or branch coverage (edges), behaviors capture
//! **semantic outcomes**: each path has preconditions (what makes it reachable),
//! effects (what it does), and postconditions (what's true after).
//!
//! # Algorithm
//!
//! 1. Build CFG from source, then SSA from CFG
//! 2. Enumerate entry-to-exit paths (bounded by `max_paths`, default 64)
//! 3. For each path, collect branch constraints as preconditions
//! 4. Extract effects from statements (calls, returns, assignments)
//! 5. Derive postconditions from return values and resource state
//!
//! Back-edges (loops) are handled by unrolling once — the loop body is
//! traversed at most once per path to keep enumeration finite.

use crate::cfg::{self, BasicBlock, Cfg, CmpOp, Condition, Constraint, ConstraintValue,
                  Stmt, StmtKind, Terminator, VarRef};
use crate::ssa::{self, SsaCfg, SsaBlock, SsaInst, SsaVar};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet};

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

/// Proof status of a single behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BehaviorProofStatus {
    /// All constraints satisfied, no violations detected.
    Proven,
    /// A contract violation or invariant breach was found on this path.
    Violated,
    /// Insufficient information to prove or disprove.
    Unproven,
}

/// A constraint along an execution path (from a branch condition).
#[derive(Debug, Clone)]
pub struct PathConstraint {
    pub variable: String,
    pub description: String,
    pub negated: bool,
    pub source_span: (usize, usize),
}

/// An observable effect on an execution path.
#[derive(Debug, Clone)]
pub enum PathEffect {
    /// Calls a function/method.
    Call {
        callee: String,
        arg_count: usize,
        span: (usize, usize),
    },
    /// Returns a value (or void).
    Return {
        value_desc: String,
        span: (usize, usize),
    },
    /// Assigns to a variable (state mutation).
    Assignment {
        target: String,
        span: (usize, usize),
    },
    /// Throws/panics/raises.
    Throw {
        description: String,
        span: (usize, usize),
    },
}

/// A single semantic execution path through a function.
#[derive(Debug, Clone)]
pub struct Behavior {
    pub id: u32,
    /// Block IDs in execution order.
    pub path: Vec<usize>,
    /// Branch constraints that make this path reachable.
    pub preconditions: Vec<PathConstraint>,
    /// Observable effects along this path.
    pub effects: Vec<PathEffect>,
    /// What's true at the exit of this path.
    pub postconditions: Vec<PathConstraint>,
    pub proof_status: BehaviorProofStatus,
    /// Test symbol hashes that exercise this behavior (populated later by Engine 2).
    pub covering_tests: Vec<u64>,
}

/// Complete behavior decomposition for a single function.
#[derive(Debug, Clone)]
pub struct BehaviorMap {
    pub symbol_hash: u64,
    pub function_name: String,
    pub behaviors: Vec<Behavior>,
}

impl BehaviorMap {
    pub fn total(&self) -> usize {
        self.behaviors.len()
    }

    pub fn proven_count(&self) -> usize {
        self.behaviors.iter().filter(|b| b.proof_status == BehaviorProofStatus::Proven).count()
    }

    pub fn violated_count(&self) -> usize {
        self.behaviors.iter().filter(|b| b.proof_status == BehaviorProofStatus::Violated).count()
    }

    pub fn unproven_count(&self) -> usize {
        self.behaviors.iter().filter(|b| b.proof_status == BehaviorProofStatus::Unproven).count()
    }

    pub fn proof_ratio(&self) -> f64 {
        if self.behaviors.is_empty() { return 0.0; }
        self.proven_count() as f64 / self.behaviors.len() as f64
    }

    pub fn empty(symbol_hash: u64, function_name: String) -> Self {
        Self { symbol_hash, function_name, behaviors: Vec::new() }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Extraction config
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone)]
pub struct BehaviorConfig {
    pub max_paths: usize,
    pub max_path_length: usize,
    pub unroll_loops_once: bool,
}

impl Default for BehaviorConfig {
    fn default() -> Self {
        Self {
            max_paths: 64,
            max_path_length: 32,
            unroll_loops_once: true,
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Core extraction
// ═══════════════════════════════════════════════════════════════════════════

/// Extract all feasible behaviors from a function's source code.
pub fn extract_behaviors(
    source: &str,
    lang: Language,
    symbol_hash: u64,
    config: &BehaviorConfig,
) -> BehaviorMap {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return BehaviorMap::empty(symbol_hash, String::new()),
    };

    let ssa = ssa::build_ssa(&cfg, source);
    let function_name = cfg.function_name.clone();

    let back_edges = detect_back_edges(&cfg);
    let mut paths: Vec<Vec<usize>> = Vec::new();
    let mut stack: Vec<PathState> = Vec::new();

    stack.push(PathState {
        block_id: cfg.entry,
        path: vec![cfg.entry],
        visited: {
            let mut s = HashSet::new();
            s.insert(cfg.entry);
            s
        },
        loop_visits: HashMap::new(),
    });

    while let Some(state) = stack.pop() {
        if paths.len() >= config.max_paths {
            break;
        }
        if state.path.len() > config.max_path_length {
            continue;
        }

        let block = match cfg.blocks.get(state.block_id) {
            Some(b) => b,
            None => continue,
        };

        match &block.terminator {
            Terminator::Return | Terminator::Unreachable => {
                paths.push(state.path);
            }
            Terminator::Goto(target) => {
                if let Some(next) = try_advance(&state, *target, &back_edges, config) {
                    stack.push(next);
                } else {
                    paths.push(state.path);
                }
            }
            Terminator::Branch { then_block, else_block, .. } => {
                if let Some(then_state) = try_advance(&state, *then_block, &back_edges, config) {
                    stack.push(then_state);
                }
                if let Some(else_state) = try_advance(&state, *else_block, &back_edges, config) {
                    stack.push(else_state);
                }
                if paths.len() >= config.max_paths {
                    break;
                }
            }
        }
    }

    let behaviors: Vec<Behavior> = paths
        .into_iter()
        .enumerate()
        .map(|(idx, path)| build_behavior(idx as u32, &path, &cfg, &ssa, source))
        .collect();

    BehaviorMap {
        symbol_hash,
        function_name,
        behaviors,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Path enumeration internals
// ═══════════════════════════════════════════════════════════════════════════

struct PathState {
    block_id: usize,
    path: Vec<usize>,
    visited: HashSet<usize>,
    loop_visits: HashMap<usize, u32>,
}

fn detect_back_edges(cfg: &Cfg) -> HashSet<(usize, usize)> {
    let mut back_edges = HashSet::new();
    let mut visited = HashSet::new();
    let mut in_stack = HashSet::new();
    dfs_back_edges(cfg.entry, cfg, &mut visited, &mut in_stack, &mut back_edges);
    back_edges
}

fn dfs_back_edges(
    node: usize,
    cfg: &Cfg,
    visited: &mut HashSet<usize>,
    in_stack: &mut HashSet<usize>,
    back_edges: &mut HashSet<(usize, usize)>,
) {
    visited.insert(node);
    in_stack.insert(node);

    if let Some(succs) = cfg.successors.get(&node) {
        for &succ in succs {
            if in_stack.contains(&succ) {
                back_edges.insert((node, succ));
            } else if !visited.contains(&succ) {
                dfs_back_edges(succ, cfg, visited, in_stack, back_edges);
            }
        }
    }

    in_stack.remove(&node);
}

fn try_advance(
    state: &PathState,
    target: usize,
    back_edges: &HashSet<(usize, usize)>,
    config: &BehaviorConfig,
) -> Option<PathState> {
    let is_back_edge = back_edges.contains(&(state.block_id, target));

    if is_back_edge {
        if !config.unroll_loops_once {
            return None;
        }
        let visits = state.loop_visits.get(&target).copied().unwrap_or(0);
        if visits >= 1 {
            return None;
        }
        let mut new_state = PathState {
            block_id: target,
            path: {
                let mut p = state.path.clone();
                p.push(target);
                p
            },
            visited: state.visited.clone(),
            loop_visits: state.loop_visits.clone(),
        };
        new_state.loop_visits.insert(target, visits + 1);
        Some(new_state)
    } else if state.visited.contains(&target) {
        None
    } else {
        let mut visited = state.visited.clone();
        visited.insert(target);
        Some(PathState {
            block_id: target,
            path: {
                let mut p = state.path.clone();
                p.push(target);
                p
            },
            visited,
            loop_visits: state.loop_visits.clone(),
        })
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Behavior construction from a path
// ═══════════════════════════════════════════════════════════════════════════

fn build_behavior(
    id: u32,
    path: &[usize],
    cfg: &Cfg,
    ssa: &SsaCfg,
    source: &str,
) -> Behavior {
    let mut preconditions = Vec::new();
    let mut effects = Vec::new();
    let mut postconditions = Vec::new();

    for (i, &block_id) in path.iter().enumerate() {
        let block = match cfg.blocks.get(block_id) {
            Some(b) => b,
            None => continue,
        };

        for stmt in &block.stmts {
            collect_effects(stmt, source, &mut effects);
        }

        if let Terminator::Branch { condition, then_block, .. } = &block.terminator {
            if let Some(next_block) = path.get(i + 1) {
                let negated = *next_block != *then_block;
                if let Some(pc) = constraint_to_path_constraint(condition, source, negated) {
                    preconditions.push(pc);
                }
            }
        }
    }

    if let Some(&last_block_id) = path.last() {
        if let Some(block) = cfg.blocks.get(last_block_id) {
            if matches!(block.terminator, Terminator::Return) {
                for stmt in block.stmts.iter().rev() {
                    if let StmtKind::Return { value_span } = &stmt.kind {
                        let desc = match value_span {
                            Some((s, e)) => safe_slice(source, *s, *e),
                            None => "void".to_string(),
                        };
                        postconditions.push(PathConstraint {
                            variable: "return".to_string(),
                            description: format!("returns {}", desc),
                            negated: false,
                            source_span: stmt.span,
                        });
                        break;
                    }
                }
            }
        }
    }

    Behavior {
        id,
        path: path.to_vec(),
        preconditions,
        effects,
        postconditions,
        proof_status: BehaviorProofStatus::Unproven,
        covering_tests: Vec::new(),
    }
}

fn collect_effects(stmt: &Stmt, source: &str, effects: &mut Vec<PathEffect>) {
    match &stmt.kind {
        StmtKind::Call { callee_span, arg_spans, .. } => {
            let callee = safe_slice(source, callee_span.0, callee_span.1);
            if looks_like_panic(&callee) {
                effects.push(PathEffect::Throw {
                    description: callee.clone(),
                    span: stmt.span,
                });
            }
            effects.push(PathEffect::Call {
                callee,
                arg_count: arg_spans.len(),
                span: stmt.span,
            });
        }
        StmtKind::Return { value_span } => {
            let desc = match value_span {
                Some((s, e)) => safe_slice(source, *s, *e),
                None => "void".to_string(),
            };
            effects.push(PathEffect::Return {
                value_desc: desc,
                span: stmt.span,
            });
        }
        StmtKind::Assign { lhs, .. } => {
            effects.push(PathEffect::Assignment {
                target: lhs.canonical(),
                span: stmt.span,
            });
        }
        _ => {}
    }
}

fn constraint_to_path_constraint(
    condition: &Condition,
    source: &str,
    negated: bool,
) -> Option<PathConstraint> {
    let text = safe_slice(source, condition.span.0, condition.span.1);
    if text.is_empty() {
        return None;
    }

    let (variable, description) = if let Some(ref c) = condition.constraint {
        describe_constraint(c, source, negated)
    } else {
        ("?".to_string(), text.clone())
    };

    Some(PathConstraint {
        variable,
        description,
        negated,
        source_span: condition.span,
    })
}

fn describe_constraint(constraint: &Constraint, source: &str, negated: bool) -> (String, String) {
    let neg = if negated { "NOT " } else { "" };
    match constraint {
        Constraint::Compare { var, op, value } => {
            let op_str = match (op, negated) {
                (CmpOp::Eq, false) => "==",
                (CmpOp::Eq, true) => "!=",
                (CmpOp::Ne, false) => "!=",
                (CmpOp::Ne, true) => "==",
                (CmpOp::Lt, false) => "<",
                (CmpOp::Lt, true) => ">=",
                (CmpOp::Le, false) => "<=",
                (CmpOp::Le, true) => ">",
                (CmpOp::Gt, false) => ">",
                (CmpOp::Gt, true) => "<=",
                (CmpOp::Ge, false) => ">=",
                (CmpOp::Ge, true) => "<",
            };
            let val = describe_value(value);
            (var.canonical(), format!("{} {} {}", var.canonical(), op_str, val))
        }
        Constraint::NotNull(var) => {
            if negated {
                (var.canonical(), format!("{} is null", var.canonical()))
            } else {
                (var.canonical(), format!("{} is not null", var.canonical()))
            }
        }
        Constraint::IsNull(var) => {
            if negated {
                (var.canonical(), format!("{} is not null", var.canonical()))
            } else {
                (var.canonical(), format!("{} is null", var.canonical()))
            }
        }
        Constraint::NonEmpty(var) => {
            if negated {
                (var.canonical(), format!("{} is empty", var.canonical()))
            } else {
                (var.canonical(), format!("{} is non-empty", var.canonical()))
            }
        }
        Constraint::TypeCheck { var, expected_type } => {
            (var.canonical(), format!("{}typeof {} == {}", neg, var.canonical(), expected_type))
        }
        Constraint::And(a, b) => {
            let (_, da) = describe_constraint(a, source, negated);
            let (_, db) = describe_constraint(b, source, negated);
            let op = if negated { " OR " } else { " AND " };
            ("compound".to_string(), format!("{}{}{}", da, op, db))
        }
        Constraint::Or(a, b) => {
            let (_, da) = describe_constraint(a, source, negated);
            let (_, db) = describe_constraint(b, source, negated);
            let op = if negated { " AND " } else { " OR " };
            ("compound".to_string(), format!("{}{}{}", da, op, db))
        }
        Constraint::Not(inner) => {
            describe_constraint(inner, source, !negated)
        }
    }
}

fn describe_value(value: &ConstraintValue) -> String {
    match value {
        ConstraintValue::Int(v) => v.to_string(),
        ConstraintValue::Float(v) => format!("{:.2}", v),
        ConstraintValue::Str(v) => format!("\"{}\"", v),
        ConstraintValue::Bool(v) => v.to_string(),
        ConstraintValue::Null => "null".to_string(),
        ConstraintValue::Var(v) => v.canonical(),
    }
}

fn looks_like_panic(callee: &str) -> bool {
    let lower = callee.to_lowercase();
    lower.contains("panic") || lower.contains("throw") || lower.contains("raise")
        || lower.contains("abort") || lower.contains("unreachable")
}

fn safe_slice(source: &str, start: usize, end: usize) -> String {
    let s = start.min(source.len());
    let e = end.min(source.len());
    if s >= e { return String::new(); }
    let slice = &source[s..e];
    if slice.len() > 120 {
        format!("{}...", &slice[..117])
    } else {
        slice.to_string()
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_simple_if_else() {
        let source = r#"
def validate(x):
    if x > 0:
        return x
    else:
        return -1
"#;
        let config = BehaviorConfig::default();
        let map = extract_behaviors(source, Language::Python, 42, &config);

        assert!(map.behaviors.len() >= 2, "if/else should yield at least 2 behaviors, got {}", map.behaviors.len());

        let has_return = map.behaviors.iter().any(|b| {
            b.effects.iter().any(|e| matches!(e, PathEffect::Return { .. }))
        });
        assert!(has_return, "at least one behavior should have a return effect");
    }

    #[test]
    fn extract_linear_function() {
        let source = r#"
def add(a, b):
    return a + b
"#;
        let config = BehaviorConfig::default();
        let map = extract_behaviors(source, Language::Python, 99, &config);

        assert!(!map.behaviors.is_empty(), "linear function should have at least 1 behavior");
        assert_eq!(map.unproven_count(), map.total(), "all should start as unproven");
    }

    #[test]
    fn max_paths_respected() {
        let source = r#"
def many_branches(a, b, c, d, e, f, g, h):
    if a: pass
    if b: pass
    if c: pass
    if d: pass
    if e: pass
    if f: pass
    if g: pass
    if h: pass
    return 1
"#;
        let config = BehaviorConfig { max_paths: 8, ..Default::default() };
        let map = extract_behaviors(source, Language::Python, 100, &config);
        assert!(map.behaviors.len() <= 8, "should respect max_paths limit");
    }

    #[test]
    fn behavior_map_counts() {
        let mut map = BehaviorMap::empty(1, "test".into());
        map.behaviors.push(Behavior {
            id: 0, path: vec![0], preconditions: vec![], effects: vec![],
            postconditions: vec![], proof_status: BehaviorProofStatus::Proven,
            covering_tests: vec![],
        });
        map.behaviors.push(Behavior {
            id: 1, path: vec![0, 1], preconditions: vec![], effects: vec![],
            postconditions: vec![], proof_status: BehaviorProofStatus::Unproven,
            covering_tests: vec![],
        });
        map.behaviors.push(Behavior {
            id: 2, path: vec![0, 2], preconditions: vec![], effects: vec![],
            postconditions: vec![], proof_status: BehaviorProofStatus::Violated,
            covering_tests: vec![],
        });

        assert_eq!(map.total(), 3);
        assert_eq!(map.proven_count(), 1);
        assert_eq!(map.violated_count(), 1);
        assert_eq!(map.unproven_count(), 1);
        assert!((map.proof_ratio() - 1.0 / 3.0).abs() < 0.01);
    }
}
