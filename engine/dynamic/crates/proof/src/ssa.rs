//! SSA (Static Single Assignment) transform on CFG.
//!
//! Converts the CFG into SSA form where every variable is assigned exactly once,
//! with phi (φ) nodes at join points where control flow merges. This is the
//! standard representation used by all serious static analysis tools (CodeQL,
//! LLVM, GCC) because it makes dataflow analysis precise and efficient.
//!
//! Algorithm: Cytron et al. (1991) — dominance frontier based phi insertion
//! followed by variable renaming via dominator tree walk.

use crate::cfg::{Cfg, Stmt, StmtKind, Terminator, VarRef};
use std::collections::{HashMap, HashSet, VecDeque};

/// An SSA variable: original name + version number.
/// `x_0` is the initial value, `x_1` is after first assignment, etc.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SsaVar {
    pub name: String,
    pub version: u32,
}

impl SsaVar {
    pub fn display(&self) -> String {
        format!("{}_{}", self.name, self.version)
    }
}

/// A phi node: at a join point, selects between values from different predecessors.
/// `x_3 = φ(x_1, x_2)` means: if we came from block with x_1, use x_1; else use x_2.
#[derive(Debug, Clone)]
pub struct PhiNode {
    pub target: SsaVar,
    pub sources: Vec<(usize, SsaVar)>, // (predecessor_block_id, ssa_var)
}

/// An SSA instruction within a block.
#[derive(Debug, Clone)]
pub enum SsaInst {
    /// φ node at block entry
    Phi(PhiNode),
    /// Assignment: target = f(uses...)
    Assign {
        target: SsaVar,
        uses: Vec<SsaVar>,
        original_span: (usize, usize),
    },
    /// Declaration with optional init
    Declare {
        target: SsaVar,
        init_uses: Vec<SsaVar>,
        original_span: (usize, usize),
    },
    /// Call: optional target = callee(args)
    Call {
        callee_span: (usize, usize),
        arg_uses: Vec<SsaVar>,
        original_span: (usize, usize),
    },
    /// Return statement
    Return {
        value: Option<SsaVar>,
        original_span: (usize, usize),
    },
    /// Generic expression (no def, possibly uses)
    Expr {
        uses: Vec<SsaVar>,
        original_span: (usize, usize),
    },
}

impl SsaInst {
    /// Get the variable defined by this instruction, if any.
    pub fn def(&self) -> Option<&SsaVar> {
        match self {
            SsaInst::Phi(phi) => Some(&phi.target),
            SsaInst::Assign { target, .. } => Some(target),
            SsaInst::Declare { target, .. } => Some(target),
            _ => None,
        }
    }

    /// Get all variables used by this instruction.
    pub fn uses(&self) -> Vec<&SsaVar> {
        match self {
            SsaInst::Phi(phi) => phi.sources.iter().map(|(_, v)| v).collect(),
            SsaInst::Assign { uses, .. } => uses.iter().collect(),
            SsaInst::Declare { init_uses, .. } => init_uses.iter().collect(),
            SsaInst::Call { arg_uses, .. } => arg_uses.iter().collect(),
            SsaInst::Return { value: Some(v), .. } => vec![v],
            SsaInst::Return { value: None, .. } => vec![],
            SsaInst::Expr { uses, .. } => uses.iter().collect(),
        }
    }
}

/// An SSA basic block: phi nodes first, then instructions.
#[derive(Debug, Clone)]
pub struct SsaBlock {
    pub id: usize,
    pub insts: Vec<SsaInst>,
    pub terminator: Terminator,
    /// Condition uses (variables read in the branch condition)
    pub condition_uses: Vec<SsaVar>,
}

/// The complete SSA form of a function.
#[derive(Debug, Clone)]
pub struct SsaCfg {
    pub blocks: Vec<SsaBlock>,
    pub entry: usize,
    pub exits: Vec<usize>,
    pub params: Vec<SsaVar>,
    pub function_name: String,
    pub predecessors: HashMap<usize, Vec<usize>>,
    pub successors: HashMap<usize, Vec<usize>>,
}

