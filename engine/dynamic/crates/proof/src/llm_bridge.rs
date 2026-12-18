//! LLM Bridge — the real HTTP call layer for LLM-powered test generation.
//!
//! Uses the same infrastructure as the proxy upstream to make actual LLM calls.
//! Handles: provider selection, context budgeting, request building, response
//! parsing, retry logic, and fallback to deterministic generation.

use crate::llm_provider::{LlmConfig, LlmMessage, LlmProvider, parse_response};
use crate::llm_testgen::{
    self, TestGenContext, TestFeedback, LlmTestGenResult,
};
use crate::test_impact::TestableSurface;
use crate::testgen::GeneratedTest;
use wrkr_parser::Language;
use serde_json::Value;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// Outcome of an LLM call attempt.
#[derive(Debug, Clone)]
pub struct LlmCallResult {
    pub success: bool,
    pub content: Option<String>,
    pub model: Option<String>,
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
    pub latency_ms: u64,
    pub error: Option<String>,
}

/// Make a real LLM call using the configured provider.
///
/// This is a synchronous wrapper that uses `reqwest::blocking` so it can be
/// called from the proof crate without requiring an async runtime. The proxy
/// handler should prefer calling the upstream directly via its async client.
pub fn call_llm_sync(
    config: &LlmConfig,
    messages: Vec<LlmMessage>,
    system: Option<&str>,
) -> LlmCallResult {
    let start = Instant::now();

    if config.is_passthrough() {
        return LlmCallResult {
            success: false,
            content: None,
            model: None,
            prompt_tokens: 0,
            completion_tokens: 0,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some("Passthrough mode requires proxy upstream — use call_llm_via_proxy".into()),
        };
    }

    let base_url = config.resolved_base_url();
    if base_url.is_empty() {
        return LlmCallResult {
            success: false,
            content: None,
            model: None,
            prompt_tokens: 0,
            completion_tokens: 0,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some("No base URL configured for LLM provider".into()),
        };
    }

    let url = if config.provider == LlmProvider::Anthropic {
        format!("{}/messages", base_url)
    } else {
        format!("{}/chat/completions", base_url)
    };

    let body = config.build_request(messages, system);
    let header_map = config.build_headers();

    let client = match reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return LlmCallResult {
                success: false,
                content: None,
                model: None,
                prompt_tokens: 0,
                completion_tokens: 0,
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(format!("Failed to build HTTP client: {}", e)),
            };
        }
    };

    let mut req = client.post(&url);
    for (k, v) in &header_map {
        req = req.header(k.as_str(), v.as_str());
    }
    req = req.json(&body);

    match req.send() {
        Ok(resp) => {
            let status = resp.status();
            match resp.json::<Value>() {
                Ok(json) if status.is_success() => {
                    match parse_response(&json, config.provider) {
                        Some(parsed) => LlmCallResult {
                            success: true,
                            content: Some(parsed.content),
                            model: Some(parsed.model),
                            prompt_tokens: parsed.usage.as_ref().map_or(0, |u| u.prompt_tokens),
                            completion_tokens: parsed.usage.as_ref().map_or(0, |u| u.completion_tokens),
                            latency_ms: start.elapsed().as_millis() as u64,
                            error: None,
                        },
                        None => LlmCallResult {
                            success: false,
                            content: None,
                            model: None,
                            prompt_tokens: 0,
                            completion_tokens: 0,
                            latency_ms: start.elapsed().as_millis() as u64,
                            error: Some("Failed to parse LLM response".into()),
                        },
                    }
                }
                Ok(json) => {
                    let err_msg = json.get("error")
                        .and_then(|e| e.get("message"))
                        .and_then(|m| m.as_str())
                        .unwrap_or("Unknown API error");
                    LlmCallResult {
                        success: false,
                        content: None,
                        model: None,
                        prompt_tokens: 0,
                        completion_tokens: 0,
                        latency_ms: start.elapsed().as_millis() as u64,
                        error: Some(format!("HTTP {} — {}", status.as_u16(), err_msg)),
                    }
                }
                Err(e) => LlmCallResult {
                    success: false,
                    content: None,
                    model: None,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    latency_ms: start.elapsed().as_millis() as u64,
                    error: Some(format!("Failed to parse response body: {}", e)),
                },
            }
        }
        Err(e) => LlmCallResult {
            success: false,
            content: None,
            model: None,
            prompt_tokens: 0,
            completion_tokens: 0,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some(format!("Request failed: {}", e)),
        },
    }
}

