//! Main LSP server wiring.

use dashmap::DashMap;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::RwLock;
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer, LspService, Server};

use crate::diagnostics;
use crate::actions;
use crate::hover;
use crate::lens;

pub struct WrkrBackend {
    client: Client,
    graph: Arc<RwLock<Option<wrkr_core::Graph>>>,
    root: Arc<RwLock<Option<PathBuf>>>,
    file_diagnostics: DashMap<Url, Vec<Diagnostic>>,
    taint_config: Arc<RwLock<Option<wrkr_proof::TaintConfig>>>,
    repo_memory: Arc<RwLock<wrkr_proof::RepoMemory>>,
}

impl WrkrBackend {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            graph: Arc::new(RwLock::new(None)),
            root: Arc::new(RwLock::new(None)),
            file_diagnostics: DashMap::new(),
            taint_config: Arc::new(RwLock::new(None)),
            repo_memory: Arc::new(RwLock::new(wrkr_proof::RepoMemory::default())),
        }
    }

    async fn reindex(&self) {
        let root_guard = self.root.read().await;
        let root = match root_guard.as_ref() {
            Some(r) => r.clone(),
            None => return,
        };
        drop(root_guard);

        let cache = root.join(".wrkr").join("cache");
        let graph_path = cache.join("graph.bin");

        let graph = match wrkr_core::Graph::load(&graph_path, 512) {
            Ok(g) => g,
            Err(e) => {
                tracing::warn!(err = %e, "failed to load graph for LSP");
                return;
            }
        };

        let config = wrkr_proof::build_adaptive_config(&graph, &root);
        let repo_mem = wrkr_proof::load_repo_memory(&root);

        *self.taint_config.write().await = Some(config);
        *self.graph.write().await = Some(graph);
        *self.repo_memory.write().await = repo_mem;

        tracing::info!("wrkr LSP: graph reloaded");
    }

    async fn analyze_file(&self, uri: &Url) {
        let file_path = match uri.to_file_path() {
            Ok(p) => p,
            Err(_) => return,
        };

        let graph_guard = self.graph.read().await;
        let graph = match graph_guard.as_ref() {
            Some(g) => g,
            None => return,
        };

        let config_guard = self.taint_config.read().await;
        let config = config_guard.as_ref();

        let issues = diagnostics::analyze_single_file(
            &file_path,
            graph,
            config,
        );

        let repo_mem = self.repo_memory.read().await;
        let diags: Vec<Diagnostic> = issues
            .into_iter()
            .filter(|i| !repo_mem.is_suppressed(&i.code, &i.file, i.line))
            .map(diagnostics::issue_to_diagnostic)
            .collect();

        self.file_diagnostics.insert(uri.clone(), diags.clone());

        self.client
            .publish_diagnostics(uri.clone(), diags, None)
            .await;
    }
}

