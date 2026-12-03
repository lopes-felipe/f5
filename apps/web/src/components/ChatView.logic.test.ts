import {
  defaultInstanceIdForDriver,
  KNOWN_PROVIDER_KINDS,
  MessageId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type ProjectSkill,
  type ProviderKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  providerKindForImportedThread,
  buildComposerSkillReplacement,
  applyUserMessageAttachmentPreviewHandoff,
  buildRevertIndexByUserMessageId,
  createAttachmentPreviewHandoffProjector,
  deriveTimelineMessages,
  buildSlashComposerMenuItems,
  buildFirstSendBootstrap,
  buildExpiredTerminalContextToastCopy,
  createCachedAbsolutePathComparisonNormalizer,
  deriveComposerSendState,
  deriveProviderRuntimeInfoEntries,
  getComposerModelOptionsByInstance,
  getCustomModelOptionsByProvider,
  getProviderDispatchModelsByProvider,
  identityAbsolutePathNormalizer,
  partitionAttachedFiles,
  readAttachedFileAbsolutePath,
  resolveClaudeSubagentModel,
  resolveComposerNativeSlashCommands,
  resolveComposerPickerModel,
  resolveThreadModelOptionsSeed,
  resolveComposerModelOptionsSeed,
  resolveAttachedFileReferencePaths,
  rewriteComposerRuntimeSkillInvocationForSend,
  shouldRenderTimelineContent,
  resolveSubmissionIntent,
  shouldRunNativeReviewShortcut,
} from "./ChatView.logic";
import {
  messageAttachmentSources,
  messageListStructure,
  recordMessageListChange,
} from "../lib/streamingTextRevision";
import type { ChatMessage } from "../types";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createTestServerProvider } from "../testServerProvider";
import { detectComposerTrigger } from "../composer-logic";

describe("composer fallback option seeding", () => {
  const requested = ProviderInstanceId.make("codex_old");
  const fallback = ProviderInstanceId.make("codex_work");
  const selection: ModelSelection = {
    instanceId: requested,
    model: "5.4",
    options: [{ id: "reasoningEffort", value: "low" }],
  };
  const low = { codex: { reasoningEffort: "low" } } as const;
  const base = {
    fallback: true,
    requestedInstanceId: requested,
    selectedInstanceId: fallback,
    selectedProvider: "codex" as const,
    selectedModel: "gpt-5.4",
    draftModelOptions: null,
    previous: undefined,
    threadSelection: selection,
    projectSelection: { ...selection, options: [{ id: "reasoningEffort", value: "medium" }] },
    settings: DEFAULT_UNIFIED_SETTINGS,
    providers: [
      createTestServerProvider("codex", { instanceId: requested, enabled: false }),
      createTestServerProvider("codex", { instanceId: fallback }),
    ],
  };

  it("seeds the thread's options before the project's, resolving aliases", () => {
    expect(resolveComposerModelOptionsSeed(base)?.seed).toEqual(low);
  });

  it("uses the project when the thread has no options", () => {
    expect(resolveComposerModelOptionsSeed({ ...base, threadSelection: undefined })?.seed).toEqual({
      codex: { reasoningEffort: "medium" },
    });
  });

  it("keeps draft options ahead of inherited selections", () => {
    expect(
      resolveComposerModelOptionsSeed({
        ...base,
        draftModelOptions: { codex: { reasoningEffort: "high" } },
      })?.seed,
    ).toBeNull();
  });

  it("does not restore inherited effort after an explicit reset to default", () => {
    const seeded = resolveComposerModelOptionsSeed(base)!;
    expect(seeded.seed).toEqual(low);
    expect(resolveComposerModelOptionsSeed({ ...base, previous: seeded.record })).toBeNull();
    expect(
      resolveComposerModelOptionsSeed({
        ...base,
        previous: seeded.record,
        threadSelection: { ...selection, options: [{ id: "reasoningEffort", value: "medium" }] },
      })?.seed,
    ).toBeNull();
  });

  it("does not take options saved with another model, instance, or driver", () => {
    expect(resolveComposerModelOptionsSeed({ ...base, selectedModel: "gpt-5.4-mini" })).toBeNull();
    expect(
      resolveComposerModelOptionsSeed({
        ...base,
        threadSelection: { ...selection, instanceId: fallback },
      }),
    ).toBeNull();
    expect(
      resolveComposerModelOptionsSeed({ ...base, selectedProvider: "claudeAgent" }),
    ).toBeNull();
  });
});

describe("shouldRunNativeReviewShortcut", () => {
  const base = {
    prompt: "/review current diff",
    sessionProvider: "codex",
    sessionInstanceId: "codex",
    selectedInstanceId: "codex",
    nativeReviewSupported: true,
  };

  it("runs on the live Codex session it was typed for", () => {
    expect(shouldRunNativeReviewShortcut(base)).toBe(true);
    expect(shouldRunNativeReviewShortcut({ ...base, prompt: "/reviewer" })).toBe(false);
    expect(shouldRunNativeReviewShortcut({ ...base, nativeReviewSupported: false })).toBe(false);
  });

  it("never runs on the outgoing session when another provider is selected", () => {
    expect(shouldRunNativeReviewShortcut({ ...base, selectedInstanceId: "claudeAgent" })).toBe(
      false,
    );
  });
});

describe("resolveSubmissionIntent", () => {
  const base = {
    bootstrap: false,
    intent: undefined,
    running: true,
    followUpBehavior: "steer",
    switchesProvider: false,
  } as const;

  it("auto-steers a running turn on the same provider", () => {
    expect(resolveSubmissionIntent(base)).toBe("steer");
    expect(resolveSubmissionIntent({ ...base, intent: "steer" })).toBe("steer");
  });

  it("never steers a send that switches providers into the old session", () => {
    expect(resolveSubmissionIntent({ ...base, switchesProvider: true })).toBe("auto");
    expect(resolveSubmissionIntent({ ...base, intent: "steer", switchesProvider: true })).toBe(
      "queue-head",
    );
  });

  it("keeps bootstrap, send-now and explicit queue intents", () => {
    expect(resolveSubmissionIntent({ ...base, bootstrap: true, intent: "steer" })).toBe("auto");
    expect(resolveSubmissionIntent({ ...base, intent: "send-now" })).toBe("queue-head");
    expect(resolveSubmissionIntent({ ...base, intent: "queue-tail" })).toBe("queue-tail");
  });
});
import { appendTerminalContextsToPrompt } from "../lib/terminalContext";
import { threadAttachmentWorkspaceRoots } from "@t3tools/shared/threadWorkspace";
import {
  sanitizeAttachedFileReferencePaths,
  appendAttachedFilesToPrompt,
  extractTrailingAttachedFiles,
} from "../lib/attachedFiles";

function createProjectSkill(overrides: Partial<ProjectSkill> = {}): ProjectSkill {
  return {
    id: "project-1:skill:review",
    projectId: ProjectId.makeUnsafe("project-1"),
    scope: "project",
    commandName: "review",
    displayName: null,
    description: "Review the diff",
    argumentHint: "<target>",
    allowedTools: [],
    paths: [],
    updatedAt: "2026-04-16T12:00:00.000Z",
    ...overrides,
  };
}

