//! Form → API → Backend → DB flow tracing and end-to-end test generation.
//!
//! Chains together:
//! 1. UI form discovery (uitestgen) → finds forms with fields, actions, methods
//! 2. API route extraction (apitestgen) → finds route handlers
//! 3. Cross-service matching (cross_service) → links forms to routes
//! 4. Dataflow analysis → traces data from handler params to DB calls
//! 5. Generates end-to-end tests that validate the entire form→API→DB chain

use crate::apitestgen::{ApiRoute, HttpMethod, ParamLocation};
use crate::cross_service::HttpClientCall;
use crate::uitestgen::{FormInfo, InteractiveElement, UiComponent};
use wrkr_parser::Language;
use std::collections::HashMap;

/// A traced data flow from UI form → API endpoint → DB operation.
#[derive(Debug, Clone)]
pub struct TracedFlow {
    pub form: FormContext,
    pub api: ApiContext,
    pub db_ops: Vec<DbOperation>,
    pub validations: Vec<ValidationStep>,
    pub side_effects: Vec<SideEffect>,
}

/// Context about the originating UI form.
#[derive(Debug, Clone)]
pub struct FormContext {
    pub component_name: String,
    pub file_path: String,
    pub action_url: String,
    pub method: String,
    pub fields: Vec<FormField>,
}

/// A form field with type information.
#[derive(Debug, Clone)]
pub struct FormField {
    pub name: String,
    pub input_type: String,
    pub required: bool,
    pub validation_pattern: Option<String>,
}

/// Context about the API endpoint handling the form submission.
#[derive(Debug, Clone)]
pub struct ApiContext {
    pub route_path: String,
    pub http_method: HttpMethod,
    pub handler_name: String,
    pub file_path: String,
    pub params: Vec<ApiParamInfo>,
    pub response_shape: Option<String>,
}

/// API parameter metadata.
#[derive(Debug, Clone)]
pub struct ApiParamInfo {
    pub name: String,
    pub location: ParamLocation,
    pub required: bool,
    pub param_type: String,
}

