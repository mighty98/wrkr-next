//! LLM Provider Abstraction — lets users bring their own LLM or use wrkr's.
//!
//! Supports:
//! - Cursor passthrough (zero config — uses the IDE's LLM)
//! - OpenAI (GPT-4o, GPT-3.5)
//! - Anthropic (Claude 3.5 Sonnet, Haiku)
//! - OpenRouter (multi-model gateway)
//! - Google Gemini
//! - Azure OpenAI
//! - AWS Bedrock
//! - Ollama (local models)
//! - Any OpenAI-compatible endpoint
//!
//! Configuration via `.wrkr.toml`:
//! ```toml
//! [llm]
//! provider = "openai"
//! model = "gpt-4o"
//! api_key = "sk-..."           # or use WRKR_LLM_API_KEY env var
//! base_url = ""                # auto-set per provider; override for custom/azure/bedrock
//! temperature = 0.2
//! max_tokens = 4096
//! ```

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmConfig {
    #[serde(default = "default_provider")]
    pub provider: LlmProvider,
    #[serde(default = "default_model")]
    pub model: String,
    pub api_key: Option<String>,
    pub base_url: Option<String>,
    #[serde(default = "default_temperature")]
    pub temperature: f64,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub extra_headers: HashMap<String, String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LlmProvider {
    Cursor,
    OpenAI,
    Anthropic,
    OpenRouter,
    Gemini,
    Azure,
    Bedrock,
    Ollama,
    Custom,
}

fn default_provider() -> LlmProvider { LlmProvider::Cursor }
fn default_model() -> String { "gpt-4o".into() }
fn default_temperature() -> f64 { 0.2 }
fn default_max_tokens() -> u32 { 4096 }

impl Default for LlmConfig {
    fn default() -> Self {
        Self {
            provider: default_provider(),
            model: default_model(),
            api_key: None,
            base_url: None,
            temperature: default_temperature(),
            max_tokens: default_max_tokens(),
            extra_headers: HashMap::new(),
        }
    }
}

impl LlmConfig {
    /// Resolve the base URL for the configured provider.
    pub fn resolved_base_url(&self) -> String {
        if let Some(url) = &self.base_url {
            if !url.is_empty() {
                return url.clone();
            }
        }
        match self.provider {
            LlmProvider::Cursor => String::new(),
            LlmProvider::OpenAI => "https://api.openai.com/v1".into(),
            LlmProvider::Anthropic => "https://api.anthropic.com/v1".into(),
            LlmProvider::OpenRouter => "https://openrouter.ai/api/v1".into(),
            LlmProvider::Gemini => "https://generativelanguage.googleapis.com/v1beta".into(),
            LlmProvider::Azure => String::new(),   // requires user-provided resource URL
            LlmProvider::Bedrock => String::new(),  // requires user-provided region endpoint
            LlmProvider::Ollama => "http://localhost:11434/v1".into(),
            LlmProvider::Custom => String::new(),
        }
    }

    /// Resolve the API key from config or environment.
    pub fn resolved_api_key(&self) -> Option<String> {
        self.api_key.clone()
            .or_else(|| std::env::var("WRKR_LLM_API_KEY").ok())
            .or_else(|| match self.provider {
                LlmProvider::OpenAI => std::env::var("OPENAI_API_KEY").ok(),
                LlmProvider::Anthropic => std::env::var("ANTHROPIC_API_KEY").ok(),
                LlmProvider::OpenRouter => std::env::var("OPENROUTER_API_KEY").ok(),
                LlmProvider::Gemini => std::env::var("GOOGLE_API_KEY").ok()
                    .or_else(|| std::env::var("GEMINI_API_KEY").ok()),
                LlmProvider::Azure => std::env::var("AZURE_OPENAI_API_KEY").ok(),
                LlmProvider::Bedrock => std::env::var("AWS_ACCESS_KEY_ID").ok(),
                _ => None,
            })
    }

    /// Build request headers for this provider.
    pub fn build_headers(&self) -> HashMap<String, String> {
        let mut headers = self.extra_headers.clone();

        if let Some(key) = self.resolved_api_key() {
            match self.provider {
                LlmProvider::Anthropic => {
                    headers.insert("x-api-key".into(), key);
                    headers.insert("anthropic-version".into(), "2023-06-01".into());
                }
                LlmProvider::OpenRouter => {
                    headers.insert("authorization".into(), format!("Bearer {}", key));
                    headers.insert("http-referer".into(), "https://thewrkr.com".into());
                    headers.insert("x-title".into(), "wrkr".into());
                }
                LlmProvider::Gemini => {
                    headers.insert("x-goog-api-key".into(), key);
                }
                LlmProvider::Azure => {
                    headers.insert("api-key".into(), key);
                }
                _ => {
                    headers.insert("authorization".into(), format!("Bearer {}", key));
                }
            }
        }

        headers.insert("content-type".into(), "application/json".into());
        headers
    }

    /// Build a chat completion request body in OpenAI format.
    /// For Anthropic, the caller should convert to Messages API format.
    pub fn build_request(&self, messages: Vec<LlmMessage>, system: Option<&str>) -> serde_json::Value {
        match self.provider {
            LlmProvider::Anthropic => {
                let msgs: Vec<serde_json::Value> = messages.iter().map(|m| {
                    serde_json::json!({
                        "role": m.role,
                        "content": m.content,
                    })
                }).collect();

                let mut body = serde_json::json!({
                    "model": self.model,
                    "max_tokens": self.max_tokens,
                    "temperature": self.temperature,
                    "messages": msgs,
                });

                if let Some(sys) = system {
                    body["system"] = serde_json::json!(sys);
                }
                body
            }
            _ => {
                let mut msgs = Vec::new();
                if let Some(sys) = system {
                    msgs.push(serde_json::json!({"role": "system", "content": sys}));
                }
                for m in &messages {
                    msgs.push(serde_json::json!({"role": m.role, "content": m.content}));
                }

                serde_json::json!({
                    "model": self.model,
                    "temperature": self.temperature,
                    "max_tokens": self.max_tokens,
                    "messages": msgs,
                })
            }
        }
    }

    /// Check if this config uses the IDE's LLM (Cursor passthrough).
    pub fn is_passthrough(&self) -> bool {
        self.provider == LlmProvider::Cursor
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LlmMessage {
    pub role: String,
    pub content: String,
}

impl LlmMessage {
    pub fn user(content: impl Into<String>) -> Self {
        Self { role: "user".into(), content: content.into() }
    }
    pub fn assistant(content: impl Into<String>) -> Self {
        Self { role: "assistant".into(), content: content.into() }
    }
    pub fn system(content: impl Into<String>) -> Self {
        Self { role: "system".into(), content: content.into() }
    }
}

/// Extracted LLM response content.
#[derive(Debug, Clone)]
pub struct LlmResponse {
    pub content: String,
    pub model: String,
    pub usage: Option<LlmUsage>,
}

#[derive(Debug, Clone)]
pub struct LlmUsage {
    pub prompt_tokens: u32,
    pub completion_tokens: u32,
}

/// Parse a response from any provider into a common format.
pub fn parse_response(body: &serde_json::Value, provider: LlmProvider) -> Option<LlmResponse> {
    match provider {
        LlmProvider::Anthropic => {
            let content = body.get("content")?
                .as_array()?
                .first()?
                .get("text")?
                .as_str()?
                .to_string();
            let model = body.get("model")?.as_str()?.to_string();
            let usage = body.get("usage").and_then(|u| {
                Some(LlmUsage {
                    prompt_tokens: u.get("input_tokens")?.as_u64()? as u32,
                    completion_tokens: u.get("output_tokens")?.as_u64()? as u32,
                })
            });
            Some(LlmResponse { content, model, usage })
        }
        _ => {
            let choice = body.get("choices")?.as_array()?.first()?;
            let content = choice.get("message")?.get("content")?.as_str()?.to_string();
            let model = body.get("model").and_then(|m| m.as_str()).unwrap_or("unknown").to_string();
            let usage = body.get("usage").and_then(|u| {
                Some(LlmUsage {
                    prompt_tokens: u.get("prompt_tokens")?.as_u64()? as u32,
                    completion_tokens: u.get("completion_tokens")?.as_u64()? as u32,
                })
            });
            Some(LlmResponse { content, model, usage })
        }
    }
}

/// System prompt for wrkr's analysis tasks.
pub fn wrkr_system_prompt() -> &'static str {
    "You are wrkr, a code quality and security analysis engine. \
     You analyze code changes against requirements, generate tests, \
     detect missing implementations, and validate that code matches specifications. \
     Be precise, technical, and actionable. Return structured JSON when asked."
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_is_cursor_passthrough() {
        let config = LlmConfig::default();
        assert_eq!(config.provider, LlmProvider::Cursor);
        assert!(config.is_passthrough());
    }

    #[test]
    fn openai_resolves_url() {
        let config = LlmConfig { provider: LlmProvider::OpenAI, ..Default::default() };
        assert_eq!(config.resolved_base_url(), "https://api.openai.com/v1");
    }

    #[test]
    fn anthropic_request_format() {
        let config = LlmConfig { provider: LlmProvider::Anthropic, model: "claude-3-5-sonnet-latest".into(), ..Default::default() };
        let msgs = vec![LlmMessage::user("analyze this code")];
        let body = config.build_request(msgs, Some("You are wrkr"));
        assert!(body.get("system").is_some());
        assert!(body.get("messages").is_some());
        assert!(!body.get("messages").unwrap().as_array().unwrap().iter()
            .any(|m| m.get("role").unwrap().as_str().unwrap() == "system"),
            "Anthropic format: system should not be in messages array");
    }

    #[test]
    fn openai_request_format() {
        let config = LlmConfig { provider: LlmProvider::OpenAI, ..Default::default() };
        let msgs = vec![LlmMessage::user("analyze this code")];
        let body = config.build_request(msgs, Some("You are wrkr"));
        let messages = body.get("messages").unwrap().as_array().unwrap();
        assert_eq!(messages[0].get("role").unwrap().as_str().unwrap(), "system");
    }

    #[test]
    fn anthropic_headers() {
        let config = LlmConfig {
            provider: LlmProvider::Anthropic,
            api_key: Some("sk-ant-test".into()),
            ..Default::default()
        };
        let headers = config.build_headers();
        assert!(headers.contains_key("x-api-key"));
        assert!(headers.contains_key("anthropic-version"));
    }
}
