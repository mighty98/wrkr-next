use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lang {
    Java,
    JavaScript,
    TypeScript,
    Tsx,
    Python,
}

impl Lang {
    pub fn from_path(path: &Path) -> Option<Self> {
        let ext = path.extension()?.to_str()?.to_ascii_lowercase();
        match ext.as_str() {
            // a JSP is a Java method with markup around it (see jsp_view)
            "java" | "jsp" | "jspf" => Some(Lang::Java),
            // JSX is legal in .js files, so JS goes through the TSX grammar.
            "js" | "mjs" | "cjs" | "jsx" => Some(Lang::JavaScript),
            "ts" | "mts" | "cts" => Some(Lang::TypeScript),
            "tsx" => Some(Lang::Tsx),
            "py" => Some(Lang::Python),
            // single-file components: their <script> blocks (see script_view)
            "vue" | "svelte" | "html" | "htm" => Some(Lang::Tsx),
            _ => None,
        }
    }

    pub fn grammar(self) -> tree_sitter::Language {
        match self {
            Lang::Java => tree_sitter_java::LANGUAGE.into(),
            Lang::JavaScript | Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Python => tree_sitter_python::LANGUAGE.into(),
        }
    }

    pub fn is_js(self) -> bool {
        matches!(self, Lang::JavaScript | Lang::TypeScript | Lang::Tsx)
    }

    pub fn name(self) -> &'static str {
        match self {
            Lang::Java => "java",
            Lang::JavaScript => "javascript",
            Lang::TypeScript => "typescript",
            Lang::Tsx => "tsx",
            Lang::Python => "python",
        }
    }
}

/// Vue, Svelte and HTML files hold code in <script> blocks.
pub fn is_component(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(), Some("vue" | "svelte" | "html" | "htm"))
}

pub fn is_jsp(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref(), Some("jsp" | "jspf"))
}

/// The Java the server makes of a JSP, line for line: scriptlets as they are, `<%= x %>` as
/// `out.print(x);`, and `${param.x}`, which prints a request parameter as it came. (An expression
/// inside a tag library's tag, `<c:out value="${param.x}"/>`, is the tag's to write.)
pub fn jsp_view(src: &str) -> String {
    let mut out = String::from("class JspPage { void service(HttpServletRequest request, HttpServletResponse response, HttpSession session, JspWriter out, ServletContext application) throws Exception { ");
    let blank = |out: &mut String, s: &str| out.extend(s.chars().filter(|c| *c == '\n'));
    let mut rest = src;
    // the tag being read, when inside one
    let mut tag: Option<String> = None;
    while !rest.is_empty() {
        if let Some(code) = rest.strip_prefix("<%") {
            let comment = code.starts_with("--");
            let end = code.find(if comment { "--%>" } else { "%>" }).unwrap_or(code.len());
            let body = &code[..end];
            match body.chars().next() {
                Some('=') => {
                    out.push_str(" out.print(");
                    out.push_str(&body[1..]);
                    out.push_str("); ");
                }
                Some('-' | '@' | '!') => blank(&mut out, body),
                _ => {
                    out.push_str(body);
                    out.push(' ');
                }
            }
            rest = code.get(end + if comment { 4 } else { 2 }..).unwrap_or("");
            continue;
        }
        if let Some(el) = rest.strip_prefix("${") {
            let end = el.find('}').unwrap_or(el.len());
            let library = tag.as_deref().and_then(|t| t.split(char::is_whitespace).next()).map_or(false, |name| name.contains(':'));
            let name = el[..end].trim().strip_prefix("param").map(|p| p.trim_matches(|c: char| ".[]'\"".contains(c)));
            if let Some(p) = name.filter(|p| !library && !p.is_empty() && p.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-')) {
                out.push_str(&format!(" out.print(request.getParameter(\"{p}\")); "));
            }
            rest = el.get(end + 1..).unwrap_or("");
            continue;
        }
        let c = rest.chars().next().unwrap_or(' ');
        match (c, tag.as_mut()) {
            ('<', _) => tag = Some(String::new()),
            ('>', _) => tag = None,
            (_, Some(t)) => t.push(c),
            _ => {}
        }
        if c == '\n' {
            out.push(c);
        }
        rest = &rest[c.len_utf8()..];
    }
    out.push_str(" }}");
    out
}

/// Keep only what is inside <script> ... </script> (JSON/template scripts excluded);
/// every other character becomes a space (newlines kept), so lines and columns match the file.
pub fn script_view(src: &str) -> String {
    let lower = src.to_ascii_lowercase();
    let mut keep = vec![false; src.len()];
    let mut i = 0;
    while let Some(o) = lower[i..].find("<script") {
        let open = i + o;
        let Some(gt) = lower[open..].find('>') else { break };
        let tag = &lower[open..open + gt];
        let body = open + gt + 1;
        let Some(c) = lower[body..].find("</script") else { break };
        let close = body + c;
        let data = tag.contains("application/json") || tag.contains("application/ld+json") || tag.contains("text/template") || tag.contains("text/x-template") || tag.contains(" src=");
        if !data {
            for k in keep.iter_mut().take(close).skip(body) {
                *k = true;
            }
        }
        i = close + 8;
    }
    let mut out = String::with_capacity(src.len());
    for (b, ch) in src.char_indices() {
        if ch == '\n' || ch == '\r' || keep[b] {
            out.push(ch);
        } else {
            // same byte length, so tree-sitter byte offsets still match the file
            out.extend(std::iter::repeat(' ').take(ch.len_utf8()));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn script_view_keeps_lines() {
        let src = "<template>\n  <p>{{ msg }} é</p>\n</template>\n<script setup>\nconst q = location.hash\n</script>\n<script type=\"application/json\">{\"a\":1}</script>\n";
        let v = script_view(src);
        assert_eq!(v.len(), src.len());
        assert_eq!(v.lines().count(), src.lines().count());
        assert_eq!(v.lines().nth(4).unwrap(), "const q = location.hash");
        assert!(v.lines().nth(1).unwrap().trim().is_empty());
        assert!(!v.contains("\"a\""));
        assert!(is_component(Path::new("web/App.vue")) && !is_component(Path::new("a.js")));
    }
}

pub fn parse(lang: Lang, src: &str) -> Option<tree_sitter::Tree> {
    let mut p = tree_sitter::Parser::new();
    p.set_language(&lang.grammar()).ok()?;
    p.parse(src.as_bytes(), None)
}
