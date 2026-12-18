//! External dependency detection and mock/stub generation.
//!
//! Scans source code to detect calls to 3rd-party services (Stripe, SendGrid, Twilio, AWS, etc.)
//! and generates language-appropriate mocks/stubs for use in tests.

use wrkr_parser::Language;
use std::collections::HashMap;

/// A detected external service dependency.
#[derive(Debug, Clone)]
pub struct ExternalDep {
    pub service: ServiceType,
    pub name: String,
    pub calls: Vec<ExternalCall>,
}

/// A specific call to an external service.
#[derive(Debug, Clone)]
pub struct ExternalCall {
    pub method_name: String,
    pub file_path: String,
    pub line: u32,
    pub args_count: usize,
    pub returns_type: String,
}

/// Known external service categories.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ServiceType {
    Payment,
    Email,
    SMS,
    Storage,
    Auth,
    Analytics,
    Search,
    Cache,
    Queue,
    Database,
    Http,
    Other(String),
}

impl std::fmt::Display for ServiceType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Payment => write!(f, "Payment"),
            Self::Email => write!(f, "Email"),
            Self::SMS => write!(f, "SMS"),
            Self::Storage => write!(f, "Storage"),
            Self::Auth => write!(f, "Auth"),
            Self::Analytics => write!(f, "Analytics"),
            Self::Search => write!(f, "Search"),
            Self::Cache => write!(f, "Cache"),
            Self::Queue => write!(f, "Queue"),
            Self::Database => write!(f, "Database"),
            Self::Http => write!(f, "HTTP"),
            Self::Other(s) => write!(f, "{}", s),
        }
    }
}

struct ServicePattern {
    keywords: &'static [&'static str],
    service_type: ServiceType,
    name: &'static str,
    common_methods: &'static [&'static str],
}

const SERVICE_PATTERNS: &[ServicePattern] = &[
    ServicePattern { keywords: &["stripe", "Stripe"], service_type: ServiceType::Payment, name: "Stripe", common_methods: &["charges.create", "customers.create", "paymentIntents.create", "subscriptions.create"] },
    ServicePattern { keywords: &["paypal", "PayPal", "braintree"], service_type: ServiceType::Payment, name: "PayPal", common_methods: &["payment.create", "execute"] },
    ServicePattern { keywords: &["sendgrid", "SendGrid", "@sendgrid"], service_type: ServiceType::Email, name: "SendGrid", common_methods: &["send", "sendMultiple"] },
    ServicePattern { keywords: &["ses.", "SES.", "aws-sdk.*ses", "SESClient"], service_type: ServiceType::Email, name: "AWS SES", common_methods: &["sendEmail", "sendRawEmail"] },
    ServicePattern { keywords: &["twilio", "Twilio"], service_type: ServiceType::SMS, name: "Twilio", common_methods: &["messages.create", "calls.create"] },
    ServicePattern { keywords: &["s3.", "S3Client", "aws-sdk.*s3", "getObject", "putObject"], service_type: ServiceType::Storage, name: "AWS S3", common_methods: &["getObject", "putObject", "deleteObject", "listObjects"] },
    ServicePattern { keywords: &["firebase", "Firebase", "firestore"], service_type: ServiceType::Database, name: "Firebase", common_methods: &["doc", "collection", "set", "get", "update", "delete"] },
    ServicePattern { keywords: &["redis", "Redis", "ioredis", "createClient"], service_type: ServiceType::Cache, name: "Redis", common_methods: &["get", "set", "del", "hget", "hset", "expire"] },
    ServicePattern { keywords: &["elasticsearch", "ElasticSearch", "@elastic"], service_type: ServiceType::Search, name: "Elasticsearch", common_methods: &["index", "search", "delete", "bulk"] },
    ServicePattern { keywords: &["rabbitmq", "amqplib", "amqp"], service_type: ServiceType::Queue, name: "RabbitMQ", common_methods: &["sendToQueue", "publish", "consume"] },
    ServicePattern { keywords: &["sqs.", "SQSClient", "aws-sdk.*sqs"], service_type: ServiceType::Queue, name: "AWS SQS", common_methods: &["sendMessage", "receiveMessage", "deleteMessage"] },
    ServicePattern { keywords: &["auth0", "Auth0"], service_type: ServiceType::Auth, name: "Auth0", common_methods: &["getUser", "createUser", "updateUser"] },
    ServicePattern { keywords: &["cloudinary", "Cloudinary"], service_type: ServiceType::Storage, name: "Cloudinary", common_methods: &["upload", "destroy", "explicit"] },
    ServicePattern { keywords: &["algolia", "Algolia", "algoliasearch"], service_type: ServiceType::Search, name: "Algolia", common_methods: &["search", "saveObject", "deleteObject"] },
    ServicePattern { keywords: &["segment", "analytics.track", "analytics.identify"], service_type: ServiceType::Analytics, name: "Segment", common_methods: &["track", "identify", "page", "group"] },
    ServicePattern { keywords: &["dynamodb", "DynamoDBClient"], service_type: ServiceType::Database, name: "DynamoDB", common_methods: &["putItem", "getItem", "query", "scan", "deleteItem"] },
    ServicePattern { keywords: &["kafka", "Kafka", "kafkajs"], service_type: ServiceType::Queue, name: "Kafka", common_methods: &["send", "producer", "consumer"] },
];

