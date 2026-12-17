import { createFileRoute } from "@tanstack/react-router";

import { AppTitlebar } from "../components/AppTitlebar";
import { RouteErrorView } from "../components/RouteErrorView";
import { ArchiveSettings } from "../components/settings/categories/ArchiveSettings";
import { getSettingsItemRoute } from "../components/settings/settingsRouting";
import { useScrollToSettingsItem } from "../components/settings/useScrollToSettingsItem";
import { SidebarInset } from "../components/ui/sidebar";
import { useDocumentTitle } from "../hooks/useDocumentTitle";

function ArchiveRouteView() {
  useDocumentTitle("Archive");
  useScrollToSettingsItem(Route.useSearch().item);
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden bg-background text-foreground">
      <AppTitlebar webVisibility="mobile-only" breadcrumb={[{ label: "Archive" }]} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <main className="mx-auto w-full max-w-4xl space-y-6 p-4 sm:p-8">
          <div className="space-y-1">
            <h1 className="text-lg font-semibold text-foreground">Archive</h1>
            <p className="text-ui text-muted-foreground">
              Archived threads and workflows. Restore them to the sidebar or delete them for good.
            </p>
          </div>
          <ArchiveSettings />
        </main>
      </div>
    </SidebarInset>
  );
}

export interface ArchiveSearch {
  /** A settings item id to reveal (links from search and old Settings URLs). */
  item?: string;
}

export const Route = createFileRoute("/_chat/archive")({
  validateSearch: (search: Record<string, unknown>): ArchiveSearch => {
    const route = getSettingsItemRoute(search.item);
    return route ? { item: route.id } : {};
  },
  component: ArchiveRouteView,
  errorComponent: RouteErrorView,
});
