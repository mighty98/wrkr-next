use wrkr_parser::Language;
use tree_sitter::Node;

/// A parameter extracted from a function signature.
#[derive(Debug, Clone)]
pub struct Param {
    pub name: String,
    pub ty: ParamType,
}

/// Extracted type information from tree-sitter AST nodes.
#[derive(Debug, Clone, PartialEq)]
pub enum ParamType {
    Bool,
    I8, I16, I32, I64, I128, Isize,
    U8, U16, U32, U64, U128, Usize,
    F32, F64,
    String,
    Str,
    Bytes,
    Vec(Box<ParamType>),
    Option(Box<ParamType>),
    Result(Box<ParamType>, Box<ParamType>),
    Slice(Box<ParamType>),
    Ref(Box<ParamType>),
    MutRef(Box<ParamType>),
    Tuple(Vec<ParamType>),
    Unknown(String),
}

/// Extract function parameters with their types from tree-sitter AST.
pub fn extract_params(source: &str, lang: Language) -> Vec<Vec<Param>> {
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return Vec::new();
    };

    let mut results = Vec::new();
    collect_functions(tree.root_node(), source, lang, &mut results);
    results
}

fn collect_functions(node: Node, source: &str, lang: Language, out: &mut Vec<Vec<Param>>) {
    let kind = node.kind();

    let is_fn = match lang {
        Language::Rust => kind == "function_item",
        Language::Python => kind == "function_definition",
        Language::TypeScript | Language::Tsx => {
            kind == "function_declaration" || kind == "method_definition"
        }
        Language::Go => kind == "function_declaration" || kind == "method_declaration",
        Language::Java => kind == "method_declaration" || kind == "constructor_declaration",
        Language::C | Language::Cpp => kind == "function_definition",
        Language::Html => false,
        Language::Php | Language::Scala => {
            kind == "function_definition" || kind == "method_declaration"
        }
        Language::Ruby => kind == "method" || kind == "singleton_method",
        Language::Kotlin | Language::Swift => kind == "function_declaration",
    };

    if is_fn {
        let params = extract_fn_params(node, source, lang);
        if !params.is_empty() {
            out.push(params);
        }
    }

    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            collect_functions(child, source, lang, out);
        }
    }
}

/// Check if a function takes self as first parameter (Rust: &self, &mut self, self).
/// For other languages, checks for receiver (Python: self, Go: receiver, Java: implicit this).
pub fn has_self_param(source: &str, lang: Language) -> bool {
    let grammar = lang.grammar();
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&grammar).is_err() {
        return false;
    }
    let Some(tree) = parser.parse(source.as_bytes(), None) else {
        return false;
    };
    check_self_in_functions(tree.root_node(), source, lang)
}

fn check_self_in_functions(node: Node, source: &str, lang: Language) -> bool {
    let kind = node.kind();
    let is_fn = match lang {
        Language::Rust => kind == "function_item",
        Language::Python => kind == "function_definition",
        Language::TypeScript | Language::Tsx => {
            kind == "function_declaration" || kind == "method_definition"
        }
        Language::Go => kind == "function_declaration" || kind == "method_declaration",
        Language::Java => kind == "method_declaration" || kind == "constructor_declaration",
        Language::C | Language::Cpp => kind == "function_definition",
        Language::Html => false,
        Language::Php | Language::Scala => {
            kind == "function_definition" || kind == "method_declaration"
        }
        Language::Ruby => kind == "method" || kind == "singleton_method",
        Language::Kotlin | Language::Swift => kind == "function_declaration",
    };
    if is_fn {
        if has_self_in_params(node, source, lang) {
            return true;
        }
    }
    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            if check_self_in_functions(child, source, lang) {
                return true;
            }
        }
    }
    false
}

