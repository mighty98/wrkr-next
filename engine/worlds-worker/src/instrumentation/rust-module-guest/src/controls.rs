//! The control runtime: a line-by-line port of the reference runtime in
//! packages/contracts/src/controls.mjs. It answers calls from an admitted
//! control plan and keeps the audit the cross-language conformance vectors
//! define (packages/contracts/conformance/README.md).
//!
//! JavaScript's `invoke` is split in two so that a host can decide when an
//! asynchronous call completes: `begin` does everything up to and including
//! recording the event; `complete` applies the outcome. A synchronous call is
//! completed at once by the caller, an asynchronous one when its ticks (and,
//! with the owned temporal runtime, its gate) have passed. Nothing happens in
//! between for a synchronous call, so the sequence numbers are exactly the
//! reference's.

use crate::json::{self, Bound, Object, Reference, Value};
use std::collections::{HashMap, VecDeque};

/// A failure the product sees: a configured throw (its exact message) or a
/// failure the runtime made up.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure { pub message: String }

impl Failure { pub fn new(message: impl Into<String>) -> Self { Failure { message: message.into() } } }

/// A started call: its id, or the failure an asynchronous call rejects with
/// (a blocked replay or an exhausted plan of an async operation).
pub enum Begun { Call(CallId), Rejected(Failure) }

pub type CallId = usize;

/// One recorded call whose outcome is still to be applied.
pub struct Call {
    event: usize,
    outcome: Value,
    args: Vec<Value>,
    bound: Bound,
    port_kind: Value,
    id: String,
    operation: String,
    attempt: u64,
    digest: String,
    /// `operation.mode !== "sync"`.
    pub asynchronous: bool,
    /// The gate a deferred outcome waits for.
    pub gate: Option<String>,
    /// How many scheduler turns the outcome waits (`ticks`, rounded up as a loop bound).
    pub ticks: u64,
    pub done: bool,
}

pub struct Controls {
    plan: Value,
    ports: HashMap<String, Value>,
    attempts: HashMap<String, u64>,
    events: Vec<Object>,
    unexpected: Vec<Value>,
    states: HashMap<String, HashMap<String, Value>>,
    queues: HashMap<String, HashMap<String, VecDeque<Value>>>,
    sequence: u64,
    context: Bound,
    temporal: bool,
    clock: Option<f64>,
    calls: Vec<Call>,
}

fn identifier(segment: &str) -> bool {
    let mut chars = segment.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '$') && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
}

impl Controls {
    /// `createControls(plan, null, temporal)`; `clock` fixes `Date.now()` in milliseconds.
    pub fn new(plan: Value, temporal: bool, clock: Option<f64>) -> Self {
        let mut ports = HashMap::new();
        if let Some(list) = plan.field("ports").as_array() {
            for port in list { ports.insert(port.field("id").to_js_string(), port.clone()); }
        }
        Controls {
            plan, ports, attempts: HashMap::new(), events: Vec::new(), unexpected: Vec::new(), states: HashMap::new(), queues: HashMap::new(),
            sequence: 0, context: Bound { stage_id: Value::str("execute"), causes: Value::Array(Vec::new()) }, temporal, clock, calls: Vec::new(),
        }
    }

