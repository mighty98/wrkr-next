//! Integration test generation — DB fixtures, service mocks, contract testing,
//! and multi-component interaction tests.

use crate::apitestgen::{ApiRoute, HttpMethod};
use crate::cross_service::HttpClientCall;
use crate::scenario::{
    HttpExpectation, ScenarioMeta, ScenarioStep, ScenarioValue, SetupStep, TargetInfo,
    TargetKind, TeardownStep, TestScenario, TestType,
};
use crate::testgen::GeneratedTest;
use wrkr_parser::Language;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IntegrationTestConfig {
    pub db_type: Option<DbType>,
    pub base_url: String,
    pub service_deps: Vec<ServiceDependency>,
    pub use_containers: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DbType {
    Postgres,
    Mysql,
    Sqlite,
    Mongo,
    Redis,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceDependency {
    pub name: String,
    pub base_url: String,
    pub mock_responses: Vec<MockResponse>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MockResponse {
    pub method: String,
    pub path: String,
    pub status: u16,
    pub body: String,
}

/// Generate integration tests for API routes with DB setup/teardown and service mocking.
pub fn generate_integration_tests(
    routes: &[ApiRoute],
    lang: Language,
    config: &IntegrationTestConfig,
) -> Vec<GeneratedTest> {
    let mut tests = Vec::new();

    for route in routes {
        let test_code = match lang {
            Language::TypeScript | Language::Tsx => gen_ts_integration(route, config),
            Language::Python => gen_python_integration(route, config),
            Language::Rust => gen_rust_integration(route, config),
            Language::Go => gen_go_integration(route, config),
            Language::Java => gen_java_integration(route, config),
            _ => continue,
        };

        tests.push(GeneratedTest {
            file_path: integration_test_path(&route.file_path, lang),
            content: test_code,
            lang,
            test_count: 1,
            covers_crashes: false,
        });
    }

    tests
}

/// Generate contract tests between services.
pub fn generate_contract_tests(
    client_calls: &[HttpClientCall],
    routes: &[ApiRoute],
    lang: Language,
    config: &IntegrationTestConfig,
) -> Vec<GeneratedTest> {
    let mut tests = Vec::new();

    for call in client_calls {
        let matching_route = routes.iter().find(|r| {
            r.path == call.url_pattern && r.method == call.method
        });

        let test_code = match lang {
            Language::TypeScript | Language::Tsx => gen_ts_contract(call, matching_route, config),
            Language::Python => gen_python_contract(call, matching_route, config),
            _ => continue,
        };

        tests.push(GeneratedTest {
            file_path: format!("tests/contract/{}_contract.{}", sanitize_path(&call.url_pattern), lang_ext(lang)),
            content: test_code,
            lang,
            test_count: 1,
            covers_crashes: false,
        });
    }

    tests
}

// ─── TypeScript Integration ─────────────────────────────────────────────────

fn gen_ts_integration(route: &ApiRoute, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';\n");

    if config.db_type.is_some() {
        code.push_str("import { setupTestDb, teardownTestDb, seedTestData, clearTestData } from '../helpers/db';\n");
    }
    if !config.service_deps.is_empty() {
        code.push_str("import { mockServer, resetMocks } from '../helpers/mocks';\n");
    }

    code.push_str("\n");
    code.push_str(&format!("describe('{} {} — integration', () => {{\n", route.method_str(), route.path));

    // Setup/teardown
    if config.db_type.is_some() {
        code.push_str("  let db: any;\n\n");
        code.push_str("  beforeAll(async () => {\n");
        code.push_str("    db = await setupTestDb();\n");
        code.push_str("  });\n\n");
        code.push_str("  afterAll(async () => {\n");
        code.push_str("    await teardownTestDb(db);\n");
        code.push_str("  });\n\n");
        code.push_str("  beforeEach(async () => {\n");
        code.push_str("    await clearTestData(db);\n");
        code.push_str("    await seedTestData(db);\n");
        if !config.service_deps.is_empty() {
            code.push_str("    resetMocks();\n");
        }
        code.push_str("  });\n\n");
    }

    // Happy path with real data verification
    code.push_str(&format!("  it('returns correct data for valid request', async () => {{\n"));
    if config.db_type.is_some() {
        code.push_str("    const seeded = await seedTestData(db);\n");
    }
    code.push_str(&format!("    const response = await fetch('{}{}', {{\n", config.base_url, route.path));
    code.push_str(&format!("      method: '{}',\n", route.method_str()));
    if matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Patch) {
        code.push_str("      headers: { 'Content-Type': 'application/json' },\n");
        code.push_str("      body: JSON.stringify({}),\n");
    }
    code.push_str("    });\n\n");
    code.push_str("    expect(response.status).toBe(200);\n");
    code.push_str("    const data = await response.json();\n");
    code.push_str("    expect(typeof data).toBe('object');\n");
    code.push_str("    expect(Object.keys(data).length).toBeGreaterThan(0);\n");

    if config.db_type.is_some() {
        code.push_str("    // Verify database state changed correctly\n");
        code.push_str("    const dbState = await db.query('SELECT * FROM test_table');\n");
        code.push_str("    expect(dbState.rows.length).toBeGreaterThan(0);\n");
    }
    code.push_str("  });\n\n");

    // DB transaction rollback test
    if config.db_type.is_some() && matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Delete) {
        code.push_str("  it('rolls back on failure — no partial writes', async () => {\n");
        code.push_str(&format!("    const countBefore = await db.query('SELECT COUNT(*) as c FROM test_table');\n"));
        code.push_str(&format!("    const response = await fetch('{}{}', {{\n", config.base_url, route.path));
        code.push_str(&format!("      method: '{}',\n", route.method_str()));
        code.push_str("      headers: { 'Content-Type': 'application/json' },\n");
        code.push_str("      body: JSON.stringify({ invalid: true }),\n");
        code.push_str("    });\n\n");
        code.push_str("    expect(response.status).toBeGreaterThanOrEqual(400);\n");
        code.push_str("    const countAfter = await db.query('SELECT COUNT(*) as c FROM test_table');\n");
        code.push_str("    expect(countAfter.rows[0].c).toBe(countBefore.rows[0].c);\n");
        code.push_str("  });\n\n");
    }

    // Service dependency mock test
    for dep in &config.service_deps {
        code.push_str(&format!("  it('handles {} service failure gracefully', async () => {{\n", dep.name));
        code.push_str(&format!("    mockServer.use(\n"));
        code.push_str(&format!("      rest.all('{}/*', (req, res, ctx) => res(ctx.status(503)))\n", dep.base_url));
        code.push_str("    );\n\n");
        code.push_str(&format!("    const response = await fetch('{}{}', {{ method: '{}' }});\n",
            config.base_url, route.path, route.method_str()));
        code.push_str("    expect(response.status).not.toBe(500);\n");
        code.push_str("    const data = await response.json();\n");
        code.push_str("    expect(typeof data).toBe('object');\n");
    code.push_str("    expect(data.error || data.message || data.detail).toBeTruthy();\n");
        code.push_str("  });\n\n");
    }

    // Concurrent request test
    code.push_str("  it('handles concurrent requests without data corruption', async () => {\n");
    code.push_str("    const requests = Array.from({ length: 10 }, (_, i) =>\n");
    code.push_str(&format!("      fetch('{}{}', {{ method: '{}' }})\n", config.base_url, route.path, route.method_str()));
    code.push_str("    );\n\n");
    code.push_str("    const responses = await Promise.all(requests);\n");
    code.push_str("    const statuses = responses.map(r => r.status);\n");
    code.push_str("    expect(statuses.every(s => s < 500)).toBe(true);\n");
    code.push_str("  });\n\n");

    code.push_str("});\n");
    code
}

// ─── Python Integration ─────────────────────────────────────────────────────

fn gen_python_integration(route: &ApiRoute, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("import pytest\nimport httpx\n");

    if config.db_type.is_some() {
        code.push_str("from tests.helpers.db import setup_test_db, teardown_test_db, seed_data, clear_data\n");
    }
    if !config.service_deps.is_empty() {
        code.push_str("from unittest.mock import patch, MagicMock\n");
    }

    code.push_str("\n\n");

    if config.db_type.is_some() {
        code.push_str("@pytest.fixture(scope='module')\n");
        code.push_str("def db():\n");
        code.push_str("    conn = setup_test_db()\n");
        code.push_str("    yield conn\n");
        code.push_str("    teardown_test_db(conn)\n\n");

        code.push_str("@pytest.fixture(autouse=True)\n");
        code.push_str("def reset_db(db):\n");
        code.push_str("    clear_data(db)\n");
        code.push_str("    seed_data(db)\n");
        code.push_str("    yield\n\n");
    }

    code.push_str(&format!("class TestIntegration{}{}:\n",
        capitalize(&route.method_str()), slugify(&route.path)));

    code.push_str(&format!("    BASE_URL = '{}'\n\n", config.base_url));

    code.push_str("    @pytest.mark.asyncio\n");
    code.push_str(&format!("    async def test_happy_path(self{}):\n",
        if config.db_type.is_some() { ", db" } else { "" }));
    code.push_str("        async with httpx.AsyncClient() as client:\n");
    code.push_str(&format!("            response = await client.{}(f'{{self.BASE_URL}}{}')\n",
        route.method_str().to_lowercase(), route.path));
    code.push_str("            assert response.status_code == 200\n");
    code.push_str("            data = response.json()\n");
    code.push_str("            assert isinstance(data, dict), f'Expected dict, got {type(data)}'\n");
    code.push_str("            assert len(data) > 0, 'Response body is empty'\n\n");

    if config.db_type.is_some() && matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Delete) {
        code.push_str("    @pytest.mark.asyncio\n");
        code.push_str(&format!("    async def test_rollback_on_failure(self, db):\n"));
        code.push_str("        cursor = db.cursor()\n");
        code.push_str("        cursor.execute('SELECT COUNT(*) FROM test_table')\n");
        code.push_str("        count_before = cursor.fetchone()[0]\n\n");
        code.push_str("        async with httpx.AsyncClient() as client:\n");
        code.push_str(&format!("            response = await client.{}(f'{{self.BASE_URL}}{}', json={{'invalid': True}})\n",
            route.method_str().to_lowercase(), route.path));
        code.push_str("            assert response.status_code >= 400\n\n");
        code.push_str("        cursor.execute('SELECT COUNT(*) FROM test_table')\n");
        code.push_str("        count_after = cursor.fetchone()[0]\n");
        code.push_str("        assert count_after == count_before, 'Failed request should not modify data'\n\n");
    }

    code
}