fn has_self_in_params(node: Node, source: &str, lang: Language) -> bool {
    // C never has self. C++ methods have implicit `this` but it's not in the parameter list.
    if matches!(lang, Language::C | Language::Cpp) {
        return false;
    }
    let params_node = match lang {
        Language::Rust => node.child_by_field_name("parameters"),
        Language::Python => node.child_by_field_name("parameters"),
        Language::TypeScript | Language::Tsx => node.child_by_field_name("parameters"),
        Language::Go => node.child_by_field_name("parameters"),
        Language::Java => node.child_by_field_name("parameters"),
        Language::C | Language::Cpp => return false, // handled by early return above
        Language::Html => return false,
        Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            node.child_by_field_name("parameters")
                .or_else(|| node.child_by_field_name("formal_parameters"))
        }
    };
    let Some(params) = params_node else {
        return false;
    };
    // Find first parameter (skip punctuation like '(')
    let mut first = None;
    for i in 0..params.child_count() {
        if let Some(c) = params.child(i as u32) {
            let k = c.kind();
            if k == "self_parameter" || k == "parameter" || k == "identifier"
                || k == "required_parameter" || k == "parameter_declaration"
                || k == "formal_parameter"
            {
                first = Some(c);
                break;
            }
        }
    }
    let Some(first) = first else {
        return false;
    };
    let text = source[first.byte_range()].trim();
    match lang {
        Language::Rust => {
            first.kind() == "self_parameter"
                || text == "&self"
                || text == "&mut self"
                || text == "self"
        }
        Language::Python => text == "self" || text == "cls",
        Language::Go => node.kind() == "method_declaration", // methods have receiver
        Language::Java => node.kind() == "method_declaration",
        Language::TypeScript | Language::Tsx => {
            node.kind() == "method_definition" || text == "this"
        }
        Language::C | Language::Cpp => false, // unreachable due to early return
        Language::Html => false,
        Language::Php => node.kind() == "method_declaration" || text == "self",
        Language::Ruby => text == "self",
        Language::Kotlin | Language::Swift | Language::Scala => false,
    }
}

fn extract_fn_params(node: Node, source: &str, lang: Language) -> Vec<Param> {
    let params_node = match lang {
        Language::Rust => node.child_by_field_name("parameters"),
        Language::Python => node.child_by_field_name("parameters"),
        Language::TypeScript | Language::Tsx => node.child_by_field_name("parameters"),
        Language::Go => node.child_by_field_name("parameters"),
        Language::Java => node.child_by_field_name("parameters"),
        Language::C | Language::Cpp => {
            // In C/C++, params are under function_declarator
            node.child_by_field_name("declarator")
                .and_then(|d| d.child_by_field_name("parameters"))
        }
        Language::Html => None,
        Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            node.child_by_field_name("parameters")
                .or_else(|| node.child_by_field_name("formal_parameters"))
        }
    };

    let Some(params) = params_node else {
        return Vec::new();
    };

    let mut result = Vec::new();
    for i in 0..params.child_count() as u32 {
        let Some(child) = params.child(i) else { continue };
        if let Some(param) = parse_param(child, source, lang) {
            // Skip self/receiver parameters
            if param.name == "self" || param.name == "&self" || param.name == "&mut self" {
                continue;
            }
            result.push(param);
        }
    }
    result
}

fn parse_param(node: Node, source: &str, lang: Language) -> Option<Param> {
    match lang {
        Language::Rust => parse_rust_param(node, source),
        Language::Python => parse_python_param(node, source),
        Language::TypeScript | Language::Tsx => parse_ts_param(node, source),
        Language::Go => parse_go_param(node, source),
        Language::Java => parse_java_param(node, source),
        Language::C => parse_c_param(node, source),
        Language::Cpp => parse_cpp_param(node, source),
        Language::Html => None,
        Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {
            parse_generic_param(node, source)
        }
    }
}

fn parse_generic_param(node: Node, source: &str) -> Option<Param> {
    let name = node
        .child_by_field_name("name")
        .or_else(|| node.child_by_field_name("pattern"))
        .or_else(|| {
            if node.kind() == "identifier" || node.kind() == "simple_identifier" {
                Some(node)
            } else {
                None
            }
        })?;
    let name_str = source[name.byte_range()].trim().to_string();
    if name_str.is_empty() || name_str == "_" {
        return None;
    }
    Some(Param {
        name: name_str,
        ty: ParamType::Unknown(String::new()),
    })
}

