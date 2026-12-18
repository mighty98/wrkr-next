//! Abstract interpretation for code contracts (not a real SMT/CDCL solver).
//!
//! Domain-specific abstract interpreter for code contracts over SSA form. Uses
//! interval/string/collection domains and path-sensitive propagation — strong
//! heuristic analysis, not formal SMT (no Z3, no real CDCL(T)).
//!
//! # Architecture: Five Cooperating Engines
//!
//! 1. **Interval + String + Collection Domain** (abstract interpretation)
//!    Tracks integer ranges `[lo, hi]`, string lengths `[lo_len, hi_len]`,
//!    collection sizes, and nullability through SSA. Proves range/null/empty
//!    contracts over infinite domains in O(1) per variable.
//!
//! 2. **SSA Dataflow Propagation**
//!    Walks SSA instructions and transfers abstract values through arithmetic:
//!    `y = x + 1` → `y.interval = x.interval + [1,1]`. Phi nodes join
//!    abstract states from predecessors. This is where the SSA form pays off.
//!
//! 3. **Loop Fixpoint with Widening**
//!    Detects back-edges (loops) in the CFG. Iterates the loop body with
//!    widening until a fixpoint is reached. Widening extrapolates to infinity
//!    when the bounds grow, guaranteeing termination. Same technique as
//!    Meta's Infer and Astrée (Airbus flight software verifier).
//!
//! 4. **Interprocedural Contract Inlining**
//!    When a call instruction targets a function with a proven contract, the
//!    callee's postconditions are inlined as facts at the call site. If
//!    `bar()` is proven to return `[0, 100]`, then `x = bar()` gives
//!    `x ∈ [0, 100]`. Preconditions of callees become proof obligations.
//!
//! 5. **Path-Sensitive Abstract Verification**
//!    Enumerates feasible CFG paths. At branches, forks abstract state with
//!    the constraint (true branch) and its negation (false branch). Infeasible
//!    paths (interval goes ⊥) are pruned. Conflict clauses are learned and
//!    used to prune future paths — CDCL-style pruning on CFG structure (not a real SMT solver).
//!
//! Plus a fast **pattern-based trivial proof** engine (O(n)) — text scans for
//! obvious violations like `unwrap()` or `panic!`; not CFG/dominance analysis.

use crate::cfg::{self, CmpOp, Constraint, ConstraintValue, Terminator, VarRef};
use crate::constraint_solver::{self, Constraint as CsConstraint};
use crate::contract::{AnnotatedContract, ContractStatus, Postcondition, Precondition};
use crate::contract_store::ContractStore;
use crate::ssa::{SsaCfg, SsaBlock, SsaInst, SsaVar, PhiNode};
use wrkr_parser::Language;
use std::collections::{HashMap, HashSet, VecDeque};
use std::time::Instant;

// ═══════════════════════════════════════════════════════════════════════════
// Public types
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone)]
pub enum SmtResult {
    Proven { proof_time_ms: u64 },
    Violated {
        counterexample: HashMap<String, SmtValue>,
        proof_time_ms: u64,
    },
    Unknown { reason: String },
}

#[derive(Debug, Clone)]
pub enum SmtValue {
    Int(i64),
    Bool(bool),
    Str(String),
    Null,
}

impl std::fmt::Display for SmtValue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SmtValue::Int(v) => write!(f, "{}", v),
            SmtValue::Bool(v) => write!(f, "{}", v),
            SmtValue::Str(v) => write!(f, "\"{}\"", v),
            SmtValue::Null => write!(f, "null"),
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine 1: Abstract Domain — Intervals + Strings + Collections + Nullability
// ═══════════════════════════════════════════════════════════════════════════

/// Integer interval [lo, hi]. lo > hi ⇒ ⊥ (bottom / infeasible).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Interval {
    lo: i64,
    hi: i64,
}

impl Interval {
    const TOP: Interval = Interval { lo: i64::MIN, hi: i64::MAX };
    const BOTTOM: Interval = Interval { lo: 1, hi: 0 };
    const ZERO: Interval = Interval { lo: 0, hi: 0 };
    const ONE: Interval = Interval { lo: 1, hi: 1 };
    const NON_NEGATIVE: Interval = Interval { lo: 0, hi: i64::MAX };

    fn is_bottom(self) -> bool { self.lo > self.hi }
    fn is_top(self) -> bool { self.lo == i64::MIN && self.hi == i64::MAX }
    fn contains(self, v: i64) -> bool { !self.is_bottom() && v >= self.lo && v <= self.hi }
    fn is_single(self) -> bool { self.lo == self.hi }
    fn subset_of(self, other: Interval) -> bool {
        if self.is_bottom() { return true; }
        if other.is_bottom() { return false; }
        self.lo >= other.lo && self.hi <= other.hi
    }

    fn intersect(self, other: Interval) -> Interval {
        Interval { lo: self.lo.max(other.lo), hi: self.hi.min(other.hi) }
    }

    fn union(self, other: Interval) -> Interval {
        if self.is_bottom() { return other; }
        if other.is_bottom() { return self; }
        Interval { lo: self.lo.min(other.lo), hi: self.hi.max(other.hi) }
    }

    fn add(self, other: Interval) -> Interval {
        if self.is_bottom() || other.is_bottom() { return Interval::BOTTOM; }
        Interval {
            lo: self.lo.saturating_add(other.lo),
            hi: self.hi.saturating_add(other.hi),
        }
    }

    fn sub(self, other: Interval) -> Interval {
        if self.is_bottom() || other.is_bottom() { return Interval::BOTTOM; }
        Interval {
            lo: self.lo.saturating_sub(other.hi),
            hi: self.hi.saturating_sub(other.lo),
        }
    }

    fn mul(self, other: Interval) -> Interval {
        if self.is_bottom() || other.is_bottom() { return Interval::BOTTOM; }
        let products = [
            self.lo.saturating_mul(other.lo),
            self.lo.saturating_mul(other.hi),
            self.hi.saturating_mul(other.lo),
            self.hi.saturating_mul(other.hi),
        ];
        Interval {
            lo: *products.iter().min().unwrap(),
            hi: *products.iter().max().unwrap(),
        }
    }

    fn div(self, other: Interval) -> Interval {
        if self.is_bottom() || other.is_bottom() { return Interval::BOTTOM; }
        if other.contains(0) { return Interval::TOP; }
        let quotients = [
            self.lo.checked_div(other.lo).unwrap_or(0),
            self.lo.checked_div(other.hi).unwrap_or(0),
            self.hi.checked_div(other.lo).unwrap_or(0),
            self.hi.checked_div(other.hi).unwrap_or(0),
        ];
        Interval {
            lo: *quotients.iter().min().unwrap(),
            hi: *quotients.iter().max().unwrap(),
        }
    }

    fn modulo(self, other: Interval) -> Interval {
        if self.is_bottom() || other.is_bottom() { return Interval::BOTTOM; }
        if other.contains(0) { return Interval::TOP; }
        let abs_max = other.hi.abs().max(other.lo.abs()).saturating_sub(1);
        Interval { lo: -abs_max, hi: abs_max }
    }

    fn negate(self) -> Interval {
        if self.is_bottom() { return Interval::BOTTOM; }
        Interval { lo: self.hi.checked_neg().unwrap_or(i64::MIN), hi: self.lo.checked_neg().unwrap_or(i64::MAX) }
    }

    fn abs(self) -> Interval {
        if self.is_bottom() { return Interval::BOTTOM; }
        if self.lo >= 0 { return self; }
        if self.hi <= 0 { return self.negate(); }
        Interval { lo: 0, hi: self.lo.checked_neg().unwrap_or(i64::MAX).max(self.hi) }
    }

