use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use tracing::{info, warn};

/// Persisted project entry in ~/.wrkr/projects.toml
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectEntry {
    pub id: String,
    pub name: String,
    pub path: PathBuf,
    pub remote_url: Option<String>,
    pub last_opened: u64,
    pub files: u64,
    pub symbols: u64,
    pub issues: u64,
    pub status: ProjectStatus,
    /// Git remote URL (canonical). Populated from `git remote get-url origin`.
    #[serde(default)]
    pub git_remote: Option<String>,
    /// Classification of this project within the organization.
    #[serde(default)]
    pub repo_type: RepoType,
    /// API routes this project serves (e.g. `["/api/users", "/api/auth"]`).
    #[serde(default)]
    pub serves_routes: Vec<String>,
    /// Jira project key override for this project.
    #[serde(default)]
    pub jira_project: Option<String>,
    /// Base branch for regression / graph diff (e.g. "main", "develop").
    /// Synced from cloud org_repos.default_branch, overridable locally.
    #[serde(default)]
    pub base_branch: Option<String>,
}

/// Classification of a project within an organization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum RepoType {
    #[default]
    Internal,
    Fork,
    Vendored,
    External,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProjectStatus {
    Indexing,
    Ready,
    Stale,
    Error,
}

/// Runtime project registry — manages all known projects.
pub struct ProjectRegistry {
    projects: RwLock<HashMap<String, ProjectEntry>>,
    active_id: RwLock<Option<String>>,
    registry_path: PathBuf,
}

impl ProjectRegistry {
    pub fn new() -> Self {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let registry_path = home.join(".wrkr").join("projects.toml");
        let mut reg = Self {
            projects: RwLock::new(HashMap::new()),
            active_id: RwLock::new(None),
            registry_path,
        };
        reg.load();
        reg
    }

    /// Load projects from ~/.wrkr/projects.toml
    fn load(&mut self) {
        if !self.registry_path.exists() {
            return;
        }
        match std::fs::read_to_string(&self.registry_path) {
            Ok(content) => {
                #[derive(Deserialize)]
                struct File {
                    #[serde(default)]
                    projects: Vec<ProjectEntry>,
                }
                match toml::from_str::<File>(&content) {
                    Ok(f) => {
                        let mut map = self.projects.write();
                        for p in f.projects {
                            info!(id = %p.id, name = %p.name, "loaded project");
                            map.insert(p.id.clone(), p);
                        }
                    }
                    Err(e) => warn!(err = %e, "invalid projects.toml"),
                }
            }
            Err(e) => warn!(err = %e, "cannot read projects.toml"),
        }
    }

    /// Persist to disk
    pub fn save(&self) {
        let projects: Vec<ProjectEntry> = self.projects.read().values().cloned().collect();
        #[derive(Serialize)]
        struct File {
            projects: Vec<ProjectEntry>,
        }
        let content = toml::to_string_pretty(&File { projects }).unwrap_or_default();
        if let Some(parent) = self.registry_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Err(e) = std::fs::write(&self.registry_path, content) {
            warn!(err = %e, "cannot save projects.toml");
        }
    }

    /// Register a project from a workspace path. Returns (project_id, is_new).
    pub fn register(&self, workspace_path: &Path) -> (String, bool) {
        let canonical = workspace_path
            .canonicalize()
            .unwrap_or_else(|_| workspace_path.to_path_buf());

        let git_root = find_git_root(&canonical);
        let project_path = git_root.unwrap_or(canonical);

        let remote = detect_git_remote(&project_path);
        let id = project_id(&project_path, remote.as_deref());
        let name = project_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| id.clone());

        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(&id) {
            entry.last_opened = now_secs();
            drop(map);
            self.save();
            return (id, false);
        }

