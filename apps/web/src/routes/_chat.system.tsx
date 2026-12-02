import { createFileRoute } from "@tanstack/react-router";

import { AppTitlebar } from "../components/AppTitlebar";
import { RouteErrorView } from "../components/RouteErrorView";
import {
  isSystemStatusTab,
  SystemStatusPage,
  type SystemStatusTab,
} from "../components/system/SystemStatusPage";
import { SidebarInset } from "../components/ui/sidebar";
import { getSettingsItemRoute } from "../components/settings/settingsRouting";
import { useDocumentTitle } from "../hooks/useDocumentTitle";

function SystemRouteView() {
  useDocumentTitle("System status");
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden bg-background text-foreground">
      <AppTitlebar webVisibility="mobile-only" breadcrumb={[{ label: "System status" }]} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SystemStatusPage
          tab={search.tab ?? "performance"}
          item={search.item}
          onTabChange={(tab) => void navigate({ search: { tab } })}
        />
      </div>
    </SidebarInset>
  );
}

export interface SystemSearch {
  tab?: SystemStatusTab;
  /** A settings item id whose card is scrolled into view (links from search and old URLs). */
  item?: string;
}

export const Route = createFileRoute("/_chat/system")({
  validateSearch: (search: Record<string, unknown>): SystemSearch => ({
    ...(isSystemStatusTab(search.tab) ? { tab: search.tab } : {}),
    ...(getSettingsItemRoute(search.item) ? { item: getSettingsItemRoute(search.item)!.id } : {}),
  }),
  component: SystemRouteView,
  errorComponent: RouteErrorView,
});
