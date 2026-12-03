import { SETTINGS_CATEGORY_ICONS } from "./settingsCategoryIcons";
import { describe, expect, it } from "vitest";

import {
  ADVANCED_SETTINGS_ITEM_IDS,
  GLOBAL_SETTINGS_CATEGORIES,
  LEGACY_SETTINGS_CATEGORY_ALIASES,
  LEGACY_SETTINGS_ITEM_ALIASES,
  PROJECT_SETTINGS_CATEGORIES,
  PROJECT_SETTINGS_CATEGORY_GROUPS,
  SETTINGS_CATEGORIES,
  SETTINGS_CATEGORY_GROUPS,
  SETTINGS_CATEGORY_LABELS,
  SETTINGS_ITEM_DESCRIPTORS,
  SETTINGS_ITEM_ROUTES,
  filterSettingsItems,
  getSettingsItemDescriptor,
  isProjectSettingsCategory,
  resolveSettingsCategoryFromSearch,
  resolveSettingsExternalRedirect,
  settingsItemPageLabel,
  resolveSettingsNavigationSearch,
  resolveSettingsSearch,
} from "./settingsCategories";

describe("settings navigation groups", () => {
  it("keeps every route backed by exactly one descriptor with the same scope", () => {
    expect(SETTINGS_ITEM_DESCRIPTORS.map((item) => item.id).toSorted()).toEqual(
      Object.keys(SETTINGS_ITEM_ROUTES).toSorted(),
    );
    for (const item of SETTINGS_ITEM_DESCRIPTORS) {
      const route = SETTINGS_ITEM_ROUTES[item.id as keyof typeof SETTINGS_ITEM_ROUTES];
      expect({ id: item.id, category: item.category, scope: item.scope ?? "global" }).toEqual({
        id: route.id,
        category: route.category,
        scope: "scope" in route ? route.scope : "global",
      });
    }
  });
  it("lists every global category exactly once, in category order", () => {
    expect(SETTINGS_CATEGORY_GROUPS.flatMap((group) => group.categories)).toEqual([
      ...GLOBAL_SETTINGS_CATEGORIES,
    ]);
  });

  it("lists every project-scope category exactly once, in category order", () => {
    expect(PROJECT_SETTINGS_CATEGORY_GROUPS.flatMap((group) => group.categories)).toEqual([
      ...PROJECT_SETTINGS_CATEGORIES,
    ]);
  });

  it("groups 12 pages under Interface, Agents, Workspace and Account", () => {
    expect(SETTINGS_CATEGORY_GROUPS.map((group) => [group.label, [...group.categories]])).toEqual([
      ["Interface", ["general", "appearance", "chat", "notifications", "keyboard"]],
      ["Agents", ["agents", "tools"]],
      ["Workspace", ["projects", "environments", "git", "data"]],
      ["Account", ["accounts", "about"]],
    ]);
    expect(PROJECT_SETTINGS_CATEGORIES).toEqual(["project", "agents", "tools", "git"]);
  });

  it("keeps the Project page out of global scope", () => {
    expect(GLOBAL_SETTINGS_CATEGORIES).not.toContain("project");
    expect(PROJECT_SETTINGS_CATEGORIES[0]).toBe("project");
  });

  it("has a label and icon for every category", () => {
    for (const category of SETTINGS_CATEGORIES) {
      expect(SETTINGS_CATEGORY_ICONS[category]).toBeDefined();
      expect(SETTINGS_CATEGORY_LABELS[category].length).toBeGreaterThan(0);
    }
  });
});

