//! Who may do this, and to whose record? Every request handler that takes client input or changes
//! state is a question only a reader can settle: access rules are the app's own, not a pattern.
//! The engine finds the handlers and picks the code that answers it (the handler with its route,
//! annotations and middleware, the class header, the first-party functions it calls); the AI
//! triage answers. Nothing here is a finding by itself.

use crate::lang::Lang;
use crate::model::{fingerprint, Confidence, Finding, Kind, Span};
use crate::rules;
use crate::taint::{collect_functions, find_fn_node, function_name, function_params, function_spans, java_route, python_route, text, Program, SourceFile};
use rayon::prelude::*;
use std::collections::HashMap;
use tree_sitter::Node;

/// Lines of code one question may carry.
const BUDGET: u32 = 260;

pub fn questions(prog: &Program) -> Vec<Finding> {
    let rules = app_rules(prog);
    let routes = registrations(prog);
    (0..prog.files.len())
        .into_par_iter()
        .flat_map_iter(|fi| {
            let f = &prog.files[fi];
            let mut fns = Vec::new();
            if served(f) {
                return Vec::new();
            }
            collect_functions(f.lang, f.tree.root_node(), &mut fns);
            let mut found: Vec<(Node, String)> = Vec::new();
            let mut upto = 0usize;
            for n in fns {
                // a callback inside a handler belongs to that handler
                if n.start_byte() < upto {
                    continue;
                }
                let Some(route) = handler(prog, fi, n) else { continue };
                upto = n.end_byte();
                found.push((n, route));
            }
            let mut out: Vec<Finding> = Vec::new();
            for (n, route) in &found {
                let Some(mut q) = question(prog, fi, *n, route) else { continue };
                for name in handler_names(f, *n) {
                    q.context.extend(routes.get(&name).into_iter().flatten().filter(|r| r.file != f.path).take(4).cloned());
                }
                q.context.extend(neighbours(f, *n, &found));
                q.context.extend(rules.iter().filter(|r| !q.context.iter().any(|c| c.file == r.file && c.start <= r.start && c.end >= r.end)).cloned().collect::<Vec<_>>());
                out.push(q);
            }
            out
        })
        .collect()
}

/// Files served to the browser hold samples and bundles, not handlers or rules.
fn served(f: &SourceFile) -> bool {
    f.path.split('/').rev().skip(1).any(|d| matches!(d, "static" | "public" | "assets" | "docs" | "examples"))
}

/// Lines that attach a named handler to a route, by the names on them: the guard often sits there
/// and not with the handler (`app.get('/address', appendUserId(), getAddress())`, Django's
/// `path('x/', login_required(views.x))`).
fn registrations(prog: &Program) -> HashMap<String, Vec<Span>> {
    let mut out: HashMap<String, Vec<Span>> = HashMap::new();
    for f in prog.files.iter().filter(|f| f.lang != Lang::Java && !served(f)) {
        for (i, l) in f.text.lines().enumerate() {
            let t = l.trim_start();
            let js = f.lang.is_js() && [".get(", ".post(", ".put(", ".patch(", ".delete(", ".all(", ".use("].iter().any(|v| t.split(['\'', '"', '`']).next().unwrap_or("").contains(v));
            let py = f.lang == Lang::Python && ["path(", "re_path(", "url(", "add_url_rule(", "add_api_route("].iter().any(|v| t.starts_with(v) || t.contains(&format!(".{v}")));
            if !js && !py || t.len() > 400 {
                continue;
            }
            let span = Span { file: f.path.clone(), start: i as u32 + 1, end: i as u32 + 1, why: "where a handler of this name is attached to its route".into() };
            for w in t.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '$')).filter(|w| w.len() >= 4) {
                let v = out.entry(w.to_string()).or_default();
                if v.last() != Some(&span) {
                    v.push(span.clone());
                }
            }
        }
    }
    out
}

/// The names a handler can be registered by: its own, and the factory's that returns it.
fn handler_names(f: &SourceFile, n: Node) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = Some(n);
    while let Some(x) = cur {
        if crate::taint::is_function_kind(f.lang, x.kind()) || x.id() == n.id() {
            let name = if f.lang.is_js() { js_name(f, x) } else { function_name(f, x).unwrap_or_default() };
            if name.len() >= 4 && !out.contains(&name) {
                out.push(name);
            }
        }
        cur = x.parent();
    }
    out
}