/// A database operation discovered in the handler.
#[derive(Debug, Clone)]
pub struct DbOperation {
    pub op_type: DbOpType,
    pub table_or_collection: String,
    pub fields_written: Vec<String>,
    pub fields_read: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum DbOpType {
    Insert,
    Update,
    Delete,
    Select,
    Upsert,
}

/// A validation step between form submission and DB write.
#[derive(Debug, Clone)]
pub struct ValidationStep {
    pub field: String,
    pub check_type: String,
    pub description: String,
}

/// A side effect triggered by the flow (email, notification, etc.).
#[derive(Debug, Clone)]
pub struct SideEffect {
    pub effect_type: String,
    pub description: String,
}

/// Trace form→API→DB flows from discovered components and routes.
pub fn trace_flows(
    components: &[UiComponent],
    routes: &[ApiRoute],
    client_calls: &[HttpClientCall],
    handler_sources: &HashMap<String, String>,
) -> Vec<TracedFlow> {
    let mut flows = Vec::new();

    for comp in components {
        for form in &comp.forms {
            let action = form.action.as_deref().unwrap_or("");
            let method = form.method.as_deref().unwrap_or("POST").to_uppercase();

            // Find matching route
            let matched_route = find_matching_route(action, &method, routes, client_calls);
            if let Some(route) = matched_route {
                let form_ctx = FormContext {
                    component_name: comp.name.clone(),
                    file_path: comp.file_path.clone(),
                    action_url: action.to_string(),
                    method: method.clone(),
                    fields: form.inputs.iter().map(|inp| FormField {
                        name: inp.name.clone().unwrap_or_default(),
                        input_type: inp.element_type.clone().unwrap_or_else(|| "text".into()),
                        required: true,
                        validation_pattern: None,
                    }).filter(|f| !f.name.is_empty()).collect(),
                };

                let api_ctx = ApiContext {
                    route_path: route.path.clone(),
                    http_method: route.method.clone(),
                    handler_name: route.handler_name.clone(),
                    file_path: route.file_path.clone(),
                    params: route.params.iter().map(|p| ApiParamInfo {
                        name: p.name.clone(),
                        location: p.location.clone(),
                        required: p.required,
                        param_type: p.param_type.clone(),
                    }).collect(),
                    response_shape: None,
                };

                let handler_src = handler_sources.get(&route.handler_name)
                    .or_else(|| handler_sources.get(&route.file_path));
                let db_ops = handler_src.map(|src| extract_db_operations(src)).unwrap_or_default();
                let validations = handler_src.map(|src| extract_validations(src, &form_ctx.fields)).unwrap_or_default();
                let side_effects = handler_src.map(|src| extract_side_effects(src)).unwrap_or_default();

                flows.push(TracedFlow {
                    form: form_ctx,
                    api: api_ctx,
                    db_ops,
                    validations,
                    side_effects,
                });
            }
        }
    }

    flows
}

/// Generate end-to-end integration tests for traced flows.
pub fn generate_e2e_flow_tests(flows: &[TracedFlow], base_url: &str) -> String {
    if flows.is_empty() {
        return String::new();
    }

    let mut out = String::new();
    out.push_str("// Generated by wrkr — form→API→DB end-to-end flow tests\n");
    out.push_str("import { test, expect } from '@playwright/test';\n\n");

    for flow in flows {
        let desc = format!("{} → {} → {}",
            flow.form.component_name,
            flow.api.route_path,
            flow.db_ops.first().map(|d| d.table_or_collection.as_str()).unwrap_or("handler")
        );

        out.push_str(&format!("test.describe('Flow: {}', () => {{\n", escape(&desc)));

        // Test 1: Happy path — fill form, submit, verify API response AND DB state
        out.push_str("  test('happy path: form submit → API → DB', async ({ page, request }) => {\n");
        out.push_str(&format!("    await page.goto('{}');\n\n", base_url));

        // Fill form fields
        for field in &flow.form.fields {
            let value = sample_value(&field.name, &field.input_type);
            out.push_str(&format!("    await page.fill('[name=\"{}\"]', '{}');\n", escape(&field.name), escape(&value)));
        }

        // Submit
        out.push_str("\n    const [response] = await Promise.all([\n");
        out.push_str(&format!("      page.waitForResponse(r => r.url().includes('{}')),\n", escape(&flow.api.route_path)));
        out.push_str("      page.click('button[type=\"submit\"], input[type=\"submit\"]'),\n");
        out.push_str("    ]);\n\n");

        // Verify API response
        out.push_str("    expect(response.status()).toBeLessThan(400);\n");
        out.push_str("    const body = await response.json();\n");
        out.push_str("    expect(typeof body).toBe('object');\n");

        // Verify DB state via API (if we know the read endpoint)
        for db_op in &flow.db_ops {
            if db_op.op_type == DbOpType::Insert {
                out.push_str(&format!("    // Verify {} was inserted\n", db_op.table_or_collection));
                if let Some(id_field) = db_op.fields_written.iter().find(|f| f.contains("id")) {
                    out.push_str(&format!("    expect(body.{}).toBeTruthy();\n", id_field));
                }
            }
        }
        out.push_str("  });\n\n");

        // Test 2: Validation — submit with each required field empty
        for field in flow.form.fields.iter().filter(|f| f.required) {
            out.push_str(&format!("  test('validation: {} is required', async ({{ page, request }}) => {{\n", escape(&field.name)));
            out.push_str(&format!("    await page.goto('{}');\n\n", base_url));

            // Fill all fields EXCEPT this one
            for other in &flow.form.fields {
                if other.name != field.name {
                    let value = sample_value(&other.name, &other.input_type);
                    out.push_str(&format!("    await page.fill('[name=\"{}\"]', '{}');\n", escape(&other.name), escape(&value)));
                }
            }

            out.push_str("\n    await page.click('button[type=\"submit\"], input[type=\"submit\"]');\n\n");
            out.push_str("    // Either client-side validation fires, or server returns 400+\n");
            out.push_str("    const hasError = await page.locator(':invalid, [aria-invalid=\"true\"], .error, [role=\"alert\"]').count();\n");
            out.push_str("    expect(hasError).toBeGreaterThan(0);\n");
            out.push_str("  });\n\n");
        }

        // Test 3: XSS — inject script tags in text fields
        let text_fields: Vec<_> = flow.form.fields.iter()
            .filter(|f| matches!(f.input_type.as_str(), "text" | "email" | "search" | "url" | "textarea"))
            .collect();
        if !text_fields.is_empty() {
            out.push_str("  test('security: XSS payloads are sanitized', async ({ page }) => {\n");
            out.push_str(&format!("    await page.goto('{}');\n\n", base_url));
            for field in &text_fields {
                out.push_str(&format!("    await page.fill('[name=\"{}\"]', '<script>alert(\"xss\")</script>');\n", escape(&field.name)));
            }
            // Fill remaining required fields normally
            for field in flow.form.fields.iter().filter(|f| !text_fields.iter().any(|t| t.name == f.name)) {
                let value = sample_value(&field.name, &field.input_type);
                out.push_str(&format!("    await page.fill('[name=\"{}\"]', '{}');\n", escape(&field.name), escape(&value)));
            }
            out.push_str("\n    await page.click('button[type=\"submit\"], input[type=\"submit\"]');\n");
            out.push_str("    await page.waitForTimeout(500);\n\n");
            out.push_str("    // Verify no script elements were injected into the DOM\n");
            out.push_str("    const scripts = await page.locator('script:not([src])').count();\n");
            out.push_str("    expect(scripts).toBe(0);\n");
            out.push_str("  });\n\n");
        }

        // Test 4: API direct — bypass UI, hit API directly
        out.push_str("  test('API direct: valid payload returns success', async ({ request }) => {\n");
        let payload: Vec<String> = flow.form.fields.iter()
            .map(|f| format!("      {}: '{}'", escape(&f.name), sample_value(&f.name, &f.input_type)))
            .collect();
        out.push_str(&format!("    const response = await request.{}('{}{}', {{\n",
            match flow.api.http_method { HttpMethod::Get => "get", HttpMethod::Post => "post", HttpMethod::Put => "put", HttpMethod::Patch => "patch", HttpMethod::Delete => "delete" },
            base_url,
            flow.api.route_path,
        ));
        out.push_str("      data: {\n");
        out.push_str(&payload.join(",\n"));
        out.push_str("\n      }\n    });\n\n");
        out.push_str("    expect(response.status()).toBeLessThan(400);\n");
        out.push_str("    const body = await response.json();\n");
        out.push_str("    expect(Object.keys(body).length).toBeGreaterThan(0);\n");
        out.push_str("  });\n\n");

        // Test 5: API direct — empty body returns 400
        if matches!(flow.api.http_method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Patch) {
            out.push_str("  test('API direct: empty body returns 400', async ({ request }) => {\n");
            out.push_str(&format!("    const response = await request.post('{}{}', {{\n", base_url, flow.api.route_path));
            out.push_str("      data: {}\n    });\n\n");
            out.push_str("    expect(response.status()).toBeGreaterThanOrEqual(400);\n");
            out.push_str("  });\n\n");
        }

        // Test 6: Side effect verification
        for effect in &flow.side_effects {
            out.push_str(&format!("  test('side effect: {} triggered on submit', async ({{ page }}) => {{\n", escape(&effect.effect_type)));
            out.push_str(&format!("    // {}\n", effect.description));
            out.push_str(&format!("    await page.goto('{}');\n", base_url));
            for field in &flow.form.fields {
                let value = sample_value(&field.name, &field.input_type);
                out.push_str(&format!("    await page.fill('[name=\"{}\"]', '{}');\n", escape(&field.name), escape(&value)));
            }
            out.push_str("    await page.click('button[type=\"submit\"], input[type=\"submit\"]');\n");
            out.push_str("    await page.waitForTimeout(1000);\n");
            out.push_str("    // Verify side effect occurred (check toast, redirect, or API call)\n");
            out.push_str("    const notification = await page.locator('[role=\"alert\"], .toast, .notification, .success').count();\n");
            out.push_str("    expect(notification).toBeGreaterThan(0);\n");
            out.push_str("  });\n\n");
        }

        out.push_str("});\n\n");
    }

    out
}

fn find_matching_route<'a>(
    action: &str,
    method: &str,
    routes: &'a [ApiRoute],
    client_calls: &[HttpClientCall],
) -> Option<&'a ApiRoute> {
    if !action.is_empty() {
        let action_path = action.split('?').next().unwrap_or(action);
        for route in routes {
            if paths_match(&route.path, action_path) && method_matches(&route.method, method) {
                return Some(route);
            }
        }
    }

    // Try to match via client calls that reference this action
    for call in client_calls {
        if !action.is_empty() && call.url_pattern.contains(action) {
            for route in routes {
                if paths_match(&route.path, &call.url_pattern) {
                    return Some(route);
                }
            }
        }
    }

    // Event handler pattern: form action is a method name (onSubmit, save, handleSubmit, etc.)
    // from any framework. Look for client calls whose caller_name matches the action.
    if !action.is_empty() {
        for call in client_calls {
            if call.caller_name == action {
                for route in routes {
                    if paths_match(&route.path, &call.url_pattern) {
                        return Some(route);
                    }
                }
            }
        }
    }

    // Last resort: method match on routes that look like they handle forms
    for route in routes {
        if method_matches(&route.method, method) && (
            route.path.contains("submit") || route.path.contains("create") ||
            route.path.contains("register") || route.path.contains("login") ||
            route.path.contains("signup") || route.path.contains("contact")
        ) {
            return Some(route);
        }
    }

    None
}