describe("settings item descriptors", () => {
  it("uses unique IDs and known categories", () => {
    expect(new Set(SETTINGS_ITEM_DESCRIPTORS.map((descriptor) => descriptor.id)).size).toBe(
      SETTINGS_ITEM_DESCRIPTORS.length,
    );
    // Item IDs stay stable when a row moves page, so saved links and the palette keep working;
    // the ID prefix names the page the row first lived on, not where it is now.
    for (const descriptor of SETTINGS_ITEM_DESCRIPTORS) {
      expect(SETTINGS_CATEGORIES).toContain(descriptor.category);
    }
  });

  it("keeps items that left Settings on About, with a destination outside Settings", () => {
    for (const descriptor of SETTINGS_ITEM_DESCRIPTORS) {
      if (!descriptor.destination) continue;
      expect(descriptor.category, descriptor.id).toBe("about");
      expect(["/system", "/archive", "/usage"]).toContain(descriptor.destination.to);
    }
    expect(getSettingsItemDescriptor("usage.monthly-budget")?.destination).toEqual({
      to: "/usage",
      search: { tab: "pricing" },
    });
  });

  it("only marks items as project-scoped on pages that exist in project scope", () => {
    for (const descriptor of SETTINGS_ITEM_DESCRIPTORS) {
      if ((descriptor.scope ?? "global") === "global") {
        expect(descriptor.category).not.toBe("project");
      } else {
        expect(isProjectSettingsCategory(descriptor.category)).toBe(true);
      }
    }
  });

  it("searches controls from categories that are not mounted", () => {
    expect(filterSettingsItems("terminal font size")[0]?.id).toBe("appearance.terminal-size");
    expect(filterSettingsItems("Claude CLI arguments")[0]?.id).toBe("providers.legacy-overrides");
    expect(filterSettingsItems("model context protocol server")[0]?.id).toBe("tools.mcp");
    expect(filterSettingsItems("encrypted backup credentials").map(({ id }) => id)).toContain(
      "storage.backup-credentials",
    );
    expect(filterSettingsItems("merge method")[0]?.id).toBe("git.merge-method");
    expect(filterSettingsItems("scroll to new messages")[0]?.id).toBe("conversation.follow-motion");
    expect(filterSettingsItems("monthly budget")[0]?.id).toBe("usage.monthly-budget");
    expect(filterSettingsItems("archived threads")[0]?.destination?.to).toBe("/archive");
    expect(filterSettingsItems("follow new messages")[0]?.id).toBe("conversation.follow-motion");
    expect(filterSettingsItems("smooth scroll")[0]?.id).toBe("conversation.follow-motion");
    expect(filterSettingsItems("manage worktrees")[0]?.id).toBe("git.manage-worktrees");
    expect(filterSettingsItems("doctor support bundle")[0]?.id).toBe("general.doctor");
    expect(filterSettingsItems("sqlite quick_check")[0]?.id).toBe("general.doctor");
    expect(filterSettingsItems("providers pi")[0]?.id).toBe("providers.instances");
    expect(filterSettingsItems("providers antigravity")[0]?.id).toBe("providers.instances");
  });

  it("limits search to the items the current scope renders", () => {
    expect(filterSettingsItems("project memory").map(({ id }) => id)).not.toContain(
      "project.memory",
    );
    expect(filterSettingsItems("project memory", { scope: "project" })[0]?.id).toBe(
      "project.memory",
    );
    expect(filterSettingsItems("setup script", { scope: "project" })[0]?.id).toBe(
      "project.actions",
    );
    expect(filterSettingsItems("timestamp", { scope: "project" })).toEqual([]);
    expect(filterSettingsItems("merge method", { scope: "project" })[0]?.id).toBe(
      "git.merge-method",
    );
  });

  it("resolves only registered item IDs", () => {
    expect(getSettingsItemDescriptor("project.memory")?.category).toBe("project");
    expect(getSettingsItemDescriptor("general.theme")?.id).toBe("appearance.theme");
    expect(getSettingsItemDescriptor("missing.setting")).toBeNull();
  });

  it("restores the local Bridge settings and search without restoring the bot board", () => {
    expect(
      filterSettingsItems("Agent Bridge").some((item) => item.id === "tools.agent-bridge"),
    ).toBe(true);
    expect(filterSettingsItems("bots")).toEqual([]);
    for (const item of ["tools.agent-bridge", "integrations.agent-bridge"]) {
      expect(getSettingsItemDescriptor(item)?.id).toBe("tools.agent-bridge");
      expect(resolveSettingsSearch({ category: "tools", item })).toEqual({
        category: "tools",
        item: "tools.agent-bridge",
      });
    }
  });
});

describe("advanced tier", () => {
  it("only names registered, advanced items that live in Settings", () => {
    for (const id of ADVANCED_SETTINGS_ITEM_IDS) {
      const descriptor = getSettingsItemDescriptor(id);
      expect(descriptor?.id, id).toBe(id);
      expect(descriptor?.tier, id).toBe("advanced");
      expect(descriptor?.destination, id).toBeUndefined();
    }
  });

  it("keeps the plan's basic rows basic", () => {
    for (const id of [
      // These change what an action does (export contents, a migration path), not tuning.
      "storage.backup-credentials",
      "providers.legacy-overrides",
      "browser.links",
      "general.timestamp-format",
      "general.confirm-delete",
      "appearance.theme",
      "conversation.send-shortcut",
      "threads.follow-up",
      "conversation.display-density",
      "notifications.do-not-disturb",
      "providers.instances",
      "threads.default-permissions",
      "tools.mcp",
      "git.merge-method",
      "storage.backup",
      "accounts.github",
      "about.updates",
    ]) {
      expect(getSettingsItemDescriptor(id)?.tier ?? "basic", id).toBe("basic");
    }
  });

  it("still finds advanced items in search", () => {
    expect(filterSettingsItems("excluded repositories")[0]?.id).toBe("git.pr-exclude");
  });
});

