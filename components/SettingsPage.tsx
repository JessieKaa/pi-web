"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  ArchiveRestore,
  Bell,
  Bot,
  Brain,
  Cpu,
  Gauge,
  GlobeLock,
  Image,
  Info,
  Languages,
  Upload,
  Layers3,
  MessageSquare,
  Monitor,
  Moon,
  Plug,
  Server,
  SlidersHorizontal,
  Sparkles,
  Sun,
  ThermometerSun,
  Volume2,
  X,
} from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import type { ThemePreference } from "@/hooks/useTheme";
import type { NewTaskCwdMode, NewTaskCwdPreference } from "@/lib/new-task-cwd";
import type { SendKeyMode } from "@/lib/send-key-preference";
import type { Locale, LocalePlugin } from "@/lib/i18n/types";
import { formatRelativeTime } from "@/lib/i18n/format";
import { fetchJsonCached, tryFetchJsonCached } from "@/lib/api-cache";
import { sidebarSessionTitle } from "@/lib/codex-sidebar-search";
import type { ProjectPreference } from "@/lib/project-registry";
import type { SessionInfo } from "@/lib/types";
import { parseQueueMode, type QueueMode } from "@/lib/queue-modes";
import { parseUploadDestination, UPLOAD_DESTINATIONS, type UploadDestination } from "@/lib/upload-preferences";
import { ModelsConfig } from "./ModelsConfig";
import { ModelScopePanel } from "./ModelScopePanel";
import type { ModelsDraftController } from "./models-config/models-config-types";
import type { SettingsSectionController } from "./resource-settings/resource-settings-types";
import { McpSettings } from "./McpSettings";
import { PluginsConfig } from "./PluginsConfig";
import { SkillsConfig } from "./SkillsConfig";
import { SubagentsConfig } from "./SubagentsConfig";
import { RemoteAccessConfig, type RemoteDraftController } from "./RemoteAccessConfig";
import { DialogShell } from "./DialogShell";
import {
  isThinkingExpandedByDefault,
  setThinkingExpandedByDefault,
} from "@/lib/thinking-expansion-preference";
import {
  buildTitleModelOptions,
  buildTitleProviderOptions,
  buildTitleThinkingOptions,
  changeTitleModel,
  changeTitleProvider,
  changeTitleThinking,
  defaultTitleSelection,
  isTitleModelAvailable,
  normalizeTitlePreference,
  preferenceFromSelection,
  selectionFromPreference,
  titleThinkingLevelsFor,
  type TitleGenerationModels,
  type TitleGenerationPreference,
  type TitleGenerationSelection,
} from "./title-generation-selection";

type SettingsSection = "general" | "remote" | "archived" | "models" | "skills" | "plugins" | "mcp" | "subagents";

// Pi 0.86's cache-warming profiles (CACHE_WARMING_MODES); "idle" also warms between agent runs.
type CacheWarmingMode = "off" | "streaming" | "idle";

const CACHE_WARMING_OPTIONS: CacheWarmingMode[] = ["off", "streaming", "idle"];

const CACHE_WARMING_LABELS: Record<CacheWarmingMode, string> = {
  off: "settings.cacheWarmingOff",
  streaming: "settings.cacheWarmingStreaming",
  idle: "settings.cacheWarmingIdle",
};

type QueueModes = { steeringMode: QueueMode; followUpMode: QueueMode };
const QUEUE_MODE_OPTIONS: QueueMode[] = ["one-at-a-time", "all"];
const QUEUE_MODE_FIELDS = [
  { field: "steeringMode", label: "settings.steeringMode", description: "settings.steeringModeDescription" },
  { field: "followUpMode", label: "settings.followUpMode", description: "settings.followUpModeDescription" },
] as const;

interface Props {
  newTaskCwdPreference: NewTaskCwdPreference;
  onSaveNewTaskCwd: (value: NewTaskCwdPreference) => Promise<NewTaskCwdPreference>;
  cwd: string | null;
  sessionId: string | null;
  themePreference: ThemePreference;
  onThemeChange: (preference: ThemePreference) => void;
  locale: Locale;
  supportedLocales: LocalePlugin[];
  onLocaleChange: (locale: Locale) => void;
  soundEnabled: boolean;
  onSoundToggle: () => void;
  tokenSpeedEnabled: boolean;
  onTokenSpeedToggle: () => void;
  sendKeyMode: SendKeyMode;
  onSendKeyModeChange: (mode: SendKeyMode) => void;
  quoteSelectionEnabled: boolean;
  /** Server-backed flags: archived sessions are shared across browsers. */
  archivedSessionIds: ReadonlySet<string>;
  onRestoreArchivedSession: (id: string) => void;
  uploadDestination: UploadDestination;
  onUploadDestinationChange: (value: UploadDestination) => void;
  onQuoteSelectionChange: (enabled: boolean) => void;
  onClose: () => void;
  onModelsChanged: () => void;
  onSessionReloaded: () => void;
  onProjectsChanged: () => void;
  onRegisterSettingsBack: (handler: () => boolean) => void;
}

