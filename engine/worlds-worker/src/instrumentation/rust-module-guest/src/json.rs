//! Values with JavaScript semantics, as the reference control runtime
//! (packages/contracts/src/controls.mjs) sees them: JSON text in and out,
//! object keys in JavaScript property order, numbers as IEEE doubles written
//! the way ECMAScript writes them, and the few non-JSON values a product can
//! hand a control (undefined, non-finite numbers, functions, cycles, big
//! integers). Canonical JSON, argument digests and argument shapes follow
//! packages/contracts/conformance/README.md exactly.

use crate::sha256::sha256_hex;
use std::cmp::Ordering;
use std::fmt::Write as _;

/// A value as the control runtime handles it.
#[derive(Clone, Debug)]
pub enum Value {
    /// JavaScript `undefined`: an absent value.
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Value>),
    Object(Object),
    /// A control reference (a callable proxy in JavaScript).
    Control(Box<Reference>),
    /// A value JSON cannot hold and that has no other variant: `function`,
    /// `bigint` (an integer a double cannot hold exactly) or `cycle`.
    NonJson(&'static str),
}

/// A control reference: a port, the operation path reached so far and the
/// stage it was hydrated in.
#[derive(Clone, Debug)]
pub struct Reference {
    pub id: String,
    pub path: Vec<String>,
    pub bound: Bound,
}

/// The stage and causes a reference records.
#[derive(Clone, Debug)]
pub struct Bound {
    pub stage_id: Value,
    pub causes: Value,
}

/// An object whose keys follow JavaScript property order: array-index keys
/// first in ascending numeric order, then the others in insertion order.
#[derive(Clone, Debug, Default)]
pub struct Object {
    entries: Vec<(String, Value)>,
}

impl Object {
    pub fn new() -> Self { Object { entries: Vec::new() } }
    pub fn get(&self, key: &str) -> Option<&Value> { self.entries.iter().find(|(name, _)| name == key).map(|(_, value)| value) }
    pub fn get_mut(&mut self, key: &str) -> Option<&mut Value> { self.entries.iter_mut().find(|(name, _)| name == key).map(|(_, value)| value) }
    pub fn has(&self, key: &str) -> bool { self.entries.iter().any(|(name, _)| name == key) }
    pub fn len(&self) -> usize { self.entries.len() }
    pub fn is_empty(&self) -> bool { self.entries.is_empty() }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &Value)> { self.entries.iter().map(|(key, value)| (key, value)) }
    pub fn keys(&self) -> impl Iterator<Item = &String> { self.entries.iter().map(|(key, _)| key) }
    /// Sets a property; an existing key keeps its position.
    pub fn insert(&mut self, key: impl Into<String>, value: Value) {
        let key = key.into();
        if let Some(slot) = self.get_mut(&key) { *slot = value; return; }
        match array_index(&key) {
            Some(index) => {
                let at = self.entries.iter().position(|(name, _)| array_index(name).map_or(true, |other| other > index)).unwrap_or(self.entries.len());
                self.entries.insert(at, (key, value));
            }
            None => self.entries.push((key, value)),
        }
    }
    pub fn remove(&mut self, key: &str) -> Option<Value> {
        let at = self.entries.iter().position(|(name, _)| name == key)?;
        Some(self.entries.remove(at).1)
    }
}

/// The numeric value of a canonical array-index property name (0 to 2^32 - 2).
fn array_index(key: &str) -> Option<u64> {
    if key.is_empty() || key.len() > 10 || !key.bytes().all(|byte| byte.is_ascii_digit()) || (key.len() > 1 && key.starts_with('0')) { return None; }
    let value: u64 = key.parse().ok()?;
    if value < 4_294_967_295 { Some(value) } else { None }
}