describe("legacy aliases", () => {
  it("maps every legacy category to an existing category", () => {
    for (const target of Object.values(LEGACY_SETTINGS_CATEGORY_ALIASES)) {
      expect(SETTINGS_CATEGORIES).toContain(target);
    }
  });

  it("maps every legacy item ID to an existing descriptor", () => {
    for (const [legacy, target] of Object.entries(LEGACY_SETTINGS_ITEM_ALIASES)) {
      expect(getSettingsItemDescriptor(legacy)?.id, legacy).toBe(target);
    }
  });

  it("does not shadow a current item ID", () => {
    const currentIds = new Set(SETTINGS_ITEM_DESCRIPTORS.map((descriptor) => descriptor.id));
    for (const legacy of Object.keys(LEGACY_SETTINGS_ITEM_ALIASES)) {
      expect(currentIds.has(legacy), legacy).toBe(false);
    }
  });
});

describe("resolveSettingsCategoryFromSearch", () => {
  it("returns the requested category when valid", () => {
    expect(resolveSettingsCategoryFromSearch({ category: "data" })).toBe("data");
  });

  it("resolves legacy category names", () => {
    expect(resolveSettingsCategoryFromSearch({ category: "display" })).toBe("chat");
    expect(resolveSettingsCategoryFromSearch({ category: "conversation" })).toBe("chat");
    expect(resolveSettingsCategoryFromSearch({ category: "agents" })).toBe("agents");
    expect(resolveSettingsCategoryFromSearch({ category: "threads" })).toBe("agents");
    expect(resolveSettingsCategoryFromSearch({ category: "browser" })).toBe("tools");
    expect(resolveSettingsCategoryFromSearch({ category: "phone" })).toBe("accounts");
    expect(resolveSettingsCategoryFromSearch({ category: "storage" })).toBe("data");
    expect(resolveSettingsCategoryFromSearch({ category: "integrations" })).toBe("tools");
    expect(resolveSettingsCategoryFromSearch({ category: "profiles" })).toBe("accounts");
  });

  it("falls back to general for missing or malformed values", () => {
    expect(resolveSettingsCategoryFromSearch(undefined)).toBe("general");
    expect(resolveSettingsCategoryFromSearch(null)).toBe("general");
    expect(resolveSettingsCategoryFromSearch({ category: "bogus" })).toBe("general");
    expect(resolveSettingsCategoryFromSearch({ category: 123 })).toBe("general");
  });

  it("uses a valid item deep link as the canonical category", () => {
    expect(
      resolveSettingsCategoryFromSearch({
        category: "general",
        item: "providers.claude-args",
      }),
    ).toBe("agents");
  });
});

