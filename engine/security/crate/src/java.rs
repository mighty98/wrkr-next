//! Java's own rules about types: which class a name means in a file (imports, package, nesting),
//! which methods a call on a value of that type can run (superclasses, implementations, overrides),
//! what a getter, setter, record accessor or Lombok builder reads and writes, and what a value of a
//! type can carry (a `Long` carries no quote). The taint engine asks here instead of matching names.

use crate::lang::Lang;
use crate::rules::class;
use crate::taint::{function_params, text, FnRef, SourceFile};
use std::collections::HashMap;
use tree_sitter::Node;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Class,
    Interface,
    Record,
    Enum,
}

#[derive(Debug)]
pub struct Field {
    pub name: String,
    pub ty: String,
    /// Annotations and modifiers as written.
    pub mods: String,
    /// `static final String X = "..."`: the text it stands for.
    pub constant: Option<String>,
}

#[derive(Debug, Clone)]
pub struct Method {
    pub at: FnRef,
    pub params: Vec<String>,
    pub varargs: bool,
    pub ret: String,
    pub body: bool,
    pub accessor: Option<Accessor>,
}

/// A method that only reads or writes one field of its object.
#[derive(Debug, Clone, PartialEq)]
pub enum Accessor {
    Read(String),
    Write(String),
}

#[derive(Debug)]
pub struct Class {
    pub name: String,
    pub file: usize,
    start: usize,
    package: String,
    outer: Option<usize>,
    pub kind: Kind,
    /// Superclass and interfaces as written, type arguments included.
    supers: Vec<String>,
    /// Annotations and modifiers as written.
    pub mods: String,
    pub fields: Vec<Field>,
    methods: HashMap<String, Vec<Method>>,
    /// Constructor parameter lists: for each arity, the field each parameter is stored in.
    ctors: HashMap<usize, Vec<Option<String>>>,
}

#[derive(Debug, Default)]
struct Imports {
    package: String,
    single: HashMap<String, String>,
    wild: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Java {
    pub classes: Vec<Class>,
    by_name: HashMap<String, Vec<usize>>,
    by_place: HashMap<(usize, usize), usize>,
    /// For each class: its full name, itself and everything it extends, everything that extends it.
    fulls: Vec<String>,
    ups: Vec<Vec<usize>>,
    downs: Vec<Vec<usize>>,
    imports: HashMap<usize, Imports>,
    /// Types a handler's parameter of which the app itself fills in (`HandlerMethodArgumentResolver`).
    resolved: Vec<String>,
}

/// What a call on a value of a known type runs.
pub struct Target {
    pub bodies: Vec<FnRef>,
    pub ret: String,
    /// The file the return type is written in.
    pub file: usize,
    pub accessor: Option<Accessor>,
}

/// `java.util.List<Foo>` -> `List`
pub fn simple(ty: &str) -> &str {
    let t = ty.split('<').next().unwrap_or(ty).trim().trim_end_matches("[]").trim_end_matches("...").trim();
    t.rsplit('.').next().unwrap_or(t)
}

/// The type arguments at the top level: `Map<String, List<X>>` -> [`String`, `List<X>`].
pub fn type_args(ty: &str) -> Vec<&str> {
    let (Some(a), Some(b)) = (ty.find('<'), ty.rfind('>')) else { return vec![] };
    if b <= a {
        return vec![];
    }
    let inner = &ty[a + 1..b];
    let (mut depth, mut from, mut out) = (0, 0, Vec::new());
    for (i, c) in inner.char_indices() {
        match c {
            '<' => depth += 1,
            '>' => depth -= 1,
            ',' if depth == 0 => {
                out.push(inner[from..i].trim());
                from = i + 1;
            }
            _ => {}
        }
    }
    out.push(inner[from..].trim());
    out.retain(|x| !x.is_empty());
    out
}

/// What a container of the type holds: the element of a list, the value of a map or an Optional.
pub fn element(ty: &str) -> Option<&str> {
    let t = ty.trim();
    t.strip_suffix("[]").or_else(|| t.strip_suffix("...")).or_else(|| type_args(t).last().copied()).map(|e| e.trim_start_matches("? extends ").trim_start_matches("? super ").trim())
}

/// JDK and Reactor containers: methods that hand out what the container holds.
const ELEMENT: &[&str] = &["get", "orElse", "orElseThrow", "orElseGet", "getFirst", "getLast", "next", "block", "blockFirst", "blockLast", "join", "getBody", "body", "remove", "poll", "peek", "take", "elementAt", "getOrDefault", "getContent", "previous"];
/// ... and methods that give a container of the same things.
const SAME: &[&str] = &["stream", "parallelStream", "filter", "findFirst", "findAny", "sorted", "limit", "skip", "distinct", "toList", "collect", "iterator", "values", "reversed", "subList", "doOnNext", "doOnSuccess", "doOnError", "switchIfEmpty", "defaultIfEmpty", "toFuture", "last", "single", "or", "copyOf", "retry", "timeout", "subscribeOn", "publishOn", "collectList", "getPayload"];

/// The type of a method's result on a library container.
pub fn container_result(recv_ty: &str, name: &str) -> Option<String> {
    let e = element(recv_ty)?;
    if name == "getContent" && simple(recv_ty) == "Page" {
        return Some(format!("List<{e}>"));
    }
    if ELEMENT.contains(&name) {
        return Some(e.to_string());
    }
    SAME.contains(&name).then(|| recv_ty.to_string())
}

fn kids<'t>(n: Node<'t>) -> Vec<Node<'t>> {
    let mut c = n.walk();
    n.named_children(&mut c).filter(|x| !x.kind().contains("comment")).collect()
}