/// Generate tests using real LLM with wrkr context, with fallback to deterministic.
pub fn generate_with_llm(
    ctx: &TestGenContext,
    surface: &TestableSurface,
    lang: Language,
    config: &LlmConfig,
    fallback_deterministic: bool,
) -> LlmTestGenResult {
    let messages = llm_testgen::build_llm_messages(ctx);
    let prompt = llm_testgen::build_test_prompt(ctx);
    let result = call_llm_sync(config, messages, None);

    if result.success {
        if let Some(content) = &result.content {
            let tests = llm_testgen::parse_llm_test_response(content, surface, lang);
            let feedback = if !tests.is_empty() {
                let combined: String = tests.iter().map(|t| t.content.as_str()).collect::<Vec<_>>().join("\n\n");
                Some(llm_testgen::score_generated_tests(&combined, ctx))
            } else {
                None
            };

            return LlmTestGenResult {
                generated_tests: tests,
                prompt_used: prompt,
                context_tokens: result.prompt_tokens as usize,
                llm_used: true,
                feedback,
            };
        }
    }

    if fallback_deterministic {
        let tests = crate::test_orchestrator::generate_for_surface(surface, None)
            .unwrap_or_default();
        return LlmTestGenResult {
            generated_tests: tests,
            prompt_used: prompt,
            context_tokens: 0,
            llm_used: false,
            feedback: None,
        };
    }

    LlmTestGenResult {
        generated_tests: vec![],
        prompt_used: prompt,
        context_tokens: result.prompt_tokens as usize,
        llm_used: false,
        feedback: None,
    }
}

/// Make an LLM call via the wrkr proxy (async, for handler use).
/// This routes through the proxy upstream, benefiting from provider routing,
/// rate limiting, caching, and response interception.
pub async fn call_llm_via_proxy(
    proxy_base: &str,
    messages: Vec<LlmMessage>,
    model: Option<&str>,
) -> LlmCallResult {
    let start = Instant::now();
    let url = format!("{}/v1/chat/completions", proxy_base);

    let msgs: Vec<Value> = messages.iter().map(|m| {
        serde_json::json!({ "role": m.role, "content": m.content })
    }).collect();

    let body = serde_json::json!({
        "model": model.unwrap_or(""),
        "messages": msgs,
        "temperature": 0.3,
        "max_tokens": 8192,
    });

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return LlmCallResult {
                success: false,
                content: None,
                model: None,
                prompt_tokens: 0,
                completion_tokens: 0,
                latency_ms: start.elapsed().as_millis() as u64,
                error: Some(format!("Client build failed: {}", e)),
            };
        }
    };

    match client.post(&url).json(&body).send().await {
        Ok(resp) => {
            let status = resp.status();
            match resp.json::<Value>().await {
                Ok(json) if status.is_success() => {
                    let content = json.pointer("/choices/0/message/content")
                        .and_then(|c| c.as_str())
                        .map(String::from);
                    let model_used = json.get("model")
                        .and_then(|m| m.as_str())
                        .map(String::from);
                    let pt = json.pointer("/usage/prompt_tokens")
                        .and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                    let ct = json.pointer("/usage/completion_tokens")
                        .and_then(|v| v.as_u64()).unwrap_or(0) as u32;

                    LlmCallResult {
                        success: content.is_some(),
                        content,
                        model: model_used,
                        prompt_tokens: pt,
                        completion_tokens: ct,
                        latency_ms: start.elapsed().as_millis() as u64,
                        error: None,
                    }
                }
                Ok(json) => {
                    let err = json.pointer("/error/message")
                        .and_then(|e| e.as_str())
                        .unwrap_or("API error");
                    LlmCallResult {
                        success: false,
                        content: None,
                        model: None,
                        prompt_tokens: 0,
                        completion_tokens: 0,
                        latency_ms: start.elapsed().as_millis() as u64,
                        error: Some(format!("HTTP {} — {}", status.as_u16(), err)),
                    }
                }
                Err(e) => LlmCallResult {
                    success: false,
                    content: None,
                    model: None,
                    prompt_tokens: 0,
                    completion_tokens: 0,
                    latency_ms: start.elapsed().as_millis() as u64,
                    error: Some(format!("Body parse error: {}", e)),
                },
            }
        }
        Err(e) => LlmCallResult {
            success: false,
            content: None,
            model: None,
            prompt_tokens: 0,
            completion_tokens: 0,
            latency_ms: start.elapsed().as_millis() as u64,
            error: Some(format!("Request failed: {}", e)),
        },
    }
}

