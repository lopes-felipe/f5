import "../../index.css";
import { createReportedCodexModelCapabilities } from "@t3tools/shared/model";

import {
  ProviderDriverKind,
  ProfileId,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ServerProvider,
  type ServerRunProviderUpdateResult,
} from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { createTestRouter, TestRouterContext } from "../../test/routerContext";
import { ProviderInstanceCard } from "./ProviderInstanceCard";
import { DRIVER_OPTIONS } from "./providerDriverMeta";
import { useProfileState } from "../../profileState";
import { Schema } from "effect";

const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CODEX_DRIVER_OPTION = DRIVER_OPTIONS.find((option) => option.value === CODEX_DRIVER);

const noop = () => {};

function makeInstance(overrides: Partial<ProviderInstanceConfig> = {}): ProviderInstanceConfig {
  return {
    driver: CODEX_DRIVER,
    enabled: true,
    ...overrides,
  };
}

function makeLiveProvider(overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: CODEX_INSTANCE_ID,
    driver: CODEX_DRIVER,
    enabled: true,
    installed: true,
    version: "0.1.0",
    status: "ready",
    auth: {
      status: "unknown",
    },
    checkedAt: "2026-05-26T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: "behind_latest",
      currentVersion: "0.1.0",
      latestVersion: "0.2.0",
      updateCommand: {
        executable: "npm",
        args: ["install", "-g", "@openai/codex@latest"],
        channel: "npm",
      },
      checkedAt: "2026-05-26T00:00:00.000Z",
      message: "Installed v0.1.0 · latest v0.2.0",
    },
    ...overrides,
  };
}

function card(overrides: Partial<React.ComponentProps<typeof ProviderInstanceCard>> = {}) {
  return (
    <ProviderInstanceCard
      instanceId={CODEX_INSTANCE_ID}
      instance={makeInstance()}
      driverOption={CODEX_DRIVER_OPTION}
      liveProvider={makeLiveProvider()}
      isExpanded={false}
      onExpandedChange={noop}
      onUpdate={noop}
      hiddenModels={[]}
      favoriteModels={[]}
      modelOrder={[]}
      onHiddenModelsChange={noop}
      onFavoriteModelsChange={noop}
      onModelOrderChange={noop}
      {...overrides}
    />
  );
}
function renderCard(overrides: Partial<React.ComponentProps<typeof ProviderInstanceCard>> = {}) {
  return renderCardContent(card(overrides));
}

function renderCardContent(content: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createTestRouter();
  return render(content, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <TestRouterContext router={router}>{children}</TestRouterContext>
      </QueryClientProvider>
    ),
  });
}

