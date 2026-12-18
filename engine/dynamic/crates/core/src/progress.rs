//! Real-time progress reporting for long-running wrkr operations.
//!
//! The engine emits `ProgressEvent`s through a `ProgressSink`. CLI renders them
//! as terminal progress bars; the proxy streams them as SSE to the UI.
//!
//! The `StallWatchdog` monitors forward progress and gracefully exits when the
//! engine is genuinely stuck (no `inc()` calls for a configurable duration),
//! replacing dumb wall-clock timeouts.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// A progress event emitted by the engine.
#[derive(Debug, Clone)]
pub struct ProgressEvent {
    pub phase: &'static str,
    pub current: u64,
    pub total: u64,
    pub message: String,
}

impl ProgressEvent {
    pub fn percent(&self) -> f64 {
        if self.total == 0 { 0.0 } else { self.current as f64 / self.total as f64 * 100.0 }
    }
}

/// Trait for receiving progress updates. Implement this for CLI, proxy, tests, etc.
pub trait ProgressSink: Send + Sync {
    fn emit(&self, event: ProgressEvent);
    fn finish(&self, phase: &'static str, message: String);
}

/// A no-op sink for when callers don't care about progress.
pub struct NullSink;
impl ProgressSink for NullSink {
    fn emit(&self, _event: ProgressEvent) {}
    fn finish(&self, _phase: &'static str, _message: String) {}
}

/// Log-based sink that writes simple lines to stderr (for non-TTY / CI environments).
/// Only emits on start and finish to avoid log spam.
pub struct LogSink;
impl ProgressSink for LogSink {
    fn emit(&self, event: ProgressEvent) {
        if event.current == 0 {
            tracing::info!(phase = event.phase, total = event.total, "{}", event.message);
        }
    }
    fn finish(&self, phase: &'static str, message: String) {
        tracing::info!(phase = phase, "{}", message);
    }
}

// ─── Shared heartbeat for stall detection ──────────────────────────────────

/// Shared atomic timestamp updated on every `inc()` call. The `StallWatchdog`
/// polls this to detect when the engine stops making forward progress.
#[derive(Clone)]
pub struct Heartbeat {
    last_progress_epoch_ms: Arc<AtomicU64>,
    current_phase: Arc<std::sync::Mutex<&'static str>>,
    current_count: Arc<AtomicU64>,
    current_total: Arc<AtomicU64>,
    started: Instant,
}

impl Heartbeat {
    pub fn new() -> Self {
        let now_ms = epoch_ms();
        Self {
            last_progress_epoch_ms: Arc::new(AtomicU64::new(now_ms)),
            current_phase: Arc::new(std::sync::Mutex::new("init")),
            current_count: Arc::new(AtomicU64::new(0)),
            current_total: Arc::new(AtomicU64::new(0)),
            started: Instant::now(),
        }
    }

    /// Record forward progress. Called from `ProgressTracker::inc_by` and
    /// any manual heartbeat sites (e.g. inside `link_refs`).
    #[inline]
    pub fn tick(&self) {
        self.last_progress_epoch_ms.store(epoch_ms(), Ordering::Relaxed);
    }

    /// Update the phase label visible in stall diagnostics.
    pub fn set_phase(&self, phase: &'static str, current: u64, total: u64) {
        if let Ok(mut p) = self.current_phase.lock() {
            *p = phase;
        }
        self.current_count.store(current, Ordering::Relaxed);
        self.current_total.store(total, Ordering::Relaxed);
        self.tick();
    }

    /// Update current/total counters for diagnostics (called from tracker).
    pub fn set_counts(&self, current: u64, total: u64) {
        self.current_count.store(current, Ordering::Relaxed);
        self.current_total.store(total, Ordering::Relaxed);
    }

