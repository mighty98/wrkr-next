use crate::types::ParamType;
use serde::{Deserialize, Serialize};

/// A concrete value for a parameter, ready for serialization into a test harness.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum SeedValue {
    Bool(bool),
    I64(i64),
    U64(u64),
    F64(f64),
    String(String),
    Bytes(Vec<u8>),
    Vec(Vec<SeedValue>),
    Option(Option<Box<SeedValue>>),
    Tuple(Vec<SeedValue>),
    Null,
}

/// Generate a set of boundary-value seed inputs for a given type.
pub fn seeds_for_type(ty: &ParamType) -> Vec<SeedValue> {
    match ty {
        ParamType::Bool => vec![SeedValue::Bool(false), SeedValue::Bool(true)],

        ParamType::I8 => int_seeds(i8::MIN as i64, i8::MAX as i64),
        ParamType::I16 => int_seeds(i16::MIN as i64, i16::MAX as i64),
        ParamType::I32 => int_seeds(i32::MIN as i64, i32::MAX as i64),
        ParamType::I64 | ParamType::Isize => int_seeds(i64::MIN, i64::MAX),
        ParamType::I128 => int_seeds(i64::MIN, i64::MAX),

        ParamType::U8 => uint_seeds(u8::MAX as u64),
        ParamType::U16 => uint_seeds(u16::MAX as u64),
        ParamType::U32 => uint_seeds(u32::MAX as u64),
        ParamType::U64 | ParamType::Usize => uint_seeds(u64::MAX),
        ParamType::U128 => uint_seeds(u64::MAX),

        ParamType::F32 | ParamType::F64 => float_seeds(),
        ParamType::String | ParamType::Str => string_seeds(),
        ParamType::Bytes => bytes_seeds(),

        ParamType::Vec(inner) | ParamType::Slice(inner) => {
            let element_seeds = seeds_for_type(inner);
            let first = element_seeds.first().cloned();
            vec![
                SeedValue::Vec(vec![]),
                SeedValue::Vec(first.clone().into_iter().collect()),
                SeedValue::Vec(element_seeds.into_iter().take(5).collect()),
            ]
        }

        ParamType::Option(inner) => {
            let mut out = vec![SeedValue::Option(None)];
            for seed in seeds_for_type(inner).into_iter().take(3) {
                out.push(SeedValue::Option(Some(Box::new(seed))));
            }
            out
        }

        ParamType::Result(ok, _) => seeds_for_type(ok),

        ParamType::Ref(inner) | ParamType::MutRef(inner) => seeds_for_type(inner),

        ParamType::Tuple(types) => {
            let first_seeds: Vec<SeedValue> = types.iter()
                .map(|t| seeds_for_type(t).into_iter().next().unwrap_or(SeedValue::Null))
                .collect();
            vec![SeedValue::Tuple(first_seeds)]
        }

        ParamType::Unknown(_) => vec![SeedValue::Null],
    }
}

/// Generate the cartesian product of seeds for a parameter list (capped).
pub fn seed_matrix(param_types: &[ParamType]) -> Vec<Vec<SeedValue>> {
    const MAX_COMBINATIONS: usize = 256;

    if param_types.is_empty() {
        return vec![vec![]];
    }

    let per_param: Vec<Vec<SeedValue>> = param_types.iter()
        .map(seeds_for_type)
        .collect();

    let mut result: Vec<Vec<SeedValue>> = vec![vec![]];

    for param_seeds in &per_param {
        let mut expanded = Vec::new();
        for existing in &result {
            for seed in param_seeds {
                let mut row = existing.clone();
                row.push(seed.clone());
                expanded.push(row);
                if expanded.len() >= MAX_COMBINATIONS {
                    return expanded;
                }
            }
        }
        result = expanded;
    }

    result
}

fn int_seeds(min: i64, max: i64) -> Vec<SeedValue> {
    vec![
        SeedValue::I64(0),
        SeedValue::I64(1),
        SeedValue::I64(-1),
        SeedValue::I64(min),
        SeedValue::I64(max),
        SeedValue::I64(min + 1),
        SeedValue::I64(max - 1),
    ]
}

fn uint_seeds(max: u64) -> Vec<SeedValue> {
    vec![
        SeedValue::U64(0),
        SeedValue::U64(1),
        SeedValue::U64(max),
        SeedValue::U64(max - 1),
        SeedValue::U64(max / 2),
    ]
}

fn float_seeds() -> Vec<SeedValue> {
    vec![
        SeedValue::F64(0.0),
        SeedValue::F64(1.0),
        SeedValue::F64(-1.0),
        SeedValue::F64(f64::MIN),
        SeedValue::F64(f64::MAX),
        SeedValue::F64(f64::NAN),
        SeedValue::F64(f64::INFINITY),
        SeedValue::F64(f64::NEG_INFINITY),
        SeedValue::F64(f64::EPSILON),
    ]
}

fn string_seeds() -> Vec<SeedValue> {
    vec![
        SeedValue::String(String::new()),
        SeedValue::String("a".into()),
        SeedValue::String("hello world".into()),
        SeedValue::String("\0".into()),
        SeedValue::String("\n\r\t".into()),
        SeedValue::String("a".repeat(10_000)),
        SeedValue::String("\u{FEFF}".into()),
        SeedValue::String("'; DROP TABLE users; --".into()),
        SeedValue::String("<script>alert(1)</script>".into()),
        SeedValue::String("../../../etc/passwd".into()),
    ]
}

