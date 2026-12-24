//! Spring Boot / Quarkus / Micronaut application settings (`application*.yml`, `.yaml`,
//! `.properties`, `bootstrap*.yml`) that open the app up when it ships: session cookies
//! without HttpOnly or Secure, secrets written into the file (or as the `${ENV:default}`
//! fallback used whenever the variable is unset), sessions and tokens that live for days,
//! management endpoints and consoles exposed, stack traces in error pages, DEBUG logging.
//! YAML keys are flattened by indentation (`server.servlet.session.cookie.http-only`).

use crate::exposure::Hit;

/// Is this one of the app's own settings files?
pub fn is_app_config(rel: &str) -> bool {
    let name = rel.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    let stem_ok = name.starts_with("application") || name.starts_with("bootstrap");
    let ext_ok = name.ends_with(".yml") || name.ends_with(".yaml") || name.ends_with(".properties");
    // test profiles run nowhere real
    stem_ok && ext_ok && !name.contains("-test") && !rel.contains("/test/") && !rel.contains("src/test")
}

/// (line, dotted key, raw value) for every setting with a value.
fn entries(text: &str, yaml: bool) -> Vec<(u32, String, String)> {
    let mut out = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    for (i, raw) in text.lines().enumerate() {
        let l = raw.trim_end();
        let t = l.trim_start();
        if t.is_empty() || t.starts_with('#') || t.starts_with('!') || t == "---" {
            if t == "---" {
                stack.clear();
            }
            continue;
        }
        if !yaml {
            let Some(p) = t.find(['=', ':']) else { continue };
            out.push((i as u32 + 1, t[..p].trim().to_string(), t[p + 1..].trim().to_string()));
            continue;
        }
        if t.starts_with("- ") {
            continue;
        }
        let indent = l.len() - t.len();
        let Some(p) = t.find(':') else { continue };
        let key = t[..p].trim().trim_matches(['"', '\'']).to_string();
        let val = t[p + 1..].trim();
        let val = match val.find(" #") {
            Some(c) => val[..c].trim(),
            None => val,
        };
        while stack.last().map_or(false, |(d, _)| *d >= indent) {
            stack.pop();
        }
        let full = stack.iter().map(|(_, k)| k.as_str()).chain(std::iter::once(key.as_str())).collect::<Vec<_>>().join(".");
        if let Some(inline) = val.strip_prefix('{').and_then(|v| v.strip_suffix('}')) {
            // `cookie: { http-only: true, secure: false }`
            for (k, v) in inline.split(',').filter_map(|p| p.split_once(':')) {
                out.push((i as u32 + 1, format!("{full}.{}", k.trim()), v.trim().to_string()));
            }
        } else if val.is_empty() {
            stack.push((indent, key));
        } else {
            out.push((i as u32 + 1, full, val.to_string()));
        }
    }
    out
}

/// The value the app gets when nothing overrides it: `${X:default}` gives `default`, `${X}` gives nothing.
fn effective(v: &str) -> Option<String> {
    let v = v.trim().trim_matches(['"', '\'']);
    if let Some(inner) = v.strip_prefix("${").and_then(|r| r.strip_suffix('}')) {
        return inner.split_once(':').map(|(_, d)| d.trim().trim_matches(['"', '\'']).to_string()).filter(|d| !d.is_empty());
    }
    Some(v.to_string())
}

/// A duration in seconds: `12h`, `30d`, `PT12H`, `2592000` (seconds unless the key says minutes/ms).
fn seconds(key: &str, v: &str) -> Option<u64> {
    let v = v.trim().to_ascii_lowercase();
    let k = key.to_ascii_lowercase();
    if let Some(iso) = v.strip_prefix("pt") {
        let (n, u) = iso.split_at(iso.len().saturating_sub(1));
        let n: u64 = n.parse().ok()?;
        return Some(match u { "h" => n * 3600, "m" => n * 60, "s" => n, _ => return None });
    }
    let digits: String = v.chars().take_while(|c| c.is_ascii_digit()).collect();
    let n: u64 = digits.parse().ok()?;
    let unit = &v[digits.len()..];
    Some(match unit {
        "d" => n * 86400,
        "h" => n * 3600,
        "m" => n * 60,
        "s" => n,
        "ms" => n / 1000,
        "" if k.contains("minute") => n * 60,
        "" if k.contains("hour") => n * 3600,
        "" if k.ends_with("ms") || k.contains("millis") => n / 1000,
        "" => n,
        _ => return None,
    })
}

