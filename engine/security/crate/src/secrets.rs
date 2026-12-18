//! Hardcoded secret detection. Known credential formats are matched by their
//! documented structure; generic `password = "..."` assignments only count
//! when the value looks random (entropy) and is not a placeholder. Values are
//! never printed: findings carry a masked preview only.

use regex::Regex;
use std::sync::OnceLock;

pub struct SecretHit {
    pub line: u32,
    pub column: u32,
    pub kind: &'static str,
    pub masked: String,
    /// true = documented credential format (high confidence)
    pub known_format: bool,
}

struct Pat {
    kind: &'static str,
    re: Regex,
}

fn pats() -> &'static Vec<Pat> {
    static P: OnceLock<Vec<Pat>> = OnceLock::new();
    P.get_or_init(|| {
        let mk = |kind, re: &str| Pat { kind, re: Regex::new(re).unwrap() };
        vec![
            mk("AWS access key", r"\b((?:AKIA|ASIA)[0-9A-Z]{16})\b"),
            mk("GitHub token", r"\b(gh[pousr]_[A-Za-z0-9]{36,255})\b"),
            mk("GitHub fine-grained token", r"\b(github_pat_[A-Za-z0-9_]{60,255})\b"),
            mk("Slack token", r"\b(xox[baprs]-[A-Za-z0-9-]{10,})\b"),
            mk("Stripe live key", r"\b((?:sk|rk)_live_[0-9a-zA-Z]{20,})\b"),
            mk("Google API key", r"\b(AIza[0-9A-Za-z_\-]{35})\b"),
            mk("Anthropic API key", r"\b(sk-ant-[A-Za-z0-9_\-]{32,})\b"),
            mk("OpenAI API key", r"\b(sk-(?:proj-|svcacct-)[A-Za-z0-9_\-]{32,}|sk-[A-Za-z0-9]{48})\b"),
            mk("SendGrid API key", r"\b(SG\.[A-Za-z0-9_\-]{22}\.[A-Za-z0-9_\-]{43})\b"),
            mk("npm token", r"\b(npm_[A-Za-z0-9]{36})\b"),
            mk("private key", r"(-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----)"),
            mk("database URL with password", r"\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp)://[^:\s/@]+:([^@\s/'\x22]{4,})@"),
        ]
    })
}

fn generic() -> &'static Regex {
    static G: OnceLock<Regex> = OnceLock::new();
    G.get_or_init(|| {
        Regex::new(r#"(?i)\b([a-z0-9_]*(?:password|passwd|pwd|secret|api_?key|apikey|access_?token|auth_?token|private_?key|client_?secret)[a-z0-9_]*)\b["']?\s*(?:[:=]|:=|=>)\s*["']([^"'\s]{8,})["']"#).unwrap()
    })
}

pub fn entropy(s: &str) -> f64 {
    let mut counts = [0usize; 256];
    for b in s.bytes() {
        counts[b as usize] += 1;
    }
    let n = s.len() as f64;
    counts.iter().filter(|c| **c > 0).map(|c| {
        let p = *c as f64 / n;
        -p * p.log2()
    }).sum()
}

fn placeholder(v: &str) -> bool {
    let l = v.to_ascii_lowercase();
    ["example", "placeholder", "changeme", "change_me", "your", "xxxx", "****", "dummy", "sample", "test", "fake", "redacted", "<", "${", "{{", "%s", "process.env", "os.environ", "todo", "secret123", "password123", "notasecret", "none", "null"]
        .iter()
        .any(|p| l.contains(p))
        || v.chars().all(|c| c == v.chars().next().unwrap_or('x'))
        || l == "password"
        || l.starts_with("akiaiosfodnn7")
}

pub fn mask(v: &str) -> String {
    let keep: String = v.chars().take(4).collect();
    format!("{keep}… ({} chars)", v.chars().count())
}

pub fn scan(text: &str) -> Vec<SecretHit> {
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate() {
        if l.len() > 2000 {
            continue;
        }
        let mut found = false;
        for p in pats() {
            if let Some(c) = p.re.captures(l) {
                let m = c.get(1).unwrap();
                let v = m.as_str();
                if placeholder(v) && p.kind != "private key" {
                    continue;
                }
                out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind: p.kind, masked: if p.kind == "private key" { "-----BEGIN … PRIVATE KEY-----".into() } else { mask(v) }, known_format: true });
                found = true;
                break;
            }
        }
        if found {
            continue;
        }
        if let Some(c) = generic().captures(l) {
            let name = c.get(1).unwrap().as_str();
            let m = c.get(2).unwrap();
            let v = m.as_str();
            let lname = name.to_ascii_lowercase();
            if placeholder(v) || lname.contains("field") || lname.contains("label") || lname.contains("hint") || lname.ends_with("_name") || lname.contains("url") && !v.contains('@') {
                continue;
            }
            // must look random: mixed classes and enough entropy
            let classes = [v.chars().any(|c| c.is_ascii_lowercase()), v.chars().any(|c| c.is_ascii_uppercase()), v.chars().any(|c| c.is_ascii_digit()), v.chars().any(|c| !c.is_ascii_alphanumeric())]
                .iter()
                .filter(|x| **x)
                .count();
            if entropy(v) < 3.3 || classes < 2 || v.len() < 12 || v.contains(' ') {
                continue;
            }
            out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind: "credential", masked: mask(v), known_format: false });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn finds_known_formats_and_masks() {
        // built from parts so no complete key-shaped string sits in the source
        let t = format!("const k = \"{}2E0A8F3B244C9986\";\nconst gh = '{}abcdefghijklmnopqrstuvwxyz0123456789AB';", "AKIA", "ghp_");
        let t = t.as_str();
        let h = scan(t);
        assert_eq!(h.len(), 2);
        assert!(!h[0].masked.contains("2E0A8F3B244C9986"));
    }
    #[test]
    fn ignores_placeholders_and_low_entropy() {
        let t = format!("password = \"changeme\"\napi_key = \"your-api-key-here\"\nAWS = '{}IOSFODNN7EXAMPLE'\npassword = 'aaaaaaaaaaaaaaaa'", "AKIA");
        let t = t.as_str();
        assert!(scan(t).is_empty(), "{:?}", scan(t).iter().map(|h| h.kind).collect::<Vec<_>>());
    }
    #[test]
    fn generic_high_entropy_assignment() {
        let t = "DB_PASSWORD = \"q8Vt#2LmZr9!xW4p\"";
        let h = scan(t);
        assert_eq!(h.len(), 1);
        assert!(!h[0].known_format);
    }
}