/// Detect external service dependencies, filtering out routes that belong to
/// registered internal services in the catalog.
pub fn detect_external_deps_with_catalog(
    sources: &HashMap<String, String>,
    catalog: &crate::org_graph::ServiceCatalog,
) -> Vec<ExternalDep> {
    let mut all = detect_external_deps(sources);

    all.retain(|dep| {
        if dep.service == ServiceType::Http {
            let ownership = catalog.classify_route(&dep.name);
            matches!(ownership, crate::org_graph::RouteOwnership::External)
        } else {
            true
        }
    });

    all
}

/// Detect external service dependencies in source code.
pub fn detect_external_deps(sources: &HashMap<String, String>) -> Vec<ExternalDep> {
    let mut deps_map: HashMap<String, ExternalDep> = HashMap::new();

    let openai_keywords: &[&str] = &["openai", "OpenAI", "ChatCompletion", "gpt-"];
    let openai_methods: &[&str] = &["create", "chat.completions.create"];

    for (file_path, source) in sources {
        // OpenAI detection (cannot be in const due to ServiceType::Other)
        if openai_keywords.iter().any(|kw| source.contains(kw)) {
            let dep = deps_map.entry("OpenAI".to_string()).or_insert_with(|| ExternalDep {
                service: ServiceType::Other("AI".into()),
                name: "OpenAI".into(),
                calls: Vec::new(),
            });
            for (line_num, line) in source.lines().enumerate() {
                for method in openai_methods {
                    if line.contains(method) && (line.contains("openai") || line.contains("OpenAI") || line.contains("chat")) {
                        dep.calls.push(ExternalCall {
                            method_name: method.to_string(),
                            file_path: file_path.clone(),
                            line: (line_num + 1) as u32,
                            args_count: count_args(line, method),
                            returns_type: "Promise<any>".into(),
                        });
                    }
                }
            }
        }

        for pattern in SERVICE_PATTERNS {
            let found = pattern.keywords.iter().any(|kw| source.contains(kw));
            if !found { continue; }

            let dep = deps_map.entry(pattern.name.to_string()).or_insert_with(|| ExternalDep {
                service: pattern.service_type.clone(),
                name: pattern.name.to_string(),
                calls: Vec::new(),
            });

            for (line_num, line) in source.lines().enumerate() {
                for method in pattern.common_methods {
                    if line.contains(method) {
                        dep.calls.push(ExternalCall {
                            method_name: method.to_string(),
                            file_path: file_path.clone(),
                            line: (line_num + 1) as u32,
                            args_count: count_args(line, method),
                            returns_type: "Promise<any>".into(),
                        });
                    }
                }
            }
        }

        // Detect generic HTTP calls to external URLs
        detect_generic_http_calls(source, file_path, &mut deps_map);
    }

    deps_map.into_values().collect()
}

