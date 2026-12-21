"use client";

import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Archive, ArrowDown, ArrowUp, ChevronRight, ChevronsUp, Copy, Ellipsis, Folder, FolderPlus, ListMinus, LoaderCircle, MessageSquare, PanelLeft, Pencil, Pin, PinOff, Plus, RefreshCw, Search, Star, StarOff, Tags, Trash2, X } from "lucide-react";
import { useI18n } from "@/hooks/useI18n";
import { formatRelativeTime } from "@/lib/i18n/format";
import { sessionIdsToArchive } from "@/lib/sidebar-archive-all";
import { fetchJsonCached } from "@/lib/api-cache";
import { filterProjectSessions, matchesSidebarQuery, sidebarProjectName, sidebarSessionTitle } from "@/lib/codex-sidebar-search";
import type { ProjectPreference } from "@/lib/project-registry";
import { DEFAULT_RECENT_PROJECT_LABEL_MODE, RECENT_PROJECT_LABEL_STORAGE_KEY, nextRecentProjectLabelMode, parseRecentProjectLabelMode, planRecentProjectHeading, type RecentProjectLabelMode } from "@/lib/project-label";
import { assignGroups, filterProjectsByGroup, groupIdsFor, GROUP_ID_PATTERN, isInGroup, MAX_PROJECT_GROUPS, nextGroupId, projectGroupCounts, removeGroup, type ProjectGroup, type ProjectGroups } from "@/lib/project-groups";
import { discloseProjectSessions, PROJECT_SESSION_INCREMENT, PROJECT_SESSION_INITIAL_LIMIT } from "@/lib/project-session-disclosure";
import { buildRecentProjectGroups, filterRecentProjectGroups, pruneHiddenRecentSessions, readHiddenRecentSessions, writeHiddenRecentSessions } from "@/lib/recent-sessions";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { activeSessionRoots } from "@/lib/session-relations";
import type { SessionInfo } from "@/lib/types";
import { DirectoryPicker } from "./DirectoryPicker";
import { DialogShell } from "./DialogShell";
import { GitChangesPanel } from "./GitChangesPanel";
import { ProjectGroupTabs } from "./ProjectGroupTabs";

interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string) => void;
  onNewTaskRequest?: (selectedCwd: string | null, firstProjectCwd: string | null) => void;
  hasNewTaskCwd?: boolean;
  initialSessionId?: string | null;
  /** Session flags are server-backed so every browser agrees on them. */
  starredIds: ReadonlySet<string>;
  archivedIds: ReadonlySet<string>;
  pinnedRecentIds: ReadonlySet<string>;
  onSetStarred: (id: string, value: boolean) => void;
  onSetArchived: (ids: string | string[], value: boolean) => void;
  onSetPinnedRecent: (id: string, value: boolean) => void;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  gitRefreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot?: string | null) => void;
  onBackgroundTaskDone?: () => void;
  onRunningSessionIdsChange?: (ids: Set<string>) => void;
  attentionSessionIds?: ReadonlySet<string>;
  onToggleSidebar?: () => void;
  onOpenFile?: (filePath: string, fileName: string, options?: { sourceSessionId?: string | null; modeHint?: "diff" }) => void;
}

interface ProjectView extends ProjectPreference {
  sessions: SessionInfo[];
  latestModified: string;
}

interface WorktreeEntry {
  path: string;
  branch: string | null;
  isMain: boolean;
}

type QuickResult =
  | { type: "project"; project: ProjectView }
  | { type: "session"; session: SessionInfo; project: ProjectView };

const ACTIVE_GROUP_STORAGE_KEY = "pi-web:active-project-group";
const COLLAPSED_STORAGE_KEY = "pi-web:collapsed-projects";
const PROJECT_DISCLOSURE_INITIALIZED_KEY = "pi-web:project-disclosure-initialized";
const UNREAD_STORAGE_KEY = "pi-web:unread-session-ids";
const RECENT_OPEN_STORAGE_KEY = "pi-web:recent-open";
const PROJECTS_OPEN_STORAGE_KEY = "pi-web:projects-open";
const STARRED_OPEN_STORAGE_KEY = "pi-web:starred-open";
// The running-events SSE is the fast path. These bound how long a dropped or
// half-open stream can freeze the sidebar's running spinner.
const RUNNING_EVENTS_RECONNECT_MS = 2_000;
const RUNNING_EVENTS_RETRY_MAX_MS = 10_000;
const RUNNING_SNAPSHOT_POLL_MS = 2_500;
/** The route pushes a snapshot every 30s; silence past this means a dead socket. */
const RUNNING_EVENTS_STALE_MS = 90_000;

function readActiveGroup(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const id = localStorage.getItem(ACTIVE_GROUP_STORAGE_KEY);
    return id && GROUP_ID_PATTERN.test(id) ? id : null;
  } catch { return null; }
}

function readStringSet(key: string): Set<string> {
  if (typeof window === "undefined") return new Set();
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(value)
      ? new Set(value.filter((item): item is string => typeof item === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function writeStringSet(key: string, values: Set<string>): void {
  try {
    if (values.size) localStorage.setItem(key, JSON.stringify([...values]));
    else localStorage.removeItem(key);
  } catch {
    // Browser storage is best-effort.
  }
}

function hasStorageValue(key: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(key) !== null;
  } catch {
    return false;
  }
}

function readSectionOpen(key: string): boolean {
  if (typeof window === "undefined") return true;
  try {
    const value = localStorage.getItem(key);
    return value === null ? true : value === "1";
  } catch {
    return true;
  }
}

function readRecentOpen(): boolean {
  return readSectionOpen(RECENT_OPEN_STORAGE_KEY);
}

function readProjectsOpen(): boolean {
  return readSectionOpen(PROJECTS_OPEN_STORAGE_KEY);
}

function readStarredOpen(): boolean {
  return readSectionOpen(STARRED_OPEN_STORAGE_KEY);
}

function projectName(path: string): string {
  return sidebarProjectName(path);
}

function sessionTitle(session: SessionInfo): string {
  return sidebarSessionTitle(session);
}

function newDraftId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

const IconButton = forwardRef<HTMLButtonElement, {
  label: string;
  title?: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  disabled?: boolean;
  busy?: boolean;
}>(function IconButton({ label, title, onClick, children, disabled, busy }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      className="codex-sidebar-icon-button"
      aria-label={label}
      title={title ?? label}
      aria-busy={busy || undefined}
      disabled={disabled || busy}
      onClick={onClick}
    >
      {children}
    </button>
  );
});

function Chevron({ open }: { open: boolean }) {
  return <ChevronRight className="codex-sidebar-chevron" data-open={open} size={14} strokeWidth={2} aria-hidden="true" />;
}

function FolderIcon() {
  return <Folder size={15} strokeWidth={1.8} aria-hidden="true" />;
}

const MAX_VISIBLE_TAGS = 2;

/** Order two ids without the locale/ICU dependence of localeCompare. */
const compareIds = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

function sortGroupsByOrder(groups: readonly ProjectGroup[]): ProjectGroup[] {
  return [...groups].sort((left, right) => left.order - right.order || compareIds(left.id, right.id));
}

/** A queued group write, expressed as an intent so it rebases on the server state. */
type GroupOp =
  | { kind: "replace-groups"; next: (groups: ProjectGroup[]) => ProjectGroup[] }
  | { kind: "delete-group"; id: string }
  | { kind: "set-tags"; path: string; next: (ids: string[]) => string[] };

function applyGroupOp(state: ProjectGroups, op: GroupOp): ProjectGroups {
  if (op.kind === "replace-groups") return { groups: op.next(state.groups), members: state.members };
  if (op.kind === "delete-group") return removeGroup(state.groups, state.members, op.id);
  return { groups: state.groups, members: assignGroups(state.members, op.path, op.next(groupIdsFor(state.members, op.path))) };
}

/** Request body for one intent, always computed from the last confirmed state. */
function groupRequestFor(state: ProjectGroups, op: GroupOp): { url: string; init: RequestInit } {
  if (op.kind === "replace-groups") {
    return {
      url: "/api/project-groups",
      init: {
        method: "PUT", headers: { "Content-Type": "application/json" },
        // The server refuses a replace based on a list that changed meanwhile.
        body: JSON.stringify({ groups: op.next(state.groups), expectedGroupIds: state.groups.map((group) => group.id) }),
      },
    };
  }
  if (op.kind === "delete-group") {
    return { url: `/api/project-groups?id=${encodeURIComponent(op.id)}`, init: { method: "DELETE" } };
  }
  return {
    url: "/api/project-groups",
    init: {
      method: "PATCH", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: op.path, groupIds: op.next(groupIdsFor(state.members, op.path)) }),
    },
  };
}

function reorderGroups(groups: readonly ProjectGroup[], id: string, direction: "left" | "right"): ProjectGroup[] | null {
  const sorted = sortGroupsByOrder(groups);
  const from = sorted.findIndex((group) => group.id === id);
  const to = from + (direction === "left" ? -1 : 1);
  if (from < 0 || to < 0 || to >= sorted.length) return null;
  const [moved] = sorted.splice(from, 1);
  sorted.splice(to, 0, moved);
  return sorted.map((group, order) => ({ ...group, order }));
}

/** Groups a project is tagged with, in tab order. */
function projectTagGroups(groups: readonly ProjectGroup[], members: Record<string, string[]>, path: string): ProjectGroup[] {
  const ids = groupIdsFor(members, path);
  if (ids.length === 0) return [];
  return sortGroupsByOrder(groups).filter((group) => ids.includes(group.id));
}

/** Compact label chips for a project row: the first two tags plus a +N badge. */
function ProjectTagChips({ tags }: { tags: ProjectGroup[] }) {
  if (tags.length === 0) return null;
  const overflow = tags.length - MAX_VISIBLE_TAGS;
  // Duplicate group names are allowed, so the id is the key.
  return (
    <span className="codex-project-tags" title={tags.map((tag) => tag.name).join(" · ")}>
      {tags.slice(0, MAX_VISIBLE_TAGS).map((tag) => (
        <span key={tag.id} className="codex-project-tag">{tag.name}</span>
      ))}
      {overflow > 0 && <span className="codex-project-tag" data-overflow="true">+{overflow}</span>}
    </span>
  );
}

