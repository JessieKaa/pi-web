"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeNewTaskCwd, type NewTaskCwdPreference } from "@/lib/new-task-cwd";

export function useNewTaskCwd() {
  const [preference, setPreference] = useState<NewTaskCwdPreference>({ mode: "follow-selection" });
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++generation.current;
    try {
      const response = await fetch("/api/new-task-cwd", { cache: "no-store" });
      if (!response.ok) return;
      const value = await response.json();
      if (id === generation.current) setPreference(normalizeNewTaskCwd(value));
    } catch { /* Keep the last known preference while offline. */ }
  }, []);
  useEffect(() => {
    void refresh();
    const visible = () => { if (document.visibilityState === "visible") void refresh(); };
    const reload = () => { void refresh(); };
    window.addEventListener("focus", reload);
    window.addEventListener("online", reload);
    window.addEventListener("pageshow", reload);
    document.addEventListener("visibilitychange", visible);
    const currentGeneration = generation;
    return () => {
      currentGeneration.current++;
      window.removeEventListener("focus", reload);
      window.removeEventListener("online", reload);
      window.removeEventListener("pageshow", reload);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);
  const save = useCallback(async (value: NewTaskCwdPreference) => {
    const id = ++generation.current;
    const response = await fetch("/api/new-task-cwd", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
    // A refresh may have raced with the write; fetch the committed value again.
    if (id === generation.current) setPreference(normalizeNewTaskCwd(data));
    else void refresh();
    return normalizeNewTaskCwd(data);
  }, [refresh]);
  return { preference, save };
}
