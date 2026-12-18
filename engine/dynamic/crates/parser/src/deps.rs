use crate::lang::Language;
use anyhow::{Context, Result};
use std::collections::HashSet;
use tree_sitter::StreamingIterator;

/// Edge classification tag carried from extraction through to graph linking.
/// Maps 1:1 to wrkr_core::symbol::EdgeKind but lives in the parser crate
/// to avoid a circular dependency.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum RefKind {
    Call = 0,
    QualifiedCall = 1,
    Import = 2,
    Inherit = 3,
    Implement = 4,
    TypeRef = 5,
    Override = 6,
    DbAccess = 7,
    Config = 8,
    HttpCall = 9,
}

/// A raw reference found inside a symbol body: the caller's hash,
/// the name of the thing it references, and the kind of reference.
#[derive(Debug, Clone)]
pub struct RawRef {
    pub caller_hash: u64,
    pub callee_name: String,
    pub kind: RefKind,
}

/// Scan a symbol's source body for all references to other symbols.
///
/// Each tree-sitter query pattern is tagged with a specific capture name
/// that determines the edge kind:
/// - `@ref` on a call_expression → Call or QualifiedCall
/// - `@imp` on an import/use statement → Import
/// - `@typ` on a type annotation → TypeRef
/// - `@inh` on a superclass/base class → Inherit
/// - `@impl` on an implemented interface → Implement
/// - `@ovr` on an override annotation → Override
/// - `@qual` is always the qualifier prefix (Type in Type::method)
pub fn extract_refs(
    caller_hash: u64,
    source: &str,
    lang: Language,
) -> Result<Vec<RawRef>> {
    let mut parser = tree_sitter::Parser::new();
    parser.set_language(&lang.grammar())
        .context("grammar load")?;

    let tree = parser.parse(source.as_bytes(), None)
        .context("parse failed")?;

    let query_src = ref_queries(lang);
    if query_src.is_empty() {
        return Ok(Vec::new());
    }
    let query = tree_sitter::Query::new(&lang.grammar(), query_src)
        .map_err(|e| anyhow::anyhow!("ref query error: {}", e))?;

    let indices = CaptureIndices::from_query(&query);
    let mut cursor = tree_sitter::QueryCursor::new();
    let mut matches = cursor.matches(&query, tree.root_node(), source.as_bytes());

    let mut seen = HashSet::new();
    let mut refs = Vec::new();

    while let Some(m) = matches.next() {
        process_match(m, &indices, source, caller_hash, &mut seen, &mut refs);
    }

    Ok(refs)
}

/// Batch-extract refs for multiple symbols of the same language.
/// Reuses a single Parser + compiled Query, avoiding per-symbol overhead.
pub fn extract_refs_batch(
    symbols: &[(u64, &str)],
    lang: Language,
) -> Vec<RawRef> {
    let query_src = ref_queries(lang);
    if query_src.is_empty() {
        return Vec::new();
    }

    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Vec::new();
    }

    let query = match tree_sitter::Query::new(&grammar, query_src) {
        Ok(q) => q,
        Err(_) => return Vec::new(),
    };

    let indices = CaptureIndices::from_query(&query);
    let mut cursor = tree_sitter::QueryCursor::new();
    let mut all_refs = Vec::new();

    for &(caller_hash, source) in symbols {
        let Some(tree) = parser.parse(source.as_bytes(), None) else { continue };

        let mut matches = cursor.matches(&query, tree.root_node(), source.as_bytes());
        let mut seen = HashSet::new();

        while let Some(m) = matches.next() {
            process_match(m, &indices, source, caller_hash, &mut seen, &mut all_refs);
        }
    }

    all_refs
}

// ─── Capture index lookup ───────────────────────────────────────────────────

struct CaptureIndices {
    ref_idx: Option<u32>,
    qual_idx: Option<u32>,
    imp_idx: Option<u32>,
    typ_idx: Option<u32>,
    inh_idx: Option<u32>,
    iface_idx: Option<u32>,
    ovr_idx: Option<u32>,
}

