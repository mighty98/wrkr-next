//! Structured mutations for coverage-guided fuzzing.
//!
//! Type-aware mutations, boundary values, and dictionary-based payloads
//! (SQL keywords, XSS, command injection, path traversal, sink names).

use crate::payload_gen::dictionary_for_fuzzing;
use crate::seeds::SeedValue;
use crate::types::{extract_params, ParamType};
use wrkr_parser::Language;

/// Sink function names that may be interesting to pass as strings.
pub static DICT_SINKS: &[&str] = &[
    "execute", "query", "exec", "system", "popen", "eval",
    "innerHTML", "document.write", "open", "read_file",
];

/// Boundary values for integers.
pub const BOUNDARY_I64: &[i64] = &[
    0,
    -1,
    1,
    i64::MIN,
    i64::MAX,
    i32::MAX as i64,
    i32::MIN as i64,
];

/// Boundary values for u64.
pub const BOUNDARY_U64: &[u64] = &[0, 1, u64::MAX, u32::MAX as u64];

/// Boundary string lengths.
pub const BOUNDARY_STR_LENS: &[usize] = &[0, 1, 256, 1024, 65536];

/// Mutation strategy index.
#[derive(Debug, Clone, Copy)]
pub enum MutationStrategy {
    /// Original random-style (bit flip, +1, -1, etc.)
    Random,
    /// Replace with boundary value for type
    Boundary,
    /// Replace with dictionary entry (SQL, XSS, CMD, PATH, SINK)
    Dictionary,
    /// Type-aware: extend/truncate strings, increment ints, etc.
    TypeAware,
}

/// Get param types for the first function in source.
pub fn get_param_types(source: &str, lang: Language) -> Vec<ParamType> {
    extract_params(source, lang)
        .first()
        .map(|params| params.iter().map(|p| p.ty.clone()).collect())
        .unwrap_or_default()
}

/// Mutate a single value with a structured strategy.
pub fn mutate_value_structured(
    v: &SeedValue,
    param_idx: usize,
    strategy: MutationStrategy,
    seed: u64,
) -> SeedValue {
    match strategy {
        MutationStrategy::Random => mutate_random(v, seed),
        MutationStrategy::Boundary => mutate_boundary(v, param_idx, seed),
        MutationStrategy::Dictionary => mutate_dictionary(v, seed),
        MutationStrategy::TypeAware => mutate_type_aware(v, seed),
    }
}