/// How the handlers around this one are guarded: their routes, annotations and signatures, nearest
/// first. A check every neighbour has and this one lacks is the app's own rule, broken.
fn neighbours(f: &SourceFile, n: Node, all: &[(Node, String)]) -> Vec<Span> {
    let row = n.start_position().row as i64;
    let mut near: Vec<&Node> = all.iter().map(|(x, _)| x).filter(|x| x.id() != n.id()).collect();
    near.sort_by_key(|x| (x.start_position().row as i64 - row).abs());
    near.iter()
        .take(8)
        .map(|x| {
            let mut s = x.start_position().row as u32 + 1;
            let mut b = x.prev_named_sibling();
            while let Some(d) = b.filter(|d| d.kind() == "decorator") {
                s = d.start_position().row as u32 + 1;
                b = d.prev_named_sibling();
            }
            if let Some(d) = x.parent().filter(|p| matches!(p.kind(), "decorated_definition" | "arguments")) {
                s = s.min(d.start_position().row as u32 + 1);
            }
            let e = x.child_by_field_name("body").map(|b| b.start_position().row as u32 + 1).unwrap_or(s);
            Span { file: f.path.clone(), start: s, end: e.max(s).min(s + 7), why: "another handler here, signature only".into() }
        })
        .collect()
}

/// The access rules the app sets once for many routes: Spring's security filter chain, global
/// guards, router-wide middleware, default permission classes. At most 90 lines.
fn app_rules(prog: &Program) -> Vec<Span> {
    let marks = [
        "authorizeHttpRequests", "authorizeRequests(", "authorizeExchange", "intercept-url", "antMatchers(", "addPathPatterns(", "APP_GUARD", "useGlobalGuards", "DEFAULT_PERMISSION_CLASSES",
        "LoginRequiredMiddleware", "before_request", "dependencies=[Depends", "export const config = { matcher", "matcher:",
    ];
    let mut out: Vec<Span> = Vec::new();
    let mut left = 90u32;
    for f in prog.files.iter().filter(|f| !served(f)) {
        let router = |l: &str| {
            let t = l.trim_start().to_ascii_lowercase();
            f.lang.is_js() && (t.starts_with("app.use(") || t.starts_with("router.use(") || t.contains("addhook(")) && ["auth", "guard", "role", "require", "session", "protect", "admin"].iter().any(|w| t.contains(w))
        };
        let mut last = 0u32;
        for (i, l) in f.text.lines().enumerate() {
            let i = i as u32 + 1;
            if i <= last || left == 0 {
                continue;
            }
            let marked = marks.iter().any(|m| l.contains(m)) && !l.trim_start().starts_with("import ");
            if !marked && !router(l) {
                continue;
            }
            let more = if !marked { 0 } else if f.lang == Lang::Java { 30 } else { 10 };
            let total = f.text.lines().count() as u32;
            let end = (i + more).min(total).min(i + left - 1);
            left -= end - i + 1;
            last = end;
            out.push(Span { file: f.path.clone(), start: i, end, why: "a rule the app sets for many routes".into() });
        }
    }
    out
}