fn detect_generic_http_calls(source: &str, file_path: &str, deps: &mut HashMap<String, ExternalDep>) {
    for (line_num, line) in source.lines().enumerate() {
        let lower = line.to_lowercase();
        if (lower.contains("fetch(") || lower.contains("axios.") || lower.contains("http.") || lower.contains("request("))
            && (lower.contains("https://") || lower.contains("http://"))
            && !lower.contains("localhost") && !lower.contains("127.0.0.1")
        {
            // Extract the URL domain
            if let Some(url_start) = line.find("http") {
                let url = &line[url_start..];
                let domain: String = url.chars()
                    .take_while(|c| !c.is_whitespace() && *c != '\'' && *c != '"' && *c != '`' && *c != ')')
                    .collect();
                if let Some(host) = extract_host(&domain) {
                    let dep = deps.entry(host.clone()).or_insert_with(|| ExternalDep {
                        service: ServiceType::Http,
                        name: host.clone(),
                        calls: Vec::new(),
                    });
                    dep.calls.push(ExternalCall {
                        method_name: "HTTP call".into(),
                        file_path: file_path.into(),
                        line: (line_num + 1) as u32,
                        args_count: 1,
                        returns_type: "Response".into(),
                    });
                }
            }
        }
    }
}

/// Generate mock/stub code for detected external dependencies.
pub fn generate_mocks(deps: &[ExternalDep], lang: Language) -> String {
    match lang {
        Language::TypeScript | Language::Tsx => generate_ts_mocks(deps),
        Language::Python => generate_py_mocks(deps),
        Language::Rust => generate_rust_mocks(deps),
        Language::Go => generate_go_mocks(deps),
        _ => generate_ts_mocks(deps),
    }
}

fn generate_ts_mocks(deps: &[ExternalDep]) -> String {
    let mut out = String::new();
    out.push_str("// Generated by wrkr — external service mocks\n");
    out.push_str("// These mocks replace real 3rd-party calls in tests\n\n");

    for dep in deps {
        out.push_str(&format!("// ── {} ({}) ──\n", dep.name, dep.service));

        let mock_name = dep.name.replace([' ', '-', '.'], "").to_lowercase();
        out.push_str(&format!("export const mock{} = {{\n", capitalize(&mock_name)));

        let mut seen_methods = std::collections::HashSet::new();
        for call in &dep.calls {
            let method = call.method_name.split('.').last().unwrap_or(&call.method_name);
            if !seen_methods.insert(method.to_string()) { continue; }

            let return_val = mock_return_value(&dep.service, method);
            out.push_str(&format!("  {}: jest.fn().mockResolvedValue({}),\n", method, return_val));
        }
        out.push_str("};\n\n");

        // Jest module mock
        out.push_str(&format!("// jest.mock('{}', () => mock{});\n\n", mock_name, capitalize(&mock_name)));
    }

    // MSW handlers for HTTP services
    let http_deps: Vec<_> = deps.iter().filter(|d| d.service == ServiceType::Http).collect();
    if !http_deps.is_empty() {
        out.push_str("// MSW (Mock Service Worker) handlers\n");
        out.push_str("import { rest } from 'msw';\n");
        out.push_str("import { setupServer } from 'msw/node';\n\n");
        out.push_str("export const handlers = [\n");
        for dep in http_deps {
            for _call in &dep.calls {
                out.push_str(&format!("  rest.all('{}/*', (req, res, ctx) => {{\n", dep.name));
                out.push_str("    return res(ctx.status(200), ctx.json({ ok: true }));\n");
                out.push_str("  }),\n");
            }
        }
        out.push_str("];\n\n");
        out.push_str("export const mockServer = setupServer(...handlers);\n\n");
        out.push_str("// In test setup:\n");
        out.push_str("// beforeAll(() => mockServer.listen());\n");
        out.push_str("// afterEach(() => mockServer.resetHandlers());\n");
        out.push_str("// afterAll(() => mockServer.close());\n");
    }

    out
}

