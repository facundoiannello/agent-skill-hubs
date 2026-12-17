# mac-dev rollout (Phase 1), 2026-12-17

Profile `mac-dev`, build tree hash `068e0548…a375a` (286 files, byte-identical across rebuilds), synced 2026-12-17T22:03:54Z.
Backup and rollback: `~/.agents/.hub-backup/20261217-220354Z/` (215 journaled steps), undo with `./sync.sh --rollback 20261217-220354Z`.

## BEFORE vs AFTER

Raw data: `census-before.json`, `census-after.json` (`node census.mjs --probe`).

| Location | BEFORE | AFTER |
|---|---|---|
| `~/.agents/skills` entries (real dirs) | 89 (87) | 43 (41) |
| `~/.agents/skills` model-visible | 80 | 29 |
| `~/.claude/skills` entries (real dirs / symlinks) | 95 (61 / 34) | 46 (6 / 40) |
| `~/.claude/skills` model-visible | 83 | 31 |
| `~/.gemini/antigravity/skills` entries | 25 | 0 |
| `~/.codex/skills` entries | 19 | 15 |
| Claude enabled plugins (`~/.claude` + 6 Orca profiles) | 4 | 2 (superpowers, i-have-adhd) |
| Claude plugin skills, model-visible | 38 | 16 |
| Claude Code effective model-visible (user + plugin + 15 untouched synced) | 136 | 62 |
| Codex model-visible, measured (`codex debug prompt-input`) | 124 | 68 |
| Antigravity model-visible (`~/.agents/skills` + own dir) | 119 | 43 |
| Claude invocable skills, measured (`claude -p` init) | 153 | 96 |

The 6 remaining real dirs in `~/.claude/skills` are `synced/` (cloud-managed, untouched) and 5 Claude-only skills with no canonical copy (`developing-in-lightdash`, `plannotator-annotate`, `plannotator-last`, `plannotator-review`, `plannotator-visual-explainer`).

## What changed

- Installed into `~/.agents/skills`: `impeccable` (rendered v3.1.1), `aiforui` (21 spokes), `nextjs-react` (5 spokes), shims `ui-research`, `break-ui`, `review-animations`, `ask-emil`.
- Removed from `~/.agents/skills` (51): 20 impeccable v1, 3 nextjs dupes, 4 superseded UI, 13 dbt, 3 mem0, 3 emil flat skills absorbed by aiforui, 5 flat skills absorbed by nextjs-react.
- `~/.claude/skills`: 76 stale entries moved to backup (incl. the stale `superpowers` clone, `nextjs-skills`, `improve-animations`), 27 symlinks `../../.agents/skills/<name>` created (7 managed + 20 former identical copies).
- Antigravity: 25 stale Mar 21 copies removed. Codex: 4 overlapping copies removed.
- `.skill-lock.json`: 52 replaced/removed entries pruned (82 -> 30).
- `git-guardrails-claude-code`, `setup-pre-commit`: `disable-model-invocation: true` + `agents/openai.yaml` (0 tokens in Claude and Codex).
- Plugins: `impeccable@impeccable` and `frontend-design@claude-plugins-official` disabled in `~/.claude/settings.json` and 6 Orca profile `settings.json`; `superpowers@claude-plugins-official` still enabled everywhere.
- Untouched: `por-board`, `orca-cli`, `orca-computer-use`, `orchestration`, `computer-use` and `superpowers` symlinks, `~/.claude/skills/synced`, `~/.orca/bots/*/skills` (14 protected paths snapshotted and re-checked).

## Verification

- Tier 1 `validate-hubs.mjs --profile mac-dev --live`: 21/21 (10 build + 11 live), 217 ms. `validate-mac-dev-live.json`.
- Tier 2 `eval-routing.mjs`, Haiku: routing 20/20 (positive 10/10, disambiguation 5/5, dormancy 5/5), live 2-hop 3/3, $0.023, 34 s. Sonnet: 20/20 and 3/3. `../evals/results/`.
- impeccable scripts from unrelated cwds (`/tmp/…`, `/`): `load-context.mjs` exit 0 with JSON, `live.mjs --help` and `pin.mjs` run, no MODULE_NOT_FOUND.
- Sandbox round-trip `tests/sandbox-roundtrip.mjs`: apply, live Tier 1 21/21, rollback byte-identical to BEFORE, 9/9.

## Known limits

- `pin.mjs pin <cmd>` only writes into project-level harness dirs that contain impeccable (upstream design), so from a project without one it prints "No harness directories with impeccable installed found." It does not crash.
- Antigravity has no CLI probe on this Mac; its count assumes it reads `~/.agents/skills` (verified in the v2.1 review, not re-measured here).
- Codex ignores `disable-model-invocation`; mattpocock's other zero-token skills (`to-spec`, `to-tickets`, `triage`, `wayfinder`, `implement`, `setup-matt-pocock-skills`) stay visible in Codex unless they also get `agents/openai.yaml`. Not changed in this phase.
- `npx skills update` can revert the two frontmatter patches; re-running `sync.sh` re-applies them.