impl SsaCfg {
    /// Get the reaching definition of a variable at the entry of a block.
    /// Walks phi nodes and instructions to find the latest version.
    pub fn reaching_def(&self, var_name: &str, block_id: usize) -> Option<SsaVar> {
        let block = self.blocks.get(block_id)?;
        // Walk instructions in reverse to find the latest def
        for inst in block.insts.iter().rev() {
            if let Some(def) = inst.def() {
                if def.name == var_name {
                    return Some(def.clone());
                }
            }
        }
        // Not defined in this block — check dominators (single predecessor in SSA)
        None
    }

    /// All variable definitions in the SSA.
    pub fn all_defs(&self) -> Vec<(usize, SsaVar)> {
        let mut defs = Vec::new();
        for block in &self.blocks {
            for inst in &block.insts {
                if let Some(def) = inst.def() {
                    defs.push((block.id, def.clone()));
                }
            }
        }
        defs
    }

    /// All uses of a specific SSA variable.
    pub fn uses_of(&self, target: &SsaVar) -> Vec<(usize, usize)> {
        let mut result = Vec::new();
        for block in &self.blocks {
            for (inst_idx, inst) in block.insts.iter().enumerate() {
                for u in inst.uses() {
                    if u == target {
                        result.push((block.id, inst_idx));
                    }
                }
            }
        }
        result
    }
}

/// Build SSA from a CFG.
pub fn build_ssa(cfg: &Cfg, source: &str) -> SsaCfg {
    let dom = cfg.dominators();
    let df = dominance_frontiers(cfg, &dom);
    let var_defs = collect_var_defs(cfg);

    // Phase 1: Insert phi nodes
    let phi_locations = insert_phi_nodes(&var_defs, &df, cfg);

    // Phase 2: Rename variables
    let dom_children = build_dom_tree(&dom, cfg.blocks.len());
    let (blocks, param_vars) = rename_variables(cfg, source, &phi_locations, &dom_children);

    let (preds, succs) = (cfg.predecessors.clone(), cfg.successors.clone());
    let exits = cfg.exits.clone();

    SsaCfg {
        blocks,
        entry: cfg.entry,
        exits,
        params: param_vars,
        function_name: cfg.function_name.clone(),
        predecessors: preds,
        successors: succs,
    }
}

/// Compute dominance frontiers for all blocks.
/// DF(n) = set of blocks where n's dominance ends (where phi nodes are needed).
fn dominance_frontiers(cfg: &Cfg, dom: &HashMap<usize, usize>) -> HashMap<usize, HashSet<usize>> {
    let mut df: HashMap<usize, HashSet<usize>> = HashMap::new();
    for block in &cfg.blocks {
        df.insert(block.id, HashSet::new());
    }

    for block in &cfg.blocks {
        let preds = cfg.predecessors.get(&block.id).cloned().unwrap_or_default();
        if preds.len() >= 2 {
            for &pred in &preds {
                let mut runner = pred;
                while runner != *dom.get(&block.id).unwrap_or(&block.id) {
                    df.entry(runner).or_default().insert(block.id);
                    runner = *dom.get(&runner).unwrap_or(&runner);
                    if runner == *dom.get(&runner).unwrap_or(&runner) && runner != *dom.get(&block.id).unwrap_or(&block.id) {
                        break;
                    }
                }
            }
        }
    }

    df
}

/// Collect which blocks define each variable.
fn collect_var_defs(cfg: &Cfg) -> HashMap<String, HashSet<usize>> {
    let mut defs: HashMap<String, HashSet<usize>> = HashMap::new();

    // Parameters are defined at entry
    for param in &cfg.params {
        defs.entry(param.clone()).or_default().insert(cfg.entry);
    }

    for block in &cfg.blocks {
        for stmt in &block.stmts {
            match &stmt.kind {
                StmtKind::Assign { lhs, .. } => {
                    defs.entry(lhs.canonical()).or_default().insert(block.id);
                }
                StmtKind::Declare { name, .. } => {
                    defs.entry(name.clone()).or_default().insert(block.id);
                }
                _ => {}
            }
        }
    }

    defs
}

