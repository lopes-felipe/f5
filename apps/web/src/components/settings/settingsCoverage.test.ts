import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_UNIFIED_WEB_SETTINGS } from "../../hooks/settingsSelection";
import { SETTINGS_ITEM_DESCRIPTORS, getSettingsItemDescriptor } from "./settingsCategories";

const COMPONENTS_ROOT = join(import.meta.dirname, "..");

function componentSources(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) return componentSources(path);
    if (!entry.endsWith(".tsx") || /\.(test|browser)\.tsx$/.test(entry)) return [];
    return [readFileSync(path, "utf8")];
  });
}

const SOURCE = componentSources(COMPONENTS_ROOT).join("\n");

/** Rows whose target attribute is built at runtime, so no literal exists to check. */
const DYNAMIC_TARGETS: ReadonlySet<string> = new Set([
  "general.diagnostics", // `${kind} collector URL`
  "notifications.thread-status", // NotificationsSettings maps sources to targets
  "notifications.pr-attention",
  "storage.attachments", // `storage.${sectionId}`
]);

/** The literal a component must contain for the descriptor's selector to find its row. */
function expectedLiterals(targetSelector: string): string[] | null {
  const attribute = /^\[([a-z-]+)="(.+)"\]$/.exec(targetSelector);
  if (attribute) {
    const [, name, value] = attribute;
    if (name === "data-settings-search-target") {
      return [
        `settingId="${value}"`,
        `searchTarget="${value}"`,
        `searchTarget: "${value}"`,
        `data-settings-search-target="${value}"`,
      ];
    }
    // Labels are often passed to a field component as a `label`/`ariaLabel` prop.
    return [`"${value}"`];
  }
  const id = /^#([\w-]+)$/.exec(targetSelector);
  return id ? [`id="${id[1]}"`] : null;
}

describe("settings search coverage", () => {
  it("finds a rendered row for every descriptor's selector", () => {
    const missing = SETTINGS_ITEM_DESCRIPTORS.filter(
      (descriptor) => !descriptor.destination && !DYNAMIC_TARGETS.has(descriptor.id),
    )
      .filter((descriptor) => {
        const literals = expectedLiterals(descriptor.targetSelector);
        return !literals || !literals.some((literal) => SOURCE.includes(literal));
      })
      .map((descriptor) => `${descriptor.id}: ${descriptor.targetSelector}`);
    expect(missing).toEqual([]);
  });

  it("has a descriptor for every literal settingId and searchTarget", () => {
    const ids = [...SOURCE.matchAll(/\b(?:settingId|searchTarget)="([^"]+)"/g)].map(
      (match) => match[1]!,
    );
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => getSettingsItemDescriptor(id) === null)).toEqual([]);
  });

  it("binds descriptors only to settings that exist", () => {
    const unknown = SETTINGS_ITEM_DESCRIPTORS.flatMap((descriptor) =>
      descriptor.binding && !(descriptor.binding.key in DEFAULT_UNIFIED_WEB_SETTINGS)
        ? [`${descriptor.id}: ${descriptor.binding.key}`]
        : [],
    );
    expect(unknown).toEqual([]);
  });
});
