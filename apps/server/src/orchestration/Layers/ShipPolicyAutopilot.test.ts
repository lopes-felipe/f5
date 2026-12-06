import { ServerSettings, ShipPolicy, ThreadId } from "@t3tools/contracts";
import { Effect, Schema, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { PrHubFederation } from "../../prHub/Layers/PrHubFederation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { CodeReviewWorkflowService } from "../Services/CodeReviewWorkflowService.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { PullRequestWatchService } from "./PullRequestWatchService.ts";
import {
  autoReviewSkipReason,
  isThreadCreatedPullRequestLink,
  makeShipPolicyAutopilot,
} from "./ShipPolicyAutopilot.ts";

const slot = { provider: "codex" as const, model: "gpt-6.2-sol" };
const policy = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(ShipPolicy)({
    mode: "pr-review",
    reviewPreset: { reviewerA: slot, reviewerB: slot, consolidation: slot },
    ...overrides,
  });
const url = "https://github.com/o/r/pull/7";
const facts = { draft: false, headRefName: "f5/feat/x", labels: [] as string[] };

describe("isThreadCreatedPullRequestLink", () => {
  it("recognizes links from pull_request_create and from a shell gh pr create", () => {
    expect(isThreadCreatedPullRequestLink("pr-created:1234")).toBe(true);
    expect(isThreadCreatedPullRequestLink("provider:evt-1:thread-pr-link")).toBe(true);
    expect(isThreadCreatedPullRequestLink("watch-link:abc")).toBe(false);
    expect(isThreadCreatedPullRequestLink("0f4c-uuid")).toBe(false);
    expect(isThreadCreatedPullRequestLink(null)).toBe(false);
  });
});

describe("autoReviewSkipReason", () => {
  it("starts a review for a ready PR under a reviewing policy with a preset", () => {
    expect(autoReviewSkipReason({ policy: policy(), url, facts, workflows: [] })).toBeNull();
  });

  it("skips when the policy does not review or has no preset", () => {
    expect(
      autoReviewSkipReason({ policy: policy({ mode: "pr" }), url, facts, workflows: [] }),
    ).toMatch(/does not review/);
    expect(
      autoReviewSkipReason({ policy: policy({ reviewPreset: null }), url, facts, workflows: [] }),
    ).toMatch(/no auto-review preset/);
  });

  it("skips drafts, release branches, the no-automerge label and PRs already reviewed", () => {
    const skip = (overrides: Partial<{ draft: boolean; headRefName: string; labels: string[] }>) =>
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts: { ...facts, ...overrides },
        workflows: [],
      });
    expect(skip({ draft: true })).toMatch(/draft/);
    expect(skip({ headRefName: "release/prepare-0.1.16" })).toMatch(/excluded/);
    expect(skip({ labels: ["no-automerge"] })).toMatch(/excluded/);
    expect(
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts,
        workflows: [{ deletedAt: null, pullRequest: { url, key: "k" } }],
      }),
    ).toMatch(/already exists/);
    expect(
      autoReviewSkipReason({
        policy: policy(),
        url,
        facts,
        workflows: [{ deletedAt: "2026-12-01T00:00:00.000Z", pullRequest: { url, key: "k" } }],
      }),
    ).toBeNull();
  });
});

describe("makeShipPolicyAutopilot", () => {
  const threadId = ThreadId.makeUnsafe("thread-1");
  const link = {
    provider: "github",
    host: "github.com",
    repository: "o/r",
    number: 7,
    url,
    title: "PR",
  } as const;
  const preset = { reviewerA: slot, reviewerB: slot, consolidation: slot };

  function run(input: {
    readonly mode: string;
    readonly commandId?: string;
    readonly projectKind?: string;
    readonly archived?: boolean;
    readonly detail?: "fresh" | "stale" | "draft" | "fails";
  }) {
    const watches: Array<{ pr: string | undefined; authored: boolean | undefined }> = [];
    const reviews: Array<Record<string, unknown>> = [];
    const settings = Schema.decodeUnknownSync(ServerSettings)({
      shipPolicy: { mode: input.mode, reviewPreset: preset },
    });
    const engine = {
      getReadModel: () =>
        Effect.succeed({
          threads: [
            {
              id: threadId,
              projectId: "project-1",
              deletedAt: null,
              archivedAt: input.archived ? "2026-12-01T00:00:00.000Z" : null,
              branch: "f5/feat/x",
            },
          ],
          projects: [{ id: "project-1", kind: input.projectKind }],
          codeReviewWorkflows: [],
        }),
      streamDomainEvents: Stream.empty,
    };
    const federation = {
      resolve: () =>
        Effect.succeed({
          account: { generation: "g1" },
          hub: {
            getDetail: () =>
              input.detail === "fails"
                ? Effect.fail(new Error("forge down"))
                : Effect.succeed({
                    stale: input.detail === "stale",
                    detail: {
                      isDraft: input.detail === "draft",
                      headRefName: "f5/feat/x",
                      labels: [],
                    },
                  }),
          },
        }),
    };
    return Effect.gen(function* () {
      const autopilot = yield* makeShipPolicyAutopilot;
      yield* autopilot.handle({
        type: "thread.meta-updated",
        commandId: input.commandId ?? "pr-created:1",
        payload: { threadId, pullRequest: link },
      } as never);
      return { watches, reviews };
    }).pipe(
      Effect.provideService(OrchestrationEngineService, engine as never),
      Effect.provideService(PullRequestWatchService, {
        startWatch: (watch: { pr?: string }, options?: { authored?: boolean }) =>
          Effect.sync(() => {
            watches.push({ pr: watch.pr, authored: options?.authored });
          }),
      } as never),
      Effect.provideService(ServerSettingsService, {
        getSettings: Effect.succeed(settings),
      } as never),
      Effect.provideService(CodeReviewWorkflowService, {
        createWorkflow: (request: Record<string, unknown>) =>
          Effect.sync(() => {
            reviews.push(request);
          }),
      } as never),
      Effect.provideService(PrHubFederation, federation as never),
      Effect.runPromise,
    );
  }

  it("does nothing when the policy is off", async () => {
    expect(await run({ mode: "off" })).toEqual({ watches: [], reviews: [] });
  });

  it("does nothing for scratch projects, archived threads or links the user added", async () => {
    expect(await run({ mode: "pr-review", projectKind: "scratch" })).toEqual({
      watches: [],
      reviews: [],
    });
    expect(await run({ mode: "pr-review", archived: true })).toEqual({ watches: [], reviews: [] });
    expect(await run({ mode: "pr-review", commandId: "user-link-1" })).toEqual({
      watches: [],
      reviews: [],
    });
  });

  it("starts an authored watch only under pr", async () => {
    expect(await run({ mode: "pr" })).toEqual({
      watches: [{ pr: url, authored: true }],
      reviews: [],
    });
  });

  it("starts an auto-posted review under pr-review", async () => {
    const { watches, reviews } = await run({ mode: "pr-review" });
    expect(watches).toEqual([{ pr: url, authored: true }]);
    expect(reviews).toEqual([
      expect.objectContaining({
        reviewPrompt: url,
        reviewerA: slot,
        reviewerB: slot,
        consolidation: slot,
        autoPost: true,
      }),
    ]);
  });

  it("keeps the watch but skips the review on stale, draft or failed reads", async () => {
    for (const detail of ["stale", "draft", "fails"] as const)
      expect(await run({ mode: "pr-review", detail })).toEqual({
        watches: [{ pr: url, authored: true }],
        reviews: [],
      });
  });
});
