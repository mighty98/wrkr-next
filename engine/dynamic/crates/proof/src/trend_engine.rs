//! Trend Engine — time-series analysis for quality metrics.
//!
//! Tracks coverage, failure rates, flakiness, and finding counts over time.
//! Detects regressions and improvements using statistical methods rather than
//! simple threshold comparisons.
//!
//! Key capabilities:
//! - Rolling statistics (mean, stddev) over configurable windows
//! - Trend direction detection (improving, stable, declining)
//! - Anomaly detection (statistical outliers vs gradual drift)
//! - Forecasting (simple linear extrapolation for next N runs)
//! - Quality health score (composite metric from all trends)

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

const TRENDS_FILE: &str = ".wrkr/quality-trends.json";
const MAX_DATAPOINTS: usize = 500;

// ─── Data points ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataPoint {
    pub timestamp_ms: u64,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TimeSeries {
    pub points: Vec<DataPoint>,
}

impl TimeSeries {
    pub fn push(&mut self, value: f64) {
        self.points.push(DataPoint {
            timestamp_ms: epoch_ms(),
            value,
        });
        if self.points.len() > MAX_DATAPOINTS {
            self.points.drain(0..self.points.len() - MAX_DATAPOINTS);
        }
    }

    pub fn len(&self) -> usize {
        self.points.len()
    }

    pub fn is_empty(&self) -> bool {
        self.points.is_empty()
    }

    pub fn latest(&self) -> Option<f64> {
        self.points.last().map(|p| p.value)
    }

    /// Rolling mean over the last `window` data points.
    pub fn rolling_mean(&self, window: usize) -> Option<f64> {
        if self.points.len() < window { return None; }
        let sum: f64 = self.points.iter().rev().take(window).map(|p| p.value).sum();
        Some(sum / window as f64)
    }

    /// Rolling standard deviation over the last `window` data points.
    pub fn rolling_stddev(&self, window: usize) -> Option<f64> {
        let mean = self.rolling_mean(window)?;
        let variance: f64 = self.points.iter().rev().take(window)
            .map(|p| (p.value - mean).powi(2))
            .sum::<f64>() / window as f64;
        Some(variance.sqrt())
    }

    /// Linear regression slope over last `window` points.
    /// Positive = improving, negative = declining.
    pub fn slope(&self, window: usize) -> Option<f64> {
        let n = self.points.len().min(window);
        if n < 3 { return None; }

        let points: Vec<f64> = self.points.iter().rev().take(n).map(|p| p.value).collect();
        let points: Vec<f64> = points.into_iter().rev().collect(); // restore order

        let n_f = n as f64;
        let x_mean = (n_f - 1.0) / 2.0;
        let y_mean: f64 = points.iter().sum::<f64>() / n_f;

        let mut num = 0.0;
        let mut den = 0.0;
        for (i, y) in points.iter().enumerate() {
            let x = i as f64;
            num += (x - x_mean) * (y - y_mean);
            den += (x - x_mean).powi(2);
        }

        if den.abs() < 1e-10 { return Some(0.0); }
        Some(num / den)
    }

    /// Detect the trend direction.
    pub fn trend(&self, window: usize) -> TrendDirection {
        let slope = match self.slope(window) {
            Some(s) => s,
            None => return TrendDirection::Insufficient,
        };

        let stddev = self.rolling_stddev(window).unwrap_or(1.0);
        let normalized_slope = if stddev > 1e-10 { slope / stddev } else { slope };

        if normalized_slope > 0.3 { TrendDirection::Improving }
        else if normalized_slope < -0.3 { TrendDirection::Declining }
        else { TrendDirection::Stable }
    }

    /// Check if the latest value is an anomaly (> 2 stddev from rolling mean).
    pub fn is_anomaly(&self, window: usize) -> Option<AnomalyInfo> {
        let latest = self.latest()?;
        let mean = self.rolling_mean(window)?;
        let stddev = self.rolling_stddev(window)?;

        if stddev < 1e-10 { return None; }

        let z_score = (latest - mean) / stddev;
        if z_score.abs() > 2.0 {
            Some(AnomalyInfo {
                value: latest,
                expected: mean,
                z_score,
                direction: if z_score > 0.0 { "above" } else { "below" },
            })
        } else {
            None
        }
    }

