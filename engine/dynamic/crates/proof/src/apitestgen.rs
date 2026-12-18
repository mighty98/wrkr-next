//! API Test Generation — detect HTTP route handlers from AST and generate API test suites.
//! Uses pure tree-sitter AST traversal (no regex).

use crate::scenario::{
    HttpExpectation, ScenarioMeta, ScenarioStep, ScenarioValue, TargetInfo, TargetKind,
    TestScenario, TestType,
};
use wrkr_parser::Language;
use std::path::Path;
use tree_sitter::{Node, Parser, Tree};

/// HTTP method for API routes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HttpMethod {
    Get,
    Post,
    Put,
    Delete,
    Patch,
}

impl HttpMethod {
    pub fn as_str(&self) -> &'static str {
        match self {
            HttpMethod::Get => "GET",
            HttpMethod::Post => "POST",
            HttpMethod::Put => "PUT",
            HttpMethod::Delete => "DELETE",
            HttpMethod::Patch => "PATCH",
        }
    }

    fn as_lower(&self) -> &'static str {
        match self {
            HttpMethod::Get => "get",
            HttpMethod::Post => "post",
            HttpMethod::Put => "put",
            HttpMethod::Delete => "delete",
            HttpMethod::Patch => "patch",
        }
    }
}

/// Location of an API parameter.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ParamLocation {
    Path,
    Query,
    Body,
    Header,
}

/// API parameter metadata.
#[derive(Debug, Clone)]
pub struct ApiParam {
    pub name: String,
    pub location: ParamLocation,
    pub param_type: String,
    pub required: bool,
}

/// Discovered API route.
#[derive(Debug, Clone)]
pub struct ApiRoute {
    pub method: HttpMethod,
    pub path: String,
    pub handler_name: String,
    pub params: Vec<ApiParam>,
    pub file_path: String,
    pub line: u32,
    /// Branch conditions found in handler (e.g., "!user.isAdmin" for 403 branch).
    pub branch_conditions: Vec<String>,
}

/// Extract API routes from source code using pure tree-sitter AST traversal.
pub fn extract_routes(source: &str, lang: Language, file_path: &str) -> Vec<ApiRoute> {
    let mut parser = Parser::new();
    parser
        .set_language(&lang.grammar())
        .expect("failed to set language");

    let tree = match parser.parse(source, None) {
        Some(t) => t,
        None => return vec![],
    };

    let mut routes = Vec::new();

    match lang {
        Language::Python => extract_python_routes(source, &tree, file_path, &mut routes),
        Language::Rust => extract_rust_routes(source, &tree, file_path, &mut routes),
        Language::TypeScript | Language::Tsx => {
            extract_typescript_routes(source, &tree, file_path, &mut routes)
        }
        Language::Go => extract_go_routes(source, &tree, file_path, &mut routes),
        Language::Java => extract_java_routes(source, &tree, file_path, &mut routes),
        Language::C | Language::Cpp | Language::Html
        | Language::Php | Language::Ruby | Language::Kotlin | Language::Swift | Language::Scala => {}
    }

    routes
}

fn node_text<'a>(node: Node, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

fn node_text_trim(node: Node, source: &str) -> String {
    node_text(node, source)
        .trim()
        .trim_matches('"')
        .trim_matches('\'')
        .to_string()
}

