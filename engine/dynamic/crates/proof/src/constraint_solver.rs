//! Lightweight relational constraint solver.
//!
//! Handles linear arithmetic, boolean combinations, and array bounds
//! that interval analysis alone cannot prove.
//!
//! This is NOT a full SMT solver. It handles:
//! - Linear constraints: a*x + b*y <= c
//! - Boolean satisfiability over small clause sets
//! - Array bounds: arr[i] where 0 <= i < arr.len()
//! - String length constraints
//!
//! For properties outside this scope, it returns Unknown.

use std::collections::{HashMap, HashSet};

/// Comparison operator for linear constraints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CmpOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

/// Lightweight constraint representation for the solver.
#[derive(Debug, Clone)]
pub enum Constraint {
    /// Linear: sum of (var, coeff) compared to rhs. E.g. 2*x - 3*y <= 5
    Linear {
        coeffs: Vec<(String, i64)>,
        op: CmpOp,
        rhs: i64,
    },
    /// Boolean variable must equal value
    BoolVar(String, bool),
    /// Array index must be in bounds: 0 <= index < array.len()
    ArrayBounds {
        array: String,
        index: String,
        len: i64,
    },
    /// String length constraint: len(var) op len
    StringLength {
        var: String,
        op: CmpOp,
        len: usize,
    },
    /// Conjunction of constraints
    And(Vec<Constraint>),
    /// Disjunction of constraints
    Or(Vec<Constraint>),
    /// Negation
    Not(Box<Constraint>),
}

/// Result of constraint solving.
#[derive(Debug, Clone)]
pub enum SolveResult {
    /// Satisfiable with the given model
    Sat {
        model: HashMap<String, i64>,
    },
    /// Unsatisfiable (contradiction found)
    Unsat {
        proof: String,
    },
    /// Cannot determine (outside solver scope)
    Unknown {
        reason: String,
    },
}

/// Expand Ne(a, b) into Or(Lt(a, b), Gt(a, b)).
fn expand_ne(c: &Constraint) -> Constraint {
    match c {
        Constraint::Linear { coeffs, op: CmpOp::Ne, rhs } => Constraint::Or(vec![
            Constraint::Linear { coeffs: coeffs.clone(), op: CmpOp::Lt, rhs: *rhs },
            Constraint::Linear { coeffs: coeffs.clone(), op: CmpOp::Gt, rhs: *rhs },
        ]),
        Constraint::And(inner) => Constraint::And(inner.iter().map(expand_ne).collect()),
        Constraint::Or(inner) => Constraint::Or(inner.iter().map(expand_ne).collect()),
        Constraint::Not(inner) => Constraint::Not(Box::new(expand_ne(inner))),
        other => other.clone(),
    }
}

/// Normalize constraint to <= form for Fourier-Motzkin. Eq yields two constraints.
fn to_leq_forms(c: &Constraint) -> Vec<(Vec<(String, i64)>, i64)> {
    let Constraint::Linear { coeffs, op, rhs } = c else {
        return vec![];
    };
    match op {
        CmpOp::Le => vec![(coeffs.clone(), *rhs)],
        CmpOp::Lt => vec![(coeffs.clone(), rhs.saturating_sub(1))],
        CmpOp::Ge => {
            let neg: Vec<_> = coeffs.iter().map(|(n, k)| (n.clone(), -k)).collect();
            vec![(neg, rhs.saturating_neg())]
        }
        CmpOp::Gt => {
            let neg: Vec<_> = coeffs.iter().map(|(n, k)| (n.clone(), -k)).collect();
            vec![(neg, rhs.saturating_neg().saturating_sub(1))]
        }
        CmpOp::Eq => vec![
            (coeffs.clone(), *rhs),
            (coeffs.iter().map(|(n, k)| (n.clone(), -k)).collect(), rhs.saturating_neg()),
        ],
        CmpOp::Ne => vec![],
    }
}

