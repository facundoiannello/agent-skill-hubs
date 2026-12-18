# Remote rollout (Phase 2), 2026-12-18

Repo `facundoiannello/agent-skill-hubs` at `7d2bd64` (sync code) plus this report. Raw data for herdr is in `remote/` (`node census.mjs --probe`, `validate-hubs.mjs --live --json`).

| Host | Reachable | Profile applied | BEFORE -> AFTER (`~/.agents` / `~/.claude` / codex / antigravity skills; enabled plugins) | Tier 1 live | Backup and rollback |
|---|---|---|---|---|---|
| `herdr` (user `f`) | yes: SSH `herdr` + Orca env `herdr` | `herdr` | 29 / 30 / 1 / 0; 2+2 -> 27 / 28 / 1 / 0; 1+1 | 21/21, 0 broken symlinks | `~/.agents/.hub-backup/20261218-012053Z` (81 steps): `cd ~/code/agent-skill-hubs && ./sync.sh --rollback 20261218-012053Z` |
| `contabo-orca` (user `ubuntu`) | yes: Orca env `contabo-orca` only (no SSH key or config entry) | no: cannot clone, see below | 0 (absent) / 1 (`synced`) / absent / absent; 0 (no `settings.json`) -> unchanged | not run | none (nothing changed) |
| `levelpic-contabo` (user `levelpic-runner`) | yes: Orca env `levelpic-contabo` only | no: cannot clone, see below | 0 (absent) / 1 (`synced`) / absent / absent; 0 -> unchanged | not run | none (nothing changed) |

Plugin counts are `~/.claude/settings.json` + each Orca profile `settings.json` (`~/.orca/claude-profiles/*/home` on Linux). contabo-orca and levelpic-contabo are the same machine (two Linux users, each with its own Orca runtime) with separate HOMEs.

## impeccable bump to skill-v4.13.19

herdr already ran impeccable 4.5.0 (`npx skills`, Oct 2026), so the Phase 1 pin (skill-v3.1.1, May 2026) would have downgraded it. Per the coordinator (option B) the pin moved to skill-v4.13.19 (`6df2226`, 2026-12-16).

- What changed upstream: `skill/SKILL.md` became `SKILL.src.md`, rendered per harness by upstream's own build (provider blocks, rule markers, degraded references, Codex agent TOMLs, `agents/openai.yaml`), and the Node scripts (`load-context.mjs`, `live.mjs`, `pin.mjs`) became one launcher, `scripts/impeccable`, that runs a native engine downloaded on first use into `~/.impeccable/bin/<version>/` and checked against `engine-checksums.txt`. `scripts/lib/sub-pages-data.js`, which the v3 renderer parsed, is gone.
- Adaptation: `build-hubs.mjs` now renders upstream's committed, harness-neutral `.agents/skills/impeccable/` output (the copy `npx skills` installs; herdr's 4.5.0 install has the same layout) and rewrites its one project-relative path, `.agents/skills/impeccable/scripts` (99 occurrences in `.md` and `.toml`), to `"$HOME/.agents/skills/impeccable/scripts"`. The build fails if the rewrite matches nothing. Our description and ownership boundary are applied as before. `render.json` `mode: templates` keeps the v3 path.
- Tier 1 now checks the launcher instead of `load-context.mjs`: `impeccable context` and `--help` from an unrelated cwd, no project-relative scripts path left anywhere, launcher executable. Build checks 10/10 on all four profiles; builds are byte-identical across rebuilds; the sandbox apply/rollback round-trip is 9/9 for mac-dev and herdr.
- Tier 2 on mac-dev after re-sync: Haiku and Sonnet both routing 20/20 (positive 10/10, disambiguation 5/5, dormancy 5/5) and live 2-hop 4/4, $0.028 and $0.53. L04 is new: impeccable -> `reference/typeset.md`. Its first draft asked for an accessibility audit and the separate `accessibility` skill correctly won it, so the prompt became a typography pass.
- mac-dev re-sync: only `impeccable` changed (installed=1, unchanged=6), Tier 1 live 21/21, counts unchanged (Codex measured 68, Claude invocable 96). Backup `~/.agents/.hub-backup/20261218-011714Z`; `./sync.sh --rollback 20261218-011714Z` restores v3.1.1. Roll that back before the Phase 1 backup `20261217-220354Z` if you ever undo both.

## herdr

| Location | BEFORE | AFTER |
|---|---|---|
| `~/.agents/skills` entries (real dirs / symlinks) | 29 (27 / 2) | 27 (26 / 1) |
| `~/.agents/skills` model-visible | 21 | 14 |
| `~/.claude/skills` entries (real dirs / symlinks) | 30 (29 / 1) | 28 (2 / 26) |
| `~/.claude/skills` model-visible | 22 | 15 |
| `~/.codex/skills` / `~/.gemini/antigravity/skills` | 1 (`.system`) / absent | 1 / absent |
| Enabled plugins (`~/.claude` + 1 Orca profile) | 2 + 2 (superpowers, impeccable) | 1 + 1 (superpowers) |
| Claude Code effective model-visible | 51 | 45 |
| Codex model-visible, measured | 40 | 35 |
| Claude invocable skills, measured | 76 | 75 |
| Dangling symlinks (all skill dirs + Orca profile `skills`) | 0 | 0 |

