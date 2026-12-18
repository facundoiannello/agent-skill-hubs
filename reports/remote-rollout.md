# Remote rollout (Phase 2), 2026-12-18

All four hosts run the hubs from `facundoiannello/agent-skill-hubs` (public since 2026-12-18), Tier 1 live 21/21 everywhere. Raw data per remote host is in `remote/` (`census.mjs --probe` BEFORE and AFTER, `validate-hubs.mjs --live --json`); mac-dev's is in `census-before.json`, `census-after.json` and `validate-mac-dev-live.json`.

## 4-host scorecard

| Host | Reachable | Profile applied | BEFORE -> AFTER skills (`~/.agents` / `~/.claude` / codex / antigravity entries) | Enabled Claude plugins | Tier 1 live | Rollback |
|---|---|---|---|---|---|---|
| `mac-dev` | local | `mac-dev` (Phase 1, impeccable re-synced to 4.13.19) | 89 / 95 / 19 / 25 -> 43 / 46 / 15 / 0 | 4 -> 2 (`~/.claude` + 6 Orca profiles) | 21/21, 0 dangling | `./sync.sh --rollback 20261218-011714Z` (impeccable 4.13.19 -> 3.1.1), then `--rollback 20261217-220354Z` (Phase 1) |
| `herdr` (user `f`) | SSH `herdr` + Orca env | `herdr` | 29 / 30 / 1 / absent -> 27 / 28 / 1 / absent | 2+2 -> 1+1 (`~/.claude` + 1 Orca profile) | 21/21, 0 dangling | `cd ~/code/agent-skill-hubs && ./sync.sh --rollback 20261218-012053Z` |
| `contabo-orca` (user `ubuntu`) | Orca env only | `contabo-orca` | absent / 1 / absent / absent -> 7 / 8 / absent / absent | 0 -> 0 (no `settings.json`) | 21/21, 0 dangling | `cd ~/code/agent-skill-hubs && ./sync.sh --rollback 20261218-022833Z` |
| `levelpic-contabo` (user `levelpic-runner`) | Orca env only | `levelpic-contabo` | absent / 1 / absent / absent -> 7 / 8 / absent / absent | 0 -> 0 | 21/21, 0 dangling | `cd ~/code/agent-skill-hubs && ./sync.sh --rollback 20261218-022852Z` |

Each backup lives in `~/.agents/.hub-backup/<timestamp>/` on its host; `--rollback ... --dry-run` replays the journal without touching anything (verified on every remote host). Plugin counts cover `~/.claude/settings.json` plus each Orca per-profile `settings.json` (`~/Library/Application Support/orca/claude-profiles/*/home` on macOS, `~/.orca/claude-profiles/*/home` on Linux). contabo-orca and levelpic-contabo share one server (two Linux users, each with its own Orca runtime and HOME).

| Model-visible skills | mac-dev | herdr | contabo-orca | levelpic-contabo |
|---|---|---|---|---|
| Claude Code effective (user + plugin + `synced`) | 136 -> 62 | 51 -> 45 | 15 -> 18 | 15 -> 18 |
| Claude invocable, measured (`claude -p` init) | 153 -> 96 | 76 -> 75 | 35 -> 42 | 35 -> 42 |
| Codex, measured (`codex debug prompt-input`) | 124 -> 68 | 40 -> 35 | no codex | no codex |

The Contabo counts go up because those hosts had no flat skills to replace: they gain 3 routed hubs (`impeccable`, `aiforui`, `nextjs-react`) and 4 zero-token shims.

## Repo visibility and secret scan

