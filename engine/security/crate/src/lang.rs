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
            "java" => Some(Lang::Java),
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