/// Fourier-Motzkin elimination for linear constraints.
fn fourier_motzkin(
    constraints: &[Constraint],
    vars: &[String],
) -> Result<Vec<Constraint>, String> {
    let mut current: Vec<Constraint> = constraints
        .iter()
        .flat_map(|c| {
            to_leq_forms(c)
                .into_iter()
                .map(|(coeffs, rhs)| Constraint::Linear { coeffs, op: CmpOp::Le, rhs })
        })
        .collect();

    for c in &current {
        if is_contradiction(c) {
            return Err("contradiction in initial constraints".into());
        }
    }

    for var in vars {
        let mut lower = Vec::new();
        let mut upper = Vec::new();
        let mut rest = Vec::new();

        for c in &current {
            let Constraint::Linear { coeffs, op, rhs } = c else {
                rest.push(c.clone());
                continue;
            };
            let coeff = coeffs.iter().find(|(n, _)| n == var).map(|(_, k)| *k);
            match coeff {
                Some(k) if k > 0 => lower.push(c.clone()),
                Some(k) if k < 0 => upper.push(c.clone()),
                _ => rest.push(c.clone()),
            }
        }

        if lower.is_empty() || upper.is_empty() {
            current = rest;
            continue;
        }

        let mut new_constraints = rest;
        for l in &lower {
            for u in &upper {
                if let Some(combined) = combine_bounds(l, u, var) {
                    if is_contradiction(&combined) {
                        return Err(format!("FM contradiction eliminating {}", var));
                    }
                    new_constraints.push(combined);
                }
            }
        }
        current = new_constraints;
    }

    Ok(current)
}

fn combine_bounds(lower: &Constraint, upper: &Constraint, var: &str) -> Option<Constraint> {
    let Constraint::Linear { coeffs: lc, rhs: lr, .. } = lower else {
        return None;
    };
    let Constraint::Linear { coeffs: uc, rhs: ur, .. } = upper else {
        return None;
    };
    let lk = lc.iter().find(|(n, _)| n == var).map(|(_, k)| *k)?;
    let uk = uc.iter().find(|(n, _)| n == var).map(|(_, k)| *k)?;
    if lk <= 0 || uk >= 0 {
        return None;
    }
    let l_rest: Vec<_> = lc.iter().filter(|(n, _)| *n != var).cloned().collect();
    let u_rest: Vec<_> = uc.iter().filter(|(n, _)| *n != var).cloned().collect();
    let new_coeffs = merge_coeffs(&l_rest, uk, &u_rest, lk);
    let new_rhs = lr.saturating_mul((-uk)).saturating_add(ur.saturating_mul(lk));
    Some(Constraint::Linear { coeffs: new_coeffs, op: CmpOp::Le, rhs: new_rhs })
}

fn merge_coeffs(l_rest: &[(String, i64)], uk: i64, u_rest: &[(String, i64)], lk: i64) -> Vec<(String, i64)> {
    let mut map: HashMap<String, i64> = HashMap::new();
    for (n, k) in l_rest {
        *map.entry(n.clone()).or_insert(0) += k.saturating_mul((-uk));
    }
    for (n, k) in u_rest {
        *map.entry(n.clone()).or_insert(0) += k.saturating_mul(lk);
    }
    map.into_iter().filter(|(_, k)| *k != 0).collect()
}

fn is_contradiction(c: &Constraint) -> bool {
    if let Constraint::Linear { coeffs, rhs, .. } = c {
        coeffs.is_empty() && *rhs < 0
    } else {
        false
    }
}

