use crate::seeds::SeedValue;
use crate::store::Invariant;

/// A single observed execution trace for one function call.
#[derive(Debug, Clone)]
pub struct Trace {
    pub inputs: Vec<SeedValue>,
    pub output: TraceOutput,
    pub duration_us: u64,
}

#[derive(Debug, Clone)]
pub enum TraceOutput {
    Value(SeedValue),
    Error(String),
    Panic(String),
    Timeout,
}

/// Mines invariants from a set of execution traces (Daikon-style).
///
/// For each set of traces for a function, we observe patterns and
/// emit invariants only when they hold across ALL successful observations.
pub fn mine_invariants(traces: &[Trace]) -> Vec<Invariant> {
    if traces.is_empty() {
        return vec![];
    }

    let mut invariants = Vec::new();

    let successful: Vec<&Trace> = traces.iter()
        .filter(|t| matches!(t.output, TraceOutput::Value(_)))
        .collect();

    let panicked: Vec<&Trace> = traces.iter()
        .filter(|t| matches!(t.output, TraceOutput::Panic(_)))
        .collect();

    if !successful.is_empty() && panicked.is_empty() {
        invariants.push(Invariant::NeverPanics);
    }

    // Only emit AlwaysReturnsOk when outputs actually look like Result::Ok — require at least one "Ok(" to confirm Result type
    let all_ok_like = successful.iter().all(|t| is_ok_like(&t.output));
    let has_ok_result = successful.iter().any(|t| matches!(&t.output, TraceOutput::Value(SeedValue::String(s)) if s.starts_with("Ok(")));
    if !successful.is_empty() && all_ok_like && has_ok_result {
        invariants.push(Invariant::AlwaysReturnsOk);
    }

    if !successful.is_empty() {
        let param_count = successful[0].inputs.len();
        for i in 0..param_count {
            let param_name = format!("param_{}", i);
            invariants.extend(mine_param_invariants(&successful, i, &param_name));
        }
    }

    invariants.extend(mine_return_invariants(&successful));

    invariants
}

fn mine_param_invariants(traces: &[&Trace], param_idx: usize, name: &str) -> Vec<Invariant> {
    let mut invariants = Vec::new();

    let values: Vec<&SeedValue> = traces.iter()
        .filter_map(|t| t.inputs.get(param_idx))
        .collect();

    if values.is_empty() {
        return invariants;
    }

    if values.iter().all(|v| !is_empty_value(v)) {
        invariants.push(Invariant::ParamNonEmpty { param: name.to_string() });
    }

    // ParamNonNull: if no trace has a null/None param at this position
    if values.iter().all(|v| !is_null_value(v)) {
        invariants.push(Invariant::ParamNonNull { param: name.to_string() });
    }

    // ParamMaxLength: track max observed string/vec length
    let lengths: Vec<usize> = values.iter().filter_map(|v| match v {
        SeedValue::String(s) => Some(s.len()),
        SeedValue::Vec(v) => Some(v.len()),
        SeedValue::Bytes(b) => Some(b.len()),
        _ => None,
    }).collect();
    if lengths.len() >= 2 {
        let max_len = *lengths.iter().max().unwrap();
        invariants.push(Invariant::ParamMaxLength { param: name.to_string(), max_len });
    }

    let nums: Vec<i64> = values.iter().filter_map(|v| extract_i64(v)).collect();
    if nums.len() >= 2 {
        let min = *nums.iter().min().unwrap();
        let max = *nums.iter().max().unwrap();
        invariants.push(Invariant::ParamRange { param: name.to_string(), min, max });
    }

    invariants
}

fn mine_return_invariants(traces: &[&Trace]) -> Vec<Invariant> {
    let mut invariants = Vec::new();

    let nums: Vec<i64> = traces.iter()
        .filter_map(|t| match &t.output {
            TraceOutput::Value(v) => extract_i64(v),
            _ => None,
        })
        .collect();

    if nums.len() >= 2 {
        let min = *nums.iter().min().unwrap();
        let max = *nums.iter().max().unwrap();
        invariants.push(Invariant::ReturnRange { min, max });
    }

    // ReturnNonEmpty: all successful outputs are non-empty
    let all_non_empty = traces.iter().all(|t| match &t.output {
        TraceOutput::Value(v) => !is_empty_value(v),
        _ => true,
    });
    if all_non_empty && !traces.is_empty() {
        invariants.push(Invariant::ReturnNonEmpty);
    }

    invariants
}

