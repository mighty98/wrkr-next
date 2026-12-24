//! What stands on the way. The taint engine finds ways from a request to something worth protecting; for
//! two of them the question is not what the value is but what the code on the way does:
//! - to a password check (`unlimited-signin`): does anything count the tries? By structure: a counter
//!   kept outside the function goes up, stored tries are counted, or a library that limits requests (or
//!   asks for a human) is part of the application;
//! - to a file an upload is written into (`unrestricted-upload`, Java): is its type ever asked about?

use crate::lang::Lang;
use crate::taint::{self, collect_functions, find_fn_node, is_function_kind, text, Hit, Part, Program, SourceFile, Src};
use std::collections::HashSet;
use tree_sitter::Node;

pub const SIGNIN: &str = "unlimited-signin";

/// Packages whose whole purpose is limiting requests, locking accounts or telling people from
/// programs, as they are imported.
const LIMITERS: &[&str] = &[
    // npm
    "express-rate-limit", "express-slow-down", "@fastify/rate-limit", "fastify-rate-limit", "@nestjs/throttler", "rate-limiter-flexible", "@upstash/ratelimit", "express-brute", "koa-ratelimit", "hono-rate-limiter", "svg-captcha",
    // Python
    "slowapi", "flask_limiter", "django_ratelimit", "ratelimit", "axes", "defender", "fastapi_limiter", "captcha", "flask_recaptcha",
    // Java
    "io.github.bucket4j", "io.github.resilience4j.ratelimiter", "com.google.common.util.concurrent.RateLimiter", "com.bucket4j", "org.redisson.api.RRateLimiter", "com.google.code.kaptcha",
    // services that ask for a human
    "google.com/recaptcha", "hcaptcha.com/siteverify", "challenges.cloudflare.com/turnstile",
];

/// Does the application load a limiter anywhere?
fn has_limiter(prog: &Program) -> bool {
    prog.files.iter().any(|f| {
        f.text.lines().any(|l| {
            let t = l.trim_start();
            let import = t.starts_with("import ") || t.starts_with("from ") || t.contains("require(") || t.contains("from '") || t.contains("from \"") || t.contains("https://") || t.starts_with('\'') || t.starts_with('"');
            import && LIMITERS.iter().any(|p| t.match_indices(p).any(|(i, _)| !t[..i].ends_with(|c: char| c.is_alphanumeric() || c == '_') && !t[i + p.len()..].starts_with(|c: char| c.is_alphanumeric() || c == '_')))
        })
    })
}

/// The function a line sits in.
fn function_at(f: &SourceFile, line: u32) -> Option<Node<'_>> {
    let l = f.text.lines().nth(line.checked_sub(1)? as usize)?;
    let at = tree_sitter::Point { row: line as usize - 1, column: l.len() - l.trim_start().len() };
    let mut cur = f.tree.root_node().descendant_for_point_range(at, at);
    while let Some(x) = cur {
        if is_function_kind(f.lang, x.kind()) {
            return Some(x);
        }
        if x.kind() == "decorated_definition" {
            return x.child_by_field_name("definition");
        }
        cur = x.parent();
    }
    // the line a function begins on: `export async function save(form) {`
    let whole = f.tree.root_node().descendant_for_point_range(at, tree_sitter::Point { row: at.row, column: l.len() })?;
    let mut found: Option<Node> = None;
    walk(whole, &mut |x| {
        if is_function_kind(f.lang, x.kind()) && x.start_position().row == at.row && found.is_none_or(|o| x.start_byte() < o.start_byte()) {
            found = Some(x);
        }
    });
    found
}

fn walk<'t>(n: Node<'t>, see: &mut dyn FnMut(Node<'t>)) {
    let mut stack = vec![n];
    while let Some(x) = stack.pop() {
        see(x);
        let mut c = x.walk();
        stack.extend(x.named_children(&mut c));
    }
}

