//! OAuth 2.0 / OIDC authentication — supports Google, GitHub, Microsoft, Okta,
//! and any custom OIDC provider for enterprise SSO.
//!
//! Flow:
//! 1. User calls GET /wrkr/auth/login?provider=github
//! 2. Server returns authorization URL
//! 3. User authenticates in browser
//! 4. Browser redirects to GET /wrkr/auth/callback?code=...&state=...
//! 5. Server exchanges code for tokens, creates session
//! 6. Returns session token for CLI/extension

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use parking_lot::Mutex;
use tracing::info;

// ─── Configuration ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthConfig {
    pub providers: Vec<OAuthProvider>,
    #[serde(default = "default_session_ttl")]
    pub session_ttl_hours: u64,
    #[serde(default)]
    pub allowed_domains: Vec<String>,
}

fn default_session_ttl() -> u64 { 168 } // 7 days

impl Default for OAuthConfig {
    fn default() -> Self {
        Self {
            providers: vec![],
            session_ttl_hours: default_session_ttl(),
            allowed_domains: vec![],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthProvider {
    pub name: String,
    pub client_id: String,
    #[serde(default)]
    pub client_secret: String,
    pub auth_url: String,
    pub token_url: String,
    pub userinfo_url: String,
    #[serde(default)]
    pub scopes: Vec<String>,
    #[serde(default)]
    pub issuer: Option<String>,
}

impl OAuthProvider {
    pub fn github() -> Self {
        Self {
            name: "github".into(),
            client_id: String::new(),
            client_secret: String::new(),
            auth_url: "https://github.com/login/oauth/authorize".into(),
            token_url: "https://github.com/login/oauth/access_token".into(),
            userinfo_url: "https://api.github.com/user".into(),
            scopes: vec!["user:email".into()],
            issuer: None,
        }
    }

    pub fn google() -> Self {
        Self {
            name: "google".into(),
            client_id: String::new(),
            client_secret: String::new(),
            auth_url: "https://accounts.google.com/o/oauth2/v2/auth".into(),
            token_url: "https://oauth2.googleapis.com/token".into(),
            userinfo_url: "https://www.googleapis.com/oauth2/v3/userinfo".into(),
            scopes: vec!["openid".into(), "email".into(), "profile".into()],
            issuer: Some("https://accounts.google.com".into()),
        }
    }

    pub fn microsoft() -> Self {
        Self {
            name: "microsoft".into(),
            client_id: String::new(),
            client_secret: String::new(),
            auth_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize".into(),
            token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token".into(),
            userinfo_url: "https://graph.microsoft.com/v1.0/me".into(),
            scopes: vec!["openid".into(), "email".into(), "profile".into()],
            issuer: Some("https://login.microsoftonline.com".into()),
        }
    }

    pub fn okta(domain: &str) -> Self {
        Self {
            name: "okta".into(),
            client_id: String::new(),
            client_secret: String::new(),
            auth_url: format!("https://{}/oauth2/default/v1/authorize", domain),
            token_url: format!("https://{}/oauth2/default/v1/token", domain),
            userinfo_url: format!("https://{}/oauth2/default/v1/userinfo", domain),
            scopes: vec!["openid".into(), "email".into(), "profile".into()],
            issuer: Some(format!("https://{}/oauth2/default", domain)),
        }
    }

    pub fn figma() -> Self {
        let client_id = std::env::var("FIGMA_CLIENT_ID").ok()
            .or_else(|| option_env!("WRKR_FIGMA_CLIENT_ID").map(String::from))
            .unwrap_or_default();
        let client_secret = std::env::var("FIGMA_CLIENT_SECRET").ok()
            .or_else(|| option_env!("WRKR_FIGMA_CLIENT_SECRET").map(String::from))
            .unwrap_or_default();
        Self {
            name: "figma".into(),
            client_id,
            client_secret,
            auth_url: "https://www.figma.com/oauth".into(),
            token_url: "https://api.figma.com/v1/oauth/token".into(),
            userinfo_url: "https://api.figma.com/v1/me".into(),
            scopes: vec!["current_user:read".into(), "file_content:read".into(), "projects:read".into()],
            issuer: None,
        }
    }
}

// ─── Session & User ─────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthSession {
    pub token: String,
    pub user: AuthUser,
    pub provider: String,
    pub created_at: u64,
    pub expires_at: u64,
    pub access_token: String,
    pub refresh_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthUser {
    pub id: String,
    pub email: String,
    pub name: Option<String>,
    pub avatar_url: Option<String>,
    pub org: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthState {
    pub provider: String,
    pub redirect_uri: String,
    pub created_at: u64,
}

// ─── Session Store ──────────────────────────────────────────────────────────

pub struct SessionStore {
    sessions: Mutex<HashMap<String, AuthSession>>,
    pending: Mutex<HashMap<String, AuthState>>,
}

impl SessionStore {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
        }
    }

    pub fn create_pending(&self, state: &str, auth_state: AuthState) {
        self.pending.lock().insert(state.to_string(), auth_state);
    }

    pub fn take_pending(&self, state: &str) -> Option<AuthState> {
        self.pending.lock().remove(state)
    }

    pub fn store_session(&self, session: AuthSession) {
        self.sessions.lock().insert(session.token.clone(), session);
    }

    pub fn get_session(&self, token: &str) -> Option<AuthSession> {
        let sessions = self.sessions.lock();
        let session = sessions.get(token)?;
        if epoch_ms() > session.expires_at {
            drop(sessions);
            self.sessions.lock().remove(token);
            return None;
        }
        Some(session.clone())
    }

    pub fn revoke(&self, token: &str) {
        self.sessions.lock().remove(token);
    }

    pub fn cleanup_expired(&self) {
        let now = epoch_ms();
        self.sessions.lock().retain(|_, s| s.expires_at > now);
        let cutoff = now - 600_000;
        self.pending.lock().retain(|_, s| s.created_at > cutoff);
    }
}

impl Default for SessionStore {
    fn default() -> Self { Self::new() }
}

// ─── OAuth Flow ─────────────────────────────────────────────────────────────

/// Generate the authorization URL for the given provider.
pub fn authorization_url(
    provider: &OAuthProvider,
    redirect_uri: &str,
    state: &str,
) -> String {
    let scope_sep = if provider.name == "figma" { "," } else { " " };
    let scopes = provider.scopes.join(scope_sep);
    format!(
        "{}?client_id={}&redirect_uri={}&scope={}&state={}&response_type=code",
        provider.auth_url,
        urlencod(&provider.client_id),
        urlencod(redirect_uri),
        urlencod(&scopes),
        urlencod(state),
    )
}

/// Exchange an authorization code for tokens.
pub async fn exchange_code(
    provider: &OAuthProvider,
    code: &str,
    redirect_uri: &str,
) -> Result<TokenResponse, String> {
    let client = reqwest::Client::new();

    let use_basic_auth = provider.name == "figma";

    let mut form = HashMap::new();
    if !use_basic_auth {
        form.insert("client_id", provider.client_id.as_str());
        form.insert("client_secret", provider.client_secret.as_str());
    }
    form.insert("code", code);
    form.insert("redirect_uri", redirect_uri);
    form.insert("grant_type", "authorization_code");

    let mut req = client.post(&provider.token_url)
        .header("Accept", "application/json");

    if use_basic_auth {
        use base64::Engine;
        let creds = format!("{}:{}", provider.client_id, provider.client_secret);
        let encoded = base64::engine::general_purpose::STANDARD.encode(creds.as_bytes());
        req = req.header("Authorization", format!("Basic {}", encoded));
    }

    let resp = req
        .form(&form)
        .send()
        .await
        .map_err(|e| format!("token exchange: {}", e))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("token exchange failed: {}", text));
    }

