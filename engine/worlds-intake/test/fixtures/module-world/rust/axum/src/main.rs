use std::sync::Arc;

use axum::body::Body;
use axum::extract::State;
use axum::http::Request;
use axum::routing::post;
use axum::{Json, Router};
use payments::PaymentGateway;
use serde::{Deserialize, Serialize};
use tower::ServiceExt;

#[derive(Clone)]
struct AppState {
    gateway: Arc<dyn PaymentGateway>,
}

#[derive(Deserialize)]
struct Order {
    cents: u64,
    token: String,
}

#[derive(Serialize)]
struct Checkout {
    total: u64,
    charge: Option<payments::Charge>,
    error: Option<String>,
}

async fn checkout(State(state): State<AppState>, Json(order): Json<Order>) -> Json<Checkout> {
    let total = match payments::quote(order.cents).await {
        Ok(total) => total,
        Err(error) => return Json(Checkout { total: 0, charge: None, error: Some(error) }),
    };
    match state.gateway.charge(total, &order.token) {
        Ok(charge) => Json(Checkout { total, charge: Some(charge), error: None }),
        Err(error) => Json(Checkout { total, charge: None, error: Some(error) }),
    }
}

fn app() -> Router {
    Router::new().route("/checkout", post(checkout)).with_state(AppState { gateway: Arc::new(payments::Stripe) })
}

/// `storefront --once '<order json>'` serves one in-process request and prints the response;
/// otherwise the storefront listens on PORT (default 8080).
#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--once") {
        let body = args.get(2).cloned().unwrap_or_default();
        let request = Request::post("/checkout").header("content-type", "application/json").body(Body::from(body)).expect("request");
        let response = app().oneshot(request).await.expect("response");
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 20).await.expect("body");
        println!("{} {}", status.as_u16(), String::from_utf8_lossy(&bytes));
        return;
    }
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
    let listener = tokio::net::TcpListener::bind(format!("0.0.0.0:{port}")).await.expect("listen");
    axum::serve(listener, app()).await.expect("serve");
}