fn mods_of(f: &SourceFile, n: Node) -> String {
    kids(n).into_iter().find(|c| c.kind() == "modifiers").map(|m| text(f, m).to_string()).unwrap_or_default()
}

/// Is the annotation there, by its simple name?
pub fn annotated(mods: &str, names: &[&str]) -> bool {
    mods.split('@').skip(1).any(|a| {
        let q = a.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '.')).next().unwrap_or("");
        names.contains(&q.rsplit('.').next().unwrap_or(q))
    })
}

fn decapital(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|h| h.to_lowercase().collect::<String>() + c.as_str()).unwrap_or_default()
}

/// The field a bean-style name speaks of: getUrl / isActive -> url / active, setUrl -> url.
fn bean(name: &str, prefix: &str) -> Option<String> {
    let rest = name.strip_prefix(prefix)?;
    rest.starts_with(|c: char| c.is_uppercase()).then(|| decapital(rest))
}

/// `x` or `this.x` where x is a name.
fn own_field<'a>(f: &'a SourceFile, n: Node) -> Option<&'a str> {
    match n.kind() {
        "identifier" => Some(text(f, n)),
        "field_access" if n.child_by_field_name("object").is_some_and(|o| o.kind() == "this") => n.child_by_field_name("field").map(|x| text(f, x)),
        _ => None,
    }
}

fn accessor(f: &SourceFile, m: Node, params: &[String]) -> Option<Accessor> {
    let body = kids(m.child_by_field_name("body")?);
    match (params, body.as_slice()) {
        ([], [r]) if r.kind() == "return_statement" => {
            let v = kids(*r).into_iter().next()?;
            own_field(f, v).map(|x| Accessor::Read(x.to_string()))
        }
        ([p], [s, rest @ ..]) if s.kind() == "expression_statement" && (rest.is_empty() || rest.len() == 1 && text(f, rest[0]).replace(' ', "") == "returnthis;") => {
            let a = kids(*s).into_iter().next().filter(|a| a.kind() == "assignment_expression")?;
            let to = own_field(f, a.child_by_field_name("left")?)?;
            let from = a.child_by_field_name("right")?;
            (from.kind() == "identifier" && text(f, from) == p).then(|| Accessor::Write(to.to_string()))
        }
        _ => None,
    }
}

