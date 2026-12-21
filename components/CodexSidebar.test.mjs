import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { filterProjectSessions, sidebarSessionTitle } = await jiti.import("../lib/codex-sidebar-search.ts");

const sidebar = await readFile(new URL("./CodexSidebar.tsx", import.meta.url), "utf8");
const shell = await readFile(new URL("./AppShell.tsx", import.meta.url), "utf8");
const settings = await readFile(new URL("./SettingsPage.tsx", import.meta.url), "utf8");
const styles = await readFile(new URL("../app/globals.css", import.meta.url), "utf8");

test("project groups load, persist, filter and mutate through the API", () => {
  assert.match(sidebar, /import \{ ProjectGroupTabs \} from "\.\/ProjectGroupTabs"/);
  for (const helper of ["filterProjectsByGroup", "projectGroupCounts", "nextGroupId"]) assert.match(sidebar, new RegExp(`\\b${helper}\\b`));
  assert.match(sidebar, /fetch\("\/api\/project-groups", \{ cache: "no-store" \}\)/);
  assert.match(sidebar, /method: "PUT"[\s\S]*?JSON\.stringify\(\{ groups: op\.next\(state\.groups\), expectedGroupIds: state\.groups\.map\(\(group\) => group\.id\) \}\)/);
  assert.match(sidebar, /`\/api\/project-groups\?id=\$\{encodeURIComponent\(op\.id\)\}`[\s\S]*?method: "DELETE"/);
  assert.match(sidebar, /method: "PATCH"[\s\S]*?JSON\.stringify\(\{ path: op\.path, groupIds: op\.next\(groupIdsFor\(state\.members, op\.path\)\) \}\)/);
  assert.match(sidebar, /pi-web:active-project-group/);
  assert.match(sidebar, /localStorage\.setItem\(ACTIVE_GROUP_STORAGE_KEY, activeGroupId\)/);
  assert.match(sidebar, /localStorage\.removeItem\(ACTIVE_GROUP_STORAGE_KEY\)/);
  assert.match(sidebar, /projectGroupCounts\(allActiveProjects, groups, members\)/);
  assert.match(sidebar, /filterProjectsByGroup\(allActiveProjects, members, activeGroupId\)/);
  assert.match(sidebar, /<ProjectGroupTabs[\s\S]*?className="codex-sidebar-navigation"/);
  const starred = sidebar.slice(sidebar.indexOf("const starredSessions ="), sidebar.indexOf("const quickSearch ="));
  assert.match(starred, /visibleSessions/);
  assert.doesNotMatch(starred, /activeGroupId|activeProjects|filterProjectsByGroup|members/);
  const menu = sidebar.slice(sidebar.indexOf("{menuProject && createPortal"), sidebar.indexOf("{pendingConfirmation?.type"));
  assert.match(menu, /sidebar\.groupClear/);
  assert.match(menu, /sortedGroups\.map/);
  assert.match(menu, /role="menuitemcheckbox"[\s\S]*?aria-checked=\{checked\}/);
  assert.match(menu, /toggleProjectGroup\(project\.path, group\.id\)/);
  assert.match(menu, /setProjectGroups\(project\.path, \[\], true\)/);
  // Toggling keeps the menu open so several labels can be set in a row.
  assert.doesNotMatch(menu, /toggleProjectGroup[\s\S]*?setMenuProject\(null\)[\s\S]*?toggleProjectGroup/);
  assert.match(sidebar, /const checked = isInGroup\(members, project\.path, group\.id\)/);
});

test("collapse all projects preserves the section and search can be collapsed", () => {
  const section = sidebar.slice(sidebar.indexOf('className="codex-sidebar-section-heading codex-sidebar-workspace-title"'), sidebar.indexOf('{visibleProjects.map'));
  assert.match(section, /sidebar\.collapseAllProjects/);
  assert.match(section, /new Set\(\[\.\.\.current, \.\.\.allActiveProjects\.map\(\(project\) => project\.path\)\]\)/);
  assert.match(section, /setSearchCollapseOverride\(true\)/);
  assert.doesNotMatch(section, /setProjectsOpen\(false\)/);
  assert.match(sidebar, /filterQuery && !searchCollapseOverride \? matchingSessions\.length > 0 : !collapsed\.has\(project\.path\)/);
  assert.match(sidebar, /writeStringSet\(COLLAPSED_STORAGE_KEY, collapsed\)/);
});

test("AppShell renders the Codex project sidebar instead of the legacy sidebar", () => {
  assert.match(shell, /import \{ CodexSidebar \} from "\.\/CodexSidebar"/);
  assert.match(shell, /<CodexSidebar/);
  assert.doesNotMatch(shell, /<SessionSidebar/);
});

test("sidebar title drops markdown links", () => {
  assert.equal(sidebarSessionTitle({
    id: "s1",
    firstMessage: "[Release: Pi 0.86.0 · News · Pi](https://pi.dev/news/releases/0.86.0)",
  }), "Release: Pi 0.86.0 · News · Pi");
});

test("sidebar shows a skeleton while sessions load", () => {
  assert.match(sidebar, /codex-sidebar-skeleton/);
  assert.match(styles, /@keyframes codex-skeleton/);
});