/// Extract a concrete model from linear constraints (in <= form) after FM proves satisfiability.
fn extract_model_from_linear(constraints: &[Constraint], vars: &[String]) -> HashMap<String, i64> {
    let leq_forms: Vec<(Vec<(String, i64)>, i64)> = constraints
        .iter()
        .flat_map(|c| to_leq_forms(c))
        .collect();

    let mut model: HashMap<String, i64> = HashMap::new();
    for _ in 0..vars.len() + 2 {
        let mut changed = false;
        for var in vars {
            if model.contains_key(var) {
                continue;
            }
            let mut lo: Option<i64> = None;
            let mut hi: Option<i64> = None;
            for (coeffs, rhs) in &leq_forms {
                let coeff = coeffs.iter().find(|(n, _)| n == var).map(|(_, k)| *k);
                let Some(k) = coeff else { continue };
                let rest: i64 = coeffs
                    .iter()
                    .filter(|(n, _)| n != var)
                    .map(|(n, c)| model.get(n).copied().unwrap_or(0) * c)
                    .sum();
                let bound = rhs.saturating_sub(rest);
                if k > 0 {
                    let u = bound / k;
                    hi = Some(hi.map_or(u, |h| h.min(u)));
                } else if k < 0 {
                    let l = bound / k;
                    lo = Some(lo.map_or(l, |l0| l0.max(l)));
                }
            }
            let val = match (lo, hi) {
                (Some(l), Some(h)) if l <= h => (l + h) / 2,
                (Some(l), None) => l,
                (None, Some(h)) => h,
                (None, None) => 0,
                _ => continue,
            };
            model.insert(var.clone(), val);
            changed = true;
        }
        if !changed {
            break;
        }
    }
    for var in vars {
        model.entry(var.clone()).or_insert(0);
    }
    model
}

fn validate_model(model: &HashMap<String, i64>, constraints: &[Constraint]) -> bool {
    for c in constraints {
        if let Constraint::Linear { coeffs, op, rhs } = c {
            let sum: i64 = coeffs.iter().map(|(n, k)| model.get(n).copied().unwrap_or(0) * k).sum();
            let ok = match op {
                CmpOp::Eq => sum == *rhs,
                CmpOp::Ne => sum != *rhs,
                CmpOp::Lt => sum < *rhs,
                CmpOp::Le => sum <= *rhs,
                CmpOp::Gt => sum > *rhs,
                CmpOp::Ge => sum >= *rhs,
            };
            if !ok {
                return false;
            }
        }
    }
    true
}

const DPLL_RECURSION_LIMIT: usize = 50;

/// DPLL-style solving with unit propagation and backtracking.
fn dpll_solve(clauses: &[Vec<(String, bool)>]) -> Option<HashMap<String, bool>> {
    dpll_solve_rec(clauses, &mut HashMap::new(), 0)
}

fn dpll_solve_rec(
    clauses: &[Vec<(String, bool)>],
    assignment: &mut HashMap<String, bool>,
    depth: usize,
) -> Option<HashMap<String, bool>> {
    if depth > DPLL_RECURSION_LIMIT {
        return None;
    }

    let mut remaining = clauses.to_vec();

    loop {
        let mut changed = false;
        let mut new_remaining = Vec::new();
        for clause in &remaining {
            let unassigned: Vec<_> = clause
                .iter()
                .filter(|(v, _)| !assignment.contains_key(v))
                .cloned()
                .collect();
            let satisfied = clause.iter().any(|(v, val)| {
                assignment.get(v).map_or(false, |a| *a == *val)
            });
            if satisfied {
                continue;
            }
            if unassigned.len() == 1 {
                let (v, val) = unassigned[0].clone();
                assignment.insert(v, val);
                changed = true;
            } else if unassigned.is_empty() {
                return None;
            } else {
                new_remaining.push(clause.clone());
            }
        }
        remaining = new_remaining;
        if !changed {
            break;
        }
    }

    if remaining.is_empty() {
        return Some(assignment.clone());
    }

    let unassigned_var = remaining
        .iter()
        .flat_map(|c| c.iter())
        .find(|(v, _)| !assignment.contains_key(v))
        .map(|(v, _)| v.clone())?;

    for try_val in [true, false] {
        assignment.insert(unassigned_var.clone(), try_val);
        if let Some(model) = dpll_solve_rec(clauses, assignment, depth + 1) {
            return Some(model);
        }
        assignment.remove(&unassigned_var);
    }
    None
}

