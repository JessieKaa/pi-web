import { Suspense } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { AppShell } from "@/components/AppShell";
import { I18nProvider } from "@/hooks/useI18n";

export const Route = createFileRoute("/")({
  // Optional keys: existing navigations only pass the params they change.
  validateSearch: (search: Record<string, unknown>): { session?: string; cwd?: string; sidebar?: string } => ({
    session: typeof search.session === "string" ? search.session : undefined,
    cwd: typeof search.cwd === "string" ? search.cwd : undefined,
    sidebar: typeof search.sidebar === "string" ? search.sidebar : undefined,
  }),
  component: Home,
});

function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <AppShell />
      </I18nProvider>
    </Suspense>
  );
}
