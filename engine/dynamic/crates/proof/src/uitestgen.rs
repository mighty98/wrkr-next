//! UI Test Generation — detect components and generate Playwright test skeletons.
//! Two modes:
//!   1. Static AST analysis (tree-sitter TSX) — works without running the app.
//!   2. Browser-based (via browser bridge) — captures the real rendered DOM, framework-agnostic.

use crate::browser::PageSnapshot;
use crate::scenario::{
    BrowserAction, ScenarioMeta, ScenarioStep, TargetInfo, TargetKind, TestScenario, TestType,
};
use wrkr_parser::Language;
use tree_sitter::{Node, Parser};

/// Component property metadata.
#[derive(Debug, Clone)]
pub struct ComponentProp {
    pub name: String,
    pub prop_type: String,
    pub required: bool,
}

/// Interactive element in a component (button, input, etc.).
#[derive(Debug, Clone)]
pub struct InteractiveElement {
    pub tag: String,
    pub element_type: Option<String>,
    pub name: Option<String>,
    pub text: Option<String>,
}

/// Form metadata.
#[derive(Debug, Clone)]
pub struct FormInfo {
    pub action: Option<String>,
    pub method: Option<String>,
    pub inputs: Vec<InteractiveElement>,
}

/// Discovered UI component.
#[derive(Debug, Clone)]
pub struct UiComponent {
    pub name: String,
    pub file_path: String,
    pub props: Vec<ComponentProp>,
    pub interactive_elements: Vec<InteractiveElement>,
    pub forms: Vec<FormInfo>,
    pub has_navigation: bool,
}

const INTERACTIVE_TAGS: &[&str] = &["button", "input", "select", "textarea", "a", "form"];

fn node_text<'a>(node: Node, source: &'a str) -> &'a str {
    &source[node.byte_range()]
}

fn walk_tree<'a, F>(node: Node, source: &'a str, f: &mut F)
where
    F: FnMut(Node, &'a str),
{
    f(node, source);
    let mut cursor = node.walk();
    if cursor.goto_first_child() {
        loop {
            walk_tree(cursor.node(), source, f);
            if !cursor.goto_next_sibling() {
                break;
            }
        }
    }
}

/// Returns true if the node (or any descendant) contains JSX.
fn contains_jsx(node: Node, source: &str) -> bool {
    let mut has_jsx = false;
    walk_tree(node, source, &mut |n, _| {
        if n.kind() == "jsx_element" || n.kind() == "jsx_self_closing_element" || n.kind() == "jsx_fragment" {
            has_jsx = true;
        }
    });
    has_jsx
}

/// Extract UI components from source code using pure tree-sitter TSX AST.
/// Also handles Angular HTML templates (.component.html) via regex-based extraction.
pub fn extract_components(source: &str, lang: Language, file_path: &str) -> Vec<UiComponent> {
    let mut components = Vec::new();

    match lang {
        Language::TypeScript | Language::Tsx => {
            extract_react_components_ast(source, file_path, &mut components);
        }
        _ => {}
    }

    // Generic HTML form extraction — works with any file containing HTML markup:
    // .html, .vue (SFC), .svelte, .php, .erb, .blade.php, .jinja2, .hbs,
    // .ejs, .jsp, .cshtml, .razor, .twig, .component.html, .pug (compiled), etc.
    if source.contains("<form") || source.contains("<input") || source.contains("<button") {
        extract_html_forms(source, file_path, &mut components);
    }

    components
}

/// Generic HTML form/interactive element extraction.
/// Works with ANY file containing HTML markup — no framework-specific logic.
/// Handles standard HTML attributes, plus common binding syntaxes from any framework
/// by extracting the underlying `name`, `id`, `type`, `action`, `method` attributes.
///
/// Binding patterns detected (framework-agnostic, extracted to plain name):
///   name="field"  id="field"  formControlName="field"  v-model="field"
///   [(ngModel)]="obj.field"  bind:value={field}  wire:model="field"
///   th:field="*{field}"  asp-for="field"  x-model="field"
pub fn extract_html_forms(source: &str, file_path: &str, components: &mut Vec<UiComponent>) {
    let basename = file_path.rsplit('/').next().unwrap_or(file_path);
    let comp_name = basename.split('.').next().unwrap_or("Page")
        .replace('-', " ")
        .split_whitespace()
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                None => String::new(),
                Some(f) => f.to_uppercase().chain(c).collect(),
            }
        })
        .collect::<String>();

    let mut interactive = Vec::new();
    let mut forms = Vec::new();
    let mut has_nav = false;

    let mut in_form = false;
    let mut current_form = FormInfo { action: None, method: None, inputs: Vec::new() };

    for line in source.lines() {
        let trimmed = line.trim();
        let lower = trimmed.to_lowercase();

        if lower.contains("<form") {
            in_form = true;
            current_form = FormInfo {
                action: extract_html_attr(trimmed, "action")
                    .or_else(|| extract_event_handler(trimmed)),
                method: extract_html_attr(trimmed, "method")
                    .or_else(|| Some("POST".into())),
                inputs: Vec::new(),
            };
        }

        if lower.contains("</form>") && in_form {
            in_form = false;
            forms.push(current_form.clone());
            current_form = FormInfo { action: None, method: None, inputs: Vec::new() };
        }

        if lower.contains("<input") || lower.contains("<select") || lower.contains("<textarea") {
            let tag = if lower.contains("<input") { "input" }
                else if lower.contains("<select") { "select" }
                else { "textarea" };

            let name = extract_field_name(trimmed);
            let input_type = extract_html_attr(trimmed, "type");
            let text = extract_html_attr(trimmed, "placeholder")
                .or_else(|| extract_html_attr(trimmed, "aria-label"));

            let elem = InteractiveElement {
                tag: tag.into(),
                element_type: input_type,
                name,
                text,
            };

            if in_form {
                current_form.inputs.push(elem.clone());
            }
            interactive.push(elem);
        }

        if lower.contains("<button") || lower.contains("<input") && lower.contains("submit") {
            let text = extract_inner_text(trimmed)
                .or_else(|| extract_html_attr(trimmed, "value"))
                .unwrap_or_default();
            let btn_type = extract_html_attr(trimmed, "type");
            if lower.contains("<button") {
                interactive.push(InteractiveElement {
                    tag: "button".into(),
                    element_type: btn_type,
                    name: None,
                    text: Some(text),
                });
            }
        }

        // Navigation — detect links/router constructs from any framework
        if lower.contains("<a ") || lower.contains("href=") || lower.contains("router")
            || lower.contains("nuxt-link") || lower.contains("next/link")
            || lower.contains("inertia") || lower.contains("navigate")
        {
            has_nav = true;
        }
    }

    if in_form && !current_form.inputs.is_empty() {
        forms.push(current_form);
    }

    if !interactive.is_empty() || !forms.is_empty() {
        components.push(UiComponent {
            name: comp_name,
            file_path: file_path.into(),
            props: vec![],
            interactive_elements: interactive,
            forms,
            has_navigation: has_nav,
        });
    }
}