function provider(input: {
  provider: ProviderKind;
  models: ReadonlyArray<{ slug: string; name: string; isCustom?: boolean }>;
}): ServerProvider {
  const driver = ProviderDriverKind.make(input.provider);
  return {
    instanceId: defaultInstanceIdForDriver(driver),
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: model.isCustom ?? false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

describe("getCustomModelOptionsByProvider", () => {
  const emptyAppSettings = {
    customCodexModels: [],
    customClaudeModels: [],
    customGrokModels: [],
    providerModelPreferences: {},
  };

  it("has an entry for every provider kind, with no legacy catalog for newer drivers", () => {
    const options = getCustomModelOptionsByProvider(emptyAppSettings, [
      provider({
        provider: "antigravity",
        models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
      }),
    ]);

    expect(Object.keys(options).toSorted()).toEqual([...KNOWN_PROVIDER_KINDS].toSorted());
    // Antigravity, Muse, ACP and Pi list only what their instance reports.
    expect(options.antigravity).toEqual([]);
    expect(options.acp).toEqual([]);
    expect(options.pi).toEqual([]);
    expect(options.muse).toEqual([]);
  });

  it("offers no placeholder model for a live instance that reports none", () => {
    const byInstance = getComposerModelOptionsByInstance(
      emptyAppSettings,
      DEFAULT_UNIFIED_SETTINGS,
      [provider({ provider: "acp", models: [] }), provider({ provider: "pi", models: [] })],
    );

    expect(byInstance.get(defaultInstanceIdForDriver(ProviderDriverKind.make("acp")))).toEqual([]);
    expect(byInstance.get(defaultInstanceIdForDriver(ProviderDriverKind.make("pi")))).toEqual([]);
  });

  it("builds composer picker options per instance with legacy custom models on the default", () => {
    const providers = [
      provider({
        provider: "codex",
        models: [{ slug: "gpt-5-codex", name: "GPT-5 Codex" }],
      }),
      provider({
        provider: "antigravity",
        models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon" }],
      }),
    ];
    const byInstance = getComposerModelOptionsByInstance(
      { ...emptyAppSettings, customCodexModels: ["my-codex-model"] },
      DEFAULT_UNIFIED_SETTINGS,
      providers,
    );

    expect(
      byInstance
        .get(defaultInstanceIdForDriver(ProviderDriverKind.make("codex")))
        ?.map((option) => option.slug),
    ).toEqual(["gpt-5-codex", "my-codex-model"]);
    expect(
      byInstance
        .get(defaultInstanceIdForDriver(ProviderDriverKind.make("antigravity")))
        ?.map((option) => option.slug),
    ).toEqual(["gemini-4-neon"]);
  });

  it("keeps hidden runtime models available for non-picker dispatch settings", () => {
    const providers = [
      provider({
        provider: "claudeAgent",
        models: [
          { slug: "claude-opus-4-6", name: "Claude Opus 4.6" },
          { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      }),
    ];
    const settings = {
      customCodexModels: [],
      customClaudeModels: [],
      customGrokModels: [],
      providerModelPreferences: {
        claudeAgent: {
          hiddenModels: ["claude-opus-4-6"],
          modelOrder: [],
        },
      },
    };

    expect(
      getCustomModelOptionsByProvider(settings, providers).claudeAgent.map(({ slug }) => slug),
    ).toEqual(["claude-sonnet-4-6"]);
    expect(
      getProviderDispatchModelsByProvider(settings, providers).claudeAgent.map(({ slug }) => slug),
    ).toEqual(["claude-opus-4-6", "claude-sonnet-4-6"]);
  });

  it("treats the live Claude catalog as authoritative over gated raw custom settings", () => {
    const providers = [
      provider({
        provider: "claudeAgent",
        models: [
          { slug: "claude-fable-5", name: "Claude Fable 5" },
          { slug: "claude-opus-4-8", name: "Claude Opus 4.8" },
        ],
      }),
    ];
    const options = getCustomModelOptionsByProvider(
      {
        customCodexModels: [],
        customClaudeModels: ["opus", "opus-5", "claude-opus-5[1m]"],
        customGrokModels: [],
        providerModelPreferences: {},
      },
      providers,
    );

    expect(options.claudeAgent.map((option) => option.slug)).toEqual([
      "claude-fable-5",
      "claude-opus-4-8",
    ]);
  });

  it("uses live Cursor-discovered models instead of the static fallback list", () => {
    const options = getCustomModelOptionsByProvider(
      {
        customCodexModels: [],
        customClaudeModels: [],
        customGrokModels: [],
        providerModelPreferences: {},
      },
      [
        provider({
          provider: "cursor",
          models: [
            { slug: "composer-1.5", name: "Composer 1.5" },
            { slug: "gpt-5.5", name: "GPT-5.5" },
            { slug: "claude-opus-4-7", name: "Claude Opus 4.7" },
          ],
        }),
      ],
    );

    expect(options.cursor.map((option) => option.slug)).toEqual([
      "composer-1.5",
      "gpt-5.5",
      "claude-opus-4-7",
    ]);
  });

  it("keeps only Auto as the static Cursor fallback before the server reports its catalog", () => {
    const options = getCustomModelOptionsByProvider({
      customCodexModels: [],
      customClaudeModels: [],
      customGrokModels: [],
      providerModelPreferences: {},
    });

    expect(options.cursor.map((option) => option.slug)).toEqual(["auto"]);
  });

  it("uses live OpenCode-discovered models instead of the static fallback list", () => {
    const options = getCustomModelOptionsByProvider(
      {
        customCodexModels: [],
        customClaudeModels: [],
        customGrokModels: [],
        providerModelPreferences: {},
      },
      [
        provider({
          provider: "opencode",
          models: [
            { slug: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { slug: "openai/gpt-5.5", name: "GPT-5.5" },
          ],
        }),
      ],
    );

    expect(options.opencode.map((option) => option.slug)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.5",
    ]);
  });
});

describe("resolveComposerPickerModel", () => {
  it("falls back to the first server-reported Claude model when the static default is gated out", () => {
    const providers = [
      provider({
        provider: "claudeAgent",
        models: [
          { slug: "claude-opus-4-7", name: "Claude Opus 4.7" },
          { slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        ],
      }),
    ];
    const pickerOptions = providers[0]!.models.map((model) => ({
      slug: model.slug,
      name: model.name,
    }));

    expect(
      resolveComposerPickerModel({
        provider: "claudeAgent",
        rawModel: "claude-opus-4-8",
        pickerOptions,
        providers,
      }),
    ).toBe("claude-opus-4-7");
    expect(
      resolveComposerPickerModel({
        provider: "claudeAgent",
        rawModel: "opus",
        pickerOptions,
        providers,
      }),
    ).toBe("claude-opus-4-7");
  });

  it("falls back to an available server default when Claude Fable 5 is gated out", () => {
    const providers = [
      provider({
        provider: "claudeAgent",
        models: [
          { slug: "claude-opus-4-8", name: "Claude Opus 4.8" },
          { slug: "claude-opus-4-7", name: "Claude Opus 4.7" },
        ],
      }),
    ];
    const pickerOptions = providers[0]!.models.map((model) => ({
      slug: model.slug,
      name: model.name,
    }));

    expect(
      resolveComposerPickerModel({
        provider: "claudeAgent",
        rawModel: "claude-fable-5",
        pickerOptions,
        providers,
      }),
    ).toBe("claude-opus-4-8");
  });
});

describe("resolveThreadModelOptionsSeed", () => {
  const codexInstance = defaultInstanceIdForDriver(ProviderDriverKind.make("codex"));
  const threadSelection = {
    instanceId: codexInstance,
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  } as ModelSelection;
  const high = { codex: { reasoningEffort: "high" } } as const;
  const base = {
    draftModelOptions: null,
    selectedModel: "gpt-5.4",
    threadSelection,
    selectedInstanceId: codexInstance,
    selectedProvider: "codex" as const,
    previous: undefined,
  };
  const seeded = resolveThreadModelOptionsSeed(base)!;

  it("seeds an empty draft from the thread's selection", () => {
    expect(seeded.seed).toEqual(high);
    expect(seeded.record.options).toEqual(high);
  });

  it("keeps a draft the user already set", () => {
    const next = resolveThreadModelOptionsSeed({
      ...base,
      draftModelOptions: { codex: { reasoningEffort: "low" } },
    });
    expect(next?.seed).toBeNull();
    expect(next?.record.options).toBeNull();
  });

  it("does not reseed a selection it already reconciled", () => {
    // Picking the model's default effort clears the draft back to null.
    expect(resolveThreadModelOptionsSeed({ ...base, previous: seeded.record })).toBeNull();
  });

  it("follows a new selection only while the draft still holds the previous seed", () => {
    const medium = {
      ...threadSelection,
      options: [{ id: "reasoningEffort", value: "medium" }],
    } as ModelSelection;
    expect(
      resolveThreadModelOptionsSeed({
        ...base,
        draftModelOptions: high,
        threadSelection: medium,
        previous: seeded.record,
      })?.seed,
    ).toEqual({ codex: { reasoningEffort: "medium" } });
    expect(
      resolveThreadModelOptionsSeed({
        ...base,
        draftModelOptions: null,
        threadSelection: medium,
        previous: seeded.record,
      })?.seed,
    ).toBeNull();
  });

  it("ignores another instance or model, or a selection without options", () => {
    expect(resolveThreadModelOptionsSeed({ ...base, selectedInstanceId: "codex-work" })).toBeNull();
    expect(resolveThreadModelOptionsSeed({ ...base, selectedModel: "gpt-5.4-mini" })).toBeNull();
    expect(
      resolveThreadModelOptionsSeed({
        ...base,
        threadSelection: { instanceId: codexInstance, model: "gpt-5.4" } as ModelSelection,
      }),
    ).toBeNull();
    expect(resolveThreadModelOptionsSeed({ ...base, threadSelection: undefined })).toBeNull();
  });

  it("seeds Claude and OpenCode traits", () => {
    const claudeInstance = defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent"));
    expect(
      resolveThreadModelOptionsSeed({
        ...base,
        selectedModel: "claude-opus-4-6",
        selectedInstanceId: claudeInstance,
        selectedProvider: "claudeAgent",
        threadSelection: {
          instanceId: claudeInstance,
          model: "claude-opus-4-6",
          options: [
            { id: "effort", value: "max" },
            { id: "thinking", value: false },
          ],
        } as ModelSelection,
      })?.seed,
    ).toEqual({ claudeAgent: { effort: "max", thinking: false } });
    const openCodeInstance = defaultInstanceIdForDriver(ProviderDriverKind.make("opencode"));
    expect(
      resolveThreadModelOptionsSeed({
        ...base,
        selectedModel: "openai/gpt-5",
        selectedInstanceId: openCodeInstance,
        selectedProvider: "opencode",
        threadSelection: {
          instanceId: openCodeInstance,
          model: "openai/gpt-5",
          options: [{ id: "variant", value: "high" }],
        } as ModelSelection,
      })?.seed,
    ).toEqual({ opencode: { variant: "high" } });
  });
});

describe("resolveClaudeSubagentModel", () => {
  const pickerOptions = [
    { slug: "claude-fable-5", name: "Claude Fable 5" },
    { slug: "claude-opus-4-8", name: "Claude Opus 4.8" },
  ];

  it("falls back to inherit for gated stored models without overwriting available aliases", () => {
    expect(resolveClaudeSubagentModel("opus-5", pickerOptions)).toBe("inherit");
    expect(resolveClaudeSubagentModel("opus-4.8", pickerOptions)).toBe("claude-opus-4-8");
    expect(resolveClaudeSubagentModel("inherit", pickerOptions)).toBe("inherit");
  });
});

describe("buildSlashComposerMenuItems", () => {
  it.each([
    { prompt: "/compact", names: ["compact", "autocompact"], provider: "claudeAgent" },
    { prompt: "/COMPACT", names: ["autocompact", "compact"], provider: "claudeAgent" },
    { prompt: "$compact", names: ["autocompact", "compact"], provider: "codex" },
  ] as const)("ranks the exact provider match first for $prompt", ({ prompt, names, provider }) => {
    const trigger = detectComposerTrigger(prompt, prompt.length);
    expect(trigger?.kind).toBe(provider === "codex" ? "skill" : "slash-command");
    const items = buildSlashComposerMenuItems({
      query: trigger?.query ?? "",
      provider,
      runtimeSlashCommands: names.map((name) => ({ name, description: name })),
    });
    expect(items.map((item) => item.label)).toEqual(["/compact", "/autocompact"]);
  });

  it("shows Codex runtime skills in the slash menu", () => {
    expect(
      buildSlashComposerMenuItems({
        query: "",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
            argumentHint: "<target>",
          },
        ],
      }),
    ).toEqual([
      {
        id: "slash:clear",
        type: "slash-command",
        command: "clear",
        label: "/clear",
        description: "Start a fresh provider session with the next message",
      },
      {
        id: "slash:model",
        type: "slash-command",
        command: "model",
        label: "/model",
        description: "Switch response model for this thread",
      },
      {
        id: "slash:plan",
        type: "slash-command",
        command: "plan",
        label: "/plan",
        description: "Switch this thread into plan mode",
      },
      {
        id: "slash:default",
        type: "slash-command",
        command: "default",
        label: "/default",
        description: "Switch this thread back to normal chat mode",
      },
      {
        id: "skill:runtime:review",
        type: "skill",
        name: "review",
        label: "/review",
        description: "Review the diff",
        argumentHint: "<target>",
        source: "session",
      },
    ]);
  });

  it("keeps Claude project skills hidden on Codex", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      provider: "codex",
      projectSkills: [createProjectSkill()],
    });

    expect(items.some((item) => item.type === "skill")).toBe(false);
  });

  it("shows pathless Claude project skills on Claude threads", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      provider: "claudeAgent",
      projectSkills: [createProjectSkill()],
    });

    expect(items).toContainEqual({
      id: "skill:project:review",
      type: "skill",
      name: "review",
      label: "/review",
      description: "Review the diff",
      argumentHint: "<target>",
      source: "project",
    });
  });

  it("keeps path-scoped project skills out of the slash menu", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      provider: "claudeAgent",
      projectSkills: [
        createProjectSkill({
          id: "project-1:skill:path-scoped",
          commandName: "path-scoped",
          paths: ["src/**"],
        }),
      ],
    });

    expect(items.some((item) => item.type === "skill")).toBe(false);
  });

  it("never surfaces reserved host command names as skills", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      provider: "codex",
      runtimeSlashCommands: [
        {
          name: "plan",
          description: "Should stay host-local",
        },
      ],
      projectSkills: [
        createProjectSkill({
          commandName: "default",
          description: "Should stay host-local",
        }),
      ],
    });

    expect(items.map((item) => item.label)).toEqual(["/clear", "/model", "/plan", "/default"]);
  });

  it("drops runtime skills that cannot round-trip through the slash UI", () => {
    expect(
      buildSlashComposerMenuItems({
        query: "",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review diff",
            description: "Contains whitespace",
          },
          {
            name: "$review",
            description: "Contains a sigil",
          },
          {
            name: "Plan",
            description: "Collides with a reserved host command",
          },
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual([
      {
        id: "slash:clear",
        type: "slash-command",
        command: "clear",
        label: "/clear",
        description: "Start a fresh provider session with the next message",
      },
      {
        id: "slash:model",
        type: "slash-command",
        command: "model",
        label: "/model",
        description: "Switch response model for this thread",
      },
      {
        id: "slash:plan",
        type: "slash-command",
        command: "plan",
        label: "/plan",
        description: "Switch this thread into plan mode",
      },
      {
        id: "slash:default",
        type: "slash-command",
        command: "default",
        label: "/default",
        description: "Switch this thread back to normal chat mode",
      },
      {
        id: "skill:runtime:review",
        type: "skill",
        name: "review",
        label: "/review",
        description: "Review the diff",
        argumentHint: null,
        source: "session",
      },
    ]);
  });

  it("filters runtime skill items by the current query", () => {
    expect(
      buildSlashComposerMenuItems({
        query: "rev",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual([
      {
        id: "skill:runtime:review",
        type: "skill",
        name: "review",
        label: "/review",
        description: "Review the diff",
        argumentHint: null,
        source: "session",
      },
    ]);
  });

  it("lets runtime skills override Claude project skills with the same name", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      provider: "claudeAgent",
      runtimeSlashCommands: [
        {
          name: "review",
          description: "Runtime review",
        },
      ],
      projectSkills: [
        createProjectSkill({
          description: "Project review",
        }),
      ],
    });

    expect(items.filter((item) => item.type === "skill")).toEqual([
      {
        id: "skill:runtime:review",
        type: "skill",
        name: "review",
        label: "/review",
        description: "Runtime review",
        argumentHint: null,
        source: "session",
      },
    ]);
  });
});

