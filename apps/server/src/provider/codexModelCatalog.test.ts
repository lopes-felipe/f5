import { CodexControlClient } from "../codex/CodexControlClient";
import { readCodexModelPages } from "../codex/readCodexModelPages";
import { describe, expect, it, vi } from "vitest";

import { buildCodexTurnStartParams, readCodexAccountSnapshot } from "../codexAppServerManager.ts";
import {
  applyConfiguredCodexServiceTier,
  probeCodexInstanceCatalog,
  parseCodexInstanceSkills,
  parseCodexModelList,
  retainedCodexCapabilities,
  readCodexReportedModelCapabilities,
} from "./codexModelCatalog.ts";
import {
  normalizeCodexModelOptions,
  resolveCodexFastMode,
  resolveCodexEffectiveReasoningEffort,
} from "@t3tools/shared/model";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

it.each(["error", "hang"])(
  "keeps real catalog discovery when config/read returns %s",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "f5-catalog-config-"));
    const binaryPath = join(root, "codex.cjs");
    const requests = join(root, "requests.jsonl");
    await writeFile(
      binaryPath,
      `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) { console.log("codex-cli 0.162.0"); }
else require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(requests)}, JSON.stringify(request) + "\\n");
  if (request.id === undefined) return;
  if (request.method === "config/read") {
    if (${JSON.stringify(mode)} === "error") console.log(JSON.stringify({ id: request.id, error: { code: -32000, message: "config unavailable" } }));
    return;
  }
  const result = request.method === "model/list" ? { data: [{ model: "gpt-test", serviceTiers: [{ id: "priority" }] }], nextCursor: null } :
    request.method === "skills/list" ? { data: [] } : {};
  console.log(JSON.stringify({ id: request.id, result }));
});
`,
      { mode: 0o700 },
    );
    try {
      const catalog = await probeCodexInstanceCatalog({ binaryPath, homePath: root, cwd: root });
      expect(catalog.complete).toBe(true);
      expect(catalog.models[0]?.slug).toBe("gpt-test");
      expect(catalog.models[0]?.capabilities.defaultServiceTier).toBeUndefined();
      const calls = (await readFile(requests, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(
        calls.filter((call) => call.method === "config/read").map((call) => call.params),
      ).toEqual([{ includeLayers: false }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  12_000,
);

const MODEL_LIST = {
  data: [
    {
      id: "gpt-cli-only",
      model: "gpt-cli-only",
      displayName: "CLI Only",
      hidden: false,
      supportedReasoningEfforts: [
        { reasoningEffort: "low", description: "" },
        { reasoningEffort: "ultra", description: "" },
      ],
      defaultReasoningEffort: "low",
      serviceTiers: [{ id: "fast", name: "Fast" }],
      additionalSpeedTiers: ["turbo"],
      upgrade: "gpt-cli-next",
    },
    { id: "gpt-hidden", model: "gpt-hidden", hidden: true },
  ],
};

it("bounds global config reads and keeps the catalog on missing, failed or stalled config", async () => {
  const readConfig = vi.fn();
  const closeAndWait = vi.fn(async () => {});
  const fake = {
    readConfig,
    listModelPages: async () => ({ entries: MODEL_LIST.data, complete: true }),
    listSkills: async () => [],
    closeAndWait,
  };
  const create = vi
    .spyOn(CodexControlClient, "create")
    .mockResolvedValue(fake as unknown as CodexControlClient);
  try {
    for (const tier of ["fast", undefined, "unsupported", "error", "hang"]) {
      readConfig
        .mockReset()
        .mockImplementation(() =>
          tier === "hang"
            ? new Promise(() => {})
            : tier === "error"
              ? Promise.reject(new Error("unsupported"))
              : Promise.resolve({ config: { service_tier: tier } }),
        );
      const catalog = await probeCodexInstanceCatalog({ cwd: process.cwd() });
      expect(catalog.models[0]?.capabilities.defaultServiceTier).toBe(
        tier === "fast" ? "fast" : undefined,
      );
      expect(catalog.complete).toBe(true);
      expect(readConfig).toHaveBeenCalledWith(false);
    }
    expect(closeAndWait).toHaveBeenCalledTimes(5);
  } finally {
    create.mockRestore();
  }
}, 6_000);

describe("parseCodexModelList", () => {
  it.each([undefined, "0.177.4", "0.178.0"])(
    "requires reported Persistent support on a compatible CLI (%s)",
    (version) => {
      const model = "gpt-6.3-astra";
      const read = (efforts: string[]) =>
        readCodexReportedModelCapabilities(
          {
            data: [
              {
                model,
                defaultReasoningEffort: "persistent",
                supportedReasoningEfforts: efforts.map((reasoningEffort) => ({ reasoningEffort })),
              },
            ],
          },
          version,
        ).get(model);
      const caps = read([" persistent ", "ultra", "low"]);
      const retained = retainedCodexCapabilities(new Map([[model, caps!]]), "0.177.0");
      expect(resolveCodexEffectiveReasoningEffort(model, "persistent", retained.get(model))).toBe(
        "ultra",
      );
      expect(resolveCodexEffectiveReasoningEffort(model, "persistent", caps)).toBe(
        version === "0.178.0" ? "persistent" : "ultra",
      );
      expect(resolveCodexEffectiveReasoningEffort(model, undefined, caps)).toBe("ultra");
      expect(
        resolveCodexEffectiveReasoningEffort(model, "persistent", read(["ultra", "low"])),
      ).toBe("ultra");
    },
  );
  it("inherits only advertised global tiers across models and preserves explicit off", () => {
    const { models } = parseCodexModelList([
      ...MODEL_LIST.data,
      { model: "priority-model", serviceTiers: [{ id: "priority" }] },
      { model: "no-fast", serviceTiers: [] },
    ]);
    const inherited = applyConfiguredCodexServiceTier(models, "fast");
    expect(inherited.map((model) => model.capabilities.defaultServiceTier)).toEqual([
      "fast",
      "priority",
      undefined,
    ]);
    for (const model of inherited.slice(0, 2)) {
      expect(resolveCodexFastMode(undefined, model.capabilities)).toBe(true);
      expect(resolveCodexFastMode({ fastMode: false }, model.capabilities)).toBe(false);
      expect(
        normalizeCodexModelOptions(model.slug, { fastMode: false }, model.capabilities)?.fastMode,
      ).toBe(false);
    }
    for (const tier of [undefined, "unknown", "default"]) {
      expect(applyConfiguredCodexServiceTier(models, tier)).toEqual(models);
    }
  });
  it("drops hidden models and keeps reported capabilities", () => {
    const { models, presentSlugs } = parseCodexModelList(MODEL_LIST.data);
    expect(presentSlugs).toEqual(["gpt-cli-only", "gpt-hidden"]);
    expect(models.map((model) => model.slug)).toEqual(["gpt-cli-only"]);
    expect(models[0]?.name).toBe("CLI Only");
    expect(models[0]?.capabilities.source).toBe("reported");
    expect(models[0]?.capabilities.upgradeTo).toBe("gpt-cli-next");
    expect(models[0]?.capabilities.serviceTiers?.map((tier) => tier.id)).toEqual(["fast"]);
  });
});

describe("CLI-only model execution", () => {
  it("sends the reported effort on turn/start instead of the built-in fallback", () => {
    const params = buildCodexTurnStartParams(
      { threadId: "thread-1", input: "hello", model: "gpt-cli-only", effort: "ultra" } as never,
      {
        providerThreadId: "provider-thread-1",
        account: readCodexAccountSnapshot({ type: "chatgpt", planType: "pro" }),
        reportedModelCapabilities: readCodexReportedModelCapabilities(MODEL_LIST),
      },
    );
    expect(params.model).toBe("gpt-cli-only");
    expect(params.effort).toBe("ultra");
  });

  it("walks down to a reported effort when the requested one is not offered", () => {
    const params = buildCodexTurnStartParams(
      { threadId: "thread-1", input: "hello", model: "gpt-cli-only", effort: "medium" } as never,
      {
        providerThreadId: "provider-thread-1",
        account: readCodexAccountSnapshot({ type: "chatgpt", planType: "pro" }),
        reportedModelCapabilities: readCodexReportedModelCapabilities(MODEL_LIST),
      },
    );
    expect(params.effort).toBe("low");
  });
});

describe("reported service tiers at turn/start", () => {
  const noFastTier = {
    data: [
      {
        id: "gpt-no-fast",
        model: "gpt-no-fast",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        serviceTiers: [{ id: "flex", name: "Flex" }],
      },
    ],
  };

  it("clears a persisted fast tier the model does not offer", () => {
    const params = buildCodexTurnStartParams(
      { threadId: "thread-1", input: "hello", model: "gpt-no-fast", serviceTier: "fast" } as never,
      {
        providerThreadId: "provider-thread-1",
        account: readCodexAccountSnapshot({ type: "chatgpt", planType: "pro" }),
        reportedModelCapabilities: readCodexReportedModelCapabilities(noFastTier),
      },
    );
    expect(params.serviceTier).toBeNull();
  });

  it("keeps the fast tier when the model reports it", () => {
    const params = buildCodexTurnStartParams(
      { threadId: "thread-1", input: "hello", model: "gpt-cli-only", serviceTier: "fast" } as never,
      {
        providerThreadId: "provider-thread-1",
        account: readCodexAccountSnapshot({ type: "chatgpt", planType: "pro" }),
        reportedModelCapabilities: readCodexReportedModelCapabilities(MODEL_LIST),
      },
    );
    expect(params.serviceTier).toBe("fast");
  });
});

describe("parseCodexInstanceSkills", () => {
  it("keeps instance skills and leaves repo skills to the project scan", () => {
    expect(
      parseCodexInstanceSkills([
        {
          cwd: "/repo",
          skills: [
            { name: "mine", path: "/home/.codex/skills/mine/SKILL.md", scope: "user" },
            { name: "shared", path: "/repo/.codex/skills/shared/SKILL.md", scope: "repo" },
          ],
        },
      ]).map((skill) => skill.name),
    ).toEqual(["mine"]);
  });
});

it("translates the reported priority tier at turn start", () => {
  const reportedModelCapabilities = readCodexReportedModelCapabilities({
    data: [{ model: "gpt-new", serviceTiers: [{ id: "priority" }] }],
  });
  const params = buildCodexTurnStartParams(
    { threadId: "thread-1", input: "hello", model: "gpt-new", serviceTier: "fast" } as never,
    {
      providerThreadId: "provider-thread-1",
      account: readCodexAccountSnapshot({ type: "apiKey" }),
      reportedModelCapabilities,
    },
  );
  expect(params.serviceTier).toBe("priority");
});

it("keeps useful discovery pages and distinguishes failed skills from empty skills", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce({
      data: [{ model: "gpt-fresh", supportedReasoningEfforts: [], serviceTiers: [] }],
      nextCursor: "more",
    })
    .mockRejectedValueOnce(new Error("offline"));
  const closeAndWait = vi.fn(async () => {});
  const fake = {
    listModelPages: () => readCodexModelPages(request),
    listSkills: vi.fn().mockRejectedValue(new Error("offline")),
    closeAndWait,
  };
  const create = vi
    .spyOn(CodexControlClient, "create")
    .mockResolvedValue(fake as unknown as CodexControlClient);
  try {
    const partial = await probeCodexInstanceCatalog({ cwd: process.cwd() });
    expect(partial.complete).toBe(false);
    expect(partial.models[0]?.slug).toBe("gpt-fresh");
    expect(partial.models[0]?.capabilities.supportsEffort).toBe(false);
    expect(partial.skills).toBeUndefined();
    expect(closeAndWait).toHaveBeenCalledTimes(1);
    request.mockReset().mockResolvedValue({ data: [{ model: "gpt-fresh" }], nextCursor: null });
    fake.listSkills.mockResolvedValue([]);
    const empty = await probeCodexInstanceCatalog({ cwd: process.cwd() });
    expect(empty.skills).toEqual([]);
  } finally {
    create.mockRestore();
  }
});
