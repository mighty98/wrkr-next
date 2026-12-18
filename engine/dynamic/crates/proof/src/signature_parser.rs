//! Signature parser — extracts parameter types from function signatures
//! for type-aware BVA (Boundary Value Analysis) test generation.
//!
//! Uses tree-sitter AST parsing when full source is available; falls back to
//! string-based parsing for signature-only input.
//!
//! Supports: Rust, Python, TypeScript, Go, Java.

use wrkr_parser::Language;
use serde::{Deserialize, Serialize};
use tree_sitter::{Node, Parser, Tree};

/// Parsed parameter info for a function argument.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParamInfo {
    pub name: String,
    pub param_type: ParamType,
    pub optional: bool,
    pub has_default: bool,
}

/// Type classification for BVA value generation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParamType {
    Integer { signed: bool, bits: u8 },
    Float { bits: u8 },
    String,
    Bool,
    Array { element: Box<ParamType> },
    Option { inner: Box<ParamType> },
    Result { ok: Box<ParamType>, err: Box<ParamType> },
    Custom(String),
    Unknown,
}

/// Parse parameters from full function source using tree-sitter AST.
/// Returns empty vec if parsing fails or language is unsupported.
///
/// Use this when you have the full function body (e.g. from `sym.source()`).
pub fn parse_params_from_source(source: &str, lang: Language) -> Vec<ParamInfo> {
    let grammar = lang.grammar();
    let mut parser = Parser::new();
    if parser.set_language(&grammar).is_err() {
        return vec![];
    }

    let tree = match parser.parse(source, None) {
        Some(t) => t,
        None => return vec![],
    };

    let root = tree.root_node();
    let params_node = find_first_function_params(&root, source, lang);
    let params_node = match params_node {
        Some(p) => p,
        None => return vec![],
    };

    extract_params_from_node(&tree, params_node, source, lang)
}

fn find_first_function_params<'a>(
    root: &'a Node<'a>,
    _source: &str,
    lang: Language,
) -> Option<Node<'a>> {
    let mut result = None;
    find_fn_params_recursive(root, root, lang, 0, &mut result);
    result
}

fn find_fn_params_recursive<'a>(
    root: &'a Node<'a>,
    node: &Node<'a>,
    lang: Language,
    depth: usize,
    result: &mut Option<Node<'a>>,
) {
    if depth > 20 || result.is_some() {
        return;
    }
    let kind = node.kind();

    let params = match lang {
        Language::Rust => {
            if kind == "function_item" || kind == "function_signature_item" {
                node.child_by_field_name("parameters")
            } else {
                None
            }
        }
        Language::Python => {
            if kind == "function_definition" {
                node.child_by_field_name("parameters")
            } else if kind == "decorated_definition" {
                let def = node.child_by_field_name("definition");
                def.and_then(|d| d.child_by_field_name("parameters"))
            } else {
                None
            }
        }
        Language::TypeScript | Language::Tsx => {
            if kind == "function_declaration"
                || kind == "method_definition"
                || kind == "arrow_function"
            {
                node.child_by_field_name("parameters")
                    .or_else(|| node.child_by_field_name("formal_parameters"))
            } else {
                None
            }
        }
        Language::Go => {
            if kind == "function_declaration" || kind == "method_declaration" {
                node.child_by_field_name("parameters")
                    .or_else(|| node.child_by_field_name("parameter_list"))
            } else {
                None
            }
        }
        Language::Java => {
            if kind == "method_declaration" || kind == "constructor_declaration" {
                node.child_by_field_name("parameters")
                    .or_else(|| node.child_by_field_name("formal_parameters"))
            } else {
                None
            }
        }
        _ => None,
    };

    if let Some(p) = params {
        *result = Some(p);
        return;
    }

    for i in 0..node.child_count() {
        if let Some(child) = node.child(i as u32) {
            find_fn_params_recursive(root, &child, lang, depth + 1, result);
            if result.is_some() {
                return;
            }
        }
    }
}