    fn ms_since_last_progress(&self) -> u64 {
        epoch_ms().saturating_sub(self.last_progress_epoch_ms.load(Ordering::Relaxed))
    }
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ─── Stall Watchdog ─────────────────────────────────────────────────────────

/// Background thread that monitors a `Heartbeat` and exits the process with
/// code 2 if no forward progress is made for `stall_timeout` seconds.
pub struct StallWatchdog {
    cancel: Arc<AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

/// Exit code used when the watchdog detects a stall. Distinct from 0 (success)
/// and 1 (error) so callers can distinguish "stuck" from "failed".
pub const EXIT_CODE_STALLED: i32 = 2;

impl StallWatchdog {
    /// Spawn the watchdog. Pass `stall_timeout = 0` to disable (returns a no-op).
    pub fn spawn(heartbeat: Heartbeat, stall_timeout: Duration) -> Self {
        let cancel = Arc::new(AtomicBool::new(false));

        if stall_timeout.is_zero() {
            return Self { cancel, handle: None };
        }

        let cancel_clone = cancel.clone();
        let poll_interval = Duration::from_secs(5);
        let stall_ms = stall_timeout.as_millis() as u64;

        let handle = std::thread::Builder::new()
            .name("wrkr-watchdog".into())
            .spawn(move || {
                loop {
                    std::thread::sleep(poll_interval);

                    if cancel_clone.load(Ordering::Relaxed) {
                        return;
                    }

                    let silent_ms = heartbeat.ms_since_last_progress();
                    if silent_ms >= stall_ms {
                        let phase = heartbeat.current_phase.lock()
                            .map(|p| *p)
                            .unwrap_or("unknown");
                        let current = heartbeat.current_count.load(Ordering::Relaxed);
                        let total = heartbeat.current_total.load(Ordering::Relaxed);
                        let elapsed_secs = heartbeat.started.elapsed().as_secs();
                        let pct = if total > 0 {
                            format!("{:.1}%", current as f64 / total as f64 * 100.0)
                        } else {
                            "-".to_string()
                        };

                        eprintln!("\nwrkr: STALL DETECTED in phase \"{}\"", phase);
                        eprintln!("  elapsed:    {}s", elapsed_secs);
                        eprintln!("  progress:   {}/{} ({})", current, total, pct);
                        eprintln!("  no progress for {}s (threshold: {}s)",
                            silent_ms / 1000, stall_ms / 1000);
                        eprintln!("  action:     exiting with code {}", EXIT_CODE_STALLED);

                        std::process::exit(EXIT_CODE_STALLED);
                    }
                }
            })
            .expect("failed to spawn watchdog thread");

        Self { cancel, handle: Some(handle) }
    }

    /// Stop the watchdog. Call this when the operation completes normally.
    pub fn cancel(mut self) {
        self.shutdown();
    }