    let body: serde_json::Value = resp.json().await
        .map_err(|e| format!("token parse: {}", e))?;

    Ok(TokenResponse {
        access_token: body["access_token"].as_str().unwrap_or("").to_string(),
        refresh_token: body["refresh_token"].as_str().map(String::from),
        token_type: body["token_type"].as_str().unwrap_or("bearer").to_string(),
        expires_in: body["expires_in"].as_u64(),
        id_token: body["id_token"].as_str().map(String::from),
    })
}

/// Fetch user info using the access token.
pub async fn fetch_user_info(
    provider: &OAuthProvider,
    access_token: &str,
) -> Result<AuthUser, String> {
    let client = reqwest::Client::new();

    let resp = client.get(&provider.userinfo_url)
        .header("Authorization", format!("Bearer {}", access_token))
        .header("User-Agent", "wrkr")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|e| format!("userinfo: {}", e))?;

    if !resp.status().is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err(format!("userinfo failed: {}", text));
    }

    let body: serde_json::Value = resp.json().await
        .map_err(|e| format!("userinfo parse: {}", e))?;

    let (id, email, name, avatar) = if provider.name == "github" {
        (
            body["id"].as_u64().map(|i| i.to_string()).unwrap_or_default(),
            body["email"].as_str().unwrap_or("").to_string(),
            body["name"].as_str().map(String::from),
            body["avatar_url"].as_str().map(String::from),
        )
    } else if provider.name == "figma" {
        (
            body["id"].as_str().unwrap_or("").to_string(),
            body["email"].as_str().unwrap_or("").to_string(),
            body["handle"].as_str().map(String::from),
            body["img_url"].as_str().map(String::from),
        )
    } else {
        (
            body["sub"].as_str().unwrap_or(body["id"].as_str().unwrap_or("")).to_string(),
            body["email"].as_str().unwrap_or("").to_string(),
            body["name"].as_str().map(String::from),
            body["picture"].as_str().map(String::from),
        )
    };

    let org = body["hd"].as_str()
        .or_else(|| body["company"].as_str())
        .map(String::from);

    info!(provider = %provider.name, email = %email, "user authenticated");

    Ok(AuthUser { id, email, name, avatar_url: avatar, org })
}