export function CodexSidebar({
  selectedSessionId,
  onSelectSession,
  onNewSession,
  onNewTaskRequest,
  hasNewTaskCwd = false,
  initialSessionId,
  starredIds,
  archivedIds,
  pinnedRecentIds,
  onSetStarred,
  onSetArchived,
  onSetPinnedRecent,
  skipInitialProjectSelection,
  onInitialRestoreDone,
  refreshKey,
  gitRefreshKey,
  onSessionDeleted,
  selectedCwd: selectedCwdProp,
  onCwdChange,
  onBackgroundTaskDone,
  onRunningSessionIdsChange,
  attentionSessionIds,
  onToggleSidebar,
  onOpenFile,
}: Props) {
  const { t, locale } = useI18n();
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [preferences, setPreferences] = useState<ProjectPreference[]>([]);
  const [groups, setGroups] = useState<ProjectGroup[]>([]);
  const [members, setMembers] = useState<Record<string, string[]>>({});
  // Hydration-safe: the server cannot read localStorage, so the first client
  // render must agree with it (null = 全部). The mount effect then applies the
  // saved tab. Reading storage in the initializer made hydration keep the
  // server's `aria-selected` on 全部 while the group tab was also selected.
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const activeGroupInitializedRef = useRef(false);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupError, setGroupError] = useState<string | null>(null);
  const groupMutationRef = useRef(false);
  const groupRevisionRef = useRef(0);
  // Mirrors the rendered group state so a queued toggle can build on the
  // previous optimistic write instead of a stale render closure.
  const groupStateRef = useRef<ProjectGroups>({ groups: [], members: {} });
  // Last state the server confirmed; queued intents replay on top of it.
  const serverGroupStateRef = useRef<ProjectGroups>({ groups: [], members: {} });
  const groupOpsRef = useRef<GroupOp[]>([]);
  const groupProcessingRef = useRef(false);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [searchCollapseOverride, setSearchCollapseOverride] = useState(false);
  useEffect(() => { setSearchCollapseOverride(false); }, [filter]);
  const [projectLimits, setProjectLimits] = useState<Record<string, number>>({});
  const updateFilter = useCallback((value: string) => {
    setFilter(value);
    setProjectLimits({});
  }, []);
  const [projectSearchOpen, setProjectSearchOpen] = useState(false);
  const [quickQuery, setQuickQuery] = useState("");
  const [quickActiveIndex, setQuickActiveIndex] = useState(0);
  const [directoryPickerOpen, setDirectoryPickerOpen] = useState(false);
  const [directoryError, setDirectoryError] = useState<string | null>(null);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readStringSet(COLLAPSED_STORAGE_KEY));
  const [runningIds, setRunningIds] = useState<Set<string>>(new Set());
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => readStringSet(UNREAD_STORAGE_KEY));
  const [hiddenRecentAt, setHiddenRecentAt] = useState(readHiddenRecentSessions);
  const [menuProject, setMenuProject] = useState<{ path: string; left: number; top: number } | null>(null);
  const [renamingProject, setRenamingProject] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [draggedProject, setDraggedProject] = useState<string | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeEntry[]>([]);
  const [worktreeProjectRoot, setWorktreeProjectRoot] = useState<string | null>(null);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [recentOpen, setRecentOpen] = useState(readRecentOpen);
  const [recentLabelMode, setRecentLabelMode] = useState<RecentProjectLabelMode>(DEFAULT_RECENT_PROJECT_LABEL_MODE);
  const recentLabelInitializedRef = useRef(false);
  const recentLabelPendingRef = useRef<RecentProjectLabelMode | null>(null);
  const [projectsOpen, setProjectsOpen] = useState(readProjectsOpen);
  const [starredOpen, setStarredOpen] = useState(readStarredOpen);
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [pendingConfirmation, setPendingConfirmation] = useState<{ type: "worktree"; path: string } | null>(null);
  const [newBranch, setNewBranch] = useState("");
  const projectElementsRef = useRef(new Map<string, HTMLDivElement>());
  const disclosureFocusRef = useRef<{ project: string; sessionId?: string } | null>(null);
  const previousRunningRef = useRef<Set<string> | null>(null);
  const previousRawRunningRef = useRef<Set<string> | null>(null);
  const restoredRef = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const quickDialogRef = useRef<HTMLDialogElement>(null);
  const projectSearchInputRef = useRef<HTMLInputElement>(null);
  const quickInputRef = useRef<HTMLInputElement>(null);
  const quickPreviousFocusRef = useRef<HTMLElement | null>(null);
  const loadDataInFlightRef = useRef<Promise<void> | null>(null);
  const loadDataQueuedRef = useRef(false);
  const loadDataForceQueuedRef = useRef(false);
  const projectDisclosureInitializedRef = useRef(
    hasStorageValue(PROJECT_DISCLOSURE_INITIALIZED_KEY)
      || hasStorageValue(COLLAPSED_STORAGE_KEY),
  );
  const collapseDefaultsInitializedRef = useRef(false);

  const fetchData = useCallback(async (force: boolean) => {
    // Revalidating reads: the shell asks for this list from several places, and
    // an unchanged catalogue comes back as 304 instead of megabytes of JSON.
    const groupRevision = groupRevisionRef.current;
    const [sessionData, projectData, groupData] = await Promise.all([
      fetchJsonCached<{ sessions: SessionInfo[]; runningSessionIds?: string[] }>(
        // `?force=1` makes the server rescan, while the ETag still lets an
        // unchanged catalogue come back as a bodyless 304.
        force ? "/api/sessions?force=1" : "/api/sessions",
        { cacheKey: "/api/sessions" },
      ),
      fetchJsonCached<{ projects: ProjectPreference[] }>("/api/projects"),
      // A group failure must not take the session/project catalogue down with it.
      fetch("/api/project-groups", { cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.json() as Promise<ProjectGroups>;
        })
        .catch(() => null),
    ]);
    if (groupData === null) {
      setGroupError("sidebar.groupLoadFailed");
    } else if (!groupMutationRef.current && groupRevision === groupRevisionRef.current) {
      setGroupError(null);
      serverGroupStateRef.current = groupData;
      groupStateRef.current = groupData;
      setGroups(groupData.groups);
      setMembers(groupData.members);
      setActiveGroupId((id) => id && !groupData.groups.some((group) => group.id === id) ? null : id);
    }
    setSessions(sessionData.sessions);
    setPreferences(projectData.projects);
    setRunningIds((current) => current.size ? current : new Set(sessionData.runningSessionIds ?? []));
    setError(null);
  }, []);

  const loadData = useCallback((force = false): Promise<void> => {
    if (loadDataInFlightRef.current) {
      loadDataQueuedRef.current = true;
      loadDataForceQueuedRef.current ||= force;
      return loadDataInFlightRef.current;
    }

    const run = async () => {
      let requestForce = force;
      try {
        do {
          loadDataQueuedRef.current = false;
          requestForce ||= loadDataForceQueuedRef.current;
          loadDataForceQueuedRef.current = false;
          await fetchData(requestForce);
          requestForce = false;
        } while (loadDataQueuedRef.current);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setLoading(false);
      }
    };

    const pending = run();
    loadDataInFlightRef.current = pending;
    void pending.finally(() => {
      if (loadDataInFlightRef.current === pending) loadDataInFlightRef.current = null;
    });
    return pending;
  }, [fetchData]);

  useEffect(() => { void loadData(false); }, [loadData, refreshKey]);
  useEffect(() => {
    setActiveGroupId(readActiveGroup());
    activeGroupInitializedRef.current = true;
  }, []);
  useEffect(() => {
    if (!activeGroupInitializedRef.current) return;
    try {
      if (activeGroupId === null) localStorage.removeItem(ACTIVE_GROUP_STORAGE_KEY);
      else localStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, activeGroupId);
    } catch { /* Browser storage is best-effort. */ }
  }, [activeGroupId]);
  useEffect(() => {
    let saved = DEFAULT_RECENT_PROJECT_LABEL_MODE;
    try { saved = parseRecentProjectLabelMode(localStorage.getItem(RECENT_PROJECT_LABEL_STORAGE_KEY)); }
    catch { /* Browser storage is best-effort. */ }
    recentLabelPendingRef.current = saved;
    setRecentLabelMode(saved);
    recentLabelInitializedRef.current = true;
  }, []);
  useEffect(() => {
    if (!recentLabelInitializedRef.current) return;
    // The first effect schedules a render; do not overwrite storage with the
    // server default while that update is still pending (including StrictMode).
    if (recentLabelPendingRef.current !== null && recentLabelPendingRef.current !== recentLabelMode) return;
    recentLabelPendingRef.current = null;
    try { localStorage.setItem(RECENT_PROJECT_LABEL_STORAGE_KEY, recentLabelMode); }
    catch { /* Browser storage is best-effort. */ }
  }, [recentLabelMode]);
  useEffect(() => { writeStringSet(COLLAPSED_STORAGE_KEY, collapsed); }, [collapsed]);
  useEffect(() => { writeStringSet(UNREAD_STORAGE_KEY, unreadIds); }, [unreadIds]);
  useEffect(() => { writeHiddenRecentSessions(hiddenRecentAt); }, [hiddenRecentAt]);
  useEffect(() => {
    try {
      localStorage.setItem(RECENT_OPEN_STORAGE_KEY, recentOpen ? "1" : "0");
    } catch {
      // Browser storage is best-effort.
    }
  }, [recentOpen]);
  useEffect(() => {
    try {
      localStorage.setItem(PROJECTS_OPEN_STORAGE_KEY, projectsOpen ? "1" : "0");
    } catch {
      // Browser storage is best-effort.
    }
  }, [projectsOpen]);
  useEffect(() => {
    try {
      localStorage.setItem(STARRED_OPEN_STORAGE_KEY, starredOpen ? "1" : "0");
    } catch {
      // Browser storage is best-effort.
    }
  }, [starredOpen]);

  const subagentsByRoot = useMemo(() => {
    const grouped = new Map<string, SessionInfo[]>();
    for (const session of sessions) {
      if (session.sessionRole !== "subagent" || !session.rootSessionId) continue;
      const group = grouped.get(session.rootSessionId) ?? [];
      group.push(session);
      grouped.set(session.rootSessionId, group);
    }
    return grouped;
  }, [sessions]);

  const visibleSessions = useMemo(() => {
    const seen = new Set<string>();
    return sessions.flatMap((session) => {
      if (session.sessionRole === "subagent" || archivedIds.has(session.id) || seen.has(session.id)) return [];
      seen.add(session.id);
      const latestSubagent = subagentsByRoot.get(session.id)
        ?.reduce((latest, child) => child.modified > latest ? child.modified : latest, session.modified);
      return [latestSubagent && latestSubagent !== session.modified
        ? { ...session, modified: latestSubagent }
        : session];
    });
  }, [archivedIds, sessions, subagentsByRoot]);

  const { roots: activeRootIds, unresolved: hasUnresolvedRunningIds } = useMemo(
    () => activeSessionRoots(sessions, runningIds, previousRunningRef.current ?? []),
    [runningIds, sessions],
  );

  const discovered = useMemo(() => {
    const byPath = new Map<string, SessionInfo[]>();
    for (const session of visibleSessions) {
      const path = session.projectRoot ?? session.cwd;
      const group = byPath.get(path) ?? [];
      group.push(session);
      byPath.set(path, group);
    }
    return byPath;
  }, [visibleSessions]);

  const projects = useMemo<ProjectView[]>(() => {
    const saved = new Map(preferences.map((project) => [project.path, project]));
    const paths = new Set([...discovered.keys(), ...preferences.map((project) => project.path)]);
    return [...paths].map((path, index) => {
      const projectSessions = [...(discovered.get(path) ?? [])].sort((a, b) => b.modified.localeCompare(a.modified));
      const preference = saved.get(path);
      return {
        path,
        name: preference?.name,
        pinned: preference?.pinned ?? false,
        archived: preference?.archived ?? false,
        removed: preference?.removed ?? false,
        order: preference?.order ?? preferences.length + index,
        sessions: projectSessions,
        latestModified: projectSessions[0]?.modified ?? "",
      };
    }).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.order - b.order || b.latestModified.localeCompare(a.latestModified));
  }, [discovered, preferences]);

  const filterQuery = filter.trim().toLowerCase();
  const visibleProjects = filterProjectsByGroup(projects.filter((project) => filterProjectSessions(project, filterQuery) !== null), members, activeGroupId);

  const allActiveProjects = useMemo(
    () => projects.filter((project) => !project.removed && !project.archived),
    [projects],
  );
  const activeProjects = useMemo(
    () => filterProjectsByGroup(allActiveProjects, members, activeGroupId),
    [allActiveProjects, members, activeGroupId],
  );
  const sortedGroups = useMemo(() => sortGroupsByOrder(groups), [groups]);
  const counts = useMemo(() => projectGroupCounts(allActiveProjects, groups, members), [allActiveProjects, groups, members]);
  const { runningGroupIds, unreadGroupIds } = useMemo(() => {
    const runningGroupIds = new Set<string>();
    const unreadGroupIds = new Set<string>();
    for (const project of allActiveProjects) {
      // A project can carry several labels, and each tab aggregates its own copy
      // of the project's running/unread state.
      for (const id of groupIdsFor(members, project.path)) {
        if (project.sessions.some((session) => activeRootIds.has(session.id))) runningGroupIds.add(id);
        if (project.sessions.some((session) => unreadIds.has(session.id))) unreadGroupIds.add(id);
      }
    }
    return { runningGroupIds, unreadGroupIds };
  }, [activeRootIds, allActiveProjects, members, unreadIds]);
  useEffect(() => {
    if (loading || error) return;
    setHiddenRecentAt((current) => {
      if (!current.size) return current;
      const next = pruneHiddenRecentSessions(current, visibleSessions);
      return next.size === current.size ? current : next;
    });
  }, [error, loading, visibleSessions]);
  const recentProjectGroups = useMemo(
    () => filterRecentProjectGroups(buildRecentProjectGroups(visibleSessions, activeProjects, archivedIds, pinnedRecentIds, 8, hiddenRecentAt), filterQuery),
    [activeProjects, archivedIds, filterQuery, hiddenRecentAt, pinnedRecentIds, visibleSessions],
  );
  // Archived sessions drop out of visibleSessions, so their star id survives
  // but the row stays hidden until the session is restored.
  const starredSessions = useMemo(
    () => visibleSessions
      .filter((session) => starredIds.has(session.id))
      .filter((session) => !filterQuery || matchesSidebarQuery([sessionTitle(session), session.firstMessage], filterQuery))
      .sort((a, b) => b.modified.localeCompare(a.modified)),
    [filterQuery, starredIds, visibleSessions],
  );
  const quickSearch = quickQuery.trim().toLowerCase();
  const quickProjectResults = useMemo(() => activeProjects
    .filter((project) => !quickSearch || matchesSidebarQuery([project.name ?? projectName(project.path), project.path], quickSearch))
    .slice(0, 8), [activeProjects, quickSearch]);
  const quickSessionResults = useMemo(() => visibleSessions.filter((session) => {
    const project = activeProjects.find((candidate) => candidate.path === (session.projectRoot ?? session.cwd));
    return project && (!quickSearch || matchesSidebarQuery([
      sessionTitle(session),
      session.firstMessage,
    ], quickSearch));
  }).sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 12), [activeProjects, quickSearch, visibleSessions]);
  const quickResults = useMemo<QuickResult[]>(() => [
    ...quickProjectResults.map((project): QuickResult => ({ type: "project", project })),
    ...quickSessionResults.flatMap((session): QuickResult[] => {
      const project = activeProjects.find((candidate) => candidate.path === (session.projectRoot ?? session.cwd));
      return project ? [{ type: "session", session, project }] : [];
    }),
  ], [activeProjects, quickProjectResults, quickSessionResults]);

  const selectedSessionProject = sessions.find((session) => session.cwd === selectedCwd)?.projectRoot;
  const selectedProject = projects.find((project) => project.path === (
    selectedSessionProject
    ?? (worktrees.some((worktree) => worktree.path === selectedCwd) ? worktreeProjectRoot : null)
    ?? selectedCwd
  )) ?? null;

  useEffect(() => {
    if (loading || collapseDefaultsInitializedRef.current || activeProjects.length === 0) return;
    collapseDefaultsInitializedRef.current = true;
    try {
      localStorage.setItem(PROJECT_DISCLOSURE_INITIALIZED_KEY, "1");
    } catch {
      // Browser storage is best-effort.
    }
    if (projectDisclosureInitializedRef.current) return;

    const currentPath = selectedProject?.path ?? activeProjects[0]?.path;
    if (!currentPath) return;
    const inactivePaths = activeProjects
      .filter((project) => project.path !== currentPath)
      .map((project) => project.path);
    setCollapsed(new Set(inactivePaths));
  }, [activeProjects, loading, selectedProject?.path]);

  const applyGroupState = useCallback((next: ProjectGroups) => {
    groupStateRef.current = next;
    setGroups(next.groups);
    setMembers(next.members);
  }, []);
  /**
   * Pending group writes are *intents*, not snapshots: the optimistic view is
   * always the last server-confirmed state with the remaining intents replayed
   * on top, and each request body is built the same way when it is dequeued.
   * Dropping one failed intent therefore rolls back just that write.
   */
  const syncGroupState = useCallback(() => {
    const optimistic = groupOpsRef.current.reduce(applyGroupOp, serverGroupStateRef.current);
    applyGroupState(optimistic);
    setActiveGroupId((id) => id && !optimistic.groups.some((group) => group.id === id) ? null : id);
    // Only a group-list write locks the tab bar; label toggles stay clickable.
    setGroupBusy(groupOpsRef.current.some((op) => op.kind !== "set-tags"));
  }, [applyGroupState]);
  /**
   * Group writes are serialized instead of single-flight: a checkbox menu fires
   * faster than the first request returns, and the old "drop while busy" guard
   * silently discarded every toggle after the first.
   */
  const processGroupQueue = useCallback(async () => {
    if (groupProcessingRef.current) return;
    groupProcessingRef.current = true;
    groupMutationRef.current = true;
    groupRevisionRef.current++;
    try {
      while (groupOpsRef.current.length > 0) {
        const op = groupOpsRef.current[0];
        const request = groupRequestFor(serverGroupStateRef.current, op);
        let failure: unknown = null;
        let conflict = false;
        try {
          const response = await fetch(request.url, request.init);
          if (response.status === 409) {
            // Another browser changed the group list. Rebase on its state instead
            // of overwriting it; the user can retry the edit from what is shown.
            const current = await response.json().catch(() => null) as ProjectGroups | null;
            if (current?.groups) serverGroupStateRef.current = { groups: current.groups, members: current.members ?? {} };
            conflict = true;
          } else if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          } else {
            const data = await response.json() as ProjectGroups;
            serverGroupStateRef.current = { groups: data.groups, members: data.members };
            setGroupError(null);
          }
        } catch (cause) {
          failure = cause;
        }
        groupOpsRef.current.shift();
        if (conflict) setGroupError("sidebar.groupChangedElsewhere");
        if (failure) {
          setGroupError("sidebar.groupSaveFailed");
          console.warn("Failed to update project groups", failure);
          // A failed delete must not leave the user on 全部 while the group exists.
          if (op.kind === "delete-group") {
            const id = op.id;
            setActiveGroupId((current) => current === null && serverGroupStateRef.current.groups.some((group) => group.id === id) ? id : current);
          }
        }
        groupRevisionRef.current++;
        syncGroupState();
      }
    } finally {
      groupProcessingRef.current = false;
      groupMutationRef.current = false;
      groupRevisionRef.current++;
      syncGroupState();
    }
  }, [syncGroupState]);

  const enqueueGroupOp = useCallback((op: GroupOp) => {
    groupOpsRef.current.push(op);
    groupRevisionRef.current++;
    groupMutationRef.current = true;
    syncGroupState();
    void processGroupQueue();
  }, [processGroupQueue, syncGroupState]);

  const putGroups = useCallback((next: (groups: ProjectGroup[]) => ProjectGroup[]) => {
    enqueueGroupOp({ kind: "replace-groups", next });
  }, [enqueueGroupOp]);
  const createGroup = useCallback((name: string) => {
    if (groups.length >= MAX_PROJECT_GROUPS) return;
    const base = groupStateRef.current.groups;
    const group: ProjectGroup = {
      id: nextGroupId(base),
      name,
      order: base.length ? Math.max(...base.map((existing) => existing.order)) + 1 : 0,
    };
    putGroups((current) => [...current, group]);
  }, [groups.length, putGroups]);
  const renameGroup = useCallback((id: string, name: string) => {
    putGroups((current) => current.map((group) => group.id === id ? { ...group, name } : group));
  }, [putGroups]);
  const moveGroup = useCallback((id: string, direction: "left" | "right") => {
    if (!reorderGroups(groupStateRef.current.groups, id, direction)) return;
    putGroups((current) => reorderGroups(current, id, direction) ?? current);
  }, [putGroups]);
  const deleteGroup = useCallback((id: string) => {
    enqueueGroupOp({ kind: "delete-group", id });
  }, [enqueueGroupOp]);
  const setProjectGroups = useCallback((path: string, groupIds: string[], closeMenu = false) => {
    enqueueGroupOp({ kind: "set-tags", path, next: () => groupIds });
    if (closeMenu) setMenuProject(null);
  }, [enqueueGroupOp]);
  const toggleProjectGroup = useCallback((path: string, groupId: string) => {
    enqueueGroupOp({
      kind: "set-tags",
      path,
      next: (ids) => ids.includes(groupId) ? ids.filter((id) => id !== groupId) : [...ids, groupId],
    });
  }, [enqueueGroupOp]);

  const saveProjects = useCallback(async (next: ProjectPreference[], mutation: object) => {
    setPreferences(next);
    try {
      const response = await fetch("/api/projects", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mutation),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      void loadData();
    }
  }, [loadData]);

  const updateProject = useCallback((path: string, update: Partial<ProjectPreference>) => {
    const base = projects.map(({ sessions: _sessions, latestModified: _latestModified, ...project }) => project);
    const next = base.map((project) => project.path === path ? { ...project, ...update } : project);
    const serializedUpdate = Object.hasOwn(update, "name") && update.name === undefined
      ? { ...update, name: null }
      : update;
    void saveProjects(next, { path, update: serializedUpdate });
  }, [projects, saveProjects]);

  const addProject = useCallback(async (path: string) => {
    setDirectoryBusy(true);
    setDirectoryError(null);
    try {
      const response = await fetch("/api/cwd/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await response.json() as { cwd?: string; error?: string };
      if (!response.ok || !data.cwd) throw new Error(data.error ?? `HTTP ${response.status}`);
      const existing = projects.find((project) => project.path === data.cwd);
      if (existing) updateProject(data.cwd, { archived: false, removed: false });
      else {
        const project = { path: data.cwd, pinned: false, archived: false, removed: false, order: projects.length };
        await saveProjects([...preferences, project], { project });
      }
      setSelectedCwd(data.cwd);
      setCollapsed((current) => { const next = new Set(current); next.delete(data.cwd!); return next; });
      setDirectoryPickerOpen(false);
    } catch (cause) {
      setDirectoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDirectoryBusy(false);
    }
  }, [preferences, projects, saveProjects, updateProject]);

  const createSession = useCallback((cwd: string) => {
    setSelectedCwd(cwd);
    onNewSession?.(newDraftId(), cwd);
  }, [onNewSession]);

  const createNewTask = useCallback(() => {
    const selected = selectedCwd ?? null;
    const firstProject = activeProjects[0]?.path ?? null;
    if (selected || firstProject) {
      if (onNewTaskRequest) onNewTaskRequest(selected, firstProject);
      else if (selected || firstProject) createSession(selected ?? firstProject!);
      return;
    }
    if (hasNewTaskCwd || onNewTaskRequest) onNewTaskRequest?.(null, null);
    else setDirectoryPickerOpen(true);
  }, [activeProjects, createSession, selectedCwd, hasNewTaskCwd, onNewTaskRequest]);

  const selectSession = useCallback((session: SessionInfo) => {
    setSelectedCwd(session.cwd);
    onSelectSession(session);
  }, [onSelectSession]);

  // The copy lands as a sibling file in the same project; open it right away so
  // "duplicate" reads as "give me a copy to continue in".
  const selectDuplicatedSession = useCallback((session: SessionInfo) => {
    setCollapsed((current) => {
      if (!current.has(session.cwd)) return current;
      const next = new Set(current);
      next.delete(session.cwd);
      return next;
    });
    selectSession(session);
  }, [selectSession]);

  const toggleStarred = useCallback((sessionId: string) => {
    onSetStarred(sessionId, !starredIds.has(sessionId));
  }, [onSetStarred, starredIds]);

  const archiveAllSessions = useCallback((projectPath: string) => {
    const ids = sessionIdsToArchive(sessions, projectPath, archivedIds);
    if (ids.length) onSetArchived(ids, true);
    setMenuProject(null);
  }, [archivedIds, onSetArchived, sessions]);

  const closeQuickSwitcher = useCallback(() => {
    quickDialogRef.current?.close();
  }, []);

  const openQuickSwitcher = useCallback((trigger?: HTMLElement | null) => {
    const dialog = quickDialogRef.current;
    if (!dialog || dialog.open) return;
    quickPreviousFocusRef.current = trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setQuickQuery("");
    setQuickActiveIndex(0);
    dialog.showModal();
    requestAnimationFrame(() => quickInputRef.current?.focus());
  }, []);

  const chooseQuickResult = useCallback((result: QuickResult) => {
    if (result.type === "session") selectSession(result.session);
    else {
      setSelectedCwd(result.project.path);
      setCollapsed((current) => {
        const next = new Set(current);
        next.delete(result.project.path);
        return next;
      });
    }
    closeQuickSwitcher();
  }, [closeQuickSwitcher, selectSession]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "k" && (event.metaKey || event.ctrlKey) && !event.altKey) {
        const target = event.target;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable)) return;
        event.preventDefault();
        openQuickSwitcher();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [openQuickSwitcher]);

  useEffect(() => {
    setQuickActiveIndex((current) => Math.min(current, Math.max(0, quickResults.length - 1)));
  }, [quickResults.length]);

  useEffect(() => {
    quickDialogRef.current?.querySelector<HTMLElement>("[data-active='true']")?.scrollIntoView({ block: "nearest" });
  }, [quickActiveIndex]);

  useEffect(() => {
    const dialog = quickDialogRef.current;
    if (!dialog) return;
    const restoreFocus = () => {
      quickPreviousFocusRef.current?.focus();
      quickPreviousFocusRef.current = null;
    };
    dialog.addEventListener("close", restoreFocus);
    return () => dialog.removeEventListener("close", restoreFocus);
  }, []);

  useEffect(() => {
    if (selectedCwdProp) setSelectedCwd(selectedCwdProp);
  }, [selectedCwdProp]);

  useEffect(() => {
    const projectRoot = sessions.find((session) => session.cwd === selectedCwd)?.projectRoot ?? selectedCwd;
    onCwdChange?.(selectedCwd, projectRoot);
  }, [onCwdChange, selectedCwd, sessions]);

  useEffect(() => {
    if (loading || skipInitialProjectSelection || selectedCwd || projects.length === 0) return;
    if (initialSessionId && !restoredRef.current) {
      restoredRef.current = true;
      const target = sessions.find((session) => session.id === initialSessionId);
      if (target) {
        setSelectedCwd(target.cwd);
        onSelectSession(target, true);
        return;
      }
      onInitialRestoreDone?.();
    }
    const first = projects.find((project) => !project.removed && !project.archived);
    if (first) setSelectedCwd(first.path);
  }, [initialSessionId, loading, onInitialRestoreDone, onSelectSession, projects, selectedCwd, sessions, skipInitialProjectSelection]);

  // `runningIds` is written by the running-events SSE only. Gecko does not
  // always reconnect an EventSource after it drops (Bugzilla 1706003) and a
  // half-open socket never fires `error` at all, so a dead stream used to
  // freeze the spinner on its last snapshot until a manual reload.
  const runningStreamRef = useRef<{ healthy: boolean; lastMessageAt: number }>({
    healthy: false,
    lastMessageAt: 0,
  });
  // Bumping this restarts the EventSource, which is the only way out of a
  // half-open socket that never fires `error`.
  const [runningStreamGeneration, setRunningStreamGeneration] = useState(0);

  const applyRunningSnapshot = useCallback((ids: Iterable<string>) => {
    const next = new Set(ids);
    setRunningIds((current) => (
      current.size === next.size && [...next].every((id) => current.has(id)) ? current : next
    ));
  }, []);

  const syncRunningSnapshot = useCallback(async () => {
    try {
      const response = await fetch("/api/agent/running", { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json() as { runningSessionIds?: string[] };
      if (Array.isArray(data.runningSessionIds)) applyRunningSnapshot(data.runningSessionIds);
    } catch {
      // Best-effort fallback: the next poll tick retries.
    }
  }, [applyRunningSnapshot]);

  const runningStreamIsLive = useCallback(() => {
    const stream = runningStreamRef.current;
    return stream.healthy && Date.now() - stream.lastMessageAt < RUNNING_EVENTS_STALE_MS;
  }, []);

  useEffect(() => {
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryAttempt = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) return;
      const events = new EventSource("/api/agent/running/events");
      source = events;
      events.onopen = () => {
        retryAttempt = 0;
        runningStreamRef.current = { healthy: true, lastMessageAt: Date.now() };
      };
      events.onmessage = (event) => {
        runningStreamRef.current = { healthy: true, lastMessageAt: Date.now() };
        try {
          const data = JSON.parse(event.data) as { runningSessionIds?: string[] };
          if (Array.isArray(data.runningSessionIds)) applyRunningSnapshot(data.runningSessionIds);
        } catch {
          // Ignore a malformed frame; the next snapshot corrects the state.
        }
      };
      // Reconnect ourselves instead of trusting the browser: on failure take an
      // authoritative snapshot so the gap cannot leave a stale spinner behind.
      events.onerror = () => {
        if (disposed) return;
        runningStreamRef.current = { healthy: false, lastMessageAt: 0 };
        events.close();
        if (source === events) source = null;
        void syncRunningSnapshot();
        if (retryTimer) clearTimeout(retryTimer);
        retryAttempt += 1;
        const delay = Math.min(RUNNING_EVENTS_RECONNECT_MS * retryAttempt, RUNNING_EVENTS_RETRY_MAX_MS);
        retryTimer = setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      source?.close();
    };
  }, [applyRunningSnapshot, runningStreamGeneration, syncRunningSnapshot]);

  useEffect(() => {
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    // The stream outranks polling while it is alive; a snapshot fetched now
    // would only race it with an equally old answer.
    const syncIfStreamDown = () => {
      const stream = runningStreamRef.current;
      const silent = stream.healthy && Date.now() - stream.lastMessageAt >= RUNNING_EVENTS_STALE_MS;
      if (runningStreamIsLive()) return;
      void syncRunningSnapshot();
      // A stream that stopped delivering is a zombie: replace it so the fast
      // path comes back instead of polling forever.
      if (silent) setRunningStreamGeneration((generation) => generation + 1);
    };
    const startPolling = () => {
      if (pollTimer !== null) return;
      pollTimer = setInterval(syncIfStreamDown, RUNNING_SNAPSHOT_POLL_MS);
    };
    const stopPolling = () => {
      if (pollTimer === null) return;
      clearInterval(pollTimer);
      pollTimer = null;
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncIfStreamDown();
        startPolling();
      } else {
        stopPolling();
      }
    };
    // A background tab can come back with a half-open socket and no error event.
    const onResume = () => {
      syncIfStreamDown();
      // Groups are shared between browsers; pick up another client's edits.
      void loadData(false);
    };

    if (document.visibilityState === "visible") startPolling();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onResume);
    window.addEventListener("pageshow", onResume);
    return () => {
      stopPolling();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onResume);
      window.removeEventListener("pageshow", onResume);
    };
  }, [loadData, runningStreamIsLive, syncRunningSnapshot]);

  useEffect(() => {
    const previous = previousRunningRef.current;
    if (previous === null) {
      previousRunningRef.current = activeRootIds;
      onRunningSessionIdsChange?.(activeRootIds);
      return;
    }
    const completed = [...previous].filter((id) => !activeRootIds.has(id));
    const completedInBackground = completed.filter((id) => id !== selectedSessionId);
    if (completedInBackground.length) {
      setUnreadIds((current) => new Set([...current, ...completedInBackground]));
    }
    if (completed.length) {
      onBackgroundTaskDone?.();
      void loadData(false);
    }
    previousRunningRef.current = activeRootIds;
    onRunningSessionIdsChange?.(activeRootIds);
  }, [activeRootIds, loadData, onBackgroundTaskDone, onRunningSessionIdsChange, runningIds, selectedSessionId]);

  useEffect(() => {
    const previous = previousRawRunningRef.current;
    if (previous === null) {
      previousRawRunningRef.current = runningIds;
      return;
    }
    const newlyRunning = [...runningIds].some((id) => !previous.has(id));
    if (hasUnresolvedRunningIds && newlyRunning) void loadData(false);
    previousRawRunningRef.current = runningIds;
  }, [hasUnresolvedRunningIds, loadData, runningIds]);

  useEffect(() => {
    if (!selectedSessionId) return;
    setUnreadIds((current) => {
      if (!current.has(selectedSessionId)) return current;
      const next = new Set(current); next.delete(selectedSessionId); return next;
    });
  }, [selectedSessionId]);

  useEffect(() => {
    if (!selectedProject) { setWorktrees([]); setWorktreeProjectRoot(null); return; }
    fetch(`/api/worktrees?cwd=${encodeURIComponent(selectedCwd ?? selectedProject.path)}`)
      .then((response) => response.json())
      .then((data: { projectRoot?: string; worktrees?: WorktreeEntry[] }) => {
        setWorktrees(data.worktrees ?? []);
        setWorktreeProjectRoot(data.projectRoot ?? selectedProject.path);
      })
      .catch(() => { setWorktrees([]); setWorktreeProjectRoot(null); });
  }, [selectedCwd, selectedProject]);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuProject(null);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  const reorderProject = useCallback((targetPath: string) => {
    if (!draggedProject || draggedProject === targetPath) return;
    const ordered = projects.map(({ sessions: _sessions, latestModified: _latestModified, ...project }) => project);
    const from = ordered.findIndex((project) => project.path === draggedProject);
    const to = ordered.findIndex((project) => project.path === targetPath);
    if (from < 0 || to < 0 || ordered[from].pinned !== ordered[to].pinned) return;
    const [moved] = ordered.splice(from, 1);
    ordered.splice(to, 0, moved);
    const next = ordered.map((project, order) => ({ ...project, order }));
    void saveProjects(next, { order: next.map((project) => project.path) });
  }, [draggedProject, projects, saveProjects]);

  const moveProject = useCallback((path: string, direction: -1 | 1) => {
    const ordered = projects.map(({ sessions: _sessions, latestModified: _latestModified, ...project }) => project);
    const from = ordered.findIndex((project) => project.path === path);
    if (from < 0) return;
    const candidates = ordered
      .map((project, index) => ({ project, index }))
      .filter(({ project }) => project.pinned === ordered[from].pinned);
    const groupIndex = candidates.findIndex(({ index }) => index === from);
    const target = candidates[groupIndex + direction]?.index;
    if (target === undefined) return;
    const [moved] = ordered.splice(from, 1);
    ordered.splice(target, 0, moved);
    const next = ordered.map((project, order) => ({ ...project, order }));
    void saveProjects(next, { order: next.map((project) => project.path) });
  }, [projects, saveProjects]);

  const removeWorktree = useCallback(async (path: string, force = false) => {
    if (!selectedProject || worktreeBusy) return false;
    setWorktreeBusy(true);
    setWorktreeError(null);
    try {
      const response = await fetch("/api/worktrees", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: selectedProject.path, path, force }),
      });
      const data = await response.json() as { error?: string; dirty?: boolean };
      if (data.dirty && !force) {
        setPendingConfirmation({ type: "worktree", path });
        return false;
      }
      if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
      setWorktrees((current) => current.filter((worktree) => worktree.path !== path));
      if (selectedCwd === path) setSelectedCwd(selectedProject.path);
      return true;
    } catch (cause) {
      setWorktreeError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setWorktreeBusy(false);
    }
  }, [selectedCwd, selectedProject, t, worktreeBusy]);

  const createWorktree = useCallback(async () => {
    if (!selectedProject || !newBranch.trim() || worktreeBusy) return;
    setWorktreeBusy(true);
    setWorktreeError(null);
    try {
      const response = await fetch("/api/worktrees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: selectedProject.path, branch: newBranch.trim() }),
      });
      const data = await response.json() as { path?: string; error?: string };
      if (!response.ok || !data.path) throw new Error(data.error ?? `HTTP ${response.status}`);
      setWorktrees((current) => [...current, { path: data.path!, branch: newBranch.trim(), isMain: false }]);
      setSelectedCwd(data.path);
      setNewBranch("");
    } catch (cause) {
      setWorktreeError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorktreeBusy(false);
    }
  }, [newBranch, selectedProject, worktreeBusy]);

  useEffect(() => {
    if (projectSearchOpen) projectSearchInputRef.current?.focus();
  }, [projectSearchOpen]);

  useLayoutEffect(() => {
    const intent = disclosureFocusRef.current;
    if (!intent) return;
    disclosureFocusRef.current = null;
    const project = projectElementsRef.current.get(intent.project);
    if (!project) return;
    const row = intent.sessionId
      ? Array.from(project.querySelectorAll<HTMLElement>("[data-project-session-id]"))
          .find((element) => element.dataset.projectSessionId === intent.sessionId)
      : null;
    const target = row?.querySelector<HTMLButtonElement>("button.codex-session-main")
      ?? project.querySelector<HTMLButtonElement>("[data-disclosure-more]")
      ?? project.querySelector<HTMLButtonElement>(".codex-project-row > button.codex-project-main");
    target?.focus();
  });

  const toggleProjectSearch = useCallback(() => {
    if (projectSearchOpen) updateFilter("");
    setProjectSearchOpen(!projectSearchOpen);
  }, [projectSearchOpen, updateFilter]);

  return (
    <div className="codex-sidebar">
      {directoryPickerOpen && (
        <DirectoryPicker
          busy={directoryBusy}
          error={directoryError}
          onCancel={() => { setDirectoryPickerOpen(false); setDirectoryError(null); }}
          onSelect={(path) => void addProject(path)}
        />
      )}

      <header className="codex-sidebar-brand-header">
        <div className="codex-sidebar-brand">Pi Web</div>
        <IconButton
          label={t("sidebar.refresh")}
          busy={refreshing}
          onClick={() => {
            setRefreshing(true);
            void loadData(true).finally(() => setRefreshing(false));
          }}
        >
          <RefreshCw size={14} aria-hidden="true" style={refreshing ? { animation: "spin 0.8s linear infinite" } : undefined} />
        </IconButton>
      </header>

      <button
        type="button"
        className="codex-sidebar-new-task"
        onClick={createNewTask}
        title={`${t("sidebar.newTask")} (Ctrl+Alt+N)`}
        aria-keyshortcuts="Control+Alt+N"
      >
        <Plus size={15} strokeWidth={1.8} aria-hidden="true" />
        <span>{t("sidebar.newTask")}</span>
      </button>

      <div className="codex-sidebar-workspace-toolbar">
        <div className="codex-sidebar-workspace-actions">
          <IconButton label={t("sidebar.searchProjects")} onClick={toggleProjectSearch}>
            <Search className="codex-sidebar-search-trigger" size={15} aria-hidden="true" />
          </IconButton>
          <IconButton label={t("sidebar.addProject")} onClick={() => setDirectoryPickerOpen(true)}>
            <FolderPlus size={15} aria-hidden="true" />
          </IconButton>
          {onToggleSidebar ? (
            <IconButton label={t("sidebar.hide")} onClick={onToggleSidebar}>
              <PanelLeft size={15} aria-hidden="true" />
            </IconButton>
          ) : null}
        </div>
      </div>

      {projectSearchOpen && (
        <div className="codex-sidebar-search-wrap">
          <Search size={14} aria-hidden="true" />
          <input ref={projectSearchInputRef} value={filter} onChange={(event) => updateFilter(event.target.value)} placeholder={t("sidebar.searchProjects")} aria-label={t("sidebar.searchProjects")} />
          <IconButton label={t("i18n.close")} onClick={toggleProjectSearch}>
            <X size={14} aria-hidden="true" />
          </IconButton>
        </div>
      )}

      {groupError && (
        <div className="codex-group-error" role="alert">{t(groupError)}</div>
      )}
      <ProjectGroupTabs groups={sortedGroups} counts={counts} activeGroupId={activeGroupId}
        runningGroupIds={runningGroupIds} unreadGroupIds={unreadGroupIds} maxGroups={MAX_PROJECT_GROUPS}
        busy={groupBusy} onSelect={setActiveGroupId} onCreate={createGroup} onRename={renameGroup}
        onDelete={deleteGroup} onMove={moveGroup} />

      <div className="codex-sidebar-navigation">
      <section className="codex-sidebar-section codex-sidebar-recent">
        <div className="codex-recent-section-header">
          <button type="button" className="codex-sidebar-section-heading" onClick={() => setRecentOpen((open) => !open)} aria-expanded={recentOpen}>
            <Chevron open={recentOpen} />
            <span>{t("sidebar.recent")}</span>
          </button>
          <IconButton label={t("sidebar.recentLabelMode")}
            title={t(recentLabelMode === "full" ? "sidebar.recentLabelModeFull" : recentLabelMode === "short" ? "sidebar.recentLabelModeShort" : "sidebar.recentLabelModeHidden")}
            onClick={(event) => { event.stopPropagation(); setRecentLabelMode((mode) => nextRecentProjectLabelMode(mode)); }}>
            <Tags size={14} aria-hidden="true" />
          </IconButton>
        </div>
        {recentOpen && (
        <div role="list">
          {loading && (
            <div className="codex-sidebar-skeleton" aria-busy="true" aria-label={t("sidebar.loading")}>
              <i /><i /><i />
            </div>
          )}
          {filterQuery && recentProjectGroups.length === 0 && !loading && (
            <div className="codex-sidebar-empty">{t("sidebar.noMatches")}</div>
          )}
          {recentProjectGroups.map(({ project, projectLabel, sessions: projectSessions }) => {
            const plan = planRecentProjectHeading(recentLabelMode, projectSessions.length);
            return (
            <div className="codex-recent-project-group" key={project.path} role="group" aria-label={projectLabel} title={project.path}
              data-heading={plan.heading ? "true" : undefined} data-compact={plan.heading && plan.compact ? "true" : undefined}>
              {plan.heading && (
                <div className="codex-recent-project-heading" data-compact={plan.compact ? "true" : undefined} title={project.path}>
                  <FolderIcon />
                  <span className="codex-recent-project-name">{projectLabel}</span>
                  {recentLabelMode !== "hidden" && <ProjectTagChips tags={projectTagGroups(sortedGroups, members, project.path)} />}
                </div>
              )}
              {projectSessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  selected={session.id === selectedSessionId}
                  running={activeRootIds.has(session.id)}
                  unread={unreadIds.has(session.id)}
                  attention={attentionSessionIds?.has(session.id)}
                  variant="recent"
                  projectPrefix={plan.prefix ? projectLabel : undefined}
                  projectPath={project.path}
                  pinned={pinnedRecentIds.has(session.id)}
                  starred={starredIds.has(session.id)}
                  onToggleStar={() => toggleStarred(session.id)}
                  onTogglePinned={() => onSetPinnedRecent(session.id, !pinnedRecentIds.has(session.id))}
                  onRemoveFromRecent={() => {
                    setHiddenRecentAt((current) => new Map(current).set(session.id, session.modified));
                    if (pinnedRecentIds.has(session.id)) onSetPinnedRecent(session.id, false);
                  }}
                  relativeTime={formatRelativeTime(session.modified, locale)}
                  onSelect={() => selectSession(session)}
                  onChanged={() => void loadData(false)}
                  onDuplicated={selectDuplicatedSession}
                  onDeleted={() => {
                    setHiddenRecentAt((current) => {
                      if (!current.has(session.id)) return current;
                      const next = new Map(current);
                      next.delete(session.id);
                      return next;
                    });
                    if (pinnedRecentIds.has(session.id)) onSetPinnedRecent(session.id, false);
                    if (starredIds.has(session.id)) onSetStarred(session.id, false);
                    onSessionDeleted?.(session.id);
                    void loadData(false);
                  }}
                  onArchive={() => {
                    if (pinnedRecentIds.has(session.id)) onSetPinnedRecent(session.id, false);
                    onSetArchived(session.id, true);
                    setUnreadIds((current) => {
                      if (!current.has(session.id)) return current;
                      const next = new Set(current);
                      next.delete(session.id);
                      return next;
                    });
                  }}
                />
              ))}
            </div>
            );
          })}
        </div>
        )}
      </section>

      <section className="codex-sidebar-section">
        <div className="codex-recent-section-header">
          <button type="button" className="codex-sidebar-section-heading codex-sidebar-workspace-title" onClick={() => setProjectsOpen((open) => !open)} aria-expanded={projectsOpen}>
            <Chevron open={projectsOpen} />
            <span>{t("sidebar.projects")}</span>
          </button>
          <IconButton label={t("sidebar.collapseAllProjects")} onClick={() => {
            setCollapsed((current) => new Set([...current, ...allActiveProjects.map((project) => project.path)]));
            setSearchCollapseOverride(true);
          }}>
            <ChevronsUp size={15} aria-hidden="true" />
          </IconButton>
        </div>
        {projectsOpen && (
        <div className="codex-sidebar-project-list" role="list">
          {loading && (
            <div className="codex-sidebar-skeleton" aria-busy="true" aria-label={t("sidebar.loading")}>
              <i /><i /><i /><i /><i />
            </div>
          )}
          {error && <div className="codex-sidebar-error">{error}</div>}
          {!loading && !error && visibleProjects.length === 0 && (
            <div className="codex-sidebar-empty">{t("sidebar.noProjects")}</div>
          )}
          {visibleProjects.map((project) => {
            const matchingSessions = filterProjectSessions(project, filterQuery) ?? [];
            const limit = projectLimits[project.path] ?? PROJECT_SESSION_INITIAL_LIMIT;
            const { visible: disclosedSessions, remaining } = discloseProjectSessions(matchingSessions, limit, selectedSessionId, activeRootIds, unreadIds);
            const open = filterQuery && !searchCollapseOverride ? matchingSessions.length > 0 : !collapsed.has(project.path);
            const selected = selectedProject?.path === project.path;
            const runningCount = project.sessions.filter((session) => activeRootIds.has(session.id)).length;
            const unreadCount = project.sessions.filter((session) => unreadIds.has(session.id)).length;
            return (
              <div
                className="codex-project"
                key={project.path}
                ref={(element) => {
                  if (element) projectElementsRef.current.set(project.path, element);
                  else projectElementsRef.current.delete(project.path);
                }}
                role="listitem"
                draggable={!renamingProject}
                onDragStart={() => setDraggedProject(project.path)}
                onDragEnd={() => setDraggedProject(null)}
                onDragOver={(event: DragEvent) => event.preventDefault()}
                onDrop={() => reorderProject(project.path)}
                data-dragging={draggedProject === project.path}
                onContextMenu={(event) => {
                  if (renamingProject === project.path) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setMenuProject((current) => current?.path === project.path
                    ? null
                    : {
                        path: project.path,
                        left: Math.max(8, Math.min(window.innerWidth - 180, event.clientX)),
                        top: Math.max(8, Math.min(window.innerHeight - 231, event.clientY)),
                      });
                }}
              >
                <div className="codex-project-row" data-selected={selected}>
                  {renamingProject === project.path ? (
                  <div className="codex-project-main" title={project.path}>
                    <Chevron open={open} />
                    <FolderIcon />
                    <input
                      className="codex-project-rename"
                      value={renameValue}
                      autoFocus
                      onClick={(event) => event.stopPropagation()}
                      onChange={(event) => setRenameValue(event.target.value)}
                      onBlur={() => { updateProject(project.path, { name: renameValue.trim() || undefined }); setRenamingProject(null); }}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === "Enter") event.currentTarget.blur();
                        if (event.key === "Escape") setRenamingProject(null);
                      }}
                    />
                    {project.pinned && (
                      <span className="codex-project-pin" title={t("sidebar.pinned")}>
                        <Pin size={12} aria-hidden="true" />
                      </span>
                    )}
                    {runningCount > 0 && (
                      <span className="codex-project-running" title={t("sidebar.agentRunning")} aria-label={t("sidebar.agentRunning")} role="status">
                        <LoaderCircle size={12} strokeWidth={1.8} style={{ animation: "spin 0.8s linear infinite" }} aria-hidden="true" />
                      </span>
                    )}
                    {unreadCount > 0 && <span className="codex-project-unread" title={t("sidebar.newActivity")}>{unreadCount}</span>}
                  </div>
                  ) : (
                  <button
                    type="button"
                    className="codex-project-main"
                    title={project.path}
                    onClick={() => {
                      setSelectedCwd(project.path);
                      setCollapsed((current) => { const next = new Set(current); next.has(project.path) ? next.delete(project.path) : next.add(project.path); return next; });
                    }}
                  >
                    <Chevron open={open} />
                    <FolderIcon />
                    <span className="codex-project-name">{project.name ?? projectName(project.path)}</span>
                    <ProjectTagChips tags={projectTagGroups(sortedGroups, members, project.path)} />
                    {project.pinned && (
                      <span className="codex-project-pin" title={t("sidebar.pinned")}>
                        <Pin size={12} aria-hidden="true" />
                      </span>
                    )}
                    {runningCount > 0 && (
                      <span className="codex-project-running" title={t("sidebar.agentRunning")} aria-label={t("sidebar.agentRunning")} role="status">
                        <LoaderCircle size={12} strokeWidth={1.8} style={{ animation: "spin 0.8s linear infinite" }} aria-hidden="true" />
                      </span>
                    )}
                    {unreadCount > 0 && <span className="codex-project-unread" title={t("sidebar.newActivity")}>{unreadCount}</span>}
                  </button>
                  )}
                  <IconButton label={t("sidebar.newSessionTitle", { path: project.path })} onClick={(event) => { event.stopPropagation(); createSession(project.path); }}>
                    <Plus size={14} strokeWidth={2.2} aria-hidden="true" />
                  </IconButton>
                  <div className="codex-project-menu-wrap">
                    <IconButton label={t("sidebar.projectActions")} onClick={(event) => {
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      setMenuProject((current) => current?.path === project.path
                        ? null
                        : {
                            path: project.path,
                            left: Math.max(8, Math.min(window.innerWidth - 180, rect.right - 172)),
                            top: Math.max(8, Math.min(window.innerHeight - 231, rect.bottom + 2)),
                          });
                    }}>
                      <Ellipsis size={15} aria-hidden="true" />
                    </IconButton>
                  </div>
                </div>

                {open && (
                  <div className="codex-project-sessions" role="group">
                    {matchingSessions.length === 0 && <div className="codex-project-no-sessions">{t("sidebar.noSessions")}</div>}
                    {disclosedSessions.map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        selected={session.id === selectedSessionId}
                        running={activeRootIds.has(session.id)}
                        unread={unreadIds.has(session.id)}
                        attention={attentionSessionIds?.has(session.id)}
                        starred={starredIds.has(session.id)}
                        onToggleStar={() => toggleStarred(session.id)}
                        onSelect={() => selectSession(session)}
                        onChanged={() => void loadData(false)}
                        onDuplicated={selectDuplicatedSession}
                        onDeleted={() => {
                          setHiddenRecentAt((current) => {
                            if (!current.has(session.id)) return current;
                            const next = new Map(current);
                            next.delete(session.id);
                            return next;
                          });
                          if (starredIds.has(session.id)) onSetStarred(session.id, false);
                          onSessionDeleted?.(session.id);
                          void loadData(false);
                        }}
                        onArchive={() => {
                          onSetArchived(session.id, true);
                          setUnreadIds((current) => {
                            if (!current.has(session.id)) return current;
                            const next = new Set(current);
                            next.delete(session.id);
                            return next;
                          });
                        }}
                      />
                    ))}
                    {(remaining > 0 || limit > PROJECT_SESSION_INITIAL_LIMIT) && (
                      <div className="codex-project-disclosure">
                        {remaining > 0 && (
                          <button type="button" data-disclosure-more aria-label={t("sidebar.showMoreSessionsLabel", { count: remaining, project: project.name ?? projectName(project.path) })} onClick={(event) => {
                            if (event.detail === 0) {
                              const shownIds = new Set(disclosedSessions.map((session) => session.id));
                              const next = discloseProjectSessions(matchingSessions, limit + PROJECT_SESSION_INCREMENT, selectedSessionId, activeRootIds, unreadIds);
                              const firstNew = next.visible.find((session) => !shownIds.has(session.id));
                              disclosureFocusRef.current = { project: project.path, sessionId: firstNew?.id };
                            }
                            setProjectLimits((current) => ({ ...current, [project.path]: (current[project.path] ?? PROJECT_SESSION_INITIAL_LIMIT) + PROJECT_SESSION_INCREMENT }));
                          }}>
                            {t("sidebar.showMoreSessions", { count: remaining })}
                          </button>
                        )}
                        {limit > PROJECT_SESSION_INITIAL_LIMIT && (
                          <button type="button" aria-label={t("sidebar.showFewerSessionsLabel", { project: project.name ?? projectName(project.path) })} onClick={(event) => {
                            if (event.detail === 0) disclosureFocusRef.current = { project: project.path };
                            setProjectLimits((current) => ({ ...current, [project.path]: PROJECT_SESSION_INITIAL_LIMIT }));
                          }}>
                            {t("sidebar.showFewerSessions")}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
        )}
      </section>

      <section className="codex-sidebar-section codex-sidebar-starred">
        <button type="button" className="codex-sidebar-section-heading" onClick={() => setStarredOpen((open) => !open)} aria-expanded={starredOpen}>
          <Chevron open={starredOpen} />
          <Star size={14} strokeWidth={2} aria-hidden="true" />
          <span>{t("sidebar.starred")}</span>
        </button>
        {starredOpen && (
        <div role="list">
          {loading && (
            <div className="codex-sidebar-skeleton" aria-busy="true" aria-label={t("sidebar.loading")}>
              <i /><i /><i />
            </div>
          )}
          {!loading && starredSessions.length === 0 && (
            <div className="codex-sidebar-empty">{filterQuery ? t("sidebar.noMatches") : t("sidebar.noStarredSessions")}</div>
          )}
          {starredSessions.map((session) => (
            <SessionRow
              key={session.id}
              session={session}
              selected={session.id === selectedSessionId}
              running={activeRootIds.has(session.id)}
              unread={unreadIds.has(session.id)}
              attention={attentionSessionIds?.has(session.id)}
              starred
              onToggleStar={() => toggleStarred(session.id)}
              onSelect={() => selectSession(session)}
              onChanged={() => void loadData(false)}
              onDuplicated={selectDuplicatedSession}
              onDeleted={() => {
                if (starredIds.has(session.id)) onSetStarred(session.id, false);
                if (pinnedRecentIds.has(session.id)) onSetPinnedRecent(session.id, false);
                setHiddenRecentAt((current) => {
                  if (!current.has(session.id)) return current;
                  const next = new Map(current);
                  next.delete(session.id);
                  return next;
                });
                onSessionDeleted?.(session.id);
                void loadData(false);
              }}
              onArchive={() => {
                onSetArchived(session.id, true);
                setUnreadIds((current) => {
                  if (!current.has(session.id)) return current;
                  const next = new Set(current);
                  next.delete(session.id);
                  return next;
                });
              }}
            />
          ))}
        </div>
        )}
      </section>
      </div>

      {selectedProject && !selectedProject.archived && !selectedProject.removed && (
        <div className="codex-sidebar-project-tools">
            <GitChangesPanel cwd={selectedCwd} refreshKey={gitRefreshKey} onOpenFile={onOpenFile} />
            {worktrees.length > 0 && (
            <div className="codex-worktree-block">
              <button type="button" className="codex-sidebar-tool-heading" onClick={() => setWorktreeOpen((open) => !open)}>
                <Chevron open={worktreeOpen} />
                <span>{t("sidebar.worktrees")}</span>
                <span className="codex-sidebar-count">{worktrees.length}</span>
              </button>
              {worktreeOpen && (
                <div className="codex-worktree-list">
                  {worktrees.map((worktree) => (
                    <div className="codex-worktree-row" key={worktree.path} data-selected={selectedCwd === worktree.path}>
                      <button type="button" title={worktree.path} onClick={() => setSelectedCwd(worktree.path)}>{worktree.branch ?? projectName(worktree.path)}</button>
                      {!worktree.isMain && <IconButton disabled={worktreeBusy} label={t("sidebar.removeWorktreeTitle", { path: worktree.path })} onClick={() => void removeWorktree(worktree.path)}><X size={13} aria-hidden="true" /></IconButton>}
                    </div>
                  ))}
                  <div className="codex-worktree-create">
                    <input value={newBranch} onChange={(event) => setNewBranch(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") void createWorktree(); }} placeholder={t("sidebar.branchName")} />
                    <IconButton disabled={!newBranch.trim() || worktreeBusy} label={t("sidebar.create")} onClick={() => void createWorktree()}>
                      <Plus size={13} aria-hidden="true" />
                    </IconButton>
                  </div>
                  {worktreeError && <div className="codex-sidebar-error">{worktreeError}</div>}
                </div>
              )}
            </div>
            )}
        </div>
      )}
      {menuProject && createPortal((() => {
        const project = projects.find((candidate) => candidate.path === menuProject.path);
        if (!project) return null;
        return (
          <div
            ref={menuRef}
            className="codex-project-menu codex-project-menu-portal"
            role="menu"
            style={{ left: menuProject.left, top: menuProject.top, maxHeight: `calc(100vh - ${menuProject.top + 8}px)`, overflowY: "auto" }}
          >
            <div role="group" aria-label={t("sidebar.groupMenu")} style={{ maxHeight: "40vh", overflowY: "auto" }}>
              <div>{t("sidebar.groupMenu")}</div>
              {sortedGroups.map((group) => {
                const checked = isInGroup(members, project.path, group.id);
                return (
                  <button key={group.id} type="button" role="menuitemcheckbox" aria-checked={checked}
                    onClick={() => toggleProjectGroup(project.path, group.id)}>
                    <span aria-hidden="true">{checked ? "✓" : "　"}</span>{group.name}
                  </button>
                );
              })}
              <button type="button" role="menuitem" disabled={groupIdsFor(members, project.path).length === 0}
                onClick={() => setProjectGroups(project.path, [], true)}>
                <span aria-hidden="true">{"　"}</span>{t("sidebar.groupClear")}
              </button>
            </div>
            <button type="button" role="menuitem" onClick={() => { updateProject(project.path, { pinned: !project.pinned }); setMenuProject(null); }}>{project.pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}{project.pinned ? t("sidebar.unpin") : t("sidebar.pin")}</button>
            <button type="button" role="menuitem" onClick={() => { moveProject(project.path, -1); setMenuProject(null); }}><ArrowUp size={14} aria-hidden="true" />{t("sidebar.moveUp")}</button>
            <button type="button" role="menuitem" onClick={() => { moveProject(project.path, 1); setMenuProject(null); }}><ArrowDown size={14} aria-hidden="true" />{t("sidebar.moveDown")}</button>
            <button type="button" role="menuitem" onClick={() => { setRenameValue(project.name ?? projectName(project.path)); setRenamingProject(project.path); setMenuProject(null); }}><Pencil size={14} aria-hidden="true" />{t("sidebar.renameProject")}</button>
            <button type="button" role="menuitem" disabled={project.sessions.length === 0} onClick={() => archiveAllSessions(project.path)}><Archive size={14} aria-hidden="true" />{t("sidebar.archiveAllSessions")}</button>
            <button type="button" role="menuitem" onClick={() => { updateProject(project.path, { archived: true }); setMenuProject(null); }}><Archive size={14} aria-hidden="true" />{t("sidebar.archiveProject")}</button>
            <button type="button" role="menuitem" className="danger" onClick={() => { updateProject(project.path, { removed: true }); setMenuProject(null); }}><Trash2 size={14} aria-hidden="true" />{t("sidebar.removeProject")}</button>
          </div>
        );
      })(), document.body)}
      {pendingConfirmation?.type === "worktree" && (
        <DialogShell
          size="confirm"
          title={t("sidebar.forceRemoveCheckout")}
          ariaLabel={t("sidebar.cancel")}
          onClose={() => setPendingConfirmation(null)}
          dismissible={!worktreeBusy}
          backdropDismissible={false}
          footer={(
            <>
              <button type="button" className="codex-dialog-button" onClick={() => setPendingConfirmation(null)} disabled={worktreeBusy}>{t("sidebar.cancel")}</button>
              <button type="button" className="codex-dialog-button" data-variant="danger" disabled={worktreeBusy} onClick={async () => {
                const path = pendingConfirmation.path;
                if (await removeWorktree(path, true)) setPendingConfirmation(null);
              }}>{t("sidebar.force")}</button>
            </>
          )}
        >
          <code className="codex-dialog-inset">{pendingConfirmation.path}</code>
          {worktreeError && <div role="alert" className="codex-dialog-error">{worktreeError}</div>}
        </DialogShell>
      )}
      <dialog
        ref={quickDialogRef}
        className="codex-dialog codex-quick-switcher"
        data-size="tool"
        aria-label={t("sidebar.quickSwitcher")}
        onClick={(event) => {
          if (event.target === event.currentTarget) closeQuickSwitcher();
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") { event.preventDefault(); closeQuickSwitcher(); return; }
          if (!quickResults.length) return;
          if (event.key === "ArrowDown") { event.preventDefault(); setQuickActiveIndex((current) => (current + 1) % quickResults.length); }
          if (event.key === "ArrowUp") { event.preventDefault(); setQuickActiveIndex((current) => (current - 1 + quickResults.length) % quickResults.length); }
          if (event.key === "Enter") { event.preventDefault(); chooseQuickResult(quickResults[quickActiveIndex]); }
        }}
      >
        <div className="codex-quick-switcher-shell">
          <div className="codex-quick-switcher-search">
            <Search size={16} aria-hidden="true" />
            <input
              ref={quickInputRef}
              value={quickQuery}
              onChange={(event) => { setQuickQuery(event.target.value); setQuickActiveIndex(0); }}
              placeholder={t("sidebar.quickSwitcherHint")}
              aria-label={t("sidebar.quickSwitcherHint")}
            />
            <kbd>Esc</kbd>
          </div>
          <div className="codex-quick-switcher-results" role="listbox" aria-label={t("sidebar.quickSwitcher")}>
            {quickResults.length === 0 && <div className="codex-sidebar-empty">{t("sidebar.noMatches")}</div>}
            {quickResults.map((result, index) => {
              const title = result.type === "project" ? result.project.name ?? projectName(result.project.path) : sessionTitle(result.session);
              const subtitle = result.type === "project" ? result.project.path : result.project.name ?? projectName(result.project.path);
              return (
                <div key={`${result.type}:${result.type === "project" ? result.project.path : result.session.id}`}>
                  {(index === 0 || index === quickProjectResults.length) && (
                    <div className="codex-quick-switcher-group">
                      {result.type === "project" ? t("sidebar.projectsGroup") : t("sidebar.sessionsGroup")}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    aria-selected={index === quickActiveIndex}
                    data-active={index === quickActiveIndex}
                    onMouseEnter={() => setQuickActiveIndex(index)}
                    onClick={() => chooseQuickResult(result)}
                  >
                    {result.type === "project" ? <Folder size={15} aria-hidden="true" /> : <MessageSquare size={15} aria-hidden="true" />}
                    <span><strong>{title}</strong><small>{subtitle}</small></span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </dialog>
    </div>
  );
}

function SessionRow({ session, selected, running, unread, attention, variant = "nested", projectPrefix, projectPath, pinned, starred, onTogglePinned, onToggleStar, onRemoveFromRecent, relativeTime, onSelect, onChanged, onDeleted, onArchive, onDuplicated }: {
  session: SessionInfo;
  selected: boolean;
  running: boolean;
  unread: boolean;
  attention?: boolean;
  variant?: "nested" | "recent";
  projectPrefix?: string;
  projectPath?: string;
  pinned?: boolean;
  starred?: boolean;
  onTogglePinned?: () => void;
  onToggleStar?: () => void;
  onRemoveFromRecent?: () => void;
  relativeTime?: string;
  onSelect: () => void;
  onChanged: () => void;
  onDeleted: () => void;
  onArchive: () => void;
  onDuplicated?: (session: SessionInfo) => void;
}) {
  const { t } = useI18n();
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  // Shared by the destructive row actions (delete, duplicate); both report here.
  const [rowError, setRowError] = useState<string | null>(null);
  const [value, setValue] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const title = sessionTitle(session);
  const isRecent = variant === "recent";
  const rowTitle = title;

  useEffect(() => {
    if (!menuPos) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || menuButtonRef.current?.contains(target)) return;
      setMenuPos(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      setMenuPos(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuPos]);

  const commitRename = async () => {
    setRenaming(false);
    const name = value.trim();
    if (!name || name === title) return;
    await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    onChanged();
  };

  const remove = async () => {
    if (deleting) return;
    setDeleting(true);
    setRowError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      onDeleted();
    } catch (cause) {
      setRowError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDeleting(false);
    }
  };

  /** Copy the whole session file into a new independent session and open it. */
  const duplicate = async () => {
    if (duplicating) return;
    setDuplicating(true);
    setRowError(null);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/duplicate`, { method: "POST" });
      const body = await response.json().catch(() => null) as { session?: SessionInfo | null; error?: string } | null;
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`);
      if (!body?.session) throw new Error("Duplicated session is missing from the catalogue");
      onChanged();
      onDuplicated?.(body.session);
    } catch (cause) {
      setRowError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDuplicating(false);
    }
  };

  const openContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    const handled = dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX: event.clientX,
      clientY: event.clientY,
      refresh: onChanged,
    });
    event.preventDefault();
    event.stopPropagation();
    // Long-press (mobile) / right-click (desktop): when no extension claims the
    // context menu, fall back to the built-in row menu.
    if (!handled) {
      setMenuPos({
        left: Math.max(8, Math.min(window.innerWidth - 180, event.clientX)),
        top: Math.max(8, Math.min(window.innerHeight - (isRecent ? 232 : 178), event.clientY)),
      });
    }
  };

  return (
    <>
    <div className={`codex-session-row${isRecent ? " codex-recent-session-row" : ""}`} data-project-session-id={isRecent ? undefined : session.id} data-selected={selected} onContextMenu={renaming ? undefined : openContextMenu}>
      {renaming ? (
      <div className="codex-session-main" title={rowTitle}>
        {running ? (
          <LoaderCircle
            className="codex-session-running"
            size={11}
            strokeWidth={1.8}
            style={{ animation: "spin 0.8s linear infinite", flexShrink: 0 }}
            aria-label={t("sidebar.agentRunning")}
            role="status"
          />
        ) : (
          <span className="codex-session-state" data-unread={unread} />
        )}
        <input
          value={value}
          autoFocus
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => setValue(event.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") setRenaming(false); }}
        />
      </div>
      ) : (
      <button type="button" className="codex-session-main" onClick={onSelect} title={rowTitle}>
        {running ? (
          <LoaderCircle
            className="codex-session-running"
            size={11}
            strokeWidth={1.8}
            style={{ animation: "spin 0.8s linear infinite", flexShrink: 0 }}
            aria-label={t("sidebar.agentRunning")}
            role="status"
          />
        ) : (
          <span className="codex-session-state" data-unread={unread} />
        )}
        {isRecent && projectPrefix && <span className="codex-recent-project-prefix" title={projectPath}>{projectPrefix}</span>}
        <span className={`codex-session-title${isRecent ? " codex-recent-session-title" : ""}`}>{title}</span>
        {attention && (
          <span className="codex-session-attention" title={t("i18n.attentionNeeded")} aria-label={t("i18n.attentionNeeded")}>!</span>
        )}
      </button>
      )}
      {isRecent && pinned && onTogglePinned && (
        <IconButton label={t("sidebar.unpin")} onClick={onTogglePinned}>
          <Pin size={13} strokeWidth={1.8} fill="currentColor" aria-hidden="true" />
        </IconButton>
      )}
      {isRecent && relativeTime ? <span className="codex-recent-session-time">{relativeTime}</span> : null}
      {(!session.transient || (isRecent && onRemoveFromRecent)) && (
        <div className="codex-session-menu-wrap">
          <IconButton ref={menuButtonRef} label={t("sidebar.sessionActions")} onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setMenuPos((current) => current ? null : {
              left: Math.max(8, Math.min(window.innerWidth - 180, rect.right - 172)),
              top: Math.max(8, Math.min(window.innerHeight - (isRecent ? 232 : 178), rect.bottom + 2)),
            });
          }}>
            <Ellipsis size={14} aria-hidden="true" />
          </IconButton>
          {menuPos && createPortal(
            <div ref={menuRef} className="codex-project-menu codex-project-menu-portal" role="menu" style={{ left: menuPos.left, top: menuPos.top }}>
              {isRecent && !session.transient && !pinned && onTogglePinned && (
                <button type="button" role="menuitem" onClick={() => { setMenuPos(null); onTogglePinned(); }}><Pin size={14} aria-hidden="true" />{t("sidebar.pin")}</button>
              )}
              {!session.transient && onToggleStar && (
                <button type="button" role="menuitem" onClick={() => { setMenuPos(null); onToggleStar(); }}>{starred ? <StarOff size={14} aria-hidden="true" /> : <Star size={14} aria-hidden="true" />}{starred ? t("sidebar.unstar") : t("sidebar.star")}</button>
              )}
              {!session.transient && <button type="button" role="menuitem" onClick={() => { setValue(title); setRenaming(true); setMenuPos(null); }}><Pencil size={14} aria-hidden="true" />{t("sidebar.rename")}</button>}
              {!session.transient && (
                <button type="button" role="menuitem" disabled={running || duplicating}
                  title={running ? t("sidebar.duplicateRunning") : undefined}
                  onClick={() => { setMenuPos(null); void duplicate(); }}>
                  <Copy size={14} aria-hidden="true" />{t("sidebar.duplicateSession")}
                </button>
              )}
              {isRecent && onRemoveFromRecent && (
                <button type="button" role="menuitem" onClick={() => { setMenuPos(null); onRemoveFromRecent(); }}><ListMinus size={14} aria-hidden="true" />{t("sidebar.removeFromRecent")}</button>
              )}
              {!session.transient && (
                <>
                  <button type="button" role="menuitem" onClick={() => { setMenuPos(null); onArchive(); }}><Archive size={14} aria-hidden="true" />{t("sidebar.archiveSession")}</button>
                  <button type="button" role="menuitem" className="danger" onClick={() => { setMenuPos(null); setRowError(null); void remove(); }}><Trash2 size={14} aria-hidden="true" />{t("sidebar.delete")}</button>
                </>
              )}
            </div>,
            document.body,
          )}
        </div>
      )}
    </div>
    {rowError && <div role="alert" className="codex-row-error">{rowError}</div>}
    </>
  );
}
