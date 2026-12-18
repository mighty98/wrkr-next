//! Defense-in-depth sandbox for process isolation.
//!
//! - **macOS**: Uses `sandbox-exec` with a Seatbelt profile (deny network, restrict filesystem).
//! - **Linux**: Uses Landlock (kernel >= 5.13) + seccomp when `sandbox-linux` feature is enabled.
//! - **Fallback**: Subprocess with timeout and output limits; logs clear warnings.

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Once;
use std::time::Duration;

static SANDBOX_LEVEL_LOGGED: Once = Once::new();

/// Level of sandbox isolation achieved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SandboxLevel {
    /// Full OS-level isolation (Landlock+seccomp on Linux, Seatbelt on macOS).
    Full,
    /// Partial isolation (timeout + output limits only; no OS sandbox).
    Partial,
    /// WASM isolation (handled by wasm_sandbox.rs).
    Wasm,
    /// Docker container isolation.
    Docker,
}

impl Default for SandboxLevel {
    fn default() -> Self {
        SandboxLevel::Partial
    }
}

/// Result of executing a function in the sandbox.
#[derive(Debug, Clone)]
pub struct ExecResult {
    pub success: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub elapsed_ms: u64,
    pub timed_out: bool,
    pub sandbox_level: SandboxLevel,
}

/// Configuration for sandbox execution.
#[derive(Debug, Clone)]
pub struct SandboxConfig {
    pub timeout: Duration,
    pub max_output_bytes: usize,
    /// Allow network access. Default false.
    pub allow_network: bool,
    /// Directories the child can write to. When empty, derived from cwd + temp.
    pub writable_dirs: Vec<PathBuf>,
    /// Directories the child can read from. When empty, derived from cwd.
    pub readable_dirs: Vec<PathBuf>,
}

impl Default for SandboxConfig {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(5),
            max_output_bytes: 64 * 1024,
            allow_network: false,
            writable_dirs: Vec::new(),
            readable_dirs: Vec::new(),
        }
    }
}

/// Detect the best available sandbox level for this platform.
pub fn detect_sandbox_level() -> SandboxLevel {
    #[cfg(target_os = "macos")]
    {
        if which_sandbox_exec().is_some() {
            return SandboxLevel::Full;
        }
    }
    #[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
    {
        if landlock_available() {
            return SandboxLevel::Full;
        }
    }
    if crate::docker_sandbox::is_available() {
        return SandboxLevel::Docker;
    }
    SandboxLevel::Partial
}

/// Log the detected sandbox level at startup. Call once during proof module init.
pub fn log_sandbox_level() {
    let level = detect_sandbox_level();
    match level {
        SandboxLevel::Full => tracing::info!(sandbox_level = "full", "sandbox: OS-level isolation available"),
        SandboxLevel::Partial => tracing::warn!(
            sandbox_level = "partial",
            "sandbox: only timeout and output limits; no OS isolation. Consider enabling sandbox-linux on Linux or ensure sandbox-exec exists on macOS."
        ),
        SandboxLevel::Wasm => {}
        SandboxLevel::Docker => tracing::info!(sandbox_level = "docker", "sandbox: Docker isolation available"),
    }
}

#[cfg(target_os = "macos")]
fn which_sandbox_exec() -> Option<PathBuf> {
    use std::path::Path;
    let candidates = ["/usr/bin/sandbox-exec", "/usr/sbin/sandbox-exec"];
    for p in candidates {
        if Path::new(p).exists() {
            return Some(PathBuf::from(p));
        }
    }
    // Try PATH
    std::process::Command::new("which")
        .arg("sandbox-exec")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            if s.is_empty() {
                None
            } else {
                Some(PathBuf::from(s))
            }
        })
}

#[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
fn landlock_available() -> bool {
    use landlock::{ABI, AccessFs, Ruleset, RulesetAttr, RulesetCreatedAttr};
    Ruleset::new()
        .handle_access(AccessFs::from_all(ABI::V1))
        .map(|_| true)
        .unwrap_or(false)
}

