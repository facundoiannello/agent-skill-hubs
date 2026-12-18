---
paths:
  - "**/*.tsx"
  - "**/*.jsx"
  - "**/*.html"
  - "**/*.mjs"
  - "**/*.sh"
  - "e2e/**"
  - "scripts/**"
---

Browser checks in this repo follow the 3-tier Browser Automation Policy: Tier 0 HTTP (`curl` / `fetch` / `agent-browser read <url>`) -> Tier 1 `agent-browser --engine lightpanda` (DOM, SPAs, forms, scraping) -> Tier 2 single shared `default` Chrome session with `agent-browser tab new` / `tab close` for visual screenshots, CSS/layout/CLS, or PDFs only. Never pass per-task `--session <name>`, prefer `agent-browser batch`, and always tear down tabs or `agent-browser close` (`trap 'agent-browser close' EXIT`).
