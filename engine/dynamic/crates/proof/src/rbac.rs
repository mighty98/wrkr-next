//! Team / role management — approval roles, gate overrides, audit logging.
//!
//! Supports role-based access control for:
//! - Test approval workflows (who can approve generated tests)
//! - Quality gate overrides (who can skip/override gates)
//! - Configuration changes (who can modify project settings)
//! - Audit trail of all actions

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tracing::info;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Role {
    Admin,
    Lead,
    Developer,
    Viewer,
    Ci,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Permission {
    ApproveTests,
    RejectTests,
    OverrideGate,
    ModifyConfig,
    TriggerScan,
    TriggerGenerate,
    ViewResults,
    ManageTeam,
    ManageConnectors,
    DeleteBaselines,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamConfig {
    pub members: Vec<TeamMember>,
    pub role_permissions: HashMap<Role, Vec<Permission>>,
}

impl Default for TeamConfig {
    fn default() -> Self {
        let mut perms = HashMap::new();
        perms.insert(Role::Admin, vec![
            Permission::ApproveTests, Permission::RejectTests, Permission::OverrideGate,
            Permission::ModifyConfig, Permission::TriggerScan, Permission::TriggerGenerate,
            Permission::ViewResults, Permission::ManageTeam, Permission::ManageConnectors,
            Permission::DeleteBaselines,
        ]);
        perms.insert(Role::Lead, vec![
            Permission::ApproveTests, Permission::RejectTests, Permission::OverrideGate,
            Permission::TriggerScan, Permission::TriggerGenerate, Permission::ViewResults,
            Permission::ManageConnectors,
        ]);
        perms.insert(Role::Developer, vec![
            Permission::ApproveTests, Permission::RejectTests, Permission::TriggerScan,
            Permission::TriggerGenerate, Permission::ViewResults,
        ]);
        perms.insert(Role::Viewer, vec![Permission::ViewResults]);
        perms.insert(Role::Ci, vec![
            Permission::TriggerScan, Permission::TriggerGenerate, Permission::ViewResults,
        ]);
        Self { members: Vec::new(), role_permissions: perms }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamMember {
    pub user_id: String,
    pub name: String,
    pub email: String,
    pub role: Role,
}

impl TeamConfig {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("team.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(config) = serde_json::from_str(&content) {
                return config;
            }
        }
        Self::default()
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("team.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())
    }

    pub fn check_permission(&self, user_id: &str, permission: &Permission) -> bool {
        if let Some(member) = self.members.iter().find(|m| m.user_id == user_id) {
            if let Some(perms) = self.role_permissions.get(&member.role) {
                return perms.contains(permission);
            }
        }
        // Default: if no team is configured, allow everything (single-user mode)
        self.members.is_empty()
    }

    pub fn add_member(&mut self, member: TeamMember) {
        self.members.retain(|m| m.user_id != member.user_id);
        self.members.push(member);
    }

    pub fn remove_member(&mut self, user_id: &str) {
        self.members.retain(|m| m.user_id != user_id);
    }

    pub fn update_role(&mut self, user_id: &str, role: Role) {
        if let Some(member) = self.members.iter_mut().find(|m| m.user_id == user_id) {
            member.role = role;
        }
    }
}

// --- Audit Log ---

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub timestamp: u64,
    pub user_id: String,
    pub action: AuditAction,
    pub details: String,
    pub outcome: AuditOutcome,
    #[serde(default)]
    pub prev_hash: String,
    #[serde(default)]
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuditAction {
    ApproveTest,
    RejectTest,
    OverrideGate,
    ModifyConfig,
    TriggerScan,
    TriggerGenerate,
    AddMember,
    RemoveMember,
    ChangeRole,
    Login,
    ApiAccess,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum AuditOutcome {
    Success,
    Denied,
    Error,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AuditLog {
    pub entries: Vec<AuditEntry>,
}

impl AuditLog {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("audit.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(log) = serde_json::from_str(&content) {
                return log;
            }
        }
        Self::default()
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("audit.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| e.to_string())
    }

    pub fn record(&mut self, user_id: &str, action: AuditAction, details: &str, outcome: AuditOutcome) {
        let prev_hash = self.entries.last()
            .map(|e| e.hash.clone())
            .unwrap_or_else(|| "genesis".to_string());

        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
        let hash_input = format!(
            "{}|{:?}|{}|{}|{:?}|{}",
            prev_hash, action, user_id, timestamp, outcome, details
        );
        let hash = blake3_hex(&hash_input);

        self.entries.push(AuditEntry {
            timestamp,
            user_id: user_id.to_string(),
            action,
            details: details.to_string(),
            outcome,
            prev_hash,
            hash,
        });

        if self.entries.len() > 10000 {
            self.entries.drain(0..self.entries.len() - 10000);
        }
    }

    /// Verify the integrity of the hash chain. Returns indices of broken links.
    pub fn verify_chain(&self) -> Result<(), Vec<usize>> {
        let mut broken = Vec::new();

        for (i, entry) in self.entries.iter().enumerate() {
            let expected_prev = if i == 0 {
                "genesis".to_string()
            } else {
                self.entries[i - 1].hash.clone()
            };

            if entry.prev_hash != expected_prev {
                broken.push(i);
                continue;
            }

            let hash_input = format!(
                "{}|{:?}|{}|{}|{:?}|{}",
                entry.prev_hash, entry.action, entry.user_id,
                entry.timestamp, entry.outcome, entry.details
            );
            let expected_hash = blake3_hex(&hash_input);
            if entry.hash != expected_hash {
                broken.push(i);
            }
        }

        if broken.is_empty() { Ok(()) } else { Err(broken) }
    }

    /// Export the audit log as JSONL (one JSON object per line) for SIEM ingestion.
    pub fn export_jsonl(&self, since: Option<u64>) -> String {
        let mut out = String::new();
        for entry in &self.entries {
            if let Some(ts) = since {
                if entry.timestamp < ts { continue; }
            }
            if let Ok(json) = serde_json::to_string(entry) {
                out.push_str(&json);
                out.push('\n');
            }
        }
        out
    }

    pub fn query(&self, user_id: Option<&str>, action: Option<&AuditAction>, limit: usize) -> Vec<&AuditEntry> {
        self.entries.iter().rev()
            .filter(|e| user_id.map_or(true, |uid| e.user_id == uid))
            .filter(|e| action.map_or(true, |a| &e.action == a))
            .take(limit)
            .collect()
    }
}

fn blake3_hex(input: &str) -> String {
    let hash = blake3::hash(input.as_bytes());
    hash.to_hex().to_string()
}

/// Check permission and record in audit log. Returns Ok(()) if allowed, Err if denied.
pub fn check_and_audit(
    project_root: &Path,
    user_id: &str,
    permission: &Permission,
    action: AuditAction,
    details: &str,
) -> Result<(), String> {
    let team = TeamConfig::load(project_root);
    let mut audit = AuditLog::load(project_root);

    if team.check_permission(user_id, permission) {
        audit.record(user_id, action, details, AuditOutcome::Success);
        let _ = audit.save(project_root);
        Ok(())
    } else {
        audit.record(user_id, action, details, AuditOutcome::Denied);
        let _ = audit.save(project_root);
        Err(format!("permission denied: user '{}' lacks {:?}", user_id, permission))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_empty_team_allows_all() {
        let config = TeamConfig::default();
        assert!(config.check_permission("anyone", &Permission::ApproveTests));
    }

    #[test]
    fn admin_has_all_permissions() {
        let mut config = TeamConfig::default();
        config.add_member(TeamMember {
            user_id: "admin1".into(),
            name: "Admin".into(),
            email: "admin@co.com".into(),
            role: Role::Admin,
        });
        assert!(config.check_permission("admin1", &Permission::ManageTeam));
        assert!(config.check_permission("admin1", &Permission::OverrideGate));
    }

    #[test]
    fn viewer_cannot_approve() {
        let mut config = TeamConfig::default();
        config.add_member(TeamMember {
            user_id: "viewer1".into(),
            name: "Viewer".into(),
            email: "v@co.com".into(),
            role: Role::Viewer,
        });
        // With team configured, unknown users are denied
        assert!(!config.check_permission("viewer1", &Permission::ApproveTests));
        assert!(config.check_permission("viewer1", &Permission::ViewResults));
    }

    #[test]
    fn audit_query_filters() {
        let mut log = AuditLog::default();
        log.record("user1", AuditAction::TriggerScan, "scan", AuditOutcome::Success);
        log.record("user2", AuditAction::ApproveTest, "test_1", AuditOutcome::Success);
        log.record("user1", AuditAction::ApproveTest, "test_2", AuditOutcome::Denied);

        let all = log.query(None, None, 100);
        assert_eq!(all.len(), 3);

        let user1 = log.query(Some("user1"), None, 100);
        assert_eq!(user1.len(), 2);

        let approvals = log.query(None, Some(&AuditAction::ApproveTest), 100);
        assert_eq!(approvals.len(), 2);
    }

    #[test]
    fn update_role_works() {
        let mut config = TeamConfig::default();
        config.add_member(TeamMember {
            user_id: "dev1".into(),
            name: "Dev".into(),
            email: "d@co.com".into(),
            role: Role::Developer,
        });
        config.update_role("dev1", Role::Lead);
        assert!(config.check_permission("dev1", &Permission::OverrideGate));
    }
}
