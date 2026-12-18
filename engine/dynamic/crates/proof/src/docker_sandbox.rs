//! Docker sandbox — container-based isolation for test execution, E2E, and pentest.
//!
//! Provides stronger isolation than OS sandbox by running tests inside disposable
//! Docker containers with network isolation, memory limits, and filesystem restrictions.
//!
//! Falls back gracefully when Docker is not available.

use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;
use std::time::Duration;
use tracing::{info, warn};

mod duration_serde {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};
    use std::time::Duration;

    pub fn serialize<S>(d: &Duration, s: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        d.as_secs().serialize(s)
    }

    pub fn deserialize<'de, D>(d: D) -> Result<Duration, D::Error>
    where
        D: Deserializer<'de>,
    {
        let secs = u64::deserialize(d)?;
        Ok(Duration::from_secs(secs))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DockerConfig {
    pub image: String,
    pub memory_limit: String,
    pub cpu_limit: String,
    pub network: DockerNetwork,
    #[serde(with = "duration_serde")]
    pub timeout: Duration,
    pub mount_project: bool,
    pub extra_env: Vec<(String, String)>,
    pub extra_volumes: Vec<(String, String)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum DockerNetwork {
    None,
    Host,
    Bridge,
}

impl Default for DockerConfig {
    fn default() -> Self {
        Self {
            image: "wrkr/sandbox:latest".into(),
            memory_limit: "512m".into(),
            cpu_limit: "1".into(),
            network: DockerNetwork::None,
            timeout: Duration::from_secs(120),
            mount_project: true,
            extra_env: vec![],
            extra_volumes: vec![],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DockerResult {
    pub success: bool,
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub container_id: Option<String>,
    pub duration_ms: u64,
    pub oom_killed: bool,
}

/// Check if Docker is available and running.
pub fn is_available() -> bool {
    Command::new("docker")
        .args(["info", "--format", "{{.ServerVersion}}"])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Get Docker version.
pub fn version() -> Option<String> {
    let output = Command::new("docker")
        .args(["version", "--format", "{{.Server.Version}}"])
        .output()
        .ok()?;
    if output.status.success() {
        Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        None
    }
}

/// Pull a Docker image if not already present.
pub fn ensure_image(image: &str) -> Result<(), String> {
    let check = Command::new("docker")
        .args(["image", "inspect", image])
        .output()
        .map_err(|e| format!("docker: {}", e))?;

    if check.status.success() {
        return Ok(());
    }

    info!(image = %image, "pulling docker image");
    let pull = Command::new("docker")
        .args(["pull", image])
        .output()
        .map_err(|e| format!("docker pull: {}", e))?;

    if pull.status.success() {
        Ok(())
    } else {
        Err(format!("docker pull failed: {}", String::from_utf8_lossy(&pull.stderr)))
    }
}

/// Execute a command inside a Docker container with full isolation.
pub fn exec(
    config: &DockerConfig,
    project_root: &Path,
    command: &[&str],
) -> DockerResult {
    let start = std::time::Instant::now();

    let mut args = vec![
        "run".to_string(),
        "--rm".to_string(),
        format!("--memory={}", config.memory_limit),
        format!("--cpus={}", config.cpu_limit),
        "--pids-limit=512".to_string(),
        "--tmpfs=/tmp:rw,nosuid,size=512m".to_string(),
    ];

    match config.network {
        DockerNetwork::None => args.push("--network=none".to_string()),
        DockerNetwork::Host => args.push("--network=host".to_string()),
        DockerNetwork::Bridge => {}
    }

    if config.mount_project {
        args.push("-v".to_string());
        args.push(format!("{}:/workspace", project_root.display()));
        args.push("-w".to_string());
        args.push("/workspace".to_string());
    }

    for (key, val) in &config.extra_env {
        args.push("-e".to_string());
        args.push(format!("{}={}", key, val));
    }

    for (host, container) in &config.extra_volumes {
        args.push("-v".to_string());
        args.push(format!("{}:{}", host, container));
    }

    args.push(config.image.clone());
    args.extend(command.iter().map(|s| s.to_string()));

    let output = match Command::new("docker")
        .args(&args)
        .output()
    {
        Ok(o) => o,
        Err(e) => {
            return DockerResult {
                success: false,
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("docker exec failed: {}", e),
                container_id: None,
                duration_ms: start.elapsed().as_millis() as u64,
                oom_killed: false,
            };
        }
    };

    let duration_ms = start.elapsed().as_millis() as u64;
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();
    let exit_code = output.status.code().unwrap_or(-1);
    let oom_killed = exit_code == 137;

    if oom_killed {
        warn!(image = %config.image, "container OOM killed");
    }

    DockerResult {
        success: output.status.success(),
        exit_code,
        stdout,
        stderr,
        container_id: None,
        duration_ms,
        oom_killed,
    }
}

/// Execute a test suite inside a Docker container.
/// Installs dependencies first, then runs the test command.
pub fn exec_tests(
    project_root: &Path,
    language: &str,
    test_command: &[&str],
    network: DockerNetwork,
) -> DockerResult {
    exec_tests_with_options(project_root, language, test_command, network, true)
}

/// Execute tests with control over dependency installation.
pub fn exec_tests_with_options(
    project_root: &Path,
    language: &str,
    test_command: &[&str],
    network: DockerNetwork,
    install_deps: bool,
) -> DockerResult {
    let image = match language {
        "rust" => "rust:1.85-slim",
        "python" => "python:3.12-slim",
        "typescript" | "javascript" => "node:22-slim",
        "go" => "golang:1.23-alpine",
        "java" => "eclipse-temurin:21-jdk",
        _ => "ubuntu:24.04",
    };

    let install_cmd = if install_deps {
        dep_install_command(language, project_root)
    } else {
        None
    };

    let full_command = if let Some(install) = install_cmd {
        let test_str = test_command.join(" ");
        vec!["sh".to_string(), "-c".to_string(), format!("{} && {}", install, test_str)]
    } else {
        test_command.iter().map(|s| s.to_string()).collect()
    };

    let config = DockerConfig {
        image: image.into(),
        network,
        mount_project: true,
        timeout: Duration::from_secs(300),
        ..Default::default()
    };

    let cmd_refs: Vec<&str> = full_command.iter().map(|s| s.as_str()).collect();
    exec(&config, project_root, &cmd_refs)
}

/// Determine the dependency install command for a language + project.
fn dep_install_command(language: &str, project_root: &Path) -> Option<String> {
    match language {
        "typescript" | "javascript" => {
            if project_root.join("pnpm-lock.yaml").exists() {
                Some("pnpm install --frozen-lockfile".into())
            } else if project_root.join("yarn.lock").exists() {
                Some("yarn install --frozen-lockfile".into())
            } else if project_root.join("bun.lockb").exists() {
                Some("bun install --frozen-lockfile".into())
            } else if project_root.join("package.json").exists() {
                Some("npm ci".into())
            } else {
                None
            }
        }
        "python" => {
            if project_root.join("requirements.txt").exists() {
                Some("pip install -q -r requirements.txt".into())
            } else if project_root.join("pyproject.toml").exists() {
                Some("pip install -q -e .".into())
            } else {
                None
            }
        }
        "rust" => Some("cargo fetch".into()),
        "go" => Some("go mod download".into()),
        "java" => {
            if project_root.join("pom.xml").exists() {
                Some("mvn dependency:resolve -q".into())
            } else if project_root.join("build.gradle").exists() || project_root.join("build.gradle.kts").exists() {
                Some("gradle dependencies --quiet".into())
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Run E2E tests with a dev server in a Docker Compose-like setup.
/// Creates a network, starts the server, waits for it, runs tests, tears down.
pub fn exec_e2e(
    project_root: &Path,
    server_command: &str,
    test_command: &[&str],
    server_port: u16,
    _timeout: Duration,
) -> DockerResult {
    let start = std::time::Instant::now();
    let network_name = format!("wrkr-e2e-{}", std::process::id());

    // Create isolated network
    let _ = Command::new("docker")
        .args(["network", "create", &network_name])
        .output();

    // Install deps in a prep step, then start server container
    let install = dep_install_command("typescript", project_root)
        .unwrap_or_default();
    let full_server_cmd = if install.is_empty() {
        server_command.to_string()
    } else {
        format!("{} && {}", install, server_command)
    };

    let server_id = match Command::new("docker")
        .args([
            "run", "-d",
            "--rm",
            &format!("--network={}", network_name),
            "--name", "wrkr-e2e-server",
            "--memory=1g",
            "-v", &format!("{}:/workspace", project_root.display()),
            "-w", "/workspace",
            "node:22-slim",
            "sh", "-c", &full_server_cmd,
        ])
        .output()
    {
        Ok(o) if o.status.success() => {
            String::from_utf8_lossy(&o.stdout).trim().to_string()
        }
        Ok(o) => {
            cleanup_network(&network_name);
            return DockerResult {
                success: false,
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("server start failed: {}", String::from_utf8_lossy(&o.stderr)),
                container_id: None,
                duration_ms: start.elapsed().as_millis() as u64,
                oom_killed: false,
            };
        }
        Err(e) => {
            cleanup_network(&network_name);
            return DockerResult {
                success: false,
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("docker: {}", e),
                container_id: None,
                duration_ms: start.elapsed().as_millis() as u64,
                oom_killed: false,
            };
        }
    };

    // Wait for server
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    let mut server_ready = false;
    while std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_secs(1));
        let check = Command::new("docker")
            .args(["exec", "wrkr-e2e-server", "sh", "-c",
                   &format!("curl -sf http://localhost:{} > /dev/null 2>&1 || wget -q -O /dev/null http://localhost:{} 2>/dev/null", server_port, server_port)])
            .output();
        if check.map(|o| o.status.success()).unwrap_or(false) {
            server_ready = true;
            break;
        }
    }

    let result = if server_ready {
        // Run test container on same network
        let mut test_args = vec![
            "run".to_string(), "--rm".to_string(),
            format!("--network={}", network_name),
            "--memory=1g".to_string(),
            "-v".to_string(), format!("{}:/workspace", project_root.display()),
            "-w".to_string(), "/workspace".to_string(),
            "-e".to_string(), format!("BASE_URL=http://wrkr-e2e-server:{}", server_port),
            "mcr.microsoft.com/playwright:v1.49.0-noble".to_string(),
        ];
        test_args.extend(test_command.iter().map(|s| s.to_string()));

        match Command::new("docker").args(&test_args).output() {
            Ok(o) => DockerResult {
                success: o.status.success(),
                exit_code: o.status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(&o.stdout).to_string(),
                stderr: String::from_utf8_lossy(&o.stderr).to_string(),
                container_id: Some(server_id.clone()),
                duration_ms: start.elapsed().as_millis() as u64,
                oom_killed: o.status.code() == Some(137),
            },
            Err(e) => DockerResult {
                success: false,
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("test container failed: {}", e),
                container_id: Some(server_id.clone()),
                duration_ms: start.elapsed().as_millis() as u64,
                oom_killed: false,
            },
        }
    } else {
        DockerResult {
            success: false,
            exit_code: -1,
            stdout: String::new(),
            stderr: "server did not become ready within 30s".into(),
            container_id: Some(server_id.clone()),
            duration_ms: start.elapsed().as_millis() as u64,
            oom_killed: false,
        }
    };

    // Cleanup
    let _ = Command::new("docker").args(["stop", "wrkr-e2e-server"]).output();
    let _ = Command::new("docker").args(["rm", "-f", "wrkr-e2e-server"]).output();
    cleanup_network(&network_name);

    result
}

fn cleanup_network(name: &str) {
    let _ = Command::new("docker").args(["network", "rm", name]).output();
}

/// Build the wrkr sandbox image from a minimal Dockerfile.
pub fn build_sandbox_image() -> Result<(), String> {
    let dockerfile = r#"FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/sh wrkr
USER wrkr
WORKDIR /workspace
"#;

    let tmp = std::env::temp_dir().join("wrkr-sandbox-build");
    std::fs::create_dir_all(&tmp).map_err(|e| format!("mkdir: {}", e))?;
    std::fs::write(tmp.join("Dockerfile"), dockerfile).map_err(|e| format!("write: {}", e))?;

    let output = Command::new("docker")
        .args(["build", "-t", "wrkr/sandbox:latest", "."])
        .current_dir(&tmp)
        .output()
        .map_err(|e| format!("docker build: {}", e))?;

    let _ = std::fs::remove_dir_all(&tmp);

    if output.status.success() {
        info!("wrkr/sandbox:latest image built");
        Ok(())
    } else {
        Err(format!("docker build failed: {}", String::from_utf8_lossy(&output.stderr)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config() {
        let config = DockerConfig::default();
        assert_eq!(config.memory_limit, "512m");
        assert_eq!(config.network, DockerNetwork::None);
    }

    #[test]
    fn availability_check_does_not_panic() {
        let _ = is_available();
    }

    #[test]
    fn version_check_does_not_panic() {
        let _ = version();
    }
}