/// Post-classify: promote Call/QualifiedCall to DbAccess or Config based on callee name.
fn reclassify_by_name(name: &str, base_kind: RefKind) -> RefKind {
    if !matches!(base_kind, RefKind::Call | RefKind::QualifiedCall) {
        return base_kind;
    }
    let lower = name.to_lowercase();
    // DB access patterns
    if matches!(lower.as_str(),
        "query" | "execute" | "execute_query" | "raw_query" | "prepare" | "exec"
        | "fetch_one" | "fetch_all" | "fetch_optional" | "find" | "find_one"
        | "find_many" | "aggregate" | "insert" | "insert_one" | "insert_many"
        | "update_one" | "update_many" | "delete_one" | "delete_many" | "count"
        | "cursor" | "execute_sql" | "run_query" | "select" | "create_table"
        | "drop_table" | "alter_table" | "begin_transaction" | "commit" | "rollback"
    ) {
        return RefKind::DbAccess;
    }
    // Config/env access patterns
    if matches!(lower.as_str(),
        "getenv" | "env" | "var" | "get_env" | "environ" | "config" | "get_config"
        | "read_config" | "load_config" | "dotenv" | "from_env" | "env_var"
        | "process_env" | "os_getenv" | "std_env_var" | "viper_get" | "settings"
        | "get_setting" | "read_setting"
    ) {
        return RefKind::Config;
    }
    base_kind
}

impl CaptureIndices {
    fn from_query(query: &tree_sitter::Query) -> Self {
        Self {
            ref_idx: query.capture_index_for_name("ref"),
            qual_idx: query.capture_index_for_name("qual"),
            imp_idx: query.capture_index_for_name("imp"),
            typ_idx: query.capture_index_for_name("typ"),
            inh_idx: query.capture_index_for_name("inh"),
            iface_idx: query.capture_index_for_name("iface"),
            ovr_idx: query.capture_index_for_name("ovr"),
        }
    }
}

fn process_match(
    m: &tree_sitter::QueryMatch,
    idx: &CaptureIndices,
    source: &str,
    caller_hash: u64,
    seen: &mut HashSet<(String, RefKind)>,
    refs: &mut Vec<RawRef>,
) {
    let mut ref_text: Option<&str> = None;
    let mut qual_text: Option<&str> = None;
    let mut kind = RefKind::Call;

    for cap in m.captures {
        let text = &source[cap.node.byte_range()];
        if Some(cap.index) == idx.ref_idx {
            ref_text = Some(text);
        } else if Some(cap.index) == idx.qual_idx {
            qual_text = Some(text);
        } else if Some(cap.index) == idx.imp_idx {
            ref_text = Some(text);
            kind = RefKind::Import;
        } else if Some(cap.index) == idx.typ_idx {
            ref_text = Some(text);
            kind = RefKind::TypeRef;
        } else if Some(cap.index) == idx.inh_idx {
            ref_text = Some(text);
            kind = RefKind::Inherit;
        } else if Some(cap.index) == idx.iface_idx {
            ref_text = Some(text);
            kind = RefKind::Implement;
        } else if Some(cap.index) == idx.ovr_idx {
            ref_text = Some(text);
            kind = RefKind::Override;
        }
    }

    let Some(name) = ref_text else { return };
    if name.is_empty() { return; }

    let (full_name, final_kind) = match qual_text {
        Some(q) if !q.is_empty() && q != name => {
            let fk = if kind == RefKind::Call { RefKind::QualifiedCall } else { kind };
            (format!("{}::{}", q, name), fk)
        }
        _ => (name.to_string(), kind),
    };
    let final_kind = reclassify_by_name(name, final_kind);

    if seen.insert((full_name.clone(), final_kind)) {
        refs.push(RawRef { caller_hash, callee_name: full_name, kind: final_kind });
        if qual_text.is_some() {
            let bare_key = (name.to_string(), final_kind);
            if seen.insert(bare_key) {
                refs.push(RawRef { caller_hash, callee_name: name.to_string(), kind: final_kind });
            }
        }
    }
}