fn bytes_seeds() -> Vec<SeedValue> {
    vec![
        SeedValue::Bytes(vec![]),
        SeedValue::Bytes(vec![0]),
        SeedValue::Bytes(vec![0xFF]),
        SeedValue::Bytes(vec![0xFF, 0x00, 0x00, 0x00]),
        SeedValue::Bytes(vec![0; 10_000]),
    ]
}

/// Best-effort parse of Debug-format input display (e.g. "[I64(42), String(\"hi\")]") back to Vec<SeedValue>.
/// Used for crash-pattern learning from previous runs.
pub fn parse_seed_inputs_from_display(s: &str) -> Option<Vec<SeedValue>> {
    let s = s.trim();
    let s = s.strip_prefix('[')?.strip_suffix(']')?;
    if s.trim().is_empty() {
        return Some(vec![]);
    }
    let mut out = Vec::new();
    let mut rest = s;
    while !rest.trim().is_empty() {
        let (val, remaining) = parse_one_seed(rest)?;
        out.push(val);
        rest = remaining.trim_start_matches(',').trim();
    }
    Some(out)
}

fn parse_one_seed(s: &str) -> Option<(SeedValue, &str)> {
    let s = s.trim();
    if let Some(rest) = s.strip_prefix("I64(") {
        let end = rest.find(')')?;
        let n: i64 = rest[..end].trim().parse().ok()?;
        return Some((SeedValue::I64(n), rest[end + 1..].trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("U64(") {
        let end = rest.find(')')?;
        let n: u64 = rest[..end].trim().parse().ok()?;
        return Some((SeedValue::U64(n), rest[end + 1..].trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("Bool(true)") {
        return Some((SeedValue::Bool(true), rest.trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("Bool(false)") {
        return Some((SeedValue::Bool(false), rest.trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("F64(") {
        let end = rest.find(')')?;
        let n: f64 = rest[..end].trim().parse().ok()?;
        return Some((SeedValue::F64(n), rest[end + 1..].trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("String(") {
        let (inner, remaining) = parse_quoted_string(rest)?;
        return Some((SeedValue::String(inner), remaining.trim_start_matches(',')));
    }
    if s.starts_with("Null") {
        return Some((SeedValue::Null, s[4..].trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("Option(None)") {
        return Some((SeedValue::Option(None), rest.trim_start_matches(',')));
    }
    if let Some(rest) = s.strip_prefix("Option(Some(") {
        let (inner, remaining) = parse_one_seed(rest)?;
        let remaining = remaining.trim_start_matches(')').trim_start_matches(',');
        return Some((SeedValue::Option(Some(Box::new(inner))), remaining));
    }
    if let Some(rest) = s.strip_prefix("Vec([") {
        let mut items = Vec::new();
        let mut r = rest;
        while !r.trim().starts_with("])") && !r.trim().is_empty() {
            let (val, remaining) = parse_one_seed(r)?;
            items.push(val);
            r = remaining.trim_start_matches(',').trim();
        }
        let r = r.trim_start_matches(']').trim_start_matches(')').trim_start_matches(',');
        return Some((SeedValue::Vec(items), r));
    }
    None
}

fn parse_quoted_string(s: &str) -> Option<(String, &str)> {
    let s = s.trim();
    let quote = s.chars().next()?;
    if quote != '"' {
        return None;
    }
    let mut out = String::new();
    let mut i = 1;
    let chars: Vec<char> = s.chars().collect();
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && i + 1 < chars.len() {
            i += 1;
            match chars[i] {
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                't' => out.push('\t'),
                '\\' => out.push('\\'),
                '"' => out.push('"'),
                _ => out.push(chars[i]),
            }
            i += 1;
            continue;
        }
        if c == '"' {
            let remaining = s[i + 1..].trim_start_matches(')').trim_start_matches(',');
            return Some((out, remaining));
        }
        out.push(c);
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn int_seed_count() {
        let seeds = seeds_for_type(&ParamType::I32);
        assert!(seeds.len() >= 5);
    }

    #[test]
    fn string_includes_attack_payloads() {
        let seeds = seeds_for_type(&ParamType::String);
        let texts: Vec<String> = seeds.iter().filter_map(|s| {
            if let SeedValue::String(t) = s { Some(t.clone()) } else { None }
        }).collect();
        assert!(texts.iter().any(|t| t.contains("DROP TABLE")));
        assert!(texts.iter().any(|t| t.contains("<script>")));
        assert!(texts.iter().any(|t| t.contains("../../../")));
    }

    #[test]
    fn option_includes_none() {
        let seeds = seeds_for_type(&ParamType::Option(Box::new(ParamType::I32)));
        let has_none = seeds.iter().any(|s| matches!(s, SeedValue::Option(None)));
        assert!(has_none);
    }

    #[test]
    fn matrix_caps_at_limit() {
        let types = vec![ParamType::I32; 5];
        let matrix = seed_matrix(&types);
        assert!(matrix.len() <= 256);
    }

    #[test]
    fn matrix_single_param() {
        let types = vec![ParamType::Bool];
        let matrix = seed_matrix(&types);
        assert_eq!(matrix.len(), 2); // true, false
    }

    #[test]
    fn parse_seed_display_basic() {
        let parsed = parse_seed_inputs_from_display("[I64(42), String(\"hi\")]");
        assert!(parsed.is_some());
        let p = parsed.unwrap();
        assert_eq!(p.len(), 2);
        assert!(matches!(&p[0], SeedValue::I64(42)));
        assert!(matches!(&p[1], SeedValue::String(s) if s == "hi"));
    }

    #[test]
    fn parse_seed_display_empty() {
        assert_eq!(parse_seed_inputs_from_display("[]").unwrap(), vec![]);
    }
}