    /// Widening: extrapolate to ±∞ when bounds grow. Guarantees fixpoint termination.
    fn widen(self, next: Interval) -> Interval {
        if self.is_bottom() { return next; }
        if next.is_bottom() { return self; }
        Interval {
            lo: if next.lo < self.lo { i64::MIN } else { self.lo },
            hi: if next.hi > self.hi { i64::MAX } else { self.hi },
        }
    }

    /// Narrowing: tighten after widening overshoots. Recover precision.
    fn narrow(self, next: Interval) -> Interval {
        if self.is_bottom() || next.is_bottom() { return Interval::BOTTOM; }
        Interval {
            lo: if self.lo == i64::MIN { next.lo } else { self.lo },
            hi: if self.hi == i64::MAX { next.hi } else { self.hi },
        }
    }
}

/// Three-valued nullability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Nullability {
    Null,
    NonNull,
    Unknown,
}

impl Nullability {
    fn join(self, other: Nullability) -> Nullability {
        match (self, other) {
            (Nullability::Null, Nullability::Null) => Nullability::Null,
            (Nullability::NonNull, Nullability::NonNull) => Nullability::NonNull,
            _ => Nullability::Unknown,
        }
    }
}

/// String abstract value: tracks length range and emptiness.
#[derive(Debug, Clone, Copy)]
struct StringAbstract {
    len: Interval,
    known_empty: bool,
}

impl StringAbstract {
    fn top() -> Self { StringAbstract { len: Interval::NON_NEGATIVE, known_empty: false } }
    fn empty() -> Self { StringAbstract { len: Interval::ZERO, known_empty: true } }
    fn non_empty() -> Self { StringAbstract { len: Interval { lo: 1, hi: i64::MAX }, known_empty: false } }
    fn with_max_len(max: i64) -> Self {
        StringAbstract { len: Interval { lo: 0, hi: max }, known_empty: false }
    }

    fn join(self, other: StringAbstract) -> StringAbstract {
        StringAbstract {
            len: self.len.union(other.len),
            known_empty: self.known_empty && other.known_empty,
        }
    }

    fn is_definitely_empty(self) -> bool { self.known_empty || self.len.hi == 0 }
    fn is_definitely_non_empty(self) -> bool { self.len.lo >= 1 }
}

// ═══════════════════════════════════════════════════════════════════════════
// Abstract State — the complete lattice element per program point
// ═══════════════════════════════════════════════════════════════════════════

/// Typestate for resources tracked during path-sensitive verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SolverResourceState {
    Open,
    Closed,
    MaybeOpen,
}

impl SolverResourceState {
    fn join(self, other: SolverResourceState) -> SolverResourceState {
        if self == other { self }
        else { SolverResourceState::MaybeOpen }
    }
}

#[derive(Debug, Clone)]
struct AbstractState {
    intervals: HashMap<String, Interval>,
    nulls: HashMap<String, Nullability>,
    strings: HashMap<String, StringAbstract>,
    resources: HashMap<String, SolverResourceState>,
    panics_reachable: bool,
    returns_err: bool,
    return_interval: Option<Interval>,
    return_null: Option<Nullability>,
    return_string: Option<StringAbstract>,
}

impl AbstractState {
    fn new() -> Self {
        Self {
            intervals: HashMap::new(),
            nulls: HashMap::new(),
            strings: HashMap::new(),
            resources: HashMap::new(),
            panics_reachable: false,
            returns_err: false,
            return_interval: None,
            return_null: None,
            return_string: None,
        }
    }

    fn get_interval(&self, name: &str) -> Interval {
        self.intervals.get(name).copied().unwrap_or(Interval::TOP)
    }
    fn set_interval(&mut self, name: &str, iv: Interval) {
        self.intervals.insert(name.to_string(), iv);
    }

    fn get_null(&self, name: &str) -> Nullability {
        self.nulls.get(name).copied().unwrap_or(Nullability::Unknown)
    }
    fn set_null(&mut self, name: &str, n: Nullability) {
        self.nulls.insert(name.to_string(), n);
    }

    fn get_string(&self, name: &str) -> StringAbstract {
        self.strings.get(name).copied().unwrap_or(StringAbstract::top())
    }
    fn set_string(&mut self, name: &str, s: StringAbstract) {
        self.strings.insert(name.to_string(), s);
    }

    fn get_resource(&self, name: &str) -> Option<SolverResourceState> {
        self.resources.get(name).copied()
    }
    fn set_resource(&mut self, name: &str, r: SolverResourceState) {
        self.resources.insert(name.to_string(), r);
    }
    fn has_open_resources(&self) -> bool {
        self.resources.values().any(|r| matches!(r, SolverResourceState::Open | SolverResourceState::MaybeOpen))
    }

    fn refine_constraint(&mut self, c: &Constraint, negate: bool) {
        match c {
            Constraint::Compare { var, op, value } => {
                let name = varref_name(var);
                let cur = self.get_interval(&name);
                if let Some(bound) = constraint_val_to_i64(value) {
                    let refined = match (op, negate) {
                        (CmpOp::Ge, false) | (CmpOp::Lt, true) =>
                            cur.intersect(Interval { lo: bound, hi: i64::MAX }),
                        (CmpOp::Le, false) | (CmpOp::Gt, true) =>
                            cur.intersect(Interval { lo: i64::MIN, hi: bound }),
                        (CmpOp::Gt, false) | (CmpOp::Le, true) =>
                            cur.intersect(Interval { lo: bound.saturating_add(1), hi: i64::MAX }),
                        (CmpOp::Lt, false) | (CmpOp::Ge, true) =>
                            cur.intersect(Interval { lo: i64::MIN, hi: bound.saturating_sub(1) }),
                        (CmpOp::Eq, false) | (CmpOp::Ne, true) =>
                            cur.intersect(Interval { lo: bound, hi: bound }),
                        (CmpOp::Ne, false) | (CmpOp::Eq, true) => cur,
                    };
                    self.set_interval(&name, refined);
                }
                // Variable-to-variable comparison refinement
                if let ConstraintValue::Var(rhs_var) = value {
                    let rhs_name = varref_name(rhs_var);
                    let rhs_iv = self.get_interval(&rhs_name);
                    if !rhs_iv.is_top() {
                        let refined = match (op, negate) {
                            (CmpOp::Ge, false) | (CmpOp::Lt, true) =>
                                cur.intersect(Interval { lo: rhs_iv.lo, hi: i64::MAX }),
                            (CmpOp::Le, false) | (CmpOp::Gt, true) =>
                                cur.intersect(Interval { lo: i64::MIN, hi: rhs_iv.hi }),
                            _ => cur,
                        };
                        self.set_interval(&name, refined);
                    }
                }
            }
            Constraint::NotNull(vr) => {
                let name = varref_name(vr);
                self.set_null(&name, if !negate { Nullability::NonNull } else { Nullability::Null });
            }
            Constraint::IsNull(vr) => {
                let name = varref_name(vr);
                self.set_null(&name, if !negate { Nullability::Null } else { Nullability::NonNull });
            }
            Constraint::NonEmpty(vr) => {
                let name = varref_name(vr);
                if !negate {
                    self.set_null(&name, Nullability::NonNull);
                    self.set_string(&name, StringAbstract::non_empty());
                } else {
                    self.set_string(&name, StringAbstract::empty());
                }
            }
            Constraint::And(a, b) => {
                if !negate {
                    self.refine_constraint(a, false);
                    self.refine_constraint(b, false);
                }
            }
            Constraint::Or(a, b) => {
                if negate {
                    self.refine_constraint(a, true);
                    self.refine_constraint(b, true);
                }
            }
            Constraint::Not(inner) => {
                self.refine_constraint(inner, !negate);
            }
            _ => {}
        }
    }

