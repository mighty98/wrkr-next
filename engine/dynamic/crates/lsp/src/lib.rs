//! wrkr Language Server Protocol implementation.
//!
//! Provides diagnostics (squiggles), code actions (quick fixes), hover (taint chain),
//! and code lens (proof status) for ANY editor that supports LSP:
//! VS Code, JetBrains, Neovim, Helix, Zed, Emacs, Sublime, etc.

pub mod server;
pub mod diagnostics;
pub mod actions;
pub mod hover;
pub mod lens;

pub use server::run_lsp;