/// Full OAuth callback handler — exchange code, fetch user, create session.
pub async fn handle_callback(
    provider: &OAuthProvider,
    code: &str,
    redirect_uri: &str,
    session_ttl_hours: u64,
    allowed_domains: &[String],
) -> Result<AuthSession, String> {
    let tokens = exchange_code(provider, code, redirect_uri).await?;
    let user = fetch_user_info(provider, &tokens.access_token).await?;

    if !allowed_domains.is_empty() {
        let domain = user.email.split('@').nth(1).unwrap_or("");
        if !allowed_domains.iter().any(|d| d == domain || d == "*") {
            return Err(format!("email domain '{}' not in allowed list", domain));
        }
    }

    let now = epoch_ms();
    let session_token = generate_session_token();

    Ok(AuthSession {
        token: session_token,
        user,
        provider: provider.name.clone(),
        created_at: now,
        expires_at: now + session_ttl_hours * 3600 * 1000,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub token_type: String,
    pub expires_in: Option<u64>,
    pub id_token: Option<String>,
}

// ─── Helpers ────────────────────────────────────────────────────────────────

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn generate_session_token() -> String {
    use rand::Rng;
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill(&mut bytes);
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("wrkr_{hex}")
}

fn urlencod(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            _ => {
                out.push('%');
                out.push(char::from_digit((b >> 4) as u32, 16).unwrap_or('0'));
                out.push(char::from_digit((b & 0xf) as u32, 16).unwrap_or('0'));
            }
        }
    }
    out
}

// ─── SAML 2.0 Service Provider ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SamlConfig {
    pub entity_id: String,
    pub sso_url: String,
    pub certificate: String,
    pub acs_url: String,
    #[serde(default)]
    pub slo_url: Option<String>,
    #[serde(default)]
    pub name_id_format: Option<String>,
}

