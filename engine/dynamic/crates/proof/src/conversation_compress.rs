//! Conversation Compression (Layer 9)
//!
//! When the context window fills up, this module compresses old messages
//! into structured intent blocks that preserve meaning in 1/10th the tokens.
//! The LLM receives compressed history instead of losing context entirely.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// A compressed representation of conversation history.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompressedIntent {
    /// The high-level goal being worked on
    pub goal: String,
    /// Key decisions made so far
    pub decisions: Vec<String>,
    /// Dead ends to avoid
    pub dead_ends: Vec<String>,
    /// Files that have been modified
    pub modified_files: Vec<String>,
    /// Current subtask being worked on
    pub current_task: String,
    /// Important constraints or requirements mentioned
    pub constraints: Vec<String>,
    /// Symbols that are central to the conversation
    pub key_symbols: Vec<String>,
    /// Estimated token count of the compressed representation
    pub estimated_tokens: u32,
}

/// Message from a conversation turn.
#[derive(Debug, Clone)]
pub struct ConversationTurn {
    pub role: String,
    pub content: String,
    pub timestamp_ms: u64,
}

/// Compress a conversation into a structured intent block.
/// This replaces old messages while preserving all actionable information.
pub fn compress_conversation(
    turns: &[ConversationTurn],
    max_compressed_tokens: u32,
) -> CompressedIntent {
    let mut intent = CompressedIntent {
        goal: String::new(),
        decisions: Vec::new(),
        dead_ends: Vec::new(),
        modified_files: Vec::new(),
        current_task: String::new(),
        constraints: Vec::new(),
        key_symbols: Vec::new(),
        estimated_tokens: 0,
    };

    if turns.is_empty() { return intent; }

    // Extract goal from first user message
    if let Some(first_user) = turns.iter().find(|t| t.role == "user") {
        intent.goal = truncate(&first_user.content, 200);
    }

    // Extract current task from last user message
    if let Some(last_user) = turns.iter().rev().find(|t| t.role == "user") {
        intent.current_task = truncate(&last_user.content, 200);
    }

    // Scan all turns for signals
    let mut file_mentions: HashMap<String, u32> = HashMap::new();
    let mut symbol_mentions: HashMap<String, u32> = HashMap::new();

    for turn in turns {
        let content = &turn.content;

        // Extract decisions (patterns like "let's", "I'll", "decided to", "going with")
        for line in content.lines() {
            let lower = line.to_lowercase();
            if lower.contains("decided") || lower.contains("let's go with")
                || lower.contains("i'll use") || lower.contains("the approach is")
            {
                let decision = truncate(line.trim(), 120);
                if !intent.decisions.contains(&decision) {
                    intent.decisions.push(decision);
                }
            }

            // Extract dead ends
            if lower.contains("won't work") || lower.contains("doesn't work")
                || lower.contains("failed") || lower.contains("dead end")
                || lower.contains("abandon") || lower.contains("instead of")
            {
                let dead_end = truncate(line.trim(), 120);
                if !intent.dead_ends.contains(&dead_end) {
                    intent.dead_ends.push(dead_end);
                }
            }

            // Extract constraints
            if lower.contains("must ") || lower.contains("should not")
                || lower.contains("requirement") || lower.contains("constraint")
                || lower.contains("important:") || lower.contains("critical:")
            {
                let constraint = truncate(line.trim(), 120);
                if !intent.constraints.contains(&constraint) {
                    intent.constraints.push(constraint);
                }
            }
        }

        // Track file mentions
        for word in content.split_whitespace() {
            let trimmed = word.trim_matches(|c: char| !c.is_alphanumeric() && c != '/' && c != '.' && c != '_');
            if (trimmed.contains('/') || trimmed.contains('.')) && trimmed.len() > 3 {
                if trimmed.contains(".rs") || trimmed.contains(".ts") || trimmed.contains(".py")
                    || trimmed.contains(".js") || trimmed.contains(".go") || trimmed.contains(".java")
                {
                    *file_mentions.entry(trimmed.to_string()).or_default() += 1;
                }
            }
        }

        // Track code-related mentions (simplified)
        if turn.role == "assistant" && content.contains("```") {
            for line in content.lines() {
                let trimmed = line.trim();
                if (trimmed.starts_with("fn ") || trimmed.starts_with("def ")
                    || trimmed.starts_with("function ") || trimmed.starts_with("class ")
                    || trimmed.starts_with("pub fn ") || trimmed.starts_with("async fn "))
                    && !trimmed.starts_with("```")
                {
                    let name: String = trimmed.split('(').next().unwrap_or("")
                        .split_whitespace().last().unwrap_or("").to_string();
                    if !name.is_empty() {
                        *symbol_mentions.entry(name).or_default() += 1;
                    }
                }
            }
        }
    }

    // Top modified files
    let mut file_sorted: Vec<_> = file_mentions.into_iter().collect();
    file_sorted.sort_by(|a, b| b.1.cmp(&a.1));
    intent.modified_files = file_sorted.into_iter().take(15).map(|(f, _)| f).collect();

    // Top symbols
    let mut sym_sorted: Vec<_> = symbol_mentions.into_iter().collect();
    sym_sorted.sort_by(|a, b| b.1.cmp(&a.1));
    intent.key_symbols = sym_sorted.into_iter().take(10).map(|(s, _)| s).collect();

    // Truncate to fit budget
    intent.decisions.truncate(10);
    intent.dead_ends.truncate(5);
    intent.constraints.truncate(8);

    // Estimate tokens (rough: 1 token ~ 4 chars)
    let total_chars: usize = intent.goal.len() + intent.current_task.len()
        + intent.decisions.iter().map(|s| s.len()).sum::<usize>()
        + intent.dead_ends.iter().map(|s| s.len()).sum::<usize>()
        + intent.modified_files.iter().map(|s| s.len()).sum::<usize>()
        + intent.constraints.iter().map(|s| s.len()).sum::<usize>()
        + intent.key_symbols.iter().map(|s| s.len()).sum::<usize>();

    intent.estimated_tokens = (total_chars as u32 / 4).min(max_compressed_tokens);

    intent
}

