import "../../index.css";

import { afterEach, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { useState } from "react";

import { SettingsAdvancedToggle } from "./SettingsAdvancedToggle";
import { SettingsCard, SettingsRow } from "./SettingsCard";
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
    id: "general.advanced-row",
    category: "general",
    label: "Advanced row",
    description: "",
    keywords: [],
    targetSelector: "",
    tier: "advanced",
  },
  {
    id: "general.advanced-card",
    category: "general",
    label: "Advanced card",
    description: "",
    keywords: [],
    targetSelector: "",
    tier: "advanced",
  },
];

function registry(advancedOpen: boolean): SettingsRegistry {
  const getDescriptor = (id: string) =>
    DESCRIPTORS.find((descriptor) => descriptor.id === id) ?? null;
  return {
    descriptors: DESCRIPTORS,
    getDescriptor,
    routedItemId: null,
    isHiddenAsAdvanced: (id) => !advancedOpen && getDescriptor(id)?.tier === "advanced",
    ModifiedDot: () => null,
    ResetButton: () => null,
  };
}

function Page() {
  const [open, setOpen] = useState(false);
  return (
    <SettingsRegistryContext.Provider value={registry(open)}>
      <SettingsAdvancedToggle count={2} open={open} onOpenChange={setOpen} />
      <SettingsCard title="Mixed card">
        <SettingsRow settingId="general.basic" title="Basic row" />
        <SettingsRow settingId="general.advanced-row" title="Advanced row" />
      </SettingsCard>
      <SettingsCard settingId="general.advanced-card" title="Advanced card" />
    </SettingsRegistryContext.Provider>
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

it("hides advanced rows and cards until Show advanced is on", async () => {
  const screen = await render(<Page />);
  try {
    await expect.element(page.getByText("Basic row")).toBeInTheDocument();
    await expect.element(page.getByText("Advanced row")).not.toBeInTheDocument();
    await expect.element(page.getByText("Advanced card")).not.toBeInTheDocument();
    await page.getByRole("switch", { name: "Show advanced settings (2)" }).click();
    await expect.element(page.getByText("Advanced row")).toBeInTheDocument();
    await expect.element(page.getByText("Advanced card")).toBeInTheDocument();
  } finally {
    await screen.unmount();
  }
});

it("renders nothing for a page without advanced rows", async () => {
  const screen = await render(
    <SettingsAdvancedToggle count={0} open={false} onOpenChange={() => {}} />,
  );
  try {
    expect(document.querySelector("[data-settings-advanced-toggle]")).toBeNull();
  } finally {
    await screen.unmount();
  }
});
