//! # Application Startup and Configuration
//!
//! This module handles the complete application startup process, including database
//! initialization, router configuration, and server startup with graceful shutdown.
//!
//! ## Startup Process
//!
//! The application startup follows these steps:
//! 1. Database connection and migration
//! 2. Application state initialization
//! 3. Router configuration with middleware
//! 4. Server binding and startup
//! 5. Graceful shutdown handling
//!
//! ## Router Configuration
//!
//! The application router is organized into several route groups:
//! - **Public API** - Health check and redirect endpoints (no authentication)
//! - **Protected API** - URL shortening endpoint (requires API key)
//! - **Admin Panel** - Web interface for management
//! - **Static Files** - CSS, JavaScript, and other assets
//!
//! ## Middleware Stack
//!
//! The application uses several middleware layers:
//! - **Request ID** - Unique identifier for each request
//! - **Tracing** - Request/response logging and tracing
//! - **API Key Authentication** - For protected endpoints
//!
//! ## Graceful Shutdown
//!
//! The application supports graceful shutdown on:
//! - `SIGINT` (Ctrl+C)
//! - `SIGTERM` (termination signal)
//!
//! ## Usage
//!
//! ```rust,no_run
//! use url_shortener_ztm_lib::startup::Application;
//! use url_shortener_ztm_lib::configuration::get_configuration;
//!
//! # async fn example() -> Result<(), Box<dyn std::error::Error>> {
//! let config = get_configuration()?;
//! let app = Application::build(config).await?;
//! app.run_until_stopped().await?;
//! # Ok(())
//! # }
//! ```

use crate::configuration::Settings;
use crate::core::security::jwt::JwtKeys;
use crate::database::postgres_sql::PostgresUrlDatabase;
use crate::database::{SqliteUrlDatabase, UrlDatabase};
use crate::features::auth::repositories::NoopAuthRepo;
use crate::features::auth::routes as auth;
use crate::features::auth::services::AuthService;
use crate::features::users;
use crate::features::users::repositories::NoopUserRepo;
use crate::features::users::services::UserService;
use crate::generator::{DEFAULT_ALPHABET, build_generator};
use crate::infrastructure::db::{self};
use crate::infrastructure::email::EmailService;
use crate::middleware::check_api_key;
use crate::routes::{
    get_admin_dashboard, get_analytics, get_index, get_login, get_redirect, get_register, get_urls,
    get_user_profile, get_users, health_check, post_shorten, serve_openapi_spec, serve_swagger_ui,
};
use axum::middleware::from_fn;
use secrecy::ExposeSecret;
use tokio::time::Duration as TokioDuration;

use crate::shortcode::bloom_filter::{
    S2L_SNAPSHOT_KEY, build_bloom_state, not_disable_bf_snapshots,
};
use crate::state::AppState;
use crate::telemetry::MakeRequestUuid;
use crate::{DatabaseType, capture_client_meta};
use anyhow::{Context, Result};
use axum::http::{Request, Response};
use axum::{
    Router,
    http::HeaderName,
    middleware::from_fn_with_state,
    routing::{get, post},
};
use std::collections::HashSet;

use chrono::Duration;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::signal;
use tower::ServiceBuilder;
use tower_governor::{GovernorLayer, governor::GovernorConfigBuilder};
use tower_http::{
    request_id::{PropagateRequestIdLayer, SetRequestIdLayer},
    services::ServeDir,
    trace::TraceLayer,
};
use tracing::Span;

pub async fn build_router(state: AppState) -> Result<Router<AppState>, anyhow::Error> {
    // Define the tracing layer for request/response logging
    crate::templates::build_templates(state.clone()).context("Failed to build templates")?;
    let trace_layer = TraceLayer::new_for_http()
        .make_span_with(|req: &Request<_>| {
            let ua = req
                .headers()
                .get("user-agent")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("-");
            tracing::info_span!("http",
                method = %req.method(),
                uri = %req.uri(),
                user_agent = %ua,
            )
        })
        .on_request(|req: &Request<_>, _span: &Span| {
            tracing::info!(
                "\nrequest:\n  method: {}\n  uri: {}\n  headers:\n{:#?}",
                req.method(),
                req.uri(),
                req.headers()
            );
        })
        .on_response(|res: &Response<_>, latency: TokioDuration, _span: &Span| {
            tracing::info!(
                "\nresponse:\n  status: {}\n  elapsed_ms: {}\n  headers:\n{:#?}",
                res.status(),
                latency.as_millis(),
                res.headers()
            );
        });

    let x_request_id = HeaderName::from_static("x-request-id");

    // Create rate limiting configuration if enabled
    let rate_limit_layer = if state.config.rate_limiting.enabled {
        let governor_conf = GovernorConfigBuilder::default()
            .per_second(state.config.rate_limiting.requests_per_second)
            .burst_size(state.config.rate_limiting.burst_size)
            .use_headers()
            .finish()
            .context("Failed to create rate limiting configuration")?;

        // Start background cleanup task
        let governor_limiter = governor_conf.limiter().clone();
        let interval = TokioDuration::from_secs(60);
        tokio::spawn(async move {
            let mut cleanup_interval = tokio::time::interval(interval);
            loop {
                cleanup_interval.tick().await;
                tracing::info!("rate limiting storage size: {}", governor_limiter.len());
                governor_limiter.retain_recent();
            }
        });

        Some(GovernorLayer::new(governor_conf))
    } else {
        None
    };

    // Build public routes (no authentication required)
    let public_routes = Router::new()
        .route("/", get(get_index))
        .nest_service("/static", ServeDir::new("static"))
        .route("/api/docs/openapi.yaml", get(serve_openapi_spec))
        .route("/api/docs", get(serve_swagger_ui))
        .route("/{id}", get(get_redirect))
        .route("/api/health_check", get(health_check))
        .route("/api/redirect/{id}", get(get_redirect));

    // Build public rate-limited shorten endpoint
    let mut public_shorten = Router::new().route("/api/public/shorten", post(post_shorten));

    if let Some(rate_layer) = rate_limit_layer.clone() {
        public_shorten = public_shorten.layer(rate_layer);
    }

    // Build protected API routes (requires API key)
    let mut protected_api = Router::new()
        .route("/api/shorten", post(post_shorten))
        .route_layer(from_fn_with_state(state.clone(), check_api_key));

    if let Some(rate_layer) = rate_limit_layer {
        protected_api = protected_api.layer(rate_layer);
    }

    // Build protected admin routes (requires API key)
    let protected_admin = Router::new()
        .route("/admin", get(get_admin_dashboard))
        .route("/admin/profile", get(get_user_profile))
        .route("/admin/login", get(get_login))
        .route("/admin/register", get(get_register))
        .route("/admin/users", get(get_users))
        .route("/admin/urls", get(get_urls))
        .route("/admin/analytics", get(get_analytics));
    // TODO: Add session-based auth middleware once implemented

    // Merge all routes together
    let mut router = Router::new()
        .merge(public_routes)
        .merge(public_shorten)
        .merge(protected_api)
        .merge(protected_admin)
        .layer(
            ServiceBuilder::new()
                .layer(SetRequestIdLayer::new(
                    x_request_id.clone(),
                    MakeRequestUuid,
                ))
                .layer(trace_layer)
                .layer(PropagateRequestIdLayer::new(x_request_id)),
        );

    if matches!(state.config.database.r#type, DatabaseType::Postgres) {
        router = router
            .nest("/api/v1/auth", auth::router())
            .nest("/api/v1/user", users::router())
            .layer(from_fn(capture_client_meta));
    }

    Ok(router)
}