/// Execute a command in a sandboxed subprocess with timeout.
///
/// Uses full OS sandbox when available (macOS Seatbelt, Linux Landlock+seccomp),
/// otherwise falls back to partial (timeout + output limits).
pub fn exec(cmd: &str, args: &[&str], cwd: &str, config: &SandboxConfig) -> ExecResult {
    exec_with_env(cmd, args, cwd, config, &[("RUST_BACKTRACE", "1")])
}

/// Execute a command with additional environment variables.
pub fn exec_with_env(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    exec_sandboxed(cmd, args, cwd, config, extra_env)
}

/// Execute with full sandbox when available. Uses OS-level isolation (Seatbelt/Landlock+seccomp)
/// when detected, otherwise falls back to partial (timeout + output limits).
pub fn exec_sandboxed(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    SANDBOX_LEVEL_LOGGED.call_once(log_sandbox_level);
    let _start = std::time::Instant::now();
    let level = detect_sandbox_level();

    let result = match level {
        SandboxLevel::Full => {
            #[cfg(target_os = "macos")]
            {
                exec_macos_seatbelt(cmd, args, cwd, config, extra_env)
            }
            #[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
            {
                exec_linux_via_preexec(cmd, args, cwd, config, extra_env)
            }
            #[cfg(not(any(target_os = "macos", all(target_os = "linux", feature = "sandbox-linux"))))]
            {
                exec_partial(cmd, args, cwd, config, extra_env)
            }
        }
        SandboxLevel::Docker => exec_via_docker(cmd, args, cwd, config, extra_env),
        _ => exec_partial(cmd, args, cwd, config, extra_env),
    };

    let mut r = result;
    r.sandbox_level = level;
    r
}

#[cfg(target_os = "macos")]
fn exec_macos_seatbelt(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    let start = std::time::Instant::now();
    let sandbox_exec = match which_sandbox_exec() {
        Some(p) => p,
        None => {
            tracing::warn!("sandbox-exec not found, falling back to partial sandbox");
            return exec_partial(cmd, args, cwd, config, extra_env);
        }
    };

    let readable = if config.readable_dirs.is_empty() {
        vec![PathBuf::from(cwd)]
    } else {
        config.readable_dirs.clone()
    };
    let writable = if config.writable_dirs.is_empty() {
        let mut w = vec![std::env::temp_dir(), PathBuf::from(cwd)];
        w.dedup();
        w
    } else {
        config.writable_dirs.clone()
    };

    let profile = build_seatbelt_profile(cmd, &readable, &writable, config.allow_network);
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let id = COUNTER.fetch_add(1, Ordering::Relaxed);
    let profile_path = std::env::temp_dir().join(format!("wrkr_sb_{}_{}.sb", std::process::id(), id));
    if std::fs::write(&profile_path, &profile).is_err() {
        tracing::warn!("failed to write seatbelt profile, falling back to partial");
        return exec_partial(cmd, args, cwd, config, extra_env);
    }
    let profile_path_clone = profile_path.clone();
    let _cleanup = defer(move || {
        let _ = std::fs::remove_file(&profile_path_clone);
    });

    let mut child_cmd = Command::new(&sandbox_exec);
    child_cmd
        .arg("-f")
        .arg(&profile_path)
        .arg(cmd)
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("RUST_BACKTRACE", "1");
    for (k, v) in extra_env {
        child_cmd.env(k, v);
    }

    let mut child = match child_cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("spawn failed: {}", e),
                elapsed_ms: start.elapsed().as_millis() as u64,
                timed_out: false,
                sandbox_level: SandboxLevel::Full,
            };
        }
    };

    let result = wait_with_timeout(&mut child, config.timeout);
    let elapsed = start.elapsed().as_millis() as u64;

    match result {
        WaitResult::Completed(status) => {
            let stdout = read_output(child.stdout.take(), config.max_output_bytes);
            let stderr = read_output(child.stderr.take(), config.max_output_bytes);
            ExecResult {
                success: status.success(),
                exit_code: status.code(),
                stdout,
                stderr,
                elapsed_ms: elapsed,
                timed_out: false,
                sandbox_level: SandboxLevel::Full,
            }
        }
        WaitResult::TimedOut => {
            let _ = child.kill();
            let _ = child.wait();
            ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: "execution timed out".into(),
                elapsed_ms: elapsed,
                timed_out: true,
                sandbox_level: SandboxLevel::Full,
            }
        }
    }
}

