# Pi Web - Development Notes

## Quick Start

```bash
npm run dev   # port 30141
```

Typecheck: `node_modules/.bin/tsc --noEmit`  
Lint: `npm run lint`  
Dependency security pins and the Pi SDK shrinkwrap exception: `docs/dependency-security.md`. Preserve the reviewed root lock and run the dependency-security tests after reinstalling or regenerating it.
**Never run `npm run build` or `npm run pack:tanstack` during dev** — the TanStack/Nitro production build writes to an external `PI_WEB_TANSTACK_OUTPUT_DIR` and can interfere with `npm run dev`. The repository never contains `.output`.

---

## Architecture

```
Browser                TanStack Start / Nitro Server     AgentSession (in-process)
  │                        │                               │
  ├─ GET /api/sessions ────▶ reads ~/.pi/agent/sessions/   │
  ├─ GET /api/sessions/[id] reads .jsonl file directly     │
  ├─ GET /api/agent/running ───────▶ running id snapshot   │
  │                        │                               │
  ├─ send message ─────────▶ POST /api/agent/[id]          │
  │                        │   startRpcSession() ─────────▶│ createAgentSession()
  │                        │   session.send(cmd) ─────────▶│ session.prompt()
  │                        │                               │
  ├─ SSE connect ──────────▶ GET /api/agent/[id]/events    │
  │                        │   session.onEvent() ◀─────────│ session.subscribe()
  │◀── data: {...} ─────────│                               │
```

**Session browsing** (read-only): reads `.jsonl` files through SDK `SessionManager` helpers and `lib/session-reader.ts` — no AgentSession created.  
**Transcript pagination**: `history=transcript` starts with 80 raw entries; `sliceSessionContext()` backfills to the shared `isConversationSegmentAnchor()` boundary, capped at 80 extra entries / 256 KiB. Both session routes return `headAnchored` for transcript pages. When the cap leaves a mid-turn head, `buildChatRenderPlan()` folds the loaded suffix as a partial process and labels its counts as partial; `useAgentSession` must retain the flag for the actual oldest loaded entry across refreshes and older-page prepends. The renderer/sentinel page by **plan items**, not raw messages.
**Sending a message**: `startRpcSession()` in `lib/rpc-manager.ts` creates an AgentSession in-process.

---

## File Map