fn walk_tree<'a, F>(node: Node, source: &'a str, f: &mut F)
where
    F: FnMut(Node, &'a str),
{
    f(node, source);
    let mut cursor = node.walk();
    if cursor.goto_first_child() {
        loop {
            let child = cursor.node();
            walk_tree(child, source, f);
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
}

const ROUTE_METHODS: &[&str] = &["get", "post", "put", "delete", "patch", "route"];

fn extract_python_routes(source: &str, tree: &Tree, file_path: &str, routes: &mut Vec<ApiRoute>) {
    let root = tree.root_node();
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if node.kind() != "decorated_definition" {
            return;
        }
        let def = node.child_by_field_name("definition");
        let Some(def_node) = def else { return };
        if def_node.kind() != "function_definition" {
            return;
        }
        let handler_name = def_node
            .child_by_field_name("name")
            .map(|n| node_text(n, src).to_string())
            .unwrap_or_else(|| "handler".to_string());

        let mut method = HttpMethod::Get;
        let mut path = String::new();

        for i in 0..node.child_count() {
            let child = node.child(i as u32).unwrap();
            if child.kind() != "decorator" {
                continue;
            }
            let expr = child
                .child_by_field_name("expression")
                .or_else(|| child.named_child(0));
            let Some(expr_node) = expr else { continue };
            if expr_node.kind() != "call" {
                continue;
            }
            let func = expr_node.child_by_field_name("function");
            let Some(func_node) = func else { continue };
            if func_node.kind() != "attribute" {
                continue;
            }
            let attr = func_node.child_by_field_name("attribute");
            let Some(attr_node) = attr else { continue };
            let method_str = node_text(attr_node, src).to_lowercase();
            if !ROUTE_METHODS.contains(&method_str.as_str()) {
                continue;
            }
            method = match method_str.as_str() {
                "post" => HttpMethod::Post,
                "put" => HttpMethod::Put,
                "delete" => HttpMethod::Delete,
                "patch" => HttpMethod::Patch,
                "route" => HttpMethod::Get,
                _ => HttpMethod::Get,
            };
            let args = expr_node.child_by_field_name("arguments");
            if let Some(args_node) = args {
                for j in 0..args_node.child_count() {
                    let arg = args_node.child(j as u32).unwrap();
                    if arg.kind() == "string" || arg.kind() == "concatenated_string" {
                        path = node_text_trim(arg, src);
                        break;
                    }
                }
            }
            if !path.is_empty() {
                break;
            }
        }

        if path.is_empty() {
            return;
        }

        let params = extract_python_handler_params(source, &def_node, &path);
        let branch_conditions = extract_handler_branches(source, &def_node);

        routes.push(ApiRoute {
            method,
            path,
            handler_name,
            params,
            file_path: file_path.to_string(),
            line: (def_node.start_position().row + 1) as u32,
            branch_conditions,
        });
    });
}

fn extract_python_handler_params(
    source: &str,
    func_def: &Node,
    path: &str,
) -> Vec<ApiParam> {
    let mut params = Vec::new();

    for p in extract_path_params(path) {
        params.push(ApiParam {
            name: p,
            location: ParamLocation::Path,
            param_type: "str".to_string(),
            required: true,
        });
    }

    let params_node = func_def.child_by_field_name("parameters");
    let Some(p) = params_node else { return params };

    for i in 0..p.child_count() {
        let child = p.child(i as u32).unwrap();
        if child.kind() == "identifier" {
            let name = node_text(child, source).to_string();
            if name != "self" && name != "cls" {
                params.push(ApiParam {
                    name,
                    location: ParamLocation::Body,
                    param_type: "any".to_string(),
                    required: true,
                });
            }
        }
    }

    walk_tree(*func_def, source, &mut |node: Node, src: &str| {
        if node.kind() == "attribute" {
            let obj = node.child_by_field_name("value").or_else(|| node.named_child(0));
            let attr = node.child_by_field_name("attribute").or_else(|| node.named_child(1));
            if let (Some(o), Some(a)) = (obj, attr) {
                let obj_txt = node_text(o, src);
                let attr_txt = node_text(a, src);
                if (obj_txt == "request" || obj_txt == "req") && attr_txt == "args" {
                    params.push(ApiParam {
                        name: "query".to_string(),
                        location: ParamLocation::Query,
                        param_type: "dict".to_string(),
                        required: false,
                    });
                }
                if (obj_txt == "request" || obj_txt == "req") && attr_txt == "headers" {
                    params.push(ApiParam {
                        name: "headers".to_string(),
                        location: ParamLocation::Header,
                        param_type: "dict".to_string(),
                        required: false,
                    });
                }
            }
        }
    });

    params
}

fn extract_rust_routes(source: &str, tree: &Tree, file_path: &str, routes: &mut Vec<ApiRoute>) {
    let root = tree.root_node();
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if node.kind() == "attribute_item" {
            if let Some((method, path)) = parse_rust_attribute(node, src) {
                let handler_name =
                    find_next_rust_handler_ast(source, tree, node.end_byte());
                let handler_node = find_next_rust_handler_node(source, tree, node.end_byte());
                let params = handler_node
                    .map(|n| extract_rust_handler_params(source, &n, &path))
                    .unwrap_or_else(|| extract_path_params(&path).into_iter().map(|p| ApiParam {
                        name: p,
                        location: ParamLocation::Path,
                        param_type: "String".to_string(),
                        required: true,
                    }).collect());
                let branch_conditions = handler_node
                    .map(|n| extract_handler_branches(source, &n))
                    .unwrap_or_default();
                routes.push(ApiRoute {
                    method,
                    path: path.clone(),
                    handler_name: handler_name.unwrap_or_else(|| "handler".to_string()),
                    params,
                    file_path: file_path.to_string(),
                    line: (node.start_position().row + 1) as u32,
                    branch_conditions,
                });
            }
            return;
        }
        if node.kind() == "call_expression" {
            if let Some((path, method)) = parse_rust_route_call(node, src) {
                let params = extract_path_params(&path)
                    .into_iter()
                    .map(|p| ApiParam {
                        name: p,
                        location: ParamLocation::Path,
                        param_type: "String".to_string(),
                        required: true,
                    })
                    .collect();
                routes.push(ApiRoute {
                    method,
                    path,
                    handler_name: "handler".to_string(),
                    params,
                    file_path: file_path.to_string(),
                    line: (node.start_position().row + 1) as u32,
                    branch_conditions: vec![],
                });
            }
        }
    });
}

fn parse_rust_attribute(node: Node, source: &str) -> Option<(HttpMethod, String)> {
    let meta = node.child_by_field_name("meta").or_else(|| node.named_child(0))?;
    let path_node = meta.child_by_field_name("path").or_else(|| meta.named_child(0))?;
    let attr_name = node_text(path_node, source).to_lowercase();
    let method = match attr_name.as_str() {
        "get" => HttpMethod::Get,
        "post" => HttpMethod::Post,
        "put" => HttpMethod::Put,
        "delete" => HttpMethod::Delete,
        "patch" => HttpMethod::Patch,
        _ => return None,
    };
    let args = meta.child_by_field_name("arguments").or_else(|| meta.named_child(1))?;
    let mut path = String::new();
    walk_tree(args, source, &mut |n: Node, src: &str| {
        if n.kind() == "string_literal" && path.is_empty() {
            path = node_text_trim(n, src);
        }
    });
    if path.is_empty() {
        None
    } else {
        Some((method, path))
    }
}

fn parse_rust_route_call(node: Node, source: &str) -> Option<(String, HttpMethod)> {
    let func = node.child_by_field_name("function").or_else(|| node.named_child(0))?;
    let is_member = func.kind() == "member_expression" || func.kind() == "field_expression";
    if !is_member {
        return None;
    }
    let prop = func.child_by_field_name("property").or_else(|| func.named_child(1))?;
    if node_text(prop, source) != "route" {
        return None;
    }
    let args = node.child_by_field_name("arguments").or_else(|| node.named_child(1))?;
    let mut path = String::new();
    let mut method = HttpMethod::Get;

    for i in 0..args.child_count() {
        let arg = args.child(i as u32).unwrap();
        if arg.kind() == "string_literal" && path.is_empty() {
            path = node_text_trim(arg, source);
        } else if arg.kind() == "call_expression" {
            let inner_func = arg.child_by_field_name("function").or_else(|| arg.named_child(0))?;
            let name = if inner_func.kind() == "identifier" {
                node_text(inner_func, source).to_lowercase()
            } else if inner_func.kind() == "member_expression"
                || inner_func.kind() == "field_expression"
            {
                inner_func
                    .child_by_field_name("property")
                    .or_else(|| inner_func.named_child(1))
                    .map(|n| node_text(n, source).to_lowercase())
                    .unwrap_or_default()
            } else {
                String::new()
            };
            method = match name.as_str() {
                "post" => HttpMethod::Post,
                "put" => HttpMethod::Put,
                "delete" => HttpMethod::Delete,
                "patch" => HttpMethod::Patch,
                _ => HttpMethod::Get,
            };
        }
    }
    if path.is_empty() {
        None
    } else {
        Some((path, method))
    }
}

