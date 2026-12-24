//! Worlds's module-world guest for Rust programs (std only).
//!
//! The installer (packages/worker/src/module-world/rust-install.mjs) builds a
//! world's copy of the program with this crate as a path dependency of every
//! crate it patches, and writes `install.json` beside `Cargo.toml`: the cuts
//! it installed, how, and the cuts it refused. Each patched function starts
//! with a guard that asks the guest whether the current call comes from one
//! of a cut's proven call sites:
//!
//! - a synchronous function or method is `#[track_caller]` (for a trait, the
//!   trait's declaration is too, so dynamic dispatch keeps the location); the
//!   guard compares the caller's file and line with the cut's anchors;
//! - an `async fn` cannot track its caller, so the installer marks each
//!   anchored call site instead (`sited`), and the guard takes the mark on
//!   the future's first poll.
//!
//! Only a call from an anchored site of an installed cut is answered; every
//! other call runs the real code. A call into a patched function from a
//! cut's importer at a line no anchor covers crossed the cut's boundary into
//! the real code and is recorded as an escape.
//!
//! The guest reads its plan from `WORLDS_MODULE_PLAN` and writes its
//! audit to `WORLDS_MODULE_AUDIT` after every change, by atomic rename.
//! Without the plan variable it installs nothing and every call runs the
//! real code. A plan that cannot be read fails every guarded call closed.
//!
//! Asynchronous outcomes: a Rust future is lazy, so an async call is recorded
//! when its future is first polled. A tick is one executor yield: the future
//! wakes itself and returns `Pending`, and the call completes on its t-th
//! re-poll (zero ticks complete within the first poll). Completion order
//! across concurrent futures is the executor's poll order. The guest has no
//! owned temporal runtime, so a deferred outcome fails as the reference
//! runtime does without one.

pub mod controls;
pub mod convert;
pub mod json;
mod sha256;

pub use convert::{FromFailure, FromJson, JsonKey, ToJson};

use controls::{Begun, CallId, Controls};
use json::{Bound, Value};
use std::cell::Cell;
use std::future::Future;
use std::panic::Location;
use std::pin::Pin;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::task::{Context, Poll};

/// One cut a patched function answers for: its candidate and the call sites
/// proven in its importer (the file as rustc names it, and line ranges).
pub struct Site {
    pub candidate: &'static str,
    pub file: &'static str,
    pub lines: &'static [(u32, u32)],
}