pub fn scan(rel: &str, text: &str) -> Vec<Hit> {
    let yaml = !rel.to_ascii_lowercase().ends_with(".properties");
    let mut out = Vec::new();
    for (line, key, raw) in entries(text, yaml) {
        let k = key.to_ascii_lowercase();
        let last = k.rsplit('.').next().unwrap_or(&k).replace('_', "-");
        let val = effective(&raw);
        let v = val.clone().unwrap_or_default().to_ascii_lowercase();
        let hit = |rule: &'static str, what: &'static str| Hit { line, column: 1, rule, what };
        let cookie = k.contains("cookie");
        if cookie && (last == "http-only" || last == "httponly") && v == "false" {
            out.push(hit("cookie-no-httponly", "the session cookie is readable by scripts (http-only: false)"));
        } else if cookie && last == "secure" && v == "false" {
            out.push(hit("insecure-cookie", "the session cookie is sent over plain HTTP (secure: false)"));
        } else if (k.contains("session") && (last == "timeout" || last.contains("ttl") || last.contains("max-age") || last.contains("lifetime")))
            || ((k.contains("jwt") || k.contains("token")) && (last.contains("expir") || last.contains("validity") || last.contains("ttl") || last.contains("lifetime")))
        {
            if let Some(s) = val.as_deref().and_then(|x| seconds(&k, x)) {
                if s >= 12 * 3600 {
                    out.push(hit("long-session", "a session or token stays valid for 12 hours or more"));
                }
            }
        } else if k.contains("management.endpoints.web.exposure.include") || (k.ends_with("exposure.include") && k.contains("endpoint")) {
            let risky = ["*", "env", "heapdump", "threaddump", "configprops", "beans", "mappings", "shutdown", "loggers", "jolokia", "logfile"];
            if v.split(',').map(|x| x.trim().trim_matches(['"', '\''])).any(|x| risky.contains(&x)) {
                out.push(hit("debug-endpoint", "management endpoints that expose settings, memory or shutdown are open"));
            }
        } else if (k.ends_with("h2.console.enabled") || k.ends_with("devtools.remote.secret") || k == "quarkus.dev-ui.always-include") && v != "false" && !v.is_empty() {
            out.push(hit("debug-endpoint", "a development console is switched on"));
        } else if (k.ends_with("error.include-stacktrace") || k.ends_with("error.include-exception")) && (v == "always" || v == "true" || v == "on-param") {
            out.push(hit("debug-mode", "error pages include the stack trace"));
        } else if (k == "logging.level.root" || k == "quarkus.log.level") && (v == "debug" || v == "trace") {
            out.push(hit("debug-mode", "every log line at DEBUG, with request and query details"));
        } else if is_secret_key(&last, &k) {
            if let Some(s) = val {
                let plain = !s.is_empty() && !s.starts_with("${") && !s.starts_with("ENC(") && !s.starts_with("{cipher}") && s.len() >= 4;
                if plain && !matches!(s.to_ascii_lowercase().as_str(), "true" | "false" | "none" | "null" | "changeit") {
                    out.push(hit("hardcoded-secret", "a secret is written into the settings file (or is the fallback when the variable is unset)"));
                }
            }
        }
    }
    out
}

fn is_secret_key(last: &str, full: &str) -> bool {
    let words = ["password", "passwd", "secret", "api-key", "apikey", "token", "signing-key", "private-key", "credentials", "client-secret", "access-key", "encryption-key"];
    let not = ["url", "uri", "header", "name", "expir", "validity", "ttl", "length", "timeout", "encoder", "policy", "path", "file", "enabled", "type", "algorithm", "issuer", "prefix", "cookie"];
    words.iter().any(|w| last.contains(w)) && !not.iter().any(|n| last.contains(n)) && !full.contains("password-policy")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spring_yaml_settings() {
        let y = "server:\n  servlet:\n    session:\n      timeout: 30d\n      cookie:\n        http-only: false\n        secure: ${COOKIE_SECURE:false}\nmanagement:\n  endpoints:\n    web:\n      exposure:\n        include: \"*\"\napp:\n  jwt:\n    secret: ${JWT_SECRET:dev-only-change-me}\n    expiration-ms: 3600000\n  api-key: ${API_KEY}\nspring:\n  datasource:\n    password: 123456\n";
        let got: Vec<(u32, &str)> = scan("src/main/resources/application.yml", y).iter().map(|h| (h.line, h.rule)).collect();
        assert_eq!(got, vec![(4, "long-session"), (6, "cookie-no-httponly"), (7, "insecure-cookie"), (12, "debug-endpoint"), (15, "hardcoded-secret"), (20, "hardcoded-secret")]);
    }

    #[test]
    fn properties_and_test_profiles() {
        let p = "spring.h2.console.enabled=true\nlogging.level.root=DEBUG\nserver.error.include-stacktrace=never\ndb.password=${DB_PASSWORD}\n";
        let got: Vec<(u32, &str)> = scan("application.properties", p).iter().map(|h| (h.line, h.rule)).collect();
        assert_eq!(got, vec![(1, "debug-endpoint"), (2, "debug-mode")]);
        assert!(!is_app_config("src/test/resources/application.yml"));
        assert!(is_app_config("src/main/resources/application-prod.yml"));
    }
}