/// The words that say how a request gets here, when `n` is a request handler.
fn handler(prog: &Program, fi: usize, n: Node) -> Option<String> {
    let f = &prog.files[fi];
    let name = function_name(f, n).unwrap_or_default();
    match f.lang {
        Lang::Java => {
            let m = child(n, "modifiers").map(|m| text(f, m)).unwrap_or("");
            if java_route(f, n) {
                return Some(m.to_string());
            }
            let params = n.child_by_field_name("parameters").map(|p| text(f, p)).unwrap_or("");
            let servlet = matches!(name.as_str(), "doGet" | "doPost" | "doPut" | "doDelete" | "doPatch" | "service") && params.contains("HttpServletRequest");
            // a controller whose mapping sits in a subclass or in XML, an action a framework calls by name
            let public = m.contains("public") && !m.contains("static") && n.kind() == "method_declaration";
            let unmapped = public && params.contains("HttpServletRequest") && params.contains("Model");
            let class = prog.java.enclosing(fi, n);
            let action = public && params == "()" && class.map_or(false, |c| prog.java.acts_on_requests(c)) && child(n, "type_identifier").map_or(false, |t| text(f, t) == "String") && !name.starts_with("get");
            (servlet || unmapped || action).then_some(name)
        }
        Lang::Python => {
            if let Some(r) = python_route(f, n) {
                return Some(r);
            }
            let params = n.child_by_field_name("parameters").map(|p| text(f, p)).unwrap_or("");
            let mut names = params.trim_matches(['(', ')']).split(',').map(|p| p.split([':', '=']).next().unwrap_or("").trim());
            let first = names.next().unwrap_or("");
            let second = names.next().unwrap_or("");
            // a Django view, a class-based view's method, a GraphQL resolver
            let django = first == "request" && f.text.contains("django") && !f.path.contains("middleware");
            let method = first == "self" && second == "request" && !name.starts_with("__") && !name.starts_with("has_") && !f.path.contains("middleware");
            let graphql = second == "info" && (name == "mutate" || name.starts_with("resolve_"));
            (django || method || graphql).then_some(name)
        }
        _ => {
            // router.get("/x/:id", auth, async (req, res) => ...)
            if let Some(call) = n.parent().filter(|p| p.kind() == "arguments").and_then(|a| a.parent()) {
                let callee = call.child_by_field_name("function").map(|c| text(f, c)).unwrap_or("");
                let verb = callee.rsplit('.').next().unwrap_or("");
                let path = call.child_by_field_name("arguments").and_then(|a| a.named_child(0)).map(|a| text(f, a)).unwrap_or("");
                if callee.contains('.') && matches!(verb, "get" | "post" | "put" | "patch" | "delete" | "all") && path.trim_matches(['"', '\'', '`']).starts_with('/') {
                    return Some(format!("{verb} {path}"));
                }
            }
            // NestJS @Get(":id"), an exported route function, a server action
            let deco = decorators(f, n);
            if deco.split('@').skip(1).any(|a| matches!(a.split(|c: char| !c.is_ascii_alphanumeric()).next().unwrap_or(""), "Get" | "Post" | "Put" | "Patch" | "Delete" | "Query" | "Mutation" | "All")) {
                return Some(deco);
            }
            let params = function_params(f, n);
            let name = js_name(f, n);
            if params.iter().any(|p| p.entry.as_deref().map_or(false, |e| e.contains("route") || e.contains("server action") || e.contains("page value"))) {
                return Some(name);
            }
            // Next.js route.ts: `export async function GET`, `export const GET = withAuth(...)`, `= listOrders`
            if f.path.rsplit('/').next().unwrap_or("").starts_with("route.") {
                for verb in ["GET", "POST", "PUT", "PATCH", "DELETE"] {
                    if name == verb || !name.is_empty() && f.text.lines().any(|l| l.starts_with("export const ") && l.contains(&format!("{verb} = {name}"))) {
                        return Some(verb.into());
                    }
                }
            }
            // a controller: (req, res) => ..., also returned from a factory
            let p: Vec<&str> = params.iter().map(|p| p.name.as_str()).collect();
            let controller = matches!(p.first().copied(), Some("req" | "request" | "_req")) && matches!(p.get(1).copied(), Some("res" | "response" | "reply"));
            // a function that only passes the request on is middleware
            let middleware = f.path.contains("middleware") || p.get(2) == Some(&"next") && !["res.json", "res.send", "res.status", "res.render", "res.redirect", "res.end", ".json("].iter().any(|w| text(f, n).contains(w));
            (controller && !middleware).then_some(name)
        }
    }
}

/// The name a JavaScript function goes by, also through a wrapper: `const show = asyncRoute(async (req, res) => ...)`.
fn js_name(f: &SourceFile, n: Node) -> String {
    let mut cur = n;
    for _ in 0..5 {
        if let Some(name) = function_name(f, cur) {
            return name;
        }
        match cur.parent() {
            Some(p) if matches!(p.kind(), "arguments" | "call_expression" | "parenthesized_expression" | "await_expression") => cur = p,
            _ => break,
        }
    }
    String::new()
}

fn question(prog: &Program, fi: usize, n: Node, route: &str) -> Option<Finding> {
    let f = &prog.files[fi];
    let body = text(f, n);
    let low = body.to_ascii_lowercase();
    let r = route.to_ascii_lowercase();
    let name = if f.lang.is_js() { js_name(f, n) } else { function_name(f, n).unwrap_or_default() };
    let what = format!("{} {}", name.to_ascii_lowercase(), r);
    // signing in or up is open to everyone by design
    if ["login", "logout", "signin", "sign_in", "signup", "sign_up", "register", "health", "favicon", "robots", "csrf"].iter().any(|w| what.contains(w)) {
        return None;
    }
    let changes = ["post", "put", "patch", "delete", "mutat"].iter().any(|v| r.contains(v))
        || [".save(", ".delete(", ".update(", ".create(", ".insert", ".commit(", "deleteby", "insert into", "delete from", "update "].iter().any(|v| low.contains(v));
    let start = n.start_position().row as u32 + 1;
    let mut context = Vec::new();
    function_spans(f, n, start, BUDGET, &mut context);
    let unseen = helpers(prog, fi, n, &mut context);
    let rule = rules::rule("idor");
    let head = f.text.lines().nth(start as usize - 1).unwrap_or("").trim().chars().take(200).collect::<String>();
    let mut q = Finding {
        id: fingerprint(&["access", &f.path, &name, &route.chars().filter(|c| !c.is_whitespace()).collect::<String>()]),
        rule: rule.id.into(),
        cwe: Some(rule.cwe),
        kind: Kind::Code,
        title: "Who may do this, and to whose record?".into(),
        severity: rule.severity,
        confidence: Confidence::Suspected,
        risk: 0,
        file: f.path.clone(),
        line: start,
        column: n.start_position().column as u32 + 1,
        end_line: n.end_position().row as u32 + 1,
        snippet: head,
        message: format!("`{}` {}.{}", if name.is_empty() { "This handler" } else { &name }, if changes { "changes state on a client's request" } else { "returns data to whoever asks" }, if unseen.is_empty() { String::new() } else { format!(" Called but not shown: {}.", unseen.join(", ")) }),
        source: None,
        trace: vec![],
        attack: rule.payload.into(),
        fix: rule.fix.into(),
        dependency: None,
        ai: None,
        context,
    };
    q.compute_risk();
    Some(q)
}