fn parse_rust_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "parameter" && node.kind() != "self_parameter" {
        return None;
    }
    if node.kind() == "self_parameter" {
        return None;
    }
    let name = node.child_by_field_name("pattern")
        .map(|n| &source[n.byte_range()])
        .unwrap_or("_")
        .to_string();
    let ty = node.child_by_field_name("type")
        .map(|n| parse_rust_type(n, source))
        .unwrap_or(ParamType::Unknown("?".into()));
    Some(Param { name, ty })
}

fn parse_rust_type(node: Node, source: &str) -> ParamType {
    let text = &source[node.byte_range()];
    match node.kind() {
        "primitive_type" => match text {
            "bool" => ParamType::Bool,
            "i8" => ParamType::I8,
            "i16" => ParamType::I16,
            "i32" => ParamType::I32,
            "i64" => ParamType::I64,
            "i128" => ParamType::I128,
            "isize" => ParamType::Isize,
            "u8" => ParamType::U8,
            "u16" => ParamType::U16,
            "u32" => ParamType::U32,
            "u64" => ParamType::U64,
            "u128" => ParamType::U128,
            "usize" => ParamType::Usize,
            "f32" => ParamType::F32,
            "f64" => ParamType::F64,
            "str" => ParamType::Str,
            _ => ParamType::Unknown(text.into()),
        },
        "reference_type" => {
            let is_mut = text.starts_with("&mut ");
            let inner = node.child_by_field_name("type")
                .map(|n| parse_rust_type(n, source))
                .unwrap_or(ParamType::Unknown("?".into()));
            if is_mut { ParamType::MutRef(Box::new(inner)) } else { ParamType::Ref(Box::new(inner)) }
        }
        "generic_type" | "scoped_type_identifier" => {
            if text.starts_with("Vec<") || text.starts_with("Vec ") {
                let inner = extract_generic_arg(node, source);
                ParamType::Vec(Box::new(inner))
            } else if text.starts_with("Option<") {
                let inner = extract_generic_arg(node, source);
                ParamType::Option(Box::new(inner))
            } else if text.starts_with("Result<") {
                let args = extract_generic_args(node, source);
                let ok = args.first().cloned().unwrap_or(ParamType::Unknown("?".into()));
                let err = args.get(1).cloned().unwrap_or(ParamType::Unknown("?".into()));
                ParamType::Result(Box::new(ok), Box::new(err))
            } else if text == "String" {
                ParamType::String
            } else {
                ParamType::Unknown(text.into())
            }
        }
        "type_identifier" => {
            match text {
                "String" => ParamType::String,
                "bool" => ParamType::Bool,
                _ => ParamType::Unknown(text.into()),
            }
        }
        "array_type" | "slice_type" => {
            let elem = node.child(1) // skip `[`
                .map(|n| parse_rust_type(n, source))
                .unwrap_or(ParamType::U8);
            if text.starts_with("&[") || node.kind() == "slice_type" {
                ParamType::Slice(Box::new(elem))
            } else {
                ParamType::Vec(Box::new(elem))
            }
        }
        _ => ParamType::Unknown(text.into()),
    }
}

fn extract_generic_arg(node: Node, source: &str) -> ParamType {
    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            if child.kind() == "type_arguments" {
                for j in 0..child.child_count() as u32 {
                    if let Some(arg) = child.child(j) {
                        let k = arg.kind();
                        if k != "<" && k != ">" && k != "," {
                            return parse_rust_type(arg, source);
                        }
                    }
                }
            }
        }
    }
    ParamType::Unknown("?".into())
}

fn extract_generic_args(node: Node, source: &str) -> Vec<ParamType> {
    let mut args = Vec::new();
    for i in 0..node.child_count() as u32 {
        if let Some(child) = node.child(i) {
            if child.kind() == "type_arguments" {
                for j in 0..child.child_count() as u32 {
                    if let Some(arg) = child.child(j) {
                        let k = arg.kind();
                        if k != "<" && k != ">" && k != "," {
                            args.push(parse_rust_type(arg, source));
                        }
                    }
                }
            }
        }
    }
    args
}