fn extract_params_from_node(
    _tree: &Tree,
    params_node: Node,
    source: &str,
    lang: Language,
) -> Vec<ParamInfo> {
    let mut params = Vec::new();
    let mut i = 0;
    while i < params_node.child_count() {
        let child = params_node.child(i as u32).unwrap();
        let kind = child.kind();

        // Skip non-parameter nodes (e.g. commas, parentheses)
        if kind == "," || kind == "(" || kind == ")" || kind == "{" || kind == "}" {
            i += 1;
            continue;
        }

        if let Some(info) = extract_single_param(&child, source, lang) {
            if !is_skip_param_name(&info.name) {
                params.push(info);
            }
        }
        i += 1;
    }
    params
}

fn extract_single_param(node: &Node, source: &str, lang: Language) -> Option<ParamInfo> {
    let (name, type_str, optional, has_default) = match lang {
        Language::Rust => extract_rust_param(node, source),
        Language::Python => extract_python_param(node, source),
        Language::TypeScript | Language::Tsx => extract_ts_param(node, source),
        Language::Go => extract_go_param(node, source),
        Language::Java => extract_java_param(node, source),
        _ => return None,
    }?;

    let param_type = type_str
        .map(|s| parse_type_str(&s))
        .unwrap_or(ParamType::Unknown);

    Some(ParamInfo {
        name,
        param_type,
        optional,
        has_default,
    })
}

fn extract_rust_param(node: &Node, source: &str) -> Option<(String, Option<String>, bool, bool)> {
    if node.kind() != "parameter" {
        return None;
    }
    let pattern = node.child_by_field_name("pattern")?;
    let name = extract_identifier_from_pattern(&pattern, source)?;
    let type_str = node
        .child_by_field_name("type")
        .map(|n| source[n.byte_range()].trim().to_string());
    Some((name, type_str, false, false))
}

fn extract_python_param(node: &Node, source: &str) -> Option<(String, Option<String>, bool, bool)> {
    let (name, type_str, has_default) = match node.kind() {
        "typed_parameter" => {
            let name_node = node.child_by_field_name("name")
                .or_else(|| node.named_child(0))
                .filter(|n| n.kind() == "identifier")?;
            let name = source[name_node.byte_range()].to_string();
            let type_str = node
                .child_by_field_name("type")
                .map(|n| source[n.byte_range()].trim().to_string());
            (name, type_str, false)
        }
        "typed_default_parameter" => {
            let name_node = node.child_by_field_name("name")
                .or_else(|| node.named_child(0))
                .filter(|n| n.kind() == "identifier")?;
            let name = source[name_node.byte_range()].to_string();
            let type_str = node
                .child_by_field_name("type")
                .map(|n| source[n.byte_range()].trim().to_string());
            (name, type_str, true)
        }
        "default_parameter" => {
            let name_node = node.child_by_field_name("name")
                .or_else(|| node.named_child(0))
                .filter(|n| n.kind() == "identifier")?;
            let name = source[name_node.byte_range()].to_string();
            (name, None, true)
        }
        "identifier" => {
            let name = source[node.byte_range()].to_string();
            if name == "*" || name.starts_with("**") {
                return None;
            }
            (name, None, false)
        }
        "parameters" => return None,
        _ => return None,
    };
    Some((name, type_str, false, has_default))
}

fn extract_ts_param(node: &Node, source: &str) -> Option<(String, Option<String>, bool, bool)> {
    let (name, type_str, optional) = match node.kind() {
        "required_parameter" | "optional_parameter" => {
            let pattern = node.child_by_field_name("pattern")
                .or_else(|| node.named_child(0))?;
            let name = extract_ts_pattern_name(&pattern, source)?;
            let type_str = node
                .child_by_field_name("type")
                .or_else(|| node.child_by_field_name("type_annotation"))
                .map(|n| source[n.byte_range()].trim().to_string());
            let optional = node.kind() == "optional_parameter";
            (name, type_str, optional)
        }
        "identifier" => {
            let name = source[node.byte_range()].to_string();
            (name, None, false)
        }
        _ => return None,
    };
    Some((name, type_str, optional, false))
}