    fn next(&mut self) -> Value { let value = self.sequence; self.sequence += 1; Value::Number(value as f64) }
    fn now(&self) -> f64 {
        self.clock.unwrap_or_else(|| std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|time| time.as_millis() as f64).unwrap_or(0.0))
    }
    /// `ports.get(id)?.kind ?? "unknown"`.
    fn port_kind(&self, id: &str) -> Value {
        match self.ports.get(id).map(|port| port.field("kind")) { Some(Value::Undefined | Value::Null) | None => Value::str("unknown"), Some(kind) => kind.clone() }
    }

    pub fn enter(&mut self, stage_id: Value, causes: Value) {
        self.context = Bound { stage_id, causes: if matches!(causes, Value::Undefined) { Value::Array(Vec::new()) } else { causes } };
    }

    /// `hydrate(value, stageId?, causes?)`.
    pub fn hydrate(&self, value: &Value, bound: Option<Bound>) -> Result<Value, Failure> {
        let bound = bound.unwrap_or_else(|| self.context.clone());
        self.hydrate_value(value.clone(), &bound)
    }

    fn hydrate_value(&self, value: Value, bound: &Bound) -> Result<Value, Failure> {
        match value {
            Value::Array(items) => Ok(Value::Array(items.into_iter().map(|item| self.hydrate_value(item, bound)).collect::<Result<_, _>>()?)),
            Value::Object(object) => {
                if object.len() == 1 {
                    if let Some(Value::String(id)) = object.get("$control") {
                        if !self.ports.contains_key(id) { return Err(Failure::new(format!("Unknown controlled port: {id}"))); }
                        return Ok(Value::Control(Box::new(Reference { id: id.clone(), path: Vec::new(), bound: bound.clone() })));
                    }
                }
                let mut out = Object::new();
                for (key, item) in object.iter() { out.insert(key.clone(), self.hydrate_value(item.clone(), bound)?); }
                Ok(Value::Object(out))
            }
            other => Ok(other),
        }
    }

    /// Property access on a reference (the proxy's `get` trap).
    pub fn access(&mut self, reference: &Reference, property: &str) -> Result<Value, Failure> {
        if property == "then" { return Ok(Value::Undefined); }
        if !identifier(property) || reference.path.len() >= 6 {
            let operation = reference.path.iter().cloned().chain([property.to_string()]).collect::<Vec<_>>().join(".");
            let (call, completion) = (self.next(), self.next());
            let entry = json::object([
                ("callSequence", call), ("completionSequence", completion), ("stageId", reference.bound.stage_id.clone()), ("causes", reference.bound.causes.clone()),
                ("controlId", Value::String(reference.id.clone())), ("kind", self.port_kind(&reference.id)), ("operation", Value::String(operation)), ("error", Value::str("invalid operation path")),
            ]);
            self.unexpected.push(entry);
            return Err(Failure::new(format!("Invalid controlled operation path for {}.", reference.id)));
        }
        let mut path = reference.path.clone();
        path.push(property.to_string());
        Ok(Value::Control(Box::new(Reference { id: reference.id.clone(), path, bound: reference.bound.clone() })))
    }

    /// Calling (or with `construct`, constructing) a reference.
    pub fn call(&mut self, reference: &Reference, args: Vec<Value>, construct: bool) -> Result<Begun, Failure> {
        let operation = if construct { reference.path.iter().cloned().chain(["$new".to_string()]).collect::<Vec<_>>().join(".") }
            else if reference.path.is_empty() { "$call".to_string() } else { reference.path.join(".") };
        self.begin(&reference.id, &operation, args, reference.bound.clone())
    }

    fn base(&mut self, bound: &Bound, id: &str, operation: &str) -> Vec<(&'static str, Value)> {
        let (call, completion) = (self.next(), self.next());
        vec![("callSequence", call), ("completionSequence", completion), ("stageId", bound.stage_id.clone()), ("causes", bound.causes.clone()), ("controlId", Value::str(id)), ("operation", Value::str(operation))]
    }
    fn record(&mut self, fields: Vec<(&'static str, Value)>) {
        let mut entry = Object::new();
        for (key, value) in fields { entry.insert(key, value); }
        self.unexpected.push(Value::Object(entry));
    }

    /// The reference's `invoke` up to and including recording the event.
    pub fn begin(&mut self, id: &str, operation_name: &str, args: Vec<Value>, bound: Bound) -> Result<Begun, Failure> {
        let list = Value::Array(args.clone());
        let argument_digest = match json::digest(&list) {
            Ok(digest) => digest,
            Err(_) => {
                let mut fields = self.base(&bound, id, operation_name);
                fields.push(("error", Value::str("arguments not canonical JSON")));
                self.record(fields);
                return Err(Failure::new(format!("Controlled operation arguments are not canonical JSON: {id}.{operation_name}.")));
            }
        };
        let port = self.ports.get(id).cloned();
        let operation = port.as_ref().and_then(|port| port.field("operations").as_object()).and_then(|operations| operations.get(operation_name)).cloned();
        let operation = match operation { Some(value) if value.truthy() && !operation_name.is_empty() => value, _ => {
            let kind = self.port_kind(id);
            let mut fields = self.base(&bound, id, operation_name);
            fields.extend([("kind", kind), ("argumentDigest", Value::String(argument_digest)), ("argumentShape", json::shape(&list, 0)), ("error", Value::str("operation not declared"))]);
            self.record(fields);
            return Err(Failure::new(format!("Unexpected controlled operation: {id}.{}", if operation_name.is_empty() { "<root>" } else { operation_name })));
        } };
        let port_kind = port.as_ref().map(|port| port.field("kind").clone()).unwrap_or(Value::Undefined);
        let key = format!("{id}\0{operation_name}");
        let attempt = self.attempts.get(&key).copied().unwrap_or(0) + 1;
        self.attempts.insert(key, attempt);
        let asynchronous = operation.field("mode").as_str() != Some("sync");
        let outcomes = match operation.field("outcomes") {
            Value::Undefined | Value::Null => return Err(Failure::new(format!("Cannot read properties of {} (reading '{}')", operation.field("outcomes").to_js_string(), attempt - 1))),
            Value::Array(items) => items.clone(),
            _ => Vec::new(),
        };
        let mut outcome = outcomes.get((attempt - 1) as usize).cloned().unwrap_or(Value::Undefined);
        let mut calibration = Value::Null;
        if operation.field("replay").truthy() {
            match self.replay(operation.field("replay"), &argument_digest) {
                Ok((replayed, recorded)) => { outcome = replayed; calibration = recorded; }
                Err(message) => {
                    let mut fields = self.base(&bound, id, operation_name);
                    fields.extend([("kind", port_kind.clone()), ("attempt", Value::Number(attempt as f64)), ("argumentDigest", Value::String(argument_digest)), ("argumentShape", json::shape(&list, 0)), ("error", Value::String(message.clone()))]);
                    self.record(fields);
                    let failure = Failure::new(format!("Calibrated boundary {id}.{operation_name} blocked: {message}."));
                    return if asynchronous { Ok(Begun::Rejected(failure)) } else { Err(failure) };
                }
            }
        }
        if !outcome.truthy() {
            let mut fields = self.base(&bound, id, operation_name);
            fields.extend([("kind", port_kind.clone()), ("attempt", Value::Number(attempt as f64)), ("argumentDigest", Value::String(argument_digest)), ("argumentShape", json::shape(&list, 0)), ("error", Value::str("control plan exhausted"))]);
            self.record(fields);
            let failure = Failure::new(format!("Control plan exhausted for {id}.{operation_name}."));
            return if asynchronous { Ok(Begun::Rejected(failure)) } else { Err(failure) };
        }
        let mut gate = None;
        if outcome.field("kind").as_str() == Some("defer") {
            let inner = outcome.field("outcome").clone();
            let inner_kind = inner.field("kind").as_str();
            if operation.field("mode").as_str() != Some("async") || !self.temporal || outcome.field("gate").as_str().is_none() || !inner.truthy() || !matches!(inner_kind, Some("return" | "throw")) {
                return Err(Failure::new("Deferred control requires the owned temporal runtime"));
            }
            gate = outcome.field("gate").as_str().map(str::to_string);
            outcome = inner;
        }
        let kind = outcome.field("kind").clone();
        let committed = match kind.as_str() {
            Some("return") => outcome.field("committed").clone(),
            Some("throw") => Value::Bool(outcome.field("ambiguity").as_str() == Some("commit-with-response-lost")),
            Some("state") => Value::Bool(outcome.field("action").as_str() != Some("get")),
            _ => Value::Bool(true),
        };
        let ambiguity = match outcome.field("ambiguity") { Value::Undefined | Value::Null => Value::Null, other => other.clone() };
        let call_sequence = self.next();
        let mut event = Object::new();
        for (key, value) in [
            ("callSequence", call_sequence), ("completionSequence", Value::Null), ("stageId", bound.stage_id.clone()), ("causes", bound.causes.clone()), ("controlId", Value::str(id)),
            ("kind", port_kind.clone()), ("operation", Value::str(operation_name)), ("attempt", Value::Number(attempt as f64)), ("argumentDigest", Value::String(argument_digest.clone())),
            ("argumentShape", json::shape(&list, 0)), ("outcome", kind.clone()), ("ambiguity", ambiguity), ("committed", committed),
            ("value", if kind.as_str() == Some("return") { outcome.field("value").clone() } else { Value::Null }),
            ("error", if kind.as_str() == Some("throw") { outcome.field("error").clone() } else { Value::Null }),
            ("calibration", calibration),
        ] { event.insert(key, value); }
        if let Some(gate) = &gate { event.insert("deferredGate", Value::String(gate.clone())); }
        self.events.push(event);
        let ticks = match outcome.field("ticks") { Value::Number(ticks) if *ticks > 0.0 => ticks.ceil().min(u64::MAX as f64) as u64, _ => 0 };
        self.calls.push(Call {
            event: self.events.len() - 1, outcome, args, bound, port_kind, id: id.to_string(), operation: operation_name.to_string(), attempt, digest: argument_digest,
            asynchronous, gate, ticks, done: false,
        });
        Ok(Begun::Call(self.calls.len() - 1))
    }

    fn replay(&self, replay: &Value, input_digest: &str) -> Result<(Value, Value), String> {
        let valid_until = replay.field("validUntil");
        if parse_date(valid_until) <= self.now() { return Err("calibrated replay expired".into()); }
        let entries = replay.field("tape").field("entries").as_array().ok_or("calibrated replay failed")?;
        let matches: Vec<&Value> = entries.iter().filter(|entry| entry.field("inputDigest").as_str() == Some(input_digest)).collect();
        if matches.is_empty() { return Err("no exact calibrated replay input".into()); }
        let first = json::canonical(matches[0].field("outcome")).map_err(|error| error.to_string())?;
        for entry in &matches { if json::canonical(entry.field("outcome")).map_err(|error| error.to_string())? != first { return Err("calibrated replay is ambiguous".into()); } }
        let recorded = matches[0].field("outcome");
        let outcome = if recorded.field("kind").as_str() == Some("return") {
            json::object([("kind", Value::str("return")), ("value", recorded.field("value").clone()), ("committed", Value::Bool(true)), ("ticks", Value::Number(0.0))])
        } else {
            let error = match recorded.field("value") { Value::String(text) => Value::String(text.clone()), other => json::stringify(other).ok().flatten().map(Value::String).unwrap_or(Value::Undefined) };
            json::object([("kind", Value::str("throw")), ("error", error), ("ambiguity", Value::str("clear-failure")), ("ticks", Value::Number(0.0))])
        };
        let calibration = json::object([
            ("profileId", replay.field("tape").field("profileId").clone()), ("receiptDigest", replay.field("receiptDigest").clone()),
            ("inputDigest", Value::str(input_digest)), ("validUntil", valid_until.clone()),
        ]);
        Ok((outcome, calibration))
    }

    pub fn call_state(&self, call: CallId) -> &Call { &self.calls[call] }

    /// Applies a started call's outcome and converts the value the product
    /// receives. A conversion failure is a failed application.
    pub fn complete<T>(&mut self, call: CallId, convert: impl FnOnce(Value) -> Result<T, String>) -> Result<T, Failure> {
        let completion = self.next();
        let event = self.calls[call].event;
        self.events[event].insert("completionSequence", completion);
        self.calls[call].done = true;
        let kind = self.calls[call].outcome.field("kind").as_str().map(str::to_string);
        let applied = self.apply(call).and_then(|value| convert(value).map_err(Failure::new));
        if applied.is_err() && kind.as_deref() != Some("throw") {
            let state = &self.calls[call];
            let (bound, id, operation, port_kind, attempt, digest) = (state.bound.clone(), state.id.clone(), state.operation.clone(), state.port_kind.clone(), state.attempt, state.digest.clone());
            let mut fields = self.base(&bound, &id, &operation);
            fields.extend([("kind", port_kind), ("attempt", Value::Number(attempt as f64)), ("argumentDigest", Value::String(digest)), ("error", Value::str("controlled outcome could not be applied"))]);
            self.record(fields);
        }
        applied
    }

    fn apply(&mut self, call: CallId) -> Result<Value, Failure> {
        let state = &self.calls[call];
        let (outcome, args, bound, id, operation, event) = (state.outcome.clone(), state.args.clone(), state.bound.clone(), state.id.clone(), state.operation.clone(), state.event);
        match outcome.field("kind").as_str() {
            Some("throw") => Err(Failure::new(outcome.field("error").to_js_string_or_empty())),
            Some("state") => {
                let key = resolve(outcome.field("key"), &args).and_then(|key| json::stringify(&key).map_err(Failure::new))?
                    .filter(|key| key.encode_utf16().count() <= 8_192)
                    .ok_or_else(|| Failure::new(format!("Controlled state key is invalid for {id}.{operation}.")))?;
                let action = outcome.field("action").as_str().unwrap_or("").to_string();
                let store = self.states.entry(id.clone()).or_default();
                if action == "put" {
                    let value = resolve(outcome.field("value"), &args)?;
                    store.insert(key, value.clone());
                    self.events[event].insert("value", value.clone());
                    return Ok(value);
                }
                if action == "get" {
                    let value = store.get(&key).cloned().unwrap_or(Value::Null);
                    self.events[event].insert("value", value.clone());
                    return Ok(value);
                }
                let existed = store.remove(&key).is_some();
                self.events[event].insert("value", Value::Bool(existed));
                Ok(Value::Bool(existed))
            }
            Some("queue") => {
                let channel = resolve(outcome.field("channel"), &args).and_then(|channel| json::stringify(&channel).map_err(Failure::new))?
                    .filter(|channel| channel.encode_utf16().count() <= 8_192)
                    .ok_or_else(|| Failure::new(format!("Controlled queue channel is invalid for {id}.{operation}.")))?;
                let publish = outcome.field("action").as_str() == Some("publish");
                let value = if publish { Some(resolve(outcome.field("value"), &args)?) } else { None };
                let messages = self.queues.entry(id.clone()).or_default().entry(channel).or_default();
                let value = match value {
                    Some(value) => {
                        let copies = outcome.field("copies").as_number().unwrap_or(0.0);
                        let mut copy = 0.0;
                        while copy < copies { messages.push_back(value.clone()); copy += 1.0; }
                        value
                    }
                    None => messages.pop_front().unwrap_or(Value::Null),
                };
                self.events[event].insert("value", value.clone());
                Ok(value)
            }
            _ => self.hydrate_value(outcome.field("value").clone(), &bound),
        }
    }

    pub fn audit(&self) -> Value {
        let mut unused = Vec::new();
        for port in self.plan.field("ports").as_array().map(|ports| ports.as_slice()).unwrap_or(&[]) {
            let Some(operations) = port.field("operations").as_object() else { continue };
            for (name, operation) in operations.iter() {
                if operation.field("replay").truthy() { continue; }
                let id = port.field("id").to_js_string();
                let used = self.attempts.get(&format!("{id}\0{name}")).copied().unwrap_or(0) as f64;
                let total = operation.field("outcomes").as_array().map_or(0, Vec::len) as f64;
                if used < total {
                    unused.push(json::object([("controlId", port.field("id").clone()), ("operation", Value::String(name.clone())), ("remainingOutcomes", Value::Number(total - used))]));
                }
            }
        }
        let pending = self.events.iter().filter(|event| matches!(event.get("completionSequence"), Some(Value::Null))).map(|event| json::object([
            ("controlId", event.get("controlId").cloned().unwrap_or(Value::Undefined)), ("operation", event.get("operation").cloned().unwrap_or(Value::Undefined)),
            ("attempt", event.get("attempt").cloned().unwrap_or(Value::Undefined)), ("stageId", event.get("stageId").cloned().unwrap_or(Value::Undefined)),
            ("callSequence", event.get("callSequence").cloned().unwrap_or(Value::Undefined)),
        ])).collect();
        json::object([
            ("events", Value::Array(self.events.iter().cloned().map(Value::Object).collect())), ("unused", Value::Array(unused)),
            ("unexpected", Value::Array(self.unexpected.clone())), ("pending", Value::Array(pending)),
        ])
    }
}

