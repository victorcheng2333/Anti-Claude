# Anti-Claude

[简体中文](README.md) | **English**

Bring a Claude.app-inspired **AI execution rhythm, step-stream presentation, and desktop UI** to Google Antigravity Desktop.

More than a theme—beyond refining Antigravity's visual polish and everyday controls, Anti-Claude reshapes both the agent's narration habits and frontend rendering, turning silent tool batches and post-turn black-box collapses into an interleaved **"narrate as you work + unfolded live step stream"** flow. Everything runs via local CDP injection and user-directory configuration—`/Applications/Antigravity.app` is never modified and its code signature stays intact.

![Anti-Claude Preview](assets/preview.png)

## Installation

Requires macOS and Node.js `>= 22`.

```bash
git clone https://github.com/victorcheng2333/Anti-Claude.git ~/Developer/Anti-Claude
node ~/Developer/Anti-Claude/install.mjs install
```

Or simply ask Antigravity or Claude Code: `Install https://github.com/victorcheng2333/Anti-Claude for me`. Changes hot-reload into the running window immediately—no restart required.

Common commands:

```bash
node ~/Developer/Anti-Claude/install.mjs install --cli-only    # Antigravity CLI (agy) only — macOS / Linux / Windows
node ~/Developer/Anti-Claude/install.mjs sync-upgrade --force  # Pull updates and hot-reload
node ~/Developer/Anti-Claude/install.mjs doctor                # Inspect health of all layers (Desktop & CLI)
node ~/Developer/Anti-Claude/install.mjs compat                # After an Antigravity update: which features broke (app must be running)
node ~/Developer/Anti-Claude/install.mjs uninstall             # Uninstall and restore original config
```

If a feature stops working after an Antigravity update, open Settings → UI Enhancements and scroll to **Compatibility**: it lists which host dependencies are broken, which features they affect, and why. **Copy diagnostics** gives a report you can paste to the maintainer. The auto-updater runs the same check when it detects a new Antigravity version and records the result in the sync log.

### macOS Hide-on-Close Helper (Zero Cold-Start Reopen) Setup

On Antigravity `v2.36+`, clicking the red close button or pressing `⌘W` destroys the `BaseWindow` and renderer process, causing a cold UI reload on reopen. Anti-Claude ships a lightweight, Dock-less universal native helper `AntiClaudeCloseHelper` (prebuilt `arm64 + x86_64` binary in `core/bin/AntiClaudeCloseHelper` plus full auditable source in `core/mac-close-helper.swift`—no Xcode Command Line Tools required on other Macs).

One-time setup per Mac:

1. After installing or syncing, open **Settings → UI Enhancements** in Antigravity. At the top under **Window & System**, **Hide to Background on Close** is enabled by default.
2. Click **Grant Access** right below it—macOS will register the helper and open Privacy & Security settings. Turn on the switch for **AntiClaudeCloseHelper**.
   - If it does not appear automatically in the list, click **Reveal App** next to the button and drag `AntiClaudeCloseHelper.app` into the macOS Accessibility / Device Control list.
3. It activates automatically within **2 seconds (no restart needed)** and the button updates to **Active**. Closing the last main window (red button or `⌘W`) now hides the app natively for instant reopen from the Dock or Menu Bar, while extra windows (including minimized, full-screen, or other-Space windows), non-standard dialogs, and `⌘Q` continue to behave normally. If macOS fails to hide the app, the close falls back to the native behavior instead of being swallowed.
4. **After a plugin update**: when an update ships a new helper binary, macOS voids the old grant (the toggle in System Settings still looks on but no longer works). The daemon clears that stale entry and re-prompts automatically; Settings shows **Grant Again**—just enable it once more.
5. **Multiple Macs**: Run `node ~/Developer/Anti-Claude/install.mjs sync-upgrade --force` on each Mac and complete the one-time permission toggle locally (macOS privacy grants are per-machine and do not sync via git).

## What Changes

### 1. AI Execution Rhythm & Step Presentation

By default, Antigravity hides reasoning inside collapsed `thinking` blocks, runs dozens of tool calls silently, and folds the entire turn under a single `Worked for Xm` wrapper when finished (or discards tool rows completely in Knowledge Work mode). Anti-Claude changes this in two ways:

- **Intent-checkpoint narration & progressive native checklist**: Strips empty filler and play-by-play filename echoing; consecutive same-thread queries or batched edits run back-to-back (auto-grouping into a single expandable tool row on Desktop), while concise 1–2 sentence updates appear only at real inflection points—opening approach, thread conclusions or phase shifts (with a soft 3–4 round check-in cap during deep investigations), pre-edit rationale, and course corrections—pausing for confirmation before multi-option or high-risk changes. Open-ended investigations stay lightweight with `update_focus`, escalating to Antigravity's native `update_steps` checklist only for clear 3+ phase implementations. Progress updates, command summaries, and step labels match the conversation language (defaulting to Simplified Chinese).
- **Smart turn-step folding & live elapsed timers**: Automatically unlocks the client's full step-detail engine—steps stay live while working, **completed turns with a final answer auto-collapse under `Worked for Xm`** to keep long threads clean, while **partial turns interrupted mid-work by a steer message, stop, or error (with no final reply yet) automatically stay expanded** with the manual collapse button intact so context never cuts off abruptly (or opt into **Auto-Expand Turn Steps** in Settings to keep every turn unfolded). Actively running tool rows show orbiting blue dots with a live elapsed timer, while expanded thinking blocks step back into muted grey prose.