/// The first-party functions the handler calls, when there is exactly one with that name and
/// arity: the ones whose name speaks of access first, then in call order. Returns the names of
/// first-party functions it calls whose code is left out.
fn helpers(prog: &Program, fi: usize, n: Node, context: &mut Vec<Span>) -> Vec<String> {
    let mut unseen: Vec<String> = Vec::new();
    let f = &prog.files[fi];
    // (name, arity) and the receiver's name: `this.webhooksService.update(...)`
    let mut calls: Vec<((String, usize), String)> = Vec::new();
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        if matches!(x.kind(), "call" | "call_expression" | "method_invocation") {
            let name = x
                .child_by_field_name("name")
                .or_else(|| x.child_by_field_name("function"))
                .map(|c| text(f, c).rsplit('.').next().unwrap_or("").to_string())
                .unwrap_or_default();
            let recv = x
                .child_by_field_name("object")
                .or_else(|| x.child_by_field_name("function").and_then(|c| c.child_by_field_name("object")))
                .map(|o| letters(text(f, o).rsplit('.').next().unwrap_or("")))
                .unwrap_or_default();
            let arity = x.child_by_field_name("arguments").map(|a| a.named_child_count()).unwrap_or(0);
            let key = ((name, arity), recv);
            if !key.0 .0.is_empty() && !calls.contains(&key) {
                calls.push(key);
            }
        }
        for i in (0..x.named_child_count()).rev() {
            stack.extend(x.named_child(i as u32));
        }
    }
    let speaks_of_access = |s: &str| {
        let s = s.to_ascii_lowercase();
        ["auth", "access", "permission", "owner", "require", "check", "verify", "ensure", "assert", "can_", "guard", "scope", "gate", "allowed"].iter().any(|w| s.contains(w))
    };
    calls.sort_by_key(|((c, _), _)| !speaks_of_access(c));
    let mut used: u32 = context.iter().map(|s| s.end - s.start + 1).sum();
    let mut taken = 0;
    for (key, recv) in calls {
        // Python and Java methods are indexed with or without `self`; an interface has no body
        let defs: Vec<_> = [key.1, key.1 + 1].iter().filter_map(|a| prog.fn_index.get(&(key.0.clone(), *a))).flatten().collect();
        let mut bodies: Vec<_> = defs.iter().filter_map(|r| find_fn_node(&prog.files[r.file], **r).filter(|d| d.child_by_field_name("body").is_some()).map(|d| (r.file, d))).collect();
        if bodies.len() > 1 && recv.len() >= 4 {
            // several have that name: the one in the file the receiver is named after
            bodies.retain(|(df, _)| letters(prog.files[*df].path.rsplit('/').next().unwrap_or("")).contains(&recv));
        }
        // built-in names (`get`, `find`) match first-party ones by accident: only a unique one counts
        let [(df, d)] = bodies.as_slice() else {
            if bodies.len() > 1 && speaks_of_access(&key.0) && !unseen.contains(&key.0) {
                unseen.push(key.0);
            }
            continue;
        };
        let (s, e) = (d.start_position().row as u32 + 1, d.end_position().row as u32 + 1);
        let file = &prog.files[*df].path;
        if e - s < 2 || context.iter().any(|c| &c.file == file && c.start <= s && c.end >= e) {
            continue;
        }
        if taken == 6 || used >= BUDGET {
            if !unseen.contains(&key.0) {
                unseen.push(key.0);
            }
            continue;
        }
        let e = e.min(s + 69).min(s + BUDGET - used - 1);
        used += e - s + 1;
        taken += 1;
        context.push(Span { file: file.clone(), start: s, end: e, why: format!("`{}`, called by the handler", key.0) });
    }
    unseen
}

fn letters(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase()
}

/// Decorators of a TypeScript method: siblings before it in the class body.
fn decorators(f: &SourceFile, n: Node) -> String {
    let mut out = String::new();
    let mut p = n.prev_named_sibling();
    while let Some(d) = p.filter(|d| d.kind() == "decorator") {
        out.insert_str(0, text(f, d));
        p = d.prev_named_sibling();
    }
    out
}

fn child<'t>(n: Node<'t>, kind: &str) -> Option<Node<'t>> {
    let mut c = n.walk();
    let found = n.named_children(&mut c).find(|x| x.kind() == kind);
    found
}
