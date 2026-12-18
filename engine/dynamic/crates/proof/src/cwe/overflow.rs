use super::{CweCategory, CweEntry};
use crate::seeds::SeedValue;

pub fn entries() -> Vec<CweEntry> {
    vec![
        CweEntry {
            id: 190,
            name: "Integer Overflow or Wraparound",
            category: CweCategory::Overflow,
            sinks: &[
                "checked_add", "checked_sub", "checked_mul", "wrapping_add",
                "wrapping_sub", "wrapping_mul", "overflowing_add", "overflowing_sub",
                "saturating_add", "saturating_sub", "pow", "abs",
                "as", "try_into", "try_from",
                "atoi", "strtol", "strtoul", "parseInt", "parseFloat",
            ],
            attack_inputs: overflow_attacks,
        },
        CweEntry {
            id: 119,
            name: "Buffer Overflow",
            category: CweCategory::Overflow,
            sinks: &[
                "strcpy", "strcat", "gets", "sprintf", "vsprintf",
                "strncpy", "memcpy", "scanf", "sscanf",
            ],
            attack_inputs: buffer_overflow_attacks,
        },
        CweEntry {
            id: 400,
            name: "Uncontrolled Resource Consumption",
            category: CweCategory::ResourceExhaustion,
            sinks: &[
                "allocate", "malloc", "Vec::with_capacity",
                "reserve", "resize", "extend", "repeat",
            ],
            attack_inputs: resource_attacks,
        },
    ]
}

fn buffer_overflow_attacks() -> Vec<SeedValue> {
    vec![
        SeedValue::String("A".repeat(100)),
        SeedValue::String("A".repeat(1000)),
        SeedValue::String("\x00".repeat(50)),
        SeedValue::Bytes(vec![0x41; 200]),
        SeedValue::String("A".repeat(98)),
    ]
}

fn overflow_attacks() -> Vec<SeedValue> {
    vec![
        SeedValue::I64(i64::MAX),
        SeedValue::I64(i64::MIN),
        SeedValue::I64(i64::MAX - 1),
        SeedValue::I64(i64::MIN + 1),
        SeedValue::U64(u64::MAX),
        SeedValue::U64(u64::MAX - 1),
        SeedValue::I64(i32::MAX as i64 + 1),
        SeedValue::I64(i32::MIN as i64 - 1),
        SeedValue::I64(i16::MAX as i64 + 1),
        SeedValue::I64(i16::MIN as i64 - 1),
    ]
}

fn resource_attacks() -> Vec<SeedValue> {
    vec![
        SeedValue::U64(u32::MAX as u64),
        SeedValue::U64(1_000_000_000),
        SeedValue::String("a".repeat(100_000)),
        SeedValue::Bytes(vec![0xFF; 100_000]),
        SeedValue::I64(-1),
        SeedValue::U64(0),
    ]
}
