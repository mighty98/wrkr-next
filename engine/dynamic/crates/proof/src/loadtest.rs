//! Load / performance testing — HTTP load generation, latency measurement, throughput tracking.
//!
//! Generates concurrent HTTP requests against discovered API routes, measures
//! response times, detects performance regressions against stored baselines.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, Instant};
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadTestConfig {
    pub base_url: String,
    pub concurrency: u32,
    pub duration_secs: u64,
    pub requests_per_second: Option<u32>,
    pub endpoints: Vec<LoadTestEndpoint>,
    pub headers: HashMap<String, String>,
    /// Max allowed p95 latency in ms. Exceeding = fail.
    pub max_p95_ms: Option<u64>,
    /// Max allowed error rate (0.0 - 1.0). Default: 0.01
    pub max_error_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadTestEndpoint {
    pub method: String,
    pub path: String,
    pub body: Option<String>,
    pub weight: u32,
}

impl Default for LoadTestConfig {
    fn default() -> Self {
        Self {
            base_url: "http://localhost:3000".into(),
            concurrency: 10,
            duration_secs: 30,
            requests_per_second: None,
            endpoints: Vec::new(),
            headers: HashMap::new(),
            max_p95_ms: Some(500),
            max_error_rate: 0.01,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoadTestResult {
    pub total_requests: u64,
    pub successful: u64,
    pub failed: u64,
    pub error_rate: f64,
    pub duration_ms: u64,
    pub requests_per_second: f64,
    pub latency: LatencyStats,
    pub per_endpoint: Vec<EndpointResult>,
    pub status_codes: HashMap<u16, u64>,
    pub passed: bool,
    pub failure_reasons: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LatencyStats {
    pub min_ms: f64,
    pub max_ms: f64,
    pub mean_ms: f64,
    pub median_ms: f64,
    pub p90_ms: f64,
    pub p95_ms: f64,
    pub p99_ms: f64,
    pub stddev_ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointResult {
    pub method: String,
    pub path: String,
    pub requests: u64,
    pub successful: u64,
    pub latency: LatencyStats,
}

/// Run a load test against the configured endpoints.
pub async fn run_load_test(config: &LoadTestConfig) -> LoadTestResult {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(config.concurrency as usize)
        .build()
        .unwrap_or_default();

    let endpoints = if config.endpoints.is_empty() {
        vec![LoadTestEndpoint {
            method: "GET".into(),
            path: "/".into(),
            body: None,
            weight: 1,
        }]
    } else {
        config.endpoints.clone()
    };

    let start = Instant::now();
    let duration = Duration::from_secs(config.duration_secs);
    let mut all_latencies: Vec<f64> = Vec::new();
    let mut per_endpoint_latencies: HashMap<String, Vec<f64>> = HashMap::new();
    let mut status_counts: HashMap<u16, u64> = HashMap::new();
    let mut total: u64 = 0;
    let mut successful: u64 = 0;
    let mut failed: u64 = 0;

    let weighted: Vec<&LoadTestEndpoint> = endpoints.iter()
        .flat_map(|e| std::iter::repeat(e).take(e.weight.max(1) as usize))
        .collect();

    let rate_delay = config.requests_per_second.map(|rps| {
        Duration::from_micros(1_000_000 / rps.max(1) as u64)
    });

    info!(
        concurrency = config.concurrency,
        duration = config.duration_secs,
        endpoints = endpoints.len(),
        "starting load test"
    );

    while start.elapsed() < duration {
        let mut handles = Vec::new();

        for i in 0..config.concurrency {
            let ep = weighted[total as usize % weighted.len()].clone();
            let url = format!("{}{}", config.base_url, ep.path);
            let client = client.clone();
            let headers = config.headers.clone();

            handles.push(tokio::spawn(async move {
                let req_start = Instant::now();
                let mut builder = match ep.method.to_uppercase().as_str() {
                    "POST" => client.post(&url),
                    "PUT" => client.put(&url),
                    "DELETE" => client.delete(&url),
                    "PATCH" => client.patch(&url),
                    _ => client.get(&url),
                };
                for (k, v) in &headers {
                    builder = builder.header(k, v);
                }
                if let Some(body) = &ep.body {
                    builder = builder.header("Content-Type", "application/json").body(body.clone());
                }
                let result = builder.send().await;
                let elapsed = req_start.elapsed();
                let ms = elapsed.as_secs_f64() * 1000.0;
                let status = match &result {
                    Ok(r) => r.status().as_u16(),
                    Err(_) => 0,
                };
                let ok = result.is_ok() && status >= 200 && status < 500;
                (ms, status, ok, ep.path.clone())
            }));
            total += 1;

            if let Some(delay) = rate_delay {
                tokio::time::sleep(delay).await;
            }
        }

        for handle in handles {
            if let Ok((ms, status, ok, path)) = handle.await {
                all_latencies.push(ms);
                per_endpoint_latencies.entry(path).or_default().push(ms);
                if status > 0 {
                    *status_counts.entry(status).or_default() += 1;
                }
                if ok { successful += 1; } else { failed += 1; }
            }
        }
    }

    let elapsed_ms = start.elapsed().as_millis() as u64;
    let error_rate = if total > 0 { failed as f64 / total as f64 } else { 0.0 };
    let rps = if elapsed_ms > 0 { total as f64 / (elapsed_ms as f64 / 1000.0) } else { 0.0 };
    let latency = compute_stats(&mut all_latencies);

    let per_endpoint: Vec<EndpointResult> = endpoints.iter().map(|ep| {
        let mut lats = per_endpoint_latencies.get(&ep.path).cloned().unwrap_or_default();
        let ep_successful = lats.len() as u64;
        EndpointResult {
            method: ep.method.clone(),
            path: ep.path.clone(),
            requests: ep_successful,
            successful: ep_successful,
            latency: compute_stats(&mut lats),
        }
    }).collect();

    let mut failures = Vec::new();
    let mut passed = true;
    if let Some(max_p95) = config.max_p95_ms {
        if latency.p95_ms > max_p95 as f64 {
            passed = false;
            failures.push(format!("p95 latency {:.1}ms exceeds {}ms limit", latency.p95_ms, max_p95));
        }
    }
    if error_rate > config.max_error_rate {
        passed = false;
        failures.push(format!("error rate {:.2}% exceeds {:.2}% limit", error_rate * 100.0, config.max_error_rate * 100.0));
    }

    info!(
        total = total, rps = format!("{:.1}", rps),
        p95 = format!("{:.1}ms", latency.p95_ms),
        errors = failed, "load test complete"
    );

    LoadTestResult {
        total_requests: total,
        successful,
        failed,
        error_rate,
        duration_ms: elapsed_ms,
        requests_per_second: rps,
        latency,
        per_endpoint,
        status_codes: status_counts,
        passed,
        failure_reasons: failures,
    }
}

fn compute_stats(latencies: &mut Vec<f64>) -> LatencyStats {
    if latencies.is_empty() {
        return LatencyStats::default();
    }

    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = latencies.len();
    let sum: f64 = latencies.iter().sum();
    let mean = sum / n as f64;
    let variance: f64 = latencies.iter().map(|l| (l - mean).powi(2)).sum::<f64>() / n as f64;

    LatencyStats {
        min_ms: latencies[0],
        max_ms: latencies[n - 1],
        mean_ms: mean,
        median_ms: percentile(latencies, 50),
        p90_ms: percentile(latencies, 90),
        p95_ms: percentile(latencies, 95),
        p99_ms: percentile(latencies, 99),
        stddev_ms: variance.sqrt(),
    }
}

fn percentile(sorted: &[f64], pct: usize) -> f64 {
    if sorted.is_empty() { return 0.0; }
    let idx = ((pct as f64 / 100.0) * (sorted.len() - 1) as f64).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

/// Save performance baseline for regression detection.
pub fn save_baseline(project_root: &Path, result: &LoadTestResult) -> Result<(), String> {
    let dir = project_root.join(".wrkr").join("perf");
    let _ = std::fs::create_dir_all(&dir);
    let path = dir.join("baseline.json");
    let json = serde_json::to_string_pretty(result).map_err(|e| format!("serialize: {}", e))?;
    std::fs::write(&path, json).map_err(|e| format!("write: {}", e))?;
    info!("saved performance baseline");
    Ok(())
}

/// Compare current results against saved baseline.
pub fn detect_regression(project_root: &Path, current: &LoadTestResult) -> Vec<String> {
    let path = project_root.join(".wrkr").join("perf").join("baseline.json");
    let baseline: LoadTestResult = match std::fs::read_to_string(&path) {
        Ok(content) => match serde_json::from_str(&content) {
            Ok(b) => b,
            Err(_) => return Vec::new(),
        },
        Err(_) => return Vec::new(),
    };

    let mut regressions = Vec::new();
    let threshold = 1.2; // 20% degradation = regression

    if current.latency.p95_ms > baseline.latency.p95_ms * threshold {
        regressions.push(format!(
            "p95 latency regressed: {:.1}ms → {:.1}ms (+{:.0}%)",
            baseline.latency.p95_ms, current.latency.p95_ms,
            ((current.latency.p95_ms / baseline.latency.p95_ms) - 1.0) * 100.0
        ));
    }

    if current.latency.mean_ms > baseline.latency.mean_ms * threshold {
        regressions.push(format!(
            "mean latency regressed: {:.1}ms → {:.1}ms (+{:.0}%)",
            baseline.latency.mean_ms, current.latency.mean_ms,
            ((current.latency.mean_ms / baseline.latency.mean_ms) - 1.0) * 100.0
        ));
    }

    if current.error_rate > baseline.error_rate * 2.0 && current.error_rate > 0.005 {
        regressions.push(format!(
            "error rate regressed: {:.2}% → {:.2}%",
            baseline.error_rate * 100.0, current.error_rate * 100.0
        ));
    }

    if current.requests_per_second < baseline.requests_per_second * 0.8 {
        regressions.push(format!(
            "throughput regressed: {:.1} → {:.1} rps ({:.0}% drop)",
            baseline.requests_per_second, current.requests_per_second,
            (1.0 - current.requests_per_second / baseline.requests_per_second) * 100.0
        ));
    }

    regressions
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_stats_basic() {
        let mut lats = vec![10.0, 20.0, 30.0, 40.0, 50.0];
        let stats = compute_stats(&mut lats);
        assert_eq!(stats.min_ms, 10.0);
        assert_eq!(stats.max_ms, 50.0);
        assert_eq!(stats.mean_ms, 30.0);
        assert_eq!(stats.median_ms, 30.0);
    }

    #[test]
    fn percentile_edge_cases() {
        assert_eq!(percentile(&[], 95), 0.0);
        assert_eq!(percentile(&[42.0], 50), 42.0);
    }
}
