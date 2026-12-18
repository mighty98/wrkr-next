pub mod deps;
pub mod extract;
pub mod lang;
pub mod manifest;
pub mod surface;

pub use deps::{extract_refs, extract_refs_batch, extract_http_client_calls, RawRef, RefKind};
pub use extract::Extractor;
pub use lang::Language;
pub use manifest::{parse_manifest, is_manifest, Dependency};
pub use surface::{analyze_file_context, enrich_symbols, enrich_symbols_ast, FileContext};
