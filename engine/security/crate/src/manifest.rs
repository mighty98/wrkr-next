use anyhow::{Context, Result};
use std::path::Path;

/// A project dependency extracted from a manifest file.
#[derive(Debug, Clone)]
pub struct Dependency {
    pub name: String,
    pub version: String,
    pub ecosystem: String,
    pub manifest_file: String,
    pub dev_only: bool,
}

/// Parse a dependency manifest file and return its dependencies.
/// Supports: Cargo.toml, package.json, requirements.txt, go.mod
pub fn parse_manifest(path: &Path, content: &str) -> Result<Vec<Dependency>> {
    let filename = path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let manifest_file = path.to_string_lossy().to_string();

    match filename {
        "Cargo.toml" => parse_cargo_toml(content, &manifest_file),
        "package.json" => parse_package_json(content, &manifest_file),
        "requirements.txt" => parse_requirements_txt(content, &manifest_file),
        "go.mod" => parse_go_mod(content, &manifest_file),
        "Pipfile" => parse_pipfile(content, &manifest_file),
        "pom.xml" => parse_pom_xml(content, &manifest_file),
        "Gemfile" => parse_gemfile(content, &manifest_file),
        "composer.json" => parse_composer_json(content, &manifest_file),
        "build.gradle" | "build.gradle.kts" => parse_gradle(content, &manifest_file),
        "pyproject.toml" => parse_pyproject_toml(content, &manifest_file),
        _ => Ok(Vec::new()),
    }
}

/// Returns true if the filename is a recognized dependency manifest.
pub fn is_manifest(path: &Path) -> bool {
    let filename = path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    matches!(filename,
        "Cargo.toml" | "package.json" | "requirements.txt" | "go.mod" | "Pipfile"
        | "pom.xml" | "Gemfile" | "composer.json" | "build.gradle" | "build.gradle.kts"
        | "pyproject.toml"
    )
}

fn parse_cargo_toml(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let table: toml::Table = content.parse()
        .context("invalid Cargo.toml")?;

    let mut deps = Vec::new();

    for (section, dev_only) in [("dependencies", false), ("dev-dependencies", true)] {
        if let Some(toml::Value::Table(section_table)) = table.get(section) {
            for (name, val) in section_table {
                let version = extract_cargo_version(val);
                deps.push(Dependency {
                    name: name.clone(),
                    version,
                    ecosystem: "crates.io".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only,
                });
            }
        }
    }

    Ok(deps)
}

fn extract_cargo_version(val: &toml::Value) -> String {
    match val {
        toml::Value::String(s) => s.clone(),
        toml::Value::Table(t) => {
            t.get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("*")
                .to_string()
        }
        _ => "*".to_string(),
    }
}

fn parse_package_json(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let val: serde_json::Value = serde_json::from_str(content)
        .context("invalid package.json")?;

    let mut deps = Vec::new();

    for (field, dev_only) in [("dependencies", false), ("devDependencies", true)] {
        if let Some(obj) = val.get(field).and_then(|v| v.as_object()) {
            for (name, ver) in obj {
                deps.push(Dependency {
                    name: name.clone(),
                    version: ver.as_str().unwrap_or("*").to_string(),
                    ecosystem: "npm".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only,
                });
            }
        }
    }

    Ok(deps)
}

fn parse_requirements_txt(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let mut deps = Vec::new();

    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('-') {
            continue;
        }

        // Formats: package==1.0.0, package>=1.0.0, package~=1.0.0, package
        let (name, version) = if let Some(idx) = line.find("==") {
            (&line[..idx], line[idx + 2..].trim().to_string())
        } else if let Some(idx) = line.find(">=") {
            (&line[..idx], line[idx + 2..].trim().to_string())
        } else if let Some(idx) = line.find("~=") {
            (&line[..idx], line[idx + 2..].trim().to_string())
        } else if let Some(idx) = line.find("<=") {
            (&line[..idx], line[idx + 2..].trim().to_string())
        } else if let Some(idx) = line.find("!=") {
            (&line[..idx], line[idx + 2..].trim().to_string())
        } else {
            (line, "*".to_string())
        };

        let name = name.trim();
        if !name.is_empty() && name.chars().next().map_or(false, |c| c.is_alphabetic()) {
            deps.push(Dependency {
                name: name.to_string(),
                version,
                ecosystem: "PyPI".to_string(),
                manifest_file: manifest_file.to_string(),
                dev_only: false,
            });
        }
    }

    Ok(deps)
}