function SectionIcon({ section }: { section: SettingsSection }) {
  const icons = {
    general: SlidersHorizontal,
    remote: GlobeLock,
    archived: Archive,
    models: Cpu,
    skills: Layers3,
    plugins: Plug,
    mcp: Server,
    subagents: Bot,
  };
  const Icon = icons[section];
  return <Icon size={16} strokeWidth={1.8} aria-hidden="true" />;
}

function NewTaskCwdSettings({ preference, save }: { preference: NewTaskCwdPreference; save: Props["onSaveNewTaskCwd"] }) {
  const { t } = useI18n();
  const [mode, setMode] = useState<NewTaskCwdMode>(preference.mode);
  const [cwd, setCwd] = useState(preference.cwd ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const submit = async () => {
    setBusy(true); setError(null); setSaved(false);
    try {
      let normalizedCwd: string | undefined;
      if (mode !== "follow-selection") {
        const response = await fetch("/api/cwd/validate", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd }) });
        const data = await response.json();
        if (!response.ok || typeof data.cwd !== "string") throw new Error(data.error || `HTTP ${response.status}`);
        normalizedCwd = data.cwd;
      }
      await save({ mode, cwd: normalizedCwd });
      setSaved(true);
    } catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  };
  return <section className="settings-form-section settings-form-section-stack">
    <label className="settings-form-label" htmlFor="settings-new-task-mode"><div><strong>{t("settings.newTaskCwd")}</strong><span>{t("settings.newTaskCwdDescription")}</span></div></label>
    <div className="settings-password-stack">
      <select id="settings-new-task-mode" value={mode} disabled={busy} onChange={event => { setMode(event.target.value as NewTaskCwdMode); setSaved(false); }}>
        <option value="follow-selection">{t("settings.newTaskCwdFollow")}</option>
        <option value="configured">{t("settings.newTaskCwdConfigured")}</option>
        <option value="configured-fallback">{t("settings.newTaskCwdFallback")}</option>
      </select>
      {mode !== "follow-selection" && <label><span>{t("settings.newTaskCwdPath")}</span><input value={cwd} disabled={busy} onChange={event => { setCwd(event.target.value); setSaved(false); }} /></label>}
      <button type="button" className="settings-text-action" disabled={busy} onClick={() => void submit()}>{t("settings.newTaskCwdSave")}</button>
      {saved && <span role="status">{t("settings.newTaskCwdSaved")}</span>}
      {error && <div className="settings-inline-error" role="alert">{t("settings.newTaskCwdError")}: {error}</div>}
    </div>
  </section>;
}