```
app/api/
  sessions/route.ts               GET  list all sessions
  sessions/[id]/route.ts          GET/PATCH/DELETE session
  sessions/[id]/context/route.ts  GET ?leafId= — context for a specific leaf
  sessions/[id]/duplicate/route.ts POST copy the whole session file into a new independent session
  sessions/[id]/export/route.ts   GET exported HTML for a session
  agent/new/route.ts              POST { cwd, message, toolNames?, provider?, modelId? }
  agent/[id]/route.ts             GET state | POST any command
  agent/[id]/events/route.ts      GET SSE stream
  agent/running/route.ts          GET currently-running session ids
  agent/running/events/route.ts   GET SSE stream of currently-running session ids
  auth/all-providers/route.ts     GET API-key provider list
  auth/api-key/[provider]/route.ts GET/POST/DELETE provider API key status/storage
  auth/login/[provider]/route.ts  GET OAuth/device-code SSE | POST manual code
  auth/logout/[provider]/route.ts POST OAuth logout
  auth/providers/route.ts         GET OAuth provider list
  cwd/validate/route.ts           POST validate/select a cwd
  default-cwd/route.ts            POST create ~/pi-cwd-YYYYMMDD
  files/[...path]/route.ts        GET file contents for viewer
  home/route.ts                   GET user home directory
  local/[...path]/route.ts        local preview proxy with sandboxed documents
  mcp/route.ts                    GET/POST native Pi 1.0 MCP server management
  models/route.ts                 GET { models, modelList, defaultModel }
  models-config/route.ts          GET/PUT — read/write ~/.pi/agent/models.json
  models-config/catalog/route.ts  GET models.dev pricing presets
  models-config/discover/route.ts POST fetch a configured provider's upstream model list
  models-config/test/route.ts     POST test a configured model/provider
  plugins/route.ts                GET/POST package plugin management
  skills/route.ts                 GET/PATCH loaded skills and disable-model-invocation
  skills/install/route.ts         POST install skills through npx skills add
  skills/search/route.ts          GET/POST skills.sh search
  worktrees/route.ts              GET/POST/DELETE git worktrees

lib/
  agent-client.ts      typed fetch helper for /api/agent commands
  draft-store.ts       local draft persistence helpers
  file-access.ts       allowed file roots for /api/files and worktrees
  file-paths.ts        client/server path encoding helpers
  markdown.ts          shared markdown helpers
  mcp-settings.ts      SDK-backed MCP config, trust and login operations
  local-proxy.ts       loopback preview rewriting and browser isolation
  npx.ts               npx runner used by skill install
  pi-types.ts          local structural types for pi SDK objects
  rpc-manager.ts      AgentSessionWrapper + registry + startRpcSession
  session-reader.ts   SessionManager wrappers + path cache + buildSessionContext adapter
  tool-presets.ts     PRESET_NONE/READ_ONLY/DEFAULT/FULL + getPresetFromTools()
  tool-preset-preference.ts  browser-persisted default for fresh sessions
  types.ts            shared TypeScript types
  normalize.ts        normalizeToolCalls() — field name mismatch between file format and our types
  worktree.ts         project/worktree resolution and git worktree operations

components/
  AppShell.tsx        layout + URL state + tab management
  CodexSidebar.tsx    Codex-style project/session navigation
  ChatWindow.tsx      chat composition + completion sound wrapper
  ChatInput.tsx       input bar + model/thinking/tools/compact controls
  MessageView.tsx     renders one message (user/assistant/toolCall/toolResult)
  BranchNavigator.tsx in-session branch switcher
  ChatMinimap.tsx     scroll minimap alongside the message list
  MarkdownBody.tsx    markdown renderer
  ModelsConfig.tsx    modal for editing models.json (opened from sidebar bottom)
  McpSettings.tsx     native MCP settings page
  PluginsConfig.tsx   modal for installed package plugins
  SkillsConfig.tsx    modal for loaded/search/installable skills
  (FileExplorer.tsx removed — sidebar no longer mounts a file tree)
  FileIcons.tsx       file icon helpers
  FileViewer.tsx      file content in a tab
  TabBar.tsx          tab bar (Chat + open file tabs)

hooks/
  useAgentSession.ts  messages + streaming + SSE + fork/navigate/reconciliation logic
  useAudio.ts         completion sound + browser AudioContext unlock
  useDragDrop.ts      shared drag/drop state
  useIsMobile.ts      responsive breakpoint hook
  useTheme.ts         theme state
```

---

## Key Design Decisions & Traps

### AgentSession lifecycle (`lib/rpc-manager.ts`)
- One `AgentSessionWrapper` per session id, keyed in `globalThis.__piSessions`
- `globalThis` survives Vite/TanStack hot reload; plain module-level Map does not
- Idle timeout: 10 minutes. Concurrent `startRpcSession()` calls share a single start Promise (`globalThis.__piStartLocks`)