impl Java {
    pub fn build(files: &[SourceFile]) -> Java {
        let mut j = Java::default();
        for (fi, f) in files.iter().enumerate().filter(|(_, f)| f.lang == Lang::Java) {
            let mut im = Imports::default();
            for l in f.text.lines().map(str::trim) {
                if let Some(p) = l.strip_prefix("package ") {
                    im.package = p.split(';').next().unwrap_or("").trim().to_string();
                } else if let Some(p) = l.strip_prefix("import ").filter(|p| !p.starts_with("static ")) {
                    let full = p.split(';').next().unwrap_or("").trim();
                    match full.strip_suffix(".*") {
                        Some(w) => im.wild.push(w.to_string()),
                        None => {
                            im.single.insert(simple(full).to_string(), full.to_string());
                        }
                    }
                }
            }
            let mut stack: Vec<(Node, Option<usize>)> = vec![(f.tree.root_node(), None)];
            while let Some((n, outer)) = stack.pop() {
                let kind = match n.kind() {
                    "class_declaration" => Some(Kind::Class),
                    "interface_declaration" => Some(Kind::Interface),
                    "record_declaration" => Some(Kind::Record),
                    "enum_declaration" => Some(Kind::Enum),
                    _ => None,
                };
                let here = match kind.zip(n.child_by_field_name("name")) {
                    Some((k, name)) => {
                        let id = j.classes.len();
                        let c = read_class(f, fi, n, text(f, name), k, outer, &im.package);
                        j.by_name.entry(c.name.clone()).or_default().push(id);
                        j.by_place.insert((fi, c.start), id);
                        j.classes.push(c);
                        Some(id)
                    }
                    None => outer,
                };
                stack.extend(kids(n).into_iter().map(|c| (c, here)));
            }
            j.imports.insert(fi, im);
        }
        for c in 0..j.classes.len() {
            if j.classes[c].supers.iter().any(|s| matches!(simple(s), "HandlerMethodArgumentResolver" | "TypedRequestArgumentBinder" | "ParamConverterProvider")) {
                let t = &files[j.classes[c].file].text;
                let named: Vec<String> = t.match_indices(".class").filter_map(|(i, _)| t[..i].rsplit(|c: char| !(c.is_alphanumeric() || c == '_')).next().map(String::from)).collect();
                j.resolved.extend(named);
            }
        }
        j.fulls = (0..j.classes.len()).map(|i| j.name_in_full(i)).collect();
        let above: Vec<Vec<usize>> = j.classes.iter().map(|c| c.supers.iter().filter_map(|s| j.resolve(c.file, s)).collect()).collect();
        let mut below: Vec<Vec<usize>> = vec![Vec::new(); above.len()];
        for (i, ps) in above.iter().enumerate() {
            for p in ps.iter().filter(|p| **p != i) {
                below[*p].push(i);
            }
        }
        let reach = |from: usize, next: &[Vec<usize>]| {
            let (mut out, mut seen) = (vec![from], std::collections::HashSet::from([from]));
            let mut i = 0;
            while i < out.len() {
                out.extend(next[out[i]].iter().copied().filter(|n| seen.insert(*n)).collect::<Vec<_>>());
                i += 1;
            }
            out
        };
        j.ups = (0..above.len()).map(|i| reach(i, &above)).collect();
        j.downs = (0..above.len()).map(|i| reach(i, &below).split_off(1)).collect();
        j
    }

    /// Does the application fill in handler parameters of this type itself?
    pub fn filled_by_app(&self, ty: &str) -> bool {
        self.resolved.iter().any(|r| r == simple(ty))
    }

    /// The class a type name means in a file; None when it is a library's.
    pub fn resolve(&self, file: usize, ty: &str) -> Option<usize> {
        let name = simple(ty);
        let c = self.by_name.get(name)?;
        let im = self.imports.get(&file)?;
        let full = |i: usize| self.full(i);
        let written = ty.split('<').next().unwrap_or(ty).trim().trim_end_matches("[]");
        if let Some(x) = c.iter().find(|i| written.contains('.') && full(**i) == written) {
            return Some(*x);
        }
        if let Some(x) = c.iter().find(|i| self.classes[**i].file == file) {
            return Some(*x);
        }
        if let Some(q) = im.single.get(name) {
            return c.iter().copied().find(|i| full(*i) == *q);
        }
        if let Some((q, _)) = written.rsplit_once('.') {
            // `Forms.Reset`
            return c.iter().copied().find(|i| self.classes[*i].outer.is_some_and(|o| self.classes[o].name == simple(q)));
        }
        c.iter().copied().find(|i| self.classes[*i].package == im.package).or_else(|| c.iter().copied().find(|i| im.wild.iter().any(|w| full(*i) == format!("{w}.{name}"))))
    }

