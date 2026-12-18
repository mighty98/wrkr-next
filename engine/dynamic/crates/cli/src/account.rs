//! Account-level configuration — shared connectors across all projects.
//!
//! Stored at `~/.wrkr/account.toml`. Provides a fallback for project-level
//! connector configs: if a project's `.wrkr.toml` doesn't set Jira/Jenkins/etc,
//! the account config is used instead.
//!
//! Credentials are stored as env var references (`token_env = "WRKR_JIRA_TOKEN"`),
//! never as raw values — so the file is safe to share or back up.
//!
//! Tier gating: account-level connectors require Pro. Org-level (cloud-synced)
//! require Enterprise.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

// ── Account Config ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountConfig {
    #[serde(default)]
    pub account: AccountInfo,
    #[serde(default)]
    pub connectors: ConnectorSet,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountInfo {
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConnectorSet {
    #[serde(default)]
    pub jira: Option<JiraConnector>,
    #[serde(default)]
    pub jenkins: Option<JenkinsConnector>,
    #[serde(default)]
    pub git: Option<GitConnector>,
    #[serde(default)]
    pub slack: Option<SlackConnector>,
    #[serde(default)]
    pub confluence: Option<ConfluenceConnector>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JiraConnector {
    pub base_url: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub api_token_env: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JenkinsConnector {
    pub base_url: String,
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub token_env: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitConnector {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub org: String,
    #[serde(default)]
    pub token_env: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SlackConnector {
    #[serde(default)]
    pub webhook_url_env: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConfluenceConnector {
    pub base_url: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub token_env: String,
}

// ── Loading ─────────────────────────────────────────────────────────────────

impl AccountConfig {
    pub fn path() -> PathBuf {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".wrkr")
            .join("account.toml")
    }

    pub fn load() -> Self {
        let path = Self::path();
        if !path.exists() {
            return Self::default();
        }
        match std::fs::read_to_string(&path) {
            Ok(content) => match toml::from_str(&content) {
                Ok(cfg) => {
                    info!(path = %path.display(), "loaded account config");
                    cfg
                }
                Err(e) => {
                    warn!(path = %path.display(), err = %e, "invalid account.toml");
                    Self::default()
                }
            },
            Err(e) => {
                warn!(err = %e, "cannot read account.toml");
                Self::default()
            }
        }
    }

    pub fn save(&self) -> Result<(), String> {
        let path = Self::path();
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let content = toml::to_string_pretty(self)
            .map_err(|e| format!("serialize error: {}", e))?;
        std::fs::write(&path, content)
            .map_err(|e| format!("write error: {}", e))?;
        info!(path = %path.display(), "saved account config");
        Ok(())
    }
}

// ── Connector Resolution ────────────────────────────────────────────────────

/// Resolve a Jira config: project-level overrides account-level.
pub fn resolve_jira(
    project: &wrkr_proof::JiraConfig,
    account: &AccountConfig,
) -> wrkr_proof::JiraConfig {
    if project.is_configured() {
        return project.clone();
    }

    if let Some(ref jira) = account.connectors.jira {
        let token = resolve_env(&jira.api_token_env);
        wrkr_proof::JiraConfig {
            base_url: Some(jira.base_url.clone()),
            email: Some(jira.email.clone()),
            api_token: token,
            project_key: project.project_key.clone(),
            auto_detect: project.auto_detect,
            max_recent_tickets: project.max_recent_tickets,
        }
    } else {
        project.clone()
    }
}

/// Resolve a Jenkins config: project-level overrides account-level.
pub fn resolve_jenkins(
    project: &wrkr_proof::CiConfig,
    account: &AccountConfig,
) -> wrkr_proof::CiConfig {
    if project.base_url.is_some() && project.token.is_some() {
        return project.clone();
    }

    if let Some(ref jenkins) = account.connectors.jenkins {
        let token = resolve_env(&jenkins.token_env);
        wrkr_proof::CiConfig {
            provider: wrkr_proof::CiProvider::Jenkins,
            base_url: Some(jenkins.base_url.clone()),
            token,
            project: if jenkins.user.is_empty() { project.project.clone() } else { Some(jenkins.user.clone()) },
            webhook_secret: project.webhook_secret.clone(),
        }
    } else {
        project.clone()
    }
}

/// Resolve a Confluence config: project-level overrides account-level.
pub fn resolve_confluence(
    project: &wrkr_proof::ConfluenceConfig,
    account: &AccountConfig,
) -> wrkr_proof::ConfluenceConfig {
    if project.base_url.is_some() {
        return project.clone();
    }

    if let Some(ref conf) = account.connectors.confluence {
        let token = resolve_env(&conf.token_env);
        wrkr_proof::ConfluenceConfig {
            base_url: Some(conf.base_url.clone()),
            email: Some(conf.email.clone()),
            api_token: token,
            spaces: project.spaces.clone(),
            max_pages: project.max_pages,
        }
    } else {
        project.clone()
    }
}

/// Resolve an env var reference. Returns `Some(value)` if the env var is set.
fn resolve_env(env_var_name: &str) -> Option<String> {
    if env_var_name.is_empty() {
        return None;
    }
    std::env::var(env_var_name).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_account_config_is_default() {
        let cfg = AccountConfig::default();
        assert!(cfg.connectors.jira.is_none());
        assert!(cfg.connectors.jenkins.is_none());
        assert!(cfg.connectors.git.is_none());
        assert!(cfg.account.name.is_empty());
    }

    #[test]
    fn parse_account_toml() {
        let toml_str = r#"
[account]
name = "Acme Corp"

[connectors.jira]
base_url = "https://acme.atlassian.net"
email = "ci@acme.com"
api_token_env = "WRKR_JIRA_TOKEN"

[connectors.jenkins]
base_url = "https://jenkins.acme.com"
user = "wrkr-bot"
token_env = "WRKR_JENKINS_TOKEN"

[connectors.git]
provider = "github"
org = "acme-corp"
token_env = "WRKR_GIT_TOKEN"
"#;
        let cfg: AccountConfig = toml::from_str(toml_str).unwrap();
        assert_eq!(cfg.account.name, "Acme Corp");
        assert_eq!(cfg.connectors.jira.as_ref().unwrap().base_url, "https://acme.atlassian.net");
        assert_eq!(cfg.connectors.jenkins.as_ref().unwrap().user, "wrkr-bot");
        assert_eq!(cfg.connectors.git.as_ref().unwrap().provider, "github");
    }

    #[test]
    fn project_level_jira_overrides_account() {
        let project = wrkr_proof::JiraConfig {
            base_url: Some("https://project.atlassian.net".into()),
            email: Some("me@proj.com".into()),
            api_token: Some("proj-token".into()),
            project_key: Some("PROJ".into()),
            auto_detect: true,
            max_recent_tickets: 20,
        };
        let account = AccountConfig {
            connectors: ConnectorSet {
                jira: Some(JiraConnector {
                    base_url: "https://acme.atlassian.net".into(),
                    email: "ci@acme.com".into(),
                    api_token_env: "WRKR_JIRA_TOKEN".into(),
                }),
                ..Default::default()
            },
            ..Default::default()
        };

        let resolved = resolve_jira(&project, &account);
        assert_eq!(resolved.base_url.unwrap(), "https://project.atlassian.net");
    }

    #[test]
    fn account_jira_used_when_project_empty() {
        let project = wrkr_proof::JiraConfig::default();
        let account = AccountConfig {
            connectors: ConnectorSet {
                jira: Some(JiraConnector {
                    base_url: "https://acme.atlassian.net".into(),
                    email: "ci@acme.com".into(),
                    api_token_env: "NONEXISTENT_VAR_12345".into(),
                }),
                ..Default::default()
            },
            ..Default::default()
        };

        let resolved = resolve_jira(&project, &account);
        assert_eq!(resolved.base_url.unwrap(), "https://acme.atlassian.net");
        assert_eq!(resolved.email.unwrap(), "ci@acme.com");
        assert!(resolved.api_token.is_none()); // env var doesn't exist
    }
}