fn is_ok_like(output: &TraceOutput) -> bool {
    match output {
        TraceOutput::Value(SeedValue::String(s)) => {
            s.starts_with("Ok(") || s == "Ok" || s == "true" || s == "Some("
        }
        TraceOutput::Error(_) | TraceOutput::Panic(_) | TraceOutput::Timeout => false,
        TraceOutput::Value(_) => false, // Non-string values (integers, etc.) are NOT ok-like
    }
}

fn is_empty_value(v: &SeedValue) -> bool {
    match v {
        SeedValue::String(s) => s.is_empty(),
        SeedValue::Vec(v) => v.is_empty(),
        SeedValue::Bytes(b) => b.is_empty(),
        SeedValue::Null => true,
        SeedValue::Option(None) => true,
        _ => false,
    }
}

fn is_null_value(v: &SeedValue) -> bool {
    matches!(v, SeedValue::Null | SeedValue::Option(None))
}

fn extract_i64(v: &SeedValue) -> Option<i64> {
    match v {
        SeedValue::I64(n) => Some(*n),
        SeedValue::U64(n) => i64::try_from(*n).ok(),
        _ => None,
    }
}

/// Given old invariants and new traces, refine:
/// keep invariants that still hold, add newly discovered ones.
pub fn refine_invariants(existing: &[Invariant], new_traces: &[Trace]) -> Vec<Invariant> {
    let freshly_mined = mine_invariants(new_traces);

    let mut result: Vec<Invariant> = existing.iter()
        .filter(|inv| freshly_mined.contains(inv))
        .cloned()
        .collect();

    for inv in &freshly_mined {
        if !result.contains(inv) {
            result.push(inv.clone());
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mines_never_panics() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::I64(2)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::I64(5)],
                output: TraceOutput::Value(SeedValue::I64(10)),
                duration_us: 120,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::NeverPanics));
        // AlwaysReturnsOk is NOT emitted for functions that return integers
        assert!(!inv.contains(&Invariant::AlwaysReturnsOk));
    }

    #[test]
    fn mines_always_returns_ok_for_result_types() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::String("Ok(42)".into())),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::I64(2)],
                output: TraceOutput::Value(SeedValue::String("Ok(100)".into())),
                duration_us: 120,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::AlwaysReturnsOk));
    }

    #[test]
    fn no_never_panics_if_any_panic() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::I64(2)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::I64(0)],
                output: TraceOutput::Panic("divide by zero".into()),
                duration_us: 50,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(!inv.contains(&Invariant::NeverPanics));
    }

    #[test]
    fn mines_param_range() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(10)],
                output: TraceOutput::Value(SeedValue::I64(20)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::I64(50)],
                output: TraceOutput::Value(SeedValue::I64(100)),
                duration_us: 100,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::ParamRange { param: "param_0".into(), min: 10, max: 50 }));
        assert!(inv.contains(&Invariant::ReturnRange { min: 20, max: 100 }));
    }

    #[test]
    fn mines_param_non_empty() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::String("hello".into())],
                output: TraceOutput::Value(SeedValue::I64(5)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::String("world".into())],
                output: TraceOutput::Value(SeedValue::I64(5)),
                duration_us: 100,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::ParamNonEmpty { param: "param_0".into() }));
    }

    #[test]
    fn empty_traces_empty_invariants() {
        let inv = mine_invariants(&[]);
        assert!(inv.is_empty());
    }

    #[test]
    fn mines_param_non_null() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::I64(2)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::String("hello".into())],
                output: TraceOutput::Value(SeedValue::I64(5)),
                duration_us: 100,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::ParamNonNull { param: "param_0".into() }));
    }

    #[test]
    fn mines_param_max_length() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::String("hi".into())],
                output: TraceOutput::Value(SeedValue::I64(2)),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::String("hello".into())],
                output: TraceOutput::Value(SeedValue::I64(5)),
                duration_us: 100,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::ParamMaxLength { param: "param_0".into(), max_len: 5 }));
    }

    #[test]
    fn mines_return_non_empty() {
        let traces = vec![
            Trace {
                inputs: vec![SeedValue::I64(1)],
                output: TraceOutput::Value(SeedValue::String("a".into())),
                duration_us: 100,
            },
            Trace {
                inputs: vec![SeedValue::I64(2)],
                output: TraceOutput::Value(SeedValue::String("xy".into())),
                duration_us: 100,
            },
        ];
        let inv = mine_invariants(&traces);
        assert!(inv.contains(&Invariant::ReturnNonEmpty));
    }
}