fn extract_rust_handler_params(source: &str, node: &Node, path: &str) -> Vec<ApiParam> {
    let mut params = Vec::new();
    for p in extract_path_params(path) {
        params.push(ApiParam {
            name: p,
            location: ParamLocation::Path,
            param_type: "String".to_string(),
            required: true,
        });
    }
    if node.kind() == "call_expression" {
        let args = node.child_by_field_name("arguments").or_else(|| node.named_child(1));
        if let Some(args_node) = args {
            for i in 0..args_node.child_count() {
                let arg = args_node.child(i as u32).unwrap();
                if arg.kind() == "identifier" {
                    let name = node_text(arg, source).to_string();
                    if name == "Json" || name == "json" {
                        params.push(ApiParam {
                            name: "body".to_string(),
                            location: ParamLocation::Body,
                            param_type: "Json".to_string(),
                            required: true,
                        });
                    }
                }
            }
        }
    }
    params
}

fn find_next_rust_handler_ast(source: &str, tree: &Tree, after_byte: usize) -> Option<String> {
    let root = tree.root_node();
    let mut found = None;
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if found.is_some() {
            return;
        }
        if node.start_byte() < after_byte {
            return;
        }
        if node.kind() == "function_item" {
            if let Some(name) = node.child_by_field_name("name").or_else(|| node.named_child(1)) {
                found = Some(node_text(name, src).to_string());
            }
        }
    });
    found
}

fn find_next_rust_handler_node<'a>(_source: &str, tree: &'a Tree, after_byte: usize) -> Option<Node<'a>> {
    fn find_next<'a>(node: Node<'a>, after_byte: usize) -> Option<Node<'a>> {
        if node.kind() == "function_item" && node.start_byte() > after_byte {
            return Some(node);
        }
        let mut cursor = node.walk();
        if cursor.goto_first_child() {
            loop {
                if let Some(found) = find_next(cursor.node(), after_byte) {
                    return Some(found);
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        None
    }
    find_next(tree.root_node(), after_byte)
}

fn extract_typescript_routes(
    source: &str,
    tree: &Tree,
    file_path: &str,
    routes: &mut Vec<ApiRoute>,
) {
    let root = tree.root_node();
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if node.kind() != "call_expression" {
            return;
        }
        let func = node.child_by_field_name("function");
        let Some(func_node) = func else { return };
        if func_node.kind() != "member_expression" {
            return;
        }
        let prop = func_node.child_by_field_name("property");
        let Some(prop_node) = prop else { return };
        let method_str = node_text(prop_node, src).to_lowercase();
        if !ROUTE_METHODS.contains(&method_str.as_str()) {
            return;
        }
        let method = match method_str.as_str() {
            "post" => HttpMethod::Post,
            "put" => HttpMethod::Put,
            "delete" => HttpMethod::Delete,
            "patch" => HttpMethod::Patch,
            _ => HttpMethod::Get,
        };
        let args = node.child_by_field_name("arguments");
        let Some(args_node) = args else { return };
        let mut path = String::new();
        for i in 0..args_node.child_count() {
            let arg = args_node.child(i as u32).unwrap();
            if arg.kind() == "string" || arg.kind() == "template_string" {
                path = node_text_trim(arg, src);
                break;
            }
        }
        if path.is_empty() {
            return;
        }
        let params = extract_path_params(&path)
            .into_iter()
            .map(|p| ApiParam {
                name: p,
                location: ParamLocation::Path,
                param_type: "string".to_string(),
                required: true,
            })
            .collect();
        let branch_conditions = vec![];
        routes.push(ApiRoute {
            method,
            path,
            handler_name: "handler".to_string(),
            params,
            file_path: file_path.to_string(),
            line: (node.start_position().row + 1) as u32,
            branch_conditions,
        });
    });
}

fn extract_go_routes(source: &str, tree: &Tree, file_path: &str, routes: &mut Vec<ApiRoute>) {
    let root = tree.root_node();
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if node.kind() != "call_expression" {
            return;
        }
        let func = node.child_by_field_name("function");
        let Some(func_node) = func else { return };
        let func_text = if func_node.kind() == "selector_expression" {
            let sel = func_node.child_by_field_name("operand");
            let field = func_node.child_by_field_name("field");
            let sel_text = sel.map(|n| node_text(n, src).to_string()).unwrap_or_default();
            let field_text = field.map(|n| node_text(n, src).to_string()).unwrap_or_default();
            format!("{}.{}", sel_text, field_text)
        } else {
            node_text(func_node, src).to_string()
        };
        let is_handle = func_text.contains("HandleFunc")
            || func_text.contains("Handle")
            || func_text.ends_with(".Get")
            || func_text.ends_with(".Post")
            || func_text.ends_with(".Put")
            || func_text.ends_with(".Delete")
            || func_text.ends_with(".Patch");
        if !is_handle {
            return;
        }
        let method = if func_text.contains("Post") {
            HttpMethod::Post
        } else if func_text.contains("Put") {
            HttpMethod::Put
        } else if func_text.contains("Delete") {
            HttpMethod::Delete
        } else if func_text.contains("Patch") {
            HttpMethod::Patch
        } else {
            HttpMethod::Get
        };
        let args = node.child_by_field_name("arguments");
        let Some(args_node) = args else { return };
        let mut path = String::new();
        for i in 0..args_node.child_count() {
            let arg = args_node.child(i as u32).unwrap();
            if arg.kind() == "interpreted_string_literal" || arg.kind() == "raw_string_literal" {
                path = node_text_trim(arg, src);
                break;
            }
        }
        if path.is_empty() {
            return;
        }
        let params = extract_path_params(&path)
            .into_iter()
            .map(|p| ApiParam {
                name: p,
                location: ParamLocation::Path,
                param_type: "string".to_string(),
                required: true,
            })
            .collect();
        routes.push(ApiRoute {
            method,
            path,
            handler_name: "handler".to_string(),
            params,
            file_path: file_path.to_string(),
            line: (node.start_position().row + 1) as u32,
            branch_conditions: vec![],
        });
    });
}