    /// The name a class goes by everywhere: `com.acme.Forms.Reset`.
    pub fn full(&self, i: usize) -> &str {
        &self.fulls[i]
    }

    fn name_in_full(&self, i: usize) -> String {
        let c = &self.classes[i];
        match c.outer {
            Some(o) => format!("{}.{}", self.name_in_full(o), c.name),
            None if c.package.is_empty() => c.name.clone(),
            None => format!("{}.{}", c.package, c.name),
        }
    }

    /// A type as written in `file`, with the application's own classes by their full names, so it
    /// means the same in every other file.
    pub fn canon(&self, file: usize, ty: &str) -> String {
        let mut out = String::new();
        let mut word = String::new();
        for c in ty.chars().chain(['\0']) {
            if c.is_alphanumeric() || matches!(c, '_' | '.' | '$') {
                word.push(c);
                continue;
            }
            if !word.is_empty() {
                out.push_str(&self.resolve(file, &word).map_or(word.as_str(), |i| self.full(i)));
                word.clear();
            }
            if c != '\0' {
                out.push(c);
            }
        }
        out
    }

    /// The class a node is written in.
    pub fn enclosing(&self, file: usize, n: Node) -> Option<usize> {
        let mut cur = Some(n);
        while let Some(x) = cur {
            if matches!(x.kind(), "class_declaration" | "interface_declaration" | "record_declaration" | "enum_declaration") {
                return self.by_place.get(&(file, x.start_byte())).copied();
            }
            cur = x.parent();
        }
        None
    }

    /// Every superclass and interface name as written, the library's included, with type arguments.
    pub fn supertypes(&self, c: usize) -> Vec<&str> {
        self.ups[c].iter().copied().flat_map(|i| self.classes[i].supers.iter().map(String::as_str)).collect()
    }

    /// A field by name, in the class or what it extends; for a nested class also in the classes around it.
    pub fn field(&self, c: usize, name: &str) -> Option<(usize, &Field)> {
        let mut at = Some(c);
        while let Some(i) = at {
            for &k in &self.ups[i] {
                if let Some(f) = self.classes[k].fields.iter().find(|f| f.name == name) {
                    return Some((k, f));
                }
            }
            at = self.classes[i].outer;
        }
        None
    }

    /// What `value.name(args)` can run when the value is of class `c`: the method as declared or
    /// inherited, and what subclasses put in its place.
    pub fn method(&self, c: usize, name: &str, nargs: usize) -> Option<Target> {
        let fits = |m: &&Method| m.params.len() == nargs || m.varargs && nargs + 1 >= m.params.len();
        let mut t: Option<Target> = None;
        let mut around = Some(c);
        while let (None, Some(i)) = (&t, around) {
            for &k in &self.ups[i] {
                if let Some(m) = self.classes[k].methods.get(name).and_then(|ms| ms.iter().find(fits)) {
                    t = Some(Target { bodies: if m.body { vec![m.at] } else { vec![] }, ret: m.ret.clone(), file: self.classes[k].file, accessor: m.accessor.clone() });
                    break;
                }
            }
            around = self.classes[i].outer;
        }
        if let Some(mut t) = t {
            for &k in &self.downs[c] {
                for m in self.classes[k].methods.get(name).into_iter().flatten().filter(fits) {
                    if m.body && !t.bodies.contains(&m.at) {
                        t.bodies.push(m.at);
                    }
                }
            }
            if t.bodies.len() > 1 {
                t.accessor = None;
            }
            return Some(t);
        }
        // not written out: a record's accessor, Lombok's getters and setters
        let access = match nargs {
            0 => [bean(name, "get"), bean(name, "is"), Some(name.to_string())].into_iter().flatten().find(|x| self.field(c, x).is_some()).map(Accessor::Read),
            1 => [bean(name, "set"), bean(name, "with"), Some(name.to_string())].into_iter().flatten().find(|x| self.field(c, x).is_some()).map(Accessor::Write),
            _ => None,
        }?;
        let (k, f) = match &access {
            Accessor::Read(x) | Accessor::Write(x) => self.field(c, x)?,
        };
        Some(Target { bodies: vec![], ret: if nargs == 0 { f.ty.clone() } else { self.classes[c].name.clone() }, file: self.classes[k].file, accessor: Some(access) })
    }

