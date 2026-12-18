//! Team Intelligence (Layer 8 - Enterprise)
//!
//! Tracks per-developer patterns and provides personalized guardrails.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TeamProfile {
    pub developers: HashMap<String, DeveloperProfile>,
    pub version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct DeveloperProfile {
    pub name: String,
    pub domain_scores: HashMap<String, (u32, u32)>,
    pub weak_areas: Vec<String>,
    pub strong_areas: Vec<String>,
    pub total_interactions: u32,
    pub last_active_ms: u64,
}

impl DeveloperProfile {
    pub fn success_rate(&self, domain: &str) -> f32 {
        self.domain_scores.get(domain)
            .map(|&(s, t)| if t > 0 { s as f32 / t as f32 } else { 0.5 })
            .unwrap_or(0.5)
    }

    pub fn needs_guardrails(&self, domain: &str) -> bool {
        self.success_rate(domain) < 0.6
            && self.domain_scores.get(domain).map_or(false, |&(_, t)| t >= 3)
    }
}

pub fn update_team_profile(
    profile: &mut TeamProfile,
    developer: &str,
    domain: &str,
    success: bool,
) {
    let dev = profile.developers.entry(developer.to_string()).or_insert_with(|| {
        DeveloperProfile { name: developer.to_string(), ..Default::default() }
    });

    let entry = dev.domain_scores.entry(domain.to_string()).or_insert((0, 0));
    entry.1 += 1;
    if success { entry.0 += 1; }
    dev.total_interactions += 1;
    dev.last_active_ms = now_ms();

    dev.strong_areas.clear();
    dev.weak_areas.clear();
    for (area, &(s, t)) in &dev.domain_scores {
        if t < 3 { continue; }
        let rate = s as f32 / t as f32;
        if rate >= 0.8 { dev.strong_areas.push(area.clone()); }
        else if rate < 0.5 { dev.weak_areas.push(area.clone()); }
    }
    profile.version += 1;
}

pub fn developer_guardrails(profile: &TeamProfile, developer: &str, domain: &str) -> Vec<String> {
    let dev = match profile.developers.get(developer) {
        Some(d) => d,
        None => return Vec::new(),
    };
    let mut lines = Vec::new();
    if dev.needs_guardrails(domain) {
        let rate = dev.success_rate(domain);
        lines.push(format!(
            "Extra care needed for '{}' code (historical success: {:.0}%)",
            domain, rate * 100.0
        ));
    }
    lines
}

const TEAM_FILE: &str = "team-profile.json";

pub fn load_team_profile() -> TeamProfile {
    let path = crate::memory::user_memory_dir().join(TEAM_FILE);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => TeamProfile::default(),
    }
}

pub fn save_team_profile(profile: &TeamProfile) -> std::io::Result<()> {
    let dir = crate::memory::user_memory_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(TEAM_FILE);
    let json = serde_json::to_string_pretty(profile)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    std::fs::write(&path, json)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn track_developer() {
        let mut tp = TeamProfile::default();
        for _ in 0..5 { update_team_profile(&mut tp, "alice", "auth", true); }
        for _ in 0..5 { update_team_profile(&mut tp, "bob", "auth", false); }

        assert!(tp.developers["alice"].success_rate("auth") > 0.8);
        assert!(tp.developers["bob"].needs_guardrails("auth"));
    }
}