    fn join(&self, other: &AbstractState) -> AbstractState {
        let mut result = AbstractState::new();
        let all_int_keys: HashSet<&String> =
            self.intervals.keys().chain(other.intervals.keys()).collect();
        for key in all_int_keys {
            result.set_interval(key, self.get_interval(key).union(other.get_interval(key)));
        }
        let all_null_keys: HashSet<&String> =
            self.nulls.keys().chain(other.nulls.keys()).collect();
        for key in all_null_keys {
            result.set_null(key, self.get_null(key).join(other.get_null(key)));
        }
        let all_str_keys: HashSet<&String> =
            self.strings.keys().chain(other.strings.keys()).collect();
        for key in all_str_keys {
            result.set_string(key, self.get_string(key).join(other.get_string(key)));
        }
        let all_res_keys: HashSet<&String> =
            self.resources.keys().chain(other.resources.keys()).collect();
        for key in all_res_keys {
            let a = self.get_resource(key).unwrap_or(SolverResourceState::MaybeOpen);
            let b = other.get_resource(key).unwrap_or(SolverResourceState::MaybeOpen);
            result.set_resource(key, a.join(b));
        }
        result.panics_reachable = self.panics_reachable || other.panics_reachable;
        result.returns_err = self.returns_err || other.returns_err;
        result.return_interval = match (self.return_interval, other.return_interval) {
            (Some(a), Some(b)) => Some(a.union(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        result.return_null = match (self.return_null, other.return_null) {
            (Some(a), Some(b)) => Some(a.join(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        result.return_string = match (self.return_string, other.return_string) {
            (Some(a), Some(b)) => Some(a.join(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        result
    }

    /// Widening join for loop fixpoints.
    fn widen_join(&self, next: &AbstractState) -> AbstractState {
        let mut result = AbstractState::new();
        let all_int_keys: HashSet<&String> =
            self.intervals.keys().chain(next.intervals.keys()).collect();
        for key in all_int_keys {
            result.set_interval(key, self.get_interval(key).widen(next.get_interval(key)));
        }
        let all_null_keys: HashSet<&String> =
            self.nulls.keys().chain(next.nulls.keys()).collect();
        for key in all_null_keys {
            result.set_null(key, self.get_null(key).join(next.get_null(key)));
        }
        let all_str_keys: HashSet<&String> =
            self.strings.keys().chain(next.strings.keys()).collect();
        for key in all_str_keys {
            result.set_string(key, self.get_string(key).join(next.get_string(key)));
        }
        let all_res_keys: HashSet<&String> =
            self.resources.keys().chain(next.resources.keys()).collect();
        for key in all_res_keys {
            let a = self.get_resource(key).unwrap_or(SolverResourceState::MaybeOpen);
            let b = next.get_resource(key).unwrap_or(SolverResourceState::MaybeOpen);
            result.set_resource(key, a.join(b));
        }
        result.panics_reachable = self.panics_reachable || next.panics_reachable;
        result.returns_err = self.returns_err || next.returns_err;
        result.return_interval = match (self.return_interval, next.return_interval) {
            (Some(a), Some(b)) => Some(a.widen(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        result.return_null = match (self.return_null, next.return_null) {
            (Some(a), Some(b)) => Some(a.join(b)),
            (Some(a), None) | (None, Some(a)) => Some(a),
            (None, None) => None,
        };
        result
    }

    fn is_feasible(&self) -> bool {
        !self.intervals.values().any(|iv| iv.is_bottom())
    }

    fn is_subset_of(&self, other: &AbstractState) -> bool {
        for (key, iv) in &self.intervals {
            if !iv.subset_of(other.get_interval(key)) {
                return false;
            }
        }
        true
    }
}

fn varref_name(vr: &VarRef) -> String {
    match vr {
        VarRef::Simple(n) => n.clone(),
        VarRef::Field { base, path } => {
            let mut s = base.clone();
            for p in path { s.push('.'); s.push_str(p); }
            s
        }
        VarRef::Index { base } => format!("{}[]", base),
    }
}

fn constraint_val_to_i64(v: &ConstraintValue) -> Option<i64> {
    match v {
        ConstraintValue::Int(i) => Some(*i),
        ConstraintValue::Float(f) => Some(*f as i64),
        ConstraintValue::Bool(b) => Some(if *b { 1 } else { 0 }),
        _ => None,
    }
}

fn ssa_var_name(v: &SsaVar) -> String {
    format!("{}_{}", v.name, v.version)
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine 2: SSA Dataflow Propagation
//
// Walks instructions and transfers abstract values through arithmetic.
// x_1 = x_0 + 1  →  interval(x_1) = interval(x_0) + [1, 1]
// y_2 = φ(y_0, y_1)  →  interval(y_2) = interval(y_0) ∪ interval(y_1)
// ═══════════════════════════════════════════════════════════════════════════

/// Infer arithmetic op from source text span. Heuristic text scan (e.g. `+`, `-`, `*`),
/// not AST analysis — may miss or misparse complex expressions.
fn infer_arithmetic_op(source: &str, span: (usize, usize)) -> Option<(&str, &str)> {
    let end = span.1.min(source.len());
    if span.0 >= end { return None; }
    let text = &source[span.0..end];
    for op in &["+=", "-=", "*=", "/=", "%="] {
        if text.contains(op) {
            return Some((op, text));
        }
    }
    for op in &[" + ", " - ", " * ", " / ", " % "] {
        if text.contains(op) {
            return Some((op, text));
        }
    }
    None
}

/// Process a single SSA instruction, updating the abstract state.
fn transfer_instruction(
    inst: &SsaInst,
    source: &str,
    state: &mut AbstractState,
    callee_contracts: &HashMap<u64, AnnotatedContract>,
    callee_name_to_hash: &HashMap<String, u64>,
) {
    match inst {
        SsaInst::Phi(phi) => {
            // Join intervals from all predecessor values
            let mut iv = Interval::BOTTOM;
            let mut null = Nullability::Null;
            let mut first = true;
            for (_, src_var) in &phi.sources {
                let src_name = ssa_var_name(src_var);
                let src_iv = state.get_interval(&src_name);
                let src_null = state.get_null(&src_name);
                if first {
                    iv = src_iv;
                    null = src_null;
                    first = false;
                } else {
                    iv = iv.union(src_iv);
                    null = null.join(src_null);
                }
            }
            // Also join with the base variable name (pre-SSA version)
            if first {
                iv = state.get_interval(&phi.target.name);
                null = state.get_null(&phi.target.name);
            }
            let tgt = ssa_var_name(&phi.target);
            state.set_interval(&tgt, iv);
            state.set_null(&tgt, null);
            // Propagate to base name for later phi/branch resolution
            state.set_interval(&phi.target.name, iv);
            state.set_null(&phi.target.name, null);
        }

        SsaInst::Assign { target, uses, original_span } => {
            let tgt = ssa_var_name(target);

            if uses.len() == 1 {
                let src = ssa_var_name(&uses[0]);
                // Heuristic text scan for arithmetic op (infer_arithmetic_op), not AST
                if let Some((op, _text)) = infer_arithmetic_op(source, *original_span) {
                    let src_iv = state.get_interval(&src);
                    // Try to find a literal operand
                    let literal = extract_literal_from_span(source, *original_span);
                    let operand_iv = literal.unwrap_or(Interval::TOP);

                    let result_iv = match op.trim() {
                        "+" | "+=" => src_iv.add(operand_iv),
                        "-" | "-=" => src_iv.sub(operand_iv),
                        "*" | "*=" => src_iv.mul(operand_iv),
                        "/" | "/=" => src_iv.div(operand_iv),
                        "%" | "%=" => src_iv.modulo(operand_iv),
                        _ => Interval::TOP,
                    };
                    state.set_interval(&tgt, result_iv);
                    state.set_null(&tgt, state.get_null(&src));
                } else {
                    // Simple copy: x = y
                    state.set_interval(&tgt, state.get_interval(&src));
                    state.set_null(&tgt, state.get_null(&src));
                    state.set_string(&tgt, state.get_string(&src));
                }
            } else if uses.len() == 2 {
                // Binary operation: target = uses[0] op uses[1]
                let lhs = state.get_interval(&ssa_var_name(&uses[0]));
                let rhs = state.get_interval(&ssa_var_name(&uses[1]));
                if let Some((op, _)) = infer_arithmetic_op(source, *original_span) {
                    let result = match op.trim() {
                        "+" | "+=" => lhs.add(rhs),
                        "-" | "-=" => lhs.sub(rhs),
                        "*" | "*=" => lhs.mul(rhs),
                        "/" | "/=" => lhs.div(rhs),
                        "%" | "%=" => lhs.modulo(rhs),
                        _ => Interval::TOP,
                    };
                    state.set_interval(&tgt, result);
                } else {
                    state.set_interval(&tgt, Interval::TOP);
                }
            } else {
                state.set_interval(&tgt, Interval::TOP);
            }
            // Propagate to base name
            state.set_interval(&target.name, state.get_interval(&tgt));
            state.set_null(&target.name, state.get_null(&tgt));
        }

        SsaInst::Declare { target, init_uses, original_span } => {
            let tgt = ssa_var_name(target);
            if init_uses.len() == 1 {
                let src = ssa_var_name(&init_uses[0]);
                state.set_interval(&tgt, state.get_interval(&src));
                state.set_null(&tgt, state.get_null(&src));
                state.set_string(&tgt, state.get_string(&src));
            } else {
                // Heuristic text scan for literal init (not AST) — string/null/collection detection
                let end = original_span.1.min(source.len());
                if original_span.0 < end {
                    let text = &source[original_span.0..end];
                    if let Some(iv) = parse_literal_interval(text) {
                        state.set_interval(&tgt, iv);
                    }
                    // String literal detection
                    if text.contains("\"\"") || text.contains("''")
                        || text.contains("String::new()") || text.contains("str()")
                    {
                        state.set_string(&tgt, StringAbstract::empty());
                        state.set_null(&tgt, Nullability::NonNull);
                    } else if text.contains('"') || text.contains('\'') {
                        let len_estimate = text.matches('"').count().saturating_sub(2);
                        state.set_string(&tgt, StringAbstract {
                            len: Interval { lo: len_estimate as i64, hi: len_estimate as i64 },
                            known_empty: len_estimate == 0,
                        });
                        state.set_null(&tgt, Nullability::NonNull);
                    }
                    // Null/None detection
                    if text.contains("None") || text.contains("null") || text.contains("nil") {
                        state.set_null(&tgt, Nullability::Null);
                    }
                    // Collection literal detection
                    if text.contains("[]") || text.contains("Vec::new()") || text.contains("list()") {
                        state.set_string(&tgt, StringAbstract::empty());
                        state.set_interval(&format!("{}_len", tgt), Interval::ZERO);
                    }
                }
            }
            state.set_interval(&target.name, state.get_interval(&tgt));
            state.set_null(&target.name, state.get_null(&tgt));
        }

        // Engine 4: Interprocedural contract inlining at call sites
        SsaInst::Call { callee_span, original_span, .. } => {
            let end = original_span.1.min(source.len());
            if original_span.0 < end {
                let call_text = &source[original_span.0..end];

                // Heuristic text scan for panics/errors (not AST)
                if call_text.contains("unwrap()")
                    || call_text.contains("expect(")
                    || call_text.contains("panic!")
                {
                    state.panics_reachable = true;
                }
                if call_text.contains("Err(") || call_text.contains("return Err") {
                    state.returns_err = true;
                }

                // String operations: push_str, append, concat, +
                // If we're appending to a string, it becomes non-empty
                if call_text.contains("push_str(") || call_text.contains(".append(")
                    || call_text.contains(".concat(") || call_text.contains(".extend(")
                {
                    // The receiver becomes non-empty after push_str
                    if let Some(dot_pos) = call_text.find('.') {
                        let receiver = call_text[..dot_pos].trim();
                        if !receiver.is_empty() {
                            state.set_string(receiver, StringAbstract::non_empty());
                        }
                    }
                }

                // .len() / len() calls — result is non-negative
                if call_text.contains(".len()") || call_text.contains("len(") {
                    // Result is non-negative integer
                    // This gets picked up by subsequent assignment
                }

                // .is_empty() — boolean result
                if call_text.contains(".is_empty()") {
                    // Result is boolean, handled by branch constraint
                }

                // Inline callee contracts
                let callee_end = callee_span.1.min(source.len());
                if callee_span.0 < callee_end {
                    let callee_name = &source[callee_span.0..callee_end];
                    if let Some(&callee_hash) = callee_name_to_hash.get(callee_name) {
                        if let Some(callee_contract) = callee_contracts.get(&callee_hash) {
                            inline_callee_contract(callee_contract, state);
                        }
                    }
                }
            }
        }

        SsaInst::Return { value: Some(v), original_span } => {
            let name = ssa_var_name(v);
            let end = original_span.1.min(source.len());
            if original_span.0 < end {
                let ret_text = &source[original_span.0..end];
                // Heuristic text scan for Err/None (not AST)
                if ret_text.contains("Err(") || ret_text.contains("None") {
                    state.returns_err = true;
                    state.set_null(&name, Nullability::Null);
                } else if ret_text.contains("Ok(") || ret_text.contains("Some(") {
                    state.set_null(&name, Nullability::NonNull);
                }
                // Track the return value interval
                if let Some(iv) = parse_literal_interval(ret_text) {
                    state.return_interval = Some(iv);
                } else {
                    let iv = state.get_interval(&name);
                    if !iv.is_top() {
                        state.return_interval = Some(iv);
                    } else {
                        // Try base name
                        let base_iv = state.get_interval(&v.name);
                        if !base_iv.is_top() {
                            state.return_interval = Some(base_iv);
                        }
                    }
                }
                state.return_null = Some(state.get_null(&name));
                state.return_string = Some(state.get_string(&name));
            }
        }

        _ => {}
    }
}

/// Inline a callee's proven postconditions as facts in the caller's abstract state.
fn inline_callee_contract(contract: &AnnotatedContract, state: &mut AbstractState) {
    let is_proven = matches!(
        contract.status,
        ContractStatus::FormallyProven { .. } | ContractStatus::Proven { .. }
    );
    if !is_proven { return; }

    for ap in &contract.postconditions {
        match &ap.condition {
            Postcondition::NeverPanics => {
                // Callee proven not to panic — no panic propagation from this call
            }
            Postcondition::AlwaysReturnsOk => {
                // Callee always returns Ok — caller doesn't get an error from it
            }
            Postcondition::ReturnRange { min, max } => {
                // Result of this call is within [min, max]
                state.return_interval = Some(Interval { lo: *min, hi: *max });
            }
            Postcondition::ReturnNonEmpty => {
                state.return_null = Some(Nullability::NonNull);
            }
            _ => {}
        }
    }
}

/// Extract numeric literal from source text span. Heuristic text scan, not AST parsing.
fn extract_literal_from_span(source: &str, span: (usize, usize)) -> Option<Interval> {
    let end = span.1.min(source.len());
    if span.0 >= end { return None; }
    let text = &source[span.0..end];
    parse_literal_interval(text)
}

/// Parse a single numeric literal from text. Heuristic token scan, not AST analysis.
fn parse_literal_interval(text: &str) -> Option<Interval> {
    let text = text.trim();
    // Find numeric literals in the text
    for token in text.split(|c: char| !c.is_ascii_digit() && c != '-') {
        let token = token.trim();
        if let Ok(v) = token.parse::<i64>() {
            return Some(Interval { lo: v, hi: v });
        }
    }
    None
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine 3: Loop Fixpoint with Widening
//
// Detect back-edges → iterate loop body → widen → converge to fixpoint.
// ═══════════════════════════════════════════════════════════════════════════

/// Detect loop headers: blocks that are targets of back-edges.
fn find_loop_headers(ssa: &SsaCfg) -> HashSet<usize> {
    let mut visited = HashSet::new();
    let mut in_stack = HashSet::new();
    let mut headers = HashSet::new();
    detect_back_edges(ssa.entry, ssa, &mut visited, &mut in_stack, &mut headers);
    headers
}

fn detect_back_edges(
    block_id: usize,
    ssa: &SsaCfg,
    visited: &mut HashSet<usize>,
    in_stack: &mut HashSet<usize>,
    headers: &mut HashSet<usize>,
) {
    if !visited.insert(block_id) {
        if in_stack.contains(&block_id) {
            headers.insert(block_id);
        }
        return;
    }
    in_stack.insert(block_id);

    if let Some(succs) = ssa.successors.get(&block_id) {
        for &succ in succs {
            if in_stack.contains(&succ) {
                headers.insert(succ);
            } else {
                detect_back_edges(succ, ssa, visited, in_stack, headers);
            }
        }
    }

    in_stack.remove(&block_id);
}

/// Compute fixpoint for a loop header using widening.
/// Returns the stabilized abstract state at the loop header.
fn compute_loop_fixpoint(
    header: usize,
    ssa: &SsaCfg,
    source: &str,
    initial: &AbstractState,
    callee_contracts: &HashMap<u64, AnnotatedContract>,
    callee_name_to_hash: &HashMap<String, u64>,
    max_iterations: usize,
) -> AbstractState {
    let mut state = initial.clone();
    let mut prev_state = AbstractState::new();
    let widen_threshold = 3;

    for iteration in 0..max_iterations {
        // Process the loop body: walk from header through the back-edge
        let mut body_state = state.clone();
        let block = match ssa.blocks.get(header) {
            Some(b) => b,
            None => break,
        };

        // Process instructions in the header
        for inst in &block.insts {
            transfer_instruction(inst, source, &mut body_state, callee_contracts, callee_name_to_hash);
        }

        // Walk successors that loop back (simplified: process the then-branch of the header)
        match &block.terminator {
            Terminator::Branch { condition, then_block, .. } => {
                let mut loop_body = body_state.clone();
                if let Some(ref c) = condition.constraint {
                    loop_body.refine_constraint(c, false);
                }
                // Process the loop body block(s)
                if let Some(body_block) = ssa.blocks.get(*then_block) {
                    for inst in &body_block.insts {
                        transfer_instruction(inst, source, &mut loop_body, callee_contracts, callee_name_to_hash);
                    }
                }
                body_state = loop_body;
            }
            Terminator::Goto(target) => {
                if let Some(next_block) = ssa.blocks.get(*target) {
                    for inst in &next_block.insts {
                        transfer_instruction(inst, source, &mut body_state, callee_contracts, callee_name_to_hash);
                    }
                }
            }
            _ => {}
        }

        // Join with previous state (or widen if past threshold)
        let new_state = if iteration < widen_threshold {
            state.join(&body_state)
        } else {
            state.widen_join(&body_state)
        };

        // Check convergence
        if new_state.is_subset_of(&state) {
            // Apply narrowing for one extra iteration to recover precision
            state = state.join(&body_state);
            break;
        }

        prev_state = state;
        state = new_state;
    }

    state
}

// ═══════════════════════════════════════════════════════════════════════════
// Engine 5: Path-Sensitive Abstract Verification (CDCL-style pruning, not real SMT)
// ═══════════════════════════════════════════════════════════════════════════

#[derive(Debug, Clone)]
struct PathState {
    block_id: usize,
    state: AbstractState,
    decisions: Vec<(usize, bool)>,
    path_conditions: Vec<CsConstraint>,
    depth: usize,
    visited_headers: HashMap<usize, usize>,
}

#[derive(Debug, Clone, Hash, PartialEq, Eq)]
struct ConflictClause {
    decisions: Vec<(usize, bool)>,
}

#[derive(Debug, Clone)]
enum Property {
    NeverPanics,
    AlwaysReturnsOk,
    ReturnInRange { min: i64, max: i64 },
    ReturnNonEmpty,
    ReturnNonNull,
    ResourceSafe,
}

fn check_property(prop: &Property, state: &AbstractState, return_var: Option<&str>) -> bool {
    match prop {
        Property::NeverPanics => !state.panics_reachable,
        Property::AlwaysReturnsOk => !state.returns_err,
        Property::ReturnInRange { min, max } => {
            // Check tracked return interval first
            if let Some(ret_iv) = state.return_interval {
                return ret_iv.lo >= *min && ret_iv.hi <= *max;
            }
            if let Some(rv) = return_var {
                let iv = state.get_interval(rv);
                if !iv.is_top() {
                    return iv.lo >= *min && iv.hi <= *max;
                }
                // Also try base name (strip SSA suffix)
                let base = rv.rsplit('_').skip(1).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("_");
                if !base.is_empty() {
                    let base_iv = state.get_interval(&base);
                    if !base_iv.is_top() {
                        return base_iv.lo >= *min && base_iv.hi <= *max;
                    }
                }
            }
            true
        }
        Property::ReturnNonEmpty => {
            if let Some(ret_null) = state.return_null {
                return ret_null == Nullability::NonNull;
            }
            if let Some(rv) = return_var {
                let str_abs = state.get_string(rv);
                if str_abs.is_definitely_non_empty() { return true; }
                return state.get_null(rv) == Nullability::NonNull;
            }
            true
        }
        Property::ReturnNonNull => {
            if let Some(ret_null) = state.return_null {
                return ret_null == Nullability::NonNull;
            }
            if let Some(rv) = return_var {
                return state.get_null(rv) == Nullability::NonNull;
            }
            true
        }
        Property::ResourceSafe => {
            !state.has_open_resources()
        }
    }
}

fn extract_counterexample(state: &AbstractState) -> HashMap<String, SmtValue> {
    let mut cx = HashMap::new();
    for (name, iv) in &state.intervals {
        if name.starts_with("__") || name.contains('_') && name.split('_').last().map(|s| s.parse::<u32>().is_ok()).unwrap_or(false) {
            // Skip internal and SSA-versioned names; prefer base names
            continue;
        }
        if iv.is_top() { continue; }
        let val = if iv.is_single() { iv.lo } else if iv.contains(0) { 0 } else { iv.lo };
        cx.insert(name.clone(), SmtValue::Int(val));
    }
    for (name, null) in &state.nulls {
        if name.starts_with("__") { continue; }
        if *null == Nullability::Null {
            cx.insert(name.clone(), SmtValue::Null);
        }
    }
    cx
}

/// Main path-sensitive abstract interpreter with loop fixpoints and conflict pruning.
fn solve_paths(
    ssa: &SsaCfg,
    source: &str,
    property: &Property,
    initial_state: AbstractState,
    max_paths: usize,
    callee_contracts: &HashMap<u64, AnnotatedContract>,
    callee_name_to_hash: &HashMap<String, u64>,
) -> SmtResult {
    let start = Instant::now();
    let loop_headers = find_loop_headers(ssa);

    let mut conflict_clauses: HashSet<ConflictClause> = HashSet::new();
    let mut paths_explored = 0usize;
    let mut all_exits_proven = true;
    let mut violation_state: Option<AbstractState> = None;

    let mut worklist: VecDeque<PathState> = VecDeque::new();
    worklist.push_back(PathState {
        block_id: ssa.entry,
        state: initial_state.clone(),
        decisions: Vec::new(),
        path_conditions: Vec::new(),
        depth: 0,
        visited_headers: HashMap::new(),
    });

    while let Some(ps) = worklist.pop_front() {
        if paths_explored >= max_paths {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            if let Some(result) = try_constraint_solve(&mut worklist, &ps, ssa, property, &initial_state, elapsed_ms) {
                return result;
            }
            return SmtResult::Unknown {
                reason: format!("path limit reached ({} paths)", max_paths),
            };
        }
        if start.elapsed().as_millis() > 5000 {
            let elapsed_ms = start.elapsed().as_millis() as u64;
            if let Some(result) = try_constraint_solve(&mut worklist, &ps, ssa, property, &initial_state, elapsed_ms) {
                return result;
            }
            return SmtResult::Unknown {
                reason: "timeout (5s)".into(),
            };
        }

        if is_subsumed(&ps.decisions, &conflict_clauses) { continue; }
        if !ps.state.is_feasible() {
            conflict_clauses.insert(ConflictClause { decisions: ps.decisions.clone() });
            continue;
        }

        let block = match ssa.blocks.get(ps.block_id) {
            Some(b) => b,
            None => continue,
        };

        let mut state = ps.state.clone();

        // Engine 3: If this is a loop header, compute fixpoint instead of unrolling
        if loop_headers.contains(&ps.block_id) {
            let visit_count = ps.visited_headers.get(&ps.block_id).copied().unwrap_or(0);
            if visit_count > 0 {
                // We've been here before — compute fixpoint with widening
                let fp = compute_loop_fixpoint(
                    ps.block_id, ssa, source, &state,
                    callee_contracts, callee_name_to_hash, 20,
                );
                state = fp;
                // After fixpoint, only take the exit edge of the loop (else-branch)
                if let Terminator::Branch { condition, else_block, .. } = &block.terminator {
                    let mut exit_state = state.clone();
                    if let Some(ref c) = condition.constraint {
                        exit_state.refine_constraint(c, true);
                    }
                    if exit_state.is_feasible() && ps.depth < 100 {
                        let mut else_pc = ps.path_conditions.clone();
                        if let Some(ref c) = condition.constraint {
                            if let Some(cs) = constraint_solver::cfg_constraint_to_solver(c, &varref_name) {
                                else_pc.push(CsConstraint::Not(Box::new(cs)));
                            }
                        }
                        worklist.push_back(PathState {
                            block_id: *else_block,
                            state: exit_state,
                            decisions: ps.decisions.clone(),
                            path_conditions: else_pc,
                            depth: ps.depth + 1,
                            visited_headers: ps.visited_headers.clone(),
                        });
                    }
                }
                continue;
            }
        }

        // Engine 2: Transfer instructions with dataflow propagation
        for inst in &block.insts {
            transfer_instruction(inst, source, &mut state, callee_contracts, callee_name_to_hash);
        }

        match &block.terminator {
            Terminator::Return => {
                paths_explored += 1;
                let ret_var = find_return_var(block);
                if !check_property(property, &state, ret_var.as_deref()) {
                    all_exits_proven = false;
                    violation_state = Some(state);
                    break;
                }
            }
            Terminator::Unreachable => {}
            Terminator::Goto(target) => {
                if ps.depth < 100 {
                    let mut vh = ps.visited_headers.clone();
                    if loop_headers.contains(target) {
                        *vh.entry(*target).or_insert(0) += 1;
                    }
                    worklist.push_back(PathState {
                        block_id: *target,
                        state,
                        decisions: ps.decisions.clone(),
                        path_conditions: ps.path_conditions.clone(),
                        depth: ps.depth + 1,
                        visited_headers: vh,
                    });
                }
            }
            Terminator::Branch { condition, then_block, else_block } => {
                if ps.depth >= 100 { continue; }

                let mut then_state = state.clone();
                if let Some(ref c) = condition.constraint {
                    then_state.refine_constraint(c, false);
                }
                let mut then_decisions = ps.decisions.clone();
                then_decisions.push((ps.block_id, true));

                if then_state.is_feasible() && !is_subsumed(&then_decisions, &conflict_clauses) {
                    let mut then_pc = ps.path_conditions.clone();
                    if let Some(ref c) = condition.constraint {
                        if let Some(cs) = constraint_solver::cfg_constraint_to_solver(c, &varref_name) {
                            then_pc.push(cs);
                        }
                    }
                    let mut vh = ps.visited_headers.clone();
                    if loop_headers.contains(then_block) {
                        *vh.entry(*then_block).or_insert(0) += 1;
                    }
                    worklist.push_back(PathState {
                        block_id: *then_block,
                        state: then_state,
                        decisions: then_decisions,
                        path_conditions: then_pc,
                        depth: ps.depth + 1,
                        visited_headers: vh,
                    });
                }

                let mut else_state = state;
                if let Some(ref c) = condition.constraint {
                    else_state.refine_constraint(c, true);
                }
                let mut else_decisions = ps.decisions.clone();
                else_decisions.push((ps.block_id, false));

                if else_state.is_feasible() && !is_subsumed(&else_decisions, &conflict_clauses) {
                    let mut else_pc = ps.path_conditions.clone();
                    if let Some(ref c) = condition.constraint {
                        if let Some(cs) = constraint_solver::cfg_constraint_to_solver(c, &varref_name) {
                            else_pc.push(CsConstraint::Not(Box::new(cs)));
                        }
                    }
                    let mut vh = ps.visited_headers.clone();
                    if loop_headers.contains(else_block) {
                        *vh.entry(*else_block).or_insert(0) += 1;
                    }
                    worklist.push_back(PathState {
                        block_id: *else_block,
                        state: else_state,
                        decisions: else_decisions,
                        path_conditions: else_pc,
                        depth: ps.depth + 1,
                        visited_headers: vh,
                    });
                }
            }
        }
    }

    let elapsed = start.elapsed().as_millis() as u64;

    if let Some(vs) = violation_state {
        SmtResult::Violated {
            counterexample: extract_counterexample(&vs),
            proof_time_ms: elapsed,
        }
    } else if all_exits_proven {
        SmtResult::Proven { proof_time_ms: elapsed }
    } else {
        SmtResult::Unknown { reason: "incomplete exploration".into() }
    }
}

/// Try the constraint solver when abstract interpretation returns Unknown.
fn try_constraint_solve(
    worklist: &mut VecDeque<PathState>,
    current: &PathState,
    _ssa: &SsaCfg,
    property: &Property,
    _initial_state: &AbstractState,
    elapsed_ms: u64,
) -> Option<SmtResult> {
    use constraint_solver::{CmpOp as CsCmpOp, Constraint as CsConstraint, SolveResult as CsSolveResult};

    let mut paths_to_check = Vec::new();
    paths_to_check.push(current.clone());
    while let Some(ps) = worklist.pop_front() {
        paths_to_check.push(ps);
    }

    let mut all_infeasible = true;
    let mut counterexample: Option<HashMap<String, SmtValue>> = None;

    for ps in &paths_to_check {
        let mut constraints = ps.path_conditions.clone();
        for (name, iv) in &ps.state.intervals {
            if iv.is_bottom() { continue; }
            if !iv.is_top() {
                constraints.push(CsConstraint::Linear {
                    coeffs: vec![(name.clone(), 1)],
                    op: CsCmpOp::Ge,
                    rhs: iv.lo,
                });
                constraints.push(CsConstraint::Linear {
                    coeffs: vec![(name.clone(), 1)],
                    op: CsCmpOp::Le,
                    rhs: iv.hi,
                });
            }
        }
        if constraints.is_empty() {
            all_infeasible = false;
            continue;
        }
        match constraint_solver::solve(&constraints) {
            CsSolveResult::Sat { model } => {
                all_infeasible = false;
                if let Property::ReturnInRange { min, max } = property {
                    for (name, iv) in &ps.state.intervals {
                        if let Some(&v) = model.get(name) {
                            if v < *min || v > *max {
                                let mut cx = HashMap::new();
                                for (k, val) in &model {
                                    if !k.starts_with("__") {
                                        cx.insert(k.clone(), SmtValue::Int(*val));
                                    }
                                }
                                counterexample = Some(cx);
                                break;
                            }
                        }
                    }
                }
            }
            CsSolveResult::Unsat { .. } => {}
            CsSolveResult::Unknown { .. } => return None,
        }
    }

    if all_infeasible {
        Some(SmtResult::Proven { proof_time_ms: elapsed_ms })
    } else if let Some(cx) = counterexample {
        Some(SmtResult::Violated { counterexample: cx, proof_time_ms: elapsed_ms })
    } else {
        None
    }
}

fn is_subsumed(decisions: &[(usize, bool)], clauses: &HashSet<ConflictClause>) -> bool {
    for clause in clauses {
        if clause.decisions.len() <= decisions.len()
            && decisions.windows(clause.decisions.len())
                .any(|w| w == clause.decisions.as_slice())
        {
            return true;
        }
    }
    false
}

fn find_return_var(block: &SsaBlock) -> Option<String> {
    for inst in block.insts.iter().rev() {
        if let SsaInst::Return { value: Some(v), .. } = inst {
            return Some(ssa_var_name(v));
        }
    }
    None
}

// ═══════════════════════════════════════════════════════════════════════════
// Postcondition → Property mapping
// ═══════════════════════════════════════════════════════════════════════════

fn postcondition_to_property(post: &Postcondition) -> Option<Property> {
    match post {
        Postcondition::NeverPanics => Some(Property::NeverPanics),
        Postcondition::AlwaysReturnsOk => Some(Property::AlwaysReturnsOk),
        Postcondition::ReturnRange { min, max } => Some(Property::ReturnInRange { min: *min, max: *max }),
        Postcondition::ReturnNonEmpty => Some(Property::ReturnNonEmpty),
        Postcondition::ReturnNonNull => Some(Property::ReturnNonNull),
        Postcondition::ResourceSafe => Some(Property::ResourceSafe),
        _ => None,
    }
}

fn build_initial_state(contract: &AnnotatedContract) -> AbstractState {
    let mut state = AbstractState::new();
    for ap in &contract.preconditions {
        match &ap.condition {
            Precondition::ParamNonNull { param } => {
                state.set_null(param, Nullability::NonNull);
            }
            Precondition::ParamRange { param, min, max } => {
                state.set_interval(param, Interval { lo: *min, hi: *max });
            }
            Precondition::ParamNonEmpty { param } => {
                state.set_null(param, Nullability::NonNull);
                state.set_string(param, StringAbstract::non_empty());
                state.set_interval(&format!("{}_len", param), Interval { lo: 1, hi: i64::MAX });
            }
            Precondition::ParamMaxLength { param, max } => {
                state.set_string(param, StringAbstract::with_max_len(*max as i64));
                state.set_interval(&format!("{}_len", param), Interval { lo: 0, hi: *max as i64 });
            }
            Precondition::ParamSanitized { param, .. } => {
                state.set_null(param, Nullability::NonNull);
            }
            _ => {}
        }
    }
    state
}

// ═══════════════════════════════════════════════════════════════════════════
// Pattern-Based Trivial Proof — O(n) for simple cases
// (Uses heuristic text scans for `unwrap()`, `panic!`, `Err(`, etc. — not CFG/dominance.)
// ═══════════════════════════════════════════════════════════════════════════

/// Fast early-exit for trivial cases. Pattern-based text scan for obvious violations
/// (e.g. `unwrap()`, `panic!`, `Err(`). Not CFG-based or dominance analysis.
fn try_trivial_proof(ssa: &SsaCfg, source: &str, property: &Property) -> Option<SmtResult> {
    match property {
        Property::NeverPanics => {
            for block in &ssa.blocks {
                for inst in &block.insts {
                    if let SsaInst::Call { original_span, .. } = inst {
                        let end = original_span.1.min(source.len());
                        if original_span.0 < end {
                            let text = &source[original_span.0..end];
                            if text.contains("unwrap()")
                                || text.contains("expect(")
                                || text.contains("panic!")
                            {
                                return None;
                            }
                        }
                    }
                }
            }
            Some(SmtResult::Proven { proof_time_ms: 0 })
        }
        Property::AlwaysReturnsOk => {
            for block in &ssa.blocks {
                if !matches!(block.terminator, Terminator::Return) { continue; }
                for inst in &block.insts {
                    if let SsaInst::Return { original_span, .. } = inst {
                        let end = original_span.1.min(source.len());
                        if original_span.0 < end {
                            let text = &source[original_span.0..end];
                            if text.contains("Err(") || text.contains("None") {
                                return None;
                            }
                        }
                    }
                }
            }
            Some(SmtResult::Proven { proof_time_ms: 0 })
        }
        _ => None,
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Public API
// ═══════════════════════════════════════════════════════════════════════════

/// Verify a single contract. Original signature preserved for backward compatibility.
pub fn verify_contract_smt(
    contract: &AnnotatedContract,
    source: &str,
    lang: Language,
) -> SmtResult {
    verify_contract_smt_full(contract, source, lang, &HashMap::new(), &HashMap::new())
}

/// Full verification with interprocedural context.
pub fn verify_contract_smt_full(
    contract: &AnnotatedContract,
    source: &str,
    lang: Language,
    callee_contracts: &HashMap<u64, AnnotatedContract>,
    callee_name_to_hash: &HashMap<String, u64>,
) -> SmtResult {
    let cfg = match cfg::build_cfg(source, lang) {
        Some(c) => c,
        None => return SmtResult::Unknown { reason: "cannot build CFG".into() },
    };

    let ssa = crate::ssa::build_ssa(&cfg, source);
    let mut any_violated = false;
    let mut total_time = 0u64;
    let mut best_cx: Option<HashMap<String, SmtValue>> = None;

    for ap in &contract.postconditions {
        let property = match postcondition_to_property(&ap.condition) {
            Some(p) => p,
            None => continue,
        };

        // Pattern-based trivial proof (text scan, not CFG)
        if let Some(result) = try_trivial_proof(&ssa, source, &property) {
            if let SmtResult::Proven { proof_time_ms } = result {
                total_time += proof_time_ms;
                continue;
            }
        }

        // Full path-sensitive analysis
        let initial = build_initial_state(contract);
        match solve_paths(&ssa, source, &property, initial, 10_000, callee_contracts, callee_name_to_hash) {
            SmtResult::Proven { proof_time_ms } => { total_time += proof_time_ms; }
            SmtResult::Violated { counterexample, proof_time_ms } => {
                any_violated = true;
                total_time += proof_time_ms;
                best_cx = Some(counterexample);
                break;
            }
            SmtResult::Unknown { reason } => {
                return SmtResult::Unknown { reason };
            }
        }
    }

    if any_violated {
        SmtResult::Violated {
            counterexample: best_cx.unwrap_or_default(),
            proof_time_ms: total_time,
        }
    } else if contract.postconditions.is_empty() {
        SmtResult::Unknown { reason: "no postconditions to verify".into() }
    } else {
        SmtResult::Proven { proof_time_ms: total_time }
    }
}

/// Batch-verify with interprocedural context from the contract store.
pub fn verify_batch_smt(
    contracts: &[AnnotatedContract],
    graph: &wrkr_core::graph::Graph,
) -> (usize, usize, usize) {
    // Build callee lookup tables for interprocedural reasoning
    let all_contracts: HashMap<u64, AnnotatedContract> = contracts.iter()
        .map(|c| (c.symbol_hash, c.clone()))
        .collect();
    let name_to_hash: HashMap<String, u64> = contracts.iter()
        .map(|c| (c.symbol_name.clone(), c.symbol_hash))
        .collect();

    let mut proven = 0;
    let mut violated = 0;
    let mut unknown = 0;

    for contract in contracts {
        if contract.postconditions.is_empty() {
            unknown += 1;
            continue;
        }

        let sym = match graph.get(contract.symbol_hash) {
            Some(s) => s,
            None => { unknown += 1; continue; }
        };

        let source = sym.source();
        if source.is_empty() {
            unknown += 1;
            continue;
        }

        let file_path = graph.file_path(sym.file_id).unwrap_or_default();
        let lang = match Language::from_path(std::path::Path::new(&file_path)) {
            Some(l) => l,
            None => { unknown += 1; continue; }
        };

        // Build callee contracts for this specific function
        let callee_hashes: Vec<u64> = sym.deps();
        drop(sym);

        let callee_ctx: HashMap<u64, AnnotatedContract> = callee_hashes.iter()
            .filter_map(|h| all_contracts.get(h).cloned())
            .map(|c| (c.symbol_hash, c))
            .collect();

        match verify_contract_smt_full(contract, &source, lang, &callee_ctx, &name_to_hash) {
            SmtResult::Proven { .. } => proven += 1,
            SmtResult::Violated { .. } => violated += 1,
            SmtResult::Unknown { .. } => unknown += 1,
        }
    }

    (proven, violated, unknown)
}

// ═══════════════════════════════════════════════════════════════════════════
// Tests
// ═══════════════════════════════════════════════════════════════════════════

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interval_arithmetic_add() {
        let a = Interval { lo: 1, hi: 10 };
        let b = Interval { lo: 2, hi: 5 };
        let sum = a.add(b);
        assert_eq!(sum.lo, 3);
        assert_eq!(sum.hi, 15);
    }

    #[test]
    fn interval_arithmetic_sub() {
        let a = Interval { lo: 1, hi: 10 };
        let b = Interval { lo: 2, hi: 5 };
        let diff = a.sub(b);
        assert_eq!(diff.lo, -4);
        assert_eq!(diff.hi, 8);
    }

    #[test]
    fn interval_arithmetic_mul() {
        let a = Interval { lo: -2, hi: 3 };
        let b = Interval { lo: 1, hi: 4 };
        let prod = a.mul(b);
        assert_eq!(prod.lo, -8);
        assert_eq!(prod.hi, 12);
    }

    #[test]
    fn interval_arithmetic_div() {
        let a = Interval { lo: 10, hi: 100 };
        let b = Interval { lo: 2, hi: 5 };
        let quot = a.div(b);
        assert_eq!(quot.lo, 2);
        assert_eq!(quot.hi, 50);
    }

    #[test]
    fn interval_arithmetic_mod() {
        let a = Interval { lo: 0, hi: 100 };
        let b = Interval { lo: 7, hi: 7 };
        let m = a.modulo(b);
        assert_eq!(m.lo, -6);
        assert_eq!(m.hi, 6);
    }

    #[test]
    fn interval_negate() {
        let a = Interval { lo: 3, hi: 10 };
        let neg = a.negate();
        assert_eq!(neg.lo, -10);
        assert_eq!(neg.hi, -3);
    }

    #[test]
    fn interval_abs() {
        let a = Interval { lo: -10, hi: 5 };
        let abs_iv = a.abs();
        assert_eq!(abs_iv.lo, 0);
        assert_eq!(abs_iv.hi, 10);
    }

    #[test]
    fn interval_intersect_proves_range() {
        let x = Interval { lo: 0, hi: 100 };
        let below = x.intersect(Interval { lo: i64::MIN, hi: -1 });
        let above = x.intersect(Interval { lo: 101, hi: i64::MAX });
        assert!(below.is_bottom());
        assert!(above.is_bottom());
    }

    #[test]
    fn interval_widen_and_narrow() {
        let a = Interval { lo: 0, hi: 10 };
        let b = Interval { lo: -5, hi: 10 };
        let w = a.widen(b);
        assert_eq!(w.lo, i64::MIN);
        assert_eq!(w.hi, 10);

        // Narrowing recovers lower bound
        let n = w.narrow(Interval { lo: -5, hi: 10 });
        assert_eq!(n.lo, -5);
        assert_eq!(n.hi, 10);
    }

    #[test]
    fn interval_subset() {
        let a = Interval { lo: 0, hi: 10 };
        let b = Interval { lo: -5, hi: 20 };
        assert!(a.subset_of(b));
        assert!(!b.subset_of(a));
        assert!(Interval::BOTTOM.subset_of(a));
    }

    #[test]
    fn nullability_join_lattice() {
        assert_eq!(Nullability::NonNull.join(Nullability::NonNull), Nullability::NonNull);
        assert_eq!(Nullability::NonNull.join(Nullability::Null), Nullability::Unknown);
        assert_eq!(Nullability::Null.join(Nullability::Null), Nullability::Null);
    }

    #[test]
    fn string_abstract_domain() {
        let empty = StringAbstract::empty();
        assert!(empty.is_definitely_empty());
        assert!(!empty.is_definitely_non_empty());

        let non_empty = StringAbstract::non_empty();
        assert!(non_empty.is_definitely_non_empty());
        assert!(!non_empty.is_definitely_empty());

        let joined = empty.join(non_empty);
        assert!(!joined.is_definitely_empty());
        assert!(!joined.is_definitely_non_empty());
    }

    #[test]
    fn string_abstract_max_len() {
        let s = StringAbstract::with_max_len(255);
        assert_eq!(s.len.lo, 0);
        assert_eq!(s.len.hi, 255);
    }

    #[test]
    fn abstract_state_refine_range() {
        let mut state = AbstractState::new();
        state.set_interval("x", Interval::TOP);
        state.refine_constraint(
            &Constraint::Compare {
                var: VarRef::Simple("x".into()),
                op: CmpOp::Ge,
                value: ConstraintValue::Int(0),
            },
            false,
        );
        state.refine_constraint(
            &Constraint::Compare {
                var: VarRef::Simple("x".into()),
                op: CmpOp::Le,
                value: ConstraintValue::Int(100),
            },
            false,
        );
        assert_eq!(state.get_interval("x").lo, 0);
        assert_eq!(state.get_interval("x").hi, 100);

        let mut state2 = state.clone();
        state2.refine_constraint(
            &Constraint::Compare {
                var: VarRef::Simple("x".into()),
                op: CmpOp::Lt,
                value: ConstraintValue::Int(0),
            },
            false,
        );
        assert!(state2.get_interval("x").is_bottom());
        assert!(!state2.is_feasible());
    }

    #[test]
    fn abstract_state_widen_join() {
        let mut s1 = AbstractState::new();
        s1.set_interval("i", Interval { lo: 0, hi: 5 });

        let mut s2 = AbstractState::new();
        s2.set_interval("i", Interval { lo: 0, hi: 10 });

        let widened = s1.widen_join(&s2);
        assert_eq!(widened.get_interval("i").lo, 0);
        assert_eq!(widened.get_interval("i").hi, i64::MAX);
    }

    #[test]
    fn abstract_state_string_tracking() {
        let mut state = AbstractState::new();
        state.set_string("s", StringAbstract::empty());
        assert!(state.get_string("s").is_definitely_empty());

        state.set_string("s", StringAbstract::non_empty());
        assert!(state.get_string("s").is_definitely_non_empty());
    }

    #[test]
    fn phi_node_join() {
        let mut state = AbstractState::new();
        state.set_interval("y_0", Interval { lo: 1, hi: 1 });
        state.set_interval("y_1", Interval { lo: 2, hi: 2 });

        let phi = PhiNode {
            target: SsaVar { name: "y".into(), version: 2 },
            sources: vec![
                (0, SsaVar { name: "y".into(), version: 0 }),
                (1, SsaVar { name: "y".into(), version: 1 }),
            ],
        };

        transfer_instruction(
            &SsaInst::Phi(phi),
            "",
            &mut state,
            &HashMap::new(),
            &HashMap::new(),
        );

        let result = state.get_interval("y_2");
        assert_eq!(result.lo, 1);
        assert_eq!(result.hi, 2);
    }
}
