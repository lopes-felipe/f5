import "../../index.css";

import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { SettingsAdvancedSection } from "./SettingsAdvancedSection";
import type { SettingsItemDescriptor } from "./settingsSearch";
import { type SettingsRegistry, SettingsRegistryContext } from "./settingsRegistryContext";

const DESCRIPTORS: SettingsItemDescriptor[] = [
  {
    id: "general.basic",
    category: "general",
    label: "Basic",
    description: "",
    keywords: [],
    targetSelector: "",
  },
  {
    id: "general.advanced-a",
    category: "general",
    label: "Advanced A",
    description: "",
    keywords: [],
    targetSelector: "",
    tier: "advanced",
  },
  {
    id: "general.advanced-b",
    category: "general",
    label: "Advanced B",
    description: "",
    keywords: [],
    targetSelector: "",
    tier: "advanced",
  },
  {
    id: "appearance.advanced",
    category: "appearance",
    label: "Elsewhere",
    description: "",
    keywords: [],
    targetSelector: "",
    tier: "advanced",
  },
];

function registry(routedItemId: string | null): SettingsRegistry {
  return {
    descriptors: DESCRIPTORS,
    getDescriptor: (id) => DESCRIPTORS.find((descriptor) => descriptor.id === id) ?? null,
    routedItemId,
    ModifiedDot: () => null,
    ResetButton: () => null,
  };
}

function renderSection(routedItemId: string | null) {
  return render(
    <SettingsRegistryContext.Provider value={registry(routedItemId)}>
      <SettingsAdvancedSection category="general">
        <p>Power-user rows</p>
      </SettingsAdvancedSection>
    </SettingsRegistryContext.Provider>,
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

it("starts collapsed, counts the page's advanced items and toggles open", async () => {
  const screen = await renderSection(null);
  try {
    const toggle = page.getByRole("button", { name: /Advanced/ });
    await expect.element(toggle).toHaveTextContent("Advanced· 2");
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await expect.element(page.getByText("Power-user rows")).not.toBeInTheDocument();
    await toggle.click();
    await expect.element(page.getByText("Power-user rows")).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

it("opens itself when the route points at one of its advanced items", async () => {
  const screen = await renderSection("general.advanced-b");
  try {
    await expect.element(page.getByText("Power-user rows")).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

it("stays collapsed for an advanced item on another page", async () => {
  const screen = await renderSection("appearance.advanced");
  try {
    await expect.element(page.getByText("Power-user rows")).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});