impl Value {
    pub fn str(text: &str) -> Value { Value::String(text.to_string()) }
    pub fn as_str(&self) -> Option<&str> { if let Value::String(text) = self { Some(text) } else { None } }
    pub fn as_object(&self) -> Option<&Object> { if let Value::Object(object) = self { Some(object) } else { None } }
    pub fn as_array(&self) -> Option<&Vec<Value>> { if let Value::Array(items) = self { Some(items) } else { None } }
    pub fn as_number(&self) -> Option<f64> { if let Value::Number(number) = self { Some(*number) } else { None } }
    /// `value?.[key]` for an object, else undefined.
    pub fn field(&self, key: &str) -> &Value {
        static UNDEFINED: Value = Value::Undefined;
        match self { Value::Object(object) => object.get(key).unwrap_or(&UNDEFINED), _ => &UNDEFINED }
    }
    /// JavaScript truthiness.
    pub fn truthy(&self) -> bool {
        match self {
            Value::Undefined | Value::Null => false,
            Value::Bool(value) => *value,
            Value::Number(number) => *number != 0.0 && !number.is_nan(),
            Value::String(text) => !text.is_empty(),
            _ => true,
        }
    }
    /// `typeof value === "object"` for a non-null value (arrays included).
    pub fn is_object_like(&self) -> bool { matches!(self, Value::Array(_) | Value::Object(_)) }
    /// `String(value)` for the values a control plan holds.
    pub fn to_js_string(&self) -> String {
        match self {
            Value::Undefined => "undefined".into(),
            Value::Null => "null".into(),
            Value::Bool(value) => value.to_string(),
            Value::Number(number) => number_text(*number),
            Value::String(text) => text.clone(),
            Value::Array(items) => items.iter().map(|item| if matches!(item, Value::Undefined | Value::Null) { String::new() } else { item.to_js_string() }).collect::<Vec<_>>().join(","),
            Value::Object(_) => "[object Object]".into(),
            Value::Control(_) | Value::NonJson("function") => "function () { [native code] }".into(),
            Value::NonJson(kind) => kind.to_string(),
        }
    }
}

// ---------------------------------------------------------------------------
// Parsing: JSON.parse.

/// Parses JSON text. Numbers become doubles, as JSON.parse reads them.
pub fn parse(text: &str) -> Result<Value, String> { parse_with(text, false) }

/// Parses JSON text written by an exact serializer: an integer literal a
/// double cannot hold exactly becomes a non-JSON big integer, not a rounded number.
pub fn parse_exact(text: &str) -> Result<Value, String> { parse_with(text, true) }

fn parse_with(text: &str, exact: bool) -> Result<Value, String> {
    let mut parser = Parser { bytes: text.as_bytes(), text, at: 0, depth: 0, exact };
    parser.space();
    let value = parser.value()?;
    parser.space();
    if parser.at != parser.bytes.len() { return Err(format!("unexpected text at byte {}", parser.at)); }
    Ok(value)
}

struct Parser<'a> { bytes: &'a [u8], text: &'a str, at: usize, depth: usize, exact: bool }

