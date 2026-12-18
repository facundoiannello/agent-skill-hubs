# agent-skill-hubs

Hub-and-spoke skill packaging for Claude Code, Codex and Antigravity (PM item 161, proposal v2.1).

One canonical store per host (`~/.agents/skills/`), a few routed hubs instead of dozens of flat skills, pinned upstream sources, a deterministic builder, a free Tier 1 validator, a cheap Tier 2 routing eval, and a manifest-owned `sync.sh` that backs up everything it touches.

## Hubs

| Entry | Kind | What it is |
|---|---|---|
| `impeccable` | native | `pbakaus/impeccable` skill-v4.13.19: upstream's own harness-neutral `.agents/skills/impeccable` build, with its project-relative scripts path rewritten to `"$HOME/.agents/skills/impeccable/scripts"` so the engine launcher (`scripts/impeccable`, which downloads a checksum-verified binary into `~/.impeccable/bin/<version>/` on first use) runs from any cwd and every harness. Replaces the 20 stale v1 flat dirs, older flat installs and the duplicate Claude plugin. `hubs/impeccable/render.json` `mode: templates` still renders skill-v3.x raw templates. |
| `aiforui` | compiled | 21 web/UI skills from `emilkowalski/skills` as `spokes/<name>/` (`write-swift`, `animate-expo` only on iOS hosts). Sibling `/slash` refs rewritten to spoke paths, impeccable ownership boundary, agent-browser guardrail replacing `fix-layout-shift`'s raw Playwright/Chromium launch. |
| `nextjs-react` | compiled | `next-best-practices`, `vercel-react-best-practices`, `vercel-composition-patterns`, `tailwind-design-system`, `web-design-guidelines`. `shadcn` and `deploy-to-vercel` stay flat. |
| `agent-browser` | local | Fleet Lightweight Browser Policy wrapper over `agent-browser` (`>=0.45.1`) + `lightpanda` (`1.0.10`): enforces Tier 0 HTTP (`curl`/`agent-browser read`) -> Tier 1 `--engine lightpanda` (~45-100 MB RAM) -> Tier 2 single shared `default` Chrome session with `tab new`/`tab close` and `batch` (never per-task `--session <name>`), auto-closed after 30s idle (`idleTimeout: "30s"`). |
| `repo-best-practices` | skill pack | 5 focused engineering standards skills from `facundoiannello/repo-best-practices` (`rbp-new-repo`, `rbp-ui`, `rbp-ci`, `rbp-alerts`, `rbp-agent-surface`) with their referenced `standards/*.md` docs bundled per skill, plus the concise 5-line `templates/rbp-routing.md` global routing rule synced by `./sync.sh`. |
| `dbt` | compiled, repo-scoped | All 13 `dbt-labs/dbt-agent-skills` skills; `<SKILL_BASE_DIR>` pre-resolved from the repo root. Built to `dist/<profile>/repo-scoped/dbt/`; never global, never on Levelpic hosts. |
| `/ui-research`, `/break-ui`, `/review-animations`, `/ask-emil` | 0-token shims | `disable-model-invocation: true` (Claude) plus `agents/openai.yaml` `allow_implicit_invocation: false` (Codex). Never `/prototype` (mattpocock/skills owns it). |

Compiled spokes have their YAML frontmatter folded into a plain header: Codex registers every nested `SKILL.md` that has frontmatter as its own skill (checked with `codex debug prompt-input`), which would undo the hub.

Each hub's top-level `SKILL.md` stays under 80 lines and routes with one table row per task intent, listing the spoke `SKILL.md` and its companion files (`RECIPES.md`, `CATALOG.md`, `STANDARDS.md`, ...) so an agent reads them in parallel in one turn.

## Layout

```
sources.lock.json         pinned upstream repos + commit SHAs
profiles/*.json           host profiles: mac-dev, contabo-orca, herdr, levelpic-contabo
profiles/_deprecations.json  named groups of flat skills the hubs replace
hubs/                     hub configs (descriptions, routing tables, patches, shims)
build-hubs.mjs            deterministic builder -> dist/<profile>/ (+ BUILD.json content hashes)
validate-hubs.mjs         Tier 1: build checks, plus --live host checks
eval-routing.mjs          Tier 2: 20 routing prompts + 4 live 2-hop spoke/reference loads (claude CLI)
census.mjs                skill counts per harness dir, Claude plugins, model-visible totals (--probe asks codex/claude)
sync.sh, lib/sync.mjs     manifest-owned apply / rollback / status + marker-managed global rules (also onto fresh hosts with no ~/.agents)
templates/                global rule blocks (browser-policy.md, rbp-routing.md) + Layer 2 .claude/rules/<domain>.md and AGENTS.md pointers
reports/, evals/results/  recorded BEFORE/AFTER census, validator and eval output
```

