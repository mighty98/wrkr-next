#!/usr/bin/env bash
# The fast CLI-side suites of the wrkr (no browser): config, CLI, MCP, hosts, AI, login/sync, ui.
# Usage: bash cli/run-tests.sh [pattern]
cd "$(dirname "$0")/.." || exit 2
files=$(ls packages/config/test/*.test.mjs cli/*.test.mjs cli/ai/*.test.mjs 2>/dev/null | grep -v -e flows-limit -e reopen-leak -e replay-settle | grep -e "${1:-.}")
node --test --test-concurrency=1 $files