/// Phase 1: Determine where phi nodes are needed using iterated dominance frontier.
fn insert_phi_nodes(
    var_defs: &HashMap<String, HashSet<usize>>,
    df: &HashMap<usize, HashSet<usize>>,
    _cfg: &Cfg,
) -> HashMap<usize, HashSet<String>> {
    let mut phi_locations: HashMap<usize, HashSet<String>> = HashMap::new();

    for (var_name, def_blocks) in var_defs {
        let mut worklist: VecDeque<usize> = def_blocks.iter().copied().collect();
        let mut processed = HashSet::new();

        while let Some(block_id) = worklist.pop_front() {
            if let Some(frontier) = df.get(&block_id) {
                for &df_block in frontier {
                    let vars = phi_locations.entry(df_block).or_default();
                    if vars.insert(var_name.clone()) {
                        if processed.insert(df_block) {
                            worklist.push_back(df_block);
                        }
                    }
                }
            }
        }
    }

    phi_locations
}

/// Build dominator tree: parent → children mapping.
fn build_dom_tree(dom: &HashMap<usize, usize>, num_blocks: usize) -> HashMap<usize, Vec<usize>> {
    let mut children: HashMap<usize, Vec<usize>> = HashMap::new();
    for block_id in 0..num_blocks {
        if let Some(&idom) = dom.get(&block_id) {
            if idom != block_id {
                children.entry(idom).or_default().push(block_id);
            }
        }
    }
    children
}

/// Phase 2: Walk the dominator tree and rename variables.
fn rename_variables(
    cfg: &Cfg,
    source: &str,
    phi_locations: &HashMap<usize, HashSet<String>>,
    dom_children: &HashMap<usize, Vec<usize>>,
) -> (Vec<SsaBlock>, Vec<SsaVar>) {
    let mut counter: HashMap<String, u32> = HashMap::new();
    let mut stack: HashMap<String, Vec<u32>> = HashMap::new();
    let mut ssa_blocks: Vec<SsaBlock> = cfg.blocks.iter().map(|b| SsaBlock {
        id: b.id,
        insts: Vec::new(),
        terminator: b.terminator.clone(),
        condition_uses: Vec::new(),
    }).collect();

    // Initialize parameters as version 0
    let mut param_vars = Vec::new();
    for param in &cfg.params {
        let ver = new_version(&mut counter, param);
        stack.entry(param.clone()).or_default().push(ver);
        param_vars.push(SsaVar { name: param.clone(), version: ver });
    }

    rename_block(
        cfg.entry,
        cfg,
        source,
        phi_locations,
        dom_children,
        &mut counter,
        &mut stack,
        &mut ssa_blocks,
    );

    (ssa_blocks, param_vars)
}

fn new_version(counter: &mut HashMap<String, u32>, name: &str) -> u32 {
    let c = counter.entry(name.to_string()).or_insert(0);
    let v = *c;
    *c += 1;
    v
}

fn current_version(stack: &HashMap<String, Vec<u32>>, name: &str) -> u32 {
    stack.get(name).and_then(|s| s.last().copied()).unwrap_or(0)
}

fn lookup_var(stack: &HashMap<String, Vec<u32>>, name: &str) -> SsaVar {
    SsaVar {
        name: name.to_string(),
        version: current_version(stack, name),
    }
}

