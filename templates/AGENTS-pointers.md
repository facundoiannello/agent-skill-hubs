# Layer 2 pointers (Phase 3: one-line additions to each repo's AGENTS.md / CLAUDE.md)

UI repos (rdp-console, revops-board, crm-connector):

    UI work: use the `impeccable` skill (layout/type/color/copy) and the `aiforui` hub (motion, gestures, layout shift, UI research); browser checks follow the 3-tier policy (`curl`/`agent-browser read` -> `agent-browser --engine lightpanda` -> single `default` Chrome session with `tab new`/`tab close` for visuals only, never `--session <name>`).

revops-data-platform:

    dbt work: use the repo-scoped `dbt` hub at .agents/skills/dbt/SKILL.md (pick one spoke row).

Copy `templates/rules/ui.md`, `templates/rules/browser.md`, or `templates/rules/dbt.md` to `<repo>/.claude/rules/<domain>.md` alongside the pointer. Global user-level rules (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`) are synced from `templates/browser-policy.md` by `./setup-browser.sh`.
