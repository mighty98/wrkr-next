use crate::lang::Language;
use anyhow::{Context, Result};
use wrkr_core::symbol::{Kind, Symbol};
use std::path::Path;
use tree_sitter::StreamingIterator;
use tracing::debug;

/// Convert a file path to a module-like FQN prefix: "src/auth/session.rs" → "auth::session"
fn to_module_path(path: &Path) -> String {
    let components: Vec<&str> = path.components()
        .filter_map(|c| c.as_os_str().to_str())
        .collect();

    let parts: Vec<&str> = components.iter()
        .rev()
        .take_while(|c| *c != &"src" && *c != &"lib")
        .copied()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();

    let result: Vec<String> = parts.iter()
        .map(|p| {
            Path::new(p).file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.to_string())
        })
        .collect();

    if result.is_empty() {
        path.file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned())
    } else {
        result.join("::")
    }
}

/// Pre-compiled query for a language (name_idx, definition_idx, query).
struct CompiledQuery {
    query: tree_sitter::Query,
    name_idx: u32,
    def_idx: u32,
}

/// Extracts symbols from source files using tree-sitter.
/// Caches Parser and Query objects per language for reuse across files.
pub struct Extractor {
    parsers: std::collections::HashMap<Language, tree_sitter::Parser>,
    queries: std::collections::HashMap<Language, CompiledQuery>,
}

impl Extractor {
    pub fn new() -> Result<Self> {
        let mut parsers = std::collections::HashMap::new();
        let mut queries = std::collections::HashMap::new();

        for &lang in Language::all() {
            let mut parser = tree_sitter::Parser::new();
            parser.set_language(&lang.grammar())
                .context(format!("failed to load {:?} grammar", lang))?;
            parsers.insert(lang, parser);

            if lang == Language::Html {
                continue;
            }

            let qs = lang.symbol_queries();
            if qs.is_empty() {
                continue;
            }
            if let Ok(query) = tree_sitter::Query::new(&lang.grammar(), qs) {
                if let (Some(name_idx), Some(def_idx)) = (
                    query.capture_index_for_name("name"),
                    query.capture_index_for_name("definition"),
                ) {
                    queries.insert(lang, CompiledQuery { query, name_idx, def_idx });
                }
            }
        }

        Ok(Self { parsers, queries })
    }

    /// Parse a file and extract all top-level symbols.
    pub fn extract(&mut self, path: &Path, file_id: u32) -> Result<Vec<Symbol>> {
        let lang = Language::from_path(path)
            .context(format!("unsupported file type: {}", path.display()))?;

        let source = std::fs::read_to_string(path)
            .context(format!("failed to read {}", path.display()))?;

        self.extract_from_source(&source, lang, file_id, path)
    }

    /// Parse source code directly (useful for testing and delta re-indexing).
    pub fn extract_from_source(
        &mut self,
        source: &str,
        lang: Language,
        file_id: u32,
        path: &Path,
    ) -> Result<Vec<Symbol>> {
        if lang == Language::Html {
            return Ok(vec![]);
        }

        let parser = self.parsers.get_mut(&lang)
            .context(format!("no parser for {:?}", lang))?;

        let tree = parser.parse(source.as_bytes(), None)
            .context("tree-sitter parse failed")?;

        let cq = self.queries.get(&lang)
            .context(format!("no compiled query for {:?}", lang))?;

        let mut cursor = tree_sitter::QueryCursor::new();
        let mut matches = cursor.matches(&cq.query, tree.root_node(), source.as_bytes());

        let mut symbols = Vec::new();
        let fqn_prefix = to_module_path(path);

        while let Some(m) = matches.next() {
            let mut name_str: Option<&str> = None;
            let mut def_node: Option<tree_sitter::Node> = None;

            for cap in m.captures {
                if cap.index == cq.name_idx {
                    name_str = Some(&source[cap.node.byte_range()]);
                }
                if cap.index == cq.def_idx {
                    def_node = Some(cap.node);
                }
            }

            let (Some(name), Some(node)) = (name_str, def_node) else {
                continue;
            };

            let start: u32 = node.start_position().row as u32 + 1;
            let end: u32 = node.end_position().row as u32 + 1;
            let fqn = format!("{}::{}", fqn_prefix, name);
            let kind = classify_node(node.kind());

            let mut sym = Symbol::new(name.to_string(), fqn, kind, file_id, start, end);

            let full_text: &str = &source[node.byte_range()];
            sym.set_source(full_text);

            let sig = extract_signature(full_text, lang);
            sym.set_signature(&sig);

            debug!(name = %name, kind = ?kind, lines = %format!("{}-{}", start, end), "extracted");
            symbols.push(sym);
        }

        // Post-extraction: promote components, routes, and config entries using AST
        let path_str = path.to_string_lossy();
        crate::surface::enrich_symbols_ast(&mut symbols, source, lang, &path_str, &tree);

        Ok(symbols)
    }
}

fn classify_node(node_kind: &str) -> Kind {
    match node_kind {
        "function_definition" | "function_declaration" | "function_item" => Kind::Function,
        "method_definition" | "method_declaration" | "constructor_declaration" | "method" | "singleton_method" => Kind::Method,
        "class_definition" | "class_declaration" | "class_specifier" => Kind::Class,
        "struct_item" | "struct_specifier" => Kind::Struct,
        "enum_item" | "enum_declaration" | "enum_specifier" => Kind::Enum,
        "trait_item" => Kind::Trait,
        "impl_item" => Kind::Impl,
        "interface_declaration" => Kind::Interface,
        "type_alias_declaration" | "type_item" | "type_declaration" | "type_definition" => Kind::TypeAlias,
        "decorated_definition" => Kind::Decorator,
        "lexical_declaration" => Kind::Variable,
        "namespace_definition" => Kind::Module,
        _ => Kind::Variable,
    }
}

