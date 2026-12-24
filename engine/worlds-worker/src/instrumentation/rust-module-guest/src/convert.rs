//! Conversions between Rust values and the control runtime's JSON values.
//!
//! An argument reaches a control as canonical JSON (`ToJson`); a controlled
//! return value is built from the outcome's JSON (`FromJson`); a configured
//! failure becomes the error of a `Result` (`FromFailure`). The installer
//! generates these impls for the repository's own plain structs and enums;
//! the standard-library types are here. A value JSON cannot hold exactly (a
//! non-finite float, an integer beyond 2^53) converts to a non-JSON value, so
//! the call is refused as "arguments not canonical JSON", never rounded.

use crate::json::{self, Object, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::hash::Hash;
use std::rc::Rc;
use std::sync::Arc;

pub trait ToJson { fn to_json(&self) -> Value; }
pub trait FromJson: Sized { fn from_json(value: Value) -> Result<Self, String>; }
/// The error a configured failure becomes, carrying exactly its message.
pub trait FromFailure { fn from_failure(message: String) -> Self; }
/// A map key: JSON object keys are strings.
pub trait JsonKey: Sized { fn to_key(&self) -> String; fn from_key(key: &str) -> Result<Self, String>; }

const SAFE: f64 = 9_007_199_254_740_991.0;

impl<T: ToJson + ?Sized> ToJson for &T { fn to_json(&self) -> Value { (**self).to_json() } }
impl<T: ToJson + ?Sized> ToJson for &mut T { fn to_json(&self) -> Value { (**self).to_json() } }
impl<T: ToJson + ?Sized> ToJson for Box<T> { fn to_json(&self) -> Value { (**self).to_json() } }
impl<T: ToJson + ?Sized> ToJson for Rc<T> { fn to_json(&self) -> Value { (**self).to_json() } }
impl<T: ToJson + ?Sized> ToJson for Arc<T> { fn to_json(&self) -> Value { (**self).to_json() } }
impl ToJson for Value { fn to_json(&self) -> Value { self.clone() } }
impl ToJson for bool { fn to_json(&self) -> Value { Value::Bool(*self) } }
impl ToJson for str { fn to_json(&self) -> Value { Value::String(self.to_string()) } }
impl ToJson for String { fn to_json(&self) -> Value { Value::String(self.clone()) } }
impl ToJson for char { fn to_json(&self) -> Value { Value::String(self.to_string()) } }
impl ToJson for f64 { fn to_json(&self) -> Value { Value::Number(*self) } }
impl ToJson for f32 { fn to_json(&self) -> Value { Value::Number(*self as f64) } }
impl ToJson for () { fn to_json(&self) -> Value { Value::Null } }
macro_rules! integers {
    ($($t:ty),*) => {$(
        impl ToJson for $t {
            fn to_json(&self) -> Value {
                let wide = *self as i128;
                if wide.unsigned_abs() <= SAFE as u128 { Value::Number(wide as f64) } else { Value::NonJson("bigint") }
            }
        }
        impl FromJson for $t {
            fn from_json(value: Value) -> Result<Self, String> {
                match value {
                    Value::Number(number) if number.is_finite() && number.fract() == 0.0 && number >= <$t>::MIN as f64 && number <= <$t>::MAX as f64 => Ok(number as $t),
                    other => Err(format!("expected an integer {} but found {}", stringify!($t), describe(&other))),
                }
            }
        }
        impl JsonKey for $t {
            fn to_key(&self) -> String { self.to_string() }
            fn from_key(key: &str) -> Result<Self, String> { key.parse().map_err(|_| format!("expected an integer {} key but found {key:?}", stringify!($t))) }
        }
    )*};
}
integers!(i8, i16, i32, i64, i128, isize, u8, u16, u32, u64, u128, usize);
impl<T: ToJson> ToJson for Option<T> { fn to_json(&self) -> Value { self.as_ref().map_or(Value::Null, ToJson::to_json) } }
impl<T: ToJson> ToJson for [T] { fn to_json(&self) -> Value { Value::Array(self.iter().map(ToJson::to_json).collect()) } }
impl<T: ToJson, const N: usize> ToJson for [T; N] { fn to_json(&self) -> Value { self.as_slice().to_json() } }
impl<T: ToJson> ToJson for Vec<T> { fn to_json(&self) -> Value { self.as_slice().to_json() } }
impl<T: ToJson> ToJson for VecDeque<T> { fn to_json(&self) -> Value { Value::Array(self.iter().map(ToJson::to_json).collect()) } }
impl<T: ToJson> ToJson for BTreeSet<T> { fn to_json(&self) -> Value { Value::Array(self.iter().map(ToJson::to_json).collect()) } }
/// A hash set has no order of its own: its items are written in canonical-text order.
impl<T: ToJson, S> ToJson for HashSet<T, S> {
    fn to_json(&self) -> Value {
        let mut items: Vec<(String, Value)> = self.iter().map(|item| { let value = item.to_json(); (json::canonical(&value).unwrap_or_default(), value) }).collect();
        items.sort_by(|left, right| left.0.cmp(&right.0));
        Value::Array(items.into_iter().map(|(_, value)| value).collect())
    }
}
fn map_to_json<'a, K: JsonKey + 'a, V: ToJson + 'a>(entries: impl Iterator<Item = (&'a K, &'a V)>) -> Value {
    let mut pairs: Vec<(String, Value)> = entries.map(|(key, value)| (key.to_key(), value.to_json())).collect();
    pairs.sort_by(|left, right| json::utf16_order(&left.0, &right.0));
    let mut object = Object::new();
    for (key, value) in pairs { object.insert(key, value); }
    Value::Object(object)
}
/// A hash map has no order of its own: its keys are written sorted.
impl<K: JsonKey, V: ToJson, S> ToJson for HashMap<K, V, S> { fn to_json(&self) -> Value { map_to_json(self.iter()) } }
impl<K: JsonKey, V: ToJson> ToJson for BTreeMap<K, V> { fn to_json(&self) -> Value { map_to_json(self.iter()) } }
impl JsonKey for String { fn to_key(&self) -> String { self.clone() } fn from_key(key: &str) -> Result<Self, String> { Ok(key.to_string()) } }
impl JsonKey for char {
    fn to_key(&self) -> String { self.to_string() }
    fn from_key(key: &str) -> Result<Self, String> { let mut chars = key.chars(); match (chars.next(), chars.next()) { (Some(c), None) => Ok(c), _ => Err(format!("expected a one-character key but found {key:?}")) } }
}
impl JsonKey for bool { fn to_key(&self) -> String { self.to_string() } fn from_key(key: &str) -> Result<Self, String> { key.parse().map_err(|_| format!("expected a boolean key but found {key:?}")) } }
impl JsonKey for &str { fn to_key(&self) -> String { self.to_string() } fn from_key(key: &str) -> Result<Self, String> { Err(format!("a borrowed key cannot be built from {key:?}")) } }
macro_rules! tuples {
    ($(($($name:ident $index:tt),+)),*) => {$(
        impl<$($name: ToJson),+> ToJson for ($($name,)+) { fn to_json(&self) -> Value { Value::Array(vec![$(self.$index.to_json()),+]) } }
        impl<$($name: FromJson),+> FromJson for ($($name,)+) {
            fn from_json(value: Value) -> Result<Self, String> {
                let count = [$(stringify!($name)),+].len();
                match value {
                    Value::Array(items) if items.len() == count => { let mut items = items.into_iter(); Ok(($($name::from_json(items.next().expect("item"))?,)+)) }
                    other => Err(format!("expected an array of {count} items but found {}", describe(&other))),
                }
            }
        }
    )*};
}
tuples!((A 0), (A 0, B 1), (A 0, B 1, C 2), (A 0, B 1, C 2, D 3), (A 0, B 1, C 2, D 3, E 4), (A 0, B 1, C 2, D 3, E 4, F 5));

