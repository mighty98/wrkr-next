use crate::sandbox::{ExecResult, SandboxLevel};
use std::path::Path;
use std::sync::OnceLock;

/// WASM execution configuration.
#[derive(Debug, Clone)]
pub struct WasmConfig {
    /// Fuel budget — deterministic CPU limit. ~1M fuel ≈ simple function call.
    pub fuel: u64,
    /// Maximum memory in pages (1 page = 64KB). 256 pages = 16MB.
    pub max_memory_pages: u32,
}

impl Default for WasmConfig {
    fn default() -> Self {
        Self {
            fuel: 10_000_000,
            max_memory_pages: 256,
        }
    }
}

#[cfg(feature = "wasm")]
fn get_engine() -> &'static wasmtime::Engine {
    use wasmtime::*;
    static ENGINE: OnceLock<Engine> = OnceLock::new();
    ENGINE.get_or_init(|| {
        let mut config = Config::new();
        config.consume_fuel(true);
        config.wasm_memory64(false);
        Engine::new(&config).expect("failed to create wasmtime engine")
    })
}

#[cfg(feature = "wasm")]
pub fn exec_wasm(wasm_bytes: &[u8], config: &WasmConfig) -> ExecResult {
    use tracing::debug;
    use wasmtime::*;
    use wasmtime_wasi::p1::WasiP1Ctx;
    use wasmtime_wasi::p2::pipe::MemoryOutputPipe;
    use wasmtime_wasi::WasiCtxBuilder;

    let start = std::time::Instant::now();
    let engine = get_engine();

    let module = match Module::new(engine, wasm_bytes) {
        Ok(m) => m,
        Err(e) => {
            return ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("wasm module compilation failed: {}", e),
                elapsed_ms: start.elapsed().as_millis() as u64,
                timed_out: false,
                sandbox_level: SandboxLevel::Wasm,
            };
        }
    };

    let stdout_pipe = MemoryOutputPipe::new(64 * 1024);
    let stderr_pipe = MemoryOutputPipe::new(64 * 1024);

    let wasi_ctx = WasiCtxBuilder::new()
        .stdout(stdout_pipe.clone())
        .stderr(stderr_pipe.clone())
        .build_p1();

    let mut store = Store::new(engine, wasi_ctx);

    store.set_fuel(config.fuel).unwrap_or(());

    let mut linker = Linker::new(engine);
    if let Err(e) = wasmtime_wasi::p1::add_to_linker_sync(&mut linker, |ctx: &mut WasiP1Ctx| ctx)
    {
        return ExecResult {
            success: false,
            exit_code: None,
            stdout: String::new(),
            stderr: format!("wasi linking failed: {}", e),
            elapsed_ms: start.elapsed().as_millis() as u64,
            timed_out: false,
            sandbox_level: SandboxLevel::Wasm,
        };
    }

    let instance = match linker.instantiate(&mut store, &module) {
        Ok(i) => i,
        Err(e) => {
            return ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: format!("wasm instantiation failed: {}", e),
                elapsed_ms: start.elapsed().as_millis() as u64,
                timed_out: false,
                sandbox_level: SandboxLevel::Wasm,
            };
        }
    };

    let func = match instance.get_typed_func::<(), ()>(&mut store, "_start") {
        Ok(f) => f,
        Err(_) => {
            return ExecResult {
                success: false,
                exit_code: None,
                stdout: String::new(),
                stderr: "wasm module has no _start export".into(),
                elapsed_ms: start.elapsed().as_millis() as u64,
                timed_out: false,
                sandbox_level: SandboxLevel::Wasm,
            };
        }
    };

    let call_result = func.call(&mut store, ());
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let fuel_remaining = store.get_fuel().unwrap_or(0);
    let fuel_consumed = config.fuel.saturating_sub(fuel_remaining);

    let stdout_bytes: Vec<u8> = stdout_pipe.try_into_inner().unwrap_or_default().into();
    let stderr_bytes: Vec<u8> = stderr_pipe.try_into_inner().unwrap_or_default().into();
    let stdout = String::from_utf8_lossy(&stdout_bytes).to_string();
    let stderr_text = String::from_utf8_lossy(&stderr_bytes).to_string();

    match call_result {
        Ok(()) => {
            debug!(fuel_consumed, elapsed_ms, "wasm execution succeeded");
            ExecResult {
                success: true,
                exit_code: Some(0),
                stdout,
                stderr: stderr_text,
                elapsed_ms,
                timed_out: false,
                sandbox_level: SandboxLevel::Wasm,
            }
        }
        Err(e) => {
            let err_str = e.to_string();
            let out_of_fuel = err_str.contains("fuel") || err_str.contains("Fuel");
            if out_of_fuel {
                debug!(fuel = config.fuel, "wasm execution ran out of fuel");
                ExecResult {
                    success: false,
                    exit_code: None,
                    stdout,
                    stderr: format!("fuel exhausted after {} units", fuel_consumed),
                    elapsed_ms,
                    timed_out: true,
                    sandbox_level: SandboxLevel::Wasm,
                }
            } else {
                ExecResult {
                    success: false,
                    exit_code: Some(1),
                    stdout,
                    stderr: format!("{}\n{}", err_str, stderr_text),
                    elapsed_ms,
                    timed_out: false,
                    sandbox_level: SandboxLevel::Wasm,
                }
            }
        }
    }
}

