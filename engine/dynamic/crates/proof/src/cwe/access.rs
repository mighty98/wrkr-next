//! CWE entries for authentication, authorization, rate limiting, and mass assignment.
//! CWE-287: Improper Authentication
//! CWE-306: Missing Authentication for Critical Function
//! CWE-307: Improper Restriction of Excessive Authentication Attempts
//! CWE-639: Authorization Bypass Through User-Controlled Key
//! CWE-915: Improperly Controlled Modification of Dynamically-Determined Object Attributes

use super::{CweCategory, CweEntry};
use crate::seeds::SeedValue;

pub fn entries() -> Vec<CweEntry> {
    vec![
        CweEntry {
            id: 287,
            name: "Improper Authentication",
            category: CweCategory::AccessControl,
            sinks: &[
                "verify", "decode", "sign", "jwt", "jsonwebtoken",
                "authenticate", "validate_token", "check_auth",
            ],
            attack_inputs: auth_attacks,
        },
        CweEntry {
            id: 306,
            name: "Missing Authentication for Critical Function",
            category: CweCategory::AccessControl,
            sinks: &[
                "route", "handler", "endpoint", "middleware",
                "auth", "protect", "guard", "require_auth",
            ],
            attack_inputs: missing_auth_attacks,
        },
        CweEntry {
            id: 307,
            name: "Improper Restriction of Excessive Authentication Attempts",
            category: CweCategory::AccessControl,
            sinks: &[
                "login", "authenticate", "sign_in", "signin",
                "password", "rate_limit", "throttle",
            ],
            attack_inputs: rate_limit_attacks,
        },
        CweEntry {
            id: 639,
            name: "Authorization Bypass Through User-Controlled Key",
            category: CweCategory::AccessControl,
            sinks: &[
                "params", "query", "id", "user_id", "uid",
                "find_by_id", "get_by_id", "fetch",
            ],
            attack_inputs: idor_attacks,
        },
        CweEntry {
            id: 915,
            name: "Improperly Controlled Modification of Dynamically-Determined Object Attributes",
            category: CweCategory::AccessControl,
            sinks: &[
                "assign", "spread", "update", "create",
                "req.body", "request.data", "Object.assign",
            ],
            attack_inputs: mass_assignment_attacks,
        },
    ]
}

fn auth_attacks() -> Vec<SeedValue> {
    // JWT none-algorithm, empty token, expired token, tampered claims (CWE-287)
    vec![
        // JWT with alg:none - base64 of {"alg":"none","typ":"JWT"}.{"sub":"1234567890","role":"admin"}.
        SeedValue::String("eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6ImFkbWluIn0.".into()),
        SeedValue::String("eyJhbGciOiJub25lIiwidHlwIjoiSnd0In0.eyJzdWIiOiIxMjM0NTY3ODkwIiwicm9sZSI6ImFkbWluIn0.".into()),
        SeedValue::String(String::new()),
        SeedValue::String("No authentication token".into()),
        SeedValue::String("Bearer ".into()),
        SeedValue::String("Bearer null".into()),
        SeedValue::String("Bearer undefined".into()),
        SeedValue::String("Bearer invalid".into()),
        // Expired-looking JWT (exp in past)
        SeedValue::String("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwiZXhwIjoxNjAwMDAwMDAwfQ.x".into()),
    ]
}

fn missing_auth_attacks() -> Vec<SeedValue> {
    // CWE-306: Missing auth - empty/missing token indicators
    vec![
        SeedValue::String("No authentication token".into()),
        SeedValue::String(String::new()),
        SeedValue::String("(no auth header)".into()),
        SeedValue::String("Authorization: ".into()),
    ]
}

fn rate_limit_attacks() -> Vec<SeedValue> {
    // CWE-307: Rapid repetition markers, IP rotation signals
    vec![
        SeedValue::String("Rapid repeated login attempts".into()),
        SeedValue::String("Brute force attempt detected".into()),
        SeedValue::String("X-Forwarded-For: 127.0.0.1".into()),
        SeedValue::String("X-Real-IP: 10.0.0.1".into()),
        SeedValue::String("X-Originating-IP: 192.168.1.1".into()),
        SeedValue::String("X-Client-IP: 172.16.0.1".into()),
        SeedValue::String("X-Cluster-Client-IP: 127.0.0.1".into()),
    ]
}

fn idor_attacks() -> Vec<SeedValue> {
    // CWE-639: OTHER_USER_ID, sequential IDs, UUIDs from different users
    vec![
        SeedValue::String("id=OTHER_USER_ID".into()),
        SeedValue::String("id=1".into()),
        SeedValue::String("id=2".into()),
        SeedValue::String("id=0".into()),
        SeedValue::String("user_id=1".into()),
        SeedValue::String("user_id=2".into()),
        SeedValue::String("uid=1".into()),
        SeedValue::String("uid=2".into()),
        SeedValue::String("id=00000000-0000-0000-0000-000000000001".into()),
        SeedValue::String("id=ffffffff-ffff-ffff-ffff-ffffffffffff".into()),
        SeedValue::String("user_id=00000000-0000-0000-0000-000000000002".into()),
    ]
}

fn mass_assignment_attacks() -> Vec<SeedValue> {
    // CWE-915: role escalation, admin flag, verified flag
    vec![
        SeedValue::String(r#"{"role": "admin", "is_admin": true}"#.into()),
        SeedValue::String(r#"{"role": "admin", "is_admin": true, "verified": true}"#.into()),
        SeedValue::String(r#"{"is_admin": true}"#.into()),
        SeedValue::String(r#"{"role": "administrator"}"#.into()),
        SeedValue::String(r#"{"verified": true}"#.into()),
        SeedValue::String(r#"{"permissions": ["admin", "write", "delete"]}"#.into()),
        SeedValue::String(r#"{"__proto__": {"isAdmin": true}}"#.into()),
        SeedValue::String(r#"{"role": "superuser", "is_superuser": true}"#.into()),
    ]
}