fn parse_python_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "typed_parameter" && node.kind() != "identifier" {
        return None;
    }
    let name = if node.kind() == "identifier" {
        source[node.byte_range()].to_string()
    } else {
        node.child(0).map(|n| source[n.byte_range()].to_string()).unwrap_or_default()
    };
    if name == "self" || name == "cls" { return None; }

    let ty = if node.kind() == "typed_parameter" {
        node.child_by_field_name("type")
            .map(|n| {
                let t = &source[n.byte_range()];
                match t {
                    "int" => ParamType::I64,
                    "float" => ParamType::F64,
                    "str" => ParamType::String,
                    "bool" => ParamType::Bool,
                    "bytes" => ParamType::Bytes,
                    _ if t.starts_with("List[") => ParamType::Vec(Box::new(ParamType::Unknown("?".into()))),
                    _ if t.starts_with("Optional[") => ParamType::Option(Box::new(ParamType::Unknown("?".into()))),
                    _ => ParamType::Unknown(t.into()),
                }
            })
            .unwrap_or(ParamType::Unknown("?".into()))
    } else {
        ParamType::Unknown("?".into())
    };
    Some(Param { name, ty })
}

fn parse_ts_param(node: Node, source: &str) -> Option<Param> {
    let kind = node.kind();
    if kind != "required_parameter" && kind != "optional_parameter" {
        return None;
    }
    let name = node.child_by_field_name("pattern")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or_default();
    let ty = node.child_by_field_name("type")
        .and_then(|n| n.child(1))
        .map(|n| {
            let t = &source[n.byte_range()];
            match t {
                "number" => ParamType::F64,
                "string" => ParamType::String,
                "boolean" => ParamType::Bool,
                _ => ParamType::Unknown(t.into()),
            }
        })
        .unwrap_or(ParamType::Unknown("any".into()));

    if kind == "optional_parameter" {
        return Some(Param { name, ty: ParamType::Option(Box::new(ty)) });
    }
    Some(Param { name, ty })
}

fn parse_go_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "parameter_declaration" {
        return None;
    }
    let name = node.child_by_field_name("name")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or("_".into());
    let ty = node.child_by_field_name("type")
        .map(|n| {
            let t = &source[n.byte_range()];
            match t {
                "int" | "int32" | "int64" => ParamType::I64,
                "uint" | "uint32" | "uint64" => ParamType::U64,
                "float32" => ParamType::F32,
                "float64" => ParamType::F64,
                "string" => ParamType::String,
                "bool" => ParamType::Bool,
                "byte" => ParamType::U8,
                _ if t.starts_with("[]") => ParamType::Slice(Box::new(ParamType::U8)),
                _ => ParamType::Unknown(t.into()),
            }
        })
        .unwrap_or(ParamType::Unknown("?".into()));
    Some(Param { name, ty })
}

fn parse_c_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "parameter_declaration" {
        return None;
    }
    let name = node
        .child_by_field_name("declarator")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or("_".into());
    let ty = node
        .child_by_field_name("type")
        .or_else(|| node.child_by_field_name("declaration_specifiers"))
        .map(|n| {
            let t = source[n.byte_range()].trim();
            match t {
                "int" => ParamType::I32,
                "long" | "long long" => ParamType::I64,
                "unsigned int" | "unsigned" => ParamType::U32,
                "unsigned long" | "unsigned long long" | "size_t" => ParamType::U64,
                "float" => ParamType::F32,
                "double" => ParamType::F64,
                "char" => ParamType::U8,
                "bool" | "_Bool" => ParamType::Bool,
                _ if t.contains("char*") || t.contains("char *") => ParamType::String,
                _ => ParamType::Unknown(t.into()),
            }
        })
        .unwrap_or(ParamType::Unknown("?".into()));
    Some(Param { name, ty })
}