Node 18+ and git only. No npm install.

## Commands

```bash
./sync.sh --profile mac-dev --dry-run     # build, Tier 1, print the plan
./sync.sh --profile mac-dev               # build, Tier 1, apply, Tier 1 --live
./sync.sh --status                        # managed entries and drift
./sync.sh --rollback latest               # undo the last sync (or --rollback <timestamp>)

./setup-browser.sh                        # prune stale .pid/.sock, install agent-browser + lightpanda,
                                          # configure 30s idle timeout, sync global rules, run smoke test
./setup-browser.sh --verify-chrome        # also smoke-test Chrome single-session tab new/close + batch
./setup-browser.sh --hygiene-only         # only prune dead/recycled .pid/.sock and orphan daemons
./setup-browser.sh --check                # read-only drift check

node validate-hubs.mjs --profile mac-dev --live
node eval-routing.mjs --profile mac-dev --model haiku
node census.mjs --label after --probe --out reports/census-after.json
```

## Safety model

- `~/.agents/.hub-manifest.json` lists the only entries sync owns. No `rsync --delete`.
- Every replaced or removed path is moved into `~/.agents/.hub-backup/<timestamp>/`, and every edited file (`settings.json`, `.skill-lock.json`, patched `SKILL.md`) is copied there first. `journal.json` records each step; rollback replays it in reverse.
- Never touched: `por-board`, `carl`, `rdp-consumer` (Item 105 self-updating), `orca-*`, `orchestration`, `~/.claude/skills/synced/`, `~/.orca/bots/*/skills/`, the `superpowers` and `computer-use` symlinks in `~/.agents/skills`.
- `~/.claude/skills`: real-dir copies identical to the canonical store become `../../.agents/skills/<name>` symlinks; Claude-only skills stay.
- Claude plugins: only `impeccable@impeccable` and `frontend-design@claude-plugins-official` are disabled, after the canonical symlinks verify, in `~/.claude/settings.json` and every Orca profile `settings.json`. `superpowers@claude-plugins-official` stays enabled.
- `.skill-lock.json`: only replaced or removed entries are pruned, so `npx skills update` cannot resurrect them. `npx skills update` can revert the two `disable-model-invocation` frontmatter patches; re-running `sync.sh` re-applies them.

## Repo-scoped dbt (Phase 3)

Copy `dist/<profile>/repo-scoped/dbt/` to `revops-data-platform/.agents/skills/dbt/` and add `revops-data-platform/.claude/skills/dbt -> ../../.agents/skills/dbt` (Claude Code reads `.claude/skills`, Codex and Antigravity read `.agents/skills`). Add the `templates/rules/dbt.md` rule and the AGENTS.md pointer in the same PR.

## Bumping a pin

Edit the `sha` in `sources.lock.json`, then `node build-hubs.mjs --profile mac-dev && node validate-hubs.mjs --profile mac-dev`. Patches assert they match exactly once, so upstream drift fails the build instead of shipping silently. Re-run the Tier 2 eval whenever a hub description or routing table changes.

## Status

Phase 1 (mac-dev) is rolled out: Tier 1 21/21, Tier 2 routing 20/20 and live 2-hop 3/3 on Haiku and Sonnet. See `reports/mac-dev-rollout.md` for BEFORE/AFTER counts and the rollback path.

Phase 2 (2026-12-18): impeccable bumped to skill-v4.13.19 (herdr already ran 4.5.0, so the v3.1.1 pin would have downgraded it) and mac-dev re-synced: Tier 1 21/21, Tier 2 routing 20/20 and live 2-hop 4/4 on Haiku and Sonnet. herdr, contabo-orca and levelpic-contabo are rolled out (Tier 1 live 21/21 on each). See `reports/remote-rollout.md` for the 4-host scorecard, `claude doctor` findings and rollback paths. Phase 3 (repo PRs: repo-scoped dbt, `.claude/rules`, AGENTS.md pointers) is not started.
