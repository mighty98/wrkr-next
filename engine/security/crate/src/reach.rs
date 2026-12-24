//! Function-level reachability for vulnerable dependencies (JavaScript, TypeScript, Python).
//!
//! Two parts:
//! 1. A call graph of the scanned code: every named function is a node, the top level of each
//!    file is a root, and an edge goes from a function to every function whose name it mentions.
//!    Exported functions, decorated (framework-registered) functions, class members of reachable
//!    classes and functions named in strings are roots too. Over-approximate on purpose: a wrong
//!    edge only keeps an alert, it never hides one.
//! 2. Use sites of an advisory's vulnerable functions: imports and `require`s of the package are
//!    resolved to the module path they bind (aliases, destructuring, `const f = pkg.fn`, instances
//!    from `new pkg.C()` or a factory call), and every expression that resolves to a vulnerable
//!    path is a use, called or passed as a value.
//!
//! A vulnerable function is unreachable only when no use sits in reachable code and nothing about
//! the package's bindings escapes the analysis (computed member access, the module passed around
//! as a value, `getattr`, star imports): then the answer is "not determined" and the alert stays.

use crate::lang::Lang;
use crate::taint::{collect_functions, function_name, is_function_kind, Program, SourceFile};
use std::collections::{HashMap, HashSet, VecDeque};
use tree_sitter::Node;

fn txt<'a>(f: &'a SourceFile, n: Node) -> &'a str {
    n.utf8_text(f.text.as_bytes()).unwrap_or("")
}

fn kids<'t>(n: Node<'t>) -> Vec<Node<'t>> {
    let mut c = n.walk();
    n.named_children(&mut c).collect()
}

fn is_js(l: Lang) -> bool {
    matches!(l, Lang::JavaScript | Lang::TypeScript | Lang::Tsx)
}

// ---------------------------------------------------------------------------------------------
// Call graph

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Owner {
    File(usize),
    Func(usize),
}

pub struct Graph {
    /// function nodes: (file, start byte, end byte, name)
    funcs: Vec<(usize, usize, usize, String)>,
    by_span: HashMap<(usize, usize, usize), usize>,
    reachable: HashSet<Owner>,
}

/// A function that is a node of its own (named and declared), as opposed to an inline callback,
/// an object-literal method or an assigned function, which run with the code around them.
fn own_node(f: &SourceFile, n: Node) -> bool {
    match f.lang {
        Lang::Python => n.kind() == "function_definition",
        Lang::Java => false,
        _ => match n.kind() {
            "function_declaration" | "generator_function_declaration" => true,
            "method_definition" => n.parent().map(|p| p.kind() == "class_body").unwrap_or(false),
            "arrow_function" | "function_expression" | "function" => n.parent().map(|p| p.kind() == "variable_declarator").unwrap_or(false),
            _ => false,
        },
    }
}

fn enclosing_class<'t>(f: &SourceFile, n: Node<'t>) -> Option<Node<'t>> {
    let mut p = n.parent();
    while let Some(x) = p {
        if is_function_kind(f.lang, x.kind()) {
            return None;
        }
        if matches!(x.kind(), "class_declaration" | "class" | "class_definition" | "abstract_class_declaration") {
            return Some(x);
        }
        p = x.parent();
    }
    None
}

fn under_export(n: Node) -> bool {
    let mut p = n.parent();
    while let Some(x) = p {
        match x.kind() {
            "export_statement" => return true,
            "program" | "module" | "statement_block" | "class_body" => return false,
            _ => p = x.parent(),
        }
    }
    false
}

fn decorated(n: Node) -> bool {
    n.parent().map(|p| p.kind() == "decorated_definition").unwrap_or(false)
}

/// Positions that name something rather than refer to it.
fn is_declaration_name(n: Node) -> bool {
    let Some(p) = n.parent() else { return false };
    let field_is = |field: &str| p.child_by_field_name(field).map(|c| c.id() == n.id()).unwrap_or(false);
    match p.kind() {
        "function_declaration" | "generator_function_declaration" | "function_definition" | "class_declaration" | "class_definition" | "method_definition" | "function_expression" => field_is("name"),
        "variable_declarator" => field_is("name"),
        "assignment" => field_is("left") && n.kind() == "identifier",
        "formal_parameters" | "parameters" | "required_parameter" | "optional_parameter" | "default_parameter" | "typed_parameter" | "typed_default_parameter" => true,
        "import_specifier" | "namespace_import" | "import_clause" | "aliased_import" | "dotted_name" => {
            // `import x from`, `import { a as b }`, python import names: declarations, not uses
            let mut q = Some(p);
            while let Some(x) = q {
                if matches!(x.kind(), "import_statement" | "import_from_statement") {
                    return true;
                }
                if matches!(x.kind(), "program" | "module") {
                    break;
                }
                q = x.parent();
            }
            false
        }
        _ => false,
    }
}

