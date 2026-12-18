---
paths:
  - "**/*.tsx"
  - "**/*.jsx"
  - "**/*.css"
  - "components/**"
  - "app/**"
---

UI work in this repo: load the `impeccable` skill for layout, spacing, type, color, copy and design-system decisions, and the `aiforui` hub (`~/.agents/skills/aiforui/SKILL.md`, one routing row) for motion, gestures, layout shift, UI research and worst-case data. Browser checks follow the 3-tier policy: HTTP first (`curl` / `agent-browser read`), `agent-browser --engine lightpanda` for non-visual DOM/SPA checks, and the single shared `default` Chrome session (`tab new`/`tab close`, `batch`, never per-task `--session`) for screenshots and layout/CLS only.