fn parse_go_mod(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let mut deps = Vec::new();
    let mut in_require = false;

    for line in content.lines() {
        let line = line.trim();

        if line.starts_with("require (") || line == "require (" {
            in_require = true;
            continue;
        }
        if line == ")" {
            in_require = false;
            continue;
        }

        // Single-line require
        if line.starts_with("require ") && !line.contains('(') {
            let rest = line.strip_prefix("require ").unwrap_or("").trim();
            if let Some((name, version)) = parse_go_dep(rest) {
                deps.push(Dependency {
                    name,
                    version,
                    ecosystem: "Go".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only: false,
                });
            }
            continue;
        }

        if in_require {
            if let Some((name, version)) = parse_go_dep(line) {
                deps.push(Dependency {
                    name,
                    version,
                    ecosystem: "Go".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only: false,
                });
            }
        }
    }

    Ok(deps)
}

fn parse_go_dep(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with("//") {
        return None;
    }
    // Format: github.com/user/repo v1.2.3 [// indirect]
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() >= 2 {
        Some((parts[0].to_string(), parts[1].to_string()))
    } else if parts.len() == 1 {
        Some((parts[0].to_string(), "*".to_string()))
    } else {
        None
    }
}

fn parse_pipfile(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let table: toml::Table = content.parse()
        .context("invalid Pipfile")?;

    let mut deps = Vec::new();

    for (section, dev_only) in [("packages", false), ("dev-packages", true)] {
        if let Some(toml::Value::Table(section_table)) = table.get(section) {
            for (name, val) in section_table {
                let version = match val {
                    toml::Value::String(s) => s.clone(),
                    _ => "*".to_string(),
                };
                deps.push(Dependency {
                    name: name.clone(),
                    version,
                    ecosystem: "PyPI".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only,
                });
            }
        }
    }

    Ok(deps)
}

fn parse_pom_xml(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let mut deps = Vec::new();
    let mut in_dependency = false;
    let mut group_id = String::new();
    let mut artifact_id = String::new();
    let mut version = String::new();
    let mut scope = String::new();

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed == "<dependency>" { in_dependency = true; group_id.clear(); artifact_id.clear(); version.clear(); scope.clear(); }
        else if trimmed == "</dependency>" {
            if in_dependency && !artifact_id.is_empty() {
                let name = if group_id.is_empty() { artifact_id.clone() } else { format!("{}:{}", group_id, artifact_id) };
                deps.push(Dependency {
                    name,
                    version: if version.is_empty() { "*".to_string() } else { version.clone() },
                    ecosystem: "Maven".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only: scope == "test",
                });
            }
            in_dependency = false;
        } else if in_dependency {
            if let Some(val) = extract_xml_value(trimmed, "groupId") { group_id = val; }
            if let Some(val) = extract_xml_value(trimmed, "artifactId") { artifact_id = val; }
            if let Some(val) = extract_xml_value(trimmed, "version") { version = val; }
            if let Some(val) = extract_xml_value(trimmed, "scope") { scope = val; }
        }
    }
    Ok(deps)
}

fn extract_xml_value(line: &str, tag: &str) -> Option<String> {
    let open = format!("<{}>", tag);
    let close = format!("</{}>", tag);
    if let Some(start) = line.find(&open) {
        if let Some(end) = line.find(&close) {
            let val_start = start + open.len();
            if val_start < end {
                return Some(line[val_start..end].to_string());
            }
        }
    }
    None
}

