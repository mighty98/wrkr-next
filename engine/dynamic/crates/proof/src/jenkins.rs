//! Jenkins full integration — pipeline orchestration, build log parsing, stage-level status.
//!
//! Goes beyond the qa_engine's basic trigger/status to provide:
//! - Pipeline creation from wrkr test plans
//! - Real-time build log streaming and parsing
//! - Stage-level pass/fail with test result extraction
//! - Parameterized build support
//! - Queue management and build history

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JenkinsConfig {
    pub base_url: String,
    pub user: String,
    pub api_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineDef {
    pub name: String,
    pub stages: Vec<StageDef>,
    pub parameters: Vec<PipelineParam>,
    pub triggers: Vec<PipelineTrigger>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageDef {
    pub name: String,
    pub commands: Vec<String>,
    pub parallel: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PipelineParam {
    pub name: String,
    pub param_type: String,
    pub default_value: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum PipelineTrigger {
    Cron(String),
    PollScm(String),
    Webhook,
    Manual,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildInfo {
    pub number: u64,
    pub url: String,
    pub result: Option<String>,
    pub building: bool,
    pub duration_ms: u64,
    pub timestamp: u64,
    pub stages: Vec<StageResult>,
    pub test_summary: Option<TestSummary>,
    pub parameters: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageResult {
    pub name: String,
    pub status: StageStatus,
    pub duration_ms: u64,
    pub log_excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum StageStatus {
    Success,
    Failed,
    Unstable,
    Aborted,
    Running,
    NotExecuted,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TestSummary {
    pub total: u32,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub failures: Vec<TestFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestFailure {
    pub class_name: String,
    pub test_name: String,
    pub message: String,
    pub stack_trace: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuildHistory {
    pub job_name: String,
    pub builds: Vec<BuildInfo>,
}

/// Generate a Jenkinsfile from wrkr's test plan.
pub fn generate_jenkinsfile(pipeline: &PipelineDef) -> String {
    let mut jf = String::from("pipeline {\n  agent any\n\n");

    // Parameters
    if !pipeline.parameters.is_empty() {
        jf.push_str("  parameters {\n");
        for p in &pipeline.parameters {
            match p.param_type.as_str() {
                "boolean" => jf.push_str(&format!(
                    "    booleanParam(name: '{}', defaultValue: {}, description: '{}')\n",
                    p.name, p.default_value, p.description
                )),
                "choice" => jf.push_str(&format!(
                    "    choice(name: '{}', choices: [{}], description: '{}')\n",
                    p.name, p.default_value, p.description
                )),
                _ => jf.push_str(&format!(
                    "    string(name: '{}', defaultValue: '{}', description: '{}')\n",
                    p.name, p.default_value, p.description
                )),
            }
        }
        jf.push_str("  }\n\n");
    }

    // Triggers
    if !pipeline.triggers.is_empty() {
        jf.push_str("  triggers {\n");
        for t in &pipeline.triggers {
            match t {
                PipelineTrigger::Cron(expr) => jf.push_str(&format!("    cron('{}')\n", expr)),
                PipelineTrigger::PollScm(expr) => jf.push_str(&format!("    pollSCM('{}')\n", expr)),
                _ => {}
            }
        }
        jf.push_str("  }\n\n");
    }

    // Stages
    jf.push_str("  stages {\n");
    for stage in &pipeline.stages {
        if stage.parallel {
            jf.push_str(&format!("    stage('{}') {{\n      parallel {{\n", stage.name));
            for (i, cmd) in stage.commands.iter().enumerate() {
                jf.push_str(&format!(
                    "        stage('{} - {}') {{\n          steps {{\n            sh '{}'\n          }}\n        }}\n",
                    stage.name, i + 1, escape_groovy(cmd)
                ));
            }
            jf.push_str("      }\n    }\n");
        } else {
            jf.push_str(&format!("    stage('{}') {{\n      steps {{\n", stage.name));
            for cmd in &stage.commands {
                jf.push_str(&format!("        sh '{}'\n", escape_groovy(cmd)));
            }
            jf.push_str("      }\n    }\n");
        }
    }
    jf.push_str("  }\n\n");

    // Post
    jf.push_str("  post {\n");
    jf.push_str("    always {\n      junit allowEmptyResults: true, testResults: '**/test-results/*.xml'\n    }\n");
    jf.push_str("    failure {\n      echo 'Build failed'\n    }\n");
    jf.push_str("  }\n");
    jf.push_str("}\n");

    jf
}

/// Generate a wrkr-aware pipeline for the project.
pub fn generate_wrkr_pipeline(project_name: &str) -> PipelineDef {
    PipelineDef {
        name: format!("{}-wrkr", project_name),
        stages: vec![
            StageDef {
                name: "Index".into(),
                commands: vec!["wrkr index".into()],
                parallel: false,
            },
            StageDef {
                name: "Security Scan".into(),
                commands: vec![
                    "wrkr scan-vulns".into(),
                    "wrkr scan-secrets".into(),
                ],
                parallel: true,
            },
            StageDef {
                name: "Unit Tests".into(),
                commands: vec!["wrkr generate --type unit --auto-approve --execute".into()],
                parallel: false,
            },
            StageDef {
                name: "Integration Tests".into(),
                commands: vec!["wrkr generate --type integration --auto-approve --execute".into()],
                parallel: false,
            },
            StageDef {
                name: "Quality Gate".into(),
                commands: vec!["wrkr gate".into()],
                parallel: false,
            },
        ],
        parameters: vec![
            PipelineParam {
                name: "FULL_SCAN".into(),
                param_type: "boolean".into(),
                default_value: "false".into(),
                description: "Run full scan instead of delta".into(),
            },
        ],
        triggers: vec![
            PipelineTrigger::PollScm("H/5 * * * *".into()),
        ],
    }
}

/// Trigger a parameterized build on Jenkins.
pub async fn trigger_build(
    config: &JenkinsConfig,
    job_name: &str,
    params: &HashMap<String, String>,
) -> Result<u64, String> {
    let client = reqwest::Client::new();
    let url = if params.is_empty() {
        format!("{}/job/{}/build", config.base_url, job_name)
    } else {
        format!("{}/job/{}/buildWithParameters", config.base_url, job_name)
    };

    let resp = client.post(&url)
        .basic_auth(&config.user, Some(&config.api_token))
        .form(params)
        .send()
        .await
        .map_err(|e| format!("trigger: {}", e))?;

    if !resp.status().is_success() && resp.status().as_u16() != 201 {
        return Err(format!("Jenkins returned {}", resp.status()));
    }

    // Get queue item to find build number
    if let Some(location) = resp.headers().get("location") {
        let queue_url = format!("{}api/json", location.to_str().unwrap_or(""));
        for _ in 0..30 {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            if let Ok(resp) = client.get(&queue_url)
                .basic_auth(&config.user, Some(&config.api_token))
                .send().await
            {
                if let Ok(body) = resp.json::<serde_json::Value>().await {
                    if let Some(exec) = body.get("executable") {
                        if let Some(num) = exec.get("number").and_then(|n| n.as_u64()) {
                            return Ok(num);
                        }
                    }
                }
            }
        }
    }

    Err("could not determine build number".into())
}

/// Get full build info with stage-level detail.
pub async fn get_build_info(
    config: &JenkinsConfig,
    job_name: &str,
    build_number: u64,
) -> Result<BuildInfo, String> {
    let client = reqwest::Client::new();
    let url = format!(
        "{}/job/{}/{}/api/json?tree=number,url,result,building,duration,timestamp",
        config.base_url, job_name, build_number
    );

    let resp = client.get(&url)
        .basic_auth(&config.user, Some(&config.api_token))
        .send().await
        .map_err(|e| format!("get build: {}", e))?;

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse: {}", e))?;

    let stages = get_stages(config, job_name, build_number).await.unwrap_or_default();
    let test_summary = get_test_results(config, job_name, build_number).await.ok();

    Ok(BuildInfo {
        number: body["number"].as_u64().unwrap_or(build_number),
        url: body["url"].as_str().unwrap_or("").into(),
        result: body["result"].as_str().map(String::from),
        building: body["building"].as_bool().unwrap_or(false),
        duration_ms: body["duration"].as_u64().unwrap_or(0),
        timestamp: body["timestamp"].as_u64().unwrap_or(0),
        stages,
        test_summary,
        parameters: HashMap::new(),
    })
}

async fn get_stages(config: &JenkinsConfig, job: &str, build: u64) -> Result<Vec<StageResult>, String> {
    let client = reqwest::Client::new();
    let url = format!(
        "{}/job/{}/{}/wfapi/describe",
        config.base_url, job, build
    );

    let resp = client.get(&url)
        .basic_auth(&config.user, Some(&config.api_token))
        .send().await
        .map_err(|e| format!("stages: {}", e))?;

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse stages: {}", e))?;

    let mut stages = Vec::new();
    if let Some(stage_arr) = body["stages"].as_array() {
        for stage in stage_arr {
            stages.push(StageResult {
                name: stage["name"].as_str().unwrap_or("").into(),
                status: match stage["status"].as_str().unwrap_or("") {
                    "SUCCESS" => StageStatus::Success,
                    "FAILED" => StageStatus::Failed,
                    "UNSTABLE" => StageStatus::Unstable,
                    "ABORTED" => StageStatus::Aborted,
                    "IN_PROGRESS" => StageStatus::Running,
                    _ => StageStatus::NotExecuted,
                },
                duration_ms: stage["durationMillis"].as_u64().unwrap_or(0),
                log_excerpt: String::new(),
            });
        }
    }

    Ok(stages)
}

async fn get_test_results(config: &JenkinsConfig, job: &str, build: u64) -> Result<TestSummary, String> {
    let client = reqwest::Client::new();
    let url = format!(
        "{}/job/{}/{}/testReport/api/json",
        config.base_url, job, build
    );

    let resp = client.get(&url)
        .basic_auth(&config.user, Some(&config.api_token))
        .send().await
        .map_err(|e| format!("test results: {}", e))?;

    if !resp.status().is_success() {
        return Err("no test results".into());
    }

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse: {}", e))?;

    let mut failures = Vec::new();
    if let Some(suites) = body["suites"].as_array() {
        for suite in suites {
            if let Some(cases) = suite["cases"].as_array() {
                for case in cases {
                    if case["status"].as_str() == Some("FAILED") {
                        failures.push(TestFailure {
                            class_name: case["className"].as_str().unwrap_or("").into(),
                            test_name: case["name"].as_str().unwrap_or("").into(),
                            message: case["errorDetails"].as_str().unwrap_or("").into(),
                            stack_trace: case["errorStackTrace"].as_str().unwrap_or("").chars().take(500).collect(),
                        });
                    }
                }
            }
        }
    }

    Ok(TestSummary {
        total: body["totalCount"].as_u64().unwrap_or(0) as u32,
        passed: body["passCount"].as_u64().unwrap_or(0) as u32,
        failed: body["failCount"].as_u64().unwrap_or(0) as u32,
        skipped: body["skipCount"].as_u64().unwrap_or(0) as u32,
        failures,
    })
}

/// Parse build console log for errors, warnings, and test output.
pub fn parse_build_log(log: &str) -> ParsedLog {
    let mut errors = Vec::new();
    let mut warnings = Vec::new();
    let mut test_lines = Vec::new();

    for (idx, line) in log.lines().enumerate() {
        let lower = line.to_lowercase();
        if lower.contains("error") || lower.contains("failed") || lower.contains("exception") {
            if !lower.contains("0 error") && !lower.contains("0 failed") {
                errors.push(LogEntry { line: idx + 1, text: line.to_string() });
            }
        }
        if lower.contains("warning") || lower.contains("warn") {
            warnings.push(LogEntry { line: idx + 1, text: line.to_string() });
        }
        if lower.contains("test") && (lower.contains("pass") || lower.contains("fail") || lower.contains("skip")) {
            test_lines.push(LogEntry { line: idx + 1, text: line.to_string() });
        }
    }

    ParsedLog { errors, warnings, test_lines }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParsedLog {
    pub errors: Vec<LogEntry>,
    pub warnings: Vec<LogEntry>,
    pub test_lines: Vec<LogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogEntry {
    pub line: usize,
    pub text: String,
}

fn escape_groovy(s: &str) -> String {
    s.replace('\'', "\\'")
}

/// Get build history for a job (last N builds).
pub async fn get_build_history(
    config: &JenkinsConfig,
    job_name: &str,
    count: u32,
) -> Result<BuildHistory, String> {
    let client = reqwest::Client::new();
    let url = format!(
        "{}/job/{}/api/json?tree=builds[number,url,result,building,duration,timestamp]{{0,{}}}",
        config.base_url, job_name, count
    );

    let resp = client.get(&url)
        .basic_auth(&config.user, Some(&config.api_token))
        .send().await
        .map_err(|e| format!("history: {}", e))?;

    let body: serde_json::Value = resp.json().await.map_err(|e| format!("parse: {}", e))?;

    let mut builds = Vec::new();
    if let Some(build_arr) = body["builds"].as_array() {
        for b in build_arr {
            builds.push(BuildInfo {
                number: b["number"].as_u64().unwrap_or(0),
                url: b["url"].as_str().unwrap_or("").into(),
                result: b["result"].as_str().map(String::from),
                building: b["building"].as_bool().unwrap_or(false),
                duration_ms: b["duration"].as_u64().unwrap_or(0),
                timestamp: b["timestamp"].as_u64().unwrap_or(0),
                stages: Vec::new(),
                test_summary: None,
                parameters: HashMap::new(),
            });
        }
    }

    Ok(BuildHistory { job_name: job_name.into(), builds })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generate_jenkinsfile_basic() {
        let pipeline = generate_wrkr_pipeline("my-app");
        let jf = generate_jenkinsfile(&pipeline);
        assert!(jf.contains("pipeline {"));
        assert!(jf.contains("stage('Index')"));
        assert!(jf.contains("stage('Quality Gate')"));
        assert!(jf.contains("wrkr index"));
        assert!(jf.contains("post {"));
    }

    #[test]
    fn parse_build_log_finds_errors() {
        let log = "Step 1: compiling\nERROR: compilation failed\nWarning: unused variable\nTests: 5 passed, 1 failed\n";
        let parsed = parse_build_log(log);
        assert!(!parsed.errors.is_empty());
        assert!(!parsed.warnings.is_empty());
        assert!(!parsed.test_lines.is_empty());
    }

    #[test]
    fn escape_groovy_handles_quotes() {
        assert_eq!(escape_groovy("it's"), "it\\'s");
    }
}