trait ErrorText { fn to_js_string_or_empty(&self) -> String; }
impl ErrorText for Value {
    /// `new Error(value).message`: undefined gives an empty message.
    fn to_js_string_or_empty(&self) -> String { if matches!(self, Value::Undefined) { String::new() } else { self.to_js_string() } }
}

/// `resolveExpression`: `{"$arg": n, "path": [...]}` selects (a copy of) an argument.
fn resolve(value: &Value, args: &[Value]) -> Result<Value, Failure> {
    match value {
        Value::Array(items) => Ok(Value::Array(items.iter().map(|item| resolve(item, args)).collect::<Result<_, _>>()?)),
        Value::Object(object) => {
            let index = object.get("$arg").and_then(Value::as_number).filter(|number| number.is_finite() && number.fract() == 0.0);
            if let Some(index) = index {
                if object.keys().all(|key| key == "$arg" || key == "path") {
                    let mut selected = if index >= 0.0 { args.get(index as usize).cloned().unwrap_or(Value::Undefined) } else { Value::Undefined };
                    let path = match object.get("path") { Some(Value::Array(parts)) => parts.clone(), _ => Vec::new() };
                    for part in path {
                        let key = part.to_js_string();
                        selected = match &selected {
                            Value::Object(fields) if fields.has(&key) => fields.get(&key).cloned().expect("key"),
                            Value::Array(items) if key == "length" => Value::Number(items.len() as f64),
                            Value::Array(items) => match key.parse::<usize>() { Ok(at) if at.to_string() == key && at < items.len() => items[at].clone(), _ => return Err(invalid_reference()) },
                            _ => return Err(invalid_reference()),
                        };
                    }
                    return Ok(selected);
                }
            }
            let mut out = Object::new();
            for (key, item) in object.iter() { out.insert(key.clone(), resolve(item, args)?); }
            Ok(Value::Object(out))
        }
        other => Ok(other.clone()),
    }
}
fn invalid_reference() -> Failure { Failure::new("Controlled state argument reference is invalid.") }