/// Render compressed intent as a system message block.
pub fn render_compressed(intent: &CompressedIntent) -> String {
    let mut parts = Vec::new();
    parts.push("[wrkr:conversation-summary]".to_string());

    if !intent.goal.is_empty() {
        parts.push(format!("Goal: {}", intent.goal));
    }
    if !intent.current_task.is_empty() {
        parts.push(format!("Current task: {}", intent.current_task));
    }
    if !intent.decisions.is_empty() {
        parts.push("Decisions:".to_string());
        for d in &intent.decisions {
            parts.push(format!("  - {}", d));
        }
    }
    if !intent.dead_ends.is_empty() {
        parts.push("Dead ends (avoid):".to_string());
        for d in &intent.dead_ends {
            parts.push(format!("  - {}", d));
        }
    }
    if !intent.constraints.is_empty() {
        parts.push("Constraints:".to_string());
        for c in &intent.constraints {
            parts.push(format!("  - {}", c));
        }
    }
    if !intent.modified_files.is_empty() {
        parts.push(format!("Modified files: {}", intent.modified_files.join(", ")));
    }
    if !intent.key_symbols.is_empty() {
        parts.push(format!("Key symbols: {}", intent.key_symbols.join(", ")));
    }

    parts.join("\n")
}

fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        s.to_string()
    } else {
        format!("{}...", &s[..max])
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compress_basic_conversation() {
        let turns = vec![
            ConversationTurn { role: "user".into(), content: "Add authentication to the API".into(), timestamp_ms: 1000 },
            ConversationTurn { role: "assistant".into(), content: "I'll use JWT tokens. Let's go with RS256 signing.".into(), timestamp_ms: 2000 },
            ConversationTurn { role: "user".into(), content: "The session approach won't work because we need stateless auth".into(), timestamp_ms: 3000 },
        ];

        let intent = compress_conversation(&turns, 500);
        assert_eq!(intent.goal, "Add authentication to the API");
        assert!(!intent.dead_ends.is_empty());
    }

    #[test]
    fn compress_empty() {
        let intent = compress_conversation(&[], 500);
        assert!(intent.goal.is_empty());
        assert_eq!(intent.estimated_tokens, 0);
    }

    #[test]
    fn render_roundtrip() {
        let intent = CompressedIntent {
            goal: "Build auth".to_string(),
            decisions: vec!["Use JWT".to_string()],
            dead_ends: vec!["Sessions rejected".to_string()],
            modified_files: vec!["auth.rs".to_string()],
            current_task: "Add middleware".to_string(),
            constraints: vec!["Must be stateless".to_string()],
            key_symbols: vec!["verify_token".to_string()],
            estimated_tokens: 50,
        };
        let rendered = render_compressed(&intent);
        assert!(rendered.contains("[wrkr:conversation-summary]"));
        assert!(rendered.contains("Use JWT"));
        assert!(rendered.contains("Sessions rejected"));
    }
}