impl<'a> Parser<'a> {
    fn space(&mut self) { while self.at < self.bytes.len() && matches!(self.bytes[self.at], b' ' | b'\t' | b'\n' | b'\r') { self.at += 1; } }
    fn literal(&mut self, word: &str, value: Value) -> Result<Value, String> {
        if self.text[self.at..].starts_with(word) { self.at += word.len(); Ok(value) } else { Err(format!("invalid literal at byte {}", self.at)) }
    }
    fn value(&mut self) -> Result<Value, String> {
        self.depth += 1;
        if self.depth > 512 { return Err("JSON nests too deeply".into()); }
        let result = match self.bytes.get(self.at) {
            None => Err("unexpected end of JSON".into()),
            Some(b'n') => self.literal("null", Value::Null),
            Some(b't') => self.literal("true", Value::Bool(true)),
            Some(b'f') => self.literal("false", Value::Bool(false)),
            Some(b'"') => self.string().map(Value::String),
            Some(b'[') => {
                self.at += 1;
                let mut items = Vec::new();
                self.space();
                if self.bytes.get(self.at) == Some(&b']') { self.at += 1; } else {
                    loop {
                        self.space();
                        items.push(self.value()?);
                        self.space();
                        match self.bytes.get(self.at) {
                            Some(b',') => self.at += 1,
                            Some(b']') => { self.at += 1; break; }
                            _ => return Err(format!("expected , or ] at byte {}", self.at)),
                        }
                    }
                }
                Ok(Value::Array(items))
            }
            Some(b'{') => {
                self.at += 1;
                let mut object = Object::new();
                self.space();
                if self.bytes.get(self.at) == Some(&b'}') { self.at += 1; } else {
                    loop {
                        self.space();
                        if self.bytes.get(self.at) != Some(&b'"') { return Err(format!("expected a key at byte {}", self.at)); }
                        let key = self.string()?;
                        self.space();
                        if self.bytes.get(self.at) != Some(&b':') { return Err(format!("expected : at byte {}", self.at)); }
                        self.at += 1;
                        self.space();
                        let value = self.value()?;
                        object.insert(key, value);
                        self.space();
                        match self.bytes.get(self.at) {
                            Some(b',') => self.at += 1,
                            Some(b'}') => { self.at += 1; break; }
                            _ => return Err(format!("expected , or }} at byte {}", self.at)),
                        }
                    }
                }
                Ok(Value::Object(object))
            }
            Some(_) => self.number(),
        };
        self.depth -= 1;
        result
    }
    fn number(&mut self) -> Result<Value, String> {
        let start = self.at;
        if self.bytes.get(self.at) == Some(&b'-') { self.at += 1; }
        let digits = |parser: &mut Self| { let from = parser.at; while parser.at < parser.bytes.len() && parser.bytes[parser.at].is_ascii_digit() { parser.at += 1; } parser.at - from };
        let int_start = self.at;
        if digits(self) == 0 || (self.bytes[int_start] == b'0' && self.at - int_start > 1) { return Err(format!("invalid number at byte {start}")); }
        if self.bytes.get(self.at) == Some(&b'.') { self.at += 1; if digits(self) == 0 { return Err(format!("invalid number at byte {start}")); } }
        if matches!(self.bytes.get(self.at), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.bytes.get(self.at), Some(b'+' | b'-')) { self.at += 1; }
            if digits(self) == 0 { return Err(format!("invalid number at byte {start}")); }
        }
        let literal = &self.text[start..self.at];
        let number = literal.parse::<f64>().map_err(|_| format!("invalid number at byte {start}"))?;
        if self.exact && !literal.contains(['.', 'e', 'E']) && number.abs() > 9_007_199_254_740_991.0 { return Ok(Value::NonJson("bigint")); }
        Ok(Value::Number(number))
    }
    fn hex4(&mut self) -> Result<u32, String> {
        let digits = self.text.get(self.at..self.at + 4).ok_or("truncated \\u escape")?;
        let code = u32::from_str_radix(digits, 16).map_err(|_| "invalid \\u escape")?;
        self.at += 4;
        Ok(code)
    }
    fn string(&mut self) -> Result<String, String> {
        self.at += 1;
        let mut out = String::new();
        loop {
            let start = self.at;
            while self.at < self.bytes.len() && self.bytes[self.at] != b'"' && self.bytes[self.at] != b'\\' && self.bytes[self.at] >= 0x20 { self.at += 1; }
            out.push_str(&self.text[start..self.at]);
            match self.bytes.get(self.at) {
                Some(b'"') => { self.at += 1; return Ok(out); }
                Some(b'\\') => {
                    self.at += 1;
                    let escape = *self.bytes.get(self.at).ok_or("truncated escape")?;
                    self.at += 1;
                    match escape {
                        b'"' => out.push('"'), b'\\' => out.push('\\'), b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'), b'f' => out.push('\u{c}'), b'n' => out.push('\n'), b'r' => out.push('\r'), b't' => out.push('\t'),
                        b'u' => {
                            let high = self.hex4()?;
                            let code = if (0xd800..0xdc00).contains(&high) && self.text[self.at..].starts_with("\\u") {
                                self.at += 2;
                                let low = self.hex4()?;
                                if !(0xdc00..0xe000).contains(&low) { return Err("unpaired surrogate in string".into()); }
                                0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
                            } else { high };
                            out.push(char::from_u32(code).ok_or("unpaired surrogate in string")?);
                        }
                        _ => return Err("invalid escape".into()),
                    }
                }
                _ => return Err("unterminated string".into()),
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Writing: JSON.stringify, canonical JSON, digests and shapes.

/// ECMAScript Number::toString for a double.
pub fn number_text(value: f64) -> String {
    if value.is_nan() { return "NaN".into(); }
    if value == 0.0 { return "0".into(); }
    if value.is_infinite() { return if value > 0.0 { "Infinity".into() } else { "-Infinity".into() }; }
    let sign = if value < 0.0 { "-" } else { "" };
    // Rust's shortest round-trip digits, in scientific form: d[.ddd]e[-]x.
    let scientific = format!("{:e}", value.abs());
    let (mantissa, exponent) = scientific.split_once('e').expect("scientific notation");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exponent.parse::<i32>().expect("exponent") + 1;
    let body = if k <= n && n <= 21 {
        format!("{}{}", digits, "0".repeat((n - k) as usize))
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e = n - 1;
        let exponent = if e < 0 { format!("e-{}", -e) } else { format!("e+{e}") };
        if k == 1 { format!("{digits}{exponent}") } else { format!("{}.{}{}", &digits[..1], &digits[1..], exponent) }
    };
    format!("{sign}{body}")
}

fn quote(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => { let _ = write!(out, "\\u{:04x}", c as u32); }
            c => out.push(c),
        }
    }
    out.push('"');
}

/// `JSON.stringify(value)`: `None` where JavaScript returns undefined, an
/// error where it throws. Keys keep the value's own order.
pub fn stringify(value: &Value) -> Result<Option<String>, String> {
    fn visit(value: &Value, out: &mut String) -> Result<bool, String> {
        match value {
            Value::Undefined | Value::Control(_) | Value::NonJson("function") => return Ok(false),
            Value::NonJson("bigint") => return Err("Do not know how to serialize a BigInt".into()),
            Value::NonJson(_) => return Err("Converting circular structure to JSON".into()),
            Value::Null => out.push_str("null"),
            Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Value::Number(number) => out.push_str(&if number.is_finite() { number_text(*number) } else { "null".into() }),
            Value::String(text) => quote(text, out),
            Value::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 { out.push(','); }
                    if !visit(item, out)? { out.push_str("null"); }
                }
                out.push(']');
            }
            Value::Object(object) => {
                out.push('{');
                let mut first = true;
                for (key, item) in object.iter() {
                    let mut piece = String::new();
                    if !visit(item, &mut piece)? { continue; }
                    if !first { out.push(','); }
                    first = false;
                    quote(key, out);
                    out.push(':');
                    out.push_str(&piece);
                }
                out.push('}');
            }
        }
        Ok(true)
    }
    let mut out = String::new();
    Ok(if visit(value, &mut out)? { Some(out) } else { None })
}