/// The mark an anchored call site of an async cut puts on the future it creates.
pub struct Mark { pub candidate: &'static str }

struct Active { candidate: String, control_id: String, coordinate: Value }

enum State {
    /// No plan: install nothing.
    Off,
    /// A plan that could not be read: every guarded call fails.
    Broken(String),
    On(Box<World>),
}

struct World {
    audit_path: Option<String>,
    plan_digest: Value,
    controls: Controls,
    active: Vec<Active>,
    installed: Vec<Value>,
    refused: Vec<Value>,
    escapes: Vec<(Value, u64)>,
}

static STATE: OnceLock<Mutex<State>> = OnceLock::new();
const INSTALL: &str = include_str!("../install.json");

/// Runs before `main` (the installer links the guest into the entry crate),
/// so the audit exists with its installations and refusals even when the
/// program never makes a guarded call.
#[cfg(any(target_os = "linux", target_os = "macos"))]
#[used]
#[cfg_attr(target_os = "linux", link_section = ".init_array")]
#[cfg_attr(target_os = "macos", link_section = "__DATA,__mod_init_func")]
static STARTUP: extern "C" fn() = startup;
#[cfg(any(target_os = "linux", target_os = "macos"))]
extern "C" fn startup() { let _ = std::panic::catch_unwind(|| drop(state())); }

fn state() -> MutexGuard<'static, State> {
    STATE.get_or_init(|| Mutex::new(load())).lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn load() -> State {
    let Some(plan_path) = std::env::var_os("WORLDS_MODULE_PLAN") else { return State::Off };
    let audit_path = std::env::var("WORLDS_MODULE_AUDIT").ok();
    let plan = match std::fs::read_to_string(&plan_path).map_err(|error| error.to_string()).and_then(|text| json::parse(&text)) {
        Ok(plan) if plan.field("kind").as_str() == Some("WorldsModuleGuestPlan") => plan,
        Ok(_) => return broken("the module guest plan is not a WorldsModuleGuestPlan".into()),
        Err(error) => return broken(format!("the module guest plan could not be read: {error}")),
    };
    let install = match json::parse(INSTALL) { Ok(install) => install, Err(error) => return broken(format!("the guest's install record is invalid: {error}")) };
    let controls_plan = plan.field("controls").clone();
    let mut world = World {
        audit_path, plan_digest: plan.field("planDigest").clone(), controls: Controls::new(controls_plan.clone(), false, None),
        active: Vec::new(), installed: Vec::new(), refused: Vec::new(), escapes: Vec::new(),
    };
    let built = install.field("installed").as_array().cloned().unwrap_or_default();
    let declined = install.field("refused").as_array().cloned().unwrap_or_default();
    for cut in plan.field("cuts").as_array().cloned().unwrap_or_default() {
        let candidate = cut.field("candidateId").to_js_string();
        let control_id = cut.field("controlId").to_js_string();
        let reason = if let Some(refusal) = declined.iter().find(|item| item.field("candidateId").as_str() == Some(&candidate)) {
            Some(refusal.field("reason").to_js_string())
        } else if let Some(record) = built.iter().find(|item| item.field("candidateId").as_str() == Some(&candidate)) {
            let port = controls_plan.field("ports").as_array().and_then(|ports| ports.iter().rev().find(|port| port.field("id").as_str() == Some(&control_id))).cloned().unwrap_or(Value::Undefined);
            let mismatch = record.field("modes").as_object().and_then(|modes| modes.iter().find_map(|(operation, mode)| {
                let declared = port.field("operations").field(operation).field("mode");
                (!matches!(declared, Value::Undefined) && declared.as_str() != mode.as_str())
                    .then(|| format!("operation {operation} is {} in the plan but {} in the program", declared.to_js_string(), mode.to_js_string()))
            }));
            if mismatch.is_none() {
                world.installed.push(json::object([("candidateId", Value::String(candidate.clone())), ("sites", record.field("sites").clone()), ("method", record.field("method").clone())]));
                world.active.push(Active { candidate: candidate.clone(), control_id, coordinate: cut.field("coordinate").clone() });
            }
            mismatch
        } else {
            Some("this build of the program did not install the cut".into())
        };
        if let Some(reason) = reason { world.refused.push(json::object([("candidateId", Value::String(candidate)), ("reason", Value::String(reason))])); }
    }
    world.write();
    State::On(Box::new(world))
}

fn broken(message: String) -> State {
    eprintln!("worlds module guest: {message}");
    State::Broken(message)
}

impl World {
    fn write(&self) {
        let Some(path) = &self.audit_path else { return };
        let escapes = self.escapes.iter().map(|(coordinate, attempts)| json::object([("coordinate", coordinate.clone()), ("attempts", Value::Number(*attempts as f64))])).collect();
        let audit = json::object([
            ("kind", Value::str("WorldsModuleGuestAudit")), ("version", Value::Number(1.0)), ("planDigest", self.plan_digest.clone()),
            ("guest", json::object([("language", Value::str("rust")), ("mechanism", Value::str("cargo-patch")), ("runtime", Value::str(concat!("worlds-module-guest-", env!("CARGO_PKG_VERSION"))))])),
            ("installed", Value::Array(self.installed.clone())), ("refused", Value::Array(self.refused.clone())), ("audit", self.controls.audit()), ("escapes", Value::Array(escapes)),
        ]);
        let temporary = format!("{path}.{}.tmp", std::process::id());
        if let Err(error) = std::fs::write(&temporary, json::to_text(&audit)).and_then(|()| std::fs::rename(&temporary, path)) {
            eprintln!("worlds module guest: the audit could not be written: {error}");
        }
    }
    fn escape(&mut self, coordinate: &Value) {
        match self.escapes.iter_mut().find(|(seen, _)| json::equal(seen, coordinate)) {
            Some((_, attempts)) => *attempts += 1,
            None => self.escapes.push((coordinate.clone(), 1)),
        }
        self.write();
    }
}

/// A guarded call the guest answers.
pub struct Call { control_id: String, operation: &'static str, failure: Option<String> }

fn file_matches(caller: &str, file: &str) -> bool { caller == file || caller.strip_suffix(file).is_some_and(|prefix| prefix.ends_with('/')) }

/// The guard of a synchronous patched function: the call to answer when its
/// caller is an anchored site of an installed cut, else `None` (run the real code).
pub fn enter(sites: &'static [Site], operation: &'static str, caller: &'static Location<'static>) -> Option<Call> {
    let mut state = state();
    let world = match &mut *state {
        State::Off => return None,
        State::Broken(message) => return Some(Call { control_id: String::new(), operation, failure: Some(message.clone()) }),
        State::On(world) => world,
    };
    let mut crossed = None;
    for site in sites {
        let Some(active) = world.active.iter().find(|active| active.candidate == site.candidate) else { continue };
        if !file_matches(caller.file(), site.file) { continue; }
        if site.lines.iter().any(|(start, end)| (*start..=*end).contains(&caller.line())) {
            return Some(Call { control_id: active.control_id.clone(), operation, failure: None });
        }
        crossed = Some(active.coordinate.clone());
    }
    if let Some(coordinate) = crossed { world.escape(&coordinate); }
    None
}

thread_local! { static MARK: Cell<Option<&'static Mark>> = const { Cell::new(None) }; }

/// The guard of a patched `async fn`, run on its future's first poll: the
/// call to answer when the future was created at an anchored site of an
/// installed cut, else `None`.
pub fn enter_async(sites: &'static [Site], operation: &'static str) -> Option<Call> {
    let mark = MARK.with(|cell| cell.take())?;
    if !sites.iter().any(|site| site.candidate == mark.candidate) { return None; }
    let mut state = state();
    let world = match &mut *state {
        State::Off => return None,
        State::Broken(message) => return Some(Call { control_id: String::new(), operation, failure: Some(message.clone()) }),
        State::On(world) => world,
    };
    let active = world.active.iter().find(|active| active.candidate == mark.candidate)?;
    Some(Call { control_id: active.control_id.clone(), operation, failure: None })
}

/// Marks the future an anchored call site of an async cut created.
pub fn sited<F: Future>(mark: &'static Mark, future: F) -> Sited<F> { Sited { mark: Some(mark), inner: Box::pin(future) } }

/// A marked future: its first poll carries the mark to the patched function's guard.
pub struct Sited<F: Future> { mark: Option<&'static Mark>, inner: Pin<Box<F>> }

impl<F: Future> Future for Sited<F> {
    type Output = F::Output;
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<F::Output> {
        let Some(mark) = self.mark.take() else { return self.inner.as_mut().poll(cx) };
        let previous = MARK.with(|cell| cell.replace(Some(mark)));
        let result = self.inner.as_mut().poll(cx);
        MARK.with(|cell| cell.set(previous));
        result
    }
}

/// One executor yield.
struct Yield(bool);
impl Future for Yield {
    type Output = ();
    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.0 { return Poll::Ready(()); }
        self.0 = true;
        cx.waker().wake_by_ref();
        Poll::Pending
    }
}

impl Call {
    fn begin(&self, args: Vec<Value>) -> Result<(CallId, u64), String> {
        if let Some(message) = &self.failure { return Err(message.clone()); }
        let mut state = state();
        let State::On(world) = &mut *state else { return Err("the module guest is not running".into()) };
        let bound = Bound { stage_id: Value::str("execute"), causes: Value::Array(Vec::new()) };
        let begun = world.controls.begin(&self.control_id, self.operation, args, bound);
        world.write();
        match begun {
            Err(failure) | Ok(Begun::Rejected(failure)) => Err(failure.message),
            Ok(Begun::Call(call)) => Ok((call, world.controls.call_state(call).ticks)),
        }
    }
    fn complete<T>(call: CallId, convert: impl FnOnce(Value) -> Result<T, String>) -> Result<T, String> {
        let mut state = state();
        let State::On(world) = &mut *state else { return Err("the module guest is not running".into()) };
        let result = world.controls.complete(call, convert).map_err(|failure| failure.message);
        world.write();
        result
    }
    /// Answers a synchronous call: the converted value, or the failure's exact message.
    pub fn sync<T>(self, args: Vec<Value>, convert: impl FnOnce(Value) -> Result<T, String>) -> Result<T, String> {
        let (call, _) = self.begin(args)?;
        Call::complete(call, convert)
    }
    /// Answers an asynchronous call after its ticks.
    pub async fn answer<T>(self, args: Vec<Value>, convert: impl FnOnce(Value) -> Result<T, String>) -> Result<T, String> {
        let (call, ticks) = self.begin(args)?;
        for _ in 0..ticks { Yield(false).await; }
        Call::complete(call, convert)
    }
}

/// Fails a call whose function has no error return: the configured message is the panic payload.
pub fn fail(message: String) -> ! { std::panic::panic_any(message) }
