use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Severity {
    Error,
    Warning,
    Info,
    Hint,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Category {
    Security,
    Bug,
    CodeSmell,
    Performance,
    Vulnerability,
    Contract,
    Concurrency,
    ResourceLeak,
    ProtocolViolation,
    Complexity,
    DeadCode,
    ErrorHandling,
    Duplication,
    TypeSafety,
    SecurityPosture,
    SecretLeak,
    DependencyVuln,
    LicenseRisk,
    FunctionalBug,
    DesignFidelity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AnalysisLevel {
    AstPattern,
    CrossFunction,
    DataFlow,
    VulnScan,
    Proof,
    Runtime,
    Contract,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueFix {
    pub description: String,
    pub patch: FixPatch,
    pub confidence: f32,
    pub verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FixPatch {
    pub file: String,
    pub line: u32,
    pub old_text: String,
    pub new_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Issue {
    pub file: String,
    pub line: u32,
    pub col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub severity: Severity,
    pub code: &'static str,
    pub message: String,
    pub category: Category,
    pub level: AnalysisLevel,
    pub fix: Option<IssueFix>,
}

/// Owned version of Issue for persistence (code is String instead of &'static str).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedIssue {
    pub file: String,
    pub line: u32,
    pub col: u32,
    pub end_line: u32,
    pub end_col: u32,
    pub severity: Severity,
    pub code: String,
    pub message: String,
    pub category: Category,
    pub level: AnalysisLevel,
    pub fix: Option<IssueFix>,
}

impl From<&Issue> for PersistedIssue {
    fn from(i: &Issue) -> Self {
        Self {
            file: i.file.clone(),
            line: i.line,
            col: i.col,
            end_line: i.end_line,
            end_col: i.end_col,
            severity: i.severity,
            code: i.code.to_string(),
            message: i.message.clone(),
            category: i.category,
            level: i.level,
            fix: i.fix.clone(),
        }
    }
}

impl PersistedIssue {
    fn to_issue(self) -> Issue {
        Issue {
            file: self.file,
            line: self.line,
            col: self.col,
            end_line: self.end_line,
            end_col: self.end_col,
            severity: self.severity,
            code: leak_code(&self.code),
            message: self.message,
            category: self.category,
            level: self.level,
            fix: self.fix,
        }
    }
}

/// Intern a code string into a &'static str. Uses a global set to avoid leaking
/// duplicate strings for the same code (there are only ~50 unique codes).
fn leak_code(code: &str) -> &'static str {
    use parking_lot::Mutex;
    use std::collections::HashSet;
    static CODES: std::sync::LazyLock<Mutex<HashSet<&'static str>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

    let mut set = CODES.lock();
    if let Some(&existing) = set.get(code) {
        return existing;
    }
    let leaked: &'static str = Box::leak(code.to_string().into_boxed_str());
    set.insert(leaked);
    leaked
}

/// Thread-safe store for all detected issues, keyed by file path.
pub struct IssueStore {
    by_file: parking_lot::RwLock<HashMap<String, Vec<Issue>>>,
    counts: parking_lot::RwLock<[u64; 4]>,
}

impl IssueStore {
    pub fn new() -> Self {
        Self {
            by_file: parking_lot::RwLock::new(HashMap::new()),
            counts: parking_lot::RwLock::new([0; 4]),
        }
    }

    /// Replace all issues for a single file (called after re-analysis).
    pub fn set_file(&self, file: String, issues: Vec<Issue>) {
        let mut map = self.by_file.write();
        map.insert(file, issues);
        self.recount(&map);
    }

    /// Bulk-replace issues for multiple files at once.
    pub fn set_batch(&self, batch: HashMap<String, Vec<Issue>>) {
        let mut map = self.by_file.write();
        for (file, issues) in batch {
            map.insert(file, issues);
        }
        self.recount(&map);
    }

    /// Remove all issues for a file (e.g. file deleted).
    pub fn remove_file(&self, file: &str) {
        let mut map = self.by_file.write();
        map.remove(file);
        self.recount(&map);
    }

    /// Clear all issues from a specific analysis level (e.g. before a full re-scan).
    pub fn clear_level(&self, level: AnalysisLevel) {
        let mut map = self.by_file.write();
        for issues in map.values_mut() {
            issues.retain(|i| i.level != level);
        }
        map.retain(|_, v| !v.is_empty());
        self.recount(&map);
    }

    /// Get issues for a specific file.
    pub fn get_file(&self, file: &str) -> Vec<Issue> {
        self.by_file.read().get(file).cloned().unwrap_or_default()
    }

    /// Get all issues, optionally filtered.
    pub fn query(
        &self,
        file: Option<&str>,
        severity: Option<Severity>,
        category: Option<Category>,
        level: Option<AnalysisLevel>,
    ) -> Vec<Issue> {
        let map = self.by_file.read();
        let iter: Box<dyn Iterator<Item = &Vec<Issue>> + '_> = match file {
            Some(f) => Box::new(map.get(f).into_iter()),
            None => Box::new(map.values()),
        };
        iter.flat_map(|v| v.iter())
            .filter(|i| severity.map_or(true, |s| i.severity == s))
            .filter(|i| category.map_or(true, |c| i.category == c))
            .filter(|i| level.map_or(true, |l| i.level == l))
            .cloned()
            .collect()
    }

    /// Total issue counts by severity: [error, warning, info, hint].
    pub fn severity_counts(&self) -> [u64; 4] {
        *self.counts.read()
    }

    /// Total number of issues across all files.
    pub fn total(&self) -> u64 {
        let c = self.counts.read();
        c[0] + c[1] + c[2] + c[3]
    }

    fn recount(&self, map: &HashMap<String, Vec<Issue>>) {
        let mut c = [0u64; 4];
        for issues in map.values() {
            for issue in issues {
                match issue.severity {
                    Severity::Error => c[0] += 1,
                    Severity::Warning => c[1] += 1,
                    Severity::Info => c[2] += 1,
                    Severity::Hint => c[3] += 1,
                }
            }
        }
        *self.counts.write() = c;
    }
}

impl Default for IssueStore {
    fn default() -> Self {
        Self::new()
    }
}

// ─── Filtering ────────────────────────────────────────────────────────────

impl IssueStore {
    /// Return a new IssueStore containing only issues from the given files.
    pub fn filter_by_files(&self, files: &[String]) -> IssueStore {
        let filtered = IssueStore::new();
        let map = self.by_file.read();
        for file in files {
            if let Some(issues) = map.get(file) {
                filtered.set_file(file.clone(), issues.clone());
            }
            for (key, issues) in map.iter() {
                if key.ends_with(file) || file.ends_with(key.as_str()) {
                    filtered.set_file(key.clone(), issues.clone());
                }
            }
        }
        filtered
    }
}

// ─── Persistence ───────────────────────────────────────────────────────────

impl IssueStore {
    /// Save all issues to a JSON file.
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let map = self.by_file.read();
        let snapshot: HashMap<String, Vec<PersistedIssue>> = map
            .iter()
            .map(|(file, issues)| {
                (file.clone(), issues.iter().map(PersistedIssue::from).collect())
            })
            .collect();

        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let json = serde_json::to_vec(&snapshot)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        std::fs::write(path, json)?;

        tracing::info!(
            path = %path.display(),
            files = snapshot.len(),
            issues = snapshot.values().map(|v| v.len()).sum::<usize>(),
            "issue store saved"
        );
        Ok(())
    }

    /// Load issues from a JSON file and populate the store.
    pub fn load(path: &Path) -> std::io::Result<Self> {
        let data = std::fs::read(path)?;
        let snapshot: HashMap<String, Vec<PersistedIssue>> = serde_json::from_slice(&data)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;

        let mut by_file = HashMap::new();
        for (file, persisted) in snapshot {
            let issues: Vec<Issue> = persisted.into_iter().map(|p| p.to_issue()).collect();
            by_file.insert(file, issues);
        }

        let store = Self {
            by_file: parking_lot::RwLock::new(by_file),
            counts: parking_lot::RwLock::new([0; 4]),
        };
        {
            let map = store.by_file.read();
            store.recount(&map);
        }

        let total = store.total();
        tracing::info!(path = %path.display(), issues = total, "issue store loaded");
        Ok(store)
    }

    /// Load from file if it exists, otherwise return a new empty store.
    pub fn load_or_new(path: &Path) -> Self {
        if path.exists() {
            match Self::load(path) {
                Ok(store) => store,
                Err(e) => {
                    tracing::warn!(err = %e, "failed to load issue store, starting fresh");
                    Self::new()
                }
            }
        } else {
            Self::new()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_issue(file: &str, severity: Severity, code: &'static str) -> Issue {
        Issue {
            file: file.to_string(),
            line: 1,
            col: 0,
            end_line: 1,
            end_col: 10,
            severity,
            code,
            message: format!("test issue {}", code),
            category: Category::Bug,
            level: AnalysisLevel::AstPattern,
            fix: None,
        }
    }

    #[test]
    fn set_and_query() {
        let store = IssueStore::new();
        store.set_file(
            "src/main.rs".into(),
            vec![
                make_issue("src/main.rs", Severity::Error, "WRKR01"),
                make_issue("src/main.rs", Severity::Warning, "WRKR02"),
            ],
        );
        assert_eq!(store.total(), 2);
        assert_eq!(store.get_file("src/main.rs").len(), 2);
        assert_eq!(store.get_file("nonexistent.rs").len(), 0);
    }

    #[test]
    fn query_filters() {
        let store = IssueStore::new();
        store.set_file(
            "a.rs".into(),
            vec![
                make_issue("a.rs", Severity::Error, "WRKR01"),
                make_issue("a.rs", Severity::Warning, "WRKR02"),
            ],
        );
        store.set_file(
            "b.rs".into(),
            vec![make_issue("b.rs", Severity::Error, "WRKR03")],
        );

        let errors = store.query(None, Some(Severity::Error), None, None);
        assert_eq!(errors.len(), 2);

        let a_only = store.query(Some("a.rs"), None, None, None);
        assert_eq!(a_only.len(), 2);
    }

    #[test]
    fn clear_level() {
        let store = IssueStore::new();
        let mut vuln = make_issue("a.rs", Severity::Error, "DIM900");
        vuln.level = AnalysisLevel::VulnScan;

        store.set_file(
            "a.rs".into(),
            vec![
                make_issue("a.rs", Severity::Warning, "WRKR01"),
                vuln,
            ],
        );
        assert_eq!(store.total(), 2);

        store.clear_level(AnalysisLevel::VulnScan);
        assert_eq!(store.total(), 1);
        assert_eq!(store.get_file("a.rs")[0].code, "WRKR01");
    }
}
