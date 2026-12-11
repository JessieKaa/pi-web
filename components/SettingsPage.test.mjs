import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const settings = await readFile(new URL("./SettingsPage.tsx", import.meta.url), "utf8");
const mcp = await readFile(new URL("./McpSettings.tsx", import.meta.url), "utf8");
const picker = await readFile(new URL("./DirectoryPicker.tsx", import.meta.url), "utf8");
const subagents = await readFile(new URL("./SubagentsConfig.tsx", import.meta.url), "utf8");
const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");
const messagesEn = await readFile(new URL("../lib/i18n/messages/en.ts", import.meta.url), "utf8");
const messagesZh = await readFile(new URL("../lib/i18n/messages/zh-CN.ts", import.meta.url), "utf8");

test("AppShell exposes one unified settings entry", () => {
  assert.match(shell, /<SettingsPage/);
  assert.equal((shell.match(/setSettingsOpen\(true\)/g) ?? []).length, 1);
  assert.doesNotMatch(shell, /<ModelsConfig|<SkillsConfig|<PluginsConfig/);
});

test("settings embeds the model, skill, plugin, and remote modules", () => {
  assert.match(settings, /<ModelsConfig onControllerChange=\{setModelsController\} \/>/);
  assert.match(settings, /<SkillsConfig cwd=\{cwd\} onControllerChange=\{setSkillsController\} \/>/);
  assert.match(settings, /onControllerChange=\{setPluginsController\}/);
  assert.match(settings, /<RemoteAccessConfig onControllerChange=\{setRemoteController\} \/>/);
  assert.match(settings, /type SettingsSection = "general" \| "remote" \| "archived" \| "models" \| "skills" \| "plugins"/);
  assert.doesNotMatch(settings, /VisionToolkit|vision-toolkit|ScanEye|section === "vision"/);
  assert.doesNotMatch(settings, /id: "project"/);
});