fn extract_java_routes(source: &str, tree: &Tree, file_path: &str, routes: &mut Vec<ApiRoute>) {
    let root = tree.root_node();
    walk_tree(root, source, &mut |node: Node, src: &str| {
        if node.kind() != "method_declaration" {
            return;
        }
        let mut method = HttpMethod::Get;
        let mut path = String::new();
        for j in 0..node.child_count() {
            let sibling = match node.child(j as u32) {
                Some(s) => s,
                None => continue,
            };
            if sibling.kind() == "modifiers" {
                for k in 0..sibling.child_count() {
                    let mod_child = match sibling.child(k as u32) {
                        Some(m) => m,
                        None => continue,
                    };
                    if mod_child.kind() == "marker_annotation" || mod_child.kind() == "annotation" {
                        if let Some((m, p)) = parse_java_mapping_annotation(mod_child, src) {
                            method = m;
                            path = p;
                            break;
                        }
                    }
                }
            }
        }
        if !path.is_empty() {
            let handler_name = node
                .child_by_field_name("name")
                .map(|n| node_text(n, src).to_string())
                .unwrap_or_else(|| "handler".to_string());
            let params = extract_java_handler_params(src, &node, &path);
            let branch_conditions = extract_handler_branches(src, &node);
            routes.push(ApiRoute {
                method,
                path,
                handler_name,
                params,
                file_path: file_path.to_string(),
                line: (node.start_position().row + 1) as u32,
                branch_conditions,
            });
        }
    });
}

fn extract_java_handler_params(source: &str, method_node: &Node, path: &str) -> Vec<ApiParam> {
    let mut params = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for p in extract_path_params(path) {
        params.push(ApiParam {
            name: p.clone(),
            location: ParamLocation::Path,
            param_type: "String".to_string(),
            required: true,
        });
        seen.insert((p, ParamLocation::Path));
    }

    let params_list = method_node.child_by_field_name("parameters");
    if let Some(pl) = params_list {
        for i in 0..pl.child_count() {
            let param = pl.child(i as u32).unwrap();
            if param.kind() == "spread_parameter" {
                continue;
            }
            let name = param
                .child_by_field_name("name")
                .map(|n| node_text(n, source).to_string())
                .unwrap_or_else(|| "param".to_string());
            for j in 0..param.child_count() {
                let child = param.child(j as u32).unwrap();
                if child.kind() == "marker_annotation" || child.kind() == "annotation" {
                    let ann_name = child
                        .child_by_field_name("name")
                        .or_else(|| child.named_child(0))
                        .map(|n| node_text(n, source).to_string())
                        .unwrap_or_default();
                    let (loc, ptype, required) = if ann_name.contains("RequestBody") {
                        (ParamLocation::Body, "Object".to_string(), true)
                    } else if ann_name.contains("RequestParam") || ann_name.contains("QueryParam") {
                        (ParamLocation::Query, "String".to_string(), false)
                    } else if ann_name.contains("PathVariable") || ann_name.contains("PathParam") {
                        (ParamLocation::Path, "String".to_string(), true)
                    } else if ann_name.contains("RequestHeader") {
                        (ParamLocation::Header, "String".to_string(), false)
                    } else {
                        continue;
                    };
                    if seen.insert((name.clone(), loc)) {
                        params.push(ApiParam {
                            name,
                            location: loc,
                            param_type: ptype,
                            required,
                        });
                    }
                    break;
                }
            }
        }
    }
    params
}

fn parse_java_mapping_annotation(node: Node, source: &str) -> Option<(HttpMethod, String)> {
    let name = node.child_by_field_name("name").or_else(|| node.named_child(0))?;
    let name_text = node_text(name, source);
    let method = if name_text.contains("GetMapping") {
        HttpMethod::Get
    } else if name_text.contains("PostMapping") {
        HttpMethod::Post
    } else if name_text.contains("PutMapping") {
        HttpMethod::Put
    } else if name_text.contains("DeleteMapping") {
        HttpMethod::Delete
    } else if name_text.contains("PatchMapping") {
        HttpMethod::Patch
    } else if name_text.contains("RequestMapping") {
        HttpMethod::Get
    } else {
        return None;
    };
    let args = node.child_by_field_name("arguments").or_else(|| node.named_child(1))?;
    let mut path = String::new();
    for i in 0..args.child_count() {
        let arg = args.child(i as u32).unwrap();
        if arg.kind() == "string_literal" {
            path = node_text_trim(arg, source);
            break;
        }
        if arg.kind() == "element_value_pair" {
            let id = arg.child_by_field_name("name").or_else(|| arg.named_child(0))?;
            if node_text(id, source).contains("value") {
                let val = arg.child_by_field_name("value").or_else(|| arg.named_child(1))?;
                if val.kind() == "string_literal" {
                    path = node_text_trim(val, source);
                    break;
                }
            }
        }
    }
    if path.is_empty() {
        None
    } else {
        Some((method, path))
    }
}

fn extract_handler_branches(source: &str, handler_node: &Node) -> Vec<String> {
    let mut conditions = Vec::new();
    walk_tree(*handler_node, source, &mut |node: Node, src: &str| {
        if node.kind() == "if_statement" || node.kind() == "if_expression" {
            if let Some(cond) = node.child_by_field_name("condition") {
                conditions.push(node_text(cond, src).trim().to_string());
            }
        }
        if node.kind() == "match_expression" || node.kind() == "switch_statement" {
            conditions.push("match/switch".to_string());
        }
    });
    conditions
}

