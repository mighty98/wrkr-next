pub mod access;
pub mod format;
pub mod injection;
pub mod overflow;
pub mod null;
pub mod traversal;

use crate::seeds::SeedValue;

/// A CWE weakness class with structured attack knowledge.
#[derive(Debug, Clone)]
pub struct CweEntry {
    pub id: u32,
    pub name: &'static str,
    pub category: CweCategory,
    /// Sink function names/patterns that indicate this CWE is relevant.
    /// These are actual function names from standard libraries, not regex.
    pub sinks: &'static [&'static str],
    /// Generate attack inputs specifically for this weakness.
    pub attack_inputs: fn() -> Vec<SeedValue>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CweCategory {
    Injection,
    Overflow,
    NullDeref,
    PathTraversal,
    ResourceExhaustion,
    Deserialization,
    AccessControl,
}

/// The complete oracle: all CWE entries indexed for lookup.
pub struct CweOracle {
    entries: Vec<CweEntry>,
}

impl CweOracle {
    pub fn new() -> Self {
        let mut entries = Vec::new();
        entries.extend(access::entries());
        entries.extend(format::entries());
        entries.extend(injection::entries());
        entries.extend(overflow::entries());
        entries.extend(null::entries());
        entries.extend(traversal::entries());
        Self { entries }
    }

    /// Given a set of function names in a call chain, return which CWEs
    /// are relevant (i.e., which sinks are reachable).
    pub fn match_sinks(&self, callee_names: &[&str]) -> Vec<&CweEntry> {
        self.entries.iter().filter(|entry| {
            entry.sinks.iter().any(|sink| {
                callee_names.iter().any(|name| {
                    name.contains(sink) || name.ends_with(sink)
                })
            })
        }).collect()
    }

    /// Get all entries.
    pub fn all(&self) -> &[CweEntry] {
        &self.entries
    }

    /// Get attack inputs for a specific CWE.
    pub fn attacks_for(&self, cwe_id: u32) -> Vec<SeedValue> {
        self.entries.iter()
            .find(|e| e.id == cwe_id)
            .map(|e| (e.attack_inputs)())
            .unwrap_or_default()
    }

    /// Get a CWE entry by ID.
    pub fn get(&self, cwe_id: u32) -> Option<&CweEntry> {
        self.entries.iter().find(|e| e.id == cwe_id)
    }
}

impl Default for CweOracle {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oracle_has_entries() {
        let oracle = CweOracle::new();
        assert!(oracle.all().len() >= 8);
    }

    #[test]
    fn matches_sql_sink() {
        let oracle = CweOracle::new();
        let matches = oracle.match_sinks(&["execute_query", "from_str", "parse"]);
        let cwe_ids: Vec<u32> = matches.iter().map(|e| e.id).collect();
        assert!(cwe_ids.contains(&89), "should match CWE-89 SQLi: {:?}", cwe_ids);
    }

    #[test]
    fn no_match_for_safe_functions() {
        let oracle = CweOracle::new();
        let matches = oracle.match_sinks(&["add", "clone", "to_string"]);
        assert!(matches.is_empty());
    }

    #[test]
    fn injection_entries_complete() {
        let entries = injection::entries();
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&89), "should have CWE-89 SQLi");
        assert!(ids.contains(&78), "should have CWE-78 Command Injection");
        assert!(ids.contains(&79), "should have CWE-79 XSS");
        for entry in &entries {
            assert!(!entry.sinks.is_empty(), "CWE-{} should have sinks", entry.id);
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
    }

    #[test]
    fn format_entries_have_attacks() {
        let entries = format::entries();
        assert!(!entries.is_empty(), "format module should have entries");
        for entry in &entries {
            assert!(!entry.sinks.is_empty(), "CWE-{} should have sinks", entry.id);
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&134), "should have CWE-134 format string");
    }

    #[test]
    fn null_entries_have_attacks() {
        let entries = null::entries();
        assert!(!entries.is_empty(), "null module should have entries");
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&476), "should have CWE-476 NULL deref");
        assert!(ids.contains(&502), "should have CWE-502 deserialization");
        for entry in &entries {
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
    }

    #[test]
    fn overflow_entries_have_attacks() {
        let entries = overflow::entries();
        assert!(!entries.is_empty(), "overflow module should have entries");
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&190), "should have CWE-190 integer overflow");
        assert!(ids.contains(&119), "should have CWE-119 buffer overflow");
        for entry in &entries {
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
    }

    #[test]
    fn traversal_entries_have_attacks() {
        let entries = traversal::entries();
        assert!(!entries.is_empty(), "traversal module should have entries");
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&22), "should have CWE-22 path traversal");
        for entry in &entries {
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
    }

    #[test]
    fn access_entries_have_attacks() {
        let entries = access::entries();
        assert!(!entries.is_empty(), "access module should have entries");
        let ids: Vec<u32> = entries.iter().map(|e| e.id).collect();
        assert!(ids.contains(&287), "should have CWE-287 Improper Authentication");
        assert!(ids.contains(&306), "should have CWE-306 Missing Authentication");
        assert!(ids.contains(&307), "should have CWE-307 Rate Limit");
        assert!(ids.contains(&639), "should have CWE-639 IDOR");
        assert!(ids.contains(&915), "should have CWE-915 Mass Assignment");
        for entry in &entries {
            let attacks = (entry.attack_inputs)();
            assert!(!attacks.is_empty(), "CWE-{} should generate attack inputs", entry.id);
        }
    }

    #[test]
    fn oracle_attacks_for_known_cwe() {
        let oracle = CweOracle::new();
        let sqli_attacks = oracle.attacks_for(89);
        assert!(!sqli_attacks.is_empty(), "CWE-89 should have attack inputs");

        let cmd_attacks = oracle.attacks_for(78);
        assert!(!cmd_attacks.is_empty(), "CWE-78 should have attack inputs");

        let auth_attacks = oracle.attacks_for(287);
        assert!(!auth_attacks.is_empty(), "CWE-287 should have attack inputs");

        let idor_attacks = oracle.attacks_for(639);
        assert!(!idor_attacks.is_empty(), "CWE-639 should have attack inputs");

        let unknown_attacks = oracle.attacks_for(99999);
        assert!(unknown_attacks.is_empty(), "unknown CWE should return empty");
    }

    #[test]
    fn oracle_match_command_injection() {
        let oracle = CweOracle::new();
        let matches = oracle.match_sinks(&["system", "popen"]);
        let ids: Vec<u32> = matches.iter().map(|e| e.id).collect();
        assert!(ids.contains(&78), "should match CWE-78 for system/popen");
    }

    #[test]
    fn oracle_match_path_traversal() {
        let oracle = CweOracle::new();
        let matches = oracle.match_sinks(&["open", "read_file"]);
        let ids: Vec<u32> = matches.iter().map(|e| e.id).collect();
        assert!(ids.contains(&22), "should match CWE-22 for open");
    }
}