fn extract_go_param(node: &Node, source: &str) -> Option<(String, Option<String>, bool, bool)> {
    if node.kind() != "parameter_declaration" {
        return None;
    }
    // Go: (name1, name2 type) or (name type)
    let mut name = String::new();
    let mut type_str = None;
    for i in 0..node.child_count() {
        let c = node.child(i as u32).unwrap();
        match c.kind() {
            "identifier" => {
                if name.is_empty() {
                    name = source[c.byte_range()].to_string();
                }
            }
            "type_identifier" | "pointer_type" | "slice_type" | "generic_type" | "struct_type"
            | "qualified_type" => {
                type_str = Some(source[c.byte_range()].trim().to_string());
            }
            "..." => {}
            _ => {
                if type_str.is_none() && c.kind().contains("type") {
                    type_str = Some(source[c.byte_range()].trim().to_string());
                }
            }
        }
    }
    if name.is_empty() {
        return None;
    }
    Some((name, type_str, false, false))
}

fn extract_java_param(node: &Node, source: &str) -> Option<(String, Option<String>, bool, bool)> {
    if node.kind() != "formal_parameter" && node.kind() != "spread_parameter" {
        return None;
    }
    if node.kind() == "spread_parameter" {
        return None;
    }
    let name_node = node.child_by_field_name("name")
        .or_else(|| {
            for i in 0..node.child_count() {
                let c = node.child(i as u32).unwrap();
                if c.kind() == "identifier" {
                    return Some(c);
                }
            }
            None
        })?;
    let name = source[name_node.byte_range()].to_string();
    let type_str = node.child_by_field_name("type").map(|n| source[n.byte_range()].trim().to_string())
        .or_else(|| {
            for i in 0..node.child_count() {
                let c = node.child(i as u32).unwrap();
                if c.kind() != "identifier" && c.kind() != "dimensions" {
                    if c.kind().contains("type") || c.kind() == "generic_type"
                        || c.kind() == "scoped_type_identifier"
                    {
                        return Some(source[c.byte_range()].trim().to_string());
                    }
                }
            }
            None
        });
    Some((name, type_str, false, false))
}

fn extract_identifier_from_pattern(node: &Node, source: &str) -> Option<String> {
    match node.kind() {
        "identifier" => Some(source[node.byte_range()].to_string()),
        "reference_expression" | "tuple_struct_pattern" => {
            let ident = node.child_by_field_name("value")
                .or_else(|| node.named_child(0))?;
            if ident.kind() == "identifier" {
                Some(source[ident.byte_range()].to_string())
            } else {
                None
            }
        }
        _ => node.named_child(0).and_then(|c| extract_identifier_from_pattern(&c, source)),
    }
}

fn extract_ts_pattern_name(node: &Node, source: &str) -> Option<String> {
    match node.kind() {
        "identifier" => Some(source[node.byte_range()].to_string()),
        "object_pattern" | "array_pattern" => None,
        _ => node.child_by_field_name("name")
            .map(|n| source[n.byte_range()].to_string())
            .or_else(|| node.named_child(0).and_then(|c| extract_ts_pattern_name(&c, source))),
    }
}

fn is_skip_param_name(name: &str) -> bool {
    matches!(name, "self" | "&self" | "mut self" | "cls" | "this")
}

/// Parse a function signature string and extract parameter info.
/// When source and lang are provided, tries tree-sitter first; otherwise uses string-based parsing.
///
/// Supported formats:
/// - Rust: `pub fn process(user_id: u64, name: &str, age: u8) -> Result<User>`
/// - Python: `def process(user_id: int, name: str, age: int = 0)`
/// - TypeScript: `function process(userId: number, name: string, age?: number)`
/// - Go: `func Process(userID uint64, name string, age int) (*User, error)`
/// - Java: `public User process(long userId, String name, int age)`
pub fn parse_signature_params(signature: &str) -> Vec<ParamInfo> {
    parse_signature_params_impl(signature, None, None)
}

/// Parse parameters, preferring tree-sitter when full source and language are available.
pub fn parse_signature_params_with_source(
    signature: &str,
    source: Option<&str>,
    lang: Option<Language>,
) -> Vec<ParamInfo> {
    parse_signature_params_impl(signature, source, lang)
}

fn parse_signature_params_impl(
    signature: &str,
    source: Option<&str>,
    lang: Option<Language>,
) -> Vec<ParamInfo> {
    if let (Some(src), Some(l)) = (source, lang) {
        if matches!(l, Language::Rust | Language::Python | Language::TypeScript | Language::Tsx | Language::Go | Language::Java) {
            let params = parse_params_from_source(src, l);
            if !params.is_empty() {
                return params;
            }
        }
    }

    parse_signature_params_fallback(signature)
}