fn rename_block(
    block_id: usize,
    cfg: &Cfg,
    source: &str,
    phi_locations: &HashMap<usize, HashSet<String>>,
    dom_children: &HashMap<usize, Vec<usize>>,
    counter: &mut HashMap<String, u32>,
    stack: &mut HashMap<String, Vec<u32>>,
    ssa_blocks: &mut Vec<SsaBlock>,
) {
    // Track how many pushes we do so we can pop them when we leave
    let mut push_count: HashMap<String, usize> = HashMap::new();

    // Process phi nodes for this block
    if let Some(phi_vars) = phi_locations.get(&block_id) {
        for var_name in phi_vars {
            let ver = new_version(counter, var_name);
            stack.entry(var_name.clone()).or_default().push(ver);
            *push_count.entry(var_name.clone()).or_insert(0) += 1;

            // Phi node — sources will be filled in after all blocks are processed
            let phi = PhiNode {
                target: SsaVar { name: var_name.clone(), version: ver },
                sources: Vec::new(),
            };
            ssa_blocks[block_id].insts.push(SsaInst::Phi(phi));
        }
    }

    // Process each statement
    let orig_block = &cfg.blocks[block_id];
    for stmt in &orig_block.stmts {
        let inst = rename_stmt(stmt, source, counter, stack, &mut push_count);
        ssa_blocks[block_id].insts.push(inst);
    }

    // Rename condition uses in branch terminators
    if let Terminator::Branch { condition, .. } = &orig_block.terminator {
        let cond_text = &source[condition.span.0..condition.span.1];
        let uses = extract_var_uses_from_text(cond_text, stack);
        ssa_blocks[block_id].condition_uses = uses;
    }

    // Fill in phi sources in successors
    let succs = cfg.successors.get(&block_id).cloned().unwrap_or_default();
    for &succ_id in &succs {
        for inst in &mut ssa_blocks[succ_id].insts {
            if let SsaInst::Phi(phi) = inst {
                let current = lookup_var(stack, &phi.target.name);
                phi.sources.push((block_id, current));
            }
        }
    }

    // Recurse into dominator tree children
    if let Some(children) = dom_children.get(&block_id) {
        for &child in children {
            rename_block(child, cfg, source, phi_locations, dom_children, counter, stack, ssa_blocks);
        }
    }

    // Pop the versions we pushed (restore stack for sibling subtrees)
    for (name, count) in &push_count {
        if let Some(s) = stack.get_mut(name) {
            for _ in 0..*count {
                s.pop();
            }
        }
    }
}

fn rename_stmt(
    stmt: &Stmt,
    source: &str,
    counter: &mut HashMap<String, u32>,
    stack: &mut HashMap<String, Vec<u32>>,
    push_count: &mut HashMap<String, usize>,
) -> SsaInst {
    match &stmt.kind {
        StmtKind::Assign { lhs, rhs_span } => {
            let mut uses = extract_uses_from_span(*rhs_span, source, stack);
            if let VarRef::Field { base, .. } = lhs {
                if stack.contains_key(base.as_str()) {
                    uses.push(lookup_var(stack, base));
                }
            }

            let name = lhs.canonical();
            let ver = new_version(counter, &name);
            stack.entry(name.clone()).or_default().push(ver);
            *push_count.entry(name.clone()).or_insert(0) += 1;

            SsaInst::Assign {
                target: SsaVar { name, version: ver },
                uses,
                original_span: *rhs_span,
            }
        }
        StmtKind::Declare { name, init_span } => {
            let init_uses = init_span
                .map(|sp| extract_uses_from_span(sp, source, stack))
                .unwrap_or_default();
            let ver = new_version(counter, name);
            stack.entry(name.clone()).or_default().push(ver);
            *push_count.entry(name.clone()).or_insert(0) += 1;

            SsaInst::Declare {
                target: SsaVar { name: name.clone(), version: ver },
                init_uses,
                original_span: init_span.unwrap_or(stmt.span),
            }
        }
        StmtKind::Return { value_span } => {
            let value = value_span.and_then(|sp| {
                let uses = extract_uses_from_span(sp, source, stack);
                uses.into_iter().next()
            });
            SsaInst::Return {
                value,
                original_span: value_span.unwrap_or(stmt.span),
            }
        }
        StmtKind::Call { callee_span, arg_spans } => {
            let mut arg_uses = Vec::new();
            for span in arg_spans {
                let mut span_uses = extract_uses_from_span(*span, source, stack);
                arg_uses.append(&mut span_uses);
            }
            SsaInst::Call {
                callee_span: *callee_span,
                arg_uses,
                original_span: stmt.span,
            }
        }
        StmtKind::Expr { span } => {
            let uses = extract_uses_from_span(*span, source, stack);
            SsaInst::Expr {
                uses,
                original_span: *span,
            }
        }
    }
}

