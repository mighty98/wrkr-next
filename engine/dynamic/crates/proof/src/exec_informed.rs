//! Execution-informed test generation.
//!
//! Instead of guessing what a function returns, we run it with sample inputs
//! in a sandbox and observe the real output. Then we write assertions based on
//! actual behavior, dramatically improving test accuracy.

use crate::harness::{run_harness, ProjectContext};
use crate::scenario::{
    Expectation, HttpExpectation, ScenarioMeta, ScenarioStep, ScenarioValue, TargetInfo, TargetKind,
    TestScenario, TestType,
};
use crate::sandbox::SandboxConfig;
use crate::seeds::SeedValue;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

/// Result of probing a function with a set of inputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeResult {
    pub function: String,
    pub file: String,
    pub inputs: Vec<ProbeInput>,
    pub outputs: Vec<ProbeOutput>,
    pub duration_ms: u64,
    pub sandbox_used: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProbeInput {
    pub args: Vec<ScenarioValue>,
    pub label: String, // "happy path", "boundary", "null input"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ProbeOutput {
    Returned {
        value: ScenarioValue,
        input_index: usize,
    },
    Threw {
        error: String,
        input_index: usize,
    },
    TimedOut { input_index: usize },
    Crashed {
        signal: String,
        input_index: usize,
    },
}

/// Configuration for execution-informed generation.
#[derive(Debug, Clone)]
pub struct ExecInformedConfig {
    pub max_probe_inputs: usize,
    pub timeout_ms: u64,
    pub use_sandbox: bool,
    pub project_root: String,
}

impl Default for ExecInformedConfig {
    fn default() -> Self {
        Self {
            max_probe_inputs: 10,
            timeout_ms: 5000,
            use_sandbox: true,
            project_root: ".".to_string(),
        }
    }
}

/// Convert ScenarioValue to SeedValue for harness execution.
fn scenario_value_to_seed(v: &ScenarioValue) -> SeedValue {
    match v {
        ScenarioValue::Int(n) => SeedValue::I64(*n),
        ScenarioValue::UInt(n) => SeedValue::U64(*n),
        ScenarioValue::Float(f) => SeedValue::F64(*f),
        ScenarioValue::String(s) => SeedValue::String(s.clone()),
        ScenarioValue::Bool(b) => SeedValue::Bool(*b),
        ScenarioValue::Null => SeedValue::Null,
        ScenarioValue::Array(items) => {
            SeedValue::Vec(items.iter().map(scenario_value_to_seed).collect())
        }
        ScenarioValue::Object(map) => {
            // Convert object to a Vec of (k,v) for representation; SeedValue has no Object
            let items: Vec<SeedValue> = map
                .iter()
                .flat_map(|(k, v)| {
                    vec![
                        SeedValue::String(k.clone()),
                        scenario_value_to_seed(v),
                    ]
                })
                .collect();
            SeedValue::Vec(items)
        }
        ScenarioValue::Expression(s) => SeedValue::String(s.clone()),
    }
}

/// Generate representative values for a type string (e.g. "i32", "String", "bool").
fn values_for_type(ty: &str) -> Vec<ScenarioValue> {
    let ty_lower = ty.to_lowercase();
    match ty_lower.as_str() {
        "i8" | "i16" | "i32" | "i64" | "isize" | "int" => vec![
            ScenarioValue::Int(0),
            ScenarioValue::Int(1),
            ScenarioValue::Int(-1),
            ScenarioValue::Int(i32::MAX as i64),
            ScenarioValue::Int(i32::MIN as i64),
        ],
        "u8" | "u16" | "u32" | "u64" | "usize" | "uint" => vec![
            ScenarioValue::UInt(0),
            ScenarioValue::UInt(1),
            ScenarioValue::UInt(u32::MAX as u64),
        ],
        "f32" | "f64" | "float" => vec![
            ScenarioValue::Float(0.0),
            ScenarioValue::Float(1.0),
            ScenarioValue::Float(-1.0),
        ],
        "bool" | "boolean" => vec![ScenarioValue::Bool(false), ScenarioValue::Bool(true)],
        "string" | "str" | "&str" => vec![
            ScenarioValue::String(String::new()),
            ScenarioValue::String("a".to_string()),
            ScenarioValue::String("hello world".to_string()),
            ScenarioValue::String("special\t\n".to_string()),
        ],
        "array" | "vec" | "list" | "[]" => vec![
            ScenarioValue::Array(vec![]),
            ScenarioValue::Array(vec![ScenarioValue::Int(1)]),
            ScenarioValue::Array(vec![
                ScenarioValue::Int(1),
                ScenarioValue::Int(2),
                ScenarioValue::Int(3),
            ]),
        ],
        _ => vec![ScenarioValue::Null, ScenarioValue::Int(0), ScenarioValue::String("".to_string())],
    }
}