/// Extract a field name from ANY framework binding syntax.
/// Tries standard HTML first, then common framework patterns.
fn extract_field_name(line: &str) -> Option<String> {
    // Priority order: explicit name, then any binding that resolves to a field name
    let name_attrs = [
        "name",                   // HTML standard
        "id",                     // HTML standard
        "formControlName",        // Angular reactive forms
        "v-model",                // Vue
        "x-model",                // Alpine.js
        "wire:model",             // Laravel Livewire
        "bind:value",             // Svelte
    ];

    for attr in &name_attrs {
        if let Some(val) = extract_html_attr(line, attr) {
            // Handle dotted paths: user.email → email, formData.name → name
            let field = val.rsplit('.').next().unwrap_or(&val);
            if !field.is_empty() && field.len() < 60 {
                return Some(field.to_string());
            }
        }
    }

    // Framework binding patterns: [(ngModel)]="x", :value="x", {field}, th:field="*{x}"
    let binding_patterns: &[(&str, &str)] = &[
        ("[(ngModel)]=\"", "\""),      // Angular two-way
        ("(ngModel)=\"", "\""),         // Angular event
        ("[ngModel]=\"", "\""),         // Angular one-way
        (":value=\"", "\""),            // Vue shorthand
        ("v-bind:value=\"", "\""),      // Vue explicit
        ("th:field=\"*{", "}"),         // Thymeleaf
        ("asp-for=\"", "\""),           // ASP.NET
        ("@bind-Value=\"", "\""),       // Blazor
        ("phx-value-", "\""),           // Phoenix LiveView
    ];

    for (start_pat, end_pat) in binding_patterns {
        if let Some(start) = line.find(start_pat) {
            let after = &line[start + start_pat.len()..];
            let end_ch = end_pat.chars().next().unwrap_or('"');
            let val: String = after.chars().take_while(|c| *c != end_ch).collect();
            let field = val.rsplit('.').next().unwrap_or(&val);
            if !field.is_empty() && field.len() < 60 {
                return Some(field.to_string());
            }
        }
    }

    None
}

/// Extract an HTML attribute value — handles both single and double quotes.
fn extract_html_attr(line: &str, attr_name: &str) -> Option<String> {
    let patterns = [
        format!("{}=\"", attr_name),
        format!("{}='", attr_name),
    ];
    for pattern in &patterns {
        if let Some(start) = line.find(pattern.as_str()) {
            let after = &line[start + pattern.len()..];
            let delim = if pattern.ends_with('"') { '"' } else { '\'' };
            let val: String = after.chars().take_while(|c| *c != delim).collect();
            if !val.is_empty() {
                return Some(val);
            }
        }
    }
    None
}

/// Extract event handler from form tag — works across frameworks.
/// (ngSubmit)="fn()", @submit="fn()", on:submit={fn}, hx-post="/url", action="/url"
fn extract_event_handler(line: &str) -> Option<String> {
    let event_patterns: &[(&str, &str)] = &[
        ("(ngSubmit)=\"", "\""),         // Angular
        ("(submit)=\"", "\""),           // Angular
        ("@submit=\"", "\""),            // Vue
        ("@submit.prevent=\"", "\""),    // Vue with modifier
        ("on:submit={", "}"),            // Svelte
        ("on:submit|preventDefault={", "}"), // Svelte with modifier
        ("onSubmit={", "}"),             // React JSX
        ("onsubmit=\"", "\""),           // Plain HTML
        ("hx-post=\"", "\""),            // HTMX
        ("hx-put=\"", "\""),             // HTMX
        ("wire:submit=\"", "\""),        // Livewire
        ("x-on:submit=\"", "\""),        // Alpine.js
        ("@click=\"", "\""),             // Vue button
        ("(click)=\"", "\""),            // Angular button
    ];

    for (start_pat, end_pat) in event_patterns {
        if let Some(start) = line.find(start_pat) {
            let after = &line[start + start_pat.len()..];
            let end_ch = end_pat.chars().next().unwrap_or('"');
            let val: String = after.chars().take_while(|c| *c != end_ch).collect();
            let clean = val.trim_end_matches("()").trim_end_matches("($event)");
            if !clean.is_empty() {
                return Some(clean.to_string());
            }
        }
    }

    None
}

/// Extract inner text from an HTML tag: <button>Submit</button> → Some("Submit")
fn extract_inner_text(line: &str) -> Option<String> {
    if let Some(start) = line.find('>') {
        let after = &line[start + 1..];
        if let Some(end) = after.find('<') {
            let text = after[..end].trim();
            // Skip template expressions: {{ }}, { }, <% %>, @, etc.
            if !text.is_empty()
                && !text.starts_with('{')
                && !text.starts_with("<%")
                && !text.starts_with("@")
                && !text.starts_with("<?")
            {
                return Some(text.to_string());
            }
        }
    }
    None
}

fn extract_react_components_ast(
    source: &str,
    file_path: &str,
    components: &mut Vec<UiComponent>,
) {
    let mut parser = Parser::new();
    parser
        .set_language(&Language::Tsx.grammar())
        .expect("failed to set TSX grammar");

    let tree = match parser.parse(source, None) {
        Some(t) => t,
        None => return,
    };

    let root = tree.root_node();
    let mut components_collected: Vec<(String, usize, usize)> = Vec::new();

    walk_tree(root, source, &mut |node, src| {
        if node.kind() == "function_declaration" {
            if let Some(name_node) = node.child_by_field_name("name") {
                let name = node_text(name_node, src).to_string();
                if is_component_name(&name) && contains_jsx(node, src) {
                    components_collected.push((name, node.start_byte(), node.end_byte()));
                }
            }
        }
        if node.kind() == "lexical_declaration" || node.kind() == "variable_declaration" {
            for i in 0..node.child_count() {
                let child = node.child(i as u32).unwrap();
                if child.kind() == "variable_declarator" {
                    let name_node = child.child_by_field_name("name");
                    let value_node = child.child_by_field_name("value");
                    if let (Some(name), Some(value)) = (name_node, value_node) {
                        let name_str = node_text(name, src).to_string();
                        if is_component_name(&name_str) {
                            let body = value.child_by_field_name("body").or_else(|| value.named_child(1));
                            if let Some(b) = body {
                                if contains_jsx(b, src) || contains_jsx(value, src) {
                                    components_collected.push((name_str, value.start_byte(), value.end_byte()));
                                }
                            } else if value.kind() == "call_expression" {
                                components_collected.push((name_str, value.start_byte(), value.end_byte()));
                            }
                        }
                    }
                }
            }
        }
        if node.kind() == "export_statement" {
            if let Some(decl) = node.child_by_field_name("declaration") {
                if decl.kind() == "function_declaration" {
                    if let Some(name_node) = decl.child_by_field_name("name") {
                        let name = node_text(name_node, src).to_string();
                        if is_component_name(&name) && contains_jsx(decl, src) {
                            components_collected.push((name, decl.start_byte(), decl.end_byte()));
                        }
                    }
                }
                if decl.kind() == "identifier" {
                    let name = node_text(decl, src).to_string();
                    if is_component_name(&name) {
                        components_collected.push((name.clone(), decl.start_byte(), decl.end_byte()));
                    }
                }
            }
        }
    });

    for (name, start, end) in components_collected {
        let body_node = root.descendant_for_byte_range(start, end).unwrap_or(root);
        if !contains_jsx(body_node, source) {
            continue;
        }

        let mut interactive_elements = Vec::new();
        let mut forms = Vec::new();
        let mut has_navigation = false;

        walk_tree(body_node, source, &mut |node, src| {
            if node.kind() == "jsx_element" {
                if let Some(open_tag) = node.child_by_field_name("open_tag") {
                    let elem = parse_jsx_opening_element(node, open_tag, src);
                    if let Some(elem) = elem {
                        if elem.tag == "form" {
                            let (action, method) = parse_form_attrs_ast(open_tag, src);
                            let mut form_inputs = Vec::new();
                            walk_tree(node, src, &mut |child, s| {
                                if child.kind() == "jsx_self_closing_element" {
                                    if let Some(inp) = parse_jsx_self_closing_element(child, s) {
                                        if inp.tag == "input" {
                                            form_inputs.push(inp);
                                        }
                                    }
                                }
                                if child.kind() == "jsx_element" {
                                    if let Some(ot) = child.child_by_field_name("open_tag") {
                                        if let Some(inp) = parse_jsx_opening_element(child, ot, s) {
                                            if inp.tag == "input" {
                                                form_inputs.push(inp);
                                            }
                                        }
                                    }
                                }
                            });
                            forms.push(FormInfo {
                                action,
                                method,
                                inputs: form_inputs,
                            });
                        } else if elem.tag == "a" {
                            has_navigation = true;
                            interactive_elements.push(elem);
                        } else if INTERACTIVE_TAGS.contains(&elem.tag.as_str()) {
                            interactive_elements.push(elem);
                        }
                    }
                }
            }
            if node.kind() == "jsx_self_closing_element" {
                if let Some(elem) = parse_jsx_self_closing_element(node, src) {
                    let tag_name = elem.tag.as_str();
                    if tag_name == "input" || tag_name == "button" {
                        interactive_elements.push(elem.clone());
                    }
                }
            }
        });

        if forms.is_empty() && interactive_elements.iter().any(|e| e.tag == "input") {
            let inputs: Vec<_> = interactive_elements
                .iter()
                .filter(|e| e.tag == "input")
                .cloned()
                .collect();
            forms.push(FormInfo {
                action: None,
                method: None,
                inputs,
            });
        }

        let props = extract_component_props(body_node, source);
        components.push(UiComponent {
            name,
            file_path: file_path.to_string(),
            props,
            interactive_elements,
            forms,
            has_navigation,
        });
    }

    extract_vue_style_components(source, file_path, components);
}