/// Something that outlives the call: a field, an entry of a collection, what a getter returns.
fn outside(n: Node) -> bool {
    matches!(n.kind(), "member_expression" | "attribute" | "field_access" | "subscript_expression" | "subscript" | "array_access" | "call_expression" | "call" | "method_invocation")
}

/// Does this code count? `user.failed += 1`, `attempts[ip]++`, `redis.incr(key)`,
/// `setTries(getTries() + 1)`, `{ increment: 1 }`, `F("failures") + 1`, `Attempt.objects.filter(...).count()`.
fn counts(f: &SourceFile, n: Node) -> bool {
    let mut found = false;
    walk(n, &mut |x| {
        let one = |n: Option<Node>| n.is_some_and(|n| text(f, n) == "1");
        found |= match x.kind() {
            "update_expression" => x.named_child(0).is_some_and(outside),
            "augmented_assignment" | "augmented_assignment_expression" => x.child_by_field_name("left").is_some_and(outside) && one(x.child_by_field_name("right")),
            "assignment_expression" if f.lang == Lang::Java && text(f, x).contains("+=") => x.child_by_field_name("left").is_some_and(outside) && one(x.child_by_field_name("right")),
            "binary_expression" | "binary_operator" => x.child_by_field_name("operator").is_some_and(|o| text(f, o) == "+") && one(x.child_by_field_name("right")) && x.child_by_field_name("left").is_some_and(|l| outside(l) || l.kind() == "parenthesized_expression"),
            "pair" => x.child_by_field_name("key").is_some_and(|k| matches!(text(f, k).trim_matches(['"', '\'']), "increment" | "$inc")),
            "call" | "call_expression" | "method_invocation" => matches!(called(f, x), "incr" | "incrby" | "hincrby" | "increment" | "incrementAndGet" | "addAndGet" | "getAndIncrement" | "count" | "countDocuments" | "zcard"),
            _ => false,
        };
    });
    found
}

/// The simple name of what a call calls.
fn called<'a>(f: &'a SourceFile, call: Node) -> &'a str {
    let c = call.child_by_field_name("name").or_else(|| call.child_by_field_name("function"));
    c.map(|c| text(f, c).rsplit('.').next().unwrap_or("")).unwrap_or("")
}

/// Does a function, or a first-party function it calls, count?
fn counted(prog: &Program, file: usize, n: Node) -> bool {
    let mut seen: HashSet<(usize, usize)> = HashSet::new();
    let mut todo = vec![(file, n.start_byte(), n)];
    while let Some((fi, at, n)) = todo.pop() {
        if !seen.insert((fi, at)) {
            continue;
        }
        let f = &prog.files[fi];
        if counts(f, n) {
            return true;
        }
        walk(n, &mut |x| {
            if !matches!(x.kind(), "call" | "call_expression" | "method_invocation") {
                return;
            }
            let arity = x.child_by_field_name("arguments").map_or(0, |a| a.named_child_count());
            for a in [arity, arity + 1] {
                // (a name only one function goes by; Python counts `self`)
                if let Some([r]) = prog.fn_index.get(&(called(f, x).to_string(), a)).map(Vec::as_slice) {
                    if let Some(d) = find_fn_node(&prog.files[r.file], *r) {
                        todo.push((r.file, d.start_byte(), d));
                    }
                }
            }
        });
    }
    false
}

/// The functions a hit goes through: where the input enters, where it is handed on, the end.
fn on_the_way<'p>(prog: &'p Program, h: &Hit) -> Vec<(usize, Node<'p>)> {
    let Some(item) = &h.item else { return vec![] };
    let mut places: Vec<(usize, u32)> = item.steps.iter().map(|s| (s.file, s.line)).collect();
    if let Src::Real(o) = &item.src {
        places.insert(0, (o.file, o.line));
    }
    places.push((h.file, h.line));
    places.into_iter().filter_map(|(f, l)| function_at(&prog.files[f], l).map(|n| (f, n))).collect()
}