/// Generate probe inputs for a function based on its signature.
pub fn generate_probe_inputs(
    _function_name: &str,
    params: &[(String, String)],
    _lang: Language,
) -> Vec<ProbeInput> {
    const MAX_COMBINATIONS: usize = 64;

    if params.is_empty() {
        return vec![ProbeInput {
            args: vec![],
            label: "no args".to_string(),
        }];
    }

    let value_sets: Vec<Vec<ScenarioValue>> = params
        .iter()
        .map(|(_, ty)| values_for_type(ty))
        .collect();

    let mut combinations: Vec<Vec<ScenarioValue>> = vec![vec![]];
    for values in &value_sets {
        let mut next = Vec::new();
        for combo in &combinations {
            for v in values {
                let mut c = combo.clone();
                c.push(v.clone());
                next.push(c);
                if next.len() >= MAX_COMBINATIONS {
                    break;
                }
            }
            if next.len() >= MAX_COMBINATIONS {
                break;
            }
        }
        combinations = next;
        if combinations.len() >= MAX_COMBINATIONS {
            break;
        }
    }

    let labels = [
        "happy path",
        "boundary",
        "zero",
        "negative",
        "empty",
        "single",
    ];
    combinations
        .into_iter()
        .enumerate()
        .map(|(i, args)| {
            let label = labels.get(i % labels.len()).copied().unwrap_or("probe");
            ProbeInput {
                args,
                label: label.to_string(),
            }
        })
        .collect()
}

/// Parse harness stdout to determine ProbeOutput.
fn parse_harness_output_to_probe(stdout: &str, stderr: &str, input_index: usize) -> ProbeOutput {
    for line in stdout.lines() {
        let trimmed = line.trim();
        if let Some(val) = trimmed.strip_prefix("OK:") {
            let value = parse_debug_value(val);
            return ProbeOutput::Returned {
                value,
                input_index,
            };
        }
        if let Some(msg) = trimmed.strip_prefix("PANIC:") {
            return ProbeOutput::Crashed {
                signal: msg.to_string(),
                input_index,
            };
        }
        if let Some(msg) = trimmed.strip_prefix("ERR:") {
            return ProbeOutput::Threw {
                error: msg.to_string(),
                input_index,
            };
        }
    }
    if !stderr.is_empty() {
        return ProbeOutput::Threw {
            error: stderr.lines().next().unwrap_or(&stderr).to_string(),
            input_index,
        };
    }
    ProbeOutput::Threw {
        error: "unknown output".to_string(),
        input_index,
    }
}

/// Best-effort parse of Debug-formatted output into ScenarioValue.
fn parse_debug_value(s: &str) -> ScenarioValue {
    let s = s.trim();
    if s == "()" || s.is_empty() {
        return ScenarioValue::Null;
    }
    if let Ok(n) = s.parse::<i64>() {
        return ScenarioValue::Int(n);
    }
    if let Ok(n) = s.parse::<u64>() {
        return ScenarioValue::UInt(n);
    }
    if let Ok(f) = s.parse::<f64>() {
        return ScenarioValue::Float(f);
    }
    if s == "true" {
        return ScenarioValue::Bool(true);
    }
    if s == "false" {
        return ScenarioValue::Bool(false);
    }
    if let Some(inner) = s.strip_prefix('"').and_then(|t| t.strip_suffix('"')) {
        return ScenarioValue::String(inner.to_string());
    }
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(s) {
        return json_value_to_scenario(&v);
    }
    ScenarioValue::String(s.to_string())
}