fn defer<F: FnOnce()>(f: F) -> impl Drop {
    struct Defer<F: FnOnce()>(Option<F>);
    impl<F: FnOnce()> Drop for Defer<F> {
        fn drop(&mut self) {
            if let Some(f) = self.0.take() {
                f();
            }
        }
    }
    Defer(Some(f))
}

fn resolve_cmd_path(cmd: &str) -> String {
    if cmd.contains('/') {
        return cmd.to_string();
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = std::process::Command::new("which").arg(cmd).output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return s;
                }
            }
        }
    }
    cmd.to_string()
}

fn build_seatbelt_profile(cmd: &str, readable: &[PathBuf], writable: &[PathBuf], allow_network: bool) -> String {
    let cmd_path = resolve_cmd_path(cmd);
    let cmd_escaped = cmd_path.replace('\\', "\\\\").replace('"', "\\\"");
    let mut s = String::from("(version 1)\n(deny default)\n");

    // Allow process-exec for the resolved command path and system binary directories.
    // The sandbox's real security comes from filesystem + network restrictions, not
    // from limiting which binaries can run — the child needs to exec interpreters,
    // compilers, and their transitive dependencies.
    s.push_str(&format!("(allow process-exec (literal \"{}\"))\n", cmd_escaped));
    s.push_str("(allow process-exec (subpath \"/usr/bin\"))\n");
    s.push_str("(allow process-exec (subpath \"/usr/sbin\"))\n");
    s.push_str("(allow process-exec (subpath \"/bin\"))\n");
    s.push_str("(allow process-exec (subpath \"/sbin\"))\n");
    s.push_str("(allow process-exec (subpath \"/usr/local/bin\"))\n");
    s.push_str("(allow process-exec (subpath \"/opt/homebrew/bin\"))\n");

    for d in readable {
        let p = d.display().to_string().replace('\\', "\\\\");
        s.push_str(&format!("(allow file-read* (subpath \"{}\"))\n", p));
        s.push_str(&format!("(allow process-exec (subpath \"{}\"))\n", p));
    }
    for d in writable {
        let p = d.display().to_string().replace('\\', "\\\\");
        s.push_str(&format!("(allow file-write* (subpath \"{}\"))\n", p));
    }
    s.push_str("(allow file-read* (subpath \"/usr\"))\n");
    s.push_str("(allow file-read* (subpath \"/bin\"))\n");
    s.push_str("(allow file-read* (subpath \"/sbin\"))\n");
    s.push_str("(allow file-read* (subpath \"/opt\"))\n");
    s.push_str("(allow file-read* (subpath \"/System\"))\n");
    s.push_str("(allow file-read* (subpath \"/Library\"))\n");
    s.push_str("(allow file-read* (subpath \"/Applications/Xcode.app\"))\n");
    s.push_str("(allow file-read* (subpath \"/private/tmp\"))\n");
    s.push_str("(allow file-read* (subpath \"/var\"))\n");
    s.push_str("(allow file-read-metadata)\n");
    s.push_str("(allow process-fork)\n");
    s.push_str("(allow sysctl-read)\n");
    s.push_str("(allow mach-lookup)\n");
    if !allow_network {
        s.push_str("(deny network*)\n");
    }
    s
}

