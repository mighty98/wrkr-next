//! Scheduled scans — time-based job scheduler for periodic re-indexing and delta scans.
//!
//! Runs as a background tokio task: checks schedule, triggers full/delta scans,
//! records history, supports cron-style patterns.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleConfig {
    pub enabled: bool,
    pub full_scan: CronEntry,
    pub delta_scan: CronEntry,
    pub custom: Vec<CustomJob>,
}

impl Default for ScheduleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            full_scan: CronEntry {
                interval_secs: 86400, // daily
                enabled: true,
                last_run: 0,
            },
            delta_scan: CronEntry {
                interval_secs: 3600, // hourly
                enabled: true,
                last_run: 0,
            },
            custom: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CronEntry {
    pub interval_secs: u64,
    pub enabled: bool,
    pub last_run: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CustomJob {
    pub name: String,
    pub job_type: JobType,
    pub interval_secs: u64,
    pub enabled: bool,
    pub last_run: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum JobType {
    FullScan,
    DeltaScan,
    SecurityScan,
    CoverageScan,
    TestGeneration,
    VisualRegression,
    LoadTest,
    I18nCheck,
    SpellCheck,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobResult {
    pub job_name: String,
    pub started_at: u64,
    pub finished_at: u64,
    pub success: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleState {
    pub config: ScheduleConfig,
    pub history: Vec<JobResult>,
}

impl ScheduleState {
    pub fn load(project_root: &Path) -> Self {
        let path = project_root.join(".wrkr").join("schedule.json");
        if let Ok(content) = std::fs::read_to_string(&path) {
            if let Ok(state) = serde_json::from_str(&content) {
                return state;
            }
        }
        Self {
            config: ScheduleConfig::default(),
            history: Vec::new(),
        }
    }

    pub fn save(&self, project_root: &Path) -> Result<(), String> {
        let dir = project_root.join(".wrkr");
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("schedule.json");
        let json = serde_json::to_string_pretty(self).map_err(|e| format!("serialize: {}", e))?;
        std::fs::write(&path, json).map_err(|e| format!("write: {}", e))?;
        Ok(())
    }

    pub fn record(&mut self, result: JobResult) {
        self.history.push(result);
        if self.history.len() > 500 {
            self.history.drain(0..self.history.len() - 500);
        }
    }
}

fn now_epoch() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

/// Check which jobs are due to run. Returns job names + types.
pub fn check_due_jobs(state: &ScheduleState) -> Vec<(String, JobType)> {
    let now = now_epoch();
    let mut due = Vec::new();

    if !state.config.enabled { return due; }

    if state.config.full_scan.enabled
        && (now - state.config.full_scan.last_run) >= state.config.full_scan.interval_secs
    {
        due.push(("full_scan".into(), JobType::FullScan));
    }

    if state.config.delta_scan.enabled
        && (now - state.config.delta_scan.last_run) >= state.config.delta_scan.interval_secs
    {
        due.push(("delta_scan".into(), JobType::DeltaScan));
    }

    for job in &state.config.custom {
        if job.enabled && (now - job.last_run) >= job.interval_secs {
            due.push((job.name.clone(), job.job_type.clone()));
        }
    }

    due
}

/// Mark a job as executed (update last_run timestamp).
pub fn mark_executed(state: &mut ScheduleState, job_name: &str) {
    let now = now_epoch();

    match job_name {
        "full_scan" => state.config.full_scan.last_run = now,
        "delta_scan" => state.config.delta_scan.last_run = now,
        _ => {
            if let Some(job) = state.config.custom.iter_mut().find(|j| j.name == job_name) {
                job.last_run = now;
            }
        }
    }
}

/// Start the scheduler as a background task. Polls every 60 seconds.
/// Returns a handle that can be aborted to stop the scheduler.
pub fn start_scheduler(
    project_root: std::path::PathBuf,
    on_job: impl Fn(&str, &JobType) -> Result<String, String> + Send + 'static,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        info!("scheduler started, polling every 60s");

        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;

            let mut state = ScheduleState::load(&project_root);
            let due = check_due_jobs(&state);

            for (name, job_type) in due {
                let started_at = now_epoch();
                info!(job = %name, "running scheduled job");

                let (success, summary) = match on_job(&name, &job_type) {
                    Ok(s) => (true, s),
                    Err(e) => {
                        warn!(job = %name, error = %e, "scheduled job failed");
                        (false, format!("error: {}", e))
                    }
                };

                mark_executed(&mut state, &name);
                state.record(JobResult {
                    job_name: name,
                    started_at,
                    finished_at: now_epoch(),
                    success,
                    summary,
                });
            }

            let _ = state.save(&project_root);
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_schedule_disabled() {
        let cfg = ScheduleConfig::default();
        assert!(!cfg.enabled);
        assert!(cfg.full_scan.enabled);
        assert!(cfg.delta_scan.enabled);
    }

    #[test]
    fn no_jobs_when_disabled() {
        let state = ScheduleState {
            config: ScheduleConfig::default(),
            history: Vec::new(),
        };
        assert!(check_due_jobs(&state).is_empty());
    }

    #[test]
    fn jobs_due_after_interval() {
        let state = ScheduleState {
            config: ScheduleConfig {
                enabled: true,
                full_scan: CronEntry { interval_secs: 3600, enabled: true, last_run: 0 },
                delta_scan: CronEntry { interval_secs: 300, enabled: true, last_run: 0 },
                custom: Vec::new(),
            },
            history: Vec::new(),
        };
        let due = check_due_jobs(&state);
        assert_eq!(due.len(), 2);
    }

    #[test]
    fn mark_executed_updates_timestamp() {
        let mut state = ScheduleState {
            config: ScheduleConfig {
                enabled: true,
                full_scan: CronEntry { interval_secs: 3600, enabled: true, last_run: 0 },
                delta_scan: CronEntry { interval_secs: 300, enabled: true, last_run: 0 },
                custom: Vec::new(),
            },
            history: Vec::new(),
        };
        mark_executed(&mut state, "full_scan");
        assert!(state.config.full_scan.last_run > 0);
    }

    #[test]
    fn history_capped() {
        let mut state = ScheduleState {
            config: ScheduleConfig::default(),
            history: Vec::new(),
        };
        for i in 0..600 {
            state.record(JobResult {
                job_name: format!("job_{}", i),
                started_at: i,
                finished_at: i + 1,
                success: true,
                summary: "ok".into(),
            });
        }
        assert!(state.history.len() <= 500);
    }
}
