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

use crate::java::{self, Accessor, Java, Kind};
use crate::lang::Lang;
use crate::model::Span;
use crate::rules::{self, class, CallInfo};
use std::collections::{HashMap, HashSet};
// (shared between the threads that read different files)
use std::sync::{Arc as Rc, RwLock};
use tree_sitter::{Node, Tree};

pub struct SourceFile {
    pub path: String,
    pub lang: Lang,
    pub text: String,
    /// The file as written, when `text` is only the code in it (a component, a JSP).
    pub source: Option<String>,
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
    /// Java's classes: what a type name means, and what a call on a value of that type runs.
    pub java: Java,
    /// `module.function` handlers an OpenAPI spec routes to (Connexion `operationId`).
    pub api_ops: std::collections::HashSet<String>,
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

/// Calls followed into calls, from the function that is read.
const DEPTH: usize = 6;

/// Callbacks within callbacks that are run where they are written.
const NESTED: usize = 8;

/// The object a method is called on, as the "parameter" a summary of the method speaks of.
const THIS: usize = usize::MAX;

/// Not a finding: request data written into a field of a stored record. It travels through calls like
/// a sink, so the write counts only where a request really reaches it.
const STORED: &str = "stored";

/// The classes of input that make a value dangerous at a sink of this rule.
fn rule_class(rule: &str) -> u32 {
    if rule == STORED { class::INPUT } else { rules::rule(rule).class }
}

/// The trace step of JSON.parse on input: what comes out is an object the client shaped.
pub const PARSED_OBJECT: &str = "parsed into an object whose keys the client chose";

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

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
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
    fn only_items(self) -> Val {
        Val { t: self.t, ..Default::default() }
    }
    /// The value with its structure down to `depth` levels, everything below joined: an object that
    /// holds objects that hold it again must end somewhere.
    fn bounded(&self, depth: usize) -> Val {
        let Some(c) = &self.coll else { return self.clone() };
        if depth == 0 {
            return Val { ty: self.ty.clone(), is_obj: self.is_obj, ..self.flat() };
        }
        let coll = match &**c {
            Coll::Map { keys, other } => Coll::Map { keys: keys.iter().map(|(k, v)| (k.clone(), v.bounded(depth - 1))).collect(), other: other.bounded(depth - 1) },
            Coll::List { items, exact } => Coll::List { items: items.iter().map(|v| v.bounded(depth - 1)).collect(), exact: *exact },
        };
        Val { coll: Some(Rc::new(coll)), ..self.clone() }
    }
    /// Only the classes in `mask` stay (structure kept).
    fn keep(&self, mask: u32) -> Val {
        let mut v = self.clone();
        if mask != u32::MAX {
            v.t.retain_mut(|i| {
                i.classes &= mask;
                i.classes != 0
            });
        }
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
    /// Where the request value was handed to the first-party helper holding the sink
    /// (file, line): the finding is reported there, one per call site, the sink in its trace.
    pub via: Option<(usize, u32)>,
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
    /// Module top level: its callbacks (route handlers) are analysed as functions of their own.
    top: bool,
    /// A callback handed the elements of a collection (`rows.filter(r => r.role === 'admin')`):
    /// comparing a row's role with a constant selects data, it asserts no one's access.
    elem: bool,
    /// How many callbacks around this one are run inside each other.
    nested: usize,
}

/// A function's summary, for each number of calls it may still look into: the same whoever asks first,
/// so every file of a scan uses what another one worked out and the answer does not depend on the order.
#[derive(Default)]
pub struct Summaries(RwLock<HashMap<(FnRef, usize), Option<Rc<Summary>>>>);

pub struct Analyzer<'p> {
    pub prog: &'p Program,
    summaries: &'p Summaries,
    /// How many calls deep the function being read may still look.
    depth: usize,
    frames: Vec<Frame>,
    pub hits: Vec<Hit>,
    pub functions_analyzed: usize,
    budget: usize,
    /// Model fields some handler writes from request data (pass 1 fills `writes`; pass 2 reads `stored`).
    stored: Option<&'p Stored>,
    pub writes: Vec<StoredWrite>,
    /// Per file: Python import aliases (`import os as _os`, `from subprocess import run as sh`).
    aliases: HashMap<usize, Rc<HashMap<String, String>>>,
}

/// Modules whose functions are sinks: a `from` import of these is resolved to its full name
/// (`from os import system` -> `os.system`); others (`from flask import request`) keep their name.
const SINK_MODULES: &[&str] = &["os", "subprocess", "pickle", "cPickle", "_pickle", "yaml", "marshal", "shelve", "dill", "jsonpickle", "sqlite3", "commands", "popen2", "pty",
    "urllib", "urllib.request", "urllib2", "requests", "httpx", "xml.etree.ElementTree", "xml.dom.minidom", "xml.sax", "lxml.etree", "lxml", "tempfile", "hashlib", "random", "jinja2", "shutil", "socket", "ftplib", "telnetlib", "smtplib", "builtins", "importlib", "zipfile", "tarfile"];

/// Python imports of one file, anywhere in it (function-local imports included): alias -> module path.
fn python_aliases(text: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for line in text.lines() {
        let l = line.trim();
        if let Some(rest) = l.strip_prefix("import ") {
            for part in rest.split(',') {
                let mut w = part.split_whitespace();
                if let (Some(module), Some("as"), Some(alias)) = (w.next(), w.next(), w.next()) {
                    if module != alias {
                        m.insert(alias.to_string(), module.to_string());
                    }
                }
            }
        } else if let Some(rest) = l.strip_prefix("from ") {
            let Some((module, names)) = rest.split_once(" import ") else { continue };
            let module = module.trim();
            if !SINK_MODULES.contains(&module) {
                continue;
            }
            for part in names.trim_matches(|c| c == '(' || c == ')' || c == ' ').split(',') {
                let mut w = part.split_whitespace();
                let Some(name) = w.next() else { continue };
                if name == "*" || !name.chars().all(|c| c.is_alphanumeric() || c == '_') {
                    continue;
                }
                let alias = match (w.next(), w.next()) {
                    (Some("as"), Some(a)) => a,
                    _ => name,
                };
                m.insert(alias.to_string(), format!("{module}.{name}"));
            }
        }
    }
    m
}

/// A model field written from request data: (model, field) -> where it was written.
#[derive(Debug, Default)]
pub struct Stored {
    pub fields: HashMap<(String, String), StoredWrite>,
}

#[derive(Debug, Clone)]
pub struct StoredWrite {
    pub model: String,
    pub field: String,
    pub file: usize,
    pub line: u32,
    pub expr: String,
    /// What the stored text is still dangerous for.
    pub classes: u32,
}

impl Stored {
    pub fn from_writes(ws: impl IntoIterator<Item = StoredWrite>) -> Stored {
        let mut s = Stored::default();
        // (in the order of the files, whichever was read first)
        let mut ws: Vec<StoredWrite> = ws.into_iter().collect();
        ws.sort_by(|a, b| (a.file, a.line, &a.expr).cmp(&(b.file, b.line, &b.expr)));
        for w in ws {
            let classes = w.classes;
            s.fields.entry((w.model.clone(), w.field.clone())).or_insert(w).classes |= classes;
        }
        s
    }
    fn get(&self, model: &str, field: &str) -> Option<&StoredWrite> {
        // a whole-object write (create(req.body), { ...dto }) never covers ids: the database makes them
        self.fields.get(&(model.to_string(), field.to_string())).or_else(|| if id_like(field) { None } else { self.fields.get(&(model.to_string(), "*".to_string())) })
    }
    fn has_model(&self, model: &str) -> bool {
        self.fields.keys().any(|(m, _)| m == model)
    }
}

/// The model a receiver names: prisma.webhook, Webhook, this.webhookRepository, Webhook.objects.
/// Lowercased, without Repository/Repo/Model suffixes or a plural s; None for bare clients.
pub fn model_of(recv: &str) -> Option<String> {
    let r = recv.trim_start_matches("await ").trim();
    let r = r.split(".objects").next().unwrap_or(r);
    let last = r.rsplit('.').next().unwrap_or(r).trim();
    if last.is_empty() || !last.chars().all(|c| c.is_alphanumeric() || c == '_') {
        return None;
    }
    let mut m = last.to_ascii_lowercase().replace('_', "");
    for suf in ["repository", "repo", "model", "collection"] {
        if m.len() > suf.len() + 1 && m.ends_with(suf) {
            m.truncate(m.len() - suf.len());
        }
    }
    if m.len() > 3 && m.ends_with('s') && !m.ends_with("ss") {
        m.pop();
    }
    // a service, controller or client is not a model; nor is a cipher or a hash
    if ["service", "controller", "client", "api", "gateway", "provider", "helper", "handler", "util", "manager", "router", "queue", "cache", "logger", "emitter"].iter().any(|s| m.ends_with(s))
        || ["cipher", "hash", "hmac", "digest", "crypto"].iter().any(|s| m.contains(s))
        || matches!(m.as_str(), "sign" | "signer" | "verifier" | "buffer" | "stream" | "socket" | "map" | "set" | "param" | "header" | "url" | "form" | "formdata" | "searchparam" | "response" | "res" | "req" | "request" | "ctx" | "reply")
    {
        return None;
    }
    if matches!(m.as_str(), "db" | "prisma" | "tx" | "trx" | "this" | "self" | "client" | "model" | "manager" | "session" | "conn" | "connection" | "knex" | "orm" | "em" | "entitymanager" | "datasource" | "query" | "cls" | "obj" | "data" | "repo" | "repository" | "table" | "store" | "collection" | "entity" | "record" | "row" | "item" | "") {
        return None;
    }
    Some(m)
}

fn id_like(field: &str) -> bool {
    let f = field.to_ascii_lowercase();
    f == "id" || f == "_id" || f == "uuid" || f == "pk" || f.ends_with("id") && field.ends_with("Id") || f.ends_with("_id")
}

const ALL: u32 = class::INPUT | class::SECRET_CTX;

pub fn text<'a>(f: &'a SourceFile, n: Node) -> &'a str {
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

/// Why a bcrypt cost is weak, or None: a literal under 10, a low fallback (`|| 4`, `?? 4`, `: 4`),
/// or a value the caller or the request sets (a parameter of the enclosing function, `dto.`, `body.`).
fn weak_bcrypt_cost(f: &SourceFile, call: Node, t: &str) -> Option<&'static str> {
    let low_digit = |s: &str| s.trim().trim_matches(|c| c == '\'' || c == '"').parse::<u32>().map_or(false, |v| v < 10);
    let judge = |s: &str| -> Option<&'static str> {
        if low_digit(s) {
            return Some("fewer than 10 rounds");
        }
        for op in ["||", "??", ":"] {
            if let Some((_, rest)) = s.rsplit_once(op) {
                let rest = rest.trim().trim_end_matches(')').trim_end_matches(", 10");
                if low_digit(rest) {
                    return Some("falls back to fewer than 10 rounds");
                }
            }
        }
        let l = s.to_ascii_lowercase();
        if ["req.", "request.", "body.", "dto.", "input.", "params.", "query.", "payload."].iter().any(|m| l.contains(m)) {
            return Some("the request picks the cost");
        }
        None
    };
    if let Some(w) = judge(t) {
        return Some(w);
    }
    let head: String = t.trim_start_matches("this.").chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$').collect();
    if head.is_empty() || head.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    // a parameter of the enclosing function: whoever calls it sets the cost
    let mut p = call.parent();
    while let Some(x) = p {
        if matches!(x.kind(), "function_declaration" | "function_expression" | "arrow_function" | "method_definition" | "function" | "generator_function_declaration") {
            if let Some(ps) = x.child_by_field_name("parameters").or_else(|| x.child_by_field_name("parameter")) {
                let ps = text(f, ps);
                if ps.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$')).any(|w| w == head) && !t.starts_with("this.") {
                    return Some("the caller picks the cost");
                }
            }
            break;
        }
        p = x.parent();
    }
    // a local set from the request or with a low fallback: `const rounds = dto.tier ?? this.saltRounds`
    for l in f.text.lines() {
        let l = l.trim();
        for kw in ["const ", "let ", "var "] {
            if let Some(rest) = l.strip_prefix(kw).and_then(|r| r.strip_prefix(head.as_str())) {
                if let Some(rhs) = rest.trim_start().strip_prefix('=') {
                    if let Some(w) = judge(rhs.trim().trim_end_matches(';')) {
                        return Some(w);
                    }
                }
            }
        }
    }
    None
}

/// The characters an allowlist pattern keeps: `/[^a-z0-9.-]/g` or `r'[^\w.-]+'` -> `a-z0-9.-`.
/// None unless the whole pattern is one negated class (with an optional `+`) replaced everywhere.
fn allowlist_class(pat: &str) -> Option<String> {
    let p = pat.trim();
    let (body, global) = if let Some(rest) = p.strip_prefix('/') {
        let end = rest.rfind('/')?;
        (&rest[..end], rest[end + 1..].contains('g'))
    } else {
        let q = p.trim_start_matches(|c| c == 'r' || c == 'b');
        let q = q.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')).or_else(|| q.strip_prefix('"').and_then(|x| x.strip_suffix('"')))?;
        (q, true) // re.sub replaces every match
    };
    let body = body.strip_suffix('+').unwrap_or(body);
    let inner = body.strip_prefix("[^")?.strip_suffix(']')?;
    if !global || inner.is_empty() || inner.contains(']') {
        return None;
    }
    Some(inner.to_string())
}

fn line(n: Node) -> u32 {
    n.start_position().row as u32 + 1
}

/// Where a reader looks for a call: its own name, also when the chain it ends began lines above.
fn place(n: Node) -> tree_sitter::Point {
    let name = match n.kind() {
        "method_invocation" => n.child_by_field_name("name"),
        "call_expression" | "call" => n.child_by_field_name("function").and_then(|f| f.child_by_field_name("property").or_else(|| f.child_by_field_name("attribute"))),
        _ => None,
    };
    name.unwrap_or(n).start_position()
}

fn named_children<'t>(n: Node<'t>) -> Vec<Node<'t>> {
    let mut c = n.walk();
    n.named_children(&mut c).filter(|x| x.kind() != "comment" && x.kind() != "line_comment" && x.kind() != "block_comment").collect()
}