        let entry = ProjectEntry {
            id: id.clone(),
            name,
            path: project_path,
            remote_url: remote.clone(),
            last_opened: now_secs(),
            files: 0,
            symbols: 0,
            issues: 0,
            status: ProjectStatus::Indexing,
            git_remote: remote,
            repo_type: RepoType::Internal,
            serves_routes: Vec::new(),
            jira_project: None,
            base_branch: None,
        };
        info!(id = %entry.id, name = %entry.name, path = %entry.path.display(), "registered new project");
        map.insert(id.clone(), entry);
        drop(map);
        self.save();
        (id, true)
    }

    /// Update stats for a project after indexing
    pub fn update_stats(&self, id: &str, files: u64, symbols: u64, issues: u64, status: ProjectStatus) {
        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(id) {
            entry.files = files;
            entry.symbols = symbols;
            entry.issues = issues;
            entry.status = status;
        }
        drop(map);
        self.save();
    }

    /// Set the active project
    pub fn set_active(&self, id: &str) {
        *self.active_id.write() = Some(id.to_string());
    }

    /// Get the active project ID
    pub fn active_id(&self) -> Option<String> {
        self.active_id.read().clone()
    }

    /// Get a project entry by ID
    pub fn get(&self, id: &str) -> Option<ProjectEntry> {
        self.projects.read().get(id).cloned()
    }

    /// List all projects, sorted by last_opened descending
    pub fn list(&self) -> Vec<ProjectEntry> {
        let mut entries: Vec<ProjectEntry> = self.projects.read().values().cloned().collect();
        entries.sort_by(|a, b| b.last_opened.cmp(&a.last_opened));
        entries
    }

    /// Remove a project from registry
    pub fn remove(&self, id: &str) -> bool {
        let removed = self.projects.write().remove(id).is_some();
        if removed {
            self.save();
        }
        removed
    }

    /// Find project by workspace path
    pub fn find_by_path(&self, path: &Path) -> Option<ProjectEntry> {
        let canonical = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
        self.projects
            .read()
            .values()
            .find(|p| canonical.starts_with(&p.path))
            .cloned()
    }

    /// Update the served routes for a project (used by service catalog discovery).
    pub fn update_routes(&self, id: &str, routes: Vec<String>) {
        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(id) {
            entry.serves_routes = routes;
        }
        drop(map);
        self.save();
    }

    /// Update the Jira project key for a project.
    pub fn update_jira_project(&self, id: &str, jira_project: &str) {
        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(id) {
            entry.jira_project = Some(jira_project.to_string());
        }
        drop(map);
        self.save();
    }

    /// Update the repo type for a project.
    pub fn update_repo_type(&self, id: &str, repo_type: RepoType) {
        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(id) {
            entry.repo_type = repo_type;
        }
        drop(map);
        self.save();
    }

    /// List all projects that have route information (for building the service catalog).
    pub fn projects_with_routes(&self) -> Vec<(String, String, Vec<String>)> {
        self.projects
            .read()
            .values()
            .filter(|p| !p.serves_routes.is_empty())
            .map(|p| (p.id.clone(), p.name.clone(), p.serves_routes.clone()))
            .collect()
    }

    /// Update the base branch for a project.
    pub fn update_base_branch(&self, id: &str, branch: &str) {
        let mut map = self.projects.write();
        if let Some(entry) = map.get_mut(id) {
            entry.base_branch = Some(branch.to_string());
        }
        drop(map);
        self.save();
    }

    /// Resolve the effective base branch for a project.
    /// Priority: explicit base_branch > git remote HEAD > "main".
    pub fn resolve_base_branch(&self, id: &str) -> String {
        let map = self.projects.read();
        if let Some(entry) = map.get(id) {
            if let Some(ref branch) = entry.base_branch {
                if !branch.is_empty() {
                    return branch.clone();
                }
            }
            // Auto-detect from git remote
            if let Some(detected) = detect_remote_head(&entry.path) {
                return detected;
            }
        }
        "main".to_string()
    }

    /// Get project data directory: ~/.wrkr/projects/<id>/
    pub fn project_data_dir(id: &str) -> PathBuf {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        home.join(".wrkr").join("projects").join(id)
    }
}

/// Generate a stable project ID from path + remote.
fn project_id(path: &Path, remote: Option<&str>) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    if let Some(remote) = remote {
        remote.hash(&mut hasher);
    } else {
        path.to_string_lossy().hash(&mut hasher);
    }
    let hash = hasher.finish();
    format!("{:x}", hash)[..12].to_string()
}

/// Walk up from path to find .git directory
fn find_git_root(path: &Path) -> Option<PathBuf> {
    let mut current = path.to_path_buf();
    loop {
        if current.join(".git").exists() {
            return Some(current);
        }
        if !current.pop() {
            return None;
        }
    }
}

/// Read git remote URL from .git/config or `git remote get-url origin`
fn detect_git_remote(root: &Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .args(["remote", "get-url", "origin"])
        .current_dir(root)
        .output()
        .ok()?;
    if output.status.success() {
        let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !url.is_empty() {
            return Some(url);
        }
    }
    None
}

/// Query git for the remote HEAD branch (e.g. "main", "develop").
fn detect_remote_head(root: &Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .args(["remote", "show", "origin"])
        .current_dir(root)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("HEAD branch:") {
            let branch = trimmed.trim_start_matches("HEAD branch:").trim();
            if !branch.is_empty() && branch != "(unknown)" {
                return Some(branch.to_string());
            }
        }
    }
    None
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