// ─── Per-language tree-sitter queries ───────────────────────────────────────
//
// Capture conventions:
//   @ref  = function/method call target
//   @qual = qualifier (object/type before the call)
//   @imp  = import/use target
//   @typ  = type annotation reference
//   @inh  = superclass / base class
//   @iface = implemented interface / trait
//   @ovr  = overridden method marker (not widely capturable; Java @Override is best)

fn ref_queries(lang: Language) -> &'static str {
    match lang {
        Language::Rust => RUST_QUERIES,
        Language::Python => PYTHON_QUERIES,
        Language::TypeScript | Language::Tsx => TYPESCRIPT_QUERIES,
        Language::Go => GO_QUERIES,
        Language::Java => JAVA_QUERIES,
        Language::C => C_QUERIES,
        Language::Cpp => CPP_QUERIES,
        Language::Html => "",
        Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => "",
    }
}

const RUST_QUERIES: &str = r#"
; ── Calls ──
(call_expression
  function: (identifier) @ref)

(call_expression
  function: (scoped_identifier
    path: (identifier) @qual
    name: (identifier) @ref))

(call_expression
  function: (scoped_identifier
    path: (scoped_identifier)
    name: (identifier) @ref))

(call_expression
  function: (field_expression
    field: (field_identifier) @ref))

; ── Imports ──
(use_declaration
  argument: (scoped_identifier
    name: (identifier) @imp))

; ── Type refs ──
(type_identifier) @typ
"#;

const PYTHON_QUERIES: &str = r#"
; ── Calls ──
(call
  function: (identifier) @ref)

(call
  function: (attribute
    object: (identifier) @qual
    attribute: (identifier) @ref))

; ── Imports ──
(import_from_statement
  name: (dotted_name
    (identifier) @imp))

(import_statement
  name: (dotted_name
    (identifier) @imp))

; ── Type refs ──
(type
  (identifier) @typ)

; ── Inheritance ──
(class_definition
  superclasses: (argument_list
    (identifier) @inh))
"#;

const TYPESCRIPT_QUERIES: &str = r#"
; ── Calls ──
(call_expression
  function: (identifier) @ref)

(call_expression
  function: (member_expression
    object: (identifier) @qual
    property: (property_identifier) @ref))

; ── new Foo() ──
(new_expression
  constructor: (identifier) @ref)

; ── Imports ──
(import_specifier
  name: (identifier) @imp)

; ── Type refs ──
(type_identifier) @typ

; ── Inheritance ──
(class_heritage
  (extends_clause
    value: (identifier) @inh))

; ── Interface implementation ──
(class_heritage
  (implements_clause
    (type_identifier) @iface))
"#;

const GO_QUERIES: &str = r#"
; ── Calls ──
(call_expression
  function: (identifier) @ref)

(call_expression
  function: (selector_expression
    operand: (identifier) @qual
    field: (field_identifier) @ref))

; ── Imports ──
(import_spec
  path: (interpreted_string_literal) @imp)

; ── Type refs ──
(type_identifier) @typ

(qualified_type
  name: (type_identifier) @typ)
"#;

const JAVA_QUERIES: &str = r#"
; ── Calls ──
(method_invocation
  object: (identifier) @qual
  name: (identifier) @ref)

(method_invocation
  name: (identifier) @ref)

(object_creation_expression
  type: (type_identifier) @ref)

; ── Imports ──
(import_declaration
  (scoped_identifier
    name: (identifier) @imp))

; ── Type refs ──
(type_identifier) @typ

; ── Field access ──
(field_access
  object: (identifier) @qual
  field: (identifier) @ref)

; ── Inheritance ──
(superclass
  (type_identifier) @inh)

; ── Interface implementation ──
(super_interfaces
  (type_list
    (type_identifier) @iface))

; ── Override annotation ──
(marker_annotation
  name: (identifier) @ovr)
"#;

const C_QUERIES: &str = r#"
; ── Calls ──
(call_expression
  function: (identifier) @ref)