fn unquote(s: &str) -> String {
    let s = s.trim();
    // a Python string prefix (b"", r'', f"", rb"") only when a quote follows it: the key `url` stays `url`
    let p = s.chars().take_while(|c| matches!(c, 'b' | 'r' | 'u' | 'f' | 'B' | 'R' | 'U' | 'F')).count();
    let s = if p > 0 && p <= 2 && s[p..].starts_with(['"', '\'']) { &s[p..] } else { s };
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

/// The code a reader needs around each place (file index, 1-based line): the named function it sits
/// in (see `function_spans`), or the lines around it at module level. At most `budget` lines in all.
pub fn context_spans(prog: &Program, places: &[(usize, u32)], budget: u32) -> Vec<Span> {
    let mut out: Vec<Span> = Vec::new();
    for &(fi, line) in places {
        let Some(f) = prog.files.get(fi) else { continue };
        let Some(text_line) = f.text.lines().nth(line.saturating_sub(1) as usize) else { continue };
        let col = text_line.len() - text_line.trim_start().len();
        let pt = tree_sitter::Point { row: line.saturating_sub(1) as usize, column: col };
        let mut cur = f.tree.root_node().descendant_for_point_range(pt, pt);
        // the nearest function that is not a bare lambda; else the outermost lambda
        let mut chosen: Option<Node> = None;
        while let Some(x) = cur {
            if is_function_kind(f.lang, x.kind()) {
                chosen = Some(x);
                if !matches!(x.kind(), "lambda_expression" | "lambda" | "arrow_function" | "function_expression" | "function") {
                    break;
                }
            }
            cur = x.parent();
        }
        match chosen {
            Some(n) => function_spans(f, n, line, budget, &mut out),
            None => add_span(&mut out, f, line.saturating_sub(10).max(1), line + 10, "around this line", budget),
        }
    }
    out
}

/// A function as a reader needs it: whole, with its decorators and the call that registers it (so
/// route middleware shows), and the header of the class around it (its annotations). A function of
/// more than 160 lines keeps its head and the lines around `line`.
pub fn function_spans(f: &SourceFile, func: Node, line: u32, budget: u32, out: &mut Vec<Span>) {
    let mut n = func;
    // `router.get(path, auth, handler)`, `export const GET = withAuth(handler)`
    while let Some(p) = n.parent().filter(|p| matches!(p.kind(), "arguments" | "call_expression" | "parenthesized_expression" | "variable_declarator" | "lexical_declaration" | "expression_statement" | "export_statement" | "decorated_definition")) {
        n = p;
    }
    let (mut s, e) = (n.start_position().row as u32 + 1, n.end_position().row as u32 + 1);
    // a TypeScript method's decorators are its siblings: the guards are in them
    let mut before = n.prev_named_sibling();
    while let Some(d) = before.filter(|d| d.kind() == "decorator") {
        s = d.start_position().row as u32 + 1;
        before = d.prev_named_sibling();
    }
    if e - s > 160 {
        add_span(out, f, s, s + 59, "start of the function", budget);
        if line > s + 59 {
            add_span(out, f, line.saturating_sub(25).max(s + 60), (line + 25).min(e), "around this line in the function", budget);
        }
    } else {
        add_span(out, f, s, e, "the function", budget);
    }
    let mut p = n.parent();
    while let Some(x) = p {
        if matches!(x.kind(), "class_declaration" | "class_definition" | "class") {
            // decorators of an exported class belong to the export statement
            let top = x.parent().filter(|p| matches!(p.kind(), "export_statement" | "decorated_definition")).unwrap_or(x);
            let hs = top.start_position().row as u32 + 1;
            let he = x.child_by_field_name("body").map(|b| b.start_position().row as u32 + 1).unwrap_or(hs);
            add_span(out, f, hs, he, "the class it belongs to", budget);
            break;
        }
        p = x.parent();
    }
}

fn add_span(out: &mut Vec<Span>, f: &SourceFile, start: u32, end: u32, why: &str, budget: u32) {
    let used: u32 = out.iter().map(|s| s.end - s.start + 1).sum();
    if end < start || used >= budget || out.iter().any(|s| s.file == f.path && s.start <= start && s.end >= end) {
        return;
    }
    out.push(Span { file: f.path.clone(), start, end: end.min(start + budget - used - 1), why: why.to_string() });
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

/// How a request reaches this Python function: its route decorator, or its name as a page handler's method.
pub fn python_route(f: &SourceFile, n: Node) -> Option<String> {
    if let Some(d) = route_decorators(f, n) {
        return Some(d.to_string());
    }
    python_handler(f, n).then(|| function_name(f, n).unwrap_or_default())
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

/// The name a JS/TS function is exported under (`export function GET`, `export const loader = ...`,
/// `export default function Page`), or None when it isn't exported.
fn js_export_name(f: &SourceFile, n: Node) -> Option<String> {
    let mut name = n.child_by_field_name("name").map(|x| text(f, x).to_string());
    let mut cur = n;
    for _ in 0..4 {
        let p = cur.parent()?;
        match p.kind() {
            "variable_declarator" => name = name.or_else(|| p.child_by_field_name("name").map(|x| text(f, x).to_string())),
            "export_statement" => {
                let default = text(f, p).starts_with("export default");
                return Some(if default { "default".into() } else { name.unwrap_or_default() });
            }
            "lexical_declaration" | "variable_declaration" | "call_expression" | "arguments" | "parenthesized_expression" => {}
            _ => return None,
        }
        cur = p;
    }
    None
}

/// Request input a JS/TS framework hands a function as an argument: a Next.js route handler's
/// `params`, a Next.js page's `params`/`searchParams`, a Remix/React Router `loader`/`action`'s
/// `params`, and every argument of a `'use server'` action (the client calls it with any value).
fn js_entry(f: &SourceFile, n: Node, index: usize, name: &str) -> Option<String> {
    if !f.lang.is_js() {
        return None;
    }
    let exported = js_export_name(f, n)?;
    let file = f.path.rsplit(['/', '\\']).next().unwrap_or("");
    let stem = file.split('.').next().unwrap_or("");
    let not_input = matches!(name, "request" | "req" | "context" | "ctx" | "res" | "response" | "cookies" | "headers" | "env" | "children" | "locals");
    if stem == "route" && matches!(exported.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS") && index >= 1 && name != "request" {
        return Some("path parameters (route handler `params`)".into());
    }
    if matches!(exported.as_str(), "loader" | "action" | "clientLoader" | "clientAction") && index == 0 && !not_input {
        return Some(format!("the `{name}` route value ({exported})"));
    }
    if stem == "page" && exported == "default" && index == 0 && !not_input {
        return Some(format!("the `{name}` page value (URL)"));
    }
    let head: String = f.text.trim_start().chars().take(40).collect();
    let body_head = n.child_by_field_name("body").map(|b| text(f, b).trim_start_matches('{').trim_start().chars().take(20).collect::<String>()).unwrap_or_default();
    let use_server = |t: &str| t.starts_with("'use server'") || t.starts_with("\"use server\"");
    if use_server(&head) || use_server(&body_head) {
        return Some(format!("the `{name}` argument of a server action (sent by the client)"));
    }
    None
}

/// Annotations that make a method a request handler: Spring MVC / WebFlux, Spring for GraphQL, JAX-RS, Micronaut.
const JAVA_ROUTES: &[&str] = &[
    "RequestMapping", "GetMapping", "PostMapping", "PutMapping", "DeleteMapping", "PatchMapping", "QueryMapping", "MutationMapping", "SubscriptionMapping", "SchemaMapping", "BatchMapping", "MessageMapping", "GET", "POST",
    "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "Get", "Post", "Put", "Delete", "Patch",
];
/// Annotations that bind a parameter from the request.
const JAVA_BOUND: &[&str] = &[
    "RequestParam", "PathVariable", "RequestBody", "RequestHeader", "CookieValue", "ModelAttribute", "MatrixVariable", "RequestPart", "QueryParam", "PathParam", "FormParam", "HeaderParam", "CookieParam", "MatrixParam",
    "BeanParam", "FormDataParam", "MultipartForm", "RestQuery", "RestPath", "RestForm", "RestHeader", "RestCookie", "RestMatrix", "QueryValue", "Body", "Header", "Part", "RequestBean", "Argument", "InputArgument",
    "Payload", "DestinationVariable",
];
/// Annotations that say nothing about where a parameter comes from: validation, formats, documentation.
const JAVA_NEUTRAL: &[&str] = &[
    "Valid", "Validated", "NotNull", "NotBlank", "NotEmpty", "NonNull", "Nullable", "Size", "Min", "Max", "Pattern", "Email", "Positive", "PositiveOrZero", "Digits", "Past", "Future", "DateTimeFormat", "Parameter", "ApiParam",
    "Schema", "SuppressWarnings", "Format",
];
/// Objects the framework hands a handler that are not the client's words.
const JAVA_FRAMEWORK: &[&str] = &[
    "HttpServletRequest", "HttpServletResponse", "ServletRequest", "ServletResponse", "Model", "ModelMap", "ModelAndView", "Map", "Principal", "Authentication", "BindingResult", "Errors", "HttpSession", "Pageable", "Sort",
    "Locale", "RedirectAttributes", "UriComponentsBuilder", "SessionStatus", "WebRequest", "NativeWebRequest", "ServerWebExchange", "ServerHttpRequest", "ServerHttpResponse", "WebSession", "HttpHeaders", "HttpRequest",
    "HttpResponse", "TimeZone", "ZoneId", "OAuth2User", "Jwt", "UserDetails", "SecurityContext", "UriInfo", "SecurityIdentity", "Session", "CsrfToken", "HtmxRequest", "HtmxResponse", "DataFetchingEnvironment",
];

/// A file the client sends, as frameworks hand it over.
const JAVA_UPLOADS: &[&str] = &["MultipartFile", "FilePart", "FileUpload", "CompletedFileUpload", "StreamingFileUpload", "CompletedPart", "FormDataBodyPart"];

/// Is this Java method called for a request?
pub fn java_route(f: &SourceFile, n: Node) -> bool {
    named_children(n).into_iter().find(|c| c.kind() == "modifiers").map_or(false, |m| java::annotated(text(f, m), JAVA_ROUTES))
}

/// How the request fills this parameter of a Java method, if it does. Frameworks bind a handler's
/// unannotated parameters from the query, form or body; another annotation means someone else fills it.
fn java_entry(handler: bool, mods: &str, ty: &str, name: &str) -> Option<String> {
    if java::annotated(mods, JAVA_BOUND) && JAVA_UPLOADS.contains(&java::simple(ty)) {
        return Some(format!("the uploaded file `{name}`"));
    }
    if let Some(a) = JAVA_BOUND.iter().find(|a| java::annotated(mods, &[a])) {
        return Some(format!("the `{name}` request value (@{a})"));
    }
    let others = mods.split('@').skip(1).any(|a| {
        let q = a.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.')).next().unwrap_or("");
        !JAVA_NEUTRAL.contains(&q.rsplit('.').next().unwrap_or(q))
    });
    if handler && !others && JAVA_UPLOADS.contains(&java::simple(ty)) {
        return Some(format!("the uploaded file `{name}`"));
    }
    (handler && !others && !JAVA_FRAMEWORK.contains(&java::simple(ty))).then(|| format!("the `{name}` request value (bound by the framework)"))
}

pub fn function_params(f: &SourceFile, n: Node) -> Vec<Param> {
    let mut out = Vec::new();
    let lang = f.lang;
    let route_decorated = lang == Lang::Python && (route_decorators(f, n).is_some() || python_handler(f, n));
    let java_handler = lang == Lang::Java && java_route(f, n);
    let params = n.child_by_field_name("parameters").or_else(|| n.child_by_field_name("parameter"));
    let Some(params) = params else { return out };
    if params.kind() == "identifier" {
        out.push(Param { name: text(f, params).into(), ty: None, entry: None });
        return out;
    }
    for p in named_children(params) {
        match lang {
            Lang::Java => {
                // `(a, b) -> ...`: names only; `String... xs`: the name sits one level down
                if p.kind() == "identifier" {
                    out.push(Param { name: text(f, p).into(), ty: None, entry: None });
                    continue;
                }
                let spread = p.kind() == "spread_parameter";
                let named = if spread { named_children(p).into_iter().find(|c| c.kind() == "variable_declarator") } else { Some(p) };
                let name = named.and_then(|x| x.child_by_field_name("name")).map(|x| text(f, x).to_string()).unwrap_or_default();
                let ty = if spread {
                    named_children(p).into_iter().find(|c| c.kind() != "modifiers" && c.kind() != "variable_declarator").map(|x| format!("{}[]", text(f, x)))
                } else {
                    p.child_by_field_name("type").map(|x| text(f, x).to_string())
                };
                let mods = named_children(p).into_iter().find(|c| c.kind() == "modifiers").map(|m| text(f, m).to_string()).unwrap_or_default();
                let entry = java_entry(java_handler, &mods, ty.as_deref().unwrap_or(""), &name);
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
                    // FastAPI refuses a request whose value does not fit the declared type
                    match tys.rsplit('.').next().unwrap_or("").trim_end_matches(" | None") {
                        "int" | "float" if f.text.contains("fastapi") => Some(format!("the `{name}` route parameter, a number")),
                        "bool" | "UUID" | "date" | "datetime" if f.text.contains("fastapi") => None,
                        _ => Some(format!("the `{name}` route parameter")),
                    }
                } else {
                    None
                };
                out.push(Param { name, ty, entry });
            }
            _ => {
                let decos = text(f, p);
                let mut entry = ["@Query", "@Body", "@Param", "@Headers", "@Req", "@UploadedFiles", "@UploadedFile", "@Cookies", "@Request"].iter().find(|d| decos.contains(*d)).map(|d| format!("a request value ({d})"));
                // a NestJS pipe that admits only a UUID, a boolean or an enum member leaves nothing to inject;
                // ParseIntPipe / ParseFloatPipe leave a number (still a size the client picks)
                if ["ParseUUIDPipe", "ParseBoolPipe", "ParseEnumPipe"].iter().any(|k| decos.contains(k)) {
                    entry = None;
                } else if let Some(e) = entry.as_mut().filter(|_| decos.contains("ParseIntPipe") || decos.contains("ParseFloatPipe")) {
                    e.push_str(", a number");
                }
                let mut names = Vec::new();
                let target = p.child_by_field_name("pattern").unwrap_or(p);
                pattern_names(f, target, &mut names);
                let ty = p.child_by_field_name("type").map(|x| text(f, x).trim_start_matches(':').trim().to_string());
                // Nest cuts a body down to its DTO's fields only when the parameter's type is a class; `any`,
                // `Record<...>`, `Partial<...>` or a type literal let every key through
                let shape = ty.as_deref().unwrap_or("any");
                if let Some(e) = entry.as_mut().filter(|e| e.contains("(@Body)") && (shape == "any" || shape == "unknown" || shape == "object" || shape.contains(['<', '{', '|', '&']))) {
                    *e = "a request value (@Body of any shape)".into();
                }
                let index = out.len();
                for name in names {
                    let entry = entry.clone().or_else(|| js_entry(f, n, index, &name));
                    out.push(Param { name, ty: ty.clone(), entry });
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
    pub fn new(prog: &'p Program, summaries: &'p Summaries) -> Self {
        Analyzer { prog, summaries, depth: DEPTH, frames: Vec::new(), hits: Vec::new(), functions_analyzed: 0, budget: 0, stored: None, writes: Vec::new(), aliases: HashMap::new() }
    }

    /// An analyzer that also knows which fields requests are stored in.
    pub fn reading(prog: &'p Program, summaries: &'p Summaries, stored: &'p Stored) -> Self {
        Analyzer { stored: Some(stored), ..Self::new(prog, summaries) }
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
        self.frames.push(Frame { hits: Vec::new(), ret: Val::default(), file: fi, html_return, route_path, top, elem: false, nested: 0 });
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
            self.session_revocation(fi, n);
            if let Some(this) = self.this_value(fi, n) {
                env.set("this", this);
                self.record_answered(fi, n);
            }
            let f = &self.prog.files[fi];
            let api_op = f.lang == Lang::Python && !self.prog.api_ops.is_empty() && {
                let fname = n.child_by_field_name("name").map(|x| text(f, x)).unwrap_or("");
                let module = f.path.trim_end_matches(".py").replace('/', ".");
                let module = module.trim_end_matches(".__init__");
                !fname.is_empty() && self.prog.api_ops.iter().any(|op| op.rsplit_once('.').map_or(false, |(m, func)| func == fname && (module == m || module.ends_with(&format!(".{m}")) || m.ends_with(&format!(".{module}")))))
            };
            for mut p in function_params(f, n) {
                if api_op && p.entry.is_none() && p.name != "self" {
                    p.entry = Some("a request value (OpenAPI operationId)".into());
                }
                let mut v = Val { ty: self.typed(fi, p.ty.as_deref()), ..Default::default() };
                let carries = match p.ty.as_deref().filter(|_| f.lang == Lang::Java) {
                    Some(t) if self.prog.java.filled_by_app(t) => 0,
                    Some(t) => self.prog.java.carries(fi, t),
                    None => u32::MAX,
                };
                if let Some(ch) = &p.entry {
                    let o = Rc::new(Origin { file: fi, line: line(n), expr: p.name.clone(), channel: ch.clone(), weak: false });
                    // an uploaded file is bytes and a name, not fields the client picked for a record
                    let classes = if ch.contains("@UploadedFile") || ch.starts_with("the uploaded file") {
                        class::INPUT & !class::MASS
                    } else if ch.ends_with(", a number") {
                        class::SIZE
                    } else {
                        class::INPUT
                    } & carries;
                    if classes & class::INPUT != 0 {
                        v.t.push(Item { src: Src::Real(o), classes, approx: false, opaque: None, steps: Rc::new(vec![]) });
                    }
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
            if h.rule == STORED {
                if let Some((model, field)) = h.detail.as_deref().and_then(|d| d.rsplit_once('.')) {
                    self.writes.push(StoredWrite { model: model.into(), field: field.into(), file: h.file, line: h.line, expr: h.sink, classes: h.item.map_or(0, |i| i.classes) });
                }
                continue;
            }
            self.hits.push(h);
        }
    }

    /// A logout that leaves the server's session valid, and a password change that revokes no
    /// other session or token (JS/TS; Django rotates sessions on a password change by itself).
    fn session_revocation(&mut self, fi: usize, n: Node<'p>) {
        let f = &self.prog.files[fi];
        if !f.lang.is_js() {
            return;
        }
        let Some(body) = n.child_by_field_name("body") else { return };
        let btext = text(f, body).to_ascii_lowercase();
        if btext.len() > 6000 {
            return;
        }
        let name = n.child_by_field_name("name").map(|x| text(f, x).to_string()).or_else(|| js_export_name(f, n)).unwrap_or_default();
        // the route the function is registered on: router.post('/logout', handler)
        let reg = n.parent().filter(|p| p.kind() == "arguments").and_then(|p| p.parent()).map(|c| text(f, c).chars().take(160).collect::<String>()).unwrap_or_default();
        let label = format!("{} {} {}", name, reg, f.path).to_ascii_lowercase().replace(['-', '_'], "");
        let revokes = |t: &str| {
            ["destroy", "revoke", "invalidat", "deletemany", "session.delete", "sessions.delete", "blacklist", "denylist", "blocklist", "session = null", "session=null", "logout(", "signout(", "tokenversion", "token_version", "passwordchangedat", "password_changed_at", "securitystamp", "refreshtoken", "refresh_token", ".del(", "deleteone", "deletesession", "endsession(", "removesession", "sessionstore", "jti", "lucia"]
                .iter()
                .any(|w| t.contains(w))
        };
        if ["logout", "signout", "logoff", "clearsession", "endsession"].iter().any(|w| label.contains(w))
            && !name.to_ascii_lowercase().contains("revoke")
            && (btext.contains("cookie") || btext.contains("localstorage") || btext.contains("token"))
            && !revokes(&btext)
        {
            self.pattern_hit("session-not-revoked", n, "logout drops the cookie but the session stays valid on the server".into());
            return;
        }
        let sets_password = (btext.contains("passwordhash") || btext.contains("password_hash") || btext.contains("hashedpassword") || btext.contains("password:"))
            && ["bcrypt.hash", "argon2.hash", "hashpassword", "scrypt", "pbkdf2", "hash(", "hashsync"].iter().any(|w| btext.contains(w))
            && (btext.contains(".update(") || btext.contains(".set(") || btext.contains("updateone") || btext.contains(".save(") || btext.contains("findbyidandupdate"));
        let creating = ["register", "signup", "create", "seed", "invite", "onboard", "accept", "bootstrap", "provision", "import"].iter().any(|w| label.contains(w));
        if sets_password && !creating && !revokes(&btext) {
            // report at the write that stores the new password
            let mut st = vec![body];
            while let Some(x) = st.pop() {
                if x.kind() == "call_expression" {
                    let callee = x.child_by_field_name("function").map(|c| text(f, c)).unwrap_or("");
                    let m = callee.rsplit('.').next().unwrap_or("");
                    let t = text(f, x).to_ascii_lowercase();
                    if matches!(m, "update" | "updateOne" | "set" | "save" | "findByIdAndUpdate" | "updateMany") && (t.contains("password") || m == "save" || m == "set") {
                        self.pattern_hit("session-not-revoked", x, "a new password is stored and no other session or token is revoked".into());
                        return;
                    }
                }
                let mut c = x.walk();
                let kids: Vec<_> = x.named_children(&mut c).collect();
                st.extend(kids.into_iter().rev());
            }
        }
    }

    /// A template string written in a query language, with input spliced into it: an LDAP filter
    /// (`(mail=${term})`, `(&(cn=*${q}*)(ou=staff))`) or an XPath predicate
    /// (`//doc[contains(name, '${q}')]`, `/catalog/course[@code='${c}']`). Whatever runs it, the
    /// input can rewrite the query (`*)(uid=*`, `' or '1'='1`).
    fn query_language(&mut self, n: Node<'p>, parts: &[(String, Val)]) {
        let mut before = String::new();
        let first = parts[0].0.trim_start();
        let xpath_doc = first.starts_with('/') || first.starts_with("./") || first.starts_with("descendant") || first.starts_with("ancestor");
        for (lit, v) in parts {
            before.push_str(lit);
            if !v.tainted() {
                before.push_str("\u{1}");
                continue;
            }
            // the text since the last `(` that opened a filter item: `(attr=`, `(attr=*`, `(attr~=`
            let ldap = before.rfind('(').map_or(false, |i| {
                let item = &before[i + 1..];
                let (attr, rest) = match item.find(['=']) {
                    Some(e) => (&item[..e], &item[e + 1..]),
                    None => return false,
                };
                let attr = attr.trim_end_matches(['~', '<', '>', ':']).trim();
                !attr.is_empty()
                    && attr.len() <= 40
                    && attr.chars().next().map_or(false, |c| c.is_ascii_alphabetic())
                    && attr.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.' || c == ';')
                    && !rest.contains(')')
                    && !rest.contains(' ')
                    && (before[..i].trim_end().ends_with(['(', '&', '|', '!']) || before[..i].trim().is_empty() || before[..i].ends_with(')'))
            });
            // inside an open `[...]` predicate of a path that starts at a node
            let xpath = xpath_doc && {
                let open = before.matches('[').count();
                let close = before.matches(']').count();
                let pred = before.rfind('[').map(|i| &before[i..]).unwrap_or("");
                open > close && (pred.contains('@') || pred.contains("contains(") || pred.contains("starts-with(") || pred.contains("text()") || pred.contains('=') || pred.contains("name("))
            };
            if ldap {
                self.check_sink_val("ldap-injection", v, n, "LDAP filter", None);
            } else if xpath {
                self.check_sink_val("xpath-injection", v, n, "XPath expression", None);
            }
            before.push_str("\u{1}");
        }
    }

    /// A callback written inline (`new Promise((res) => { ... })`, `.then(x => ...)`, `items.forEach(...)`)
    /// runs in a scope that sees the enclosing function's variables: run its body here, on a copy of
    /// them, so a parameter of the enclosing function reaches a sink inside it. The array methods and
    /// `then` hand their first parameter the receiver's value (`reduce` its second). Its own frame keeps
    /// its `return` out of the enclosing function's value; its hits join the enclosing function's.
    fn run_callback(&mut self, cb: Node<'p>, method: &str, recv: &Val, env: &Env) -> Val {
        let Some(parent) = self.frames.last() else { return Val::default() };
        if parent.top || parent.nested >= NESTED || cb.end_byte() - cb.start_byte() > 40_000 {
            return Val::default();
        }
        let (file, route_path, nested) = (parent.file, parent.route_path.clone(), parent.nested + 1);
        let elem = match method {
            "map" | "forEach" | "filter" | "find" | "findIndex" | "findLast" | "some" | "every" | "flatMap" | "then" | "sort" => Some(0),
            "reduce" | "reduceRight" => Some(1),
            _ => None,
        };
        let f = &self.prog.files[file];
        // a Java container hands its lambda what it holds, whatever the method is called
        let held = if f.lang == Lang::Java { recv.ty.as_deref().and_then(java::element).map(|e| Val { ty: Some(Rc::from(e)), ..element_of(recv) }) } else { None };
        let mut scope = env.clone();
        for (i, p) in function_params(f, cb).into_iter().enumerate() {
            let v = if let Some(h) = &held {
                h.clone()
            } else if elem == Some(i) {
                recv.clone()
            } else {
                Val { ty: self.typed(file, p.ty.as_deref()), ..Default::default() }
            };
            scope.set(&p.name, v);
        }
        let elem = elem.is_some() && method != "then";
        self.frames.push(Frame { hits: Vec::new(), ret: Val::default(), file, html_return: false, route_path, top: false, elem, nested });
        self.exec_body(cb, &mut scope);
        let fr = self.frames.pop().unwrap();
        self.frames.last_mut().unwrap().hits.extend(fr.hits);
        fr.ret
    }

    /// A type as every file can read it (see `Java::canon`); `var` says nothing.
    fn typed(&self, file: usize, ty: Option<&str>) -> Option<Rc<str>> {
        let ty = ty.filter(|t| *t != "var")?;
        Some(if self.prog.files[file].lang == Lang::Java { Rc::from(self.prog.java.canon(file, ty)) } else { Rc::from(ty) })
    }

    /// What a Java method returns, where a framework reads it as the answer: Spring's
    /// `"redirect:" + target`, markup built by hand, the text of an error.
    fn java_answer(&mut self, v: &Val, n: Node<'p>) {
        let first = v.tmpl.as_ref().and_then(|t| t.first());
        if matches!(first, Some(Part::Lit(l)) if l.starts_with("redirect:")) {
            self.check_sink_val("open-redirect", v, n, "a redirect", None);
            return;
        }
        let f = self.file();
        let Some((method, _)) = enclosing_named_fn(f, n).filter(|(m, _)| java_route(f, *m)) else { return };
        if is_markup(v) && java_sends_html(f, method) != Some(false) {
            self.check_sink_val("xss", v, n, "the HTML this route answers with", None);
        }
        self.check_sink_val("error-disclosure", v, n, "the answer", None);
        self.check_sink_val("sensitive-response", v, n, "the answer", None);
    }

    /// A password compared by hand with the stored one (`user.password === password`).
    fn password_compared(&mut self, n: Node<'p>, a: Node<'p>, av: &Val, b: Node<'p>, bv: &Val) {
        for (x, xv, stored, sv) in [(a, av, b, bv), (b, bv, a, av)] {
            let _ = x;
            let theirs = |v: &Val| v.deep_items().iter().any(|i| matches!(&i.src, Src::Real(o) if !o.channel.starts_with("stored data")));
            // (password against password confirmation: both came with the same request)
            let together = xv.deep_items().iter().any(|a| sv.deep_items().iter().any(|b| a.src.same(&b.src)));
            if !xv.tainted() || together || theirs(sv) || !matches!(stored.kind(), "member_expression" | "attribute" | "field_access" | "subscript" | "subscript_expression" | "method_invocation" | "call") {
                continue;
            }
            let t = text(self.file(), stored).trim_end_matches("()").to_ascii_lowercase();
            let last = t.rsplit(['.', '[']).next().unwrap_or("");
            if (last.contains("password") || last.contains("passwd")) && !rules::signed_in(&t) {
                self.check_sink_val("unlimited-signin", xv, n, "a password check", None);
            }
        }
    }

    /// A handler that answers with a stored record as it is, a secret column included.
    fn record_answered(&mut self, fi: usize, n: Node<'p>) {
        let f = &self.prog.files[fi];
        let java = &self.prog.java;
        let Some(ret) = n.child_by_field_name("type").map(|t| text(f, t)).filter(|_| java_route(f, n)) else { return };
        let mods = |n: Node| named_children(n).into_iter().find(|c| c.kind() == "modifiers").map(|m| text(f, m).to_string()).unwrap_or_default();
        let class_mods = java.enclosing(fi, n).map(|c| java.classes[c].mods.clone()).unwrap_or_default();
        // (Spring's plain @Controller answers with a page)
        let page = java::annotated(&class_mods, &["Controller"]) && f.text.contains("org.springframework") && !java::annotated(&mods(n), &["ResponseBody"]) && !ret.contains("ResponseEntity");
        if let Some(what) = java.shown_secret(fi, ret).filter(|_| !page) {
            self.pattern_hit("sensitive-response", n.child_by_field_name("name").unwrap_or(n), format!("the answer includes `{what}`"));
        }
    }

    /// `this` of a Java method: a value of the class it is written in.
    fn this_value(&self, fi: usize, n: Node<'p>) -> Option<Val> {
        if self.prog.files[fi].lang != Lang::Java {
            return None;
        }
        let c = self.prog.java.enclosing(fi, n)?;
        Some(Val { ty: Some(Rc::from(self.prog.java.full(c))), ..Default::default() })
    }

    /// The first-party class of a value.
    fn class_of_value(&self, v: &Val) -> Option<usize> {
        v.ty.as_deref().and_then(|t| self.prog.java.resolve(self.fidx(), t))
    }

    /// A read of a stored field that a request wrote.
    fn stored_value(&self, w: &StoredWrite, field: &str, n: Node<'p>) -> Val {
        let from = &self.prog.files[w.file].path;
        let o = Rc::new(Origin {
            file: self.fidx(),
            line: line(n),
            expr: norm(text(self.file(), n)),
            channel: format!("stored data: `{field}`, written from the request at {from}:{} (`{}`)", w.line, w.expr),
            weak: false,
        });
        // (not for paths: a stored file path is the server's own name for what it saved;
        // traversal is caught where the request's name went into it)
        let classes = w.classes & class::INPUT & !class::PATH;
        Val { t: if classes == 0 { vec![] } else { vec![Item { src: Src::Real(o), classes, approx: false, opaque: None, steps: Rc::new(vec![]) }] }, ..Default::default() }
    }

    /// `object.field` of a first-party Java class, also through its getter: what was put in the field
    /// here, else what the whole object carries, cut to what the field's type can hold; else what a
    /// request stored in that column, or what the framework bound to it.
    fn field_value(&mut self, object: &Val, class: usize, field: &str, n: Node<'p>) -> Val {
        let prog = self.prog;
        let java = &prog.java;
        let Some((owner, f)) = java.field(class, field) else { return Val { t: object.t.clone(), ..Default::default() } };
        let at = java.classes[owner].file;
        if let Some(c) = &f.constant {
            return Val { ty: Some("String".into()), ..Val::konst(K::Str(c.clone())) };
        }
        let mask = java.carries(at, &f.ty);
        let ty = self.typed(at, Some(&f.ty));
        let mut v = match object.coll.as_deref() {
            Some(Coll::Map { keys, other }) => match keys.iter().find(|(k, _)| k == field) {
                Some((_, x)) => return Val { ty: x.ty.clone().or(ty), ..x.clone() },
                None => {
                    let mut o = other.flat();
                    o.add_items(&object.t);
                    o
                }
            },
            _ => Val { t: object.t.clone(), ..Default::default() },
        };
        v = v.keep(mask);
        if !v.t.iter().any(|i| matches!(i.src, Src::Real(_))) {
            let name = format!("{}.{field}", java.classes[owner].name);
            if let Some(w) = self.stored.and_then(|s| s.fields.get(&(java.full(owner).to_string(), field.to_string()))) {
                v.add_items(&self.stored_value(w, &name, n).keep(mask).t);
            } else if mask & class::INPUT != 0 && java.bound_from_request(class, field) {
                let o = Rc::new(Origin { file: self.fidx(), line: line(n), expr: field.to_string(), channel: format!("the `{field}` form field (bound by the framework)"), weak: false });
                v.t.push(Item { src: Src::Real(o), classes: class::INPUT & mask, approx: false, opaque: None, steps: Rc::new(vec![]) });
            }
        }
        if !v.tainted() && java.secret(f) && self.frames.last().map_or(false, |fr| !fr.top) {
            let o = Rc::new(Origin { file: self.fidx(), line: line(n), expr: field.to_string(), channel: format!("the secret `{}.{field}`", java.classes[owner].name), weak: false });
            v.t.push(Item { src: Src::Real(o), classes: class::EXPOSED, approx: false, opaque: None, steps: Rc::new(vec![]) });
        }
        v.ty = ty;
        v
    }

    /// `object.field = value` of a first-party Java class. A column of a stored record keeps it.
    fn field_written(&mut self, class: usize, field: &str, value: &Val, at: Node<'p>) {
        let java = &self.prog.java;
        let Some((owner, f)) = java.field(class, field) else { return };
        if !java.entity(owner) && !java.entity(class) {
            return;
        }
        let mask = java.carries(java.classes[owner].file, &f.ty);
        let column = format!("{}.{field}", java.full(owner));
        let expr: String = norm(text(self.file(), at)).chars().take(80).collect();
        for item in value.keep(mask).deep_items().into_iter().filter(|i| i.classes & class::INPUT != 0) {
            // a value read from the store is not written by this request
            if matches!(&item.src, Src::Real(o) if o.weak || o.channel.starts_with("stored data")) {
                continue;
            }
            let hit = Hit { rule: STORED, file: self.fidx(), line: line(at), col: 1, end_line: line(at), sink: expr.clone(), item: Some(item), tmpl: None, detail: Some(column.clone()), via: None };
            self.frames.last_mut().unwrap().hits.push(hit);
        }
    }

    /// Put a value into a field of a local object.
    fn set_field(env: &mut Env, key: &str, field: &str, v: Val) {
        let mut o = env.get(key).cloned().unwrap_or_default();
        let (mut keys, other) = match o.coll.as_deref() {
            Some(Coll::Map { keys, other }) => (keys.clone(), other.clone()),
            _ => (vec![], Val::default()),
        };
        keys.retain(|(k, _)| k != field);
        keys.push((field.to_string(), v.bounded(2)));
        o.coll = Some(Rc::new(Coll::Map { keys, other }));
        env.set(key, o);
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
        if self.depth == 0 {
            return None;
        }
        let key = (r, self.depth);
        if let Some(s) = self.summaries.0.read().expect("no panic while held").get(&key) {
            return s.clone();
        }
        self.depth -= 1;
        let s = self.summarize(r).map(Rc::new);
        self.depth += 1;
        self.summaries.0.write().expect("no panic while held").insert(key, s.clone());
        s
    }

    fn summarize(&mut self, r: FnRef) -> Option<Summary> {
        let f = &self.prog.files[r.file];
        let node = find_fn_node(f, r)?;
        self.frames.push(Frame { hits: Vec::new(), ret: Val::default(), file: r.file, html_return: false, route_path: None, top: false, elem: false, nested: 0 });
        let saved_budget = self.budget;
        self.budget = 0;
        let mut env = Env::default();
        let whole = |i: usize| Item { src: Src::Param(i), classes: ALL, approx: false, opaque: None, steps: Rc::new(vec![]) };
        for (i, p) in function_params(f, node).into_iter().enumerate() {
            let carries = p.ty.as_deref().filter(|_| f.lang == Lang::Java).map_or(u32::MAX, |t| self.prog.java.carries(r.file, t));
            env.set(&p.name, Val { t: vec![whole(i)], ty: self.typed(r.file, p.ty.as_deref()), ..Default::default() }.keep(carries));
        }
        if let Some(this) = self.this_value(r.file, node) {
            env.set("this", Val { t: vec![whole(THIS)], ..this });
        }
        self.exec_body(node, &mut env);
        self.budget = saved_budget;
        let fr = self.frames.pop().unwrap();
        // one of each: a loop body and the branches around a call say the same thing many times, and
        // every caller would carry every copy on
        let mut seen: HashSet<(&'static str, usize, u32, u32, usize, Option<String>)> = HashSet::new();
        let hits = fr
            .hits
            .into_iter()
            .filter(|h| match h.item.as_ref().map(|i| &i.src) {
                Some(Src::Param(p)) => seen.insert((h.rule, h.file, h.line, h.col, *p, h.detail.clone())),
                _ => false,
            })
            .collect();
        Some(Summary { ret: fr.ret, hits })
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
                    if lang == Lang::Java {
                        // the declared type, unless the value's own says more (`var`, a response's writer)
                        if let Some(t) = ty.as_deref().filter(|t| *t != "var" && *t != "Object") {
                            v = v.keep(self.prog.java.carries(self.fidx(), t));
                            if v.ty.is_none() || t.contains('<') || self.prog.java.resolve(self.fidx(), t).is_some() && self.class_of_value(&v).is_none() {
                                v.ty = self.typed(self.fidx(), Some(t));
                            }
                        }
                    } else if v.ty.is_none() {
                        v.ty = ty.as_deref().map(Rc::from);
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
                if lang == Lang::Java {
                    self.java_answer(&v, n);
                }
                // (JS/TS: a handler or the service behind it returning `{ error, stack: err.stack }`)
                if self.file().lang.is_js() {
                    let f = self.file();
                    if let Some(o) = named_children(n).into_iter().next().filter(|c| c.kind() == "object" || c.kind() == "as_expression" || c.kind() == "satisfies_expression") {
                        if stack_pair(f, o) {
                            self.pattern_hit("error-disclosure", n, "the error's stack is returned".into());
                        }
                    }
                }
                // a route that returns a dict literal (FastAPI, Flask) sends it as JSON
                if self.file().lang == Lang::Python {
                    let f = self.file();
                    // `return {"msg": f"{e}"}` inside `except ... as e`
                    if let Some(alias) = except_alias(f, n) {
                        let t = text(f, n);
                        if [format!("{{{alias}}}"), format!("{{{alias}!"), format!("{{str({alias})}}"), format!("{{repr({alias})}}")].iter().any(|p| t.contains(p.as_str())) {
                            self.pattern_hit("error-disclosure", n, format!("the caught error `{alias}` is returned"));
                        }
                    }
                    if let Some(d) = named_children(n).into_iter().next().filter(|c| c.kind() == "dictionary" || c.kind() == "expression_list") {
                        let route = enclosing_named_fn(f, n).and_then(|(fnode, _)| fnode.parent()).filter(|p| p.kind() == "decorated_definition").map_or(false, |p| {
                            let t = text(f, p);
                            let head = &t[..t.find("def ").unwrap_or(0)];
                            [".get(", ".post(", ".put(", ".patch(", ".delete(", ".route(", ".api_route("].iter().any(|m| head.contains(m))
                        });
                        if route {
                            if let Some(k) = sensitive_pair(f, d) {
                                self.pattern_hit("sensitive-response", n, format!("the route returns `{k}`"));
                            }
                        }
                    }
                }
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
                for var in cond.map(|c| self.members(c, true)).unwrap_or_default() {
                    if let Some(v) = e1.get(&var).map(|v| v.strip(class::INPUT)) {
                        e1.set(&var, v);
                    }
                }
                let f1 = cons.map(|c| self.exec(c, &mut e1)).unwrap_or(Flow::Normal);
                let mut e2 = env.clone();
                if f1 != Flow::Normal {
                    if let Some(c) = cond {
                        let known = self.members(c, false).into_iter().map(|v| (v, class::INPUT));
                        for (var, mask) in self.rejection_guards(c).into_iter().chain(known) {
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

    /// Names that are one of a fixed set the program wrote when a condition holds (`COLUMNS.has(sort) && ...`,
    /// `sort in COLUMNS`), or when it does not (`!COLUMNS.has(sort) || ...`, `sort not in COLUMNS`).
    fn members(&self, cond: Node<'p>, holds: bool) -> Vec<String> {
        let f = self.file();
        let mut out = Vec::new();
        let mut stack = vec![(cond, holds)];
        while let Some((x, holds)) = stack.pop() {
            match x.kind() {
                "parenthesized_expression" => stack.extend(named_children(x).into_iter().map(|c| (c, holds))),
                "unary_expression" | "not_operator" if x.kind() == "not_operator" || x.child_by_field_name("operator").map_or(false, |o| text(f, o) == "!") => {
                    stack.extend(named_children(x).into_iter().map(|c| (c, !holds)))
                }
                "boolean_operator" | "binary_expression" => {
                    let op = x.child_by_field_name("operator").map(|o| text(f, o)).unwrap_or("");
                    if (matches!(op, "&&" | "and") && holds) || (matches!(op, "||" | "or") && !holds) {
                        stack.extend(named_children(x).into_iter().map(|c| (c, holds)));
                    }
                }
                "comparison_operator" => {
                    let kids = named_children(x);
                    let mut c = x.walk();
                    let op = x.children(&mut c).filter(|c| !c.is_named()).map(|c| text(f, c)).collect::<Vec<_>>().join(" ");
                    if let ([v, set], true) = (kids.as_slice(), op == if holds { "in" } else { "not in" }) {
                        if v.kind() == "identifier" && self.fixed_set(*set) {
                            out.push(text(f, *v).to_string());
                        }
                    }
                }
                "method_invocation" | "call_expression" if holds => {
                    let fun = x.child_by_field_name("function").unwrap_or(x);
                    let name = fun.child_by_field_name("name").or_else(|| fun.child_by_field_name("property")).map(|n| text(f, n)).unwrap_or("");
                    let arg = x.child_by_field_name("arguments").map(named_children).unwrap_or_default();
                    if let (Some(set), "has" | "includes" | "contains" | "containsKey", [a]) = (fun.child_by_field_name("object"), name, arg.as_slice()) {
                        let mut a = *a;
                        while matches!(a.kind(), "as_expression" | "parenthesized_expression" | "non_null_expression") {
                            let Some(inner) = named_children(a).into_iter().next() else { break };
                            a = inner;
                        }
                        if a.kind() == "identifier" && self.fixed_set(set) {
                            out.push(text(f, a).to_string());
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    /// Is this a collection written in the code: a literal, or a constant that is set to one?
    fn fixed_set(&self, n: Node<'p>) -> bool {
        let here = self.file();
        let literal = |t: &str| {
            let t = t.trim_start();
            ["[", "{", "(", "new Set", "new Map", "Set.of(", "List.of(", "Map.of(", "Arrays.asList(", "ImmutableSet.of(", "ImmutableList.of(", "Object.freeze(", "frozenset(", "set("].iter().any(|p| t.starts_with(p))
        };
        if matches!(n.kind(), "array" | "list" | "set" | "tuple") {
            return true;
        }
        let name = text(here, n).rsplit('.').next().unwrap_or("");
        if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '$') {
            return false;
        }
        // set once, where it is declared: in this file, else (imported) in another
        let declared = |f: &SourceFile| {
            f.text.match_indices(name).find_map(|(i, _)| {
                let (before, after) = (&f.text[..i], &f.text[i + name.len()..]);
                let word = before.ends_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '$' | '.')) || after.starts_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$');
                let head = before.rsplit(['\n', ';', '{', '}']).next().unwrap_or("");
                let constant = match f.lang {
                    Lang::Java => head.contains("final ") || head.contains("static "),
                    Lang::Python => head.is_empty(),
                    _ => head.trim_end().ends_with("const") || head.contains("readonly") || head.contains("static "),
                };
                let value = after.trim_start().strip_prefix(':').and_then(|a| a.split_once('=')).map(|(_, v)| v).or_else(|| after.trim_start().strip_prefix('='))?;
                (!word && constant && !value.starts_with('=')).then(|| literal(value))
            })
        };
        declared(here).or_else(|| self.prog.files.iter().filter(|f| f.lang.is_js() == here.lang.is_js() && f.path != here.path).find_map(declared)).unwrap_or(false)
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

    /// A count compared against a limit, or capped, somewhere in the enclosing function.
    fn size_capped(&self, at: Node<'p>, var: &str) -> bool {
        let f = self.file();
        let mut scope = at;
        while let Some(p) = scope.parent() {
            scope = p;
            if is_function_kind(f.lang, p.kind()) {
                break;
            }
        }
        let t = text(f, scope).to_ascii_lowercase();
        let v = var.trim().to_ascii_lowercase();
        let base = v.rsplit('.').next().unwrap_or(&v).to_string();
        // (Math.min / min() / clamp() on the value itself clear it in the taint)
        [format!("{base} >"), format!("{base}>"), format!("{base} >="), format!("> {base}"), format!("{base} <= max"), format!("{base} > max")].iter().any(|p| t.contains(p.as_str()))
            || t.contains(".max(") // zod/yup .max() on the schema
            || t.contains("max_") && t.contains(&base)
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
                    // for (i = 0; i < n; i++) with n from the request
                    if let Some(cond) = n.child_by_field_name("condition") {
                        let cond = if cond.kind() == "expression_statement" { named_children(cond).into_iter().next().unwrap_or(cond) } else { cond };
                        if cond.kind() == "binary_expression" {
                            let op = cond.child_by_field_name("operator").map(|o| text(f, o).to_string()).unwrap_or_default();
                            if matches!(op.as_str(), "<" | "<=") {
                                if let Some(r) = cond.child_by_field_name("right") {
                                    let v = self.eval(r, env);
                                    if !self.size_capped(cond, text(f, r)) {
                                        self.check_sink_val("unbounded-work", &v, cond, "the loop bound", None);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            "enhanced_for_statement" => {
                let it = n.child_by_field_name("value").map(|r| self.eval(r, env)).unwrap_or_default();
                if let Some(nm) = n.child_by_field_name("name") {
                    let mut el = element_of(&it);
                    let declared = n.child_by_field_name("type").map(|t| text(f, t)).filter(|t| *t != "var");
                    el.ty = match declared {
                        Some(t) => self.typed(self.fidx(), Some(t)),
                        None => it.ty.as_deref().and_then(java::element).map(Rc::from),
                    };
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
                            val.ty = self.typed(self.fidx(), Some(text(self.file(), t)));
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
                // a plain name that is a field of this class
                if f.lang == Lang::Java && env.get(name).is_none() && target.parent().map_or(false, |p| p.kind() == "assignment_expression") {
                    if let Some(c) = env.get("this").and_then(|this| self.class_of_value(this)) {
                        self.field_written(c, name, &v, target);
                    }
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
                if let Some(obj) = target.child_by_field_name("object").filter(|_| f.lang == Lang::Java) {
                    let ov = self.eval(obj, env);
                    if let Some(c) = self.class_of_value(&ov) {
                        self.field_written(c, pname, &v, target);
                    }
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
                        // a key the input picks (`for (k in req.body) patch[k] = req.body[k]`): the client
                        // chooses which fields the object has (a key from an allowlist does not)
                        (Some(Coll::Map { keys, other }), None) if iv.tainted() => {
                            let other = Val::join(&other, &v);
                            o.coll = Some(Rc::new(Coll::Map { keys, other }));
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
        let secretish = ["token", "secret", "password", "passwd", "nonce", "otp", "salt", "apikey", "api_key", "sessionid", "session_id", "csrf", "resetcode", "reset_code", "invite", "voucher", "coupon", "verifier", "challenge", "recovery"]
            .iter()
            .any(|s| l.contains(s))
            || matches!(l.as_str(), "code" | "pin" | "key" | "sid" | "verification" | "magic" | "magic_link" | "link_code" | "auth_code" | "authcode" | "one_time" | "passcode")
            || l.ends_with("_code") || l.ends_with("_pin") || l.ends_with("code") && l.len() > 4 && !l.contains("status") && !l.contains("error") && !l.contains("country") && !l.contains("zip") && !l.contains("postal") && !l.contains("color") && !l.contains("lang") && !l.contains("currency");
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
                if let (Lang::Java, None, Some(this)) = (lang, env.get(t), env.get("this").cloned()) {
                    // not a local: a field of this class or of one around it
                    if let Some(c) = self.class_of_value(&this).filter(|c| self.prog.java.field(*c, t).is_some()) {
                        return self.field_value(&this, c, t, n);
                    }
                }
                env.get(t).cloned().unwrap_or_default()
            }
            "this" if lang == Lang::Java => env.get("this").cloned().unwrap_or_default(),
            "this" | "self" | "super" => Val::default(),
            "field_access" | "member_expression" | "attribute" => {
                let t = text(f, n);
                if lang == Lang::Python && norm(t) == "request.path" {
                    if let Some(p) = self.frames.last().and_then(|fr| fr.route_path.clone()) {
                        return Val::konst(K::Str(p));
                    }
                }
                // multer picks an upload's folder, stored name and size itself, not the client
                if lang.is_js() {
                    let tn = norm(t);
                    if (tn.starts_with("req.file") || tn.starts_with("request.file")) && [".path", ".destination", ".filename", ".size"].iter().any(|s| tn.ends_with(s)) {
                        return Val::default();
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
                if lang == Lang::Java {
                    // `order.note`, or `Limits.MAX` of a class
                    let c = self.class_of_value(&ov).or_else(|| self.prog.java.resolve(fi, text(f, obj)).filter(|_| ov.ty.is_none()));
                    if let Some(c) = c.filter(|c| self.prog.java.field(*c, pname).is_some()) {
                        return self.field_value(&ov, c, pname, n);
                    }
                }
                // multer (under NestJS @UploadedFile) picks the stored folder, name and size itself, not the client
                if lang.is_js() && matches!(pname, "path" | "destination" | "filename" | "size") && !ov.t.is_empty() && ov.t.iter().all(|it| matches!(&it.src, Src::Real(o) if o.channel.contains("@UploadedFile"))) {
                    return Val::default();
                }
                // Flask-WTF: `form.username.data` of a form class built in this file is what the client posted
                if lang == Lang::Python && pname == "data" && obj.kind() == "attribute" && (f.text.contains("FlaskForm") || f.text.contains("wtforms") || f.text.contains("Form(")) {
                    let base = obj.child_by_field_name("object").map(|b| text(f, b)).unwrap_or("");
                    if base.to_ascii_lowercase().contains("form") && ov.t.is_empty() {
                        let mut v = Val::default();
                        let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(t), channel: "a form field (Flask-WTF)".into(), weak: false });
                        v.t.push(Item { src: Src::Real(o), classes: class::INPUT, approx: false, opaque: None, steps: Rc::new(vec![]) });
                        return v;
                    }
                }
                // busboy (under @fastify/multipart) gives an upload's base name, its folders cut off
                // (`preservePath` is off by default): it cannot climb out of a folder
                if lang.is_js() && pname == "filename" && ov.t.iter().any(|it| matches!(&it.src, Src::Real(o) if o.channel.starts_with("an uploaded form"))) {
                    let mut v = ov.strip(class::PATH);
                    v.coll = None;
                    v.is_obj = false;
                    return v;
                }
                if let (Some(st), Some(ty)) = (self.stored, ov.ty.as_deref()) {
                    if let Some(m) = ty.strip_prefix("row:") {
                        if let Some(w) = st.get(m, pname) {
                            return self.stored_value(w, &format!("{m}.{pname}"), n);
                        }
                        // a related row (log.webhook) is a row of that model
                        if let Some(rm) = model_of(pname) {
                            if st.has_model(&rm) {
                                return Val { ty: Some(Rc::from(format!("row:{rm}").as_str())), ..Default::default() };
                            }
                        }
                    }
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
                let mut parts: Vec<(String, Val)> = Vec::new();
                for c in named_children(n) {
                    if c.kind() == "template_substitution" {
                        let lit = &f.text[pos..c.start_byte()];
                        acc = Val::concat(&acc, &Val::konst(K::Str(lit.to_string())));
                        let e = named_children(c).into_iter().next().map(|e| self.eval(e, env)).unwrap_or_default();
                        acc = Val::concat(&acc, &e);
                        parts.push((lit.to_string(), e));
                        pos = c.end_byte();
                    }
                }
                if f.lang.is_js() && !parts.is_empty() {
                    self.query_language(n, &parts);
                    if let Some(what) = script_context_substitution(f, n) {
                        self.pattern_hit("xss", n, what);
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
                    return Val { k: v.k.clone(), t: v.keep(class::SECRET_CTX).t, ..Default::default() };
                }
                Val { ty: self.typed(fi, Some(&ty)).or(v.ty.clone()), ..v }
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
                // (A list of objects is JSON-like too: a Mongo pipeline, [{ $match: req.body.m }].)
                let is_obj = items.iter().any(|i| i.is_obj);
                Val { coll: Some(Rc::new(Coll::List { items, exact: true })), is_obj, ..Default::default() }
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

    /// A role/scope/tier from the request compared with a fixed value: the client asserts its own access.
    fn claim_check(&mut self, n: Node<'p>, a: Node<'p>, av: &Val, b: Node<'p>, bv: &Val) {
        if self.frames.last().map_or(false, |fr| fr.elem) {
            return;
        }
        let f = self.file();
        for (x, xv, y) in [(a, av, b), (b, bv, a)] {
            if y.kind() != "string" || !xv.tainted() {
                continue;
            }
            let lit = unquote(text(f, y));
            if lit.is_empty() || lit.len() > 40 {
                continue;
            }
            let name = text(f, x).to_ascii_lowercase();
            let last: String = name.rsplit(['.', '[']).next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            let claimish = ["role", "scope", "tier", "level", "permission", "access", "accounttype", "usertype", "isadmin", "privilege", "plan", "sharingmode", "grant", "clearance", "usergroup"]
                .iter()
                .any(|w| last.contains(w))
                && !["loglevel", "zoomlevel", "accessibility", "accesstoken", "planid", "levelid", "roleid", "explanation", "planned"].iter().any(|w| last.contains(w));
            // a field of the signed-in user's record (loaded by the session or token the request
            // carries) is the server's own data, not the client's claim
            let root: String = name.trim_start_matches("this.").split(['.', '[', '?']).next().unwrap_or("").chars().filter(|c| c.is_ascii_alphanumeric()).collect();
            let record = ["user", "me", "account", "viewer", "principal", "member", "actor", "worker", "employee", "staff", "session", "profile", "owner", "auth", "identity", "claims", "decoded", "jwt", "existing", "found", "target", "caller", "requester", "admin", "agent", "subject", "membership", "org", "tenant"]
                .iter()
                .any(|w| root == *w || root.ends_with(w) && root.len() <= w.len() + 8);
            if !claimish || record {
                continue;
            }
            let mut v = xv.clone();
            v.t.retain(|it| match &it.src {
                Src::Real(o) => !o.channel.starts_with("stored data"),
                Src::Param(_) => true,
            });
            self.check_sink_val("client-asserted-authz", &v, n, "an access check", None);
            return;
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
            if vals.len() == 2 && matches!(op.as_str(), "==" | "!=") {
                self.password_compared(n, kids[0], &vals[0], kids[1], &vals[1]);
                self.claim_check(n, kids[0], &vals[0], kids[1], &vals[1]);
            }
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
                // pathlib also when the base is a module-level Path the walker hasn't typed
                // (BASE_DIR / name, settings.MEDIA_ROOT / name, target.parent / name)
                let path_like = |x: Option<Node<'p>>| {
                    x.map_or(false, |x| {
                        let t = text(f, x).to_ascii_lowercase();
                        let last = t.rsplit('.').next().unwrap_or("");
                        ["dir", "path", "root", "folder", "base", "upload", "media", "storage", "home", "parent", "cwd()", "export", "static", "tmp", "temp", "cache", "store"].iter().any(|w| last.contains(w)) || t.starts_with("path(")
                    })
                };
                if f.lang == Lang::Python && op == "/" && (lv.ty.as_deref() == Some("Path") || (lv.int_k().is_none() && path_like(l))) {
                    // pathlib: base / user_segment
                    let mut v = Val::default();
                    v.add_items(&lv.deep_items());
                    v.add_items(&rv.deep_items());
                    v.ty = Some("Path".into());
                    return v;
                }
                // a number made of a predictable one is predictable
                Val::join(&lv.keep(class::SECRET_CTX), &rv.keep(class::SECRET_CTX)).only_items()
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
                if matches!(op.as_str(), "==" | "!=" | "===" | "!==") {
                    if let (Some(a), Some(b)) = (l, r) {
                        self.password_compared(n, a, &lv, b, &rv);
                        self.claim_check(n, a, &lv, b, &rv);
                    }
                }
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
        let mut recv_text = recv_node.map(|r| norm(text(f, r))).unwrap_or_default();
        let mut full = full;
        if lang == Lang::Python {
            let al = self.aliases.entry(fi).or_insert_with(|| Rc::new(python_aliases(&f.text))).clone();
            let head = full.split('.').next().unwrap_or("").to_string();
            if let Some(module) = al.get(&head) {
                full = format!("{}{}", module, &full[head.len()..]);
                if recv_text == head {
                    recv_text = module.clone();
                } else if let Some(rest) = recv_text.strip_prefix(&format!("{head}.")) {
                    recv_text = format!("{module}.{rest}");
                }
            }
        }

        // ---- Starlette/FastAPI/aiohttp request bodies are read by calling them: await request.json(),
        // request.body(), request.form(), request.text()
        if lang == Lang::Python && !is_new && matches!(name.as_str(), "json" | "body" | "form" | "text" | "stream" | "post" | "read") && (recv_text == "request" || recv_text.ends_with(".request") || recv_text == "req") {
            if let Some(ch) = rules::source_member(lang, &format!("request.{}", if name == "form" || name == "post" { "form" } else if name == "json" { "json" } else { "body" })) {
                let mut v = Val::default();
                let o = Rc::new(Origin { file: fi, line: line(n), expr: format!("{}()", norm(&full)), channel: ch, weak: false });
                v.t.push(Item { src: Src::Real(o), classes: class::INPUT, approx: false, opaque: None, steps: Rc::new(vec![]) });
                v.is_obj = name == "json" || name == "form" || name == "post";
                return v;
            }
        }

        // ---- a callee that is itself an expression (`new Function(body)(ctx)`, `make(x)(y)`, `(await load())(z)`):
        // evaluate it, so what happens inside it is seen
        if let Some(fnode) = n.child_by_field_name("function") {
            if matches!(fnode.kind(), "new_expression" | "call_expression" | "parenthesized_expression" | "await_expression") {
                let _ = self.eval(fnode, env);
            }
        }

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
                if lang.is_js() && matches!(a.kind(), "arrow_function" | "function_expression" | "function") {
                    self.run_callback(a, &name, &recv_val, env);
                }
                // a Java lambda's value, to the call it is handed to, is what it returns
                let v = if a.kind() == "lambda_expression" { self.run_callback(a, &name, &recv_val, env) } else { v };
                args.push((a, v));
            }
        }
        let recv_ty_owned: Option<String> = recv_val.ty.as_deref().map(|s| s.to_string());
        if lang == Lang::Java {
            if let Some(v) = self.java_call(n, &name, recv_node, &recv_val, &args, is_new, env) {
                return v;
            }
        }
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

        // ---- express-session / cookie-session: the session cookie goes over plain HTTP unless
        // `cookie.secure` (or cookie-session's `secure`) is set
        if lang.is_js() && !is_new && matches!(name.as_str(), "session" | "cookieSession")
            && (f.text.contains("express-session") || f.text.contains("cookie-session"))
        {
            if let Some((a, _)) = args.first().filter(|(a, _)| a.kind() == "object" && !named_children(*a).iter().any(|c| c.kind() == "spread_element")) {
                let t: String = text(f, *a).split('\n').map(|l| l.split("//").next().unwrap_or("")).collect::<Vec<_>>().join("\n").replace(' ', "");
                if !t.contains("secure:true") && !t.contains("secure:process") && !t.contains("secure:isProd") && !t.contains("secure:config") && !t.contains("secure:env") && !t.contains("secure:'auto'") && !t.contains("secure:\"auto\"") {
                    self.pattern_hit("insecure-cookie", n, format!("`{full}()` sets its session cookie without `secure`"));
                }
            }
        }
        // `res.setHeader('Set-Cookie', `token=${t}; HttpOnly`)` with no Secure attribute
        if lang.is_js() && matches!(name.as_str(), "setHeader" | "header" | "set" | "append") {
            if let (Some((k, _)), Some((v, _))) = (args.first(), args.get(1)) {
                let kt = text(f, *k).to_ascii_lowercase();
                let vt = text(f, *v).to_ascii_lowercase();
                let session = ["token", "session", "sess", "sid", "jwt", "auth"].iter().any(|w| vt.split('=').next().unwrap_or("").contains(w));
                if kt.contains("set-cookie") && session && !vt.contains("secure") {
                    self.pattern_hit("insecure-cookie", n, "a session cookie set by hand without `Secure`".into());
                }
            }
        }
        // ---- session cookies set without HttpOnly / Secure. Only when the options can be read
        // (none given, or written inline with no spread): a shared options object is not judged.
        let cookie_call = (lang.is_js() && !is_new && (name == "cookie" || name == "setCookie" || (name == "set" && recv_text.ends_with("cookies()") || name == "set" && recv_text.ends_with(".cookies"))))
            || (lang == Lang::Python && name == "set_cookie");
        if cookie_call {
            if let Some(cname) = args.first().and_then(|(_, v)| v.str_k()).map(|s| s.to_ascii_lowercase()) {
                let session = ["token", "session", "sess", "sid", "jwt", "auth", "access", "refresh", "remember", "login"].iter().any(|w| cname.contains(w))
                    && !cname.contains("csrf") && !cname.contains("xsrf");
                let readable = match lang {
                    Lang::Python => !args.iter().any(|(a, _)| matches!(a.kind(), "dictionary_splat" | "list_splat")),
                    _ => match args.get(2) {
                        None => true,
                        Some((a, _)) => a.kind() == "object" && !named_children(*a).iter().any(|c| c.kind() == "spread_element"),
                    },
                };
                if session && readable {
                    let set = |key: &str| kwargs.iter().any(|(k, v)| k.eq_ignore_ascii_case(key) && !matches!(v.as_str(), "false" | "False" | "0" | "None"));
                    let said = |key: &str| kwargs.iter().any(|(k, _)| k.eq_ignore_ascii_case(key));
                    if !set("httponly") {
                        self.pattern_hit("cookie-no-httponly", n, format!("`{}(\"{}\", …)` without httpOnly", full, cname));
                    }
                    if !said("secure") {
                        self.pattern_hit("insecure-cookie", n, format!("`{}(\"{}\", …)` without secure", full, cname));
                    }
                }
            }
        }

        // ---- a password stored or compared through a fast hash (MD5, SHA-1, SHA-2 are built to be
        // fast: a leaked table is brute-forced at billions of guesses a second)
        let lname = name.to_ascii_lowercase();
        let fast_hash = (lang.is_js() && name == "update" && recv_text.contains("createHash("))
            || (lang == Lang::Python && full.starts_with("hashlib.") && !full.contains("pbkdf2") && !full.contains("scrypt"))
            || ((lname.contains("md5") || lname.contains("sha1") || lname.contains("sha256") || lname.contains("sha512")) && !lname.contains("hmac"));
        if fast_hash {
            let pw = |t: &str| {
                let t = t.to_ascii_lowercase();
                (t.contains("password") || t.contains("passwd") || t.contains("passphrase") || t.contains("pwd") || t.contains("passcode") || (t.contains("credential") && !t.contains("api") && !t.contains("key")))
                    && !t.contains("reset")
                    && !t.contains("token")
            };
            if let Some((a, _)) = args.iter().find(|(a, _)| pw(text(f, *a))) {
                let shown: String = text(f, *a).chars().take(40).collect();
                let at = line(n);
                self.frames.last_mut().unwrap().hits.retain(|h| !(h.rule == "weak-hash" && h.line == at));
                self.pattern_hit("weak-password-hash", n, format!("`{}({})`", full, shown));
            }
        }

        // ---- bcrypt with a cost the caller picks or a low default: `bcrypt.hash(pw, opts.rounds || 4)`,
        // `genSalt(dto.cost)`. Under 10 rounds a leaked table falls to a GPU in hours.
        if lang.is_js() && f.text.contains("bcrypt") && (recv_text.contains("bcrypt") || recv_text.is_empty()) {
            let cost = match name.as_str() {
                "hash" | "hashSync" if args.len() >= 2 => Some(args[1].0),
                "genSalt" | "genSaltSync" if !args.is_empty() => Some(args[0].0),
                _ => None,
            };
            if let Some(c) = cost {
                let t = text(f, c).trim().to_string();
                if let Some(why) = weak_bcrypt_cost(f, n, &t) {
                    self.pattern_hit("weak-password-hash", n, format!("`{}(…, {})`: {why}", full, t.chars().take(40).collect::<String>()));
                }
            }
        }

        if lang == Lang::Java {
            // PBKDF2 under the 10,000 rounds NIST SP 800-63B asks for at the least, bcrypt under 10, or no hash at all
            let few = |i: usize, least: i64| args.get(i).and_then(|(_, v)| v.int_k()).filter(|k| *k > 0 && *k < least);
            let weak = match name.as_str() {
                "PBEKeySpec" if is_new => few(2, 10_000),
                "BCryptPasswordEncoder" if is_new => few(0, 10),
                "gensalt" => few(0, 10),
                _ => None,
            };
            if let Some(k) = weak {
                self.pattern_hit("weak-password-hash", n, format!("`{full}` with {k} rounds"));
            }
            if matches!(full.as_str(), "NoOpPasswordEncoder.getInstance") || is_new && matches!(name.as_str(), "MessageDigestPasswordEncoder" | "StandardPasswordEncoder" | "Md4PasswordEncoder" | "LdapShaPasswordEncoder") {
                self.pattern_hit("weak-password-hash", n, format!("`{full}`"));
            }
            // a cookie made of a predictable value
            if name == "from" && recv_text.ends_with("ResponseCookie") {
                if let Some((a, v)) = args.get(1) {
                    self.check_sink_val("weak-random", &v.clone(), *a, &full, None);
                }
            }
        }

        // ---- spawn("sh", ["-c", cmd]): the shell runs the string after -c
        if lang.is_js() && matches!(name.as_str(), "spawn" | "spawnSync" | "execFile" | "execFileSync") && f.text.contains("child_process") {
            let shell = args.first().and_then(|(_, v)| v.str_k()).map_or(false, |p| matches!(p.rsplit('/').next().unwrap_or(p), "sh" | "bash" | "zsh" | "dash" | "cmd" | "cmd.exe" | "powershell" | "pwsh"));
            if shell && !kwargs.iter().any(|(k, v)| k == "shell" && v != "false") {
                if let Some((_, v)) = args.get(1) {
                    let v = v.clone();
                    self.check_sink_val("command-injection", &v, n, &full, None);
                }
            }
        }
        // ---- Fastify: reply.send(html) in a handler that declares text/html
        if lang.is_js() && name == "send" && (recv_text == "reply" || recv_text.starts_with("reply.")) {
            let mut scope = n;
            while let Some(p) = scope.parent() {
                scope = p;
                if is_function_kind(lang, p.kind()) {
                    break;
                }
            }
            if text(f, scope).to_ascii_lowercase().contains("text/html") {
                if let Some((_, v)) = args.first() {
                    let v = v.clone();
                    self.check_sink_val("xss", &v, n, &full, None);
                }
            }
        }
        // ---- Angular: bypassSecurityTrust* turns sanitizing off for the value it is given
        if lang.is_js() && name.starts_with("bypassSecurityTrust") {
            if let Some((a, v)) = args.first() {
                if v.str_k().is_none() && !matches!(a.kind(), "string" | "template_string" if !text(f, *a).contains("${")) {
                    self.pattern_hit("xss", n, format!("`{}()` with a value that is not a constant", full));
                }
            }
        }

        // ---- a literal key handed to an API that signs or encrypts with it
        {
            let quoted = |t: &str| {
                let t = t.trim();
                t.len() >= 3 && ((t.starts_with('\'') && t.ends_with('\'')) || (t.starts_with('"') && t.ends_with('"')) || (t.starts_with('`') && t.ends_with('`') && !t.contains("${")))
            };
            let key_arg: Option<usize> = if lang.is_js() {
                match name.as_str() {
                    "sign" | "verify" if recv_text == "jwt" || recv_text == "jsonwebtoken" || recv_text == "JWT" => Some(1),
                    "createHmac" | "createCipheriv" | "createDecipheriv" => Some(1),
                    "cookieParser" if recv_text.is_empty() => Some(0),
                    _ => None,
                }
            } else if lang == Lang::Python {
                match full.as_str() {
                    "jwt.encode" | "jwt.decode" => Some(1),
                    "hmac.new" => Some(0),
                    _ => None,
                }
            } else {
                None
            };
            let lit_key = key_arg.and_then(|i| args.get(i)).map_or(false, |(a, v)| v.str_k().map_or(false, |k| !k.is_empty()) && quoted(text(f, *a)));
            // session({ secret: 'x' }), expressJwt({ secret: 'x' }), new JwtStrategy({ secretOrKey: 'x' })
            let lit_opt = lang.is_js() && kwargs.iter().any(|(k, v)| matches!(k.as_str(), "secret" | "secretOrKey" | "secretOrPrivateKey" | "privateKey" | "jwtSecret" | "signingKey") && quoted(v));
            if lit_key || lit_opt {
                self.pattern_hit("hardcoded-key", n, format!("`{full}()` is given a key written in the code"));
            }
        }

        // ---- JS/TS: an error's stack in the JSON a route answers with (res.json, NextResponse.json,
        // Remix json(), Response.json, reply.send), whatever the error variable is called
        if lang.is_js()
            && matches!(name.as_str(), "json" | "send" | "jsonp" | "end")
            && !recv_text.to_ascii_lowercase().contains("log")
            && args.iter().any(|(a, _)| stack_pair(f, *a))
        {
            self.pattern_hit("error-disclosure", n, format!("the error's stack is sent by `{full}()`"));
        }
        // ---- a caught error sent back in the response (message, stack, or the whole object)
        let responds = if lang.is_js() {
            matches!(name.as_str(), "send" | "json" | "end" | "write" | "jsonp" | "render") && (recv_text.starts_with("res") || recv_text.starts_with("reply") || recv_text.starts_with("response") || recv_text.starts_with("ctx"))
        } else if lang == Lang::Python {
            matches!(name.as_str(), "jsonify" | "make_response" | "Response" | "HttpResponse" | "JsonResponse" | "JSONResponse" | "HTMLResponse" | "PlainTextResponse" | "HttpResponseServerError")
        } else {
            false
        };
        if responds && (!args.is_empty() || !kwargs.is_empty()) {
            // names bound to a caught error around this call: catch (e) / except X as e / (err, ...) => callbacks
            let mut names: Vec<String> = Vec::new();
            let mut p = n.parent();
            while let Some(x) = p {
                match x.kind() {
                    "catch_clause" => {
                        if let Some(par) = x.child_by_field_name("parameter") {
                            names.push(text(f, par).to_string());
                        }
                    }
                    "except_clause" => {
                        let t = text(f, x);
                        if let Some(head) = t.split(':').next() {
                            if let Some((_, alias)) = head.rsplit_once(" as ") {
                                names.push(alias.trim().to_string());
                            }
                        }
                    }
                    "arrow_function" | "function_expression" | "function" => {
                        if let Some(ps) = x.child_by_field_name("parameters").or_else(|| x.child_by_field_name("parameter")) {
                            let first = named_children(ps).into_iter().next().map(|c| text(f, c).to_string()).unwrap_or_else(|| text(f, ps).to_string());
                            if matches!(first.as_str(), "err" | "error" | "e" | "ex" | "exc") {
                                names.push(first);
                            }
                        }
                    }
                    _ => {}
                }
                if is_function_kind(lang, x.kind()) && !matches!(x.kind(), "arrow_function" | "function_expression" | "function") {
                    break;
                }
                p = x.parent();
            }
            let shown = args.iter().map(|(a, _)| text(f, *a).to_string()).chain(kwargs.iter().map(|(_, v)| v.clone())).collect::<Vec<_>>().join(", ");
            // every argument node, keyword values included
            let arg_nodes: Vec<Node> = n.child_by_field_name("arguments").map(|an| named_children(an)).unwrap_or_default();
            let names: Vec<String> = names.into_iter().filter(|nm| !nm.is_empty() && nm.chars().all(|c| c.is_alphanumeric() || c == '_')).collect();
            let mut leaks = lang == Lang::Python && shown.contains("format_exc(");
            let mut stack: Vec<Node> = arg_nodes;
            while let Some(x) = stack.pop() {
                if leaks {
                    break;
                }
                let k = x.kind();
                if k == "string" || k == "template_string" && !text(f, x).contains("${") || k == "comment" {
                    continue;
                }
                if (k == "identifier" || k == "shorthand_property_identifier") && names.iter().any(|nm| nm == text(f, x)) {
                    // climb through (e as Error), e!, (e) to the access made on it
                    let mut top = x;
                    while let Some(p) = top.parent() {
                        if matches!(p.kind(), "parenthesized_expression" | "as_expression" | "non_null_expression" | "satisfies_expression") {
                            top = p;
                        } else {
                            break;
                        }
                    }
                    let parent = top.parent();
                    let is_key = parent.map_or(false, |p| p.kind() == "pair" && p.child_by_field_name("key").map_or(false, |kk| kk.id() == top.id()));
                    if is_key {
                        continue;
                    }
                    let field = parent.filter(|p| matches!(p.kind(), "member_expression" | "attribute") && p.child_by_field_name("object").map_or(false, |o| o.id() == top.id()))
                        .and_then(|p| p.child_by_field_name("property").or_else(|| p.child_by_field_name("attribute")))
                        .map(|q| text(f, q).to_string());
                    leaks = match field.as_deref() {
                        None => k == "shorthand_property_identifier" || parent.map_or(true, |p| !matches!(p.kind(), "binary_expression" | "comparison_operator")),
                        Some("stack" | "stackTrace" | "sql" | "sqlMessage" | "query" | "errors" | "toString" | "args" | "detail" | "original") => true,
                        // (.message alone is usually written for the client: an app's own HttpError, a validation
                        // message; on RealVuln, 9 of 10 .message responses were not labelled)
                        Some("message") => false,
                        _ => false,
                    };
                    continue;
                }
                let mut c = x.walk();
                stack.extend(x.named_children(&mut c));
            }
            if leaks {
                self.pattern_hit("error-disclosure", n, format!("`{}({})`", full, shown.chars().take(60).collect::<String>()));
            }
        }
        // ---- Python: sensitive fields sent back or written to disk as they are
        if lang == Lang::Python {
            let resp = matches!(name.as_str(), "JsonResponse" | "jsonify" | "make_response" | "ORJSONResponse" | "UJSONResponse");
            let store = matches!(name.as_str(), "write_text" | "write" | "writerow" | "writelines" | "dump") && !text(f, n).to_ascii_lowercase().contains("encrypt");
            if resp || store {
                if let Some(k) = args.iter().find_map(|(a, _)| sensitive_pair(f, *a)) {
                    if resp {
                        self.pattern_hit("sensitive-response", n, format!("the response includes `{k}`"));
                    } else {
                        self.pattern_hit("cleartext-storage", n, format!("`{k}` is written to a file by `{full}()` as plain text"));
                    }
                }
            }
        }
        // ---- JS/TS: an SSN, tax id or bank account number written to the database as it is
        if lang.is_js()
            && matches!(name.as_str(), "create" | "createMany" | "update" | "updateMany" | "upsert" | "save" | "insert" | "insertOne" | "insertMany" | "updateOne" | "values" | "set")
            && !text(f, n).to_ascii_lowercase().contains("encrypt")
            // (seed data is made up)
            && !f.path.to_ascii_lowercase().contains("seed")
        {
            if let Some(k) = args.iter().find_map(|(a, _)| if a.kind() == "object" { stored_identity_pair(f, *a) } else { None }) {
                self.pattern_hit("cleartext-storage", n, format!("`{k}` is stored by `{full}()` as plain text"));
            }
        }
        // (Python: `return str(e), 500` / `return f"error: {e}"` inside an except)
        if lang == Lang::Python && matches!(name.as_str(), "str" | "repr" | "format_exc") {
            let inside_return = {
                let mut p = n.parent();
                let mut r = false;
                while let Some(x) = p {
                    if x.kind() == "return_statement" { r = true; break; }
                    // (through the response it is wrapped in: `return jsonify({'error': str(e)})`)
                    let wrapper = x.kind() == "call" && x.child_by_field_name("function").map_or(false, |c| {
                        let t = text(f, c);
                        let last = t.rsplit('.').next().unwrap_or(t);
                        matches!(last, "jsonify" | "JsonResponse" | "make_response" | "Response" | "HttpResponse" | "JSONResponse" | "HTMLResponse" | "render_template" | "render")
                    });
                    if is_function_kind(lang, x.kind()) || (x.kind() == "call" && !wrapper) { break; }
                    p = x.parent();
                }
                r
            };
            let in_except_on_arg = name == "format_exc" || {
                let a = args.first().map(|(a, _)| text(f, *a).to_string()).unwrap_or_default();
                let mut p = n.parent();
                let mut hit = false;
                while let Some(x) = p {
                    if x.kind() == "except_clause" {
                        if let Some(head) = text(f, x).split(':').next() {
                            hit = head.rsplit_once(" as ").map_or(false, |(_, al)| al.trim() == a);
                        }
                        break;
                    }
                    if is_function_kind(lang, x.kind()) { break; }
                    p = x.parent();
                }
                hit
            };
            if inside_return && in_except_on_arg {
                self.pattern_hit("error-disclosure", n, format!("`{full}()` of the caught error is returned"));
            }
        }

        // ---- mass assignment: a whole request object (or spread of one) written into a record
        {
            // the part of a value that is not a known, explicitly built set of fields
            fn whole(v: &Val) -> Val {
                match v.coll.as_deref() {
                    Some(Coll::Map { other, .. }) => other.clone(),
                    _ => v.clone(),
                }
            }
            let mut targets: Vec<Node<'p>> = Vec::new();
            let spread_of = |o: Node<'p>, targets: &mut Vec<Node<'p>>| {
                for c in named_children(o) {
                    if c.kind() == "spread_element" {
                        if let Some(x) = named_children(c).into_iter().next() {
                            targets.push(x);
                        }
                    }
                }
            };
            if lang.is_js() && rules::db_write(&ci) && model_of(&recv_text).is_some() {
                let objs: Vec<Node<'p>> = args.iter().map(|(a, _)| *a).filter(|a| a.kind() == "object").collect();
                let mut data: Option<Node<'p>> = None;
                for o in &objs {
                    for pnode in named_children(*o) {
                        if pnode.kind() == "pair" {
                            let k = pnode.child_by_field_name("key").map(|x| unquote(text(f, x))).unwrap_or_default();
                            if matches!(k.as_str(), "data" | "$set" | "values" | "update" | "create") {
                                data = pnode.child_by_field_name("value");
                            }
                        }
                    }
                }
                match data {
                    Some(d) if d.kind() == "object" => spread_of(d, &mut targets),
                    Some(d) => targets.push(d),
                    None => match args.last() {
                        Some((a, _)) if a.kind() == "object" => spread_of(*a, &mut targets),
                        Some((a, _)) => targets.push(*a),
                        None => {}
                    },
                }
            }
            if lang.is_js() && full == "Object.assign" && args.len() >= 2 && !(args[0].0.kind() == "object" && named_children(args[0].0).is_empty()) {
                for (a, _) in args.iter().skip(1) {
                    if a.kind() == "object" { spread_of(*a, &mut targets) } else { targets.push(*a) }
                }
            }
            // drizzle: db.update(table).set({ ...updates })
            if lang.is_js() && name == "set" && recv_text.contains(".update(") {
                if let Some((a, _)) = args.first() {
                    if a.kind() == "object" { spread_of(*a, &mut targets) } else { targets.push(*a) }
                }
            }
            if lang == Lang::Python {
                let model_call = name.chars().next().map_or(false, |c| c.is_ascii_uppercase()) || rules::db_write(&ci) || name == "update";
                if model_call {
                    if let Some(an) = n.child_by_field_name("arguments") {
                        for c in named_children(an) {
                            if c.kind() == "dictionary_splat" {
                                if let Some(x) = named_children(c).into_iter().next() {
                                    targets.push(x);
                                }
                            }
                        }
                    }
                }
                if full.ends_with("__dict__.update") {
                    if let Some((a, _)) = args.first() {
                        targets.push(*a);
                    }
                }
                // a dict holding access or money fields updated wholesale from the client's object:
                // workset.update(await request.json()) lets the client set `role` / `is_admin` / `credit_limit`
                if name == "update" && args.len() == 1 && !rules::db_write(&ci) {
                    let guarded = matches!(recv_val.coll.as_deref(), Some(Coll::Map { keys, .. }) if keys.iter().any(|(k, _)| sensitive_field(k)));
                    if guarded {
                        targets.push(args[0].0);
                    }
                }
            }
            for t in targets {
                let v = whole(&self.eval(t, env));
                self.check_sink_val("mass-assignment", &v, n, &full, None);
            }
            // setattr(obj, name_from_request, value): the client picks the attribute
            if lang == Lang::Python && full == "setattr" && args.len() >= 2 {
                let v = args[1].1.clone();
                self.check_sink_val("mass-assignment", &v, n, &full, None);
            }
        }

        // ---- SQL text built from input and handed to an executor whose code is not in the scan
        // (`run_query(query)`, `db_execute(sql)`): one argument, no bound parameters
        if lang == Lang::Python && !is_new && args.len() == 1 && recv_node.is_none() {
            let l = name.to_ascii_lowercase();
            let executor = (l.contains("query") || l.contains("execute") || l.contains("sql")) && !l.starts_with("parse") && !l.starts_with("build") && !l.starts_with("make") && !l.starts_with("format");
            if executor && !self.prog.fn_index.contains_key(&(name.clone(), 1)) && !self.prog.fn_index.contains_key(&(name.clone(), 2)) {
                let v = args[0].1.clone();
                let sqlish = v.tmpl.as_ref().map_or(false, |t| {
                    t.iter().any(|p| matches!(p, Part::Lit(x) if { let u = x.to_ascii_uppercase(); ["SELECT ", "INSERT ", "UPDATE ", "DELETE ", " WHERE "].iter().any(|k| u.contains(k)) }))
                });
                if sqlish {
                    let a = args[0].0;
                    self.check_sink_val("sql-injection", &v, a, &full, None);
                }
            }
        }

        // ---- prototype pollution: a merge that copies every key of its source into its target and
        // calls itself for nested objects, with no guard for `__proto__` / `constructor`. Its recursive
        // call is where `target.__proto__` becomes the merge target: the sink is the value passed there.
        if lang.is_js() && !is_new && recv_node.is_none() {
            if let Some((fnode, fname)) = enclosing_named_fn(f, n) {
                if fname == name {
                    if let Some(si) = unguarded_merge_source(f, fnode) {
                        if let Some((a, v)) = args.get(si) {
                            let v = v.clone();
                            self.check_sink_val("prototype-pollution", &v, *a, &full, None);
                        }
                    }
                }
            }
        }

        // ---- a JWT read without checking its signature (on the server: a browser reading its own token is not trusting it)
        let js_server = lang.is_js() && !["/components/", "/client/", "/frontend/", "/web/src/", "/pages/", "/hooks/", "/store/", "/views/", "/composables/"].iter().any(|d| format!("/{}", f.path).contains(d));
        let no_verify = match lang {
            Lang::Python => full.ends_with("jwt.decode")
                && (kwargs.iter().any(|(k, v)| k == "verify" && v == "False")
                    || kwargs.iter().any(|(k, v)| k == "options" && v.replace(' ', "").contains("verify_signature\":False"))
                    || kwargs.iter().any(|(k, v)| k == "options" && v.replace(' ', "").contains("verify_signature':False"))),
            _ if lang.is_js() => {
                js_server
                    && ((name == "decode"
                        && ((recv_text == "jwt" || recv_text == "jsonwebtoken") && (f.text.contains("'jsonwebtoken'") || f.text.contains("\"jsonwebtoken\""))
                            || recv_text.ends_with(".jwt") && (f.text.contains("@fastify/jwt") || f.text.contains("fastify-jwt") || f.text.contains("FastifyInstance") || recv_text.starts_with("app") || recv_text.starts_with("fastify") || recv_text.starts_with("request") || recv_text.starts_with("req"))))
                        || (name == "decodeJwt" && f.text.contains("jose"))
                        || (name == "createDecoder" && f.text.contains("fast-jwt")))
            }
            Lang::Java => {
                // the method the call sits in: a verify() there means the token was checked first
                let method = {
                    let mut p = n.parent();
                    let mut body = "";
                    while let Some(x) = p {
                        if is_function_kind(lang, x.kind()) {
                            body = text(f, x);
                            break;
                        }
                        p = x.parent();
                    }
                    body
                };
                let verified_here = method.contains(".verify(") || method.contains("verifyWith(") || method.contains("JWSVerifier");
                // auth0 java-jwt: JWT.decode reads the claims and never checks the signature
                (name == "decode" && (recv_text == "JWT" || recv_text.ends_with(".JWT")) && f.text.contains("auth0") && !verified_here)
                    // jjwt: parseClaimsJwt / parseUnsecuredClaims take an unsigned token; parse() takes either
                    || matches!(name.as_str(), "parseClaimsJwt" | "parsePlaintextJwt" | "parseUnsecuredClaims")
                    || (name == "parse" && (recv_text.contains("Jwts.parser") || recv_text.contains("parserBuilder")) && f.text.contains("io.jsonwebtoken"))
                    // Nimbus: SignedJWT.parse / JWTParser.parse only split the token
                    || (name == "parse" && matches!(recv_text.rsplit('.').next().unwrap_or(""), "SignedJWT" | "JWTParser" | "PlainJWT") && !verified_here)
            }
            _ => false,
        };
        if no_verify {
            self.pattern_hit("jwt-unverified", n, format!("`{}()` reads the token without verifying it", full));
        }
        // a verify that lets the token pick no signature (`algorithms: ['HS256', 'none']`) or is told to skip it
        if js_server && args.len() >= 2 {
            let at = text(f, n);
            let opts: String = args.iter().skip(1).map(|(a, _)| text(f, *a)).collect::<Vec<_>>().join(" ").replace(' ', "");
            let none_alg = (name.contains("erif") || name == "createVerifier") && (opts.contains("'none'") || opts.contains("\"none\"")) && opts.contains("algorithms");
            let skip = ["skipSignatureCheck:true", "verifySignature:false", "ignoreSignature:true", "skipVerify:true", "noVerify:true", "verify:false"].iter().any(|k| opts.contains(k));
            if none_alg {
                self.pattern_hit("jwt-unverified", n, format!("`{}()` accepts a token signed with `none`", full));
            } else if skip {
                self.pattern_hit("jwt-unverified", n, format!("`{}` is told not to check the signature", at.chars().take(60).collect::<String>()));
            }
        }
        // a token's payload segment decoded by hand (`token.split('.')[1]` base64-decoded) where nothing
        // checks its signature
        if js_server && (full == "Buffer.from" || full == "atob" || name == "decode" && recv_text.contains("base64")) {
            let a0 = args.first().map(|(a, _)| text(f, *a).replace(' ', "")).unwrap_or_default();
            let segment = a0.contains(".split('.')[1]") || a0.contains(".split(\".\")[1]") || a0.ends_with("[1]") && (a0.contains("part") || a0.contains("seg") || a0.contains("piece"));
            let b64 = full == "atob" || name == "decode" || args.get(1).map_or(false, |(a, _)| text(f, *a).contains("base64"));
            if segment && b64 {
                let mut scope = n;
                while let Some(p) = scope.parent() {
                    scope = p;
                    if is_function_kind(lang, p.kind()) {
                        break;
                    }
                }
                let st = text(f, scope);
                let checks = ["createHmac", "timingSafeEqual", ".verify(", "jwtVerify", "createVerify", "subtle.verify", "verifySignature", "crypto.verify"].iter().any(|k| st.contains(k));
                if !checks {
                    self.pattern_hit("jwt-unverified", n, "the token's payload is decoded by hand and its signature never checked".into());
                }
            }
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

        if lang == Lang::Java && recv_val.ty.as_deref() == Some("File") && matches!(name.as_str(), "delete" | "createNewFile" | "mkdir" | "mkdirs" | "renameTo" | "listFiles" | "list") {
            self.check_sink_val("path-traversal", &recv_val.clone(), n, &full, None);
        }
        if lang == Lang::Java && is_new && name == "File" {
            let mut v = Val { ty: Some("File".into()), ..Default::default() };
            args.iter().for_each(|(_, a)| v.add_items(&a.deep_items()));
            return v;
        }

        // ---- unbounded work: Array(n), "x".repeat(n), Buffer.alloc(n), Array.from({ length: n }), range(n)
        {
            let size_arg: Option<usize> = if lang.is_js() {
                match name.as_str() {
                    "Array" if full == "Array" || is_new => Some(0),
                    "repeat" if !recv_text.is_empty() => Some(0),
                    "alloc" | "allocUnsafe" if recv_text == "Buffer" => Some(0),
                    "fill" if recv_text.starts_with("new Array(") || recv_text.starts_with("Array(") => None,
                    _ => None,
                }
            } else if lang == Lang::Python {
                match name.as_str() {
                    "range" if full == "range" => Some(if args.len() >= 2 { 1 } else { 0 }),
                    _ => None,
                }
            } else {
                None
            };
            if let Some(i) = size_arg {
                if let Some((a, v)) = args.get(i) {
                    if !self.size_capped(n, text(f, *a)) {
                        let v = v.clone();
                        self.check_sink_val("unbounded-work", &v, n, &full, None);
                    }
                }
            }
            if lang.is_js() && full == "Array.from" {
                if let Some((a, _)) = args.first() {
                    if a.kind() == "object" {
                        for pnode in named_children(*a) {
                            if pnode.kind() == "pair" && pnode.child_by_field_name("key").map_or(false, |k| text(f, k) == "length") {
                                if let Some(vn) = pnode.child_by_field_name("value") {
                                    let v = self.eval(vn, env);
                                    if !self.size_capped(n, text(f, vn)) {
                                        self.check_sink_val("unbounded-work", &v, n, &full, None);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // ---- an uploaded file written to disk with no type check in the function
        if lang.is_js() && matches!(name.as_str(), "writeFile" | "writeFileSync" | "createWriteStream" | "mv") || lang == Lang::Python && matches!(name.as_str(), "save" | "write_bytes") {
            let data = if lang.is_js() {
                match name.as_str() {
                    "mv" => Some(recv_val.clone()),
                    "createWriteStream" => None,
                    _ => args.get(1).map(|(_, v)| v.clone()),
                }
            } else if name == "save" {
                // werkzeug FileStorage.save(path): the receiver is the upload (a Django model's
                // save() takes no path and its data is not a file)
                if args.is_empty() {
                    None
                } else {
                    let mut v = recv_val.clone();
                    v.t.retain(|it| matches!(&it.src, Src::Real(o) if o.channel.contains("file")));
                    Some(v)
                }
            } else {
                args.first().map(|(_, v)| v.clone())
            };
            // a destination the client names is reported as path traversal, whose fix (a generated
            // name under a fixed directory) covers this too
            let dest = if lang.is_js() || name == "save" { args.first().map(|(_, v)| v.clone()) } else { Some(recv_val.clone()) };
            let dest_tainted = dest.map_or(false, |d| d.deep_items().iter().any(|it| it.classes & class::PATH != 0 && matches!(it.src, Src::Real(_))));
            if let Some(v) = data.filter(|_| !dest_tainted) {
                let mut scope = n;
                while let Some(p) = scope.parent() {
                    scope = p;
                    if is_function_kind(lang, p.kind()) {
                        break;
                    }
                }
                let t = text(f, scope).to_ascii_lowercase();
                let checked = ["mimetype", "mime", "content_type", "contenttype", ".type", "extname", "splitext", "allowed", "allowlist", "whitelist", "endswith(", "filetype", "magic", "image/", "accept", "valid_ext", "is_image", "sharp(", "jimp", "imagesize", "file-type"].iter().any(|w| t.contains(w));
                if !checked {
                    // the bytes of an upload: a file field, form data, a raw body or buffer
                    let mut v = v;
                    v.t.retain(|it| match &it.src {
                        Src::Real(o) => {
                            let c = o.channel.to_ascii_lowercase();
                            ["file", "upload", "formdata", "form data", "arraybuffer", "blob", "the request body", "multipart"].iter().any(|w| c.contains(w))
                        }
                        Src::Param(_) => true,
                    });
                    self.check_sink_val("unrestricted-upload", &v, n, &full, None);
                }
            }
        }
        // the same in Java: Files.copy(upload.getInputStream(), target), upload.transferTo(target)
        if lang == Lang::Java {
            let (data, dest) = match name.as_str() {
                "copy" if recv_text.ends_with("Files") => (args.first().map(|a| a.1.clone()), args.get(1).map(|a| a.1.clone())),
                "write" if recv_text.ends_with("Files") => (args.get(1).map(|a| a.1.clone()), args.first().map(|a| a.1.clone())),
                "transferTo" => (Some(recv_val.clone()), args.first().map(|a| a.1.clone())),
                _ => (None, None),
            };
            // (a folder the client names is reported by itself; the upload's own name is part of this)
            let picked = dest.map_or(false, |d| d.deep_items().iter().any(|i| i.classes & class::PATH != 0 && matches!(&i.src, Src::Real(o) if !o.channel.contains("upload"))));
            if let Some(mut v) = data.filter(|_| !picked) {
                v = Val { t: v.deep_items(), ..Default::default() };
                v.t.retain(|i| !matches!(&i.src, Src::Real(o) if !o.channel.starts_with("the uploaded file")));
                self.check_sink_val("unrestricted-upload", &v, n, &full, None);
            }
        }
        // multer diskStorage without a fileFilter
        if lang.is_js() && name == "diskStorage" && !f.text.contains("fileFilter") {
            self.pattern_hit("unrestricted-upload", n, "multer stores every upload to disk and no fileFilter checks its type".into());
        }

        if lang == Lang::Java {
            // markup built by hand into an answer: ResponseEntity.ok("<h1>" + x), Response.ok(page).type(TEXT_HTML)
            let html = enclosing_named_fn(f, n).and_then(|(m, _)| java_sends_html(f, m));
            if matches!(name.as_str(), "body" | "ok" | "entity" | "just") {
                if let Some((_, v)) = args.first().filter(|(_, v)| html != Some(false) && (html == Some(true) || is_markup(v))) {
                    self.check_sink_val("xss", &v.clone(), n, &full, None);
                }
            }
            if name == "setProperty" && args.len() == 2 && args[0].1.str_k() == Some("innerHTML") {
                self.check_sink_val("xss", &args[1].1.clone(), n, &full, None);
            }
            // the message of an error a library threw; an error of the app's own says what the app wrote
            if matches!(name.as_str(), "getMessage" | "getLocalizedMessage" | "toString" | "getCause" | "getStackTrace") && args.is_empty() {
                if let Some(r) = recv_node.filter(|r| r.kind() == "identifier" && caught_from_library(self.prog, fi, *r, matches!(name.as_str(), "getMessage" | "getLocalizedMessage"))) {
                    let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(text(f, n)), channel: format!("the text of the caught error `{}`", text(f, r)), weak: false });
                    return Val { t: vec![Item { src: Src::Real(o), classes: class::ERROR, approx: false, opaque: None, steps: Rc::new(vec![]) }], ..Default::default() };
                }
            }
        }

        // ---- an account made with a password that stands in the code: `bcrypt.hash('password123', 12)`
        if let Some(i) = rules::password_made(&ci) {
            let arg = args.get(i).map(|(a, v)| (*a, v.clone())).or_else(|| {
                let k = kwvals.iter().find(|(k, _)| k == "password")?;
                Some((n, k.1.clone()))
            });
            if let Some((a, v)) = arg {
                if v.str_k().map_or(false, |s| !s.is_empty()) && !v.tainted() {
                    let at = if a.kind() == "identifier" { declared_at(f, text(f, a), a).unwrap_or(a) } else { a };
                    self.pattern_hit("hardcoded-secret", at, format!("`{full}()` makes a password of text in the code"));
                    // (the text itself, to tell one password from another; never shown)
                    self.frames.last_mut().unwrap().hits.last_mut().unwrap().tmpl = Some(vec![Part::Lit(v.str_k().unwrap_or("").to_string())]);
                }
            }
        }

        // ---- a password asked of the database: `SELECT ... WHERE email = ? AND password = ?`
        if let Some(q) = args.first().and_then(|(_, v)| v.tmpl.as_ref()) {
            let sql: String = q.iter().map(|p| if let Part::Lit(l) = p { l.as_str() } else { "?" }).collect::<String>().to_ascii_lowercase();
            let compact = sql.replace([' ', '\'', '"', '`'], "");
            if rules::sinks(&ci).iter().any(|s| s.rule == "sql-injection") && sql.trim_start().starts_with("select") && (compact.contains("password=") || compact.contains("passwd=")) {
                for (_, v) in &args {
                    self.check_sink_val("unlimited-signin", &v.clone(), n, &full, None);
                }
            }
        }
        if lang == Lang::Java {
            if let (Some(r), "equals", Some((a, v))) = (recv_node, name.as_str(), args.first()) {
                self.password_compared(n, r, &recv_val, *a, &v.clone());
            }
            // Spring's own sign-in form or header: it counts nothing by itself
            if matches!(name.as_str(), "formLogin" | "httpBasic") && !args.first().map_or(false, |(a, _)| text(f, *a).contains("disable")) && f.text.contains("springframework.security") {
                self.pattern_hit("unlimited-signin", n, format!("`{name}` checks passwords as often as asked"));
            }
            // a sign-in written by hand: Spring changes the session id only in its own filters
            let saves_identity = name == "setAttribute" && args.first().map_or(false, |(a, _)| text(f, *a).ends_with("SPRING_SECURITY_CONTEXT_KEY") || text(f, *a).contains("SPRING_SECURITY_CONTEXT"))
                || name == "saveContext" && f.text.contains("SecurityContextRepository");
            let off = name == "none" && matches!(recv_node.map(|r| r.kind()), Some("identifier")) && {
                let mut p = n.parent();
                let mut hit = false;
                while let Some(x) = p.filter(|x| !matches!(x.kind(), "expression_statement" | "block")) {
                    hit |= x.kind() == "method_invocation" && x.child_by_field_name("name").map_or(false, |m| text(f, m) == "sessionFixation");
                    p = x.parent();
                }
                hit
            };
            let renews = enclosing_named_fn(f, n).map_or(false, |(m, _)| ["changeSessionId(", ".invalidate(", "onAuthentication("].iter().any(|w| text(f, m).contains(w)));
            if off || saves_identity && !renews {
                self.pattern_hit("session-fixation", n, format!("`{full}()`"));
            }
        }

        // ---- sinks
        for sm in rules::sinks(&ci) {
            if sm.rule == "xss" && lang == Lang::Java && enclosing_named_fn(f, n).and_then(|(m, _)| java_sends_html(f, m)) == Some(false) {
                continue;
            }
            for (i, (a, v)) in args.iter().enumerate() {
                if !sm.args.has(i) {
                    continue;
                }
                // (in Python, anything taken out of a JSON body can itself be a dict: {"$ne": null})
                let from_json = lang == Lang::Python
                    && v.t.iter().any(|i| matches!(&i.src, Src::Real(o) if o.channel == "the JSON body" || o.expr.ends_with("request.json()") || o.expr.ends_with("request.json")) || i.steps.iter().any(|s| s.note == PARSED_OBJECT));
                if sm.object_only && !v.is_obj && !from_json {
                    continue;
                }
                // {"name": name} with a query-string or form value: a string cannot become {"$ne": ...};
                // only a value that came out of JSON, or a $where, carries an operator
                if sm.rule == "nosql-injection" && lang == Lang::Python && a.kind() == "dictionary" && !from_json && !text(f, *a).contains("$where") {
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
                if k == "args" || k == "cmd" || sm.rule == "unlimited-signin" {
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

        // ---- new URL('/login', request.url): a fixed path on the server's own address
        if lang.is_js() && is_new && name == "URL" && args.len() == 2 && fixed_target(&args[0].1) {
            return args[0].1.clone();
        }

        // ---- JSON.parse of input: an object whose keys the client chose (a cookie, a route parameter, an
        // uploaded file or a form field holding JSON). The step marks it, so a record written from it is
        // mass assignment even though the input it came from was one string.
        let parses = if lang.is_js() {
            matches!(full.as_str(), "JSON.parse" | "JSON5.parse" | "superjson.parse" | "devalue.parse")
        } else {
            lang == Lang::Python && matches!(full.as_str(), "json.loads" | "ujson.loads" | "orjson.loads" | "simplejson.loads" | "yaml.safe_load")
        };
        if !is_new && parses {
            if let Some((_, a)) = args.first().filter(|(_, a)| a.tainted()) {
                let mut v = Val::default();
                for it in a.deep_items() {
                    let mut steps = (*it.steps).clone();
                    steps.push(StepR { file: fi, line: line(n), note: PARSED_OBJECT.to_string() });
                    if steps.len() > 12 {
                        steps.remove(1);
                    }
                    v.t.push(Item { steps: Rc::new(steps), classes: it.classes | class::MASS, ..it.clone() });
                }
                v.is_obj = true;
                return v;
            }
        }

        // ---- sources
        if let Some(src) = rules::source_call(&ci, first_lit.as_deref()) {
            let o = Rc::new(Origin { file: fi, line: line(n), expr: norm(text(f, n)), channel: src.channel, weak: src.weak_random });
            let mut classes = if src.weak_random { class::SECRET_CTX } else { class::INPUT };
            // a cookie that carries a session or token names a session, it states no role: a role looked
            // up from it is the server's (only a cookie named for a role, tier or scope is the client's claim)
            if o.channel.starts_with("a cookie") {
                let named = args.first().map(|(a, _)| text(f, *a).to_ascii_lowercase()).unwrap_or_default();
                if !["role", "tier", "plan", "admin", "perm", "scope", "group", "level", "access", "grant", "claim", "staff", "privilege"].iter().any(|w| named.contains(w)) {
                    classes &= !class::CLAIM;
                }
            }
            let mut v = Val::default();
            v.t.push(Item { src: Src::Real(o), classes, approx: false, opaque: None, steps: Rc::new(vec![]) });
            if matches!(name.as_str(), "getParameterMap" | "get_json" | "getCookies" | "getParameterValues") {
                v.is_obj = true;
            }
            return v;
        }

        // ---- a database write: which model fields take request data (stored taint, pass 1)
        if self.stored.is_none() && rules::db_write(&ci) {
            if let Some(model) = model_of(&recv_text) {
                self.record_writes(&model, &args, &kwvals, n, env);
            }
        }

        // ---- logs: request text in a log line (CWE-117); a secret or the whole request body logged (CWE-532)
        let log_call = {
            let r = recv_text.trim_start_matches("this.").to_ascii_lowercase();
            let loggerish = r == "console" || r.ends_with("logger") || r == "log" || r == "logging" || r == "winston" || r == "pino" || r == "req.log" || r == "request.log" || r == "fastify.log" || r == "app.log" || r == "current_app.logger"
                || (r.ends_with("log") && !["dialog", "catalog", "changelog", "backlog", "blog", "prolog", "eventlog"].iter().any(|x| r.ends_with(x)));
            if lang.is_js() {
                loggerish && matches!(name.as_str(), "log" | "info" | "warn" | "error" | "debug" | "trace" | "fatal" | "verbose" | "notice")
            } else if lang == Lang::Python {
                loggerish && matches!(name.as_str(), "debug" | "info" | "warning" | "warn" | "error" | "exception" | "critical" | "log")
            } else {
                // slf4j, log4j, commons-logging, java.util.logging: by the logger's type (Lombok's `log` has none written)
                let logger = match recv_ty_owned.as_deref() {
                    Some(t) => matches!(java::simple(t), "Logger" | "Log"),
                    None => r == "log" && f.text.contains("lombok"),
                };
                logger && matches!(name.as_str(), "trace" | "debug" | "info" | "warn" | "error" | "fatal" | "warning" | "severe" | "fine" | "log")
            }
        };
        if log_call {
            // Only text built into the line: a template, a concatenation, an f-string, or a value
            // formatted in by logging's %s. A structured field ({ q }, extra={...}) or a whole object
            // is serialized with escapes. Only values that can carry a raw line break: a body or
            // query value, not the URL path, a header or a cookie (HTTP can't carry one there),
            // nor a stored row.
            let py_format = lang == Lang::Python && args.first().map_or(false, |(a, _)| a.kind() == "string" && text(f, *a).contains('%'))
                || lang == Lang::Java && args.first().map_or(false, |(a, _)| text(f, *a).contains("{}"));
            for (i, (a, v)) in args.iter().enumerate() {
                let built = matches!(a.kind(), "binary_expression" | "binary_operator" | "concatenated_string")
                    || (a.kind() == "template_string" && text(f, *a).contains("${"))
                    || (a.kind() == "string" && lang == Lang::Python && text(f, *a).contains('{') && text(f, *a).starts_with(['f', 'F']))
                    || (py_format && i > 0 && !matches!(a.kind(), "dictionary" | "list" | "tuple"));
                if !built || v.is_obj {
                    continue;
                }
                let mut lv = v.clone();
                lv.t.retain(|it| match &it.src {
                    Src::Real(o) => {
                        let c = o.channel.to_ascii_lowercase();
                        !["path", "url", "header", "cookie", "host", "stored data", "referrer", "fragment"].iter().any(|w| c.contains(w))
                    }
                    Src::Param(_) => true,
                });
                self.check_sink_val("log-injection", &lv, *a, &full, None);
            }
            // names that hold secrets, or the auth header / cookie read inline
            let secret_name = |s: &str| {
                let l = s.to_ascii_lowercase().replace(['-', '_'], "");
                ["password", "passwd", "secret", "token", "authorization", "bearer", "cookie", "apikey", "credential", "cvv", "ssn", "cardnumber", "privatekey", "otp"].iter().any(|w| l.contains(w))
                    && !["count", "length", "len", "expires", "expiry", "expiresat", "used", "max", "type", "hash", "hashed", "reset", "changed", "valid", "set", "required", "policy", "name", "url", "path", "header", "id", "ids", "limit"].iter().any(|w| l.ends_with(w))
            };
            let mut why: Option<String> = None;
            for (a, _) in &args {
                let mut st = vec![*a];
                while let Some(x) = st.pop() {
                    if why.is_some() {
                        break;
                    }
                    match x.kind() {
                        "string" | "string_fragment" | "template_string" if x.kind() != "template_string" || !text(f, x).contains("${") => {
                            // a literal only counts as the header/cookie being read: headers.get("authorization")
                            let lit = unquote(text(f, x)).to_ascii_lowercase();
                            let around = x.parent().and_then(|p| p.parent()).map(|p| text(f, p).to_ascii_lowercase()).unwrap_or_default();
                            if (lit == "authorization" || lit == "cookie" || lit == "x-api-key") && (around.contains("header") || around.contains("meta")) {
                                why = Some(format!("the `{lit}` header"));
                            }
                            continue;
                        }
                        "identifier" | "property_identifier" | "shorthand_property_identifier" => {
                            let t = text(f, x);
                            if secret_name(t) {
                                why = Some(format!("`{t}`"));
                            } else if x.kind() == "identifier" && x.parent().map_or(true, |p| !matches!(p.kind(), "member_expression" | "attribute") || p.child_by_field_name("object") == Some(x)) {
                                // a whole request body: `body`, `payload` read from req.body / request.json()
                                let parent_is_member = x.parent().map_or(false, |p| matches!(p.kind(), "member_expression" | "attribute"));
                                if !parent_is_member {
                                    if let Some(b) = env.get(t) {
                                        let whole = b.t.iter().any(|i| match &i.src {
                                            Src::Real(o) => matches!(o.channel.as_str(), "body field" | "the request body" | "the JSON body" | "form fields") || o.channel.starts_with("the request body ("),
                                            _ => false,
                                        });
                                        if whole {
                                            why = Some(format!("the whole request body (`{t}`)"));
                                        }
                                    }
                                    // a whole submission handed to a service or helper: `dto`, `loginDto`, `rawPayload`, `submission`
                                    let l = t.to_ascii_lowercase();
                                    if why.is_none()
                                        && lang.is_js()
                                        && (l.ends_with("dto") || matches!(l.as_str(), "payload" | "rawpayload" | "submission" | "rawfields" | "rawbody" | "formfields" | "intake"))
                                    {
                                        why = Some(format!("the whole submission (`{t}`)"));
                                    }
                                }
                            }
                        }
                        "pair" => {
                            if let Some(vn) = x.child_by_field_name("value") {
                                st.push(vn);
                            }
                            continue;
                        }
                        // `{ submission: req.body }`, `...req.body`, `${JSON.stringify(req.headers)}`
                        "member_expression" if lang.is_js() && x.parent().map_or(true, |p| p.kind() != "member_expression") => {
                            let t = text(f, x).replace(' ', "");
                            if matches!(t.as_str(), "req.body" | "request.body" | "req.headers" | "request.headers" | "ctx.request.body") {
                                why = Some(format!("the whole request (`{t}`)"));
                            }
                        }
                        _ => {}
                    }
                    let mut c = x.walk();
                    st.extend(x.named_children(&mut c));
                }
            }
            let whole_body_arg = args.iter().any(|(a, _)| matches!(text(f, *a).replace(' ', "").as_str(), "req.body" | "request.body" | "request.json" | "request.data" | "request.POST" | "request.form" | "JSON.stringify(req.body)"));
            if why.is_none() && whole_body_arg {
                why = Some("the whole request body".into());
            }
            if let Some(w) = why {
                self.pattern_hit("sensitive-log", n, format!("{w} is written to the logs by `{full}()`"));
            }
        }

        // ---- an allowlist replace keeps only the listed characters: `name.replace(/[^a-zA-Z0-9.-]/g, '_')`,
        // `re.sub(r'[^\w.-]', '', name)`. Without `/` or `\` in the list the result cannot climb folders;
        // without `<>"'&` it cannot break out of HTML or a quoted SQL string.
        if matches!(name.as_str(), "replace" | "replaceAll" | "sub") {
            if let Some(allowed) = args.first().and_then(|(a, _)| allowlist_class(text(f, *a))) {
                let mut mask = 0;
                if !allowed.contains('/') && !allowed.contains('\\') {
                    mask |= class::PATH;
                }
                if !['<', '>', '"', '\'', '&'].iter().any(|c| allowed.contains(*c)) {
                    mask |= class::XSS | class::SQL;
                }
                if mask != 0 {
                    let src = if lang == Lang::Python && full.ends_with("re.sub") { args.get(2).map(|(_, v)| v.clone()) } else { Some(recv_val.clone()) };
                    if let Some(src) = src {
                        let mut v = Val::default();
                        v.add_items(&src.deep_items());
                        return v.strip(mask);
                    }
                }
            }
        }

        // ---- a string with its line breaks replaced is safe in a log line
        if matches!(name.as_str(), "replace" | "replaceAll" | "sub") {
            let pat = args.first().map(|(a, _)| text(f, *a)).unwrap_or("");
            if pat.contains("\\n") || pat.contains("\\r") || pat.contains("\\s") {
                let mut v = Val::default();
                if lang == Lang::Python && full.ends_with("re.sub") {
                    if let Some((_, s)) = args.get(2) {
                        v.add_items(&s.deep_items());
                    }
                } else {
                    v.add_items(&recv_val.deep_items());
                    for (_, a) in args.iter().skip(1) {
                        v.add_items(&a.deep_items());
                    }
                }
                return v.strip(class::LOG);
            }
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
            if let Some(v) = self.apply_summary(&ci, n, recv_node.is_some(), &recv_val, &args) {
                return v;
            }
        }

        if rules::safe_result(&ci) {
            // no taint, but keep the type (response.getWriter() is still an HTML writer)
            let mut v = Val::default();
            v.ty = result_type(lang, &name, &full, &recv_text, recv_ty_owned.as_deref());
            return v;
        }

        // ---- a database lookup returns stored rows: the request value that chose the row (an id,
        // a where clause) is not in what comes back. The receiver's own taint stays.
        if rules::lookup_result(&ci) {
            let mut v = Val::default();
            v.add_items(&recv_val.deep_items());
            v.ty = result_type(lang, &name, &full, &recv_text, recv_ty_owned.as_deref());
            if let (Some(st), Some(m)) = (self.stored, model_of(&recv_text)) {
                if st.has_model(&m) {
                    v.ty = Some(Rc::from(format!("row:{m}").as_str()));
                }
            }
            return v;
        }

        // ---- repository.create({ email, name }): the object it was given, not one the client shaped
        if lang.is_js() && matches!(name.as_str(), "create" | "build") && args.len() == 1 && args[0].1.coll.is_some() {
            return args[0].1.clone();
        }
        // ---- sql`... ${value}`: the tag sends values apart from the statement (sql.raw does not)
        if lang.is_js() && name == "sql" && args_node.map_or(false, |a| a.kind() == "template_string") {
            let body = args_node.map(|a| self.eval(a, env)).unwrap_or_default();
            return Val { is_obj: false, ..body.strip(class::SQL) };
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

    /// A call in Java on a value whose class is in the scan (or on the class itself, or its own
    /// methods): the language says what runs. None: a library's call, the tables below speak for it.
    #[allow(clippy::too_many_arguments)]
    fn java_call(&mut self, n: Node<'p>, name: &str, recv_node: Option<Node<'p>>, recv: &Val, args: &[(Node<'p>, Val)], is_new: bool, env: &mut Env) -> Option<Val> {
        let fi = self.fidx();
        let prog = self.prog;
        let java = &prog.java;
        if is_new {
            let ty = n.child_by_field_name("type").map(|t| text(self.file(), t))?;
            let c = java.resolve(fi, ty)?;
            let into = java.constructor(c, args.len()).unwrap_or_else(|| vec![None; args.len()]);
            let (mut keys, mut other) = (Vec::new(), Val::default());
            for ((a, v), field) in args.iter().zip(into) {
                match field {
                    Some(x) => {
                        let mask = java.field(c, &x).map_or(u32::MAX, |(o, f)| java.carries(java.classes[o].file, &f.ty));
                        self.field_written(c, &x, v, *a);
                        keys.push((x, v.keep(mask).bounded(2)));
                    }
                    None => other.add_items(&v.deep_items()),
                }
            }
            return Some(Val { ty: Some(Rc::from(java.full(c))), coll: Some(Rc::new(Coll::Map { keys, other })), ..Default::default() });
        }
        // a Lombok builder: each call puts one field, build() gives the object
        if let Some(full) = recv.ty.as_deref().and_then(|t| t.strip_prefix("builder:")) {
            if name == "build" {
                return Some(Val { ty: Some(Rc::from(full)), ..recv.clone() });
            }
            let c = java.resolve(fi, full)?;
            let (_, v) = args.first().filter(|_| args.len() == 1 && java.field(c, name).is_some())?;
            self.field_written(c, name, v, n);
            let mut scope = Env::default();
            scope.set("b", recv.clone());
            Self::set_field(&mut scope, "b", name, v.clone());
            return scope.get("b").cloned();
        }
        let on_class = recv_node.filter(|r| recv.ty.is_none() && matches!(r.kind(), "identifier" | "field_access") && !recv.tainted()).and_then(|r| java.resolve(fi, text(self.file(), r)));
        let this = env.get("this").cloned().unwrap_or_default();
        let (c, object) = match recv_node.map(|r| r.kind()) {
            None | Some("super") => (self.class_of_value(&this)?, &this),
            _ => (on_class.or_else(|| self.class_of_value(recv))?, recv),
        };
        let Some(t) = java.method(c, name, args.len()) else {
            if on_class.is_some() && args.is_empty() && matches!(name, "builder" | "newBuilder") {
                return Some(Val { ty: Some(Rc::from(format!("builder:{}", java.full(c)))), coll: Some(Rc::new(Coll::Map { keys: vec![], other: Val::default() })), ..Default::default() });
            }
            if java.classes[c].kind == Kind::Enum {
                return Some(Val { ty: Some(Rc::from(java.full(c))), ..Default::default() });
            }
            // a repository's inherited methods answer with stored rows, not with what was asked
            let row = java.repository_of(c).map(|r| java.canon(java.classes[c].file, &r))?;
            let ty = match name {
                "save" | "saveAndFlush" | "getReferenceById" | "getOne" | "getById" | "selectById" | "update" | "persist" => row,
                "findById" | "findOne" => format!("Optional<{row}>"),
                _ => format!("List<{row}>"),
            };
            return Some(Val { ty: Some(Rc::from(ty)), ..Default::default() });
        };
        let ret = java.canon(t.file, &t.ret);
        let mask = java.carries(t.file, &t.ret);
        match t.accessor.filter(|a| matches!(a, Accessor::Read(x) | Accessor::Write(x) if java.field(c, x).is_some())) {
            Some(Accessor::Read(x)) => return Some(self.field_value(&object.clone(), c, &x, n)),
            Some(Accessor::Write(x)) => {
                let v = args.first().map(|(_, v)| v.clone()).unwrap_or_default();
                self.field_written(c, &x, &v, n);
                if let Some(r) = recv_node.filter(|r| r.kind() == "identifier") {
                    let key = text(self.file(), r).to_string();
                    Self::set_field(env, &key, &x, v);
                    return env.get(&key).cloned();
                }
                return Some(object.clone());
            }
            None => {}
        }
        let object = object.clone();
        let mut v = self.apply_to(name, t.bodies, n, &object, 0, args).unwrap_or_default().keep(mask);
        v.ty = Some(Rc::from(ret));
        Some(v)
    }

    fn apply_summary(&mut self, ci: &CallInfo, n: Node<'p>, has_recv: bool, recv: &Val, args: &[(Node<'p>, Val)]) -> Option<Val> {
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
        // `this.dealsService.preview(...)`: an injected field's declared class names the method's owner
        // (NestJS / Angular constructor injection), whatever other classes share the method name
        if f.lang.is_js() && has_recv {
            if let Some(t) = ci.recv.strip_prefix("this.").filter(|x| !x.contains('.')).and_then(|field| js_field_type(f, field)) {
                for ar in [arity, arity + 1, arity.saturating_sub(1)] {
                    if let Some(v) = self.prog.fn_index.get(&(name.clone(), ar)) {
                        cands.extend(v.iter().copied().filter(|r| class_of(&self.prog.files[r.file], *r).as_deref() == Some(t.as_str())));
                    }
                    if !cands.is_empty() {
                        break;
                    }
                }
            }
        }
        for ar in [arity, arity + 1] {
            if !cands.is_empty() {
                break;
            }
            if let Some(v) = self.prog.fn_index.get(&(name.clone(), ar)) {
                let same: Vec<FnRef> = v.iter().copied().filter(|r| r.file == fi).collect();
                if !same.is_empty() {
                    cands = same;
                    break;
                }
                if v.len() == 1 && ar == arity {
                    cands = v.clone();
                }
            }
            if !cands.is_empty() {
                break;
            }
        }
        // `libuser.login(...)` / `userService.find(...)`: a receiver named like a module picks the
        // definition in that module, nearest the caller's folder first
        if cands.is_empty() && has_recv && !ci.recv.is_empty() && ci.recv.chars().all(|c| c.is_alphanumeric() || c == '_') {
            let caller_dir = f.path.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
            let stem_of = |p: &str| p.rsplit('/').next().unwrap_or(p).split('.').next().unwrap_or("").to_string();
            let mut found: Vec<FnRef> = Vec::new();
            for ar in [arity, arity + 1] {
                if let Some(v) = self.prog.fn_index.get(&(name.clone(), ar)) {
                    found.extend(v.iter().copied().filter(|r| stem_of(&self.prog.files[r.file].path) == ci.recv && class_of(&self.prog.files[r.file], *r).is_none()));
                }
            }
            let same_dir: Vec<FnRef> = found.iter().copied().filter(|r| self.prog.files[r.file].path.rsplit_once('/').map(|(d, _)| d).unwrap_or("") == caller_dir).collect();
            cands = if !same_dir.is_empty() { same_dir } else if found.len() == 1 { found } else { vec![] };
        }
        // a Python method's first parameter is the object
        self.apply_to(&name, cands, n, recv, has_recv as usize, args)
    }

    /// The value and the hits of a call that runs one of `cands`, from their summaries. A method that
    /// names its object as its first parameter (Python's `self`) skips `named_self` of them.
    fn apply_to(&mut self, name: &str, cands: Vec<FnRef>, n: Node<'p>, recv: &Val, named_self: usize, args: &[(Node<'p>, Val)]) -> Option<Val> {
        let fi = self.fidx();
        let mut out: Option<Val> = None;
        let ln = line(n);
        for r in cands {
            let Some(s) = self.summary(r) else { continue };
            let callee_file = &self.prog.files[r.file];
            let Some(node) = find_fn_node(callee_file, r) else { continue };
            let params = function_params(callee_file, node);
            let offset = if params.first().map_or(false, |p| p.name == "self" || p.name == "cls") { named_self } else { 0 };
            let arg_for = |pi: usize| -> Option<&Val> { if pi == THIS { Some(recv) } else { pi.checked_sub(offset).and_then(|ai| args.get(ai)).map(|x| &x.1) } };
            let call_step = StepR { file: fi, line: ln, note: format!("passed to `{}()`", name) };
            // return value, with the arguments put in for the parameters at every level of a returned
            // object or list (`return { cmd: opts.x }`, `out[name] = value; return out`)
            let subst_items = |items: &[Item]| -> Vec<Item> {
                let mut out = Vec::new();
                for it in items {
                    match &it.src {
                        Src::Real(_) => out.push(it.with_step(call_step.clone())),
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
                                    out.push(Item { src: a.src.clone(), classes, approx: a.approx || it.approx, opaque: a.opaque.clone().or(it.opaque.clone()), steps: Rc::new(steps) });
                                }
                            }
                        }
                    }
                }
                out
            };
            fn subst(r: &Val, depth: usize, items: &dyn Fn(&[Item]) -> Vec<Item>) -> Val {
                let mut v = Val::default();
                v.add_items(&items(&r.t));
                if r.t.is_empty() {
                    v.k = r.k.clone();
                }
                v.is_obj = r.is_obj;
                if depth < 4 {
                    v.coll = r.coll.as_deref().map(|c| {
                        Rc::new(match c {
                            Coll::Map { keys, other } => Coll::Map { keys: keys.iter().map(|(k, x)| (k.clone(), subst(x, depth + 1, items))).collect(), other: subst(other, depth + 1, items) },
                            Coll::List { items: xs, exact } => Coll::List { items: xs.iter().map(|x| subst(x, depth + 1, items)).collect(), exact: *exact },
                        })
                    });
                }
                v
            }
            let v = subst(&s.ret, 0, &subst_items);
            // sinks inside the callee reached by our arguments
            for h in &s.hits {
                let Some(it) = &h.item else { continue };
                let Src::Param(pi) = it.src else { continue };
                let Some(av) = arg_for(pi) else { continue };
                let rclass = rule_class(h.rule);
                // `api.get("/internal/matters/" + id)`: the helper calls its own host; the caller picks a path
                if matches!(h.rule, "ssrf" | "open-redirect") && fixed_target(av) {
                    continue;
                }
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
                    // the query/command/path was built here (template, f-string, concatenation) and handed
                    // whole to a helper that only runs it: the bug is here, so the finding is too
                    // (also when the value is this function's own parameter: a model method that builds the
                    // query its caller's input goes into; the deepest place a query was built wins)
                    if nh.via.is_none() && (matches!(a.src, Src::Real(_)) || h.rule == "sql-injection") && av.tmpl.as_ref().map_or(false, |t| t.iter().any(|p| matches!(p, Part::Lit(l) if !l.trim().is_empty()))) {
                        nh.via = Some((fi, ln));
                    }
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

    fn record_writes(&mut self, model: &str, args: &[(Node<'p>, Val)], kwvals: &[(String, Val)], at: Node<'p>, env: &mut Env) {
        let fi = self.fidx();
        let f = self.file();
        let ln = line(at);
        let from_request = |v: &Val| v.deep_items().iter().any(|i| i.classes & class::INPUT != 0 && matches!(&i.src, Src::Real(_) | Src::Param(_)));
        let mut out: Vec<(String, String)> = Vec::new();
        for (k, v) in kwvals {
            if from_request(v) && !id_like(k) {
                out.push((k.clone(), norm(text(f, at)).chars().take(80).collect()));
            }
        }
        // JS: the data object (prisma { data }, mongoose $set, or the last object argument)
        let objs: Vec<Node<'p>> = args.iter().map(|(a, _)| *a).filter(|a| a.kind() == "object").collect();
        let mut target = objs.last().copied();
        for o in &objs {
            for p in named_children(*o) {
                if p.kind() == "pair" {
                    let k = p.child_by_field_name("key").map(|x| unquote(text(f, x))).unwrap_or_default();
                    if k == "data" || k == "$set" || k == "values" {
                        target = p.child_by_field_name("value").filter(|x| x.kind() == "object").or(target);
                    }
                }
            }
        }
        if let Some(o) = target {
            for p in named_children(o) {
                let (k, vn) = match p.kind() {
                    "pair" => (p.child_by_field_name("key").map(|x| unquote(text(f, x))).unwrap_or_default(), p.child_by_field_name("value")),
                    "shorthand_property_identifier" => (text(f, p).to_string(), Some(p)),
                    "spread_element" => ("*".to_string(), named_children(p).into_iter().next()),
                    _ => continue,
                };
                let Some(vn) = vn else { continue };
                if id_like(&k) {
                    continue;
                }
                let v = self.eval(vn, env);
                if from_request(&v) {
                    out.push((k, norm(text(f, p)).chars().take(80).collect()));
                }
            }
        } else if let Some((a, v)) = args.last() {
            if let Some(Coll::Map { keys, .. }) = v.coll.as_deref() {
                // an object built earlier with known fields: each field on its own
                for (k, kv) in keys {
                    if from_request(kv) && !id_like(k) {
                        out.push((k.clone(), format!("{}.{}", norm(text(f, *a)), k).chars().take(80).collect()));
                    }
                }
            } else if kwvals.is_empty() && a.kind() != "object" && (v.is_obj || (!v.t.is_empty() && v.t.iter().all(|i| matches!(i.src, Src::Param(_))))) {
                // create(req.body) / save(dto): the request's whole object, every field
                if from_request(v) {
                    out.push(("*".to_string(), norm(text(f, *a)).chars().take(80).collect()));
                }
            }
        }
        for (field, expr) in out {
            self.writes.push(StoredWrite { model: model.to_string(), field, file: fi, line: ln, expr, classes: class::INPUT });
        }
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
        let at = place(n);
        let h = Hit { rule, file: fi, line: at.row as u32 + 1, col: at.column as u32 + 1, end_line: n.end_position().row as u32 + 1, sink: detail.clone(), item: None, tmpl: None, detail: Some(detail), via: None };
        self.frames.last_mut().unwrap().hits.push(h);
    }

    fn check_sink_val(&mut self, rule: &'static str, v: &Val, at: Node<'p>, sink: &str, _arg: Option<Node<'p>>) {
        if rule == "open-redirect" && fixed_target(v) {
            return;
        }
        if rule == "ssrf" && (fixed_target(v) || _arg.map_or(false, |a| fixed_target_text(text(self.file(), a)))) {
            return;
        }
        let rc = rule_class(rule);
        let fi = self.fidx();
        let spot = place(at);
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
                line: spot.row as u32 + 1,
                col: spot.column as u32 + 1,
                end_line: at.end_position().row as u32 + 1,
                sink: sink.to_string(),
                item: Some(it.clone()),
                tmpl: v.tmpl.clone(),
                detail: None,
                via: None,
            };
            self.frames.last_mut().unwrap().hits.push(h);
        }
    }
}

/// A record field that decides access or money: what a client must never set for itself.
fn sensitive_field(k: &str) -> bool {
    let k = k.to_ascii_lowercase();
    [
        "role", "roles", "is_admin", "admin", "is_staff", "is_superuser", "superuser", "permissions", "permission", "scope", "scopes", "credit_limit", "limit", "balance", "tier",
        "plan", "verified", "is_verified", "approved", "is_approved", "owner", "owner_id", "user_id", "account_id", "org_id", "tenant_id", "status", "state", "price", "discount",
        "quota", "is_active", "active", "group", "groups", "level", "access", "access_level",
    ]
    .contains(&k.as_str())
}

/// The declared class of a field: `private readonly docs: DocsService` (a constructor parameter) or `docs!: DocsService`.
fn js_field_type(f: &SourceFile, field: &str) -> Option<String> {
    for pre in ["readonly ", "private ", "public ", "protected "] {
        for pat in [format!("{pre}{field}: "), format!("{pre}{field}!: ")] {
            if let Some(i) = f.text.find(&pat) {
                let t: String = f.text[i + pat.len()..].chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                if t.chars().next().map_or(false, |c| c.is_uppercase()) {
                    return Some(t);
                }
            }
        }
    }
    None
}

/// The class a function is a method of.
fn class_of(f: &SourceFile, r: FnRef) -> Option<String> {
    let n = find_fn_node(f, r)?;
    let mut p = n.parent();
    while let Some(x) = p {
        if matches!(x.kind(), "class_declaration" | "class" | "abstract_class_declaration" | "class_definition") {
            return x.child_by_field_name("name").map(|nm| text(f, nm).to_string());
        }
        p = x.parent();
    }
    None
}

/// The function a node is in, with its name (`function merge`, `const merge = (...) =>`, a method).
/// The first key of a dict or object literal under `n` that names a value to keep on the server
/// (an SSN, a tax number, a full card number, a password), when its value is not masked. (An API key
/// is not one: a route that creates a key shows it to its owner once.)
fn sensitive_pair(f: &SourceFile, n: Node) -> Option<String> {
    const KEYS: [&str; 15] = [
        "ssn", "socialsecurity", "socialsecuritynumber", "taxref", "taxid", "ccnum", "card", "cardnumber", "creditcard", "creditcardnumber", "ccnumber", "cvv",
        "cvc", "password", "passwordhash",
    ];
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        if x.kind() == "pair" {
            if let (Some(k), Some(v)) = (x.child_by_field_name("key"), x.child_by_field_name("value")) {
                let key: String = text(f, k).chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
                let val = text(f, v).to_ascii_lowercase();
                let masked = ["mask", "***", "xxxx", "[-4:]", "last4", "redact", "hash", "encrypt"].iter().any(|m| val.contains(m))
                    || matches!(val.trim(), "none" | "null" | "\"\"" | "''" | "false" | "true");
                if KEYS.contains(&key.as_str()) && !masked {
                    return Some(text(f, k).trim_matches(|c| c == '"' || c == '\'').to_string());
                }
            }
        }
        let mut c = x.walk();
        stack.extend(x.named_children(&mut c));
    }
    None
}

/// The name a Python `except ... as e:` around `n` (in the same function) binds the error to.
fn except_alias(f: &SourceFile, n: Node) -> Option<String> {
    let mut p = n.parent();
    while let Some(x) = p {
        if x.kind() == "except_clause" {
            let head = text(f, x).split(':').next()?.to_string();
            return head.rsplit_once(" as ").map(|(_, a)| a.trim().to_string()).filter(|a| !a.is_empty());
        }
        if is_function_kind(f.lang, x.kind()) {
            return None;
        }
        p = x.parent();
    }
    None
}

/// A key of an object literal written to a database (`data: {...}` included) that holds a
/// government id or a bank account (an SSN, a tax id, an account or routing number, a driver's
/// licence), when its value is not encrypted, hashed or masked.
fn stored_identity_pair(f: &SourceFile, n: Node) -> Option<String> {
    let sensitive = |k: &str| {
        let k: String = k.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
        matches!(k.as_str(), "ssn" | "taxid" | "taxpayerid" | "nationalid" | "passportnumber" | "socialsecuritynumber" | "cardnumber")
            || k.ends_with("accountnumber")
            || k.ends_with("routingnumber")
            || k == "driverlicensenumber"
            || k == "driverslicensenumber"
    };
    let masked = |v: &str| {
        let v = v.to_ascii_lowercase();
        ["encrypt", "hash", "seal", "cipher", "mask", "last4", "slice(-4)", "tokeniz", "redact", "vault"].iter().any(|m| v.contains(m))
            || matches!(v.trim(), "null" | "undefined" | "\"\"" | "''")
    };
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        match x.kind() {
            "pair" => {
                if let (Some(k), Some(v)) = (x.child_by_field_name("key"), x.child_by_field_name("value")) {
                    if sensitive(text(f, k)) && !masked(text(f, v)) {
                        return Some(text(f, k).trim_matches(|c| c == '"' || c == '\'').to_string());
                    }
                }
            }
            "shorthand_property_identifier" if sensitive(text(f, x)) => return Some(text(f, x).to_string()),
            // (a nested function or a where clause is not what is stored)
            "arrow_function" | "function_expression" => continue,
            _ => {}
        }
        if x.kind() == "pair" && x.child_by_field_name("key").map_or(false, |k| matches!(text(f, k), "where" | "select" | "include" | "returning")) {
            continue;
        }
        let mut c = x.walk();
        stack.extend(x.named_children(&mut c));
    }
    None
}

/// An object literal (not inside a nested function or call) with a `stack` field taken from an
/// error: `{ stack: err.stack }`, `{ stack: (e as Error).stack }`, or `{ stack }` after
/// `const stack = error.stack`.
fn stack_pair(f: &SourceFile, n: Node) -> bool {
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        match x.kind() {
            "pair" => {
                if let (Some(k), Some(v)) = (x.child_by_field_name("key"), x.child_by_field_name("value")) {
                    let key = text(f, k).trim_matches(|c| c == '"' || c == '\'');
                    if matches!(key, "stack" | "stackTrace" | "trace") && text(f, v).contains(".stack") {
                        return true;
                    }
                }
            }
            "shorthand_property_identifier" if text(f, x) == "stack" => {
                // the enclosing function binds `stack` from an error
                let mut p = x.parent();
                while let Some(y) = p {
                    if is_function_kind(f.lang, y.kind()) {
                        let t = text(f, y);
                        return t.contains("stack = ") && t.split("stack = ").skip(1).any(|r| r.split(['\n', ';']).next().map_or(false, |l| l.contains(".stack")));
                    }
                    p = y.parent();
                }
            }
            "arrow_function" | "function_expression" | "call_expression" if x.id() != n.id() => continue,
            _ => {}
        }
        let mut c = x.walk();
        stack.extend(x.named_children(&mut c));
    }
    false
}

/// A `${...}` placed, unescaped, inside an inline script (`<script>var t = "${title}"</script>`) or an
/// inline event handler (`onclick="...${x}..."`) of HTML built in a template literal: there a quote
/// or `</script>` in the value ends the string and runs the rest as script. Returns the expression.
fn script_context_substitution(f: &SourceFile, n: Node) -> Option<String> {
    let t = text(f, n);
    let lower = t.to_ascii_lowercase();
    if !lower.contains("<script") && !lower.contains(" on") {
        return None;
    }
    let start = n.start_byte();
    for c in named_children(n) {
        if c.kind() != "template_substitution" {
            continue;
        }
        let before = &lower[..c.start_byte() - start];
        let in_script = before.rfind("<script").map_or(false, |o| before.rfind("</script").map_or(true, |cl| cl < o));
        let in_handler = {
            // the last attribute opened in the current tag is an on* handler still open
            let tag = before.rfind('<').map(|o| &before[o..]).filter(|s| !s.contains('>'));
            tag.and_then(|s| {
                let at = s.rfind(" on")?;
                let rest = &s[at + 3..];
                let eq = rest.find("=\"").or_else(|| rest.find("='"))?;
                let name_ok = rest[..eq].chars().all(|ch| ch.is_ascii_alphabetic()) && eq > 2;
                let q = rest.as_bytes()[eq + 1] as char;
                Some(name_ok && !rest[eq + 2..].contains(q))
            })
            .unwrap_or(false)
        };
        if !(in_script || in_handler) {
            continue;
        }
        let e = text(f, c).trim_start_matches("${").trim_end_matches('}').trim().to_string();
        let el = e.to_ascii_lowercase();
        // numbers and escaped values
        if el.ends_with(".id") || el == "id" || el.ends_with("id)") || el.ends_with(".length") || el.contains("number(") || el.contains("parseint")
            || ["escape", "sanitize", "encodeuri", "dompurify", "serialize(", "safe"].iter().any(|k| el.contains(k)) && !el.contains("json.stringify")
        {
            continue;
        }
        return Some(format!("`${{{e}}}` is written unescaped into {}", if in_script { "an inline script" } else { "an inline event handler" }));
    }
    None
}

/// A URL whose start is written in the code: a path on the caller's own host (`/api/x/` + id) or a
/// full `scheme://host/` prefix. Whatever follows cannot send the request to another host.
fn fixed_target(v: &Val) -> bool {
    let Some(Part::Lit(l)) = v.tmpl.as_ref().and_then(|t| t.first()) else { return false };
    let l = l.trim_start_matches(['"', '\'', '`']);
    let l = l.strip_prefix("redirect:").unwrap_or(l);
    // (`"/" + x`, alone, is `//evil.example` for x = `/evil.example`)
    // (`${baseUrl}/orders/${id}`: the app's own value comes first, the input only picks a path)
    let own_base = l.strip_prefix('…').map_or(false, |r| r.starts_with('/'));
    own_base || (l.len() > 1 && l.starts_with('/') && !l.starts_with("//")) || l.split_once("://").map_or(false, |(_, rest)| rest.contains('/'))
}

/// The same, read from the argument's text through a URI wrapper: `URI.create("https://api/x/" + id)`.
fn fixed_target_text(t: &str) -> bool {
    let mut t = t.trim();
    for w in ["java.net.URI.create(", "URI.create(", "new java.net.URI(", "new URI(", "new URL(", "URI(", "URL("] {
        if let Some(r) = t.strip_prefix(w) {
            t = r.trim_start();
            break;
        }
    }
    let Some(r) = t.strip_prefix('"').or_else(|| t.strip_prefix('\'')).or_else(|| t.strip_prefix('`')) else { return false };
    let lit: String = r.chars().take_while(|c| !matches!(c, '"' | '\'' | '`' | '$')).collect();
    (lit.starts_with('/') && !lit.starts_with("//")) || lit.split_once("://").map_or(false, |(_, rest)| rest.contains('/'))
}

/// Is this name an error caught here (or handed to an `@ExceptionHandler`) of a type the app did not
/// declare itself?
fn caught_from_library(prog: &Program, file: usize, name: Node, message: bool) -> bool {
    let f = &prog.files[file];
    let var = text(f, name);
    // `getMessage()` of most errors is a sentence the app or a library wrote for a reader; a database's
    // error holds the statement and the names of tables
    let database = |ty: &str| ty.split('|').any(|t| matches!(java::simple(t), "SQLException" | "DataAccessException" | "JDBCException" | "PersistenceException" | "BadSqlGrammarException" | "DataIntegrityViolationException"));
    let library = |ty: &str| if message { database(ty) } else { ty.split('|').any(|t| prog.java.resolve(file, t.trim()).is_none()) };
    let mut p = name.parent();
    while let Some(x) = p {
        match x.kind() {
            "catch_clause" => {
                if let Some(par) = named_children(x).into_iter().find(|c| c.kind() == "catch_formal_parameter") {
                    if par.child_by_field_name("name").map_or(false, |n| text(f, n) == var) {
                        return named_children(par).into_iter().find(|c| c.kind() == "catch_type").map_or(false, |t| library(text(f, t)));
                    }
                }
            }
            "method_declaration" => {
                let handler = named_children(x).into_iter().find(|c| c.kind() == "modifiers").map_or(false, |m| java::annotated(text(f, m), &["ExceptionHandler", "ServerExceptionMapper"]));
                return handler && function_params(f, x).iter().any(|p| p.name == var && p.ty.as_deref().map_or(false, library));
            }
            _ => {}
        }
        p = x.parent();
    }
    false
}

/// Where a name is given its value, nearest above its use.
fn declared_at<'t>(f: &SourceFile, name: &str, at: Node<'t>) -> Option<Node<'t>> {
    let mut root = at;
    while let Some(p) = root.parent() {
        root = p;
    }
    let mut found: Option<Node> = None;
    let mut stack = vec![root];
    while let Some(x) = stack.pop() {
        if x.start_byte() > at.start_byte() {
            continue;
        }
        let target = match x.kind() {
            "variable_declarator" => x.child_by_field_name("name"),
            "assignment" => x.child_by_field_name("left"),
            _ => None,
        };
        if target.map_or(false, |t| text(f, t) == name) && found.map_or(true, |o| o.start_byte() < x.start_byte()) {
            found = Some(x);
        }
        let mut c = x.walk();
        stack.extend(x.named_children(&mut c));
    }
    found
}

/// Text with a tag in what the program wrote of it.
fn is_markup(v: &Val) -> bool {
    v.tmpl.as_ref().map_or(false, |t| t.iter().any(|p| matches!(p, Part::Lit(l) if l.match_indices('<').any(|(i, _)| l[i + 1..].starts_with(|c: char| c.is_ascii_alphabetic() || c == '/')))))
}

/// The content type a Java method says it answers with: HTML, something else, or not said.
fn java_sends_html(f: &SourceFile, method: Node) -> Option<bool> {
    let t = text(f, method).to_ascii_lowercase().replace('_', "/");
    if t.contains("text/html") {
        return Some(true);
    }
    ["application/", "text/csv", "text/plain", "text/xml", "text/calendar", "image/"].iter().any(|k| t.contains(k)).then_some(false)
}

fn enclosing_named_fn<'t>(f: &'t SourceFile, n: Node<'t>) -> Option<(Node<'t>, String)> {
    let mut p = n.parent();
    while let Some(x) = p {
        if is_function_kind(f.lang, x.kind()) {
            let name = x.child_by_field_name("name").map(|nm| text(f, nm).to_string()).or_else(|| {
                x.parent().filter(|d| d.kind() == "variable_declarator").and_then(|d| d.child_by_field_name("name")).map(|nm| text(f, nm).to_string())
            })?;
            return Some((x, name));
        }
        p = x.parent();
    }
    None
}

/// The parameter a merge copies every key of, when it does so with no guard against `__proto__`,
/// `constructor` or `prototype`: `for (const k of Object.keys(src)) ... target[k] = ...`.
fn unguarded_merge_source(f: &SourceFile, fnode: Node) -> Option<usize> {
    let body = fnode.child_by_field_name("body").map(|b| text(f, b))?;
    let low = body.to_ascii_lowercase();
    if ["proto", "constructor", "unsafe", "forbidden", "blocked", "dangerous", "denied", "safekey", "reserved", "blacklist", "blocklist", "denylist", "isvalidkey", "allowedkey", "allowlist"]
        .iter()
        .any(|w| low.contains(w))
    {
        return None;
    }
    let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    if !(compact.contains("]=") && !compact.contains("]==")) && !compact.contains("Object.assign(") {
        return None;
    }
    let params = function_params(f, fnode);
    params.iter().position(|p| {
        let n = &p.name;
        !n.is_empty()
            && (compact.contains(&format!("Object.keys({n})"))
                || compact.contains(&format!("Object.entries({n})"))
                || compact.contains(&format!("Reflect.ownKeys({n})"))
                || compact.contains(&format!("in{n})")) && body.contains(&format!(" in {n}")))
    })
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
    const WORDS: [&str; 21] = [
        "password", "passwd", "pwd", "secret", "token", "auth", "signature", "hmac", "credential", "login", "salt", "session", "apikey", "api_key",
        "nonce", "otp", "verify", "integrity", "phrase", "verifier", "recovery",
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
    if let Some(t) = recv_ty.and_then(|t| java::container_result(t, name)) {
        return Some(Rc::from(t));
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

#[cfg(test)]
mod unquote_tests {
    #[test]
    fn prefixes_only_before_a_quote() {
        assert_eq!(super::unquote("url"), "url");
        assert_eq!(super::unquote("body"), "body");
        assert_eq!(super::unquote("'url'"), "url");
        assert_eq!(super::unquote("rb'x'"), "x");
        assert_eq!(super::unquote("f\"{a}\""), "{a}");
    }
}

#[cfg(test)]
mod alias_tests {
    #[test]
    fn python_imports_resolve() {
        let m = super::python_aliases("import os as _os, sys\nfrom subprocess import run as sh, Popen\nfrom flask import request\n    import pickle as pk\n");
        assert_eq!(m.get("_os").map(|s| s.as_str()), Some("os"));
        assert_eq!(m.get("sh").map(|s| s.as_str()), Some("subprocess.run"));
        assert_eq!(m.get("Popen").map(|s| s.as_str()), Some("subprocess.Popen"));
        assert_eq!(m.get("pk").map(|s| s.as_str()), Some("pickle"));
        assert!(m.get("request").is_none() && m.get("sys").is_none());
    }
}