fn json_value_to_scenario(v: &serde_json::Value) -> ScenarioValue {
    match v {
        serde_json::Value::Null => ScenarioValue::Null,
        serde_json::Value::Bool(b) => ScenarioValue::Bool(*b),
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                ScenarioValue::Int(i)
            } else if let Some(u) = n.as_u64() {
                ScenarioValue::UInt(u)
            } else if let Some(f) = n.as_f64() {
                ScenarioValue::Float(f)
            } else {
                ScenarioValue::Null
            }
        }
        serde_json::Value::String(s) => ScenarioValue::String(s.clone()),
        serde_json::Value::Array(arr) => {
            ScenarioValue::Array(arr.iter().map(json_value_to_scenario).collect())
        }
        serde_json::Value::Object(map) => {
            let mut m = HashMap::new();
            for (k, v) in map {
                m.insert(k.clone(), json_value_to_scenario(v));
            }
            ScenarioValue::Object(m)
        }
    }
}

/// Run probes against a function in a sandbox.
pub fn probe_function(
    function_name: &str,
    file_path: &str,
    inputs: &[ProbeInput],
    lang: Language,
    config: &ExecInformedConfig,
) -> ProbeResult {
    let start = std::time::Instant::now();
    let project_root = Path::new(&config.project_root);
    let full_path = project_root.join(file_path);
    let source = std::fs::read_to_string(&full_path).unwrap_or_default();

    let sandbox_config = SandboxConfig {
        timeout: Duration::from_millis(config.timeout_ms),
        max_output_bytes: 64 * 1024,
        allow_network: false,
        writable_dirs: vec![],
        readable_dirs: vec![project_root.to_path_buf()],
    };

    let ctx = ProjectContext {
        file_path: Some(file_path.to_string()),
        fqn: None,
        project_root: Some(config.project_root.clone()),
        is_method: false,
        self_type: None,
    };

    let mut outputs = Vec::new();
    let sandbox_used = config.use_sandbox;

    for (i, input) in inputs.iter().enumerate() {
        let seed_args: Vec<SeedValue> = input.args.iter().map(scenario_value_to_seed).collect();
        let working_dir = config.project_root.as_str();

        let result = run_harness(
            function_name,
            &source,
            lang,
            &seed_args,
            working_dir,
            &sandbox_config,
            &ctx,
        );

        let output = if result.exec.timed_out {
            ProbeOutput::TimedOut { input_index: i }
        } else if let Some(panic) = crate::harness::is_crash(&result.exec.stdout) {
            ProbeOutput::Crashed {
                signal: panic,
                input_index: i,
            }
        } else if let Some(err) = crate::harness::is_error(&result.exec.stdout) {
            ProbeOutput::Threw {
                error: err,
                input_index: i,
            }
        } else if let Some(val_str) = result.return_value {
            ProbeOutput::Returned {
                value: parse_debug_value(&val_str),
                input_index: i,
            }
        } else {
            parse_harness_output_to_probe(&result.exec.stdout, &result.exec.stderr, i)
        };
        outputs.push(output);
    }

    ProbeResult {
        function: function_name.to_string(),
        file: file_path.to_string(),
        inputs: inputs.to_vec(),
        outputs,
        duration_ms: start.elapsed().as_millis() as u64,
        sandbox_used,
    }
}