/// A short description of a JSON value for conversion errors.
pub fn describe(value: &Value) -> String {
    match value {
        Value::Undefined => "nothing".into(),
        Value::Control(_) => "a control reference".into(),
        other => { let text = json::to_text(other); if text.len() > 60 { format!("{}...", &text[..text.char_indices().take_while(|(at, _)| *at < 57).last().map_or(0, |(at, c)| at + c.len_utf8())]) } else { text } }
    }
}

impl<T: FromJson> FromJson for Box<T> { fn from_json(value: Value) -> Result<Self, String> { T::from_json(value).map(Box::new) } }
impl<T: FromJson> FromJson for Rc<T> { fn from_json(value: Value) -> Result<Self, String> { T::from_json(value).map(Rc::new) } }
impl<T: FromJson> FromJson for Arc<T> { fn from_json(value: Value) -> Result<Self, String> { T::from_json(value).map(Arc::new) } }
impl FromJson for Value { fn from_json(value: Value) -> Result<Self, String> { Ok(value) } }
impl FromJson for bool { fn from_json(value: Value) -> Result<Self, String> { match value { Value::Bool(flag) => Ok(flag), other => Err(format!("expected a boolean but found {}", describe(&other))) } } }
impl FromJson for String { fn from_json(value: Value) -> Result<Self, String> { match value { Value::String(text) => Ok(text), other => Err(format!("expected a string but found {}", describe(&other))) } } }
impl FromJson for char {
    fn from_json(value: Value) -> Result<Self, String> {
        match &value { Value::String(text) if text.chars().count() == 1 => Ok(text.chars().next().expect("char")), other => Err(format!("expected a one-character string but found {}", describe(other))) }
    }
}
impl FromJson for f64 { fn from_json(value: Value) -> Result<Self, String> { match value { Value::Number(number) if number.is_finite() => Ok(number), other => Err(format!("expected a number but found {}", describe(&other))) } } }
impl FromJson for f32 { fn from_json(value: Value) -> Result<Self, String> { f64::from_json(value).map(|number| number as f32) } }
impl FromJson for () { fn from_json(value: Value) -> Result<Self, String> { match value { Value::Null => Ok(()), other => Err(format!("expected null for a unit value but found {}", describe(&other))) } } }
impl<T: FromJson> FromJson for Option<T> { fn from_json(value: Value) -> Result<Self, String> { match value { Value::Undefined | Value::Null => Ok(None), other => T::from_json(other).map(Some) } } }
fn items(value: Value) -> Result<Vec<Value>, String> { match value { Value::Array(items) => Ok(items), other => Err(format!("expected an array but found {}", describe(&other))) } }
impl<T: FromJson> FromJson for Vec<T> { fn from_json(value: Value) -> Result<Self, String> { items(value)?.into_iter().map(T::from_json).collect() } }
impl<T: FromJson> FromJson for VecDeque<T> { fn from_json(value: Value) -> Result<Self, String> { items(value)?.into_iter().map(T::from_json).collect() } }
impl<T: FromJson + Ord> FromJson for BTreeSet<T> { fn from_json(value: Value) -> Result<Self, String> { items(value)?.into_iter().map(T::from_json).collect() } }
impl<T: FromJson + Eq + Hash> FromJson for HashSet<T> { fn from_json(value: Value) -> Result<Self, String> { items(value)?.into_iter().map(T::from_json).collect() } }
impl<T: FromJson, const N: usize> FromJson for [T; N] {
    fn from_json(value: Value) -> Result<Self, String> {
        let list: Vec<T> = Vec::from_json(value)?;
        let count = list.len();
        list.try_into().map_err(|_| format!("expected an array of {N} items but found {count}"))
    }
}
fn entries(value: Value) -> Result<Object, String> { match value { Value::Object(object) => Ok(object), other => Err(format!("expected an object but found {}", describe(&other))) } }
impl<K: JsonKey + Eq + Hash, V: FromJson> FromJson for HashMap<K, V> {
    fn from_json(value: Value) -> Result<Self, String> { entries(value)?.iter().map(|(key, item)| Ok((K::from_key(key)?, V::from_json(item.clone())?))).collect() }
}
impl<K: JsonKey + Ord, V: FromJson> FromJson for BTreeMap<K, V> {
    fn from_json(value: Value) -> Result<Self, String> { entries(value)?.iter().map(|(key, item)| Ok((K::from_key(key)?, V::from_json(item.clone())?))).collect() }
}