describe("shouldRenderTimelineContent", () => {
  it("renders the timeline once details are loaded", () => {
    expect(
      shouldRenderTimelineContent({
        detailsLoaded: true,
        hasRenderableMessage: false,
      }),
    ).toBe(true);
  });

  it("renders the timeline while details are still loading when a chat message exists", () => {
    expect(
      shouldRenderTimelineContent({
        detailsLoaded: false,
        hasRenderableMessage: true,
      }),
    ).toBe(true);
  });

  it("keeps the loading placeholder while details are still loading without chat messages", () => {
    expect(
      shouldRenderTimelineContent({
        detailsLoaded: false,
        hasRenderableMessage: false,
      }),
    ).toBe(false);
  });
});

describe("buildRevertIndexByUserMessageId", () => {
  const message = (id: string, role: "user" | "assistant") => ({
    id: MessageId.makeUnsafe(id),
    role,
  });

  it("indexes user messages in order", () => {
    const map = buildRevertIndexByUserMessageId([
      message("u1", "user"),
      message("a1", "assistant"),
      message("u2", "user"),
    ]);

    expect([...map]).toEqual([
      [MessageId.makeUnsafe("u1"), 0],
      [MessageId.makeUnsafe("u2"), 1],
    ]);
  });

  it("keeps the previous map while only assistant text streams", () => {
    const previous = buildRevertIndexByUserMessageId([
      message("u1", "user"),
      message("a1", "assistant"),
    ]);

    expect(
      buildRevertIndexByUserMessageId(
        [message("u1", "user"), message("a1", "assistant"), message("a2", "assistant")],
        previous,
      ),
    ).toBe(previous);
  });

  it("returns a new map when the user messages change", () => {
    const previous = buildRevertIndexByUserMessageId([message("u1", "user")]);

    const added = buildRevertIndexByUserMessageId(
      [message("u1", "user"), message("u2", "user")],
      previous,
    );
    expect(added).not.toBe(previous);
    expect(added.get(MessageId.makeUnsafe("u2"))).toBe(1);

    const replaced = buildRevertIndexByUserMessageId([message("u3", "user")], previous);
    expect(replaced).not.toBe(previous);
    expect(replaced.has(MessageId.makeUnsafe("u1"))).toBe(false);
  });
});