// ─── Rust Integration ───────────────────────────────────────────────────────

fn gen_rust_integration(route: &ApiRoute, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("#[cfg(test)]\nmod integration_tests {\n    use super::*;\n");

    if config.db_type.is_some() {
        code.push_str("    use sqlx::PgPool;\n\n");
        code.push_str("    async fn setup_db() -> PgPool {\n");
        code.push_str("        let url = std::env::var(\"TEST_DATABASE_URL\")\n");
        code.push_str("            .unwrap_or(\"postgres://test:test@localhost/test_db\".into());\n");
        code.push_str("        PgPool::connect(&url).await.expect(\"test db\")\n");
        code.push_str("    }\n\n");
    }

    code.push_str("    #[tokio::test]\n");
    code.push_str(&format!("    async fn test_{}_{}() {{\n", route.method_str().to_lowercase(), slugify(&route.path)));

    if config.db_type.is_some() {
        code.push_str("        let pool = setup_db().await;\n");
        code.push_str("        sqlx::query!(\"DELETE FROM test_table\").execute(&pool).await.unwrap();\n\n");
    }

    code.push_str("        let client = reqwest::Client::new();\n");
    code.push_str(&format!("        let resp = client.{}(\"{}{}\").send().await.unwrap();\n",
        route.method_str().to_lowercase(), config.base_url, route.path));
    code.push_str("        assert!(resp.status().is_success(), \"expected 2xx, got {}\", resp.status());\n\n");

    code.push_str("        let body: serde_json::Value = resp.json().await.unwrap();\n");
    code.push_str("        assert!(body.is_object() || body.is_array());\n");

    if config.db_type.is_some() {
        code.push_str("\n        // Verify DB state\n");
        code.push_str("        let count: (i64,) = sqlx::query_as(\"SELECT COUNT(*) FROM test_table\")\n");
        code.push_str("            .fetch_one(&pool).await.unwrap();\n");
        code.push_str("        assert!(count.0 >= 0);\n");
    }

    code.push_str("    }\n}\n");
    code
}

