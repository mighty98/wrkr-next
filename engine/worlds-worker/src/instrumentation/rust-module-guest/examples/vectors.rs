//! Runs every control-runtime conformance vector against the Rust guest's
//! control runtime, as packages/contracts/test/control-runtime-vectors.mjs
//! does for the reference: `cargo run --example vectors -- <vector directory>`.
//!
//! The host is a deterministic model of the JavaScript event loop the
//! reference runs on. A turn is one pass of the macrotask queue
//! (`setImmediate`): every waiting call registered before the turn advances
//! one tick, in registration order, and a call whose last tick passes
//! completes. A released gate resumes its waiters as microtasks, which run at
//! the runner's next await point, exactly as `await temporal.wait(gate)`
//! resumes in JavaScript.

use worlds_module_guest::controls::{Begun, CallId, Controls, Failure};
use worlds_module_guest::json::{self, Bound, Value};
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Clone)]
enum Settled { Resolved(Value), Rejected(String) }

/// What a step observed, as the reference runner's `outcome` object.
enum Observed { Returns(Value), Throws(String), Resolves(Value), Rejects(String), Pending }

#[derive(Default)]
struct Host {
    macrotasks: VecDeque<CallId>,
    microtasks: VecDeque<CallId>,
    remaining: HashMap<CallId, u64>,
    waiting: HashMap<String, Vec<CallId>>,
    released: HashSet<String>,
    settled: HashMap<Promise, Settled>,
    calls: HashMap<CallId, Promise>,
    promises: usize,
}

type Promise = usize;

impl Host {
    fn promise(&mut self) -> Promise { self.promises += 1; self.promises }
    fn finish(&mut self, controls: &mut Controls, call: CallId) {
        let result = controls.complete(call, Ok);
        let promise = self.calls[&call];
        self.settled.insert(promise, match result { Ok(value) => Settled::Resolved(value), Err(failure) => Settled::Rejected(failure.message) });
    }
    /// The async function body after `await temporal.wait(gate)` (or at once): tick, or complete.
    fn resume(&mut self, controls: &mut Controls, call: CallId) {
        let ticks = controls.call_state(call).ticks;
        if ticks == 0 { self.finish(controls, call); } else { self.remaining.insert(call, ticks); self.macrotasks.push_back(call); }
    }
    fn start(&mut self, controls: &mut Controls, begun: Begun) -> Promise {
        let promise = self.promise();
        match begun {
            Begun::Rejected(failure) => { self.settled.insert(promise, Settled::Rejected(failure.message)); }
            Begun::Call(call) => {
                self.calls.insert(call, promise);
                match controls.call_state(call).gate.clone() {
                    Some(gate) if self.released.contains(&gate) => self.microtasks.push_back(call),
                    Some(gate) => self.waiting.entry(gate).or_default().push(call),
                    None => self.resume(controls, call),
                }
            }
        }
        promise
    }
    fn drain(&mut self, controls: &mut Controls) { while let Some(call) = self.microtasks.pop_front() { self.resume(controls, call); } }
    fn turn(&mut self, controls: &mut Controls) {
        self.drain(controls);
        let due: Vec<CallId> = self.macrotasks.drain(..).collect();
        for call in due {
            let left = self.remaining[&call] - 1;
            self.remaining.insert(call, left);
            if left == 0 { self.finish(controls, call); } else { self.macrotasks.push_back(call); }
            self.drain(controls);
        }
    }
    fn release(&mut self, gate: &str) {
        self.released.insert(gate.to_string());
        for call in self.waiting.remove(gate).unwrap_or_default() { self.microtasks.push_back(call); }
    }
    fn settle(&mut self, controls: &mut Controls, promise: Promise) -> Result<Settled, String> {
        self.drain(controls);
        for _ in 0..1_000_000 {
            if let Some(settled) = self.settled.get(&promise) { return Ok(settled.clone()); }
            if self.macrotasks.is_empty() && self.microtasks.is_empty() { return Err("awaited a call that can never settle".into()); }
            self.turn(controls);
        }
        Err("awaited a call that never settled".into())
    }
}