fn mutate_random(v: &SeedValue, seed: u64) -> SeedValue {
    let s = (seed % 8) as usize;
    match v {
        SeedValue::I64(n) => match s {
            0 => SeedValue::I64(n.wrapping_add(1)),
            1 => SeedValue::I64(n.wrapping_sub(1)),
            2 => SeedValue::I64(n.wrapping_neg()),
            3 => SeedValue::I64(0),
            4 => SeedValue::I64(n ^ (1 << ((seed % 64) as u32))),
            _ => SeedValue::I64(n.wrapping_add((seed as i64).wrapping_mul(17))),
        },
        SeedValue::U64(n) => match s {
            0 => SeedValue::U64(n.wrapping_add(1)),
            1 => SeedValue::U64(n.wrapping_sub(1)),
            2 => SeedValue::U64(0),
            3 => SeedValue::U64(n ^ (1 << ((seed % 64) as u32))),
            _ => SeedValue::U64(n.wrapping_add((seed as u64).wrapping_mul(17))),
        },
        SeedValue::String(st) => match s {
            0 if st.is_empty() => SeedValue::String("a".into()),
            0 => {
                let mut m = st.clone();
                m.push_str(&st[..1.min(st.len())]);
                SeedValue::String(m)
            }
            1 if st.len() > 1 => SeedValue::String(st[..st.len() - 1].to_string()),
            2 if !st.is_empty() => {
                let mut m = st.clone();
                let chars: Vec<(usize, char)> = m.char_indices().collect();
                if !chars.is_empty() {
                    let (byte_idx, c) = chars[(seed as usize) % chars.len()];
                    let new_c = char::from_u32((c as u32).wrapping_add(1) % 128).unwrap_or('?');
                    m.replace_range(byte_idx..byte_idx + c.len_utf8(), &new_c.to_string());
                }
                SeedValue::String(m)
            }
            3 if !st.is_empty() => {
                let mut m = st.clone();
                m.push_str(st);
                SeedValue::String(m)
            }
            _ => SeedValue::String(if st.is_empty() { "a".into() } else { format!("{}{}", st, &st[..1.min(st.len())]) }),
        },
        SeedValue::Bool(b) => SeedValue::Bool(!b),
        SeedValue::F64(f) => SeedValue::F64(-f),
        SeedValue::Bytes(b) => match s {
            0 if b.is_empty() => SeedValue::Bytes(vec![0xFF]),
            0 if !b.is_empty() => {
                let mut m = b.clone();
                m[0] = m[0].wrapping_add(1);
                SeedValue::Bytes(m)
            }
            1 if b.len() > 1 => SeedValue::Bytes(b[..b.len() - 1].to_vec()),
            2 if !b.is_empty() => {
                let mut m = b.clone();
                let idx = (seed as usize) % m.len();
                m[idx] = m[idx].wrapping_add(1);
                SeedValue::Bytes(m)
            }
            _ => SeedValue::Bytes([b.as_slice(), b.as_slice()].concat()),
        },
        SeedValue::Vec(vec) => match s {
            0 if vec.is_empty() => SeedValue::Vec(vec![SeedValue::Null]),
            0 => {
                let mut m = vec.clone();
                m.push(m[0].clone());
                SeedValue::Vec(m)
            }
            1 if vec.len() > 1 => SeedValue::Vec(vec[..vec.len() - 1].to_vec()),
            2 if !vec.is_empty() => {
                let mut m = vec.clone();
                m.extend_from_slice(vec);
                SeedValue::Vec(m)
            }
            _ => SeedValue::Vec(if vec.is_empty() {
                vec![SeedValue::Null]
            } else {
                let mut m = vec.clone();
                m.push(mutate_random(&m[0], seed + 1));
                m
            }),
        },
        SeedValue::Option(Some(inner)) => {
            SeedValue::Option(Some(Box::new(mutate_random(inner, seed))))
        }
        SeedValue::Option(None) => SeedValue::Option(Some(Box::new(SeedValue::Null))),
        SeedValue::Tuple(items) => SeedValue::Tuple(
            items
                .iter()
                .enumerate()
                .map(|(i, x)| mutate_random(x, seed + i as u64))
                .collect(),
        ),
        SeedValue::Null => SeedValue::I64(0),
    }
}

fn mutate_boundary(v: &SeedValue, _param_idx: usize, seed: u64) -> SeedValue {
    match v {
        SeedValue::I64(_) => {
            let idx = (seed as usize) % BOUNDARY_I64.len();
            SeedValue::I64(BOUNDARY_I64[idx])
        }
        SeedValue::U64(_) => {
            let idx = (seed as usize) % BOUNDARY_U64.len();
            SeedValue::U64(BOUNDARY_U64[idx])
        }
        SeedValue::String(_) => {
            let len_idx = (seed as usize) % BOUNDARY_STR_LENS.len();
            let len = BOUNDARY_STR_LENS[len_idx];
            SeedValue::String(if len == 0 {
                String::new()
            } else {
                "x".repeat(len)
            })
        }
        SeedValue::Vec(vec) => {
            if (seed % 2) == 0 {
                SeedValue::Vec(vec![])
            } else if !vec.is_empty() {
                let mut m = vec.clone();
                m.push(m[0].clone());
                SeedValue::Vec(m)
            } else {
                SeedValue::Vec(vec![SeedValue::I64(0)])
            }
        }
        SeedValue::Bool(_) => SeedValue::Bool((seed % 2) == 1),
        _ => mutate_random(v, seed),
    }
}

fn mutate_dictionary(v: &SeedValue, seed: u64) -> SeedValue {
    let cwe_dict = dictionary_for_fuzzing();
    let total_len = cwe_dict.len() + DICT_SINKS.len();
    let s = if total_len == 0 {
        "x".to_string()
    } else {
        let idx = (seed as usize) % total_len;
        if idx < cwe_dict.len() {
            cwe_dict[idx].clone()
        } else {
            DICT_SINKS[idx - cwe_dict.len()].to_string()
        }
    };

    match v {
        SeedValue::String(_) => SeedValue::String(s),
        SeedValue::Bytes(_) => SeedValue::Bytes(s.into_bytes()),
        _ => SeedValue::String(s),
    }
}

