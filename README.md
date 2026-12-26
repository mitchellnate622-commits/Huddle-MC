# llm-mesh-mcp

A lightweight, **zero-dependency** local MCP bridge that lets **Google Antigravity (`agy`)**, **Anthropic Claude Code (`claude`)**, and **OpenAI Codex (`codex`)** talk to each other using your existing CLI logins—no extra API keys required.

It also includes:
* **Zero-quota session continuity** (`list_recent_sessions`, `read_session`) so if you hit a usage limit in one app, either of the other two can read your local transcript and continue immediately.
* **Shared cross-app / cross-PC handoff notes** (`save_handoff`, `load_handoff`) that work with or without a local workspace folder (great for **Roblox Studio**, **Unity**, **Blender**, etc.).
* **Zero-quota usage checking** (`check_usage`) across Antigravity (live) and Codex (latest local snapshot).
* **One-command Claude plugin pack sync** (`sync-claude-plugins.mjs`) to mirror portable Claude Code skills & subagents into both Antigravity and Codex.
* **One-command new-PC setup** (`setup.mjs`) for Windows, macOS, and Linux.

> **Looking for ready-to-paste prompts?** Open [CHEATSHEET.md](./CHEATSHEET.md) — you don't need to memorize any of the commands or wording!

---

## Setting Up on a New Computer (Windows / macOS / Linux)

> **Rule of thumb:** Keep this repo in a normal local folder (like `~/dev/llm-mesh-mcp` or `C:\dev\llm-mesh-mcp`). Only put your **handoff notes** in OneDrive / Google Drive—do **not** sync the repo or CLI config files through OneDrive.

### 1. Prerequisites
Install and sign into all four tools once on the new PC:
1. **Node.js** (v18+): https://nodejs.org
2. **Google Antigravity CLI (`agy`):** run `agy login`
3. **Claude Code (`claude`):** run `claude` (and `/login` if prompted)
4. **OpenAI Codex (`codex`):** run `codex login`

### 2. Clone & Run One-Command Setup
```powershell
git clone https://github.com/<your-username>/llm-mesh-mcp.git
cd llm-mesh-mcp
```

**Standard local setup:**
```powershell
node setup.mjs
```

**With cross-PC cloud-synced handoff notes (Recommended):**
```powershell
node setup.mjs --handoff-dir "~/OneDrive/llm-mesh-handoffs"
```
*(Replace `OneDrive` with your Google Drive / Dropbox path if you use those instead. Run `node setup.mjs --dry-run` anytime to preview changes without writing.)*

**What `setup.mjs` does automatically:**
* Registers `llm-mesh` in **Antigravity** (`~/.gemini/config/mcp_config.json`)
* Registers `llm-mesh` in **Claude Code** (`~/.claude.json`) — automatically keeps `codex@openai-codex` if installed so there are zero duplicate Codex tools
* Registers `llm_mesh` in **Codex** (`~/.codex/config.toml`) safely without touching your other MCP servers
* Preserves existing `LLM_MESH_HANDOFF_DIR` and custom `*_BIN` overrides on re-runs
* Automatically syncs portable Claude Code plugins if `~/.claude/plugins/synced` exists on that machine (pass `--skip-plugins` to skip)

### 3. Restart / Refresh MCP
Close and reopen **Antigravity**, **Claude Code**, and **Codex** (on Windows, also quit Codex/Claude from the system tray near the clock before reopening).

---

## Tools Available in Each App

| App | Live Delegation Tools | Zero-Quota Local Tools |
| :--- | :--- | :--- |
| **Antigravity** | `ask_claude`, `ask_codex`, `ask_panel` *(both in parallel)* | `list_recent_sessions`, `read_session`, `save_handoff`, `load_handoff`, `check_usage`, `list_threads` |
| **Claude Code** | `ask_antigravity` *(plus your `codex@openai-codex` plugin)* | `list_recent_sessions`, `read_session`, `save_handoff`, `load_handoff`, `check_usage`, `list_threads` |
| **Codex** | `ask_antigravity`, `ask_claude`, `ask_panel` *(both in parallel)* | `list_recent_sessions`, `read_session`, `save_handoff`, `load_handoff`, `check_usage`, `list_threads` |