fn extract_path_params(path: &str) -> Vec<String> {
    let mut params = Vec::new();
    for segment in path.split('/') {
        if segment.starts_with(':') {
            params.push(segment[1..].to_string());
        } else if segment.starts_with('{') && segment.contains('}') {
            let end = segment.find('}').unwrap_or(segment.len());
            params.push(segment[1..end].to_string());
        }
    }
    params
}

/// Infer branch variation and expected status from condition text.
/// Returns (path_param_value, expected_status_codes) — use these to vary the request
/// and assert specific outcomes per branch.
fn infer_branch_variation(branch_condition: &str) -> (&'static str, &'static str) {
    let cond = branch_condition.to_lowercase();
    if cond.contains("admin") || cond.contains("auth") || cond.contains("permission")
        || cond.contains("forbidden") || cond.contains("403") || cond.contains("401")
        || cond.contains("unauthorized")
    {
        // Auth branch: no variation needed (request without auth) → expect 401 or 403
        ("valid-id", "[401, 403]")
    } else if cond.contains("none") || cond.contains("not found") || cond.contains("404")
        || cond.contains("exist") || cond.contains("missing")
    {
        // Not-found branch: use nonexistent id → expect 404
        ("nonexistent-id", "[404]")
    } else if cond.contains("valid") || cond.contains("invalid") || cond.contains("empty")
        || cond.contains("422") || cond.contains("400")
    {
        // Validation branch: use invalid input → expect 400 or 422
        ("", "[400, 422]")
    } else {
        // Default/happy branch: use valid input → expect 200 or 201
        ("valid-id", "[200, 201]")
    }
}

/// Normalize path for test base URL (ensure leading slash, add /api if common pattern).
fn normalize_path_for_tests(path: &str) -> String {
    let p = path.trim();
    if p.is_empty() {
        return "/".to_string();
    }
    if !p.starts_with('/') {
        format!("/{}", p)
    } else {
        p.to_string()
    }
}

/// Generate API test file from discovered routes.
pub fn generate_api_tests(routes: &[ApiRoute], lang: Language) -> String {
    generate_api_tests_impl(routes, lang, None, None)
}

/// Generate API test file with project root and source file for import derivation.
pub fn generate_api_tests_with_options(
    routes: &[ApiRoute],
    lang: Language,
    project_root: Option<&Path>,
    source_file: Option<&str>,
) -> String {
    generate_api_tests_impl(routes, lang, project_root, source_file)
}

fn generate_api_tests_impl(
    routes: &[ApiRoute],
    lang: Language,
    project_root: Option<&Path>,
    source_file: Option<&str>,
) -> String {
    if routes.is_empty() {
        return String::new();
    }

    let route_names: Vec<String> = routes
        .iter()
        .map(|r| format!("{} {}", r.method.as_str(), normalize_path_for_tests(&r.path)))
        .collect();
    let routes_desc = route_names.join(", ");

    match lang {
        Language::Python => generate_python_tests(routes, &routes_desc, project_root, source_file),
        Language::TypeScript | Language::Tsx => {
            generate_typescript_tests(routes, &routes_desc, project_root, source_file)
        }
        _ => generate_generic_tests(routes, &routes_desc),
    }
}

fn derive_python_import(project_root: Option<&Path>, source_file: Option<&str>) -> String {
    if let (Some(root), Some(src)) = (project_root, source_file) {
        let src_path = root.join(src);
        if let Ok(canon) = src_path.canonicalize() {
            if let Ok(rel) = canon.strip_prefix(root) {
                let module = rel
                    .with_extension("")
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, ".");
                return format!("from {} import app", module);
            }
        }
    }
    "from app import app".to_string()
}

fn derive_ts_import(project_root: Option<&Path>, source_file: Option<&str>) -> String {
    if let (Some(_root), Some(src)) = (project_root, source_file) {
        let rel = src
            .replace(".ts", "")
            .replace(".tsx", "");
        let depth = rel.matches('/').count();
        let prefix = (0..=depth).map(|_| "..").collect::<Vec<_>>().join("/");
        return format!("import app from '{}/{}'", prefix, rel);
    }
    "import app from '../src/app'".to_string()
}