fn string_names(f: &SourceFile, n: Node, out: &mut HashSet<String>) {
    let t = txt(f, n).trim_matches(|c| c == '"' || c == '\'' || c == '`');
    if t.len() <= 200 {
        for w in t.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')) {
            if w.len() >= 3 {
                out.insert(w.to_string());
            }
        }
    }
}

impl Graph {
    pub fn build(prog: &Program) -> Graph {
        let mut funcs = Vec::new();
        let mut by_span = HashMap::new();
        let mut roots: Vec<Owner> = Vec::new();
        let mut class_members: Vec<(String, usize)> = Vec::new(); // class name -> method node
        // python files inside a package (an __init__.py next to them) are imported by others:
        // their public functions are entry points
        let pkg_dirs: HashSet<String> = prog.files.iter().filter(|f| f.path.ends_with("__init__.py")).map(|f| f.path.rsplit_once('/').map(|x| x.0).unwrap_or("").to_string()).collect();
        for (fi, f) in prog.files.iter().enumerate() {
            if !(is_js(f.lang) || f.lang == Lang::Python) {
                continue;
            }
            roots.push(Owner::File(fi));
            let component = [".vue", ".svelte", ".html", ".htm"].iter().any(|e| f.path.ends_with(e));
            let in_pkg = f.lang == Lang::Python && pkg_dirs.contains(f.path.rsplit_once('/').map(|x| x.0).unwrap_or(""));
            let mut fns = Vec::new();
            collect_functions(f.lang, f.tree.root_node(), &mut fns);
            for n in fns {
                if !own_node(f, n) {
                    continue;
                }
                let name = function_name(f, n).unwrap_or_default();
                let id = funcs.len();
                funcs.push((fi, n.start_byte(), n.end_byte(), name.clone()));
                by_span.insert((fi, n.start_byte(), n.end_byte()), id);
                let top_level = f.lang == Lang::Python && n.parent().map(|p| p.kind() == "module" || (p.kind() == "decorated_definition" && p.parent().map(|q| q.kind() == "module").unwrap_or(false))).unwrap_or(false);
                let special = name.starts_with("__") || matches!(name.as_str(), "constructor" | "main" | "handler" | "lambda_handler" | "default" | "render" | "toString" | "toJSON" | "")
                    || name.starts_with("test") || n.child_by_field_name("name").is_some_and(|_| txt(f, n).starts_with("get ") || txt(f, n).starts_with("set ") || txt(f, n).starts_with("static "));
                if component || special || under_export(n) || decorated(n) || (in_pkg && top_level && !name.starts_with('_')) {
                    roots.push(Owner::Func(id));
                }
                if let Some(c) = enclosing_class(f, n) {
                    if under_export(c) || decorated(c) {
                        roots.push(Owner::Func(id));
                    }
                    if let Some(cn) = c.child_by_field_name("name") {
                        class_members.push((txt(f, cn).to_string(), id));
                    }
                }
            }
        }
        let mut by_name: HashMap<&str, Vec<usize>> = HashMap::new();
        for (i, (_, _, _, n)) in funcs.iter().enumerate() {
            by_name.entry(n.as_str()).or_default().push(i);
        }
        let mut members_of: HashMap<&str, Vec<usize>> = HashMap::new();
        for (c, m) in &class_members {
            members_of.entry(c.as_str()).or_default().push(*m);
        }
        // references per owner, and names that appear in strings anywhere
        let mut refs: HashMap<Owner, HashSet<String>> = HashMap::new();
        let mut in_strings: HashSet<String> = HashSet::new();
        for (fi, f) in prog.files.iter().enumerate() {
            if !(is_js(f.lang) || f.lang == Lang::Python) {
                continue;
            }
            let mut stack: Vec<(Node, Owner)> = vec![(f.tree.root_node(), Owner::File(fi))];
            while let Some((n, owner)) = stack.pop() {
                let owner = if is_function_kind(f.lang, n.kind()) {
                    by_span.get(&(fi, n.start_byte(), n.end_byte())).map(|i| Owner::Func(*i)).unwrap_or(owner)
                } else {
                    owner
                };
                match n.kind() {
                    "identifier" | "property_identifier" | "shorthand_property_identifier" | "type_identifier" => {
                        if !is_declaration_name(n) {
                            refs.entry(owner).or_default().insert(txt(f, n).to_string());
                        }
                    }
                    "string" | "template_string" | "string_fragment" => string_names(f, n, &mut in_strings),
                    _ => {}
                }
                for c in kids(n) {
                    stack.push((c, owner));
                }
            }
        }
        for (i, (_, _, _, n)) in funcs.iter().enumerate() {
            if in_strings.contains(n) {
                roots.push(Owner::Func(i));
            }
        }
        // breadth-first from the roots
        let mut reachable: HashSet<Owner> = HashSet::new();
        let mut q: VecDeque<Owner> = roots.into_iter().collect();
        while let Some(o) = q.pop_front() {
            if !reachable.insert(o) {
                continue;
            }
            if let Some(names) = refs.get(&o) {
                for nm in names {
                    for &t in by_name.get(nm.as_str()).into_iter().flatten() {
                        q.push_back(Owner::Func(t));
                    }
                    for &t in members_of.get(nm.as_str()).into_iter().flatten() {
                        q.push_back(Owner::Func(t));
                    }
                }
            }
        }
        Graph { funcs, by_span, reachable }
    }