### Persistent Conversations (One Thread Per Project!)
By default, `ask_antigravity`, `ask_claude`, `ask_codex`, and `ask_panel` **stay in ONE persistent conversation per workspace (`cwd`) and `thread` name** instead of spawning a new chat every message:
* **`thread`** *(default: `"default"`)* — Give your workflow a name like `"my-game"` so every follow-up resumes the exact same Claude, Codex, and Antigravity conversations (and hits prompt cache!).
* **`session_id`** — Attach directly to an already-started conversation ID (from `list_recent_sessions` or a prior reply).
* **`project`** — Attach new Antigravity conversations to a specific Antigravity project name/ID (`--project`).
* **`reset_thread: true`** — Start a fresh conversation on that thread name.
* **`ephemeral: true`** — Run a one-off stateless call without saving or resuming a thread.
* **`list_threads`** — Inspect all active persistent thread mappings in `~/.llm-mesh/threads/`.

**Pulling an `llm-mesh` thread into Claude Desktop or Codex Desktop GUI:**
Because Claude Desktop and Codex Desktop hide headless CLI runs (`claude -p` / `codex exec`) from their GUI sidebars, open **New chat** in either app and paste:
> `Run list_threads via llm-mesh, read the "<thread-name>" session (read_session), and continue from there.`

Or jump straight into the exact CLI session in PowerShell / Terminal:
* **Claude Code:** `claude --resume <session-id>`
* **Codex:** `codex resume <session-id>`
* **Antigravity:** `agy --conversation <conversation-id>`

### Built-In Safety Guardrails
* **Recursion Guard:** Cross-agent calls increment `LLM_MESH_DEPTH` and block nested delegation (`maxDepth = 1`) and nested handoff writes so agents cannot loop infinitely.
* **Read-Only by Default:** `ask_antigravity`, `ask_claude`, `ask_codex`, and `ask_panel` all default to read-only mode (`allow_edits: false`). File edits only happen when `allow_edits: true` (strict boolean) is explicitly passed.
* **Timeout Safety:** Defaults to `140s` (capped at `165s` in Antigravity so responses return cleanly before Antigravity's `180s` MCP call deadline).
* **Windows Process Cleanup:** Uses `taskkill /PID <pid> /T /F` with `SIGKILL` fallback and a 5s hard settlement guard on timeout/cancellation.

---

## Syncing Your Claude Code Plugin Pack

Whenever you add or update plugins in Claude Code, sync all portable skills & subagents into **Antigravity** (`~/.gemini/config/plugins/claude-pack/`) and **Codex** (`~/.codex/skills/claude-pack/`) with one command:

```powershell
node sync-claude-plugins.mjs
```

* Never modifies or deletes your Claude Code files.
* Normalizes YAML frontmatter, maps Claude subagent tool permissions with least-privilege fallbacks, rewrites `${CLAUDE_PLUGIN_ROOT}` and relative `../../docs|resources|scripts` links to copied vendor folders, and prunes stale files safely while Antigravity is running.
* Skips Claude-only runtime plugins and official Marketplace connectors (GitHub, Context7, Figma, Obsidian) so you don't get broken OAuth wrappers.

---

## Everyday Commands

| Task | Command |
| :--- | :--- |
| Run full automated test suite (12 suites) | `node test.mjs` |
| Set up or update configs on this PC | `node setup.mjs` |
| Preview setup without writing files | `node setup.mjs --dry-run` |
| Point handoffs to a synced cloud folder | `node setup.mjs --handoff-dir "~/OneDrive/llm-mesh-handoffs"` |
| Re-sync Claude Code plugins to Antigravity & Codex | `node sync-claude-plugins.mjs` |
| Check Antigravity CLI login / quota | `agy usage` |
| Check Codex CLI login / health | `codex login status` / `codex doctor` |

---

## Files in This Repo

* `server.mjs` — Zero-dependency MCP stdio server wrapping `agy`, `claude`, and `codex` + local zero-quota tools.
* `threads.mjs` — Persistent per-project/per-thread session ID mapping & cross-process lockfile manager.
* `sessions.mjs` — Local `.jsonl` session reader (Antigravity, Claude Code, Codex), handoff store, and cached usage reader.
* `setup.mjs` — Portable 1-command installer for Windows, macOS, and Linux.
* `sync-claude-plugins.mjs` — Repeatable bulk sync from Claude Code's `synced/` plugins into Antigravity and Codex.
* `test.mjs` — 12-suite automated protocol, security, portability, and real-session test harness.
* `CHEATSHEET.md` — Copy-paste prompts for everyday 3-LLM workflows, usage-limit handoffs, and Remote Control.