### 2. Desktop UI & Everyday Controls

- **Claude palette & unified typography**: Pure-white light mode and warm charcoal dark mode, removing nested composer chrome and redundant badges. Uses Apple native system typography (`SF Pro` + optical-matched `PingFang SC` with independent **UI Font Size `12–16px`** [default `13px`], **Chat Font Size `13–18px`** [default `14px`], and live `94.5% / 95% / 100%` CJK scale calibration) with orphan-character prevention, CJK/Latin spacing, and isolated native-caret handling for dictation/IME inputs.
- **Layered model picker**: Condenses the flat model list into 8 primary models (`1–8` shortcuts: `Gemini 4 Neon`, `Gemini 4 Carbon`, `Gemini 4 Hydrogen`, `Gemini Helium`, `Orchestrator · Gemini 4 Neon`, `Orchestrator · Claude Opus 5.5`, `Claude Opus 5.5`, `Claude Sonnet 5.5`) with dedicated `Thinking effort` (`Low / Medium / High / Extra`) and `More models` flyouts (grouping all other models under `Other models` and the remaining orchestrators under `Orchestrators`). Inside `More models → Orchestrators`, supports `v2.34+` Orchestrator planners (`Gemini 4 Carbon` and `Gemini 4 Argon`) with Level-3 cascading planner thinking-effort menus plus a dedicated `Executor model` row strictly filtered to Antigravity's official `orchestrator-model-roles` whitelist. A `Native menu` row (or `⌥ Option`+click on the model button) always opens Antigravity's own model menu, so official options this menu does not render — the Agent selector, Best-of-N, anything a new release adds — are never hidden. The footer keeps `tok/s · TTFT` with a hover breakdown of cache hit rate and turn timings.
- **Enhanced right `Overview` dashboard**: Upgrades the right-hand Overview panel into a unified dashboard combining a compact 4-tile shortcut grid, promoted native Artifacts, Workspace environment & live Git status, cached/uncached Context breakdown + hit rate + one-click `Compact`, Google Blue 20-segment dual-window quota bars with elapsed-time cursors (reactive to active model family), live Subagents (`Side chats`), and a collapsible Connectors/Skills/Rules inventory.
- **Long code folding & sticky code headers**: Code blocks over 40 lines collapse to a faded preview with a one-click "Show all N lines" bar (your expand/collapse choice survives virtualized scrolling), and every code block header—language label and copy button—stays pinned while you scroll.
- **Optional Claude-style Projects workspace & Customizations manager**: Opt into a dedicated `Projects` nav entry in **Settings → UI Enhancements** (off by default to keep the top sidebar minimal) for a 3-level Claude Desktop flow—project card grid, project detail workbench (project-scoped composer with full `@` mention menu, clipboard image paste/drop & `⌘+Click` URLs, multi-folder picker, project chat history, WYSIWYG two-way root `AGENTS.md` instructions editor with one-click Finder reveal, reference files, and scheduled tasks), and one-click chat navigation—plus category tabs, framed skill cards, and native-missing `+ Add Skill` / `+ New Subagent` creation & local import wizards on `Skills & Customizations`.
- **Clean per-project tree + Quick `Recents` Popover (`⌘J`), full drag-to-cite & in-bubble undo/edit**: Keeps the native `Pinned + Projects` sidebar tree uncluttered by default (no duplicate lists or layout jumping), adding a minimal clock icon beside the `Projects` title that opens a lightweight `Recents` popover with live chat/project search, `↑/↓/Enter` keyboard navigation, and `⌘J` / `Ctrl+J` quick open (auto-centering when the header is scrolled out or the sidebar is collapsed); you can still opt into **Top Sidebar Recents** or **Unified Sidebar Recents** anytime in **Settings → UI Enhancements** if you prefer a persistent inline list. Both coexistence and unified `Recents` support inline rename and a full native-aligned right-click context menu (`⋯` button in unified mode): direct jump to the owning project, `Rename`, `Pin`, `Mark Unread`, `Convert to Chinese title` (on English titles), `Copy` submenu (`Conversation Name` / `Conversation ID` / `Project Name`), `Split` submenu (`Split Right` / `Split Down` / `Replace with New`), `Archive`, and two-step `Delete`; also replaces Antigravity's static-looking `>_` background-task sidebar icon with unified Google-Blue orbiting dots and streamlines sidebar row hover actions by hiding the `Stop execution`, `Archive conversation`, and `Pin` hover buttons to leave a single Claude-style `⋮` More menu (keeping `Pin`, `Archive`, and `Stop` intact inside `⋮`, right-click menus, and the composer). **Goes beyond native `v2.34+` (where only right-hand auxiliary pane tabs can be dragged to cite while left-sidebar rows only trigger split-pane): Anti-Claude unlocks direct drag-to-cite across all left-sidebar `Recents`, `Pinned` conversations (with a cursor-following ghost pill outside the sidebar, native drop fade-in highlight across the conversation pane, and `Option`/`Alt`-drag split-pane fallback), and Project chats/reference files into both native and Project composers.** Clicking Undo expands an inline editor directly inside the original user bubble with file-revert preview and original attachment preservation.
- **English by default, live UI & font controls, Chinese title auto-fix, and clean Settings sidebar**: Keeps the native English UI by default; open **Settings → UI Enhancements** to toggle every module individually in 0ms—including **Chinese UI Localization**, independent **UI Font Size (`12–16px`, default `13px`)** and **Chat Font Size (`13–18px`, default `14px`)**, **CJK Optical Font Scale (`94.5% / 95% / 100%`)**, and **Auto-Fix Chinese Chat Titles** (which automatically rewrites English titles generated for Chinese prompts into concise Simplified Chinese via isolated local `agy -p` calls, with one-click batch fix in Settings and per-row `Convert to Chinese title` action; background `agy` calls automatically reuse Antigravity's own proxy (`--proxy-server` or proxy env vars), then fall back to the system proxy and Clash config ports, or set `agyProxy` in `config.json` explicitly)—while tucking verbose `Projects` & `Not in Project` token-scope lists under a collapsible 3-level `Stats` menu. A macOS LaunchAgent automatically re-attaches after Antigravity updates (including `v2.33+` CDP port changes).
- **macOS native hide-on-close (instant reopen, no cold start)**: Uses the standalone prebuilt universal `AntiClaudeCloseHelper` (without touching `/Applications/Antigravity.app` or its signature) to hide the app natively when closing the last main window via the red close button or `⌘W`, preserving active chats, drafts, and scroll position for instant reopen from the Dock or Menu Bar while leaving extra windows and `⌘Q` quit untouched. Managed directly at the top of **Settings → UI Enhancements**.

### 3. Antigravity CLI (`agy`) Support

- **Auto-detected or standalone CLI mode**: Running `install` automatically configures Antigravity CLI (`agy`) when detected alongside Desktop (disable with `--no-cli`), or run `install --cli-only` on macOS, Linux, or Windows to install CLI support without requiring Antigravity Desktop or CDP.
- **Zero-dependency Claude-style status line**: Deploys `~/.gemini/antigravity-cli/anti-claude-statusline.mjs` and wires `statusLine` in `~/.gemini/antigravity-cli/settings.json` to display active model, color-coded context progress bar, Git branch/dirty marker, workspace name, and live agent state with automatic narrow-terminal adaptation (skip with `--no-cli-statusline`).
- **Shared execution rules & clean rollback**: Shares `~/.gemini/AGENTS.md` (with graceful terminal fallback when `ask_question` is unavailable), respects user edits to `settings.json` / statusline scripts on `sync-upgrade`, and restores prior `statusLine` settings cleanly on `uninstall`.

## Local Footprint

The installer never touches `/Applications/Antigravity.app`. It only manages the following user-level files (tracked in `~/.gemini/antigravity/anti-claude/install-state.json` and cleanly restored on `uninstall`):

- `~/.gemini/AGENTS.md`: Adds the intent-checkpoint narration, progressive native `update_focus` / `update_steps`, and `ask_question` collaboration rule block (skip with `--no-agents-rule`).
- `antigravity_state.pbtxt` & `~/.gemini/config/config.json`: Enables detailed step visibility (skip with `--no-step-unlock`).
- `~/.gemini/antigravity/anti-claude/user/`: Deploys standalone CSS, JS, and config powered by Anti-Claude's built-in zero-dependency `core/` CDP runtime (preserves local customizations via 3-way JSON merge; legacy `theme-patch` installs are migrated and retired automatically).
- `~/.gemini/antigravity/anti-claude/bin/AntiClaudeCloseHelper.app`: On macOS, a Dock-less native helper wrapped from the repo's prebuilt universal binary to turn closing the last main window (red button / `⌘W`) into a native hide; automatically stopped and cleaned up when toggled off or on `uninstall`.
- `~/.gemini/antigravity-cli/anti-claude-statusline.mjs` & `~/.gemini/antigravity-cli/settings.json`: Deploys the zero-dependency CLI status bar and enables `statusLine` when `agy` is detected or `--cli` / `--cli-only` is passed (skip with `--no-cli` or `--no-cli-statusline`).
- `~/Library/LaunchAgents/com.antigravity.anti-claude.{daemon,autosync}.plist`: Runs the standalone CDP injection & metrics daemon and watches client upgrades periodically (`--no-auto-update` skips periodic git sync).

## Credits & License

Forked from [@hongqi7/Anti-Claude](https://github.com/hongqi7/Anti-Claude). Self-contained zero-dependency CDP runtime and telemetry engine, with early architecture & color inspiration from [@Anarcadia/chuanban-antigravity-theme-patch](https://github.com/Anarcadia/chuanban-antigravity-theme-patch) and [@AlexByoung/Claudized-Antigravity](https://github.com/AlexByoung/Claudized-Antigravity). MIT License.
