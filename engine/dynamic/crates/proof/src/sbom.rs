//! SBOM (Software Bill of Materials) generation.
//!
//! Produces CycloneDX 1.5 JSON format from parsed dependency manifests.
//! Supports all ecosystems: crates.io, npm, PyPI, Go, Maven, Ruby, PHP.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Sbom {
    pub format: &'static str,
    pub spec_version: &'static str,
    pub version: u32,
    pub metadata: SbomMetadata,
    pub components: Vec<SbomComponent>,
    pub dependencies: Vec<SbomDependency>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SbomMetadata {
    pub timestamp: String,
    pub tools: Vec<SbomTool>,
    pub component: Option<SbomComponent>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SbomTool {
    pub vendor: String,
    pub name: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SbomComponent {
    #[serde(rename = "type")]
    pub component_type: String,
    pub name: String,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub purl: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub licenses: Vec<SbomLicense>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ecosystem: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SbomLicense {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SbomDependency {
    #[serde(rename = "ref")]
    pub dep_ref: String,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub depends_on: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct DepInput {
    pub name: String,
    pub version: String,
    pub ecosystem: String,
    pub dev_only: bool,
    pub license: Option<String>,
}

/// Generate a CycloneDX 1.5 SBOM from parsed dependencies.
pub fn generate_sbom(
    project_name: &str,
    project_version: &str,
    deps: &[DepInput],
) -> Sbom {
    let timestamp = chrono_now();

    let root_component = SbomComponent {
        component_type: "application".to_string(),
        name: project_name.to_string(),
        version: project_version.to_string(),
        purl: None,
        scope: None,
        licenses: Vec::new(),
        ecosystem: None,
    };

    let mut components = Vec::new();
    let mut dep_refs = Vec::new();

    for dep in deps {
        let purl = make_purl(&dep.ecosystem, &dep.name, &dep.version);
        let scope = if dep.dev_only { "optional" } else { "required" };

        let licenses = dep.license.as_ref().map_or(Vec::new(), |l| {
            l.split(" OR ")
                .chain(l.split('/'))
                .take(3)
                .map(|id| SbomLicense { id: id.trim().to_string() })
                .collect()
        });

        components.push(SbomComponent {
            component_type: "library".to_string(),
            name: dep.name.clone(),
            version: dep.version.clone(),
            purl: Some(purl.clone()),
            scope: Some(scope.to_string()),
            licenses,
            ecosystem: Some(dep.ecosystem.clone()),
        });

        dep_refs.push(purl);
    }

    let dependencies = vec![SbomDependency {
        dep_ref: format!("{}@{}", project_name, project_version),
        depends_on: dep_refs,
    }];

    Sbom {
        format: "CycloneDX",
        spec_version: "1.5",
        version: 1,
        metadata: SbomMetadata {
            timestamp,
            tools: vec![SbomTool {
                vendor: "wrkr".to_string(),
                name: "wrkr".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
            }],
            component: Some(root_component),
        },
        components,
        dependencies,
    }
}

fn make_purl(ecosystem: &str, name: &str, version: &str) -> String {
    let pkg_type = match ecosystem {
        "crates.io" => "cargo",
        "npm" => "npm",
        "PyPI" | "pypi" => "pypi",
        "Go" | "go" => "golang",
        "Maven" | "maven" => "maven",
        "RubyGems" | "rubygems" => "gem",
        "Packagist" | "packagist" => "composer",
        "NuGet" | "nuget" => "nuget",
        other => other,
    };

    if name.contains('/') && pkg_type == "maven" {
        let parts: Vec<&str> = name.splitn(2, '/').collect();
        format!("pkg:{}/{}@{}", pkg_type, parts.join("/"), version)
    } else if name.starts_with('@') && pkg_type == "npm" {
        format!("pkg:{}/{}@{}", pkg_type, name, version)
    } else {
        format!("pkg:{}/{}@{}", pkg_type, name, version)
    }
}

fn chrono_now() -> String {
    let dur = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let days = secs / 86400;
    let time_of_day = secs % 86400;
    let hours = time_of_day / 3600;
    let minutes = (time_of_day % 3600) / 60;
    let seconds = time_of_day % 60;

    let (year, month, day) = days_to_date(days);
    format!("{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z", year, month, day, hours, minutes, seconds)
}

fn days_to_date(days: u64) -> (u64, u64, u64) {
    let mut y = 1970;
    let mut remaining = days;
    loop {
        let days_in_year = if is_leap(y) { 366 } else { 365 };
        if remaining < days_in_year { break; }
        remaining -= days_in_year;
        y += 1;
    }
    let months = if is_leap(y) {
        [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    } else {
        [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
    };
    let mut m = 0;
    for (i, &days_in_month) in months.iter().enumerate() {
        if remaining < days_in_month { m = i + 1; break; }
        remaining -= days_in_month;
    }
    if m == 0 { m = 12; }
    (y, m as u64, remaining + 1)
}

fn is_leap(y: u64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0)
}

/// Extract license from Cargo.toml content.
pub fn extract_cargo_licenses(content: &str) -> HashMap<String, String> {
    let mut result = HashMap::new();
    let Ok(table) = content.parse::<toml::Table>() else { return result };

    if let Some(toml::Value::Table(deps)) = table.get("dependencies") {
        for (name, val) in deps {
            if let toml::Value::Table(t) = val {
                if let Some(license) = t.get("license").and_then(|v| v.as_str()) {
                    result.insert(name.clone(), license.to_string());
                }
            }
        }
    }
    result
}

/// Extract license from package.json content.
///
/// The top-level `license` field applies to the package itself (`_self`).
/// Per-dependency licenses are not available from package.json alone;
/// they would require reading each `node_modules/<pkg>/package.json`.
/// This function only returns licenses it can actually determine.
pub fn extract_npm_licenses(content: &str) -> HashMap<String, String> {
    let mut result = HashMap::new();
    let Ok(val) = serde_json::from_str::<serde_json::Value>(content) else { return result };

    if let Some(license) = val.get("license").and_then(|v| v.as_str()) {
        if !license.is_empty() {
            result.insert("_self".to_string(), license.to_string());
        }
    }

    result
}

/// License risk classification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum LicenseRisk {
    Low,
    Medium,
    High,
    Unknown,
}

/// Classify a license identifier by risk level for commercial use.
pub fn classify_license_risk(spdx_id: &str) -> LicenseRisk {
    let id = spdx_id.to_uppercase();
    match id.as_str() {
        "MIT" | "ISC" | "BSD-2-CLAUSE" | "BSD-3-CLAUSE" | "APACHE-2.0"
        | "UNLICENSE" | "CC0-1.0" | "0BSD" | "ZLIB" | "WTFPL"
        | "BSL-1.0" => LicenseRisk::Low,

        "MPL-2.0" | "LGPL-2.1" | "LGPL-3.0" | "LGPL-2.1-ONLY"
        | "LGPL-3.0-ONLY" | "EPL-2.0" | "CDDL-1.0" | "EUPL-1.2"
        | "ARTISTIC-2.0" => LicenseRisk::Medium,

        "GPL-2.0" | "GPL-3.0" | "GPL-2.0-ONLY" | "GPL-3.0-ONLY"
        | "AGPL-3.0" | "AGPL-3.0-ONLY" | "GPL-2.0-OR-LATER"
        | "GPL-3.0-OR-LATER" | "SSPL-1.0" | "BUSL-1.1"
        | "CC-BY-SA-4.0" | "CC-BY-NC-4.0" => LicenseRisk::High,

        _ => LicenseRisk::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_basic_sbom() {
        let deps = vec![
            DepInput {
                name: "serde".to_string(),
                version: "1.0.228".to_string(),
                ecosystem: "crates.io".to_string(),
                dev_only: false,
                license: Some("MIT OR Apache-2.0".to_string()),
            },
            DepInput {
                name: "tokio".to_string(),
                version: "1.49.0".to_string(),
                ecosystem: "crates.io".to_string(),
                dev_only: false,
                license: Some("MIT".to_string()),
            },
        ];

        let sbom = generate_sbom("wrkr", "0.1.0", &deps);
        assert_eq!(sbom.format, "CycloneDX");
        assert_eq!(sbom.spec_version, "1.5");
        assert_eq!(sbom.components.len(), 2);
        assert!(sbom.components[0].purl.as_ref().unwrap().starts_with("pkg:cargo/"));
        assert!(!sbom.components[0].licenses.is_empty());
    }

    #[test]
    fn purl_formats() {
        assert_eq!(make_purl("npm", "express", "4.18.0"), "pkg:npm/express@4.18.0");
        assert_eq!(make_purl("npm", "@types/node", "20.0.0"), "pkg:npm/@types/node@20.0.0");
        assert_eq!(make_purl("crates.io", "serde", "1.0"), "pkg:cargo/serde@1.0");
        assert_eq!(make_purl("PyPI", "flask", "3.0"), "pkg:pypi/flask@3.0");
        assert_eq!(make_purl("Go", "github.com/gin-gonic/gin", "v1.9"), "pkg:golang/github.com/gin-gonic/gin@v1.9");
    }

    #[test]
    fn license_risk_classification() {
        assert_eq!(classify_license_risk("MIT"), LicenseRisk::Low);
        assert_eq!(classify_license_risk("Apache-2.0"), LicenseRisk::Low);
        assert_eq!(classify_license_risk("LGPL-3.0"), LicenseRisk::Medium);
        assert_eq!(classify_license_risk("GPL-3.0"), LicenseRisk::High);
        assert_eq!(classify_license_risk("AGPL-3.0"), LicenseRisk::High);
        assert_eq!(classify_license_risk("Proprietary"), LicenseRisk::Unknown);
    }
}