/// Convert probe results into test scenarios with real expectations.
pub fn probe_results_to_scenarios(probe: &ProbeResult) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for (i, (input, output)) in probe.inputs.iter().zip(probe.outputs.iter()).enumerate() {
        let (name, expectation) = match output {
            ProbeOutput::Returned { value, .. } => (
                format!("{}_returns_{}", probe.function, i),
                Some(Expectation::ReturnsValue(value.clone())),
            ),
            ProbeOutput::Threw { error, .. } => (
                format!("{}_throws_{}", probe.function, i),
                Some(Expectation::Throws {
                    message: Some(error.clone()),
                    type_name: None,
                }),
            ),
            ProbeOutput::TimedOut { .. } => (
                format!("{}_timeout_{}", probe.function, i),
                Some(Expectation::DoesNotPanic), // Mark as potential bug: shouldn't timeout
            ),
            ProbeOutput::Crashed { signal, .. } => (
                format!("{}_crashed_{}", probe.function, i),
                Some(Expectation::Throws {
                    message: Some(signal.clone()),
                    type_name: Some("panic".to_string()),
                }),
            ),
        };

        if let Some(exp) = expectation {
            scenarios.push(TestScenario {
                name,
                test_type: TestType::Unit,
                target: Some(TargetInfo {
                    kind: TargetKind::Function,
                    name: probe.function.clone(),
                    file_path: Some(probe.file.clone()),
                    line: None,
                }),
                steps: vec![ScenarioStep::FunctionCall {
                    name: probe.function.clone(),
                    args: input.args.clone(),
                    expectation: Some(exp),
                }],
                meta: Some(ScenarioMeta {
                    generator: Some("exec_informed".to_string()),
                    confidence: Some(0.95),
                    tags: vec!["execution-informed".to_string(), input.label.clone()],
                }),
            });
        }
    }
    scenarios
}

/// Full pipeline: generate inputs → probe → create scenarios.
pub fn generate_exec_informed_scenarios(
    function_name: &str,
    file_path: &str,
    params: &[(String, String)],
    lang: Language,
    config: &ExecInformedConfig,
) -> Vec<TestScenario> {
    let mut inputs = generate_probe_inputs(function_name, params, lang);
    if inputs.len() > config.max_probe_inputs {
        inputs.truncate(config.max_probe_inputs);
    }
    let probe = probe_function(function_name, file_path, &inputs, lang, config);
    probe_results_to_scenarios(&probe)
}

/// Probe an HTTP endpoint.
pub fn probe_endpoint(
    method: &str,
    path: &str,
    base_url: &str,
    body: Option<&str>,
    config: &ExecInformedConfig,
) -> ProbeResult {
    let start = std::time::Instant::now();
    let url = format!("{}/{}", base_url.trim_end_matches('/'), path.trim_start_matches('/'));
    let method_upper = method.to_uppercase();

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(config.timeout_ms))
        .build()
        .unwrap_or_else(|_| reqwest::blocking::Client::new());

    let mut outputs = Vec::new();
    let mut inputs = Vec::new();

    let body_val = body.map(|b| ScenarioValue::String(b.to_string()));
    inputs.push(ProbeInput {
        args: body_val.clone().into_iter().collect(),
        label: "default".to_string(),
    });

    let response = match method_upper.as_str() {
        "GET" => client.get(&url).send(),
        "POST" => {
            let req = client.post(&url);
            if let Some(b) = body {
                req.body(b.to_string()).send()
            } else {
                req.send()
            }
        }
        "PUT" => {
            let req = client.put(&url);
            if let Some(b) = body {
                req.body(b.to_string()).send()
            } else {
                req.send()
            }
        }
        "DELETE" => client.delete(&url).send(),
        "PATCH" => {
            let req = client.patch(&url);
            if let Some(b) = body {
                req.body(b.to_string()).send()
            } else {
                req.send()
            }
        }
        _ => client.get(&url).send(),
    };

    let (status, headers, body_str) = match response {
        Ok(r) => {
            let status = r.status().as_u16();
            let headers: HashMap<String, String> = r
                .headers()
                .iter()
                .filter_map(|(k, v)| {
                    v.to_str()
                        .ok()
                        .map(|s| (k.as_str().to_string(), s.to_string()))
                })
                .collect();
            let body_str = r.text().unwrap_or_default();
            (status, headers, body_str)
        }
        Err(e) => {
            outputs.push(ProbeOutput::Threw {
                error: e.to_string(),
                input_index: 0,
            });
            return ProbeResult {
                function: format!("{} {}", method, path),
                file: url.clone(),
                inputs,
                outputs,
                duration_ms: start.elapsed().as_millis() as u64,
                sandbox_used: false,
            };
        }
    };

    let mut obj = HashMap::new();
    obj.insert("status_code".to_string(), ScenarioValue::UInt(status as u64));
    let header_obj: HashMap<String, ScenarioValue> = headers
        .into_iter()
        .map(|(k, v)| (k, ScenarioValue::String(v)))
        .collect();
    obj.insert("headers".to_string(), ScenarioValue::Object(header_obj));
    obj.insert("body".to_string(), ScenarioValue::String(body_str));

    outputs.push(ProbeOutput::Returned {
        value: ScenarioValue::Object(obj),
        input_index: 0,
    });

    ProbeResult {
        function: format!("{} {}", method, path),
        file: url,
        inputs,
        outputs,
        duration_ms: start.elapsed().as_millis() as u64,
        sandbox_used: false,
    }
}