fn decode_arguments(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(decode_arguments).collect()),
        Value::Object(object) => {
            if object.len() == 1 {
                if let Some(Value::String(kind)) = object.get("$nonJson") {
                    return match kind.as_str() {
                        "undefined" => Value::Undefined,
                        "nan" => Value::Number(f64::NAN),
                        "infinity" => Value::Number(f64::INFINITY),
                        "function" => Value::NonJson("function"),
                        "bigint" => Value::NonJson("bigint"),
                        "cycle" => Value::NonJson("cycle"),
                        other => panic!("unknown $nonJson value {other}"),
                    };
                }
            }
            let mut out = json::Object::new();
            for (key, item) in object.iter() { out.insert(key.clone(), decode_arguments(item)); }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

/// Control references compare as {"$controlReference": true}; undefined as {"$undefined": true}.
fn encode(value: &Value) -> Value {
    match value {
        Value::Control(_) => json::object([("$controlReference", Value::Bool(true))]),
        Value::Undefined => json::object([("$undefined", Value::Bool(true))]),
        Value::Array(items) => Value::Array(items.iter().map(encode).collect()),
        Value::Object(object) => { let mut out = json::Object::new(); for (key, item) in object.iter() { out.insert(key.clone(), encode(item)); } Value::Object(out) }
        other => other.clone(),
    }
}

/// `target[property]` for whatever the runner holds.
fn property(controls: &mut Controls, target: &Value, part: &Value) -> Result<Value, String> {
    let key = part.to_js_string();
    match target {
        Value::Control(reference) => controls.access(reference, &key).map_err(|failure| failure.message),
        Value::Object(object) => Ok(object.get(&key).cloned().unwrap_or(Value::Undefined)),
        Value::Array(items) if key == "length" => Ok(Value::Number(items.len() as f64)),
        Value::Array(items) => Ok(key.parse::<usize>().ok().filter(|at| at.to_string() == key).and_then(|at| items.get(at).cloned()).unwrap_or(Value::Undefined)),
        Value::Undefined | Value::Null => Err(format!("Cannot read properties of {} (reading '{key}')", target.to_js_string())),
        _ => Ok(Value::Undefined),
    }
}

fn check(failures: &mut Vec<String>, at: &str, expected: &Value, observed: &Observed) {
    let (kind, wanted) = expected.as_object().and_then(|object| object.iter().next()).map(|(key, value)| (key.as_str(), value)).expect("expect has one key");
    let (actual_kind, actual) = match observed {
        Observed::Returns(value) => ("returns", Some(encode(value))),
        Observed::Resolves(value) => ("resolves", Some(encode(value))),
        Observed::Throws(message) => ("throws", Some(Value::String(message.clone()))),
        Observed::Rejects(message) => ("rejects", Some(Value::String(message.clone()))),
        Observed::Pending => ("pending", None),
    };
    if kind != actual_kind { failures.push(format!("{at}: expected {kind} but got {actual_kind} {}", actual.as_ref().map(json::to_text).unwrap_or_default())); return; }
    if kind == "pending" || (matches!(kind, "throws" | "rejects") && matches!(wanted, Value::Null)) { return; }
    let actual = actual.expect("value");
    if !json::equal(&actual, wanted) { failures.push(format!("{at}: expected {kind} {} but got {}", json::to_text(wanted), json::to_text(&actual))); }
}

fn run(vector: &Value) -> (Vec<String>, Value) {
    let mut failures = Vec::new();
    let clock = match vector.field("now") { Value::Null => None, now => Some(worlds_module_guest::controls::parse_date(now)) };
    let mut controls = Controls::new(vector.field("plan").clone(), vector.field("temporal").truthy(), clock);
    let mut host = Host::default();
    let mut names: HashMap<String, Value> = HashMap::new();
    let mut handles: HashMap<String, Promise> = HashMap::new();
    for (index, step) in vector.field("calls").as_array().expect("calls").iter().enumerate() {
        let op = step.field("op").as_str().unwrap_or("");
        let at = format!("calls[{index}] ({op})");
        match op {
            "enter" => controls.enter(step.field("stageId").clone(), step.field("causes").clone()),
            "release" => host.release(step.field("gate").as_str().unwrap_or("")),
            "turns" => { for _ in 0..step.field("count").as_number().unwrap_or(0.0) as u64 { host.turn(&mut controls); } }
            "mutate" => {
                let path = step.field("path").as_array().expect("path").clone();
                let mut target = names.get_mut(step.field("target").as_str().unwrap_or("")).expect("mutate target");
                for part in &path[..path.len() - 1] {
                    let key = part.to_js_string();
                    target = match target { Value::Object(object) => object.get_mut(&key).expect("path"), Value::Array(items) => &mut items[key.parse::<usize>().expect("index")], _ => panic!("mutate path") };
                }
                let last = path.last().expect("path").to_js_string();
                match target { Value::Object(object) => object.insert(last, step.field("value").clone()), Value::Array(items) => items[last.parse::<usize>().expect("index")] = step.field("value").clone(), _ => panic!("mutate path") }
            }
            "hydrate" => {
                let bound = match step.field("stageId") { Value::Undefined => None, stage => Some(Bound { stage_id: stage.clone(), causes: match step.field("causes") { Value::Undefined => Value::Array(Vec::new()), causes => causes.clone() } }) };
                let observed = match controls.hydrate(step.field("value"), bound) { Ok(value) => Observed::Returns(value), Err(failure) => Observed::Throws(failure.message) };
                check(&mut failures, &at, step.field("expect"), &observed);
                if let Observed::Returns(value) = observed { names.insert(step.field("as").to_js_string(), value); }
            }
            "call" => {
                let observed = (|| -> Result<Observed, String> {
                    let target = step.field("target").to_js_string();
                    let mut callee = names.get(&target).cloned().ok_or_else(|| format!("vector names unknown reference {target}"))?;
                    for part in step.field("path").as_array().expect("path") { callee = property(&mut controls, &callee, part)?; }
                    let args = match decode_arguments(step.field("arguments")) { Value::Array(items) => items, _ => Vec::new() };
                    let Value::Control(reference) = callee else { return Err("callee is not a function".into()) };
                    let construct = step.field("construct").truthy();
                    let begun = controls.call(&reference, args, construct).map_err(|failure: Failure| failure.message)?;
                    if let Begun::Call(call) = begun {
                        if !controls.call_state(call).asynchronous {
                            let value = controls.complete(call, Ok).map_err(|failure| failure.message)?;
                            // `new` on a proxy must produce an object.
                            if construct && !matches!(value, Value::Object(_) | Value::Array(_) | Value::Control(_)) { return Err("proxy [[Construct]] must return an object".into()); }
                            return Ok(Observed::Returns(value));
                        }
                    }
                    let promise = host.start(&mut controls, begun);
                    if let Value::String(handle) = step.field("handle") { handles.insert(handle.clone(), promise); return Ok(Observed::Pending); }
                    Ok(match host.settle(&mut controls, promise)? { Settled::Resolved(value) => Observed::Resolves(value), Settled::Rejected(message) => Observed::Rejects(message) })
                })().unwrap_or_else(Observed::Throws);
                check(&mut failures, &at, step.field("expect"), &observed);
                if let (Value::String(name), Observed::Returns(value) | Observed::Resolves(value)) = (step.field("as"), &observed) { names.insert(name.clone(), value.clone()); }
            }
            "await" => {
                let Some(promise) = handles.get(step.field("handle").as_str().unwrap_or("")).copied() else { failures.push(format!("{at}: unknown handle")); continue };
                let observed = match host.settle(&mut controls, promise) {
                    Ok(Settled::Resolved(value)) => Observed::Resolves(value),
                    Ok(Settled::Rejected(message)) => Observed::Rejects(message),
                    Err(message) => { failures.push(format!("{at}: {message}")); continue }
                };
                check(&mut failures, &at, step.field("expect"), &observed);
                if let (Value::String(name), Observed::Resolves(value)) = (step.field("as"), &observed) { names.insert(name.clone(), value.clone()); }
            }
            other => failures.push(format!("{at}: unknown op {other}")),
        }
    }
    let audit = controls.audit();
    if !json::equal(&audit, vector.field("expectedAudit")) { failures.push("audit differs from expectedAudit".into()); }
    (failures, audit)
}

fn main() {
    let directory = std::env::args().nth(1).expect("usage: vectors <control-runtime vector directory>");
    let mut names: Vec<_> = std::fs::read_dir(&directory).expect("vector directory").filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().to_string()).filter(|name| name.ends_with(".json")).collect();
    names.sort();
    let mut failed = 0;
    for name in &names {
        let text = std::fs::read_to_string(std::path::Path::new(&directory).join(name)).expect("vector");
        let vector = json::parse(&text).unwrap_or_else(|error| panic!("{name}: {error}"));
        let (failures, audit) = run(&vector);
        if failures.is_empty() { println!("ok {name}"); } else {
            failed += 1;
            println!("FAIL {name}");
            for failure in &failures { println!("  {failure}"); }
            println!("  actual audit: {}", json::to_text(&audit));
        }
    }
    println!("{} of {} vectors passed", names.len() - failed, names.len());
    if failed > 0 || names.is_empty() { std::process::exit(1); }
}