- gitleaks 8.30.1 over every commit on `main` and over the tracked tree (`git archive main`): no leaks. A regex pass over `git log -p` found no tokens (`ghp_`, `gho_`, `github_pat_`, `sk-`, `xox`, `AKIA`, JWTs, bearer headers), private keys, passwords or internal URLs; the only URLs are public `github.com` upstream repos.
- The report commit named internal infrastructure (server address, hostname, ports). It was amended to drop them and force-pushed while the repo was still private, and the herdr clone was reset to it.
- Not committed and never pushed: `.cache/` (upstream clones, whose test fixtures trip gitleaks' generic rules) and `dist/` (`BUILD.json` sha256 hashes trip `generic-api-key`).
- Commits carry the author's work email, as any public repo does.
- `gh repo edit --visibility public` -> `gh repo view` reports `PUBLIC`; an anonymous `git ls-remote https://github.com/facundoiannello/agent-skill-hubs.git` works. The Contabo clones use that URL with no credentials.

## claude doctor on the Contabo hosts

Run as `timeout 90 claude doctor </dev/null` through each Orca environment; exact output below (ANSI codes stripped).

contabo-orca (`ubuntu`):

```
Claude Code doctor

Running: package-manager (2.1.345)
Commit: 7167d16771ed
Platform: linux-x64
Package manager: deb
Path: /usr/bin/claude
Config install method: unknown
Search: OK (bundled)
Auto-updates: Managed by package manager
Auto-update channel: latest
Last update attempt: none recorded
Managed settings (remote): not fetched — requires an Enterprise or Team subscription
Organization policy: not applicable to individual subscription plans

API connectivity
- API (api.anthropic.com): answered HTTP 200 in 131 ms
- Sign-in (platform.claude.com): answered HTTP 200 in 123 ms
- ANTHROPIC_BASE_URL: not set · NODE_EXTRA_CA_CERTS: not set · CLAUDE_CODE_CLIENT_CERT: not set

Remote Control
Control this session from claude.ai/code or the Claude mobile app

No installation issues found.

For a full setup checkup that can also fix issues, run /doctor in a Claude Code session on this machine.
```

levelpic-contabo (`levelpic-runner`):

```
Claude Code doctor

Running: package-manager (2.1.345)
Commit: 7167d16771ed
Platform: linux-x64
Package manager: deb
Path: /usr/bin/claude
Config install method: unknown
Search: OK (bundled)
Auto-updates: Managed by package manager
Auto-update channel: latest
Last update attempt: none recorded
Managed settings (remote): not fetched — requires an Enterprise or Team subscription
Organization policy: not applicable to individual subscription plans

API connectivity
- API (api.anthropic.com): answered HTTP 200 in 129 ms
- Sign-in (platform.claude.com): answered HTTP 200 in 136 ms
- ANTHROPIC_BASE_URL: not set · NODE_EXTRA_CA_CERTS: not set · CLAUDE_CODE_CLIENT_CERT: not set

Invalid settings
- /home/levelpic-runner/code/levelpic/.mcp.json › mcpServers.inngest-cloud: Missing environment variables: INNGEST_API_KEY
  Suggested fix: Set the following environment variables: INNGEST_API_KEY
- /home/levelpic-runner/code/levelpic/.mcp.json › mcpServers.sentry: Missing environment variables: SENTRY_ACCESS_TOKEN
  Suggested fix: Set the following environment variables: SENTRY_ACCESS_TOKEN
- /home/levelpic-runner/code/levelpic/.mcp.json › mcpServers.analytics-mcp: Missing environment variables: LEVELPIC_GA_SA_KEY
  Suggested fix: Set the following environment variables: LEVELPIC_GA_SA_KEY
- /home/levelpic-runner/code/levelpic/.mcp.json › mcpServers.gsc: Missing environment variables: LEVELPIC_GA_SA_KEY
  Suggested fix: Set the following environment variables: LEVELPIC_GA_SA_KEY
- /home/levelpic-runner/code/levelpic/.mcp.json › mcpServers.clarity: Missing environment variables: CLARITY_API_TOKEN
  Suggested fix: Set the following environment variables: CLARITY_API_TOKEN

Remote Control
Control this session from claude.ai/code or the Claude mobile app

No installation issues found.

For a full setup checkup that can also fix issues, run /doctor in a Claude Code session on this machine.
```

Findings:

- Both: Claude Code 2.1.345 from the deb package (`/usr/bin/claude`), updates managed by the package manager, API and sign-in reachable, "No installation issues found".
- `claude auth status` on both: logged in via claude.ai, first-party API, Max plan (`max_20x`); `ubuntu` login expires 2027-01-13, `levelpic-runner` 2027-01-15.
- `claude plugin list` on both: no user plugins; only built-ins (`agents-md`, `plugin-authoring`, `privacy`, `telemetry`) and Orca's session-only `orca-agent-view`. Only the built-in Anthropic marketplace is configured. `superpowers` is not installed and nothing on these hosts uses it, so both profiles now have `mustStayEnabled: []`.
- contabo-orca has no `~/.claude/settings.json` (the sync leaves it absent). levelpic-contabo's `settings.json` holds only `hooks` and `statusLine`.
- Needs the owner, unrelated to skills: on levelpic-contabo, 5 MCP servers in `~/code/levelpic/.mcp.json` cannot start because `INNGEST_API_KEY`, `SENTRY_ACCESS_TOKEN`, `LEVELPIC_GA_SA_KEY` (2 servers) and `CLARITY_API_TOKEN` are not set for that user.

## contabo-orca and levelpic-contabo

Both hosts had no `~/.agents`, no Codex or Antigravity dirs, no user plugins, and only the cloud-managed `synced/` bucket (15 skills) in `~/.claude/skills` (levelpic-contabo also has `.trash/`). The sync is purely additive there:

| Location | BEFORE | AFTER (both hosts) |
|---|---|---|
| `~/.agents/skills` entries / model-visible | absent | 7 real dirs / 3 (`impeccable`, `aiforui`, `nextjs-react`; 4 shims are 0-token) |
| `~/.claude/skills` entries / model-visible | 1 (`synced`) / 0 | 8 (`synced` + 7 symlinks `../../.agents/skills/<name>`) / 3 |
| `~/.codex/skills`, `~/.gemini/antigravity/skills` | absent | absent (Codex is not installed) |
| Dangling symlinks | 0 | 0 |
| `.skill-lock.json`, frontmatter patches | none | none (`git-guardrails-claude-code` and `setup-pre-commit` are not installed there) |

- Build on each host is byte-identical to the Mac build (tree hashes `78b888ef...` for contabo-orca, `70deed70...` for levelpic-contabo). contabo-orca's profile also builds the repo-scoped `dbt` hub for `revops-data-platform`; nothing dbt is installed globally on either host.
- Preserved: per-bot skills (`revops-board-contabo`: `skills`, `.claude/skills`, `.agents/skills` all empty before and after; `levepic-pm`: 6 each before and after), `~/.claude/skills/synced`, `.trash`. No `por-board`, `carl`, `rdp-consumer` or `orca-*` entries exist on either host.
- Each backup journal has 16 steps, including the new `created-dir` step for `~/.agents/skills`, which rollback removes again once it is empty.
- The impeccable engine 0.1.54 was downloaded into each user's `~/.impeccable/bin/` by the Tier 1 launcher check.

## impeccable bump to skill-v4.13.19

herdr already ran impeccable 4.5.0 (`npx skills`, Oct 2026), so the Phase 1 pin (skill-v3.1.1, May 2026) would have downgraded it. The pin moved to skill-v4.13.19 (`6df2226`, 2026-12-16).

- What changed upstream: `skill/SKILL.md` became `SKILL.src.md`, rendered per harness by upstream's own build (provider blocks, rule markers, degraded references, Codex agent TOMLs, `agents/openai.yaml`), and the Node scripts (`load-context.mjs`, `live.mjs`, `pin.mjs`) became one launcher, `scripts/impeccable`, that runs a native engine downloaded on first use into `~/.impeccable/bin/<version>/` and checked against `engine-checksums.txt`. `scripts/lib/sub-pages-data.js`, which the v3 renderer parsed, is gone.
- Adaptation: `build-hubs.mjs` now renders upstream's committed, harness-neutral `.agents/skills/impeccable/` output (the copy `npx skills` installs; herdr's 4.5.0 install has the same layout) and rewrites its one project-relative path, `.agents/skills/impeccable/scripts` (99 occurrences in `.md` and `.toml`), to `"$HOME/.agents/skills/impeccable/scripts"`. The build fails if the rewrite matches nothing. Our description and ownership boundary are applied as before. `render.json` `mode: templates` keeps the v3 path.
- Tier 1 now checks the launcher instead of `load-context.mjs`: `impeccable context` and `--help` from an unrelated cwd, no project-relative scripts path left anywhere, launcher executable. Builds are byte-identical across rebuilds and hosts.
- Tier 2 on mac-dev after re-sync: Haiku and Sonnet both routing 20/20 (positive 10/10, disambiguation 5/5, dormancy 5/5) and live 2-hop 4/4, $0.028 and $0.53. L04 is new: impeccable -> `reference/typeset.md`. Its first draft asked for an accessibility audit and the separate `accessibility` skill correctly won it, so the prompt became a typography pass.
- mac-dev re-sync: only `impeccable` changed (installed=1, unchanged=6), Tier 1 live 21/21, counts unchanged (Codex measured 68, Claude invocable 96).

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