describe("bundled provider runtimes", () => {
  it("does not present a failed bundled resolution as an active version", async () => {
    const screen = await renderCard({
      liveProvider: makeLiveProvider({ installed: false, version: "0.166.0" }),
    });
    try {
      await expect
        .element(page.getByText("Bundled · Codex (unavailable)", { exact: true }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  afterEach(() => useProfileState.setState({ active: null }));
  it("shows the bundled Codex version", async () => {
    const screen = await renderCard({ liveProvider: makeLiveProvider({ version: "0.178.0" }) });
    try {
      await expect
        .element(page.getByText("Bundled · Codex 0.178.0", { exact: true }))
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  it("resets a custom binary to the bundled default", async () => {
    const onUpdate = vi.fn();
    const instance = makeInstance({ config: { binaryPath: "/custom/codex" } });
    const screen = await renderCard({ instance, onUpdate, isExpanded: true });
    try {
      await expect
        .element(page.getByText("Custom · /custom/codex · 0.1.0", { exact: true }))
        .toBeVisible();
      await page.getByRole("button", { name: "Use bundled", exact: true }).click();
      expect(onUpdate).toHaveBeenCalledWith({ ...instance, config: undefined });
    } finally {
      await screen.unmount();
    }
  });
  it("locks Claude's binary field in isolated profiles but keeps Codex editable", async () => {
    useProfileState.setState({
      active: {
        id: Schema.decodeUnknownSync(ProfileId)("b".repeat(32)),
        slug: "work",
        name: "Work",
        isDefault: false,
        isActive: true,
        status: "ready",
        port: 3774,
        createdAt: "2026-01-01T00:00:00.000Z",
        stateDir: "/state",
        providerAccounts: [],
      },
    });
    const claude = ProviderDriverKind.make("claudeAgent");
    const screen = await renderCard({
      instance: makeInstance({ driver: claude, config: { binaryPath: "/custom/claude" } }),
      driverOption: DRIVER_OPTIONS.find((option) => option.value === claude),
      isExpanded: true,
    });
    try {
      await expect.element(page.getByRole("textbox", { name: /Binary path/ })).toBeDisabled();
      await expect
        .element(page.getByText("Custom · /custom/claude (unavailable)", { exact: true }))
        .toBeVisible();
      await expect
        .element(
          page.getByText(
            "Isolated profiles use the bundled Claude runtime to keep keychain sign-ins separate.",
          ),
        )
        .toBeVisible();
    } finally {
      await screen.unmount();
    }
    const codexScreen = await renderCard({ isExpanded: true });
    try {
      await expect.element(page.getByRole("textbox", { name: /Binary path/ })).toBeEnabled();
    } finally {
      await codexScreen.unmount();
    }
  });
});

describe("ProviderInstanceCard advisory", () => {
  it("explains how to edit a saved secret after the server redacts a replacement", async () => {
    const savedSecret = {
      name: "FAKE_API_KEY",
      value: "",
      sensitive: true,
      valueRedacted: true,
    } as const;
    const onUpdate = vi.fn();
    function RedactedSettingsCard() {
      const [instance, setInstance] = useState(makeInstance({ environment: [savedSecret] }));
      return card({
        instance,
        isExpanded: true,
        onUpdate: (next) => {
          onUpdate(next);
          // Match the server's settings response: sensitive values never return to the client.
          setInstance({
            ...next,
            environment: (next.environment ?? []).map((variable) =>
              variable.sensitive && variable.value.length > 0
                ? { ...variable, value: "", valueRedacted: true }
                : variable,
            ),
          });
        },
      });
    }
    const screen = await renderCardContent(<RedactedSettingsCard />);
    try {
      const name = page.getByRole("textbox", { name: "Environment variable name 1" });
      const value = page.getByLabelText("Environment variable value 1");
      const sensitive = page.getByRole("checkbox", { name: "Sensitive" });
      const hint = /Remove and re-add a saved variable to rename it or make it plain text/;

      await expect.element(name).toBeDisabled();
      await expect.element(sensitive).toBeDisabled();
      await expect.element(name).toHaveAccessibleDescription(hint);
      await expect.element(sensitive).toHaveAccessibleDescription(hint);
      await value.fill("fake-replacement");
      await userEvent.tab();
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environment: [{ ...savedSecret, value: "fake-replacement", valueRedacted: false }],
        }),
      );
      await expect.element(name).toBeDisabled();
      await expect.element(sensitive).toBeDisabled();
      await expect.element(value).toHaveValue("");
      await expect.element(name).toHaveAccessibleDescription(hint);
      await page.getByRole("button", { name: "Remove environment variable FAKE_API_KEY" }).click();
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ environment: expect.anything() }),
      );
      await page.getByRole("button", { name: "Add environment variable" }).click();
      await expect.element(name).toBeEnabled();
      await expect.element(sensitive).toBeEnabled();
      await name.fill("RENAMED_KEY");
      await userEvent.tab();
      await sensitive.click();
      await value.fill("fake-replacement");
      await userEvent.tab();
      expect(onUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          environment: [
            {
              name: "RENAMED_KEY",
              value: "fake-replacement",
              sensitive: false,
              valueRedacted: false,
            },
          ],
        }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("defaults Claude native compaction on and persists an explicit opt-out", async () => {
    const onUpdate = vi.fn();
    const screen = await renderCard({
      instance: makeInstance({ driver: ProviderDriverKind.make("claudeAgent") }),
      isExpanded: true,
      onUpdate,
    });
    try {
      const toggle = page.getByRole("switch", {
        name: "Native conversation compaction (applies at next session start)",
      });
      await expect.element(toggle).toBeChecked();
      await toggle.click();
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ config: { nativeCompaction: false } }),
      );
    } finally {
      await screen.unmount();
    }
  });

  it("reads Antigravity limits by default, keeps AI credits opt-in, and hides both for API keys", async () => {
    const onUpdate = vi.fn();
    const antigravity = ProviderDriverKind.make("antigravity");
    const screen = await renderCard({
      instance: makeInstance({ driver: antigravity }),
      isExpanded: true,
      onUpdate,
    });
    try {
      const toggle = page.getByRole("switch", { name: "Read limits with the Antigravity CLI" });
      await expect.element(toggle).toBeChecked();
      await toggle.click();
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ config: { readLimitsWithCli: false } }),
      );
      const credits = page.getByRole("switch", { name: "Use AI credits when quota runs out" });
      await expect.element(credits).not.toBeChecked();
      await credits.click();
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ config: { useAiCredits: true } }),
      );
    } finally {
      await screen.unmount();
    }
    const off = await renderCard({
      instance: makeInstance({ driver: antigravity, config: { readLimitsWithCli: false } }),
      isExpanded: true,
    });
    try {
      await expect
        .element(page.getByRole("switch", { name: "Read limits with the Antigravity CLI" }))
        .not.toBeChecked();
    } finally {
      await off.unmount();
    }
    const keyed = await renderCard({
      instance: makeInstance({ driver: antigravity, config: { authMethod: "gemini-api-key" } }),
      isExpanded: true,
    });
    try {
      await expect
        .element(page.getByRole("switch", { name: "Enable native /compact command" }))
        .toBeInTheDocument();
      expect(
        page.getByRole("switch", { name: "Read limits with the Antigravity CLI" }).elements(),
      ).toHaveLength(0);
      expect(
        page.getByRole("switch", { name: "Use AI credits when quota runs out" }).elements(),
      ).toHaveLength(0);
    } finally {
      await keyed.unmount();
    }
  });
  beforeEach(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("renders the update dialog, copies the display command, and dismisses the latest version", async () => {
    const onDismiss = vi.fn();
    const screen = await renderCard({
      onDismissProviderUpdateAdvisory: onDismiss,
    });

    try {
      await page.getByRole("button", { name: "Update available - view details" }).click();

      expect(document.body.textContent ?? "").toContain("Codex updates");
      expect(document.body.textContent ?? "").toContain("Installed via");

      await vi.waitFor(() => {
        const popup = document.querySelector('[data-slot="dialog-popup"]');
        expect(popup?.textContent ?? "").toContain("npm install -g @openai/codex@latest");
        expect(popup?.getAttribute("class")?.includes("min-w-0")).toBe(true);
      });

      await page.getByRole("button", { name: "Copy update command" }).click();
      await vi.waitFor(() => {
        expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
          "npm install -g @openai/codex@latest",
        );
      });

      await page.getByRole("button", { name: "Dismiss notification" }).click();
      expect(onDismiss).toHaveBeenCalledWith("0.2.0");
    } finally {
      await screen.unmount();
    }
  });

  it("hides the update affordance unless an enabled provider is behind an undismissed latest version", async () => {
    const screen = await renderCard({
      liveProvider: makeLiveProvider({
        versionAdvisory: {
          status: "current",
          currentVersion: "0.2.0",
          latestVersion: "0.2.0",
          updateCommand: null,
          checkedAt: "2026-05-26T00:00:00.000Z",
          message: "Current",
        },
      }),
    });

    try {
      expect(
        page.getByRole("button", { name: "Update available - view details" }).query(),
      ).toBeNull();

      await screen.rerender(
        <ProviderInstanceCard
          instanceId={CODEX_INSTANCE_ID}
          instance={makeInstance({ enabled: false })}
          driverOption={CODEX_DRIVER_OPTION}
          liveProvider={makeLiveProvider()}
          isExpanded={false}
          onExpandedChange={noop}
          onUpdate={noop}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={noop}
          onFavoriteModelsChange={noop}
          onModelOrderChange={noop}
        />,
      );
      expect(
        page.getByRole("button", { name: "Update available - view details" }).query(),
      ).toBeNull();

      await screen.rerender(
        <ProviderInstanceCard
          instanceId={CODEX_INSTANCE_ID}
          instance={makeInstance()}
          driverOption={CODEX_DRIVER_OPTION}
          liveProvider={makeLiveProvider()}
          isExpanded={false}
          onExpandedChange={noop}
          onUpdate={noop}
          dismissedProviderUpdateAdvisory="0.2.0"
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={noop}
          onFavoriteModelsChange={noop}
          onModelOrderChange={noop}
        />,
      );
      expect(
        page.getByRole("button", { name: "Update available - view details" }).query(),
      ).toBeNull();

      await screen.rerender(
        <ProviderInstanceCard
          instanceId={CODEX_INSTANCE_ID}
          instance={makeInstance()}
          driverOption={CODEX_DRIVER_OPTION}
          liveProvider={makeLiveProvider({
            versionAdvisory: {
              ...makeLiveProvider().versionAdvisory!,
              latestVersion: "0.3.0",
              message: "Installed v0.1.0 · latest v0.3.0",
            },
          })}
          isExpanded={false}
          onExpandedChange={noop}
          onUpdate={noop}
          dismissedProviderUpdateAdvisory="0.2.0"
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onHiddenModelsChange={noop}
          onFavoriteModelsChange={noop}
          onModelOrderChange={noop}
        />,
      );

      expect(
        page.getByRole("button", { name: "Update available - view details" }).query(),
      ).not.toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("removes normalized duplicate legacy custom models in one action", async () => {
    const onUpdate = vi.fn();
    const screen = await renderCard({
      instance: makeInstance({
        config: {
          customModels: [" custom-model ", "custom-model"],
        },
      }),
      liveProvider: makeLiveProvider({ models: [] }),
      isExpanded: true,
      onUpdate,
    });

    try {
      await page.getByRole("button", { name: "Remove custom-model" }).click();
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            customModels: [],
          },
        }),
      );
    } finally {
      await screen.unmount();
    }
  });
  it("renames a custom model without losing its slug or reported Persistent effort", async () => {
    const capabilities = createReportedCodexModelCapabilities({
      model: "private/model",
      supportedReasoningEfforts: [{ reasoningEffort: "persistent" }, { reasoningEffort: "ultra" }],
    });
    const onUpdate = vi.fn();
    const screen = await renderCard({
      instance: makeInstance({
        config: {
          customModels: [{ slug: "private/model", name: "Before", capabilities }],
        },
      }),
      liveProvider: makeLiveProvider({ models: [] }),
      isExpanded: true,
      onUpdate,
    });
    try {
      await page.getByRole("button", { name: "Rename private/model", exact: true }).click();
      await page.getByRole("textbox", { name: "Display name for private/model" }).fill("Reviewer");
      await page.getByRole("button", { name: "Save name", exact: true }).click();
      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {
            customModels: [{ slug: "private/model", name: "Reviewer", capabilities }],
          },
        }),
      );
    } finally {
      await screen.unmount();
    }
  });
});