describe("resolveSettingsSearch", () => {
  it("redirects pages and items that left Settings", () => {
    expect(resolveSettingsExternalRedirect({ category: "performance" })).toEqual({
      to: "/system",
      search: { tab: "performance" },
    });
    expect(resolveSettingsExternalRedirect({ category: "archive" })).toEqual({ to: "/archive" });
    expect(
      resolveSettingsExternalRedirect({ category: "general", item: "general.server-health" }),
    ).toEqual({ to: "/system", search: { tab: "health" } });
    expect(resolveSettingsExternalRedirect({ item: "storage.overview" })).toEqual({
      to: "/system",
      search: { tab: "storage" },
    });
    // Bare storage links land where usage and cleanup moved; storage items with a Settings
    // home still resolve through their item ids.
    expect(resolveSettingsExternalRedirect({ category: "storage" })).toEqual({
      to: "/system",
      search: { tab: "storage" },
    });
    expect(resolveSettingsExternalRedirect({ item: "storage.automation" })).toBeNull();
    expect(resolveSettingsExternalRedirect({ category: "agents" })).toBeNull();
  });

  it("opens Keep computer awake on Agents, where it renders", () => {
    expect(resolveSettingsSearch({ item: "general.keep-awake" })).toMatchObject({
      category: "agents",
      item: "general.keep-awake",
    });
  });

  it("labels and indexes items that left Settings by where they live now", () => {
    const budget = getSettingsItemDescriptor("usage.monthly-budget")!;
    expect(settingsItemPageLabel(budget)).toBe("Usage");
    expect(settingsItemPageLabel(getSettingsItemDescriptor("general.keep-awake")!)).toBe("Agents");
    // Searching a page name no longer returns items that only sit on it as a placeholder.
    expect(filterSettingsItems("about").some((item) => item.destination)).toBe(false);
    expect(filterSettingsItems("system status").length).toBeGreaterThan(0);
  });

  it("moves rows to their new page without renaming them", () => {
    expect(resolveSettingsSearch({ item: "threads.keep-awake" })).toEqual({
      category: "agents",
      item: "threads.keep-awake",
    });
    expect(resolveSettingsSearch({ item: "browser.links" })).toEqual({
      category: "general",
      item: "browser.links",
    });
    expect(resolveSettingsSearch({ item: "git.pr-discovery" })).toEqual({
      category: "notifications",
      item: "git.pr-discovery",
    });
  });

  it("keeps a provider instance focus only on the instances item", () => {
    expect(
      resolveSettingsSearch({
        category: "agents",
        item: "providers.instances",
        instance: "codex_work",
      }),
    ).toEqual({ category: "agents", item: "providers.instances", instance: "codex_work" });
    expect(
      resolveSettingsSearch({ category: "agents", item: "providers.updates", instance: "x" }),
    ).toEqual({ category: "agents", item: "providers.updates" });
    expect(resolveSettingsSearch({ category: "agents", instance: "codex_work" })).toEqual({
      category: "agents",
    });
    expect(
      resolveSettingsSearch({ item: "providers.instances", instance: "x".repeat(300) }),
    ).toEqual({ category: "agents", item: "providers.instances" });
  });

  it("keeps the inventory project only alongside an instance focus", () => {
    expect(
      resolveSettingsSearch({
        item: "providers.instances",
        instance: "codex_work",
        instanceProject: "p-1",
      }),
    ).toEqual({
      category: "agents",
      item: "providers.instances",
      instance: "codex_work",
      instanceProject: "p-1",
    });
    expect(resolveSettingsSearch({ item: "providers.instances", instanceProject: "p-1" })).toEqual({
      category: "agents",
      item: "providers.instances",
    });
  });

  it("keeps an MCP server focus only on the MCP servers item", () => {
    expect(resolveSettingsSearch({ item: "tools.mcp", server: "docs" })).toEqual({
      category: "tools",
      item: "tools.mcp",
      server: "docs",
    });
    expect(resolveSettingsSearch({ item: "providers.instances", server: "docs" })).toEqual({
      category: "agents",
      item: "providers.instances",
    });
    expect(resolveSettingsSearch({ item: "tools.mcp", server: "x".repeat(300) })).toEqual({
      category: "tools",
      item: "tools.mcp",
    });
  });

  it("rewrites legacy item deep links to the new page", () => {
    expect(
      resolveSettingsSearch({ category: "integrations", item: "integrations.keybindings" }),
    ).toEqual({ category: "keyboard", item: "keyboard.keybindings" });
  });

  it("rewrites the old projectId param to the project scope", () => {
    expect(
      resolveSettingsSearch({ category: "projects", item: "projects.icon", projectId: "p-1" }),
    ).toEqual({ category: "project", item: "project.icon", project: "p-1" });
    expect(resolveSettingsSearch({ category: "projects", projectId: "p-1" })).toEqual({
      category: "project",
      project: "p-1",
    });
  });

  it("keeps project scope only for pages that exist there", () => {
    expect(resolveSettingsSearch({ category: "git", project: "p-1" })).toEqual({
      category: "git",
      project: "p-1",
    });
    expect(resolveSettingsSearch({ category: "appearance", project: "p-1" })).toEqual({
      category: "appearance",
    });
    expect(resolveSettingsSearch({ item: "general.timestamp-format", project: "p-1" })).toEqual({
      category: "general",
      item: "general.timestamp-format",
    });
  });

  it("sends project-only destinations without a project to the Projects list", () => {
    expect(resolveSettingsSearch({ category: "project" })).toEqual({ category: "projects" });
    expect(resolveSettingsSearch({ item: "project.memory" })).toEqual({ category: "projects" });
  });
});

describe("resolveSettingsNavigationSearch", () => {
  it("preserves valid category search on the settings route", () => {
    expect(
      resolveSettingsNavigationSearch({
        pathname: "/settings",
        search: { category: "tools" },
      }),
    ).toEqual({ category: "tools" });
  });

  it("preserves valid item and project deep links on the settings route", () => {
    expect(
      resolveSettingsNavigationSearch({
        pathname: "/settings",
        search: { category: "general", item: "project.memory", project: "project-2" },
      }),
    ).toEqual({ category: "project", item: "project.memory", project: "project-2" });
  });

  it("falls back to general away from the settings route", () => {
    expect(
      resolveSettingsNavigationSearch({
        pathname: "/",
        search: { category: "projects" },
      }),
    ).toEqual({ category: "general" });
  });
});