- Installed: `impeccable` 4.13.19 (was 4.5.0), `aiforui` (21 spokes), `nextjs-react` (5 spokes), shims `ui-research`, `break-ui`, `review-animations` (replaces the flat Emil skill, now an `aiforui` spoke), `ask-emil`.
- Removed from `~/.agents/skills` (7): `react-best-practices` (symlink), `frontend-design`, `animation-vocabulary`, `apple-design`, `emil-design-eng`, `vercel-react-best-practices`, `web-design-guidelines`.
- `~/.claude/skills`: 28 entries moved to backup, 26 symlinks `../../.agents/skills/<name>` created (7 managed + 19 former identical copies, including the custom `mobile-native` and `standards-review`). `copy-es-ar` (Claude-only), `synced/` and `.trash/` untouched.
- `git-guardrails-claude-code`, `setup-pre-commit`: `disable-model-invocation: true` + `agents/openai.yaml`. `.skill-lock.json`: 8 entries pruned.
- `impeccable@impeccable` was enabled but never installed; it is now `false` in both settings files. `superpowers@claude-plugins-official` stays enabled.
- Untouched: `superpowers` symlink, `~/.orca/bots/*/skills` (levelpic-orchestrator 1, levelpic-pm 6). No `dbt`, `por-board`, `write-swift` or `animate-expo` anywhere.
- Tier 2 was not run on herdr: its eval set includes dbt cases that this profile forbids.