    /// The field each constructor argument is stored in.
    pub fn constructor(&self, c: usize, nargs: usize) -> Option<Vec<Option<String>>> {
        let k = &self.classes[c];
        if let Some(x) = k.ctors.get(&nargs) {
            return Some(x.clone());
        }
        // a record's own, Lombok's @AllArgsConstructor / @RequiredArgsConstructor / @Data / @Value
        let fields: Vec<Option<String>> = k.fields.iter().filter(|f| f.constant.is_none()).map(|f| Some(f.name.clone())).collect();
        (fields.len() == nargs).then_some(fields)
    }

    /// A row of the application's database: JPA, Hibernate, Spring Data, Micronaut Data, Panache.
    pub fn entity(&self, c: usize) -> bool {
        self.ups[c].iter().any(|i| annotated(&self.classes[*i].mods, &["Entity", "MappedSuperclass", "Embeddable", "Document", "Table", "MappedEntity"]))
    }

    /// A field that holds a secret of the application, by what its author called it, and that JSON
    /// answers do not leave out.
    pub fn secret(&self, f: &Field) -> bool {
        let n = f.name.to_ascii_lowercase();
        let named = ["password", "passwd", "secret", "credential", "apikey", "privatekey", "signingkey"].iter().any(|w| n.ends_with(w) || n.ends_with(&format!("{w}hash")));
        named && matches!(simple(&f.ty), "String" | "byte") && !annotated(&f.mods, &["JsonIgnore", "JsonbTransient", "Transient"]) && !f.mods.contains("WRITE_ONLY")
    }

    /// The secret a stored record would show when it is answered as it is.
    pub fn shown_secret(&self, file: usize, ty: &str) -> Option<String> {
        let mut t = ty;
        while let Some(e) = element(t) {
            t = e;
        }
        let c = self.resolve(file, t).filter(|c| self.entity(*c))?;
        self.ups[c].iter().copied().flat_map(|k| self.classes[k].fields.iter()).find(|f| self.secret(f)).map(|f| format!("{}.{}", self.classes[c].name, f.name))
    }

    /// The row type of a repository interface (`JpaRepository<Order, Long>`), whose inherited methods
    /// (findById, findAll, save...) are the library's.
    pub fn repository_of(&self, c: usize) -> Option<String> {
        self.supertypes(c).into_iter().filter(|s| simple(s).ends_with("Repository") || simple(s) == "BaseMapper" || simple(s) == "BaseDao").find_map(|s| type_args(s).first().map(|x| x.to_string()))
    }

    /// Objects whose fields a framework fills from the request before calling them: a Struts action, a
    /// JSF bean. A field counts when it can be set.
    pub fn bound_from_request(&self, c: usize, field: &str) -> bool {
        let Some(first) = field.chars().next() else { return false };
        let setter = format!("set{}{}", first.to_uppercase(), &field[first.len_utf8()..]);
        self.acts_on_requests(c) && self.ups[c].iter().any(|i| self.classes[*i].methods.contains_key(&setter))
    }

    /// A class whose methods a framework calls by name for a request.
    pub fn acts_on_requests(&self, c: usize) -> bool {
        let k = &self.classes[c];
        let bean = annotated(&k.mods, &["Named", "ManagedBean", "Model"]) && annotated(&k.mods, &["RequestScoped", "ViewScoped", "SessionScoped", "ConversationScoped", "Model"]);
        bean || self.supertypes(c).iter().any(|s| matches!(simple(s), "ActionSupport" | "ActionForm"))
    }

    /// The input classes a value of this type can still carry. Text and objects carry everything; a
    /// number is only a size; a boolean, date, UUID or enum constant carries nothing the client wrote.
    pub fn carries(&self, file: usize, ty: &str) -> u32 {
        match simple(ty) {
            "int" | "long" | "short" | "byte" | "float" | "double" | "Integer" | "Long" | "Short" | "Byte" | "Float" | "Double" | "BigDecimal" | "BigInteger" if !ty.ends_with("[]") => class::SIZE | class::SECRET_CTX,
            "boolean" | "Boolean" | "char" | "Character" | "UUID" | "LocalDate" | "LocalDateTime" | "LocalTime" | "Instant" | "ZonedDateTime" | "OffsetDateTime" | "Date" | "Duration" | "YearMonth" | "DayOfWeek" if !ty.ends_with("[]") => class::SECRET_CTX,
            "List" | "Set" | "Collection" | "Optional" | "Mono" | "Flux" | "Iterable" | "Stream" => element(ty).map_or(u32::MAX, |e| self.carries(file, e)),
            _ => match self.resolve(file, ty) {
                Some(c) if self.classes[c].kind == Kind::Enum => class::SECRET_CTX,
                _ => u32::MAX,
            },
        }
    }
}