fn parse_gemfile(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let mut deps = Vec::new();
    let mut in_group_test = false;

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('#') || trimmed.is_empty() { continue; }

        if trimmed.starts_with("group :test") || trimmed.starts_with("group :development") {
            in_group_test = true;
            continue;
        }
        if trimmed == "end" { in_group_test = false; continue; }

        if trimmed.starts_with("gem ") || trimmed.starts_with("gem(") {
            let rest = trimmed.strip_prefix("gem ").or_else(|| trimmed.strip_prefix("gem(")).unwrap_or("");
            let parts: Vec<&str> = rest.split(',').collect();
            if let Some(name_part) = parts.first() {
                let name = name_part.trim().trim_matches('\'').trim_matches('"').trim_matches(')');
                let version = parts.get(1)
                    .map(|v| v.trim().trim_matches('\'').trim_matches('"').trim_matches(')').to_string())
                    .unwrap_or_else(|| "*".to_string());
                if !name.is_empty() {
                    deps.push(Dependency {
                        name: name.to_string(),
                        version,
                        ecosystem: "RubyGems".to_string(),
                        manifest_file: manifest_file.to_string(),
                        dev_only: in_group_test,
                    });
                }
            }
        }
    }
    Ok(deps)
}

fn parse_composer_json(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let val: serde_json::Value = serde_json::from_str(content)
        .context("invalid composer.json")?;
    let mut deps = Vec::new();

    for (field, dev_only) in [("require", false), ("require-dev", true)] {
        if let Some(obj) = val.get(field).and_then(|v| v.as_object()) {
            for (name, ver) in obj {
                if name == "php" || name.starts_with("ext-") { continue; }
                deps.push(Dependency {
                    name: name.clone(),
                    version: ver.as_str().unwrap_or("*").to_string(),
                    ecosystem: "Packagist".to_string(),
                    manifest_file: manifest_file.to_string(),
                    dev_only,
                });
            }
        }
    }
    Ok(deps)
}

fn parse_gradle(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let mut deps = Vec::new();
    let dep_prefixes = [
        "implementation", "api", "compile", "runtimeOnly",
        "testImplementation", "testCompile", "testRuntimeOnly",
        "compileOnly", "annotationProcessor",
    ];

    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("//") { continue; }

        for prefix in &dep_prefixes {
            if trimmed.starts_with(prefix) {
                let rest = trimmed[prefix.len()..].trim();
                let rest = rest.trim_start_matches('(').trim_end_matches(')');
                let rest = rest.trim().trim_matches('"').trim_matches('\'');

                let parts: Vec<&str> = rest.split(':').collect();
                if parts.len() >= 2 {
                    let group = parts[0];
                    let artifact = parts[1];
                    let version = parts.get(2).copied().unwrap_or("*");
                    let name = format!("{}:{}", group, artifact);
                    let dev_only = prefix.starts_with("test");
                    deps.push(Dependency {
                        name,
                        version: version.to_string(),
                        ecosystem: "Maven".to_string(),
                        manifest_file: manifest_file.to_string(),
                        dev_only,
                    });
                }
                break;
            }
        }
    }
    Ok(deps)
}