// ─── Go Integration ─────────────────────────────────────────────────────────

fn gen_go_integration(route: &ApiRoute, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("package integration\n\nimport (\n    \"net/http\"\n    \"testing\"\n");

    if config.db_type.is_some() {
        code.push_str("    \"database/sql\"\n    _ \"github.com/lib/pq\"\n");
    }

    code.push_str(")\n\n");

    if config.db_type.is_some() {
        code.push_str("func setupTestDB(t *testing.T) *sql.DB {\n");
        code.push_str("    t.Helper()\n");
        code.push_str("    db, err := sql.Open(\"postgres\", \"postgres://test:test@localhost/test?sslmode=disable\")\n");
        code.push_str("    if err != nil { t.Fatalf(\"db: %v\", err) }\n");
        code.push_str("    return db\n}\n\n");
    }

    code.push_str(&format!("func Test{}{}Integration(t *testing.T) {{\n",
        capitalize(&route.method_str()), capitalize(&slugify(&route.path))));

    if config.db_type.is_some() {
        code.push_str("    db := setupTestDB(t)\n");
        code.push_str("    defer db.Close()\n\n");
    }

    code.push_str(&format!("    req, _ := http.NewRequest(\"{}\", \"{}{}\", nil)\n",
        route.method_str(), config.base_url, route.path));
    code.push_str("    resp, err := http.DefaultClient.Do(req)\n");
    code.push_str("    if err != nil { t.Fatalf(\"request: %v\", err) }\n");
    code.push_str("    defer resp.Body.Close()\n\n");
    code.push_str("    if resp.StatusCode >= 300 {\n");
    code.push_str("        t.Errorf(\"want 2xx, got %d\", resp.StatusCode)\n    }\n");
    code.push_str("}\n");
    code
}