### Session teardown, MCP child processes, and their diagnostics
- `shutdown()`/`destroy()` are bounded: the `session_shutdown` emit and the extension binding wait each get `PI_WEB_SESSION_SHUTDOWN_TIMEOUT_MS` (default 5000) before teardown continues. `destroy()` removes the wrapper from `globalThis.__piSessions` **before** the async teardown, so a hanging extension or an MCP child that ignores its transport close cannot pin the wrapper (and its child processes) forever. Keep the "unregister first" ordering: the tests assert it.
- Every idle-session wrapper owns one MCP child process per enabled server (`npm exec chrome-devtools-mcp`, `node rea.mjs mcp`). A leaked wrapper therefore leaks ~60-65 MB per server. `PI_WEB_DEBUG_SESSIONS=1` logs `session started`, `idle deferred: …`, `idle eviction`, and `session shutdown` with elapsed ms; use it before changing eviction logic.
- An active SSE stream owns a session lease and renews it on the heartbeat; renewal stops after `MAX_LEASE_RENEWALS` (`lib/session-liveness.ts`, ~30 min at the default 15 s heartbeat) so a half-open socket cannot keep a wrapper alive indefinitely. The next request simply re-creates the wrapper.
- When eviction works, MCP children are reaped with the wrapper (verified live: 2 children → 0, shutdown 16 ms).
- `PI_WEB_MAX_IDLE_SESSIONS` (default 8, `0` disables) bounds warm wrappers independently of the idle timeout, because the installed services set `PI_WEB_IDLE_TIMEOUT_MS=0` to keep switching instant: `lib/session-lru.ts` picks the least recently used **idle** wrappers once a new one pushes the count over the cap. Running, leased (active SSE), and tearing-down wrappers are never candidates, and the session being created is kept. `lastUsedAt` is touched by every command, lease renewal, and `start()`. `PI_WEB_DEBUG_SESSIONS=1` logs each `lru eviction`.

### Fork copies the file, then shuts the wrapper down
`send("fork")` does **not** call `AgentSession.fork()` (it mutates `inner.sessionId` in place and poisons the `parentSession` chain). Instead it copies through `SessionManager.createBranchedSession()` / `newSession({ parentSession })`, captures the new session id, then calls `this.shutdown()` — which flushes any in-flight turn (`await inner.abort()`) before disposing. The next request for the original session reloads a clean AgentSession from the original file.

### Two kinds of branching — don't confuse them
- **Fork** (Fork button on user message): creates a new independent `.jsonl` file. Shown as a child in the sidebar tree via `parentSession` header field.
- **In-session branch** (Continue button / BranchNavigator): calls `navigate_tree` within the same file. Multiple entries share the same `parentId`. Switching between them calls `/api/sessions/[id]/context?leafId=`.

### Session files can be fully rewritten
`parentSession` in the header is **display metadata only** — has zero effect on chat content. Safe to `writeFileSync` the entire file (pi does this itself during migrations). Used when cascade-reparenting children on delete.

### ToolCall field normalization
Pi stores toolCall blocks as `{type:"toolCall", id, name, arguments}` but `ToolCallContent` uses `{toolCallId, toolName, input}`. `normalizeToolCalls()` in `lib/normalize.ts` handles this — called in both `session-reader.ts` (file load) and `ChatWindow.handleAgentEvent()` (streaming).

### New session tool preset
Tool names are passed at session creation (`POST /api/agent/new` → `toolNames[]`). For existing sessions, the active preset is inferred on mount via `get_tools` → `getPresetFromTools()`. When tools are fully disabled (`toolNames = []`), `rpc-manager.ts` passes an empty tool allow-list and forces `agent.state.systemPrompt = ""` after startup/reload/resource discovery.

The last preset explicitly selected by the user is stored in browser `localStorage` and initializes fresh-session composers only. Existing sessions never trust that preference; they use their live `get_tools` state or pi's default when no wrapper exists.

### Model defaults for new sessions
`GET /api/models` returns `defaultModel` and per-model `initialThinkingLevels`, which preview the read-only `defaultThinkingLevel` (with scope pins and per-model overrides). `ChatWindow` pre-selects the default model on mount for new sessions. Explicit browser model/thinking selections are applied atomically during AgentSession construction; `lib/startup-preferences.ts` persists only an explicitly selected model. Thinking levels stay session-local: pi-web never writes the global `defaultThinkingLevel`, and implicit `enabledModels` fallbacks and thinking pins are not persisted. Existing-session model switches retain their separate behavior of choosing the model's highest supported thinking level (or its scope pin).