/// JSON text for writing files: undefined becomes null.
pub fn to_text(value: &Value) -> String { stringify(value).ok().flatten().unwrap_or_else(|| "null".into()) }

/// Orders strings by UTF-16 code units, as JavaScript's default sort does.
pub fn utf16_order(left: &str, right: &str) -> Ordering { left.encode_utf16().cmp(right.encode_utf16()) }

/// Canonical JSON: sorted keys, ECMAScript numbers, no whitespace, no
/// escaping of non-ASCII. Fails for anything that is not canonical JSON.
pub fn canonical(value: &Value) -> Result<String, String> {
    fn visit(value: &Value, out: &mut String) -> Result<(), String> {
        match value {
            Value::Null => out.push_str("null"),
            Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
            Value::Number(number) if number.is_finite() => out.push_str(&number_text(*number)),
            Value::String(text) => quote(text, out),
            Value::Array(items) => {
                out.push('[');
                for (index, item) in items.iter().enumerate() { if index > 0 { out.push(','); } visit(item, out)?; }
                out.push(']');
            }
            Value::Object(object) => {
                let mut keys: Vec<&String> = object.keys().collect();
                keys.sort_by(|left, right| utf16_order(left, right));
                out.push('{');
                for (index, key) in keys.into_iter().enumerate() {
                    if index > 0 { out.push(','); }
                    quote(key, out);
                    out.push(':');
                    visit(object.get(key).expect("key"), out)?;
                }
                out.push('}');
            }
            Value::NonJson("cycle") => return Err("replay input contains a cycle".into()),
            _ => return Err("replay input is not canonical JSON".into()),
        }
        Ok(())
    }
    let mut out = String::new();
    visit(value, &mut out)?;
    Ok(out)
}