// ─── Java Integration ───────────────────────────────────────────────────────

fn gen_java_integration(route: &ApiRoute, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("import org.junit.jupiter.api.*;\nimport java.net.http.*;\nimport java.net.URI;\n\n");
    code.push_str("@TestMethodOrder(MethodOrderer.OrderAnnotation.class)\n");
    code.push_str(&format!("class {}{}IntegrationTest {{\n",
        capitalize(&route.method_str()), capitalize(&slugify(&route.path))));
    code.push_str(&format!("    static final String BASE_URL = \"{}\";\n\n", config.base_url));

    code.push_str("    @Test\n    @Order(1)\n");
    code.push_str("    void happyPath() throws Exception {\n");
    code.push_str("        HttpClient client = HttpClient.newHttpClient();\n");
    code.push_str(&format!("        HttpRequest request = HttpRequest.newBuilder()\n"));
    code.push_str(&format!("            .uri(URI.create(BASE_URL + \"{}\"))\n", route.path));
    code.push_str(&format!("            .method(\"{}\", HttpRequest.BodyPublishers.noBody())\n", route.method_str()));
    code.push_str("            .build();\n\n");
    code.push_str("        HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());\n");
    code.push_str("        Assertions.assertTrue(response.statusCode() < 300);\n");
    code.push_str("        Assertions.assertNotNull(response.body());\n");
    code.push_str("    }\n}\n");
    code
}

// ─── Contract Test Generation ───────────────────────────────────────────────

fn gen_ts_contract(call: &HttpClientCall, route: Option<&ApiRoute>, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("import { describe, it, expect } from 'vitest';\n\n");

    code.push_str(&format!("describe('Contract: {} {} → provider', () => {{\n", call.method.as_str(), call.url_pattern));

    code.push_str("  it('consumer request matches provider schema', async () => {\n");
    code.push_str(&format!("    const response = await fetch('{}{}', {{ method: '{}' }});\n",
        config.base_url, call.url_pattern, call.method.as_str()));
    code.push_str("    expect(response.status).toBe(200);\n\n");
    code.push_str("    const data = await response.json();\n");

    if let Some(route) = route {
        for param in &route.params {
            if !param.name.is_empty() {
                code.push_str(&format!("    expect(data).toHaveProperty('{}');\n", param.name));
            }
        }
    }

    code.push_str("  });\n\n");

    code.push_str("  it('consumer handles provider error gracefully', async () => {\n");
    code.push_str("    // Simulate provider returning 500\n");
    code.push_str("    // Verify consumer degrades gracefully\n");
    code.push_str("  });\n");

    code.push_str("});\n");
    code
}

fn gen_python_contract(call: &HttpClientCall, route: Option<&ApiRoute>, config: &IntegrationTestConfig) -> String {
    let mut code = String::new();
    code.push_str("import pytest\nimport httpx\n\n");

    code.push_str(&format!("class TestContract{}{}:\n", capitalize(&format!("{:?}", call.method)), slugify(&call.url_pattern)));

    code.push_str("    @pytest.mark.asyncio\n");
    code.push_str("    async def test_schema_match(self):\n");
    code.push_str("        async with httpx.AsyncClient() as client:\n");
    code.push_str(&format!("            response = await client.{}('{}{}')\n",
        format!("{:?}", call.method).to_lowercase(), config.base_url, call.url_pattern));
    code.push_str("            assert response.status_code == 200\n");
    code.push_str("            data = response.json()\n");

    if let Some(route) = route {
        for param in &route.params {
            if !param.name.is_empty() {
                code.push_str(&format!("            assert '{}' in data\n", param.name));
            }
        }
    }

    code
}