/// Convert API probe to scenarios.
pub fn api_probe_to_scenarios(probe: &ProbeResult) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    for (i, (input, output)) in probe.inputs.iter().zip(probe.outputs.iter()).enumerate() {
        match output {
            ProbeOutput::Returned { value, .. } => {
                let status = match value {
                    ScenarioValue::Object(m) => m
                        .get("status_code")
                        .and_then(|v| match v {
                            ScenarioValue::UInt(n) => Some(*n as u16),
                            ScenarioValue::Int(n) => Some(*n as u16),
                            _ => None,
                        }),
                    _ => None,
                };
                let body_matches = match value {
                    ScenarioValue::Object(m) => m.get("body").cloned(),
                    _ => None,
                };
                scenarios.push(TestScenario {
                    name: format!("{}_status_{}", probe.function.replace(' ', "_"), i),
                    test_type: TestType::API,
                    target: Some(TargetInfo {
                        kind: TargetKind::Route,
                        name: probe.function.clone(),
                        file_path: Some(probe.file.clone()),
                        line: None,
                    }),
                    steps: vec![ScenarioStep::HttpRequest {
                        method: probe.function.split_whitespace().next().unwrap_or("GET").to_string(),
                        url: probe.file.clone(),
                        headers: None,
                        body: input.args.first().cloned(),
                        expectation: Some(HttpExpectation {
                            status_code: status,
                            headers: None,
                            body_matches,
                        }),
                    }],
                    meta: Some(ScenarioMeta {
                        generator: Some("exec_informed".to_string()),
                        confidence: Some(0.95),
                        tags: vec!["execution-informed".to_string(), "api".to_string()],
                    }),
                });
            }
            ProbeOutput::Threw { error, .. } => {
                scenarios.push(TestScenario {
                    name: format!("{}_error_{}", probe.function.replace(' ', "_"), i),
                    test_type: TestType::API,
                    target: Some(TargetInfo {
                        kind: TargetKind::Route,
                        name: probe.function.clone(),
                        file_path: Some(probe.file.clone()),
                        line: None,
                    }),
                    steps: vec![ScenarioStep::HttpRequest {
                        method: probe.function.split_whitespace().next().unwrap_or("GET").to_string(),
                        url: probe.file.clone(),
                        headers: None,
                        body: input.args.first().cloned(),
                        expectation: Some(HttpExpectation {
                            status_code: None,
                            headers: None,
                            body_matches: Some(ScenarioValue::String(error.clone())),
                        }),
                    }],
                    meta: Some(ScenarioMeta {
                        generator: Some("exec_informed".to_string()),
                        confidence: Some(0.8),
                        tags: vec!["execution-informed".to_string(), "api".to_string(), "error".to_string()],
                    }),
                });
            }
            _ => {}
        }
    }
    scenarios
}
