use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Language {
    Python,
    TypeScript,
    Tsx,
    Rust,
    Go,
    Java,
    C,
    Cpp,
    Html,
    Php,
    Ruby,
    Kotlin,
    Swift,
    Scala,
}

impl Language {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?;
        match ext {
            "py" | "pyi" => Some(Self::Python),
            "ts" => Some(Self::TypeScript),
            "tsx" => Some(Self::Tsx),
            "rs" => Some(Self::Rust),
            "go" => Some(Self::Go),
            "java" => Some(Self::Java),
            "c" | "h" => Some(Self::C),
            "cpp" | "cc" | "cxx" | "c++" | "hpp" | "hxx" | "hh" => Some(Self::Cpp),
            "html" | "htm" => Some(Self::Html),
            "php" => Some(Self::Php),
            "rb" => Some(Self::Ruby),
            "kt" | "kts" => Some(Self::Kotlin),
            "swift" => Some(Self::Swift),
            "scala" | "sc" => Some(Self::Scala),
            _ => None,
        }
    }

    pub fn all() -> &'static [Language] {
        &[
            Self::Python, Self::TypeScript, Self::Tsx,
            Self::Rust, Self::Go, Self::Java,
            Self::C, Self::Cpp, Self::Html,
            Self::Php, Self::Ruby, Self::Kotlin, Self::Swift, Self::Scala,
        ]
    }

    pub fn grammar(&self) -> tree_sitter::Language {
        match self {
            Self::Python => tree_sitter_python::LANGUAGE.into(),
            Self::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Self::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Self::Rust => tree_sitter_rust::LANGUAGE.into(),
            Self::Go => tree_sitter_go::LANGUAGE.into(),
            Self::Java => tree_sitter_java::LANGUAGE.into(),
            Self::C => tree_sitter_c::LANGUAGE.into(),
            Self::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Self::Html => tree_sitter_html::LANGUAGE.into(),
            Self::Php => tree_sitter_php::LANGUAGE_PHP.into(),
            Self::Ruby => tree_sitter_ruby::LANGUAGE.into(),
            Self::Kotlin => tree_sitter_kotlin_ng::LANGUAGE.into(),
            Self::Swift => tree_sitter_swift::LANGUAGE.into(),
            Self::Scala => tree_sitter_scala::LANGUAGE.into(),
        }
    }

    pub fn symbol_queries(&self) -> &'static str {
        match self {
            Self::Python => PYTHON_QUERIES,
            Self::TypeScript | Self::Tsx => TYPESCRIPT_QUERIES,
            Self::Rust => RUST_QUERIES,
            Self::Go => GO_QUERIES,
            Self::Java => JAVA_QUERIES,
            Self::C => C_QUERIES,
            Self::Cpp => CPP_QUERIES,
            Self::Html => "", // HTML has no symbol queries for a11y
            Self::Php => PHP_QUERIES,
            Self::Ruby => RUBY_QUERIES,
            Self::Kotlin => KOTLIN_QUERIES,
            Self::Swift => SWIFT_QUERIES,
            Self::Scala => SCALA_QUERIES,
        }
    }
}

const C_QUERIES: &str = r#"
(function_definition
  declarator: (function_declarator
    declarator: (identifier) @name)) @definition

(declaration
  declarator: (function_declarator
    declarator: (identifier) @name)) @definition

(struct_specifier
  name: (type_identifier) @name) @definition

(enum_specifier
  name: (type_identifier) @name) @definition

(type_definition
  declarator: (type_identifier) @name) @definition
"#;

const CPP_QUERIES: &str = r#"
(function_definition
  declarator: (function_declarator
    declarator: (identifier) @name)) @definition

(function_definition
  declarator: (function_declarator
    declarator: (qualified_identifier
      name: (identifier) @name))) @definition

(declaration
  declarator: (function_declarator
    declarator: (identifier) @name)) @definition

(class_specifier
  name: (type_identifier) @name) @definition

(struct_specifier
  name: (type_identifier) @name) @definition

(enum_specifier
  name: (type_identifier) @name) @definition

(namespace_definition
  name: (namespace_identifier) @name) @definition

(template_declaration
  (function_definition
    declarator: (function_declarator
      declarator: (identifier) @name))) @definition
"#;

const PYTHON_QUERIES: &str = r#"
(function_definition
  name: (identifier) @name) @definition

(class_definition
  name: (identifier) @name) @definition

(decorated_definition
  definition: (function_definition
    name: (identifier) @name)) @definition
"#;

const TYPESCRIPT_QUERIES: &str = r#"
(function_declaration
  name: (identifier) @name) @definition

(class_declaration
  name: (type_identifier) @name) @definition

(method_definition
  name: (property_identifier) @name) @definition

(interface_declaration
  name: (type_identifier) @name) @definition

(type_alias_declaration
  name: (type_identifier) @name) @definition

(lexical_declaration
  (variable_declarator
    name: (identifier) @name)) @definition
"#;

const RUST_QUERIES: &str = r#"
(function_item
  name: (identifier) @name) @definition

(struct_item
  name: (type_identifier) @name) @definition

(enum_item
  name: (type_identifier) @name) @definition

(trait_item
  name: (type_identifier) @name) @definition

(impl_item
  type: (type_identifier) @name) @definition

(type_item
  name: (type_identifier) @name) @definition
"#;

const GO_QUERIES: &str = r#"
(function_declaration
  name: (identifier) @name) @definition

(method_declaration
  name: (field_identifier) @name) @definition

(type_declaration
  (type_spec
    name: (type_identifier) @name)) @definition
"#;

const JAVA_QUERIES: &str = r#"
(method_declaration
  name: (identifier) @name) @definition

(class_declaration
  name: (identifier) @name) @definition

(interface_declaration
  name: (identifier) @name) @definition

(enum_declaration
  name: (identifier) @name) @definition

(constructor_declaration
  name: (identifier) @name) @definition
"#;

const PHP_QUERIES: &str = r#"
(function_definition
  name: (name) @name) @definition

(class_declaration
  name: (name) @name) @definition

(method_declaration
  name: (name) @name) @definition
"#;

const RUBY_QUERIES: &str = r#"
(method
  name: (_) @name) @definition

(singleton_method
  name: (_) @name) @definition

(class
  name: [
    (constant) @name
    (scope_resolution
      name: (_) @name)
  ]) @definition

(module
  name: [
    (constant) @name
    (scope_resolution
      name: (_) @name)
  ]) @definition
"#;

const KOTLIN_QUERIES: &str = r#"
(function_declaration
  (simple_identifier) @name) @definition

(class_declaration
  (type_identifier) @name) @definition

(object_declaration
  (type_identifier) @name) @definition
"#;

const SWIFT_QUERIES: &str = r#"
(function_declaration
  name: (identifier) @name) @definition

(class_declaration
  name: (identifier) @name) @definition

(struct_declaration
  name: (identifier) @name) @definition

(enum_declaration
  name: (identifier) @name) @definition
"#;

const SCALA_QUERIES: &str = r#"
(function_definition
  name: (identifier) @name) @definition

(class_definition
  name: (identifier) @name) @definition

(object_definition
  name: (identifier) @name) @definition

(trait_definition
  name: (identifier) @name) @definition
"#;
