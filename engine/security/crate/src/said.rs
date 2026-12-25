//! What the engine said itself, told apart from what it took out of the project: whoever builds a sentence knows which
//! part of it is his own, so it is written down there and nobody has to guess it from the words. The same memory as
//! `engine/secrets/said.js`; a report carries it to the wrkr as places alone (`sealed`), without a text and without a
//! hash of one, and it never leaves the computer. A sentence nobody wrote down counts as text of the project.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt::{Display, Formatter, Result};
use std::sync::{Mutex, MutexGuard, OnceLock};

/// Stretches of a line, in UTF-16 units, as the wrkr counts them.
type Put = Vec<(usize, usize)>;

fn lines() -> MutexGuard<'static, HashMap<String, Put>> {
    static LINES: OnceLock<Mutex<HashMap<String, Put>>> = OnceLock::new();
    LINES.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// A word or a number of ours: only what is written in the source of this program can be one, and a count.
pub struct Own(String);
pub trait Word {
    fn word(self) -> String;
}
impl Word for &'static str {
    fn word(self) -> String {
        self.into()
    }
}
macro_rules! counts { ($($t:ty),*) => { $(impl Word for $t { fn word(self) -> String { self.to_string() } })* } }
counts!(usize, u32, u64);
pub fn own(w: impl Word) -> Own {
    Own(w.word())
}

pub trait Piece {
    fn piece(&self) -> (String, bool);
}
impl Piece for Own {
    fn piece(&self) -> (String, bool) {
        (self.0.clone(), true)
    }
}
impl<T: Display + ?Sized> Piece for T {
    fn piece(&self) -> (String, bool) {
        (self.to_string(), false)
    }
}

const FROM: char = '\u{E000}';
const TO: char = '\u{E001}';

/// One value on its way into a sentence, between two marks when it is not ours.
pub struct Shown(String);
pub fn shown<T: Piece + ?Sized>(v: &T) -> Shown {
    let (text, own) = v.piece();
    let text = text.replace([FROM, TO], "");
    Shown(if own { text } else { format!("{FROM}{text}{TO}") })
}
impl Display for Shown {
    fn fmt(&self, f: &mut Formatter<'_>) -> Result {
        f.write_str(&self.0)
    }
}

/// A sentence of ours: `ours!("reaches `{}`", h.sink)`. What is put in is known as such, but for `own(..)` and for a
/// sentence that was said this way itself. (`concat!` takes the way of writing a value into the sentence itself, where
/// nobody would notice that it is one.)
#[macro_export]
macro_rules! ours {
    ($text:expr $(, $v:expr)* $(,)?) => { $crate::said::say(&format!(concat!($text) $(, $crate::said::shown(&$v))*)) };
}

/// A whole sentence that stands in the source of this program.
pub fn said(text: &'static str) -> String {
    note_all(text, &[]);
    text.into()
}

/// A sentence for a list of them: one of the source of this program, or one that was built with `ours!`.
pub trait Sentence {
    fn sentence(self) -> String;
}
impl Sentence for &'static str {
    fn sentence(self) -> String {
        said(self)
    }
}
impl Sentence for String {
    fn sentence(self) -> String {
        self
    }
}

pub fn say(marked: &str) -> String {
    let (mut text, mut put, mut at, mut piece) = (String::new(), Vec::new(), 0, None);
    for c in marked.chars() {
        match c {
            FROM => piece = Some((text.len(), at)),
            TO => {
                if let Some((from, start)) = piece.take() {
                    put.extend(within(&text[from..]).into_iter().map(|(a, b)| (a + start, b + start)));
                }
            }
            c => {
                text.push(c);
                at += c.len_utf16();
            }
        }
    }
    note_all(&text, &put);
    text
}

/// The same text with another first letter, or cut to a shorter one: what was put into it, it keeps.
pub fn as_said(from: &str, text: String) -> String {
    if let Some(put) = put(from) {
        note_all(&text, &put);
    }
    text
}

fn width(s: &str) -> usize {
    s.encode_utf16().count()
}

/// What was put into a line, or None: nobody said it.
fn put(line: &str) -> Option<Put> {
    let shift = width(line) - width(line.trim_start());
    lines().get(line.trim()).map(|p| p.iter().map(|(a, b)| (a + shift, b + shift)).collect())
}

fn within(text: &str) -> Put {
    let mut at = 0;
    let mut out = vec![];
    for l in text.split('\n') {
        let whole = if l.trim().is_empty() { vec![] } else { vec![(0, width(l))] };
        out.extend(put(l).unwrap_or(whole).into_iter().map(|(a, b)| (a + at, b + at)));
        at += width(l) + 1;
    }
    out
}