fn parse_signature_params_fallback(signature: &str) -> Vec<ParamInfo> {
    let params_str = extract_params_str(signature);
    let params_str = match params_str {
        Some(s) => s,
        None => return vec![],
    };

    let mut params = Vec::new();
    let mut depth = 0u32;
    let mut start = 0usize;
    let mut in_param = false;

    for (i, c) in params_str.char_indices() {
        match c {
            '(' | '[' | '<' => {
                depth += 1;
                if !in_param {
                    in_param = true;
                }
            }
            ')' | ']' | '>' => {
                if depth > 0 {
                    depth -= 1;
                }
            }
            ',' if depth == 0 => {
                let slice = params_str[start..i].trim();
                if !slice.is_empty() && !is_skip_param(slice) {
                    if let Some(info) = parse_single_param(slice) {
                        params.push(info);
                    }
                }
                start = i + 1;
                in_param = false;
            }
            _ => {
                if !in_param && depth == 0 {
                    in_param = true;
                }
            }
        }
    }

    let slice = params_str[start..].trim();
    if !slice.is_empty() && !is_skip_param(slice) {
        if let Some(info) = parse_single_param(slice) {
            params.push(info);
        }
    }

    params
}

fn extract_params_str(sig: &str) -> Option<&str> {
    let sig = sig.trim();
    let open = sig.find('(')?;
    let after_open = &sig[open + 1..];
    let mut depth = 1u32;
    let mut end = 0usize;
    for (i, c) in after_open.char_indices() {
        match c {
            '(' | '[' | '<' => depth += 1,
            ')' | ']' | '>' => {
                if c == ')' {
                    depth -= 1;
                    if depth == 0 {
                        end = i;
                        break;
                    }
                }
            }
            _ => {}
        }
    }
    if end == 0 && depth != 0 {
        return None;
    }
    Some(&after_open[..end])
}

fn is_skip_param(s: &str) -> bool {
    let s = s.split(':').next().unwrap_or(s).trim();
    matches!(s, "self" | "&self" | "mut self" | "cls" | "this")
}

fn parse_single_param(s: &str) -> Option<ParamInfo> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }

    let (name, type_str, optional, has_default) = if s.contains(": ") {
        let colon = s.find(": ")?;
        let name_part = s[..colon].trim();
        let rest = s[colon + 2..].trim();
        let optional = name_part.ends_with('?');
        let name = name_part.trim_end_matches('?').trim().to_string();
        let (type_str, has_default) = if let Some(eq) = rest.find(" = ") {
            (rest[..eq].trim().to_string(), true)
        } else {
            (rest.to_string(), false)
        };
        (name, type_str, optional, has_default)
    } else if s.contains(' ') && !s.starts_with("...") {
        let parts: Vec<&str> = s.split_whitespace().collect();
        if parts.len() >= 2 {
            let first = parts[0];
            let last = parts.len() - 1;
            if is_java_type(first) || first.contains('<') {
                let name = parts[last].to_string();
                let type_str = parts[..last].join(" ");
                (name, type_str, false, false)
            } else {
                (first.to_string(), parts[1..].join(" "), false, false)
            }
        } else {
            return None;
        }
    } else {
        return None;
    };

    let param_type = parse_type_str(&type_str);
    Some(ParamInfo {
        name,
        param_type,
        optional,
        has_default,
    })
}

fn is_java_type(s: &str) -> bool {
    matches!(
        s,
        "byte" | "short" | "int" | "long" | "float" | "double" | "boolean" | "char"
            | "Byte" | "Short" | "Integer" | "Long" | "Float" | "Double" | "Boolean" | "Character"
            | "String"
            | "Object"
    ) || s.contains('.')
}