fn mutate_type_aware(v: &SeedValue, seed: u64) -> SeedValue {
    match v {
        SeedValue::I64(n) => {
            match (seed % 6) as u32 {
                0 => SeedValue::I64(n.wrapping_add(1)),
                1 => SeedValue::I64(n.wrapping_sub(1)),
                2 => SeedValue::I64(n.wrapping_mul(2)),
                3 => SeedValue::I64(n / 2),
                4 => SeedValue::I64(n.wrapping_neg()),
                _ => SeedValue::I64(0),
            }
        }
        SeedValue::U64(n) => {
            match (seed % 5) as u32 {
                0 => SeedValue::U64(n.wrapping_add(1)),
                1 => SeedValue::U64(n.saturating_sub(1)),
                2 => SeedValue::U64(n.wrapping_mul(2)),
                3 => SeedValue::U64(0),
                _ => SeedValue::U64(u64::MAX),
            }
        }
        SeedValue::String(s) => {
            match (seed % 6) as u32 {
                0 if s.is_empty() => SeedValue::String("a".into()),
                0 => SeedValue::String(format!("{}{}", s, &s[..1.min(s.len())])),
                1 if s.len() > 1 => SeedValue::String(s[..s.len() - 1].to_string()),
                2 => SeedValue::String(format!("{}{}", s, s)),
                3 => SeedValue::String(String::new()),
                4 if !s.is_empty() => {
                    let mut m = s.clone();
                    let count = s.chars().count();
                    if count > 0 {
                        let idx = (seed as usize) % count;
                        if let Some((i, c)) = s.char_indices().nth(idx) {
                            let repl = char::from_u32((c as u32).wrapping_add(1) % 128).unwrap_or('?');
                            m.replace_range(i..i + c.len_utf8(), &repl.to_string());
                        }
                    }
                    SeedValue::String(m)
                }
                _ => SeedValue::String("x".repeat(256)),
            }
        }
        SeedValue::Vec(vec) => {
            if vec.is_empty() {
                SeedValue::Vec(vec![SeedValue::I64(0)])
            } else {
                let mut m = vec.clone();
                m.extend_from_slice(vec);
                SeedValue::Vec(m)
            }
        }
        _ => mutate_random(v, seed),
    }
}

/// Mutate an entire input vector with a strategy, optionally targeting a specific param.
pub fn mutate_inputs_structured(
    inputs: &[SeedValue],
    _param_types: &[ParamType],
    strategy: MutationStrategy,
    seed: u64,
) -> Vec<SeedValue> {
    if inputs.is_empty() {
        return inputs.to_vec();
    }
    let target_idx = (seed as usize) % inputs.len();
    inputs
        .iter()
        .enumerate()
        .map(|(i, v)| {
            if i == target_idx {
                mutate_value_structured(v, i, strategy, seed)
            } else {
                v.clone()
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutate_boundary_i64_produces_valid_values() {
        let v = SeedValue::I64(42);
        for i in 0..10 {
            let m = mutate_value_structured(&v, 0, MutationStrategy::Boundary, i);
            if let SeedValue::I64(n) = m {
                assert!(BOUNDARY_I64.contains(&n), "boundary mutation should produce boundary value");
            }
        }
    }

    #[test]
    fn mutate_dictionary_produces_strings() {
        let v = SeedValue::String("hello".into());
        let cwe_dict = dictionary_for_fuzzing();
        let mut found_payload = false;
        for i in 0..100 {
            let m = mutate_value_structured(&v, 0, MutationStrategy::Dictionary, i);
            if let SeedValue::String(s) = &m {
                assert!(!s.is_empty());
                if cwe_dict.iter().any(|p| p == s) || DICT_SINKS.contains(&s.as_str()) {
                    found_payload = true;
                    break;
                }
            }
        }
        assert!(found_payload, "dictionary mutation should eventually produce known payload");
    }

    #[test]
    fn mutate_type_aware_string_extends_or_truncates() {
        let v = SeedValue::String("hi".into());
        let mut saw_change = false;
        for i in 0..20 {
            let m = mutate_value_structured(&v, 0, MutationStrategy::TypeAware, i);
            if let SeedValue::String(s) = &m {
                if s != "hi" {
                    saw_change = true;
                    break;
                }
            }
        }
        assert!(saw_change, "type-aware mutation should sometimes change string");
    }

    #[test]
    fn mutate_inputs_structured_preserves_length() {
        let inputs = vec![SeedValue::I64(1), SeedValue::String("x".into())];
        let types = vec![ParamType::I64, ParamType::String];
        let m = mutate_inputs_structured(&inputs, &types, MutationStrategy::Random, 0);
        assert_eq!(m.len(), inputs.len());
    }
}