fn generate_py_mocks(deps: &[ExternalDep]) -> String {
    let mut out = String::new();
    out.push_str("# Generated by wrkr — external service mocks\n");
    out.push_str("from unittest.mock import MagicMock, patch, AsyncMock\n\n");

    for dep in deps {
        out.push_str(&format!("# ── {} ({}) ──\n", dep.name, dep.service));
        let mock_name = dep.name.replace([' ', '-', '.'], "_").to_lowercase();
        out.push_str(&format!("mock_{} = MagicMock()\n", mock_name));

        let mut seen = std::collections::HashSet::new();
        for call in &dep.calls {
            let method = call.method_name.split('.').last().unwrap_or(&call.method_name);
            if !seen.insert(method.to_string()) { continue; }
            let return_val = mock_return_value_py(&dep.service, method);
            out.push_str(&format!("mock_{}.{}.return_value = {}\n", mock_name, method, return_val));
        }
        out.push_str("\n");
    }

    out.push_str("\n# Usage in tests:\n");
    out.push_str("# @patch('module.stripe_client', mock_stripe)\n");
    out.push_str("# def test_payment(mock):\n");
    out.push_str("#     ...\n");

    out
}

fn generate_rust_mocks(deps: &[ExternalDep]) -> String {
    let mut out = String::new();
    out.push_str("// Generated by wrkr — external service mocks\n");
    out.push_str("// Use mockall or wiremock for HTTP-level mocking\n\n");
    out.push_str("use wiremock::{MockServer, Mock, ResponseTemplate};\n");
    out.push_str("use wiremock::matchers::{method, path};\n\n");

    for dep in deps {
        out.push_str(&format!("// ── {} ({}) ──\n", dep.name, dep.service));
        let fn_name = dep.name.replace([' ', '-', '.'], "_").to_lowercase();
        out.push_str(&format!("pub async fn setup_{}_mocks(server: &MockServer) {{\n", fn_name));

        let mut seen = std::collections::HashSet::new();
        for call in &dep.calls {
            let method_name = call.method_name.split('.').last().unwrap_or(&call.method_name);
            if !seen.insert(method_name.to_string()) { continue; }
            out.push_str(&format!("    Mock::given(method(\"POST\"))\n"));
            out.push_str(&format!("        .and(path(\"/v1/{}\"))\n", method_name));
            out.push_str("        .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({ \"ok\": true })))\n");
            out.push_str("        .mount(server).await;\n\n");
        }
        out.push_str("}\n\n");
    }

    out
}

fn generate_go_mocks(deps: &[ExternalDep]) -> String {
    let mut out = String::new();
    out.push_str("// Generated by wrkr — external service mocks\n");
    out.push_str("package mocks\n\n");
    out.push_str("import (\n\t\"net/http\"\n\t\"net/http/httptest\"\n)\n\n");

    for dep in deps {
        let fn_name = dep.name.replace([' ', '-', '.'], "_");
        out.push_str(&format!("// Mock{} creates a test server for {} calls.\n", capitalize(&fn_name), dep.name));
        out.push_str(&format!("func Mock{}() *httptest.Server {{\n", capitalize(&fn_name)));
        out.push_str("\treturn httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {\n");
        out.push_str("\t\tw.Header().Set(\"Content-Type\", \"application/json\")\n");
        out.push_str("\t\tw.WriteHeader(http.StatusOK)\n");
        out.push_str("\t\tw.Write([]byte(`{\"ok\": true}`))\n");
        out.push_str("\t}))\n");
        out.push_str("}\n\n");
    }

    out
}

fn mock_return_value(service: &ServiceType, method: &str) -> String {
    match service {
        ServiceType::Payment => match method {
            "create" => "{ id: 'ch_mock_123', status: 'succeeded', amount: 1000, currency: 'usd' }".into(),
            _ => "{ id: 'mock_123', status: 'active' }".into(),
        },
        ServiceType::Email => "{ statusCode: 202, body: '', headers: {} }".into(),
        ServiceType::SMS => "{ sid: 'SM_mock_123', status: 'sent' }".into(),
        ServiceType::Storage => match method {
            "getObject" | "get" => "{ Body: Buffer.from('mock-data'), ContentType: 'application/json' }".into(),
            "putObject" | "upload" => "{ ETag: '\"mock-etag\"', Location: 'https://mock.s3.amazonaws.com/key' }".into(),
            _ => "{ ok: true }".into(),
        },
        ServiceType::Cache => match method {
            "get" | "hget" => "'mock-cached-value'".into(),
            _ => "'OK'".into(),
        },
        ServiceType::Search => "{ hits: { total: 1, hits: [{ _id: '1', _source: { title: 'mock' } }] } }".into(),
        ServiceType::Queue => "{ MessageId: 'mock-msg-123' }".into(),
        _ => "{ ok: true }".into(),
    }
}

