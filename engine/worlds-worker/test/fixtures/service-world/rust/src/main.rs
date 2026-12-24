// An axum service: env, wall clock, randomness and an outside API in one route.
use axum::{routing::get, Json, Router};
use serde_json::{json, Value};
use std::io::Read;
use std::time::{SystemTime, UNIX_EPOCH};

async fn quote() -> Json<Value> {
    let rates: Value = tokio::task::spawn_blocking(|| ureq::get("https://api.rates.example.com/v1/rates").call().unwrap().into_json().unwrap()).await.unwrap();
    let mut id = [0u8; 8];
    std::fs::File::open("/dev/urandom").unwrap().read_exact(&mut id).unwrap();
    let at = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis();
    Json(json!({"greeting": std::env::var("GREETING").ok(), "at": at, "id": id.iter().map(|b| format!("{:02x}", b)).collect::<String>(), "quote": (100.0 * rates["rate"].as_f64().unwrap_or(0.0)).round() as i64}))
}

#[tokio::main]
async fn main() {
    let listener = tokio::net::TcpListener::bind("0.0.0.0:8080").await.unwrap();
    axum::serve(listener, Router::new().route("/quote", get(quote))).await.unwrap();
}