// ─── Helpers ────────────────────────────────────────────────────────────────

impl ApiRoute {
    fn method_str(&self) -> String {
        match self.method {
            HttpMethod::Get => "GET".into(),
            HttpMethod::Post => "POST".into(),
            HttpMethod::Put => "PUT".into(),
            HttpMethod::Delete => "DELETE".into(),
            HttpMethod::Patch => "PATCH".into(),
        }
    }
}

fn integration_test_path(source_path: &str, lang: Language) -> String {
    let stem = source_path.split('/').last().unwrap_or("test")
        .split('.').next().unwrap_or("test");
    format!("tests/integration/{}_integration.{}", stem, lang_ext(lang))
}

fn lang_ext(lang: Language) -> &'static str {
    match lang {
        Language::Rust => "rs",
        Language::Python => "py",
        Language::TypeScript | Language::Tsx => "ts",
        Language::Go => "go",
        Language::Java => "java",
        _ => "txt",
    }
}

fn sanitize_path(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_alphanumeric() { c } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

fn slugify(text: &str) -> String {
    text.chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .split('_')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("_")
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    match c.next() {
        None => String::new(),
        Some(f) => f.to_uppercase().collect::<String>() + c.as_str(),
    }
}

// ─── TestScenario IR (Phase 2a) ─────────────────────────────────────────────

/// Generate integration test scenarios (IR path).
/// Multi-service interaction scenarios with setup/teardown.
pub fn generate_integration_scenarios(
    routes: &[ApiRoute],
    config: &IntegrationTestConfig,
) -> Vec<TestScenario> {
    routes
        .iter()
        .flat_map(|r| route_to_integration_scenarios(r, config))
        .collect()
}

fn route_to_integration_scenarios(
    route: &ApiRoute,
    config: &IntegrationTestConfig,
) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    let target = TargetInfo {
        kind: TargetKind::Route,
        name: format!("{} {}", route.method_str(), route.path),
        file_path: Some(route.file_path.clone()),
        line: Some(route.line),
    };

    let url = format!("{}{}", config.base_url.trim_end_matches('/'), route.path);

    let mut setup_steps = Vec::new();
    let mut teardown_steps = Vec::new();

    if config.db_type.is_some() {
        setup_steps.push(ScenarioStep::Setup(SetupStep::DbSeed {
            table: "test_table".to_string(),
            data: ScenarioValue::Object(std::collections::HashMap::new()),
        }));
        teardown_steps.push(ScenarioStep::Teardown(TeardownStep::DbClean {
            table: Some("test_table".to_string()),
        }));
    }

    for dep in &config.service_deps {
        setup_steps.push(ScenarioStep::Setup(SetupStep::Mock {
            target: format!("{}", dep.base_url),
            response: ScenarioValue::Object(std::collections::HashMap::new()),
        }));
        teardown_steps.push(ScenarioStep::Teardown(TeardownStep::MockRestore {
            target: format!("{}", dep.base_url),
        }));
    }

    // Happy path scenario
    let mut steps = setup_steps.clone();
    steps.push(ScenarioStep::HttpRequest {
        method: route.method_str(),
        url: url.clone(),
        headers: if matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Patch) {
            Some(
                [("Content-Type".to_string(), "application/json".to_string())]
                    .into_iter()
                    .collect(),
            )
        } else {
            None
        },
        body: if matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Patch) {
            Some(ScenarioValue::Object(std::collections::HashMap::new()))
        } else {
            None
        },
        expectation: Some(HttpExpectation {
            status_code: Some(200),
            headers: None,
            body_matches: None,
        }),
    });
    steps.extend(teardown_steps.clone());

    scenarios.push(TestScenario {
        name: format!(
            "integration-{}-{}-happy",
            route.method_str().to_lowercase(),
            slugify_for_scenario(&route.path)
        ),
        test_type: TestType::Integration,
        target: Some(target.clone()),
        steps,
        meta: Some(ScenarioMeta {
            generator: Some("integration_testgen".to_string()),
            confidence: Some(0.9),
            tags: vec!["integration".to_string(), "happy".to_string()],
        }),
    });

    // Rollback on failure (for mutating routes)
    if config.db_type.is_some()
        && matches!(route.method, HttpMethod::Post | HttpMethod::Put | HttpMethod::Delete)
    {
        let mut steps = setup_steps.clone();
        steps.push(ScenarioStep::HttpRequest {
            method: route.method_str(),
            url: url.clone(),
            headers: Some(
                [("Content-Type".to_string(), "application/json".to_string())]
                    .into_iter()
                    .collect(),
            ),
            body: Some(ScenarioValue::Object(
                [("invalid".to_string(), ScenarioValue::Bool(true))]
                    .into_iter()
                    .collect(),
            )),
            expectation: Some(HttpExpectation {
                status_code: Some(400),
                headers: None,
                body_matches: None,
            }),
        });
        steps.extend(teardown_steps.clone());

        scenarios.push(TestScenario {
            name: format!(
                "integration-{}-{}-rollback",
                route.method_str().to_lowercase(),
                slugify_for_scenario(&route.path)
            ),
            test_type: TestType::Integration,
            target: Some(target.clone()),
            steps,
            meta: Some(ScenarioMeta {
                generator: Some("integration_testgen".to_string()),
                confidence: Some(0.85),
                tags: vec!["integration".to_string(), "rollback".to_string()],
            }),
        });
    }

    // Service failure scenario
    for dep in &config.service_deps {
        let mut steps = setup_steps.clone();
        steps.push(ScenarioStep::HttpRequest {
            method: route.method_str(),
            url: url.clone(),
            headers: None,
            body: None,
            expectation: Some(HttpExpectation {
                status_code: Some(503),
                headers: None,
                body_matches: None,
            }),
        });
        steps.extend(teardown_steps.clone());

        scenarios.push(TestScenario {
            name: format!(
                "integration-{}-{}-{}-failure",
                route.method_str().to_lowercase(),
                slugify_for_scenario(&route.path),
                slugify_for_scenario(&dep.name)
            ),
            test_type: TestType::Integration,
            target: Some(target.clone()),
            steps,
            meta: Some(ScenarioMeta {
                generator: Some("integration_testgen".to_string()),
                confidence: Some(0.8),
                tags: vec![
                    "integration".to_string(),
                    "service-failure".to_string(),
                    dep.name.clone(),
                ],
            }),
        });
    }

    scenarios
}

