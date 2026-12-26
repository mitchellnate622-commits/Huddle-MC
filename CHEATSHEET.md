# llm-mesh Copy-Paste Cheat Sheet

Keep this file handy whenever you forget what to say—just copy, paste, and swap `<Your Project>` with your project name (like `"Roblox RPG"` or `"Drift Anchor"`).

> **Golden Rule:** Pick **one exact project name** (e.g., `"Drift Anchor"` or `"Roblox Studio"`) and reuse it across all three apps and across PCs. Folder paths (`cwd`) differ between computers, so matching by `project` always finds your handoffs!

---

## 1. Start (or Continue) a Persistent 3-LLM Workflow

All three tools now **stay in ONE conversation per workspace/thread by default** (no more spawning a brand-new chat on every message!).

Paste this into **Claude Code** (or **Antigravity** / **Codex**):

> Use `llm-mesh` with `thread: "<Your Project>"` and our `cwd` (and `project: "<Your Project>"` for Antigravity) so everyone stays in ONE persistent conversation.
>
> First save a shared handoff note (`save_handoff`) with what we've built so far, key decisions, and next steps. Then consult both peers in read-only mode to review our architecture and divide up the next milestones.

**Pull a background `llm-mesh` thread into Claude Desktop or Codex Desktop GUI:**
> Run `list_threads` via `llm-mesh`, read the `"<thread-name>"` session (`read_session`), and continue from there.

*(Or resume the exact CLI session in terminal: `claude --resume <id>`, `codex resume <id>`, or `agy --conversation <id>`.)*

**Attach to an already-started Antigravity, Claude, or Codex conversation:**
> List my recent sessions (`list_recent_sessions`), grab the `session_id` for my `<Your Project>` chat, and pass that `session_id` with `thread: "<Your Project>"` to `ask_antigravity` / `ask_claude` / `ask_codex` so future messages stay inside that exact conversation.

**Start fresh on a thread anytime:**
> Call `ask_codex` (or `ask_claude` / `ask_antigravity` / `ask_panel`) with `thread: "<Your Project>"` and `reset_thread: true`.

*(Bonus in Claude Code: run `/codex:transfer` anytime to spin up a persistent, resumable Codex chat directly from your current Claude Code thread.)*

---

## 2. Hit a Usage Limit? Switch Apps Instantly (Zero Quota)

If **Antigravity** hits its limit, open **Claude Code** or **Codex** and paste:

> I hit my Antigravity usage limit. Use `llm-mesh` (`list_recent_sessions` -> `read_session`) to read my latest Antigravity session, and also check `load_handoff` for `"<Your Project>"`. Summarize where we stopped and continue from there.

If **Claude Code** hits its limit, open **Antigravity** or **Codex** and paste:

> I hit my Claude Code usage limit. Use `llm-mesh` (`list_recent_sessions` -> `read_session`) to read my latest Claude Code session (and `load_handoff` for `"<Your Project>"`), then continue from where Claude left off.

If **Codex** hits its limit, open **Antigravity** or **Claude Code** and paste:

> I hit my Codex usage limit. Use `llm-mesh` (`list_recent_sessions` -> `read_session`) to read my latest Codex session (and `load_handoff` for `"<Your Project>"`), then continue from where Codex left off.

---

## 3. Save a Checkpoint Before Switching Apps or PCs

Works in **any** of the 3 apps—even for projects without a local folder like **Roblox Studio**:

> Save an `llm-mesh` handoff note (`save_handoff`) with `project: "<Your Project>"`, a summary of what's done, key decisions, relevant files/scripts, and our exact next steps.

Then on your other app or second PC:

> Load the latest `llm-mesh` handoff note (`load_handoff`) for `"<Your Project>"` and continue from the next step.

---

## 4. Get a Parallel Second Opinion or Bug Hunt

In **Antigravity** or **Codex** (uses `ask_panel` to ask both peers in parallel, read-only):

> Use `ask_panel` (with `cwd` and `effort: "medium"`) to have both peers review this code/design for bugs, edge cases, and simpler alternatives.

Or targeted bug hunting with your synced `/systematic-debugging` skill:

> Use `/systematic-debugging` and consult both peers via `llm-mesh` (read-only) to find the root cause of this bug before we write a fix.

---

## 5. Check Remaining Usage Limits (Zero LLM Tokens)

Works in **any** of the 3 apps:

> Run `check_usage` via `llm-mesh` and tell me how much quota I have left on Antigravity and Codex.

*(For Claude Code's own exact subscription %, type `/usage` directly inside Claude Code.)*

---

## 6. Using From Your Phone or Another PC via Remote Control

If your main desktop is awake (for example with Roblox Studio or Unity open), you can steer it from your phone or a light laptop—and **all `llm-mesh` tools + your 190 `claude-pack` skills will still work** because commands execute on your main PC:

* **Antigravity:** run `agy remote-control` (or enable Remote Control in the Antigravity app)
* **Claude Code:** use Claude Remote Control in the app/CLI
* **Codex:** run `codex remote-control`

---

## 7. Quick Troubleshooting

* **New tool not showing up?** Close and reopen the app (right-click the Windows system tray icon near the clock -> **Quit** for Codex/Claude before reopening).
* **Added new plugins in Claude Code?** Run `node sync-claude-plugins.mjs` in `llm-mesh-mcp` to mirror them into Antigravity & Codex.
* **Verify everything works?** Run `node test.mjs` (all 12 suites should pass).
* **Check logins:** `agy usage`, `claude`, `codex login status`.
