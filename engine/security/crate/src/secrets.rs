//! Hardcoded secret detection. Known credential formats are matched by their
//! documented structure; generic `password = "..."` assignments only count
//! when the value looks random (entropy) and is not a placeholder. Values are
//! never printed: findings carry a masked preview only.
//!
//! What counts as a secret stands in engine/secrets/formats.json, which this is built with. What
//! JavaScript finds, or takes out before an AI sees it, comes from the same file (engine/secrets).

use regex::Regex;
use serde::Deserialize;
use std::sync::OnceLock;

#[derive(Deserialize)]
struct Formats {
    known: Vec<Known>,
    assigned: String,
    labels: Vec<String>,
    random: Random,
    placeholders: Vec<String>,
    defaults: Vec<String>,
    setting: Setting,
}

#[derive(Deserialize)]
struct Known {
    kind: String,
    re: String,
}

#[derive(Deserialize)]
struct Random {
    entropy: f64,
    classes: usize,
    length: usize,
}

#[derive(Deserialize)]
struct Setting {
    not: Vec<String>,
    password: Vec<String>,
    key: Vec<String>,
}

fn formats() -> &'static Formats {
    static F: OnceLock<Formats> = OnceLock::new();
    F.get_or_init(|| serde_json::from_str(include_str!("../../../secrets/formats.json")).unwrap())
}

pub struct SecretHit {
    pub line: u32,
    pub column: u32,
    pub kind: &'static str,
    pub masked: String,
    /// The secret itself, to tell one from another; never shown.
    pub value: String,
    /// true = documented credential format (high confidence)
    pub known_format: bool,
    /// A credential to another system (an API key, a token) rather than a key the app signs or
    /// encrypts with: CWE-798, not CWE-321.
    pub credential: bool,
}

struct Pat {
    kind: &'static str,
    re: Regex,
}

fn pats() -> &'static Vec<Pat> {
    static P: OnceLock<Vec<Pat>> = OnceLock::new();
    P.get_or_init(|| formats().known.iter().map(|k| Pat { kind: &k.kind, re: Regex::new(&k.re).unwrap() }).collect())
}

fn generic() -> &'static Regex {
    static G: OnceLock<Regex> = OnceLock::new();
    G.get_or_init(|| Regex::new(&format!("(?i){}", formats().assigned)).unwrap())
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
    formats().placeholders
        .iter()
        .any(|p| l.contains(p.as_str()))
        || v.chars().all(|c| c == v.chars().next().unwrap_or('x'))
        || l == "password"
        || l.starts_with("akiaiosfodnn7")
}

/// A key or password read from the environment or config with a literal default
/// (`process.env.JWT_SECRET || 'dev-secret'`, `config.get('JWT_SECRET', 'change-me')`,
/// `os.getenv("SECRET_KEY", "...")`). Wherever the variable is unset, the published
/// default is the live key: a placeholder here is the problem, not a reason to skip.
fn fallback_res() -> &'static Vec<Regex> {
    static F: OnceLock<Vec<Regex>> = OnceLock::new();
    F.get_or_init(|| formats().defaults.iter().map(|re| Regex::new(re).unwrap()).collect())
}

/// "password" or "key" when a setting's name says it holds one; None otherwise.
pub fn secret_setting(name: &str) -> Option<&'static str> {
    let n = name.to_ascii_uppercase().replace('.', "_");
    let f = &formats().setting;
    if f.not.iter().any(|x| n.contains(x.as_str())) {
        return None;
    }
    if f.password.iter().any(|x| n.ends_with(x.as_str()) || n.contains(&format!("{x}_"))) {
        return Some("password");
    }
    if f.key.iter().any(|x| n.contains(x.as_str())) {
        return Some("key");
    }
    None
}

pub fn fallbacks(text: &str) -> Vec<SecretHit> {
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate() {
        if l.len() > 2000 {
            continue;
        }
        for re in fallback_res() {
            let Some(c) = re.captures(l) else { continue };
            let name = c.get(1).or_else(|| c.get(2)).map(|m| m.as_str()).unwrap_or("");
            // (Keys only: a password setting's default (DB_PASSWORD || 'postgres') is the
            // local-development norm; on RealVuln it was 1 real finding against 25 false.)
            let Some("key") = secret_setting(name) else { continue };
            let what = "key";
            let m = c.get(4).unwrap();
            let v = m.as_str();
            if v.trim().is_empty() || v.contains("{{") {
                continue;
            }
            let kind = if what == "password" { "password with a built-in default" } else { "key with a built-in default" };
            let up = name.to_ascii_uppercase();
            let credential = ["API_KEY", "APIKEY", "ACCESS_KEY", "TOKEN", "CLIENT_SECRET", "_PASSWORD", "AUTH_KEY", "LICENSE_KEY", "WEBHOOK"].iter().any(|w| up.contains(w));
            out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind, masked: mask(v), value: v.to_string(), known_format: false, credential });
            break;
        }
    }
    out
}

