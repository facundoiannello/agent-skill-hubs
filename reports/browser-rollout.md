# Fleet Lightweight Browser Automation Rollout, 2026-12-18

Rollout of the 3-tier Lightweight Browser Automation Policy (`agent-browser` 0.45.1 + `lightpanda` 1.0.10 + 30s idle auto-shutdown + single-session tab isolation) across all 4 Orca hosts and all 22 Orca bots.

## 1. 4-Host Scorecard

| Host | BEFORE stale `.pid` / `.sock` -> AFTER | `agent-browser` (before -> after) | `lightpanda` + Smoke Test | Tier 2 Chrome + 30s Idle Shutdown | `sync.sh` Tier 1 Live | Global Rules & Orca Profiles Synced (`setup-browser.sh --check`) | Bots Covered |
|---|---|---|---|---|---|---|---|
| `mac-dev` (macOS arm64) | `199 / 199` (3 recycled OS PIDs, 0 live) -> `0 / 0` | `0.21.0` -> `0.45.1` (`~/.local/bin` + `/opt/homebrew/bin` symlink) | `1.0.10` — **PASS** (`JS_SMOKE_42` + click + snapshot, ~43 MB total RSS) | **PASS** — single `default` Chrome session (`tab new`/`tab close` + `batch`) + verified 30s auto-exit | **22/22** | `~/.claude/CLAUDE.md` (+ 6 Orca Claude profiles), `~/.codex/AGENTS.md` (+ Orca Codex runtime), `~/.gemini/GEMINI.md` (+ `~/.gemini/config` & Orca Antigravity chat), `~/.zshenv` + LaunchAgent — **OK** | 13 bots (11 Claude, 2 Antigravity; stale `--session`/`120000` bot memory notes updated) |
| `herdr` (Linux x86_64) | `0 / 0` -> `0 / 0` | absent -> `0.45.1` (`~/.local/bin`) | `1.0.10` — **PASS** (`JS_SMOKE_42` + click + snapshot) | 30s idle config & auto-exit **PASS**; Chrome 159 downloaded to `~/.agent-browser/browsers/` (needs root `libnspr4` shared libs if local Tier 2 Chrome is desired) | **22/22** | `~/.claude/CLAUDE.md` (+ 1 Orca Claude profile `CLAUDE.md` created), `~/.codex/AGENTS.md` (+ Orca Codex runtime), `~/.gemini/GEMINI.md`, `~/.bashrc` + `~/.profile` + `environment.d` + `orca-serve` drop-in — **OK** | 7 bots (all Claude) |
| `contabo-orca` (Linux x86_64) | `0 / 0` -> `0 / 0` | absent -> `0.45.1` (`~/bin` -> `~/.agent-browser/local/bin`) | `1.0.10` — **PASS** (`JS_SMOKE_42` + click + snapshot) | 30s idle config & auto-exit **PASS**; Chrome 159 downloaded to `~/.agent-browser/browsers/` (needs root `libatk-1.0-0` shared libs if local Tier 2 Chrome is desired) | **22/22** | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` (+ `~/.config/orca` Codex runtime), `~/.gemini/GEMINI.md`, `~/.bashrc` + `~/.profile` + `environment.d` + `orca-serve` drop-in — **OK** | 1 bot (Claude) |
| `levelpic-contabo` (Linux x86_64) | `0 / 0` -> `0 / 0` | absent -> `0.45.1` (`~/.local/bin`) | `1.0.10` — **PASS** (`JS_SMOKE_42` + click + snapshot) | 30s idle config & auto-exit **PASS**; Chrome 159 downloaded to `~/.agent-browser/browsers/` (needs root `libatk-1.0-0` shared libs if local Tier 2 Chrome is desired) | **22/22** | `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` (+ `~/.config/orca` Codex runtime), `~/.gemini/GEMINI.md`, `~/.bashrc` + `~/.profile` + `environment.d` — **OK** | 1 bot (Claude) |

## 2. Empirical Design Decisions (Why Option B Won)

1. **Root cause of the 199 stale sessions on `mac-dev`:** Upstream `agent-browser` `0.45.x`'s built-in `agent-browser skills get core` opens with `## Always use your own session`, instructing agents to run `agent-browser session id --scope worktree` and pass `--session <name>` on every command — spawning a separate ~250–600 MB Chrome instance per worktree/task.
2. **Option B over Option A (`engine` in `config.json`):** Tested empirically on `mac-dev`. `agent-browser` re-evaluates `effectiveLaunch` on **every** CLI invocation. When `"engine": "lightpanda"` (Option A) is set in `~/.agent-browser/config.json` or `AGENT_BROWSER_ENGINE=lightpanda`, running `agent-browser --engine chrome open <url>` followed by `agent-browser screenshot out.png` (without repeating `--engine chrome`) causes `agent-browser` to log `engine: chrome -> lightpanda (--engine), relaunched browser`, killing Chrome mid-flow and resetting the session onto `about:blank`. Option B keeps `chrome` as the implicit engine when omitted, makes `lightpanda` installed on all 4 hosts, and routes explicitly via global rules + the managed `agent-browser` skill (`--engine lightpanda` on every Tier 1 command or `agent-browser --engine lightpanda batch`).
3. **Exact `~/.agent-browser/config.json` schema verified empirically:**
   - `"idleTimeoutMs"` is **silently ignored** by `agent-browser 0.45.1`, and integer `"idleTimeout": 30000` fails config parsing (`expected a string`).
   - `"idleTimeout": "30s"` (string) + `"maxSessions": 2` + `"session": "default"` loads cleanly and enforces the 30s daemon idle shutdown even in bare `env -i` non-interactive processes where shell env vars are absent:
     ```json
     {
       "idleTimeout": "30s",
       "maxSessions": 2,
       "session": "default"
     }
     ```