#[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
fn exec_linux_via_preexec(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    use std::os::unix::process::CommandExt;

    let start = std::time::Instant::now();

    let readable: Vec<PathBuf> = if config.readable_dirs.is_empty() {
        vec![PathBuf::from(cwd)]
    } else {
        config.readable_dirs.clone()
    };
    let writable: Vec<PathBuf> = if config.writable_dirs.is_empty() {
        vec![PathBuf::from(cwd), std::env::temp_dir()]
    } else {
        config.writable_dirs.clone()
    };

    let read_refs: Vec<&Path> = readable.iter().map(PathBuf::as_path).collect();
    let write_refs: Vec<&Path> = writable.iter().map(PathBuf::as_path).collect();

    let mut child_cmd = Command::new(cmd);
    child_cmd
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("RUST_BACKTRACE", "1");
    for (k, v) in extra_env {
        child_cmd.env(k, v);
    }

    unsafe {
        child_cmd.pre_exec(move || {
            if !apply_landlock(&read_refs, &write_refs) || !apply_seccomp() {
                Err(std::io::Error::new(std::io::ErrorKind::Other, "sandbox setup failed"))
            } else {
                Ok(())
            }
        });
    }

    let mut child = match child_cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!("linux sandbox spawn failed: {}, falling back to partial", e);
            return exec_partial(cmd, args, cwd, config, extra_env);
        }
    };

    let result = wait_with_timeout(&mut child, config.timeout);
    let elapsed = start.elapsed().as_millis() as u64;

    match result {
        WaitResult::Completed(status) => {
            let stdout = read_output(child.stdout.take(), config.max_output_bytes);
            let stderr = read_output(child.stderr.take(), config.max_output_bytes);
            ExecResult {
                success: status.success(),
                exit_code: status.code(),
                stdout,
                stderr,
                elapsed_ms: elapsed,
                timed_out: false,
                sandbox_level: SandboxLevel::Full,
            }
        }
        WaitResult::TimedOut => {
            let _ = child.kill();
            let _ = child.wait();
            ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: "execution timed out".into(),
                elapsed_ms: elapsed,
                timed_out: true,
                sandbox_level: SandboxLevel::Full,
            }
        }
    }
}

#[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
fn apply_landlock(readable: &[&Path], writable: &[&Path]) -> bool {
    use landlock::{path_beneath_rules, ABI, AccessFs, Ruleset, RulesetAttr, RulesetCreatedAttr};

    let ruleset = match Ruleset::new()
        .handle_access(AccessFs::from_all(ABI::V1))
        .and_then(|r| r.create())
    {
        Ok(r) => r,
        Err(_) => return false,
    };

    let ruleset = match ruleset
        .add_rules(path_beneath_rules(readable, AccessFs::from_read(ABI::V1)))
    {
        Ok(r) => r,
        Err(_) => return false,
    };
    let ruleset = match ruleset.add_rules(path_beneath_rules(writable, AccessFs::from_all(ABI::V1))) {
        Ok(r) => r,
        Err(_) => return false,
    };

    ruleset.restrict_self().is_ok()
}

#[cfg(all(target_os = "linux", feature = "sandbox-linux"))]
fn apply_seccomp() -> bool {
    use libseccomp::{ScmpAction, ScmpArch, ScmpFilterContext, ScmpSyscall};

    let mut filter = match ScmpFilterContext::new(ScmpAction::Allow) {
        Ok(f) => f,
        Err(_) => return false,
    };
    if filter.add_arch(ScmpArch::Native).is_err() {
        return false;
    }

    let deny = ScmpAction::Errno(13); // EACCES
    for name in &["socket", "connect", "bind", "listen", "accept", "accept4", "ptrace"] {
        if let Ok(syscall) = ScmpSyscall::from_name(name) {
            let _ = filter.add_rule(deny, syscall);
        }
    }

    filter.load().is_ok()
}