/// Text that repeats the name it is given to is a label, not a secret: `API_KEY_READ = "api_key.read"`,
/// `forgotPasswordView = "login/forgotPassword"`, `RESET_PASSWORD_PATH = "/reset-password?token="`.
fn label(name: &str, value: &str) -> bool {
    let letters = |s: &str| s.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase();
    let (n, v) = (letters(name), letters(value));
    let last = letters(value.rsplit(['/', '.', ':']).next().unwrap_or(""));
    // the name without its last word (_PATH, View, _HEADER)
    let cut = name.char_indices().rev().find(|(i, c)| *c == '_' || c.is_ascii_uppercase() && *i > 0 && name[..*i].ends_with(|p: char| p.is_ascii_lowercase())).map_or(0, |(i, _)| i);
    let stem = letters(&name[..cut]);
    n.contains(&v) || !last.is_empty() && !last.chars().all(|c| c.is_ascii_digit()) && n.contains(&last) || !stem.is_empty() && v.contains(&stem) && stem.len() * 2 > v.len()
}

pub fn mask(v: &str) -> String {
    let keep: String = v.chars().take(4).collect();
    format!("{keep}… ({} chars)", v.chars().count())
}

pub fn scan(text: &str) -> Vec<SecretHit> {
    let mut out = Vec::new();
    let mut after = text.lines().skip(1);
    for (i, l) in text.lines().enumerate() {
        let next = after.next().unwrap_or("");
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
                // the header line alone is what a parser looks for: a key has its body after it
                let body = |s: &str| s.trim().trim_start_matches("\\r").trim_start_matches("\\n").trim_start_matches(['"', '\'', '+', ' ']).chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | ':' | ',')).count() >= 16;
                if p.kind == "private key" && !body(&l[m.end()..]) && !body(next) {
                    continue;
                }
                out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind: p.kind, value: v.to_string(), masked: if p.kind == "private key" { "-----BEGIN … PRIVATE KEY-----".into() } else { mask(v) }, known_format: true, credential: false });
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
            // (a variable of the shell; code between two strings)
            if label(name, v) || v.starts_with('$') || v.contains(").") || placeholder(v) || formats().labels.iter().any(|w| lname.contains(w.as_str())) || lname.ends_with("_name") || lname.contains("url") && !v.contains('@') {
                continue;
            }
            // must look random: mixed classes and enough entropy
            let classes = [v.chars().any(|c| c.is_ascii_lowercase()), v.chars().any(|c| c.is_ascii_uppercase()), v.chars().any(|c| c.is_ascii_digit()), v.chars().any(|c| !c.is_ascii_alphanumeric())]
                .iter()
                .filter(|x| **x)
                .count();
            let random = &formats().random;
            if entropy(v) < random.entropy || classes < random.classes || v.len() < random.length || v.contains(' ') {
                continue;
            }
            out.push(SecretHit { line: i as u32 + 1, column: m.start() as u32 + 1, kind: "credential", masked: mask(v), value: v.to_string(), known_format: false, credential: false });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    /// What JavaScript (engine/secrets) has to find too: the same lines, the same kinds.
    #[test]
    fn both_languages_find_the_same() {
        let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!("../../../secrets/cases.json")).unwrap();
        for c in cases {
            // (written in pieces, so that no whole secret stands in the file)
            let text: String = c["text"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
            let got: Vec<String> = scan(&text).iter().map(|h| format!("{} {}", h.line, h.kind)).collect();
            let want: Vec<String> = c["finds"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_string()).collect();
            assert_eq!(got, want, "{}", c["name"]);
        }
    }
    #[test]
    fn literal_defaults_of_secret_settings() {
        let t = "const k = process.env.JWT_SECRET || 'dev-secret-change-in-production';\nsecret: configService.get<string>('JWT_SECRET', 'change-me'),\nSECRET_KEY = os.getenv(\"SECRET_KEY\", \"insecure\")\nconst p = process.env.DB_PASSWORD ?? 'postgres';\nconst port = process.env.PORT || '3000';\nconst u = process.env.JWT_ISSUER || 'my-app';\nconst id = config.get('GOOGLE_CLIENT_ID', 'abcd1234');";
        let h = fallbacks(t);
        assert_eq!(h.iter().map(|x| x.line).collect::<Vec<_>>(), vec![1, 2, 3], "keys only: a password default is not one");
        assert_eq!(h[0].kind, "key with a built-in default");
    }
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