fn paths_match(route_path: &str, action_path: &str) -> bool {
    let normalize = |p: &str| p.trim_end_matches('/').to_lowercase();
    let rp = normalize(route_path);
    let ap = normalize(action_path);

    if rp == ap { return true; }

    // Handle parameterized routes: /api/users/:id matches /api/users/{userId}
    let r_parts: Vec<&str> = rp.split('/').collect();
    let a_parts: Vec<&str> = ap.split('/').collect();
    if r_parts.len() != a_parts.len() { return false; }

    r_parts.iter().zip(a_parts.iter()).all(|(r, a)| {
        r == a || r.starts_with(':') || r.starts_with('{') || a.starts_with(':') || a.starts_with('{')
    })
}

fn method_matches(route_method: &HttpMethod, form_method: &str) -> bool {
    match (route_method, form_method.to_uppercase().as_str()) {
        (HttpMethod::Get, "GET") => true,
        (HttpMethod::Post, "POST") => true,
        (HttpMethod::Put, "PUT") => true,
        (HttpMethod::Patch, "PATCH") => true,
        (HttpMethod::Delete, "DELETE") => true,
        _ => false,
    }
}

/// Extract database operations from handler source code.
fn extract_db_operations(source: &str) -> Vec<DbOperation> {
    let mut ops = Vec::new();
    let lower = source.to_lowercase();

    // SQL patterns
    let sql_patterns = [
        ("insert into", DbOpType::Insert),
        ("insert_into", DbOpType::Insert),
        ("create(", DbOpType::Insert),
        (".create(", DbOpType::Insert),
        (".insert(", DbOpType::Insert),
        ("insertone(", DbOpType::Insert),
        ("insertmany(", DbOpType::Insert),
        ("update ", DbOpType::Update),
        (".update(", DbOpType::Update),
        (".updateone(", DbOpType::Update),
        (".updatemany(", DbOpType::Update),
        (".findoneandupdate(", DbOpType::Update),
        ("delete from", DbOpType::Delete),
        (".delete(", DbOpType::Delete),
        (".deleteone(", DbOpType::Delete),
        (".deletemany(", DbOpType::Delete),
        (".destroy(", DbOpType::Delete),
        (".remove(", DbOpType::Delete),
        ("select ", DbOpType::Select),
        (".find(", DbOpType::Select),
        (".findone(", DbOpType::Select),
        (".findbyid(", DbOpType::Select),
        (".findall(", DbOpType::Select),
        ("upsert", DbOpType::Upsert),
    ];

    for (pattern, op_type) in &sql_patterns {
        if lower.contains(pattern) {
            let table = extract_table_name(source, pattern);
            if !ops.iter().any(|o: &DbOperation| o.table_or_collection == table && o.op_type == *op_type) {
                ops.push(DbOperation {
                    op_type: op_type.clone(),
                    table_or_collection: table,
                    fields_written: extract_fields_near(source, pattern),
                    fields_read: vec![],
                });
            }
        }
    }

    ops
}

