#!/usr/bin/env bash
# Idempotent lightweight browser setup, hygiene & global policy sync.
#
#   ./setup-browser.sh                   prune stale state, install/verify agent-browser + lightpanda,
#                                        write ~/.agent-browser/config.json + env, sync global rules, smoke test
#   ./setup-browser.sh --verify-chrome   also verify Tier 2 Chrome single-session tab new/close + batch
#   ./setup-browser.sh --hygiene-only    only prune dead/recycled .pid/.sock files and orphan daemons
#   ./setup-browser.sh --check           read-only drift check
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="$HOME/.local/bin:$HOME/bin:$HOME/.agent-browser/local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
command -v node >/dev/null 2>&1 || { echo "setup-browser.sh: node (>=18) is required" >&2; exit 1; }
exec node "$HERE/lib/browser-setup.mjs" "$@"
