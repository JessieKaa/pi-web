"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { createPortal } from "react-dom";
import { useI18n } from "@/hooks/useI18n";
import { DialogShell } from "./DialogShell";
import { MAX_GROUP_NAME_LENGTH } from "@/lib/project-groups";

export interface ProjectGroupTabItem { id: string; name: string }
export interface ProjectGroupTabsProps {
  groups: ProjectGroupTabItem[];
  /** Visible project count per group id; `all` for 全部. */
  counts: Record<string, number>;
  /** null = 全部 */
  activeGroupId: string | null;
  /** Groups containing a running session (small dot). */
  runningGroupIds?: ReadonlySet<string>;
  /** Groups containing an unread session (small dot). */
  unreadGroupIds?: ReadonlySet<string>;
  onSelect: (groupId: string | null) => void;
  onCreate: (name: string) => void;
  onRename: (groupId: string, name: string) => void;
  onDelete: (groupId: string) => void;
  onMove: (groupId: string, direction: "left" | "right") => void;
  busy?: boolean;
  maxGroups?: number;
}

export function ProjectGroupTabs({ groups, counts, activeGroupId, runningGroupIds, unreadGroupIds, onSelect, onCreate, onRename, onDelete, onMove, busy = false, maxGroups = 30 }: ProjectGroupTabsProps): React.ReactElement {
  const { t } = useI18n();
  const [focusId, setFocusId] = useState<string | null>(activeGroupId);
  const [editing, setEditing] = useState<string | null>(null); // empty string means creation
  const [value, setValue] = useState("");
  const [deleting, setDeleting] = useState<ProjectGroupTabItem | null>(null);
  const [menu, setMenu] = useState<{ id: string; left: number; top: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const tabRefs = useRef(new Map<string | null, HTMLDivElement>());
  const barRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  // Chip widths depend on the group names, so the strip can overflow in a 260px
  // rail. Arrows appear only then: a fade/sliver cue hid the very chip it hinted at.
  const [scrollState, setScrollState] = useState({ left: false, right: false });
  const ids = [null, ...groups.map((group) => group.id)];
  const focused = ids.includes(focusId) ? focusId : null;

  useEffect(() => {
    if (!menu) return;
    // The menu is portaled to <body>, so Tab does not reach it from the trigger.
    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus();
    });
    const outside = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !menuButtonRef.current?.contains(event.target as Node)) setMenu(null);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setMenu(null); menuButtonRef.current?.focus(); }
    };
    const close = () => setMenu(null);
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  const startRename = (group: ProjectGroupTabItem) => { if (!busy) { setValue(group.name); setEditing(group.id); setMenu(null); } };
  const finishEdit = () => {
    const name = value.trim();
    if (!busy && name && editing !== null) {
      if (editing === "") onCreate(name); else onRename(editing, name);
    }
    setEditing(null);
  };
  const input = (label: string) => (
    <input className="codex-group-tab-rename" autoFocus aria-label={label} placeholder={t("sidebar.groupNamePlaceholder")} value={value} disabled={busy} maxLength={MAX_GROUP_NAME_LENGTH}
      onChange={(event) => setValue(event.target.value)} onClick={(event) => event.stopPropagation()}
      onBlur={finishEdit} onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") { event.preventDefault(); finishEdit(); }
        if (event.key === "Escape") { event.preventDefault(); setEditing(null); }
      }} />
  );
  // The bar must never sit scrolled away from 全部: creating a group focuses the
  // rename input at the far end, and nothing scrolled back afterwards.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => setScrollState({
      left: bar.scrollLeft > 1,
      right: bar.scrollWidth - bar.scrollLeft - bar.clientWidth > 1,
    });
    measure();
    bar.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => { bar.removeEventListener("scroll", measure); observer.disconnect(); };
  }, [groups, editing]);

  // A vertical wheel over the strip should walk the groups sideways: the strip is
  // the only horizontal scroller in the rail, and a wheel there otherwise does
  // nothing (or scrolls the page away).
  useEffect(() => {
    const row = rowRef.current;
    const bar = barRef.current;
    if (!row || !bar) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey) return; // pinch-zoom stays the browser's
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      const max = bar.scrollWidth - bar.clientWidth;
      if (max <= 0) return;
      const next = Math.max(0, Math.min(max, bar.scrollLeft + delta));
      // At either end let the page keep the gesture instead of swallowing it.
      if (next === bar.scrollLeft) return;
      event.preventDefault();
      bar.scrollLeft = next;
    };
    // Bound to the whole row so hovering the gaps, arrows, or ＋ scrolls too.
    row.addEventListener("wheel", onWheel, { passive: false });
    return () => row.removeEventListener("wheel", onWheel);
  }, []);

  const scrollTabs = (direction: -1 | 1) => {
    const bar = barRef.current;
    if (!bar) return;
    bar.scrollBy({ left: direction * Math.max(80, bar.clientWidth - 40), behavior: "smooth" });
  };

  useEffect(() => {
    const bar = barRef.current;
    const active = tabRefs.current.get(activeGroupId);
    if (!bar) return;
    if (!active || activeGroupId === null) {
      bar.scrollLeft = 0;
      return;
    }
    const left = active.offsetLeft;
    if (left < bar.scrollLeft || left + active.offsetWidth > bar.scrollLeft + bar.clientWidth) {
      bar.scrollLeft = Math.max(0, left - 8);
    }
  }, [activeGroupId, groups, editing]);

  const selectedMenuGroup = groups.find((group) => group.id === menu?.id);
  return <>
    <div className="codex-group-tabs-row" ref={rowRef}>
    {scrollState.left && (
      <button type="button" className="codex-group-tabs-scroll" data-direction="left" aria-label={t("sidebar.groupScrollLeft")} onClick={() => scrollTabs(-1)}>
        <ChevronLeft size={13} aria-hidden="true" />
      </button>
    )}
    <div className="codex-group-tabs-wrap" data-fade={scrollState.right ? "right" : scrollState.left ? "left" : "none"}>
    <div className="codex-group-tabs" ref={barRef} role="tablist" aria-label={t("sidebar.groupMenu")}>
      {[{ id: null, name: t("sidebar.groupAll") }, ...groups].map((group, index) => {
        const id = group.id;
        const active = activeGroupId === id;
        return <div key={id ?? "__all"} role="tab" aria-selected={active} tabIndex={focused === id ? 0 : -1} className="codex-group-tab" data-active={active}
          ref={(node) => { if (node) tabRefs.current.set(id, node); else tabRefs.current.delete(id); }}
          onFocus={(event) => { if (event.target === event.currentTarget) setFocusId(id); }}
          onClick={() => { if (editing === null) { setFocusId(id); onSelect(id); } }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            let next = index;
            if (event.key === "ArrowLeft") next = (index + ids.length - 1) % ids.length;
            else if (event.key === "ArrowRight") next = (index + 1) % ids.length;
            else if (event.key === "Home") next = 0;
            else if (event.key === "End") next = ids.length - 1;
            else if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(id); return; }
            else if (event.key === "F2" && id !== null) { event.preventDefault(); startRename({ id, name: group.name }); return; }
            else if (event.key === "Delete" && id !== null && !busy) { event.preventDefault(); setDeleting({ id, name: group.name }); return; }
            else return;
            event.preventDefault(); setFocusId(ids[next]); tabRefs.current.get(ids[next])?.focus();
          }}>
          {id !== null && editing === id ? input(t("sidebar.groupRename")) : <span className="codex-group-tab-label">{group.name}</span>}
          <span className="codex-group-tab-count">{counts[id ?? "all"] ?? 0}</span>
          {id !== null && runningGroupIds?.has(id) && <span className="codex-group-tab-dot" data-kind="running" title={t("sidebar.groupRunning")} aria-label={t("sidebar.groupRunning")} role="img" />}
          {id !== null && unreadGroupIds?.has(id) && <span className="codex-group-tab-dot" data-kind="unread" title={t("sidebar.groupUnread")} aria-label={t("sidebar.groupUnread")} role="img" />}
          {id !== null && <button type="button" className="codex-group-tab-menu" aria-label={t("sidebar.groupMenu")} aria-haspopup="menu" aria-expanded={menu?.id === id} tabIndex={active ? 0 : -1} disabled={busy}
            onClick={(event) => { event.stopPropagation(); const button = event.currentTarget; const rect = button.parentElement!.getBoundingClientRect(); menuButtonRef.current = button; setMenu((current) => current?.id === id ? null : { id, left: Math.max(0, Math.min(rect.left, window.innerWidth - 180)), top: rect.bottom }); }}>⋯</button>}
        </div>;
      })}
    </div>
    </div>
      {scrollState.right && (
        <button type="button" className="codex-group-tabs-scroll" data-direction="right" aria-label={t("sidebar.groupScrollRight")} onClick={() => scrollTabs(1)}>
          <ChevronRight size={13} aria-hidden="true" />
        </button>
      )}
      {editing === "" ? input(t("sidebar.groupNew")) : <button type="button" className="codex-group-tab-add" aria-label={t("sidebar.groupNew")} title={groups.length >= maxGroups ? t("sidebar.groupLimit") : t("sidebar.groupNew")} disabled={busy || groups.length >= maxGroups} onClick={() => { setValue(""); setEditing(""); }}><Plus size={13} strokeWidth={2.2} aria-hidden="true" /></button>}
    </div>
    {menu && selectedMenuGroup && createPortal(<div ref={menuRef} className="codex-project-menu codex-project-menu-portal" role="menu" style={{ left: menu.left, top: menu.top }}
      onKeyDown={(event) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not([disabled])") ?? [])];
        if (!items.length) return;
        event.preventDefault();
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0
          : event.key === "End" ? items.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }}>
      <button type="button" role="menuitem" disabled={busy} onClick={() => startRename(selectedMenuGroup)}>{t("sidebar.groupRename")}</button>
      <button type="button" role="menuitem" disabled={busy || groups[0]?.id === menu.id} onClick={() => { onMove(menu.id, "left"); setMenu(null); }}>{t("sidebar.groupMoveLeft")}</button>
      <button type="button" role="menuitem" disabled={busy || groups[groups.length - 1]?.id === menu.id} onClick={() => { onMove(menu.id, "right"); setMenu(null); }}>{t("sidebar.groupMoveRight")}</button>
      <button type="button" role="menuitem" disabled={busy} className="danger" onClick={() => { setDeleting(selectedMenuGroup); setMenu(null); }}>{t("sidebar.groupDelete")}</button>
    </div>, document.body)}
    {deleting && <DialogShell size="confirm" title={t("sidebar.groupDelete")} onClose={() => setDeleting(null)} footer={<><button type="button" className="codex-dialog-button" onClick={() => setDeleting(null)}>{t("trust.cancel")}</button><button type="button" className="codex-dialog-button" data-variant="primary" disabled={busy} onClick={() => { onDelete(deleting.id); setDeleting(null); }}>{t("sidebar.groupDelete")}</button></>}>
      {t("sidebar.groupDeleteConfirm", { name: deleting.name })}
    </DialogShell>}
  </>;
}