/// Extract validation patterns from handler source.
fn extract_validations(source: &str, form_fields: &[FormField]) -> Vec<ValidationStep> {
    let mut validations = Vec::new();
    let lower = source.to_lowercase();

    for field in form_fields {
        let field_lower = field.name.to_lowercase();

        if lower.contains(&format!("!{}", field_lower)) || lower.contains(&format!("!req.body.{}", field_lower)) {
            validations.push(ValidationStep {
                field: field.name.clone(),
                check_type: "required".into(),
                description: format!("{} is checked for presence", field.name),
            });
        }

        if field.input_type == "email" && (lower.contains("email") && (lower.contains("valid") || lower.contains("regex") || lower.contains("match"))) {
            validations.push(ValidationStep {
                field: field.name.clone(),
                check_type: "format".into(),
                description: "Email format validation".into(),
            });
        }

        if lower.contains(&format!("{}.length", field_lower)) || lower.contains(&format!("len({})", field_lower)) {
            validations.push(ValidationStep {
                field: field.name.clone(),
                check_type: "length".into(),
                description: format!("{} length is checked", field.name),
            });
        }

        if lower.contains("sanitize") || lower.contains("escape") || lower.contains("xss") {
            validations.push(ValidationStep {
                field: field.name.clone(),
                check_type: "sanitization".into(),
                description: "Input sanitization applied".into(),
            });
        }
    }

    validations
}