export function SettingsPage({
  newTaskCwdPreference,
  onSaveNewTaskCwd,
  cwd,
  sessionId,
  themePreference,
  onThemeChange,
  locale,
  supportedLocales,
  onLocaleChange,
  soundEnabled,
  onSoundToggle,
  tokenSpeedEnabled,
  onTokenSpeedToggle,
  sendKeyMode,
  onSendKeyModeChange,
  quoteSelectionEnabled,
  archivedSessionIds,
  onRestoreArchivedSession,
  uploadDestination,
  onUploadDestinationChange,
  onQuoteSelectionChange,
  onClose,
  onModelsChanged,
  onSessionReloaded,
  onProjectsChanged,
  onRegisterSettingsBack,
}: Props) {
  const { t } = useI18n();
  const [section, setSection] = useState<SettingsSection>("general");
  const [projects, setProjects] = useState<ProjectPreference[]>([]);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [restoringProjects, setRestoringProjects] = useState<Set<string>>(new Set());
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [modelsController, setModelsController] = useState<ModelsDraftController | null>(null);
  const [skillsController, setSkillsController] = useState<SettingsSectionController | null>(null);
  const [pluginsController, setPluginsController] = useState<SettingsSectionController | null>(null);
  const [remoteController, setRemoteController] = useState<RemoteDraftController | null>(null);
  const [discardDialogOpen, setDiscardDialogOpen] = useState(false);
  const [pendingExit, setPendingExit] = useState<(() => void) | null>(null);
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [cacheWarmingMode, setCacheWarmingMode] = useState<CacheWarmingMode | null>(null);
  const [queueModes, setQueueModes] = useState<QueueModes | null>(null);
  const [queueModesSaving, setQueueModesSaving] = useState(false);
  const [queueModesError, setQueueModesError] = useState<string | null>(null);
  const [queueModesReload, setQueueModesReload] = useState(0);
  const queueRequestRef = useRef(0);
  const [titlePreference, setTitlePreference] = useState<TitleGenerationPreference | null>(null);
  const [titleModels, setTitleModels] = useState<TitleGenerationModels | null>(null);
  const [titleOverride, setTitleOverride] = useState<TitleGenerationSelection | null>(null);
  const [titleLoading, setTitleLoading] = useState(true);
  const [titleSaving, setTitleSaving] = useState(false);
  const [titleError, setTitleError] = useState<string | null>(null);
  const [imageAutoResize, setImageAutoResize] = useState<boolean | null>(null);

  useEffect(() => {
    setThinkingExpanded(isThinkingExpandedByDefault());
  }, []);

  // Cache warming lives in pi's global settings, not in browser storage.
  useEffect(() => {
    let cancelled = false;
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    fetch(`/api/cache-warming${query}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { mode?: CacheWarmingMode } | null) => {
        if (!cancelled && data?.mode) setCacheWarmingMode(data.mode);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  useEffect(() => {
    let cancelled = false;
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    fetch(`/api/image-resize${query}`)
      .then((response) => (response.ok ? response.json() : null))
      .then((data: { enabled?: boolean } | null) => {
        if (!cancelled && typeof data?.enabled === "boolean") setImageAutoResize(data.enabled);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cwd]);

  useEffect(() => {
    const requestId = ++queueRequestRef.current;
    setQueueModes(null);
    setQueueModesSaving(false);
    setQueueModesError(null);
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    fetch(`/api/steering-settings${query}`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        const steeringMode = parseQueueMode(data?.steeringMode);
        const followUpMode = parseQueueMode(data?.followUpMode);
        if (!steeringMode || !followUpMode) throw new Error("Invalid queue modes");
        if (queueRequestRef.current === requestId) setQueueModes({ steeringMode, followUpMode });
      })
      .catch(() => {
        if (queueRequestRef.current === requestId) setQueueModesError("settings.queueModesLoadFailed");
      });
    return () => {
      queueRequestRef.current += 1;
    };
  }, [cwd, queueModesReload]);

  const handleQueueModeChange = useCallback(async (field: keyof QueueModes, mode: QueueMode) => {
    if (!queueModes || queueModesSaving || queueModes[field] === mode) return;
    const previous = queueModes;
    const requestId = queueRequestRef.current;
    setQueueModes({ ...previous, [field]: mode });
    setQueueModesSaving(true);
    setQueueModesError(null);
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    try {
      const response = await fetch(`/api/steering-settings${query}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [field]: mode }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const steeringMode = parseQueueMode(data?.steeringMode);
      const followUpMode = parseQueueMode(data?.followUpMode);
      if (!steeringMode || !followUpMode) throw new Error("Invalid queue modes");
      if (queueRequestRef.current === requestId) setQueueModes({ steeringMode, followUpMode });
    } catch {
      if (queueRequestRef.current === requestId) {
        setQueueModes(previous);
        setQueueModesError("settings.queueModesSaveFailed");
      }
    } finally {
      if (queueRequestRef.current === requestId) setQueueModesSaving(false);
    }
  }, [cwd, queueModes, queueModesSaving]);

  const handleCacheWarmingChange = useCallback((mode: CacheWarmingMode) => {
    setCacheWarmingMode(mode);
    // The route also applies the mode to live sessions, so no restart is needed.
    fetch("/api/cache-warming", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, cwd: cwd ?? undefined }),
    }).catch(() => {});
  }, [cwd]);

  // Session title generation keeps its preference server-side (no new config file).
  // The models are scoped to the active project, so both requests are loaded together.
  const loadTitleSettings = useCallback(async () => {
    setTitleLoading(true);
    setTitleError(null);
    try {
      const preferenceRequest = fetch("/api/title-generation-settings", { cache: "no-store" }).then(async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json() as { preference?: unknown };
        return normalizeTitlePreference(data?.preference);
      });
      const modelsRequest = cwd
        ? fetch(`/api/models?cwd=${encodeURIComponent(cwd)}`, { cache: "no-store" }).then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return await response.json() as TitleGenerationModels;
          })
        : Promise.resolve(null);
      const [preference, models] = await Promise.all([preferenceRequest, modelsRequest]);
      setTitlePreference(preference);
      setTitleModels(models);
      setTitleOverride(null);
    } catch (cause) {
      setTitleError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setTitleLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    void loadTitleSettings();
  }, [loadTitleSettings]);

  const titleSelection = titleOverride
    ?? (titlePreference ? selectionFromPreference(titlePreference) : null)
    ?? (titleModels ? defaultTitleSelection(titleModels) : null);
  const titleFollowSession = titlePreference === null && titleOverride === null;
  // A stored model outside the current scope stays visible and is never rewritten
  // until the user picks a replacement (which saves a complete new preference).
  const titleSelectionUnavailable = !titleFollowSession && titleSelection !== null && titleModels !== null && (
    !isTitleModelAvailable(titleModels, titleSelection.provider, titleSelection.modelId)
    || !titleThinkingLevelsFor(titleModels, titleSelection.provider, titleSelection.modelId).includes(titleSelection.thinkingLevel)
  );
  const titleProviderOptions = titleModels
    ? buildTitleProviderOptions(titleModels, titleSelection?.provider ?? null)
    : [];
  const titleModelOptions = titleModels && titleSelection
    ? buildTitleModelOptions(titleModels, titleSelection.provider, titleSelection.modelId)
    : [];
  const titleThinkingOptions = titleModels && titleSelection
    ? buildTitleThinkingOptions(titleModels, titleSelection.provider, titleSelection.modelId, titleSelection.thinkingLevel)
    : [];

  const saveTitleSelection = useCallback(async (selection: TitleGenerationSelection) => {
    setTitleOverride(selection);
    setTitleSaving(true);
    setTitleError(null);
    try {
      const response = await fetch("/api/title-generation-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preference: preferenceFromSelection(selection) }),
      });
      const data = await response.json().catch(() => null) as { preference?: unknown; error?: string } | null;
      if (!response.ok) throw new Error(data?.error ?? `HTTP ${response.status}`);
      setTitlePreference(normalizeTitlePreference(data?.preference) ?? preferenceFromSelection(selection));
      setTitleOverride(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      // loadTitleSettings() clears the error while running, so re-sync first and
      // surface the save failure afterwards or the message disappears.
      setTitleOverride(null);
      await loadTitleSettings();
      setTitleError(message);
    } finally {
      setTitleSaving(false);
    }
  }, [loadTitleSettings]);

  const resetTitleSelection = useCallback(async () => {
    setTitleSaving(true);
    setTitleError(null);
    try {
      const response = await fetch("/api/title-generation-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preference: null }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error ?? `HTTP ${response.status}`);
      }
      setTitlePreference(null);
      setTitleOverride(null);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setTitleOverride(null);
      await loadTitleSettings();
      setTitleError(message);
    } finally {
      setTitleSaving(false);
    }
  }, [loadTitleSettings]);

  const handleTitleProviderChange = useCallback((provider: string) => {
    if (!titleModels || !titleSelection) return;
    const next = changeTitleProvider(titleModels, titleSelection, provider);
    if (next) void saveTitleSelection(next);
  }, [saveTitleSelection, titleModels, titleSelection]);

  const handleTitleModelChange = useCallback((modelId: string) => {
    if (!titleModels || !titleSelection) return;
    void saveTitleSelection(changeTitleModel(titleModels, titleSelection, modelId));
  }, [saveTitleSelection, titleModels, titleSelection]);

  const handleTitleThinkingChange = useCallback((thinkingLevel: string) => {
    if (!titleSelection) return;
    void saveTitleSelection(changeTitleThinking(titleSelection, thinkingLevel));
  }, [saveTitleSelection, titleSelection]);

  const handleModelScopeChanged = useCallback(() => {
    onModelsChanged();
    // The title-model selector shares enabledModels with the model picker.
    // Refresh it after the scope route has flushed the new settings.
    void loadTitleSettings();
  }, [loadTitleSettings, onModelsChanged]);

  const handleImageAutoResizeChange = useCallback(() => {
    if (imageAutoResize === null) return;
    const enabled = !imageAutoResize;
    setImageAutoResize(enabled);
    fetch("/api/image-resize", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled, cwd: cwd ?? undefined }),
    }).then((response) => {
      if (!response.ok) setImageAutoResize(!enabled);
    }).catch(() => setImageAutoResize(!enabled));
  }, [cwd, imageAutoResize]);

  const close = useCallback(() => {
    onModelsChanged();
    onClose();
  }, [onClose, onModelsChanged]);

  // One exit-request path: every Settings close/navigation action goes through
  // here so unsaved custom model drafts are never lost silently.
  const requestCloseOrNavigate = useCallback((action: () => void) => {
    if (modelsController?.dirty || remoteController?.dirty) {
      setPendingExit(() => action);
      setDiscardDialogOpen(true);
    } else {
      action();
    }
  }, [modelsController, remoteController]);

  const handleDiscardConfirm = useCallback(() => {
    const action = pendingExit;
    setDiscardDialogOpen(false);
    setPendingExit(null);
    setModelsController(null);
    setRemoteController(null);
    modelsController?.discard();
    remoteController?.discard();
    action?.();
  }, [modelsController, pendingExit, remoteController]);

  const activeController = section === "models"
    ? modelsController
    : section === "skills"
      ? skillsController
      : section === "plugins"
        ? pluginsController
        : section === "remote"
          ? remoteController
          : null;

  useEffect(() => {
    closeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (discardDialogOpen) return; // native <dialog> handles its own Escape
      if (activeController?.handleBack()) return;
      requestCloseOrNavigate(close);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeController, close, discardDialogOpen, requestCloseOrNavigate]);

  const handleSettingsBack = useCallback((): boolean => {
    if (activeController?.handleBack()) return true;
    if (modelsController?.dirty || remoteController?.dirty) {
      setPendingExit(() => close);
      setDiscardDialogOpen(true);
      return true;
    }
    return false;
  }, [activeController, close, modelsController, remoteController]);

  useEffect(() => {
    onRegisterSettingsBack(handleSettingsBack);
  }, [onRegisterSettingsBack, handleSettingsBack]);

  const loadProjects = useCallback(async (clearError = true) => {
    setProjectsLoading(true);
    if (clearError) setProjectsError(null);
    try {
      const [projectData, sessionData] = await Promise.all([
        fetchJsonCached<{ projects: ProjectPreference[] }>("/api/projects"),
        tryFetchJsonCached<{ sessions: SessionInfo[] }>("/api/sessions"),
      ]);
      setProjects(projectData.projects);
      // The archived list is a client-side join, so a failed session read still
      // renders archived projects instead of blanking the page.
      if (sessionData) setSessions(sessionData.sessions);
    } catch (cause) {
      setProjectsError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setProjectsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section === "archived") void loadProjects();
  }, [loadProjects, section]);

  const restoreProject = useCallback(async (path: string) => {
    if (restoringProjects.has(path)) return;
    setRestoringProjects((current) => new Set(current).add(path));
    setProjectsError(null);
    try {
      const response = await fetch("/api/projects", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, update: { archived: false } }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setProjects((current) => current.map((project) => project.path === path ? { ...project, archived: false } : project));
      onProjectsChanged();
    } catch (cause) {
      setProjectsError(cause instanceof Error ? cause.message : String(cause));
      void loadProjects(false);
    } finally {
      setRestoringProjects((current) => {
        const next = new Set(current);
        next.delete(path);
        return next;
      });
    }
  }, [loadProjects, onProjectsChanged, restoringProjects]);

  const restoreSession = useCallback((id: string) => {
    if (!archivedSessionIds.has(id)) return;
    onRestoreArchivedSession(id);
    onProjectsChanged();
  }, [archivedSessionIds, onProjectsChanged, onRestoreArchivedSession]);

  const sections: { id: SettingsSection; label: string; disabled: boolean }[] = [
    { id: "general", label: t("settings.general"), disabled: false },
    { id: "archived", label: t("sidebar.archived"), disabled: false },
    { id: "models", label: t("common.models"), disabled: false },
    { id: "skills", label: t("common.skills"), disabled: !cwd },
    { id: "plugins", label: t("common.plugins"), disabled: !cwd },
    { id: "mcp", label: t("common.mcp"), disabled: !cwd },
    { id: "subagents", label: t("common.subagents"), disabled: !cwd },
    { id: "remote", label: t("remote.nav"), disabled: false },
  ];

  let content: ReactNode;
  if (section === "general") {
    const themes: { id: ThemePreference; label: string; Icon: typeof Sun }[] = [
      { id: "light", label: t("settings.themeLight"), Icon: Sun },
      { id: "dark", label: t("settings.themeDark"), Icon: Moon },
      { id: "auto", label: t("settings.themeSystem"), Icon: Monitor },
    ];
    content = (
      <div className="settings-form-page">
        <div className="settings-form-heading">
          <SlidersHorizontal size={18} aria-hidden="true" />
          <div><h3>{t("settings.general")}</h3><p>{t("settings.generalDescription")}</p></div>
        </div>
        <NewTaskCwdSettings key={`${newTaskCwdPreference.mode}:${newTaskCwdPreference.cwd ?? ""}`} preference={newTaskCwdPreference} save={onSaveNewTaskCwd} />
        <section className="settings-form-section">
          <div className="settings-form-label"><Sun size={16} aria-hidden="true" /><div><strong>{t("settings.appearance")}</strong><span>{t("settings.appearanceDescription")}</span></div></div>
          <div className="settings-segmented" role="radiogroup" aria-label={t("settings.appearance")}>
            {themes.map(({ id, label, Icon }) => (
              <button key={id} type="button" role="radio" aria-checked={themePreference === id} data-active={themePreference === id} onClick={() => onThemeChange(id)}>
                <Icon size={15} aria-hidden="true" /><span>{label}</span>
              </button>
            ))}
          </div>
        </section>
        <section className="settings-form-section">
          <label className="settings-form-label" htmlFor="settings-language"><Languages size={16} aria-hidden="true" /><div><strong>{t("common.language")}</strong><span>{t("settings.languageDescription")}</span></div></label>
          <select id="settings-language" value={locale} onChange={(event) => onLocaleChange(event.target.value as Locale)}>
            {supportedLocales.map((plugin) => <option key={plugin.id} value={plugin.id}>{plugin.label}</option>)}
          </select>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><Bell size={16} aria-hidden="true" /><div><strong>{t("settings.completionSound")}</strong><span>{t("settings.completionSoundDescription")}</span></div></div>
          <button className="settings-switch" type="button" role="switch" aria-checked={soundEnabled} onClick={onSoundToggle} title={t("settings.completionSound")}>
            <span /><Volume2 size={15} aria-hidden="true" />
          </button>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><Gauge size={16} aria-hidden="true" /><div><strong>{t("settings.tokenSpeed")}</strong><span>{t("settings.tokenSpeedDescription")}</span></div></div>
          <button className="settings-switch" type="button" role="switch" aria-checked={tokenSpeedEnabled} onClick={onTokenSpeedToggle} title={t("settings.tokenSpeed")}>
            <span /><Gauge size={15} aria-hidden="true" />
          </button>
        </section>
        <section className="settings-form-section">
          <label className="settings-form-label" htmlFor="settings-send-key"><div><strong>{t("settings.sendKey")}</strong><span>{t("settings.sendKeyDescription")}</span></div></label>
          <select id="settings-send-key" value={sendKeyMode} onChange={(event) => onSendKeyModeChange(event.target.value as SendKeyMode)}>
            <option value="enter">{t("settings.sendKeyEnter")}</option>
            <option value="ctrl-enter">{t("settings.sendKeyCtrlEnter")}</option>
          </select>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><Brain size={16} aria-hidden="true" /><div><strong>{t("settings.thinkingDisplay")}</strong><span>{t("settings.thinkingDisplayDescription")}</span></div></div>
          <button className="settings-switch" type="button" role="switch" aria-checked={thinkingExpanded} onClick={() => {
            const next = !thinkingExpanded;
            setThinkingExpandedByDefault(next);
            setThinkingExpanded(next);
          }} title={t("settings.thinkingExpandedDefault")}>
            <span /><Brain size={15} aria-hidden="true" />
          </button>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><ThermometerSun size={16} aria-hidden="true" /><div><strong>{t("settings.cacheWarming")}</strong><span>{t("settings.cacheWarmingDescription")}</span></div></div>
          <div className="settings-segmented" role="radiogroup" aria-label={t("settings.cacheWarming")}>
            {CACHE_WARMING_OPTIONS.map((mode) => (
              <button key={mode} type="button" role="radio" aria-checked={cacheWarmingMode === mode} data-active={cacheWarmingMode === mode} onClick={() => handleCacheWarmingChange(mode)}>
                <span>{t(CACHE_WARMING_LABELS[mode])}</span>
              </button>
            ))}
          </div>
        </section>
        <section className="settings-form-section settings-form-section-stack">
          <div className="settings-form-label">
            <MessageSquare size={16} aria-hidden="true" />
            <div><strong>{t("settings.chat")}</strong><span>{t("settings.queueModesDescription")}</span></div>
          </div>
          {QUEUE_MODE_FIELDS.map(({ field, label, description }) => (
            <div key={field} className="settings-password-stack settings-queue-mode-row">
              <div className="settings-form-label"><div><strong>{t(label)}</strong><span>{t(description)}</span></div></div>
              <div className="settings-segmented" role="radiogroup" aria-label={t(label)} aria-busy={queueModesSaving}>
                {QUEUE_MODE_OPTIONS.map((mode) => (
                  <button key={mode} type="button" role="radio" aria-checked={queueModes?.[field] === mode} data-active={queueModes?.[field] === mode} disabled={!queueModes || queueModesSaving} onClick={() => void handleQueueModeChange(field, mode)}>
                    <span>{t(mode === "all" ? "settings.queueModeAll" : "settings.queueModeOneAtATime")}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {queueModesError && (
            <div className="settings-inline-error" role="alert">
              {t(queueModesError)}
              <button type="button" className="settings-text-action" onClick={() => setQueueModesReload((value) => value + 1)}>{t("settings.queueModesRetry")}</button>
            </div>
          )}
        </section>
        <section className="settings-form-section settings-form-section-stack">
          <div className="settings-form-label">
            <Sparkles size={16} aria-hidden="true" />
            <div><strong>{t("settings.titleGeneration")}</strong><span>{t("settings.titleGenerationDescription")}</span></div>
          </div>
          {titleLoading ? (
            <span className="settings-status">{t("sidebar.loading")}</span>
          ) : (
            <>
              <div className="settings-password-stack">
                <label>
                  <span>{t("settings.titleGenerationProvider")}</span>
                  <select
                    value={titleSelection?.provider ?? ""}
                    disabled={!titleModels || titleSaving}
                    onChange={(event) => handleTitleProviderChange(event.target.value)}
                  >
                    {titleProviderOptions.map((option) => (
                      <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t("settings.titleGenerationModel")}</span>
                  <select
                    value={titleSelection?.modelId ?? ""}
                    disabled={!titleModels || titleSaving || titleModelOptions.length === 0}
                    onChange={(event) => handleTitleModelChange(event.target.value)}
                  >
                    {titleModelOptions.map((option) => (
                      <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t("settings.titleGenerationThinking")}</span>
                  <select
                    value={titleSelection?.thinkingLevel ?? ""}
                    disabled={!titleModels || titleSaving || titleThinkingOptions.length === 0}
                    onChange={(event) => handleTitleThinkingChange(event.target.value)}
                  >
                    {titleThinkingOptions.map((option) => (
                      <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="settings-form-actions">
                <button
                  type="button"
                  className="settings-secondary-button"
                  aria-pressed={titleFollowSession}
                  disabled={titleSaving}
                  onClick={() => void resetTitleSelection()}
                >
                  {t("settings.titleGenerationFollowSession")}
                </button>
              </div>
              {!cwd && <span className="settings-status">{t("settings.titleGenerationProjectRequired")}</span>}
              {cwd && titleModels && titleModels.modelList.length === 0 && (
                <span className="settings-status">{t("settings.titleGenerationNoModels")}</span>
              )}
              {titleFollowSession && <span className="settings-status">{t("settings.titleGenerationFollowing")}</span>}
              {titleSelectionUnavailable && (
                <div className="settings-inline-error" role="alert">{t("settings.titleGenerationUnavailable")}</div>
              )}
            </>
          )}
          {titleError && (
            <div className="settings-inline-error" role="alert">
              {titleError}
              <button type="button" className="settings-text-action" onClick={() => void loadTitleSettings()}>{t("settings.titleGenerationRetry")}</button>
            </div>
          )}
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><Image size={16} aria-hidden="true" /><div><strong>{t("settings.imageAutoResize")}</strong><span>{t("settings.imageAutoResizeDescription")}</span></div></div>
          <button className="settings-switch" type="button" role="switch" aria-checked={imageAutoResize === true} onClick={handleImageAutoResizeChange} title={t("settings.imageAutoResize")}>
            <span /><Image size={15} aria-hidden="true" />
          </button>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><MessageSquare size={16} aria-hidden="true" /><div><strong>{t("settings.chat")}</strong><span>{t("settings.quoteSelection")}</span></div></div>
          <button className="settings-switch" type="button" role="switch" aria-checked={quoteSelectionEnabled} onClick={() => onQuoteSelectionChange(!quoteSelectionEnabled)} title={t("settings.quoteSelection")}>
            <span /><MessageSquare size={15} aria-hidden="true" />
          </button>
        </section>
        <section className="settings-form-section">
          <label className="settings-form-label" htmlFor="settings-upload-destination"><Upload size={16} aria-hidden="true" /><div><strong>{t("settings.uploadDestination")}</strong><span>{t("settings.uploadDestinationDescription")} {t("i18n.default")}: {t("settings.uploadDestination_temp")}.</span></div></label>
          <select
            id="settings-upload-destination"
            value={uploadDestination}
            onChange={(event) => onUploadDestinationChange(parseUploadDestination(event.target.value) ?? "temp")}
          >
            {UPLOAD_DESTINATIONS.map((destination) => (
              <option key={destination} value={destination}>{t(`settings.uploadDestination_${destination}`)}</option>
            ))}
          </select>
        </section>
        <section className="settings-form-section">
          <div className="settings-form-label"><Info size={16} aria-hidden="true" /><div><strong>{t("settings.about")}</strong><span>{t("settings.aboutVersion", { web: process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0", pi: process.env.NEXT_PUBLIC_PI_VERSION ?? "0.0.0" })}</span></div></div>
        </section>
      </div>
    );
  } else if (section === "archived") {
    const archivedProjects = projects.filter((project) => project.archived && !project.removed);
    const archivedSessions = sessions.filter((session) => archivedSessionIds.has(session.id) && session.sessionRole !== "subagent");
    const archivedEmpty = archivedProjects.length === 0 && archivedSessions.length === 0;
    content = (
      <div className="settings-form-page">
        <div className="settings-form-heading"><Archive size={18} aria-hidden="true" /><div><h3>{t("sidebar.archived")}</h3><p>{t("settings.archivedEmptyDescription")}</p></div></div>
        {projectsLoading ? (
          <div className="settings-page-empty"><span>{t("sidebar.loading")}</span></div>
        ) : archivedEmpty ? (
          <div className="settings-page-empty"><Archive size={20} aria-hidden="true" /><strong>{t("sidebar.noArchivedProjects")}</strong><span>{t("settings.archivedEmptyDescription")}</span></div>
        ) : (
          <>
            {archivedProjects.length > 0 && (
              <section className="settings-archived-group">
                <h4 className="settings-archived-group-title">
                  {t("sidebar.archivedProjects")}
                  <span className="settings-archived-count">{archivedProjects.length}</span>
                </h4>
                <div className="settings-archived-list">
                  {archivedProjects.map((project) => {
                    const name = project.name ?? project.path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? project.path;
                    return (
                      <div className="settings-archived-row" key={project.path}>
                        <div className="settings-archived-item">
                          <strong title={name}>{name}</strong>
                          <span title={project.path}>{project.path}</span>
                        </div>
                        <button
                          type="button"
                          className="settings-archived-action"
                          disabled={restoringProjects.has(project.path)}
                          aria-label={`${t("sidebar.restoreProject")}: ${name}`}
                          onClick={() => void restoreProject(project.path)}
                        >
                          <ArchiveRestore size={14} aria-hidden="true" />{t("sidebar.restoreProject")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
            {archivedSessions.length > 0 && (
              <section className="settings-archived-group">
                <h4 className="settings-archived-group-title">
                  {t("sidebar.archivedSessions")}
                  <span className="settings-archived-count">{archivedSessions.length}</span>
                </h4>
                <div className="settings-archived-list">
                  {archivedSessions.map((session) => {
                    const title = sidebarSessionTitle(session);
                    return (
                      <div className="settings-archived-row" key={session.id}>
                        <div className="settings-archived-item">
                          <strong title={title}>{title}</strong>
                          <span title={session.cwd}>{session.cwd}</span>
                        </div>
                        <span className="settings-archived-meta">{formatRelativeTime(session.modified, locale)}</span>
                        <button
                          type="button"
                          className="settings-archived-action"
                          aria-label={`${t("sidebar.restoreSession")}: ${title}`}
                          onClick={() => restoreSession(session.id)}
                        >
                          <ArchiveRestore size={14} aria-hidden="true" />{t("sidebar.restoreSession")}
                        </button>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
        {projectsError && <div className="settings-inline-error" role="alert">{projectsError}</div>}
      </div>
    );
  } else if (section === "models") {
    content = (
      <div className="settings-models-stack">
        <ModelScopePanel cwd={cwd} onChanged={handleModelScopeChanged} />
        <ModelsConfig onControllerChange={setModelsController} />
      </div>
    );
  } else if (section === "remote") {
    content = <RemoteAccessConfig onControllerChange={setRemoteController} />;
  } else if (!cwd) {
    content = (
      <div className="settings-page-empty">
        <SectionIcon section={section} />
        <strong>{t("settings.projectRequired")}</strong>
        <span>{t("settings.projectRequiredDescription")}</span>
      </div>
    );
  } else if (section === "mcp") {
    content = <McpSettings cwd={cwd} onReloaded={onSessionReloaded} />;
  } else if (section === "skills") {
    content = <SkillsConfig cwd={cwd} onControllerChange={setSkillsController} />;
  } else if (section === "subagents") {
    content = <SubagentsConfig cwd={cwd} sessionId={sessionId} onReloaded={onSessionReloaded} />;
  } else {
    content = (
      <PluginsConfig
        cwd={cwd}
        sessionId={sessionId}
        onReloaded={onSessionReloaded}
        onControllerChange={setPluginsController}
      />
    );
  }

  return createPortal(
    <div
      className="settings-page-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-page-title"
      onMouseDown={(event) => { if (event.target === event.currentTarget) requestCloseOrNavigate(close); }}
    >
      <div className="settings-page-shell">
        <header className="settings-page-header">
          <h2 id="settings-page-title">{t("common.settings")}</h2>
          <div className="settings-page-header-actions">
            <button
              ref={closeButtonRef}
              type="button"
              className="settings-page-header-close"
              onClick={() => requestCloseOrNavigate(close)}
              aria-label={t("i18n.close")}
              title={t("i18n.close")}
            >
              <X size={17} aria-hidden="true" />
            </button>
          </div>
        </header>
        <div className="settings-page-layout">
          <nav
            className="settings-page-nav"
            aria-label={t("settings.categories")}
            data-hidden-mobile={activeController?.mobileDetailOpen ? "true" : undefined}
          >
            {sections.map((item) => (
              <button
                key={item.id}
                type="button"
                data-active={section === item.id}
                disabled={item.disabled}
                title={item.disabled ? t("settings.selectProjectFirst") : item.label}
                onClick={() => requestCloseOrNavigate(() => setSection(item.id))}
              >
                <SectionIcon section={item.id} />
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
          <main className="settings-page-content">{content}</main>
        </div>
      </div>
      {discardDialogOpen && (
        <DialogShell
          size="confirm"
          title={t("models.unsavedChanges")}
          ariaLabel={t("models.keepEditing")}
          onClose={() => setDiscardDialogOpen(false)}
          backdropDismissible={false}
          footer={(
            <>
              <button type="button" className="codex-dialog-button" onClick={() => setDiscardDialogOpen(false)}>{t("models.keepEditing")}</button>
              <button type="button" className="codex-dialog-button" data-variant="danger" onClick={handleDiscardConfirm}>{t("models.discard")}</button>
            </>
          )}
        >
          <p className="codex-dialog-copy">{t("models.discardChangesDescription")}</p>
        </DialogShell>
      )}
    </div>,
    document.body,
  );
}