    /// Simple linear extrapolation for the next `steps` data points.
    pub fn forecast(&self, window: usize, steps: usize) -> Vec<f64> {
        let slope = self.slope(window).unwrap_or(0.0);
        let latest = self.latest().unwrap_or(0.0);
        (1..=steps).map(|i| latest + slope * i as f64).collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TrendDirection {
    Improving,
    Stable,
    Declining,
    Insufficient,
}

impl TrendDirection {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrendDirection::Improving => "improving",
            TrendDirection::Stable => "stable",
            TrendDirection::Declining => "declining",
            TrendDirection::Insufficient => "insufficient data",
        }
    }
}

#[derive(Debug, Clone)]
pub struct AnomalyInfo {
    pub value: f64,
    pub expected: f64,
    pub z_score: f64,
    pub direction: &'static str,
}

// ─── Trend store ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TrendStore {
    /// Coverage percentage over time
    pub coverage: TimeSeries,
    /// Test failure rate (failures / total) per run
    pub failure_rate: TimeSeries,
    /// Flaky test count per run
    pub flaky_count: TimeSeries,
    /// Finding count per run
    pub finding_count: TimeSeries,
    /// Critical/high finding count per run
    pub critical_count: TimeSeries,
    /// QA score (from verdict) per run
    pub qa_score: TimeSeries,
    /// Test generation acceptance rate per run
    pub gen_acceptance_rate: TimeSeries,
    /// Custom metrics (extensible)
    pub custom: HashMap<String, TimeSeries>,
    pub version: u32,
}

impl TrendStore {
    /// Record a QA run's metrics.
    pub fn record_run(
        &mut self,
        coverage: f64,
        total_tests: usize,
        failed_tests: usize,
        flaky_tests: usize,
        total_findings: usize,
        critical_findings: usize,
        qa_score: f64,
        generated: usize,
        approved: usize,
    ) {
        self.coverage.push(coverage);
        self.failure_rate.push(if total_tests > 0 {
            failed_tests as f64 / total_tests as f64
        } else {
            0.0
        });
        self.flaky_count.push(flaky_tests as f64);
        self.finding_count.push(total_findings as f64);
        self.critical_count.push(critical_findings as f64);
        self.qa_score.push(qa_score);
        self.gen_acceptance_rate.push(if generated > 0 {
            approved as f64 / generated as f64
        } else {
            1.0
        });
        self.version += 1;
    }

    /// Push a custom metric.
    pub fn record_custom(&mut self, name: &str, value: f64) {
        self.custom.entry(name.to_string()).or_default().push(value);
        self.version += 1;
    }

    /// Compute a composite health score based on all trend directions.
    /// 100 = everything improving, 50 = stable, 0 = everything declining.
    pub fn health_score(&self, window: usize) -> f64 {
        let metrics: Vec<(&TimeSeries, f64)> = vec![
            (&self.coverage, 3.0),           // coverage improving is good
            (&self.failure_rate, -3.0),       // failure rate declining is good
            (&self.flaky_count, -2.0),        // flaky count declining is good
            (&self.critical_count, -3.0),     // critical count declining is good
            (&self.qa_score, 2.0),            // qa score improving is good
            (&self.gen_acceptance_rate, 1.0), // acceptance rate improving is good
        ];

        let mut weighted_sum = 0.0;
        let mut total_weight = 0.0;

        for (series, weight) in &metrics {
            let slope = match series.slope(window) {
                Some(s) => s,
                None => continue,
            };
            let stddev = series.rolling_stddev(window).unwrap_or(1.0).max(0.01);
            let normalized = (slope / stddev).clamp(-2.0, 2.0);

            // Positive weight: improving (positive slope) is good
            // Negative weight: declining (negative slope) is good
            let contribution = if *weight > 0.0 {
                normalized * weight
            } else {
                -normalized * weight.abs()
            };

            weighted_sum += contribution;
            total_weight += weight.abs();
        }

        if total_weight < 0.01 { return 50.0; }

        // Map from [-2, 2] range to [0, 100]
        let raw = weighted_sum / total_weight;
        ((raw + 2.0) / 4.0 * 100.0).clamp(0.0, 100.0)
    }

