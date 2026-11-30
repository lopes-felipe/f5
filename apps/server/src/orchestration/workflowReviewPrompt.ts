import { roughTokenEstimateFromCharacters } from "@t3tools/shared/model";

import { REVIEW_NOTICE_LIMIT_BYTES, truncatePatchAtFileBoundary } from "../git/patchTruncation.ts";
import { OrchestrationCommandInvariantError } from "./Errors.ts";
import { buildCodeReviewPrompt } from "./workflowPrompts.ts";
import {
  workflowArtifactFit,
  type WorkflowFitThread,
  WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT,
} from "./workflowSharedUtils.ts";

/** Budget the outgoing view, never the persisted checkpoint artifact. */
export function prepareCodeReviewPrompt(
  input: Parameters<typeof buildCodeReviewPrompt>[0] & {
    readonly enforceArtifactBudget: boolean;
    readonly thread?: WorkflowFitThread | null | undefined;
  },
):
  | { readonly prompt: string; readonly artifacts: ReadonlyArray<string> }
  | OrchestrationCommandInvariantError {
  const fixedArtifacts = [input.requirementPrompt, input.mergedPlanMarkdown];
  const render = (reviewArtifact: typeof input.reviewArtifact) =>
    buildCodeReviewPrompt({ ...input, reviewArtifact });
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
    artifacts: [...fixedArtifacts, patch],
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

  // Reserve detailed disclosure if possible; keep the compact one at a tight boundary.
  const reservedPrompt = render(view("", " ".repeat(REVIEW_NOTICE_LIMIT_BYTES)));
  const fixed = fits(reservedPrompt, "") ? reservedPrompt : fixedPrompt;
  const budget = artifactBudget(fixed, "");
  const remainingTokens = budget.availableTokens - budget.estimatedTokens;
  let low = 0;
  let high = WORKFLOW_RENDERED_MESSAGE_CHAR_LIMIT - fixed.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (!input.enforceArtifactBudget || roughTokenEstimateFromCharacters(middle) <= remainingTokens)
      low = middle;
    else high = middle - 1;
  }
  const bounded = truncatePatchAtFileBoundary(
    input.reviewArtifact.patchText,
    false,
    low,
    "Reviewer view",
  );
  const detailed = render(view(bounded.patch, bounded.reason ?? compact));
  const prompt = fits(detailed, bounded.patch) ? detailed : render(view(bounded.patch, compact));
  if (!fits(prompt, bounded.patch))
    return new OrchestrationCommandInvariantError({
      commandType: "workflow.turn.start",
      detail: "Implementation review prompt budgeting failed to satisfy the final input limits.",
    });
  return result(prompt, bounded.patch);
}