/// Extract side effects from handler source (email, notification, logging, etc.).
fn extract_side_effects(source: &str) -> Vec<SideEffect> {
    let mut effects = Vec::new();
    let lower = source.to_lowercase();

    if lower.contains("send_email") || lower.contains("sendemail") || lower.contains("mail.send") || lower.contains("transporter.send") {
        effects.push(SideEffect { effect_type: "email".into(), description: "Sends email notification".into() });
    }
    if lower.contains("notify") || lower.contains("push_notification") || lower.contains("sendnotification") {
        effects.push(SideEffect { effect_type: "notification".into(), description: "Sends push notification".into() });
    }
    if lower.contains("emit(") || lower.contains("publish(") || lower.contains("dispatch(") {
        effects.push(SideEffect { effect_type: "event".into(), description: "Emits domain event".into() });
    }
    if lower.contains("audit") || lower.contains("activity_log") || lower.contains("activitylog") {
        effects.push(SideEffect { effect_type: "audit_log".into(), description: "Creates audit log entry".into() });
    }
    if lower.contains("cache.set") || lower.contains("cache.del") || lower.contains("cache.invalidate") || lower.contains("redis.set") {
        effects.push(SideEffect { effect_type: "cache".into(), description: "Updates cache".into() });
    }
    if lower.contains("webhook") || lower.contains("callback_url") {
        effects.push(SideEffect { effect_type: "webhook".into(), description: "Triggers webhook callback".into() });
    }

    effects
}

fn extract_table_name(source: &str, pattern: &str) -> String {
    let lower = source.to_lowercase();
    if let Some(pos) = lower.find(pattern) {
        let after = &source[pos + pattern.len()..];
        let trimmed = after.trim_start();
        let name: String = trimmed.chars()
            .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '.' || *c == '"' || *c == '\'')
            .collect();
        let clean = name.trim_matches(|c: char| c == '"' || c == '\'' || c == '(' || c == ')');
        if !clean.is_empty() {
            return clean.to_string();
        }
    }
    "unknown_table".into()
}

