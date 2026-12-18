use super::{CweCategory, CweEntry};
use crate::seeds::SeedValue;

pub fn entries() -> Vec<CweEntry> {
    vec![
        CweEntry {
            id: 476,
            name: "NULL Pointer Dereference",
            category: CweCategory::NullDeref,
            sinks: &[
                "unwrap", "expect", "unwrap_or", "unwrap_unchecked",
                "as_ref", "as_mut", "deref",
                "get", "index", "nth",
                "None", "null", "nullptr",
            ],
            attack_inputs: null_attacks,
        },
        CweEntry {
            id: 502,
            name: "Deserialization of Untrusted Data",
            category: CweCategory::Deserialization,
            sinks: &[
                "deserialize", "from_str", "from_bytes", "from_json",
                "from_yaml", "from_toml", "pickle_load", "unmarshal",
                "decode", "from_reader", "parse",
            ],
            attack_inputs: deser_attacks,
        },
    ]
}

fn null_attacks() -> Vec<SeedValue> {
    vec![
        SeedValue::Option(None),
        SeedValue::Null,
        SeedValue::String(String::new()),
        SeedValue::Bytes(vec![]),
        SeedValue::Vec(vec![]),
    ]
}

fn deser_attacks() -> Vec<SeedValue> {
    let deeply_nested = build_nested_json(200);
    vec![
        SeedValue::String(String::new()),
        SeedValue::String("null".into()),
        SeedValue::String("undefined".into()),
        SeedValue::String("{".into()),
        SeedValue::String("{{{{".into()),
        SeedValue::String("[".repeat(1000)),
        SeedValue::String(deeply_nested),
        SeedValue::String("{\"__proto__\":{\"isAdmin\":true}}".into()),
        SeedValue::String("{\"constructor\":{\"prototype\":{\"isAdmin\":true}}}".into()),
        SeedValue::Bytes(vec![0x00; 1000]),
        SeedValue::Bytes(vec![0xFF; 1000]),
    ]
}

fn build_nested_json(depth: usize) -> String {
    let mut s = String::new();
    for _ in 0..depth {
        s.push_str("{\"a\":");
    }
    s.push_str("1");
    for _ in 0..depth {
        s.push('}');
    }
    s
}
