//! An axum storefront in a full service world: a quote and a payment gateway
//! from the workspace's payments crate (the module tier), env, wall clock and
//! randomness (the process tier), an outside rates API (the network tier) and a
//! visit counter in the cache REDIS_URL names (the storage tier).
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::{Path, State};
use axum::routing::post;
use axum::{Json, Router};
use payments::PaymentGateway;
use serde_json::{json, Value};

#[derive(Clone)]
struct AppState {
    gateway: Arc<dyn PaymentGateway>,
}

async fn order(State(state): State<AppState>, Path(sku): Path<String>) -> Json<Value> {
    let total = match payments::quote(500).await {
        Ok(total) => total,
        Err(error) => return Json(json!({"error": error})),
    };
    let charge = match state.gateway.charge(total, "tok_visa") {
        Ok(charge) => charge,
        Err(error) => return Json(json!({"error": error, "total": total})),
    };
    let rates: Value = tokio::task::spawn_blocking(|| ureq::get("https://api.rates.example.com/v1/rates").call().unwrap().into_json().unwrap()).await.unwrap();
    let mut id = [0u8; 8];
    std::fs::File::open("/dev/urandom").unwrap().read_exact(&mut id).unwrap();
    let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    Json(json!({"sku": sku, "charge": charge.id, "total": total, "greeting": std::env::var("GREETING").ok(), "at": at,
        "id": id.iter().map(|b| format!("{:02x}", b)).collect::<String>(), "quote": (100.0 * rates["rate"].as_f64().unwrap_or(0.0)).round() as i64, "visits": visits()}))
}

/// Increments a counter in the cache REDIS_URL names, in the cache's own protocol.
fn visits() -> i64 {
    let url = std::env::var("REDIS_URL").unwrap_or_default();
    let host = url.trim_start_matches("redis://").split('/').next().unwrap_or("").to_string();
    let address = if host.contains(':') { host } else { format!("{host}:6379") };
    let Ok(mut stream) = TcpStream::connect(address) else { return -1 };
    if stream.write_all(b"*2\r\n$4\r\nINCR\r\n$6\r\nvisits\r\n").is_err() { return -1; }
    let mut line = String::new();
    if BufReader::new(stream).read_line(&mut line).is_err() { return -1; }
    line.trim().trim_start_matches(':').parse().unwrap_or(-1)
}

#[tokio::main]
async fn main() {
    let app = Router::new().route("/orders/{sku}", post(order)).with_state(AppState { gateway: Arc::new(payments::Stripe) });
    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await.expect("listen");
    axum::serve(listener, app).await.expect("serve");
}
