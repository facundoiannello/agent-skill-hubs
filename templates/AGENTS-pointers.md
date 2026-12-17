# Layer 2 pointers (Phase 3: one-line additions to each repo's AGENTS.md / CLAUDE.md)

UI repos (rdp-console, revops-board, crm-connector):

    UI work: use the `impeccable` skill (layout/type/color/copy) and the `aiforui` hub (motion, gestures, layout shift, UI research); browser checks via agent-browser only.

revops-data-platform:

    dbt work: use the repo-scoped `dbt` hub at .agents/skills/dbt/SKILL.md (pick one spoke row).

Copy `templates/rules/ui.md` or `templates/rules/dbt.md` to `<repo>/.claude/rules/<domain>.md` alongside the pointer. No global PreToolUse hook.
