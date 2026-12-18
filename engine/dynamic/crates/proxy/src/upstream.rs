use anyhow::{Context, Result};
use bytes::Bytes;
use futures_core::Stream;
use reqwest::Client;
use serde_json::Value;
use std::time::Duration;
use tracing::{debug, warn};

pub struct Upstream {
    client: Client,
    base_url: String,
    api_key: Option<String>,
    retries: u32,
}

impl Upstream {
    pub fn new(base_url: String, api_key: Option<String>, timeout_secs: u64, retries: u32) -> Result<Self> {
        let client = Client::builder()
            .timeout(Duration::from_secs(timeout_secs))
            .connect_timeout(Duration::from_secs(10))
            .build()
            .context("failed to build HTTP client")?;

        Ok(Self { client, base_url, api_key, retries })
    }

    pub async fn chat(&self, body: Value) -> Result<Value> {
        let url = format!("{}/chat/completions", self.base_url);
        debug!(url = %url, "forwarding to upstream");

        let mut last_err = None;
        for attempt in 0..=self.retries {
            if attempt > 0 {
                let delay = Duration::from_millis(500 * 2u64.pow(attempt - 1));
                warn!(attempt, delay_ms = delay.as_millis() as u64, "retrying upstream");
                tokio::time::sleep(delay).await;
            }

            match self.try_chat(&url, &body).await {
                Ok(resp) => return Ok(resp),
                Err(e) => {
                    if !Self::is_retryable(&e) {
                        return Err(e);
                    }
                    last_err = Some(e);
                }
            }
        }

        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("upstream request failed after retries")))
    }

    async fn try_chat(&self, url: &str, body: &Value) -> Result<Value> {
        let mut req = self.client.post(url)
            .header("content-type", "application/json");

        if let Some(key) = &self.api_key {
            req = req.header("authorization", format!("Bearer {}", key));
        }

        let resp = req.json(body)
            .send()
            .await
            .context("upstream request failed")?;

        let status = resp.status();

        if status.as_u16() == 429 {
            anyhow::bail!("upstream rate limited (429)");
        }

        let body = resp.json::<Value>()
            .await
            .context("failed to parse upstream response")?;

        if !status.is_success() {
            anyhow::bail!("upstream returned {}: {}", status, body);
        }

        Ok(body)
    }

    pub async fn chat_stream(
        &self,
        body: Value,
    ) -> Result<impl Stream<Item = std::result::Result<Bytes, reqwest::Error>> + use<>> {
        let url = format!("{}/chat/completions", self.base_url);
        debug!(url = %url, stream = true, "forwarding to upstream");

        let mut last_err = None;
        for attempt in 0..=self.retries {
            if attempt > 0 {
                let delay = Duration::from_millis(500 * 2u64.pow(attempt - 1));
                warn!(attempt, delay_ms = delay.as_millis() as u64, "retrying upstream stream");
                tokio::time::sleep(delay).await;
            }

            match self.try_stream(&url, &body).await {
                Ok(stream) => return Ok(stream),
                Err(e) => {
                    if !Self::is_retryable(&e) {
                        return Err(e);
                    }
                    last_err = Some(e);
                }
            }
        }

        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("upstream stream failed after retries")))
    }

    async fn try_stream(
        &self,
        url: &str,
        body: &Value,
    ) -> Result<impl Stream<Item = std::result::Result<Bytes, reqwest::Error>> + use<>> {
        let mut req = self.client.post(url)
            .header("content-type", "application/json");

        if let Some(key) = &self.api_key {
            req = req.header("authorization", format!("Bearer {}", key));
        }

        let resp = req.json(body)
            .send()
            .await
            .context("upstream stream request failed")?;

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            anyhow::bail!("upstream returned {}: {}", status, body);
        }

        Ok(resp.bytes_stream())
    }

    fn is_retryable(err: &anyhow::Error) -> bool {
        let msg = err.to_string();
        msg.contains("timeout")
            || msg.contains("429")
            || msg.contains("502")
            || msg.contains("503")
            || msg.contains("connection")
            || msg.contains("Connection")
    }
}
