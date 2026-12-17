#!/usr/bin/env bash
# Manifest-owned hub sync for one host.
#
#   ./sync.sh --profile mac-dev [--dry-run]     build -> Tier 1 (build) -> apply -> Tier 1 (live)
#   ./sync.sh --rollback <timestamp|latest>     undo one sync from ~/.agents/.hub-backup/<timestamp>/
#   ./sync.sh --status                          show managed entries and drift
#
# Owns only the entries in ~/.agents/.hub-manifest.json. Never runs rsync --delete over
# ~/.agents/skills. Every replaced or removed path is moved into ~/.agents/.hub-backup/<ts>/ first.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE=""
DRY=""
ROLLBACK=""
STATUS=""

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile needs a value}"; shift 2 ;;
    --dry-run) DRY="--dry-run"; shift ;;
    --rollback) ROLLBACK="${2:-latest}"; shift 2 || shift ;;
    --status) STATUS=1; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "sync.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done

command -v node >/dev/null 2>&1 || { echo "sync.sh: node (>=18) is required" >&2; exit 1; }
command -v git >/dev/null 2>&1 || { echo "sync.sh: git is required" >&2; exit 1; }

if [ -n "$STATUS" ]; then exec node "$HERE/lib/sync.mjs" status; fi
if [ -n "$ROLLBACK" ]; then exec node "$HERE/lib/sync.mjs" rollback --backup "$ROLLBACK" $DRY; fi

if [ -z "$PROFILE" ]; then
  case "$(uname -s)" in
    Darwin) PROFILE="mac-dev" ;;
    *) echo "sync.sh: pass --profile (contabo-orca | herdr | levelpic-contabo)" >&2; exit 2 ;;
  esac
fi
[ -f "$HERE/profiles/$PROFILE.json" ] || { echo "sync.sh: no profile $PROFILE" >&2; exit 2; }

echo "== build ($PROFILE)"
node "$HERE/build-hubs.mjs" --profile "$PROFILE"
echo "== Tier 1 (build)"
node "$HERE/validate-hubs.mjs" --profile "$PROFILE"
echo "== apply"
node "$HERE/lib/sync.mjs" apply --profile "$PROFILE" $DRY
if [ -z "$DRY" ]; then
  echo "== Tier 1 (live)"
  node "$HERE/validate-hubs.mjs" --profile "$PROFILE" --live
fi