/// Lower-case hex SHA-256 of the canonical JSON of a value.
pub fn digest(value: &Value) -> Result<String, String> { canonical(value).map(|text| sha256_hex(text.as_bytes())) }

/// The argument shape (conformance README, "Argument shape").
pub fn shape(value: &Value, depth: usize) -> Value {
    if depth >= 8 { return Value::str("depth-limit"); }
    match value {
        Value::Null => Value::str("null"),
        Value::Array(items) => {
            let mut object = Object::new();
            object.insert("type", Value::str("array"));
            object.insert("length", Value::Number(items.len() as f64));
            object.insert("items", Value::Array(items.iter().map(|item| shape(item, depth + 1)).collect()));
            Value::Object(object)
        }
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by(|left, right| utf16_order(left, right));
            let mut object = Object::new();
            object.insert("type", Value::str("object"));
            object.insert("fields", Value::Array(keys.into_iter().map(|key| {
                let mut field = Object::new();
                field.insert("name", Value::String(key.clone()));
                field.insert("shape", shape(fields.get(key).expect("key"), depth + 1));
                Value::Object(field)
            }).collect()));
            Value::Object(object)
        }
        Value::String(text) => {
            let mut object = Object::new();
            object.insert("type", Value::str("string"));
            object.insert("length", Value::Number(text.encode_utf16().count() as f64));
            Value::Object(object)
        }
        Value::Number(number) => Value::str(if number.is_finite() { "number" } else { "non-finite-number" }),
        Value::Bool(_) => Value::str("boolean"),
        Value::Undefined => Value::str("undefined"),
        Value::Control(_) | Value::NonJson("function") => Value::str("function"),
        Value::NonJson(kind) => Value::str(kind),
    }
}

/// Structural equality as node's isDeepStrictEqual compares JSON values:
/// object key order does not matter, array order does.
pub fn equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Undefined, Value::Undefined) | (Value::Null, Value::Null) => true,
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Number(a), Value::Number(b)) => a == b || (a.is_nan() && b.is_nan()),
        (Value::String(a), Value::String(b)) => a == b,
        (Value::Array(a), Value::Array(b)) => a.len() == b.len() && a.iter().zip(b).all(|(x, y)| equal(x, y)),
        (Value::Object(a), Value::Object(b)) => a.len() == b.len() && a.iter().all(|(key, value)| b.get(key).is_some_and(|other| equal(value, other))),
        (Value::NonJson(a), Value::NonJson(b)) => a == b,
        _ => false,
    }
}

/// Builds an object from key/value pairs in order.
pub fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    let mut out = Object::new();
    for (key, value) in entries { out.insert(key, value); }
    Value::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn numbers_follow_ecmascript() {
        for (value, text) in [(1e21, "1e+21"), (1e20, "100000000000000000000"), (0.1 + 0.2, "0.30000000000000004"), (-0.0, "0"), (1.5, "1.5"), (1e-7, "1e-7"), (0.000001, "0.000001"), (123e-20, "1.23e-18"), (-2.5e30, "-2.5e+30"), (5.0, "5")] {
            assert_eq!(number_text(value), text);
        }
    }
    #[test]
    fn digests_are_canonical() {
        let value = parse(r#"[null,true,1.5,"héllo 😀",[1,[2]],{"b":1,"a":{"c":"x"}}]"#).unwrap();
        assert_eq!(canonical(&value).unwrap(), "[null,true,1.5,\"h\u{e9}llo \u{1f600}\",[1,[2]],{\"a\":{\"c\":\"x\"},\"b\":1}]");
    }
}
