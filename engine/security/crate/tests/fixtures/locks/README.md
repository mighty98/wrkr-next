Offline fixtures for tests/locks_test.rs: one small project per lock file and manifest format, each
with a package version that has a published advisory and one that has none. `osv/` holds the
answers of api.osv.dev for exactly these versions, recorded 2026-12-23: for each version the most severe
GHSA advisory, cut down to the fields the engine reads (WRKR_OSV_DIR points the tests at it).
`acme/forked` stands for a package from a git repository; it does not exist.