### `enabledModels` scoping
The `enabledModels` setting uses pi's `--models` syntax: minimatch globs against `provider/modelId` or a bare `modelId`, fuzzy matching for non-glob patterns, and an optional `:thinkingLevel` suffix. Never compare those patterns as literal strings — `lib/model-scope.ts` delegates to the SDK's `resolveModelScopeWithDiagnostics()` so pi-web and the TUI agree on the visible model list, and falls back to all available models when patterns resolve to nothing. `startRpcSession()` resolves that scope before creating an AgentSession and passes the selected initial model, thinking pin, and SDK-native `scopedModels` atomically; `GET /api/models` reuses the helper only for selector data, `thinkingLevelPins`, and `modelScopeWarnings` display.

### SSE reconnect on page refresh mid-stream
On `ChatWindow` mount, `GET /api/agent/[id]` is called. If `state.isStreaming === true`, SSE is reconnected automatically. `thinkingLevel` and `isCompacting` are also synced from this response.

### Compaction SSE events
Newer pi emits `compaction_start` / `compaction_end`; older versions emitted `auto_compaction_start` / `auto_compaction_end`. `handleAgentEvent` accepts both sets to keep `isCompacting` in sync. Manual compact is a blocking POST — the button stays disabled until the response returns.

### Running state polling + reconciliation
- The sidebar polls `/api/agent/running` every 2.5 seconds while the tab is visible and pauses polling in background tabs. The session-list response remains the initial fallback.
- `useAgentSession` treats per-session SSE as primary for chat events and opens it before each prompt. `prompt_done` completes the current UI stage and notification immediately, but the idle SSE stays open for a 30-second grace window and is reused by the next prompt. `agent_start` cancels that close timer; `agent_settled` finishes extension-injected runs that have no wrapper-level `prompt_done` and starts a fresh grace window. Do not close on the first `agent_end`: retries, compaction, and extension-queued messages can continue the same logical prompt.
- While a run is active, `useAgentSession` periodically calls `GET /api/agent/[id]` and also reconciles on `visibilitychange`/`online`. After a turn, the same foreground/online/pageshow path reloads the session from disk so empty live thinking rows do not stick until a manual refresh. This fixes missed terminal events from background tabs or half-open connections.
- Prompt runs use a monotonic run id; late SSE or slow reconciliation responses from an old run must be ignored so they cannot resurrect stale streaming bubbles.

### Worktrees and project grouping
- `lib/worktree.ts` resolves linked worktree top-levels back to the main repo `projectRoot`; `listAllSessions()` attaches that to each `SessionInfo` so all worktrees for one repo are grouped together in the sidebar.
- Worktree operations are served by `/api/worktrees` and guarded by the same allowed-root rules as `/api/files`.
- New worktrees are created under `<repoRoot>-worktrees/<sanitized-branch>`. Existing branches are reused; otherwise `git worktree add -b` creates the branch.
- Removing a dirty worktree returns `409` with `{ dirty: true }` so the UI can ask before retrying with `force`.
- Sessions whose cwd points at a removed worktree are inferred back into the main project instead of becoming a phantom project row.
- git prints POSIX-style absolute paths even on Windows, so every path read out of git goes through `toNativePath()` (`lib/paths.ts`) before it is compared or returned. Compare paths with `samePath()`, never `===` — raw equality made `isTopLevel` permanently false on Windows and hid the worktree switcher entirely. Branch names are not paths and must keep their forward slashes. Browser code cannot apply Node path rules, so `/api/worktrees` resolves `currentWorktreePath` server-side; the sidebar must use that identity for highlighting and removal fallback.

