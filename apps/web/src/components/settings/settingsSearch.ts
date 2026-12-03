import type { UnifiedWebSettings } from "../../hooks/useSettings";
import {
  SETTINGS_DESTINATION_LABELS,
  type SettingsCategory,
  type SettingsItemDestination,
} from "./settingsRouting";

/**
 * Which settings scope renders the item: the global pages, the project-scope
 * pages, or both. Search only offers items that the current scope renders.
 */
export type SettingsItemScope = "global" | "project" | "both";

export interface SettingsItemDescriptor {
  readonly id: string;
  readonly category: SettingsCategory;
  readonly label: string;
  readonly description: string;
  readonly keywords: ReadonlyArray<string>;
  readonly targetSelector: string;
  /** Defaults to "global". */
  readonly scope?: SettingsItemScope;
  /**
   * "advanced" items render only while their page's "Show advanced" switch is on. Search,
   * the command palette and the Changed filter include them. Defaults to "basic".
   */
  readonly tier?: SettingsItemTier;
  /**
   * The top-level setting the item's control writes. It drives the modified dot, the
   * reset button and the Changed filter, and lets the palette toggle booleans.
   */
  readonly binding?: SettingsItemBinding;
  /** Set for items that live outside Settings: search navigates there instead. */
  readonly destination?: SettingsItemDestination;
}

export type SettingsItemTier = "basic" | "advanced";

export interface SettingsItemBinding {
  /** A top-level key; the store (local or server) follows from the key. */
  readonly key: keyof UnifiedWebSettings;
  /**
   * For a boolean shown negated (the row says "on" when the stored value is false), so the
   * palette shows and writes the state the row shows.
   */
  readonly invert?: boolean;
}

export function settingsItemTier(descriptor: Pick<SettingsItemDescriptor, "tier">) {
  return descriptor.tier ?? "basic";
}

export function settingsItemVisibleInScope(
  descriptor: Pick<SettingsItemDescriptor, "scope">,
  scope: "global" | "project",
): boolean {
  const itemScope = descriptor.scope ?? "global";
  return itemScope === "both" || itemScope === scope;
}

function normalizeSearchText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function searchSettingsItems(
  descriptors: ReadonlyArray<SettingsItemDescriptor>,
  query: string,
  limit = 40,
  categoryLabels?: Readonly<Record<SettingsCategory, string>>,
): SettingsItemDescriptor[] {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return [];
  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);

  return descriptors
    .map((descriptor, sourceIndex) => {
      const normalizedLabel = normalizeSearchText(descriptor.label);
      const normalizedDescription = normalizeSearchText(descriptor.description);
      const normalizedKeywords = descriptor.keywords.map(normalizeSearchText);
      const normalizedCategory = normalizeSearchText(
        descriptor.destination
          ? SETTINGS_DESTINATION_LABELS[descriptor.destination.to]
          : (categoryLabels?.[descriptor.category] ?? descriptor.category),
      );
      const searchable = [
        normalizedLabel,
        normalizedDescription,
        normalizedCategory,
        ...normalizedKeywords,
      ];
      if (!tokens.every((token) => searchable.some((candidate) => candidate.includes(token)))) {
        return null;
      }
      let score = 0;
      if (normalizedLabel === normalizedQuery) score += 1_000;
      if (normalizedLabel.startsWith(normalizedQuery)) score += 500;
      if (normalizedLabel.includes(normalizedQuery)) score += 250;
      for (const token of tokens) {
        if (normalizedLabel.split(" ").some((word) => word.startsWith(token))) score += 80;
        if (normalizedDescription.includes(token)) score += 20;
        if (normalizedCategory.includes(token)) score += 15;
        if (normalizedKeywords.some((keyword) => keyword === token)) score += 60;
        else if (normalizedKeywords.some((keyword) => keyword.includes(token))) score += 30;
      }
      return { descriptor, score, sourceIndex };
    })
    .filter((candidate) => candidate !== null)
    .toSorted((left, right) => right.score - left.score || left.sourceIndex - right.sourceIndex)
    .slice(0, Math.max(0, limit))
    .map(({ descriptor }) => descriptor);
}