(call_expression
  function: (field_expression
    field: (field_identifier) @ref))

; ── Type refs ──
(type_identifier) @typ

; ── Includes ──
(preproc_include
  path: (string_literal) @imp)
"#;

const CPP_QUERIES: &str = r#"
; ── Calls ──
(call_expression
  function: (identifier) @ref)

(call_expression
  function: (qualified_identifier
    name: (identifier) @ref))

(call_expression
  function: (field_expression
    field: (field_identifier) @ref))

; ── Imports ──
(using_declaration
  (qualified_identifier
    name: (identifier) @imp))

(preproc_include
  path: (string_literal) @imp)

; ── Type refs ──
(type_identifier) @typ

; ── Inheritance ──
(base_class_clause
  (type_identifier) @inh)
"#;

// ─── Tests ──────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_classifies_calls_imports_types() {
        let source = r#"
use crate::util::validate;

fn process(data: &[u8]) -> Result<Output> {
    let parsed = parse_input(data)?;
    let result = Transform::apply(parsed);
    Ok(result)
}
"#;
        let refs = extract_refs(1, source, Language::Rust).unwrap();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();
        let qcalls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::QualifiedCall)
            .map(|r| r.callee_name.as_str()).collect();
        let imports: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Import)
            .map(|r| r.callee_name.as_str()).collect();
        let types: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::TypeRef)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(calls.contains(&"parse_input"), "bare call: {:?}", calls);
        assert!(qcalls.contains(&"Transform::apply"), "qualified call: {:?}", qcalls);
        assert!(imports.contains(&"validate"), "import: {:?}", imports);
        assert!(types.contains(&"Output"), "type ref: {:?}", types);
    }

    #[test]
    fn python_classifies_calls_imports_inheritance() {
        let source = r#"
from utils import validate
import os

class AdminUser(BaseUser):
    def authenticate(self, token):
        result = validate(token)
        user = UserService.get_user(result.id)
        return user
"#;
        let refs = extract_refs(2, source, Language::Python).unwrap();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();
        let imports: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Import)
            .map(|r| r.callee_name.as_str()).collect();
        let inherits: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Inherit)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(calls.contains(&"validate"), "call: {:?}", calls);
        assert!(imports.contains(&"validate"), "import: {:?}", imports);
        assert!(inherits.contains(&"BaseUser"), "inherit: {:?}", inherits);
    }

    #[test]
    fn typescript_classifies_calls_imports_inheritance_implements() {
        let source = r#"
import { validate } from './utils';

class AdminService extends BaseService implements AuthProvider {
    async handleRequest(req: Request): Promise<Response> {
        const user = getUser(req.userId);
        const perms = new PermissionChecker(user);
        return buildResponse(perms.check());
    }
}
"#;
        let refs = extract_refs(3, source, Language::TypeScript).unwrap();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();
        let imports: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Import)
            .map(|r| r.callee_name.as_str()).collect();
        let types: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::TypeRef)
            .map(|r| r.callee_name.as_str()).collect();
        let inherits: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Inherit)
            .map(|r| r.callee_name.as_str()).collect();
        let ifaces: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Implement)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(calls.contains(&"getUser"), "call: {:?}", calls);
        assert!(calls.contains(&"buildResponse"), "call: {:?}", calls);
        assert!(imports.contains(&"validate"), "import: {:?}", imports);
        assert!(types.contains(&"Request"), "type: {:?}", types);
        assert!(types.contains(&"Response"), "type: {:?}", types);
        assert!(inherits.contains(&"BaseService"), "inherit: {:?}", inherits);
        assert!(ifaces.contains(&"AuthProvider"), "implements: {:?}", ifaces);
    }

    #[test]
    fn java_classifies_calls_imports_inheritance_implements_override() {
        let source = r#"
import com.example.BaseHandler;

public class UserHandler extends BaseHandler implements RequestHandler {
    @Override
    public void handle(Request req) {
        User user = getUser(req.userId);
        PermissionChecker checker = new PermissionChecker(user);
        checker.verify();
    }
}
"#;
        let refs = extract_refs(4, source, Language::Java).unwrap();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();
        let imports: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Import)
            .map(|r| r.callee_name.as_str()).collect();
        let inherits: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Inherit)
            .map(|r| r.callee_name.as_str()).collect();
        let ifaces: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Implement)
            .map(|r| r.callee_name.as_str()).collect();
        let overrides: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Override)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(calls.contains(&"getUser"), "call: {:?}", calls);
        assert!(imports.contains(&"BaseHandler"), "import: {:?}", imports);
        assert!(inherits.contains(&"BaseHandler"), "inherit: {:?}", inherits);
        assert!(ifaces.contains(&"RequestHandler"), "implements: {:?}", ifaces);
        assert!(overrides.contains(&"Override"), "override: {:?}", overrides);
    }

    #[test]
    fn go_classifies_calls_imports_types() {
        let source = r#"
func Process(data []byte) error {
    result := ParseInput(data)
    service.Transform(result)
    return nil
}
"#;
        let refs = extract_refs(5, source, Language::Go).unwrap();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();
        let qcalls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::QualifiedCall)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(calls.contains(&"ParseInput"), "call: {:?}", calls);
        assert!(qcalls.contains(&"service::Transform"), "qualified: {:?}", qcalls);
    }

    #[test]
    fn cpp_classifies_inheritance() {
        let source = r#"
class DerivedWidget : public BaseWidget {
public:
    void render() {
        draw();
        helper.paint();
    }
};
"#;
        let refs = extract_refs(6, source, Language::Cpp).unwrap();
        let inherits: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Inherit)
            .map(|r| r.callee_name.as_str()).collect();
        let calls: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(inherits.contains(&"BaseWidget"), "inherit: {:?}", inherits);
        assert!(calls.contains(&"draw"), "call: {:?}", calls);
    }

    #[test]
    fn db_and_config_reclassification() {
        let source = r#"
fn handler(req: Request) -> Response {
    let db_result = query("SELECT * FROM users");
    let api_key = std::env::var("API_KEY");
    let user = find_one(req.user_id);
    validate(req.token);
}
"#;
        let refs = extract_refs(10, source, Language::Rust).unwrap();
        let db_refs: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::DbAccess)
            .map(|r| r.callee_name.as_str()).collect();
        let cfg_refs: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Config)
            .map(|r| r.callee_name.as_str()).collect();
        let call_refs: Vec<&str> = refs.iter()
            .filter(|r| r.kind == RefKind::Call)
            .map(|r| r.callee_name.as_str()).collect();

        assert!(db_refs.contains(&"query"), "query should be DbAccess: {:?}", db_refs);
        assert!(db_refs.contains(&"find_one"), "find_one should be DbAccess: {:?}", db_refs);
        assert!(cfg_refs.contains(&"var"), "env::var should be Config: {:?}", cfg_refs);
        assert!(call_refs.contains(&"validate"), "validate should stay as Call: {:?}", call_refs);
    }

    #[test]
    fn batch_preserves_kinds() {
        let source_a = "fn foo() { bar(); }";
        let source_b = "use crate::baz;";
        let symbols = vec![(100, source_a), (200, source_b)];
        let refs = extract_refs_batch(&symbols, Language::Rust);

        let calls: Vec<_> = refs.iter().filter(|r| r.kind == RefKind::Call).collect();
        let imports: Vec<_> = refs.iter().filter(|r| r.kind == RefKind::Import).collect();

        assert!(!calls.is_empty(), "should have Call refs from foo");
        assert!(!imports.is_empty(), "should have Import refs from use statement");
    }

    #[test]
    fn extract_http_calls_from_typescript() {
        let source = r#"
            async function loadUsers() {
                const res = await fetch("/api/users", { method: "GET" });
                return res.json();
            }
        "#;
        let refs = extract_http_client_calls(42, source);
        assert!(!refs.is_empty(), "should detect fetch call");
        assert!(refs.iter().any(|r| r.callee_name.contains("/api/users")));
        assert!(refs.iter().all(|r| r.kind == RefKind::HttpCall));
    }
}

