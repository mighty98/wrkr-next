//! Notification rules + alerting — conditional rules engine, threshold alerts, metric tracking.
//!
//! Extends the existing notifications module with:
//! - Configurable alert rules (if coverage drops below X%, if vuln count exceeds Y, etc.)
//! - Metric history tracking for trend detection
//! - Throttling (don't spam the same alert)
//! - Severity levels and escalation

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertConfig {
    pub rules: Vec<AlertRule>,
    pub throttle_secs: u64,
    pub enabled: bool,
}

impl Default for AlertConfig {
    fn default() -> Self {
        Self {
            rules: default_rules(),
            throttle_secs: 3600, // 1 hour throttle
            enabled: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AlertRule {
    pub name: String,
    pub metric: MetricType,
    pub condition: Condition,
    pub severity: Severity,
    pub channels: Vec<String>,
    pub message_template: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum MetricType {
    CoveragePercent,
    VulnerabilityCount,
    CriticalVulnCount,
    SecretCount,
    TestFailureRate,
    BuildDuration,
    GateScore,
    ErrorRate,
    P95Latency,
    FlakyTestCount,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Condition {
    Below(f64),
    Above(f64),
    Equals(f64),
    Changed,
    Increased { by_percent: f64 },
    Decreased { by_percent: f64 },
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Severity {
    Info,
    Warning,
    Critical,
    Emergency,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Alert {
    pub rule_name: String,
    pub severity: Severity,
    pub metric: MetricType,
    pub current_value: f64,
    pub threshold: String,
    pub message: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct MetricStore {
    pub history: HashMap<String, Vec<MetricPoint>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MetricPoint {
    pub timestamp: u64,
    pub value: f64,
}

impl MetricStore {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("metrics.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(store) = serde_json::from_str(&content) {
                return store;
            }
        }
        Self::default()
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("metrics.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())
    }

    pub fn record(&mut self, metric: &MetricType, value: f64) {
        let key = format!("{:?}", metric);
        let points = self.history.entry(key).or_default();
        points.push(MetricPoint {
            timestamp: now_epoch(),
            value,
        });
        // Keep last 1000 points per metric
        if points.len() > 1000 {
            points.drain(0..points.len() - 1000);
        }
    }

    pub fn latest(&self, metric: &MetricType) -> Option<f64> {
        let key = format!("{:?}", metric);
        self.history.get(&key)?.last().map(|p| p.value)
    }

    pub fn previous(&self, metric: &MetricType) -> Option<f64> {
        let key = format!("{:?}", metric);
        let points = self.history.get(&key)?;
        if points.len() >= 2 {
            Some(points[points.len() - 2].value)
        } else {
            None
        }
    }

    pub fn trend(&self, metric: &MetricType, window: usize) -> Option<f64> {
        let key = format!("{:?}", metric);
        let points = self.history.get(&key)?;
        if points.len() < window { return None; }
        let recent: Vec<f64> = points.iter().rev().take(window).map(|p| p.value).collect();
        let first = recent.last()?;
        let last = recent.first()?;
        if *first == 0.0 { return None; }
        Some(((last - first) / first) * 100.0)
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AlertState {
    pub last_fired: HashMap<String, u64>,
}

impl AlertState {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("alert_state.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(state) = serde_json::from_str(&content) {
                return state;
            }
        }
        Self::default()
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("alert_state.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())
    }
}

/// Evaluate all rules against current metrics and return triggered alerts.
pub fn evaluate_rules(
    config: &AlertConfig,
    metrics: &MetricStore,
    state: &mut AlertState,
) -> Vec<Alert> {
    if !config.enabled { return Vec::new(); }

    let now = now_epoch();
    let mut alerts = Vec::new();

    for rule in &config.rules {
        // Throttle check
        if let Some(&last) = state.last_fired.get(&rule.name) {
            if now - last < config.throttle_secs {
                continue;
            }
        }

        let current = match metrics.latest(&rule.metric) {
            Some(v) => v,
            None => continue,
        };

        let triggered = match &rule.condition {
            Condition::Below(threshold) => current < *threshold,
            Condition::Above(threshold) => current > *threshold,
            Condition::Equals(threshold) => (current - threshold).abs() < f64::EPSILON,
            Condition::Changed => {
                metrics.previous(&rule.metric).map_or(false, |prev| (current - prev).abs() > f64::EPSILON)
            }
            Condition::Increased { by_percent } => {
                metrics.previous(&rule.metric).map_or(false, |prev| {
                    prev > 0.0 && ((current - prev) / prev) * 100.0 > *by_percent
                })
            }
            Condition::Decreased { by_percent } => {
                metrics.previous(&rule.metric).map_or(false, |prev| {
                    prev > 0.0 && ((prev - current) / prev) * 100.0 > *by_percent
                })
            }
        };

        if triggered {
            let threshold_str = format!("{:?}", rule.condition);
            let message = rule.message_template
                .replace("{value}", &format!("{:.1}", current))
                .replace("{metric}", &format!("{:?}", rule.metric));

            alerts.push(Alert {
                rule_name: rule.name.clone(),
                severity: rule.severity.clone(),
                metric: rule.metric.clone(),
                current_value: current,
                threshold: threshold_str,
                message,
                timestamp: now,
            });

            state.last_fired.insert(rule.name.clone(), now);
        }
    }

    alerts
}

/// Send triggered alerts via the notification system.
pub async fn dispatch_alerts(
    alerts: &[Alert],
    notification_configs: &[crate::notifications::NotificationConfig],
) {
    for alert in alerts {
        let payload = crate::notifications::NotificationPayload {
            event: crate::notifications::NotificationEvent::GateFailed,
            project: String::new(),
            title: format!("[{}] {}", alert.severity_emoji(), alert.rule_name),
            message: alert.message.clone(),
            severity: Some(format!("{:?}", alert.severity)),
            details: serde_json::json!({
                "metric": format!("{:?}", alert.metric),
                "value": alert.current_value,
                "severity": format!("{:?}", alert.severity),
            }),
            timestamp: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs(),
        };

        for config in notification_configs {
            if config.enabled {
                let _ = crate::notifications::send(config, &payload).await;
            }
        }
    }
}

impl Alert {
    fn severity_emoji(&self) -> &str {
        match self.severity {
            Severity::Info => "INFO",
            Severity::Warning => "WARN",
            Severity::Critical => "CRIT",
            Severity::Emergency => "EMER",
        }
    }
}

fn default_rules() -> Vec<AlertRule> {
    vec![
        AlertRule {
            name: "coverage_drop".into(),
            metric: MetricType::CoveragePercent,
            condition: Condition::Below(80.0),
            severity: Severity::Warning,
            channels: vec!["default".into()],
            message_template: "Coverage dropped to {value}%".into(),
        },
        AlertRule {
            name: "critical_vulns".into(),
            metric: MetricType::CriticalVulnCount,
            condition: Condition::Above(0.0),
            severity: Severity::Critical,
            channels: vec!["default".into()],
            message_template: "{value} critical vulnerabilities detected".into(),
        },
        AlertRule {
            name: "secrets_detected".into(),
            metric: MetricType::SecretCount,
            condition: Condition::Above(0.0),
            severity: Severity::Emergency,
            channels: vec!["default".into()],
            message_template: "{value} secrets detected in codebase".into(),
        },
        AlertRule {
            name: "test_failures".into(),
            metric: MetricType::TestFailureRate,
            condition: Condition::Above(5.0),
            severity: Severity::Warning,
            channels: vec!["default".into()],
            message_template: "Test failure rate at {value}%".into(),
        },
        AlertRule {
            name: "gate_score_low".into(),
            metric: MetricType::GateScore,
            condition: Condition::Below(70.0),
            severity: Severity::Critical,
            channels: vec!["default".into()],
            message_template: "Quality gate score dropped to {value}".into(),
        },
    ]
}

fn now_epoch() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_rules_exist() {
        let config = AlertConfig::default();
        assert!(!config.rules.is_empty());
        assert!(config.enabled);
    }

    #[test]
    fn below_condition_triggers() {
        let mut metrics = MetricStore::default();
        metrics.record(&MetricType::CoveragePercent, 75.0);

        let config = AlertConfig {
            rules: vec![AlertRule {
                name: "test_below".into(),
                metric: MetricType::CoveragePercent,
                condition: Condition::Below(80.0),
                severity: Severity::Warning,
                channels: vec![],
                message_template: "Coverage at {value}%".into(),
            }],
            throttle_secs: 0,
            enabled: true,
        };

        let mut state = AlertState::default();
        let alerts = evaluate_rules(&config, &metrics, &mut state);
        assert_eq!(alerts.len(), 1);
        assert!(alerts[0].message.contains("75.0"));
    }

    #[test]
    fn throttle_prevents_spam() {
        let mut metrics = MetricStore::default();
        metrics.record(&MetricType::CoveragePercent, 50.0);

        let config = AlertConfig {
            rules: vec![AlertRule {
                name: "throttle_test".into(),
                metric: MetricType::CoveragePercent,
                condition: Condition::Below(80.0),
                severity: Severity::Warning,
                channels: vec![],
                message_template: "low".into(),
            }],
            throttle_secs: 3600,
            enabled: true,
        };

        let mut state = AlertState::default();
        let alerts1 = evaluate_rules(&config, &metrics, &mut state);
        assert_eq!(alerts1.len(), 1);

        let alerts2 = evaluate_rules(&config, &metrics, &mut state);
        assert_eq!(alerts2.len(), 0); // throttled
    }

    #[test]
    fn metric_trend() {
        let mut store = MetricStore::default();
        store.record(&MetricType::CoveragePercent, 80.0);
        store.record(&MetricType::CoveragePercent, 82.0);
        store.record(&MetricType::CoveragePercent, 85.0);
        store.record(&MetricType::CoveragePercent, 88.0);

        let trend = store.trend(&MetricType::CoveragePercent, 4);
        assert!(trend.is_some());
        assert!(trend.unwrap() > 0.0); // upward trend
    }
}