fn parse_type_str(s: &str) -> ParamType {
    let s = s.trim();
    if s.is_empty() {
        return ParamType::Unknown;
    }

    if s == "u8" {
        return ParamType::Integer { signed: false, bits: 8 };
    }
    if s == "u16" {
        return ParamType::Integer { signed: false, bits: 16 };
    }
    if s == "u32" {
        return ParamType::Integer { signed: false, bits: 32 };
    }
    if s == "u64" || s == "usize" {
        return ParamType::Integer { signed: false, bits: 64 };
    }
    if s == "i8" {
        return ParamType::Integer { signed: true, bits: 8 };
    }
    if s == "i16" {
        return ParamType::Integer { signed: true, bits: 16 };
    }
    if s == "i32" {
        return ParamType::Integer { signed: true, bits: 32 };
    }
    if s == "i64" || s == "isize" {
        return ParamType::Integer { signed: true, bits: 64 };
    }

    if s == "&str" || s == "str" || s == "String" {
        return ParamType::String;
    }
    if s == "bool" {
        return ParamType::Bool;
    }
    if s == "f32" {
        return ParamType::Float { bits: 32 };
    }
    if s == "f64" {
        return ParamType::Float { bits: 64 };
    }

    if s.starts_with("Option<") && s.ends_with('>') {
        let inner = parse_type_str(&s[7..s.len() - 1]);
        return ParamType::Option {
            inner: Box::new(inner),
        };
    }
    if s.starts_with("Result<") && s.ends_with('>') {
        let inner = &s[7..s.len() - 1];
        if let Some(comma) = inner.find(',') {
            let ok = parse_type_str(inner[..comma].trim());
            let err = parse_type_str(inner[comma + 1..].trim());
            return ParamType::Result {
                ok: Box::new(ok),
                err: Box::new(err),
            };
        }
    }
    if s.starts_with("Vec<") && s.ends_with('>') {
        let inner = parse_type_str(&s[4..s.len() - 1]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }
    if s.starts_with("&[") && s.ends_with(']') {
        let inner = parse_type_str(&s[2..s.len() - 1]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }

    if s == "int" {
        return ParamType::Integer {
            signed: true,
            bits: 64,
        };
    }
    if s == "str" {
        return ParamType::String;
    }
    if s == "float" {
        return ParamType::Float { bits: 64 };
    }
    if s.starts_with("list[") && s.ends_with(']') {
        let inner = parse_type_str(&s[5..s.len() - 1]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }
    if s.starts_with("List[") && s.ends_with(']') {
        let inner = parse_type_str(&s[5..s.len() - 1]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }
    if s.starts_with("Optional[") && s.ends_with(']') {
        let inner = parse_type_str(&s[8..s.len() - 1]);
        return ParamType::Option {
            inner: Box::new(inner),
        };
    }
    if s.starts_with("Dict[") && s.ends_with(']') {
        return ParamType::Custom(s.to_string());
    }

    if s == "number" {
        return ParamType::Float { bits: 64 };
    }
    if s == "string" {
        return ParamType::String;
    }
    if s == "boolean" {
        return ParamType::Bool;
    }
    if s.starts_with("Array<") && s.ends_with('>') {
        let inner = parse_type_str(&s[6..s.len() - 1]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }
    if s.ends_with("[]") {
        let inner = parse_type_str(&s[..s.len() - 2]);
        return ParamType::Array {
            element: Box::new(inner),
        };
    }

    if s == "uint8" || s == "byte" {
        return ParamType::Integer { signed: false, bits: 8 };
    }
    if s == "uint16" {
        return ParamType::Integer { signed: false, bits: 16 };
    }
    if s == "uint32" {
        return ParamType::Integer { signed: false, bits: 32 };
    }
    if s == "uint64" {
        return ParamType::Integer { signed: false, bits: 64 };
    }
    if s == "int8" {
        return ParamType::Integer { signed: true, bits: 8 };
    }
    if s == "int16" {
        return ParamType::Integer { signed: true, bits: 16 };
    }
    if s == "int32" || s == "rune" {
        return ParamType::Integer { signed: true, bits: 32 };
    }
    if s == "int64" || s == "int" {
        return ParamType::Integer { signed: true, bits: 64 };
    }
    if s == "float32" {
        return ParamType::Float { bits: 32 };
    }
    if s == "float64" || s == "float" {
        return ParamType::Float { bits: 64 };
    }

    if s == "byte" {
        return ParamType::Integer { signed: true, bits: 8 };
    }
    if s == "short" {
        return ParamType::Integer { signed: true, bits: 16 };
    }
    if s == "int" || s == "Integer" {
        return ParamType::Integer { signed: true, bits: 32 };
    }
    if s == "long" || s == "Long" {
        return ParamType::Integer { signed: true, bits: 64 };
    }
    if s == "float" || s == "Float" {
        return ParamType::Float { bits: 32 };
    }
    if s == "double" || s == "Double" {
        return ParamType::Float { bits: 64 };
    }
    if s == "boolean" || s == "Boolean" {
        return ParamType::Bool;
    }
    if s == "String" {
        return ParamType::String;
    }
    if s == "char" || s == "Character" {
        return ParamType::Integer { signed: true, bits: 16 };
    }

    ParamType::Custom(s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_rust_signature() {
        let params = parse_signature_params("pub fn process(user_id: u64, name: &str, age: u8) -> Result<User>");
        assert_eq!(params.len(), 3);
        assert_eq!(params[0].name, "user_id");
        assert!(matches!(params[0].param_type, ParamType::Integer { signed: false, bits: 64 }));
        assert_eq!(params[1].name, "name");
        assert!(matches!(params[1].param_type, ParamType::String));
        assert_eq!(params[2].name, "age");
        assert!(matches!(params[2].param_type, ParamType::Integer { signed: false, bits: 8 }));
    }

    #[test]
    fn parse_python_signature() {
        let params = parse_signature_params("def process(user_id: int, name: str, age: int = 0)");
        assert_eq!(params.len(), 3);
        assert!(params[2].has_default);
    }

    #[test]
    fn parse_ts_signature() {
        let params = parse_signature_params("function process(userId: number, name: string, age?: number)");
        assert_eq!(params.len(), 3);
        assert!(params[2].optional);
    }

    #[test]
    fn parse_go_signature() {
        let params = parse_signature_params("func Process(userID uint64, name string, age int) (*User, error)");
        assert_eq!(params.len(), 3);
        assert!(matches!(params[0].param_type, ParamType::Integer { signed: false, bits: 64 }));
    }

    #[test]
    fn parse_java_signature() {
        let params = parse_signature_params("public User process(long userId, String name, int age)");
        assert_eq!(params.len(), 3);
        assert_eq!(params[1].name, "name");
        assert!(matches!(params[1].param_type, ParamType::String));
    }

    #[test]
    fn skip_self_param() {
        let params = parse_signature_params("fn foo(self, x: i32)");
        assert_eq!(params.len(), 1);
        assert_eq!(params[0].name, "x");
    }

    // Complex signatures that break split(',')-based parsing
    #[test]
    fn parse_rust_complex_signature() {
        let source = r#"pub fn process(config: &Config, items: Vec<(i32, i32)>, callback: impl Fn(i32) -> bool) -> Result<Vec<String>>"#;
        let params = parse_params_from_source(source, Language::Rust);
        assert!(!params.is_empty(), "tree-sitter should parse Rust");
        assert!(params.iter().any(|p| p.name == "config"));
        assert!(params.iter().any(|p| p.name == "items"));
        assert!(params.iter().any(|p| p.name == "callback"));
    }

    #[test]
    fn parse_python_complex_signature() {
        let source = r#"def process(self, items: list[dict[str, Any]], *, timeout: float = 30.0):
    pass"#;
        let params = parse_params_from_source(source, Language::Python);
        assert!(!params.is_empty());
        assert!(params.iter().any(|p| p.name == "items"));
        assert!(params.iter().any(|p| p.name == "timeout"));
        let timeout = params.iter().find(|p| p.name == "timeout").unwrap();
        assert!(timeout.has_default);
    }

    #[test]
    fn parse_ts_complex_signature() {
        let source = r#"function process<T>(items: T[], options?: { timeout: number }): Promise<T[]> {
    return Promise.resolve(items);
}"#;
        let params = parse_params_from_source(source, Language::TypeScript);
        assert!(!params.is_empty());
        assert!(params.iter().any(|p| p.name == "items"));
        assert!(params.iter().any(|p| p.name == "options"));
        let options = params.iter().find(|p| p.name == "options").unwrap();
        assert!(options.optional);
    }

    #[test]
    fn parse_go_complex_signature() {
        let source = r#"func Process(ctx context.Context, items []Item, opts ...Option) (*Result, error) {
    return nil, nil
}"#;
        let params = parse_params_from_source(source, Language::Go);
        assert!(!params.is_empty());
        assert!(params.iter().any(|p| p.name == "ctx"));
        assert!(params.iter().any(|p| p.name == "items"));
        // opts may or may not appear depending on tree-sitter variadic handling
        assert!(params.len() >= 2);
    }
}
