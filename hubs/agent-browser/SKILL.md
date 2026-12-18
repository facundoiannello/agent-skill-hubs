---
name: agent-browser
description: "Browser automation CLI for AI agents (Lightpanda + Chrome). Use when interacting with websites: navigating pages, reading DOM/SPAs, filling forms, clicking buttons, scraping data, taking screenshots, exploratory QA/dogfooding, Electron desktop apps, Slack workspace automation, Vercel Sandbox microVMs, or Bedrock AgentCore browsers. Enforces Tier 0 HTTP -> Tier 1 Lightpanda -> Tier 2 single shared Chrome session with tabs."
allowed-tools: "Bash(agent-browser:*), Bash(npx agent-browser:*)"
---

# agent-browser (Fleet Lightweight Policy)

Fast native Rust browser automation CLI (`agent-browser` + `lightpanda` + headless Chrome for Testing) with accessibility-tree snapshots and `@eN` refs.

## Mandatory Fleet Policy (Supersedes `skills get core` Session Advice)

<!--ash:guardrail-reason-->

Follow this strict 3-tier hierarchy on every host:

1. **Tier 0 — HTTP-first (0 MB browser):** Never start a browser when `curl`, `fetch`, `agent-browser read <url>` (fetches over HTTP without launching any browser), an API, or an MCP tool can read the content or verify an endpoint.
2. **Tier 1 — Lightpanda for non-visual work (~45–100 MB RAM):** Use `--engine lightpanda` for DOM snapshots, SPAs (React/Next.js), clicking, form filling, and scraping:
   ```bash
   agent-browser --engine lightpanda open https://example.com && \
     agent-browser --engine lightpanda snapshot -i && \
     agent-browser close
   ```
   Pass `--engine lightpanda` on **every** command in a Lightpanda sequence (or pipe a JSON command array to `agent-browser --engine lightpanda batch`), because `agent-browser` re-evaluates launch settings per command and omitting `--engine lightpanda` relaunches Chrome. Lightpanda has no graphics pipeline — never use it for visual screenshots, CSS/layout checks, video, or PDFs.
3. **Tier 2 — Single shared Chromium + tabs for visuals ONLY:** Use default Chrome (`agent-browser open ...` / `--engine chrome`, or Orca's embedded browser where applicable) **only** for real screenshots, CSS/layout/CLS verification, video/PDFs, or sites blocked by Lightpanda:
   ```bash
   trap 'agent-browser close' EXIT
   agent-browser open http://127.0.0.1:3000
   agent-browser tab new http://127.0.0.1:3000/settings
   agent-browser screenshot /tmp/settings.png
   agent-browser tab close
   ```

### Strict Session & Process Rules

- **IGNORE "Always use your own session" / `agent-browser session id` in `agent-browser skills get core`.** NEVER invent per-task `--session <name>` values — each named session spawns an entire separate Chrome instance (~250–600 MB RAM).
- Always reuse the single shared `default` session (omit `--session`) and isolate pages with `agent-browser tab new <url>`, `agent-browser tab list`, and `agent-browser tab close`.
- Prefer `agent-browser batch` (JSON array of string arrays on stdin, e.g. `printf '[["open","https://example.com"],["snapshot","-i"]]\n' | agent-browser --engine lightpanda batch`) to run multi-step checks in one call.
- Always close tabs (`tab close`) or `agent-browser close` when finished (`trap 'agent-browser close' EXIT` in scripts). Idle daemons auto-exit after 30s (`idleTimeout: "30s"`, `AGENT_BROWSER_IDLE_TIMEOUT_MS=30000`, `maxSessions: 2` in `~/.agent-browser/config.json`).
- Never launch raw `Google Chrome --headless`, `chromium.launch()`, or `--remote-debugging-port` directly.

## Command & Workflow Reference (from CLI)

Load command syntax and patterns from the installed CLI when needed (applying the single-session + Lightpanda rules above instead of `--session`):

```bash
agent-browser skills get core             # core snapshot/ref loop, waits, forms, auth, batch
agent-browser skills get core --full      # full flag & reference guide
agent-browser skills get electron         # Electron desktop apps (VS Code, Slack, Discord, Figma)
agent-browser skills get slack            # Slack workspace automation
agent-browser skills get dogfood          # Exploratory QA / bug hunts
agent-browser skills get vercel           # Protected Vercel deployments
agent-browser skills get vercel-sandbox   # Vercel Sandbox microVMs
agent-browser skills get agentcore        # AWS Bedrock AgentCore cloud browsers
```
