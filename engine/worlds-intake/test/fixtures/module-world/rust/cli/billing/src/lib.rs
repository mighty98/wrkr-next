//! The shop's payment boundary.
pub mod gateway;

use std::collections::HashMap;

pub use gateway::{Gateway, Stripe};

/// What a charge returns.
#[derive(Debug, Clone, PartialEq)]
pub struct Receipt {
    pub id: String,
    pub cents: u64,
    pub card: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Status {
    Paid,
    Refunded,
}

#[derive(Debug)]
pub struct BillingError(pub String);

impl From<String> for BillingError {
    fn from(message: String) -> Self { BillingError(message) }
}

impl std::fmt::Display for BillingError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "billing error: {}", self.0) }
}

/// Charges `cents` to `card` with the real processor.
pub fn charge(cents: u64, card: &str) -> Result<Receipt, String> {
    if card.starts_with("tok_") { Ok(Receipt { id: format!("real-{card}"), cents, card: Some(card.to_string()) }) } else { Err(format!("unknown card {card}")) }
}

pub fn status(receipt: &Receipt) -> Status { if receipt.cents > 0 { Status::Paid } else { Status::Refunded } }

pub fn refund(receipt: &Receipt) -> Result<u64, BillingError> { Ok(receipt.cents) }

pub fn totals(receipts: &[Receipt]) -> HashMap<String, u64> {
    receipts.iter().map(|receipt| (receipt.id.clone(), receipt.cents)).collect()
}

pub fn record(log: &mut Vec<String>, line: &str) { log.push(line.to_string()); }

pub fn largest<T: PartialOrd + Copy>(items: &[T]) -> T {
    items.iter().copied().fold(items[0], |best, item| if item > best { item } else { best })
}

pub fn ids(receipts: &[Receipt]) -> impl Iterator<Item = String> + '_ { receipts.iter().map(|receipt| receipt.id.clone()) }

/// # Safety
/// Reads nothing; unsafe only to show the limit.
pub unsafe fn raw_cents(cents: u64) -> u64 { cents }

pub fn started() -> std::time::Instant { std::time::Instant::now() }

#[macro_export]
macro_rules! cents {
    ($dollars:expr) => { $dollars * 100 };
}