/// Does this code decide anything by the type or the name of an upload?
fn asks_for_type(f: &SourceFile, n: Node) -> bool {
    let mut found = false;
    walk(n, &mut |x| {
        let asked = match x.kind() {
            "if_statement" | "ternary_expression" | "switch_expression" => x.child_by_field_name("condition"),
            "method_invocation" if matches!(called(f, x), "contains" | "containsKey" | "equals" | "equalsIgnoreCase" | "matches" | "endsWith" | "startsWith" | "anyMatch" | "detect") => Some(x),
            _ => None,
        };
        found |= asked.is_some_and(|a| {
            let t = text(f, a).to_ascii_lowercase();
            ["type", "mime", "extension", "filename", "endswith", "tika"].iter().any(|w| t.contains(w))
        });
    });
    found
}

/// Of the ways from a request to a password check, those where nothing counts the tries, one per
/// handler, placed where the handler checks (or hands the password on to be checked). Of the ways an
/// upload takes to a file, those where nobody asks what it is.
pub fn settle(prog: &Program, mut hits: Vec<Hit>) -> Vec<Hit> {
    hits.retain(|h| h.rule != "unrestricted-upload" || prog.files[h.file].lang != Lang::Java || !on_the_way(prog, h).iter().any(|(f, n)| asks_for_type(&prog.files[*f], *n)));
    // one password written in the code is one thing to change, however many accounts are made with it
    let mut passwords: HashSet<(usize, Vec<Part>)> = HashSet::new();
    hits.retain(|h| h.rule != "hardcoded-secret" || h.tmpl.as_ref().is_none_or(|p| passwords.insert((h.file, p.clone()))));
    if !hits.iter().any(|h| h.rule == SIGNIN) {
        return hits;
    }
    let limiter = has_limiter(prog);
    let mut handlers: HashSet<(usize, usize)> = HashSet::new();
    hits.into_iter()
        .filter_map(|mut h| {
            if h.rule != SIGNIN {
                return Some(h);
            }
            if limiter {
                return None;
            }
            let Some(item) = &h.item else {
                // the framework's own sign-in form: what listens for its failures may count them
                return (!failure_listeners_count(prog)).then_some(h);
            };
            let Src::Real(o) = &item.src else { return None };
            // a header or a cookie carries a key a program was given, not a password a person chose
            let channel = o.channel.to_ascii_lowercase();
            if channel.contains("header") || channel.contains("cookie") {
                return None;
            }
            let mut places = vec![(o.file, o.line)];
            places.extend(item.steps.iter().map(|s| (s.file, s.line)));
            places.push((h.file, h.line));
            let handler = function_at(&prog.files[o.file], o.line);
            if on_the_way(prog, &h).iter().any(|(f, n)| counted(prog, *f, *n)) {
                return None;
            }
            let start = handler.map_or(0, |n| n.start_byte());
            if !handlers.insert((o.file, start)) {
                return None;
            }
            let here = |(f, l): (usize, u32)| f == o.file && function_at(&prog.files[f], l).map(|n| n.start_byte()) == Some(start) && l != o.line;
            h.via = places.iter().rev().copied().find(|p| here(*p)).filter(|p| *p != (h.file, h.line));
            Some(h)
        })
        .collect()
}

/// Spring tells the application about failed sign-ins (a failure handler, an event): does it count them?
fn failure_listeners_count(prog: &Program) -> bool {
    prog.files.iter().enumerate().filter(|(_, f)| f.lang == Lang::Java && (f.text.contains("AuthenticationFailure") || f.text.contains("AbstractAuthenticationFailureEvent"))).any(|(fi, f)| {
        let mut fns = Vec::new();
        collect_functions(f.lang, f.tree.root_node(), &mut fns);
        fns.into_iter().any(|n| {
            let about = taint::function_params(f, n).iter().any(|p| p.ty.as_deref().is_some_and(|t| t.contains("AuthenticationFailure") || t == "AuthenticationException" || t.ends_with("FailureEvent")));
            let lambda = is_function_kind(f.lang, n.kind()) && n.kind() == "lambda_expression";
            (about || lambda) && counted(prog, fi, n)
        })
    })
}