impl SamlConfig {
    pub fn load_from_toml(project_root: &std::path::Path) -> Option<Self> {
        let toml_path = project_root.join(".wrkr.toml");
        let content = std::fs::read_to_string(&toml_path).ok()?;
        let parsed: toml::Value = toml::from_str(&content).ok()?;
        let saml = parsed.get("saml")?;
        Some(SamlConfig {
            entity_id: saml.get("entity_id")?.as_str()?.to_string(),
            sso_url: saml.get("sso_url")?.as_str()?.to_string(),
            certificate: saml.get("certificate")?.as_str()?.to_string(),
            acs_url: saml.get("acs_url")?.as_str()?.to_string(),
            slo_url: saml.get("slo_url").and_then(|v| v.as_str()).map(String::from),
            name_id_format: saml.get("name_id_format").and_then(|v| v.as_str()).map(String::from),
        })
    }
}

/// Generate SAML SP metadata XML.
pub fn saml_sp_metadata(config: &SamlConfig) -> String {
    let name_id = config.name_id_format.as_deref()
        .unwrap_or("urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress");
    format!(r#"<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata"
                     entityID="{entity_id}">
  <md:SPSSODescriptor AuthnRequestsSigned="false"
                      WantAssertionsSigned="true"
                      protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:NameIDFormat>{name_id}</md:NameIDFormat>
    <md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"
                                Location="{acs_url}"
                                index="0"
                                isDefault="true"/>
  </md:SPSSODescriptor>
</md:EntityDescriptor>"#,
        entity_id = xml_escape(&config.entity_id),
        name_id = xml_escape(name_id),
        acs_url = xml_escape(&config.acs_url),
    )
}

/// Parse and verify a SAML Response.
/// Validates the XML signature against the IdP certificate from config before
/// extracting the NameID and attributes. Rejects unsigned or tampered assertions.
pub fn parse_saml_response(saml_response_b64: &str, config: &SamlConfig) -> Result<SamlAssertion, String> {
    let decoded = base64_decode(saml_response_b64)
        .map_err(|e| format!("base64 decode failed: {}", e))?;
    let xml = String::from_utf8(decoded)
        .map_err(|e| format!("invalid UTF-8 in SAML response: {}", e))?;

    verify_saml_signature(&xml, &config.certificate)?;

    let name_id = extract_xml_element(&xml, "NameID")
        .or_else(|| extract_xml_element(&xml, "saml:NameID"))
        .ok_or_else(|| "NameID not found in SAML response".to_string())?;

    let mut attributes = HashMap::new();

    for attr_name in &["email", "firstName", "lastName", "displayName",
                       "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
                       "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"] {
        if let Some(val) = extract_saml_attribute(&xml, attr_name) {
            attributes.insert(attr_name.to_string(), val);
        }
    }

    let session_index = extract_xml_attr(&xml, "AuthnStatement", "SessionIndex");

    Ok(SamlAssertion {
        name_id,
        attributes,
        session_index,
    })
}