fn mock_return_value_py(service: &ServiceType, _method: &str) -> String {
    match service {
        ServiceType::Payment => "{'id': 'ch_mock_123', 'status': 'succeeded', 'amount': 1000}".into(),
        ServiceType::Email => "MagicMock(status_code=202)".into(),
        ServiceType::SMS => "MagicMock(sid='SM_mock_123', status='sent')".into(),
        ServiceType::Storage => "MagicMock(read=lambda: b'mock-data')".into(),
        ServiceType::Cache => "'mock-cached-value'".into(),
        _ => "MagicMock()".into(),
    }
}

fn count_args(line: &str, method: &str) -> usize {
    if let Some(pos) = line.find(method) {
        let after = &line[pos + method.len()..];
        if let Some(paren_start) = after.find('(') {
            let inner = &after[paren_start + 1..];
            if let Some(paren_end) = inner.find(')') {
                let args = &inner[..paren_end];
                if args.trim().is_empty() { return 0; }
                return args.split(',').count();
            }
        }
    }
    0
}

fn extract_host(url: &str) -> Option<String> {
    let without_scheme = url.strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))?;
    let host: String = without_scheme.chars()
        .take_while(|c| *c != '/' && *c != ':' && *c != '?')
        .collect();
    if host.is_empty() || host == "localhost" || host.starts_with("127.") || host.starts_with("0.") {
        None
    } else {
        Some(format!("https://{}", host))
    }
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().chain(c).collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detect_stripe() {
        let mut sources = HashMap::new();
        sources.insert("payments.ts".into(), "const stripe = new Stripe(key);\nawait stripe.charges.create({ amount: 100 });".into());
        let deps = detect_external_deps(&sources);
        assert!(deps.iter().any(|d| d.name == "Stripe"));
    }

    #[test]
    fn detect_sendgrid() {
        let mut sources = HashMap::new();
        sources.insert("email.ts".into(), "import sgMail from '@sendgrid/mail';\nawait sgMail.send({ to, from, subject });".into());
        let deps = detect_external_deps(&sources);
        assert!(deps.iter().any(|d| d.name == "SendGrid"));
    }

    #[test]
    fn detect_redis() {
        let mut sources = HashMap::new();
        sources.insert("cache.ts".into(), "const redis = createClient();\nawait redis.get('key');\nawait redis.set('key', 'value');".into());
        let deps = detect_external_deps(&sources);
        assert!(deps.iter().any(|d| d.name == "Redis"));
    }

    #[test]
    fn detect_generic_http() {
        let mut sources = HashMap::new();
        sources.insert("api.ts".into(), "const res = await fetch('https://api.example.com/data');".into());
        let deps = detect_external_deps(&sources);
        assert!(deps.iter().any(|d| d.service == ServiceType::Http));
    }

    #[test]
    fn generate_ts_mocks_not_empty() {
        let deps = vec![ExternalDep {
            service: ServiceType::Payment,
            name: "Stripe".into(),
            calls: vec![ExternalCall {
                method_name: "charges.create".into(),
                file_path: "pay.ts".into(),
                line: 5,
                args_count: 1,
                returns_type: "Charge".into(),
            }],
        }];
        let mocks = generate_mocks(&deps, Language::TypeScript);
        assert!(mocks.contains("mockStripe"));
        assert!(mocks.contains("create"));
    }

    #[test]
    fn generate_py_mocks_not_empty() {
        let deps = vec![ExternalDep {
            service: ServiceType::Email,
            name: "SendGrid".into(),
            calls: vec![ExternalCall {
                method_name: "send".into(),
                file_path: "email.py".into(),
                line: 10,
                args_count: 1,
                returns_type: "Response".into(),
            }],
        }];
        let mocks = generate_mocks(&deps, Language::Python);
        assert!(mocks.contains("mock_sendgrid"));
        assert!(mocks.contains("send"));
    }

    #[test]
    fn extract_host_works() {
        assert_eq!(extract_host("https://api.stripe.com/v1/charges"), Some("https://api.stripe.com".into()));
        assert_eq!(extract_host("http://localhost:3000"), None);
    }
}