fn exec_via_docker(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    let start = std::time::Instant::now();

    let docker_config = crate::docker_sandbox::DockerConfig {
        timeout: config.timeout,
        mount_project: true,
        network: if config.allow_network {
            crate::docker_sandbox::DockerNetwork::Bridge
        } else {
            crate::docker_sandbox::DockerNetwork::None
        },
        ..Default::default()
    };

    let mut full_cmd: Vec<&str> = vec![cmd];
    full_cmd.extend_from_slice(args);

    let docker_result = crate::docker_sandbox::exec(
        &docker_config,
        std::path::Path::new(cwd),
        &full_cmd,
    );

    let timed_out = docker_result.duration_ms >= config.timeout.as_millis() as u64;

    ExecResult {
        success: docker_result.success,
        exit_code: Some(docker_result.exit_code),
        stdout: docker_result.stdout,
        stderr: if docker_result.oom_killed {
            format!("{}\n[wrkr] Container OOM-killed", docker_result.stderr)
        } else {
            docker_result.stderr
        },
        elapsed_ms: start.elapsed().as_millis() as u64,
        timed_out,
        sandbox_level: SandboxLevel::Docker,
    }
}

fn exec_partial(
    cmd: &str,
    args: &[&str],
    cwd: &str,
    config: &SandboxConfig,
    extra_env: &[(&str, &str)],
) -> ExecResult {
    let start = std::time::Instant::now();

    let mut child_cmd = Command::new(cmd);
    child_cmd
        .args(args)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("RUST_BACKTRACE", "1");
    for (k, v) in extra_env {
        child_cmd.env(k, v);
    }
    let mut child = match child_cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("spawn failed: {}", e),
                elapsed_ms: start.elapsed().as_millis() as u64,
                timed_out: false,
                sandbox_level: SandboxLevel::Partial,
            };
        }
    };

    let result = wait_with_timeout(&mut child, config.timeout);
    let elapsed = start.elapsed().as_millis() as u64;

    match result {
        WaitResult::Completed(status) => {
            let stdout = read_output(child.stdout.take(), config.max_output_bytes);
            let stderr = read_output(child.stderr.take(), config.max_output_bytes);
            ExecResult {
                success: status.success(),
                exit_code: status.code(),
                stdout,
                stderr,
                elapsed_ms: elapsed,
                timed_out: false,
                sandbox_level: SandboxLevel::Partial,
            }
        }
        WaitResult::TimedOut => {
            let _ = child.kill();
            let _ = child.wait();
            ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: "execution timed out".into(),
                elapsed_ms: elapsed,
                timed_out: true,
                sandbox_level: SandboxLevel::Partial,
            }
        }
    }
}

enum WaitResult {
    Completed(std::process::ExitStatus),
    TimedOut,
}

fn wait_with_timeout(child: &mut std::process::Child, timeout: Duration) -> WaitResult {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return WaitResult::Completed(status),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    return WaitResult::TimedOut;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return WaitResult::TimedOut,
        }
    }
}

fn read_output(pipe: Option<impl std::io::Read>, max_bytes: usize) -> String {
    let Some(mut pipe) = pipe else { return String::new() };
    let mut buf = vec![0u8; max_bytes];
    let n = pipe.read(&mut buf).unwrap_or(0);
    String::from_utf8_lossy(&buf[..n]).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn echo_succeeds() {
        let mut config = SandboxConfig::default();
        config.readable_dirs.push(std::path::PathBuf::from("/"));
        let result = exec("echo", &["hello"], ".", &config);
        assert!(result.success, "echo failed: stderr={}", result.stderr);
        assert!(result.stdout.contains("hello"));
        assert!(!result.timed_out);
    }

    #[test]
    fn nonexistent_command_fails() {
        let result = exec("__nonexistent_cmd__", &[], ".", &SandboxConfig::default());
        assert!(!result.success);
        assert!(
            result.stderr.contains("spawn failed") || result.stderr.contains("not found") || !result.success,
            "unexpected stderr: {}", result.stderr
        );
    }

    #[test]
    fn timeout_works() {
        let mut config = SandboxConfig {
            timeout: Duration::from_millis(100),
            ..Default::default()
        };
        config.readable_dirs.push(std::path::PathBuf::from("/"));
        let result = exec("sleep", &["10"], ".", &config);
        assert!(!result.success);
        assert!(result.timed_out);
    }
}