/// Represents an HTTP client call extracted from source code.
#[derive(Debug, Clone)]
pub struct HttpClientCall {
    pub method: String,
    pub path: String,
    pub caller_hash: u64,
}

/// Extract HTTP client calls from source code using regex pattern matching.
/// Detects fetch(), axios, requests, reqwest, http.Get, etc.
pub fn extract_http_client_calls(caller_hash: u64, source: &str) -> Vec<RawRef> {
    use regex::Regex;
    use std::sync::LazyLock;

    static HTTP_PATTERNS: LazyLock<Vec<(Regex, Option<&'static str>)>> = LazyLock::new(|| vec![
        // fetch("/api/...", { method: "POST" }) or fetch("/api/...")
        (Regex::new(r#"fetch\s*\(\s*["'`]([^"'`]+)["'`]"#).unwrap(), None),
        // axios.get("/api/..."), axios.post(...), etc.
        (Regex::new(r#"axios\s*\.\s*(get|post|put|patch|delete|head|options)\s*\(\s*["'`]([^"'`]+)["'`]"#).unwrap(), None),
        // http.get("/api/..."), http.post(...), client.get(...) etc.
        (Regex::new(r#"(?:http|client|api)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["'`]([^"'`]+)["'`]"#).unwrap(), None),
        // requests.get("..."), requests.post("...") (Python)
        (Regex::new(r#"requests\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']"#).unwrap(), None),
        // httpx.get("..."), httpx.post("...") (Python)
        (Regex::new(r#"httpx\s*\.\s*(get|post|put|patch|delete)\s*\(\s*["']([^"']+)["']"#).unwrap(), None),
        // reqwest::get("...") or client.get("...") (Rust)
        (Regex::new(r#"(?:reqwest::)?(?:get|Client.*?)\s*\(\s*["']([^"']+)["']"#).unwrap(), None),
        // http.Get("..."), http.Post("...") (Go)
        (Regex::new(r#"http\.\s*(Get|Post|Put|Patch|Delete|Head)\s*\(\s*["']([^"']+)["']"#).unwrap(), None),
        // http.NewRequest("GET", "...", ...) (Go)
        (Regex::new(r#"http\.NewRequest\s*\(\s*["'](GET|POST|PUT|PATCH|DELETE)["']\s*,\s*["']([^"']+)["']"#).unwrap(), None),
        // RestTemplate / WebClient patterns (Java)
        (Regex::new(r#"(?:restTemplate|webClient)\s*\.\s*(getForObject|postForObject|exchange|get|post|put|delete)\s*\(\s*["']([^"']+)["']"#).unwrap(), None),
    ]);

    // Regex for extracting method from fetch options: { method: "POST" }
    static FETCH_METHOD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r#"method\s*:\s*["'](GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)["']"#).unwrap()
    });

    let mut refs = Vec::new();
    let mut seen = HashSet::new();

    for (pattern, _) in HTTP_PATTERNS.iter() {
        for cap in pattern.captures_iter(source) {
            let (method, path) = if cap.len() >= 3 {
                (cap.get(1).map(|m| m.as_str().to_uppercase()).unwrap_or_default(),
                 cap.get(2).map(|m| m.as_str()).unwrap_or_default())
            } else {
                let p = cap.get(1).map(|m| m.as_str()).unwrap_or_default();
                let m = FETCH_METHOD.captures(source).map(|c| c[1].to_string()).unwrap_or_else(|| "GET".to_string());
                (m, p)
            };

            if path.is_empty() || !path.starts_with('/') { continue; }

            let key = format!("{}:{}", method, path);
            if seen.contains(&key) { continue; }
            seen.insert(key);

            refs.push(RawRef {
                caller_hash,
                callee_name: format!("HTTP {} {}", method, path),
                kind: RefKind::HttpCall,
            });
        }
    }

    refs
}