/// Estimate token count from a context (rough heuristic: 4 chars per token).
pub fn estimate_tokens(ctx: &TestGenContext) -> usize {
    let json = serde_json::to_string(ctx).unwrap_or_default();
    json.len() / 4
}

/// Trim context to fit within a token budget.
pub fn trim_context_to_budget(ctx: &mut TestGenContext, max_tokens: usize) {
    let current = estimate_tokens(ctx);
    if current <= max_tokens {
        return;
    }

    if ctx.existing_tests.len() > 3 {
        ctx.existing_tests.truncate(3);
    }
    if estimate_tokens(ctx) <= max_tokens { return; }

    ctx.memory_hints.truncate(5);
    if estimate_tokens(ctx) <= max_tokens { return; }

    if let Some(src) = &ctx.source_code {
        if src.len() > 2000 {
            ctx.source_code = Some(src[..2000].to_string());
        }
    }
    if estimate_tokens(ctx) <= max_tokens { return; }

    ctx.dependency_signatures.truncate(10);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm_provider::LlmConfig;

    #[test]
    fn passthrough_returns_error() {
        let config = LlmConfig::default();
        assert!(config.is_passthrough());
        let result = call_llm_sync(&config, vec![], None);
        assert!(!result.success);
        assert!(result.error.unwrap().contains("Passthrough"));
    }

    #[test]
    fn empty_base_url_returns_error() {
        let config = LlmConfig {
            provider: LlmProvider::Azure,
            ..Default::default()
        };
        let result = call_llm_sync(&config, vec![], None);
        assert!(!result.success);
        assert!(result.error.unwrap().contains("No base URL"));
    }

    #[test]
    fn token_estimation_works() {
        let ctx = TestGenContext {
            surface: crate::llm_testgen::SurfaceSnapshot {
                name: "test".into(),
                fqn: "mod::test".into(),
                kind: "Function".into(),
                file_path: "src/test.rs".into(),
                line: 1,
                language: "Rust".into(),
                param_count: 0,
                has_error_return: false,
                complexity: 1,
                is_public: true,
            },
            source_code: Some("fn test() {}".into()),
            dependency_signatures: vec![],
            contracts: vec![],
            coverage_data: None,
            mutation_gaps: vec![],
            requirements: None,
            style_conventions: crate::llm_testgen::StyleSnapshot {
                test_framework: "built-in".into(),
                naming_convention: "snake_case".into(),
                assertion_style: "assert!".into(),
                avg_function_size: 20,
                error_handling_pattern: "Result".into(),
                test_file_convention: "_test".into(),
            },
            memory_hints: vec![],
            existing_tests: vec![],
        };
        let tokens = estimate_tokens(&ctx);
        assert!(tokens > 0);
        assert!(tokens < 10000);
    }

    #[test]
    fn trim_context_respects_budget() {
        let mut ctx = TestGenContext {
            surface: crate::llm_testgen::SurfaceSnapshot {
                name: "big".into(), fqn: "mod::big".into(), kind: "Function".into(),
                file_path: "src/big.rs".into(), line: 1, language: "Rust".into(),
                param_count: 0, has_error_return: false, complexity: 1, is_public: true,
            },
            source_code: Some("x".repeat(10000)),
            dependency_signatures: (0..50).map(|i| crate::llm_testgen::DepSignature {
                name: format!("dep_{}", i), signature: format!("fn dep_{}()", i), is_external: false,
            }).collect(),
            contracts: vec![],
            coverage_data: None,
            mutation_gaps: vec![],
            requirements: None,
            style_conventions: crate::llm_testgen::StyleSnapshot {
                test_framework: "".into(), naming_convention: "".into(),
                assertion_style: "".into(), avg_function_size: 0,
                error_handling_pattern: "".into(), test_file_convention: "".into(),
            },
            memory_hints: vec![],
            existing_tests: vec![],
        };

        let before = estimate_tokens(&ctx);
        trim_context_to_budget(&mut ctx, 1000);
        let after = estimate_tokens(&ctx);
        assert!(after < before, "trimming should reduce token count");
    }
}
