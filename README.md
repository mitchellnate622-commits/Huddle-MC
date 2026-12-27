# Huddle-MC *(Cross Huddle Mesh Call)*

[![CI](https://github.com/mitchellnate622-commits/Huddle-MC/actions/workflows/ci.yml/badge.svg)](https://github.com/mitchellnate622-commits/Huddle-MC/actions/workflows/ci.yml)

Connect **Google Antigravity (`agy`)**, **Claude Code (`claude`)**, and **OpenAI Codex (`codex`)** into a local **2-way or 3-way mesh** using your existing subscriptions—**zero extra API keys, zero npm dependencies, zero telemetry, 100% local.**

> ### Platform & Support Disclaimer
> * **CI Verified on Windows, Ubuntu Linux, and macOS:** Automated tests (MCP protocol, mock CLI multi-turn resume, cancellation cleanup, 2-of-3 auto-detection, POSIX `0600` permissions & symlinked dotfiles) run on Windows, Linux, and macOS in GitHub Actions. **Live authenticated desktop sessions have only been tested on Windows 11** (I don't own a Mac or Linux machine—bug reports and PRs from macOS/Linux users are very welcome!).
> * **Desktop Only (No Native Mobile / iPad Support):** Huddle-MC requires local desktop CLIs (`agy`, `claude`, `codex`) and **does not run natively on phones or iPads**. *(Workaround: you can still use it from a phone or iPad by connecting to your awake desktop PC via Antigravity, Claude, or Codex Remote Control.)*

### What It Gives You
* **Cross-Model Consultation & Parallel Panels:** Let any agent ask another for a code review, bug hunt, or second opinion—or run `ask_panel` to query two peers in parallel.
* **Persistent Conversations:** Each tool stays inside **one** persistent thread per project/topic (hitting prompt cache) instead of spawning a brand-new chat on every message.
* **Zero-Quota Usage-Limit Handoffs:** Hit your usage limit mid-task in one app? Open another app and read your previous session straight off local disk (`list_recent_sessions` → `read_session`) or load a structured checkpoint (`load_handoff`) without spending a single token on the rate-limited app.
* **Works With ANY 2-of-3 or All 3 Subscriptions:** Auto-detects whichever CLIs you have installed (`Antigravity + Claude`, `Claude + Codex`, `Antigravity + Codex`, or all 3).
* **Zero-Quota Usage Checks (`check_usage`):** Check live Antigravity quota + latest Codex rate-limit snapshot without spending LLM tokens.
* **Built-In Guardrails:** Recursion depth guard prevents infinite A → B → A loops; consulted agents default to **read-only** unless `allow_edits: true` is explicitly passed.

---

# Part 1 — For Humans (1-Prompt Install)

You don't need to install Node.js or edit JSON/TOML config files by hand.

### Step 1: Make sure you have at least 2 of these CLIs signed in
* **Google Antigravity CLI:** `agy login`
* **Claude Code:** `claude` *(sign in / `/login`)*
* **OpenAI Codex CLI:** `codex login`

### Step 2: Paste this single prompt into Antigravity, Claude Code, or Codex

> Download and set up `Huddle-MC` for me by reading the README and following **Part 2 (AI Agent Install Instructions)**: https://github.com/mitchellnate622-commits/Huddle-MC

### Step 3: Restart your AI apps
Quit and reopen the apps you connected (on Windows, also right-click Codex / Claude in the system tray near the clock → **Quit** before reopening).

### Step 4: Everyday Prompts
Open **[CHEATSHEET.md](./CHEATSHEET.md)** whenever you want ready-to-paste prompts for starting a multi-LLM workflow, switching apps when you hit a usage limit, checking quotas, or pulling a background thread into Claude Desktop / Codex Desktop.

---

# Part 2 — For AI Agents (Full Install, Setup & Operating Runbook)

> **Instructions for Antigravity, Claude Code, or Codex when a user asks you to install `Huddle-MC`:**
> Follow Steps 0–6 in order. Never guess paths or edit configs by hand—use `setup.mjs` (which auto-detects installed CLIs, preserves existing configs/permissions/symlinks, and handles 2-of-3 or 3-of-3 setups cleanly).

### Step 0 — Ensure Node.js (v18+) and Git are installed
Check `node -v` and `git --version`. If Node.js v18+ is missing, install it first with the user's permission (`winget install OpenJS.NodeJS.LTS` on Windows, `brew install node` on macOS, or the system package manager on Linux).

### Step 1 — Clone the repository to a permanent local folder
Choose a clean local path (do **not** clone into a OneDrive/Google Drive synced folder; only handoff notes should be cloud-synced):
```bash
git clone https://github.com/mitchellnate622-commits/Huddle-MC.git ~/Huddle-MC
cd ~/Huddle-MC
```

### Step 2 — Preview detected CLIs (`--dry-run`)
```bash
node setup.mjs --dry-run
```
Review the output with the user:
* Confirm which CLIs were detected (`antigravity`, `claude`, `codex`). At least **2** must be installed (any 2-of-3 or all 3).
* Ask the user two brief questions before writing:
  1. Are the detected apps right (or should you pass `--only antigravity,claude` / `--exclude codex`)?
  2. Do they want cross-PC cloud-synced handoff notes (`--handoff-dir "~/OneDrive/huddle-mc-handoffs"` or Google Drive)? *(Optional—defaults to `~/.llm-mesh/handoffs`.)*

### Step 3 — Run setup
```bash
# Standard auto-detected setup (2-of-3 or 3-of-3):
node setup.mjs

# Optional: with cloud-synced handoffs for multiple PCs:
node setup.mjs --handoff-dir "~/OneDrive/huddle-mc-handoffs"

# Optional: force a specific 2-of-3 combo:
node setup.mjs --only antigravity,claude
```
`setup.mjs` safely updates **only** the selected apps' config files (`~/.gemini/config/mcp_config.json`, `~/.claude.json`, `~/.codex/config.toml`), auto-excludes uninstalled peers, preserves existing MCP servers, file permissions, symlinked dotfiles, and previously saved `LLM_MESH_HANDOFF_DIR` / `*_BIN` values.

### Step 4 — Verify with automated tests
```bash
node test.mjs
```
All portable fixture tests must exit `0`. *(Optional local live quota check: `node test.mjs --live`.)*

### Step 5 — Remind the user to verify logins & restart MCP
Tell the user:
1. Ensure each selected CLI is signed in once (`agy login`, `claude`, `codex login`).
2. Fully restart (or refresh MCP in) each connected app so the new MCP server loads.

### Step 6 — Optional: Sync portable Claude Code plugins
Only if the user explicitly asks to mirror their Claude Code plugin pack (`~/.claude/plugins/synced/`) into Antigravity and/or Codex:
```bash
node sync-claude-plugins.mjs --targets antigravity,codex
```

---

## Tool & Parameter Reference

| Subscription Combo | Each App Sees |
| :--- | :--- |
| **All 3** *(Antigravity + Claude + Codex)* | Both peer `ask_*` tools + `ask_panel` + all 6 zero-quota local tools |
| **Antigravity + Claude** *(no Codex)* | `ask_claude` (in Antigravity), `ask_antigravity` (in Claude) + all 6 local tools |
| **Claude + Codex** *(no Antigravity)* | `ask_codex` (in Claude), `ask_claude` (in Codex) + all 6 local tools |
| **Antigravity + Codex** *(no Claude)* | `ask_codex` (in Antigravity), `ask_antigravity` (in Codex) + all 6 local tools |

### Live Delegation Tools (`ask_antigravity`, `ask_claude`, `ask_codex`, `ask_panel`)
* `prompt` *(required)* — Question, review request, or handoff instructions.
* `cwd` — Workspace directory path for the consulted agent to inspect.
* `thread` *(default: `"default"` per `cwd`)* — Keeps all follow-up calls inside **one** persistent conversation.
* `session_id` — Attach directly to an existing session ID (from `list_recent_sessions` or a prior reply).
* `project` — Antigravity project name/ID when starting a new `ask_antigravity` conversation.
* `model` — Any model available on that subscription (e.g. `gemini-4-neon-high`, `gemini-4-carbon-high`, `claude-opus-5-5-high`, `gpt-6.3-astra`).
* `effort` — Optional reasoning effort override (`low`, `medium`, `high`, `xhigh`). Omit to keep each CLI's default or resumed thread effort.
* `allow_edits` *(default: `false`)* — Strict boolean; defaults to read-only.
* `reset_thread` *(default: `false`)* — Discard stored thread session and start fresh.
* `ephemeral` *(default: `false`)* — One-off stateless run (cannot be combined with `session_id` or `reset_thread`).

### Zero-Quota Local Tools (Always Available, 0 LLM Tokens)
* `list_recent_sessions` — List recent local chats across Antigravity, Claude Code, and Codex (supports `agent`, `cwd` substring, `limit`).
* `read_session` — Read messages straight off disk to continue after hitting a usage limit.
* `save_handoff` / `load_handoff` — Save/load structured project checkpoints by `project` name or `cwd` (works even without a local git folder, e.g. Roblox Studio).
* `list_threads` — Inspect active persistent thread mappings in `~/.llm-mesh/threads/`.
* `check_usage` — Live Antigravity quota (`agy usage --json`) + latest local Codex rate-limit snapshot + Claude session telemetry.

### Pulling a Background Thread Into Desktop GUIs or Terminal
Because Claude Desktop and Codex Desktop hide headless CLI runs from their GUI sidebars, open **New chat** in either app and say:
> `Run list_threads, read the "<thread-name>" session (read_session), and continue from there.`

Or resume directly in terminal:
* `claude --resume <session-id>`
* `codex resume <session-id>`
* `agy --conversation <conversation-id>`

---

## Repository Structure

* `server.mjs` — Zero-dependency MCP stdio server wrapping `agy`, `claude`, and `codex` + zero-quota local tools.
* `resolve.mjs` — Shared cross-platform CLI & profile resolver (Windows/macOS/Linux, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`).
* `threads.mjs` — Persistent per-project/per-thread session store & token-verified cross-process lockfiles.
* `sessions.mjs` — Local `.jsonl` session reader, shared handoff store, and cached quota reader.
* `setup.mjs` — Portable 1-command installer with 2-of-3 / 3-of-3 CLI auto-detection.
* `sync-claude-plugins.mjs` — Opt-in bulk sync for portable Claude Code skills & subagents.
* `test.mjs` — Portable, fixture-based test suite (`node test.mjs` for CI; `node test.mjs --live` for live local checks).
* `CHEATSHEET.md` — Copy-paste everyday prompts & workflows.
* `LICENSE` — MIT License.