describe("applyUserMessageAttachmentPreviewHandoff", () => {
  it("keeps the durable attachment URL while showing the optimistic blob preview", () => {
    const message = {
      id: MessageId.makeUnsafe("message-1"),
      role: "user" as const,
      text: "Screenshot",
      attachments: [
        {
          type: "image" as const,
          id: "attachment-1",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 128,
          previewUrl: "http://127.0.0.1:43123/attachments/attachment-1",
        },
      ],
      createdAt: "2026-08-03T13:00:00.000Z",
      streaming: false,
    };

    expect(
      applyUserMessageAttachmentPreviewHandoff(message, ["blob:optimistic-preview"]),
    ).toMatchObject({
      attachments: [
        {
          previewUrl: "blob:optimistic-preview",
          sourceUrl: "http://127.0.0.1:43123/attachments/attachment-1",
        },
      ],
    });
  });
});

describe("deriveTimelineMessages", () => {
  const imageMessage: ChatMessage = {
    id: MessageId.makeUnsafe("user-image"),
    role: "user",
    text: "Screenshot",
    attachments: [
      {
        type: "image",
        id: "attachment-1",
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 128,
        previewUrl: "http://127.0.0.1:43123/attachments/attachment-1",
      },
    ],
    createdAt: "2026-08-03T13:00:00.000Z",
    streaming: false,
  };
  const assistant = (text: string): ChatMessage => ({
    id: MessageId.makeUnsafe("assistant-1"),
    role: "assistant",
    text,
    createdAt: "2026-08-03T13:00:01.000Z",
    streaming: true,
  });

  it("keeps the handed-off preview and the list structure while assistant text streams", () => {
    const project = createAttachmentPreviewHandoffProjector();
    const handoffs = { [imageMessage.id]: ["blob:optimistic-preview"] };
    const firstAssistant = assistant("Hel");
    const before = [imageMessage, firstAssistant];
    const derivedBefore = deriveTimelineMessages({
      serverMessages: before,
      attachmentPreviewHandoffByMessageId: handoffs,
      optimisticUserMessages: [],
      projectAttachmentPreviewHandoff: project,
    });

    const grownAssistant = assistant("Hello there");
    const after = [imageMessage, grownAssistant];
    recordMessageListChange(before, after, firstAssistant, grownAssistant);
    const derivedAfter = deriveTimelineMessages({
      serverMessages: after,
      attachmentPreviewHandoffByMessageId: handoffs,
      optimisticUserMessages: [],
      projectAttachmentPreviewHandoff: project,
    });

    expect(derivedBefore[0]?.attachments?.[0]).toMatchObject({
      previewUrl: "blob:optimistic-preview",
    });
    expect(derivedAfter[0]).toBe(derivedBefore[0]);
    expect(derivedAfter[1]).toBe(grownAssistant);
    expect(messageListStructure(derivedAfter)).toBe(messageListStructure(derivedBefore));
    expect(messageAttachmentSources(derivedAfter)).toBe(messageAttachmentSources(derivedBefore));
  });

  it("starts a new structure when the handoff or optimistic sends change", () => {
    const project = createAttachmentPreviewHandoffProjector();
    const serverMessages = [imageMessage];
    const handoffs = { [imageMessage.id]: ["blob:optimistic-preview"] };
    const base = deriveTimelineMessages({
      serverMessages,
      attachmentPreviewHandoffByMessageId: handoffs,
      optimisticUserMessages: [],
      projectAttachmentPreviewHandoff: project,
    });
    const optimistic = { ...imageMessage, id: MessageId.makeUnsafe("pending"), attachments: [] };
    const withPending = deriveTimelineMessages({
      serverMessages,
      attachmentPreviewHandoffByMessageId: handoffs,
      optimisticUserMessages: [optimistic],
      projectAttachmentPreviewHandoff: project,
    });
    const handoffExpired = deriveTimelineMessages({
      serverMessages,
      attachmentPreviewHandoffByMessageId: {},
      optimisticUserMessages: [],
      projectAttachmentPreviewHandoff: project,
    });

    expect(withPending.map((message) => message.id)).toEqual([imageMessage.id, optimistic.id]);
    expect(messageListStructure(withPending)).not.toBe(messageListStructure(base));
    expect(handoffExpired).toBe(serverMessages);
    expect(handoffExpired[0]?.attachments?.[0]?.previewUrl).toBe(
      "http://127.0.0.1:43123/attachments/attachment-1",
    );
  });
});

