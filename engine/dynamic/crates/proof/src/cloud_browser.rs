//! Cloud Browser Farm — connectors for BrowserStack, Sauce Labs, LambdaTest.
//!
//! Enables cross-device, cross-browser, cross-viewport testing through cloud providers.
//! Supports: real device testing, responsive testing, visual regression on real devices,
//! network throttling, geolocation, and parallel execution across browser/OS combos.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudBrowserConfig {
    pub provider: CloudProvider,
    pub username: Option<String>,
    pub access_key: Option<String>,
    pub hub_url: Option<String>,
    pub project_name: Option<String>,
    pub build_name: Option<String>,
    pub capabilities: Vec<BrowserCapability>,
    pub parallel_sessions: usize,
    pub timeout_secs: u64,
    pub video_recording: bool,
    pub network_logs: bool,
    pub console_logs: bool,
}

impl Default for CloudBrowserConfig {
    fn default() -> Self {
        Self {
            provider: CloudProvider::BrowserStack,
            username: None,
            access_key: None,
            hub_url: None,
            project_name: Some("wrkr".into()),
            build_name: None,
            capabilities: default_capabilities(),
            parallel_sessions: 5,
            timeout_secs: 300,
            video_recording: true,
            network_logs: true,
            console_logs: true,
        }
    }
}

impl CloudBrowserConfig {
    pub fn is_configured(&self) -> bool {
        self.username.is_some() && self.access_key.is_some()
    }

    pub fn resolved_username(&self) -> Option<String> {
        self.username.clone()
            .or_else(|| match self.provider {
                CloudProvider::BrowserStack => std::env::var("BROWSERSTACK_USERNAME").ok(),
                CloudProvider::SauceLabs => std::env::var("SAUCE_USERNAME").ok(),
                CloudProvider::LambdaTest => std::env::var("LT_USERNAME").ok(),
            })
    }

    pub fn resolved_key(&self) -> Option<String> {
        self.access_key.clone()
            .or_else(|| match self.provider {
                CloudProvider::BrowserStack => std::env::var("BROWSERSTACK_ACCESS_KEY").ok(),
                CloudProvider::SauceLabs => std::env::var("SAUCE_ACCESS_KEY").ok(),
                CloudProvider::LambdaTest => std::env::var("LT_ACCESS_KEY").ok(),
            })
    }