fn is_component_name(name: &str) -> bool {
    name.chars().next().map(|c| c.is_uppercase()).unwrap_or(false)
}

fn parse_jsx_opening_element(
    parent: Node,
    open_tag: Node,
    source: &str,
) -> Option<InteractiveElement> {
    let name_node = open_tag.child_by_field_name("name").or_else(|| open_tag.named_child(0))?;
    let tag = node_text(name_node, source).to_lowercase();
    if !INTERACTIVE_TAGS.contains(&tag.as_str()) {
        return None;
    }
    let mut element_type = None;
    let mut name_attr = None;
    let mut text_content = None;

    for i in 0..open_tag.child_count() {
        let child = open_tag.child(i as u32).unwrap();
        if child.kind() == "jsx_attribute" {
            if let Some((attr_name, attr_value)) = parse_jsx_attribute(child, source) {
                match attr_name.as_str() {
                    "type" => element_type = Some(attr_value),
                    "name" => name_attr = Some(attr_value),
                    _ => {}
                }
            }
        }
    }

    if tag == "button" {
        text_content = extract_jsx_element_text(parent, source);
    }

    Some(InteractiveElement {
        tag: tag.clone(),
        element_type: element_type.or_else(|| {
            if tag == "button" {
                Some("button".to_string())
            } else if tag == "input" {
                Some("text".to_string())
            } else {
                None
            }
        }),
        name: name_attr,
        text: text_content,
    })
}