test("brand header keeps refresh separate from workspace controls", () => {
  assert.match(sidebar, /onToggleSidebar\?: \(\) => void/);
  assert.match(sidebar, /codex-sidebar-brand-header[\s\S]*?codex-sidebar-brand[\s\S]*?sidebar\.refresh[\s\S]*?codex-sidebar-new-task/);
  assert.match(sidebar, /codex-sidebar-workspace-actions[\s\S]*?sidebar\.searchProjects[\s\S]*?sidebar\.addProject[\s\S]*?sidebar\.hide/);
  assert.match(styles, /\.codex-sidebar-icon-button\s*\{[\s\S]*?width:\s*28px;[\s\S]*?height:\s*28px;/);
  assert.match(shell, /<CodexSidebar[\s\S]*?onToggleSidebar=\{handleSidebarToggle\}/);
});

test("new task keeps its shortcut accessible without a visible key hint", () => {
  assert.match(sidebar, /aria-keyshortcuts="Control\+Alt\+N"/);
  assert.match(sidebar, /title=\{`\$\{t\("sidebar\.newTask"\)\} \(Ctrl\+Alt\+N\)`\}/);
  assert.doesNotMatch(sidebar, /<kbd>⌃⌥N<\/kbd>/);
});

test("keeps the search field compact until requested", () => {
  assert.match(styles, /\.codex-sidebar-search-wrap\s*\{[\s\S]*?height:\s*32px;[\s\S]*?margin:\s*0 10px 5px;[\s\S]*?flex-shrink:\s*0;/);
  assert.match(styles, /\.codex-sidebar-new-task\s*\{[\s\S]*?height:\s*34px;[\s\S]*?background: var\(--bg-panel\);/);
  assert.match(sidebar, /projectSearchOpen && \(/);
  assert.doesNotMatch(styles, /\.codex-sidebar-search-shortcut/);
  assert.doesNotMatch(sidebar, /<kbd>⌘K<\/kbd>/);
  assert.match(styles, /@media \(max-width: 640px\)[\s\S]*?\.codex-sidebar-search-wrap\s*\{[\s\S]*?height:\s*40px;/);
});

test("project management exposes persistence-backed full actions", () => {
  assert.match(sidebar, /fetch\("\/api\/projects"/);
  assert.match(sidebar, /method: "PATCH"/);
  assert.match(sidebar, /\{ path, update: serializedUpdate \}/);
  assert.match(sidebar, /\{ order: next\.map\(\(project\) => project\.path\) \}/);
  for (const action of ["pin", "moveUp", "moveDown", "renameProject", "archiveProject", "removeProject"]) {
    assert.match(sidebar, new RegExp(`sidebar\\.${action}`));
  }
  assert.match(settings, /sidebar\.restoreProject/);
  assert.doesNotMatch(sidebar, /setShowArchived/);
});

test("project sorting supports drag and keyboard-accessible menu actions", () => {
  assert.match(sidebar, /draggable=\{!renamingProject\}/);
  assert.match(sidebar, /onDrop=\{\(\) => reorderProject\(project\.path\)\}/);
  assert.match(sidebar, /role="menuitem"/);
  assert.match(sidebar, /type="button"\s+className="codex-project-main"/);
  assert.match(sidebar, /<button type="button" className="codex-session-main"/);
});

test("session delete skips the confirmation dialog and reports errors inline", () => {
  assert.doesNotMatch(sidebar, /deleteConfirmationOpen/);
  assert.match(sidebar, /setRowError\(null\); void remove\(\)/);
  assert.match(sidebar, /className="codex-row-error"/);
  assert.match(sidebar, /role="alert"/);
  assert.match(styles, /\.codex-row-error \{[^}]*color: var\(--error\)/);
});

test("keeps the file explorer out of the project sidebar", () => {
  assert.doesNotMatch(sidebar, /<FileExplorer/);
  assert.doesNotMatch(sidebar, /files\.explorer/);
  assert.doesNotMatch(sidebar, /saveExplorerOpen/);
  assert.match(sidebar, /<GitChangesPanel/);
  assert.match(sidebar, /gitRefreshKey\?: number/);
  assert.match(sidebar, /onOpenFile\?:/);
});

test("settings footer is a gear with a label", () => {
  assert.match(shell, /className="codex-sidebar-footer-item"/);
  assert.match(shell, /<Settings size=\{14\}/);
  assert.match(shell, /codex-sidebar-footer-item-label"[^>]*>\{translate\("common\.settings"\)\}<\/span>/);
  assert.match(styles, /\.codex-sidebar-footer-item \{[\s\S]*?width: 100%/);
});

test("sidebar header restores restrained branding above the compact workspace toolbar", () => {
  assert.match(sidebar, /className="codex-sidebar-brand-header"/);
  assert.match(sidebar, /className="codex-sidebar-brand">Pi Web<\/div>/);
  assert.match(sidebar, /<RefreshCw size=\{14\}/);
  assert.match(sidebar, /className="codex-sidebar-new-task"/);
  assert.match(sidebar, /className="codex-sidebar-workspace-toolbar"/);
  assert.match(sidebar, /className="codex-sidebar-search-trigger"/);
  assert.match(styles, /\.codex-sidebar-brand-header \{[\s\S]*?height:\s*40px;/);
  assert.match(styles, /\.codex-sidebar-new-task \{[\s\S]*?background: var\(--bg-panel\)/);
});

test("running projects expose a Codex-style activity spinner", () => {
  assert.match(sidebar, /new EventSource\("\/api\/agent\/running\/events"\)/);
  assert.match(sidebar, /const completed = \[\.\.\.previous\]\.filter\(\(id\) => !activeRootIds\.has\(id\)\)/);
  assert.match(sidebar, /const completedInBackground = completed\.filter\(\(id\) => id !== selectedSessionId\)/);
  assert.match(sidebar, /runningCount > 0/);
  assert.match(sidebar, /className="codex-project-running"/);
  assert.match(sidebar, /<LoaderCircle size=\{12\}/);
  assert.match(sidebar, /className="codex-session-running"/);
  assert.match(sidebar, /style=\{\{ animation: "spin 0\.8s linear infinite"/);
  assert.match(styles, /prefers-reduced-motion: reduce[\s\S]*?animation: spin 2\.4s linear infinite !important/);
  assert.match(sidebar, /role="status"/);
});

test("running stream survives a dropped EventSource instead of freezing the spinner", () => {
  // Gecko does not reliably reconnect an EventSource (Bugzilla 1706003), so the
  // sidebar must reconnect itself and reconcile against the snapshot route.
  assert.match(sidebar, /events\.onerror = \(\) => \{[\s\S]*?void syncRunningSnapshot\(\)[\s\S]*?retryTimer = setTimeout\(connect, delay\)/);
  assert.match(sidebar, /const syncRunningSnapshot = useCallback\(async \(\) => \{[\s\S]*?fetch\("\/api\/agent\/running", \{ cache: "no-store" \}\)/);
  assert.match(sidebar, /runningStreamIsLive[\s\S]*?Date\.now\(\) - stream\.lastMessageAt < RUNNING_EVENTS_STALE_MS/);
  // Polling is the fallback only: never race a live stream with an older snapshot.
  assert.match(sidebar, /const syncIfStreamDown = \(\) => \{[\s\S]*?if \(runningStreamIsLive\(\)\) return;[\s\S]*?void syncRunningSnapshot\(\)/);
  assert.match(sidebar, /setInterval\(syncIfStreamDown, RUNNING_SNAPSHOT_POLL_MS\)/);
  assert.match(sidebar, /document\.visibilityState === "visible"[\s\S]*?\} else \{[\s\S]*?stopPolling\(\)/);
  assert.match(sidebar, /window\.addEventListener\("pageshow", onResume\)/);
  assert.match(sidebar, /window\.addEventListener\("online", onResume\)/);
});

test("preserves desktop session context menus and styled dirty-worktree confirmation", () => {
  assert.match(sidebar, /dispatchSessionRowContextMenu\(\{/);
  assert.match(sidebar, /setPendingConfirmation\(\{ type: "worktree", path \}\)/);
  assert.match(sidebar, /<DialogShell[\s\S]*?sidebar\.forceRemoveCheckout/);
  assert.match(sidebar, /removeWorktree\(path, true\)/);
  assert.doesNotMatch(sidebar, /window\.confirm/);
});

test("starred sessions live in a flat section below projects and are server-backed", () => {
  // The ids arrive as props: /api/session-flags keeps them shared across browsers.
  assert.match(sidebar, /starredIds: ReadonlySet<string>/);
  assert.match(sidebar, /onSetStarred: \(id: string, value: boolean\) => void/);
  assert.match(sidebar, /onSetStarred\(sessionId, !starredIds\.has\(sessionId\)\)/);
  assert.doesNotMatch(sidebar, /readStarredSessionIds|writeStarredSessionIds/);
  assert.match(sidebar, /className="codex-sidebar-section codex-sidebar-starred"/);
  assert.match(sidebar, /const starredSessions = useMemo/);
  assert.match(sidebar, /starredSessions\.map\(\(session\) => \(/);
  assert.match(sidebar, /starred=\{starredIds\.has\(session\.id\)\}/);
  assert.match(sidebar, /onToggleStar=\{\(\) => toggleStarred\(session\.id\)\}/);
  assert.match(sidebar, /sidebar\.starred/);
  assert.match(sidebar, /sidebar\.star/);
  assert.match(sidebar, /sidebar\.unstar/);
  assert.match(sidebar, /pi-web:starred-open/);
  assert.match(sidebar, /localStorage\.setItem\(STARRED_OPEN_STORAGE_KEY, starredOpen \? "1" : "0"\)/);
  assert.match(sidebar, /archivedIds\.has\(session\.id\)/);
});

test("session overflow menu portals, dismisses, and archives through the server", () => {
  assert.match(sidebar, /archivedIds: ReadonlySet<string>/);
  assert.match(sidebar, /onSetArchived: \(ids: string \| string\[\], value: boolean\) => void/);
  assert.match(sidebar, /onSetArchived\(session\.id, true\)/);
  assert.doesNotMatch(sidebar, /readArchivedSessionIds|writeArchivedSessionIds/);
  assert.match(sidebar, /archivedIds\.has\(session\.id\) \|\| seen\.has\(session\.id\)/);
  assert.match(sidebar, /sidebar\.archiveSession/);
  assert.match(sidebar, /codex-project-menu-portal/);
  assert.match(sidebar, /document\.addEventListener\("mousedown", onPointerDown\)/);
  assert.match(sidebar, /document\.addEventListener\("keydown", onKeyDown, true\)/);
  assert.match(settings, /sidebar\.restoreSession/);
  assert.match(settings, /onRestoreArchivedSession\(id\)/);
});

test("desktop sidebar exposes new task, projects, and recent sessions", () => {
  assert.match(sidebar, /className="codex-sidebar-new-task"/);
  assert.match(sidebar, /sidebar\.newTask/);
  assert.match(sidebar, /sidebar\.projects/);
  assert.match(sidebar, /sidebar\.recent/);
  assert.match(sidebar, /buildRecentProjectGroups\(visibleSessions, activeProjects, archivedIds, pinnedRecentIds, 8, hiddenRecentAt\)/);
  assert.match(sidebar, /filterRecentProjectGroups\(buildRecentProjectGroups\(visibleSessions, activeProjects, archivedIds, pinnedRecentIds, 8, hiddenRecentAt\), filterQuery\)/);
  assert.match(sidebar, /recentProjectGroups\.map/);
});

test("recent and projects share one navigation scroll surface", () => {
  const navigationIndex = sidebar.indexOf('className="codex-sidebar-navigation"');
  const recentIndex = sidebar.indexOf('className="codex-sidebar-section codex-sidebar-recent"');
  const projectIndex = sidebar.indexOf('className="codex-sidebar-project-list"');

  assert.ok(navigationIndex >= 0, "missing sidebar navigation scroll owner");
  assert.ok(navigationIndex < recentIndex, "navigation should wrap recent");
  assert.ok(recentIndex < projectIndex, "recent should render before projects");
  assert.match(sidebar, /className="codex-sidebar-navigation"[\s\S]*?className="codex-sidebar-project-list"[\s\S]*?<\/section>\s*<section className="codex-sidebar-section codex-sidebar-starred">[\s\S]*?<\/section>\s*<\/div>\s*\{selectedProject/);

  assert.match(styles, /\.codex-sidebar-navigation \{[\s\S]*?min-height: 0;[\s\S]*?flex: 1 1 auto;[\s\S]*?overflow-y: auto;/);
  assert.doesNotMatch(styles, /\.codex-sidebar-recent \{[^}]*max-height:/);
  assert.match(styles, /\.codex-sidebar-recent \{[^}]*overflow: visible;/);
  assert.match(styles, /\.codex-sidebar-recent > \[role="list"\] \{[^}]*overflow: visible;/);
  assert.match(styles, /\.codex-sidebar-project-list \{[^}]*overflow: visible;/);
});

test("project actions stay at the top; only the heading sits with the list", () => {
  const toolbarIndex = sidebar.indexOf('className="codex-sidebar-workspace-toolbar"');
  const recentIndex = sidebar.indexOf('className="codex-sidebar-section codex-sidebar-recent"');
  const headingIndex = sidebar.indexOf('className="codex-sidebar-section-heading codex-sidebar-workspace-title"');
  const projectIndex = sidebar.indexOf('className="codex-sidebar-project-list"');
  assert.ok(toolbarIndex >= 0 && recentIndex >= 0 && headingIndex >= 0 && projectIndex >= 0);
  assert.ok(toolbarIndex < recentIndex, "search/add/hide should stay above recent");
  assert.ok(recentIndex < headingIndex, "projects heading should follow recent");
  assert.ok(headingIndex < projectIndex, "projects heading should sit above the project list");
});

test("projects section is collapsible and persists like recent", () => {
  assert.match(sidebar, /const \[projectsOpen, setProjectsOpen\] = useState\(readProjectsOpen\)/);
  assert.match(sidebar, /onClick=\{\(\) => setProjectsOpen\(\(open\) => !open\)\}/);
  assert.match(sidebar, /aria-expanded=\{projectsOpen\}/);
  assert.match(sidebar, /\{projectsOpen && \([\s\S]*?className="codex-sidebar-project-list"/);
  assert.match(sidebar, /pi-web:projects-open/);
  assert.match(sidebar, /localStorage\.setItem\(PROJECTS_OPEN_STORAGE_KEY, projectsOpen \? "1" : "0"\)/);
});

test("project rows expand to list their sessions", () => {
  assert.match(sidebar, /const matchingSessions = filterProjectSessions\(project, filterQuery\)/);
  assert.match(sidebar, /className="codex-project-sessions"/);
  assert.match(sidebar, /discloseProjectSessions\(matchingSessions, limit, selectedSessionId, activeRootIds, unreadIds\)/);
  assert.match(sidebar, /disclosedSessions\.map/);
  assert.match(sidebar, /setProjectLimits\(\{\}\)/);
  assert.match(sidebar, /\[project\.path\]: \(current\[project\.path\] \?\? PROJECT_SESSION_INITIAL_LIMIT\) \+ PROJECT_SESSION_INCREMENT/);
  assert.match(sidebar, /<Chevron open=\{open\} \/>/);
});

test("keyboard disclosure restores focus within the affected project after rendering", () => {
  assert.match(sidebar, /if \(event\.detail === 0\)/);
  assert.match(sidebar, /next\.visible\.find\(\(session\) => !shownIds\.has\(session\.id\)\)/);
  assert.match(sidebar, /useLayoutEffect\(\(\) => \{\s*const intent = disclosureFocusRef\.current/);
  assert.match(sidebar, /projectElementsRef\.current\.get\(intent\.project\)/);
  assert.match(sidebar, /data-project-session-id/);
  assert.match(sidebar, /\[data-disclosure-more\]/);
  assert.match(sidebar, /\.codex-project-row > button\.codex-project-main/);
});

test("fresh project disclosure keeps only the current project open", () => {
  assert.match(sidebar, /pi-web:project-disclosure-initialized/);
  assert.match(sidebar, /function hasStorageValue\(key: string\): boolean/);
  assert.match(sidebar, /projectDisclosureInitializedRef = useRef\([\s\S]*?hasStorageValue\(PROJECT_DISCLOSURE_INITIALIZED_KEY\)[\s\S]*?hasStorageValue\(COLLAPSED_STORAGE_KEY\)/);
  assert.match(sidebar, /collapseDefaultsInitializedRef = useRef\(false\)/);
  assert.match(sidebar, /if \(projectDisclosureInitializedRef\.current\) return/);
  assert.match(sidebar, /project\.path !== currentPath/);
  assert.match(sidebar, /setCollapsed\(new Set\(inactivePaths\)\)/);
});

test("recent sessions are grouped by project and preserve activity and session management", () => {
  assert.match(sidebar, /className="codex-recent-project-group"/);
  assert.match(sidebar, /className="codex-recent-project-heading"/);
  assert.match(sidebar, /projectSessions\.map\(\(session\) => \(/);
  assert.match(sidebar, /<SessionRow[\s\S]*?variant="recent"/);
  assert.match(sidebar, /pinned=\{pinnedRecentIds\.has\(session\.id\)\}/);
  assert.match(sidebar, /onTogglePinned=\{\(\) => onSetPinnedRecent\(session\.id, !pinnedRecentIds\.has\(session\.id\)\)\}/);
  assert.match(sidebar, /relativeTime=\{formatRelativeTime\(session\.modified, locale\)\}/);
  assert.match(sidebar, /sidebar\.unpin/);
  assert.match(sidebar, /sidebar\.pin/);
  assert.match(sidebar, /data-selected=\{selected\}/);
  assert.match(sidebar, /dispatchSessionRowContextMenu/);
  assert.match(sidebar, /sidebar\.archiveSession/);
  assert.match(sidebar, /method: "DELETE"/);
  assert.match(sidebar, /setRecentOpen\(\(open\) => !open\)/);
  assert.match(sidebar, /aria-expanded=\{recentOpen\}/);
  assert.match(sidebar, /pi-web:recent-open/);
});

test("recent menu can remove a session from Recent while keeping its project row and file", () => {
  const recentRow = sidebar.slice(sidebar.indexOf("{projectSessions.map((session) => ("), sidebar.indexOf("<section className=\"codex-sidebar-section\">", sidebar.indexOf("{projectSessions.map((session) => (")));
  const sessionRow = sidebar.slice(sidebar.indexOf("function SessionRow("));
  assert.match(recentRow, /onRemoveFromRecent=\{\(\) => \{/);
  assert.match(recentRow, /setHiddenRecentAt\(\(current\) => new Map\(current\)\.set\(session\.id, session\.modified\)\)/);
  assert.match(recentRow, /if \(pinnedRecentIds\.has\(session\.id\)\) onSetPinnedRecent\(session\.id, false\)/);
  assert.match(sessionRow, /\{isRecent && onRemoveFromRecent && \([\s\S]*?sidebar\.removeFromRecent/);
  assert.match(sidebar, /writeHiddenRecentSessions\(hiddenRecentAt\)/);
  assert.match(sidebar, /pruneHiddenRecentSessions\(current, visibleSessions\)/);
  assert.match(sessionRow, /\(!session\.transient \|\| \(isRecent && onRemoveFromRecent\)\)/);
  assert.match(sessionRow, /\{!session\.transient && \([\s\S]*?sidebar\.archiveSession/);
  assert.doesNotMatch(recentRow, /method: "DELETE"/);
  assert.doesNotMatch(sidebar.slice(sidebar.indexOf("{matchingSessions.map((session) => ("), sidebar.indexOf("</div>", sidebar.indexOf("{matchingSessions.map((session) => ("))), /onRemoveFromRecent=/);
});

test("recent session pin appears inline only after pinning through the overflow menu", () => {
  const sessionRow = sidebar.slice(sidebar.indexOf("function SessionRow("));
  assert.match(sessionRow, /\{isRecent && pinned && onTogglePinned && \([\s\S]*?label=\{t\("sidebar\.unpin"\)\}[\s\S]*?<Pin size=\{13\}[^>]*fill="currentColor"/);
  assert.match(sessionRow, /\{isRecent && !session\.transient && !pinned && onTogglePinned && \([\s\S]*?role="menuitem"[^>]*onClick=\{\(\) => \{ setMenuPos\(null\); onTogglePinned\(\); \}\}[^>]*><Pin size=\{14\}[^>]*>\{t\("sidebar\.pin"\)\}/);
  assert.doesNotMatch(sessionRow, /label=\{pinned \? t\("sidebar\.unpin"\) : t\("sidebar\.pin"\)\}/);
});

test("desktop sidebar rows keep more air without changing type", () => {
  assert.match(styles, /\.codex-sidebar-section-heading \{[\s\S]*?height: 36px;/);
  assert.doesNotMatch(styles, /\.codex-sidebar-recent \{[^}]*border-bottom:/);
  assert.match(styles, /\.codex-sidebar-recent > \[role="list"\] \{[\s\S]*?padding: 6px 8px 4px;/);
  assert.match(styles, /\.codex-recent-project-heading \{[\s\S]*?min-height: 28px;/);
  assert.match(styles, /\.codex-recent-session-row > \.codex-sidebar-icon-button \{[\s\S]*?width: 24px;/);
  assert.match(styles, /\.codex-sidebar-project-list \{[\s\S]*?padding: 4px 8px 10px;/);
  assert.match(styles, /\.codex-recent-session-row \{ height: 38px; \}/);
  assert.match(styles, /\.codex-project \{ margin-bottom: 4px; \}/);
  assert.match(styles, /\.codex-project-row \{[\s\S]*?min-height: 36px;/);
  assert.match(styles, /\.codex-project-main \{[\s\S]*?height: 36px;/);
  assert.match(styles, /\.codex-session-row \{[\s\S]*?height: 34px;/);
  assert.match(styles, /\.codex-session-main \{[\s\S]*?height: 34px;/);
  assert.match(styles, /@media \(max-width: 640px\)[\s\S]*?\.codex-session-row,[\s\S]*?height: 40px;/);
});

test("sidebar buttons inherit family only so Recent matches Projects type", () => {
  assert.match(styles, /\.codex-sidebar button,\s*\n\.codex-sidebar input \{\s*\n  font-family: inherit;/);
  assert.doesNotMatch(styles, /\.codex-sidebar button,\s*\n\.codex-sidebar input \{[^}]*font:\s*inherit/);
  assert.match(styles, /\.codex-sidebar-tool-heading \{[\s\S]*?font-size: var\(--text-meta\)/);
});

test("recent and projects use spacing instead of a divider", () => {
  assert.match(styles, /\.codex-sidebar-section-heading,[\s\S]*?\.codex-sidebar-workspace-title \{[\s\S]*?font-size: var\(--text-ui\);[\s\S]*?font-weight: var\(--weight-semibold\);/);
  assert.match(styles, /\.codex-sidebar-workspace-title \{[\s\S]*?height: 32px;[\s\S]*?margin-top: 10px;[\s\S]*?padding: 0 10px;/);
  assert.match(styles, /\.codex-sidebar-recent > \[role="list"\] \{[\s\S]*?padding: 6px 8px 4px;/);
  assert.doesNotMatch(styles, /\.codex-sidebar-recent \{[^}]*border-bottom:/);
  assert.doesNotMatch(styles, /\.codex-sidebar-workspace-title \{[^}]*border-/);
});

test("selected session leads over its selected project", () => {
  assert.match(styles, /\.codex-project-row\[data-selected="true"\] \{ color: var\(--text\); background: transparent; \}/);
  assert.match(styles, /\.codex-project-row\[data-selected="true"\] \.codex-project-name \{ font-weight: var\(--weight-semibold\); \}/);
  assert.match(styles, /\.codex-session-row\[data-selected="true"\] \{ color: var\(--text\); background: var\(--bg-selected\); \}/);
});

test("sidebar recomposition preserves worktree switching and creation", () => {
  assert.match(sidebar, /className="codex-worktree-block"/);
  assert.match(sidebar, /\/api\/worktrees/);
  assert.match(sidebar, /createWorktree/);
  assert.match(sidebar, /removeWorktree/);
  assert.match(sidebar, /sidebar\.forceRemoveCheckout/);
});

test("long worktree lists scroll below a fixed heading", () => {
  const block = styles.match(/\.codex-worktree-block \{([^}]*)\}/)?.[1];
  const list = styles.match(/\.codex-worktree-list \{([^}]*)\}/)?.[1];

  assert.ok(block, "missing .codex-worktree-block layout rule");
  assert.match(block, /display:\s*flex/);
  assert.match(block, /flex-direction:\s*column/);
  assert.match(block, /min-height:\s*0/);

  assert.ok(list, "missing .codex-worktree-list layout rule");
  assert.match(list, /min-height:\s*0/);
  assert.match(list, /overflow-y:\s*auto/);
});

test("searches sessions and exposes a Codex-style quick switcher", () => {
  assert.match(sidebar, /function sessionTitle\(session: SessionInfo\)/);
  assert.match(sidebar, /visibleSessions\.filter\(\(session\) =>/);
  assert.match(sidebar, /<dialog/);
  assert.match(sidebar, /showModal\(\)/);
  assert.match(sidebar, /event\.key === "k"[\s\S]*?metaKey|event\.key === "k"[\s\S]*?ctrlKey/);
  assert.match(sidebar, /ArrowDown/);
  assert.match(sidebar, /ArrowUp/);
  assert.match(sidebar, /sidebar\.quickSwitcher/);
});

test("project search keeps all sessions while session-only search narrows the rows", () => {
  const project = {
    path: "/work/pi-web",
    pinned: false,
    archived: false,
    removed: false,
    order: 0,
    latestModified: "2026-08-13T00:00:00Z",
    sessions: [
      { id: "one", cwd: "/work/pi-web", firstMessage: "Fix sidebar navigation", modified: "2026-08-13T00:00:00Z" },
      { id: "two", cwd: "/work/pi-web", firstMessage: "Improve model settings", modified: "2026-08-12T00:00:00Z" },
    ],
  };

  assert.equal(filterProjectSessions(project, "pi-web")?.length, 2);
  assert.deepEqual(filterProjectSessions(project, "model")?.map((session) => session.id), ["two"]);
  assert.equal(filterProjectSessions(project, "missing"), null);
  assert.equal(filterProjectSessions({ ...project, archived: true }, "pi-web"), null);
});

test("automatic inventory refreshes are unforced and coalesced", () => {
  assert.match(sidebar, /useEffect\(\(\) => \{ void loadData\(false\); \}, \[loadData, refreshKey\]\)/);
  assert.doesNotMatch(sidebar, /loadData\(refreshKey !== undefined\)/);
  assert.match(sidebar, /loadDataInFlightRef = useRef<Promise<void> \| null>\(null\)/);
  assert.match(sidebar, /loadDataQueuedRef\.current = true/);
  assert.match(sidebar, /while \(loadDataQueuedRef\.current\)/);

  const forcedCalls = sidebar.match(/loadData\(true\)/g) ?? [];
  assert.equal(forcedCalls.length, 1, "only the manual refresh button may force a scan");
  assert.match(sidebar, /sidebar\.refresh[\s\S]*?loadData\(true\)/);
});

test("manual refresh spins the header button while the forced scan runs", () => {
  assert.match(sidebar, /const \[refreshing, setRefreshing\] = useState\(false\)/);
  assert.match(sidebar, /setRefreshing\(true\)[\s\S]*?loadData\(true\)[\s\S]*?setRefreshing\(false\)/);
  assert.match(sidebar, /busy=\{refreshing\}/);
  assert.match(sidebar, /aria-busy=\{busy \|\| undefined\}/);
  assert.match(sidebar, /refreshing \? \{ animation: "spin 0\.8s linear infinite" \}/);
});

test("session completion always refreshes inventory even when a done handler is set", () => {
  assert.match(sidebar, /if \(completed\.length\) \{[\s\S]*?onBackgroundTaskDone\?\.\(\);[\s\S]*?void loadData\(false\)/);
  assert.doesNotMatch(sidebar, /if \(!onBackgroundTaskDone\) void loadData\(false\)/);
});

test("initial running ids establish a baseline without a second inventory request", () => {
  assert.match(sidebar, /previousRunningRef = useRef<Set<string> \| null>\(null\)/);
  assert.match(sidebar, /previousRawRunningRef = useRef<Set<string> \| null>\(null\)/);
  assert.match(sidebar, /if \(previous === null\) \{[\s\S]*?previousRunningRef\.current = activeRootIds;[\s\S]*?return;/);
  assert.match(sidebar, /if \(previous === null\) \{[\s\S]*?previousRawRunningRef\.current = runningIds;[\s\S]*?return;/);
});

test("project archive-all menu action is disabled without visible sessions and closes after archiving", () => {
  assert.match(sidebar, /import \{ sessionIdsToArchive \} from "@\/lib\/sidebar-archive-all"/);
  assert.match(sidebar, /role="menuitem" disabled=\{project\.sessions\.length === 0\} onClick=\{\(\) => archiveAllSessions\(project\.path\)\}[\s\S]*?sidebar\.archiveAllSessions/);
  const handler = sidebar.slice(sidebar.indexOf("const archiveAllSessions ="), sidebar.indexOf("const closeQuickSwitcher ="));
  assert.match(handler, /sessionIdsToArchive\(sessions, projectPath, archivedIds\)/);
  assert.match(handler, /onSetArchived\(ids, true\)/);
  assert.match(handler, /setMenuProject\(null\)/);
  assert.doesNotMatch(handler, /updateProject\(|fetch\(/);
  assert.match(sidebar, /sidebar\.archiveProject/);
});

test("settings stays outside the initial AppShell module graph", () => {
  assert.doesNotMatch(shell, /import \{ SettingsPage \} from "\.\/SettingsPage"/);
  assert.match(shell, /lazy\(\(\) => import\("\.\/SettingsPage"\)/);
  assert.match(shell, /settingsOpen && \([\s\S]*?<Suspense/);
});

test("the active group tab is hydration-safe", async () => {
  const source = await readFile(new URL("./CodexSidebar.tsx", import.meta.url), "utf8");
  // The server cannot read localStorage, so the initial state must be null and
  // the saved tab applied in a mount effect. Otherwise hydration keeps the
  // server's aria-selected on 全部 and two tabs look selected.
  assert.match(source, /const \[activeGroupId, setActiveGroupId\] = useState<string \| null>\(null\)/);
  assert.match(source, /setActiveGroupId\(readActiveGroup\(\)\);\n\s*activeGroupInitializedRef\.current = true/);
  assert.match(source, /if \(!activeGroupInitializedRef\.current\) return;/);
});

test("group mutations send the base list and rebase on a 409", async () => {
  const source = await readFile(new URL("./CodexSidebar.tsx", import.meta.url), "utf8");
  assert.match(source, /expectedGroupIds: state\.groups\.map\(\(group\) => group\.id\)/);
  assert.match(source, /if \(response\.status === 409\) \{/);
  assert.match(source, /setGroupError\("sidebar\.groupChangedElsewhere"\)/);
  assert.match(source, /setGroupError\("sidebar\.groupSaveFailed"\)/);
  assert.match(source, /role="alert">\{t\(groupError\)\}/);
});

test("a group API failure does not take the session catalogue down", async () => {
  const source = await readFile(new URL("./CodexSidebar.tsx", import.meta.url), "utf8");
  assert.match(source, /fetch\("\/api\/project-groups", \{ cache: "no-store" \}\)[\s\S]*?\.catch\(\(\) => null\)/);
  assert.match(source, /if \(groupData === null\) \{\s*setGroupError\("sidebar\.groupLoadFailed"\);/);
});

test("returning to a background tab revalidates the shared groups", async () => {
  const source = await readFile(new URL("./CodexSidebar.tsx", import.meta.url), "utf8");
  assert.match(source, /Groups are shared between browsers[\s\S]*?void loadData\(false\);/);
});


test("recent label preference hydrates before persisting", () => {
  assert.match(sidebar, /useState<RecentProjectLabelMode>\(DEFAULT_RECENT_PROJECT_LABEL_MODE\)/);
  assert.match(sidebar, /useEffect\(\(\) => \{\s*let saved = DEFAULT_RECENT_PROJECT_LABEL_MODE;[\s\S]*?parseRecentProjectLabelMode\(localStorage\.getItem\(RECENT_PROJECT_LABEL_STORAGE_KEY\)\)[\s\S]*?setRecentLabelMode\(saved\);[\s\S]*?recentLabelInitializedRef\.current = true;\s*\}, \[\]\)/);
  assert.match(sidebar, /if \(!recentLabelInitializedRef\.current\) return;[\s\S]*?recentLabelPendingRef\.current !== recentLabelMode\) return;[\s\S]*?localStorage\.setItem\(RECENT_PROJECT_LABEL_STORAGE_KEY, recentLabelMode\)/);
});

test("recent label toggle and group rendering follow the heading plan", () => {
  const start = sidebar.indexOf('className="codex-sidebar-section codex-sidebar-recent"');
  const recent = sidebar.slice(start, sidebar.indexOf('<section className="codex-sidebar-section">', start));
  assert.match(recent, /<IconButton label=\{t\("sidebar\.recentLabelMode"\)\}[\s\S]*?event\.stopPropagation\(\); setRecentLabelMode\(\(mode\) => nextRecentProjectLabelMode\(mode\)\)/);
  for (const mode of ["Full", "Short", "Hidden"]) assert.ok(recent.includes("sidebar.recentLabelMode" + mode));
  assert.match(recent, /recentProjectGroups\.map\(\(\{ project, projectLabel, sessions: projectSessions \}\) => \{\s*const plan = planRecentProjectHeading\(recentLabelMode, projectSessions\.length\)/);
  assert.match(recent, /role="group" aria-label=\{projectLabel\} title=\{project\.path\}[\s\S]*?data-heading=\{plan\.heading \? "true" : undefined\}[\s\S]*?\{plan\.heading && \(\s*<div className="codex-recent-project-heading" data-compact=\{plan\.compact \? "true" : undefined\}/);
  assert.match(recent, /projectPrefix=\{plan\.prefix \? projectLabel : undefined\}\s*projectPath=\{project\.path\}/);
  const row = sidebar.slice(sidebar.indexOf("function SessionRow("));
  assert.match(row, /projectPrefix\?: string/);
  assert.match(row, /isRecent && projectPrefix && <span className="codex-recent-project-prefix" title=\{projectPath\}>\{projectPrefix\}<\/span>\}\s*<span className=\{`codex-session-title/);
});

test("label toggles queue as intents and rebase on the last confirmed state", () => {
  const source = sidebar;
  // The old single-flight guard returned early, so the second checkbox click in
  // a row of toggles was silently lost.
  assert.doesNotMatch(source, /if \(groupMutationRef\.current\) return;/);
  assert.match(source, /const groupOpsRef = useRef<GroupOp\[\]>\(\[\]\)/);
  assert.match(source, /const groupProcessingRef = useRef\(false\)/);
  assert.match(source, /groupOpsRef\.current\.push\(op\)/);
  assert.match(source, /groupOpsRef\.current\.shift\(\)/);
  assert.match(source, /while \(groupOpsRef\.current\.length > 0\)/);
  // The optimistic view is the confirmed state plus the pending intents, so a
  // failed write rolls back only itself and never drags a queued toggle along.
  assert.match(source, /const optimistic = groupOpsRef\.current\.reduce\(applyGroupOp, serverGroupStateRef\.current\)/);
  assert.match(source, /const request = groupRequestFor\(serverGroupStateRef\.current, op\)/);
  assert.match(source, /serverGroupStateRef\.current = \{ groups: data\.groups, members: data\.members \}/);
  // Group-list callbacks derive their next list from the queued base, not a
  // render closure, so two queued edits cannot drop each other's groups.
  assert.match(source, /putGroups\(\(current\) => \[\.\.\.current, group\]\)/);
  assert.match(source, /putGroups\(\(current\) => current\.map\(\(group\) => group\.id === id \? \{ \.\.\.group, name \} : group\)\)/);
  assert.match(source, /putGroups\(\(current\) => reorderGroups\(current, id, direction\) \?\? current\)/);
  // Label toggles must not lock the tab bar; only group-list writes do.
  assert.match(source, /setGroupBusy\(groupOpsRef\.current\.some\(\(op\) => op\.kind !== "set-tags"\)\)/);
});

test("project rows and recent headings show up to two group labels plus an overflow badge", () => {
  assert.match(sidebar, /const MAX_VISIBLE_TAGS = 2;/);
  assert.match(sidebar, /function projectTagGroups\(groups: readonly ProjectGroup\[\], members: Record<string, string\[\]>, path: string\): ProjectGroup\[\]/);
  assert.match(sidebar, /function ProjectTagChips\(\{ tags \}: \{ tags: ProjectGroup\[\] \}\)/);
  assert.match(sidebar, /tags\.slice\(0, MAX_VISIBLE_TAGS\)/);
  assert.match(sidebar, /<span key=\{tag\.id\} className="codex-project-tag">\{tag\.name\}<\/span>/, "duplicate group names are allowed, so chips key by id");
  assert.match(sidebar, /overflow > 0 && <span className="codex-project-tag" data-overflow="true">\+\{overflow\}<\/span>/);
  assert.match(sidebar, /<span className="codex-project-name">\{project\.name \?\? projectName\(project\.path\)\}<\/span>\s*<ProjectTagChips tags=\{projectTagGroups\(sortedGroups, members, project\.path\)\} \/>/);
  assert.match(sidebar, /recentLabelMode !== "hidden" && <ProjectTagChips tags=\{projectTagGroups\(sortedGroups, members, project\.path\)\} \/>/);
  // Running/unread dots aggregate every label of a project, not just one.
  const dots = sidebar.slice(sidebar.indexOf("const { runningGroupIds, unreadGroupIds }"), sidebar.indexOf("const recentProjectGroups"));
  assert.match(dots, /for \(const id of groupIdsFor\(members, project\.path\)\)/);
  assert.match(styles, /\.codex-project-tags \{/);
  assert.match(styles, /\.codex-project-tag\[data-overflow="true"\]/);
});

test("duplicating a session opens the copy and blocks it while the session runs", async () => {
  assert.match(sidebar, /fetch\(`\/api\/sessions\/\$\{encodeURIComponent\(session\.id\)\}\/duplicate`, \{ method: "POST" \}\)/);
  assert.match(sidebar, /if \(!body\?\.session\) throw new Error\("Duplicated session is missing from the catalogue"\)/);
  assert.match(sidebar, /onChanged\(\);\s*onDuplicated\?\.\(body\.session\)/);
  assert.match(sidebar, /disabled=\{running \|\| duplicating\}/);
  assert.match(sidebar, /title=\{running \? t\("sidebar\.duplicateRunning"\) : undefined\}/);
  // Selecting the copy must expand its project and switch to it.
  assert.match(sidebar, /const selectDuplicatedSession = useCallback\(\(session: SessionInfo\) => \{[\s\S]*?next\.delete\(session\.cwd\)[\s\S]*?selectSession\(session\);/);
  assert.equal([...sidebar.matchAll(/onDuplicated=\{selectDuplicatedSession\}/g)].length, 3, "recent, project tree and starred rows all wire it");
  const locales = await Promise.all(["en", "zh-CN"].map((locale) => readFile(new URL(`../lib/i18n/messages/${locale}.ts`, import.meta.url), "utf8")));
  for (const source of locales) {
    for (const key of ["sidebar.duplicateSession", "sidebar.duplicateRunning"]) assert.ok(source.includes(`"${key}"`));
  }
});
