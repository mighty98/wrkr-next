//! Taint engine: follows attacker-controlled values from where they enter
//! (request parameters, headers, bodies...) to dangerous calls (SQL, shell,
//! file system, HTML output...), per function, flow-sensitively, with
//! summaries for calls into first-party functions.
//!
//! Precision features that keep it from crying wolf:
//! - constant folding of int/string/bool locals, so dead branches
//!   (`if (7 * 18 + num > 200)`) and constant switches are not followed;
//! - collections are modelled by key / index (`map.put("a", x); map.get("b")`
//!   is clean, `list.remove(0)` shifts indexes);
//! - sanitizers remove only the classes they cover (HTML-encoding does not
//!   make a value safe for SQL);
//! - results that cannot carry attacker characters (length, equals, parseInt)
//!   are clean;
//! - early `return` / `throw` branches do not leak their state forward.

use crate::lang::Lang;
use crate::rules::{self, class, CallInfo};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use tree_sitter::{Node, Tree};

pub struct SourceFile {
    pub path: String,
    pub lang: Lang,
    pub text: String,
    pub tree: Tree,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FnRef {
    pub file: usize,
    pub start: usize,
    pub end: usize,
}

pub struct Program {
    pub files: Vec<SourceFile>,
    /// (name, arity) -> definitions
    pub fn_index: HashMap<(String, usize), Vec<FnRef>>,
    /// Values from *.properties files (Java `props.getProperty("k")`).
    pub props: HashMap<String, String>,
    /// Simple names of classes/interfaces declared in the scanned code.
    pub user_types: std::collections::HashSet<String>,
    /// Source files left out of the taint analysis: generated code and files over the size cap.
    pub skipped_large: usize,
}

#[derive(Debug)]
pub struct Origin {
    pub file: usize,
    pub line: u32,
    pub expr: String,
    pub channel: String,
    pub weak: bool,
}

#[derive(Debug, Clone)]
pub enum Src {
    Real(Rc<Origin>),
    Param(usize),
}

impl Src {
    fn same(&self, o: &Src) -> bool {
        match (self, o) {
            (Src::Real(a), Src::Real(b)) => Rc::ptr_eq(a, b),
            (Src::Param(a), Src::Param(b)) => a == b,
            _ => false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct StepR {
    pub file: usize,
    pub line: u32,
    pub note: String,
}

#[derive(Debug, Clone)]
pub struct Item {
    pub src: Src,
    /// Classes this value is still dangerous for.
    pub classes: u32,
    /// Passed through a call we could not see into.
    pub approx: bool,
    pub opaque: Option<String>,
    pub steps: Rc<Vec<StepR>>,
}

impl Item {
    fn with_step(&self, s: StepR) -> Item {
        let mut v = (*self.steps).clone();
        if v.last().map_or(false, |l| l.line == s.line && l.file == s.file) {
            return self.clone();
        }
        v.push(s);
        if v.len() > 12 {
            v.remove(1);
        }
        Item { steps: Rc::new(v), ..self.clone() }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum K {
    Int(i64),
    Str(String),
    Bool(bool),
    Null,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Lit(String),
    Hole,
}

#[derive(Debug, Clone, Default)]
pub struct Val {
    pub t: Vec<Item>,
    pub k: Option<K>,
    pub tmpl: Option<Vec<Part>>,
    pub coll: Option<Rc<Coll>>,
    pub ty: Option<Rc<str>>,
    /// Object / dict value (JSON-ish), relevant for NoSQL operator injection and res.send(obj).
    pub is_obj: bool,
}

#[derive(Debug, Clone)]
pub enum Coll {
    Map { keys: Vec<(String, Val)>, other: Val },
    List { items: Vec<Val>, exact: bool },
}

impl Val {
    pub fn konst(k: K) -> Val {
        let tmpl = match &k {
            K::Str(s) => Some(vec![Part::Lit(s.clone())]),
            K::Int(i) => Some(vec![Part::Lit(i.to_string())]),
            _ => None,
        };
        Val { k: Some(k), tmpl, ..Default::default() }
    }
    pub fn tainted(&self) -> bool {
        !self.t.is_empty()
    }
    fn add_items(&mut self, items: &[Item]) {
        for it in items {
            if let Some(e) = self.t.iter_mut().find(|e| e.src.same(&it.src)) {
                e.classes |= it.classes;
                e.approx &= it.approx;
            } else {
                self.t.push(it.clone());
            }
        }
    }
    /// All taint reachable from this value, including collection contents.
    pub fn deep_items(&self) -> Vec<Item> {
        let mut v = Val::default();
        v.add_items(&self.t);
        if let Some(c) = &self.coll {
            match &**c {
                Coll::Map { keys, other } => {
                    for (_, x) in keys {
                        v.add_items(&x.deep_items());
                    }
                    v.add_items(&other.deep_items());
                }
                Coll::List { items, .. } => {
                    for x in items {
                        v.add_items(&x.deep_items());
                    }
                }
            }
        }
        v.t
    }
    fn flat(&self) -> Val {
        Val { t: self.deep_items(), ..Default::default() }
    }
    /// Remove `mask` from every item that comes from one of `srcs` (structure kept).
    fn strip_origins(&self, srcs: &[Src], mask: u32) -> Val {
        let same = |a: &Src, b: &Src| match (a, b) {
            (Src::Real(x), Src::Real(y)) => Rc::ptr_eq(x, y),
            (Src::Param(x), Src::Param(y)) => x == y,
            _ => false,
        };
        let mut v = self.clone();
        v.t.retain_mut(|i| {
            if srcs.iter().any(|s| same(s, &i.src)) {
                i.classes &= !mask;
            }
            i.classes != 0
        });
        if let Some(c) = &self.coll {
            v.coll = Some(Rc::new(match &**c {
                Coll::Map { keys, other } => Coll::Map {
                    keys: keys.iter().map(|(k, x)| (k.clone(), x.strip_origins(srcs, mask))).collect(),
                    other: other.strip_origins(srcs, mask),
                },
                Coll::List { items, exact } => Coll::List { items: items.iter().map(|x| x.strip_origins(srcs, mask)).collect(), exact: *exact },
            }));
        }
        v
    }
    fn strip(&self, mask: u32) -> Val {
        let mut v = self.flat();
        v.t.retain_mut(|i| {
            i.classes &= !mask;
            i.classes != 0
        });
        v.k = self.k.clone();
        v
    }
    fn approx(mut self, why: &str) -> Val {
        for i in &mut self.t {
            if !i.approx {
                i.approx = true;
                i.opaque = Some(why.to_string());
            }
        }
        self
    }
    fn str_k(&self) -> Option<&str> {
        match &self.k {
            Some(K::Str(s)) => Some(s),
            _ => None,
        }
    }
    fn int_k(&self) -> Option<i64> {
        match &self.k {
            Some(K::Int(i)) => Some(*i),
            _ => None,
        }
    }
    fn bool_k(&self) -> Option<bool> {
        match &self.k {
            Some(K::Bool(b)) => Some(*b),
            _ => None,
        }
    }
    fn template_or_hole(&self) -> Vec<Part> {
        if let Some(t) = &self.tmpl {
            return t.clone();
        }
        if self.tainted() {
            vec![Part::Hole]
        } else {
            vec![Part::Lit("…".into())]
        }
    }
    pub fn concat(a: &Val, b: &Val) -> Val {
        let mut v = Val::default();
        v.add_items(&a.deep_items());
        v.add_items(&b.deep_items());
        if let (Some(K::Str(x)), Some(y)) = (&a.k, &b.k) {
            let ys = match y {
                K::Str(s) => s.clone(),
                K::Int(i) => i.to_string(),
                K::Bool(b) => b.to_string(),
                K::Null => "null".into(),
            };
            v.k = Some(K::Str(format!("{x}{ys}")));
        } else if let (Some(K::Int(x)), Some(K::Str(y))) = (&a.k, &b.k) {
            v.k = Some(K::Str(format!("{x}{y}")));
        }
        if a.tmpl.is_some() || b.tmpl.is_some() || v.tainted() {
            let mut t = a.template_or_hole();
            for p in b.template_or_hole() {
                match (t.last_mut(), &p) {
                    (Some(Part::Lit(l)), Part::Lit(r)) => l.push_str(r),
                    _ => t.push(p),
                }
            }
            v.tmpl = Some(t);
        }
        v
    }
    pub fn join(a: &Val, b: &Val) -> Val {
        let mut v = Val::default();
        v.add_items(&a.t);
        v.add_items(&b.t);
        v.k = if a.k == b.k { a.k.clone() } else { None };
        v.tmpl = if a.tmpl == b.tmpl { a.tmpl.clone() } else { None };
        v.ty = a.ty.clone().or_else(|| b.ty.clone());
        v.is_obj = a.is_obj || b.is_obj;
        v.coll = match (&a.coll, &b.coll) {
            (Some(x), Some(y)) => Some(Rc::new(Coll::join(x, y))),
            (Some(x), None) | (None, Some(x)) => Some(x.clone()),
            _ => None,
        };
        v
    }
}

impl Coll {
    fn join(a: &Coll, b: &Coll) -> Coll {
        match (a, b) {
            (Coll::Map { keys: ka, other: oa }, Coll::Map { keys: kb, other: ob }) => {
                let mut keys: Vec<(String, Val)> = Vec::new();
                for (k, v) in ka {
                    let w = kb.iter().find(|(x, _)| x == k).map(|(_, w)| Val::join(v, w)).unwrap_or_else(|| v.clone());
                    keys.push((k.clone(), w));
                }
                for (k, v) in kb {
                    if !keys.iter().any(|(x, _)| x == k) {
                        keys.push((k.clone(), v.clone()));
                    }
                }
                Coll::Map { keys, other: Val::join(oa, ob) }
            }
            (Coll::List { items: ia, exact: ea }, Coll::List { items: ib, exact: eb }) if ia.len() == ib.len() => {
                Coll::List { items: ia.iter().zip(ib).map(|(x, y)| Val::join(x, y)).collect(), exact: *ea && *eb }
            }
            _ => {
                let mut v = Val::default();
                v.add_items(&Val { coll: Some(Rc::new(a.clone())), ..Default::default() }.deep_items());
                v.add_items(&Val { coll: Some(Rc::new(b.clone())), ..Default::default() }.deep_items());
                Coll::List { items: vec![v], exact: false }
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Env {
    vars: HashMap<String, Val>,
}

impl Env {
    fn get(&self, k: &str) -> Option<&Val> {
        self.vars.get(k)
    }
    fn set(&mut self, k: &str, v: Val) {
        self.vars.insert(k.to_string(), v);
    }
    fn join(a: &Env, b: &Env) -> Env {
        let mut vars = HashMap::new();
        for (k, v) in &a.vars {
            let j = match b.vars.get(k) {
                Some(w) => Val::join(v, w),
                None => v.clone(),
            };
            vars.insert(k.clone(), j);
        }
        for (k, v) in &b.vars {
            if !a.vars.contains_key(k) {
                vars.insert(k.clone(), v.clone());
            }
        }
        Env { vars }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Flow {
    Normal,
    Return,
    Break,
    Continue,
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub rule: &'static str,
    pub file: usize,
    pub line: u32,
    pub col: u32,
    pub end_line: u32,
    pub sink: String,
    pub item: Option<Item>,
    pub tmpl: Option<Vec<Part>>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct Summary {
    ret: Val,
    hits: Vec<Hit>,
}

struct Frame {
    hits: Vec<Hit>,
    ret: Val,
    file: usize,
    /// Flask-style route: a returned string is sent as text/html.
    html_return: bool,
    /// The one static path this route answers (no converters): `request.path` is this constant.
    route_path: Option<String>,
}

pub struct Analyzer<'p> {
    pub prog: &'p Program,
    summaries: HashMap<FnRef, Rc<Summary>>,
    in_progress: HashSet<FnRef>,
    frames: Vec<Frame>,
    pub hits: Vec<Hit>,
    pub functions_analyzed: usize,
    budget: usize,
}

const ALL: u32 = class::INPUT | class::SECRET_CTX;

fn text<'a>(f: &'a SourceFile, n: Node) -> &'a str {
    &f.text[n.byte_range()]
}

/// Drop whitespace, except one space between two word characters (`new Foo()`, `return x`).
fn norm(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending = false;
    for c in s.chars() {
        if c.is_whitespace() {
            pending = true;
            continue;
        }
        if pending {
            let prev_word = out.chars().last().map_or(false, |p| p.is_alphanumeric() || p == '_' || p == '$');
            if prev_word && (c.is_alphanumeric() || c == '_' || c == '$') {
                out.push(' ');
            }
            pending = false;
        }
        out.push(c);
    }
    out
}

fn line(n: Node) -> u32 {
    n.start_position().row as u32 + 1
}

fn named_children<'t>(n: Node<'t>) -> Vec<Node<'t>> {
    let mut c = n.walk();
    n.named_children(&mut c).filter(|x| x.kind() != "comment" && x.kind() != "line_comment" && x.kind() != "block_comment").collect()
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    let s = s.trim_start_matches(|c: char| c.is_ascii_alphabetic() && c != '"' && c != '\'' && s.len() > 1 && (c == 'b' || c == 'r' || c == 'u' || c == 'f' || c == 'B' || c == 'R' || c == 'U' || c == 'F'));
    for q in ["\"\"\"", "'''", "\"", "'", "`"] {
        if s.len() >= 2 * q.len() && s.starts_with(q) && s.ends_with(q) {
            return s[q.len()..s.len() - q.len()].replace("\\\"", "\"").replace("\\'", "'").replace("\\\\", "\\");
        }
    }
    s.to_string()
}

pub fn is_function_kind(lang: Lang, k: &str) -> bool {
    match lang {
        Lang::Java => matches!(k, "method_declaration" | "constructor_declaration" | "lambda_expression"),
        Lang::Python => matches!(k, "function_definition" | "lambda"),
        _ => matches!(
            k,
            "function_declaration" | "function_expression" | "function" | "arrow_function" | "method_definition" | "generator_function_declaration" | "generator_function"
        ),
    }
}

/// Name of a function node (also for `const f = () => ...`, `exports.f = function`, `{ f: function }`).
pub fn function_name(f: &SourceFile, n: Node) -> Option<String> {
    if let Some(nm) = n.child_by_field_name("name") {
        return Some(text(f, nm).to_string());
    }
    let p = n.parent()?;
    match p.kind() {
        "variable_declarator" => p.child_by_field_name("name").map(|x| text(f, x).to_string()),
        "pair" => p.child_by_field_name("key").map(|x| unquote(text(f, x))),
        "assignment_expression" => p.child_by_field_name("left").map(|x| {
            let t = text(f, x);
            t.rsplit('.').next().unwrap_or(t).to_string()
        }),
        _ => None,
    }
}

pub struct Param {
    pub name: String,
    pub ty: Option<String>,
    /// Framework-bound request input (@RequestParam, FastAPI route args, NestJS @Query...).
    pub entry: Option<String>,
}

fn pattern_names(f: &SourceFile, n: Node, out: &mut Vec<String>) {
    match n.kind() {
        "identifier" | "shorthand_property_identifier_pattern" | "shorthand_property_identifier" => out.push(text(f, n).to_string()),
        "this" | "type_annotation" | "comment" => {}
        _ => {
            if let Some(v) = n.child_by_field_name("value").filter(|_| n.kind() == "pair_pattern") {
                pattern_names(f, v, out);
                return;
            }
            if let Some(l) = n.child_by_field_name("left").filter(|_| n.kind() == "assignment_pattern" || n.kind() == "object_assignment_pattern") {
                pattern_names(f, l, out);
                return;
            }
            for c in named_children(n) {
                pattern_names(f, c, out);
            }
        }
    }
}

fn route_decorators<'a>(f: &'a SourceFile, n: Node) -> Option<&'a str> {
    let p = n.parent()?;
    if p.kind() != "decorated_definition" {
        return None;
    }
    let t = text(f, p);
    let head = &t[..t.find("def ").unwrap_or(t.len())];
    [".route(", ".get(", ".post(", ".put(", ".delete(", ".patch(", ".api_route(", "api_view"].iter().any(|d| head.contains(d)).then_some(head)
}

/// A request handler that is not marked by a route decorator: a cherrypy `@cherrypy.expose` page handler, or the
/// `get`/`post`/... method of a tornado or aiohttp `...Handler` / `...View` class. Its parameters come from the URL.
fn python_handler(f: &SourceFile, n: Node) -> bool {
    if let Some(p) = n.parent().filter(|p| p.kind() == "decorated_definition") {
        let t = text(f, p);
        let head = &t[..t.find("def ").unwrap_or(t.len())];
        if head.contains(".expose") || head.contains("@expose") {
            return true;
        }
    }
    let name = n.child_by_field_name("name").map(|x| text(f, x)).unwrap_or("");
    if !["get", "post", "put", "delete", "patch", "head", "options"].contains(&name) {
        return false;
    }
    let mut cur = n.parent();
    while let Some(c) = cur {
        if c.kind() == "class_definition" {
            let bases = c.child_by_field_name("superclasses").map(|x| text(f, x)).unwrap_or("");
            return bases.contains("Handler") || bases.contains("View");
        }
        cur = c.parent();
    }
    false
}

/// `n` sits inside a subclass of the stdlib `http.server` / `socketserver` request-handler family,
/// whose `self.path` / `self.headers` / `self.rfile` / request line carry attacker-controlled data.
/// Gating the stdlib handler attributes on this (not on bare "Handler"/"View") keeps precision:
/// tornado/Django views have no tainted `self.path`, so only the stdlib family qualifies.
fn in_stdlib_http_handler(f: &SourceFile, n: Node) -> bool {
    let mut cur = n.parent();
    while let Some(c) = cur {
        if c.kind() == "class_definition" {
            let bases = c.child_by_field_name("superclasses").map(|x| text(f, x)).unwrap_or("");
            return bases.contains("BaseHTTPRequestHandler")
                || bases.contains("BaseRequestHandler")
                || bases.contains("StreamRequestHandler")
                || bases.contains("DatagramRequestHandler");
        }
        cur = c.parent();
    }
    false
}

/// The single literal path of a Flask route without converters (`@app.route('/a/b')`).
pub fn static_route(f: &SourceFile, n: Node) -> Option<String> {
    let head = route_decorators(f, n)?;
    let mut paths = Vec::new();
    for part in head.split(".route(").skip(1) {
        let q = part.chars().next()?;
        if q != '\'' && q != '"' {
            return None;
        }
        let end = part[1..].find(q)?;
        paths.push(part[1..1 + end].to_string());
    }
    if paths.len() != 1 || paths[0].contains('<') {
        return None;
    }
    paths.pop()
}

/// A Flask (or Flask-like) view: a returned `str` becomes a text/html response.
/// FastAPI routes are excluded (they JSON-encode returned strings).
pub fn returns_html(f: &SourceFile, n: Node) -> bool {
    f.lang == Lang::Python
        && route_decorators(f, n).map_or(false, |h| h.contains(".route("))
        && !f.text.contains("fastapi")
        && (f.text.contains("flask") || f.text.contains("Flask") || f.text.contains("quart"))
}

pub fn function_params(f: &SourceFile, n: Node) -> Vec<Param> {
    let mut out = Vec::new();
    let lang = f.lang;
    let route_decorated = lang == Lang::Python && (route_decorators(f, n).is_some() || python_handler(f, n));
    let params = n.child_by_field_name("parameters").or_else(|| n.child_by_field_name("parameter"));
    let Some(params) = params else { return out };
    if params.kind() == "identifier" {
        out.push(Param { name: text(f, params).into(), ty: None, entry: None });
        return out;
    }
    for p in named_children(params) {
        match lang {
            Lang::Java => {
                let name = p.child_by_field_name("name").map(|x| text(f, x).to_string()).unwrap_or_default();
                let ty = p.child_by_field_name("type").map(|x| text(f, x).to_string());
                let mods = named_children(p).into_iter().find(|c| c.kind() == "modifiers").map(|m| text(f, m).to_string()).unwrap_or_default();
                let entry = ["RequestParam", "PathVariable", "RequestBody", "RequestHeader", "CookieValue", "ModelAttribute", "QueryParam", "PathParam", "FormParam", "HeaderParam", "MatrixParam", "RequestPart"]
                    .iter()
                    .find(|a| mods.contains(&format!("@{a}")))
                    .map(|a| format!("the `{name}` request value (@{a})"));
                if !name.is_empty() {
                    out.push(Param { name, ty, entry });
                }
            }
            Lang::Python => {
                let (name, ty) = match p.kind() {
                    "identifier" => (text(f, p).to_string(), None),
                    "typed_parameter" => (
                        named_children(p).into_iter().find(|c| c.kind() == "identifier").map(|x| text(f, x).to_string()).unwrap_or_default(),
                        p.child_by_field_name("type").map(|x| text(f, x).to_string()),
                    ),
                    "default_parameter" | "typed_default_parameter" => (
                        p.child_by_field_name("name").map(|x| text(f, x).to_string()).unwrap_or_default(),
                        p.child_by_field_name("type").map(|x| text(f, x).to_string()),
                    ),
                    // `*args` / `**kwargs` of a page handler (cherrypy passes the URL path segments and query that way)
                    "list_splat_pattern" | "dictionary_splat_pattern" if route_decorated => (
                        named_children(p).into_iter().find(|c| c.kind() == "identifier").map(|x| text(f, x).to_string()).unwrap_or_default(),
                        None,
                    ),
                    _ => continue,
                };
                let dflt = p.child_by_field_name("value").map(|v| text(f, v).to_string()).unwrap_or_default();
                let tys = ty.clone().unwrap_or_default();
                let entry = if route_decorated
                    && !["self", "cls", "request", "db", "session", "background_tasks", "response"].contains(&name.as_str())
                    && !dflt.starts_with("Depends")
                    && !tys.contains("Request")
                    && !tys.contains("Session")
                    && !tys.contains("Response")
                {
                    Some(format!("the `{name}` route parameter"))
                } else {
                    None
                };
                out.push(Param { name, ty, entry });
            }
            _ => {
                let decos = text(f, p);
                let entry = ["@Query", "@Body", "@Param", "@Headers", "@Req"].iter().find(|d| decos.contains(*d)).map(|d| format!("a request value ({d})"));
                let mut names = Vec::new();
                let target = p.child_by_field_name("pattern").unwrap_or(p);
                pattern_names(f, target, &mut names);
                let ty = p.child_by_field_name("type").map(|x| text(f, x).trim_start_matches(':').trim().to_string());
                for name in names {
                    out.push(Param { name, ty: ty.clone(), entry: entry.clone() });
                }
                if p.kind() == "this" {
                    continue;
                }
            }
        }
    }
    out
}

impl<'p> Analyzer<'p> {
    pub fn new(prog: &'p Program) -> Self {
        Analyzer { prog, summaries: HashMap::new(), in_progress: HashSet::new(), frames: Vec::new(), hits: Vec::new(), functions_analyzed: 0, budget: 0 }
    }

    fn file(&self) -> &'p SourceFile {
        let idx = self.frames.last().map(|f| f.file).unwrap_or(0);
        &self.prog.files[idx]
    }
    fn fidx(&self) -> usize {
        self.frames.last().map(|f| f.file).unwrap_or(0)
    }

    /// Analyze every function (and module top level) of one file as an entry point.
    pub fn analyze_file(&mut self, fi: usize) {
        let f = &self.prog.files[fi];
        let root = f.tree.root_node();
        let mut fns = Vec::new();
        collect_functions(f.lang, root, &mut fns);
        // module / script top level (JS and Python run code outside functions)
        if f.lang != Lang::Java {
            self.run_root(fi, root, true);
        }
        for n in fns {
            self.run_root(fi, n, false);
        }
    }

    fn run_root(&mut self, fi: usize, n: Node<'p>, top: bool) {
        self.functions_analyzed += 1;
        self.budget = 0;
        let html_return = !top && returns_html(&self.prog.files[fi], n);
        let route_path = if top { None } else { static_route(&self.prog.files[fi], n) };
        self.frames.push(Frame { hits: Vec::new(), ret: Val::default(), file: fi, html_return, route_path });
        let mut env = Env::default();
        if top {
            for c in named_children(n) {
                if is_function_kind(self.file().lang, c.kind()) {
                    continue;
                }
                if self.exec(c, &mut env) == Flow::Return {
                    break;
                }
            }
        } else {
            let f = &self.prog.files[fi];
            for p in function_params(f, n) {
                let mut v = Val { ty: p.ty.as_deref().map(Rc::from), ..Default::default() };
                if let Some(ch) = &p.entry {
                    let o = Rc::new(Origin { file: fi, line: line(n), expr: p.name.clone(), channel: ch.clone(), weak: false });
                    v.t.push(Item { src: Src::Real(o), classes: class::INPUT, approx: false, opaque: None, steps: Rc::new(vec![]) });
                }
                env.set(&p.name, v);
            }
            self.exec_body(n, &mut env);
        }
        let fr = self.frames.pop().unwrap();
        for h in fr.hits {
            if matches!(h.item.as_ref().map(|i| &i.src), Some(Src::Param(_))) {
                continue;
            }
            self.hits.push(h);
        }
    }

    fn exec_body(&mut self, n: Node<'p>, env: &mut Env) {
        if let Some(b) = n.child_by_field_name("body") {
            let k = b.kind();
            if matches!(k, "block" | "statement_block" | "constructor_body") {
                self.exec(b, env);
            } else {
                // arrow / lambda expression body
                let v = self.eval(b, env);
                let fr = self.frames.last_mut().unwrap();
                fr.ret = Val::join(&fr.ret, &v);
            }
        }
    }

    fn summary(&mut self, r: FnRef) -> Option<Rc<Summary>> {
        if let Some(s) = self.summaries.get(&r) {
            return Some(s.clone());
        }
        if self.in_progress.contains(&r) || self.frames.len() > 6 {
            return None;
        }
        let f = &self.prog.files[r.file];
        let node = find_fn_node(f, r)?;
        self.in_progress.insert(r);
        self.frames.push(Frame { hits: Vec::new(), ret: Val::default(), file: r.file, html_return: false, route_path: None });
        let saved_budget = self.budget;
        self.budget = 0;
        let mut env = Env::default();
        for (i, p) in function_params(f, node).into_iter().enumerate() {
            let it = Item { src: Src::Param(i), classes: ALL, approx: false, opaque: None, steps: Rc::new(vec![]) };
            env.set(&p.name, Val { t: vec![it], ty: p.ty.as_deref().map(Rc::from), ..Default::default() });
        }
        self.exec_body(node, &mut env);
        self.budget = saved_budget;
        let fr = self.frames.pop().unwrap();
        self.in_progress.remove(&r);
        let hits = fr.hits.into_iter().filter(|h| matches!(h.item.as_ref().map(|i| &i.src), Some(Src::Param(_)))).collect();
        let s = Rc::new(Summary { ret: fr.ret, hits });
        self.summaries.insert(r, s.clone());
        Some(s)
    }

    // ---------------------------------------------------------------- statements

    fn exec_block(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        for c in named_children(n) {
            let fl = self.exec(c, env);
            if fl != Flow::Normal {
                return fl;
            }
        }
        Flow::Normal
    }

    fn exec(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        self.budget += 1;
        if self.budget > 200_000 {
            return Flow::Return;
        }
        let f = self.file();
        let lang = f.lang;
        match n.kind() {
            "block" | "statement_block" | "constructor_body" | "program" | "module" | "else_clause" | "finally_clause" | "labeled_statement" | "synchronized_statement"
            | "switch_block_statement_group" | "static_initializer" => {
                if n.kind() == "else_clause" && lang == Lang::Python {
                    if let Some(b) = n.child_by_field_name("body") {
                        return self.exec(b, env);
                    }
                }
                if n.kind() == "synchronized_statement" {
                    if let Some(b) = n.child_by_field_name("body") {
                        return self.exec(b, env);
                    }
                }
                self.exec_block(n, env)
            }
            "local_variable_declaration" | "lexical_declaration" | "variable_declaration" | "field_declaration" => {
                let ty = n.child_by_field_name("type").map(|t| text(f, t).to_string());
                for d in named_children(n) {
                    if d.kind() != "variable_declarator" {
                        continue;
                    }
                    let Some(name) = d.child_by_field_name("name") else { continue };
                    let mut v = match d.child_by_field_name("value") {
                        Some(val) => self.eval(val, env),
                        None => Val::default(),
                    };
                    if v.ty.is_none() {
                        if let Some(t) = &ty {
                            v.ty = Some(Rc::from(t.as_str()));
                        }
                    }
                    self.bind(name, v, env, line(d));
                }
                Flow::Normal
            }
            "expression_statement" => {
                for c in named_children(n) {
                    self.eval(c, env);
                    // `p.relative_to(base)` raises ValueError when p is outside base: after it, p is confined
                    if let Some(var) = self.relative_to_guard(c) {
                        if let Some(v) = env.get(&var) {
                            let nv = v.strip(rules::class::PATH);
                            env.set(&var, nv);
                        }
                    }
                }
                Flow::Normal
            }
            "return_statement" => {
                let v = named_children(n).into_iter().next().map(|c| self.eval(c, env)).unwrap_or_default();
                if self.frames.last().map_or(false, |fr| fr.html_return) && !v.is_obj && v.coll.is_none() {
                    self.check_sink_val("xss", &v, n, "the HTML response returned by this route", None);
                }
                let fr = self.frames.last_mut().unwrap();
                fr.ret = Val::join(&fr.ret, &v);
                Flow::Return
            }
            "throw_statement" | "raise_statement" => {
                for c in named_children(n) {
                    self.eval(c, env);
                }
                Flow::Return
            }
            "break_statement" => Flow::Break,
            "continue_statement" => Flow::Continue,
            "if_statement" => self.exec_if(n, env),
            "match_statement" => self.exec_match(n, env),
            "while_statement" | "do_statement" | "for_statement" | "enhanced_for_statement" | "for_in_statement" => self.exec_loop(n, env),
            "try_statement" | "try_with_resources_statement" => self.exec_try(n, env),
            "switch_expression" | "switch_statement" => {
                self.exec_switch(n, env);
                Flow::Normal
            }
            "with_statement" => {
                for c in named_children(n) {
                    if c.kind() == "with_clause" {
                        for item in named_children(c) {
                            let Some(v) = item.child_by_field_name("value") else { continue };
                            if v.kind() == "as_pattern" {
                                let val = named_children(v).into_iter().next().map(|x| self.eval(x, env)).unwrap_or_default();
                                if let Some(alias) = v.child_by_field_name("alias") {
                                    self.bind(alias, val, env, line(v));
                                }
                            } else {
                                self.eval(v, env);
                            }
                        }
                    }
                }
                match n.child_by_field_name("body") {
                    Some(b) => self.exec(b, env),
                    None => Flow::Normal,
                }
            }
            k if is_function_kind(lang, k) => Flow::Normal,
            "class_declaration" | "class_definition" | "class" | "interface_declaration" | "import_statement" | "import_from_statement" | "import_declaration"
            | "package_declaration" | "decorated_definition" | "comment" | "line_comment" | "block_comment" | "pass_statement" | "empty_statement" => Flow::Normal,
            "export_statement" => {
                for c in named_children(n) {
                    if c.kind() != "function_declaration" && !c.kind().starts_with("class") {
                        self.exec(c, env);
                    }
                }
                Flow::Normal
            }
            _ => {
                self.eval(n, env);
                Flow::Normal
            }
        }
    }

    fn exec_if(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        let cond = n.child_by_field_name("condition");
        let cv = cond.map(|c| self.eval(c, env)).unwrap_or_default();
        let cons = n.child_by_field_name("consequence");
        let mut alts: Vec<Node> = {
            let mut c = n.walk();
            n.children_by_field_name("alternative", &mut c).collect()
        };
        match cv.bool_k() {
            Some(true) => cons.map(|c| self.exec(c, env)).unwrap_or(Flow::Normal),
            Some(false) => self.exec_alts(&mut alts, env),
            None => {
                let mut e1 = env.clone();
                let f1 = cons.map(|c| self.exec(c, &mut e1)).unwrap_or(Flow::Normal);
                let mut e2 = env.clone();
                if f1 == Flow::Return {
                    if let Some(c) = cond {
                        for (var, mask) in self.rejection_guards(c) {
                            if let Some(v) = e2.get(&var) {
                                let nv = v.strip(mask);
                                e2.set(&var, nv);
                            }
                        }
                        // allow-listed values: the data they were derived from is constrained everywhere
                        for (expr, mask) in self.allowlist_guards(c) {
                            let mut scratch = e2.clone();
                            let hits_before = self.frames.last().map_or(0, |fr| fr.hits.len());
                            let ev = self.eval(expr, &mut scratch);
                            if let Some(fr) = self.frames.last_mut() {
                                fr.hits.truncate(hits_before);
                            }
                            let srcs: Vec<Src> = ev.deep_items().into_iter().map(|i| i.src).collect();
                            if srcs.is_empty() {
                                continue;
                            }
                            let names: Vec<String> = e2.vars.keys().cloned().collect();
                            for k in names {
                                let nv = e2.vars[&k].strip_origins(&srcs, mask);
                                e2.vars.insert(k, nv);
                            }
                        }
                    }
                }
                let f2 = self.exec_alts(&mut alts, &mut e2);
                merge_flow(env, e1, f1, e2, f2)
            }
        }
    }

    /// Python 3.10 `match`: a constant subject runs only the matching case; otherwise every case is a branch.
    fn exec_match(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        let prog = self.prog;
        let f = &prog.files[self.fidx()];
        let subj = n.child_by_field_name("subject").map(|s| self.eval(s, env)).unwrap_or_default();
        let k: Option<String> = subj.str_k().map(|s| s.to_string()).or_else(|| subj.int_k().map(|i| i.to_string()));
        let mut clauses: Vec<Node<'p>> = Vec::new();
        for c in named_children(n) {
            if c.kind() == "case_clause" {
                clauses.push(c);
            } else if c.kind() == "block" {
                clauses.extend(named_children(c).into_iter().filter(|x| x.kind() == "case_clause"));
            }
        }
        let body_of = |c: Node<'p>| c.child_by_field_name("consequence").or_else(|| named_children(c).into_iter().rev().find(|x| x.kind() == "block"));
        // Some(true) = matches, Some(false) = cannot match, None = unknown
        let matches = |c: Node<'p>, k: &str| -> Option<bool> {
            if c.child_by_field_name("guard").is_some() {
                return None;
            }
            let pats: Vec<String> = named_children(c).into_iter().filter(|x| x.kind() == "case_pattern").map(|x| text(f, x).to_string()).collect();
            let mut all_lit = true;
            for p in pats.iter().flat_map(|p| p.split('|').map(|a| a.trim().to_string()).collect::<Vec<_>>()) {
                if p == "_" {
                    return Some(true);
                }
                let is_lit = p.starts_with('\'') || p.starts_with('"') || p.parse::<i64>().is_ok();
                if !is_lit {
                    all_lit = false;
                    continue;
                }
                if unquote(&p) == k {
                    return Some(true);
                }
            }
            if all_lit { Some(false) } else { None }
        };
        if let Some(k) = &k {
            let mut decided = true;
            for c in &clauses {
                match matches(*c, k) {
                    Some(true) => return body_of(*c).map(|b| self.exec(b, env)).unwrap_or(Flow::Normal),
                    Some(false) => continue,
                    None => {
                        decided = false;
                        break;
                    }
                }
            }
            if decided {
                return Flow::Normal;
            }
        }
        // unknown subject: join every case and the no-match path
        let mut out_env: Option<Env> = None;
        let mut all_return = true;
        let mut branches = vec![(env.clone(), Flow::Normal)];
        for c in &clauses {
            let mut e = env.clone();
            let fl = body_of(*c).map(|b| self.exec(b, &mut e)).unwrap_or(Flow::Normal);
            branches.push((e, fl));
        }
        for (e, fl) in branches {
            if fl == Flow::Return {
                continue;
            }
            all_return = false;
            out_env = Some(match out_env {
                None => e,
                Some(o) => Env::join(&o, &e),
            });
        }
        if let Some(e) = out_env {
            *env = e;
        }
        if all_return { Flow::Return } else { Flow::Normal }
    }

    /// A Python statement `x.relative_to(base)` whose failure (ValueError) leaves the function or request:
    /// returns `x`. Not a guard when an enclosing `try` swallows the error and carries on.
    fn relative_to_guard(&self, c: Node<'p>) -> Option<String> {
        let f = self.file();
        if f.lang != Lang::Python || c.kind() != "call" {
            return None;
        }
        let fun = c.child_by_field_name("function").filter(|x| x.kind() == "attribute")?;
        if fun.child_by_field_name("attribute").map(|a| text(f, a)) != Some("relative_to") {
            return None;
        }
        let obj = fun.child_by_field_name("object").filter(|o| o.kind() == "identifier")?;
        let mut cur = c.parent();
        while let Some(p) = cur {
            if p.kind() == "try_statement" {
                for h in named_children(p).into_iter().filter(|h| h.kind() == "except_clause") {
                    let t = text(f, h);
                    if !(t.contains("raise ") || t.contains("raise\n") || t.contains("return")) {
                        return None;
                    }
                }
            }
            if is_function_kind(f.lang, p.kind()) {
                break;
            }
            cur = p.parent();
        }
        Some(text(f, obj).to_string())
    }

    /// `if '..' in x: return` / `if (x.contains("'")) throw ...`: after the guard, `x` cannot hold
    /// the rejected characters. Returns (variable, classes neutralised).
    fn rejection_guards(&self, c: Node<'p>) -> Vec<(String, u32)> {
        let f = self.file();
        let mut out = Vec::new();
        let mask_for = |lit: &str| reject_mask(lit);
        let mut stack = vec![c];
        while let Some(x) = stack.pop() {
            match x.kind() {
                "parenthesized_expression" => stack.extend(named_children(x)),
                "boolean_operator" | "binary_expression" => {
                    let op = x.child_by_field_name("operator").map(|o| text(f, o).to_string()).unwrap_or_default();
                    if op == "or" || op == "||" {
                        stack.extend(named_children(x));
                    }
                }
                "unary_expression" | "not_operator" => {
                    let neg = x.kind() == "not_operator" || x.child_by_field_name("operator").map_or(false, |o| text(f, o) == "!");
                    let inner = x.child_by_field_name("argument").or_else(|| x.child_by_field_name("operand")).or_else(|| named_children(x).into_iter().next());
                    if let (true, Some(mut c)) = (neg, inner) {
                        while c.kind() == "parenthesized_expression" {
                            match named_children(c).into_iter().next() {
                                Some(x) => c = x,
                                None => break,
                            }
                        }
                        let (obj, nm) = match c.kind() {
                            "method_invocation" => (c.child_by_field_name("object"), c.child_by_field_name("name").map(|n| text(f, n).to_string())),
                            "call_expression" | "call" => {
                                let fun = c.child_by_field_name("function");
                                match fun {
                                    Some(fu) if matches!(fu.kind(), "member_expression" | "attribute") => (
                                        fu.child_by_field_name("object"),
                                        fu.child_by_field_name("property").or_else(|| fu.child_by_field_name("attribute")).map(|n| text(f, n).to_string()),
                                    ),
                                    _ => (None, None),
                                }
                            }
                            _ => (None, None),
                        };
                        if let (Some(o), Some(nm)) = (obj, nm) {
                            if matches!(nm.as_str(), "startsWith" | "startswith" | "is_relative_to") && o.kind() == "identifier" {
                                // a path confined under a fixed base (after resolve/normalize) cannot traverse out of it
                                out.push((text(f, o).to_string(), rules::class::PATH));
                            }
                        }
                    }
                }
                "comparison_operator" => {
                    let kids = named_children(x);
                    let is_in = {
                        let mut cw = x.walk();
                        let ops: Vec<String> = x.children(&mut cw).filter(|c| !c.is_named()).map(|c| text(f, c).to_string()).collect();
                        ops.len() == 1 && ops[0] == "in"
                    };
                    // `if os.path.commonprefix([base, p]) != base: return`: p is confined under base
                    let is_ne = {
                        let mut cw = x.walk();
                        let ops: Vec<String> = x.children(&mut cw).filter(|c| !c.is_named()).map(|c| text(f, c).to_string()).collect();
                        ops.len() == 1 && ops[0] == "!="
                    };
                    if is_ne && kids.len() == 2 && kids[0].kind() == "call" && text(f, kids[0]).contains("commonprefix(") {
                        if let Some(list) = kids[0].child_by_field_name("arguments").and_then(|a| named_children(a).into_iter().next()) {
                            for el in named_children(list).into_iter().filter(|e| e.kind() == "identifier") {
                                out.push((text(f, el).to_string(), rules::class::PATH));
                            }
                        }
                    }
                    if is_in && kids.len() == 2 && kids[0].kind() == "string" && kids[1].kind() == "identifier" {
                        let m = mask_for(&unquote(text(f, kids[0])));
                        if m != 0 {
                            out.push((text(f, kids[1]).to_string(), m));
                        }
                    }
                }
                "method_invocation" | "call_expression" => {
                    let (obj, nm) = if x.kind() == "method_invocation" {
                        (x.child_by_field_name("object"), x.child_by_field_name("name").map(|n| text(f, n).to_string()))
                    } else {
                        let fun = x.child_by_field_name("function");
                        match fun {
                            Some(fu) if fu.kind() == "member_expression" => (fu.child_by_field_name("object"), fu.child_by_field_name("property").map(|n| text(f, n).to_string())),
                            _ => (None, None),
                        }
                    };
                    let arg = x.child_by_field_name("arguments").and_then(|a| named_children(a).into_iter().next());
                    if let (Some(o), Some(nm), Some(a)) = (obj, nm, arg) {
                        if matches!(nm.as_str(), "contains" | "includes") && o.kind() == "identifier" && matches!(a.kind(), "string_literal" | "string" | "character_literal") {
                            let m = mask_for(&unquote(text(f, a)));
                            if m != 0 {
                                out.push((text(f, o).to_string(), m));
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Allow-list guards whose failure exits: `if x not in ("a", "b"): return`,
    /// `if url.netloc not in [...] or url.scheme != "https": return`, `if x != "const": return`.
    /// Returns the checked expressions and the classes they neutralise for the data they come from.
    fn allowlist_guards(&self, c: Node<'p>) -> Vec<(Node<'p>, u32)> {
        let f = self.file();
        let mut out = Vec::new();
        let lits = |x: Node| -> bool {
            matches!(x.kind(), "list" | "tuple" | "set" | "array")
                && named_children(x).iter().all(|e| matches!(e.kind(), "string" | "string_literal" | "integer" | "number"))
                && !named_children(x).is_empty()
        };
        let mut stack = vec![c];
        while let Some(x) = stack.pop() {
            match x.kind() {
                "parenthesized_expression" => stack.extend(named_children(x)),
                "boolean_operator" | "binary_expression" => {
                    let op = x.child_by_field_name("operator").map(|o| text(f, o).to_string()).unwrap_or_default();
                    if op == "or" || op == "||" {
                        stack.extend(named_children(x));
                    } else if op == "!=" || op == "!==" {
                        // JS/Java: x !== "const"
                        if let (Some(l), Some(r)) = (x.child_by_field_name("left"), x.child_by_field_name("right")) {
                            if matches!(r.kind(), "string" | "string_literal") && matches!(l.kind(), "identifier") {
                                out.push((l, rules::class::INPUT));
                            }
                        }
                    }
                }
                "comparison_operator" => {
                    let kids = named_children(x);
                    let ops: Vec<String> = {
                        let mut cw = x.walk();
                        x.children(&mut cw).filter(|c| !c.is_named()).map(|c| text(f, c).to_string()).collect()
                    };
                    if kids.len() != 2 {
                        continue;
                    }
                    let subject = kids[0];
                    let (is_allow, is_ne) = (ops.join(" ") == "not in" && lits(kids[1]), ops.len() == 1 && ops[0] == "!=" && kids[1].kind() == "string");
                    if !(is_allow || is_ne) {
                        continue;
                    }
                    match subject.kind() {
                        "identifier" => out.push((subject, rules::class::INPUT)),
                        "attribute" => {
                            let attr = subject.child_by_field_name("attribute").map(|a| text(f, a).to_string()).unwrap_or_default();
                            if matches!(attr.as_str(), "netloc" | "hostname" | "host") && is_allow {
                                out.push((subject, rules::class::REDIRECT | rules::class::SSRF));
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn exec_alts(&mut self, alts: &mut Vec<Node<'p>>, env: &mut Env) -> Flow {
        if alts.is_empty() {
            return Flow::Normal;
        }
        let a = alts.remove(0);
        match a.kind() {
            "elif_clause" => {
                let cv = a.child_by_field_name("condition").map(|c| self.eval(c, env)).unwrap_or_default();
                let cons = a.child_by_field_name("consequence");
                match cv.bool_k() {
                    Some(true) => cons.map(|c| self.exec(c, env)).unwrap_or(Flow::Normal),
                    Some(false) => self.exec_alts(alts, env),
                    None => {
                        let mut e1 = env.clone();
                        let f1 = cons.map(|c| self.exec(c, &mut e1)).unwrap_or(Flow::Normal);
                        let mut e2 = env.clone();
                        let f2 = self.exec_alts(alts, &mut e2);
                        merge_flow(env, e1, f1, e2, f2)
                    }
                }
            }
            "else_clause" => match a.child_by_field_name("body") {
                Some(b) => self.exec(b, env),
                None => self.exec_block(a, env),
            },
            _ => self.exec(a, env),
        }
    }

    fn exec_loop(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        let f = self.file();
        // init / iteration variable
        match n.kind() {
            "for_statement" => {
                if f.lang == Lang::Python {
                    let it = n.child_by_field_name("right").map(|r| self.eval(r, env)).unwrap_or_default();
                    if let Some(l) = n.child_by_field_name("left") {
                        let el = element_of(&it);
                        self.bind(l, el, env, line(n));
                    }
                } else {
                    let mut c = n.walk();
                    let inits: Vec<Node> = n.children_by_field_name("init", &mut c).collect();
                    for i in inits {
                        self.exec(i, env);
                    }
                    if let Some(i) = n.child_by_field_name("initializer") {
                        self.exec(i, env);
                    }
                }
            }
            "enhanced_for_statement" => {
                let it = n.child_by_field_name("value").map(|r| self.eval(r, env)).unwrap_or_default();
                if let Some(nm) = n.child_by_field_name("name") {
                    let mut el = element_of(&it);
                    if let Some(t) = n.child_by_field_name("type") {
                        el.ty = Some(Rc::from(text(f, t)));
                    }
                    self.bind(nm, el, env, line(n));
                }
            }
            "for_in_statement" => {
                let it = n.child_by_field_name("right").map(|r| self.eval(r, env)).unwrap_or_default();
                if let Some(l) = n.child_by_field_name("left") {
                    let is_in = {
                        let mut c = n.walk();
                        n.children(&mut c).any(|x| x.kind() == "in")
                    };
                    let el = if is_in { Val { t: it.deep_items(), ..Default::default() } } else { element_of(&it) };
                    self.bind(l, el, env, line(n));
                }
            }
            _ => {}
        }
        let before = env.clone();
        let body = n.child_by_field_name("body");
        let cond = n.child_by_field_name("condition");
        let mut cur = env.clone();
        for _ in 0..2 {
            if let Some(c) = cond {
                let cv = self.eval(c, &mut cur);
                if cv.bool_k() == Some(false) {
                    break;
                }
            }
            if let Some(b) = body {
                let fl = self.exec(b, &mut cur);
                if fl == Flow::Return {
                    // loop body returned on this path; state after loop comes from other paths
                }
            }
            if let Some(u) = n.child_by_field_name("update").or_else(|| n.child_by_field_name("increment")) {
                self.eval(u, &mut cur);
            }
            cur = Env::join(&before, &cur);
        }
        *env = cur;
        Flow::Normal
    }

    fn exec_try(&mut self, n: Node<'p>, env: &mut Env) -> Flow {
        if let Some(res) = n.child_by_field_name("resources") {
            for r in named_children(res) {
                if let (Some(nm), Some(v)) = (r.child_by_field_name("name"), r.child_by_field_name("value")) {
                    let mut val = self.eval(v, env);
                    if let Some(t) = r.child_by_field_name("type") {
                        if val.ty.is_none() {
                            val.ty = Some(Rc::from(text(self.file(), t)));
                        }
                    }
                    self.bind(nm, val, env, line(r));
                }
            }
        }
        let before = env.clone();
        let mut fl = Flow::Normal;
        if let Some(b) = n.child_by_field_name("body") {
            fl = self.exec(b, env);
        }
        let after_try = env.clone();
        let mut joined = if fl == Flow::Return { None } else { Some(after_try.clone()) };
        for c in named_children(n) {
            match c.kind() {
                "catch_clause" | "except_clause" => {
                    let mut e = Env::join(&before, &after_try);
                    let body = c.child_by_field_name("body").unwrap_or(c);
                    let cf = if body.id() == c.id() {
                        let mut fl = Flow::Normal;
                        for cc in named_children(c) {
                            if matches!(cc.kind(), "block" | "statement_block") {
                                fl = self.exec(cc, &mut e);
                            }
                        }
                        fl
                    } else {
                        self.exec(body, &mut e)
                    };
                    if cf != Flow::Return {
                        joined = Some(match joined {
                            Some(j) => Env::join(&j, &e),
                            None => e,
                        });
                    }
                }
                "else_clause" if self.file().lang == Lang::Python => {
                    if fl != Flow::Return {
                        let mut e = after_try.clone();
                        self.exec(c, &mut e);
                        joined = Some(match joined {
                            Some(j) => Env::join(&j, &e),
                            None => e,
                        });
                    }
                }
                _ => {}
            }
        }
        let any_normal = joined.is_some();
        *env = joined.unwrap_or(after_try);
        for c in named_children(n) {
            if c.kind() == "finally_clause" {
                let b = c.child_by_field_name("body").unwrap_or(c);
                if b.id() == c.id() {
                    self.exec_block(c, env);
                } else {
                    self.exec(b, env);
                }
            }
        }
        if n.child_by_field_name("finalizer").is_some() {
            let fz = n.child_by_field_name("finalizer").unwrap();
            self.exec(fz, env);
        }
        if let Some(h) = n.child_by_field_name("handler") {
            // JS catch clause (field `handler`), handled with the try state
            let mut e = Env::join(&before, env);
            if let Some(b) = h.child_by_field_name("body") {
                if self.exec(b, &mut e) != Flow::Return {
                    *env = Env::join(env, &e);
                }
            }
        }
        if any_normal { Flow::Normal } else { Flow::Return }
    }

    fn exec_switch(&mut self, n: Node<'p>, env: &mut Env) {
        let disc = n.child_by_field_name("condition").or_else(|| n.child_by_field_name("value"));
        let dv = disc.map(|d| self.eval(d, env)).unwrap_or_default();
        let Some(body) = n.child_by_field_name("body") else { return };
        let f = self.file();
        // groups: (labels as constants (None = default / unknown), statements)
        let mut groups: Vec<(Vec<Option<K>>, bool, Vec<Node>)> = Vec::new();
        for g in named_children(body) {
            match g.kind() {
                "switch_block_statement_group" | "switch_rule" => {
                    let mut labels = Vec::new();
                    let mut is_default = false;
                    let mut stmts = Vec::new();
                    for c in named_children(g) {
                        if c.kind() == "switch_label" {
                            let t = text(f, c).trim().to_string();
                            if t.starts_with("default") {
                                is_default = true;
                            }
                            for e in named_children(c) {
                                labels.push(lit_konst(f, e));
                            }
                        } else {
                            stmts.push(c);
                        }
                    }
                    groups.push((labels, is_default, stmts));
                }
                "switch_case" => {
                    let lab = g.child_by_field_name("value").map(|v| lit_konst(f, v));
                    let stmts: Vec<Node> = named_children(g).into_iter().filter(|c| Some(c.id()) != g.child_by_field_name("value").map(|v| v.id())).collect();
                    groups.push((vec![lab.flatten()], false, stmts));
                }
                "switch_default" => {
                    groups.push((vec![], true, named_children(g)));
                }
                _ => {}
            }
        }
        let run_from = |me: &mut Self, start: usize, env: &mut Env| {
            for (_, _, stmts) in groups.iter().skip(start) {
                for s in stmts {
                    match me.exec(*s, env) {
                        Flow::Normal => {}
                        _ => return,
                    }
                }
            }
        };
        if let Some(k) = dv.k.clone() {
            let pick = groups
                .iter()
                .position(|(labels, _, _)| labels.iter().any(|l| l.as_ref() == Some(&k)))
                .or_else(|| groups.iter().position(|(_, d, _)| *d));
            if let Some(i) = pick {
                run_from(self, i, env);
            }
            return;
        }
        let before = env.clone();
        let mut acc: Option<Env> = if groups.iter().any(|g| g.1) { None } else { Some(before.clone()) };
        for i in 0..groups.len() {
            let mut e = before.clone();
            run_from(self, i, &mut e);
            acc = Some(match acc {
                Some(a) => Env::join(&a, &e),
                None => e,
            });
        }
        if let Some(a) = acc {
            *env = a;
        }
    }

    /// Assign a value to a pattern / identifier / member / subscript.
    fn bind(&mut self, target: Node<'p>, v: Val, env: &mut Env, ln: u32) {
        // Python: session[...] = value (Flask/Django sessions and session-like stores)
        if self.file().lang == Lang::Python && target.kind() == "subscript" {
            if let Some(o) = target.child_by_field_name("value") {
                let t = text(self.file(), o).to_ascii_lowercase();
                if t.ends_with("session") {
                    let what = format!("{}[...] =", text(self.file(), o));
                    if let Some(ix) = target.child_by_field_name("subscript") {
                        let mut scratch = env.clone();
                        let kv = self.eval(ix, &mut scratch);
                        self.check_sink_val("trust-boundary", &kv, target, &what, None);
                    }
                    self.check_sink_val("trust-boundary", &v, target, &what, None);
                    self.check_sink_val("weak-random", &v, target, &what, None);
                }
            }
        }
        let f = self.file();
        let fi = self.fidx();
        match target.kind() {
            "identifier" | "shorthand_property_identifier_pattern" => {
                let name = text(f, target);
                let mut v = v;
                if v.tainted() {
                    let st = StepR { file: fi, line: ln, note: format!("flows into `{name}`") };
                    v.t = v.t.iter().map(|i| i.with_step(st.clone())).collect();
                    self.secret_named(name, &v, target);
                }
                env.set(name, v);
            }
            "field_access" | "member_expression" | "attribute" => {
                let key = norm(text(f, target));
                let prop = target.child_by_field_name("property").or_else(|| target.child_by_field_name("field")).or_else(|| target.child_by_field_name("attribute"));
                let pname = prop.map(|p| text(f, p)).unwrap_or("");
                if f.lang.is_js() && matches!(pname, "innerHTML" | "outerHTML") {
                    self.check_sink_val("xss", &v, target, &key, None);
                }
                if f.lang.is_js() && pname == "href" && key.contains("location") {
                    self.check_sink_val("open-redirect", &v, target, &key, None);
                }
                if v.tainted() {
                    self.secret_named(pname, &v, target);
                }
                env.set(&key, v.clone());
                // tainting a field taints the object for coarse reads (obj passed whole)
                if let Some(obj) = target.child_by_field_name("object") {
                    let ok = norm(text(f, obj));
                    if v.tainted() && obj.kind() == "identifier" {
                        let mut o = env.get(&ok).cloned().unwrap_or_default();
                        let mut m = match o.coll.as_deref() {
                            Some(Coll::Map { keys, other }) => (keys.clone(), other.clone()),
                            _ => (vec![], Val::default()),
                        };
                        m.0.retain(|(k, _)| k != pname);
                        m.0.push((pname.to_string(), v.clone()));
                        o.coll = Some(Rc::new(Coll::Map { keys: m.0, other: m.1 }));
                        o.is_obj = true;
                        env.set(&ok, o);
                    }
                }
            }
            "array_access" | "subscript_expression" | "subscript" => {
                let obj = target.child_by_field_name("array").or_else(|| target.child_by_field_name("object")).or_else(|| target.child_by_field_name("value"));
                let idx = target.child_by_field_name("index").or_else(|| target.child_by_field_name("subscript"));
                if let Some(obj) = obj {
                    let key = norm(text(f, obj));
                    let iv = idx.map(|i| self.eval(i, env)).unwrap_or_default();
                    let mut o = env.get(&key).cloned().unwrap_or_default();
                    match (o.coll.as_deref().cloned(), iv.k.clone()) {
                        (Some(Coll::Map { mut keys, other }), Some(K::Str(s))) => {
                            keys.retain(|(k, _)| *k != s);
                            keys.push((s, v));
                            o.coll = Some(Rc::new(Coll::Map { keys, other }));
                        }
                        (Some(Coll::List { mut items, exact }), Some(K::Int(i))) if exact && (i as usize) < items.len() && i >= 0 => {
                            items[i as usize] = v;
                            o.coll = Some(Rc::new(Coll::List { items, exact }));
                        }
                        (None, Some(K::Str(s))) if !o.tainted() => {
                            o.coll = Some(Rc::new(Coll::Map { keys: vec![(s, v)], other: Val::default() }));
                        }
                        _ => {
                            let items = v.deep_items();
                            o.add_items(&items);
                        }
                    }
                    if obj.kind() == "identifier" || obj.kind().ends_with("access") || obj.kind() == "member_expression" || obj.kind() == "attribute" {
                        env.set(&key, o);
                    }
                }
            }
            "object_pattern" | "array_pattern" | "tuple_pattern" | "list_pattern" | "pattern_list" | "tuple" | "list" | "expression_list" => {
                let mut names = Vec::new();
                pattern_names(f, target, &mut names);
                let flat = v.flat();
                for nm in names {
                    let key = nm.clone();
                    // destructuring `{ id } = req.query` keeps the field name in the channel
                    let mut item_v = match v.coll.as_deref() {
                        Some(Coll::Map { keys, other }) => keys.iter().find(|(k, _)| *k == key).map(|(_, x)| x.clone()).unwrap_or_else(|| Val::join(other, &Val { t: v.t.clone(), ..Default::default() })),
                        _ => flat.clone(),
                    };
                    if item_v.tainted() {
                        let st = StepR { file: fi, line: ln, note: format!("flows into `{nm}`") };
                        item_v.t = item_v.t.iter().map(|i| i.with_step(st.clone())).collect();
                    }
                    env.set(&nm, item_v);
                }
            }
            "parenthesized_expression" | "as_pattern" => {
                if let Some(c) = named_children(target).into_iter().next() {
                    self.bind(c, v, env, ln);
                }
            }
            _ => {}
        }
    }

    /// A predictable random value stored under a secret-sounding name.
    fn secret_named(&mut self, name: &str, v: &Val, at: Node<'p>) {
        let l = name.to_ascii_lowercase();
        let secretish = ["token", "secret", "password", "passwd", "nonce", "otp", "salt", "apikey", "api_key", "sessionid", "session_id", "csrf", "resetcode", "reset_code"]
            .iter()
            .any(|s| l.contains(s));
        if secretish {
            self.check_sink_val("weak-random", v, at, name, None);
        }
    }

    // ---------------------------------------------------------------- expressions

    pub fn eval(&mut self, n: Node<'p>, env: &mut Env) -> Val {
        self.budget += 1;
        if self.budget > 200_000 {
            return Val::default();
        }
        let f = self.file();
        let fi = self.fidx();
        let lang = f.lang;
        match n.kind() {
            "identifier" => {
                let t = text(f, n);
                if lang.is_js() && t == "undefined" {
                    return Val::konst(K::Null);
                }
                env.get(t).cloned().unwrap_or_default()
            }
            "this" | "self" | "super" => Val::default(),
            "field_access" | "member_expression" | "attribute" => {
                let t = text(f, n);
                if lang == Lang::Python && norm(t) == "request.path" {
                    if let Some(p) = self.frames.last().and_then(|fr| fr.route_path.clone()) {
                        return Val::konst(K::Str(p));
                    }
                }
                if let Some(ch) = rules::source_member(lang, t) {
                    let mut v = Val::default();
                    let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(t), channel: ch, weak: false });
                    v.t.push(Item { src: Src::Real(o), classes: class::INPUT, approx: false, opaque: None, steps: Rc::new(vec![]) });
                    // req.body / req.query as a whole are objects (operator injection)
                    let tn = norm(t);
                    v.is_obj = ["req.body", "req.query", "request.body", "ctx.request.body", "request.json", "request.get_json()"].contains(&tn.as_str())
                        || (lang.is_js() && (tn.starts_with("req.body.") || tn.starts_with("req.query.")));
                    return v;
                }
                // stdlib http.server handler attributes (self.path, self.headers, ...) — tainted only
                // inside a BaseHTTPRequestHandler-family subclass, so bare .path/.headers stay safe.
                if lang == Lang::Python {
                    if let Some(ch) = rules::stdlib_http_handler_member(t) {
                        if in_stdlib_http_handler(f, n) {
                            let mut v = Val::default();
                            let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(t), channel: ch.to_string(), weak: false });
                            v.t.push(Item { src: Src::Real(o), classes: class::INPUT, approx: false, opaque: None, steps: Rc::new(vec![]) });
                            return v;
                        }
                    }
                }
                let key = norm(t);
                if let Some(v) = env.get(&key) {
                    return v.clone();
                }
                if lang.is_js() && (key.starts_with("process.env") || key.starts_with("process.argv")) {
                    return Val::default();
                }
                if lang == Lang::Python && key.starts_with("os.environ") {
                    return Val::default();
                }
                let obj = n.child_by_field_name("object");
                let prop = n.child_by_field_name("property").or_else(|| n.child_by_field_name("field")).or_else(|| n.child_by_field_name("attribute"));
                let pname = prop.map(|p| text(f, p)).unwrap_or("");
                let Some(obj) = obj else { return Val::default() };
                let ov = self.eval(obj, env);
                if pname == "length" {
                    return Val::default();
                }
                if let Some(Coll::Map { keys, other }) = ov.coll.as_deref() {
                    if let Some((_, v)) = keys.iter().find(|(k, _)| k == pname) {
                        return v.clone();
                    }
                    let mut v = other.clone();
                    v.add_items(&ov.t);
                    return v;
                }
                Val { t: ov.t.clone(), is_obj: ov.is_obj && lang.is_js(), ..Default::default() }
            }
            "string_literal" | "character_literal" | "text_block" => Val::konst(K::Str(unquote(text(f, n)))),
            "string" if lang == Lang::Python => {
                let kids = named_children(n);
                if kids.iter().any(|c| c.kind() == "interpolation") {
                    let mut acc = Val::konst(K::Str(String::new()));
                    for c in kids {
                        let part = match c.kind() {
                            "string_content" => Val::konst(K::Str(text(f, c).to_string())),
                            "interpolation" => c.child_by_field_name("expression").or_else(|| named_children(c).into_iter().next()).map(|e| self.eval(e, env)).unwrap_or_default(),
                            _ => continue,
                        };
                        acc = Val::concat(&acc, &part);
                    }
                    acc
                } else {
                    let s: String = kids.iter().filter(|c| c.kind() == "string_content").map(|c| text(f, *c)).collect();
                    Val::konst(K::Str(s))
                }
            }
            "string" => Val::konst(K::Str(unquote(text(f, n)))),
            "template_string" => {
                let mut acc = Val::konst(K::Str(String::new()));
                let t = text(f, n);
                let start = n.start_byte();
                let mut pos = start + 1;
                for c in named_children(n) {
                    if c.kind() == "template_substitution" {
                        let lit = &f.text[pos..c.start_byte()];
                        acc = Val::concat(&acc, &Val::konst(K::Str(lit.to_string())));
                        let e = named_children(c).into_iter().next().map(|e| self.eval(e, env)).unwrap_or_default();
                        acc = Val::concat(&acc, &e);
                        pos = c.end_byte();
                    }
                }
                let end = n.end_byte().saturating_sub(1).max(pos);
                acc = Val::concat(&acc, &Val::konst(K::Str(f.text[pos..end].to_string())));
                let _ = t;
                acc
            }
            "concatenated_string" => {
                let mut acc = Val::konst(K::Str(String::new()));
                for c in named_children(n) {
                    let v = self.eval(c, env);
                    acc = Val::concat(&acc, &v);
                }
                acc
            }
            "decimal_integer_literal" | "integer" | "number" | "hex_integer_literal" => {
                let t = text(f, n).replace('_', "");
                let t = t.trim_end_matches(['L', 'l']);
                match t.parse::<i64>() {
                    Ok(i) => Val::konst(K::Int(i)),
                    Err(_) => Val::default(),
                }
            }
            "decimal_floating_point_literal" | "float" => Val::default(),
            "true" => Val::konst(K::Bool(true)),
            "false" => Val::konst(K::Bool(false)),
            "null_literal" | "null" | "none" | "undefined" => Val::konst(K::Null),
            "parenthesized_expression" | "await_expression" | "as_expression" | "non_null_expression" | "satisfies_expression" | "type_assertion" | "spread_element"
            | "list_splat" | "dictionary_splat" | "expression_statement" | "jsx_expression" | "parenthesized_list_splat" | "keyword_argument" => {
                if n.kind() == "keyword_argument" {
                    return n.child_by_field_name("value").map(|v| self.eval(v, env)).unwrap_or_default();
                }
                let kids = named_children(n);
                let target = kids.iter().rev().find(|c| !c.kind().contains("type")).copied();
                target.map(|c| self.eval(c, env)).unwrap_or_default()
            }
            "cast_expression" => {
                let v = n.child_by_field_name("value").map(|v| self.eval(v, env)).unwrap_or_default();
                let ty = n.child_by_field_name("type").map(|t| text(f, t).to_string()).unwrap_or_default();
                if matches!(ty.as_str(), "int" | "long" | "short" | "byte" | "double" | "float" | "boolean" | "char") && ty != "char" {
                    return Val { k: v.k, ..Default::default() };
                }
                v
            }
            "unary_expression" | "not_operator" => {
                let op = n.child_by_field_name("operator").map(|o| text(f, o)).unwrap_or_else(|| if n.kind() == "not_operator" { "not" } else { "" });
                let arg = n.child_by_field_name("operand").or_else(|| n.child_by_field_name("argument")).or_else(|| named_children(n).into_iter().last());
                let v = arg.map(|a| self.eval(a, env)).unwrap_or_default();
                match op {
                    "!" | "not" => Val { k: v.bool_k().map(|b| K::Bool(!b)), ..Default::default() },
                    "-" => Val { k: v.int_k().map(|i| K::Int(-i)), ..Default::default() },
                    "typeof" | "void" | "~" | "delete" => Val::default(),
                    _ => v,
                }
            }
            "update_expression" | "instanceof_expression" => {
                for c in named_children(n) {
                    self.eval(c, env);
                }
                Val::default()
            }
            "binary_expression" | "binary_operator" | "boolean_operator" | "comparison_operator" => self.eval_binary(n, env),
            "ternary_expression" | "conditional_expression" => {
                let (c, a, b) = if n.kind() == "conditional_expression" && lang == Lang::Python {
                    let k = named_children(n);
                    (k.get(1).copied(), k.first().copied(), k.get(2).copied())
                } else {
                    (n.child_by_field_name("condition"), n.child_by_field_name("consequence"), n.child_by_field_name("alternative"))
                };
                let cv = c.map(|c| self.eval(c, env)).unwrap_or_default();
                match cv.bool_k() {
                    Some(true) => a.map(|a| self.eval(a, env)).unwrap_or_default(),
                    Some(false) => b.map(|b| self.eval(b, env)).unwrap_or_default(),
                    None => {
                        let av = a.map(|a| self.eval(a, env)).unwrap_or_default();
                        let bv = b.map(|b| self.eval(b, env)).unwrap_or_default();
                        Val::join(&av, &bv)
                    }
                }
            }
            "assignment_expression" | "assignment" | "augmented_assignment_expression" | "augmented_assignment" => {
                let Some(left) = n.child_by_field_name("left") else { return Val::default() };
                let right = n.child_by_field_name("right");
                let mut rv = right.map(|r| self.eval(r, env)).unwrap_or_default();
                let op = n.child_by_field_name("operator").map(|o| text(f, o).to_string()).unwrap_or_else(|| {
                    // Java compound assignment: operator token is an anonymous child
                    let mut c = n.walk();
                    let x = n.children(&mut c).find(|c| !c.is_named()).map(|c| text(f, c).to_string()).unwrap_or_default();
                    x
                });
                if op.len() == 2 && op.ends_with('=') && op != "==" {
                    let lv = self.eval(left, env);
                    rv = if op == "+=" { Val::concat(&lv, &rv) } else { Val::join(&lv, &Val { t: rv.t.clone(), ..Default::default() }) };
                } else if op == "??=" || op == "||=" {
                    let lv = self.eval(left, env);
                    rv = Val::join(&lv, &rv);
                }
                if lang == Lang::Python && n.child_by_field_name("type").is_some() && right.is_none() {
                    return Val::default();
                }
                self.bind(left, rv.clone(), env, line(n));
                rv
            }
            "method_invocation" | "call_expression" | "call" | "object_creation_expression" | "new_expression" => self.eval_call(n, env),
            "array_access" | "subscript_expression" | "subscript" => {
                let obj = n.child_by_field_name("array").or_else(|| n.child_by_field_name("object")).or_else(|| n.child_by_field_name("value"));
                let idx = n.child_by_field_name("index").or_else(|| n.child_by_field_name("subscript"));
                let ov = obj.map(|o| self.eval(o, env)).unwrap_or_default();
                if let Some(sl) = idx.filter(|i| i.kind() == "slice") {
                    let parts: Vec<Option<Val>> = {
                        // slice children in order: [start] ':' [stop] [':' step]
                        let mut out: Vec<Option<Val>> = vec![None, None, None];
                        let mut slot = 0;
                        let mut cw = sl.walk();
                        let kids: Vec<Node> = sl.children(&mut cw).collect();
                        for k in kids {
                            if !k.is_named() {
                                if text(f, k) == ":" {
                                    slot += 1;
                                }
                                continue;
                            }
                            if slot < 3 {
                                out[slot] = Some(self.eval(k, env));
                            }
                        }
                        out
                    };
                    if let (Some(sv), None) = (ov.str_k(), &parts[2]) {
                        if ov.t.is_empty() {
                            let chars: Vec<char> = sv.chars().collect();
                            let len = chars.len() as i64;
                            let idx_of = |v: &Option<Val>, d: i64| -> Option<i64> {
                                match v {
                                    None => Some(d),
                                    Some(x) => x.int_k().map(|i| if i < 0 { (len + i).max(0) } else { i.min(len) }),
                                }
                            };
                            if let (Some(a), Some(b)) = (idx_of(&parts[0], 0), idx_of(&parts[1], len)) {
                                let out: String = if a < b { chars[a as usize..b as usize].iter().collect() } else { String::new() };
                                return Val::konst(K::Str(out));
                            }
                        }
                    }
                    let mut v = ov.flat();
                    v.k = None;
                    v.tmpl = None;
                    return v;
                }
                let iv = idx.map(|i| self.eval(i, env)).unwrap_or_default();
                coll_get(&ov, &iv)
            }
            "array_creation_expression" => {
                for d in named_children(n) {
                    if d.kind() == "array_initializer" {
                        return self.eval(d, env);
                    }
                }
                Val { coll: Some(Rc::new(Coll::List { items: vec![], exact: false })), ..Default::default() }
            }
            "array_initializer" | "array" | "list" | "tuple" | "set" | "expression_list" => {
                let mut items = Vec::new();
                for c in named_children(n) {
                    items.push(self.eval(c, env));
                }
                Val { coll: Some(Rc::new(Coll::List { items, exact: true })), ..Default::default() }
            }
            "object" | "dictionary" => {
                let mut keys = Vec::new();
                let mut other = Val::default();
                for c in named_children(n) {
                    match c.kind() {
                        "pair" => {
                            let k = c.child_by_field_name("key").map(|k| unquote(text(f, k))).unwrap_or_default();
                            let v = c.child_by_field_name("value").map(|v| self.eval(v, env)).unwrap_or_default();
                            keys.push((k, v));
                        }
                        "shorthand_property_identifier" => {
                            let k = text(f, c).to_string();
                            let v = env.get(&k).cloned().unwrap_or_default();
                            keys.push((k, v));
                        }
                        _ => {
                            let v = self.eval(c, env);
                            other.add_items(&v.deep_items());
                        }
                    }
                }
                Val { coll: Some(Rc::new(Coll::Map { keys, other })), is_obj: true, ..Default::default() }
            }
            "jsx_attribute" => {
                let kids = named_children(n);
                let name = kids.first().map(|k| text(f, *k)).unwrap_or("");
                let v = kids.get(1).map(|x| self.eval(*x, env)).unwrap_or_default();
                if name == "dangerouslySetInnerHTML" {
                    if let Some(Coll::Map { keys, .. }) = v.coll.as_deref() {
                        if let Some((_, h)) = keys.iter().find(|(k, _)| k == "__html") {
                            let h = h.clone();
                            self.check_sink_val("xss", &h, n, "dangerouslySetInnerHTML", None);
                        }
                    }
                } else if name == "href" || name == "src" {
                    // javascript: URLs in links are XSS only when the whole URL is attacker-controlled
                }
                Val::default()
            }
            k if is_function_kind(lang, k) => Val::default(),
            "class_body" | "class_declaration" | "class" | "comment" | "line_comment" | "block_comment" | "regex" | "type_identifier" | "scoped_type_identifier" | "generic_type"
            | "lambda_expression" | "method_reference" | "class_literal" => Val::default(),
            _ => {
                let mut v = Val::default();
                for c in named_children(n) {
                    if is_function_kind(lang, c.kind()) {
                        continue;
                    }
                    let cv = self.eval(c, env);
                    v.add_items(&cv.deep_items());
                }
                v
            }
        }
    }

    fn eval_binary(&mut self, n: Node<'p>, env: &mut Env) -> Val {
        let f = self.file();
        if n.kind() == "comparison_operator" {
            let kids = named_children(n);
            let vals: Vec<Val> = kids.iter().map(|c| self.eval(*c, env)).collect();
            let op = {
                let mut c = n.walk();
                let x = n.children(&mut c).find(|c| !c.is_named()).map(|c| text(f, c).to_string()).unwrap_or_default();
                x
            };
            if vals.len() == 2 {
                return Val { k: compare(&op, &vals[0], &vals[1]).map(K::Bool), ..Default::default() };
            }
            return Val::default();
        }
        let l = n.child_by_field_name("left");
        let r = n.child_by_field_name("right");
        let op = n.child_by_field_name("operator").map(|o| text(f, o).to_string()).unwrap_or_default();
        let lv = l.map(|x| self.eval(x, env)).unwrap_or_default();
        // short-circuit constant booleans
        if (op == "&&" || op == "and") && lv.bool_k() == Some(false) {
            return Val::konst(K::Bool(false));
        }
        if (op == "||" || op == "or") && lv.bool_k() == Some(true) {
            return Val::konst(K::Bool(true));
        }
        let rv = r.map(|x| self.eval(x, env)).unwrap_or_default();
        match op.as_str() {
            "+" => {
                if let (Some(a), Some(b)) = (lv.int_k(), rv.int_k()) {
                    return Val::konst(K::Int(a.wrapping_add(b)));
                }
                Val::concat(&lv, &rv)
            }
            "-" | "*" | "/" | "%" | "<<" | ">>" | ">>>" | "&" | "|" | "^" | "**" | "//" => {
                if f.lang == Lang::Python && op == "%" && (lv.str_k().is_some() || lv.tmpl.is_some()) {
                    // "..." % (x,) string formatting
                    let mut v = Val::concat(&lv, &rv.flat());
                    v.k = None;
                    return v;
                }
                if let (Some(a), Some(b)) = (lv.int_k(), rv.int_k()) {
                    let x = match op.as_str() {
                        "-" => Some(a.wrapping_sub(b)),
                        "*" => Some(a.wrapping_mul(b)),
                        "/" | "//" => if b != 0 { Some(a / b) } else { None },
                        "%" => if b != 0 { Some(a % b) } else { None },
                        "&" => Some(a & b),
                        "|" => Some(a | b),
                        "^" => Some(a ^ b),
                        "<<" => Some(a.wrapping_shl(b as u32)),
                        ">>" => Some(a >> (b & 63)),
                        _ => None,
                    };
                    return Val { k: x.map(K::Int), ..Default::default() };
                }
                if (op == "&" || op == "|") && (lv.bool_k().is_some() || rv.bool_k().is_some()) {
                    if let (Some(a), Some(b)) = (lv.bool_k(), rv.bool_k()) {
                        return Val::konst(K::Bool(if op == "&" { a && b } else { a || b }));
                    }
                }
                if f.lang == Lang::Python && op == "/" && lv.ty.as_deref() == Some("Path") {
                    // pathlib: base / user_segment
                    let mut v = Val::default();
                    v.add_items(&lv.deep_items());
                    v.add_items(&rv.deep_items());
                    v.ty = lv.ty.clone();
                    return v;
                }
                Val::default()
            }
            "&&" | "and" => match (lv.bool_k(), rv.bool_k()) {
                (Some(true), Some(b)) => Val::konst(K::Bool(b)),
                (_, Some(false)) => Val::konst(K::Bool(false)),
                _ => {
                    if f.lang.is_js() || f.lang == Lang::Python {
                        // value-returning in JS/Python
                        let mut v = Val::default();
                        v.add_items(&rv.t);
                        v
                    } else {
                        Val::default()
                    }
                }
            },
            "||" | "or" | "??" => match (lv.bool_k(), rv.bool_k()) {
                (Some(false), Some(b)) => Val::konst(K::Bool(b)),
                (_, Some(true)) if !(f.lang.is_js() || f.lang == Lang::Python) => Val::konst(K::Bool(true)),
                _ => {
                    if f.lang.is_js() || f.lang == Lang::Python {
                        Val::join(&lv, &rv)
                    } else {
                        Val::default()
                    }
                }
            },
            "==" | "!=" | "===" | "!==" | "<" | ">" | "<=" | ">=" | "in" | "not in" | "is" | "is not" | "instanceof" => {
                Val { k: compare(&op, &lv, &rv).map(K::Bool), ..Default::default() }
            }
            _ => Val::join(&lv, &rv),
        }
    }

    fn eval_call(&mut self, n: Node<'p>, env: &mut Env) -> Val {
        let f = self.file();
        let fi = self.fidx();
        let lang = f.lang;
        let is_new = matches!(n.kind(), "object_creation_expression" | "new_expression");
        // ---- decompose callee
        let (recv_node, name, full): (Option<Node>, String, String) = match n.kind() {
            "method_invocation" => {
                let obj = n.child_by_field_name("object");
                let nm = n.child_by_field_name("name").map(|x| text(f, x).to_string()).unwrap_or_default();
                let full = match obj {
                    Some(o) => format!("{}.{}", norm(text(f, o)), nm),
                    None => nm.clone(),
                };
                (obj, nm, full)
            }
            "object_creation_expression" => {
                let ty = n.child_by_field_name("type").map(|t| text(f, t).to_string()).unwrap_or_default();
                let simple = rules::simple_type(&ty).to_string();
                (None, simple, norm(&ty))
            }
            _ => {
                let fnode = n.child_by_field_name("function").or_else(|| n.child_by_field_name("constructor"));
                match fnode {
                    Some(fnode) if matches!(fnode.kind(), "member_expression" | "attribute") => {
                        let obj = fnode.child_by_field_name("object");
                        let p = fnode.child_by_field_name("property").or_else(|| fnode.child_by_field_name("attribute"));
                        (obj, p.map(|p| text(f, p).to_string()).unwrap_or_default(), norm(text(f, fnode)))
                    }
                    Some(fnode) => {
                        let t = norm(text(f, fnode));
                        (None, t.rsplit('.').next().unwrap_or(&t).to_string(), t)
                    }
                    None => (None, String::new(), String::new()),
                }
            }
        };
        let recv_text = recv_node.map(|r| norm(text(f, r))).unwrap_or_default();

        // ---- evaluate receiver and arguments
        let recv_val = match recv_node {
            Some(r) => self.eval(r, env),
            None => Val::default(),
        };
        let args_node = n.child_by_field_name("arguments");
        let mut args: Vec<(Node, Val)> = Vec::new();
        let mut kwargs: Vec<(String, String)> = Vec::new();
        let mut kwvals: Vec<(String, Val)> = Vec::new();
        if let Some(an) = args_node {
            for a in named_children(an) {
                if a.kind() == "keyword_argument" {
                    let k = a.child_by_field_name("name").map(|x| text(f, x).to_string()).unwrap_or_default();
                    let vnode = a.child_by_field_name("value");
                    let vt = vnode.map(|x| text(f, x).to_string()).unwrap_or_default();
                    let v = vnode.map(|x| self.eval(x, env)).unwrap_or_default();
                    kwargs.push((k.clone(), vt));
                    kwvals.push((k, v));
                    continue;
                }
                if lang.is_js() && a.kind() == "object" {
                    for p in named_children(a) {
                        if p.kind() == "pair" {
                            if let (Some(k), Some(v)) = (p.child_by_field_name("key"), p.child_by_field_name("value")) {
                                kwargs.push((unquote(text(f, k)), text(f, v).to_string()));
                            }
                        }
                    }
                }
                let v = self.eval(a, env);
                args.push((a, v));
            }
        }
        let recv_ty_owned: Option<String> = recv_val.ty.as_deref().map(|s| s.to_string());
        let ci = CallInfo {
            lang,
            name: &name,
            full: &full,
            recv: &recv_text,
            recv_ty: recv_ty_owned.as_deref(),
            is_new,
            nargs: args.len(),
            kwargs: &kwargs,
            file: &f.text,
        };
        let first_lit = args.first().and_then(|(_, v)| v.str_k().map(|s| s.to_string()));

        // ---- pattern checks on constant arguments (weak crypto / hash)
        if let Some(alg) = &first_lit {
            if let Some(rule) = rules::crypto_check(&ci, alg) {
                self.pattern_hit(rule, n, format!("`{}(\"{}\")`", full, alg));
            }
        }
        if lang == Lang::Python && (full == "hashlib.md5" || full == "hashlib.sha1") && !kwargs.iter().any(|(k, v)| k == "usedforsecurity" && v == "False") {
            self.pattern_hit("weak-hash", n, format!("`{full}()`"));
        }
        if lang == Lang::Java && name == "setSecure" && args.first().and_then(|(_, v)| v.bool_k()) == Some(false) {
            self.pattern_hit("insecure-cookie", n, format!("`{}.setSecure(false)`", recv_text));
        }
        if lang.is_js() && name == "cookie" && kwargs.iter().any(|(k, v)| k == "secure" && v == "false") {
            self.pattern_hit("insecure-cookie", n, "`secure: false`".into());
        }
        if lang == Lang::Python && name == "set_cookie" && kwargs.iter().any(|(k, v)| k == "secure" && v == "False") {
            self.pattern_hit("insecure-cookie", n, "`secure=False`".into());
        }

        // ---- secret-context sinks for predictable randomness
        let secret_arg = match lang {
            Lang::Java if is_new && name == "Cookie" => Some(1),
            Lang::Java if (name == "setAttribute" || name == "putValue") && (recv_text.contains("ession") || recv_ty_owned.as_deref().map_or(false, |t| t.contains("Session"))) => Some(1),
            Lang::Python if name == "set_cookie" => Some(1),
            _ if lang.is_js() && name == "cookie" && recv_text.ends_with("res") => Some(1),
            _ => None,
        };
        if let Some(i) = secret_arg {
            if let Some((a, v)) = args.get(i) {
                let v = v.clone();
                self.check_sink_val("weak-random", &v, *a, &full, None);
            }
        }

        if lang == Lang::Python
            && recv_val.ty.as_deref() == Some("Path")
            && matches!(name.as_str(), "exists" | "open" | "read_text" | "read_bytes" | "write_text" | "write_bytes" | "unlink" | "mkdir" | "rmdir" | "touch" | "is_file" | "is_dir" | "stat" | "iterdir" | "rename" | "replace")
        {
            let v = recv_val.clone();
            self.check_sink_val("path-traversal", &v, n, &full, None);
        }

        // ---- sinks
        for sm in rules::sinks(&ci) {
            for (i, (a, v)) in args.iter().enumerate() {
                if !sm.args.has(i) {
                    continue;
                }
                if sm.object_only && !v.is_obj {
                    continue;
                }
                if sm.rule == "xss" && lang.is_js() && v.is_obj && v.coll.is_some() {
                    continue; // res.send({...}) is JSON
                }
                let mut v = v.clone();
                if sm.rule == "command-injection" && lang == Lang::Python && !ci.kwargs.iter().any(|(k, x)| k == "shell" && x == "True") {
                    // argv list without a shell: only the program name matters
                    if let Some(Coll::List { items, exact: true }) = v.coll.as_deref() {
                        v = items.first().cloned().unwrap_or_default();
                    } else if a.kind() == "list" {
                        continue;
                    }
                }
                self.check_sink_val(sm.rule, &v, n, &full, Some(*a));
            }
            // Python subprocess(..., shell=True) with keyword `args=`
            for (k, v) in &kwvals {
                if k == "args" || k == "cmd" {
                    let v = v.clone();
                    self.check_sink_val(sm.rule, &v, n, &full, None);
                }
            }
        }

        // The result of a query/command/file/lookup sink comes from the database, the OS or the
        // file system, not from the string we passed in: it does not carry that string's taint.
        if rules::sinks(&ci).iter().any(|sm| {
            matches!(sm.rule, "sql-injection" | "command-injection" | "path-traversal" | "ldap-injection" | "xpath-injection" | "ssrf" | "template-injection" | "nosql-injection")
        }) {
            let mut v = Val::default();
            v.ty = result_type(lang, &name, &full, &recv_text, recv_ty_owned.as_deref());
            if is_new {
                v.ty = Some(Rc::from(full.as_str()));
            }
            return v;
        }

        // ---- out-parameter sources: java.util.Random.nextBytes(buf) fills `buf` with predictable bytes
        if lang == Lang::Java && name == "nextBytes" && args.len() == 1 {
            let rt = recv_ty_owned.as_deref().unwrap_or("");
            let rtext = recv_text.as_str();
            let insecure = (rt.ends_with("Random") && !rt.contains("Secure")) || (rtext.contains("Random") && !rtext.contains("Secure") && rtext.starts_with("new"));
            if insecure && args[0].0.kind() == "identifier" {
                let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(text(f, n)), channel: "java.util.Random".into(), weak: true });
                let mut v = args[0].1.clone();
                v.t.push(Item { src: Src::Real(o), classes: class::SECRET_CTX, approx: false, opaque: None, steps: Rc::new(vec![]) });
                self.bind(args[0].0, v, env, line(n));
                return Val::default();
            }
        }

        // ---- sources
        if let Some(src) = rules::source_call(&ci, first_lit.as_deref()) {
            let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(text(f, n)), channel: src.channel, weak: src.weak_random });
            let classes = if src.weak_random { class::SECRET_CTX } else { class::INPUT };
            let mut v = Val::default();
            v.t.push(Item { src: Src::Real(o), classes, approx: false, opaque: None, steps: Rc::new(vec![]) });
            if matches!(name.as_str(), "getParameterMap" | "get_json" | "getCookies" | "getParameterValues") {
                v.is_obj = true;
            }
            return v;
        }

        // ---- sanitizers
        if let Some(mask) = rules::sanitizer(&ci) {
            let mut v = Val::default();
            for (_, a) in &args {
                v.add_items(&a.deep_items());
            }
            if args.is_empty() {
                v.add_items(&recv_val.deep_items());
            }
            return v.strip(mask);
        }

        // ---- library models: properties, collections, strings, builders
        if let Some(v) = self.model_call(&ci, n, recv_node, &recv_val, &args, env) {
            return v;
        }

        // ---- first-party function summaries
        if !full.is_empty() {
            if let Some(v) = self.apply_summary(&ci, n, recv_node.is_some(), &args) {
                return v;
            }
        }

        if rules::safe_result(&ci) {
            // no taint, but keep the type (response.getWriter() is still an HTML writer)
            let mut v = Val::default();
            v.ty = result_type(lang, &name, &full, &recv_text, recv_ty_owned.as_deref());
            return v;
        }

        // ---- unknown call: result carries the taint of receiver and arguments
        let mut v = Val::default();
        v.add_items(&recv_val.deep_items());
        for (_, a) in &args {
            v.add_items(&a.deep_items());
        }
        for (_, a) in &kwvals {
            v.add_items(&a.deep_items());
        }
        v.is_obj = recv_val.is_obj && lang.is_js() && matches!(name.as_str(), "parse");
        v = v.approx(&format!("{}()", if full.len() > 60 { &name } else { &full }));
        v.ty = result_type(lang, &name, &full, &recv_text, recv_ty_owned.as_deref());
        if is_new {
            v.ty = Some(Rc::from(full.as_str()));
        }
        // methods that write their argument into the receiver
        if v.tainted() && recv_node.is_some() && matches!(name.as_str(), "append" | "insert" | "push" | "unshift" | "add" | "addAll" | "put" | "putAll" | "set" | "write" | "update" | "extend" | "concat" | "setValue" | "addElement") {
            if let Some(r) = recv_node {
                if matches!(r.kind(), "identifier" | "field_access" | "member_expression" | "attribute") {
                    let key = norm(text(f, r));
                    let mut rv = env.get(&key).cloned().unwrap_or_default();
                    rv.add_items(&v.t);
                    env.set(&key, rv);
                }
            }
        }
        v
    }

    /// Precise models for the library calls that decide most false positives.
    fn model_call(&mut self, ci: &CallInfo, n: Node<'p>, recv_node: Option<Node<'p>>, recv: &Val, args: &[(Node<'p>, Val)], env: &mut Env) -> Option<Val> {
        let f = self.file();
        let name = ci.name;
        let a0 = args.first().map(|x| &x.1);
        let a1 = args.get(1).map(|x| &x.1);
        let recv_key = recv_node.filter(|r| matches!(r.kind(), "identifier" | "field_access" | "member_expression" | "attribute")).map(|r| norm(text(f, r)));
        let lang = ci.lang;
        // properties files
        if name == "getProperty" && lang == Lang::Java {
            if let Some(k) = a0.and_then(|v| v.str_k()) {
                if let Some(v) = self.prog.props.get(k) {
                    return Some(Val::konst(K::Str(v.clone())));
                }
                if let Some(d) = a1.and_then(|v| v.str_k()) {
                    return Some(Val::konst(K::Str(d.to_string())));
                }
            }
            return Some(Val::default());
        }
        if lang == Lang::Java && ci.is_new {
            match name {
                "HashMap" | "LinkedHashMap" | "TreeMap" | "Hashtable" | "ConcurrentHashMap" | "Properties" if args.is_empty() => {
                    return Some(Val { coll: Some(Rc::new(Coll::Map { keys: vec![], other: Val::default() })), ty: Some(Rc::from(name)), ..Default::default() })
                }
                "ArrayList" | "LinkedList" | "Vector" | "ArrayDeque" | "HashSet" | "LinkedHashSet" | "TreeSet" | "Stack" if args.is_empty() || a0.map_or(false, |v| v.int_k().is_some()) => {
                    return Some(Val { coll: Some(Rc::new(Coll::List { items: vec![], exact: true })), ty: Some(Rc::from(name)), ..Default::default() })
                }
                "StringBuilder" | "StringBuffer" | "String" => {
                    let mut v = match a0 {
                        Some(x) if x.int_k().is_some() && name != "String" => Val::konst(K::Str(String::new())),
                        Some(x) => {
                            let mut y = x.flat();
                            y.k = x.k.clone();
                            y.tmpl = x.tmpl.clone();
                            if name == "String" && args.len() > 1 {
                                y.k = None;
                                y.tmpl = None;
                            }
                            y
                        }
                        None => Val::konst(K::Str(String::new())),
                    };
                    if name != "String" {
                        v.ty = Some(Rc::from(name));
                    }
                    return Some(v);
                }
                _ => {}
            }
        }
        if lang.is_js() && ci.is_new && (name == "Map" || name == "Set") && args.is_empty() {
            return Some(Val { coll: Some(Rc::new(Coll::Map { keys: vec![], other: Val::default() })), ..Default::default() });
        }
        if lang == Lang::Python && (ci.full == "dict" || ci.full == "list") && args.is_empty() {
            return Some(if ci.full == "dict" {
                Val { coll: Some(Rc::new(Coll::Map { keys: vec![], other: Val::default() })), is_obj: true, ..Default::default() }
            } else {
                Val { coll: Some(Rc::new(Coll::List { items: vec![], exact: true })), ..Default::default() }
            });
        }
        if lang == Lang::Python && matches!(ci.full, "make_response" | "flask.make_response") {
            // make_response(body) or make_response((body, status, headers)): headers are not the HTML body
            let body = match a0.and_then(|v| v.coll.as_deref()) {
                Some(Coll::List { items, exact: true }) => items.first().cloned().unwrap_or_default(),
                _ => a0.cloned().unwrap_or_default(),
            };
            let mut v = Val::default();
            v.add_items(&body.deep_items());
            return Some(v);
        }
        if lang == Lang::Python && matches!(ci.full, "os.getenv" | "os.environ.get") {
            return Some(Val::default());
        }
        if lang == Lang::Python && matches!(ci.full, "pathlib.Path" | "Path" | "pathlib.PurePath" | "PurePath" | "pathlib.PosixPath" | "PosixPath") {
            let mut v = Val::default();
            for (_, a) in args {
                v.add_items(&a.deep_items());
            }
            v.ty = Some(Rc::from("Path"));
            return Some(v);
        }
        if lang == Lang::Python && matches!(ci.full, "configparser.ConfigParser" | "ConfigParser" | "configparser.RawConfigParser" | "RawConfigParser") {
            return Some(Val { coll: Some(Rc::new(Coll::Map { keys: vec![], other: Val::default() })), ty: Some(Rc::from("ConfigParser")), ..Default::default() });
        }
        if lang == Lang::Python && matches!(ci.full, "io.StringIO" | "StringIO" | "io.BytesIO" | "BytesIO") {
            let mut v = a0.cloned().unwrap_or_else(|| Val::konst(K::Str(String::new())));
            v.ty = Some(Rc::from("StringBuilder"));
            return Some(v);
        }
        // configparser: set(section, key, value) / get(section, key[, fallback])
        if recv.ty.as_deref() == Some("ConfigParser") {
            if let Some(Coll::Map { keys, other }) = recv.coll.as_deref() {
                let ck = |i: usize| -> Option<String> { Some(format!("{}\u{0}{}", args.get(i)?.1.str_k()?, args.get(i + 1)?.1.str_k()?)) };
                match name {
                    "set" if args.len() == 3 => {
                        let mut keys = keys.clone();
                        let mut other = other.clone();
                        let v = args[2].1.clone();
                        match ck(0) {
                            Some(k) => {
                                keys.retain(|(x, _)| *x != k);
                                keys.push((k, v));
                            }
                            None => other.add_items(&v.deep_items()),
                        }
                        let mut nv = recv.clone();
                        nv.coll = Some(Rc::new(Coll::Map { keys, other }));
                        if let Some(k) = &recv_key {
                            env.set(k, nv);
                        }
                        return Some(Val::default());
                    }
                    "get" if args.len() >= 2 => {
                        return Some(match ck(0) {
                            Some(k) => keys.iter().find(|(x, _)| *x == k).map(|(_, v)| v.clone()).unwrap_or_else(|| other.clone()),
                            None => recv.flat(),
                        });
                    }
                    _ => {}
                }
            }
        }
        // ---- collection operations on a modelled receiver
        if let Some(c) = recv.coll.as_deref() {
            let set_recv = |env: &mut Env, nv: Val| {
                if let Some(k) = &recv_key {
                    env.set(k, nv);
                }
            };
            match (c, name) {
                (Coll::Map { keys, other }, "put" | "set" | "setdefault") if args.len() >= 2 => {
                    let mut keys = keys.clone();
                    let mut other = other.clone();
                    let v = args[1].1.clone();
                    match args[0].1.str_k() {
                        Some(k) => {
                            keys.retain(|(x, _)| x != k);
                            keys.push((k.to_string(), v));
                        }
                        None => other.add_items(&v.deep_items()),
                    }
                    let mut nv = recv.clone();
                    nv.coll = Some(Rc::new(Coll::Map { keys, other }));
                    set_recv(env, nv);
                    return Some(Val::default());
                }
                (Coll::Map { keys, other }, "get" | "getOrDefault" | "remove" | "pop" | "getProperty") if !args.is_empty() => {
                    let mut out = match args[0].1.str_k() {
                        Some(k) => keys.iter().find(|(x, _)| x == k).map(|(_, v)| v.clone()).unwrap_or_else(|| {
                            let mut d = args.get(1).map(|x| x.1.clone()).unwrap_or_default();
                            d.add_items(&other.t);
                            d
                        }),
                        None => Val { t: recv.deep_items(), ..Default::default() },
                    };
                    out.add_items(&recv.t);
                    if (name == "get" || name == "pop" || name == "getOrDefault") && lang != Lang::Java {
                        if let Some(d) = args.get(1) {
                            if !keys.iter().any(|(x, _)| Some(x.as_str()) == args[0].1.str_k()) {
                                out = Val::join(&out, &d.1);
                            }
                        }
                    }
                    return Some(out);
                }
                (Coll::Map { .. }, "keySet" | "values" | "entrySet" | "keys" | "items") => return Some(recv.flat()),
                (Coll::List { items, exact }, "add" | "push" | "append" | "addLast" | "offer" | "addElement") if !args.is_empty() => {
                    let mut items = items.clone();
                    let mut exact = *exact;
                    if args.len() == 2 && lang == Lang::Java {
                        match args[0].1.int_k() {
                            Some(i) if exact && (i as usize) <= items.len() => items.insert(i as usize, args[1].1.clone()),
                            _ => {
                                exact = false;
                                items.push(args[1].1.clone());
                            }
                        }
                    } else {
                        items.push(args[0].1.clone());
                    }
                    let mut nv = recv.clone();
                    nv.coll = Some(Rc::new(Coll::List { items, exact }));
                    set_recv(env, nv);
                    return Some(Val::konst(K::Bool(true)));
                }
                (Coll::List { items, exact }, "remove" | "pop" | "removeFirst" | "poll" | "shift") => {
                    let mut items = items.clone();
                    let mut exact = *exact;
                    let idx = match (name, a0.and_then(|v| v.int_k())) {
                        ("remove", Some(i)) | ("pop", Some(i)) => Some(if i < 0 { items.len() as i64 + i } else { i }),
                        ("pop", None) if args.is_empty() => Some(items.len() as i64 - 1),
                        ("removeFirst" | "poll" | "shift", _) => Some(0),
                        _ => None,
                    };
                    let out;
                    match idx {
                        Some(i) if exact && i >= 0 && (i as usize) < items.len() => out = items.remove(i as usize),
                        _ => {
                            out = recv.flat();
                            exact = false;
                        }
                    }
                    let mut nv = recv.clone();
                    nv.coll = Some(Rc::new(Coll::List { items, exact }));
                    set_recv(env, nv);
                    return Some(out);
                }
                (Coll::List { .. }, "get" | "elementAt" | "peek" | "getFirst" | "getLast" | "at") => {
                    let i = match name {
                        "getFirst" | "peek" => Some(0),
                        "getLast" => None,
                        _ => a0.and_then(|v| v.int_k()),
                    };
                    return Some(coll_get(recv, &i.map(|i| Val::konst(K::Int(i))).unwrap_or_default()));
                }
                (Coll::List { .. }, "toArray" | "iterator" | "stream" | "listIterator" | "toList" | "slice" | "copy" | "subList") => {
                    return Some(Val { coll: recv.coll.clone(), t: recv.t.clone(), ..Default::default() });
                }
                (Coll::List { .. }, "join") => {
                    let mut v = recv.flat();
                    v.tmpl = None;
                    return Some(v);
                }
                (_, "size" | "isEmpty" | "contains" | "containsKey" | "indexOf" | "length") => return Some(Val::default()),
                (_, "clear") => {
                    let mut nv = recv.clone();
                    nv.coll = Some(Rc::new(match c {
                        Coll::Map { .. } => Coll::Map { keys: vec![], other: Val::default() },
                        Coll::List { .. } => Coll::List { items: vec![], exact: true },
                    }));
                    nv.t.clear();
                    set_recv(env, nv);
                    return Some(Val::default());
                }
                _ => {}
            }
        }
        // ---- builders
        let is_builder = recv.ty.as_deref().map_or(false, |t| t.ends_with("StringBuilder") || t.ends_with("StringBuffer"));
        if is_builder {
            match name {
                "getvalue" => {
                    let mut v = recv.clone();
                    v.ty = None;
                    return Some(v);
                }
                "append" | "write" => {
                    let mut nv = Val::concat(recv, a0.unwrap_or(&Val::default()));
                    nv.ty = recv.ty.clone();
                    if let Some(k) = &recv_key {
                        env.set(k, nv.clone());
                    }
                    return Some(nv);
                }
                "insert" | "replace" | "reverse" | "deleteCharAt" | "delete" | "setCharAt" => {
                    let mut nv = recv.clone();
                    nv.k = None;
                    nv.tmpl = None;
                    for (_, a) in args.iter().skip(if name == "replace" { 2 } else { 1 }) {
                        nv.add_items(&a.deep_items());
                    }
                    if let Some(k) = &recv_key {
                        env.set(k, nv.clone());
                    }
                    return Some(nv);
                }
                "toString" => {
                    let mut v = recv.clone();
                    v.ty = None;
                    return Some(v);
                }
                "length" => return Some(Val::default()),
                _ => {}
            }
        }
        // ---- string methods with constant folding
        let string_recv = recv.str_k().is_some() || recv.tmpl.is_some() || recv.ty.as_deref().map_or(false, |t| t == "String" || t == "java.lang.String");
        match name {
            "charAt" if lang == Lang::Java => {
                if let (Some(s), Some(i)) = (recv.str_k(), a0.and_then(|v| v.int_k())) {
                    if let Some(c) = s.chars().nth(i as usize) {
                        return Some(Val::konst(K::Str(c.to_string())));
                    }
                }
                return Some(Val { t: recv.t.clone(), ..Default::default() });
            }
            "toString" | "valueOf" | "toCharArray" | "getBytes" | "intern" | "trim" | "strip" | "toLowerCase" | "toUpperCase" | "lower" | "upper" | "encode" | "decode"
                if string_recv || (name == "valueOf" && ci.full.starts_with("String")) =>
            {
                let src = if name == "valueOf" && ci.full.starts_with("String") { a0.cloned().unwrap_or_default() } else { recv.clone() };
                let mut v = src.flat();
                v.k = src.str_k().map(|s| K::Str(match name {
                    "toLowerCase" | "lower" => s.to_lowercase(),
                    "toUpperCase" | "upper" => s.to_uppercase(),
                    "trim" | "strip" => s.trim().to_string(),
                    _ => s.to_string(),
                }));
                v.tmpl = if matches!(name, "toString" | "valueOf" | "intern") { src.tmpl.clone() } else { None };
                return Some(v);
            }
            "equals" | "equalsIgnoreCase" if lang == Lang::Java => {
                if let (Some(x), Some(y)) = (recv.str_k(), a0.and_then(|v| v.str_k())) {
                    return Some(Val::konst(K::Bool(if name == "equals" { x == y } else { x.eq_ignore_ascii_case(y) })));
                }
                return Some(Val::default());
            }
            "format" if ci.full.ends_with("String.format") || (lang == Lang::Python && string_recv) => {
                let mut v = Val::default();
                for (_, a) in args {
                    v.add_items(&a.deep_items());
                }
                v.add_items(&recv.t);
                if lang == Lang::Python {
                    let mut t = recv.tmpl.clone().unwrap_or_default();
                    if v.tainted() {
                        t.push(Part::Hole);
                    }
                    v.tmpl = Some(t);
                }
                return Some(v);
            }
            "split" if string_recv || recv.tainted() => {
                let el = recv.flat();
                let k = recv.str_k().map(|s| s.to_string());
                if let (Some(s), Some(sep)) = (k, a0.and_then(|v| v.str_k())) {
                    let items = s.split(sep).map(|p| Val::konst(K::Str(p.to_string()))).collect();
                    return Some(Val { coll: Some(Rc::new(Coll::List { items, exact: true })), ..Default::default() });
                }
                return Some(Val { coll: Some(Rc::new(Coll::List { items: vec![el], exact: false })), ..Default::default() });
            }
            "substring" | "substr" | "slice" | "replace" | "replaceAll" | "replaceFirst" | "concat" | "repeat" | "padStart" | "padEnd" | "trimStart" | "trimEnd" if string_recv || recv.tainted() => {
                let mut v = recv.flat();
                if matches!(name, "replace" | "replaceAll" | "replaceFirst") {
                    if let Some((_, r)) = args.get(1) {
                        v.add_items(&r.deep_items());
                    }
                    // replace("'", "&apos;") / replace("..", "") removes the character everywhere (replace/replaceAll);
                    // replace("'", "''") keeps it, so doubling-style escaping is not trusted
                    // every-occurrence forms only: Python str.replace(x, y), Java String.replace, JS replaceAll
                    let all = match lang {
                        Lang::Python => name == "replace" && args.len() == 2,
                        Lang::Java => name == "replace",
                        _ => name == "replaceAll",
                    };
                    if lang.is_js() && name == "replace" {
                        if let (Some((rn, _)), Some(y)) = (args.first(), args.get(1).and_then(|a| a.1.str_k())) {
                            if rn.kind() == "regex" {
                                let pat = rn.child_by_field_name("pattern").map(|p| text(f, p).to_string()).unwrap_or_default();
                                let flags = rn.child_by_field_name("flags").map(|p| text(f, p).to_string()).unwrap_or_default();
                                if let Some(lit) = plain_regex_literal(&pat) {
                                    if flags.contains('g') && !lit.is_empty() && !y.contains(lit.as_str()) {
                                        v = v.strip(reject_mask(&lit));
                                    }
                                }
                            }
                        }
                    }
                    if all {
                        if let (Some(x), Some(y)) = (a0.and_then(|v| v.str_k()), args.get(1).and_then(|a| a.1.str_k())) {
                            if !x.is_empty() && !y.contains(x) {
                                v = v.strip(reject_mask(x));
                            }
                        }
                    }
                } else if name == "concat" {
                    for (_, a) in args {
                        v.add_items(&a.deep_items());
                    }
                    let mut c = recv.clone();
                    for (_, a) in args {
                        c = Val::concat(&c, a);
                    }
                    return Some(c);
                }
                v.k = None;
                return Some(v);
            }
            "join" if ci.full.ends_with("String.join") || (lang == Lang::Python && string_recv) => {
                let mut v = Val::default();
                for (_, a) in args {
                    v.add_items(&a.deep_items());
                }
                return Some(v);
            }
            _ => {}
        }
        let _ = n;
        None
    }

    fn apply_summary(&mut self, ci: &CallInfo, n: Node<'p>, has_recv: bool, args: &[(Node<'p>, Val)]) -> Option<Val> {
        let f = self.file();
        let fi = self.fidx();
        let name = ci.name.to_string();
        if name.is_empty() {
            return None;
        }
        // receivers that are clearly library objects are not resolved to user code
        if has_recv && f.lang == Lang::Java && library_typed(self.prog, ci.recv_ty) {
            return None;
        }
        let arity = args.len();
        let mut cands: Vec<FnRef> = Vec::new();
        for ar in [arity, arity + 1] {
            if let Some(v) = self.prog.fn_index.get(&(name.clone(), ar)) {
                let same: Vec<FnRef> = v.iter().copied().filter(|r| r.file == fi).collect();
                if !same.is_empty() {
                    cands = same;
                    break;
                }
                let limit = if f.lang == Lang::Java { 4 } else { 1 };
                if v.len() <= limit && ar == arity {
                    cands = v.clone();
                }
            }
            if !cands.is_empty() {
                break;
            }
        }
        if cands.is_empty() {
            return None;
        }
        let mut out: Option<Val> = None;
        let ln = line(n);
        for r in cands {
            let Some(s) = self.summary(r) else { continue };
            let callee_file = &self.prog.files[r.file];
            let Some(node) = find_fn_node(callee_file, r) else { continue };
            let params = function_params(callee_file, node);
            let offset = if has_recv && params.first().map_or(false, |p| p.name == "self" || p.name == "cls") { 1 } else { 0 };
            let arg_for = |pi: usize| -> Option<&Val> { pi.checked_sub(offset).and_then(|ai| args.get(ai)).map(|x| &x.1) };
            let call_step = StepR { file: fi, line: ln, note: format!("passed to `{}()`", name) };
            // return value
            let mut v = Val::default();
            for it in &s.ret.t {
                match &it.src {
                    Src::Real(_) => v.add_items(&[it.with_step(call_step.clone())]),
                    Src::Param(pi) => {
                        if let Some(av) = arg_for(*pi) {
                            for a in av.deep_items() {
                                let classes = a.classes & it.classes;
                                if classes == 0 {
                                    continue;
                                }
                                let mut steps = (*a.steps).clone();
                                steps.push(call_step.clone());
                                steps.extend(it.steps.iter().cloned());
                                v.add_items(&[Item { src: a.src.clone(), classes, approx: a.approx || it.approx, opaque: a.opaque.clone().or(it.opaque.clone()), steps: Rc::new(steps) }]);
                            }
                        }
                    }
                }
            }
            if s.ret.t.is_empty() {
                v.k = s.ret.k.clone();
            }
            v.is_obj = s.ret.is_obj;
            // sinks inside the callee reached by our arguments
            for h in &s.hits {
                let Some(it) = &h.item else { continue };
                let Src::Param(pi) = it.src else { continue };
                let Some(av) = arg_for(pi) else { continue };
                let rclass = rules::rule(h.rule).class;
                for a in av.deep_items() {
                    if a.classes & it.classes & rclass == 0 {
                        continue;
                    }
                    let mut steps = (*a.steps).clone();
                    steps.push(call_step.clone());
                    steps.extend(it.steps.iter().cloned());
                    let item = Item { src: a.src.clone(), classes: a.classes & it.classes, approx: a.approx || it.approx, opaque: a.opaque.clone().or(it.opaque.clone()), steps: Rc::new(steps) };
                    let mut nh = h.clone();
                    nh.item = Some(item);
                    nh.tmpl = None;
                    self.frames.last_mut().unwrap().hits.push(nh);
                }
            }
            out = Some(match out {
                Some(o) => Val::join(&o, &v),
                None => v,
            });
        }
        out
    }

    fn pattern_hit(&mut self, rule: &'static str, n: Node<'p>, detail: String) {
        let fi = self.fidx();
        // the enclosing function (or the whole file for top-level code) is the context
        let mut scope = n;
        while let Some(p) = scope.parent() {
            scope = p;
            if is_function_kind(self.file().lang, p.kind()) {
                break;
            }
        }
        if rule == "weak-hash" && !security_context(text(self.file(), scope)) {
            // MD5/SHA-1 for cache keys, ids, checksums and dedupe is not a vulnerability
            return;
        }
        let h = Hit { rule, file: fi, line: line(n), col: n.start_position().column as u32 + 1, end_line: n.end_position().row as u32 + 1, sink: detail.clone(), item: None, tmpl: None, detail: Some(detail) };
        self.frames.last_mut().unwrap().hits.push(h);
    }

    fn check_sink_val(&mut self, rule: &'static str, v: &Val, at: Node<'p>, sink: &str, _arg: Option<Node<'p>>) {
        let rc = rules::rule(rule).class;
        let fi = self.fidx();
        for it in v.deep_items() {
            if it.classes & rc == 0 {
                continue;
            }
            let weak = matches!(&it.src, Src::Real(o) if o.weak);
            if rule == "ssrf" && matches!(&it.src, Src::Real(o) if o.expr.starts_with("location") || o.expr.starts_with("window.location") || o.expr.starts_with("document.")) {
                continue;
            }
            if (rule == "weak-random") != weak && matches!(it.src, Src::Real(_)) {
                continue;
            }
            let h = Hit {
                rule,
                file: fi,
                line: line(at),
                col: at.start_position().column as u32 + 1,
                end_line: at.end_position().row as u32 + 1,
                sink: sink.to_string(),
                item: Some(it.clone()),
                tmpl: v.tmpl.clone(),
                detail: None,
            };
            self.frames.last_mut().unwrap().hits.push(h);
        }
    }
}

/// `\.\.` -> `..`: a regex that matches exactly one literal string (escaped metacharacters only).
fn plain_regex_literal(p: &str) -> Option<String> {
    let mut out = String::new();
    let mut it = p.chars();
    while let Some(c) = it.next() {
        match c {
            '\\' => {
                let n = it.next()?;
                if n.is_alphanumeric() {
                    return None; // \d, \w, \s ... are classes
                }
                out.push(n);
            }
            '.' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '^' | '$' => return None,
            _ => out.push(c),
        }
    }
    Some(out)
}

/// Words near a hash call that mean the digest protects something (passwords, tokens, signatures).
fn security_context(src: &str) -> bool {
    const WORDS: [&str; 18] = [
        "password", "passwd", "pwd", "secret", "token", "auth", "signature", "hmac", "credential", "login", "salt", "session", "apikey", "api_key",
        "nonce", "otp", "verify", "integrity",
    ];
    let l = src.to_ascii_lowercase();
    WORDS.iter().any(|w| l.contains(w))
}

/// Injection classes that cannot happen once the characters of `lit` are absent from a value.
fn reject_mask(lit: &str) -> u32 {
    use rules::class::*;
    let mut m = 0;
    if lit.contains("..") || lit == "/" || lit == "\\" {
        m |= PATH;
    }
    if lit.contains('\'') {
        m |= SQL | XPATH;
    }
    if lit.contains('"') {
        m |= XPATH;
    }
    if [";", "|", "&", "`", "$("].iter().any(|x| lit.contains(x)) {
        m |= CMD;
    }
    if lit.contains('<') {
        m |= XSS;
    }
    if lit.contains('(') || lit.contains(')') || lit.contains('*') {
        m |= LDAP;
    }
    m
}

fn merge_flow(env: &mut Env, e1: Env, f1: Flow, e2: Env, f2: Flow) -> Flow {
    let r1 = f1 == Flow::Return;
    let r2 = f2 == Flow::Return;
    match (r1, r2) {
        (true, true) => {
            *env = Env::join(&e1, &e2);
            Flow::Return
        }
        (true, false) => {
            *env = e2;
            f2
        }
        (false, true) => {
            *env = e1;
            f1
        }
        _ => {
            *env = Env::join(&e1, &e2);
            if f1 == Flow::Break || f2 == Flow::Break {
                Flow::Normal
            } else {
                Flow::Normal
            }
        }
    }
}

fn element_of(v: &Val) -> Val {
    match v.coll.as_deref() {
        Some(Coll::List { items, .. }) => {
            let mut out = Val::default();
            for i in items {
                out = Val::join(&out, i);
            }
            out.k = None;
            out.add_items(&v.t);
            out
        }
        Some(Coll::Map { .. }) => Val { t: v.deep_items(), ..Default::default() },
        None => Val { t: v.t.clone(), is_obj: v.is_obj, ..Default::default() },
    }
}

fn coll_get(ov: &Val, iv: &Val) -> Val {
    if let (Some(sv), Some(i)) = (ov.str_k(), iv.int_k()) {
        if ov.t.is_empty() {
            let chars: Vec<char> = sv.chars().collect();
            let i = if i < 0 { chars.len() as i64 + i } else { i };
            if i >= 0 && (i as usize) < chars.len() {
                return Val::konst(K::Str(chars[i as usize].to_string()));
            }
        }
    }
    match ov.coll.as_deref() {
        Some(Coll::List { items, exact }) => {
            if let (true, Some(i)) = (*exact, iv.int_k()) {
                let i = if i < 0 { items.len() as i64 + i } else { i };
                if i >= 0 && (i as usize) < items.len() {
                    let mut v = items[i as usize].clone();
                    v.add_items(&ov.t);
                    return v;
                }
                return Val { t: ov.t.clone(), ..Default::default() };
            }
            let mut v = element_of(ov);
            v.add_items(&ov.t);
            v
        }
        Some(Coll::Map { keys, other }) => {
            if let Some(k) = iv.str_k() {
                if let Some((_, v)) = keys.iter().find(|(x, _)| x == k) {
                    let mut v = v.clone();
                    v.add_items(&ov.t);
                    return v;
                }
                let mut v = other.clone();
                v.add_items(&ov.t);
                return v;
            }
            Val { t: ov.deep_items(), ..Default::default() }
        }
        None => Val { t: ov.t.clone(), is_obj: ov.is_obj, ..Default::default() },
    }
}

fn compare(op: &str, a: &Val, b: &Val) -> Option<bool> {
    match (&a.k, &b.k) {
        (Some(K::Int(x)), Some(K::Int(y))) => Some(match op {
            "==" | "===" | "is" => x == y,
            "!=" | "!==" | "is not" => x != y,
            "<" => x < y,
            ">" => x > y,
            "<=" => x <= y,
            ">=" => x >= y,
            _ => return None,
        }),
        (Some(K::Str(x)), Some(K::Str(y))) => match op {
            "==" | "===" => Some(x == y),
            "!=" | "!==" => Some(x != y),
            _ => None,
        },
        (Some(K::Bool(x)), Some(K::Bool(y))) => match op {
            "==" | "===" => Some(x == y),
            "!=" | "!==" => Some(x != y),
            _ => None,
        },
        _ => None,
    }
}

fn lit_konst(f: &SourceFile, n: Node) -> Option<K> {
    match n.kind() {
        "character_literal" | "string_literal" | "string" => Some(K::Str(unquote(text(f, n)))),
        "decimal_integer_literal" | "integer" | "number" => text(f, n).parse().ok().map(K::Int),
        _ => None,
    }
}

fn result_type(lang: Lang, name: &str, full: &str, recv: &str, recv_ty: Option<&str>) -> Option<Rc<str>> {
    if lang != Lang::Java {
        return None;
    }
    let rlow = recv.to_ascii_lowercase();
    let t = match name {
        "getWriter" | "getOutputStream" if recv_ty.map_or(false, |t| t.contains("Response")) || rlow.ends_with("response") || rlow == "resp" => "HttpResponseWriter",
        "getSession" => "HttpSession",
        "getRuntime" => "Runtime",
        "newXPath" => "XPath",
        "getEngineByName" | "getEngineByExtension" => "ScriptEngine",
        "getConnection" | "getSqlConnection" => "Connection",
        "createStatement" | "getSqlStatement" => "Statement",
        _ => {
            let _ = full;
            return None;
        }
    };
    Some(Rc::from(t))
}

pub fn collect_functions<'t>(lang: Lang, n: Node<'t>, out: &mut Vec<Node<'t>>) {
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        if is_function_kind(lang, x.kind()) {
            out.push(x);
        }
        let mut c = x.walk();
        for ch in x.named_children(&mut c) {
            stack.push(ch);
        }
    }
    out.sort_by_key(|n| n.start_byte());
}

pub fn find_fn_node<'t>(f: &'t SourceFile, r: FnRef) -> Option<Node<'t>> {
    let mut n = f.tree.root_node().descendant_for_byte_range(r.start, r.end)?;
    loop {
        if n.start_byte() == r.start && n.end_byte() == r.end && is_function_kind(f.lang, n.kind()) {
            return Some(n);
        }
        n = n.parent()?;
    }
}

/// Simple names of every class, interface, enum and record declared in the code.
pub fn build_user_types(files: &[SourceFile]) -> std::collections::HashSet<String> {
    let mut out = std::collections::HashSet::new();
    for f in files {
        let mut stack = vec![f.tree.root_node()];
        while let Some(x) = stack.pop() {
            if x.kind().ends_with("class_declaration") || x.kind().ends_with("interface_declaration") || x.kind() == "enum_declaration" || x.kind() == "record_declaration" || x.kind() == "class_definition" || x.kind() == "class" {
                if let Some(nm) = x.child_by_field_name("name") {
                    out.insert(text(f, nm).to_string());
                }
            }
            let mut c = x.walk();
            for ch in x.named_children(&mut c) {
                stack.push(ch);
            }
        }
    }
    out
}

/// Java receiver whose static type is known and is not declared in the scanned code
/// (java.util.Map, String, ...): its methods are library methods, never user code.
fn library_typed(prog: &Program, ty: Option<&str>) -> bool {
    let Some(t) = ty else { return false };
    let base = t.split('<').next().unwrap_or(t).trim_end_matches("[]").trim();
    let simple = base.rsplit('.').next().unwrap_or(base);
    !simple.is_empty() && !prog.user_types.contains(simple)
}

pub fn build_index(files: &[SourceFile]) -> HashMap<(String, usize), Vec<FnRef>> {
    let mut idx: HashMap<(String, usize), Vec<FnRef>> = HashMap::new();
    for (fi, f) in files.iter().enumerate() {
        let mut fns = Vec::new();
        collect_functions(f.lang, f.tree.root_node(), &mut fns);
        for n in fns {
            let Some(name) = function_name(f, n) else { continue };
            let arity = function_params(f, n).len();
            idx.entry((name, arity)).or_default().push(FnRef { file: fi, start: n.start_byte(), end: n.end_byte() });
        }
    }
    idx
}