fn parse_pyproject_toml(content: &str, manifest_file: &str) -> Result<Vec<Dependency>> {
    let table: toml::Table = content.parse().context("invalid pyproject.toml")?;
    let mut deps = Vec::new();

    if let Some(project) = table.get("project").and_then(|v| v.as_table()) {
        if let Some(dep_list) = project.get("dependencies").and_then(|v| v.as_array()) {
            for dep in dep_list {
                if let Some(s) = dep.as_str() {
                    let (name, version) = parse_pep508(s);
                    deps.push(Dependency {
                        name, version,
                        ecosystem: "PyPI".to_string(),
                        manifest_file: manifest_file.to_string(),
                        dev_only: false,
                    });
                }
            }
        }

        if let Some(optional) = project.get("optional-dependencies").and_then(|v| v.as_table()) {
            for (group, dep_list) in optional {
                let dev = group == "dev" || group == "test";
                if let Some(arr) = dep_list.as_array() {
                    for dep in arr {
                        if let Some(s) = dep.as_str() {
                            let (name, version) = parse_pep508(s);
                            deps.push(Dependency {
                                name, version,
                                ecosystem: "PyPI".to_string(),
                                manifest_file: manifest_file.to_string(),
                                dev_only: dev,
                            });
                        }
                    }
                }
            }
        }
    }

    if let Some(poetry) = table.get("tool").and_then(|v| v.get("poetry")) {
        for (section, dev_only) in [("dependencies", false), ("dev-dependencies", true)] {
            if let Some(dep_table) = poetry.get(section).and_then(|v| v.as_table()) {
                for (name, val) in dep_table {
                    if name == "python" { continue; }
                    let version = match val {
                        toml::Value::String(s) => s.clone(),
                        toml::Value::Table(t) => t.get("version").and_then(|v| v.as_str()).unwrap_or("*").to_string(),
                        _ => "*".to_string(),
                    };
                    deps.push(Dependency {
                        name: name.clone(), version,
                        ecosystem: "PyPI".to_string(),
                        manifest_file: manifest_file.to_string(),
                        dev_only,
                    });
                }
            }
        }
    }

    Ok(deps)
}