/// `new Date(text).getTime()` for the ISO forms a plan carries; NaN otherwise.
pub fn parse_date(value: &Value) -> f64 {
    let Some(text) = value.as_str() else { return f64::NAN };
    let bytes = text.as_bytes();
    let number = |from: usize, to: usize| -> Option<i64> { text.get(from..to).filter(|part| part.bytes().all(|byte| byte.is_ascii_digit())).and_then(|part| part.parse().ok()) };
    let parse = || -> Option<f64> {
        let year = number(0, 4)?;
        if bytes.get(4) != Some(&b'-') { return None; }
        let month = number(5, 7)?;
        if bytes.get(7) != Some(&b'-') { return None; }
        let day = number(8, 10)?;
        let (mut hour, mut minute, mut second, mut millis, mut offset) = (0, 0, 0, 0.0, 0i64);
        let mut at = 10;
        if at < bytes.len() {
            if bytes[at] != b'T' { return None; }
            hour = number(11, 13)?;
            if bytes.get(13) != Some(&b':') { return None; }
            minute = number(14, 16)?;
            at = 16;
            if bytes.get(at) == Some(&b':') {
                second = number(17, 19)?;
                at = 19;
                if bytes.get(at) == Some(&b'.') {
                    let start = at + 1;
                    let mut end = start;
                    while end < bytes.len() && bytes[end].is_ascii_digit() { end += 1; }
                    if end == start { return None; }
                    millis = format!("0.{}", &text[start..end]).parse::<f64>().ok()? * 1000.0;
                    millis = millis.floor();
                    at = end;
                }
            }
            match bytes.get(at) {
                None => {}
                Some(b'Z') if at + 1 == bytes.len() => {}
                Some(sign @ (b'+' | b'-')) if bytes.len() == at + 6 && bytes[at + 3] == b':' => {
                    let total = number(at + 1, at + 3)? * 60 + number(at + 4, at + 6)?;
                    offset = if *sign == b'+' { total } else { -total };
                }
                _ => return None,
            }
        }
        if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 24 || minute > 59 || second > 59 { return None; }
        // Days from the civil date (Howard Hinnant's algorithm).
        let (y, m) = if month <= 2 { (year - 1, month + 9) } else { (year, month - 3) };
        let era = if y >= 0 { y } else { y - 399 } / 400;
        let yoe = y - era * 400;
        let doy = (153 * m + 2) / 5 + day - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        let days = era * 146_097 + doe - 719_468;
        Some(((days * 86_400 + hour * 3_600 + minute * 60 + second - offset * 60) * 1000) as f64 + millis)
    };
    parse().unwrap_or(f64::NAN)
}