fn read_class(f: &SourceFile, file: usize, n: Node, name: &str, kind: Kind, outer: Option<usize>, package: &str) -> Class {
    let mut c = Class {
        name: name.to_string(),
        file,
        start: n.start_byte(),
        package: package.to_string(),
        outer,
        kind,
        supers: Vec::new(),
        mods: mods_of(f, n),
        fields: Vec::new(),
        methods: HashMap::new(),
        ctors: HashMap::new(),
    };
    for k in kids(n) {
        match k.kind() {
            "superclass" => c.supers.extend(kids(k).into_iter().map(|t| text(f, t).to_string())),
            "super_interfaces" | "extends_interfaces" => c.supers.extend(kids(k).into_iter().flat_map(kids).map(|t| text(f, t).to_string())),
            _ => {}
        }
    }
    if kind == Kind::Record {
        for p in n.child_by_field_name("parameters").map(kids).unwrap_or_default() {
            if let (Some(nm), Some(t)) = (p.child_by_field_name("name"), p.child_by_field_name("type")) {
                c.fields.push(Field { name: text(f, nm).into(), ty: text(f, t).into(), mods: mods_of(f, p), constant: None });
            }
        }
    }
    let Some(body) = n.child_by_field_name("body") else { return c };
    let members = kids(body).into_iter().flat_map(|m| if m.kind() == "enum_body_declarations" { kids(m) } else { vec![m] });
    for m in members {
        match m.kind() {
            "field_declaration" | "constant_declaration" => {
                let ty = m.child_by_field_name("type").map(|t| text(f, t).to_string()).unwrap_or_default();
                let mods = mods_of(f, m);
                for d in kids(m).into_iter().filter(|d| d.kind() == "variable_declarator") {
                    let Some(nm) = d.child_by_field_name("name") else { continue };
                    let lit = d.child_by_field_name("value").filter(|v| v.kind() == "string_literal").map(|v| text(f, v).trim_matches('"').to_string());
                    let constant = lit.filter(|_| m.kind() == "constant_declaration" || mods.contains("static") && mods.contains("final"));
                    c.fields.push(Field { name: text(f, nm).into(), ty: ty.clone(), mods: mods.clone(), constant });
                }
            }
            "method_declaration" => {
                let Some(nm) = m.child_by_field_name("name") else { continue };
                let params: Vec<String> = function_params(f, m).into_iter().map(|p| p.name).collect();
                let accessor = accessor(f, m, &params);
                let varargs = m.child_by_field_name("parameters").is_some_and(|p| kids(p).last().is_some_and(|l| l.kind() == "spread_parameter"));
                c.methods.entry(text(f, nm).to_string()).or_default().push(Method {
                    at: FnRef { file, start: m.start_byte(), end: m.end_byte() },
                    params,
                    varargs,
                    ret: m.child_by_field_name("type").map(|t| text(f, t).to_string()).unwrap_or_default(),
                    body: m.child_by_field_name("body").is_some(),
                    accessor,
                });
            }
            "constructor_declaration" => {
                let params: Vec<String> = function_params(f, m).into_iter().map(|p| p.name).collect();
                let mut to: Vec<Option<String>> = vec![None; params.len()];
                for s in m.child_by_field_name("body").map(kids).unwrap_or_default() {
                    let Some(a) = kids(s).into_iter().next().filter(|a| a.kind() == "assignment_expression") else { continue };
                    let (Some(l), Some(r)) = (a.child_by_field_name("left").and_then(|l| own_field(f, l)), a.child_by_field_name("right").filter(|r| r.kind() == "identifier")) else { continue };
                    if let Some(i) = params.iter().position(|p| p == text(f, r)) {
                        to[i] = Some(l.to_string());
                    }
                }
                c.ctors.insert(params.len(), to);
            }
            _ => {}
        }
    }
    c
}