test("model scope changes refresh the title-model list as well as the picker", () => {
  assert.match(settings, /const handleModelScopeChanged = useCallback\(\(\) => \{\s*onModelsChanged\(\);[\s\S]*?void loadTitleSettings\(\);/);
  assert.match(settings, /<ModelScopePanel cwd=\{cwd\} onChanged=\{handleModelScopeChanged\} \/>/);
});

test("remote access follows plugins and does not require a project", () => {
  assert.match(settings, /id: "plugins"[\s\S]*id: "remote"/);
  assert.match(settings, /id: "remote", label: t\("remote\.nav"\), disabled: false/);
  assert.match(settings, /GlobeLock/);
  assert.match(settings, /section === "remote"/);
  assert.match(settings, /setRemoteController/);
});

test("settings guards every exit path behind one discard confirmation", () => {
  assert.match(settings, /const requestCloseOrNavigate = useCallback\(/);
  assert.match(settings, /if \(modelsController\?\.dirty \|\| remoteController\?\.dirty\)/);
  assert.match(settings, /setPendingExit\(\(\) => action\)/);
  assert.match(settings, /setDiscardDialogOpen\(true\)/);
  assert.match(settings, /onClick=\{\(\) => requestCloseOrNavigate\(close\)\}/);
  assert.match(settings, /onMouseDown=\{\(event\) => \{ if \(event\.target === event\.currentTarget\) requestCloseOrNavigate\(close\); \}\}/);
  assert.match(settings, /<DialogShell[\s\S]*?size="confirm"/);
  assert.match(settings, /t\("models\.unsavedChanges"\)/);
  assert.match(settings, /t\("models\.keepEditing"\)/);
  assert.match(settings, /t\("models\.discard"\)/);
});

test("Escape consumes Models layers before closing Settings", () => {
  assert.match(settings, /if \(activeController\?\.handleBack\(\)\) return;/);
  assert.match(settings, /if \(discardDialogOpen\) return;/);
});

test("Settings focuses the close button only on mount, not when the models draft becomes dirty", () => {
  assert.match(settings, /closeButtonRef\.current\?\.focus\(\);\s*\}, \[\]\);/);
  assert.doesNotMatch(settings, /closeButtonRef\.current\?\.focus\(\);\s*const onKeyDown/);
});

test("settings registers one combined back handler with AppShell", () => {
  assert.match(settings, /onRegisterSettingsBack\(handleSettingsBack\)/);
  assert.match(settings, /if \(activeController\?\.handleBack\(\)\) return true;/);
  assert.match(settings, /setPendingExit\(\(\) => close\)/);
});

test("discard restores the baseline before completing the pending navigation", () => {
  assert.match(settings, /modelsController\?\.discard\(\);/);
  assert.match(settings, /remoteController\?\.discard\(\);/);
  assert.match(settings, /setModelsController\(null\);/);
  assert.match(settings, /action\?\.\(\);/);
});

test("Settings category strip hides while a nested mobile detail is open", () => {
  assert.match(settings, /data-hidden-mobile=\{activeController\?\.mobileDetailOpen \? "true" : undefined\}/);
});

test("active Skills or Plugins controller consumes back before Settings closes", () => {
  assert.match(settings, /if \(activeController\?\.handleBack\(\)\) return/);
  assert.match(settings, /section === "skills"/);
  assert.match(settings, /setSkillsController/);
  assert.match(settings, /setPluginsController/);
});

test("settings lists archived projects and restores them through the project registry", () => {
  // Both lists are read through the revalidating client cache, so an unchanged
  // catalogue comes back as a bodyless 304 instead of megabytes of JSON.
  assert.match(settings, /fetchJsonCached<\{ projects: ProjectPreference\[\] \}?>\("\/api\/projects"\)/);
  assert.match(settings, /tryFetchJsonCached<\{ sessions: SessionInfo\[\] \}?>\("\/api\/sessions"\)/);
  assert.match(settings, /project\.archived && !project\.removed/);
  assert.match(settings, /archivedSessionIds\.has\(session\.id\)/);
  assert.match(settings, /method: "PATCH"/);
  assert.match(settings, /JSON\.stringify\(\{ path, update: \{ archived: false \} \}\)/);
  assert.match(settings, /disabled=\{restoringProjects\.has\(project\.path\)\}/);
  assert.match(settings, /loadProjects\(false\)/);
  assert.match(settings, /<ArchiveRestore size=\{14\}/);
  assert.match(settings, /onProjectsChanged\(\)/);
  assert.match(settings, /sidebar\.restoreSession/);
});

// The archived page is a Codex-density row list: group labels carry the counts,
// the page heading owns the explanatory copy, and each row names its own action.
test("archived settings render compact rows with counts", () => {
  for (const className of ["settings-archived-group-title", "settings-archived-count", "settings-archived-item", "settings-archived-meta", "settings-archived-action"]) {
    assert.match(settings, new RegExp(`className="[^"]*${className}`), `component does not use ${className}`);
    assert.match(styles, new RegExp(`\\.${className}[\\s,{:.]`), `globals.css does not style ${className}`);
  }
  assert.match(settings, /className="settings-archived-count">\{archivedProjects\.length\}/);
  assert.match(settings, /className="settings-archived-count">\{archivedSessions\.length\}/);
  assert.match(settings, /formatRelativeTime\(session\.modified, locale\)/);
  assert.match(settings, /aria-label=\{`\$\{t\("sidebar\.restoreSession"\)\}: \$\{title\}`\}/);
  assert.doesNotMatch(settings, /settings\.archivedProjectsDescription|settings\.archivedSessionsDescription/);
  assert.match(styles, /@media \(pointer: coarse\) \{\n  \.settings-archived-row \{ min-height: 44px; \}/);
});

test("settings owns general preferences", () => {
  assert.match(settings, /useState<SettingsSection>\("general"\)/);
  assert.match(settings, /onThemeChange\(id\)/);
  assert.match(settings, /onLocaleChange\(event\.target\.value as Locale\)/);
  assert.match(settings, /role="switch" aria-checked=\{soundEnabled\}/);
  assert.match(settings, /settings\.completionSound[\s\S]*settings\.tokenSpeed/);
  assert.match(settings, /role="switch" aria-checked=\{tokenSpeedEnabled\}/);
  assert.doesNotMatch(settings, /onTrustProject/);
  assert.doesNotMatch(settings, /<svg/);
});

test("cache warming is a pi setting owned by the general section", () => {
  assert.match(settings, /fetch\(`\/api\/cache-warming\$\{query\}`\)/);
  assert.match(settings, /body: JSON\.stringify\(\{ mode, cwd: cwd \?\? undefined \}\)/);
  assert.match(settings, /aria-checked=\{cacheWarmingMode === mode\}/);
  assert.match(settings, /fetch\(`\/api\/image-resize\$\{query\}`\)/);
  assert.match(settings, /aria-checked=\{imageAutoResize === true\}/);
  assert.match(settings, /CACHE_WARMING_OPTIONS: CacheWarmingMode\[\] = \["off", "streaming", "idle"\]/);
});

test("general chat settings load and optimistically save both accessible queue controls", () => {
  assert.match(settings, /fetch\(`\/api\/steering-settings\$\{query\}`\)/);
  assert.match(settings, /QUEUE_MODE_OPTIONS: QueueMode\[\] = \["one-at-a-time", "all"\]/);
  assert.match(settings, /field: "steeringMode"/);
  assert.match(settings, /field: "followUpMode"/);
  assert.match(settings, /role="radiogroup" aria-label=\{t\(label\)\}/);
  assert.match(settings, /role="radio" aria-checked=\{queueModes\?\.\[field\] === mode\}/);
  assert.match(settings, /disabled=\{!queueModes \|\| queueModesSaving\}/);
  assert.match(settings, /setQueueModes\(\{ \.\.\.previous, \[field\]: mode \}\)/);
  assert.match(settings, /body: JSON\.stringify\(\{ \[field\]: mode \}\)/);
  assert.match(settings, /if \(!response\.ok\) throw new Error/);
  assert.match(settings, /setQueueModes\(previous\);\s*setQueueModesError\("settings\.queueModesSaveFailed"\)/);
  assert.match(settings, /queueRequestRef\.current === requestId/);
  assert.match(settings, /queueModesError && \([\s\S]*?className="settings-inline-error" role="alert"/);
});

test("chat queue labels are appended in a separated block in both locales", () => {
  const keys = ["queueModesDescription", "steeringMode", "steeringModeDescription", "followUpMode", "followUpModeDescription", "queueModeOneAtATime", "queueModeAll", "queueModesLoadFailed", "queueModesSaveFailed", "queueModesRetry"];
  for (const messages of [messagesEn, messagesZh]) {
    // The block stays contiguous and ordered, but other features may append
    // their own blocks before or after it, so do not anchor to file position.
    const start = messages.indexOf('"settings.queueModesDescription":');
    const endKey = '"settings.queueModesRetry":';
    const end = messages.indexOf(endKey);
    assert.ok(start > 0 && end > start, "queue mode block is missing");
    const blockKeys = [...messages.slice(start, end + endKey.length)
      .matchAll(/"settings\.([A-Za-z]+)":/g)].map((match) => match[1]);
    assert.deepEqual(blockKeys, keys);
    const before = messages.slice(Math.max(0, start - 160), start);
    assert.match(before, /\/\/[^\n]*\n\s*$/, "queue mode block needs its comment header");
  }
});

test("general settings own the session title generation preference", () => {
  assert.match(settings, /fetch\("\/api\/title-generation-settings", \{ cache: "no-store" \}\)/);
  assert.match(settings, /fetch\(`\/api\/models\?cwd=\$\{encodeURIComponent\(cwd\)\}`/);
  assert.match(settings, /body: JSON\.stringify\(\{ preference: preferenceFromSelection\(selection\) \}\)/);
  assert.match(settings, /body: JSON\.stringify\(\{ preference: null \}\)/);
  assert.match(settings, /settings\.titleGenerationFollowSession/);
  assert.match(settings, /aria-pressed=\{titleFollowSession\}/);
  assert.match(settings, /buildTitleProviderOptions\(titleModels/);
  assert.match(settings, /buildTitleModelOptions\(titleModels/);
  assert.match(settings, /buildTitleThinkingOptions\(titleModels/);
  assert.match(settings, /titleThinkingLevelsFor\(titleModels/);
  assert.match(settings, /normalizeTitlePreference\(data\?\.preference\)/);
  assert.match(settings, /Sparkles/);
});

test("session title generation labels exist in both locales", () => {
  const keys = [
    "settings.titleGeneration",
    "settings.titleGenerationDescription",
    "settings.titleGenerationProvider",
    "settings.titleGenerationModel",
    "settings.titleGenerationThinking",
    "settings.titleGenerationFollowSession",
    "settings.titleGenerationFollowing",
    "settings.titleGenerationUnavailable",
    "settings.titleGenerationProjectRequired",
    "settings.titleGenerationNoModels",
    "settings.titleGenerationRetry",
  ];
  for (const key of keys) {
    assert.ok(messagesEn.includes(`"${key}":`), `en missing ${key}`);
    assert.ok(messagesZh.includes(`"${key}":`), `zh-CN missing ${key}`);
  }
});

test("AppShell owns the token-speed preference like completion sound", () => {
  assert.match(shell, /useTokenSpeedPreference/);
  assert.match(shell, /tokenSpeedEnabled=\{tokenSpeedEnabled\}/);
  assert.match(shell, /onTokenSpeedToggle=\{onTokenSpeedToggle\}/);
});

test("directory picker creates a folder through the browse API", () => {
  assert.match(picker, /fetch\("\/api\/cwd\/browse", \{/);
  assert.match(picker, /method: "POST"/);
  assert.match(picker, /JSON\.stringify\(\{ parentPath: currentPath, name \}\)/);
  assert.match(picker, /await navigateTo\(data\.path\)/);
});

test("settings exposes the built-in subagent runtime and profiles", () => {
  assert.match(settings, /type SettingsSection = "general" \| "remote" \| "archived" \| "models" \| "skills" \| "plugins" \| "mcp" \| "subagents"/);
  assert.match(settings, /id: "mcp", label: t\("common\.mcp"\), disabled: !cwd/);
  assert.match(settings, /<McpSettings cwd=\{cwd\} onReloaded=\{onSessionReloaded\} \/>/);
  assert.match(settings, /id: "subagents", label: t\("common\.subagents"\), disabled: !cwd/);
  assert.match(settings, /section === "subagents"/);
  assert.match(settings, /<SubagentsConfig cwd=\{cwd\} sessionId=\{sessionId\} onReloaded=\{onSessionReloaded\} \/>/);
  assert.match(settings, /subagents: Bot/);
});

test("subagent settings read and write the runtime switches", () => {
  assert.match(subagents, /fetch\(`\/api\/subagents\?cwd=\$\{encodeURIComponent\(cwd\)\}`/);
  assert.match(subagents, /method: "PUT"/);
  assert.match(subagents, /role="switch"[\s\S]*?aria-checked=\{settings\?\.builtInEnabled \?\? false\}/);
  assert.match(subagents, /id="settings-subagents-max-concurrent"/);
  assert.match(subagents, /save\(\{ maxConcurrent: Number\(event\.target\.value\) \}\)/);
  // A rejected save must still show its message: load() clears the error, so the
  // catch has to re-sync first and set the message afterwards.
  assert.match(subagents, /catch \(cause\) \{[\s\S]*?await load\(\);[\s\S]{0,40}setError\(message\);/);
  // The list is a summary: system prompts must stay on the server.
  assert.doesNotMatch(subagents, /systemPrompt/);
});

test("every subagent settings label has both locales and a style", () => {
  const keys = [
    "common.subagents",
    "settings.subagentsDescription",
    "settings.subagentsBuiltIn",
    "settings.subagentsBuiltInDescription",
    "settings.subagentsMaxConcurrent",
    "settings.subagentsMaxConcurrentDescription",
    "settings.subagentsProfiles",
    "settings.subagentsProfilesDescription",
    "settings.subagentsProfilesEmpty",
    "settings.subagentsProfileDisabled",
    "settings.subagentsReloadDescription",
    "settings.subagentsScope.builtin",
    "settings.subagentsScope.global",
    "settings.subagentsScope.workspace",
    "settings.subagentsScope.project",
  ];
  for (const key of keys) {
    assert.ok(messagesEn.includes(`"${key}":`), `en missing ${key}`);
    assert.ok(messagesZh.includes(`"${key}":`), `zh-CN missing ${key}`);
  }
  const classes = [
    "settings-page-empty",
    "settings-form-page",
    "settings-form-heading",
    "settings-form-section",
    "settings-form-section-stack",
    "settings-form-label",
    "settings-switch",
    "settings-archived-list",
    "settings-archived-row",
    "settings-secondary-button",
    "settings-inline-error",
  ];
  for (const className of classes) {
    assert.match(subagents, new RegExp(`className="[^"]*${className}`), `component does not use ${className}`);
    assert.match(styles, new RegExp(`\\.${className}[\\s,{:.]`), `globals.css does not style ${className}`);
  }
});

test("general settings own the upload destination choice", () => {
  assert.match(settings, /uploadDestination: UploadDestination/);
  assert.match(settings, /onUploadDestinationChange: \(value: UploadDestination\) => void/);
  assert.match(settings, /id="settings-upload-destination"/);
  assert.match(settings, /UPLOAD_DESTINATIONS\.map\(\(destination\) =>/);
  // The fallback tracks the new default (uploads go to the temp folder).
  assert.match(settings, /parseUploadDestination\(event\.target\.value\) \?\? "temp"/);
  for (const key of ["settings.uploadDestination", "settings.uploadDestinationDescription",
    "settings.uploadDestination_contextual", "settings.uploadDestination_project", "settings.uploadDestination_temp"]) {
    assert.ok(messagesEn.includes(`"${key}":`), key);
    assert.ok(messagesZh.includes(`"${key}":`), key);
  }
});

test("queue mode settings match the cache warming row layout", () => {
  assert.match(settings, /className="settings-password-stack settings-queue-mode-row"/);
  assert.match(styles, /\.settings-password-stack\.settings-queue-mode-row\s*\{[\s\S]*?flex-direction:\s*row;[\s\S]*?justify-content:\s*space-between;/);
  assert.match(styles, /\.settings-password-stack\.settings-queue-mode-row\s+\.settings-segmented\s*\{[\s\S]*?flex:\s*0 0 auto;/);
});

test("MCP settings use row and add-form layouts", () => {
  assert.match(mcp, /className="settings-form-section mcp-add-section"/);
  assert.match(mcp, /className="mcp-add-controls"/);
  assert.match(mcp, /className="settings-form-section mcp-server-row"/);
  assert.match(mcp, /className="mcp-server-actions"/);
  assert.match(styles, /\.mcp-add-controls\s*\{[\s\S]*?display:\s*flex;[\s\S]*?flex-wrap:\s*wrap;/);
  assert.match(styles, /\.mcp-server-actions\s*\{[\s\S]*?justify-content:\s*flex-end;[\s\S]*?flex-wrap:\s*wrap;/);
});