### Context files: AGENTS.md always wins over AGENTS.override.md
Pi hardcodes its discovery list in `loadContextFileFromDir()` — `AGENTS.override.md` first, then `AGENTS.md`/`AGENTS.MD`/`CLAUDE.md`/`CLAUDE.MD`, one file per directory — and exposes **no** setting, env var, or extension hook to change it. Pi Web therefore filters the resolved list through `DefaultResourceLoader`'s `agentsFilesOverride` hook, wired in `startRpcSession()` as `agentsFilesOverride: preferAgentsMdContextFiles` (`lib/context-files.ts`). Each `AGENTS.override.md` is swapped for the same directory's `AGENTS.md` (falling back through the SDK's remaining names); a directory with only an override contributes no context. Directory ordering from the SDK is preserved. Subagent profiles are unaffected — they already pass `noContextFiles: true`.

### File access allow-list
- Session flags the sidebar shares between browsers — starred, archived, pinned-recent — live in `pi-web-session-flags.json` (`lib/session-flags.ts`, `/api/session-flags`), not `localStorage`. `hooks/useSessionFlags.ts` owns them, migrates the old browser keys once, refetches on focus/visibility/online, and reverts on a failed write. Other sidebar preferences (collapsed projects, unread, section open, hidden-recent) stay browser-local.
- `/api/sessions` is ~2 MB. `jsonResponseCached()` keeps the serialized body, ETag, and gzip bytes per revision (`getSessionListGeneration()` + running ids), so a poll costs ~3 ms instead of re-serializing, hashing, and gzipping every time; `?force=1` bypasses it.
- `/api/files` is intentionally not a general filesystem browser. Allowed roots come from session cwds, their resolved project roots, `~/pi-cwd-*`, and roots explicitly added with `allowFileRoot()`.
- `/api/cwd/validate`, `/api/default-cwd`, and `/api/worktrees` call `allowFileRoot()` when they make a new location browsable.
- Allowed roots are stored slash-normalized, but that is a Set-key convention, not a correctness requirement: `isPathWithinRoots()` (`lib/path-security.ts`, the single implementation behind `isFilePathAllowed()`) re-resolves and case-folds both sides, so either path form authorizes correctly. Keep that one implementation — it is the security boundary.

### Plugins and skills
- `/api/plugins` uses pi's `SettingsManager` + `DefaultPackageManager` for global/project package install, remove, update, enable, and disable. Disabling writes empty `extensions/skills/prompts/themes` arrays for that package entry.
- `/api/skills` uses `DefaultResourceLoader` so settings paths, package skills, and project `.agents/skills` are listed the same way the runtime sees them.
- Skill toggling edits only the `disable-model-invocation` frontmatter key on the target `SKILL.md`; keep that surgical so user formatting survives.
- `/api/skills/install` shells through `npx skills add ... --agent pi`; project installs run with the selected cwd.

### Pi 1.0 MCP and local previews
- The four direct Pi runtime packages (`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`) are pinned together at `1.9.0`; the SDK pulls `pi-codemode`, `pi-mcp`, `pi-schema`, and `pi-telemetry` transitively. SDK sessions receive the `codemode`, `tool-search`, and `mcp` builtin factories explicitly; respect their tool exposure settings and the all-tools-off allow-list.
- Tool schemas come from `typebox` (`Type` is no longer re-exported by `pi-ai`). It is a pinned direct dependency at the SDK's exact version so both share one hoisted copy.
- `before_agent_start` is a union now: `messageType: "user"` carries `prompt`, `messageType: "custom"` carries the injected `message`. Read prompt text through a narrowing helper instead of touching `.prompt`.
- `/api/mcp` edits global or trusted-project `mcp.json`. Internal SDK MCP modules resolve from `getPackageDir()`; Vite's development runner does not support `import.meta.resolve`.
- The SDK connects **every** enabled MCP server on `session_start`, whatever its exposure. `piWebBuiltinExtensions()` therefore passes a per-session `loadConfig` filter (`lib/mcp-reachability.ts`): a session does not connect a server whose tools it can never call — `hidden`-only servers, and `codemode`/`deferred`-only servers in a session whose tool allow-list has neither `codemode` nor `tool_search`. `direct` servers always connect; unknown exposure values stay reachable. Measured: a `read,bash` session spends 0 MCP child processes instead of 2.
- Because `loadConfig` runs only at session start, `set_tools` flips `mcpIndirectGate` and calls `inner.reload()` when codemode/tool_search appear for the first time, so the filtered servers connect then. Reload preserves the active tool list.
- **Lazy MCP is the default** (`PI_WEB_MCP_LAZY=0` restores eager): `lib/mcp-lazy.ts` starts the session with no MCP servers and registers them through the SDK's own `pi.registerMcpServer()` when (a) the model calls `tool_search`, or (b) the user runs `/mcp-connect [server]` (builtin command → `mcp_connect` → `wrapper.mcpControls`). Registration must stay ahead of the `mcp` extension in the factory list so its `tool_call` handler runs before the SDK waits for servers.
- While servers are configured but unregistered, the registrar writes an `mcp_lazy` prompt section naming them and telling the model to call `tool_search`; the section disappears once everything is registered. This is what lets the model discover MCP on its own without any eager connection.
- Consequence: `get_tools` lists no `mcp__*` tools until the session connects; `Settings › MCP` still shows the configured servers because it reads `mcp.json` directly.
- `/api/local/<port>/...` proxies loopback preview links. Every response carries a CSP sandbox without `allow-same-origin`; browser credentials and cookies stay outside the proxy boundary. Preserve the sandbox for active non-HTML documents too. Cookie login, origin storage, and some script-driven previews require a separate application origin.

### Recent section project labels
- `lib/project-label.ts` owns the policy: `full` (a 28px heading above every group, the old layout), `short` (default — a single-session group renders **no** heading and the project name rides inline on the row; several sessions keep an 18px compact heading), `hidden` (no project names). Measured on the real catalogue: 8 groups × 1 session cost 606px with `full` and 382px with `short`.
- The mode is browser-local (`pi-web:recent-project-label`) and **must be applied in a mount effect**, not a `useState` initializer, for the same hydration reason as the group tab. The header toggle cycles the three modes and stops propagation so it does not collapse the section.
- The inline prefix is display only: `aria-label`, `title`, and search keep matching the full project label/path.

### Composer attachments: images inline, everything else uploaded
- `ChatInput.tsx` has ONE picker and no menu: `partitionAttachments()` decides internally, so images stay inline as base64 (the model sees them) while every other file is written to disk and held as a **chip** next to the `#` session-reference chips. Dropping a chip deletes the file it uploaded (`undoUploadedFiles`), and the `@path` tokens are appended to the message **only when it is sent** (`withAttachmentReferences`) — never typed into the textarea, never inline megabytes. Chips ride the draft (`ChatDraft.attachments`) so switching sessions keeps them.
- `lib/attachment-intake.ts` owns classification (MIME first, extension fallback), the 50MB per-file ceiling, slot budgeting, cwd-relative `@` reference building, and undo token stripping. `lib/attachment-upload.ts` is the single upload client for both the composer and the file panel (409 → replace confirmation, pre-checks, non-throwing reports) plus `undoUploadedFiles`.
- Uploads resolve their directory through `GET /api/upload-directory` (which creates and allow-lists it) and honour the `upload-destination` preference; its default is now `temp`, so a drop never dirties the repository.
- `POST /api/files/<dir>?type=upload-undo` deletes bare file names inside that directory (names are validated, symlinks and directories are skipped) so a chip's `×` can remove what it just wrote.
- The picker keeps **no `accept` filter**: pre-filtering by MIME would hide the file channel. While an upload is in flight the attach button shows a spinner (`aria-busy`) and a `正在上传 N 个文件…` status row above the chips; both clear in the upload's `finally`.
- Uploaded files are **chips**, exactly like `#` session references: the composer never shows `@path` inline. Each chip carries the file name, the `×` deletes the uploaded file (`undoUploadedFiles`) and drops the chip, and the `@path` tokens are appended to the message only when it is sent (`withAttachmentReferences`). Chips live in the draft (`ChatDraft.attachments`) so switching sessions keeps them.

### Project groups and merged UI state
- User UI state lives in one file, `~/.pi/agent/pi-web-ui-state.json` (`lib/ui-state.ts`, `version: 2`): `sessionFlags` (starred/archived/pinnedRecent) and `projectGroups` (`{groups, members}`, keyed by `projectRoot ?? cwd`). The legacy `pi-web-session-flags.json` migrates once, then is deleted; `pi-web-projects.json` is untouched (keep its v1 shape so an older build still reads it).
- **Groups are many-to-many tags**: `members` maps a project to `string[]` (deduped, existing ids only, ordered by group `order` so an unchanged membership serializes identically). `normalizeProjectGroups()` still reads the pre-tags `members[path] = "g-…"` string shape, so a v1 store or an old backup loads. There is no dual write: a build older than `version: 2` drops array memberships, which is why the rotating backups matter. Tab semantics are `isInGroup` (a project appears under every tab it is tagged with); `counts` counts once per group, so the group totals can exceed `all`.
- Every replacing write keeps the previous contents in `~/.pi/agent/pi-web-backups/` (newest 20). `node scripts/restore-ui-state.mjs` lists them and `--restore [file]` puts one back, so a mistaken bulk write (a test script clearing groups) is recoverable.
- **Never point a throwaway dev/test server at the real agent dir when it will mutate user state.** `PI_WEB_MAX_IDLE_SESSIONS`/groups/session-flags all read and write `~/.pi/agent`; run such a server with `PI_CODING_AGENT_DIR=$(mktemp -d)`. A `PUT /api/project-groups {"groups":[]}` against a debugging port wipes the real user's groups.
- Writes go through `updateUiState()` (proper-lockfile + atomic write). Reads for mutations are **strict**: an unreadable store throws (route → 500) instead of being replaced by defaults; only a missing file is empty state. `readUiState()` stays best-effort for display. Legacy migration publishes the new name with a hard link and fsyncs the directory before removing the old file.
- `/api/project-groups`: `GET`, `PUT {groups, expectedGroupIds}` (409 when another browser changed the list — rebases on the returned state instead of dropping groups), `PATCH {path, groupIds}` (replaces that project's whole tag set) or the legacy `PATCH {path, groupId|null}` (maps to `[groupId]`/`[]`, still sent by a cached bundle), `DELETE ?id=` (strips only that tag).
- Sidebar: `components/ProjectGroupTabs.tsx` renders the horizontal `全部 | 分组… | ＋` bar. The active tab is browser-local (`pi-web:active-project-group`) and **must be applied in a mount effect, not a `useState` initializer** — the server cannot read localStorage, and hydration would otherwise keep `aria-selected` on 全部 while a group tab is also selected. The active group filters projects, recent, and the quick switcher; **starred stays global**. Group loading is independent of the session/project catalogue (a group failure must not blank the sidebar), and resumes on focus/visibility/online/pageshow.
- Group writes are **serialized through a queue** (`groupQueueRef`/`groupPendingRef`), never single-flight: the project menu toggles labels with `menuitemcheckbox` and stays open, so clicks arrive faster than the first request returns. Optimistic state is built from `groupStateRef` (not a stale render closure) and a failure rolls back to `serverGroupStateRef` only once the queue drains.
- Group names are capped at 40 chars in both the inline editor and the API; at most 30 groups; duplicate names are allowed (the id is the identity).

### Auth and model config
- `ModelsConfig` combines models from `~/.pi/agent/models.json` with provider auth status from pi's `AuthStorage`/`ModelRegistry`.
- Provider listing is capability-driven, never id-driven: `lib/provider-listing.ts` decides membership from `auth.apiKey.login` / `auth.oauth` plus the stored credential type, so dual-auth providers (anthropic and github-copilot today — which providers declare both changes between SDK releases, so never assume it from an id) appear exactly once and never fall through both lists (#309). `lib/provider-listing-runtime.ts` adapts `ModelRuntime` to those pure helpers.
- auth.json holds **one** credential per provider and `ModelRuntime.logout()` deletes whichever it is. The delete routes therefore use `removeStoredCredentialIfType()` to compare and delete under the same file lock used by pi's auth storage. `ModelsConfig` also refreshes *both* provider lists after any auth change — refreshing one leaves a dual-auth provider rendered twice.
- OAuth/device-code/manual-code flows are streamed by `GET /api/auth/login/[provider]`; manual code responses POST back with a short-lived token stored in `globalThis.__piLoginCallbacks`.
- API-key routes store and remove keys through `AuthStorage`. Status endpoints must never return the raw key.
- The model test route is `app/api/models-config/test/route.ts`; `app/api/models/test/` is not a real route.

### Completion sound
- `hooks/useAudio.ts` stores the toggle in `localStorage` as `pi-sound-enabled` and reuses one `AudioContext`.
- Browser autoplay policy means sound must be unlocked from a user gesture; `ChatInput` calls the unlock hook from interactive controls, and `ChatWindow` plays the tone from `onAgentEnd`.

### Exported session HTML
- `POST /api/sessions/[id]/duplicate` copies the **whole** `.jsonl` (every branch, label and the current leaf) into a sibling file with a fresh UUIDv7 via `SessionManager.forkFrom`, keeping `parentSession` as lineage metadata; the sidebar menu opens the copy immediately. Unlike the message-level `fork` it loses nothing outside the active path. It refuses a running session (409, an in-flight turn could hold unflushed entries) and a subagent session (409, the reserved `subagent-<agent>-<runId>[-n]` name encodes its parent/run identity).
- `/api/sessions/[id]/export` delegates to pi's export helper, then patches recursive tree helpers in the generated HTML to iterative versions so very deep linear sessions do not overflow the browser call stack.

## Pi Session File Format

Location: `~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<uuid>.jsonl`

```jsonl
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/path","parentSession":"/abs/path/to/parent.jsonl"}
{"type":"model_change","id":"<8hex>","parentId":null,"provider":"zenmux","modelId":"claude-sonnet-4-6","timestamp":"..."}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"user","content":"..."}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"assistant","content":[...],...}}
{"type":"message","id":"<8hex>","parentId":"<8hex>","message":{"role":"toolResult","toolCallId":"...","content":[...]}}
{"type":"compaction","id":"<8hex>","parentId":"<8hex>","summary":"...","firstKeptEntryId":"<8hex>","tokensBefore":N}
{"type":"session_info","id":"...","parentId":"...","name":"user-defined name"}
{"type":"context_edit","id":"<8hex>","parentId":"<8hex>","targetId":"<8hex>","replacement":null}
{"type":"usage","id":"<8hex>","parentId":"<8hex>","kind":"cache_warm","provider":"...","model":"...","usage":{}}
```

Pi 0.87 `context_edit` changes model context only (`replacement: null` omits the target; an object replaces its content). `usage` records side-channel cost such as cache warming. Neither is a chat message: `entryToUiMessage` drops both and the original entry stays in the transcript.

`entryIds[]` in `SessionContext` is a parallel array to `messages[]` — maps each displayed message back to its `.jsonl` entry id, used for fork and navigate_tree calls.

---

## CSS Variables (`app/globals.css`)

```
--bg --bg-panel --bg-hover --bg-selected --border
--text --text-muted --text-dim
--accent --user-bg --tool-bg
--font-mono
```

---

## Subagent and Worktree Preferences

- For work that has independently implementable parts, identify the parallelizable slices and use isolated git worktrees to delegate them to subagents. Run up to 10 worktree-backed subagents concurrently when the task benefits from that level of parallelism.
- Start implementation and review subagents with model `ccswitch/claude-opus-4-8` and thinking level `high`.
- Assign code review to a subagent separate from the implementation subagent whenever practical.
- The primary agent retains approval, integration, conflict resolution, final merges, and other coordination work.