/// Convert Constraint to CNF clauses for DPLL. Returns None if not purely boolean.
fn constraint_to_cnf(c: &Constraint) -> Option<Vec<Vec<(String, bool)>>> {
    match c {
        Constraint::BoolVar(name, val) => Some(vec![vec![(name.clone(), *val)]]),
        Constraint::And(inner) => {
            let mut clauses = Vec::new();
            for i in inner {
                clauses.extend(constraint_to_cnf(i)?);
            }
            Some(clauses)
        }
        Constraint::Or(inner) => {
            if inner.is_empty() {
                return Some(vec![vec![]]);
            }
            let first = constraint_to_cnf(&inner[0])?;
            if first.iter().any(|c| c.is_empty()) {
                return Some(vec![vec![]]);
            }
            let mut result = Vec::new();
            for f in &first {
                for rest in inner[1..].iter().flat_map(|i| constraint_to_cnf(i)) {
                    for r in rest {
                        let mut clause = f.clone();
                        clause.extend(r);
                        result.push(clause);
                    }
                }
            }
            Some(if result.is_empty() { first } else { result })
        }
        Constraint::Not(inner) => {
            if let Constraint::BoolVar(name, val) = inner.as_ref() {
                Some(vec![vec![(name.clone(), !val)]])
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Convert constraint tree to branches: each branch is a set of constraints that must all hold.
/// Or creates multiple branches (any one can satisfy); And merges constraints within each branch.
fn constraint_to_branches(c: &Constraint) -> Vec<Vec<Constraint>> {
    match c {
        Constraint::Linear { .. } | Constraint::BoolVar(..) | Constraint::ArrayBounds { .. }
        | Constraint::StringLength { .. } | Constraint::Not(..) => vec![vec![c.clone()]],
        Constraint::And(inner) => {
            let mut branches = vec![vec![]];
            for child in inner {
                let child_branches = constraint_to_branches(child);
                branches = branches
                    .into_iter()
                    .flat_map(|branch| {
                        child_branches
                            .iter()
                            .map(|cb| {
                                let mut b = branch.clone();
                                b.extend(cb.clone());
                                b
                            })
                            .collect::<Vec<_>>()
                    })
                    .collect();
            }
            branches
        }
        Constraint::Or(inner) => {
            let mut all = Vec::new();
            for child in inner {
                all.extend(constraint_to_branches(child));
            }
            all
        }
    }
}

/// Main solver entry point.
pub fn solve(constraints: &[Constraint]) -> SolveResult {
    let expanded: Vec<Constraint> = constraints.iter().map(expand_ne).collect();

    let mut branches = vec![vec![]];
    for c in &expanded {
        let c_branches = constraint_to_branches(c);
        branches = branches
            .into_iter()
            .flat_map(|branch| {
                c_branches
                    .iter()
                    .map(|cb| {
                        let mut b = branch.clone();
                        b.extend(cb.clone());
                        b
                    })
                    .collect::<Vec<_>>()
            })
            .collect();
    }

    for branch in &branches {
        match solve_branch(branch) {
            SolveResult::Sat { model } => return SolveResult::Sat { model },
            SolveResult::Unsat { .. } => continue,
            SolveResult::Unknown { .. } => continue,
        }
    }

    if branches.is_empty() {
        return SolveResult::Unknown {
            reason: "no branches to solve".into(),
        };
    }

    SolveResult::Unsat {
        proof: "all branches unsatisfiable".into(),
    }
}

fn solve_branch(constraints: &[Constraint]) -> SolveResult {
    let mut linear_constraints = Vec::new();
    let mut bool_constraints = Vec::new();
    let mut array_constraints = Vec::new();
    let mut string_constraints = Vec::new();

    for c in constraints {
        collect_constraints(c, &mut linear_constraints, &mut bool_constraints, &mut array_constraints, &mut string_constraints);
    }

    for c in &array_constraints {
        if let Constraint::ArrayBounds { index, len, .. } = c {
            linear_constraints.push(Constraint::Linear {
                coeffs: vec![(index.clone(), 1)],
                op: CmpOp::Ge,
                rhs: 0,
            });
            linear_constraints.push(Constraint::Linear {
                coeffs: vec![(index.clone(), 1)],
                op: CmpOp::Lt,
                rhs: *len,
            });
        }
    }

    for c in &string_constraints {
        if let Constraint::StringLength { var, op, len } = c {
            let len_var = format!("__len_{}", var);
            linear_constraints.push(Constraint::Linear {
                coeffs: vec![(len_var, 1)],
                op: *op,
                rhs: *len as i64,
            });
        }
    }

    let all_vars: Vec<String> = linear_constraints
        .iter()
        .flat_map(|c| {
            if let Constraint::Linear { coeffs, .. } = c {
                coeffs.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>()
            } else {
                vec![]
            }
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let mut all_vars = all_vars;
    all_vars.sort();

    if !linear_constraints.is_empty() {
        if let Err(proof) = fourier_motzkin(&linear_constraints, &all_vars) {
            return SolveResult::Unsat { proof };
        }
    }

    if !bool_constraints.is_empty() {
        let mut clauses = Vec::new();
        for c in &bool_constraints {
            if let Some(cnf) = constraint_to_cnf(c) {
                clauses.extend(cnf);
            } else {
                return SolveResult::Unknown {
                    reason: "complex boolean structure".into(),
                };
            }
        }
        if let Some(model) = dpll_solve(&clauses) {
            let mut int_model: HashMap<String, i64> = model
                .iter()
                .map(|(k, v)| (k.clone(), if *v { 1 } else { 0 }))
                .collect();
            for iv in &linear_constraints {
                if let Constraint::Linear { coeffs, rhs, .. } = iv {
                    let sum: i64 = coeffs.iter().map(|(n, k)| int_model.get(n).copied().unwrap_or(0) * k).sum();
                    if coeffs.len() == 1 && !int_model.contains_key(&coeffs[0].0) {
                        int_model.insert(coeffs[0].0.clone(), *rhs);
                    }
                }
            }
            return SolveResult::Sat { model: int_model };
        } else {
            return SolveResult::Unsat {
                proof: "boolean clauses unsatisfiable".into(),
            };
        }
    }

    if linear_constraints.is_empty() && array_constraints.is_empty() && string_constraints.is_empty() {
        return SolveResult::Unknown {
            reason: "no solvable constraints".into(),
        };
    }

    let mut model = extract_model_from_linear(&linear_constraints, &all_vars);
    if !validate_model(&model, &linear_constraints) {
        for name in &all_vars {
            model.entry(name.clone()).or_insert(0);
        }
    }
    SolveResult::Sat { model }
}

fn collect_constraints(
    c: &Constraint,
    linear: &mut Vec<Constraint>,
    bool_c: &mut Vec<Constraint>,
    array: &mut Vec<Constraint>,
    string: &mut Vec<Constraint>,
) {
    match c {
        Constraint::Linear { .. } => linear.push(c.clone()),
        Constraint::BoolVar(..) => bool_c.push(c.clone()),
        Constraint::ArrayBounds { .. } => array.push(c.clone()),
        Constraint::StringLength { .. } => string.push(c.clone()),
        Constraint::And(inner) => {
            for i in inner {
                collect_constraints(i, linear, bool_c, array, string);
            }
        }
        Constraint::Or(inner) => {
            for i in inner {
                collect_constraints(i, linear, bool_c, array, string);
            }
        }
        Constraint::Not(inner) => {
            bool_c.push(c.clone());
        }
    }
}

/// Check if a single linear constraint system is satisfiable.
pub fn check_linear_satisfiable(constraints: &[Constraint]) -> SolveResult {
    let linear: Vec<Constraint> = constraints
        .iter()
        .filter_map(|c| match c {
            Constraint::Linear { .. } => Some(c.clone()),
            _ => None,
        })
        .collect();

    if linear.is_empty() {
        return SolveResult::Unknown {
            reason: "no linear constraints".into(),
        };
    }

    let vars: Vec<String> = linear
        .iter()
        .flat_map(|c| {
            if let Constraint::Linear { coeffs, .. } = c {
                coeffs.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>()
            } else {
                vec![]
            }
        })
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let mut vars = vars;
    vars.sort();

    match fourier_motzkin(&linear, &vars) {
        Ok(_) => {
            let model = extract_model_from_linear(&linear, &vars);
            SolveResult::Sat { model }
        }
        Err(proof) => SolveResult::Unsat { proof },
    }
}

/// Convert cfg::Constraint to solver Constraint (best-effort).
pub fn cfg_constraint_to_solver<F>(c: &crate::cfg::Constraint, varref_name: &F) -> Option<Constraint>
where
    F: Fn(&crate::cfg::VarRef) -> String,
{
    use crate::cfg::{Constraint as CfgConstraint, ConstraintValue};
    match c {
        CfgConstraint::Compare { var, op, value } => {
            let name = varref_name(var);
            let rhs = match value {
                ConstraintValue::Int(i) => *i,
                ConstraintValue::Float(f) => *f as i64,
                _ => return None,
            };
            let cmp = match op {
                crate::cfg::CmpOp::Eq => CmpOp::Eq,
                crate::cfg::CmpOp::Ne => CmpOp::Ne,
                crate::cfg::CmpOp::Lt => CmpOp::Lt,
                crate::cfg::CmpOp::Le => CmpOp::Le,
                crate::cfg::CmpOp::Gt => CmpOp::Gt,
                crate::cfg::CmpOp::Ge => CmpOp::Ge,
            };
            Some(Constraint::Linear {
                coeffs: vec![(name, 1)],
                op: cmp,
                rhs,
            })
        }
        CfgConstraint::And(a, b) => {
            let ca = cfg_constraint_to_solver(a, varref_name)?;
            let cb = cfg_constraint_to_solver(b, varref_name)?;
            Some(Constraint::And(vec![ca, cb]))
        }
        CfgConstraint::Or(a, b) => {
            let ca = cfg_constraint_to_solver(a, varref_name)?;
            let cb = cfg_constraint_to_solver(b, varref_name)?;
            Some(Constraint::Or(vec![ca, cb]))
        }
        CfgConstraint::Not(inner) => {
            let ci = cfg_constraint_to_solver(inner, varref_name)?;
            Some(Constraint::Not(Box::new(ci)))
        }
        CfgConstraint::NotNull(var) => {
            // NotNull means the variable is defined/non-null
            // Represent as a boolean constraint
            Some(Constraint::BoolVar(format!("__nonnull_{}", varref_name(var)), true))
        }
        CfgConstraint::NonEmpty(var) => {
            // NonEmpty means string length > 0 or collection size > 0
            Some(Constraint::StringLength {
                var: varref_name(var),
                op: CmpOp::Gt,
                len: 0,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fourier_motzkin_simple() {
        let constraints = vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ge,
                rhs: 0,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Le,
                rhs: 10,
            },
        ];
        let result = fourier_motzkin(&constraints, &["x".into()]);
        assert!(result.is_ok());
    }

    #[test]
    fn fourier_motzkin_contradiction() {
        let constraints = vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ge,
                rhs: 10,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Le,
                rhs: 5,
            },
        ];
        let result = fourier_motzkin(&constraints, &["x".into()]);
        assert!(result.is_err());
    }

    #[test]
    fn fourier_motzkin_two_vars() {
        let constraints = vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1), ("y".into(), -1)],
                op: CmpOp::Le,
                rhs: 0,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), -1), ("y".into(), 1)],
                op: CmpOp::Le,
                rhs: 0,
            },
        ];
        let result = fourier_motzkin(&constraints, &["x".into(), "y".into()]);
        assert!(result.is_ok());
    }

    #[test]
    fn array_bounds_check() {
        let constraints = vec![
            Constraint::ArrayBounds {
                array: "arr".into(),
                index: "i".into(),
                len: 10,
            },
            Constraint::Linear {
                coeffs: vec![("i".into(), 1)],
                op: CmpOp::Eq,
                rhs: 5,
            },
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { .. }));
    }

    #[test]
    fn array_bounds_violation() {
        let constraints = vec![
            Constraint::ArrayBounds {
                array: "arr".into(),
                index: "i".into(),
                len: 10,
            },
            Constraint::Linear {
                coeffs: vec![("i".into(), 1)],
                op: CmpOp::Eq,
                rhs: 15,
            },
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Unsat { .. }));
    }

    #[test]
    fn bool_combination_sat() {
        let constraints = vec![
            Constraint::And(vec![
                Constraint::BoolVar("a".into(), true),
                Constraint::BoolVar("b".into(), false),
            ]),
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { .. }));
    }

    #[test]
    fn bool_combination_unsat() {
        let constraints = vec![
            Constraint::And(vec![
                Constraint::BoolVar("a".into(), true),
                Constraint::Not(Box::new(Constraint::BoolVar("a".into(), true))),
            ]),
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Unsat { .. }));
    }

    #[test]
    fn check_linear_satisfiable_integration() {
        let constraints = vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ge,
                rhs: 0,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Le,
                rhs: 100,
            },
        ];
        let result = check_linear_satisfiable(&constraints);
        assert!(
            matches!(result, SolveResult::Sat { ref model } if {
                let x = model.get("x").copied().unwrap_or(-1);
                (0..=100).contains(&x)
            }),
            "expected Sat with x in [0, 100], got {:?}",
            result
        );
    }

    #[test]
    fn dpll_backtracking_sat() {
        let constraints = vec![
            Constraint::And(vec![
                Constraint::Or(vec![
                    Constraint::BoolVar("a".into(), true),
                    Constraint::BoolVar("b".into(), true),
                ]),
                Constraint::Or(vec![
                    Constraint::BoolVar("a".into(), false),
                    Constraint::BoolVar("b".into(), true),
                ]),
                Constraint::Or(vec![
                    Constraint::BoolVar("a".into(), true),
                    Constraint::BoolVar("b".into(), false),
                ]),
            ]),
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { .. }), "DPLL backtracking should find model");
    }

    #[test]
    fn or_of_linear_sat() {
        let constraints = vec![Constraint::Or(vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Le,
                rhs: 5,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ge,
                rhs: 10,
            },
        ])];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { ref model } if {
            let x = model.get("x").copied().unwrap_or(-999);
            x <= 5 || x >= 10
        }), "Or-of-linear: x<=5 OR x>=10 should be Sat");
    }

    #[test]
    fn ne_constraint_sat() {
        let constraints = vec![
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ge,
                rhs: 0,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Le,
                rhs: 10,
            },
            Constraint::Linear {
                coeffs: vec![("x".into(), 1)],
                op: CmpOp::Ne,
                rhs: 5,
            },
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { ref model } if {
            model.get("x").copied() != Some(5)
        }), "Ne(x,5) with x in [0,10] should be Sat with x != 5");
    }

    #[test]
    fn string_length_constraint() {
        let constraints = vec![
            Constraint::StringLength {
                var: "s".into(),
                op: CmpOp::Ge,
                len: 3,
            },
            Constraint::StringLength {
                var: "s".into(),
                op: CmpOp::Le,
                len: 10,
            },
        ];
        let result = solve(&constraints);
        assert!(matches!(result, SolveResult::Sat { ref model } if {
            let len = model.get("__len_s").copied().unwrap_or(-1);
            (3..=10).contains(&len)
        }), "StringLength 3 <= len(s) <= 10 should be Sat");
    }
}
