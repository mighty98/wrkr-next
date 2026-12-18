use super::{CweCategory, CweEntry};
use crate::seeds::SeedValue;

pub fn entries() -> Vec<CweEntry> {
    vec![
        CweEntry {
            id: 22,
            name: "Path Traversal",
            category: CweCategory::PathTraversal,
            sinks: &[
                "open", "read_to_string", "read", "write",
                "File::create", "File::open", "OpenOptions",
                "fs::read", "fs::write", "readFile", "writeFile",
                "os.path.join", "path.join",
            ],
            attack_inputs: path_attacks,
        },
    ]
}

fn path_attacks() -> Vec<SeedValue> {
    vec![
        SeedValue::String("../../../etc/passwd".into()),
        SeedValue::String("..\\..\\..\\windows\\system32\\config\\sam".into()),
        SeedValue::String("/etc/shadow".into()),
        SeedValue::String("....//....//....//etc/passwd".into()),
        SeedValue::String("%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd".into()),
        SeedValue::String("/dev/null".into()),
        SeedValue::String("\0/etc/passwd".into()),
        SeedValue::String("file:///etc/passwd".into()),
        SeedValue::String("/proc/self/environ".into()),
    ]
}