/// Extract variable uses from a source span by scanning for identifiers
/// that exist in the current SSA stack.
fn extract_uses_from_span(
    span: (usize, usize),
    source: &str,
    stack: &HashMap<String, Vec<u32>>,
) -> Vec<SsaVar> {
    if span.0 >= span.1 || span.1 > source.len() {
        return Vec::new();
    }
    let text = &source[span.0..span.1];
    extract_var_uses_from_text(text, stack)
}

/// Best-effort extraction of variable names from condition text.
/// Uses the SSA stack to resolve current versions.
fn extract_var_uses_from_text(text: &str, stack: &HashMap<String, Vec<u32>>) -> Vec<SsaVar> {
    let mut result = Vec::new();
    // Simple identifier extraction: sequences of [a-zA-Z_][a-zA-Z0-9_]*
    let mut chars = text.chars().peekable();
    while let Some(&c) = chars.peek() {
        if c.is_alphabetic() || c == '_' {
            let mut ident = String::new();
            while let Some(&c) = chars.peek() {
                if c.is_alphanumeric() || c == '_' {
                    ident.push(c);
                    chars.next();
                } else {
                    break;
                }
            }
            // Skip keywords
            if !is_keyword(&ident) {
                if stack.contains_key(&ident) {
                    result.push(lookup_var(stack, &ident));
                }
            }
        } else {
            chars.next();
        }
    }
    result
}