## Code and profile changes in Phase 2

- `904399c`: Linux profiles list `$HOME/.orca/claude-profiles/*/home` in `configDirGlobs` (herdr's Orca profile had `impeccable@impeccable` enabled); `census.mjs` defaults to that path on Linux; `sync.mjs` skips Claude config dirs without `settings.json`.
- `2bfe00a`, `7d2bd64`: impeccable skill-v4.13.19 renderer, Tier 1 launcher checks, sandbox test keeps the engine's `~/.impeccable` state out of the compared tree, Tier 2 L04, mac-dev results.
- `a0560b3`: `sync.mjs` creates a missing `~/.agents/skills` as a journaled step (it crashed on hosts without one); `live:frontmatter-patches` only checks patch targets that are installed; Contabo profiles drop the `superpowers` requirement; `tests/sandbox-fresh.mjs` (apply, Tier 1 live 21/21, byte-identical rollback for both Contabo profiles).

## Side effects outside the skill dirs

- `~/.impeccable/` engine cache (0.1.54) on all four hosts; herdr keeps its old 0.1.11 next to it. The engine's telemetry is unset, and nothing is sent until someone opts in (`impeccable telemetry status`).
- `github.com` added to `known_hosts` for `ubuntu` and `levelpic-runner` (SSH auth probe); the Contabo server's address added to the Mac's `known_hosts` (failed SSH probe).
- Repo clones at `~/code/agent-skill-hubs` on herdr, contabo-orca and levelpic-contabo (public HTTPS remote, no credentials).