fn extract_fields_near(source: &str, _pattern: &str) -> Vec<String> {
    let mut fields = Vec::new();
    for word in source.split(|c: char| !c.is_alphanumeric() && c != '_') {
        if word.len() > 2 && word.len() < 30
            && !word.chars().next().map(|c| c.is_uppercase()).unwrap_or(false)
            && !["const", "let", "var", "function", "async", "await", "return", "import", "export", "from", "true", "false", "null", "undefined"].contains(&word)
        {
            if !fields.contains(&word.to_string()) && fields.len() < 20 {
                fields.push(word.to_string());
            }
        }
    }
    fields
}

fn sample_value(name: &str, input_type: &str) -> String {
    let lower = name.to_lowercase();
    match input_type {
        "email" => "test@example.com".into(),
        "password" => "V@lidP4ss!word".into(),
        "tel" | "phone" => "+1234567890".into(),
        "url" => "https://example.com".into(),
        "number" => "42".into(),
        "date" => "2025-06-15".into(),
        _ => {
            if lower.contains("email") { "test@example.com".into() }
            else if lower.contains("pass") { "V@lidP4ss!word".into() }
            else if lower.contains("name") { "Test User".into() }
            else if lower.contains("phone") || lower.contains("tel") { "+1234567890".into() }
            else if lower.contains("address") { "123 Test St".into() }
            else if lower.contains("zip") || lower.contains("postal") { "12345".into() }
            else if lower.contains("city") { "TestCity".into() }
            else if lower.contains("country") { "US".into() }
            else { "test-value".into() }
        }
    }
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_exact() {
        assert!(paths_match("/api/users", "/api/users"));
        assert!(paths_match("/api/users/", "/api/users"));
    }

    #[test]
    fn paths_match_params() {
        assert!(paths_match("/api/users/:id", "/api/users/{userId}"));
        assert!(!paths_match("/api/users", "/api/posts"));
    }

    #[test]
    fn extract_db_ops_insert() {
        let src = "await db.query('INSERT INTO users (name, email) VALUES ($1, $2)')";
        let ops = extract_db_operations(src);
        assert!(!ops.is_empty());
        assert!(ops.iter().any(|o| o.op_type == DbOpType::Insert));
    }

    #[test]
    fn extract_db_ops_mongoose() {
        let src = "const user = await User.create({ name, email });";
        let ops = extract_db_operations(src);
        assert!(ops.iter().any(|o| o.op_type == DbOpType::Insert));
    }

    #[test]
    fn extract_side_effects_email() {
        let src = "await sendEmail(user.email, 'Welcome!');";
        let effects = extract_side_effects(src);
        assert!(effects.iter().any(|e| e.effect_type == "email"));
    }

    #[test]
    fn sample_values_by_type() {
        assert_eq!(sample_value("email", "email"), "test@example.com");
        assert_eq!(sample_value("password", "password"), "V@lidP4ss!word");
        assert_eq!(sample_value("amount", "number"), "42");
    }

    #[test]
    fn generate_e2e_not_empty() {
        let flows = vec![TracedFlow {
            form: FormContext {
                component_name: "LoginForm".into(),
                file_path: "src/Login.tsx".into(),
                action_url: "/api/login".into(),
                method: "POST".into(),
                fields: vec![
                    FormField { name: "email".into(), input_type: "email".into(), required: true, validation_pattern: None },
                    FormField { name: "password".into(), input_type: "password".into(), required: true, validation_pattern: None },
                ],
            },
            api: ApiContext {
                route_path: "/api/login".into(),
                http_method: HttpMethod::Post,
                handler_name: "loginHandler".into(),
                file_path: "src/routes/auth.ts".into(),
                params: vec![],
                response_shape: None,
            },
            db_ops: vec![DbOperation {
                op_type: DbOpType::Select,
                table_or_collection: "users".into(),
                fields_written: vec![],
                fields_read: vec!["email".into(), "password_hash".into()],
            }],
            validations: vec![],
            side_effects: vec![],
        }];

        let tests = generate_e2e_flow_tests(&flows, "http://localhost:3000");
        assert!(tests.contains("LoginForm"));
        assert!(tests.contains("/api/login"));
        assert!(tests.contains("email"));
        assert!(tests.contains("password"));
        assert!(tests.contains("XSS"));
    }
}