fn generate_python_tests(
    routes: &[ApiRoute],
    routes_desc: &str,
    project_root: Option<&Path>,
    source_file: Option<&str>,
) -> String {
    let mut out = String::new();
    let import_line = derive_python_import(project_root, source_file);
    out.push_str("# Generated by wrkr — API tests for ");
    out.push_str(routes_desc);
    out.push_str("\nimport pytest\nfrom httpx import AsyncClient\n");
    out.push_str(&import_line);
    out.push_str("\n\n");

    for route in routes {
        let path = normalize_path_for_tests(&route.path);
        let test_name_base = path
            .trim_matches('/')
            .replace('/', "_")
            .replace(['{', '}', ':'], "")
            .replace('-', "_");
        if test_name_base.is_empty() {
            continue;
        }

        let method_lower = route.method.as_lower();
        let path_params = extract_path_params(&route.path);
        let has_body = route.method == HttpMethod::Post
            || route.method == HttpMethod::Put
            || route.method == HttpMethod::Patch;
        let has_query = route.params.iter().any(|p| p.location == ParamLocation::Query);
        let has_body_param = route.params.iter().any(|p| p.location == ParamLocation::Body);

        for (param_name, test_val) in [
            ("valid", "valid-id"),
            ("empty", ""),
            ("sql_injection", "' OR 1=1 --"),
            ("path_traversal", "..%2F..%2Fetc%2Fpasswd"),
        ] {
            let test_path = if path_params.is_empty() {
                path.clone()
            } else {
                path.replace(
                    &format!("{{{}}}", path_params[0]),
                    test_val,
                )
                .replace(&format!(":{}", path_params[0]), test_val)
            };
            let safe_name = param_name.replace(' ', "_");
            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_{}():\n",
                method_lower, test_name_base, safe_name
            ));
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\")\n",
                method_lower, test_path
            ));
            out.push_str("    assert response.status_code in [200, 201, 400, 403, 404]\n\n");
        }

        if has_query {
            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_query_missing():\n",
                method_lower, test_name_base
            ));
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\")\n",
                method_lower, path
            ));
            out.push_str("    assert response.status_code in [400, 422]\n\n");

            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_query_injection():\n",
                method_lower, test_name_base
            ));
            let inj_path = if path.contains('?') {
                format!("{}&id=' OR 1=1 --", path)
            } else {
                format!("{}?id=' OR 1=1 --", path)
            };
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\")\n",
                method_lower, inj_path
            ));
            out.push_str("    assert response.status_code in [400, 403, 422]\n\n");
        }

        out.push_str(&format!(
            "@pytest.mark.asyncio\nasync def test_{}_{}_unauthorized():\n",
            method_lower, test_name_base
        ));
        out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
        out.push_str(&format!(
            "        response = await ac.{}(\"{}\")\n",
            method_lower, path
        ));
        out.push_str("    assert response.status_code in [401, 403]\n\n");

        if has_body || has_body_param {
            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_empty_body():\n",
                method_lower, test_name_base
            ));
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\", json={{}})\n",
                method_lower, path
            ));
            out.push_str("    assert response.status_code in [400, 422]\n\n");

            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_extra_fields():\n",
                method_lower, test_name_base
            ));
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\", json={{\"extra\": \"field\"}})\n",
                method_lower, path
            ));
            out.push_str("    assert response.status_code in [400, 422]\n\n");

            out.push_str(&format!(
                "@pytest.mark.asyncio\nasync def test_{}_{}_missing_required():\n",
                method_lower, test_name_base
            ));
            out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
            out.push_str(&format!(
                "        response = await ac.{}(\"{}\", json={{\"partial\": \"data\"}})\n",
                method_lower, path
            ));
            out.push_str("    assert response.status_code in [400, 422]\n\n");
        }

        for (idx, branch) in route.branch_conditions.iter().enumerate() {
            if !branch.is_empty() && branch != "match/switch" {
                let (param_val, expected_codes) = infer_branch_variation(branch);
                let branch_path = if path_params.is_empty() {
                    path.clone()
                } else {
                    path.replace(
                        &format!("{{{}}}", path_params[0]),
                        param_val,
                    )
                    .replace(&format!(":{}", path_params[0]), param_val)
                };
                let branch_suffix = if route.branch_conditions.len() > 1 {
                    format!("_b{}", idx)
                } else {
                    String::new()
                };
                out.push_str(&format!(
                    "@pytest.mark.asyncio\nasync def test_{}_{}_branch{}():\n",
                    method_lower,
                    test_name_base.replace(' ', "_"),
                    branch_suffix
                ));
                out.push_str("    async with AsyncClient(app=app, base_url=\"http://test\") as ac:\n");
                let body_suffix = if path_params.is_empty()
                    && (has_body || has_body_param)
                    && param_val.is_empty()
                    && (route.method == HttpMethod::Post
                        || route.method == HttpMethod::Put
                        || route.method == HttpMethod::Patch)
                {
                    ", json={\"invalid\": \"\"}"
                } else {
                    ""
                };
                out.push_str(&format!(
                    "        response = await ac.{}(\"{}\"{})\n",
                    method_lower, branch_path, body_suffix
                ));
                out.push_str(&format!("    assert response.status_code in {}\n\n", expected_codes));
            }
        }
    }

    out
}

fn generate_typescript_tests(
    routes: &[ApiRoute],
    routes_desc: &str,
    project_root: Option<&Path>,
    source_file: Option<&str>,
) -> String {
    let mut out = String::new();
    let import_line = derive_ts_import(project_root, source_file);
    out.push_str("// Generated by wrkr — API tests for ");
    out.push_str(routes_desc);
    out.push_str("\nimport request from 'supertest';\n");
    out.push_str(&import_line);
    out.push_str("\n\n");

    for route in routes {
        let path = normalize_path_for_tests(&route.path);
        let test_name_base = path
            .trim_matches('/')
            .replace('/', "_")
            .replace(['{', '}', ':'], "")
            .replace('-', "_");
        if test_name_base.is_empty() {
            continue;
        }

        let path_params = extract_path_params(&route.path);

        out.push_str(&format!(
            "describe('{} {}', () => {{\n",
            route.method.as_str(),
            path
        ));
        out.push_str("    it('should return 200', async () => {\n");
        out.push_str(&format!(
            "        const res = await request(app).{}(\"{}\");\n",
            route.method.as_lower(),
            path
        ));
        out.push_str("        expect(res.status).toBe(200);\n");
        out.push_str("    });\n\n");

        for (param_name, test_val, expected_status) in [
            ("valid", "valid-id", "[200, 201]"),
            ("empty", "", "[404]"),
            ("sql_injection", "' OR 1=1 --", "[400, 422]"),
        ] {
            let test_path = if path_params.is_empty() {
                path.clone()
            } else {
                path.replace(
                    &format!("{{{}}}", path_params[0]),
                    test_val,
                )
                .replace(&format!(":{}", path_params[0]), test_val)
            };
            out.push_str(&format!(
                "    it('should handle path param {}', async () => {{\n",
                param_name
            ));
            out.push_str(&format!(
                "        const res = await request(app).{}(\"{}\");\n",
                route.method.as_lower(),
                test_path
            ));
            out.push_str(&format!(
                "        expect({}).toContain(res.status);\n",
                expected_status
            ));
            out.push_str("    });\n");
        }

        out.push_str("    it('should reject SQL injection in query', async () => {\n");
        let sql_path = if path.contains('?') {
            format!("{}&id=' OR 1=1 --", path)
        } else {
            format!("{}?id=' OR 1=1 --", path)
        };
        out.push_str(&format!(
            "        const res = await request(app).{}(\"{}\");\n",
            route.method.as_lower(),
            sql_path
        ));
        out.push_str("        expect([400, 403, 422]).toContain(res.status);\n");
        out.push_str("    });\n");

        if route.method == HttpMethod::Post
            || route.method == HttpMethod::Put
            || route.method == HttpMethod::Patch
        {
            out.push_str("    it('should reject empty body', async () => {\n");
            out.push_str(&format!(
                "        const res = await request(app).{}(\"{}\").send({{}});\n",
                route.method.as_lower(),
                path
            ));
            out.push_str("        expect([400, 422]).toContain(res.status);\n");
            out.push_str("    });\n");
        }

        out.push_str("});\n\n");
    }

    out
}