const updateResult: ServerRunProviderUpdateResult = {
  instanceId: CODEX_INSTANCE_ID,
  outcome: "failed",
  previousVersion: "0.1.0",
  currentVersion: "0.1.0",
  exitCode: 1,
  timedOut: false,
  output: "installer failure marker",
  outputTruncated: true,
  providers: [],
};
function withAdvisory(
  fields: Partial<NonNullable<ServerProvider["versionAdvisory"]>>,
): ServerProvider {
  return makeLiveProvider({
    versionAdvisory: {
      ...makeLiveProvider().versionAdvisory!,
      installChannel: "npm",
      canRunUpdate: true,
      ...fields,
    },
  });
}

describe("provider update execution", () => {
  for (const [installChannel, message] of [
    [
      "remote",
      "Update OpenCode on the machine hosting the remote server, then refresh and verify.",
    ],
    [
      "self-update",
      "Check autoUpdatesChannel in Claude settings, update manually, then refresh and verify.",
    ],
  ] as const)
    it(`shows ${installChannel} guidance without claiming an available update`, async () => {
      const screen = await renderCard({
        liveProvider: withAdvisory({
          status: "manual",
          installChannel,
          latestVersion: null,
          updateCommand: null,
          updateAvailable: false,
          canRunUpdate: false,
          message,
        }),
        onCheckProviderUpdates: async () => {},
      });
      try {
        expect(
          page.getByRole("button", { name: "Update available - view details" }).query(),
        ).toBeNull();
        await page.getByRole("button", { name: "Codex update details" }).click();
        expect(document.body.textContent).toContain(message);
        await expect
          .element(page.getByRole("button", { name: "Refresh and verify" }))
          .toBeVisible();
      } finally {
        await screen.unmount();
      }
    });

  it("keeps a known update visible after a failed check without offering an unrunnable update", async () => {
    const check = vi.fn(async () => {});
    const screen = await renderCard({
      liveProvider: withAdvisory({
        status: "check_failed",
        updateAvailable: true,
        canRunUpdate: false,
        message: "Rate limited",
        retryAt: "2026-10-17T18:00:00Z",
      }),
      onCheckProviderUpdates: check,
    });
    try {
      expect(document.body.textContent).toContain("Update check failed");
      await page.getByRole("button", { name: "Update available - view details" }).click();
      expect(document.body.textContent).toContain("Retry after");
      expect(page.getByRole("button", { name: "Update to v0.2.0" }).query()).toBeNull();
      await page.getByRole("button", { name: "Refresh and verify" }).click();
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });
  it("runs one explicit update and keeps failure output until dismissed even after the advisory disappears", async () => {
    let complete!: (result: ServerRunProviderUpdateResult) => void;
    const onRun = vi.fn(
      () =>
        new Promise<ServerRunProviderUpdateResult>((resolve) => {
          complete = resolve;
        }),
    );
    const screen = await renderCard({ liveProvider: withAdvisory({}), onRunProviderUpdate: onRun });
    try {
      await page.getByRole("button", { name: "Update available - view details" }).click();
      expect(document.body.textContent).toContain("Close any terminal sessions using this CLI.");
      await page.getByRole("button", { name: "Update to v0.2.0" }).click();
      await expect.element(page.getByText("Updating Codex…", { exact: true })).toBeVisible();
      expect(onRun).toHaveBeenCalledTimes(1);
      complete(updateResult);
      await expect
        .element(page.getByText("Update failed (exit 1): installer failure marker"))
        .toBeVisible();
      const { versionAdvisory: _advisory, ...withoutAdvisory } = makeLiveProvider();
      await screen.rerender(card({ liveProvider: withoutAdvisory }));
      expect(document.body.textContent).toContain("installer failure marker");
      expect(document.body.textContent).toContain("(earlier output truncated)");
      await page.getByRole("button", { name: "Dismiss update result" }).click();
      expect(document.body.textContent).not.toContain("installer failure marker");
    } finally {
      await screen.unmount();
    }
  });
  it("shows server-owned progress after a remount", async () => {
    const screen = await renderCard({
      liveProvider: withAdvisory({
        activeUpdate: { startedAt: "2026-10-17T00:00:00Z", targetVersion: "0.2.0" },
      }),
    });
    try {
      await expect.element(page.getByText("Updating Codex…", { exact: true })).toBeVisible();
    } finally {
      await screen.unmount();
    }
  });
  for (const [outcome, message] of [
    ["unchanged", "version is still v0.1.0"],
    ["unexpected_version", "Installed v0.1.0, expected v0.2.0."],
    ["unverified", "F5 couldn't confirm the new version"],
  ] as const)
    it(`explains ${outcome}`, async () => {
      const screen = await renderCard({
        liveProvider: withAdvisory({}),
        onRunProviderUpdate: async () => ({ ...updateResult, outcome }),
      });
      try {
        await page.getByRole("button", { name: "Update available - view details" }).click();
        await page.getByRole("button", { name: "Update to v0.2.0" }).click();
        await vi.waitFor(() => expect(document.body.textContent).toContain(message));
      } finally {
        await screen.unmount();
      }
    });
  it("offers isolated profiles a copy command and Default-profile guidance", async () => {
    const screen = await renderCard({
      liveProvider: withAdvisory({ canRunUpdate: false, blockedReason: "isolated_profile" }),
    });
    try {
      await page.getByRole("button", { name: "Update available - view details" }).click();
      expect(document.body.textContent).toContain("Run provider updates from the Default profile.");
      expect(page.getByRole("button", { name: "Copy update command" }).query()).not.toBeNull();
      expect(page.getByRole("button", { name: "Update to v0.2.0" }).query()).toBeNull();
    } finally {
      await screen.unmount();
    }
  });
  it("keeps dismissed updates reachable and supports manual verification", async () => {
    const check = vi.fn(async () => {});
    const screen = await renderCard({
      liveProvider: withAdvisory({
        status: "manual",
        installChannel: "unmanaged",
        canRunUpdate: false,
        updateCommand: null,
        message: "Update using devbox, then verify.",
      }),
      dismissedProviderUpdateAdvisory: "0.2.0",
      onCheckProviderUpdates: check,
    });
    try {
      await page.getByRole("button", { name: "Codex update details" }).click();
      expect(document.body.textContent).toContain("Update using devbox, then verify.");
      await page.getByRole("button", { name: "Refresh and verify" }).click();
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      await screen.unmount();
    }
  });
  it("shows Bundled without an Update notification and links to F5 updates", async () => {
    const screen = await renderCard({
      liveProvider: withAdvisory({
        status: "bundled",
        installChannel: "bundled",
        canRunUpdate: false,
        updateCommand: null,
        message: "Bundled with F5.",
      }),
    });
    try {
      expect(
        page.getByRole("button", { name: "Update available - view details" }).query(),
      ).toBeNull();
      await page.getByRole("button", { name: "Codex update details" }).click();
      await expect.element(page.getByRole("link", { name: "Open F5 updates" })).toBeVisible();
      expect(
        page.getByRole("link", { name: "Open F5 updates" }).element().getAttribute("href"),
      ).toContain("about");
    } finally {
      await screen.unmount();
    }
  });
});

it("opens update details from the keyboard on a narrow screen", async () => {
  await page.viewport(320, 640);
  const screen = await renderCard({
    liveProvider: withAdvisory({
      executablePath: "/a/very/long/provider/installation/prefix/that/should/truncate/bin/codex",
    }),
  });
  try {
    (
      page.getByRole("button", { name: "Update available - view details" }).element() as HTMLElement
    ).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("dialog")).toBeVisible();
    const bounds = page.getByRole("dialog").element().getBoundingClientRect();
    expect(bounds.width).toBeLessThanOrEqual(320);
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  } finally {
    await screen.unmount();
    await page.viewport(1280, 720);
  }
});
it("shows the server's admission error", async () => {
  const screen = await renderCard({
    liveProvider: withAdvisory({}),
    onRunProviderUpdate: async () => {
      throw new Error("Codex has active work.");
    },
  });
  try {
    await page.getByRole("button", { name: "Update available - view details" }).click();
    await page.getByRole("button", { name: "Update to v0.2.0" }).click();
    await expect.element(page.getByText("Codex has active work.")).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

it("keeps server progress visible when the original update RPC disconnects", async () => {
  const screen = await renderCard({
    liveProvider: withAdvisory({}),
    onRunProviderUpdate: async () => {
      throw new Error("Connection lost.");
    },
  });
  try {
    await page.getByRole("button", { name: "Update available - view details" }).click();
    await page.getByRole("button", { name: "Update to v0.2.0" }).click();
    await expect.element(page.getByText("Connection lost.")).toBeVisible();
    await screen.rerender(
      card({
        liveProvider: withAdvisory({
          activeUpdate: { startedAt: "2026-10-17T00:00:00Z", targetVersion: "0.2.0" },
        }),
      }),
    );
    await expect.element(page.getByText("Updating Codex…", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Connection lost.")).toBeVisible();
  } finally {
    await screen.unmount();
  }
});

it("keeps a rejected Claude auto-compact window in the field and saves a valid correction", async () => {
  const driver = ProviderDriverKind.make("claudeAgent");
  const onUpdate = vi.fn();
  function ClaudeSettingsCard() {
    const [instance, setInstance] = useState(
      makeInstance({ driver, config: { autoCompactWindow: 200_000, launchArgs: "--chrome" } }),
    );
    return card({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      instance,
      driverOption: DRIVER_OPTIONS.find((option) => option.value === driver),
      isExpanded: true,
      headerAction: (
        <button onClick={() => setInstance(makeInstance({ driver }))}>
          Reset Claude provider settings
        </button>
      ),
      onUpdate: (next) => {
        onUpdate(next);
        setInstance(next);
      },
    });
  }
  const screen = await renderCardContent(<ClaudeSettingsCard />);
  try {
    const input = page.getByRole("textbox", { name: /Auto-compact window/ });
    const message = "Invalid value for Auto-compact window. It was not saved.";
    const error = page.getByText(message);
    await expect.element(input).toHaveValue("200000");

    for (const invalid of ["300k", "50000", "0x493e0"]) {
      await input.fill(invalid);
      await userEvent.keyboard("{Enter}");
      await expect.element(input).toHaveValue(invalid);
      await expect.element(input).toHaveAttribute("aria-invalid", "true");
      await expect.element(input).toHaveAccessibleDescription(message);
      await expect.element(error).toBeVisible();
      expect(onUpdate).not.toHaveBeenCalled();
    }

    await input.fill("300000");
    await userEvent.keyboard("{Tab}");
    await expect.element(error).not.toBeInTheDocument();
    expect(onUpdate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ config: { autoCompactWindow: 300_000, launchArgs: "--chrome" } }),
    );

    await input.fill("300k");
    await userEvent.keyboard("{Enter}");
    await expect.element(error).toBeVisible();
    await page.getByRole("button", { name: "Reset Claude provider settings" }).click();
    await expect.element(input).toHaveValue("0");
    await expect.element(input).not.toHaveAttribute("aria-invalid");
    await expect.element(error).not.toBeInTheDocument();

    await input.fill("200000");
    await userEvent.keyboard("{Enter}");
    await input.fill("");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("0");
    expect(onUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ config: { autoCompactWindow: 0 } }),
    );
  } finally {
    await screen.unmount();
  }
});

it("edits custom ACP arguments as a typed array while retaining environment and unknown config", async () => {
  const driver = ProviderDriverKind.make("acp"),
    onUpdate = vi.fn();
  const screen = await renderCard({
    instanceId: ProviderInstanceId.make("acp_custom"),
    instance: {
      driver,
      config: {
        command: "/custom/agent",
        args: ["--old"],
        env: { AGENT_HOME: "/private" },
        extensionOwned: true,
      },
    },
    driverOption: DRIVER_OPTIONS.find((option) => option.value === driver),
    liveProvider: makeLiveProvider({ driver, instanceId: ProviderInstanceId.make("acp_custom") }),
    isExpanded: true,
    onUpdate,
  });
  try {
    const args = page.getByRole("textbox", { name: "Arguments (JSON)" });
    const help = "Each array item is one argument; shell expansion is not used.";
    await expect.element(args).toHaveValue('["--old"]');
    await expect.element(args).toHaveAccessibleDescription(help);
    await args.fill('["--acp","one argument with spaces"]');
    await userEvent.keyboard("{Tab}");
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        config: {
          command: "/custom/agent",
          args: ["--acp", "one argument with spaces"],
          env: { AGENT_HOME: "/private" },
          extensionOwned: true,
        },
      }),
    );
    onUpdate.mockClear();
    await args.fill("[42]");
    await userEvent.keyboard("{Tab}");
    await expect.element(args).toHaveValue("[42]");
    await expect
      .element(args)
      .toHaveAccessibleDescription(
        `${help} Arguments (JSON) must be a JSON array of arguments. It was not saved.`,
      );
    expect(onUpdate).not.toHaveBeenCalled();
  } finally {
    await screen.unmount();
  }
});