#[cfg(not(feature = "wasm"))]
pub fn exec_wasm(_wasm_bytes: &[u8], _config: &WasmConfig) -> ExecResult {
    ExecResult {
        success: false,
        exit_code: None,
        stdout: String::new(),
        stderr: "wrkr built without wasm support — rebuild with --features full".into(),
        elapsed_ms: 0,
        timed_out: false,
        sandbox_level: SandboxLevel::Wasm,
    }
}

/// Ensure the wasm32-wasip1 target is installed for Rust.
pub fn ensure_wasm_target() -> bool {
    static CACHED: OnceLock<bool> = OnceLock::new();
    *CACHED.get_or_init(|| {
        let output = std::process::Command::new("rustup")
            .args(["target", "list", "--installed"])
            .output();
        match output {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout);
                if text.lines().any(|l| l.trim() == "wasm32-wasip1" || l.trim() == "wasm32-wasi") {
                    return true;
                }
                tracing::info!("installing wasm32-wasip1 target for WASM sandbox");
                let install = std::process::Command::new("rustup")
                    .args(["target", "add", "wasm32-wasip1"])
                    .output();
                match install {
                    Ok(out) => out.status.success(),
                    Err(_) => false,
                }
            }
            Err(_) => false,
        }
    })
}

/// Check if the wasm32-wasip1 target is installed for Rust.
pub fn has_wasm_target() -> bool {
    ensure_wasm_target()
}

/// Compile a Rust source file to a WASM binary.
pub fn compile_rust_to_wasm(
    harness_path: &Path,
    output_dir: &Path,
) -> Result<std::path::PathBuf, String> {
    let wasm_path = output_dir.join("wrkr_harness.wasm");

    let result = std::process::Command::new("rustc")
        .args([
            "--target",
            "wasm32-wasip1",
            "--edition",
            "2021",
            "-o",
            wasm_path.to_str().unwrap_or(""),
            harness_path.to_str().unwrap_or(""),
        ])
        .output()
        .map_err(|e| format!("rustc spawn failed: {}", e))?;

    if result.status.success() {
        Ok(wasm_path)
    } else {
        let stderr = String::from_utf8_lossy(&result.stderr);
        Err(format!("rustc wasm compilation failed: {}", stderr))
    }
}

/// Check if Go supports WASM compilation (GOARCH=wasm GOOS=wasip1).
pub fn has_go_wasm_support() -> bool {
    static CACHED: OnceLock<bool> = OnceLock::new();
    *CACHED.get_or_init(|| {
        let output = std::process::Command::new("go").args(["version"]).output();
        match output {
            Ok(out) => {
                let text = String::from_utf8_lossy(&out.stdout);
                if let Some(ver) = text.split("go1.").nth(1) {
                    let major: u32 = ver
                        .split('.')
                        .next()
                        .and_then(|v| v.parse().ok())
                        .unwrap_or(0);
                    major >= 21
                } else {
                    false
                }
            }
            Err(_) => false,
        }
    })
}

/// Compile a Go source file to a WASM binary.
pub fn compile_go_to_wasm(
    harness_path: &Path,
    output_dir: &Path,
) -> Result<std::path::PathBuf, String> {
    let wasm_path = output_dir.join("wrkr_harness.wasm");

    let result = std::process::Command::new("go")
        .args([
            "build",
            "-o",
            wasm_path.to_str().unwrap_or(""),
            harness_path.to_str().unwrap_or(""),
        ])
        .env("GOARCH", "wasm")
        .env("GOOS", "wasip1")
        .output()
        .map_err(|e| format!("go build spawn failed: {}", e))?;

    if result.status.success() {
        Ok(wasm_path)
    } else {
        let stderr = String::from_utf8_lossy(&result.stderr);
        Err(format!("go wasm compilation failed: {}", stderr))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_config_defaults() {
        let config = WasmConfig::default();
        assert_eq!(config.fuel, 10_000_000);
        assert_eq!(config.max_memory_pages, 256);
    }

    #[cfg(feature = "wasm")]
    #[test]
    fn engine_is_reusable() {
        let e1 = get_engine();
        let e2 = get_engine();
        assert!(std::ptr::eq(e1, e2));
    }

    #[test]
    fn exec_invalid_wasm_fails() {
        let result = exec_wasm(b"not valid wasm", &WasmConfig::default());
        assert!(!result.success);
    }
}