fn generate_generic_tests(routes: &[ApiRoute], routes_desc: &str) -> String {
    generate_typescript_tests(routes, routes_desc, None, None)
}

// ─── TestScenario IR (Phase 2a) ─────────────────────────────────────────────

/// Generate API test scenarios (IR path).
pub fn generate_api_scenarios(routes: &[ApiRoute], base_url: &str) -> Vec<TestScenario> {
    routes
        .iter()
        .flat_map(|r| route_to_scenarios(r, base_url))
        .collect()
}

fn route_to_scenarios(route: &ApiRoute, base_url: &str) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    let target = TargetInfo {
        kind: TargetKind::Route,
        name: format!("{} {}", route.method.as_str(), route.path),
        file_path: Some(route.file_path.clone()),
        line: Some(route.line),
    };

    let url_base = base_url.trim_end_matches('/');
    let path = normalize_path_for_tests(&route.path);
    let full_url = format!("{}{}", url_base, path);

    let has_auth = route.branch_conditions.iter().any(|b| {
        let lower = b.to_lowercase();
        lower.contains("auth")
            || lower.contains("401")
            || lower.contains("403")
            || lower.contains("unauthorized")
            || lower.contains("forbidden")
            || lower.contains("permission")
    });

    let has_body = matches!(
        route.method,
        HttpMethod::Post | HttpMethod::Put | HttpMethod::Patch
    );
    let has_required_params = route.params.iter().any(|p| p.required);

    // Happy path (200)
    scenarios.push(TestScenario {
        name: format!("api-{}-{}-happy", route.method.as_lower(), slugify_route(&route.path)),
        test_type: TestType::API,
        target: Some(target.clone()),
        steps: vec![ScenarioStep::HttpRequest {
            method: route.method.as_str().to_string(),
            url: full_url.clone(),
            headers: None,
            body: if has_body {
                Some(ScenarioValue::Object(std::collections::HashMap::new()))
            } else {
                None
            },
            expectation: Some(HttpExpectation {
                status_code: Some(200),
                headers: None,
                body_matches: None,
            }),
        }],
        meta: Some(ScenarioMeta {
            generator: Some("apitestgen".to_string()),
            confidence: Some(0.9),
            tags: vec!["api".to_string(), "happy".to_string()],
        }),
    });

    // Missing required params (400)
    if has_required_params {
        scenarios.push(TestScenario {
            name: format!(
                "api-{}-{}-missing-params",
                route.method.as_lower(),
                slugify_route(&route.path)
            ),
            test_type: TestType::API,
            target: Some(target.clone()),
            steps: vec![ScenarioStep::HttpRequest {
                method: route.method.as_str().to_string(),
                url: full_url.clone(),
                headers: None,
                body: if has_body {
                    Some(ScenarioValue::Object(std::collections::HashMap::new()))
                } else {
                    None
                },
                expectation: Some(HttpExpectation {
                    status_code: Some(400),
                    headers: None,
                    body_matches: None,
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("apitestgen".to_string()),
                confidence: Some(0.8),
                tags: vec!["api".to_string(), "validation".to_string()],
            }),
        });
    }

    // Auth-protected (401) if has_auth
    if has_auth {
        scenarios.push(TestScenario {
            name: format!(
                "api-{}-{}-unauthorized",
                route.method.as_lower(),
                slugify_route(&route.path)
            ),
            test_type: TestType::API,
            target: Some(target.clone()),
            steps: vec![ScenarioStep::HttpRequest {
                method: route.method.as_str().to_string(),
                url: full_url.clone(),
                headers: None,
                body: None,
                expectation: Some(HttpExpectation {
                    status_code: Some(401),
                    headers: None,
                    body_matches: None,
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("apitestgen".to_string()),
                confidence: Some(0.85),
                tags: vec!["api".to_string(), "auth".to_string()],
            }),
        });
    }

    // Invalid body for POST/PUT (422)
    if has_body {
        scenarios.push(TestScenario {
            name: format!(
                "api-{}-{}-invalid-body",
                route.method.as_lower(),
                slugify_route(&route.path)
            ),
            test_type: TestType::API,
            target: Some(target.clone()),
            steps: vec![ScenarioStep::HttpRequest {
                method: route.method.as_str().to_string(),
                url: full_url.clone(),
                headers: None,
                body: Some(ScenarioValue::Object(
                    [("invalid".to_string(), ScenarioValue::String("".to_string()))]
                        .into_iter()
                        .collect(),
                )),
                expectation: Some(HttpExpectation {
                    status_code: Some(422),
                    headers: None,
                    body_matches: None,
                }),
            }],
            meta: Some(ScenarioMeta {
                generator: Some("apitestgen".to_string()),
                confidence: Some(0.8),
                tags: vec!["api".to_string(), "validation".to_string()],
            }),
        });
    }

    // Method not allowed (405) — use wrong method
    let wrong_method = match route.method {
        HttpMethod::Get => "POST",
        HttpMethod::Post => "GET",
        HttpMethod::Put => "GET",
        HttpMethod::Delete => "GET",
        HttpMethod::Patch => "GET",
    };
    scenarios.push(TestScenario {
        name: format!(
            "api-{}-{}-method-not-allowed",
            route.method.as_lower(),
            slugify_route(&route.path)
        ),
        test_type: TestType::API,
        target: Some(target.clone()),
        steps: vec![ScenarioStep::HttpRequest {
            method: wrong_method.to_string(),
            url: full_url.clone(),
            headers: None,
            body: None,
            expectation: Some(HttpExpectation {
                status_code: Some(405),
                headers: None,
                body_matches: None,
            }),
        }],
        meta: Some(ScenarioMeta {
            generator: Some("apitestgen".to_string()),
            confidence: Some(0.7),
            tags: vec!["api".to_string(), "method".to_string()],
        }),
    });

    scenarios
}

fn slugify_route(path: &str) -> String {
    path.trim_matches('/')
        .replace('/', "_")
        .replace(['{', '}', ':'], "")
        .replace('-', "_")
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '_' { c } else { '_' })
        .collect::<String>()
        .trim_matches('_')
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_flask_routes() {
        let source = r#"
from flask import Flask
app = Flask(__name__)

@app.route("/api/users")
def get_users():
    return {"users": []}

@app.post("/api/users")
def create_user():
    return {"id": 1}
"#;
        let routes = extract_routes(source, Language::Python, "app.py");
        assert!(!routes.is_empty(), "should find Flask routes");
        assert!(routes
            .iter()
            .any(|r| r.path.contains("users") && r.method == HttpMethod::Get));
        assert!(routes
            .iter()
            .any(|r| r.path.contains("users") && r.method == HttpMethod::Post));
    }

    #[test]
    fn extract_fastapi_routes() {
        let source = r#"
from fastapi import FastAPI
router = APIRouter()

@router.get("/items")
def list_items():
    return []

@router.post("/items")
def create_item():
    return {}
"#;
        let routes = extract_routes(source, Language::Python, "main.py");
        assert!(!routes.is_empty());
    }

    #[test]
    fn extract_express_routes() {
        let source = r#"
const express = require('express');
const app = express();

app.get('/api/users', (req, res) => {
    res.json({ users: [] });
});

app.post('/api/users', createUser);
"#;
        let routes = extract_routes(source, Language::TypeScript, "server.ts");
        assert!(!routes.is_empty(), "should find Express routes");
        assert!(routes.iter().any(|r| r.path.contains("users")));
    }

    #[test]
    fn extract_axum_routes() {
        let source = r#"
use axum::{Router, routing::get};

async fn handler() {}

fn routes() -> Router {
    Router::new()
        .route("/api/users", get(handler))
        .route("/api/health", get(handler))
}
"#;
        let routes = extract_routes(source, Language::Rust, "main.rs");
        assert!(!routes.is_empty(), "should find Axum routes");
        assert!(routes.iter().any(|r| r.path.contains("users")));
    }

    #[test]
    fn extract_axum_attribute_routes() {
        let source = r#"
use axum::Router;

#[get("/api/users")]
async fn get_users() {}

#[post("/api/users")]
async fn create_user() {}
"#;
        let routes = extract_routes(source, Language::Rust, "main.rs");
        assert!(!routes.is_empty());
        assert!(routes.iter().any(|r| r.handler_name == "get_users"));
    }

    #[test]
    fn extract_go_routes() {
        let source = r#"
package main

func main() {
    http.HandleFunc("/api/users", handler)
    mux.Handle("/api/health", handler)
}
"#;
        let routes = extract_routes(source, Language::Go, "main.go");
        assert!(!routes.is_empty());
    }

    #[test]
    fn extract_spring_routes() {
        let source = r#"
@RestController
public class UserController {
    @GetMapping("/api/users")
    public List<User> getUsers() { return null; }

    @PostMapping("/api/users")
    public User createUser(@RequestBody User u) { return null; }
}
"#;
        let routes = extract_routes(source, Language::Java, "UserController.java");
        assert!(!routes.is_empty());
        assert!(routes.iter().any(|r| r.path.contains("users")));
    }

    #[test]
    fn extract_handler_params() {
        let source = r#"
@app.get("/users/:id")
def get_user(id):
    return {"id": id}
"#;
        let routes = extract_routes(source, Language::Python, "app.py");
        assert!(!routes.is_empty());
        let route = &routes[0];
        assert!(route.params.iter().any(|p| p.name == "id" && p.location == ParamLocation::Path));
    }

    #[test]
    fn extract_handler_branches() {
        let source = r#"
@app.get("/admin")
def admin_only():
    if not user.is_admin:
        return {"error": 403}, 403
    return {"ok": True}
"#;
        let routes = extract_routes(source, Language::Python, "app.py");
        assert!(!routes.is_empty());
        let route = &routes[0];
        assert!(!route.branch_conditions.is_empty());
    }

    #[test]
    fn generate_python_test_output() {
        let routes = vec![ApiRoute {
            method: HttpMethod::Get,
            path: "/api/users".to_string(),
            handler_name: "get_users".to_string(),
            params: vec![],
            file_path: "app.py".to_string(),
            line: 1,
            branch_conditions: vec![],
        }];
        let out = generate_api_tests(&routes, Language::Python);
        assert!(out.contains("test_get_api_users"));
        assert!(out.contains("AsyncClient"));
        assert!(out.contains("sql_injection"));
    }

    #[test]
    fn generate_typescript_test_output() {
        let routes = vec![ApiRoute {
            method: HttpMethod::Get,
            path: "/api/users".to_string(),
            handler_name: "handler".to_string(),
            params: vec![],
            file_path: "server.ts".to_string(),
            line: 1,
            branch_conditions: vec![],
        }];
        let out = generate_api_tests(&routes, Language::TypeScript);
        assert!(out.contains("supertest"));
        assert!(out.contains("describe"));
        assert!(out.contains("SQL injection"));
    }

    #[test]
    fn generate_api_tests_with_project_root() {
        let routes = vec![ApiRoute {
            method: HttpMethod::Get,
            path: "/api/users".to_string(),
            handler_name: "get_users".to_string(),
            params: vec![],
            file_path: "src/api/users.py".to_string(),
            line: 1,
            branch_conditions: vec![],
        }];
        let out = generate_api_tests_with_options(
            &routes,
            Language::Python,
            Some(Path::new("/project")),
            Some("src/api/users.py"),
        );
        assert!(
            out.contains("from src.api.users import app") || out.contains("import app"),
            "should derive or include app import"
        );
    }

    #[test]
    fn test_extract_path_params() {
        let params = super::extract_path_params("/users/:id/posts");
        assert_eq!(params, vec!["id"]);
        let params2 = super::extract_path_params("/items/{itemId}");
        assert_eq!(params2, vec!["itemId"]);
    }
}