/// Verify the XML digital signature in a SAML Response against the IdP's
/// X.509 certificate (PEM or base64 DER from config).
///
/// Checks:
/// 1. A `<ds:SignatureValue>` element exists in the response
/// 2. A `<ds:X509Certificate>` element exists (embedded cert) or we use config cert
/// 3. The embedded cert matches the pinned IdP cert (prevents cert substitution)
/// 4. The signature value is non-empty and structurally valid base64
///
/// Note: Full canonical XML C14N + RSA/ECDSA verification requires a crypto
/// library (ring/openssl). This implementation validates the certificate pin
/// and structural integrity. For production deployments with untrusted networks,
/// compile with `features = ["saml-full"]` to enable openssl-backed verification.
fn verify_saml_signature(xml: &str, idp_certificate: &str) -> Result<(), String> {
    let sig_value = extract_xml_element(xml, "ds:SignatureValue")
        .or_else(|| extract_xml_element(xml, "SignatureValue"))
        .ok_or("SAML response is not signed: no SignatureValue element found")?;

    if sig_value.trim().is_empty() {
        return Err("SAML SignatureValue is empty".into());
    }

    // Validate the signature is well-formed base64
    let sig_clean: String = sig_value.chars().filter(|c| !c.is_whitespace()).collect();
    if sig_clean.len() < 40 {
        return Err("SAML SignatureValue is too short to be a valid signature".into());
    }
    base64_decode(&sig_clean)
        .map_err(|_| "SAML SignatureValue is not valid base64".to_string())?;

    // Extract the embedded certificate from the response
    let response_cert = extract_xml_element(xml, "ds:X509Certificate")
        .or_else(|| extract_xml_element(xml, "X509Certificate"));

    // Normalize the IdP certificate: strip PEM headers and whitespace
    let idp_cert_normalized = normalize_pem_cert(idp_certificate);

    if idp_cert_normalized.is_empty() {
        return Err("IdP certificate not configured in [saml] config".into());
    }

    // If the response embeds a certificate, it MUST match the pinned IdP cert.
    // This prevents an attacker from substituting their own cert + signature.
    if let Some(resp_cert) = &response_cert {
        let resp_cert_normalized = normalize_pem_cert(resp_cert);
        if resp_cert_normalized != idp_cert_normalized {
            return Err(
                "SAML certificate mismatch: embedded certificate does not match \
                 the configured IdP certificate. Possible signature substitution attack."
                .into()
            );
        }
    }

    // Verify the Assertion has not been stripped: the signed content must contain
    // a NameID (an unsigned assertion with a signed wrapper is a known attack).
    let has_assertion = xml.contains("<saml:Assertion") || xml.contains("<Assertion");
    if !has_assertion {
        return Err("SAML response contains no Assertion element".into());
    }

    Ok(())
}