describe("buildComposerSkillReplacement", () => {
  it("inserts slash-form skill commands", () => {
    expect(buildComposerSkillReplacement("review")).toBe("/review ");
    expect(buildComposerSkillReplacement("review", "codex")).toBe("$review ");
  });
});

describe("rewriteComposerRuntimeSkillInvocationForSend", () => {
  it("rewrites known Codex runtime skills from slash to dollar syntax", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "$review target", skillCall: { name: "review" } });
  });

  it("recognizes known manual dollar-form Codex runtime skills", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "$review target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "$review target", skillCall: { name: "review" } });
  });

  it("recognizes runtime skills followed by non-space whitespace", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review\nplease inspect",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "$review\nplease inspect", skillCall: { name: "review" } });
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review\tplease inspect",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "$review\tplease inspect", skillCall: { name: "review" } });
  });

  it("leaves unknown commands unchanged", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/unknown target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "/unknown target", skillCall: undefined });
  });

  it("ignores runtime skill names that are not host-compatible", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/$review target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "$review",
            description: "Malformed runtime skill",
          },
        ],
      }),
    ).toEqual({ text: "/$review target", skillCall: undefined });
  });

  it("never rewrites host-local slash commands", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/plan target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "plan",
            description: "Plan mode",
          },
        ],
      }),
    ).toEqual({ text: "/plan target", skillCall: undefined });
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/default target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "default",
            description: "Default mode",
          },
        ],
      }),
    ).toEqual({ text: "/default target", skillCall: undefined });
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/model gpt-5.4",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "model",
            description: "Model switch",
          },
        ],
      }),
    ).toEqual({ text: "/model gpt-5.4", skillCall: undefined });
  });

  it("records non-Codex runtime skills without rewriting native slash syntax", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review target",
        provider: "claudeAgent",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "/review target", skillCall: { name: "review" } });
  });

  it("records Claude project skills without rewriting native slash syntax", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review target",
        provider: "claudeAgent",
        projectSkills: [createProjectSkill()],
      }),
    ).toEqual({ text: "/review target", skillCall: { name: "review" } });
  });

  it("does not record path-scoped Claude project skills", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/review target",
        provider: "claudeAgent",
        projectSkills: [createProjectSkill({ paths: ["src/**"] })],
      }),
    ).toEqual({ text: "/review target", skillCall: undefined });
  });

  it("does not recognize dollar-form skill input outside Codex", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "$review target",
        provider: "claudeAgent",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "$review target", skillCall: undefined });
  });

  it("only rewrites leading slash skills", () => {
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "please /review target",
        provider: "codex",
        runtimeSlashCommands: [
          {
            name: "review",
            description: "Review the diff",
          },
        ],
      }),
    ).toEqual({ text: "please /review target", skillCall: undefined });
  });

  it("keeps rewritten skill prefixes before appended terminal context blocks", () => {
    const rewrite = rewriteComposerRuntimeSkillInvocationForSend({
      text: "/review target",
      provider: "codex",
      runtimeSlashCommands: [
        {
          name: "review",
          description: "Review the diff",
        },
      ],
    });

    const textWithContext = appendTerminalContextsToPrompt(rewrite.text, [
      {
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 1,
        text: "npm test",
      },
    ]);

    expect(rewrite.skillCall).toEqual({ name: "review" });
    expect(textWithContext.startsWith("$review")).toBe(true);
  });
});

