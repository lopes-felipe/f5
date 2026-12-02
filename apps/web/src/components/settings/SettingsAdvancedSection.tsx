import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { cn } from "../../lib/utils";
import type { SettingsCategory } from "./settingsCategories";
import { settingsItemTier } from "./settingsSearch";
import { useSettingsRegistry } from "./settingsRegistryContext";

/**
 * A page's power-user rows, collapsed by default and labeled "Advanced · N", where N counts
 * the page's advanced items. It opens itself when the route points at one of them, so a
 * search or palette jump lands on the row. Closed content is not rendered.
 */
export function SettingsAdvancedSection({
  category,
  children,
}: {
  readonly category: SettingsCategory;
  readonly children: ReactNode;
}) {
  const registry = useSettingsRegistry();
  const contentId = useId();
  const advancedItems =
    registry?.descriptors.filter(
      (descriptor) =>
        descriptor.category === category && settingsItemTier(descriptor) === "advanced",
    ) ?? [];
  const routedItem = registry?.routedItemId ? registry.getDescriptor(registry.routedItemId) : null;
  const routedHere =
    routedItem !== null &&
    routedItem.category === category &&
    settingsItemTier(routedItem) === "advanced";
  const [open, setOpen] = useState(routedHere);
  // Opening for a routed item is adjusted during render, so the row exists on first paint.
  const [openedFor, setOpenedFor] = useState(routedHere ? routedItem.id : null);
  if (routedHere && openedFor !== routedItem.id) {
    setOpenedFor(routedItem.id);
    setOpen(true);
  }

  return (
    <section data-settings-advanced-section={category} className="flex flex-col gap-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        className="flex w-fit items-center gap-1.5 rounded-md text-ui font-medium text-muted-foreground outline-none transition-colors duration-(--duration-fast) hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((value) => !value)}
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-4 transition-transform duration-(--duration-fast)",
            open && "rotate-90",
          )}
        />
        Advanced
        {advancedItems.length > 0 ? (
          <span className="tabular-nums text-faint-foreground">· {advancedItems.length}</span>
        ) : null}
      </button>
      {open ? (
        <div id={contentId} className="flex flex-col gap-8">
          {children}
        </div>
      ) : null}
    </section>
  );
}
