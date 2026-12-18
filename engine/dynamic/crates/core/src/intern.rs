use dashmap::DashMap;
use std::sync::Arc;

/// Concurrent string interner using `Arc<str>`.
///
/// All identical strings share a single heap allocation.
/// Thread-safe via DashMap. Typical 2-5x memory reduction
/// for string-heavy graphs where paths, names, and FQNs
/// are duplicated across secondary indexes.
pub struct StringInterner {
    pool: DashMap<Arc<str>, ()>,
}

impl StringInterner {
    pub fn new() -> Self {
        Self { pool: DashMap::new() }
    }

    /// Intern a string: returns the shared Arc<str>.
    /// If the string was already interned, returns the existing allocation.
    pub fn intern(&self, s: &str) -> Arc<str> {
        let key: Arc<str> = Arc::from(s);
        self.pool.entry(key.clone()).or_insert(());
        // Return the key stored in the map (shared reference)
        self.pool.get(&key).map(|r| r.key().clone()).unwrap_or(key)
    }

    /// Intern an owned String, consuming it.
    pub fn intern_owned(&self, s: String) -> Arc<str> {
        self.intern(&s)
    }

    pub fn len(&self) -> usize {
        self.pool.len()
    }

    pub fn is_empty(&self) -> bool {
        self.pool.is_empty()
    }

    /// Approximate memory used by all interned strings.
    pub fn memory_bytes(&self) -> usize {
        self.pool.iter().map(|r| r.key().len() + std::mem::size_of::<Arc<str>>()).sum()
    }
}

impl Default for StringInterner {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_identical_strings() {
        let interner = StringInterner::new();
        let a = interner.intern("hello");
        let b = interner.intern("hello");
        assert!(Arc::ptr_eq(&a, &b), "same string should share allocation");
        assert_eq!(interner.len(), 1);
    }

    #[test]
    fn different_strings_are_separate() {
        let interner = StringInterner::new();
        let a = interner.intern("hello");
        let b = interner.intern("world");
        assert!(!Arc::ptr_eq(&a, &b));
        assert_eq!(interner.len(), 2);
    }

    #[test]
    fn intern_owned_works() {
        let interner = StringInterner::new();
        let a = interner.intern("test");
        let b = interner.intern_owned("test".to_string());
        assert!(Arc::ptr_eq(&a, &b));
    }
}