describe("deriveComposerSendState", () => {
  it("treats expired terminal pills as non-sendable content", () => {
    const state = deriveComposerSendState({
      prompt: "\uFFFC",
      imageCount: 0,
      filePathCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId: ThreadId.makeUnsafe("thread-1"),
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: "2026-03-17T12:52:29.000Z",
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.sendableTerminalContexts).toEqual([]);
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(false);
  });

  it("keeps text sendable while excluding expired terminal pills", () => {
    const state = deriveComposerSendState({
      prompt: `yoo \uFFFC waddup`,
      imageCount: 0,
      filePathCount: 0,
      terminalContexts: [
        {
          id: "ctx-expired",
          threadId: ThreadId.makeUnsafe("thread-1"),
          terminalId: "default",
          terminalLabel: "Terminal 1",
          lineStart: 4,
          lineEnd: 4,
          text: "",
          createdAt: "2026-03-17T12:52:29.000Z",
        },
      ],
    });

    expect(state.trimmedPrompt).toBe("yoo  waddup");
    expect(state.expiredTerminalContextCount).toBe(1);
    expect(state.hasSendableContent).toBe(true);
  });

  it("treats attached file paths as sendable content", () => {
    const state = deriveComposerSendState({
      prompt: "",
      imageCount: 0,
      filePathCount: 1,
      terminalContexts: [],
    });

    expect(state.trimmedPrompt).toBe("");
    expect(state.sendableTerminalContexts).toEqual([]);
    expect(state.expiredTerminalContextCount).toBe(0);
    expect(state.hasSendableContent).toBe(true);
  });
});

describe("partitionAttachedFiles", () => {
  it("separates path-less clipboard files from files the bridge can resolve", () => {
    const dragged = new File(["test"], "dragged.png", { type: "image/png" });
    const pasted = new File(["test"], "image.png", { type: "image/png" });

    expect(
      partitionAttachedFiles([dragged, pasted], {
        isElectron: true,
        // Electron's webUtils.getPathForFile returns "" for in-memory clipboard files.
        desktopBridge: {
          getPathForFile: (file) => (file === dragged ? "/Users/me/Desktop/dragged.png" : ""),
        },
      }),
    ).toEqual({ withPath: [dragged], pathless: [pasted] });
  });

  it("treats every file as path-less outside Electron", () => {
    const file = new File(["test"], "browser.png");

    expect(partitionAttachedFiles([file], { isElectron: false })).toEqual({
      withPath: [],
      pathless: [file],
    });
  });
});

describe("readAttachedFileAbsolutePath", () => {
  it("prefers the desktop bridge path lookup when available", () => {
    const file = new File(["test"], "example.ts");

    expect(
      readAttachedFileAbsolutePath(file, {
        isElectron: true,
        desktopBridge: {
          getPathForFile: () => "/repo/project/apps/web/src/example.ts",
        },
      }),
    ).toBe("/repo/project/apps/web/src/example.ts");
  });

  it("falls back to Electron's legacy File.path when the bridge helper is unavailable", () => {
    const file = new File(["test"], "legacy.ts");
    Object.defineProperty(file, "path", {
      value: "/repo/project/apps/web/src/legacy.ts",
      configurable: true,
    });

    expect(
      readAttachedFileAbsolutePath(file, {
        isElectron: true,
      }),
    ).toBe("/repo/project/apps/web/src/legacy.ts");
  });

  it("returns undefined outside Electron when no bridge path is available", () => {
    const file = new File(["test"], "browser.ts");

    expect(
      readAttachedFileAbsolutePath(file, {
        isElectron: false,
      }),
    ).toBeUndefined();
  });
});

describe("resolveAttachedFileReferencePaths", () => {
  it("round-trips own-folder scratch attachments without relativizing sibling-folder files", () => {
    const workspaceRoots = threadAttachmentWorkspaceRoots(
      { worktreePath: null, scratchPath: "/state/scratch/mine" },
      { kind: "scratch", cwd: "/state/scratch" },
    );
    const files = [new File(["mine"], "notes.md"), new File(["sibling"], "image.png")];
    const attached = resolveAttachedFileReferencePaths({
      files,
      workspaceRoots,
      isElectron: true,
      desktopBridge: {
        getPathForFile: (file) =>
          file.name === "notes.md"
            ? "/state/scratch/mine/notes.md"
            : "/state/scratch/sibling/image.png",
      },
      normalizeAbsolutePathForComparison: identityAbsolutePathNormalizer,
    });
    expect(attached.filePaths).toEqual(["notes.md", "/state/scratch/sibling/image.png"]);
    const sanitized = sanitizeAttachedFileReferencePaths({
      filePaths: attached.filePaths,
      workspaceRoots,
      normalizeAbsolutePathForComparison: identityAbsolutePathNormalizer,
    });
    expect(sanitized.filePaths).toEqual(attached.filePaths);
    expect(
      extractTrailingAttachedFiles(appendAttachedFilesToPrompt("Research", sanitized.filePaths)),
    ).toEqual({
      promptText: "Research",
      filePaths: attached.filePaths,
    });
  });
  it("resolves workspace-relative attachment paths through the desktop bridge", () => {
    const file = new File(["test"], "example.ts");

    expect(
      resolveAttachedFileReferencePaths({
        files: [file],
        isElectron: true,
        desktopBridge: {
          getPathForFile: () => "/repo/project/src/example.ts",
        },
        workspaceRoots: ["/repo/project"],
        normalizeAbsolutePathForComparison: identityAbsolutePathNormalizer,
      }),
    ).toEqual({
      filePaths: ["src/example.ts"],
      missingPathCount: 0,
      invalidPathCount: 0,
    });
  });

  it("deduplicates resolved attachment paths while preserving order", () => {
    const files = [
      new File(["first"], "a.ts"),
      new File(["second"], "a-copy.ts"),
      new File(["third"], "outside.md"),
    ];
    const pathsByName = new Map([
      ["a.ts", "/repo/project/src/a.ts"],
      ["a-copy.ts", "/repo/project/src/a.ts"],
      ["outside.md", "/outside/workspace/outside.md"],
    ]);

    expect(
      resolveAttachedFileReferencePaths({
        files,
        isElectron: true,
        desktopBridge: {
          getPathForFile: (file) => pathsByName.get(file.name) ?? null,
        },
        workspaceRoots: ["/repo/project"],
        normalizeAbsolutePathForComparison: identityAbsolutePathNormalizer,
      }),
    ).toEqual({
      filePaths: ["src/a.ts", "/outside/workspace/outside.md"],
      missingPathCount: 0,
      invalidPathCount: 0,
    });
  });

  it("reports missing and invalid attachment paths separately", () => {
    const files = [new File(["missing"], "missing.ts"), new File(["invalid"], "invalid.ts")];

    expect(
      resolveAttachedFileReferencePaths({
        files,
        isElectron: true,
        desktopBridge: {
          getPathForFile: (file) => (file.name === "invalid.ts" ? "/repo/project/../.." : null),
        },
        workspaceRoots: ["/repo/project"],
        normalizeAbsolutePathForComparison: identityAbsolutePathNormalizer,
      }),
    ).toEqual({
      filePaths: [],
      missingPathCount: 1,
      invalidPathCount: 1,
    });
  });
});

describe("createCachedAbsolutePathComparisonNormalizer", () => {
  it("memoizes resolved path lookups per unique input", () => {
    const normalize = vi.fn((pathValue: string) => `${pathValue}:real`);
    const cachedNormalize = createCachedAbsolutePathComparisonNormalizer(normalize);

    expect(cachedNormalize("/repo/project")).toBe("/repo/project:real");
    expect(cachedNormalize("/repo/project")).toBe("/repo/project:real");
    expect(normalize).toHaveBeenCalledTimes(1);
  });
});

describe("buildExpiredTerminalContextToastCopy", () => {
  it("formats clear empty-state guidance", () => {
    expect(buildExpiredTerminalContextToastCopy(1, "empty")).toEqual({
      title: "Expired terminal context won't be sent",
      description: "Remove it or re-add it to include terminal output.",
    });
  });

  it("formats omission guidance for sent messages", () => {
    expect(buildExpiredTerminalContextToastCopy(2, "omitted")).toEqual({
      title: "Expired terminal contexts omitted from message",
      description: "Re-add it if you want that terminal output included.",
    });
  });
});

describe("buildFirstSendBootstrap", () => {
  it("keeps the base separate from an explicit name and sends an explicit setup opt-out", () => {
    const result = buildFirstSendBootstrap({
      isLocalDraftThread: true,
      projectId: ProjectId.makeUnsafe("project-1"),
      projectCwd: "/repo",
      projectModel: null,
      projectScripts: [
        {
          id: "setup",
          name: "Setup",
          command: "bun install",
          icon: "configure",
          runOnWorktreeCreate: true,
        },
      ],
      selectedModel: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      thread: { branch: "main", worktreePath: null, createdAt: "2026-01-01" },
      baseBranchForWorktree: "main",
      worktreeBranchName: "feature/named",
      runSetupScript: false,
    });
    expect(result?.prepareWorktree).toMatchObject({
      baseBranch: "main",
      branch: "feature/named",
      namingIntent: "explicit",
      runSetupScript: false,
      requireWorktree: true,
    });
    expect(result?.runSetupScript).toBeUndefined();
    expect(result?.createThread?.branch).toBe("main");
  });

  it("carries an explicit shared-workspace confirmation into thread creation", () => {
    const result = buildFirstSendBootstrap({
      isLocalDraftThread: true,
      projectId: ProjectId.makeUnsafe("project-1"),
      projectCwd: "/repo/project",
      projectModel: null,
      projectScripts: [],
      selectedModel: null,
      runtimeMode: "full-access",
      interactionMode: "default",
      thread: {
        branch: "topic",
        worktreePath: "/managed/topic",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      baseBranchForWorktree: null,
      sharedFilesystemConfirmed: true,
    });
    expect(result?.createThread?.sharedFilesystemConfirmed).toBe(true);
  });

  it("builds create-thread bootstrap for local drafts without worktree preparation", () => {
    expect(
      buildFirstSendBootstrap({
        isLocalDraftThread: true,
        projectId: ProjectId.makeUnsafe("project-1"),
        projectCwd: "/repo/project",
        projectModel: "gpt-5-codex",
        projectScripts: [],
        selectedModel: null,
        runtimeMode: "full-access",
        interactionMode: "plan",
        thread: {
          branch: "main",
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        baseBranchForWorktree: null,
      }),
    ).toEqual({
      createThread: {
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "New thread",
        model: "gpt-5-codex",
        runtimeMode: "full-access",
        interactionMode: "plan",
        branch: "main",
        worktreePath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    });
  });

  it("builds create-thread and worktree bootstrap for local worktree drafts", () => {
    expect(
      buildFirstSendBootstrap({
        isLocalDraftThread: true,
        projectId: ProjectId.makeUnsafe("project-1"),
        projectCwd: "/repo/project",
        projectModel: "gpt-5-codex",
        projectScripts: [
          {
            id: "setup",
            name: "Setup",
            command: "bun install",
            icon: "configure",
            runOnWorktreeCreate: true,
          },
        ],
        selectedModel: "gpt-5.1-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        thread: {
          branch: "main",
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        baseBranchForWorktree: "main",
      }),
    ).toEqual({
      createThread: {
        projectId: ProjectId.makeUnsafe("project-1"),
        title: "New thread",
        model: "gpt-5.1-codex",
        runtimeMode: "approval-required",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      prepareWorktree: {
        requireWorktree: true,
        projectCwd: "/repo/project",
        baseBranch: "main",
      },
      runSetupScript: true,
    });
  });

  it("builds worktree bootstrap for existing server threads", () => {
    // The server names the placeholder branch from the first message.

    expect(
      buildFirstSendBootstrap({
        isLocalDraftThread: false,
        projectId: ProjectId.makeUnsafe("project-1"),
        projectCwd: "/repo/project",
        projectModel: "gpt-5-codex",
        projectScripts: [],
        selectedModel: "gpt-5.1-codex",
        runtimeMode: "full-access",
        interactionMode: "default",
        thread: {
          branch: "main",
          worktreePath: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        baseBranchForWorktree: "main",
      }),
    ).toEqual({
      prepareWorktree: {
        requireWorktree: true,
        projectCwd: "/repo/project",
        baseBranch: "main",
      },
    });
  });

  it("returns undefined when no first-send bootstrap is needed", () => {
    expect(
      buildFirstSendBootstrap({
        isLocalDraftThread: false,
        projectId: ProjectId.makeUnsafe("project-1"),
        projectCwd: "/repo/project",
        projectModel: "gpt-5-codex",
        projectScripts: [],
        selectedModel: null,
        runtimeMode: "full-access",
        interactionMode: "default",
        thread: {
          branch: "main",
          worktreePath: "/repo/project/.worktrees/thread-1",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        baseBranchForWorktree: null,
      }),
    ).toBeUndefined();
  });
});

describe("deriveProviderRuntimeInfoEntries", () => {
  it("shows a newer rerouted model in the Codex banner", () => {
    const base = { tone: "info" as const, turnId: null, createdAt: "2026-10-10T00:00:00Z" };
    expect(
      deriveProviderRuntimeInfoEntries({
        provider: "codex",
        threadModel: "B",
        configuredRuntime: { model: "A" },
        rerouteActivity: { fromModel: "A", toModel: "B", reason: "capacity" },
        activities: [
          {
            ...base,
            id: EventId.makeUnsafe("config"),
            kind: "runtime.configured",
            summary: "Configured",
            payload: { config: { model: "A" } },
          },
          {
            ...base,
            id: EventId.makeUnsafe("reroute"),
            kind: "runtime.model-rerouted",
            summary: "Rerouted",
            payload: { fromModel: "A", toModel: "B", reason: "capacity" },
          },
        ],
        cliVersion: null,
        mcpSummary: null,
      }),
    ).toEqual([
      { label: "Actual model", value: "B" },
      { label: "Rerouted from", value: "A" },
      { label: "Reason", value: "capacity" },
    ]);
  });
  it("builds the runtime banner entries from compact configured payloads", () => {
    expect(
      deriveProviderRuntimeInfoEntries({
        provider: "claudeAgent",
        threadModel: "claude-haiku-4-5",
        configuredRuntime: {
          model: "claude-haiku-4-5",
          claudeCodeVersion: "2.1.80",
          fastModeState: "off",
          effort: "max",
          outputStyle: "default",
          instructionContractVersion: "v2",
          instructionStrategy: "claude.append_system_prompt",
          sessionId: "session-123",
        },
        rerouteActivity: null,
        cliVersion: "1.2.3",
        mcpSummary: "2/3 connected",
      }),
    ).toEqual([
      { label: "Actual model", value: "claude-haiku-4-5" },
      { label: "Claude Code", value: "2.1.80" },
      { label: "Fast mode", value: "off" },
      { label: "Effort", value: "max" },
      { label: "Output", value: "default" },
      { label: "Contract", value: "v2" },
      { label: "Instructions", value: "claude.append_system_prompt" },
      { label: "Session", value: "session-123" },
      { label: "MCP", value: "2/3 connected" },
      { label: "CLI", value: "1.2.3" },
    ]);
  });

  it("explains a refused fast mode only when the user requested it", () => {
    const input = {
      provider: "claudeAgent" as const,
      threadModel: "claude-opus-5-5",
      configuredRuntime: {
        fastModeState: "off",
        fastModeDisabledReason: "extra_usage_disabled",
        runtimeInfo: { requested: { fastMode: "on" }, effective: { fastMode: "off" } },
      },
      rerouteActivity: null,
      cliVersion: null,
      mcpSummary: null,
    };
    expect(deriveProviderRuntimeInfoEntries(input)).toEqual([
      { label: "Fast mode", value: "off (usage credits not enabled)" },
    ]);
    expect(
      deriveProviderRuntimeInfoEntries({
        ...input,
        configuredRuntime: {
          ...input.configuredRuntime,
          runtimeInfo: { requested: { fastMode: "off" }, effective: { fastMode: "off" } },
        },
      }),
    ).toEqual([{ label: "Fast mode", value: "off" }]);
  });

  it("uses Codex's reported model rather than labeling the requested model as actual", () => {
    const input = {
      provider: "codex" as const,
      threadModel: "requested",
      configuredRuntime: { model: "reported" },
      rerouteActivity: null,
      cliVersion: null,
      mcpSummary: null,
    };
    expect(deriveProviderRuntimeInfoEntries(input)).toEqual([
      { label: "Actual model", value: "reported" },
    ]);
    expect(deriveProviderRuntimeInfoEntries({ ...input, configuredRuntime: null })).toEqual([
      { label: "Requested model", value: "requested" },
    ]);
  });
  it("builds Cursor runtime banner entries from configured model options", () => {
    expect(
      deriveProviderRuntimeInfoEntries({
        provider: "cursor",
        threadModel: "composer-2",
        configuredRuntime: {
          model: "composer-2",
          reasoning: "high",
          contextWindow: "200k",
          fastModeState: "on",
          thinkingState: "off",
          sessionId: "cursor-session-1",
        },
        rerouteActivity: null,
        cliVersion: "2026.04.09",
        mcpSummary: null,
      }),
    ).toEqual([
      { label: "Actual model", value: "composer-2" },
      { label: "Reasoning", value: "high" },
      { label: "Context", value: "200k" },
      { label: "Fast mode", value: "on" },
      { label: "Thinking", value: "off" },
      { label: "Session", value: "cursor-session-1" },
      { label: "CLI", value: "2026.04.09" },
    ]);
  });
});

describe("imported thread provider routing", () => {
  it("uses a custom instance's driver before model-name inference", () => {
    expect(
      providerKindForImportedThread({
        instanceId: "personal",
        providers: [],
        configured: { personal: { driver: ProviderDriverKind.make("antigravity") } },
      }),
    ).toBe("antigravity");
  });
  it("does not turn an unknown driver into another built-in provider", () => {
    expect(
      providerKindForImportedThread({
        instanceId: "personal",
        providers: [],
        configured: { personal: { driver: ProviderDriverKind.make("custom-driver") } },
      }),
    ).toBeNull();
  });
});

describe("provider skill inventories", () => {
  it("includes native plugin skills but hides disabled entries", () => {
    const providerSkills = [
      { name: "plugin-review", path: "/plugin/SKILL.md", enabled: true },
      { name: "private", path: "/private/SKILL.md", enabled: false },
    ];
    const items = buildSlashComposerMenuItems({ query: "", provider: "grok", providerSkills });
    expect(items.some((item) => item.type === "skill" && item.name === "plugin-review")).toBe(true);
    expect(items.some((item) => item.type === "skill" && item.name === "private")).toBe(false);
    expect(
      rewriteComposerRuntimeSkillInvocationForSend({
        text: "/plugin-review changes",
        provider: "grok",
        providerSkills,
      }).skillCall,
    ).toEqual({ name: "plugin-review" });
  });
});

it("keeps a first Claude native skill invocation unchanged before runtime inventory arrives", () => {
  const result = rewriteComposerRuntimeSkillInvocationForSend({
    text: "/review",
    provider: "claudeAgent",
    projectSkills: [
      createProjectSkill({
        sourcePath: ".claude/skills/review/SKILL.md",
        nativeProviders: ["claudeAgent"],
      }),
    ],
  });
  expect(result.text).toBe("/review");
});
it("does not invent a native Codex invocation for another provider's skill or export absolute paths", () => {
  const result = rewriteComposerRuntimeSkillInvocationForSend({
    text: "/review",
    provider: "codex",
    projectSkills: [
      createProjectSkill({ sourcePath: "/Users/private/.claude/skills/review/SKILL.md" }),
    ],
  });
  expect(result.text).toBe('/review\n\nUse the skill instructions for "review".');
});
it("shows the selected provider's skill definition when names collide", () => {
  const native = createProjectSkill({ description: "Native review" });
  const items = buildSlashComposerMenuItems({
    query: "review",
    provider: "claudeAgent",
    projectSkills: [
      createProjectSkill({
        description: "Generic review",
        providerVariants: { claudeAgent: native },
      }),
    ],
  });
  expect(items.find((item) => item.type === "skill")?.description).toBe("Native review");
});

it.each(["plan", "default", "model"])("does not expose a provider skill shadowing /%s", (name) => {
  const providerSkills = [{ name, path: "/plugin/SKILL.md", enabled: true }];
  expect(
    buildSlashComposerMenuItems({ query: "", provider: "grok", providerSkills }).some(
      (item) => item.type === "skill" && item.name === name,
    ),
  ).toBe(false);
  const result = rewriteComposerRuntimeSkillInvocationForSend({
    text: "/" + name,
    provider: "grok",
    providerSkills,
  });
  expect(result.text).toBe("/" + name);
  expect(result.skillCall).toBeUndefined();
});
it("preserves a qualified native skill through the menu and send path", () => {
  const providerSkills = [{ name: "acme:plan", path: "/plugin/SKILL.md", enabled: true }];
  expect(
    buildSlashComposerMenuItems({ query: "", provider: "grok", providerSkills }).some(
      (item) => item.type === "skill" && item.name === "acme:plan",
    ),
  ).toBe(true);
  const result = rewriteComposerRuntimeSkillInvocationForSend({
    text: "/acme:plan changes",
    provider: "grok",
    providerSkills,
  });
  expect(result.text).toBe("/acme:plan changes");
  expect(result.skillCall).toEqual({ name: "acme:plan" });
});

it("sends the project skill shown in the menu ahead of a same-name provider inventory skill", () => {
  const projectSkills = [
    createProjectSkill({ sourcePath: ".agents/skills/review/SKILL.md", nativeProviders: [] }),
  ];
  const providerSkills = [{ name: "review", path: "/plugin/SKILL.md", enabled: true }];
  const items = buildSlashComposerMenuItems({
    query: "",
    provider: "codex",
    projectSkills,
    providerSkills,
  });
  expect(items.find((item) => item.type === "skill" && item.name === "review")?.id).toBe(
    "skill:project:review",
  );
  expect(
    rewriteComposerRuntimeSkillInvocationForSend({
      text: "/review",
      provider: "codex",
      projectSkills,
      providerSkills,
    }).text,
  ).toBe('/review\n\nUse the skill instructions at ".agents/skills/review/SKILL.md".');
});

it("does not suppress a native provider skill with a project entry excluded from the menu", () => {
  const projectSkills = [createProjectSkill({ sourcePath: undefined, nativeProviders: [] })];
  const providerSkills = [{ name: "review", path: "/plugin/SKILL.md", enabled: true }];
  expect(
    buildSlashComposerMenuItems({
      query: "",
      provider: "codex",
      projectSkills,
      providerSkills,
    }).find((item) => item.type === "skill" && item.name === "review")?.id,
  ).toBe("skill:provider:review");
  expect(
    rewriteComposerRuntimeSkillInvocationForSend({
      text: "/review",
      provider: "codex",
      projectSkills,
      providerSkills,
    }).text,
  ).toBe("$review");
});

describe("resolveComposerNativeSlashCommands", () => {
  const instanceSlashCommands: ServerProvider["slashCommands"] = [
    { name: "private-b", description: "Instance B command" },
  ];

  it("uses the live session catalog when the session belongs to the selected instance", () => {
    expect(
      resolveComposerNativeSlashCommands({
        runtimeSlashCommands: [{ name: "private-a", description: "Session command" }],
        sessionInstanceId: "claude-a",
        selectedInstanceId: "claude-a",
        instanceSlashCommands,
      }),
    ).toEqual({
      commands: [{ name: "private-a", description: "Session command" }],
      source: "session",
    });
  });

  it("drops the previous instance's private catalog after switching instance", () => {
    const resolved = resolveComposerNativeSlashCommands({
      runtimeSlashCommands: [{ name: "private-a", description: "Session command" }],
      sessionInstanceId: "claude-a",
      selectedInstanceId: "claude-b",
      instanceSlashCommands,
    });
    expect(resolved.source).toBe("instance");
    expect(resolved.commands.map((command) => command.name)).toEqual(["private-b"]);
    const items = buildSlashComposerMenuItems({
      query: "",
      runtimeSlashCommands: resolved.commands,
      runtimeSlashCommandsSource: resolved.source,
      provider: "claudeAgent",
    });
    expect(items.filter((item) => item.type === "skill").map((item) => item.name)).toEqual([
      "private-b",
    ]);
  });

  it("keeps host-reserved commands when the native catalog publishes the same name", () => {
    const items = buildSlashComposerMenuItems({
      query: "",
      runtimeSlashCommands: [{ name: "model", description: "Native model picker" }],
      provider: "claudeAgent",
    });
    expect(items.filter((item) => item.label === "/model")).toEqual([
      expect.objectContaining({ type: "slash-command", command: "model" }),
    ]);
  });
});