    pub fn hub_url(&self) -> String {
        self.hub_url.clone().unwrap_or_else(|| {
            let user = self.resolved_username().unwrap_or_default();
            let key = self.resolved_key().unwrap_or_default();
            match self.provider {
                CloudProvider::BrowserStack => {
                    format!("https://{}:{}@hub-cloud.browserstack.com/wd/hub", user, key)
                }
                CloudProvider::SauceLabs => {
                    format!("https://{}:{}@ondemand.us-west-1.saucelabs.com/wd/hub", user, key)
                }
                CloudProvider::LambdaTest => {
                    format!("https://{}:{}@hub.lambdatest.com/wd/hub", user, key)
                }
            }
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CloudProvider {
    BrowserStack,
    SauceLabs,
    LambdaTest,
}

// ─── Browser capabilities ───────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserCapability {
    pub browser: Browser,
    pub browser_version: String,
    pub os: Os,
    pub os_version: String,
    pub resolution: Option<String>,
    pub device: Option<String>,
    pub real_mobile: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Browser {
    Chrome,
    Firefox,
    Safari,
    Edge,
    Samsung,
    MobileSafari,
    MobileChrome,
}

impl Browser {
    pub fn as_str(&self) -> &'static str {
        match self {
            Browser::Chrome => "Chrome",
            Browser::Firefox => "Firefox",
            Browser::Safari => "Safari",
            Browser::Edge => "Edge",
            Browser::Samsung => "Samsung",
            Browser::MobileSafari => "Mobile Safari",
            Browser::MobileChrome => "Mobile Chrome",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Os {
    Windows,
    MacOs,
    Linux,
    iOS,
    Android,
}

impl Os {
    pub fn as_str(&self) -> &'static str {
        match self {
            Os::Windows => "Windows",
            Os::MacOs => "OS X",
            Os::Linux => "Linux",
            Os::iOS => "ios",
            Os::Android => "android",
        }
    }
}

fn default_capabilities() -> Vec<BrowserCapability> {
    vec![
        BrowserCapability {
            browser: Browser::Chrome, browser_version: "latest".into(),
            os: Os::Windows, os_version: "11".into(),
            resolution: Some("1920x1080".into()), device: None, real_mobile: false,
        },
        BrowserCapability {
            browser: Browser::Firefox, browser_version: "latest".into(),
            os: Os::MacOs, os_version: "Sonoma".into(),
            resolution: Some("1440x900".into()), device: None, real_mobile: false,
        },
        BrowserCapability {
            browser: Browser::Safari, browser_version: "17".into(),
            os: Os::MacOs, os_version: "Sonoma".into(),
            resolution: None, device: None, real_mobile: false,
        },
        BrowserCapability {
            browser: Browser::MobileSafari, browser_version: "17".into(),
            os: Os::iOS, os_version: "17".into(),
            resolution: None, device: Some("iPhone 15".into()), real_mobile: true,
        },
        BrowserCapability {
            browser: Browser::MobileChrome, browser_version: "latest".into(),
            os: Os::Android, os_version: "14.0".into(),
            resolution: None, device: Some("Samsung Galaxy S24".into()), real_mobile: true,
        },
    ]
}

// ─── Viewport presets ───────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ViewportPreset {
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub device_pixel_ratio: f32,
    pub category: ViewportCategory,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ViewportCategory {
    Mobile,
    Tablet,
    Desktop,
    LargeDesktop,
}

pub fn viewport_presets() -> Vec<ViewportPreset> {
    vec![
        ViewportPreset { name: "iPhone SE".into(), width: 375, height: 667, device_pixel_ratio: 2.0, category: ViewportCategory::Mobile },
        ViewportPreset { name: "iPhone 15".into(), width: 393, height: 852, device_pixel_ratio: 3.0, category: ViewportCategory::Mobile },
        ViewportPreset { name: "iPhone 15 Pro Max".into(), width: 430, height: 932, device_pixel_ratio: 3.0, category: ViewportCategory::Mobile },
        ViewportPreset { name: "Samsung Galaxy S24".into(), width: 360, height: 780, device_pixel_ratio: 3.0, category: ViewportCategory::Mobile },
        ViewportPreset { name: "iPad Mini".into(), width: 768, height: 1024, device_pixel_ratio: 2.0, category: ViewportCategory::Tablet },
        ViewportPreset { name: "iPad Pro 12.9".into(), width: 1024, height: 1366, device_pixel_ratio: 2.0, category: ViewportCategory::Tablet },
        ViewportPreset { name: "Laptop".into(), width: 1366, height: 768, device_pixel_ratio: 1.0, category: ViewportCategory::Desktop },
        ViewportPreset { name: "Full HD".into(), width: 1920, height: 1080, device_pixel_ratio: 1.0, category: ViewportCategory::Desktop },
        ViewportPreset { name: "4K".into(), width: 3840, height: 2160, device_pixel_ratio: 1.0, category: ViewportCategory::LargeDesktop },
    ]
}

// ─── Session management ─────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloudSession {
    pub session_id: String,
    pub capability: BrowserCapability,
    pub status: SessionStatus,
    pub video_url: Option<String>,
    pub logs_url: Option<String>,
    pub screenshots: Vec<String>,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SessionStatus {
    Queued,
    Running,
    Passed,
    Failed,
    Error,
    TimedOut,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CrossBrowserResult {
    pub sessions: Vec<CloudSession>,
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub errors: usize,
    pub visual_diffs: Vec<VisualCrossBrowserDiff>,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisualCrossBrowserDiff {
    pub url: String,
    pub baseline_session: String,
    pub compare_session: String,
    pub diff_percentage: f64,
    pub regions: Vec<DiffRegion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffRegion {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
    pub description: String,
}

// ─── Capability generation ──────────────────────────────────────────────────

/// Generate WebDriver capabilities JSON for a given provider.
pub fn to_webdriver_caps(
    cap: &BrowserCapability,
    provider: CloudProvider,
    config: &CloudBrowserConfig,
) -> serde_json::Value {
    let mut caps = serde_json::Map::new();

    match provider {
        CloudProvider::BrowserStack => {
            caps.insert("browserName".into(), serde_json::Value::String(cap.browser.as_str().into()));
            caps.insert("browserVersion".into(), serde_json::Value::String(cap.browser_version.clone()));

            let mut bstack = serde_json::Map::new();
            bstack.insert("os".into(), serde_json::Value::String(cap.os.as_str().into()));
            bstack.insert("osVersion".into(), serde_json::Value::String(cap.os_version.clone()));
            if let Some(res) = &cap.resolution {
                bstack.insert("resolution".into(), serde_json::Value::String(res.clone()));
            }
            if let Some(device) = &cap.device {
                bstack.insert("deviceName".into(), serde_json::Value::String(device.clone()));
                bstack.insert("realMobile".into(), serde_json::Value::Bool(cap.real_mobile));
            }
            if let Some(project) = &config.project_name {
                bstack.insert("projectName".into(), serde_json::Value::String(project.clone()));
            }
            if let Some(build) = &config.build_name {
                bstack.insert("buildName".into(), serde_json::Value::String(build.clone()));
            }
            bstack.insert("video".into(), serde_json::Value::Bool(config.video_recording));
            bstack.insert("networkLogs".into(), serde_json::Value::Bool(config.network_logs));
            bstack.insert("consoleLogs".into(), serde_json::Value::String("verbose".into()));

            caps.insert("bstack:options".into(), serde_json::Value::Object(bstack));
        }
        CloudProvider::SauceLabs => {
            caps.insert("browserName".into(), serde_json::Value::String(cap.browser.as_str().into()));
            caps.insert("browserVersion".into(), serde_json::Value::String(cap.browser_version.clone()));
            caps.insert("platformName".into(), serde_json::Value::String(cap.os.as_str().into()));

            let mut sauce = serde_json::Map::new();
            if let Some(build) = &config.build_name {
                sauce.insert("build".into(), serde_json::Value::String(build.clone()));
            }
            sauce.insert("recordVideo".into(), serde_json::Value::Bool(config.video_recording));
            sauce.insert("recordScreenshots".into(), serde_json::Value::Bool(true));
            if let Some(device) = &cap.device {
                sauce.insert("deviceName".into(), serde_json::Value::String(device.clone()));
            }

            caps.insert("sauce:options".into(), serde_json::Value::Object(sauce));
        }
        CloudProvider::LambdaTest => {
            caps.insert("browserName".into(), serde_json::Value::String(cap.browser.as_str().into()));
            caps.insert("browserVersion".into(), serde_json::Value::String(cap.browser_version.clone()));

            let mut lt = serde_json::Map::new();
            lt.insert("platform".into(), serde_json::Value::String(cap.os.as_str().into()));
            lt.insert("platformVersion".into(), serde_json::Value::String(cap.os_version.clone()));
            if let Some(res) = &cap.resolution {
                lt.insert("resolution".into(), serde_json::Value::String(res.clone()));
            }
            if let Some(device) = &cap.device {
                lt.insert("deviceName".into(), serde_json::Value::String(device.clone()));
            }
            lt.insert("video".into(), serde_json::Value::Bool(config.video_recording));
            lt.insert("network".into(), serde_json::Value::Bool(config.network_logs));
            lt.insert("console".into(), serde_json::Value::Bool(config.console_logs));
            if let Some(project) = &config.project_name {
                lt.insert("project".into(), serde_json::Value::String(project.clone()));
            }
            if let Some(build) = &config.build_name {
                lt.insert("build".into(), serde_json::Value::String(build.clone()));
            }

            caps.insert("LT:Options".into(), serde_json::Value::Object(lt));
        }
    }

    serde_json::Value::Object(caps)
}

/// Generate a test matrix covering viewports × browsers.
pub fn generate_test_matrix(
    urls: &[String],
    viewports: &[ViewportPreset],
    capabilities: &[BrowserCapability],
) -> Vec<TestMatrixEntry> {
    let mut matrix = Vec::new();

    for url in urls {
        for viewport in viewports {
            for cap in capabilities {
                let is_mobile = matches!(cap.os, Os::iOS | Os::Android);
                let viewport_applies = match viewport.category {
                    ViewportCategory::Mobile => is_mobile,
                    ViewportCategory::Tablet => true,
                    ViewportCategory::Desktop => !is_mobile,
                    ViewportCategory::LargeDesktop => !is_mobile,
                };

                if viewport_applies {
                    matrix.push(TestMatrixEntry {
                        url: url.clone(),
                        viewport: viewport.clone(),
                        capability: cap.clone(),
                        key: format!("{}|{}|{}x{}|{}",
                            url, cap.browser.as_str(), viewport.width, viewport.height,
                            cap.device.as_deref().unwrap_or("desktop")),
                    });
                }
            }
        }
    }

    matrix
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestMatrixEntry {
    pub url: String,
    pub viewport: ViewportPreset,
    pub capability: BrowserCapability,
    pub key: String,
}

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_has_capabilities() {
        let config = CloudBrowserConfig::default();
        assert_eq!(config.capabilities.len(), 5);
        assert!(config.capabilities.iter().any(|c| c.browser == Browser::Chrome));
        assert!(config.capabilities.iter().any(|c| c.real_mobile));
    }

    #[test]
    fn viewport_presets_cover_categories() {
        let presets = viewport_presets();
        assert!(presets.iter().any(|v| v.category == ViewportCategory::Mobile));
        assert!(presets.iter().any(|v| v.category == ViewportCategory::Tablet));
        assert!(presets.iter().any(|v| v.category == ViewportCategory::Desktop));
        assert!(presets.iter().any(|v| v.category == ViewportCategory::LargeDesktop));
    }

    #[test]
    fn browserstack_capabilities() {
        let config = CloudBrowserConfig::default();
        let cap = &config.capabilities[0];
        let json = to_webdriver_caps(cap, CloudProvider::BrowserStack, &config);

        assert_eq!(json["browserName"], "Chrome");
        assert!(json.get("bstack:options").is_some());
    }

    #[test]
    fn saucelabs_capabilities() {
        let config = CloudBrowserConfig::default();
        let cap = &config.capabilities[0];
        let json = to_webdriver_caps(cap, CloudProvider::SauceLabs, &config);

        assert_eq!(json["browserName"], "Chrome");
        assert!(json.get("sauce:options").is_some());
    }

    #[test]
    fn lambdatest_capabilities() {
        let config = CloudBrowserConfig::default();
        let cap = &config.capabilities[0];
        let json = to_webdriver_caps(cap, CloudProvider::LambdaTest, &config);

        assert_eq!(json["browserName"], "Chrome");
        assert!(json.get("LT:Options").is_some());
    }

    #[test]
    fn test_matrix_generation() {
        let urls = vec!["https://example.com".into()];
        let viewports = viewport_presets();
        let caps = default_capabilities();

        let matrix = generate_test_matrix(&urls, &viewports, &caps);
        assert!(!matrix.is_empty());

        // Mobile viewports should only pair with mobile capabilities
        for entry in &matrix {
            if entry.viewport.category == ViewportCategory::Mobile {
                let is_mobile_cap = matches!(entry.capability.os, Os::iOS | Os::Android);
                assert!(is_mobile_cap, "Mobile viewport should only pair with mobile cap");
            }
        }
    }

    #[test]
    fn hub_url_generation() {
        let config = CloudBrowserConfig {
            provider: CloudProvider::BrowserStack,
            username: Some("user".into()),
            access_key: Some("key123".into()),
            ..Default::default()
        };

        let url = config.hub_url();
        assert!(url.contains("browserstack.com"));
        assert!(url.contains("user"));
        assert!(url.contains("key123"));
    }

    #[test]
    fn is_configured_check() {
        let mut config = CloudBrowserConfig::default();
        assert!(!config.is_configured());

        config.username = Some("user".into());
        config.access_key = Some("key".into());
        assert!(config.is_configured());
    }
}
