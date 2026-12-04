import type {
  CodeReviewWorkflow,
  OrchestrationEvent,
  ShipPolicy,
  ThreadId,
  ThreadPullRequestLink,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { isScratchProject } from "@t3tools/shared/scratchProject";
import { shipPolicyExclusion, shipPolicyReviews } from "@t3tools/shared/shipPolicy";
import { formatSourceControlPullRequestKey } from "@t3tools/shared/sourceControl";
import { Effect, Layer, Option, Stream } from "effect";

import { PrHubFederation } from "../../prHub/Layers/PrHubFederation.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { CodeReviewWorkflowService } from "../Services/CodeReviewWorkflowService.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { PullRequestWatchService } from "./PullRequestWatchService.ts";
import { isThreadCreatedPullRequestLink } from "../pullRequestCreatedLink.ts";

export {
  isThreadCreatedPullRequestLink,
  PULL_REQUEST_CREATED_COMMAND_PREFIX,
} from "../pullRequestCreatedLink.ts";

export interface AutoReviewFacts {
  readonly draft: boolean;
  readonly headRefName: string | null;
  readonly labels: ReadonlyArray<string>;
}

/** Why F5 should not start the auto-review for this PR, or null to start it. */
export function autoReviewSkipReason(input: {
  readonly policy: ShipPolicy;
  readonly url: string;
  readonly facts: AutoReviewFacts;
  readonly workflows: ReadonlyArray<Pick<CodeReviewWorkflow, "deletedAt" | "pullRequest">>;
}): string | null {
  if (!shipPolicyReviews(input.policy.mode)) return "the ship policy does not review";
  if (!input.policy.reviewPreset) return "no auto-review preset is set";
  if (input.facts.draft) return "the PR is a draft";
  const excluded = shipPolicyExclusion(input.policy, {
    headBranch: input.facts.headRefName,
    labels: input.facts.labels,
  });
  if (excluded) return `the PR is excluded (${excluded})`;
  if (
    input.workflows.some(
      (workflow) => workflow.deletedAt === null && workflow.pullRequest?.url === input.url,
    )
  )
    return "a review of this PR already exists";
  return null;
}

/**
 * Starts the ship-policy follow-through when a thread opens a PR: a watch on the opening thread,
 * and under a `pr-review*` mode the project's auto-review with auto-post. Everything here is
 * best effort: a failure is logged and the agent can still watch or ask for a review itself.
 */
export const makeShipPolicyAutopilot = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const watches = yield* PullRequestWatchService;
  const settings = yield* ServerSettingsService;
  const codeReview = yield* Effect.serviceOption(CodeReviewWorkflowService);
  const federation = yield* Effect.serviceOption(PrHubFederation);

  const facts = (link: ThreadPullRequestLink, fallbackBranch: string | null) =>
    Effect.gen(function* () {
      const fallback: AutoReviewFacts = { draft: false, headRefName: fallbackBranch, labels: [] };
      if (Option.isNone(federation)) return fallback;
      const key = formatSourceControlPullRequestKey(link);
      const runtime = yield* federation.value.resolve({ key });
      const { detail } = yield* runtime.hub.getDetail({
        key,
        accountGeneration: runtime.account.generation,
        mode: "force",
        omitBranchPermission: true,
      });
      return {
        draft: detail.isDraft,
        headRefName: detail.headRefName ?? fallbackBranch,
        labels: detail.labels.map((label) => label.name),
      } satisfies AutoReviewFacts;
    });

  const onCreated = (threadId: ThreadId, link: ThreadPullRequestLink) =>
    Effect.gen(function* () {
      const model = yield* engine.getReadModel();
      const thread = model.threads.find((entry) => entry.id === threadId);
      if (!thread || thread.deletedAt || thread.archivedAt) return;
      const project = model.projects.find((entry) => entry.id === thread.projectId);
      if (!project || isScratchProject(project)) return;
      const global = yield* settings.getSettings;
      // Ship policy is user-only, so the checked-in project file never matters here.
      const policy = resolveProjectSettings({ global, projectId: project.id }).settings.shipPolicy;
      if (policy.mode === "off") return;

      yield* watches
        .startWatch({ threadId, pr: link.url })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Ship policy could not watch the new PR", { url: link.url, cause }),
          ),
        );

      const preset = policy.reviewPreset;
      if (!shipPolicyReviews(policy.mode) || !preset || Option.isNone(codeReview)) return;
      const prFacts = yield* facts(link, thread.branch ?? null);
      const skip = autoReviewSkipReason({
        policy,
        url: link.url,
        facts: prFacts,
        workflows: model.codeReviewWorkflows,
      });
      if (skip) {
        yield* Effect.logInfo("Ship policy skipped the auto-review", { url: link.url, skip });
        return;
      }
      yield* codeReview.value.createWorkflow({
        projectId: project.id,
        reviewPrompt: link.url,
        reviewerA: preset.reviewerA,
        reviewerB: preset.reviewerB,
        ...(preset.additionalReviewers?.length
          ? { additionalReviewers: preset.additionalReviewers }
          : {}),
        consolidation: preset.consolidation,
        autoPost: true,
      });
    });

  const handle = (event: OrchestrationEvent) =>
    event.type === "thread.meta-updated" &&
    event.payload.pullRequest &&
    isThreadCreatedPullRequestLink(event.commandId)
      ? onCreated(event.payload.threadId, event.payload.pullRequest).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Ship policy follow-through failed for a new PR", { cause }),
          ),
        )
      : Effect.void;

  return { handle, start: Stream.runForEach(engine.streamDomainEvents, handle) };
});

export const ShipPolicyAutopilotLive = Layer.effectDiscard(
  makeShipPolicyAutopilot.pipe(Effect.flatMap((autopilot) => Effect.forkScoped(autopilot.start))),
);