fn parse_cpp_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "parameter_declaration" {
        return None;
    }
    let name = node
        .child_by_field_name("declarator")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or("_".into());
    let ty = node
        .child_by_field_name("type")
        .or_else(|| node.child_by_field_name("declaration_specifiers"))
        .map(|n| {
            let t = source[n.byte_range()].trim();
            match t {
                "int" => ParamType::I32,
                "long" | "long long" => ParamType::I64,
                "unsigned int" | "unsigned" => ParamType::U32,
                "unsigned long" | "unsigned long long" | "size_t" => ParamType::U64,
                "float" => ParamType::F32,
                "double" => ParamType::F64,
                "char" => ParamType::U8,
                "bool" | "_Bool" => ParamType::Bool,
                _ if t.contains("char*") || t.contains("char *") => ParamType::String,
                _ if t.contains("std::string") => ParamType::String,
                _ if t.contains("std::vector") => ParamType::Vec(Box::new(ParamType::Unknown("?".into()))),
                _ => ParamType::Unknown(t.into()),
            }
        })
        .unwrap_or(ParamType::Unknown("?".into()));
    Some(Param { name, ty })
}

fn parse_java_param(node: Node, source: &str) -> Option<Param> {
    if node.kind() != "formal_parameter" {
        return None;
    }
    let name = node.child_by_field_name("name")
        .map(|n| source[n.byte_range()].to_string())
        .unwrap_or("_".into());
    let ty = node.child_by_field_name("type")
        .map(|n| {
            let t = &source[n.byte_range()];
            match t {
                "int" => ParamType::I32,
                "long" => ParamType::I64,
                "float" => ParamType::F32,
                "double" => ParamType::F64,
                "boolean" => ParamType::Bool,
                "byte" => ParamType::U8,
                "short" => ParamType::I16,
                "char" => ParamType::U16,
                "String" => ParamType::String,
                _ if t.starts_with("List<") => ParamType::Vec(Box::new(ParamType::Unknown("?".into()))),
                _ if t.starts_with("Optional<") => ParamType::Option(Box::new(ParamType::Unknown("?".into()))),
                _ => ParamType::Unknown(t.into()),
            }
        })
        .unwrap_or(ParamType::Unknown("?".into()));
    Some(Param { name, ty })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_params() {
        let source = "fn process(data: &[u8], count: usize, name: String) -> Result<(), Error> {}";
        let fns = extract_params(source, Language::Rust);
        assert_eq!(fns.len(), 1);
        let params = &fns[0];
        assert_eq!(params.len(), 3);
        assert_eq!(params[0].name, "data");
        assert_eq!(params[1].name, "count");
        assert_eq!(params[1].ty, ParamType::Usize);
        assert_eq!(params[2].name, "name");
        assert_eq!(params[2].ty, ParamType::String);
    }

    #[test]
    fn rust_self_skipped() {
        let source = "impl Foo { fn bar(&self, x: i32) {} }";
        let fns = extract_params(source, Language::Rust);
        assert_eq!(fns.len(), 1);
        assert_eq!(fns[0].len(), 1);
        assert_eq!(fns[0][0].name, "x");
    }

    #[test]
    fn has_self_param_rust_ref_self() {
        assert!(has_self_param("fn bar(&self, x: i32) {}", Language::Rust));
    }

    #[test]
    fn has_self_param_rust_mut_self() {
        assert!(has_self_param("fn bar(&mut self, x: i32) {}", Language::Rust));
    }

    #[test]
    fn has_self_param_rust_self() {
        assert!(has_self_param("fn bar(self, x: i32) {}", Language::Rust));
    }

    #[test]
    fn has_self_param_rust_no_self() {
        assert!(!has_self_param("fn bar(x: i32, y: i32) {}", Language::Rust));
    }

    #[test]
    fn has_self_param_python_self() {
        assert!(has_self_param("def bar(self, x): pass", Language::Python));
    }

    #[test]
    fn has_self_param_python_no_self() {
        assert!(!has_self_param("def bar(x, y): pass", Language::Python));
    }

    #[test]
    fn python_params() {
        let source = "def process(data: str, count: int) -> bool:\n    pass";
        let fns = extract_params(source, Language::Python);
        assert_eq!(fns.len(), 1);
        assert_eq!(fns[0].len(), 2);
        assert_eq!(fns[0][0].ty, ParamType::String);
        assert_eq!(fns[0][1].ty, ParamType::I64);
    }
}