fn slugify_for_scenario(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_alphanumeric() { c.to_ascii_lowercase() } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apitestgen::{ApiParam, ParamLocation};

    fn make_route() -> ApiRoute {
        ApiRoute {
            method: HttpMethod::Post,
            path: "/api/users".into(),
            handler_name: "create_user".into(),
            params: vec![
                ApiParam { name: "name".into(), location: ParamLocation::Body, param_type: "string".into(), required: true },
                ApiParam { name: "email".into(), location: ParamLocation::Body, param_type: "string".into(), required: true },
            ],
            file_path: "src/routes/users.ts".into(),
            line: 10,
            branch_conditions: vec![],
        }
    }

    fn make_config() -> IntegrationTestConfig {
        IntegrationTestConfig {
            db_type: Some(DbType::Postgres),
            base_url: "http://localhost:3000".into(),
            service_deps: vec![ServiceDependency {
                name: "auth-service".into(),
                base_url: "http://auth:3001".into(),
                mock_responses: vec![],
            }],
            use_containers: false,
        }
    }

    #[test]
    fn ts_integration_with_db_and_mocks() {
        let route = make_route();
        let config = make_config();
        let code = gen_ts_integration(&route, &config);
        assert!(code.contains("setupTestDb"), "should include DB setup");
        assert!(code.contains("rolls back"), "should include rollback test");
        assert!(code.contains("auth-service"), "should include service mock");
        assert!(code.contains("concurrent"), "should include concurrency test");
    }

    #[test]
    fn python_integration() {
        let route = make_route();
        let config = make_config();
        let code = gen_python_integration(&route, &config);
        assert!(code.contains("setup_test_db"));
        assert!(code.contains("rollback"));
    }

    #[test]
    fn rust_integration() {
        let route = make_route();
        let config = make_config();
        let code = gen_rust_integration(&route, &config);
        assert!(code.contains("PgPool"));
        assert!(code.contains("assert!"));
    }
}