fn parse_pep508(spec: &str) -> (String, String) {
    let spec = spec.trim();
    if let Some(idx) = spec.find(|c: char| c == '>' || c == '<' || c == '=' || c == '~' || c == '!' || c == '[') {
        let name = spec[..idx].trim().to_string();
        let rest = spec[idx..].trim_start_matches('[');
        let version = if let Some(bracket_end) = rest.find(']') {
            rest[bracket_end + 1..].trim().to_string()
        } else {
            rest.trim_start_matches("==").trim_start_matches(">=").trim_start_matches("~=").to_string()
        };
        (name, if version.is_empty() { "*".to_string() } else { version })
    } else {
        (spec.to_string(), "*".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn is_manifest_detection() {
        assert!(is_manifest(Path::new("Cargo.toml")));
        assert!(is_manifest(Path::new("path/to/package.json")));
        assert!(is_manifest(Path::new("requirements.txt")));
        assert!(is_manifest(Path::new("go.mod")));
        assert!(is_manifest(Path::new("Pipfile")));
        assert!(!is_manifest(Path::new("README.md")));
        assert!(!is_manifest(Path::new("random.txt")));
    }

    #[test]
    fn cargo_toml() {
        let content = "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n\n\
                        [dependencies]\n\
                        serde = { version = \"1.0.228\", features = [\"derive\"] }\n\
                        tokio = \"1.49.0\"\n\
                        reqwest = { version = \"0.13.2\", features = [\"json\"] }\n\n\
                        [dev-dependencies]\n\
                        pretty_assertions = \"1.4.1\"\n";
        let deps = parse_cargo_toml(content, "Cargo.toml").unwrap();
        assert_eq!(deps.len(), 4);
        assert_eq!(deps[0].ecosystem, "crates.io");

        let serde = deps.iter().find(|d| d.name == "serde").unwrap();
        assert_eq!(serde.version, "1.0.228");
        assert!(!serde.dev_only);

        let pa = deps.iter().find(|d| d.name == "pretty_assertions").unwrap();
        assert!(pa.dev_only);
    }

    #[test]
    fn package_json() {
        let content = r#"{
            "name": "mcp-server",
            "dependencies": {
                "@modelcontextprotocol/sdk": "^1.0.0",
                "zod": "^3.0.0"
            },
            "devDependencies": {
                "jest": "^29.0.0"
            }
        }"#;
        let deps = parse_package_json(content, "package.json").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].ecosystem, "npm");
        let jest = deps.iter().find(|d| d.name == "jest").unwrap();
        assert!(jest.dev_only);
    }

    #[test]
    fn requirements_txt() {
        let content = "# Dependencies\nrequests==2.31.0\nflask>=2.0.0\nnumpy\n";
        let deps = parse_requirements_txt(content, "requirements.txt").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].name, "requests");
        assert_eq!(deps[0].version, "2.31.0");
        assert_eq!(deps[1].version, "2.0.0");
        assert_eq!(deps[2].version, "*");
    }

    #[test]
    fn go_mod() {
        let content = r#"
module github.com/user/project

go 1.21

require (
    github.com/gin-gonic/gin v1.9.1
    github.com/lib/pq v1.10.9
)

require (
    github.com/stretchr/testify v1.8.4 // indirect
)
"#;
        let deps = parse_go_mod(content, "go.mod").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].name, "github.com/gin-gonic/gin");
        assert_eq!(deps[0].version, "v1.9.1");
    }

    #[test]
    fn pom_xml() {
        let content = r#"<project>
  <dependencies>
    <dependency>
      <groupId>org.springframework</groupId>
      <artifactId>spring-core</artifactId>
      <version>5.3.0</version>
    </dependency>
    <dependency>
      <groupId>junit</groupId>
      <artifactId>junit</artifactId>
      <version>4.13</version>
      <scope>test</scope>
    </dependency>
  </dependencies>
</project>"#;
        let deps = parse_pom_xml(content, "pom.xml").unwrap();
        assert_eq!(deps.len(), 2);
        assert_eq!(deps[0].name, "org.springframework:spring-core");
        assert_eq!(deps[0].version, "5.3.0");
        assert!(!deps[0].dev_only);
        assert!(deps[1].dev_only);
    }

    #[test]
    fn gemfile() {
        let content = r#"
source 'https://rubygems.org'
gem 'rails', '~> 7.0'
gem 'pg'

group :test do
  gem 'rspec', '~> 3.0'
end
"#;
        let deps = parse_gemfile(content, "Gemfile").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].name, "rails");
        assert!(!deps[0].dev_only);
        assert!(deps[2].dev_only);
    }

    #[test]
    fn composer_json() {
        let content = r#"{
            "require": {
                "php": "^8.1",
                "laravel/framework": "^10.0",
                "ext-json": "*"
            },
            "require-dev": {
                "phpunit/phpunit": "^10.0"
            }
        }"#;
        let deps = parse_composer_json(content, "composer.json").unwrap();
        assert_eq!(deps.len(), 2);
        assert_eq!(deps[0].name, "laravel/framework");
        assert_eq!(deps[0].ecosystem, "Packagist");
        assert!(deps[1].dev_only);
    }

    #[test]
    fn gradle_build() {
        let content = r#"
dependencies {
    implementation 'org.springframework:spring-core:5.3.0'
    testImplementation 'junit:junit:4.13'
    api "com.google.guava:guava:31.0"
}
"#;
        let deps = parse_gradle(content, "build.gradle").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].name, "org.springframework:spring-core");
        assert!(!deps[0].dev_only);
        assert!(deps[1].dev_only);
    }

    #[test]
    fn pyproject_toml() {
        let content = r#"
[project]
name = "myproject"
dependencies = [
    "flask>=2.0",
    "requests",
]

[project.optional-dependencies]
dev = ["pytest>=7.0"]
"#;
        let deps = parse_pyproject_toml(content, "pyproject.toml").unwrap();
        assert_eq!(deps.len(), 3);
        assert_eq!(deps[0].name, "flask");
        assert!(!deps[0].dev_only);
        assert!(deps[2].dev_only);
    }

    #[test]
    fn new_manifests_detected() {
        assert!(is_manifest(Path::new("pom.xml")));
        assert!(is_manifest(Path::new("Gemfile")));
        assert!(is_manifest(Path::new("composer.json")));
        assert!(is_manifest(Path::new("build.gradle")));
        assert!(is_manifest(Path::new("pyproject.toml")));
    }
}