#[tower_lsp::async_trait]
impl LanguageServer for WrkrBackend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        if let Some(root_uri) = params.root_uri {
            if let Ok(root_path) = root_uri.to_file_path() {
                *self.root.write().await = Some(root_path);
            }
        }

        Ok(InitializeResult {
            server_info: Some(ServerInfo {
                name: "wrkr".to_string(),
                version: Some(env!("CARGO_PKG_VERSION").to_string()),
            }),
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Kind(
                    TextDocumentSyncKind::INCREMENTAL,
                )),
                code_action_provider: Some(CodeActionProviderCapability::Simple(true)),
                hover_provider: Some(HoverProviderCapability::Simple(true)),
                code_lens_provider: Some(CodeLensOptions {
                    resolve_provider: Some(true),
                }),
                execute_command_provider: Some(ExecuteCommandOptions {
                    commands: vec![
                        "wrkr.suppress".to_string(),
                        "wrkr.suppressFile".to_string(),
                        "wrkr.reindex".to_string(),
                    ],
                    ..Default::default()
                }),
                ..Default::default()
            },
        })
    }

    async fn initialized(&self, _: InitializedParams) {
        self.client
            .log_message(MessageType::INFO, "wrkr LSP server initialized")
            .await;
        self.reindex().await;
    }

    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        self.analyze_file(&params.text_document.uri).await;
    }

    async fn did_save(&self, params: DidSaveTextDocumentParams) {
        self.analyze_file(&params.text_document.uri).await;
    }

    async fn did_change(&self, _params: DidChangeTextDocumentParams) {
        // Diagnostics on save, not on every keystroke
    }

    async fn code_action(&self, params: CodeActionParams) -> Result<Option<CodeActionResponse>> {
        let diags = self
            .file_diagnostics
            .get(&params.text_document.uri)
            .map(|d| d.value().clone())
            .unwrap_or_default();

        let acts = actions::code_actions(&params, &diags);
        Ok(if acts.is_empty() { None } else { Some(acts) })
    }

    async fn hover(&self, params: HoverParams) -> Result<Option<Hover>> {
        let graph_guard = self.graph.read().await;
        let graph = match graph_guard.as_ref() {
            Some(g) => g,
            None => return Ok(None),
        };

        let uri = &params.text_document_position_params.text_document.uri;
        let pos = params.text_document_position_params.position;

        Ok(hover::taint_hover(uri, pos, graph))
    }

    async fn code_lens(&self, params: CodeLensParams) -> Result<Option<Vec<CodeLens>>> {
        let graph_guard = self.graph.read().await;
        let graph = match graph_guard.as_ref() {
            Some(g) => g,
            None => return Ok(None),
        };

        let lenses = lens::proof_lenses(&params.text_document.uri, graph);
        Ok(if lenses.is_empty() { None } else { Some(lenses) })
    }

    async fn execute_command(&self, params: ExecuteCommandParams) -> Result<Option<Value>> {
        match params.command.as_str() {
            "wrkr.suppress" => {
                if let (Some(rule), Some(file), Some(line)) = (
                    params.arguments.first().and_then(|v| v.as_str()),
                    params.arguments.get(1).and_then(|v| v.as_str()),
                    params.arguments.get(2).and_then(|v| v.as_u64()),
                ) {
                    let mut mem = self.repo_memory.write().await;
                    mem.add_suppression(wrkr_proof::Suppression {
                        rule_id: rule.to_string(),
                        file_pattern: Some(file.to_string()),
                        line: Some(line as u32),
                        reason: "suppressed via IDE".to_string(),
                        scope: wrkr_proof::SuppressionScope::Line,
                        created_ms: now_ms(),
                    });
                    if let Some(root) = self.root.read().await.as_ref() {
                        let _ = wrkr_proof::save_repo_memory(root, &mem);
                    }
                }
                Ok(None)
            }
            "wrkr.suppressFile" => {
                if let (Some(rule), Some(file)) = (
                    params.arguments.first().and_then(|v| v.as_str()),
                    params.arguments.get(1).and_then(|v| v.as_str()),
                ) {
                    let mut mem = self.repo_memory.write().await;
                    mem.add_suppression(wrkr_proof::Suppression {
                        rule_id: rule.to_string(),
                        file_pattern: Some(file.to_string()),
                        line: None,
                        reason: "suppressed via IDE (file)".to_string(),
                        scope: wrkr_proof::SuppressionScope::File,
                        created_ms: now_ms(),
                    });
                    if let Some(root) = self.root.read().await.as_ref() {
                        let _ = wrkr_proof::save_repo_memory(root, &mem);
                    }
                }
                Ok(None)
            }
            "wrkr.reindex" => {
                self.reindex().await;
                Ok(None)
            }
            _ => Ok(None),
        }
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Entry point: start the LSP server on stdin/stdout.
pub async fn run_lsp() {
    let stdin = tokio::io::stdin();
    let stdout = tokio::io::stdout();

    let (service, socket) = LspService::new(WrkrBackend::new);
    Server::new(stdin, stdout, socket).serve(service).await;
}
