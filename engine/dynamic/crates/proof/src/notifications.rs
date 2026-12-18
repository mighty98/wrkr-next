//! Notification integrations — Slack, Microsoft Teams, and generic webhooks.
//!
//! Sends wrkr event notifications (scan complete, tests generated, gate failed,
//! vulnerability found, etc.) to external channels.

use serde::{Deserialize, Serialize};
use tracing::{info, warn};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum NotificationProvider {
    Slack,
    Teams,
    Webhook,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationConfig {
    pub provider: NotificationProvider,
    pub webhook_url: String,
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub events: Vec<NotificationEvent>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

fn default_true() -> bool {
    true
}

impl Default for NotificationConfig {
    fn default() -> Self {
        Self {
            provider: NotificationProvider::Webhook,
            webhook_url: String::new(),
            channel: None,
            events: vec![
                NotificationEvent::ScanComplete,
                NotificationEvent::GateFailed,
                NotificationEvent::VulnerabilityFound,
            ],
            enabled: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotificationEvent {
    ScanComplete,
    TestsGenerated,
    TestsApproved,
    GatePassed,
    GateFailed,
    VulnerabilityFound,
    SecretDetected,
    CoverageChanged,
    PentestComplete,
    ReviewPosted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationPayload {
    pub event: NotificationEvent,
    pub project: String,
    pub title: String,
    pub message: String,
    pub severity: Option<String>,
    pub details: serde_json::Value,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationResult {
    pub success: bool,
    pub provider: NotificationProvider,
    pub status_code: Option<u16>,
    pub error: Option<String>,
}

impl NotificationPayload {
    pub fn new(event: NotificationEvent, project: &str, title: &str, message: &str) -> Self {
        Self {
            event,
            project: project.to_string(),
            title: title.to_string(),
            message: message.to_string(),
            severity: None,
            details: serde_json::json!({}),
            timestamp: epoch_ms(),
        }
    }

    pub fn with_severity(mut self, severity: &str) -> Self {
        self.severity = Some(severity.to_string());
        self
    }

    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = details;
        self
    }
}

/// Send a notification to the configured provider.
pub async fn send(
    config: &NotificationConfig,
    payload: &NotificationPayload,
) -> NotificationResult {
    if !config.enabled {
        return NotificationResult {
            success: false,
            provider: config.provider,
            status_code: None,
            error: Some("notifications disabled".into()),
        };
    }

    if !config.events.is_empty() && !config.events.contains(&payload.event) {
        return NotificationResult {
            success: true,
            provider: config.provider,
            status_code: None,
            error: Some("event filtered out".into()),
        };
    }

    match config.provider {
        NotificationProvider::Slack => send_slack(config, payload).await,
        NotificationProvider::Teams => send_teams(config, payload).await,
        NotificationProvider::Webhook => send_webhook(config, payload).await,
    }
}

/// Send to multiple configured providers.
pub async fn broadcast(
    configs: &[NotificationConfig],
    payload: &NotificationPayload,
) -> Vec<NotificationResult> {
    let mut results = Vec::new();
    for config in configs {
        results.push(send(config, payload).await);
    }
    results
}

async fn send_slack(
    config: &NotificationConfig,
    payload: &NotificationPayload,
) -> NotificationResult {
    let color = match payload.severity.as_deref() {
        Some("error") | Some("critical") => "#dc3545",
        Some("warning") | Some("high") => "#ffc107",
        Some("info") | Some("medium") => "#0d6efd",
        _ => "#28a745",
    };

    let emoji = match payload.event {
        NotificationEvent::VulnerabilityFound => ":warning:",
        NotificationEvent::SecretDetected => ":rotating_light:",
        NotificationEvent::GateFailed => ":x:",
        NotificationEvent::GatePassed => ":white_check_mark:",
        NotificationEvent::TestsGenerated => ":test_tube:",
        NotificationEvent::TestsApproved => ":heavy_check_mark:",
        NotificationEvent::ScanComplete => ":mag:",
        NotificationEvent::CoverageChanged => ":bar_chart:",
        NotificationEvent::PentestComplete => ":shield:",
        NotificationEvent::ReviewPosted => ":memo:",
    };

    let mut body = serde_json::json!({
        "attachments": [{
            "color": color,
            "blocks": [
                {
                    "type": "header",
                    "text": {
                        "type": "plain_text",
                        "text": format!("{} wrkr: {}", emoji, payload.title),
                    }
                },
                {
                    "type": "section",
                    "text": {
                        "type": "mrkdwn",
                        "text": payload.message,
                    }
                },
                {
                    "type": "context",
                    "elements": [{
                        "type": "mrkdwn",
                        "text": format!("Project: *{}* | Event: `{:?}`", payload.project, payload.event),
                    }]
                }
            ]
        }]
    });

    if let Some(channel) = &config.channel {
        body["channel"] = serde_json::json!(channel);
    }

    post_json(&config.webhook_url, &body, config.provider).await
}

async fn send_teams(
    config: &NotificationConfig,
    payload: &NotificationPayload,
) -> NotificationResult {
    let color = match payload.severity.as_deref() {
        Some("error") | Some("critical") => "attention",
        Some("warning") | Some("high") => "warning",
        _ => "good",
    };

    let body = serde_json::json!({
        "type": "message",
        "attachments": [{
            "contentType": "application/vnd.microsoft.card.adaptive",
            "content": {
                "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
                "type": "AdaptiveCard",
                "version": "1.4",
                "body": [
                    {
                        "type": "TextBlock",
                        "text": format!("wrkr: {}", payload.title),
                        "weight": "Bolder",
                        "size": "Medium",
                        "color": color,
                    },
                    {
                        "type": "TextBlock",
                        "text": &payload.message,
                        "wrap": true,
                    },
                    {
                        "type": "FactSet",
                        "facts": [
                            { "title": "Project", "value": &payload.project },
                            { "title": "Event", "value": format!("{:?}", payload.event) },
                        ]
                    }
                ]
            }
        }]
    });

    post_json(&config.webhook_url, &body, config.provider).await
}

async fn send_webhook(
    config: &NotificationConfig,
    payload: &NotificationPayload,
) -> NotificationResult {
    let body = serde_json::json!({
        "source": "wrkr",
        "event": format!("{:?}", payload.event),
        "project": payload.project,
        "title": payload.title,
        "message": payload.message,
        "severity": payload.severity,
        "details": payload.details,
        "timestamp": payload.timestamp,
    });

    post_json(&config.webhook_url, &body, config.provider).await
}

async fn post_json(
    url: &str,
    body: &serde_json::Value,
    provider: NotificationProvider,
) -> NotificationResult {
    let client = match reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return NotificationResult {
                success: false,
                provider,
                status_code: None,
                error: Some(format!("http client error: {}", e)),
            }
        }
    };

    match client
        .post(url)
        .header("Content-Type", "application/json")
        .header("User-Agent", "wrkr")
        .json(body)
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status().as_u16();
            if resp.status().is_success() {
                info!(provider = ?provider, status, "notification sent");
                NotificationResult {
                    success: true,
                    provider,
                    status_code: Some(status),
                    error: None,
                }
            } else {
                let text = resp.text().await.unwrap_or_default();
                warn!(provider = ?provider, status, body = %text, "notification failed");
                NotificationResult {
                    success: false,
                    provider,
                    status_code: Some(status),
                    error: Some(text),
                }
            }
        }
        Err(e) => NotificationResult {
            success: false,
            provider,
            status_code: None,
            error: Some(format!("request failed: {}", e)),
        },
    }
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_builder() {
        let p = NotificationPayload::new(
            NotificationEvent::ScanComplete,
            "my-project",
            "Scan finished",
            "Found 3 issues",
        )
        .with_severity("warning")
        .with_details(serde_json::json!({"issues": 3}));

        assert_eq!(p.event, NotificationEvent::ScanComplete);
        assert_eq!(p.severity.as_deref(), Some("warning"));
        assert_eq!(p.details["issues"], 3);
    }

    #[test]
    fn disabled_config_skips() {
        let config = NotificationConfig::default(); // enabled: false
        let payload =
            NotificationPayload::new(NotificationEvent::ScanComplete, "p", "t", "m");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = rt.block_on(send(&config, &payload));
        assert!(!result.success);
        assert!(result.error.unwrap().contains("disabled"));
    }

    #[test]
    fn event_filter() {
        let config = NotificationConfig {
            enabled: true,
            events: vec![NotificationEvent::GateFailed],
            webhook_url: "http://localhost:9999/noop".into(),
            ..Default::default()
        };
        let payload =
            NotificationPayload::new(NotificationEvent::ScanComplete, "p", "t", "m");
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = rt.block_on(send(&config, &payload));
        assert!(result.error.unwrap().contains("filtered"));
    }
}