    /// The function a node runs in (inline callbacks run with the code around them).
    fn owner_of(&self, prog: &Program, fi: usize, n: Node) -> Owner {
        let f = &prog.files[fi];
        let mut p = n.parent();
        while let Some(x) = p {
            if is_function_kind(f.lang, x.kind()) {
                if let Some(i) = self.by_span.get(&(fi, x.start_byte(), x.end_byte())) {
                    return Owner::Func(*i);
                }
            }
            p = x.parent();
        }
        Owner::File(fi)
    }

    fn describe(&self, o: Owner) -> String {
        match o {
            Owner::File(_) => "top-level code".into(),
            Owner::Func(i) => format!("{}()", self.funcs[i].3),
        }
    }

    pub fn reachable_functions(&self) -> usize {
        self.reachable.iter().filter(|o| matches!(o, Owner::Func(_))).count()
    }
    pub fn functions(&self) -> usize {
        self.funcs.len()
    }
}

// ---------------------------------------------------------------------------------------------
// Use sites

#[derive(Clone, Debug, PartialEq)]
enum Bind {
    /// the module (or a member path inside it)
    Module(Vec<String>),
    /// an instance of a class at this path, or the result of calling the function at this path
    Instance(Vec<String>),
}

impl Bind {
    fn path(&self) -> &Vec<String> {
        match self {
            Bind::Module(p) | Bind::Instance(p) => p,
        }
    }
}

#[derive(Debug, PartialEq)]
pub enum Verdict {
    /// used from reachable code: "file:line (in f())"
    Used(Vec<String>),
    /// no use in reachable code; dead uses listed
    NotUsed(Vec<String>),
    /// the analysis cannot tell
    Unknown(String),
}

/// Package-relative path of an import specifier ("lodash/fp/template" -> ["fp","template"]).
fn js_spec_path(spec: &str, mods: &[String]) -> Option<Vec<String>> {
    for m in mods {
        if spec == m {
            return Some(vec![]);
        }
        if let Some(rest) = spec.strip_prefix(&format!("{m}/")) {
            let segs: Vec<String> = rest
                .split('/')
                .map(|s| s.trim_end_matches(".js").trim_end_matches(".cjs").trim_end_matches(".mjs").to_string())
                .filter(|s| !matches!(s.as_str(), "" | "lib" | "dist" | "src" | "index" | "cjs" | "esm" | "build"))
                .collect();
            return Some(segs);
        }
    }
    None
}

fn py_mod_path(dotted: &str, mods: &[String]) -> Option<Vec<String>> {
    for m in mods {
        if dotted == m {
            return Some(vec![]);
        }
        if let Some(rest) = dotted.strip_prefix(&format!("{m}.")) {
            return Some(rest.split('.').map(String::from).collect());
        }
    }
    None
}

fn unquote(s: &str) -> &str {
    s.trim_matches(|c| c == '"' || c == '\'' || c == '`')
}