    /// Get all anomalies across tracked metrics.
    pub fn detect_anomalies(&self, window: usize) -> Vec<(String, AnomalyInfo)> {
        let mut anomalies = Vec::new();

        let metrics: Vec<(&str, &TimeSeries)> = vec![
            ("coverage", &self.coverage),
            ("failure_rate", &self.failure_rate),
            ("flaky_count", &self.flaky_count),
            ("finding_count", &self.finding_count),
            ("critical_count", &self.critical_count),
            ("qa_score", &self.qa_score),
        ];

        for (name, series) in metrics {
            if let Some(anomaly) = series.is_anomaly(window) {
                anomalies.push((name.to_string(), anomaly));
            }
        }

        anomalies
    }

    /// Summary for context injection.
    pub fn to_context_lines(&self, window: usize) -> Vec<String> {
        let mut lines = Vec::new();

        let health = self.health_score(window);
        let label = if health >= 70.0 { "healthy" }
            else if health >= 40.0 { "moderate" }
            else { "concerning" };
        lines.push(format!("Quality health: {:.0}/100 ({})", health, label));

        let metrics: Vec<(&str, &TimeSeries)> = vec![
            ("Coverage", &self.coverage),
            ("Failure rate", &self.failure_rate),
            ("Flaky tests", &self.flaky_count),
            ("Critical findings", &self.critical_count),
        ];

        for (name, series) in metrics {
            let trend = series.trend(window);
            if trend != TrendDirection::Insufficient {
                let latest = series.latest().unwrap_or(0.0);
                lines.push(format!("  {} trend: {} (current: {:.1})", name, trend.as_str(), latest));
            }
        }

        let anomalies = self.detect_anomalies(window);
        if !anomalies.is_empty() {
            lines.push("Anomalies:".into());
            for (name, info) in &anomalies {
                lines.push(format!(
                    "  {} is {} expected ({:.1} vs {:.1}, z={:.1})",
                    name, info.direction, info.value, info.expected, info.z_score
                ));
            }
        }

        let forecast = self.coverage.forecast(window, 3);
        if !forecast.is_empty() {
            lines.push(format!(
                "Coverage forecast (next 3 runs): {:.1} → {:.1} → {:.1}",
                forecast[0],
                forecast.get(1).unwrap_or(&0.0),
                forecast.get(2).unwrap_or(&0.0),
            ));
        }

        lines
    }
}

// ─── Persistence ────────────────────────────────────────────────────────────

pub fn load_trends(project_root: &Path) -> TrendStore {
    let path = project_root.join(TRENDS_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => TrendStore::default(),
    }
}