impl FromFailure for String { fn from_failure(message: String) -> Self { message } }
impl FromFailure for Box<dyn std::error::Error> { fn from_failure(message: String) -> Self { message.into() } }
impl FromFailure for Box<dyn std::error::Error + Send + Sync> { fn from_failure(message: String) -> Self { message.into() } }
impl FromFailure for std::io::Error { fn from_failure(message: String) -> Self { std::io::Error::other(message) } }

// ---------------------------------------------------------------------------
// Helpers the installer's generated impls call.

/// The fields of a struct's JSON object: exactly the named fields, no others.
pub fn fields(value: Value, type_name: &str, names: &[&str]) -> Result<Object, String> {
    let object = entries(value).map_err(|error| format!("{type_name}: {error}"))?;
    if let Some(unknown) = object.keys().find(|key| !names.contains(&key.as_str())) { return Err(format!("{type_name} has no field {unknown:?}")); }
    Ok(object)
}
/// One field of a struct; an absent field is `None` for an `Option` and an error otherwise.
pub fn field<T: FromJson>(object: &mut Object, type_name: &str, name: &str) -> Result<T, String> {
    let value = object.remove(name).unwrap_or(Value::Undefined);
    if matches!(value, Value::Undefined) { return T::from_json(Value::Undefined).map_err(|_| format!("{type_name} is missing field {name:?}")); }
    T::from_json(value).map_err(|error| format!("{type_name}.{name}: {error}"))
}
/// The items of a tuple struct's JSON array.
pub fn elements(value: Value, type_name: &str, count: usize) -> Result<std::vec::IntoIter<Value>, String> {
    match value { Value::Array(items) if items.len() == count => Ok(items.into_iter()), other => Err(format!("{type_name}: expected an array of {count} items but found {}", describe(&other))) }
}
/// The variant name of a unit-only enum's JSON string.
pub fn variant(value: Value, type_name: &str) -> Result<String, String> {
    match value { Value::String(name) => Ok(name), other => Err(format!("{type_name}: expected a variant name but found {}", describe(&other))) }
}
/// A value serialized by serde_json, read strictly: an integer a double cannot hold exactly is not JSON here.
pub fn from_serialized(text: Result<String, String>) -> Value {
    match text.and_then(|text| json::parse_exact(&text)) { Ok(value) => value, Err(_) => Value::NonJson("bigint") }
}
/// The JSON text a serde_json deserializer reads.
pub fn to_serialized(value: &Value) -> Result<String, String> {
    json::stringify(value)?.ok_or_else(|| format!("expected a JSON value but found {}", describe(value)))
}