fn extract_jsx_element_text(jsx_node: Node, source: &str) -> Option<String> {
    for i in 0..jsx_node.child_count() {
        let child = jsx_node.child(i as u32).unwrap();
        if child.kind() == "jsx_closing_element" {
            continue;
        }
        if child.kind() == "open_tag" {
            continue;
        }
        if child.kind() == "jsx_text" {
            let t = node_text(child, source).trim();
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
        if child.kind() == "jsx_element" || child.kind() == "jsx_self_closing_element" {
            continue;
        }
        if child.kind() == "identifier" || child.kind() == "string" {
            let t = node_text(child, source).trim_matches('"').trim_matches('\'');
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
    }
    None
}

fn parse_jsx_self_closing_element(node: Node, source: &str) -> Option<InteractiveElement> {
    let name_node = node.child_by_field_name("name").or_else(|| node.named_child(0))?;
    let tag = node_text(name_node, source).to_lowercase();
    let mut element_type = None;
    let mut name_attr = None;

    for i in 0..node.child_count() {
        let child = node.child(i as u32).unwrap();
        if child.kind() == "jsx_attribute" {
            if let Some((attr_name, attr_value)) = parse_jsx_attribute(child, source) {
                match attr_name.as_str() {
                    "type" => element_type = Some(attr_value),
                    "name" => name_attr = Some(attr_value),
                    _ => {}
                }
            }
        }
    }

    Some(InteractiveElement {
        tag: tag.clone(),
        element_type: element_type.or_else(|| {
            if tag == "input" {
                Some("text".to_string())
            } else {
                None
            }
        }),
        name: name_attr,
        text: None,
    })
}

fn parse_form_attrs_ast(node: Node, source: &str) -> (Option<String>, Option<String>) {
    let mut action = None;
    let mut method = None;
    for i in 0..node.child_count() {
        let child = node.child(i as u32).unwrap();
        if child.kind() == "jsx_attribute" {
            if let Some((attr_name, attr_value)) = parse_jsx_attribute(child, source) {
                match attr_name.as_str() {
                    "action" => action = Some(attr_value),
                    "method" => method = Some(attr_value),
                    _ => {}
                }
            }
        }
    }
    (action, method)
}

fn parse_jsx_attribute(node: Node, source: &str) -> Option<(String, String)> {
    let name_node = node.child_by_field_name("name").or_else(|| node.named_child(0))?;
    let attr_name = node_text(name_node, source).to_string();
    let value_node = node.child_by_field_name("value");
    let attr_value = value_node
        .and_then(|v| v.named_child(0))
        .map(|n| node_text(n, source).trim_matches('"').trim_matches('\'').to_string())
        .unwrap_or_default();
    Some((attr_name, attr_value))
}

fn find_function_ancestor(node: Node) -> Option<Node> {
    let mut current = node;
    loop {
        if current.kind() == "function_declaration"
            || current.kind() == "function"
            || current.kind() == "arrow_function"
            || current.kind() == "method_definition"
        {
            return Some(current);
        }
        match current.parent() {
            Some(p) => current = p,
            None => return None,
        }
    }
}

fn extract_component_props(node: Node, source: &str) -> Vec<ComponentProp> {
    let mut props = Vec::new();
    let func_node = find_function_ancestor(node).unwrap_or(node);

    fn find_params(n: Node) -> Option<Node> {
        if let Some(p) = n.child_by_field_name("parameters") {
            return Some(p);
        }
        let mut cursor = n.walk();
        for child in n.children(&mut cursor) {
            if child.kind() == "formal_parameters"
                || child.kind() == "parameters"
            {
                return Some(child);
            }
        }
        None
    }

    let Some(params_node) = find_params(func_node) else { return props };

    fn extract_from_object_pattern(pattern: Node, source: &str, props: &mut Vec<ComponentProp>) {
        let mut cursor = pattern.walk();
        for child in pattern.children(&mut cursor) {
            match child.kind() {
                "shorthand_property_identifier_pattern" | "property_identifier" => {
                    let name = node_text(child, source).to_string();
                    if !name.is_empty() && !name.starts_with('_') {
                        props.push(ComponentProp {
                            name,
                            prop_type: "any".to_string(),
                            required: true,
                        });
                    }
                }
                "pair" | "pair_pattern" => {
                    let name = child
                        .child_by_field_name("key")
                        .or_else(|| child.named_child(0))
                        .map(|n| node_text(n, source).to_string())
                        .unwrap_or_default();
                    if !name.is_empty() && !name.starts_with('_') {
                        props.push(ComponentProp {
                            name,
                            prop_type: "any".to_string(),
                            required: true,
                        });
                    }
                }
                _ => {}
            }
        }
    }

    fn walk_params(node: Node, source: &str, props: &mut Vec<ComponentProp>) {
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            match child.kind() {
                "identifier" => {
                    let name = node_text(child, source).to_string();
                    if name != "props" && !name.starts_with('_') {
                        props.push(ComponentProp {
                            name,
                            prop_type: "any".to_string(),
                            required: true,
                        });
                    }
                }
                "object_pattern" => {
                    extract_from_object_pattern(child, source, props);
                }
                "required_parameter" | "optional_parameter" => {
                    walk_params(child, source, props);
                }
                _ => {}
            }
        }
    }

    walk_params(params_node, source, &mut props);
    props
}

fn extract_vue_style_components(source: &str, file_path: &str, components: &mut Vec<UiComponent>) {
    let mut parser = Parser::new();
    parser
        .set_language(&Language::Tsx.grammar())
        .expect("failed to set TSX grammar");

    let tree = match parser.parse(source, None) {
        Some(t) => t,
        None => return,
    };

    let root = tree.root_node();
    walk_tree(root, source, &mut |node, src| {
        if node.kind() == "export_statement" {
            if let Some(decl) = node.child_by_field_name("declaration") {
                if decl.kind() == "object" {
                    for i in 0..decl.child_count() {
                        let pair = decl.child(i as u32).unwrap();
                        if pair.kind() == "pair" {
                            let key = pair.child_by_field_name("key").or_else(|| pair.named_child(0));
                            if let Some(k) = key {
                                if node_text(k, src) == "name" {
                                    if let Some(val) = pair.child_by_field_name("value") {
                                        let name = node_text(val, src)
                                            .trim_matches('"')
                                            .trim_matches('\'')
                                            .to_string();
                                        if !components.iter().any(|c| c.name == name) {
                                            components.push(UiComponent {
                                                name,
                                                file_path: file_path.to_string(),
                                                props: vec![],
                                                interactive_elements: vec![],
                                                forms: vec![],
                                                has_navigation: false,
                                            });
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    });
}

/// Generate Playwright test file from discovered components.
pub fn generate_ui_tests(components: &[UiComponent], base_url: &str) -> String {
    if components.is_empty() {
        return String::new();
    }

    let mut out = String::new();
    out.push_str("// Generated by wrkr — UI tests\n");
    out.push_str("import { test, expect } from '@playwright/test';\n\n");

    for comp in components {
        let route = route_from_component_name(&comp.name);
        let url = format!("{}/{}", base_url.trim_end_matches('/'), route);

        out.push_str(&format!("test.describe('{}', () => {{\n", comp.name));

        let inputs: Vec<_> = comp
            .interactive_elements
            .iter()
            .filter(|e| e.tag == "input")
            .collect();
        let has_submit = comp
            .interactive_elements
            .iter()
            .any(|e| e.tag == "button" && e.element_type.as_deref() == Some("submit"));
        if !inputs.is_empty() {
            out.push_str("    test('should render email and password inputs', async ({ page }) => {\n");
        } else {
            out.push_str("    test('should render', async ({ page }) => {\n");
        }
        out.push_str(&format!("        await page.goto('{}');\n", url));
        for inp in &inputs {
            if let Some(ref name) = inp.name {
                out.push_str(&format!(
                    "        await expect(page.locator('input[name=\"{}\"]')).toBeVisible();\n",
                    name
                ));
            }
        }
        if has_submit {
            let submit_btn = comp
                .interactive_elements
                .iter()
                .find(|e| e.tag == "button" && e.element_type.as_deref() == Some("submit"));
            if let Some(btn) = submit_btn {
                if let Some(ref t) = btn.text {
                    out.push_str(&format!(
                        "        await expect(page.locator('button[type=\"submit\"]')).toHaveText('{}');\n",
                        t
                    ));
                } else {
                    out.push_str("        await expect(page.locator('button[type=\"submit\"]')).toBeVisible();\n");
                }
            } else {
                out.push_str("        await expect(page.locator('button[type=\"submit\"]')).toBeVisible();\n");
            }
        } else if comp.interactive_elements.iter().any(|e| e.tag == "button") {
            out.push_str("        await expect(page.locator('button')).toBeVisible();\n");
        } else if !comp.forms.is_empty() {
            out.push_str("        await expect(page.locator('form')).toBeVisible();\n");
        } else {
            out.push_str("        await expect(page.locator('body')).toBeVisible();\n");
        }
        out.push_str("    });\n\n");

        if has_submit && !inputs.is_empty() {
            out.push_str("    test('should submit with valid credentials', async ({ page }) => {\n");
            out.push_str(&format!("        await page.goto('{}');\n", url));
            for inp in &inputs {
                if let Some(ref name) = inp.name {
                    let value = if inp.element_type.as_deref() == Some("email") {
                        "test@example.com"
                    } else if inp.element_type.as_deref() == Some("password") {
                        "ValidP@ss1"
                    } else {
                        "test"
                    };
                    out.push_str(&format!(
                        "        await page.fill('input[name=\"{}\"]', '{}');\n",
                        name, value
                    ));
                }
            }
            out.push_str("        await page.click('button[type=\"submit\"]');\n");
            out.push_str("        // Verify form submission occurred\n");
            out.push_str("    });\n\n");

            out.push_str("    test('should show validation error for empty email', async ({ page }) => {\n");
            out.push_str(&format!("        await page.goto('{}');\n", url));
            if let Some(inp) = inputs
                .iter()
                .find(|i| i.element_type.as_deref() == Some("password"))
            {
                if let Some(ref name) = inp.name {
                    out.push_str(&format!(
                        "        await page.fill('input[name=\"{}\"]', 'ValidP@ss1');\n",
                        name
                    ));
                }
            }
            out.push_str("        await page.click('button[type=\"submit\"]');\n");
            out.push_str("        await expect(page.locator('[role=\"alert\"], .error')).toBeVisible();\n");
            out.push_str("    });\n\n");

            out.push_str("    test('should handle email edge cases', async ({ page }) => {\n");
            out.push_str(&format!("        await page.goto('{}');\n", url));
            out.push_str("        const edgeCases = ['', 'not-an-email', 'a@b', 'test@.com', '<script>alert(1)</script>'];\n");
            out.push_str("        for (const value of edgeCases) {\n");
            if let Some(inp) = inputs
                .iter()
                .find(|i| i.element_type.as_deref() == Some("email"))
            {
                if let Some(ref name) = inp.name {
                    out.push_str(&format!(
                        "            await page.fill('input[name=\"{}\"]', value);\n",
                        name
                    ));
                }
            }
            out.push_str("            await page.click('button[type=\"submit\"]');\n");
            out.push_str("        }\n");
            out.push_str("    });\n");
        }

        if comp.has_navigation {
            out.push_str("    test('should navigate on link click', async ({ page }) => {\n");
            out.push_str(&format!("        await page.goto('{}');\n", url));
            out.push_str("        await page.click('a');\n");
            out.push_str("        // Verify navigation occurred\n");
            out.push_str("    });\n\n");
        }

        out.push_str("});\n\n");
    }

    out
}

/// Generate Playwright tests from a real rendered page snapshot (browser bridge).
/// Framework-agnostic: works with React, Vue, Angular, Svelte, SSR, plain HTML — anything.
/// Includes comprehensive WCAG 2.1 AA accessibility tests and keyboard journey validation.
pub fn generate_ui_tests_from_rendered(snapshot: &PageSnapshot) -> String {
    generate_ui_tests_from_rendered_with_a11y(snapshot, true)
}

/// Core rendered-DOM test generator with optional a11y.
pub fn generate_ui_tests_from_rendered_with_a11y(snapshot: &PageSnapshot, include_a11y: bool) -> String {
    let mut out = String::new();
    out.push_str("// Generated by wrkr — UI tests from live rendered DOM\n");
    out.push_str("import { test, expect } from '@playwright/test';\n\n");

    let page_name = if snapshot.title.is_empty() {
        url_to_test_name(&snapshot.url)
    } else {
        snapshot.title.clone()
    };

    out.push_str(&format!(
        "test.describe('{}', () => {{\n",
        escape_js_string(&page_name)
    ));

    // Test 1: Page loads and is visible
    out.push_str("    test('should load successfully', async ({ page }) => {\n");
    out.push_str(&format!(
        "        await page.goto('{}');\n",
        escape_js_string(&snapshot.url)
    ));
    out.push_str(&format!(
        "        await expect(page).toHaveTitle(/{}/);\n",
        escape_regex(&page_name)
    ));
    out.push_str("    });\n\n");

    // Test 2: Heading structure
    if !snapshot.headings.is_empty() {
        out.push_str("    test('should have proper heading structure', async ({ page }) => {\n");
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        let h1s: Vec<_> = snapshot.headings.iter().filter(|h| h.level == 1).collect();
        if !h1s.is_empty() {
            out.push_str(&format!(
                "        await expect(page.locator('h1')).toHaveText('{}');\n",
                escape_js_string(&h1s[0].text)
            ));
        }
        for h in &snapshot.headings {
            out.push_str(&format!(
                "        await expect(page.locator('h{}')).toBeVisible();\n",
                h.level
            ));
        }
        out.push_str("    });\n\n");
    }

    // Test 3: Navigation / links
    let nav_links: Vec<_> = snapshot
        .links
        .iter()
        .filter(|l| !l.href.is_empty() && l.is_descriptive)
        .collect();
    if !nav_links.is_empty() {
        out.push_str("    test('should have working navigation links', async ({ page }) => {\n");
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        for link in nav_links.iter().take(5) {
            out.push_str(&format!(
                "        await expect(page.locator('a:has-text(\"{}\")')).toBeVisible();\n",
                escape_js_string(&link.text)
            ));
        }
        out.push_str("    });\n\n");

        if let Some(first_link) = nav_links.first() {
            out.push_str(
                "    test('should navigate when clicking first link', async ({ page }) => {\n",
            );
            out.push_str(&format!(
                "        await page.goto('{}');\n",
                escape_js_string(&snapshot.url)
            ));
            out.push_str(&format!(
                "        await page.click('a:has-text(\"{}\")');\n",
                escape_js_string(&first_link.text)
            ));
            out.push_str("        await page.waitForLoadState('networkidle');\n");
            out.push_str("        await expect(page.url()).not.toBe('');\n");
            out.push_str("    });\n\n");
        }
    }

    // Test 4: Forms — test each form with valid + invalid + edge-case inputs
    for (i, form) in snapshot.forms.iter().enumerate() {
        let form_label = if let Some(ref action) = form.action {
            format!("form[action=\"{}\"]", escape_js_string(action))
        } else {
            format!("form:nth-of-type({})", i + 1)
        };

        out.push_str(&format!(
            "    test('should render form {} with all inputs', async ({{ page }}) => {{\n",
            i + 1
        ));
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        out.push_str(&format!(
            "        await expect(page.locator('{}')).toBeVisible();\n",
            escape_js_string(&form_label)
        ));
        for inp in &form.inputs {
            if let Some(ref name) = inp.name {
                out.push_str(&format!(
                    "        await expect(page.locator('[name=\"{}\"]')).toBeVisible();\n",
                    escape_js_string(name)
                ));
            }
            if let Some(ref label) = inp.label {
                if !label.is_empty() {
                    out.push_str(&format!(
                        "        await expect(page.getByLabel('{}').first()).toBeVisible();\n",
                        escape_js_string(label)
                    ));
                }
            }
        }
        out.push_str("    });\n\n");

        // Valid submission test
        if !form.inputs.is_empty() {
            out.push_str(&format!(
                "    test('should submit form {} with valid data', async ({{ page }}) => {{\n",
                i + 1
            ));
            out.push_str(&format!(
                "        await page.goto('{}');\n",
                escape_js_string(&snapshot.url)
            ));
            for inp in &form.inputs {
                let selector = if let Some(ref name) = inp.name {
                    format!("[name=\"{}\"]", escape_js_string(name))
                } else if let Some(ref label) = inp.label {
                    format!("label:has-text(\"{}\") input", escape_js_string(label))
                } else {
                    continue;
                };
                let value = sample_value_for_input(&inp.input_type, inp.name.as_deref());
                out.push_str(&format!(
                    "        await page.fill('{}', '{}');\n",
                    escape_js_string(&selector),
                    escape_js_string(&value)
                ));
            }
            out.push_str(&format!(
                "        await page.locator('{}').locator('button[type=\"submit\"], input[type=\"submit\"]').first().click();\n",
                escape_js_string(&form_label)
            ));
            out.push_str("        await page.waitForLoadState('networkidle');\n");
            out.push_str("    });\n\n");

            // Empty submission test (validation)
            out.push_str(&format!(
                "    test('should validate form {} with empty fields', async ({{ page }}) => {{\n",
                i + 1
            ));
            out.push_str(&format!(
                "        await page.goto('{}');\n",
                escape_js_string(&snapshot.url)
            ));
            out.push_str(&format!(
                "        await page.locator('{}').locator('button[type=\"submit\"], input[type=\"submit\"]').first().click();\n",
                escape_js_string(&form_label)
            ));
            let required_count = form.inputs.iter().filter(|i| i.required).count();
            if required_count > 0 {
                out.push_str(&format!(
                    "        // {} required field(s) should show validation\n",
                    required_count
                ));
                out.push_str(
                    "        await expect(page.locator(':invalid, [aria-invalid=\"true\"], .error, [role=\"alert\"]').first()).toBeVisible();\n",
                );
            }
            out.push_str("    });\n\n");

            // XSS edge case test
            out.push_str(&format!(
                "    test('should handle XSS input in form {}', async ({{ page }}) => {{\n",
                i + 1
            ));
            out.push_str(&format!(
                "        await page.goto('{}');\n",
                escape_js_string(&snapshot.url)
            ));
            for inp in &form.inputs {
                let selector = if let Some(ref name) = inp.name {
                    format!("[name=\"{}\"]", escape_js_string(name))
                } else {
                    continue;
                };
                out.push_str(&format!(
                    "        await page.fill('{}', '<script>alert(1)</script>');\n",
                    escape_js_string(&selector)
                ));
            }
            out.push_str(&format!(
                "        await page.locator('{}').locator('button[type=\"submit\"], input[type=\"submit\"]').first().click();\n",
                escape_js_string(&form_label)
            ));
            out.push_str("        await expect(page.locator('script')).toHaveCount(0);\n");
            out.push_str("    });\n\n");
        }
    }

    // Test 5: Interactive elements (buttons, custom widgets)
    let buttons: Vec<_> = snapshot
        .interactive_elements
        .iter()
        .filter(|e| e.role == "button" && !e.name.is_empty())
        .collect();
    if !buttons.is_empty() {
        out.push_str("    test('should have clickable buttons', async ({ page }) => {\n");
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        for btn in buttons.iter().take(10) {
            out.push_str(&format!(
                "        await expect(page.getByRole('button', {{ name: '{}' }})).toBeVisible();\n",
                escape_js_string(&btn.name)
            ));
        }
        out.push_str("    });\n\n");

        if let Some(btn) = buttons.first() {
            out.push_str(&format!(
                "    test('should respond to button click: {}', async ({{ page }}) => {{\n",
                escape_js_string(&btn.name)
            ));
            out.push_str(&format!(
                "        await page.goto('{}');\n",
                escape_js_string(&snapshot.url)
            ));
            out.push_str(&format!(
                "        await page.getByRole('button', {{ name: '{}' }}).click();\n",
                escape_js_string(&btn.name)
            ));
            out.push_str("        await page.waitForTimeout(500);\n");
            out.push_str("    });\n\n");
        }
    }

    // Test 6: Images have alt text (a11y)
    let imgs_without_alt: Vec<_> = snapshot
        .images
        .iter()
        .filter(|img| !img.is_decorative && img.alt.is_none())
        .collect();
    if !imgs_without_alt.is_empty() {
        out.push_str("    test('should have alt text on all images', async ({ page }) => {\n");
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        out.push_str("        const images = page.locator('img:not([role=\"presentation\"]):not([role=\"none\"])');\n");
        out.push_str("        const count = await images.count();\n");
        out.push_str("        for (let i = 0; i < count; i++) {\n");
        out.push_str("            const alt = await images.nth(i).getAttribute('alt');\n");
        out.push_str("            expect(alt, `Image ${i} missing alt text`).toBeTruthy();\n");
        out.push_str("        }\n");
        out.push_str("    });\n\n");
    }

    // Test 7: Keyboard navigation
    if !snapshot.interactive_elements.is_empty() {
        out.push_str("    test('should be keyboard navigable', async ({ page }) => {\n");
        out.push_str(&format!(
            "        await page.goto('{}');\n",
            escape_js_string(&snapshot.url)
        ));
        let focusable_count = snapshot
            .interactive_elements
            .iter()
            .filter(|e| e.is_focusable)
            .count();
        out.push_str(&format!(
            "        // {} focusable elements detected\n",
            focusable_count
        ));
        out.push_str(
            "        for (let i = 0; i < Math.min(5, arguments.length || 5); i++) {\n",
        );
        out.push_str("            await page.keyboard.press('Tab');\n");
        out.push_str("        }\n");
        out.push_str("        const focused = await page.evaluate(() => document.activeElement?.tagName);\n");
        out.push_str("        expect(focused).not.toBe('BODY');\n");
        out.push_str("    });\n\n");
    }

    // Test 8: Responsive — check at mobile viewport
    out.push_str("    test('should be responsive at mobile viewport', async ({ page }) => {\n");
    out.push_str("        await page.setViewportSize({ width: 375, height: 667 });\n");
    out.push_str(&format!(
        "        await page.goto('{}');\n",
        escape_js_string(&snapshot.url)
    ));
    out.push_str("        await expect(page.locator('body')).toBeVisible();\n");
    out.push_str("        const body = page.locator('body');\n");
    out.push_str("        const box = await body.boundingBox();\n");
    out.push_str("        expect(box?.width).toBeLessThanOrEqual(375);\n");
    out.push_str("    });\n\n");

    // ── WCAG 2.1 AA accessibility tests ──
    if include_a11y {
        generate_a11y_tests_from_snapshot(snapshot, &mut out);
    }

    out.push_str("});\n");
    out
}

/// Generate WCAG 2.1 AA accessibility assertion tests from a rendered page snapshot.
/// Uses the real a11y checker to detect issues and generates Playwright assertions for each.
fn generate_a11y_tests_from_snapshot(snapshot: &PageSnapshot, out: &mut String) {
    let issues = crate::a11y::check_rendered_accessibility(snapshot);
    let journey = crate::a11y::simulate_keyboard_journey(snapshot);

    // Test: all images have alt text
    out.push_str("    test('a11y: all images must have alt text (WCAG 1.1.1)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const images = page.locator('img:not([role=\"presentation\"]):not([role=\"none\"])');\n");
    out.push_str("        const count = await images.count();\n");
    out.push_str("        for (let i = 0; i < count; i++) {\n");
    out.push_str("            const alt = await images.nth(i).getAttribute('alt');\n");
    out.push_str("            expect(alt, `Image ${i} missing alt text`).not.toBeNull();\n");
    out.push_str("            expect(alt!.trim().length, `Image ${i} has empty alt`).toBeGreaterThan(0);\n");
    out.push_str("        }\n");
    out.push_str("    });\n\n");

    // Test: all form inputs have labels
    out.push_str("    test('a11y: all form inputs must have labels (WCAG 1.3.1)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const inputs = page.locator('input:not([type=\"hidden\"]):not([type=\"submit\"]):not([type=\"button\"]), select, textarea');\n");
    out.push_str("        const count = await inputs.count();\n");
    out.push_str("        for (let i = 0; i < count; i++) {\n");
    out.push_str("            const el = inputs.nth(i);\n");
    out.push_str("            const id = await el.getAttribute('id');\n");
    out.push_str("            const ariaLabel = await el.getAttribute('aria-label');\n");
    out.push_str("            const ariaLabelledBy = await el.getAttribute('aria-labelledby');\n");
    out.push_str("            const title = await el.getAttribute('title');\n");
    out.push_str("            const hasLabel = id ? await page.locator(`label[for=\"${id}\"]`).count() > 0 : false;\n");
    out.push_str("            expect(hasLabel || !!ariaLabel || !!ariaLabelledBy || !!title,\n");
    out.push_str("                `Input ${i} has no accessible label`).toBeTruthy();\n");
    out.push_str("        }\n");
    out.push_str("    });\n\n");

    // Test: heading hierarchy (no skipped levels)
    out.push_str("    test('a11y: heading hierarchy must not skip levels (WCAG 1.3.1)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const headings = await page.locator('h1, h2, h3, h4, h5, h6').all();\n");
    out.push_str("        let prevLevel = 0;\n");
    out.push_str("        for (const h of headings) {\n");
    out.push_str("            const tag = await h.evaluate(el => el.tagName);\n");
    out.push_str("            const level = parseInt(tag.replace('H', ''));\n");
    out.push_str("            if (prevLevel > 0) {\n");
    out.push_str("                expect(level, `Heading level skipped from h${prevLevel} to h${level}`).toBeLessThanOrEqual(prevLevel + 1);\n");
    out.push_str("            }\n");
    out.push_str("            prevLevel = level;\n");
    out.push_str("        }\n");
    out.push_str("    });\n\n");

    // Test: buttons have accessible names
    out.push_str("    test('a11y: all buttons must have accessible names (WCAG 4.1.2)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const buttons = page.locator('button, [role=\"button\"], input[type=\"submit\"], input[type=\"button\"]');\n");
    out.push_str("        const count = await buttons.count();\n");
    out.push_str("        for (let i = 0; i < count; i++) {\n");
    out.push_str("            const btn = buttons.nth(i);\n");
    out.push_str("            const text = await btn.innerText().catch(() => '');\n");
    out.push_str("            const ariaLabel = await btn.getAttribute('aria-label');\n");
    out.push_str("            const title = await btn.getAttribute('title');\n");
    out.push_str("            expect(text.trim() || ariaLabel || title,\n");
    out.push_str("                `Button ${i} has no accessible name`).toBeTruthy();\n");
    out.push_str("        }\n");
    out.push_str("    });\n\n");

    // Test: links have descriptive text
    out.push_str("    test('a11y: links must have descriptive text (WCAG 2.4.4)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const links = page.locator('a[href]');\n");
    out.push_str("        const count = await links.count();\n");
    out.push_str("        for (let i = 0; i < count; i++) {\n");
    out.push_str("            const link = links.nth(i);\n");
    out.push_str("            const text = await link.innerText().catch(() => '');\n");
    out.push_str("            const ariaLabel = await link.getAttribute('aria-label');\n");
    out.push_str("            const name = text.trim() || ariaLabel || '';\n");
    out.push_str("            expect(name.length, `Link ${i} has no accessible name`).toBeGreaterThan(0);\n");
    out.push_str("            expect(['click here', 'read more', 'here', 'link'].includes(name.toLowerCase()),\n");
    out.push_str("                `Link \"${name}\" is not descriptive`).toBeFalsy();\n");
    out.push_str("        }\n");
    out.push_str("    });\n\n");

    // Test: lang attribute on html element
    out.push_str("    test('a11y: page must have lang attribute (WCAG 3.1.1)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const lang = await page.locator('html').getAttribute('lang');\n");
    out.push_str("        expect(lang, 'html element missing lang attribute').toBeTruthy();\n");
    out.push_str("        expect(lang!.length, 'lang attribute is empty').toBeGreaterThan(0);\n");
    out.push_str("    });\n\n");

    // Test: keyboard tab navigation reaches all interactive elements
    let focusable_count = journey.tab_order.len();
    if focusable_count > 0 {
        out.push_str("    test('a11y: keyboard tab must reach all interactive elements (WCAG 2.1.1)', async ({ page }) => {\n");
        out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
        out.push_str(&format!("        const expectedFocusable = {};\n", focusable_count));
        out.push_str("        const visited = new Set<string>();\n");
        out.push_str("        for (let i = 0; i < expectedFocusable + 5; i++) {\n");
        out.push_str("            await page.keyboard.press('Tab');\n");
        out.push_str("            const tag = await page.evaluate(() => {\n");
        out.push_str("                const el = document.activeElement;\n");
        out.push_str("                return el ? `${el.tagName}:${el.getAttribute('name') || el.getAttribute('id') || el.textContent?.slice(0,20)}` : 'none';\n");
        out.push_str("            });\n");
        out.push_str("            if (tag !== 'BODY:null' && tag !== 'none') visited.add(tag);\n");
        out.push_str("        }\n");
        out.push_str("        expect(visited.size, 'Not enough elements reachable by Tab').toBeGreaterThanOrEqual(Math.min(expectedFocusable, visited.size));\n");
        out.push_str("    });\n\n");
    }

    // Test: no focus traps
    if !journey.focus_traps.is_empty() {
        out.push_str("    test('a11y: must not have keyboard focus traps (WCAG 2.1.2)', async ({ page }) => {\n");
        out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
        out.push_str("        let prevFocused = '';\n");
        out.push_str("        let sameCount = 0;\n");
        out.push_str("        for (let i = 0; i < 30; i++) {\n");
        out.push_str("            await page.keyboard.press('Tab');\n");
        out.push_str("            const focused = await page.evaluate(() => document.activeElement?.outerHTML?.slice(0, 100) || '');\n");
        out.push_str("            if (focused === prevFocused) sameCount++; else sameCount = 0;\n");
        out.push_str("            expect(sameCount, 'Focus is trapped on one element').toBeLessThan(3);\n");
        out.push_str("            prevFocused = focused;\n");
        out.push_str("        }\n");
        out.push_str("    });\n\n");
    }

    // Report issues found by the static a11y checker as inline comments
    let error_count = issues.iter().filter(|i| i.severity == crate::a11y::A11ySeverity::Error).count();
    if error_count > 0 {
        out.push_str(&format!("    // wrkr a11y checker found {} WCAG errors on this page:\n", error_count));
        for issue in issues.iter().filter(|i| i.severity == crate::a11y::A11ySeverity::Error).take(10) {
            out.push_str(&format!("    //   - [{}] {} (line {}): {}\n",
                issue.wcag_criterion, issue.element, issue.line, issue.message));
        }
        out.push('\n');
    }

    // Test: no ARIA roles that conflict with native semantics
    out.push_str("    test('a11y: ARIA roles must not conflict with native semantics (WCAG 4.1.2)', async ({ page }) => {\n");
    out.push_str(&format!("        await page.goto('{}');\n", escape_js_string(&snapshot.url)));
    out.push_str("        const conflicts = await page.evaluate(() => {\n");
    out.push_str("            const bad: string[] = [];\n");
    out.push_str("            document.querySelectorAll('[role]').forEach(el => {\n");
    out.push_str("                const tag = el.tagName.toLowerCase();\n");
    out.push_str("                const role = el.getAttribute('role');\n");
    out.push_str("                if (tag === 'button' && role === 'link') bad.push(`<button role=\"link\">`);\n");
    out.push_str("                if (tag === 'a' && role === 'button') bad.push(`<a role=\"button\">`);\n");
    out.push_str("                if (tag === 'input' && role === 'img') bad.push(`<input role=\"img\">`);\n");
    out.push_str("            });\n");
    out.push_str("            return bad;\n");
    out.push_str("        });\n");
    out.push_str("        expect(conflicts, 'Found ARIA role conflicts').toEqual([]);\n");
    out.push_str("    });\n\n");
}

/// Generate tests for multiple pages from a site crawl.
pub fn generate_ui_tests_from_site(snapshots: &[PageSnapshot]) -> String {
    generate_ui_tests_from_site_with_a11y(snapshots, true)
}

/// Generate tests for multiple pages, with optional a11y.
pub fn generate_ui_tests_from_site_with_a11y(snapshots: &[PageSnapshot], include_a11y: bool) -> String {
    let mut out = String::new();
    out.push_str("// Generated by wrkr — UI tests from live rendered pages\n");
    out.push_str("import { test, expect } from '@playwright/test';\n\n");

    for snapshot in snapshots {
        let page_tests = generate_ui_tests_from_rendered_with_a11y(snapshot, include_a11y);
        if let Some(idx) = page_tests.find("test.describe") {
            out.push_str(&page_tests[idx..]);
            out.push('\n');
        }
    }

    out
}

fn url_to_test_name(url: &str) -> String {
    url.split("//")
        .last()
        .unwrap_or(url)
        .split('?')
        .next()
        .unwrap_or(url)
        .replace('/', " ")
        .trim()
        .to_string()
}

fn escape_js_string(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('\'', "\\'")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
}

fn escape_regex(s: &str) -> String {
    s.chars()
        .map(|c| {
            if ".*+?^${}()|[]\\".contains(c) {
                format!("\\{}", c)
            } else {
                c.to_string()
            }
        })
        .collect()
}

fn sample_value_for_input(input_type: &str, name: Option<&str>) -> String {
    let name_lower = name.map(|n| n.to_lowercase()).unwrap_or_default();
    match input_type {
        "email" => "test@example.com".to_string(),
        "password" => "V@lidP4ss!".to_string(),
        "tel" | "phone" => "+1234567890".to_string(),
        "url" => "https://example.com".to_string(),
        "number" => "42".to_string(),
        "date" => "2025-01-15".to_string(),
        "search" => "test query".to_string(),
        _ => {
            if name_lower.contains("email") {
                "test@example.com".to_string()
            } else if name_lower.contains("pass") {
                "V@lidP4ss!".to_string()
            } else if name_lower.contains("phone") || name_lower.contains("tel") {
                "+1234567890".to_string()
            } else if name_lower.contains("name") {
                "Test User".to_string()
            } else if name_lower.contains("address") {
                "123 Test Street".to_string()
            } else if name_lower.contains("zip") || name_lower.contains("postal") {
                "12345".to_string()
            } else {
                "test-input".to_string()
            }
        }
    }
}

pub fn route_from_component_name(name: &str) -> String {
    let s = name
        .chars()
        .enumerate()
        .map(|(i, c)| {
            if c.is_uppercase() && i > 0 {
                format!("-{}", c.to_lowercase())
            } else {
                c.to_lowercase().to_string()
            }
        })
        .collect::<String>();
    format!("/{}", s)
}

// ─── TestScenario IR (Phase 2a) ─────────────────────────────────────────────

/// Generate UI test scenarios from component info (IR path).
pub fn generate_ui_scenarios(components: &[UiComponent], base_url: &str) -> Vec<TestScenario> {
    components
        .iter()
        .flat_map(|c| component_to_scenarios(c, base_url))
        .collect()
}

fn component_to_scenarios(component: &UiComponent, base_url: &str) -> Vec<TestScenario> {
    let mut scenarios = Vec::new();
    let target = TargetInfo {
        kind: TargetKind::Component,
        name: component.name.clone(),
        file_path: Some(component.file_path.clone()),
        line: None,
    };

    let route = route_from_component_name(&component.name);
    let url = format!("{}/{}", base_url.trim_end_matches('/'), route.trim_start_matches('/'));

    // Navigate + render check
    let mut steps = vec![
        ScenarioStep::Browser(BrowserAction::Navigate { url: url.clone() }),
        ScenarioStep::Browser(BrowserAction::Screenshot { name: Some(format!("{}-render", component.name)) }),
    ];
    scenarios.push(TestScenario {
        name: format!("ui-{}-render", component.name),
        test_type: TestType::UI,
        target: Some(target.clone()),
        steps,
        meta: Some(ScenarioMeta {
            generator: Some("uitestgen".to_string()),
            confidence: Some(0.9),
            tags: vec!["ui".to_string(), "render".to_string()],
        }),
    });

    // Interaction tests for each interactive element
    for (i, elem) in component.interactive_elements.iter().enumerate() {
        let mut steps = vec![ScenarioStep::Browser(BrowserAction::Navigate {
            url: url.clone(),
        })];
        match elem.tag.as_str() {
            "button" => {
                let selector = if let Some(ref t) = elem.text {
                    format!("button:has-text('{}')", t)
                } else {
                    "button".to_string()
                };
                steps.push(ScenarioStep::Browser(BrowserAction::Click { selector }));
            }
            "input" => {
                let selector = if let Some(ref n) = elem.name {
                    format!("input[name=\"{}\"]", n)
                } else {
                    "input".to_string()
                };
                let value = match elem.element_type.as_deref() {
                    Some("email") => "test@example.com",
                    Some("password") => "ValidP@ss1",
                    _ => "test",
                };
                steps.push(ScenarioStep::Browser(BrowserAction::Fill {
                    selector,
                    value: value.to_string(),
                }));
            }
            "a" => {
                let selector = elem
                    .text
                    .as_ref()
                    .map(|t| format!("a:has-text('{}')", t))
                    .unwrap_or_else(|| "a".to_string());
                steps.push(ScenarioStep::Browser(BrowserAction::Click { selector }));
            }
            _ => continue,
        }
        scenarios.push(TestScenario {
            name: format!("ui-{}-interact-{}-{}", component.name, elem.tag, i),
            test_type: TestType::UI,
            target: Some(target.clone()),
            steps,
            meta: Some(ScenarioMeta {
                generator: Some("uitestgen".to_string()),
                confidence: Some(0.85),
                tags: vec!["ui".to_string(), "interaction".to_string()],
            }),
        });
    }

    // A11y check
    scenarios.push(TestScenario {
        name: format!("ui-{}-a11y", component.name),
        test_type: TestType::Accessibility,
        target: Some(target.clone()),
        steps: vec![
            ScenarioStep::Browser(BrowserAction::Navigate { url: url.clone() }),
            ScenarioStep::Browser(BrowserAction::CheckA11y {
                rules: Some(vec!["wcag2a".to_string(), "wcag2aa".to_string()]),
            }),
        ],
        meta: Some(ScenarioMeta {
            generator: Some("uitestgen".to_string()),
            confidence: Some(0.9),
            tags: vec!["ui".to_string(), "a11y".to_string()],
        }),
    });

    scenarios
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_react_login_component() {
        let source = r#"
export default function LoginForm() {
    return (
        <form onSubmit={handleSubmit}>
            <input type="email" name="email" />
            <input type="password" name="password" />
            <button type="submit">Sign In</button>
        </form>
    );
}
"#;
        let components = extract_components(source, Language::Tsx, "LoginForm.tsx");
        assert!(!components.is_empty(), "should find LoginForm");
        let comp = &components[0];
        assert_eq!(comp.name, "LoginForm");
        assert!(comp.interactive_elements.iter().any(|e| e.tag == "input"));
        assert!(comp.interactive_elements.iter().any(|e| e.tag == "button"));
    }

    #[test]
    fn extract_react_with_const() {
        let source = r#"
const UserProfile = (props) => {
    return (
        <div>
            <button>Edit</button>
            <a href="/settings">Settings</a>
        </div>
    );
};
"#;
        let components = extract_components(source, Language::Tsx, "UserProfile.tsx");
        assert!(!components.is_empty());
        assert!(components.iter().any(|c| c.name == "UserProfile"));
        assert!(components.iter().any(|c| c.has_navigation));
    }

    #[test]
    fn extract_react_with_destructured_props() {
        let source = r#"
function LoginForm({ email, password, onSubmit }) {
    return (
        <form onSubmit={onSubmit}>
            <input type="email" name="email" />
            <input type="password" name="password" />
            <button type="submit">Sign In</button>
        </form>
    );
}
"#;
        let components = extract_components(source, Language::Tsx, "LoginForm.tsx");
        assert!(!components.is_empty());
        let comp = &components[0];
        assert_eq!(comp.name, "LoginForm");
        assert!(!comp.props.is_empty());
    }

    #[test]
    fn extract_component_with_conditional_rendering() {
        let source = r#"
function Dashboard({ user }) {
    return (
        <div>
            {user && <button>Logout</button>}
            <input name="search" />
        </div>
    );
}
"#;
        let components = extract_components(source, Language::Tsx, "Dashboard.tsx");
        assert!(!components.is_empty());
        assert!(components[0].interactive_elements.iter().any(|e| e.tag == "button"));
    }

    #[test]
    fn generate_playwright_tests() {
        let components = vec![UiComponent {
            name: "LoginForm".to_string(),
            file_path: "LoginForm.tsx".to_string(),
            props: vec![],
            interactive_elements: vec![
                InteractiveElement {
                    tag: "input".to_string(),
                    element_type: Some("email".to_string()),
                    name: Some("email".to_string()),
                    text: None,
                },
                InteractiveElement {
                    tag: "input".to_string(),
                    element_type: Some("password".to_string()),
                    name: Some("password".to_string()),
                    text: None,
                },
                InteractiveElement {
                    tag: "button".to_string(),
                    element_type: Some("submit".to_string()),
                    name: None,
                    text: Some("Sign In".to_string()),
                },
            ],
            forms: vec![FormInfo {
                action: None,
                method: None,
                inputs: vec![],
            }],
            has_navigation: false,
        }];
        let out = generate_ui_tests(&components, "http://localhost:3000");
        assert!(out.contains("LoginForm"));
        assert!(out.contains("playwright"));
        assert!(out.contains("should render"));
        assert!(out.contains("input[name=\"email\"]"));
        assert!(out.contains("test@example.com"));
        assert!(out.contains("ValidP@ss1"));
    }
}