fn note_all(text: &str, put: &[(usize, usize)]) {
    let mut at = 0;
    for l in text.split('\n') {
        let (from, to) = (at, at + width(l));
        note(l, put.iter().filter(|(a, b)| *a < to && from < *b).map(|(a, b)| (a.max(&from) - from, b.min(&to) - from)).collect());
        at = to + 1;
    }
}

/// (Said twice with other things put in: what was put in once counts as put in.)
fn note(line: &str, put: Put) {
    let text = line.trim();
    if text.is_empty() {
        return;
    }
    let (shift, long) = (width(line) - width(line.trim_start()), width(text));
    let mut known = lines();
    let had = known.entry(text.into()).or_default();
    had.extend(put.into_iter().map(|(a, b)| (a.saturating_sub(shift), (b.saturating_sub(shift)).min(long))).filter(|(a, b)| a < b));
    had.sort();
    let mut out: Put = vec![];
    for (a, b) in had.drain(..) {
        match out.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => out.push((a, b)),
        }
    }
    *had = out;
}

/// Every text and number of a value: of an object, the name that comes first in the alphabet first (as said.js reads it).
fn walk<'v>(v: &'v Value, leaf: &mut impl FnMut(&'v Value)) {
    match v {
        Value::Array(a) => a.iter().for_each(|x| walk(x, leaf)),
        Value::Object(m) => m.values().for_each(|x| walk(x, leaf)),
        Value::String(_) | Value::Number(_) => leaf(v),
        _ => {}
    }
}

/// A report as it is written, with the field `ours`: which of its lines the engine said, and what is put into them.
pub fn sealed(v: Value) -> Value {
    let (mut marks, mut n) = (vec![], 0);
    walk(&v, &mut |x| {
        for (i, l) in x.as_str().unwrap_or_default().split('\n').enumerate() {
            if let Some(put) = put(l) {
                marks.push([n, i].into_iter().chain(put.into_iter().flat_map(|(a, b)| [a, b])).collect::<Vec<_>>());
            }
        }
        n += 1;
    });
    let mut out: Map<String, Value> = v.as_object().cloned().unwrap_or_default();
    out.insert("ours".into(), json!({ "n": n, "said": marks }));
    Value::Object(out)
}

/// The same for whoever runs this program: only the wrkr itself gets the field (`WRKR_OURS`), what a person or a CI prints
/// has none.
pub fn for_the_reader(v: Value) -> Value {
    if std::env::var_os("WRKR_OURS").is_some_and(|x| !x.is_empty()) { sealed(v) } else { v }
}

/// The report again, with what it carries known here too.
pub fn opened(mut v: Value) -> Value {
    let Some(marks) = v.as_object_mut().and_then(|m| m.remove("ours")) else { return v };
    let said: Vec<Vec<usize>> = marks.get("said").cloned().and_then(|s| serde_json::from_value(s).ok()).unwrap_or_default();
    let mut texts: Vec<&str> = vec![];
    walk(&v, &mut |x| texts.push(x.as_str().unwrap_or_default()));
    if marks.get("n").and_then(Value::as_u64) != Some(texts.len() as u64) {
        return v;
    }
    for m in said.iter().filter(|m| m.len() >= 2) {
        if let Some(l) = texts.get(m[0]).and_then(|t| t.split('\n').nth(m[1])) {
            note(l, m[2..].chunks_exact(2).map(|x| (x[0], x[1])).collect());
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_sentence_knows_what_was_put_into_it() {
        let inner = ours!("reaches `{}` in {} steps", "tok_9aé", own(3usize));
        assert_eq!(put(&inner), Some(vec![(9, 16)]));
        // a sentence in a sentence keeps what is its own, a text of the project never does
        let s = ours!("  Bad: {}. {}", inner, "x\u{E000}y");
        assert_eq!(s, "  Bad: reaches `tok_9aé` in 3 steps. xy");
        assert_eq!(put(&s), Some(vec![(16, 23), (37, 39)]));
        assert_eq!(put("something else"), None);
    }

    #[test]
    fn a_report_carries_places_and_no_text() {
        let v = sealed(json!({ "b": [ours!("Found {} here", "zebra77")], "a": "zebra78" }));
        assert_eq!(v["ours"], json!({ "n": 2, "said": [[1, 0, 6, 13]] }));
        lines().remove("Found zebra77 here");
        let back = opened(v);
        assert!(back.get("ours").is_none());
        assert_eq!(put("Found zebra77 here"), Some(vec![(6, 13)]));
    }
}
