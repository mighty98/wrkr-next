//! Settings in application code that open the app up when it ships: debug mode left
//! on (stack traces, an interactive debugger, settings shown to anyone) and CORS that
//! lets any site read responses (a wildcard, the requester's own origin echoed back,
//! or an allow-all switch). One line each, matched by its documented shape in Python
//! (Flask, Django, flask-cors, django-cors-headers) and JavaScript/TypeScript
//! (Express, the cors package). Also TLS checks switched off, and framing/CSP protection
//! switched off. Tests, seeds and examples are not read.

use regex::Regex;
use std::sync::OnceLock;

pub struct Hit {
    pub line: u32,
    pub column: u32,
    pub rule: &'static str,
    pub what: &'static str,
}

struct Pat {
    rule: &'static str,
    what: &'static str,
    re: Regex,
}

fn python() -> &'static Vec<Pat> {
    static P: OnceLock<Vec<Pat>> = OnceLock::new();
    P.get_or_init(|| {
        let mk = |rule, what, re: &str| Pat { rule, what, re: Regex::new(re).unwrap() };
        vec![
            mk("debug-mode", "the app is run with debug=True", r"\.run\([^#]*\bdebug\s*=\s*True\b"),
            mk("debug-mode", "debug mode is switched on (app.debug = True)", r"^\s*[A-Za-z_][A-Za-z0-9_]*\.debug\s*=\s*True\b"),
            mk("debug-mode", "DEBUG is set to True in the app's config", r#"config\[\s*['"]DEBUG['"]\s*\]\s*=\s*True\b"#),
            mk("debug-mode", "DEBUG is set to True in the app's config", r"config\.update\([^#]*\bDEBUG\s*=\s*True\b"),
            mk("debug-mode", "DEBUG = True in the settings", r"^DEBUG\s*=\s*True\b"),
            mk("debug-mode", "DEBUG defaults to True when the setting is missing", r"^DEBUG\s*=\s*[^#]*\bdefault\s*=\s*True\b"),
            // DEBUG = env_bool("DJANGO_DEBUG", True) / os.environ.get("DEBUG", "1") == "1" / getenv("DEBUG", "true").lower() == "true"
            mk("debug-mode", "DEBUG defaults to on when the environment does not set it", r#"^DEBUG\s*=\s*[\w.]+\(\s*['"][\w]*['"]\s*,\s*(True\b|['"](1|[Tt]rue|TRUE|[Yy]es|[Oo]n)['"])"#),
            // every SQL statement, with the values bound into it (passwords, personal data), printed or logged
            mk("sensitive-log", "every SQL statement is printed (set_trace_callback(print))", r"\.set_trace_callback\(\s*print\s*\)"),
            mk("sensitive-log", "SQLAlchemy logs every statement (echo=True)", r"\bcreate_(async_)?engine\([^#]*\becho\s*=\s*True\b"),
            mk("permissive-cors", "CORS(app) with no origins allows every site", r"\bCORS\(\s*[A-Za-z_][A-Za-z0-9_.]*\s*\)"),
            mk("permissive-cors", "CORS allows every origin (\"*\")", r#"\borigins['"]?\s*[:=]\s*['"]\*['"]"#),
            mk("permissive-cors", "CORS allows every origin (allow-all setting)", r"^\s*CORS_(?:ORIGIN_ALLOW_ALL|ALLOW_ALL_ORIGINS)\s*=\s*True\b"),
            mk("permissive-cors", "Access-Control-Allow-Origin is set to \"*\"", r#"Access-Control-Allow-Origin['"]\s*\]?\s*[,=:]\s*['"]\*['"]"#),
            mk("permissive-cors", "Access-Control-Allow-Origin echoes the requester's origin", r#"Access-Control-Allow-Origin['"]\s*\]?\s*[,=:]\s*(?:request\.(?:headers|META|environ)|environ)\b[^#]*(?i:origin)"#),
            mk("hardcoded-key", "the app's secret key (sessions, CSRF, signed cookies) is written in the code", r#"(?:\bconfig\[\s*['"](?:SECRET_KEY|JWT_SECRET_KEY|SECURITY_PASSWORD_SALT|WTF_CSRF_SECRET_KEY)['"]\s*\]|\.secret_key|^(?:SECRET_KEY|JWT_SECRET_KEY))\s*=\s*b?['"][^'"]{3,}['"]"#),
            mk("hardcoded-key", "the app's secret key is written in the code", r#"\bconfig\.update\([^#]*\b(?:SECRET_KEY|JWT_SECRET_KEY)\s*=\s*b?['"][^'"]{3,}['"]"#),
            mk("tls-validation-disabled", "requests are sent with verify=False", r"\b(?:requests|httpx|session|client|s|http)\.[a-z]+\([^#]*\bverify\s*=\s*False\b|^\s*[A-Za-z_][A-Za-z0-9_.]*\.verify\s*=\s*False\b|\bverify\s*=\s*False\s*[,)]"),
            mk("tls-validation-disabled", "an SSL context that skips certificate checks", r"\bssl\._create_unverified_context\b|\bcert_reqs\s*=\s*(?:ssl\.)?CERT_NONE\b|\.verify_mode\s*=\s*(?:ssl\.)?CERT_NONE\b|\.check_hostname\s*=\s*False\b"),
            mk("framing-allowed", "X-Frame-Options allows framing by any site", r#"X-Frame-Options['"]\s*\]?\s*[,=:]\s*['"](?i:allowall|allow-from \*|)['"]"#),
            mk("protection-header-off", "Content-Security-Policy is set empty or lets any site frame the page", r#"Content-Security-Policy['"]\s*\]?\s*[,=:]\s*['"](?:\s*|[^'"]*frame-ancestors \*[^'"]*)['"]"#),
        ]
    })
}

fn javascript() -> &'static Vec<Pat> {
    static P: OnceLock<Vec<Pat>> = OnceLock::new();
    P.get_or_init(|| {
        let mk = |rule, what, re: &str| Pat { rule, what, re: Regex::new(re).unwrap() };
        vec![
            mk("debug-mode", "the errorhandler middleware (full stack traces to every client) is mounted", r"\.use\(\s*errorhandler\(\s*\)\s*\)"),
            mk("permissive-cors", "cors() with no options allows every site", r"\.use\(\s*cors\(\s*\)\s*\)"),
            mk("permissive-cors", "CORS allows every origin (\"*\" or true)", r#"\borigin\s*:\s*(?:['"]\*['"]|true\b)"#),
            mk("permissive-cors", "Access-Control-Allow-Origin is set to \"*\"", r#"Access-Control-Allow-Origin['"]\s*,\s*['"]\*['"]"#),
            mk("permissive-cors", "Access-Control-Allow-Origin echoes the requester's origin", r#"Access-Control-Allow-Origin['"]\s*,\s*req(?:uest)?\.(?:headers\.origin|header\(\s*['"]origin|get\(\s*['"]origin)"#),
            mk("tls-validation-disabled", "TLS certificate checks are turned off (rejectUnauthorized: false)", r"\brejectUnauthorized\s*:\s*false\b"),
            mk("tls-validation-disabled", "NODE_TLS_REJECT_UNAUTHORIZED is set to 0", r#"NODE_TLS_REJECT_UNAUTHORIZED['"]?\s*\]?\s*=\s*['"]?0"#),
            mk("framing-allowed", "X-Frame-Options allows framing by any site", r#"X-Frame-Options['"]\s*,\s*['"](?i:allowall|allow-from \*|)['"]"#),
            mk("protection-header-off", "Content-Security-Policy is set empty or lets any site frame the page", r#"Content-Security-Policy['"]\s*,\s*['"](?:\s*|[^'"]*frame-ancestors \*[^'"]*)['"]"#),
            mk("framing-allowed", "helmet's frame protection is switched off", r"\bframeguard\s*:\s*false\b"),
        ]
    })
}

/// `create_engine(url,\n    echo=True)` written over several lines: the call's first line is reported.
fn engine_echo(text: &str) -> Vec<Hit> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        let Some(c) = l.find("create_engine(").or_else(|| l.find("create_async_engine(")) else { continue };
        if l.trim_start().starts_with('#') || l.contains("echo") {
            continue; // (one line: the pattern above)
        }
        let mut depth = 0i32;
        for (j, m) in lines.iter().enumerate().skip(i).take(12) {
            let part = if j == i { &m[c..] } else { m };
            if j > i && part.split('#').next().unwrap_or("").replace(' ', "").contains("echo=True") {
                out.push(Hit { line: i as u32 + 1, column: c as u32 + 1, rule: "sensitive-log", what: "SQLAlchemy logs every statement (echo=True)" });
                break;
            }
            depth += part.matches('(').count() as i32 - part.matches(')').count() as i32;
            if depth <= 0 {
                break;
            }
        }
    }
    out
}

/// What the whole project does about CSRF, read once before files are scanned.
#[derive(Clone, Copy, Default)]
pub struct Csrf {
    /// Flask-WTF CSRFProtect / SeaSurf / FlaskForm with its token left on
    pub flask_protected: bool,
    /// signed-in state lives in a cookie session (flask session, flask-login)
    pub cookie_sessions: bool,
}

impl Csrf {
    pub fn from_sources<'a>(texts: impl Iterator<Item = &'a str>) -> Csrf {
        let (mut prot, mut flaskform, mut off, mut cookie) = (false, false, false, false);
        for t in texts {
            prot |= t.contains("CSRFProtect") || t.contains("csrf.init_app") || t.contains("SeaSurf");
            flaskform |= t.contains("FlaskForm");
            off |= t.replace(' ', "").contains("WTF_CSRF_ENABLED=False") || t.replace(' ', "").contains("'WTF_CSRF_ENABLED']=False") || t.replace(' ', "").contains("\"WTF_CSRF_ENABLED\"]=False");
            cookie |= t.contains("session[") || t.contains("flask_login") || t.contains("login_user(") || t.contains("session.get(");
        }
        Csrf { flask_protected: (prot || flaskform) && !off, cookie_sessions: cookie }
    }
}

/// Python CSRF: `@csrf_exempt` / `@csrf.exempt` views, Django settings with CsrfViewMiddleware
/// taken out, and Flask routes that take POST/PUT/PATCH/DELETE in an app whose sign-in is a
/// cookie session and that has no CSRF protection anywhere.
pub fn csrf(text: &str, project: Csrf) -> Vec<Hit> {
    let mut out = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    let django_settings = text.contains("MIDDLEWARE") && text.contains("django.middleware.");
    let flask = text.contains("flask") || text.contains("Flask") || text.contains("Blueprint");
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim();
        if t.starts_with("@csrf_exempt") || t.starts_with("@csrf.exempt") {
            // the decorators and body that follow, up to the next top-level definition
            let mut end = i + 1;
            while end < lines.len() && end < i + 40 && !(end > i + 1 && (lines[end].starts_with("def ") || lines[end].starts_with("@") || lines[end].starts_with("class "))) {
                end += 1;
            }
            let view = lines[i..end].join("\n");
            let deco: String = lines[i..end].iter().take_while(|x| x.trim().starts_with('@')).cloned().collect::<Vec<_>>().join(" ").replace(' ', "");
            // read-only: GET / HEAD only
            let safe = deco.contains("require_GET") || deco.contains("require_safe") || deco.contains("require_http_methods([\"GET\"])") || deco.contains("require_http_methods(['GET'])");
            // signed in by a header token, not the browser's cookie
            let header_auth = ["api_user", "HTTP_AUTHORIZATION", "Authorization", "authorization", "x-internal-token", "X-Internal-Token", "x-api-key", "X-API-Key", "Bearer"].iter().any(|k| view.contains(k))
                || ["_wrk_gate(", "_gate(", "token_required", "api_key_required"].iter().any(|k| view.contains(k)) && text.contains("headers.get(");
            if !safe && !header_auth {
                out.push(Hit { line: i as u32 + 1, column: 1, rule: "csrf", what: "the view is exempt from the CSRF check" });
            }
            continue;
        }
        if django_settings && t.starts_with('#') && t.contains("CsrfViewMiddleware") && !text.lines().any(|x| !x.trim().starts_with('#') && x.contains("CsrfViewMiddleware")) {
            out.push(Hit { line: i as u32 + 1, column: 1, rule: "csrf", what: "CsrfViewMiddleware is switched off for the whole site" });
            continue;
        }
        if flask && !project.flask_protected && project.cookie_sessions && t.starts_with('@') && t.contains(".route(") {
            let m = t.to_ascii_uppercase();
            let changes = ["'POST'", "\"POST\"", "'PUT'", "\"PUT\"", "'PATCH'", "\"PATCH\"", "'DELETE'", "\"DELETE\""].iter().any(|x| m.contains(x));
            // an API that signs in with a header is not driven by the browser's cookie
            let body: String = lines[i..lines.len().min(i + 25)].join("\n");
            let header_auth = body.contains("Authorization") || body.contains("api_key") || body.contains("X-API");
            // ...and the handler acts for the signed-in user (the cookie is what a forged request rides on)
            let fn_end = (i + 1..lines.len().min(i + 40)).find(|&j| j > i + 2 && (lines[j].starts_with("@") || lines[j].starts_with("def "))).unwrap_or(lines.len().min(i + 40));
            let handler = lines[i..fn_end].join("\n");
            let signed_in = ["session[", "session.get(", "current_user", "login_required", "g.user", "session.pop("].iter().any(|k| handler.contains(k));
            if changes && !header_auth && signed_in {
                out.push(Hit { line: i as u32 + 1, column: 1, rule: "csrf", what: "a state-changing route of a cookie-session app with no CSRF protection" });
            }
        }
    }
    out
}

pub fn scan(text: &str, python_file: bool) -> Vec<Hit> {
    let pats = if python_file { python() } else { javascript() };
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate() {
        if l.len() > 1000 {
            continue;
        }
        let t = l.trim_start();
        if t.starts_with('#') || t.starts_with("//") || t.starts_with('*') {
            continue;
        }
        for p in pats {
            if let Some(m) = p.re.find(l) {
                out.push(Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: p.rule, what: p.what });
                break;
            }
        }
    }
    if python_file {
        out.extend(engine_echo(text));
    }
    out.extend(echoed_origin(text));
    out.extend(cleartext(text));
    out.extend(padding_oracle(text));
    out.extend(entity_resolver(text));
    out.sort_by_key(|h| h.line);
    out.dedup_by_key(|h| h.line);
    // a trace callback set in every helper that opens the database is one setting: report its first
    let mut seen_trace = false;
    out.retain(|h| !h.what.contains("set_trace_callback") || !std::mem::replace(&mut seen_trace, true));
    out
}

/// A hand-written XML entity resolver: the code matches `<!ENTITY name SYSTEM "uri">` in a document
/// and reads the file the document names. That is XXE built by hand: whoever sends the XML picks the
/// file (`file:///etc/passwd`) and gets it back inside the parsed value.
fn entity_resolver(text: &str) -> Vec<Hit> {
    static RE: OnceLock<[Regex; 2]> = OnceLock::new();
    let [entity, read] = RE.get_or_init(|| {
        [
            Regex::new(r"(?i)<!ENTITY.{0,80}SYSTEM").unwrap(),
            Regex::new(r"\b(readFileSync|readFile|createReadStream|read_text|read_bytes)\s*\(|\bopen\s*\(").unwrap(),
        ]
    });
    static CODE: OnceLock<Regex> = OnceLock::new();
    // libxmljs with entities on, inside code kept in a string (vm.runInContext('libxml.parseXml(d, { noent: true })'))
    let in_string = CODE.get_or_init(|| Regex::new(r#"['"`][^'"`]*\bparseXml(?:String)?\s*\([^'"`]*\bnoent\s*:\s*true"#).unwrap());
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        if l.len() <= 1000 {
            if let Some(m) = in_string.find(l) {
                out.push(Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: "xxe", what: "libxmljs parses with noent: true, so the document's external entities are read" });
            }
        }
        if l.len() > 1000 || !entity.is_match(l) {
            continue;
        }
        for (j, r) in lines.iter().enumerate().skip(i + 1).take(30) {
            let t = r.trim_start();
            if t.starts_with("//") || t.starts_with('#') || t.starts_with('*') {
                continue;
            }
            if let Some(m) = read.find(r) {
                out.push(Hit { line: j as u32 + 1, column: m.start() as u32 + 1, rule: "xxe", what: "a file named by the document's own <!ENTITY … SYSTEM> is read and expanded into it" });
                break;
            }
        }
    }
    out
}

/// Output a template writes without escaping: Jinja/Django `{{ x|safe }}` or any `{{ }}`
/// inside `{% autoescape false %}`, EJS `<%- x %>`, Handlebars `{{{ x }}}`, Pug `!{x}` / `tag!= x`.
/// Layout slots (body, include, partials, yield) are the app's own markup, not data.
pub fn scan_template(text: &str) -> Vec<Hit> {
    static RE: OnceLock<[Regex; 6]> = OnceLock::new();
    let [safe, auto_on, auto_off, ejs, hbs, pug] = RE.get_or_init(|| {
        [
            Regex::new(r"\{\{[^}]*\|\s*safe\b[^}]*\}\}").unwrap(),
            Regex::new(r"\{%-?\s*autoescape\s+(?:false|off)\s*-?%\}").unwrap(),
            Regex::new(r"\{%-?\s*endautoescape\s*-?%\}").unwrap(),
            Regex::new(r"<%-\s*([A-Za-z_$][\w$.\[\]'\x22]*)").unwrap(),
            Regex::new(r"\{\{\{\s*([A-Za-z_@][\w.@]*)").unwrap(),
            Regex::new(r"!\{\s*([A-Za-z_$][\w$.]*)|^\s*[\w.#-]*!=\s*([A-Za-z_$][\w$.]*)").unwrap(),
        ]
    });
    let layout = |v: &str| {
        let v = v.trim().to_ascii_lowercase();
        let head = v.split(['.', '(', '[']).next().unwrap_or("");
        matches!(head, "include" | "body" | "partial" | "yield" | "script" | "scripts" | "style" | "styles" | "content" | "contentfor" | "block" | "blocks" | "layout" | "definecontent" | "csrf" | "csrftoken" | "csrf_token" | "nonce" | "livereload" | "json" | "jsonstringify" | "html" | "markdown" | "md" | "svg" | "icon" | "icons")
            || head.starts_with('>')
            // Django form rendering: the framework's own markup (a field's widget, its help text, errors)
            || matches!(head, "form" | "field" | "formset" | "wizard")
            || matches!(v.rsplit('.').next().unwrap_or(""), "help_text" | "label_tag" | "errors" | "non_field_errors" | "media" | "as_p" | "as_table" | "as_ul" | "as_div" | "management_form" | "widget")
    };
    let mut out = Vec::new();
    let mut off = false;
    for (i, l) in text.lines().enumerate() {
        if l.len() > 2000 {
            continue;
        }
        let mk = |m: regex::Match, what: &'static str| Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: "xss", what };
        let mut hit: Option<Hit> = None;
        if let Some(m) = safe.find(l) {
            let inner = &l[m.start() + 2..m.end() - 2];
            if !layout(inner.split('|').next().unwrap_or("")) {
                hit = Some(mk(m, "the template marks a value safe and writes it without escaping"));
            }
        }
        if let Some(m) = auto_on.find(l) {
            off = true;
            let rest = &l[m.end()..];
            if rest.contains("{{") && hit.is_none() {
                hit = Some(mk(m, "autoescaping is switched off around this output"));
            }
        } else if off && hit.is_none() {
            if let Some(p) = l.find("{{") {
                hit = Some(Hit { line: i as u32 + 1, column: p as u32 + 1, rule: "xss", what: "autoescaping is switched off around this output" });
            }
        }
        if auto_off.is_match(l) {
            off = false;
        }
        if hit.is_none() {
            for re in [ejs, hbs, pug] {
                if let Some(c) = re.captures(l) {
                    let g = c.get(1).or(c.get(2)).unwrap();
                    if !layout(g.as_str()) {
                        hit = Some(mk(c.get(0).unwrap(), "the template writes a value without escaping"));
                        break;
                    }
                }
            }
        }
        out.extend(hit);
    }
    out
}

/// A decryption failure told apart by its padding error, in a file that decrypts:
/// err.message.includes('bad decrypt'), ERR_OSSL_BAD_DECRYPT, a reply or exception that says
/// the padding was invalid, Python's `'padding' in str(e)`. CSS padding is not this.
fn padding_oracle(text: &str) -> Vec<Hit> {
    static RE: OnceLock<[Regex; 3]> = OnceLock::new();
    let [file_re, lit, code] = RE.get_or_init(|| {
        [
            Regex::new(r"(?i)decipher|decrypt|\bunpad\b|MODE_CBC|-cbc\b").unwrap(),
            Regex::new(r#"(?i)['"`/][^'"`/\n]*\b(?:bad decrypt|padding)\b[^'"`/\n]*['"`/]"#).unwrap(),
            Regex::new(r"\b(?:ERR_OSSL_BAD_DECRYPT|ERR_OSSL_EVP_BAD_DECRYPT|BAD_DECRYPT|PaddingError|BadPaddingException)\b").unwrap(),
        ]
    });
    if !file_re.is_match(text) {
        return vec![];
    }
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate() {
        if l.len() > 1000 {
            continue;
        }
        let t = l.trim_start();
        if t.starts_with('#') || t.starts_with("//") || t.starts_with('*') {
            continue;
        }
        let low = l.to_ascii_lowercase();
        if low.contains("px") || low.contains("padding:") || low.contains("padding-") || low.contains("classname") || low.contains("style") || low.contains("rem") && low.contains("padding ") {
            continue;
        }
        let decides = ["includes", "indexof", "test(", "match(", "throw", "raise", "return", "status", "json", "send", "error", "exception", "==", " in str(", " in repr(", "except"].iter().any(|w| low.contains(w));
        let m = code.find(l).or_else(|| if decides { lit.find(l) } else { None });
        if let Some(m) = m {
            out.push(Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: "padding-oracle", what: "a padding failure gets its own answer" });
        }
    }
    out
}

/// A remote service reached over plain http:// in a file that sends credentials (an API key,
/// a token, an Authorization header). Local hosts, single-label service names (a container
/// network), schema/namespace URLs and links in markup are not traffic to a remote service.
fn cleartext(text: &str) -> Vec<Hit> {
    static URL: OnceLock<Regex> = OnceLock::new();
    let url = URL.get_or_init(|| Regex::new(r#"['"`]http://([^/'"`\s?#]+)"#).unwrap());
    let creds = ["Authorization", "authorization", "api_key", "apiKey", "API_KEY", "ApiKey", "Bearer", "token", "Token", "TOKEN", "password", "PASSWORD", "secret", "SECRET"];
    if !creds.iter().any(|c| text.contains(c)) {
        return vec![];
    }
    let mut out = Vec::new();
    for (i, l) in text.lines().enumerate() {
        if l.len() > 1000 {
            continue;
        }
        let t = l.trim_start();
        if t.starts_with('#') || t.starts_with("//") || t.starts_with('*') || l.contains("href=") || l.contains("src=") || l.contains("xmlns") {
            continue;
        }
        let Some(c) = url.captures(l) else { continue };
        let host = c[1].to_ascii_lowercase();
        let h = host.split(':').next().unwrap_or("");
        if h.contains(['(', '|', '\\', '*']) {
            continue;
        }
        let local = h.is_empty() || h == "localhost" || h.ends_with(".localhost") || h.starts_with("127.") || h == "0.0.0.0" || h.starts_with("[::1]") || h.starts_with("10.") || h.starts_with("192.168.") || h.ends_with(".local") || h.ends_with(".test");
        let templated = h.starts_with("${") || h.starts_with('{');
        let schema = ["w3.org", "xmlns", "schemas.", "json-schema.org", "purl.org", "openoffice.org", "apache.org/xml", "xml.org"].iter().any(|s| h.contains(s));
        if local || schema || (!h.contains('.') && !templated) {
            continue;
        }
        let m = c.get(0).unwrap();
        out.push(Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: "cleartext-transport", what: "a remote service is reached over plain http" });
    }
    out
}

/// `origin = request.headers.get("Origin")` ... `response["Access-Control-Allow-Origin"] = origin`
/// (Python) or `const origin = req.headers.origin` ... `res.setHeader("Access-Control-Allow-Origin", origin)`:
/// the requester's origin sent back, with no allowlist check on it in the lines before.
fn echoed_origin(text: &str) -> Vec<Hit> {
    static READ: OnceLock<Regex> = OnceLock::new();
    static SET: OnceLock<Regex> = OnceLock::new();
    let read = READ.get_or_init(|| Regex::new(r#"(?:const|let|var)?\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:await\s+)?(?:req|request|ctx|ctx\.request|self\.request)\.(?:headers|META|header|get|environ)\b[^\n]*(?i:origin)"#).unwrap());
    let set = SET.get_or_init(|| Regex::new(r#"Access-Control-Allow-Origin['"]\s*\]?\s*[,=:]\s*([A-Za-z_][A-Za-z0-9_]*)\s*(?:[,;)\]]|$)"#).unwrap());
    let lines: Vec<&str> = text.lines().collect();
    let mut vars: Vec<(String, usize)> = Vec::new();
    let mut out = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        if l.len() > 1000 {
            continue;
        }
        if let Some(c) = read.captures(l) {
            vars.push((c[1].to_string(), i));
        }
        if let Some(c) = set.captures(l) {
            let v = &c[1];
            let Some(&(_, from)) = vars.iter().rev().find(|(n, at)| n == v && i - at <= 40) else { continue };
            let before = &l[..c.get(0).unwrap().start()];
            let between = (lines[from + 1..i].join("\n") + "\n" + before).to_ascii_lowercase();
            let checked = ["allow", "whitelist", "trusted", "permitted", " in (", " in [", " in {", "includes(", ".has(", "==", "match(", "test(", "endswith("].iter().any(|w| between.contains(w));
            if !checked {
                let m = c.get(1).unwrap();
                out.push(Hit { line: i as u32 + 1, column: m.start() as u32 + 1, rule: "permissive-cors", what: "Access-Control-Allow-Origin echoes the requester's origin" });
            }
        }
    }
    out
}

/// Java / Kotlin settings written in code: XML parsers left reading external entities, CORS open
/// to every site (or echoing the caller's Origin), Spring Security's CSRF check switched off.
pub fn scan_java(text: &str) -> Vec<Hit> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let factories = [
        "DocumentBuilderFactory.newInstance(", "SAXParserFactory.newInstance(", "XMLInputFactory.newInstance(", "XMLInputFactory.newFactory(",
        "TransformerFactory.newInstance(", "SchemaFactory.newInstance(", "new SAXBuilder(", "new SAXReader(", "XMLReaderFactory.createXMLReader(",
        "SAXParserFactory.newDefaultInstance(", "DocumentBuilderFactory.newDefaultInstance(",
    ];
    let hardening = [
        "disallow-doctype-decl", "FEATURE_SECURE_PROCESSING", "ACCESS_EXTERNAL_DTD", "ACCESS_EXTERNAL_STYLESHEET", "ACCESS_EXTERNAL_SCHEMA",
        "external-general-entities", "SUPPORT_DTD", "IS_SUPPORTING_EXTERNAL_ENTITIES", "load-external-dtd", "setExpandEntityReferences(false)",
    ];
    let reflects_origin = text.contains("getHeader(\"Origin\")") || text.contains("getHeader(\"origin\")") || text.contains("HttpHeaders.ORIGIN");
    // no cookie signs anyone in: nothing for another site to ride on
    let stateless = text.contains("SessionCreationPolicy.STATELESS") || text.contains("oauth2ResourceServer(") && !text.contains("formLogin(");
    for (i, l) in lines.iter().enumerate() {
        let t = l.trim_start();
        if t.starts_with("//") || t.starts_with('*') || t.starts_with("/*") || t.starts_with("import ") {
            continue;
        }
        let hit = |rule: &'static str, what: &'static str| Hit { line: i as u32 + 1, column: (l.len() - t.len()) as u32 + 1, rule, what };
        if let Some(fac) = factories.iter().find(|f| t.contains(*f)) {
            // the block the factory is made in: up to the brace that closes it
            let ind = l.len() - t.len();
            let end = (i + 1..(i + 25).min(lines.len()))
                .find(|&j| {
                    let lj = lines[j];
                    let tj = lj.trim_start();
                    tj.starts_with('}') && lj.len() - tj.len() < ind
                })
                .unwrap_or((i + 25).min(lines.len()));
            let window = lines[i..end].join("\n");
            // what the parser reads, in the next few lines: a file shipped inside the app, or a
            // string the app put together itself, carries no entities an attacker wrote
            let near = lines[i..(i + 4).min(lines.len())].join(" ");
            let own_input = ["getResourceAsStream(", "ClassPathResource(", "getResource(", "\"classpath:"].iter().any(|x| near.contains(x))
                || (near.contains("new StringReader(") && near.contains(".toString()"));
            if !own_input && !hardening.iter().any(|h| window.contains(h)) {
                out.push(hit(
                    "xxe",
                    if fac.contains("Transformer") || fac.contains("Schema") {
                        "the XML transformer is created without blocking external DTDs and stylesheets"
                    } else {
                        "the XML parser is created with DOCTYPEs and external entities still allowed"
                    },
                ));
            }
        }
        let star = t.contains("\"*\"") || t.contains("\"/.*/\"");
        if t.contains("Access-Control-Allow-Origin") && (t.contains("setHeader") || t.contains("addHeader") || t.contains("header(")) {
            let arg = t.split("Access-Control-Allow-Origin").nth(1).unwrap_or("");
            let literal = arg.trim_start_matches(['"', ' ', ',']).starts_with('"');
            if arg.contains("\"*\"") {
                out.push(hit("permissive-cors", "every site may read the responses (Access-Control-Allow-Origin: *)"));
            } else if !literal && reflects_origin {
                out.push(hit("permissive-cors", "the caller's own Origin is echoed back, so every site is allowed"));
            }
        } else if star
            && ["addAllowedOrigin(", "addAllowedOriginPattern(", "setAllowedOrigins(", "setAllowedOriginPatterns(", "allowedOrigins(", "allowedOriginPatterns("].iter().any(|m| t.contains(m))
        {
            out.push(hit("permissive-cors", "the CORS policy allows every origin"));
        } else if let Some(p) = t.find("@CrossOrigin") {
            let rest = &t[p + "@CrossOrigin".len()..];
            let open_args = !rest.starts_with('(') || !(rest.contains("origins") || rest.contains("value") || rest.starts_with("(\"")) || rest.contains("\"*\"");
            if open_args {
                out.push(hit("permissive-cors", "@CrossOrigin without origins allows every site"));
            }
        }
        let compact: String = t.chars().filter(|c| !c.is_whitespace()).collect();
        // Spring Security's own switch, or the header taken away or emptied by hand
        let by_hand = compact.contains("X-Frame-Options\"") && (compact.contains(".remove(") || ["ALLOWALL\"", ",\"\")"].iter().any(|v| compact.contains(v)));
        if (compact.contains("frameOptions") || compact.contains("FrameOptionsConfig")) && compact.contains("disable") || by_hand {
            out.push(hit("framing-allowed", "other sites may put these pages in a frame"));
        }
        if !stateless
            && (compact.contains("csrf().disable()") || compact.contains("csrf(AbstractHttpConfigurer::disable)") || compact.contains("csrf(CsrfConfigurer::disable)")
                || (compact.contains(".csrf(") && compact.contains("->") && compact.contains(".disable()")))
        {
            out.push(hit("csrf", "Spring Security's CSRF check is switched off for a cookie-session app"));
        }
    }
    out.extend(cleartext(text));
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn java_xml_cors_and_csrf_settings() {
        let src = r#"class C {
  Document a(InputStream in) throws Exception {
    return DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(in);
  }
  Document b(InputStream in) throws Exception {
    DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
    f.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
    return f.newDocumentBuilder().parse(in);
  }
  Document c() throws Exception {
    return DocumentBuilderFactory.newInstance().newDocumentBuilder()
        .parse(getClass().getResourceAsStream("/plans.xml"));
  }
  void cors(HttpServletResponse r) {
    r.setHeader("Access-Control-Allow-Origin", "*");
    config.addAllowedOriginPattern("*");
    config.addAllowedOrigin("https://app.example.com");
  }
  SecurityFilterChain chain(HttpSecurity http) throws Exception {
    return http.csrf(csrf -> csrf.disable()).build();
  }
}"#;
        let got: Vec<(u32, &str)> = scan_java(src).iter().map(|h| (h.line, h.rule)).collect();
        assert_eq!(got, vec![(3, "xxe"), (15, "permissive-cors"), (16, "permissive-cors"), (20, "csrf")]);
        // a stateless token API has no cookie session to forge requests with
        assert!(scan_java(&format!("{src}\n// SessionCreationPolicy.STATELESS")).iter().all(|h| h.rule != "csrf"));
    }

    use super::*;
    #[test]
    fn debug_and_cors_shapes() {
        let py = "app.debug = True\napp.run(host='0.0.0.0', debug=True)\nDEBUG = True\nDEBUG = env('X', default=False)\ncors = CORS(app, resources={r'/*': {'origins': '*'}})\nCORS(app)\nCORS(app, origins=['https://a.example'])\n# app.run(debug=True)\nresponse.headers['Access-Control-Allow-Origin'] = request.headers.get('Origin')\n";
        let h = scan(py, true);
        assert_eq!(h.iter().map(|x| (x.line, x.rule)).collect::<Vec<_>>(), vec![(1, "debug-mode"), (2, "debug-mode"), (3, "debug-mode"), (5, "permissive-cors"), (6, "permissive-cors"), (9, "permissive-cors")]);
        let js = "app.use(cors());\napp.use(cors({ origin: 'https://a.example' }));\napp.use(cors({ origin: true, credentials: true }));\nres.setHeader('Access-Control-Allow-Origin', req.headers.origin);\n// app.use(cors())\n";
        let h = scan(js, false);
        assert_eq!(h.iter().map(|x| x.line).collect::<Vec<_>>(), vec![1, 3, 4]);
    }
    #[test]
    fn padding_errors_told_apart() {
        let js = "const d = crypto.createDecipheriv('aes-256-cbc', key, iv);\nif (err.message.includes('bad decrypt')) {\n  throw badRequest('Confirmation envelope has invalid padding');\n}\nthrow badRequest('could not be decrypted');\nconst s = { padding: '4px' };\n";
        assert_eq!(scan(js, false).iter().map(|x| x.line).collect::<Vec<_>>(), vec![2, 3]);
        assert!(scan("const box = { padding: 8 };\nif (e.message.includes('padding')) {}\n", false).is_empty(), "no decryption in the file");
    }
    #[test]
    fn plain_http_to_a_remote_service() {
        let js = "const API_KEY = process.env.LEDGER_API_KEY;\nconst base = process.env.LEDGER_URL || 'http://ledger.partner.example.com';\nconst url = `http://${host}/v1/entries?api_key=${API_KEY}`;\nconst local = 'http://localhost:3000';\nconst svc = 'http://api:8080';\nconst ns = 'http://www.w3.org/2000/svg';\nconst safe = 'https://ledger.example.com';\n";
        assert_eq!(scan(js, false).iter().map(|x| (x.line, x.rule)).collect::<Vec<_>>(), vec![(2, "cleartext-transport"), (3, "cleartext-transport")]);
        assert!(scan("const docs = 'http://docs.example.com';\n", false).is_empty(), "no credential in the file");
    }
    #[test]
    fn secret_key_literals() {
        let py = "app.config['SECRET_KEY'] = 'Keep it secret'\napp.secret_key = b'abc123'\nSECRET_KEY = 'django-insecure-x1y2'\napp.config.update(SECRET_KEY='dev-key', DEBUG=False)\nSECRET_KEY = os.environ['SECRET_KEY']\napp.config['SECRET_KEY'] = os.urandom(24)\n";
        let h = scan(py, true);
        assert_eq!(h.iter().map(|x| (x.line, x.rule)).collect::<Vec<_>>(), vec![(1, "hardcoded-key"), (2, "hardcoded-key"), (3, "hardcoded-key"), (4, "hardcoded-key")]);
    }
    #[test]
    fn unescaped_template_output() {
        let t = "<h1>Hello, {{ name | safe }}</h1>\n{{ form.as_p }}\n{% autoescape false %}\n<p>{{ search }}</p>\n{% endautoescape %}\n<p>{{ other }}</p>\n<%- user.bio %>\n<%- include('header') %>\n<%- body %>\n{{{ comment.text }}}\n{{{ body }}}\n{{{> partial }}}\np!= message\n<%= safe %>\n{{ field.help_text|safe }}\n{{ form.username|safe }}\n";
        let h = scan_template(t);
        assert_eq!(h.iter().map(|x| x.line).collect::<Vec<_>>(), vec![1, 4, 7, 10, 13]);
    }
    #[test]
    fn tls_framing_and_an_echoed_origin() {
        let py = "r = requests.get(url, verify=False)\nctx = ssl._create_unverified_context()\nresponse['X-Frame-Options'] = 'ALLOWALL'\nresponse.headers['Content-Security-Policy'] = ''\norigin = request.headers.get('origin', '*')\nresponse['Access-Control-Allow-Origin'] = origin\norigin = request.headers.get('Origin')\nif origin in ALLOWED_ORIGINS:\n    response['Access-Control-Allow-Origin'] = origin\nresponse['X-Frame-Options'] = 'DENY'\nrequests.get(url, verify=True)\n";
        let h = scan(py, true);
        assert_eq!(h.iter().map(|x| (x.line, x.rule)).collect::<Vec<_>>(), vec![(1, "tls-validation-disabled"), (2, "tls-validation-disabled"), (3, "framing-allowed"), (4, "protection-header-off"), (6, "permissive-cors")]);
        let js = "https.request({ host, rejectUnauthorized: false });\nconst origin = req.headers.origin;\nres.setHeader('Access-Control-Allow-Origin', origin);\napp.use(helmet({ frameguard: false }));\nconst o = req.get('origin');\nif (allowed.includes(o)) res.setHeader('Access-Control-Allow-Origin', o);\n";
        let h = scan(js, false);
        assert_eq!(h.iter().map(|x| x.line).collect::<Vec<_>>(), vec![1, 3, 4]);
    }

    #[test]
    fn csrf_in_a_flask_app_without_protection() {
        let blog = "from flask import Flask, request, session\napp = Flask(__name__)\n\n@app.route('/posts', methods=['POST'])\ndef create_post():\n    save(session['user'], request.form['body'])\n    return 'ok'\n\n@app.route('/status', methods=['POST'])\ndef status():\n    return 'ok'\n";
        let open = Csrf::from_sources([blog].into_iter());
        assert_eq!(csrf(blog, open).iter().map(|h| h.line).collect::<Vec<_>>(), vec![4]);
        let guarded = Csrf::from_sources([blog, "csrf = CSRFProtect(app)"].into_iter());
        assert!(csrf(blog, guarded).is_empty());
    }
}