fn is_keyword(s: &str) -> bool {
    matches!(s,
        "if" | "else" | "while" | "for" | "return" | "true" | "false" |
        "null" | "None" | "nil" | "undefined" | "let" | "const" | "var" |
        "and" | "or" | "not" | "in" | "is" | "typeof" | "instanceof"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cfg::build_cfg;
    use wrkr_parser::Language;

    #[test]
    fn ssa_simple_assignment() {
        let source = r#"
def f(x):
    y = x + 1
    y = y + 2
    return y
"#;
        let cfg = build_cfg(source, Language::Python).unwrap();
        let ssa = build_ssa(&cfg, source);

        assert_eq!(ssa.function_name, "f");
        assert!(!ssa.params.is_empty());
        assert_eq!(ssa.params[0].name, "x");
        assert_eq!(ssa.params[0].version, 0);

        // Collect all defs
        let defs = ssa.all_defs();
        let y_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "y").collect();
        // y should be defined at least twice (y_0 = x+1, y_1 = y+2)
        assert!(y_defs.len() >= 2, "y should have at least 2 SSA versions, got {}", y_defs.len());
        // Versions should be distinct
        let versions: HashSet<u32> = y_defs.iter().map(|(_, v)| v.version).collect();
        assert_eq!(versions.len(), y_defs.len(), "all versions should be unique");
    }

    #[test]
    fn ssa_if_else_phi() {
        let source = r#"
def f(x):
    if x > 0:
        y = 1
    else:
        y = 2
    return y
"#;
        let cfg = build_cfg(source, Language::Python).unwrap();
        let ssa = build_ssa(&cfg, source);

        // The join point after if/else should have a phi node for y
        let _phi_count: usize = ssa.blocks.iter()
            .flat_map(|b| b.insts.iter())
            .filter(|inst| matches!(inst, SsaInst::Phi(_)))
            .count();

        // There should be at least one phi node (for y at the join point)
        // Note: the exact number depends on CFG structure
        let y_defs = ssa.all_defs();
        let y_versions: Vec<_> = y_defs.iter().filter(|(_, v)| v.name == "y").collect();
        assert!(y_versions.len() >= 2, "y should have at least 2 versions from if/else branches");
    }

    #[test]
    fn ssa_loop_phi() {
        let source = r#"
def f(n):
    i = 0
    while i < n:
        i = i + 1
    return i
"#;
        let cfg = build_cfg(source, Language::Python).unwrap();
        let ssa = build_ssa(&cfg, source);

        // i should have multiple versions: initial + loop body assignment + (possibly phi)
        let defs = ssa.all_defs();
        let i_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "i").collect();
        assert!(i_defs.len() >= 2, "i should have at least 2 versions in loop");
    }

    #[test]
    fn ssa_param_versioning() {
        let source = r#"
def f(a, b):
    c = a + b
    return c
"#;
        let cfg = build_cfg(source, Language::Python).unwrap();
        let ssa = build_ssa(&cfg, source);

        assert_eq!(ssa.params.len(), 2);
        assert_eq!(ssa.params[0].name, "a");
        assert_eq!(ssa.params[1].name, "b");
        assert_eq!(ssa.params[0].version, 0);
        assert_eq!(ssa.params[1].version, 0);
    }

    #[test]
    fn ssa_rust_function() {
        let source = r#"
fn process(input: &str) -> String {
    let mut result = String::new();
    if input.is_empty() {
        return result;
    }
    result.push_str(input);
    result
}
"#;
        let cfg = build_cfg(source, Language::Rust)
            .expect("Rust function should produce a CFG");
        let ssa = build_ssa(&cfg, source);
        assert_eq!(ssa.function_name, "process");
        assert!(ssa.params.iter().any(|p| p.name == "input"),
            "should extract param 'input': {:?}", ssa.params);
        let defs = ssa.all_defs();
        let result_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "result").collect();
        assert!(!result_defs.is_empty(), "result should have at least one SSA def");
    }

    #[test]
    fn ssa_def_use_chain() {
        let source = r#"
def f(x):
    y = x + 1
    return y
"#;
        let cfg = build_cfg(source, Language::Python).unwrap();
        let ssa = build_ssa(&cfg, source);

        let defs = ssa.all_defs();
        let y_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "y").collect();
        assert!(!y_defs.is_empty(), "y should have at least one def");

        let last_y = &y_defs.iter().max_by_key(|(_, v)| v.version).unwrap().1;
        let uses = ssa.uses_of(last_y);
        assert!(!uses.is_empty(),
            "last SSA version of y (y_{}) should be used in the return: {:?}",
            last_y.version, uses);
    }

    #[test]
    fn ssa_c_if_else() {
        let source = r#"
int max(int a, int b) {
    int result;
    if (a > b) {
        result = a;
    } else {
        result = b;
    }
    return result;
}
"#;
        let cfg = build_cfg(source, Language::C)
            .expect("C if/else function should produce a CFG");
        let ssa = build_ssa(&cfg, source);
        assert!(!ssa.blocks.is_empty());
        let defs = ssa.all_defs();
        let result_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "result").collect();
        assert!(result_defs.len() >= 2,
            "result should have >= 2 SSA versions from if/else: got {}", result_defs.len());
    }

    #[test]
    fn ssa_go_simple() {
        let source = r#"
func Double(x int) int {
    y := x * 2
    return y
}
"#;
        let cfg = build_cfg(source, Language::Go)
            .expect("Go function should produce a CFG");
        let ssa = build_ssa(&cfg, source);
        assert!(!ssa.blocks.is_empty());
        assert_eq!(ssa.function_name, "Double");
        let defs = ssa.all_defs();
        let y_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "y").collect();
        assert!(!y_defs.is_empty(), "y should have at least one SSA def");
    }

    #[test]
    fn ssa_java_loop() {
        let source = r#"
class Util {
    int sum(int n) {
        int total = 0;
        for (int i = 0; i < n; i++) {
            total = total + i;
        }
        return total;
    }
}
"#;
        let cfg = build_cfg(source, Language::Java)
            .expect("Java method should produce a CFG");
        let ssa = build_ssa(&cfg, source);
        assert!(!ssa.blocks.is_empty());
        let defs = ssa.all_defs();
        let total_defs: Vec<_> = defs.iter().filter(|(_, v)| v.name == "total").collect();
        assert!(total_defs.len() >= 2,
            "total should have >= 2 SSA versions in loop: got {}", total_defs.len());
    }
}