/// Extract the signature (up to the body delimiter) from source.
fn extract_signature(source: &str, lang: Language) -> String {
    match lang {
        Language::Python => {
            if let Some(first_line_end) = source.find('\n') {
                let first_line = source[..first_line_end].trim_end();
                if let Some(pos) = first_line.rfind(':') {
                    return first_line[..pos].trim().to_string();
                }
                return first_line.to_string();
            }
            if let Some(pos) = source.rfind(':') {
                return source[..pos].trim().to_string();
            }
            source.to_string()
        }
        Language::TypeScript | Language::Tsx | Language::Rust
        | Language::Go | Language::Java | Language::C | Language::Cpp | Language::Html
        | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            match source.find('{') {
                Some(pos) => source[..pos].trim().to_string(),
                None => source.lines().next().unwrap_or("").to_string(),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_python_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
def authenticate(token: str) -> bool:
    return validate(token)

class UserService:
    def get_user(self, id: int) -> User:
        pass
"#;
        let symbols = ext.extract_from_source(
            source,
            Language::Python,
            0,
            Path::new("auth.py"),
        ).unwrap();

        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"authenticate"), "should find authenticate, got: {:?}", names);
        assert!(names.contains(&"UserService"), "should find UserService, got: {:?}", names);
    }

    #[test]
    fn extract_rust_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
pub struct Config {
    pub port: u16,
}

pub fn start(config: Config) -> Result<()> {
    Ok(())
}

impl Config {
    pub fn default_port() -> u16 {
        4100
    }
}
"#;
        let symbols = ext.extract_from_source(
            source,
            Language::Rust,
            0,
            Path::new("config.rs"),
        ).unwrap();

        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Config"), "should find Config, got: {:?}", names);
        assert!(names.contains(&"start"), "should find start, got: {:?}", names);
    }

    #[test]
    fn extract_typescript_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
interface User {
    id: number;
    name: string;
}

function getUser(id: number): User {
    return { id, name: "test" };
}

class AuthService {
    validate(token: string): boolean {
        return token.length > 0;
    }
}
"#;
        let symbols = ext.extract_from_source(
            source,
            Language::TypeScript,
            0,
            Path::new("auth.ts"),
        ).unwrap();

        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"User"), "should find User, got: {:?}", names);
        assert!(names.contains(&"getUser"), "should find getUser, got: {:?}", names);
        assert!(names.contains(&"AuthService"), "should find AuthService, got: {:?}", names);
    }

    #[test]
    fn extract_go_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
package auth

type User struct {
    ID   int
    Name string
}

func Authenticate(token string) bool {
    return len(token) > 0
}

func (u *User) FullName() string {
    return u.Name
}
"#;
        let symbols = ext.extract_from_source(
            source,
            Language::Go,
            0,
            Path::new("auth.go"),
        ).unwrap();

        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Authenticate"), "should find Authenticate, got: {:?}", names);
        assert!(names.contains(&"User"), "should find User type, got: {:?}", names);
        assert!(names.contains(&"FullName"), "should find FullName method, got: {:?}", names);
    }

    #[test]
    fn extract_java_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
public class AuthService {
    public boolean validate(String token) {
        return token.length() > 0;
    }

    public AuthService(String config) {
        // constructor
    }
}
"#;
        let symbols = ext.extract_from_source(
            source,
            Language::Java,
            0,
            Path::new("AuthService.java"),
        ).unwrap();

        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"AuthService"), "should find AuthService class, got: {:?}", names);
        assert!(names.contains(&"validate"), "should find validate method, got: {:?}", names);
    }

    #[test]
    fn extract_c_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
struct Point {
    int x;
    int y;
};

int add(int a, int b) {
    return a + b;
}

void process(const char* data, size_t len) {
    // ...
}
"#;
        let symbols = ext.extract_from_source(source, Language::C, 0, Path::new("math.c")).unwrap();
        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"add"), "should find add, got: {:?}", names);
        assert!(names.contains(&"process"), "should find process, got: {:?}", names);
        assert!(names.contains(&"Point"), "should find Point struct, got: {:?}", names);
    }

    #[test]
    fn extract_cpp_symbols() {
        let mut ext = Extractor::new().unwrap();
        let source = r#"
class Vector {
public:
    int size() { return n; }
private:
    int n;
};

int compute(int x, int y) {
    return x * y;
}

namespace util {
    void log(const char* msg) {}
}
"#;
        let symbols = ext.extract_from_source(source, Language::Cpp, 0, Path::new("vector.cpp")).unwrap();
        let names: Vec<&str> = symbols.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"Vector"), "should find Vector class, got: {:?}", names);
        assert!(names.contains(&"compute"), "should find compute, got: {:?}", names);
    }

    #[test]
    fn signature_extraction() {
        let sig = extract_signature("def foo(x: int) -> bool:\n    return x > 0", Language::Python);
        assert_eq!(sig, "def foo(x: int) -> bool");

        let sig = extract_signature("fn bar(x: i32) -> bool {\n    x > 0\n}", Language::Rust);
        assert_eq!(sig, "fn bar(x: i32) -> bool");

        let sig = extract_signature("func Serve(port int) {\n    http.ListenAndServe()\n}", Language::Go);
        assert_eq!(sig, "func Serve(port int)");
    }
}