pub fn save_trends(project_root: &Path, store: &TrendStore) -> std::io::Result<()> {
    let path = project_root.join(TRENDS_FILE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn make_series(values: &[f64]) -> TimeSeries {
        let mut ts = TimeSeries::default();
        for v in values {
            ts.points.push(DataPoint { timestamp_ms: 0, value: *v });
        }
        ts
    }

    #[test]
    fn rolling_mean_correct() {
        let ts = make_series(&[1.0, 2.0, 3.0, 4.0, 5.0]);
        assert_eq!(ts.rolling_mean(3), Some(4.0));
        assert_eq!(ts.rolling_mean(5), Some(3.0));
    }

    #[test]
    fn slope_detects_uptrend() {
        let ts = make_series(&[10.0, 12.0, 14.0, 16.0, 18.0]);
        let slope = ts.slope(5).unwrap();
        assert!(slope > 1.5, "Should detect positive slope: {}", slope);
    }

    #[test]
    fn slope_detects_downtrend() {
        let ts = make_series(&[20.0, 18.0, 16.0, 14.0, 12.0]);
        let slope = ts.slope(5).unwrap();
        assert!(slope < -1.5, "Should detect negative slope: {}", slope);
    }

    #[test]
    fn slope_flat_is_near_zero() {
        let ts = make_series(&[50.0, 50.0, 50.0, 50.0, 50.0]);
        let slope = ts.slope(5).unwrap();
        assert!(slope.abs() < 0.001, "Flat series should have near-zero slope: {}", slope);
    }

    #[test]
    fn trend_direction_classification() {
        let improving = make_series(&[10.0, 20.0, 30.0, 40.0, 50.0, 60.0, 70.0]);
        assert_eq!(improving.trend(7), TrendDirection::Improving);

        let declining = make_series(&[70.0, 60.0, 50.0, 40.0, 30.0, 20.0, 10.0]);
        assert_eq!(declining.trend(7), TrendDirection::Declining);

        let stable = make_series(&[50.0, 50.1, 49.9, 50.0, 50.1, 49.9, 50.0]);
        assert_eq!(stable.trend(7), TrendDirection::Stable);
    }

    #[test]
    fn anomaly_detection() {
        let ts = make_series(&[50.0, 51.0, 49.0, 50.0, 52.0, 50.0, 49.0, 50.0, 51.0, 90.0]);
        let anomaly = ts.is_anomaly(9);
        assert!(anomaly.is_some(), "90.0 should be an anomaly");
        assert!(anomaly.unwrap().z_score > 2.0);
    }

    #[test]
    fn forecast_extrapolates() {
        let ts = make_series(&[10.0, 20.0, 30.0, 40.0, 50.0]);
        let forecast = ts.forecast(5, 3);
        assert_eq!(forecast.len(), 3);
        assert!(forecast[0] > 50.0, "Forecast should continue upward: {:?}", forecast);
        assert!(forecast[2] > forecast[0]);
    }

    #[test]
    fn health_score_healthy_project() {
        let mut store = TrendStore::default();
        for i in 0..10 {
            store.record_run(
                60.0 + i as f64 * 2.0, // coverage improving
                100, 10 - i, 2 - (i / 5), // failures declining
                20 - i, 5 - (i / 2), // findings declining
                70.0 + i as f64 * 3.0, // score improving
                10, 8,
            );
        }
        let health = store.health_score(10);
        assert!(health > 50.0, "Healthy project should score well: {}", health);
    }

    #[test]
    fn health_score_declining_project() {
        let mut store = TrendStore::default();
        for i in 0..10 {
            store.record_run(
                80.0 - i as f64 * 3.0, // coverage declining
                100, i * 2, i, // failures increasing
                5 + i * 3, i + 1, // findings increasing
                90.0 - i as f64 * 5.0, // score declining
                10, 5,
            );
        }
        let health = store.health_score(10);
        assert!(health < 50.0, "Declining project should score poorly: {}", health);
    }

    #[test]
    fn context_lines_informative() {
        let mut store = TrendStore::default();
        for i in 0..10 {
            store.record_run(50.0 + i as f64 * 2.0, 50, 5, 1, 10, 2, 75.0, 5, 4);
        }
        let lines = store.to_context_lines(10);
        assert!(!lines.is_empty());
        assert!(lines[0].contains("health"));
    }

    #[test]
    fn persistence_roundtrip() {
        let dir = std::env::temp_dir().join("wrkr-trends-test");
        let _ = std::fs::create_dir_all(&dir);

        let mut store = TrendStore::default();
        store.coverage.push(75.0);
        store.failure_rate.push(0.1);

        save_trends(&dir, &store).unwrap();
        let loaded = load_trends(&dir);
        assert_eq!(loaded.coverage.len(), 1);
        assert_eq!(loaded.coverage.latest(), Some(75.0));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn max_datapoints_enforced() {
        let mut ts = TimeSeries::default();
        for i in 0..600 {
            ts.push(i as f64);
        }
        assert!(ts.len() <= MAX_DATAPOINTS);
        assert_eq!(ts.latest(), Some(599.0));
    }
}
