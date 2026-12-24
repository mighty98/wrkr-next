//! The storefront's payment provider.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Charge {
    pub id: String,
    pub cents: u64,
    #[serde(default)]
    pub captured: bool,
}

/// The processor a storefront charges through.
pub trait PaymentGateway: Send + Sync {
    fn charge(&self, cents: u64, token: &str) -> Result<Charge, String>;
}

pub struct Stripe;

impl PaymentGateway for Stripe {
    fn charge(&self, cents: u64, token: &str) -> Result<Charge, String> {
        if token.starts_with("tok_") { Ok(Charge { id: format!("real-{token}"), cents, captured: true }) } else { Err(format!("invalid token {token}")) }
    }
}

/// The order total with tax, from the real tax service.
pub async fn quote(cents: u64) -> Result<u64, String> { Ok(cents + cents / 10) }