    fn shutdown(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

impl Drop for StallWatchdog {
    fn drop(&mut self) {
        self.shutdown();
    }
}

// ─── Progress Tracker ──────────────────────────────────────────────────────

/// Thread-safe progress tracker that can be shared across rayon threads.
/// Call `inc()` from any thread; the sink gets debounced updates.
pub struct ProgressTracker {
    phase: &'static str,
    current: AtomicU64,
    total: AtomicU64,
    sink: Arc<dyn ProgressSink>,
    started: Instant,
    last_emit: AtomicU64,
    finished: AtomicBool,
    heartbeat: Option<Heartbeat>,
}

impl ProgressTracker {
    pub fn new(phase: &'static str, total: u64, sink: Arc<dyn ProgressSink>) -> Arc<Self> {
        Self::with_heartbeat(phase, total, sink, None)
    }

    /// Create a tracker that also ticks a shared `Heartbeat` on every `inc()`.
    pub fn with_heartbeat(
        phase: &'static str,
        total: u64,
        sink: Arc<dyn ProgressSink>,
        heartbeat: Option<Heartbeat>,
    ) -> Arc<Self> {
        if let Some(ref hb) = heartbeat {
            hb.set_phase(phase, 0, total);
        }
        let tracker = Arc::new(Self {
            phase,
            current: AtomicU64::new(0),
            total: AtomicU64::new(total),
            sink,
            started: Instant::now(),
            last_emit: AtomicU64::new(0),
            finished: AtomicBool::new(false),
            heartbeat,
        });
        tracker.sink.emit(ProgressEvent {
            phase,
            current: 0,
            total,
            message: String::new(),
        });
        tracker
    }

    pub fn set_total(&self, total: u64) {
        self.total.store(total, Ordering::Relaxed);
    }

    /// Increment by 1 and maybe emit a progress event (debounced to ~50ms).
    pub fn inc(&self) {
        self.inc_by(1, String::new());
    }

    pub fn inc_with(&self, msg: String) {
        self.inc_by(1, msg);
    }

    pub fn inc_by(&self, n: u64, msg: String) {
        let current = self.current.fetch_add(n, Ordering::Relaxed) + n;
        let total = self.total.load(Ordering::Relaxed);

        if let Some(ref hb) = self.heartbeat {
            hb.tick();
            hb.set_counts(current, total);
        }

        // Debounce: emit at most every 50ms, or on first/last item
        let elapsed_ms = self.started.elapsed().as_millis() as u64;
        let last = self.last_emit.load(Ordering::Relaxed);
        let should_emit = current >= total
            || current == 1
            || elapsed_ms.saturating_sub(last) >= 50
            || (total > 0 && current % (total / 20).max(1) == 0);

        if should_emit {
            self.last_emit.store(elapsed_ms, Ordering::Relaxed);
            self.sink.emit(ProgressEvent {
                phase: self.phase,
                current,
                total,
                message: msg,
            });
        }
    }

    pub fn finish(&self) {
        if self.finished.swap(true, Ordering::Relaxed) {
            return;
        }
        let current = self.current.load(Ordering::Relaxed);
        let elapsed = self.started.elapsed();
        let rate = if elapsed.as_secs_f64() > 0.0 {
            current as f64 / elapsed.as_secs_f64()
        } else {
            0.0
        };
        if let Some(ref hb) = self.heartbeat {
            hb.tick();
        }
        self.sink.finish(self.phase, format!(
            "{} items in {:.1}s ({:.0}/s)",
            current, elapsed.as_secs_f64(), rate
        ));
    }
}

impl Drop for ProgressTracker {
    fn drop(&mut self) {
        let _ = self.finished.swap(true, Ordering::Relaxed);
    }
}

/// Terminal progress sink — renders a live progress bar on stderr.
pub struct TerminalSink {
    last_line_len: std::sync::Mutex<usize>,
}

impl TerminalSink {
    pub fn new() -> Self {
        Self {
            last_line_len: std::sync::Mutex::new(0),
        }
    }

    fn format_eta(elapsed_secs: f64, current: u64, total: u64) -> String {
        if current == 0 || total == 0 {
            return String::new();
        }
        let rate = current as f64 / elapsed_secs;
        let remaining = (total - current) as f64 / rate;
        if remaining < 60.0 {
            format!(" ETA {:.0}s", remaining)
        } else {
            format!(" ETA {:.0}m{:.0}s", remaining / 60.0, remaining % 60.0)
        }
    }
}

impl ProgressSink for TerminalSink {
    fn emit(&self, event: ProgressEvent) {
        use std::io::Write;
        let pct = event.percent();
        let filled = (pct / 5.0) as usize;
        let bar: String = "█".repeat(filled) + &"░".repeat(20 - filled.min(20));

        let elapsed = std::time::Instant::now(); // approximate
        let _ = elapsed; // We don't have access to the tracker's start time here

        let line = if event.message.is_empty() {
            format!(
                "\r  {} [{bar}] {:.0}% ({}/{})",
                event.phase, pct, event.current, event.total
            )
        } else {
            format!(
                "\r  {} [{bar}] {:.0}% ({}/{}) {}",
                event.phase, pct, event.current, event.total, event.message
            )
        };

        let mut last_len = self.last_line_len.lock().unwrap();
        let padding = if line.len() < *last_len {
            " ".repeat(*last_len - line.len())
        } else {
            String::new()
        };
        *last_len = line.len();

        let stderr = std::io::stderr();
        let mut handle = stderr.lock();
        let _ = write!(handle, "{}{}", line, padding);
        let _ = handle.flush();
    }

    fn finish(&self, phase: &'static str, message: String) {
        use std::io::Write;
        let mut last_len = self.last_line_len.lock().unwrap();
        let line = format!("\r  {} ✓ {}", phase, message);
        let padding = if line.len() < *last_len {
            " ".repeat(*last_len - line.len())
        } else {
            String::new()
        };
        *last_len = 0;

        let stderr = std::io::stderr();
        let mut handle = stderr.lock();
        let _ = writeln!(handle, "{}{}", line, padding);
        let _ = handle.flush();
    }
}
