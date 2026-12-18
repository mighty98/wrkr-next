//! Figma project-level configuration from .wrkr.toml [figma] section.
//! Used by both CLI config and proxy handlers.

use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FigmaConfig {
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub team_id: Option<String>,
    #[serde(default)]
    pub default_file_key: Option<String>,
    #[serde(default)]
    pub webhook_secret: Option<String>,
    #[serde(default = "default_profile_str")]
    pub default_profile: String,
    #[serde(default)]
    pub default_viewports: Vec<ViewportConfig>,
    #[serde(default)]
    pub default_browsers: Vec<String>,
    #[serde(default)]
    pub billing_page_limit: Option<usize>,
}

fn default_profile_str() -> String {
    "dev".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewportConfig {
    pub name: String,
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_dpr")]
    pub device_scale_factor: f32,
}

fn default_dpr() -> f32 {
    1.0
}

/// Load Figma config from .wrkr.toml [figma] section.
/// Used by proxy handlers when wrkr_cli is not available.
pub fn load_figma_config(project_root: &Path) -> FigmaConfig {
    let path = project_root.join(".wrkr.toml");
    if !path.exists() {
        return FigmaConfig::default();
    }
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return FigmaConfig::default(),
    };
    let value: toml::Value = match toml::from_str(&content) {
        Ok(v) => v,
        Err(_) => return FigmaConfig::default(),
    };
    let figma = match value.get("figma") {
        Some(toml::Value::Table(t)) => t,
        _ => return FigmaConfig::default(),
    };
    let token = figma
        .get("token")
        .and_then(|v| v.as_str())
        .map(String::from);
    let default_file_key = figma
        .get("default_file_key")
        .and_then(|v| v.as_str())
        .map(String::from);
    let webhook_secret = figma
        .get("webhook_secret")
        .and_then(|v| v.as_str())
        .map(String::from);
    let default_profile = figma
        .get("default_profile")
        .and_then(|v| v.as_str())
        .map(String::from)
        .unwrap_or_else(default_profile_str);
    let default_viewports: Vec<ViewportConfig> = figma
        .get("default_viewports")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| {
                    let t = v.as_table()?;
                    Some(ViewportConfig {
                        name: t.get("name")?.as_str()?.to_string(),
                        width: t.get("width")?.as_integer()? as u32,
                        height: t.get("height")?.as_integer()? as u32,
                        device_scale_factor: t
                            .get("device_scale_factor")
                            .and_then(|x| x.as_float())
                            .unwrap_or(1.0) as f32,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let default_browsers: Vec<String> = figma
        .get("default_browsers")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let billing_page_limit = figma
        .get("billing_page_limit")
        .and_then(|v| v.as_integer())
        .map(|n| n as usize);
    let team_id = figma
        .get("team_id")
        .and_then(|v| v.as_str())
        .map(String::from);

    FigmaConfig {
        token,
        team_id,
        default_file_key,
        webhook_secret,
        default_profile,
        default_viewports,
        default_browsers,
        billing_page_limit,
    }
}
