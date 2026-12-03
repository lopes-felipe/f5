import { roughTokenEstimateFromCharacters } from "@t3tools/shared/model";

import { truncatePatchAtFileBoundary } from "../git/patchTruncation.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { buildCodeReviewPrompt } from "./workflowPrompts.ts";
import { structuredReviewPrompt } from "./workflowBenchmarkDispatch.ts";
import {
  workflowArtifactFit,
  type WorkflowFitThread,
  WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT,
} from "./workflowSharedUtils.ts";

/** Budget the outgoing view, never the persisted checkpoint artifact. */
export function prepareCodeReviewPrompt(
  input: Parameters<typeof buildCodeReviewPrompt>[0] & {
    readonly enforceArtifactBudget: boolean;
    readonly structuredFindings?: boolean;
    readonly thread?: WorkflowFitThread | null | undefined;
  },
): PreparedImplementationReviewPrompt | OrchestrationCommandInvariantError {
  const fixedArtifacts = [input.requirementPrompt, input.mergedPlanMarkdown] as const;
  const render = (reviewArtifact: typeof input.reviewArtifact) => {
    const prompt = buildCodeReviewPrompt({ ...input, reviewArtifact });
    return input.structuredFindings ? structuredReviewPrompt(prompt) : prompt;
  };
  const artifactBudget = (prompt: string, patch: string) =>
    workflowArtifactFit({
      artifacts: [...fixedArtifacts, patch],
      targetSlot: input.reviewerSlot,
      thread: input.thread ?? null,
      promptFramingTokens: roughTokenEstimateFromCharacters(
        Math.max(
          0,
          prompt.length -
            patch.length -
            input.requirementPrompt.length -
            input.mergedPlanMarkdown.length,
        ),
      ),
    });
  const fits = (prompt: string, patch: string) =>
    prompt.length <= WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT &&
    (!input.enforceArtifactBudget || artifactBudget(prompt, patch).fits);
  const result = (prompt: string, patch: string) => ({
    prompt,
    artifacts: [...fixedArtifacts, patch] as const,
    truncated: input.reviewArtifact.truncated === true || patch !== input.reviewArtifact.patchText,
  });
  const original = render(input.reviewArtifact);
  if (fits(original, input.reviewArtifact.patchText)) {
    return result(original, input.reviewArtifact.patchText);
  }

  const compact = "Additional patch content omitted.";
  const view = (patchText: string, notice: string) => ({
    ...input.reviewArtifact,
    patchText,
    truncated: true,
    truncationReason: [
      input.reviewArtifact.truncationReason ??
        (input.reviewArtifact.truncated ? "Original checkpoint capture was truncated." : null),
      notice,
    ]
      .filter(Boolean)
      .join(" "),
  });
  const fixedPrompt = render(view("", compact));
  const fit = artifactBudget(fixedPrompt, "");
  if (!fits(fixedPrompt, "")) {
    return new OrchestrationCommandInvariantError({
      commandType: "workflow.turn.start",
      detail: `Implementation review inputs cannot fit without shortening the requirement or approved plan: requirement ${input.requirementPrompt.length} characters, plan ${input.mergedPlanMarkdown.length} characters, instructions and metadata ${fixedPrompt.length - input.requirementPrompt.length - input.mergedPlanMarkdown.length} characters; maximum rendered prompt ${WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT} characters. Fixed artifacts require an estimated ${fit.estimatedTokens} tokens; ${fit.availableTokens} available. Shorten the requirement or approved plan${input.enforceArtifactBudget ? ", or select a reviewer with more available context" : ""}, then retry review setup.`,
    });
  }

  const select = (fixed: string) => {
    const budget = artifactBudget(fixed, "");
    const remainingTokens = budget.availableTokens - budget.estimatedTokens;
    let low = 0;
    let high = WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT - fixed.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (
        !input.enforceArtifactBudget ||
        roughTokenEstimateFromCharacters(middle) <= remainingTokens
      )
        low = middle;
      else high = middle - 1;
    }
    return truncatePatchAtFileBoundary(input.reviewArtifact.patchText, false, low, "Reviewer view");
  };
  const maximum = select(fixedPrompt);
  const notice = maximum.reason ?? compact;
  const detailed = render(view(maximum.patch, notice));
  if (fits(detailed, maximum.patch)) return result(detailed, maximum.patch);

  // Recompute against the actual notice. If it grows after reselection, use
  // the patch budget we calculated for compact disclosure, including its evidence.
  const metadata = render(view("", notice));
  if (fits(metadata, "")) {
    const bounded = select(metadata);
    const prompt = render(view(bounded.patch, bounded.reason ?? compact));
    if (
      bounded.patch &&
      bounded.completeSections === maximum.completeSections &&
      fits(prompt, bounded.patch)
    )
      return result(prompt, bounded.patch);
  }
  return result(render(view(maximum.patch, compact)), maximum.patch);
}

export interface PreparedImplementationReviewPrompt {
  readonly prompt: string;
  readonly artifacts: readonly [requirement: string, plan: string, patch: string];
  readonly truncated: boolean;
}