- Installed: `impeccable` 4.13.19 (was 4.5.0), `aiforui` (21 spokes), `nextjs-react` (5 spokes), shims `ui-research`, `break-ui`, `review-animations` (replaces the flat Emil skill, now `aiforui` spoke), `ask-emil`.
- Removed from `~/.agents/skills` (7): `react-best-practices` (symlink), `frontend-design`, `animation-vocabulary`, `apple-design`, `emil-design-eng`, `vercel-react-best-practices`, `web-design-guidelines`.
- `~/.claude/skills`: 28 entries moved to backup, 26 symlinks `../../.agents/skills/<name>` created (7 managed + 19 former identical copies, including the custom `mobile-native` and `standards-review`). `copy-es-ar` (Claude-only), `synced/` and `.trash/` untouched.
- `git-guardrails-claude-code`, `setup-pre-commit`: `disable-model-invocation: true` + `agents/openai.yaml`. `.skill-lock.json`: 8 entries pruned.
- `impeccable@impeccable` was enabled but never installed; it is now `false` in both settings files. `superpowers@claude-plugins-official` stays enabled.
- Untouched: `superpowers` symlink, `~/.orca/bots/*/skills` (levelpic-orchestrator 1, levelpic-pm 6). No `dbt`, `por-board`, `write-swift` or `animate-expo` anywhere.
- Repo clone: `~/code/agent-skill-hubs`, cloned with herdr's own gh login (`facundoiannello`); remote URL has no token. Tier 2 was not run on herdr: its eval set includes dbt cases that this profile forbids.

## contabo-orca and levelpic-contabo: blocked on repo access

Both are reachable through their Orca environments; neither user can read the private repo, so nothing was synced and nothing on either host was changed.

| | contabo-orca (`ubuntu`) | levelpic-contabo (`levelpic-runner`) |
|---|---|---|
| gh | logged in as `fiannello-por`; `gh api repos/facundoiannello/agent-skill-hubs` returns 404 | not logged in |
| git over SSH / credential helper | `git@github.com: Permission denied (publickey)`; no helper | same |
| Public upstream sources (build needs them) | reachable | reachable |
| node / git / claude / codex | v24.24.0 / 2.43.0 / yes / no | v24.24.0 / 2.43.0 / yes / no |
| `~/.agents/skills` | absent | absent |
| `~/.claude/skills` | 1: `synced` (15 nested skills) | 1: `synced` (16 nested skills) + `.trash` |
| `~/.codex/skills`, `~/.gemini/antigravity/skills` | absent | absent |
| Claude `settings.json` enabledPlugins | no `~/.claude/settings.json`, no plugins installed | `{}`, no plugins installed |
| Orca Claude profiles | none | none |
| Per-bot skills (preserved by design) | `revops-board-contabo`: `skills`, `.claude/skills`, `.agents/skills` all empty | `levepic-pm`: 6 each in `skills`, `.claude/skills`, `.agents/skills` |
| Protected names (`por-board`, `carl`, `rdp-consumer`, `orca-*`) | none present | none present |

Grant read access one of these ways, then re-run `./sync.sh --profile <host>`: make the repo public, add `fiannello-por` as a read collaborator (contabo-orca), add a read-only deploy key per user, or run `gh auth login` as `facundoiannello` for each user.

Before those syncs, two profile gaps need a decision:

- Neither host has `superpowers@claude-plugins-official` installed, so `live:claude-plugins` (`mustStayEnabled`) will fail Tier 1. Install it there or drop `mustStayEnabled` from those two profiles.
- contabo-orca has no `~/.claude/settings.json`. `sync.sh` now skips such a dir with a warning instead of crashing (`904399c`).

## Code and profile changes in this phase

- `904399c`: Linux profiles list `$HOME/.orca/claude-profiles/*/home` in `configDirGlobs` (herdr's Orca profile had `impeccable@impeccable` enabled); `census.mjs` defaults to that path on Linux; `sync.mjs` skips Claude config dirs without `settings.json`.
- `2bfe00a`, `7d2bd64`: impeccable skill-v4.13.19 renderer, Tier 1 launcher checks, sandbox test keeps the engine's `~/.impeccable` state out of the compared tree, Tier 2 L04, mac-dev results.

## Side effects outside the skill dirs

- `~/.impeccable/` on mac-dev (engine 0.1.54, created by the first `impeccable context` run) and engine 0.1.54 added next to 0.1.11 on herdr. The engine's telemetry is unset, and nothing is sent until someone opts in (`impeccable telemetry status`).
- `github.com` added to `known_hosts` for `ubuntu` and `levelpic-runner` (SSH auth probe); the Contabo server's address added to the Mac's `known_hosts` (failed SSH probe).