4. **Environment & runtime inheritance:**
   - **macOS (`mac-dev`):** `AGENT_BROWSER_IDLE_TIMEOUT_MS=30000` and `AGENT_BROWSER_MAX_SESSIONS=2` in `~/.zshenv`, `launchctl setenv`, and LaunchAgent `RunAtLoad`.
   - **Linux (`herdr`, `contabo-orca`, `levelpic-contabo`):** Prepended to the top of `~/.bashrc` (before Ubuntu's `[ -z "$PS1" ] && return` guard so Orca shell wrappers inherit it), `~/.profile`, `~/.config/environment.d/agent-browser.conf`, `systemctl --user set-environment`, and `~/.config/systemd/user/orca-serve*.service.d/agent-browser.conf`.
   - **Global rules (`templates/browser-policy.md`):** Synced idempotently into `~/.claude/CLAUDE.md` (plus `@~/.claude/CLAUDE.md` in every Orca `claude-profiles/*/home/CLAUDE.md`), `~/.codex/AGENTS.md` (linked into Orca `codex-runtime-home/home/AGENTS.md`), and `~/.gemini/GEMINI.md` (linked into `~/.gemini/config/GEMINI.md` and Orca `antigravity-agy-chat/{GEMINI.md,config/GEMINI.md}`). Managed skill `hubs/agent-browser/SKILL.md` is installed into `~/.agents/skills/agent-browser` and symlinked into `~/.claude/skills/agent-browser` and `~/.gemini/config/skills/agent-browser`.

## 3. Optional Owner Follow-Up (Sudo Shared Libraries for Linux Tier 2 Chrome)

- **Tier 0 (`curl` / `agent-browser read <url>`) and Tier 1 (`agent-browser --engine lightpanda`) work out of the box on all 4 hosts** with zero root packages needed (~43 MB RAM total).
- On the 3 headless Linux servers (`herdr`, `contabo-orca`, `levelpic-contabo`), Chrome for Testing `159.0.8154.112` is already downloaded into `~/.agent-browser/browsers/chrome-159.0.8154.112`, but launching local Tier 2 headless Chrome on those Linux hosts requires standard root apt shared libraries (`libnspr4` on `herdr`; `libatk-1.0-0` + GTK/NSS libs on Contabo). Whenever local Tier 2 screenshots are wanted on those Linux hosts, an admin with sudo can run once:
  ```bash
  sudo $(command -v agent-browser) install --with-deps
  ```