/// Collect the bindings a file makes to the package. Returns (bindings, star import seen).
fn bindings(f: &SourceFile, mods: &[String]) -> (HashMap<String, Bind>, bool) {
    let mut b: HashMap<String, Bind> = HashMap::new();
    let mut star = false;
    let root = f.tree.root_node();
    // pass 1: imports and requires; pass 2..3: aliases (const x = bound.path / new bound.C())
    for pass in 0..3 {
        let mut stack = vec![root];
        while let Some(n) = stack.pop() {
            match n.kind() {
                "import_statement" if is_js(f.lang) && pass == 0 => {
                    // TypeScript: import x = require('m')
                    if let Some(rc) = kids(n).into_iter().find(|k| k.kind() == "import_require_clause") {
                        let id = kids(rc).into_iter().find(|k| k.kind() == "identifier");
                        let s = kids(rc).into_iter().find(|k| k.kind() == "string");
                        if let (Some(id), Some(s)) = (id, s) {
                            if let Some(p) = js_spec_path(unquote(txt(f, s)), mods) {
                                b.insert(txt(f, id).to_string(), Bind::Module(p));
                            }
                        }
                        continue;
                    }
                    let Some(src) = n.child_by_field_name("source") else { continue };
                    let Some(base) = js_spec_path(unquote(txt(f, src)), mods) else { continue };
                    for c in kids(n) {
                        if c.kind() != "import_clause" {
                            continue;
                        }
                        for x in kids(c) {
                            match x.kind() {
                                "identifier" => {
                                    b.insert(txt(f, x).to_string(), Bind::Module(base.clone()));
                                }
                                "namespace_import" => {
                                    if let Some(id) = kids(x).into_iter().find(|k| k.kind() == "identifier") {
                                        b.insert(txt(f, id).to_string(), Bind::Module(base.clone()));
                                    }
                                }
                                "named_imports" => {
                                    for s in kids(x).into_iter().filter(|k| k.kind() == "import_specifier") {
                                        let Some(nm) = s.child_by_field_name("name") else { continue };
                                        let local = s.child_by_field_name("alias").unwrap_or(nm);
                                        let mut p = base.clone();
                                        let imported = unquote(txt(f, nm));
                                        if imported != "default" {
                                            p.push(imported.to_string());
                                        }
                                        b.insert(txt(f, local).to_string(), Bind::Module(p));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                "import_statement" if f.lang == Lang::Python && pass == 0 => {
                    for c in kids(n) {
                        match c.kind() {
                            "dotted_name" => {
                                let d = txt(f, c);
                                let first = d.split('.').next().unwrap_or(d);
                                if py_mod_path(d, mods).is_some() || mods.iter().any(|m| m == first) {
                                    b.insert(first.to_string(), Bind::Module(py_mod_path(first, mods).unwrap_or_default()));
                                }
                            }
                            "aliased_import" => {
                                let (Some(nm), Some(al)) = (c.child_by_field_name("name"), c.child_by_field_name("alias")) else { continue };
                                if let Some(p) = py_mod_path(txt(f, nm), mods) {
                                    b.insert(txt(f, al).to_string(), Bind::Module(p));
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "import_from_statement" if pass == 0 => {
                    let Some(m) = n.child_by_field_name("module_name") else { continue };
                    let Some(base) = py_mod_path(txt(f, m), mods) else { continue };
                    for c in kids(n) {
                        if c.id() == m.id() {
                            continue;
                        }
                        match c.kind() {
                            "dotted_name" => {
                                let nm = txt(f, c);
                                let mut p = base.clone();
                                p.extend(nm.split('.').map(String::from));
                                b.insert(nm.rsplit('.').next().unwrap_or(nm).to_string(), Bind::Module(p));
                            }
                            "aliased_import" => {
                                let (Some(nm), Some(al)) = (c.child_by_field_name("name"), c.child_by_field_name("alias")) else { continue };
                                let mut p = base.clone();
                                p.extend(txt(f, nm).split('.').map(String::from));
                                b.insert(txt(f, al).to_string(), Bind::Module(p));
                            }
                            "wildcard_import" => star = true,
                            _ => {}
                        }
                    }
                }
                "variable_declarator" | "assignment" | "assignment_expression" => {
                    let (lhs, rhs) = if n.kind() == "variable_declarator" { (n.child_by_field_name("name"), n.child_by_field_name("value")) } else { (n.child_by_field_name("left"), n.child_by_field_name("right")) };
                    if let (Some(l), Some(r)) = (lhs, rhs) {
                        if let Some(v) = resolve(f, r, &b, mods) {
                            match l.kind() {
                                "identifier" => {
                                    b.insert(txt(f, l).to_string(), v);
                                }
                                // this.engine = require('x'), self.client = Client(): keyed by the text
                                "member_expression" | "attribute" => {
                                    b.insert(txt(f, l).to_string(), v);
                                }
                                "object_pattern" => {
                                    if let Bind::Module(base) = v {
                                        for p in kids(l) {
                                            let (key, local) = match p.kind() {
                                                "shorthand_property_identifier_pattern" => (txt(f, p).to_string(), txt(f, p).to_string()),
                                                "pair_pattern" => match (p.child_by_field_name("key"), p.child_by_field_name("value")) {
                                                    (Some(k), Some(vv)) if vv.kind() == "identifier" => (unquote(txt(f, k)).to_string(), txt(f, vv).to_string()),
                                                    _ => continue,
                                                },
                                                _ => continue,
                                            };
                                            let mut pp = base.clone();
                                            pp.push(key);
                                            b.insert(local, Bind::Module(pp));
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
                _ => {}
            }
            for c in kids(n) {
                stack.push(c);
            }
        }
        let _ = pass;
    }
    (b, star)
}

/// Every local name bound by an import or a require in the file (any module).
fn imported_names(f: &SourceFile) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut stack = vec![f.tree.root_node()];
    while let Some(n) = stack.pop() {
        match n.kind() {
            "import_statement" | "import_from_statement" => {
                let mut s2 = vec![n];
                while let Some(x) = s2.pop() {
                    if x.kind() == "identifier" {
                        out.insert(txt(f, x).to_string());
                    }
                    s2.extend(kids(x));
                }
                continue;
            }
            "variable_declarator" => {
                if let (Some(l), Some(v)) = (n.child_by_field_name("name"), n.child_by_field_name("value")) {
                    if txt(f, v).starts_with("require(") {
                        let mut s2 = vec![l];
                        while let Some(x) = s2.pop() {
                            if matches!(x.kind(), "identifier" | "shorthand_property_identifier_pattern") {
                                out.insert(txt(f, x).to_string());
                            }
                            s2.extend(kids(x));
                        }
                    }
                }
            }
            _ => {}
        }
        stack.extend(kids(n));
    }
    out
}

/// What a JS/Python expression refers to inside the package, if anything.
fn resolve(f: &SourceFile, n: Node, b: &HashMap<String, Bind>, mods: &[String]) -> Option<Bind> {
    match n.kind() {
        "identifier" => b.get(txt(f, n)).cloned(),
        "parenthesized_expression" | "await_expression" | "non_null_expression" | "as_expression" => kids(n).into_iter().next().and_then(|c| resolve(f, c, b, mods)),
        "member_expression" | "attribute" if b.contains_key(txt(f, n)) => b.get(txt(f, n)).cloned(),
        "member_expression" | "attribute" => {
            let (o, p) = if n.kind() == "member_expression" { (n.child_by_field_name("object")?, n.child_by_field_name("property")?) } else { (n.child_by_field_name("object")?, n.child_by_field_name("attribute")?) };
            let base = resolve(f, o, b, mods)?;
            let mut path = base.path().clone();
            path.push(txt(f, p).to_string());
            Some(match base {
                Bind::Module(_) => Bind::Module(path),
                Bind::Instance(_) => Bind::Instance(path),
            })
        }
        "call_expression" | "call" => {
            let fun = n.child_by_field_name("function")?;
            // require('pkg') / require('pkg/sub')
            if txt(f, fun) == "require" {
                let a = n.child_by_field_name("arguments").and_then(|a| kids(a).into_iter().next())?;
                if a.kind() == "string" {
                    return js_spec_path(unquote(txt(f, a)), mods).map(Bind::Module);
                }
                return None;
            }
            let callee = resolve(f, fun, b, mods)?;
            Some(Bind::Instance(callee.path().clone()))
        }
        "new_expression" => {
            let c = n.child_by_field_name("constructor")?;
            let callee = resolve(f, c, b, mods)?;
            Some(Bind::Instance(callee.path().clone()))
        }
        _ => None,
    }
}

/// Does a resolved path name one of the vulnerable functions?
fn matches(path: &[String], syms: &[Vec<String>], pkg_aliases: &[String]) -> bool {
    for s in syms {
        let is_default = s.len() == 1 && (s[0] == "default" || pkg_aliases.iter().any(|a| a.eq_ignore_ascii_case(&s[0])));
        if is_default && path.is_empty() {
            return true;
        }
        let forms: Vec<&[String]> = if s.len() > 1 { vec![&s[..], &s[1..]] } else { vec![&s[..]] };
        for form in forms {
            if !form.is_empty() && path.len() >= form.len() && path[path.len() - form.len()..] == *form {
                return true;
            }
        }
    }
    false
}

const GLOBALS: &[&str] = &[
    "JSON", "Math", "Object", "Array", "String", "Number", "Promise", "Reflect", "console", "window", "document", "process", "Date", "RegExp", "Buffer", "globalThis", "os", "sys", "json", "re", "str", "int", "dict", "list", "path", "fs",
];

/// Where the advisory's vulnerable functions are used, and whether that code can run.
pub fn verdict(prog: &Program, g: &Graph, eco: &str, pkg: &str, mods: &[String], symbols: &[String]) -> Verdict {
    let syms: Vec<Vec<String>> = symbols.iter().map(|s| s.split(['.', ':', '#']).filter(|x| !x.is_empty()).map(String::from).collect()).filter(|v: &Vec<String>| !v.is_empty()).collect();
    if syms.is_empty() {
        return Verdict::Unknown("the advisory names no function".into());
    }
    let mut aliases: Vec<String> = mods.to_vec();
    aliases.push(pkg.to_string());
    aliases.push(pkg.rsplit('/').next().unwrap_or(pkg).to_string());
    let lasts: HashSet<&str> = syms.iter().filter_map(|s| s.last().map(|x| x.as_str())).collect();
    let classy = syms.iter().any(|s| s.len() > 1 && s[s.len() - 2].chars().next().is_some_and(|c| c.is_ascii_uppercase()));
    let mut live = Vec::new();
    let mut dead = Vec::new();
    for (fi, f) in prog.files.iter().enumerate() {
        let want = match eco {
            "npm" => is_js(f.lang),
            "PyPI" => f.lang == Lang::Python,
            _ => false,
        };
        if !want || !mods.iter().any(|m| f.text.contains(m.as_str())) {
            continue;
        }
        let (b, star) = bindings(f, mods);
        if b.is_empty() && !star {
            continue;
        }
        // instances made from the package anywhere in the file (also into this.x / obj.y)
        let has_instances = b.values().any(|v| matches!(v, Bind::Instance(_)))
            || b.iter().any(|(k, v)| matches!(v, Bind::Module(_)) && (f.text.contains(&format!("{k}(")) || f.text.contains(&format!("new {k}"))));
        let other_imports = imported_names(f);
        let could_lead = |p: &Vec<String>| syms.iter().any(|s| p.len() < s.len() && (s.starts_with(p) || (s.len() > 1 && s[1..].starts_with(p)))) || p.is_empty();
        let mut stack = vec![f.tree.root_node()];
        while let Some(n) = stack.pop() {
            let mut hit = false;
            match n.kind() {
                "identifier" | "member_expression" | "attribute" | "call_expression" | "call" | "new_expression" => {
                    // the outermost expression that resolves; skip parts of a longer chain
                    let parent_chain = matches!(n.kind(), "identifier" | "member_expression" | "attribute") && n.parent().is_some_and(|p| {
                        (matches!(p.kind(), "member_expression" | "attribute") && p.child_by_field_name("object").map(|o| o.id()) == Some(n.id()))
                    });
                    let is_require = matches!(n.kind(), "call_expression") && n.child_by_field_name("function").is_some_and(|x| txt(f, x) == "require");
                    let in_typeof = n.parent().is_some_and(|p| p.kind() == "unary_expression" && txt(f, p).starts_with("typeof"));
                    if !parent_chain && !is_declaration_name(n) && !is_require && !in_typeof {
                        if let Some(v) = resolve(f, n, &b, mods) {
                            if matches(v.path(), &syms, &aliases) {
                                hit = true;
                            } else if n.kind() == "identifier" {
                                // the module (or a path leading to a vulnerable function) used as a value
                                let p = n.parent();
                                let as_callee = p.is_some_and(|p| matches!(p.kind(), "call_expression" | "call" | "new_expression") && (p.child_by_field_name("function").map(|x| x.id()) == Some(n.id()) || p.child_by_field_name("constructor").map(|x| x.id()) == Some(n.id())));
                                let benign = p.is_some_and(|p| matches!(p.kind(), "unary_expression" | "import_clause" | "named_imports" | "import_specifier" | "namespace_import" | "variable_declarator" | "assignment" | "aliased_import") || p.kind().contains("import"));
                                if !as_callee && !benign && could_lead(v.path()) {
                                    return Verdict::Unknown(format!("{} passes {} around as a value, so its uses cannot be followed", f.path, txt(f, n)));
                                }
                            }
                        }
                        // loose: a method of an untracked object with the vulnerable name, where
                        // this file makes instances from the package (this.client.clone(...))
                        if !hit && (classy || has_instances) && matches!(n.kind(), "call_expression" | "call") {
                            if let Some(fun) = n.child_by_field_name("function").filter(|x| matches!(x.kind(), "member_expression" | "attribute")) {
                                let prop = fun.child_by_field_name("property").or_else(|| fun.child_by_field_name("attribute"));
                                let obj = fun.child_by_field_name("object");
                                if let (Some(pr), Some(o)) = (prop, obj) {
                                    let mut root = o;
                                    while let Some(x) = root.child_by_field_name("object") {
                                        root = x;
                                    }
                                    let r = txt(f, root);
                                    if lasts.contains(txt(f, pr)) && !b.contains_key(r) && !other_imports.contains(r) && !GLOBALS.contains(&r) && resolve(f, o, &b, mods).is_none() {
                                        hit = true;
                                    }
                                }
                            }
                        }
                    }
                }
                "subscript_expression" | "subscript" => {
                    if let Some(o) = n.child_by_field_name("object").or_else(|| n.child_by_field_name("value")) {
                        if let Some(v) = resolve(f, o, &b, mods) {
                            let idx = n.child_by_field_name("index").or_else(|| n.child_by_field_name("subscript"));
                            let literal = idx.is_some_and(|i| i.kind() == "string");
                            if !literal && could_lead(v.path()) {
                                return Verdict::Unknown(format!("{} reads {} with a computed key", f.path, txt(f, n)));
                            }
                            if let Some(i) = idx.filter(|_| literal) {
                                let mut p = v.path().clone();
                                p.push(unquote(txt(f, i)).to_string());
                                hit = matches(&p, &syms, &aliases);
                            }
                        }
                    }
                }
                _ => {}
            }
            if f.lang == Lang::Python && n.kind() == "call" && txt(f, n).starts_with("getattr(") {
                if let Some(a) = n.child_by_field_name("arguments").and_then(|a| kids(a).into_iter().next()) {
                    if resolve(f, a, &b, mods).is_some() {
                        return Verdict::Unknown(format!("{} uses getattr on the package", f.path));
                    }
                }
            }
            if star && n.kind() == "identifier" && lasts.contains(txt(f, n)) && !is_declaration_name(n) {
                hit = true;
            }
            if hit {
                let o = g.owner_of(prog, fi, n);
                let site = format!("{}:{} (in {})", f.path, n.start_position().row + 1, g.describe(o));
                if g.reachable.contains(&o) {
                    live.push(site);
                } else {
                    dead.push(site);
                }
                continue;
            }
            for c in kids(n) {
                stack.push(c);
            }
        }
    }
    live.sort();
    live.dedup();
    dead.sort();
    dead.dedup();
    if !live.is_empty() {
        Verdict::Used(live)
    } else {
        Verdict::NotUsed(dead)
    }
}

/// Is `name` part of the package's public surface? Looks at the installed source
/// (node_modules/<pkg>). None when the source is not there. An advisory that names an internal
/// helper (minimist's setKey) is reached through the public functions that call it, which this
/// analysis does not follow into the package: such a function is never reported unreachable.
pub fn public_in_source(root: &std::path::Path, eco: &str, pkg: &str, name: &str) -> Option<bool> {
    if eco != "npm" {
        return None;
    }
    let dir = root.join("node_modules").join(pkg);
    if !dir.is_dir() {
        return None;
    }
    let mut text = String::new();
    let mut stack = vec![dir];
    while let Some(d) = stack.pop() {
        for e in std::fs::read_dir(&d).ok()?.flatten() {
            let p = e.path();
            let n = e.file_name().to_string_lossy().to_string();
            if p.is_dir() {
                if !matches!(n.as_str(), "node_modules" | "test" | "tests" | "example" | "examples" | "docs" | ".git") {
                    stack.push(p);
                }
            } else if [".js", ".cjs", ".mjs"].iter().any(|x| n.ends_with(x)) && text.len() < 4_000_000 {
                text.push_str(&std::fs::read_to_string(&p).unwrap_or_default());
                text.push('\n');
            }
        }
    }
    let n = regex::escape(name);
    let public = regex::Regex::new(&format!(
        r"(?m)(?:\.{n}\s*=[^=]|\b{n}\s*:|export[^\n;]*\b{n}\b|module\.exports\s*=\s*{n}\b|^\s+(?:static\s+)?(?:async\s+)?{n}\s*\([^)]*\)\s*\{{|\[['\x22]{n}['\x22]\]\s*=)"
    )).ok()?;
    Some(public.is_match(&text))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lang;

    fn prog(files: &[(&str, &str)]) -> Program {
        let parsed: Vec<SourceFile> = files
            .iter()
            .map(|(p, t)| {
                let l = lang::Lang::from_path(std::path::Path::new(p)).unwrap();
                SourceFile { path: p.to_string(), lang: l, text: t.to_string(), source: None, tree: lang::parse(l, t).unwrap() }
            })
            .collect();
        let fn_index = crate::taint::build_index(&parsed);
        let java = crate::java::Java::build(&parsed);
        Program { files: parsed, fn_index, props: Default::default(), user_types: Default::default(), java, api_ops: Default::default(), skipped_large: 0 }
    }
    fn v(files: &[(&str, &str)], eco: &str, pkg: &str, sym: &str) -> Verdict {
        let p = prog(files);
        let g = Graph::build(&p);
        let mods = crate::deps::import_names(eco, pkg);
        verdict(&p, &g, eco, pkg, &mods, &[sym.to_string()])
    }
    fn used(x: &Verdict) -> bool {
        matches!(x, Verdict::Used(_))
    }

    #[test]
    fn js_aliases_and_dead_code() {
        assert!(used(&v(&[("a.js", "const _ = require('lodash');\nconst run = _.template;\nmodule.exports = (x) => run(x);\n")], "npm", "lodash", "template")));
        assert!(used(&v(&[("a.mjs", "import { template as t } from 'lodash';\nexport const f = (x) => t(x);\n")], "npm", "lodash", "template")));
        assert!(used(&v(&[("a.js", "const { template: t } = require('lodash');\napp.get('/', (q) => t(q));\n")], "npm", "lodash", "template")));
        assert!(used(&v(&[("a.js", "const _ = require('lodash');\nxs.map(_.template);\n")], "npm", "lodash", "template")));
        assert!(!used(&v(&[("a.js", "const _ = require('lodash');\nfunction old(x) { return _.template(x); }\n_.map([1], String);\n")], "npm", "lodash", "template")));
        assert!(!used(&v(&[("a.js", "const _ = require('lodash');\nconst local = require('./l');\nlocal.template(1); _.map([]);\n")], "npm", "lodash", "template")));
        assert!(!used(&v(&[("a.js", "const _ = require('lodash');\n// _.template(x) is unsafe\nconst s = '_.template()';\n_.map([]);\n")], "npm", "lodash", "template")));
    }

    #[test]
    fn js_instances_and_defaults() {
        assert!(used(&v(&[("a.js", "const forge = require('node-forge');\nconst pki = forge.pki;\npki.verifyCertificateChain(1);\n")], "npm", "node-forge", "pki.verifyCertificateChain")));
        assert!(used(&v(&[("a.js", "const x = require('@xmldom/xmldom');\nconst p = new x.DOMParser();\np.parseFromString(s);\n")], "npm", "@xmldom/xmldom", "DOMParser.parseFromString")));
        assert!(used(&v(&[("a.js", "const simpleGit = require('simple-git');\nsimpleGit().clone(u);\n")], "npm", "simple-git", "clone")));
        assert!(used(&v(&[("a.js", "const md = require('mixin-deep');\nmd({}, req.body);\n")], "npm", "mixin-deep", "mixin-deep")));
        assert!(used(&v(&[("a.js", "const simpleGit = require('simple-git');\nclass G { constructor() { this.g = simpleGit(); } pull() { return this.g.clone(u); } }\nmodule.exports = G;\n")], "npm", "simple-git", "clone")));
    }

    #[test]
    fn typescript_require_and_members_on_this() {
        assert!(used(&v(&[("a.ts", "import jwt = require('jsonwebtoken');\nexport function f(t: string) { return jwt.verify(t, 'k'); }\n")], "npm", "jsonwebtoken", "verify")));
        assert!(used(&v(&[("a.js", "class T { constructor() { this.engine = require('handlebars'); } render(s) { return this.engine.compile(s); } }\nmodule.exports = T;\n")], "npm", "handlebars", "compile")));
        assert!(used(&v(&[("a.js", "const simpleGit = require('simple-git');\nclass M { constructor() { this.git = simpleGit(); } run(u) { return this.git.clone(u).then(() => 1); } }\nmodule.exports = { M };\n")], "npm", "simple-git", "clone")));
        assert!(used(&v(&[("a.py", "import yaml\nclass C:\n    def __init__(self):\n        self.y = yaml\n    def go(self, d):\n        return self.y.full_load(d)\nC().go(1)\n")], "PyPI", "pyyaml", "full_load")));
    }

    #[test]
    fn unknown_when_the_module_escapes() {
        assert!(matches!(v(&[("a.js", "const _ = require('lodash');\nconst k = pick();\n_[k](x);\n")], "npm", "lodash", "template"), Verdict::Unknown(_)));
        assert!(matches!(v(&[("a.js", "const _ = require('lodash');\nregister(_);\n")], "npm", "lodash", "template"), Verdict::Unknown(_)));
        assert!(matches!(v(&[("a.py", "import yaml\nf = getattr(yaml, name)\n")], "PyPI", "pyyaml", "load"), Verdict::Unknown(_)));
    }

    #[test]
    fn internal_helpers_are_not_public() {
        let d = tempfile::tempdir().unwrap();
        let m = d.path().join("node_modules/minimist");
        std::fs::create_dir_all(&m).unwrap();
        std::fs::write(m.join("index.js"), "module.exports = function (args, opts) {\n  function setKey(obj, keys, value) {}\n  setKey({}, [], 1);\n};\n").unwrap();
        let q = d.path().join("node_modules/qs/lib");
        std::fs::create_dir_all(&q).unwrap();
        std::fs::write(q.join("index.js"), "module.exports = {\n    formats: formats,\n    parse: parse,\n    stringify: stringify\n};\n").unwrap();
        assert_eq!(public_in_source(d.path(), "npm", "minimist", "setKey"), Some(false));
        assert_eq!(public_in_source(d.path(), "npm", "qs", "parse"), Some(true));
        assert_eq!(public_in_source(d.path(), "npm", "lodash", "template"), None);
    }

    #[test]
    fn python_imports_and_dead_functions() {
        assert!(used(&v(&[("app.py", "from lxml.html.clean import clean_html as c\n\n@app.route('/')\ndef view():\n    return c(request.data)\n")], "PyPI", "lxml", "html.clean.clean_html")));
        assert!(used(&v(&[("app.py", "import yaml\nrun = yaml.full_load\nprint(run(open('a').read()))\n")], "PyPI", "pyyaml", "full_load")));
        assert!(used(&v(&[("app.py", "from django.utils.text import Truncator\nprint(Truncator(s).chars(5))\n")], "PyPI", "django", "utils.text.Truncator.chars")));
        assert!(!used(&v(&[("app.py", "import yaml\n\ndef legacy(d):\n    return yaml.full_load(d)\n\nprint(yaml.safe_load('a'))\n")], "PyPI", "pyyaml", "full_load")));
        // inside a package, public functions are entry points for the package's users
        assert!(used(&v(&[("lib/__init__.py", ""), ("lib/conv.py", "import yaml\n\ndef convert(d):\n    return yaml.full_load(d)\n")], "PyPI", "pyyaml", "full_load")));
    }
}