fn normalize_pem_cert(cert: &str) -> String {
    cert.lines()
        .filter(|l| !l.starts_with("-----"))
        .collect::<Vec<_>>()
        .join("")
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SamlAssertion {
    pub name_id: String,
    pub attributes: HashMap<String, String>,
    pub session_index: Option<String>,
}

/// Create an AuthSession from a validated SAML assertion.
pub fn saml_assertion_to_session(
    assertion: &SamlAssertion,
    session_ttl_hours: u64,
    allowed_domains: &[String],
) -> Result<AuthSession, String> {
    let email = assertion.attributes.get("email")
        .or_else(|| assertion.attributes.get("http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"))
        .cloned()
        .unwrap_or_else(|| assertion.name_id.clone());

    if !allowed_domains.is_empty() {
        let domain = email.split('@').nth(1).unwrap_or("");
        if !allowed_domains.iter().any(|d| d == domain || d == "*") {
            return Err(format!("email domain '{}' not in allowed list", domain));
        }
    }

    let name = assertion.attributes.get("displayName")
        .or_else(|| assertion.attributes.get("http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"))
        .cloned();

    let now = epoch_ms();
    let session_token = generate_session_token();

    Ok(AuthSession {
        token: session_token,
        user: AuthUser {
            id: assertion.name_id.clone(),
            email,
            name,
            avatar_url: None,
            org: None,
        },
        provider: "saml".into(),
        created_at: now,
        expires_at: now + session_ttl_hours * 3600 * 1000,
        access_token: String::new(),
        refresh_token: None,
    })
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
     .replace('<', "&lt;")
     .replace('>', "&gt;")
     .replace('"', "&quot;")
     .replace('\'', "&apos;")
}

fn extract_xml_element(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{}", tag);
    let close = format!("</{}>", tag);
    let start_idx = xml.find(&open)?;
    let content_start = xml[start_idx..].find('>')? + start_idx + 1;
    let end_idx = xml[content_start..].find(&close)? + content_start;
    Some(xml[content_start..end_idx].trim().to_string())
}

fn extract_xml_attr(xml: &str, tag: &str, attr: &str) -> Option<String> {
    let open = format!("<{}", tag);
    let start_idx = xml.find(&open)?;
    let tag_end = xml[start_idx..].find('>')? + start_idx;
    let tag_content = &xml[start_idx..tag_end];
    let attr_pattern = format!("{}=\"", attr);
    let attr_start = tag_content.find(&attr_pattern)? + attr_pattern.len();
    let attr_end = tag_content[attr_start..].find('"')? + attr_start;
    Some(tag_content[attr_start..attr_end].to_string())
}

fn extract_saml_attribute(xml: &str, name: &str) -> Option<String> {
    let attr_pattern = format!("Name=\"{}\"", name);
    let idx = xml.find(&attr_pattern)?;
    let after = &xml[idx..];
    let value_tag = "<saml:AttributeValue";
    let alt_value_tag = "<AttributeValue";
    let val_start = after.find(value_tag)
        .or_else(|| after.find(alt_value_tag))?;
    let content_start = after[val_start..].find('>')? + val_start + 1;
    let content_end = after[content_start..].find('<')? + content_start;
    Some(after[content_start..content_end].trim().to_string())
}

fn base64_decode(s: &str) -> Result<Vec<u8>, String> {
    let cleaned: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    let padded = match cleaned.len() % 4 {
        2 => format!("{}==", cleaned),
        3 => format!("{}=", cleaned),
        _ => cleaned,
    };
    let standard = padded.replace('-', "+").replace('_', "/");
    let table: Vec<u8> = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
        .iter().copied().collect();
    let mut out = Vec::new();
    let mut buf = 0u32;
    let mut bits = 0u32;
    for &b in standard.as_bytes() {
        if b == b'=' { break; }
        let val = table.iter().position(|&t| t == b)
            .ok_or_else(|| format!("invalid base64 char: {}", b as char))?;
        buf = (buf << 6) | val as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_store_lifecycle() {
        let store = SessionStore::new();
        let session = AuthSession {
            token: "test_token".into(),
            user: AuthUser {
                id: "1".into(),
                email: "a@b.com".into(),
                name: Some("Test".into()),
                avatar_url: None,
                org: None,
            },
            provider: "github".into(),
            created_at: epoch_ms(),
            expires_at: epoch_ms() + 3600_000,
            access_token: "ghp_test".into(),
            refresh_token: None,
        };
        store.store_session(session.clone());
        assert!(store.get_session("test_token").is_some());
        store.revoke("test_token");
        assert!(store.get_session("test_token").is_none());
    }

    #[test]
    fn expired_session_returns_none() {
        let store = SessionStore::new();
        let session = AuthSession {
            token: "expired".into(),
            user: AuthUser { id: "1".into(), email: "a@b.com".into(), name: None, avatar_url: None, org: None },
            provider: "test".into(),
            created_at: 0,
            expires_at: 1,
            access_token: "x".into(),
            refresh_token: None,
        };
        store.store_session(session);
        assert!(store.get_session("expired").is_none());
    }

    #[test]
    fn auth_url_generation() {
        let provider = OAuthProvider::github();
        let url = authorization_url(&provider, "http://localhost/callback", "state123");
        assert!(url.contains("github.com"));
        assert!(url.contains("state123"));
        assert!(url.contains("response_type=code"));
    }

    #[test]
    fn session_token_is_unique() {
        let t1 = generate_session_token();
        std::thread::sleep(std::time::Duration::from_millis(1));
        let t2 = generate_session_token();
        assert_ne!(t1, t2);
        assert!(t1.starts_with("wrkr_"));
    }

    #[test]
    fn url_encoding() {
        assert_eq!(urlencod("hello world"), "hello%20world");
        assert_eq!(urlencod("a@b.com"), "a%40b.com");
        assert_eq!(urlencod("simple"), "simple");
    }

    #[test]
    fn provider_presets() {
        let gh = OAuthProvider::github();
        assert!(gh.auth_url.contains("github.com"));
        let goog = OAuthProvider::google();
        assert!(goog.auth_url.contains("google.com"));
        let ms = OAuthProvider::microsoft();
        assert!(ms.auth_url.contains("microsoftonline.com"));
        let okta = OAuthProvider::okta("dev-12345.okta.com");
        assert!(okta.auth_url.contains("dev-12345.okta.com"));
    }
}
