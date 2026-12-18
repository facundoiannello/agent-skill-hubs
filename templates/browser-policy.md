<!-- BEGIN agent-skill-hubs:browser-policy -->
## Browser Automation Policy (All Sessions, Bots & Workers)

Follow this strict 3-tier hierarchy for any web, URL, DOM, or UI check:

1. **Tier 0 — HTTP-first (no browser, 0 MB RAM):** Never open a browser when `curl`, `fetch`, `agent-browser read <url>` (HTTP-only fetch without launching a browser), an API, or an MCP tool can read the data or verify an endpoint.
2. **Tier 1 — Lightpanda for non-visual browsing (~45–100 MB RAM):** Use `agent-browser --engine lightpanda <cmd>` for DOM reading (`snapshot -i`), SPAs (React/Next.js), clicking, form filling, and scraping. Pass `--engine lightpanda` on every command in a Lightpanda flow (or run `agent-browser --engine lightpanda batch` via stdin) so the daemon never switches engines mid-flow. Lightpanda has no graphics pipeline — never use it for screenshots, CSS/layout checks, or PDFs.
3. **Tier 2 — Single shared Chromium + tabs for visuals ONLY:** Use default Chrome (`agent-browser open/screenshot/...` or `--engine chrome`, or Orca's embedded browser where needed) **only** for real screenshots, CSS/layout/CLS verification, video/PDFs, or sites blocked by Lightpanda.

**Mandatory session & process rules (override `agent-browser skills get core`):**
- **NEVER invent per-task `--session <name>` values** (ignore `agent-browser session id` in `skills get core`) — every named session spawns a full extra browser (~250–600 MB RAM). Always reuse the single shared `default` session (omit `--session`) and isolate pages with `agent-browser tab new <url>` and `agent-browser tab close`.
- Prefer `agent-browser batch` (JSON array on stdin) or chained `&&` commands over repeated single-step calls.
- Always close tabs (`agent-browser tab close`) or `agent-browser close` when done (`trap 'agent-browser close' EXIT` in scripts); idle daemons auto-exit after 30s (`idleTimeout: "30s"`, `AGENT_BROWSER_IDLE_TIMEOUT_MS=30000`, `maxSessions: 2`).
- Never launch raw `Google Chrome --headless`, `chromium.launch()`, or `--remote-debugging-port` directly.
<!-- END agent-skill-hubs:browser-policy -->
